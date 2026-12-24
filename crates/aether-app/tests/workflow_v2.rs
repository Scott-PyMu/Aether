//! 新版显式工作流图运行引擎、调度运行时、审批/看板/内部事件回归。
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use aether_app::ipc::dto::*;
use aether_app::ipc::{IpcBackend, IpcError};
use aether_app::workflow::agent::{
    AgentError, AgentExecutor, AgentOutcome, AgentRequest, UnavailableAgentExecutor,
};
use aether_app::workflow::WorkflowControlBackend;
use aether_app::workflow::local_time::{local_offset_minutes, local_parts_with_offset};
use aether_app::workflow::v2_runtime::WorkflowV2Runtime;
use aether_control::{Clock, ManualClock};
use aether_core::{EventEnvelope, EventId, EventPayload, MessageRole, MessageSummary, RunId, RuntimeId, SessionId};
use aether_store::{
    ReadPool, StoreCommand, StoreRuntime, WorkflowCommand, WorkflowRecord, WorkflowRunV2Record,
    WorkflowV2Command, WriteQueue, WriteQueueConfig,
};
use serde_json::{json, Value};
use tempfile::TempDir;
use tokio::sync::Semaphore;

type Responder =
    Arc<dyn Fn(&AgentRequest, u32) -> Result<Value, AgentError> + Send + Sync>;

/// CI 的 `%TEMP%` 形如 `C:\Users\RUNNER~1\...`，含 8.3 短名（D9/T7 拒绝样本形态）；
/// 需要经过路径校验的测试输入先 canonicalize 并剥离 `\\?\` 前缀，与其余路径测试夹具一致。
fn long_path(path: &Path) -> String {
    let canonical = std::fs::canonicalize(path).expect("canonicalize 夹具路径");
    let text = canonical.to_string_lossy().to_string();
    #[cfg(windows)]
    if let Some(stripped) = text.strip_prefix(r"\\?\") {
        return stripped.to_string();
    }
    text
}

struct TestAgent {
    calls: Arc<Mutex<HashMap<String, u32>>>,
    log: Arc<Mutex<Vec<(String, u32, String)>>>,
    responder: Responder,
}

impl TestAgent {
    fn new(responder: Responder) -> Self {
        Self {
            calls: Arc::new(Mutex::new(HashMap::new())),
            log: Arc::new(Mutex::new(Vec::new())),
            responder,
        }
    }

    fn call_count(&self, node_id: &str) -> u32 {
        self.calls
            .lock()
            .unwrap()
            .get(node_id)
            .copied()
            .unwrap_or(0)
    }
}

impl AgentExecutor for TestAgent {
    fn execute(
        &self,
        request: AgentRequest,
    ) -> Pin<Box<dyn std::future::Future<Output = Result<AgentOutcome, AgentError>> + Send + '_>> {
        let attempt = {
            let mut calls = self.calls.lock().unwrap();
            let count = calls.entry(request.node_id.clone()).or_insert(0);
            *count += 1;
            *count
        };
        self.log.lock().unwrap().push((
            request.node_id.clone(),
            attempt,
            request.prompt.clone(),
        ));
        let responder = Arc::clone(&self.responder);
        Box::pin(async move {
            if request.cancel.load(Ordering::SeqCst) {
                return Err(AgentError::new("cancelled", "cancelled", false));
            }
            let output = responder(&request, attempt)?;
            Ok(AgentOutcome {
                output,
                session_id: Some(request.session_id.clone()),
            })
        })
    }
}

struct CancelAwareAgent {
    started: Arc<AtomicUsize>,
}

impl AgentExecutor for CancelAwareAgent {
    fn execute(
        &self,
        request: AgentRequest,
    ) -> Pin<Box<dyn std::future::Future<Output = Result<AgentOutcome, AgentError>> + Send + '_>> {
        let started = Arc::clone(&self.started);
        Box::pin(async move {
            started.fetch_add(1, Ordering::SeqCst);
            loop {
                if request.cancel.load(Ordering::SeqCst) {
                    return Err(AgentError::new("cancelled", "cancelled by test", false));
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
    }
}

struct GateAgent {
    started: Arc<Mutex<Vec<String>>>,
    permits: Arc<Semaphore>,
}

impl AgentExecutor for GateAgent {
    fn execute(
        &self,
        request: AgentRequest,
    ) -> Pin<Box<dyn std::future::Future<Output = Result<AgentOutcome, AgentError>> + Send + '_>> {
        let started = Arc::clone(&self.started);
        let permits = Arc::clone(&self.permits);
        Box::pin(async move {
            started
                .lock()
                .unwrap()
                .push(request.workflow_run_id.clone());
            let permit = permits.acquire().await.unwrap();
            permit.forget();
            if request.cancel.load(Ordering::SeqCst) {
                return Err(AgentError::new("cancelled", "cancelled", false));
            }
            Ok(AgentOutcome {
                output: json!({"content": "gate-ok"}),
                session_id: Some(request.session_id.clone()),
            })
        })
    }
}

struct FakeBackend;

impl IpcBackend for FakeBackend {
    fn session_create(&self, _request: &SessionCreateRequest) -> Result<Value, IpcError> {
        Ok(json!({ "id": ulid::Ulid::new().to_string() }))
    }
}

struct BlockingSignalBackend {
    handle: tokio::runtime::Handle,
}

impl IpcBackend for BlockingSignalBackend {
    fn session_create(&self, _request: &SessionCreateRequest) -> Result<Value, IpcError> {
        let (sender, receiver) = std::sync::mpsc::channel();
        self.handle.spawn(async move {
            let _ = sender.send(());
        });
        receiver
            .recv_timeout(Duration::from_secs(3))
            .map_err(|_| IpcError::internal("runtime worker blocked during session_create"))?;
        Ok(json!({ "id": ulid::Ulid::new().to_string() }))
    }
}

fn approval_graph_with_action(
    workspace_id: &str,
    action: &str,
    timeout_minutes: Option<f64>,
) -> Value {
    let mut graph = base_graph("审批动作", workspace_id, "serial", true);
    graph["nodes"] = json!([
        trigger_node("t1", json!({"kind": "task", "entry_label": "入口"})),
        bot_node("write", "写作 BOT", Vec::new(), 0, 10),
        approval_node("check", 2, timeout_minutes, action),
        bot_node("publish", "发布 BOT", Vec::new(), 0, 10),
        {"id": "out", "type": "output", "title": "交付", "position": pos(), "deliverables": []}
    ]);
    graph["edges"] = json!([
        edge("e1", "t1", "out", "write", "in", "trigger"),
        edge("e2", "write", "out", "check", "in", "draft"),
        edge("e3", "check", "out", "publish", "in", "draft"),
        edge("e4", "publish", "out", "out", "in", "publish")
    ]);
    graph
}

async fn wait_for_runtime_status(
    runtime: &Arc<WorkflowV2Runtime>,
    reads: &ReadPool,
    run_id: &str,
    expected: &[&str],
) -> WorkflowRunV2Record {
    for _ in 0..300 {
        let _ = runtime.tick().await;
        if let Ok(Some(run)) = reads.workflow_run_v2(run_id).await {
            if expected.contains(&run.status.as_str()) {
                return run;
            }
        }
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    panic!("运行 {run_id} 未到达预期状态 {expected:?}");
}

async fn pending_approval(reads: &ReadPool, run_id: &str) -> (String, i64) {
    let approvals = reads.approvals_v2(run_id).await.unwrap();
    let pending = approvals
        .into_iter()
        .find(|item| item.status == "pending")
        .expect("应存在待处理审批");
    (pending.id, pending.version)
}

struct Harness {
    _dir: TempDir,
    _slot: StoreRuntime,
    reads: ReadPool,
    write: WriteQueue,
    clock: Arc<ManualClock>,
    data_dir: PathBuf,
    agent: Arc<TestAgent>,
    control: Arc<WorkflowControlBackend>,
    runtime: Arc<WorkflowV2Runtime>,
}

impl Harness {
    async fn new(responder: Responder) -> Self {
        let test_agent = Arc::new(TestAgent::new(responder));
        let executor: Arc<dyn AgentExecutor> = test_agent.clone();
        Self::build(test_agent, executor).await
    }

    async fn new_with_executor(executor: Arc<dyn AgentExecutor>) -> Self {
        let dummy = Arc::new(TestAgent::new(Arc::new(|_: &AgentRequest, _: u32| {
            Ok(json!({}))
        })));
        Self::build(dummy, executor).await
    }

    async fn build(test_agent: Arc<TestAgent>, executor: Arc<dyn AgentExecutor>) -> Self {
        let dir = tempfile::Builder::new()
            .prefix("aether-workflow-v2-")
            .tempdir()
            .unwrap();
        let slot = StoreRuntime::open(
            dir.path().join("aether.db"),
            WriteQueueConfig::default(),
            &tokio::runtime::Handle::current(),
        )
        .unwrap();
        let reads = slot.reads().clone();
        let write = slot.queue().clone();
        let clock = Arc::new(ManualClock::new(1_800_000_000_000));
        let seed_now = clock.now_ms();
        write
            .execute(StoreCommand::EnsureRuntime {
                runtime: aether_core::Runtime {
                    id: aether_core::RuntimeId::new("mock").unwrap(),
                    name: "Mock".to_owned(),
                    kind: "mock".to_owned(),
                    version: "0.1.0".to_owned(),
                    protocol: "1.0".to_owned(),
                    capabilities: Vec::new(),
                    endpoint: None,
                    config: json!({}),
                    status: aether_core::RuntimeStatus::Ready,
                    status_reason: None,
                    last_seen_at: None,
                    created_at: seed_now,
                    updated_at: seed_now,
                },
            })
            .await
            .unwrap();
        let data_dir = dir.path().join("data");
        std::fs::create_dir_all(&data_dir).unwrap();
        let control = WorkflowControlBackend::new(
            Arc::new(FakeBackend),
            reads.clone(),
            write.clone(),
            clock.clone(),
            tokio::runtime::Handle::current(),
        )
        .with_v2_engine(executor, data_dir.clone());
        let runtime = control.v2_runtime().unwrap();
        Self {
            _dir: dir,
            _slot: slot,
            reads,
            write,
            clock,
            data_dir,
            agent: test_agent,
            control: Arc::new(control),
            runtime,
        }
    }

    /// 在同一数据库上构造一个新的运行引擎（模拟 daemon 重启后的新进程）。
    async fn restarted_runtime(&self) -> Arc<WorkflowV2Runtime> {
        let dummy = Arc::new(TestAgent::new(Arc::new(|_: &AgentRequest, _: u32| {
            Ok(json!({"content": "restarted"}))
        })));
        let executor: Arc<dyn AgentExecutor> = dummy;
        let engine = Arc::new(aether_app::workflow::v2_engine::WorkflowV2Engine::new(
            self.reads.clone(),
            self.write.clone(),
            executor,
            self.clock.clone(),
            self.data_dir.clone(),
        ));
        Arc::new(WorkflowV2Runtime::new(
            self.reads.clone(),
            self.write.clone(),
            engine,
            self.clock.clone(),
            self.data_dir.clone(),
            Arc::new(FakeBackend),
        ))
    }

    async fn create_workflow(&self, name: &str, definition: Value) -> String {
        let result = self
            .control
            .workflow_create(&WorkflowCreateRequest {
                name: name.to_owned(),
                description: None,
                definition,
                is_template: None,
            })
            .unwrap();
        result["workflow_id"].as_str().unwrap().to_owned()
    }

    async fn seed_workspace(&self, root: &str) -> String {
        let id = ulid::Ulid::new().to_string();
        let now = self.clock.now_ms();
        let workspace = aether_core::Workspace::local(
            aether_core::WorkspaceId::new(id.clone()).unwrap(),
            "test-ws",
            root,
            now,
            now,
        );
        self.write
            .execute(StoreCommand::UpsertWorkspace { workspace })
            .await
            .unwrap();
        id
    }

    async fn wait_run_status(&self, run_id: &str, expected: &[&str]) -> WorkflowRunV2Record {
        for _ in 0..300 {
            let _ = self.runtime.tick().await;
            if let Ok(Some(run)) = self.reads.workflow_run_v2(run_id).await {
                if expected.contains(&run.status.as_str()) {
                    return run;
                }
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
        let run = self
            .reads
            .workflow_run_v2(run_id)
            .await
            .unwrap()
            .unwrap();
        panic!("运行未到达预期状态：{} ({:?})", run.status, expected);
    }

    async fn start_test_run(
        &self,
        workflow_id: &str,
        entry_node_id: &str,
        workspace_id: &str,
        input: Value,
    ) -> String {
        let started = self
            .control
            .workflow_test_run(&WorkflowTestRunRequest {
                workflow_id: workflow_id.to_owned(),
                expected_version: None,
                entry_node_id: Some(entry_node_id.to_owned()),
                workspace_id: Some(workspace_id.to_owned()),
                input: Some(input),
            })
            .unwrap();
        started["workflow_run_id"].as_str().unwrap().to_owned()
    }
}

fn pos() -> Value {
    json!({"x": 0, "y": 0})
}

fn field(id: &str, name: &str, kind: &str) -> Value {
    json!({"id": id, "name": name, "type": kind, "description": ""})
}

fn trigger_node(id: &str, trigger: Value) -> Value {
    json!({"id": id, "type": "trigger", "title": "入口", "position": pos(), "trigger": trigger})
}

fn bot_node(id: &str, title: &str, fields: Vec<Value>, max_retries: i64, interval_ms: i64) -> Value {
    json!({
        "id": id,
        "type": "bot",
        "title": title,
        "position": pos(),
        "bot_id": "01J0000000000000000000000B",
        "bot_name": title,
        "placeholder": false,
        "allow_workflow": false,
        "overrides": {"prompt": "", "model": "", "timeout_ms": null},
        "retry": {"max_retries": max_retries, "interval_ms": interval_ms},
        "fields": fields,
        "files": []
    })
}

fn edge(id: &str, from: &str, from_port: &str, to: &str, to_port: &str, artifact: &str) -> Value {
    json!({
        "id": id,
        "from_node": from,
        "from_port": from_port,
        "to_node": to,
        "to_port": to_port,
        "artifact": artifact
    })
}

fn base_graph(name: &str, workspace_id: &str, concurrency: &str, enabled: bool) -> Value {
    json!({
        "schema_version": 2,
        "name": name,
        "description": "",
        "workspace_id": workspace_id,
        "concurrency": concurrency,
        "enabled": enabled,
        "nodes": [],
        "edges": [],
        "layout": {"version": 1}
    })
}

fn approval_node(id: &str, max_rework: i64, timeout_minutes: Option<f64>, action: &str) -> Value {
    json!({
        "id": id,
        "type": "approval",
        "title": "人工确认",
        "position": pos(),
        "max_rework": max_rework,
        "timeout_minutes": timeout_minutes,
        "timeout_action": action,
        "timeout_note": "审批超时说明",
        "timeout_target_node_id": null
    })
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn engine_condition_join_loop_retry_and_output_deliverable() {
    let root_dir = tempfile::Builder::new()
        .prefix("aether-v2-ws-")
        .tempdir()
        .unwrap();
    let harness = Harness::new(Arc::new(|request: &AgentRequest, attempt: u32| {
        match request.node_id.as_str() {
            "prep" => Ok(json!({
                "content": "准备好",
                "fields": {"结论": "通过"}
            })),
            "route" => {
                if attempt == 1 {
                    Err(AgentError::new("provider_unreachable", "临时离线", true))
                } else {
                    Ok(json!({"content": "路由完成"}))
                }
            }
            "loop_bot" => {
                let round = attempt;
                Ok(json!({
                    "content": format!("第 {round} 轮"),
                    "fields": {"继续": if round >= 2 { "false" } else { "true" }}
                }))
            }
            "else_bot" => panic!("未选中的分支不应执行"),
            other => Err(AgentError::new("unexpected", format!("未知节点 {other}"), false)),
        }
    }))
    .await;
    let workspace_id = harness.seed_workspace(root_dir.path().to_str().unwrap()).await;
    let mut graph = base_graph("条件汇聚循环", &workspace_id, "serial", true);
    let loop_body_bot = bot_node(
        "loop_bot",
        "循环体 BOT",
        vec![field("cont", "继续", "boolean")],
        0,
        10,
    );
    let loop_node = json!({
        "id": "loop1",
        "type": "loop",
        "title": "循环",
        "position": pos(),
        "max_iterations": 3,
        "exit_condition": {
            "kind": "group",
            "combinator": "all",
            "items": [{
                "kind": "leaf",
                "field": {"node_id": "loop_bot", "field_id": "cont"},
                "operator": "is_false",
                "value": ""
            }]
        },
        "body": {
            "nodes": [loop_body_bot],
            "edges": []
        }
    });
    graph["nodes"] = json!([
        trigger_node("t1", json!({"kind": "task", "entry_label": "入口"})),
        bot_node("prep", "准备 BOT", vec![field("result", "结论", "text")], 0, 10),
        {
            "id": "cond",
            "type": "condition",
            "title": "条件",
            "position": pos(),
            "branches": [{
                "id": "yes",
                "label": "通过",
                "condition": {
                    "kind": "group",
                    "combinator": "all",
                    "items": [{
                        "kind": "leaf",
                        "field": {"node_id": "prep", "field_id": "result"},
                        "operator": "eq",
                        "value": "通过"
                    }]
                }
            }]
        },
        bot_node("route", "路由 BOT", Vec::new(), 1, 10),
        bot_node("else_bot", "未选中 BOT", Vec::new(), 0, 10),
        {"id": "join", "type": "join", "title": "汇聚", "position": pos(), "mode": "all"},
        loop_node,
        {
            "id": "out",
            "type": "output",
            "title": "交付",
            "position": pos(),
            "deliverables": [{"edge_id": "e_loop_out", "name": "最终报告.txt"}]
        }
    ]);
    graph["edges"] = json!([
        edge("e1", "t1", "out", "prep", "in", "trigger"),
        edge("e2", "prep", "out", "cond", "in", "prep"),
        edge("e3", "cond", "yes", "route", "in", "prep"),
        edge("e4", "cond", "else", "else_bot", "in", "prep"),
        edge("e5", "route", "out", "join", "in", "route"),
        edge("e6", "else_bot", "out", "join", "in", "else_bot"),
        edge("e7", "join", "out", "loop1", "in", "join"),
        edge("e_loop_out", "loop1", "out", "out", "in", "loop")
    ]);
    let workflow_id = harness.create_workflow("图语义", graph).await;
    let run_id = harness
        .start_test_run(&workflow_id, "t1", &workspace_id, json!({"text": "hi"}))
        .await;
    let run = harness.wait_run_status(&run_id, &["succeeded", "failed"]).await;
    assert_eq!(run.status, "succeeded", "run error: {:?}", run.error);
    assert_eq!(harness.agent.call_count("prep"), 1);
    assert_eq!(harness.agent.call_count("route"), 2, "可重试失败应重试一次");
    assert_eq!(harness.agent.call_count("else_bot"), 0);
    assert_eq!(harness.agent.call_count("loop_bot"), 2, "循环按退出条件跑两轮");

    let detail = harness
        .control
        .workflow_run_get(&WorkflowRunGetRequest {
            workflow_run_id: run_id.clone(),
            include_nodes: Some(true),
        })
        .unwrap();
    let artifacts = detail["artifacts"].as_array().unwrap();
    assert_eq!(artifacts.len(), 1);
    assert_eq!(artifacts[0]["name"], json!("最终报告.txt"));
    assert_eq!(artifacts[0]["final"], json!(true));
    let logs = detail["logs"].as_array().unwrap();
    assert!(logs.len() > 3, "运行日志应包含节点、重试、交付与终态记录");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn engine_retry_exhaustion_and_failure_terminates_run() {
    let root_dir = tempfile::Builder::new()
        .prefix("aether-v2-ws-")
        .tempdir()
        .unwrap();
    let harness = Harness::new(Arc::new(|request: &AgentRequest, _attempt: u32| {
        match request.node_id.as_str() {
            "boom" => Err(AgentError::new("provider_unreachable", "模型离线", true)),
            other => Err(AgentError::new("unexpected", format!("未知节点 {other}"), false)),
        }
    }))
    .await;
    let workspace_id = harness.seed_workspace(root_dir.path().to_str().unwrap()).await;
    let mut graph = base_graph("失败重试", &workspace_id, "serial", true);
    graph["nodes"] = json!([
        trigger_node("t1", json!({"kind": "task", "entry_label": "入口"})),
        bot_node("boom", "离线 BOT", Vec::new(), 1, 10),
        bot_node("after", "后继 BOT", Vec::new(), 0, 10),
        {"id": "out", "type": "output", "title": "交付", "position": pos(), "deliverables": []}
    ]);
    graph["edges"] = json!([
        edge("e1", "t1", "out", "boom", "in", "trigger"),
        edge("e2", "boom", "out", "after", "in", "boom"),
        edge("e3", "after", "out", "out", "in", "after")
    ]);
    let workflow_id = harness.create_workflow("重试耗尽", graph).await;
    let run_id = harness
        .start_test_run(&workflow_id, "t1", &workspace_id, json!({}))
        .await;
    let run = harness.wait_run_status(&run_id, &["failed", "succeeded"]).await;
    assert_eq!(run.status, "failed");
    assert!(run.error.unwrap().contains("模型离线"));
    assert_eq!(harness.agent.call_count("boom"), 2);
    assert_eq!(harness.agent.call_count("after"), 0, "失败后不得继续后继节点");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn approval_approve_rework_reject_and_timeout() {
    let root_dir = tempfile::Builder::new()
        .prefix("aether-v2-ws-")
        .tempdir()
        .unwrap();
    let harness = Harness::new(Arc::new(|request: &AgentRequest, _attempt: u32| {
        match request.node_id.as_str() {
            "write" => Ok(json!({"content": "初稿"})),
            "publish" => Ok(json!({"content": "发布"})),
            other => Err(AgentError::new("unexpected", format!("未知节点 {other}"), false)),
        }
    }))
    .await;
    let workspace_id = harness.seed_workspace(root_dir.path().to_str().unwrap()).await;
    let mut graph = base_graph("人工确认流程", &workspace_id, "serial", true);
    graph["nodes"] = json!([
        trigger_node("t1", json!({"kind": "task", "entry_label": "入口"})),
        bot_node("write", "写作 BOT", Vec::new(), 0, 10),
        approval_node("check", 1, Some(1.0), "fail"),
        bot_node("publish", "发布 BOT", Vec::new(), 0, 10),
        {"id": "out", "type": "output", "title": "交付", "position": pos(), "deliverables": []}
    ]);
    graph["edges"] = json!([
        edge("e1", "t1", "out", "write", "in", "trigger"),
        edge("e2", "write", "out", "check", "in", "draft"),
        edge("e3", "check", "out", "publish", "in", "draft"),
        edge("e4", "publish", "out", "out", "in", "publish")
    ]);
    let workflow_id = harness.create_workflow("审批", graph).await;

    // 1) 通过后只唤醒一次后继。
    let run_id = harness
        .start_test_run(&workflow_id, "t1", &workspace_id, json!({}))
        .await;
    let waiting = harness
        .wait_run_status(&run_id, &["waiting_approval", "failed"])
        .await;
    assert_eq!(waiting.status, "waiting_approval");
    let approvals = harness.reads.approvals_v2(&run_id).await.unwrap();
    assert_eq!(approvals.len(), 1);
    let approval_id = approvals[0].id.clone();
    let resolved = harness
        .control
        .workflow_approval_resolve(&WorkflowApprovalResolveRequest {
            approval_id: approval_id.clone(),
            expected_version: 1,
            decision: "approve".to_owned(),
            note: Some("同意".to_owned()),
            rework_target: None,
        })
        .unwrap();
    assert_eq!(resolved["status"], json!("approved"));
    // 重复决定只首笔生效。
    let duplicate = harness.control.workflow_approval_resolve(&WorkflowApprovalResolveRequest {
        approval_id,
        expected_version: 1,
        decision: "reject".to_owned(),
        note: None,
        rework_target: None,
    });
    assert!(duplicate.is_err());
    let run = harness
        .wait_run_status(&run_id, &["succeeded", "failed", "rejected"])
        .await;
    assert_eq!(run.status, "succeeded");
    assert_eq!(harness.agent.call_count("publish"), 1);

    // 2) 打回：保留历史并重跑上游 BOT，达到上限后拒绝继续打回。
    let run_id = harness
        .start_test_run(&workflow_id, "t1", &workspace_id, json!({}))
        .await;
    harness
        .wait_run_status(&run_id, &["waiting_approval", "failed"])
        .await;
    let first = harness.reads.approvals_v2(&run_id).await.unwrap()[0].clone();
    let reworked = harness
        .control
        .workflow_approval_resolve(&WorkflowApprovalResolveRequest {
            approval_id: first.id.clone(),
            expected_version: 1,
            decision: "rework".to_owned(),
            note: Some("请补充数据来源".to_owned()),
            rework_target: Some("write".to_owned()),
        })
        .unwrap();
    assert_eq!(reworked["status"], json!("reworked"));
    let mut second_pending = None;
    for _ in 0..300 {
        let _ = harness.runtime.tick().await;
        let approvals = harness.reads.approvals_v2(&run_id).await.unwrap();
        if approvals.iter().any(|item| item.status == "pending" && item.id != first.id) {
            second_pending = Some(approvals);
            break;
        }
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    let approvals = second_pending.expect("打回后应重新发起确认");
    assert_eq!(approvals.len(), 2);
    assert_eq!(harness.agent.call_count("write"), 3);
    assert!(harness
        .agent
        .log
        .lock()
        .unwrap()
        .iter()
        .any(|(node, _, prompt)| node == "write" && prompt.contains("请补充数据来源")));
    let pending = approvals
        .iter()
        .find(|item| item.status == "pending")
        .unwrap()
        .clone();
    let over_limit = harness.control.workflow_approval_resolve(&WorkflowApprovalResolveRequest {
        approval_id: pending.id.clone(),
        expected_version: pending.version,
        decision: "rework".to_owned(),
        note: Some("再次修改".to_owned()),
        rework_target: Some("write".to_owned()),
    });
    assert!(over_limit.is_err(), "达到打回上限后应拒绝继续打回");
    assert!(over_limit.unwrap_err().message.contains("打回上限"));
    // 非法目标被拒绝。
    let invalid_target = harness.control.workflow_approval_resolve(&WorkflowApprovalResolveRequest {
        approval_id: pending.id.clone(),
        expected_version: pending.version,
        decision: "rework".to_owned(),
        note: Some("非法目标".to_owned()),
        rework_target: Some("publish".to_owned()),
    });
    assert!(invalid_target.is_err());
    // 否决后运行记为 rejected。
    harness
        .control
        .workflow_approval_resolve(&WorkflowApprovalResolveRequest {
            approval_id: pending.id,
            expected_version: pending.version,
            decision: "reject".to_owned(),
            note: Some("方向不对".to_owned()),
            rework_target: None,
        })
        .unwrap();
    let rejected = harness
        .wait_run_status(&run_id, &["rejected", "failed", "succeeded"])
        .await;
    assert_eq!(rejected.status, "rejected");
    assert!(rejected.error.unwrap().contains("方向不对"));

    // 3) 超时按失败处理。
    let run_id = harness
        .start_test_run(&workflow_id, "t1", &workspace_id, json!({}))
        .await;
    harness
        .wait_run_status(&run_id, &["waiting_approval", "failed"])
        .await;
    harness.clock.advance(120_000);
    let timed_out = harness
        .wait_run_status(&run_id, &["failed", "rejected", "succeeded"])
        .await;
    assert_eq!(timed_out.status, "failed");
    assert!(timed_out.error.unwrap().contains("超时"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn schedule_missed_dedupe_and_disabled_do_not_count_missed() {
    let root_dir = tempfile::Builder::new()
        .prefix("aether-v2-ws-")
        .tempdir()
        .unwrap();
    let harness = Harness::new(Arc::new(|_request: &AgentRequest, _attempt: u32| {
        Ok(json!({"content": "定时完成"}))
    }))
    .await;
    let workspace_id = harness.seed_workspace(root_dir.path().to_str().unwrap()).await;
    let mut graph = base_graph("定时流程", &workspace_id, "serial", true);
    graph["nodes"] = json!([
        trigger_node("sched", json!({"kind": "schedule", "expression": "0 9 * * *"})),
        bot_node("run", "执行 BOT", Vec::new(), 0, 10),
        {"id": "out", "type": "output", "title": "交付", "position": pos(), "deliverables": []}
    ]);
    graph["edges"] = json!([
        edge("e1", "sched", "out", "run", "in", "trigger"),
        edge("e2", "run", "out", "out", "in", "run")
    ]);
    let workflow_id = harness.create_workflow("定时", graph.clone()).await;
    let trigger = harness
        .reads
        .workflow_triggers_v2(Some(&workflow_id))
        .await
        .unwrap()
        .remove(0);
    assert!(trigger.enabled);
    let due_at = trigger.next_due_at.unwrap();
    assert!(due_at > harness.clock.now_ms());
    // 首次 tick 只做启动恢复（此时未到期，不产生 missed）。
    harness.runtime.tick().await.unwrap();
    // 到达计划时刻后正常命中一次。
    harness.clock.set(due_at + 1_000);
    harness.runtime.tick().await.unwrap();
    let runs = harness
        .reads
        .workflow_runs_v2(Some(&workflow_id), &[], 20, 0)
        .await
        .unwrap();
    assert_eq!(runs.len(), 1, "正常到期应入队一次");
    harness
        .wait_run_status(&runs[0].id, &["succeeded", "failed"])
        .await;
    let next_trigger = harness
        .reads
        .workflow_triggers_v2(Some(&workflow_id))
        .await
        .unwrap()
        .remove(0);
    let next_due = next_trigger.next_due_at.unwrap();
    assert!(next_due > harness.clock.now_ms());
    let logs = harness
        .reads
        .trigger_logs_v2(Some(&workflow_id), 50)
        .await
        .unwrap();
    assert!(logs.iter().any(|log| log.status == "enqueued"));

    // 同一本地分钟重复投递只记录 duplicate，不再入队。
    let advance = harness.write.clone();
    let mut second = next_trigger.clone();
    second.next_due_at = Some(next_due);
    advance
        .execute(StoreCommand::WorkflowV2 {
            command: WorkflowV2Command::InsertTriggerLogIfAbsent {
                log: aether_store::WorkflowTriggerLogRecord {
                    id: ulid::Ulid::new().to_string(),
                    workflow_id: workflow_id.clone(),
                    entry_node_id: "sched".to_owned(),
                    source_kind: "schedule".to_owned(),
                    source_key: next_due.to_string(),
                    task_dedupe_key: None,
                    status: "enqueued".to_owned(),
                    run_id: None,
                    reason: None,
                    created_at: next_due,
                },
            },
        })
        .await
        .unwrap();
    harness.clock.set(next_due + 1_000);
    harness.runtime.tick().await.unwrap();
    let runs_after_dup = harness
        .reads
        .workflow_runs_v2(Some(&workflow_id), &[], 20, 0)
        .await
        .unwrap();
    assert_eq!(runs_after_dup.len(), 1, "重复本地分钟不得产生第二次运行");
    let logs = harness
        .reads
        .trigger_logs_v2(Some(&workflow_id), 100)
        .await
        .unwrap();

    // 停机跨过多个计划时刻：记录 missed 且不补跑，游标推进到未来。
    let trigger = harness
        .reads
        .workflow_triggers_v2(Some(&workflow_id))
        .await
        .unwrap()
        .remove(0);
    let due2 = trigger.next_due_at.unwrap();
    harness.clock.set(due2 + 3 * 60 * 60 * 1000);
    let before_missed = logs.iter().filter(|log| log.status == "missed").count();
    harness.runtime.tick().await.unwrap();
    let runs_after_miss = harness
        .reads
        .workflow_runs_v2(Some(&workflow_id), &[], 20, 0)
        .await
        .unwrap();
    assert_eq!(runs_after_miss.len(), 1, "错过的定时不补跑");
    let logs = harness
        .reads
        .trigger_logs_v2(Some(&workflow_id), 200)
        .await
        .unwrap();
    assert!(logs.iter().filter(|log| log.status == "missed").count() > before_missed);
    let after_trigger = harness
        .reads
        .workflow_triggers_v2(Some(&workflow_id))
        .await
        .unwrap()
        .remove(0);
    assert!(after_trigger.next_due_at.unwrap() > harness.clock.now_ms());

    // 停用期间不统计漏跑；重新启用后从当前时刻计算下一次。
    let mut disabled = graph.clone();
    disabled["enabled"] = json!(false);
    let disabled_id = harness.create_workflow("停用定时", disabled).await;
    let disabled_trigger = harness
        .reads
        .workflow_triggers_v2(Some(&disabled_id))
        .await
        .unwrap()
        .remove(0);
    assert!(!disabled_trigger.enabled);
    assert!(disabled_trigger.next_due_at.is_none());
    harness.clock.advance(3 * 24 * 60 * 60 * 1000);
    harness.runtime.tick().await.unwrap();
    let logs = harness
        .reads
        .trigger_logs_v2(Some(&disabled_id), 50)
        .await
        .unwrap();
    assert!(logs.is_empty(), "停用期间不记录漏跑");
    let mut reenabled_graph = graph.clone();
    reenabled_graph["enabled"] = json!(true);
    let updated = harness
        .control
        .workflow_update(&WorkflowUpdateRequest {
            workflow_id: disabled_id.clone(),
            expected_version: 1,
            name: None,
            description: None,
            definition: Some(reenabled_graph),
            is_template: None,
        })
        .unwrap();
    assert_eq!(updated["version"], json!(2));
    let reenabled_trigger = harness
        .reads
        .workflow_triggers_v2(Some(&disabled_id))
        .await
        .unwrap()
        .remove(0);
    assert!(reenabled_trigger.enabled);
    assert!(
        reenabled_trigger.next_due_at.unwrap() > harness.clock.now_ms(),
        "重新启用后应从当前时刻重算下一次计划，不补跑停用期间"
    );
    harness.runtime.tick().await.unwrap();
    let logs_after_enable = harness
        .reads
        .trigger_logs_v2(Some(&disabled_id), 50)
        .await
        .unwrap();
    assert!(logs_after_enable.is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn board_task_binding_due_drag_failure_and_migration() {
    let root_dir = tempfile::Builder::new()
        .prefix("aether-v2-ws-")
        .tempdir()
        .unwrap();
    let harness = Harness::new(Arc::new(|request: &AgentRequest, _attempt: u32| {
        match request.node_id.as_str() {
            "task_bot" => Ok(json!({"content": format!("处理任务 {:?}", request.input.get("title"))})),
            other => Err(AgentError::new("unexpected", format!("未知节点 {other}"), false)),
        }
    }))
    .await;
    let workspace_id = harness.seed_workspace(root_dir.path().to_str().unwrap()).await;
    let mut graph = base_graph("任务流程", &workspace_id, "serial", true);
    graph["nodes"] = json!([
        trigger_node("task_in", json!({"kind": "task", "entry_label": "默认入口"})),
        bot_node("task_bot", "任务 BOT", Vec::new(), 0, 10),
        {"id": "out", "type": "output", "title": "交付", "position": pos(), "deliverables": []}
    ]);
    graph["edges"] = json!([
        edge("e1", "task_in", "out", "task_bot", "in", "trigger"),
        edge("e2", "task_bot", "out", "out", "in", "task_bot")
    ]);
    let workflow_id = harness.create_workflow("任务流程", graph.clone()).await;

    // 新建只绑定不自动启动。
    let saved = harness
        .control
        .board_task_save(&BoardTaskSaveRequest {
            task_id: None,
            expected_version: None,
            title: "写周报".to_owned(),
            content: "覆盖本周进展".to_owned(),
            project: "默认项目".to_owned(),
            start_at: None,
            end_at: None,
            binding: Some(BoardTaskBindingInput {
                kind: "workflow".to_owned(),
                id: workflow_id.clone(),
                name: "任务流程".to_owned(),
                entry_node_id: Some("task_in".to_owned()),
            }),
            status: Some("unscheduled".to_owned()),
        })
        .unwrap();
    let task_id = saved["task_id"].as_str().unwrap().to_owned();
    assert_eq!(saved["status"], json!("unscheduled"));
    assert!(harness
        .reads
        .workflow_runs_v2(Some(&workflow_id), &[], 10, 0)
        .await
        .unwrap()
        .is_empty());

    // 拖到待执行：入队并启动，完成后回写 done 与运行链接。
    let moved = harness
        .control
        .board_task_move(&BoardTaskMoveRequest {
            task_id: task_id.clone(),
            expected_version: 1,
            status: "queued".to_owned(),
        })
        .unwrap();
    assert_eq!(moved["status"], json!("queued"));
    let run_id = moved["current_run_id"].as_str().unwrap().to_owned();
    let run = harness.wait_run_status(&run_id, &["succeeded", "failed"]).await;
    assert_eq!(run.status, "succeeded", "run error: {:?}", run.error);
    for _ in 0..100 {
        let task = harness.reads.board_task(&task_id).await.unwrap().unwrap();
        if task.status == "done" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    let listed = harness
        .control
        .board_task_list(&BoardTaskListRequest { include_terminal: None })
        .unwrap();
    let item = listed["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["task_id"] == json!(task_id))
        .unwrap()
        .clone();
    assert_eq!(item["status"], json!("done"));
    assert_eq!(item["last_run_id"], json!(run_id));
    assert!(item["current_run_id"].is_null());
    assert!(item["last_result"].as_str().unwrap().contains("运行成功"));

    // 同状态重复移动无副作用；旧版本冲突被拒绝。
    let same = harness
        .control
        .board_task_move(&BoardTaskMoveRequest {
            task_id: task_id.clone(),
            expected_version: item["version"].as_i64().unwrap(),
            status: "done".to_owned(),
        })
        .unwrap();
    assert_eq!(same["version"], item["version"]);
    let stale = harness.control.board_task_move(&BoardTaskMoveRequest {
        task_id: task_id.clone(),
        expected_version: 1,
        status: "queued".to_owned(),
    });
    assert!(stale.is_err());

    // 到达 startAt：由后端时钟判定到期，只入队一次。
    let now = harness.clock.now_ms();
    let parts = local_parts_with_offset(now, local_offset_minutes());
    let start_at = format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}",
        parts.year, parts.month, parts.day, parts.hour, parts.minute
    );
    let due_saved = harness
        .control
        .board_task_save(&BoardTaskSaveRequest {
            task_id: None,
            expected_version: None,
            title: "到期任务".to_owned(),
            content: "".to_owned(),
            project: "项目".to_owned(),
            start_at: Some(start_at),
            end_at: None,
            binding: Some(BoardTaskBindingInput {
                kind: "workflow".to_owned(),
                id: workflow_id.clone(),
                name: "任务流程".to_owned(),
                entry_node_id: None,
            }),
            status: Some("unscheduled".to_owned()),
        })
        .unwrap();
    let due_id = due_saved["task_id"].as_str().unwrap().to_owned();
    harness.clock.advance(1_000);
    harness.runtime.tick().await.unwrap();
    harness.runtime.tick().await.unwrap();
    let due_task = harness.reads.board_task(&due_id).await.unwrap().unwrap();
    assert!(
        matches!(due_task.status.as_str(), "queued" | "in_progress" | "done"),
        "到期任务应入队并开始执行，实际 {}",
        due_task.status
    );
    assert!(due_task.current_run_id.is_some() || due_task.last_run_id.is_some());
    let due_runs: Vec<_> = harness
        .reads
        .workflow_runs_v2(Some(&workflow_id), &[], 20, 0)
        .await
        .unwrap()
        .into_iter()
        .filter(|run| run.task_id.as_deref() == Some(due_id.as_str()))
        .collect();
    assert_eq!(due_runs.len(), 1, "到期扫描只入队一次");
    harness
        .wait_run_status(&due_runs[0].id, &["succeeded", "failed"])
        .await;

    // 绑定到停用工作流：入队被拒，任务记录失败原因且不留排队项。
    let mut disabled = graph.clone();
    disabled["enabled"] = json!(false);
    let disabled_id = harness.create_workflow("停用任务流程", disabled).await;
    let disabled_task = harness
        .control
        .board_task_save(&BoardTaskSaveRequest {
            task_id: None,
            expected_version: None,
            title: "停用绑定".to_owned(),
            content: "".to_owned(),
            project: "".to_owned(),
            start_at: None,
            end_at: None,
            binding: Some(BoardTaskBindingInput {
                kind: "workflow".to_owned(),
                id: disabled_id,
                name: "停用任务流程".to_owned(),
                entry_node_id: None,
            }),
            status: Some("unscheduled".to_owned()),
        })
        .unwrap();
    let disabled_task_id = disabled_task["task_id"].as_str().unwrap().to_owned();
    let failed = harness.control.board_task_move(&BoardTaskMoveRequest {
        task_id: disabled_task_id.clone(),
        expected_version: 1,
        status: "queued".to_owned(),
    });
    assert!(failed.is_err());
    let failed_task = harness
        .reads
        .board_task(&disabled_task_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(failed_task.status, "failed");
    assert!(failed_task
        .failure_reason
        .as_deref()
        .unwrap()
        .contains("未启用"));
    assert!(failed_task.current_run_id.is_none());

    // 普通未绑定任务保留看板拖动行为。
    let manual = harness
        .control
        .board_task_save(&BoardTaskSaveRequest {
            task_id: None,
            expected_version: None,
            title: "手动任务".to_owned(),
            content: "".to_owned(),
            project: "".to_owned(),
            start_at: None,
            end_at: None,
            binding: None,
            status: Some("unscheduled".to_owned()),
        })
        .unwrap();
    let manual_id = manual["task_id"].as_str().unwrap().to_owned();
    let manual_moved = harness
        .control
        .board_task_move(&BoardTaskMoveRequest {
            task_id: manual_id,
            expected_version: 1,
            status: "queued".to_owned(),
        })
        .unwrap();
    assert_eq!(manual_moved["status"], json!("queued"));
    assert!(manual_moved["current_run_id"].is_null());

    // 本地看板迁移：有效绑定保留、失效工作流绑定转为待重绑且不自动启动、重复迁移跳过。
    let missing_workflow = ulid::Ulid::new().to_string();
    let migration = harness
        .control
        .board_task_migrate(&BoardTaskMigrateRequest {
            tasks: vec![
                BoardTaskMigrationItem {
                    local_id: "local-1".to_owned(),
                    title: "迁移有效绑定".to_owned(),
                    content: "内容".to_owned(),
                    project: "项目".to_owned(),
                    start_at: None,
                    end_at: None,
                    binding: Some(BoardTaskBindingInput {
                        kind: "workflow".to_owned(),
                        id: workflow_id.clone(),
                        name: "任务流程".to_owned(),
                        entry_node_id: Some("task_in".to_owned()),
                    }),
                    status: "unscheduled".to_owned(),
                    created_at: 1000,
                    updated_at: 1000,
                },
                BoardTaskMigrationItem {
                    local_id: "local-2".to_owned(),
                    title: "迁移失效绑定".to_owned(),
                    content: "".to_owned(),
                    project: "".to_owned(),
                    start_at: None,
                    end_at: None,
                    binding: Some(BoardTaskBindingInput {
                        kind: "workflow".to_owned(),
                        id: missing_workflow,
                        name: "已删除流程".to_owned(),
                        entry_node_id: None,
                    }),
                    status: "queued".to_owned(),
                    created_at: 1000,
                    updated_at: 1000,
                },
            ],
        })
        .unwrap();
    let results = migration["results"].as_array().unwrap();
    assert_eq!(results.len(), 2);
    assert_eq!(results[0]["ok"], json!(true));
    assert_eq!(results[0]["skipped"], json!(false));
    assert_eq!(results[1]["ok"], json!(true));
    let migrated_tasks = harness.reads.board_tasks().await.unwrap();
    let migrated_invalid = migrated_tasks
        .iter()
        .find(|task| task.external_id.as_deref() == Some("local-2"))
        .unwrap();
    assert_eq!(migrated_invalid.binding_kind.as_deref(), Some("workflow"));
    assert!(migrated_invalid.binding_id.is_none());
    assert_eq!(
        migrated_invalid.binding_name.as_deref(),
        Some("已删除流程")
    );
    assert_eq!(migrated_invalid.status, "unscheduled", "失效绑定不保留排队项");
    assert!(migrated_invalid.failure_reason.is_some());
    assert!(migrated_invalid.current_run_id.is_none());
    let repeat = harness
        .control
        .board_task_migrate(&BoardTaskMigrateRequest {
            tasks: vec![BoardTaskMigrationItem {
                local_id: "local-1".to_owned(),
                title: "迁移有效绑定".to_owned(),
                content: "内容".to_owned(),
                project: "项目".to_owned(),
                start_at: None,
                end_at: None,
                binding: Some(BoardTaskBindingInput {
                    kind: "workflow".to_owned(),
                    id: workflow_id.clone(),
                    name: "任务流程".to_owned(),
                    entry_node_id: Some("task_in".to_owned()),
                }),
                status: "unscheduled".to_owned(),
                created_at: 1000,
                updated_at: 1000,
            }],
        })
        .unwrap();
    assert_eq!(repeat["results"][0]["skipped"], json!(true));
    let migrated_count = harness
        .reads
        .board_tasks()
        .await
        .unwrap()
        .iter()
        .filter(|task| task.external_id.as_deref() == Some("local-1"))
        .count();
    assert_eq!(migrated_count, 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn internal_event_filter_causal_chain_loop_block_and_test_exclusion() {
    let root_dir = tempfile::Builder::new()
        .prefix("aether-v2-ws-")
        .tempdir()
        .unwrap();
    let harness = Harness::new(Arc::new(|_request: &AgentRequest, _attempt: u32| {
        Ok(json!({"content": "事件处理完成"}))
    }))
    .await;
    let workspace_id = harness.seed_workspace(root_dir.path().to_str().unwrap()).await;

    // 事件流程 A：监听用户消息（过滤 role=user）。
    let mut listener = base_graph("用户消息监听", &workspace_id, "serial", true);
    listener["nodes"] = json!([
        trigger_node(
            "ev",
            json!({
                "kind": "event",
                "event_kind": "session_user_message",
                "source_id": null,
                "filter": {"field": "role", "operator": "eq", "value": "user"}
            })
        ),
        bot_node("handle", "处理 BOT", Vec::new(), 0, 10),
        {"id": "out", "type": "output", "title": "交付", "position": pos(), "deliverables": []}
    ]);
    listener["edges"] = json!([
        edge("e1", "ev", "out", "handle", "in", "trigger"),
        edge("e2", "handle", "out", "out", "in", "handle")
    ]);
    let listener_id = harness.create_workflow("监听用户消息", listener).await;

    // 需要真实会话行以解析标题与工作区。
    let session_id = ulid::Ulid::new().to_string();
    let now = harness.clock.now_ms();
    let session = aether_core::Session {
        id: aether_core::SessionId::new(session_id.clone()).unwrap(),
        runtime_id: aether_core::RuntimeId::new("mock").unwrap(),
        workspace_id: Some(aether_core::WorkspaceId::new(workspace_id.clone()).unwrap()),
        parent_session_id: None,
        title: "普通会话".to_owned(),
        status: aether_core::SessionStatus::Idle,
        model: Some("mock".to_owned()),
        thinking_depth: 2,
        permission_mode: aether_core::PermissionMode::WorkspaceWrite,
        bot_id: None,
        session_type: aether_core::SessionType::General,
        bot_name_snapshot: None,
        allowed_bots: Vec::new(),
        bot_delegation_counts: std::collections::BTreeMap::new(),
        system_prompt: None,
        config: json!({}),
        token_usage: aether_core::TokenUsage::default(),
        created_at: now,
        updated_at: now,
        closed_at: None,
    };
    harness
        .write
        .execute(StoreCommand::InsertSession { session })
        .await
        .unwrap();
    harness
        .runtime
        .emit_session_user_message(&session_id, Some(&ulid::Ulid::new().to_string()), "你好")
        .await;
    harness.runtime.tick().await.unwrap();
    // 等待事件运行完成。
    for _ in 0..100 {
        let _ = harness.runtime.tick().await;
        let runs = harness
            .reads
            .workflow_runs_v2(Some(&listener_id), &[], 10, 0)
            .await
            .unwrap();
        if runs.iter().any(|run| run.status == "succeeded") {
            break;
        }
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    let runs = harness
        .reads
        .workflow_runs_v2(Some(&listener_id), &[], 10, 0)
        .await
        .unwrap();
    assert_eq!(runs.len(), 1);
    assert_eq!(runs[0].status, "succeeded");
    assert_eq!(runs[0].source_kind, "event");
    let run_detail = harness
        .control
        .workflow_run_get(&WorkflowRunGetRequest {
            workflow_run_id: runs[0].id.clone(),
            include_nodes: Some(true),
        })
        .unwrap();
    assert_eq!(run_detail["source"], json!("event"));

    // 内部工作流会话（测试/运行锚点/子会话）不进入正式事件管道。
    let internal_session_id = ulid::Ulid::new().to_string();
    let internal_session = aether_core::Session {
        id: aether_core::SessionId::new(internal_session_id.clone()).unwrap(),
        runtime_id: aether_core::RuntimeId::new("mock").unwrap(),
        workspace_id: None,
        parent_session_id: None,
        title: "workflow:wf:node".to_owned(),
        status: aether_core::SessionStatus::Idle,
        model: None,
        thinking_depth: 2,
        permission_mode: aether_core::PermissionMode::WorkspaceWrite,
        bot_id: None,
        session_type: aether_core::SessionType::General,
        bot_name_snapshot: None,
        allowed_bots: Vec::new(),
        bot_delegation_counts: std::collections::BTreeMap::new(),
        system_prompt: None,
        config: json!({}),
        token_usage: aether_core::TokenUsage::default(),
        created_at: now,
        updated_at: now,
        closed_at: None,
    };
    harness
        .write
        .execute(StoreCommand::InsertSession {
            session: internal_session,
        })
        .await
        .unwrap();
    harness
        .runtime
        .emit_session_user_message(&internal_session_id, None, "内部消息")
        .await;
    tokio::time::sleep(Duration::from_millis(30)).await;
    let runs = harness
        .reads
        .workflow_runs_v2(Some(&listener_id), &[], 10, 0)
        .await
        .unwrap();
    assert_eq!(runs.len(), 1, "内部会话消息不得触发");

    // 助手回合结束事件：通过管线信封投递。
    let envelope = EventEnvelope {
        v: aether_core::EVENT_ENVELOPE_VERSION,
        id: EventId::new(ulid::Ulid::new().to_string()).unwrap(),
        session_id: SessionId::new(session_id.clone()).unwrap(),
        run_id: Some(RunId::new(ulid::Ulid::new().to_string()).unwrap()),
        runtime_id: RuntimeId::new("mock").unwrap(),
        seq: 1,
        ts: now,
        payload: EventPayload::MessageCompleted(aether_core::MessageCompletedPayload {
            message: MessageSummary {
                id: aether_core::MessageId::new(ulid::Ulid::new().to_string()).unwrap(),
                session_id: SessionId::new(session_id.clone()).unwrap(),
                run_id: Some(RunId::new(ulid::Ulid::new().to_string()).unwrap()),
                role: MessageRole::Assistant,
                content: "最终答复".to_owned(),
                created_at: now,
            },
            usage: None,
            reasoning: None,
            reasoning_kind: None,
            reasoning_ref: None,
        }),
    };
    let mut assistant_listener = base_graph("助手回合监听", &workspace_id, "serial", true);
    assistant_listener["nodes"] = json!([
        trigger_node(
            "ev",
            json!({
                "kind": "event",
                "event_kind": "assistant_turn_end",
                "filter": {"field": "role", "operator": "eq", "value": "assistant"}
            })
        ),
        bot_node("handle", "处理 BOT", Vec::new(), 0, 10),
        {"id": "out", "type": "output", "title": "交付", "position": pos(), "deliverables": []}
    ]);
    assistant_listener["edges"] = json!([
        edge("e1", "ev", "out", "handle", "in", "trigger"),
        edge("e2", "handle", "out", "out", "in", "handle")
    ]);
    let assistant_wf = harness.create_workflow("监听助手", assistant_listener).await;
    harness.runtime.handle_pipeline_event(&envelope).await;
    for _ in 0..100 {
        let _ = harness.runtime.tick().await;
        let runs = harness
            .reads
            .workflow_runs_v2(Some(&assistant_wf), &[], 10, 0)
            .await
            .unwrap();
        if runs.iter().any(|run| run.status == "succeeded") {
            break;
        }
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    let runs = harness
        .reads
        .workflow_runs_v2(Some(&assistant_wf), &[], 10, 0)
        .await
        .unwrap();
    assert_eq!(runs.len(), 1);

    // 工作流完成事件串联与循环订阅拦截。
    let mut source = base_graph("源流程", &workspace_id, "serial", true);
    source["nodes"] = json!([
        trigger_node("src_t", json!({"kind": "task", "entry_label": "入口"})),
        bot_node("src_bot", "源 BOT", Vec::new(), 0, 10),
        {"id": "out", "type": "output", "title": "交付", "position": pos(), "deliverables": []}
    ]);
    source["edges"] = json!([
        edge("e1", "src_t", "out", "src_bot", "in", "trigger"),
        edge("e2", "src_bot", "out", "out", "in", "src_bot")
    ]);
    let source_id = harness.create_workflow("源流程", source).await;
    let mut first = base_graph("甲流程", &workspace_id, "serial", true);
    first["nodes"] = json!([
        trigger_node("ev_in", json!({"kind": "event", "event_kind": "workflow_run_completed"})),
        bot_node("work", "甲执行 BOT", Vec::new(), 0, 10),
        {"id": "out", "type": "output", "title": "交付", "position": pos(), "deliverables": []}
    ]);
    first["edges"] = json!([
        edge("e1", "ev_in", "out", "work", "in", "trigger"),
        edge("e2", "work", "out", "out", "in", "work")
    ]);
    let first_id = harness.create_workflow("甲", first).await;
    let mut second = base_graph("乙流程", &workspace_id, "serial", true);
    second["nodes"] = json!([
        trigger_node(
            "ev_in",
            json!({
                "kind": "event",
                "event_kind": "workflow_run_completed",
                "filter": {"field": "workflow_id", "operator": "eq", "value": first_id}
            })
        ),
        bot_node("work2", "乙执行 BOT", Vec::new(), 0, 10),
        {"id": "out", "type": "output", "title": "交付", "position": pos(), "deliverables": []}
    ]);
    second["edges"] = json!([
        edge("e1", "ev_in", "out", "work2", "in", "trigger"),
        edge("e2", "work2", "out", "out", "in", "work2")
    ]);
    let second_id = harness.create_workflow("乙", second).await;
    let source_task = harness
        .control
        .board_task_save(&BoardTaskSaveRequest {
            task_id: None,
            expected_version: None,
            title: "触发源流程".to_owned(),
            content: "".to_owned(),
            project: "".to_owned(),
            start_at: None,
            end_at: None,
            binding: Some(BoardTaskBindingInput {
                kind: "workflow".to_owned(),
                id: source_id.clone(),
                name: "源流程".to_owned(),
                entry_node_id: Some("src_t".to_owned()),
            }),
            status: Some("unscheduled".to_owned()),
        })
        .unwrap();
    let source_task_id = source_task["task_id"].as_str().unwrap().to_owned();
    let moved = harness
        .control
        .board_task_move(&BoardTaskMoveRequest {
            task_id: source_task_id,
            expected_version: 1,
            status: "queued".to_owned(),
        })
        .unwrap();
    let source_run_id = moved["current_run_id"].as_str().unwrap().to_owned();
    harness
        .wait_run_status(&source_run_id, &["succeeded", "failed"])
        .await;
    let mut chained = false;
    for _ in 0..300 {
        let _ = harness.runtime.tick().await;
        let a_runs = harness
            .reads
            .workflow_runs_v2(Some(&first_id), &[], 10, 0)
            .await
            .unwrap();
        let b_runs = harness
            .reads
            .workflow_runs_v2(Some(&second_id), &[], 10, 0)
            .await
            .unwrap();
        if a_runs.iter().any(|run| run.status == "succeeded")
            && b_runs.iter().any(|run| run.status == "succeeded")
        {
            chained = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    assert!(chained, "源流程完成应串联甲，甲完成应串联乙");
    let a_runs = harness
        .reads
        .workflow_runs_v2(Some(&first_id), &[], 10, 0)
        .await
        .unwrap();
    let b_runs = harness
        .reads
        .workflow_runs_v2(Some(&second_id), &[], 10, 0)
        .await
        .unwrap();
    assert_eq!(a_runs.len(), 1, "甲只应由源流程触发一次");
    assert_eq!(b_runs.len(), 1, "乙只应由甲触发一次");
    // 乙完成后的完成事件试图再次触发甲，但甲已在因果链中，应被拦截记录。
    let a_logs = harness
        .reads
        .trigger_logs_v2(Some(&first_id), 100)
        .await
        .unwrap();
    assert!(
        a_logs
            .iter()
            .any(|log| log.status == "blocked"
                && log.reason.as_deref().unwrap_or("").contains("循环")),
        "应记录循环订阅拦截：{a_logs:?}"
    );
    assert_eq!(
        harness
            .reads
            .workflow_runs_v2(Some(&first_id), &[], 10, 0)
            .await
            .unwrap()
            .len(),
        1,
        "循环订阅不得再次启动甲"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_run_ignores_disabled_switch_and_does_not_write_trigger_or_task_state() {
    let root_dir = tempfile::Builder::new()
        .prefix("aether-v2-ws-")
        .tempdir()
        .unwrap();
    let harness = Harness::new(Arc::new(|_request: &AgentRequest, _attempt: u32| {
        Ok(json!({"content": "测试完成"}))
    }))
    .await;
    let workspace_id = harness.seed_workspace(root_dir.path().to_str().unwrap()).await;
    let mut graph = base_graph("停用草稿测试", &workspace_id, "serial", false);
    graph["nodes"] = json!([
        trigger_node("t1", json!({"kind": "task", "entry_label": "入口"})),
        bot_node("run", "执行 BOT", Vec::new(), 0, 10),
        {"id": "out", "type": "output", "title": "交付", "position": pos(), "deliverables": []}
    ]);
    graph["edges"] = json!([
        edge("e1", "t1", "out", "run", "in", "trigger"),
        edge("e2", "run", "out", "out", "in", "run")
    ]);
    let workflow_id = harness.create_workflow("停用草稿", graph).await;
    let run_id = harness
        .start_test_run(&workflow_id, "t1", &workspace_id, json!({"sample": true}))
        .await;
    let run = harness.wait_run_status(&run_id, &["succeeded", "failed"]).await;
    assert_eq!(run.status, "succeeded", "run error: {:?}", run.error);
    assert_eq!(run.run_kind, "test");
    assert_eq!(run.source_kind, "test");
    let logs = harness
        .reads
        .trigger_logs_v2(Some(&workflow_id), 20)
        .await
        .unwrap();
    assert!(logs.is_empty(), "测试运行不写正式触发记录");
    let triggers = harness
        .reads
        .workflow_triggers_v2(Some(&workflow_id))
        .await
        .unwrap();
    assert!(triggers.iter().all(|trigger| !trigger.enabled));
    let detail = harness
        .control
        .workflow_run_get(&WorkflowRunGetRequest {
            workflow_run_id: run_id,
            include_nodes: Some(true),
        })
        .unwrap();
    assert_eq!(detail["test_mode"], json!(true));
    assert_eq!(detail["run_kind"], json!("test"));
    let manual = harness.control.workflow_run(&WorkflowRunRequest {
        workflow_id: workflow_id.clone(),
        session_id: ulid::Ulid::new().to_string(),
        input: Some(json!({})),
        priority: None,
    });
    assert!(manual.is_err(), "旧版手动正式运行入口必须拒绝新版工作流");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn approval_timeout_rework_respects_max_rework_then_fails() {
    let root_dir = tempfile::Builder::new()
        .prefix("aether-v2-ws-")
        .tempdir()
        .unwrap();
    let harness = Harness::new(Arc::new(|request: &AgentRequest, _attempt: u32| {
        match request.node_id.as_str() {
            "write" => Ok(json!({"content": "初稿"})),
            "publish" => Ok(json!({"content": "发布"})),
            other => Err(AgentError::new("unexpected", format!("未知节点 {other}"), false)),
        }
    }))
    .await;
    let workspace_id = harness.seed_workspace(root_dir.path().to_str().unwrap()).await;
    let mut graph = base_graph("超时打回", &workspace_id, "serial", true);
    graph["nodes"] = json!([
        trigger_node("t1", json!({"kind": "task", "entry_label": "入口"})),
        bot_node("write", "写作 BOT", Vec::new(), 0, 10),
        approval_node("check", 1, Some(1.0), "rework"),
        bot_node("publish", "发布 BOT", Vec::new(), 0, 10),
        {"id": "out", "type": "output", "title": "交付", "position": pos(), "deliverables": []}
    ]);
    graph["edges"] = json!([
        edge("e1", "t1", "out", "write", "in", "trigger"),
        edge("e2", "write", "out", "check", "in", "draft"),
        edge("e3", "check", "out", "publish", "in", "draft"),
        edge("e4", "publish", "out", "out", "in", "publish")
    ]);
    let workflow_id = harness.create_workflow("超时打回", graph).await;
    let run_id = harness
        .start_test_run(&workflow_id, "t1", &workspace_id, json!({}))
        .await;
    harness
        .wait_run_status(&run_id, &["waiting_approval", "failed"])
        .await;
    assert_eq!(harness.agent.call_count("write"), 1);
    harness.clock.advance(120_000);
    let mut reworked = false;
    for _ in 0..300 {
        let _ = harness.runtime.tick().await;
        let approvals = harness.reads.approvals_v2(&run_id).await.unwrap();
        if approvals.iter().any(|item| item.status == "pending")
            && approvals.iter().any(|item| item.status == "reworked")
        {
            reworked = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    assert!(reworked, "超时打回应重跑上游并重新发起确认");
    assert_eq!(harness.agent.call_count("write"), 2);
    let run = harness.reads.workflow_run_v2(&run_id).await.unwrap().unwrap();
    assert_eq!(run.status, "waiting_approval");
    harness.clock.advance(120_000);
    let failed = harness
        .wait_run_status(&run_id, &["failed", "succeeded"])
        .await;
    assert_eq!(failed.status, "failed");
    assert!(failed.error.unwrap_or_default().contains("上限"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn follow_source_workspace_event_runs_in_source_session_workspace() {
    let root_a = tempfile::Builder::new()
        .prefix("aether-v2-ws-a-")
        .tempdir()
        .unwrap();
    let root_b = tempfile::Builder::new()
        .prefix("aether-v2-ws-b-")
        .tempdir()
        .unwrap();
    let harness = Harness::new(Arc::new(|_request: &AgentRequest, _attempt: u32| {
        Ok(json!({"content": "跟随来源完成"}))
    }))
    .await;
    let workspace_a = harness.seed_workspace(root_a.path().to_str().unwrap()).await;
    let workspace_b = harness.seed_workspace(root_b.path().to_str().unwrap()).await;
    let mut graph = base_graph("跟随来源", &workspace_a, "serial", true);
    graph["nodes"] = json!([
        trigger_node(
            "ev",
            json!({
                "kind": "event",
                "event_kind": "session_user_message",
                "follow_source_workspace": true
            })
        ),
        bot_node("work", "执行 BOT", Vec::new(), 0, 10),
        {"id": "out", "type": "output", "title": "交付", "position": pos(), "deliverables": []}
    ]);
    graph["edges"] = json!([
        edge("e1", "ev", "out", "work", "in", "trigger"),
        edge("e2", "work", "out", "out", "in", "work")
    ]);
    let workflow_id = harness.create_workflow("跟随来源工作区", graph).await;
    let session_id = ulid::Ulid::new().to_string();
    let now = harness.clock.now_ms();
    let session = aether_core::Session {
        id: SessionId::new(session_id.clone()).unwrap(),
        runtime_id: RuntimeId::new("mock").unwrap(),
        workspace_id: Some(aether_core::WorkspaceId::new(workspace_b.clone()).unwrap()),
        parent_session_id: None,
        title: "来源会话".to_owned(),
        status: aether_core::SessionStatus::Idle,
        model: None,
        thinking_depth: 2,
        permission_mode: aether_core::PermissionMode::WorkspaceWrite,
        bot_id: None,
        session_type: aether_core::SessionType::General,
        bot_name_snapshot: None,
        allowed_bots: Vec::new(),
        bot_delegation_counts: std::collections::BTreeMap::new(),
        system_prompt: None,
        config: json!({}),
        token_usage: aether_core::TokenUsage::default(),
        created_at: now,
        updated_at: now,
        closed_at: None,
    };
    harness
        .write
        .execute(StoreCommand::InsertSession { session })
        .await
        .unwrap();
    harness
        .runtime
        .emit_session_user_message(&session_id, Some(&ulid::Ulid::new().to_string()), "触发")
        .await;
    let mut run = None;
    for _ in 0..300 {
        let _ = harness.runtime.tick().await;
        let runs = harness
            .reads
            .workflow_runs_v2(Some(&workflow_id), &[], 10, 0)
            .await
            .unwrap();
        if let Some(found) = runs.first() {
            if found.status == "succeeded" {
                run = Some(found.clone());
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    let run = run.expect("事件运行应完成");
    assert_eq!(run.workspace_id.as_deref(), Some(workspace_b.as_str()));
    assert_eq!(
        run.workspace_root.as_deref(),
        Some(root_b.path().to_str().unwrap())
    );
    assert_ne!(run.workspace_id.as_deref(), Some(workspace_a.as_str()));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cancel_covers_queued_waiting_approval_and_running_task_callback() {
    let root_dir = tempfile::Builder::new()
        .prefix("aether-v2-ws-")
        .tempdir()
        .unwrap();
    let harness = Harness::new(Arc::new(|_request: &AgentRequest, _attempt: u32| {
        Ok(json!({"content": "ok"}))
    }))
    .await;
    let workspace_id = harness.seed_workspace(root_dir.path().to_str().unwrap()).await;
    let mut simple = base_graph("取消队列", &workspace_id, "serial", true);
    simple["nodes"] = json!([
        trigger_node("t1", json!({"kind": "task", "entry_label": "入口"})),
        bot_node("work", "工作 BOT", Vec::new(), 0, 10),
        {"id": "out", "type": "output", "title": "交付", "position": pos(), "deliverables": []}
    ]);
    simple["edges"] = json!([
        edge("e1", "t1", "out", "work", "in", "trigger"),
        edge("e2", "work", "out", "out", "in", "work")
    ]);
    let workflow_id = harness.create_workflow("取消队列", simple).await;
    let queued_run = harness
        .start_test_run(&workflow_id, "t1", &workspace_id, json!({}))
        .await;
    let cancelled = harness
        .control
        .workflow_run_cancel(&WorkflowRunCancelRequest {
            workflow_run_id: queued_run.clone(),
            reason: Some("queued cancel".to_owned()),
        })
        .unwrap();
    assert_eq!(cancelled["status"], json!("cancelled"));
    let run = harness
        .wait_run_status(&queued_run, &["cancelled"])
        .await;
    assert_eq!(run.status, "cancelled");
    assert_eq!(harness.agent.call_count("work"), 0, "取消的排队运行不得执行节点");
    let terminal_cancel = harness.control.workflow_run_cancel(&WorkflowRunCancelRequest {
        workflow_run_id: queued_run,
        reason: None,
    });
    assert!(terminal_cancel.is_err(), "终态运行再次取消应报错");

    // 等待确认中的运行取消：转 cancelling 后由调度器收口为 cancelled，待办不可再决定。
    let approval_graph = approval_graph_with_action(&workspace_id, "fail", Some(60.0));
    let approval_wf = harness.create_workflow("取消等待确认", approval_graph).await;
    let waiting_run = harness
        .start_test_run(&approval_wf, "t1", &workspace_id, json!({}))
        .await;
    let _waiting = harness
        .wait_run_status(&waiting_run, &["waiting_approval"])
        .await;
    let (approval_id, approval_version) =
        pending_approval(&harness.reads, &waiting_run).await;
    let cancel_result = harness
        .control
        .workflow_run_cancel(&WorkflowRunCancelRequest {
            workflow_run_id: waiting_run.clone(),
            reason: Some("approval cancel".to_owned()),
        })
        .unwrap();
    assert!(
        matches!(cancel_result["status"].as_str(), Some("cancelling" | "cancelled"))
    );
    let cancelled_run = harness
        .wait_run_status(&waiting_run, &["cancelled"])
        .await;
    assert_eq!(cancelled_run.status, "cancelled");
    let approvals_after_cancel = harness.reads.approvals_v2(&waiting_run).await.unwrap();
    assert!(
        approvals_after_cancel.iter().all(|item| item.status != "pending"),
        "取消后不得残留待处理人工确认：{approvals_after_cancel:?}"
    );
    let resolve_after_cancel = harness.control.workflow_approval_resolve(
        &WorkflowApprovalResolveRequest {
            approval_id: approval_id.clone(),
            expected_version: approval_version,
            decision: "approve".to_owned(),
            note: None,
            rework_target: None,
        },
    );
    assert!(resolve_after_cancel.is_err(), "已取消运行的人工确认不可再处理");

    // 执行中取消：真实阻塞 Agent 观察取消标志，任务回写 failed 与原取消原因。
    let started = Arc::new(AtomicUsize::new(0));
    let custom_agent = Arc::new(CancelAwareAgent {
        started: Arc::clone(&started),
    });
    let harness2 = Harness::new_with_executor(custom_agent).await;
    let workspace2 = harness2
        .seed_workspace(root_dir.path().to_str().unwrap())
        .await;
    let mut running_graph = base_graph("取消执行中", &workspace2, "serial", true);
    running_graph["nodes"] = json!([
        trigger_node("t1", json!({"kind": "task", "entry_label": "入口"})),
        bot_node("work", "慢 BOT", Vec::new(), 0, 100),
        {"id": "out", "type": "output", "title": "交付", "position": pos(), "deliverables": []}
    ]);
    running_graph["edges"] = json!([
        edge("e1", "t1", "out", "work", "in", "trigger"),
        edge("e2", "work", "out", "out", "in", "work")
    ]);
    let running_wf = harness2.create_workflow("取消执行中", running_graph).await;
    let task = harness2
        .control
        .board_task_save(&BoardTaskSaveRequest {
            task_id: None,
            expected_version: None,
            title: "运行中取消".to_owned(),
            content: "".to_owned(),
            project: "".to_owned(),
            start_at: None,
            end_at: None,
            binding: Some(BoardTaskBindingInput {
                kind: "workflow".to_owned(),
                id: running_wf.clone(),
                name: "取消执行中".to_owned(),
                entry_node_id: Some("t1".to_owned()),
            }),
            status: Some("unscheduled".to_owned()),
        })
        .unwrap();
    let task_id = task["task_id"].as_str().unwrap().to_owned();
    let moved = harness2
        .control
        .board_task_move(&BoardTaskMoveRequest {
            task_id: task_id.clone(),
            expected_version: 1,
            status: "queued".to_owned(),
        })
        .unwrap();
    let run_id = moved["current_run_id"].as_str().unwrap().to_owned();
    for _ in 0..200 {
        harness2.runtime.tick().await.unwrap();
        if started.load(Ordering::SeqCst) > 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    assert_eq!(started.load(Ordering::SeqCst), 1, "运行中的 BOT 节点应已开始");
    let cancel_running = harness2
        .control
        .workflow_run_cancel(&WorkflowRunCancelRequest {
            workflow_run_id: run_id.clone(),
            reason: Some("user stop".to_owned()),
        })
        .unwrap();
    assert_eq!(cancel_running["status"], json!("cancelling"));
    let running_cancelled = harness2.wait_run_status(&run_id, &["cancelled"]).await;
    assert_eq!(running_cancelled.status, "cancelled");
    let mut failed_task = None;
    for _ in 0..200 {
        let task = harness2.reads.board_task(&task_id).await.unwrap().unwrap();
        if task.status == "failed" {
            failed_task = Some(task);
            break;
        }
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    let failed_task = failed_task.expect("取消后任务应回写 failed");
    assert!(failed_task
        .failure_reason
        .as_deref()
        .unwrap_or("")
        .contains("已取消"));
    assert!(failed_task.current_run_id.is_none());
    assert_eq!(failed_task.last_run_id.as_deref(), Some(run_id.as_str()));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn daemon_restart_keeps_waiting_approval_and_fails_inflight_runs() {
    let root_dir = tempfile::Builder::new()
        .prefix("aether-v2-ws-")
        .tempdir()
        .unwrap();
    let harness = Harness::new(Arc::new(|_request: &AgentRequest, _attempt: u32| {
        Ok(json!({"content": "restart-ok"}))
    }))
    .await;
    let workspace_id = harness.seed_workspace(root_dir.path().to_str().unwrap()).await;
    let graph = approval_graph_with_action(&workspace_id, "fail", Some(60.0));
    let workflow_id = harness.create_workflow("重启恢复", graph).await;
    let waiting_run_id = harness
        .start_test_run(&workflow_id, "t1", &workspace_id, json!({}))
        .await;
    let _waiting = harness
        .wait_run_status(&waiting_run_id, &["waiting_approval"])
        .await;
    let (approval_id, approval_version) =
        pending_approval(&harness.reads, &waiting_run_id).await;

    let restarted = harness.restarted_runtime().await;
    restarted.tick().await.unwrap();
    let still_waiting = harness
        .reads
        .workflow_run_v2(&waiting_run_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(still_waiting.status, "waiting_approval", "重启后等待确认应继续等待");
    restarted
        .resolve_approval(
            &approval_id,
            approval_version,
            "approve",
            Some("restart approve"),
            None,
        )
        .await
        .unwrap();
    let resumed = wait_for_runtime_status(
        &restarted,
        &harness.reads,
        &waiting_run_id,
        &["succeeded", "failed"],
    )
    .await;
    assert_eq!(resumed.status, "succeeded", "error={:?}", resumed.error);

    // 模拟进程崩溃时正在执行中的运行：重启只能按“执行中断，结果待核实”失败，不自动重放。
    let inflight_id = harness
        .start_test_run(&workflow_id, "t1", &workspace_id, json!({"inflight": true}))
        .await;
    let mut inflight = harness
        .reads
        .workflow_run_v2(&inflight_id)
        .await
        .unwrap()
        .unwrap();
    inflight.status = "running".to_owned();
    inflight.started_at = Some(harness.clock.now_ms());
    inflight.session_id = Some(ulid::Ulid::new().to_string());
    harness
        .write
        .execute(StoreCommand::WorkflowV2 {
            command: WorkflowV2Command::SaveRun {
                run: Box::new(inflight),
            },
        })
        .await
        .unwrap();
    let restarted_again = harness.restarted_runtime().await;
    restarted_again.tick().await.unwrap();
    let failed = harness
        .reads
        .workflow_run_v2(&inflight_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(failed.status, "failed");
    assert!(failed
        .error
        .as_deref()
        .unwrap_or("")
        .contains("执行中断，结果待核实"));
    let node_execs = harness.reads.node_execs_v2(&inflight_id).await.unwrap();
    assert!(node_execs.is_empty(), "中断运行不得自动重放节点");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn concurrent_task_enqueue_and_approval_resolve_only_once() {
    let root_dir = tempfile::Builder::new()
        .prefix("aether-v2-ws-")
        .tempdir()
        .unwrap();
    let harness = Harness::new(Arc::new(|_request: &AgentRequest, _attempt: u32| {
        Ok(json!({"content": "concurrent"}))
    }))
    .await;
    let workspace_id = harness.seed_workspace(root_dir.path().to_str().unwrap()).await;
    let graph = approval_graph_with_action(&workspace_id, "fail", Some(60.0));
    let workflow_id = harness.create_workflow("并发入队", graph).await;
    let saved = harness
        .control
        .board_task_save(&BoardTaskSaveRequest {
            task_id: None,
            expected_version: None,
            title: "并发任务".to_owned(),
            content: "".to_owned(),
            project: "".to_owned(),
            start_at: None,
            end_at: None,
            binding: Some(BoardTaskBindingInput {
                kind: "workflow".to_owned(),
                id: workflow_id.clone(),
                name: "并发入队".to_owned(),
                entry_node_id: Some("t1".to_owned()),
            }),
            status: Some("unscheduled".to_owned()),
        })
        .unwrap();
    let task_id = saved["task_id"].as_str().unwrap().to_owned();
    let task = harness.reads.board_task(&task_id).await.unwrap().unwrap();
    // 模拟到期扫描与用户拖动同时入队同一版本任务。
    tokio::join!(
        harness.runtime.enqueue_task_bound(&task),
        harness.runtime.enqueue_task_bound(&task)
    );
    let runs = harness
        .reads
        .workflow_runs_v2(Some(&workflow_id), &[], 10, 0)
        .await
        .unwrap();
    assert_eq!(runs.len(), 1, "并发入队只能产生一个运行");
    let logs = harness
        .reads
        .trigger_logs_v2(Some(&workflow_id), 20)
        .await
        .unwrap();
    assert_eq!(logs.len(), 1, "并发入队只能写一条命中记录");
    let after_enqueue = harness.reads.board_task(&task_id).await.unwrap().unwrap();
    assert_eq!(after_enqueue.status, "queued");
    assert_eq!(after_enqueue.enqueue_seq, 1);
    assert_eq!(
        after_enqueue.current_run_id.as_deref(),
        Some(runs[0].id.as_str())
    );
    let _waiting = harness
        .wait_run_status(&runs[0].id, &["waiting_approval"])
        .await;
    let (approval_id, version) = pending_approval(&harness.reads, &runs[0].id).await;
    // 两处同时同意：只允许第一笔生效。
    let (first, second) = tokio::join!(
        harness
            .runtime
            .resolve_approval(&approval_id, version, "approve", Some("first"), None),
        harness
            .runtime
            .resolve_approval(&approval_id, version, "approve", Some("second"), None)
    );
    assert!(
        first.is_ok() ^ second.is_ok(),
        "并发审批只能一笔成功：first={first:?} second={second:?}"
    );
    let approvals = harness.reads.approvals_v2(&runs[0].id).await.unwrap();
    assert_eq!(approvals.len(), 1);
    assert_eq!(approvals[0].status, "approved");
    let finished = harness
        .wait_run_status(&runs[0].id, &["succeeded", "failed", "rejected"])
        .await;
    assert_eq!(finished.status, "succeeded", "error={:?}", finished.error);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn serial_fifo_queue_runs_in_order_and_blocks_while_waiting_approval() {
    let root_dir = tempfile::Builder::new()
        .prefix("aether-v2-ws-")
        .tempdir()
        .unwrap();
    let started = Arc::new(Mutex::new(Vec::new()));
    let permits = Arc::new(Semaphore::new(0));
    let agent = Arc::new(GateAgent {
        started: Arc::clone(&started),
        permits: Arc::clone(&permits),
    });
    let harness = Harness::new_with_executor(agent).await;
    let workspace_id = harness.seed_workspace(root_dir.path().to_str().unwrap()).await;
    let mut graph = base_graph("串行 FIFO", &workspace_id, "serial", true);
    graph["nodes"] = json!([
        trigger_node("t1", json!({"kind": "task", "entry_label": "入口"})),
        bot_node("work", "排队 BOT", Vec::new(), 0, 10),
        {"id": "out", "type": "output", "title": "交付", "position": pos(), "deliverables": []}
    ]);
    graph["edges"] = json!([
        edge("e1", "t1", "out", "work", "in", "trigger"),
        edge("e2", "work", "out", "out", "in", "work")
    ]);
    let workflow_id = harness.create_workflow("串行 FIFO", graph).await;
    let mut run_ids = Vec::new();
    for _ in 0..3 {
        run_ids.push(
            harness
                .start_test_run(&workflow_id, "t1", &workspace_id, json!({}))
                .await,
        );
    }
    let mut runs = harness
        .reads
        .workflow_runs_v2(Some(&workflow_id), &[], 10, 0)
        .await
        .unwrap();
    runs.sort_by_key(|run| run.queue_seq);
    let ordered: Vec<String> = runs.iter().map(|run| run.id.clone()).collect();
    assert_eq!(ordered, run_ids, "排队序号应按入队顺序递增");

    harness.runtime.tick().await.unwrap();
    for _ in 0..200 {
        if !started.lock().unwrap().is_empty() {
            break;
        }
        harness.runtime.tick().await.unwrap();
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(started.lock().unwrap().as_slice(), &[run_ids[0].clone()]);
    tokio::time::sleep(Duration::from_millis(60)).await;
    harness.runtime.tick().await.unwrap();
    assert_eq!(
        started.lock().unwrap().len(),
        1,
        "串行工作流不得同时启动第二个排队运行"
    );

    for index in 0..3 {
        permits.add_permits(1);
        let done = wait_for_runtime_status(
            &harness.runtime,
            &harness.reads,
            &run_ids[index],
            &["succeeded", "failed"],
        )
        .await;
        assert_eq!(done.status, "succeeded", "error={:?}", done.error);
        if index + 1 < 3 {
            for _ in 0..200 {
                if started.lock().unwrap().len() >= index + 2 {
                    break;
                }
                harness.runtime.tick().await.unwrap();
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            let started_ids = started.lock().unwrap().clone();
            assert_eq!(started_ids.len(), index + 2);
            assert_eq!(started_ids[index + 1], run_ids[index + 1]);
        }
    }

    // 等待确认时后续运行仍排队；确认后才能继续领取。
    let approval_harness = Harness::new(Arc::new(|_request: &AgentRequest, _attempt: u32| {
        Ok(json!({"content": "approval"}))
    }))
    .await;
    let ws2 = approval_harness
        .seed_workspace(root_dir.path().to_str().unwrap())
        .await;
    let approval_graph = approval_graph_with_action(&ws2, "fail", Some(60.0));
    let approval_wf = approval_harness
        .create_workflow("等待确认阻塞串行", approval_graph)
        .await;
    let first_run = approval_harness
        .start_test_run(&approval_wf, "t1", &ws2, json!({}))
        .await;
    let _waiting = approval_harness
        .wait_run_status(&first_run, &["waiting_approval"])
        .await;
    let (approval_id, approval_version) =
        pending_approval(&approval_harness.reads, &first_run).await;
    let second_run = approval_harness
        .start_test_run(&approval_wf, "t1", &ws2, json!({}))
        .await;
    for _ in 0..5 {
        approval_harness.runtime.tick().await.unwrap();
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    let blocked = approval_harness
        .reads
        .workflow_run_v2(&second_run)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(blocked.status, "queued", "前序运行等待确认时后续运行应保持排队");
    approval_harness
        .runtime
        .resolve_approval(
            &approval_id,
            approval_version,
            "approve",
            None,
            None,
        )
        .await
        .unwrap();
    approval_harness
        .wait_run_status(&first_run, &["succeeded"])
        .await;
    let second_waiting = approval_harness
        .wait_run_status(&second_run, &["waiting_approval", "succeeded", "failed"])
        .await;
    assert_eq!(
        second_waiting.status, "waiting_approval",
        "前序完成后后续运行才被领取并进入等待确认"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn approval_timeout_terminate_marks_rejected() {
    let root_dir = tempfile::Builder::new()
        .prefix("aether-v2-ws-")
        .tempdir()
        .unwrap();
    let harness = Harness::new(Arc::new(|_request: &AgentRequest, _attempt: u32| {
        Ok(json!({"content": "terminate"}))
    }))
    .await;
    let workspace_id = harness.seed_workspace(root_dir.path().to_str().unwrap()).await;
    let graph = approval_graph_with_action(&workspace_id, "terminate", Some(1.0));
    let workflow_id = harness.create_workflow("超时终止", graph).await;
    let run_id = harness
        .start_test_run(&workflow_id, "t1", &workspace_id, json!({}))
        .await;
    harness
        .wait_run_status(&run_id, &["waiting_approval"])
        .await;
    harness.clock.advance(120_000);
    let rejected = harness
        .wait_run_status(&run_id, &["rejected", "failed"])
        .await;
    assert_eq!(rejected.status, "rejected");
    assert!(rejected
        .error
        .as_deref()
        .unwrap_or("")
        .contains("审批超时说明"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn pipeline_assistant_event_and_task_status_subscriptions_trigger() {
    let root_dir = tempfile::Builder::new()
        .prefix("aether-v2-ws-")
        .tempdir()
        .unwrap();
    let harness = Harness::new(Arc::new(|_request: &AgentRequest, _attempt: u32| {
        Ok(json!({"content": "event"}))
    }))
    .await;
    let workspace_id = harness.seed_workspace(root_dir.path().to_str().unwrap()).await;

    // 1) assistant_turn_end 通过真实事件广播管线进入运行时。
    let mut assistant_graph = base_graph("助手事件", &workspace_id, "serial", true);
    assistant_graph["nodes"] = json!([
        trigger_node(
            "ev",
            json!({
                "kind": "event",
                "event_kind": "assistant_turn_end",
                "filter": {"field": "role", "operator": "eq", "value": "assistant"}
            })
        ),
        {"id": "out", "type": "output", "title": "交付", "position": pos(), "deliverables": []}
    ]);
    assistant_graph["edges"] = json!([
        edge("e1", "ev", "out", "out", "in", "trigger")
    ]);
    let assistant_wf = harness.create_workflow("助手事件", assistant_graph).await;
    let session_id = ulid::Ulid::new().to_string();
    let now = harness.clock.now_ms();
    let session = aether_core::Session {
        id: SessionId::new(session_id.clone()).unwrap(),
        runtime_id: RuntimeId::new("mock").unwrap(),
        workspace_id: Some(aether_core::WorkspaceId::new(workspace_id.clone()).unwrap()),
        parent_session_id: None,
        title: "普通助手会话".to_owned(),
        status: aether_core::SessionStatus::Idle,
        model: None,
        thinking_depth: 2,
        permission_mode: aether_core::PermissionMode::WorkspaceWrite,
        bot_id: None,
        session_type: aether_core::SessionType::General,
        bot_name_snapshot: None,
        allowed_bots: Vec::new(),
        bot_delegation_counts: std::collections::BTreeMap::new(),
        system_prompt: None,
        config: json!({}),
        token_usage: aether_core::TokenUsage::default(),
        created_at: now,
        updated_at: now,
        closed_at: None,
    };
    harness
        .write
        .execute(StoreCommand::InsertSession { session })
        .await
        .unwrap();
    let (sender, receiver) = tokio::sync::broadcast::channel::<EventEnvelope>(32);
    let pipeline_task = tokio::spawn(harness.runtime.clone().run_pipeline_events(receiver));
    let envelope = EventEnvelope {
        v: aether_core::EVENT_ENVELOPE_VERSION,
        id: EventId::new(ulid::Ulid::new().to_string()).unwrap(),
        session_id: SessionId::new(session_id.clone()).unwrap(),
        run_id: Some(RunId::new(ulid::Ulid::new().to_string()).unwrap()),
        runtime_id: RuntimeId::new("mock").unwrap(),
        seq: 1,
        ts: now,
        payload: EventPayload::MessageCompleted(aether_core::MessageCompletedPayload {
            message: MessageSummary {
                id: aether_core::MessageId::new(ulid::Ulid::new().to_string()).unwrap(),
                session_id: SessionId::new(session_id.clone()).unwrap(),
                run_id: None,
                role: MessageRole::Assistant,
                content: "最终答复".to_owned(),
                created_at: now,
            },
            usage: None,
            reasoning: None,
            reasoning_kind: None,
            reasoning_ref: None,
        }),
    };
    sender.send(envelope).unwrap();
    let mut assistant_done = false;
    for _ in 0..300 {
        let _ = harness.runtime.tick().await;
        let runs = harness
            .reads
            .workflow_runs_v2(Some(&assistant_wf), &[], 10, 0)
            .await
            .unwrap();
        if runs.iter().any(|run| run.status == "succeeded") {
            assistant_done = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    pipeline_task.abort();
    assert!(assistant_done, "assistant_turn_end 管线事件应触发工作流");

    // 2) 任务绑定与 task_status_changed 订阅同命中：记录双原因、共用运行标识，另一工作流独立触发。
    let mut dual_graph = base_graph("双命中", &workspace_id, "serial", true);
    dual_graph["nodes"] = json!([
        trigger_node("task_in", json!({"kind": "task", "entry_label": "入口"})),
        trigger_node(
            "ev_status",
            json!({
                "kind": "event",
                "event_kind": "task_status_changed",
                "filter": {"field": "new_status", "operator": "eq", "value": "queued"}
            })
        ),
        {"id": "out", "type": "output", "title": "交付", "position": pos(), "deliverables": []}
    ]);
    dual_graph["edges"] = json!([
        edge("e1", "task_in", "out", "out", "in", "trigger"),
        edge("e2", "ev_status", "out", "out", "in", "event")
    ]);
    let dual_wf = harness.create_workflow("双命中", dual_graph).await;
    let mut queued_listener = base_graph("状态监听", &workspace_id, "serial", true);
    queued_listener["nodes"] = json!([
        trigger_node(
            "ev",
            json!({
                "kind": "event",
                "event_kind": "task_status_changed",
                "filter": {"field": "new_status", "operator": "eq", "value": "queued"}
            })
        ),
        {"id": "out", "type": "output", "title": "交付", "position": pos(), "deliverables": []}
    ]);
    queued_listener["edges"] = json!([edge("e1", "ev", "out", "out", "in", "trigger")]);
    let queued_wf = harness.create_workflow("状态监听", queued_listener).await;
    let mut done_listener = base_graph("完成监听", &workspace_id, "serial", true);
    done_listener["nodes"] = json!([
        trigger_node(
            "ev",
            json!({
                "kind": "event",
                "event_kind": "task_status_changed",
                "filter": {"field": "new_status", "operator": "eq", "value": "failed"}
            })
        ),
        {"id": "out", "type": "output", "title": "交付", "position": pos(), "deliverables": []}
    ]);
    done_listener["edges"] = json!([edge("e1", "ev", "out", "out", "in", "trigger")]);
    let done_wf = harness.create_workflow("完成监听", done_listener).await;
    let saved = harness
        .control
        .board_task_save(&BoardTaskSaveRequest {
            task_id: None,
            expected_version: None,
            title: "双命中任务".to_owned(),
            content: "".to_owned(),
            project: "".to_owned(),
            start_at: None,
            end_at: None,
            binding: Some(BoardTaskBindingInput {
                kind: "workflow".to_owned(),
                id: dual_wf.clone(),
                name: "双命中".to_owned(),
                entry_node_id: Some("task_in".to_owned()),
            }),
            status: Some("unscheduled".to_owned()),
        })
        .unwrap();
    let task_id = saved["task_id"].as_str().unwrap().to_owned();
    harness
        .control
        .board_task_move(&BoardTaskMoveRequest {
            task_id: task_id.clone(),
            expected_version: 1,
            status: "queued".to_owned(),
        })
        .unwrap();
    let mut dual_run = None;
    let mut queued_run = None;
    for _ in 0..300 {
        let _ = harness.runtime.tick().await;
        let dual_runs = harness
            .reads
            .workflow_runs_v2(Some(&dual_wf), &[], 10, 0)
            .await
            .unwrap();
        if let Some(run) = dual_runs.iter().find(|run| run.status == "succeeded") {
            dual_run = Some(run.clone());
        }
        let queued_runs = harness
            .reads
            .workflow_runs_v2(Some(&queued_wf), &[], 10, 0)
            .await
            .unwrap();
        if let Some(run) = queued_runs.iter().find(|run| run.status == "succeeded") {
            queued_run = Some(run.clone());
        }
        if dual_run.is_some() && queued_run.is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    let dual_run = dual_run.expect("绑定工作流应成功运行");
    let queued_run = queued_run.expect("状态订阅工作流应独立触发");
    let dual_runs = harness
        .reads
        .workflow_runs_v2(Some(&dual_wf), &[], 10, 0)
        .await
        .unwrap();
    assert_eq!(dual_runs.len(), 1, "双命中必须共用同一运行");
    let logs = harness
        .reads
        .trigger_logs_v2(Some(&dual_wf), 50)
        .await
        .unwrap();
    let hit_logs: Vec<_> = logs
        .iter()
        .filter(|log| log.run_id.as_deref() == Some(dual_run.id.as_str()))
        .collect();
    assert!(
        hit_logs.len() >= 2
            && hit_logs.iter().any(|log| log.source_kind == "task")
            && hit_logs
                .iter()
                .any(|log| log.reason.as_deref().unwrap_or("").contains("同时命中")),
        "双命中应记录任务与状态订阅两个命中原因：{hit_logs:?}"
    );
    assert_eq!(queued_run.source_kind, "event");
    let done_runs = harness
        .reads
        .workflow_runs_v2(Some(&done_wf), &[], 10, 0)
        .await
        .unwrap();
    assert!(done_runs.is_empty(), "过滤条件不匹配的工作流不得触发");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn board_task_save_queued_enqueues_and_multiple_entries_require_selection() {
    let root_dir = tempfile::Builder::new()
        .prefix("aether-v2-ws-")
        .tempdir()
        .unwrap();
    let harness = Harness::new(Arc::new(|_request: &AgentRequest, _attempt: u32| {
        Ok(json!({"content": "task-created"}))
    }))
    .await;
    let workspace_id = harness.seed_workspace(root_dir.path().to_str().unwrap()).await;
    let mut simple = base_graph("保存即入队", &workspace_id, "serial", true);
    simple["nodes"] = json!([
        trigger_node("t1", json!({"kind": "task", "entry_label": "入口"})),
        bot_node("work", "执行 BOT", Vec::new(), 0, 10),
        {"id": "out", "type": "output", "title": "交付", "position": pos(), "deliverables": []}
    ]);
    simple["edges"] = json!([
        edge("e1", "t1", "out", "work", "in", "trigger"),
        edge("e2", "work", "out", "out", "in", "work")
    ]);
    let workflow_id = harness.create_workflow("保存即入队", simple).await;
    // 在待执行列直接新建绑定任务：后端走同一入队逻辑并启动运行。
    let created = harness
        .control
        .board_task_save(&BoardTaskSaveRequest {
            task_id: None,
            expected_version: None,
            title: "保存即入队任务".to_owned(),
            content: "".to_owned(),
            project: "".to_owned(),
            start_at: None,
            end_at: None,
            binding: Some(BoardTaskBindingInput {
                kind: "workflow".to_owned(),
                id: workflow_id.clone(),
                name: "保存即入队".to_owned(),
                entry_node_id: None,
            }),
            status: Some("queued".to_owned()),
        })
        .unwrap();
    assert_eq!(created["status"], json!("queued"));
    let run_id = created["current_run_id"].as_str().unwrap().to_owned();
    let done = harness
        .wait_run_status(&run_id, &["succeeded", "failed"])
        .await;
    assert_eq!(done.status, "succeeded", "error={:?}", done.error);

    // 编辑任务把状态改为待执行同样触发入队（不能留下无运行的 queued 任务）。
    let edit_saved = harness
        .control
        .board_task_save(&BoardTaskSaveRequest {
            task_id: None,
            expected_version: None,
            title: "编辑入队任务".to_owned(),
            content: "".to_owned(),
            project: "".to_owned(),
            start_at: None,
            end_at: None,
            binding: Some(BoardTaskBindingInput {
                kind: "workflow".to_owned(),
                id: workflow_id.clone(),
                name: "保存即入队".to_owned(),
                entry_node_id: Some("t1".to_owned()),
            }),
            status: Some("unscheduled".to_owned()),
        })
        .unwrap();
    let edit_task_id = edit_saved["task_id"].as_str().unwrap().to_owned();
    let edited = harness
        .control
        .board_task_save(&BoardTaskSaveRequest {
            task_id: Some(edit_task_id.clone()),
            expected_version: Some(1),
            title: "编辑入队任务".to_owned(),
            content: "".to_owned(),
            project: "".to_owned(),
            start_at: None,
            end_at: None,
            binding: Some(BoardTaskBindingInput {
                kind: "workflow".to_owned(),
                id: workflow_id.clone(),
                name: "保存即入队".to_owned(),
                entry_node_id: Some("t1".to_owned()),
            }),
            status: Some("queued".to_owned()),
        })
        .unwrap();
    assert_eq!(edited["status"], json!("queued"));
    let edited_run = edited["current_run_id"].as_str().unwrap().to_owned();
    let edited_done = harness
        .wait_run_status(&edited_run, &["succeeded", "failed"])
        .await;
    assert_eq!(edited_done.status, "succeeded", "error={:?}", edited_done.error);

    // 多个任务入口必须明确选择入口节点。
    let mut multi = base_graph("多任务入口", &workspace_id, "serial", true);
    multi["nodes"] = json!([
        trigger_node("t1", json!({"kind": "task", "entry_label": "入口一"})),
        trigger_node("t2", json!({"kind": "task", "entry_label": "入口二"})),
        bot_node("work", "执行 BOT", Vec::new(), 0, 10),
        {"id": "out", "type": "output", "title": "交付", "position": pos(), "deliverables": []}
    ]);
    multi["edges"] = json!([
        edge("e1", "t1", "out", "work", "in", "trigger"),
        edge("e2", "t2", "out", "work", "in", "trigger_two"),
        edge("e3", "work", "out", "out", "in", "work")
    ]);
    let multi_wf = harness.create_workflow("多任务入口", multi).await;
    let task = harness
        .control
        .board_task_save(&BoardTaskSaveRequest {
            task_id: None,
            expected_version: None,
            title: "未选入口任务".to_owned(),
            content: "".to_owned(),
            project: "".to_owned(),
            start_at: None,
            end_at: None,
            binding: Some(BoardTaskBindingInput {
                kind: "workflow".to_owned(),
                id: multi_wf.clone(),
                name: "多任务入口".to_owned(),
                entry_node_id: None,
            }),
            status: Some("unscheduled".to_owned()),
        })
        .unwrap();
    let task_id = task["task_id"].as_str().unwrap().to_owned();
    let rejected = harness.control.board_task_move(&BoardTaskMoveRequest {
        task_id: task_id.clone(),
        expected_version: 1,
        status: "queued".to_owned(),
    });
    assert!(rejected.is_err(), "多个任务入口未选择时应拒绝入队");
    let failed_task = harness.reads.board_task(&task_id).await.unwrap().unwrap();
    assert_eq!(failed_task.status, "failed");
    assert!(failed_task
        .failure_reason
        .as_deref()
        .unwrap_or("")
        .contains("多个任务入口"));
    let multi_runs = harness
        .reads
        .workflow_runs_v2(Some(&multi_wf), &[], 10, 0)
        .await
        .unwrap();
    assert!(multi_runs.is_empty(), "未明确入口时不得留下排队项");

    // 明确入口后可正常入队执行。
    let selected = harness
        .control
        .board_task_save(&BoardTaskSaveRequest {
            task_id: None,
            expected_version: None,
            title: "已选入口任务".to_owned(),
            content: "".to_owned(),
            project: "".to_owned(),
            start_at: None,
            end_at: None,
            binding: Some(BoardTaskBindingInput {
                kind: "workflow".to_owned(),
                id: multi_wf.clone(),
                name: "多任务入口".to_owned(),
                entry_node_id: Some("t2".to_owned()),
            }),
            status: Some("unscheduled".to_owned()),
        })
        .unwrap();
    let selected_id = selected["task_id"].as_str().unwrap().to_owned();
    let moved = harness
        .control
        .board_task_move(&BoardTaskMoveRequest {
            task_id: selected_id,
            expected_version: 1,
            status: "queued".to_owned(),
        })
        .unwrap();
    let selected_run = moved["current_run_id"].as_str().unwrap().to_owned();
    let selected_done = harness
        .wait_run_status(&selected_run, &["succeeded", "failed"])
        .await;
    assert_eq!(
        selected_done.status, "succeeded",
        "error={:?}",
        selected_done.error
    );
}

#[tokio::test(flavor = "current_thread")]
async fn prepare_run_offloads_blocking_session_create_off_async_worker() {
    let dir = tempfile::Builder::new()
        .prefix("aether-workflow-v2-")
        .tempdir()
        .unwrap();
    let slot = StoreRuntime::open(
        dir.path().join("aether.db"),
        WriteQueueConfig::default(),
        &tokio::runtime::Handle::current(),
    )
    .unwrap();
    let reads = slot.reads().clone();
    let write = slot.queue().clone();
    let clock = Arc::new(ManualClock::new(1_800_000_000_000));
    let workspace_id = ulid::Ulid::new().to_string();
    let now = clock.now_ms();
    let workspace = aether_core::Workspace::local(
        aether_core::WorkspaceId::new(workspace_id.clone()).unwrap(),
        "offload-ws",
        dir.path().to_str().unwrap(),
        now,
        now,
    );
    write
        .execute(StoreCommand::UpsertWorkspace { workspace })
        .await
        .unwrap();
    let workflow_id = ulid::Ulid::new().to_string();
    let mut graph = base_graph("阻塞会话创建", &workspace_id, "serial", true);
    graph["nodes"] = json!([
        trigger_node("t1", json!({"kind": "task", "entry_label": "入口"})),
        {"id": "out", "type": "output", "title": "交付", "position": pos(), "deliverables": []}
    ]);
    graph["edges"] = json!([edge("e1", "t1", "out", "out", "in", "trigger")]);
    write
        .execute(StoreCommand::Workflow {
            command: WorkflowCommand::InsertWorkflow {
                workflow: WorkflowRecord {
                    id: workflow_id.clone(),
                    name: "阻塞会话创建".to_owned(),
                    description: None,
                    version: 1,
                    definition: graph.to_string(),
                    is_template: false,
                    created_at: now,
                    updated_at: now,
                },
            },
        })
        .await
        .unwrap();
    let data_dir = dir.path().join("data");
    std::fs::create_dir_all(&data_dir).unwrap();
    let engine = Arc::new(aether_app::workflow::v2_engine::WorkflowV2Engine::new(
        reads.clone(),
        write.clone(),
        Arc::new(UnavailableAgentExecutor),
        clock.clone(),
        data_dir.clone(),
    ));
    let runtime = Arc::new(WorkflowV2Runtime::new(
        reads.clone(),
        write.clone(),
        engine,
        clock,
        data_dir,
        Arc::new(BlockingSignalBackend {
            handle: tokio::runtime::Handle::current(),
        }),
    ));
    let started = runtime
        .create_test_run(&workflow_id, Some("t1"), Some(&workspace_id), json!({}))
        .await
        .unwrap();
    let run_id = started["workflow_run_id"].as_str().unwrap().to_owned();
    let run = wait_for_runtime_status(&runtime, &reads, &run_id, &["succeeded", "failed"]).await;
    assert_eq!(
        run.status, "succeeded",
        "会话创建应被 offload 到阻塞线程，否则单线程运行时死锁：{:?}",
        run.error
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn real_file_artifact_is_published_and_previewed() {
    let root_dir = tempfile::Builder::new()
        .prefix("aether-v2-file-artifact-")
        .tempdir()
        .unwrap();
    let root_path = root_dir.path().to_path_buf();
    let writer = root_path.join("report.md");
    let content = "AETHER_FILE_ARTIFACT_PREVIEW_OK\n第二行内容";
    let harness = Harness::new(Arc::new(move |request: &AgentRequest, _attempt: u32| {
        if request.node_id == "maker" {
            std::fs::write(&writer, content).map_err(|error| {
                AgentError::new("internal", format!("写入文件产物失败：{error}"), false)
            })?;
            return Ok(json!({"content": "已生成报告"}));
        }
        Err(AgentError::new(
            "unexpected",
            format!("未知节点 {}", request.node_id),
            false,
        ))
    }))
    .await;
    let workspace_id = harness.seed_workspace(root_path.to_str().unwrap()).await;
    let mut maker = bot_node("maker", "生成 BOT", Vec::new(), 0, 10);
    maker["files"] = json!(["report.md"]);
    let mut graph = base_graph("文件产物交付", &workspace_id, "serial", true);
    graph["nodes"] = json!([
        trigger_node("t1", json!({"kind": "task", "entry_label": "入口"})),
        maker,
        {
            "id": "out",
            "type": "output",
            "title": "交付",
            "position": pos(),
            "deliverables": [{"edge_id": "e2", "name": "最终报告.md"}]
        }
    ]);
    graph["edges"] = json!([
        edge("e1", "t1", "out", "maker", "in", "trigger"),
        edge("e2", "maker", "out", "out", "in", "report")
    ]);
    let workflow_id = harness.create_workflow("文件产物交付", graph).await;
    let run_id = harness
        .start_test_run(&workflow_id, "t1", &workspace_id, json!({}))
        .await;
    let run = harness.wait_run_status(&run_id, &["succeeded", "failed"]).await;
    assert_eq!(run.status, "succeeded", "run error: {:?}", run.error);

    // 文件产物应复制到受管目录，删除工作区后仍可读取预览。
    std::fs::remove_dir_all(&root_path).unwrap();
    let detail = harness
        .control
        .workflow_run_get(&WorkflowRunGetRequest {
            workflow_run_id: run_id.clone(),
            include_nodes: Some(true),
        })
        .unwrap();
    let artifacts = detail["artifacts"].as_array().unwrap();
    assert_eq!(artifacts.len(), 1, "同一文件产物应只有最终登记");
    assert_eq!(artifacts[0]["name"], json!("最终报告.md"));
    assert_eq!(artifacts[0]["kind"], json!("markdown"));
    assert_eq!(artifacts[0]["final"], json!(true));
    assert!(artifacts[0]["size"].as_i64().unwrap() > 0);
    let relative_path = artifacts[0]["path"].as_str().unwrap();
    assert!(relative_path.starts_with("workflow-artifacts/"));
    assert!(harness.data_dir.join(relative_path).is_file());
    let preview = artifacts[0]["preview"].as_str().unwrap();
    assert!(preview.contains("AETHER_FILE_ARTIFACT_PREVIEW_OK"));
    let artifact_id = artifacts[0]["id"].as_str().expect("artifact id").to_owned();
    let export_dir = tempfile::tempdir().unwrap();
    let target = PathBuf::from(long_path(export_dir.path())).join("另存报告.md");
    let exported = harness
        .control
        .workflow_artifact_export(&WorkflowArtifactExportRequest {
            workflow_run_id: run_id.clone(),
            artifact_id,
            target_path: target.to_string_lossy().to_string(),
        })
        .unwrap();
    assert_eq!(exported["saved"], json!(true));
    assert_eq!(std::fs::read_to_string(&target).unwrap(), content);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn acceptance_ac2_invalid_enabled_save_disables_triggers_and_reenable_restores() {
    let root_dir = tempfile::Builder::new()
        .prefix("aether-v2-ac2-")
        .tempdir()
        .unwrap();
    let harness = Harness::new(Arc::new(|_request: &AgentRequest, _attempt: u32| {
        Ok(json!({"content": "周报完成"}))
    }))
    .await;
    let workspace_id = harness.seed_workspace(root_dir.path().to_str().unwrap()).await;
    let mut graph = base_graph("启用门槛", &workspace_id, "serial", true);
    graph["nodes"] = json!([
        trigger_node("sched", json!({"kind": "schedule", "expression": "0 9 * * *"})),
        bot_node("work", "执行 BOT", Vec::new(), 0, 10),
        {"id": "out", "type": "output", "title": "交付", "position": pos(), "deliverables": []}
    ]);
    graph["edges"] = json!([
        edge("e1", "sched", "out", "work", "in", "trigger"),
        edge("e2", "work", "out", "out", "in", "result")
    ]);
    let workflow_id = harness.create_workflow("启用门槛", graph.clone()).await;
    let trigger = harness
        .reads
        .workflow_triggers_v2(Some(&workflow_id))
        .await
        .unwrap()
        .remove(0);
    assert!(trigger.enabled);
    let first_due = trigger.next_due_at.expect("启用后应有下次到期时间");

    // 断开产出连线（启用门槛不满足），即使请求仍带 enabled=true 也只保存为停用草稿。
    let mut broken = graph.clone();
    broken["edges"] = json!([edge("e1", "sched", "out", "work", "in", "trigger")]);
    let updated = harness
        .control
        .workflow_update(&WorkflowUpdateRequest {
            workflow_id: workflow_id.clone(),
            expected_version: 1,
            name: None,
            description: None,
            definition: Some(broken),
            is_template: None,
        })
        .unwrap();
    assert_eq!(updated["version"], json!(2));
    assert_eq!(updated["enabled"], json!(false));
    assert_eq!(updated["definition"]["enabled"], json!(false));
    let disabled_trigger = harness
        .reads
        .workflow_triggers_v2(Some(&workflow_id))
        .await
        .unwrap()
        .remove(0);
    assert!(!disabled_trigger.enabled, "无效编辑保存后必须暂停触发");
    assert!(disabled_trigger.next_due_at.is_none());
    harness.clock.set(first_due + 1_000);
    harness.runtime.tick().await.unwrap();
    let runs = harness
        .reads
        .workflow_runs_v2(Some(&workflow_id), &[], 20, 0)
        .await
        .unwrap();
    assert!(runs.is_empty(), "停用草稿不得继续命中定时");

    // 修复并重新启用后重新计算下一次到期时间。
    harness.clock.advance(1_000);
    let fixed = harness
        .control
        .workflow_update(&WorkflowUpdateRequest {
            workflow_id: workflow_id.clone(),
            expected_version: 2,
            name: None,
            description: None,
            definition: Some(graph),
            is_template: None,
        })
        .unwrap();
    assert_eq!(fixed["version"], json!(3));
    assert_eq!(fixed["enabled"], json!(true));
    let reenabled = harness
        .reads
        .workflow_triggers_v2(Some(&workflow_id))
        .await
        .unwrap()
        .remove(0);
    assert!(reenabled.enabled);
    let next_due = reenabled.next_due_at.expect("重新启用后应有下次到期时间");
    assert!(next_due > harness.clock.now_ms());
    harness.clock.set(next_due + 500);
    harness.runtime.tick().await.unwrap();
    let runs = harness
        .reads
        .workflow_runs_v2(Some(&workflow_id), &[], 20, 0)
        .await
        .unwrap();
    assert_eq!(runs.len(), 1, "修复启用后应恢复正常命中");
    let finished = harness
        .wait_run_status(&runs[0].id, &["succeeded", "failed"])
        .await;
    assert_eq!(finished.status, "succeeded", "error={:?}", finished.error);

    // 新建时带非法启用图（环）同样落为停用草稿。
    let mut cyclic = base_graph("非法环草稿", &workspace_id, "serial", true);
    cyclic["nodes"] = json!([
        trigger_node("t1", json!({"kind": "task", "entry_label": "入口"})),
        bot_node("a", "节点 A", Vec::new(), 0, 10),
        bot_node("b", "节点 B", Vec::new(), 0, 10),
        {"id": "out", "type": "output", "title": "交付", "position": pos(), "deliverables": []}
    ]);
    cyclic["edges"] = json!([
        edge("e1", "t1", "out", "a", "in", "trigger"),
        edge("e2", "a", "out", "b", "in", "a"),
        edge("e3", "b", "out", "a", "in", "b"),
        edge("e4", "b", "out", "out", "in", "result")
    ]);
    let cyclic_id = harness.create_workflow("非法环草稿", cyclic).await;
    let created = harness
        .control
        .workflow_get(&WorkflowIdRequest {
            workflow_id: cyclic_id.clone(),
        })
        .unwrap();
    assert_eq!(created["enabled"], json!(false));
    let cyclic_trigger = harness
        .reads
        .workflow_triggers_v2(Some(&cyclic_id))
        .await
        .unwrap()
        .remove(0);
    assert!(!cyclic_trigger.enabled);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn acceptance_ac3_join_waits_five_branches_and_failure_terminates() {
    let root_dir = tempfile::Builder::new()
        .prefix("aether-v2-ac3-")
        .tempdir()
        .unwrap();
    let harness = Harness::new(Arc::new(|request: &AgentRequest, _attempt: u32| {
        match request.node_id.as_str() {
            "b5" => Ok(json!({"content": "第五分支"})),
            "fail_branch" => Err(AgentError::new("provider_unreachable", "模型离线", true)),
            "after" => Ok(json!({"content": "下游执行"})),
            _ => Ok(json!({"content": format!("分支 {}", request.node_id)})),
        }
    }))
    .await;
    let workspace_id = harness.seed_workspace(root_dir.path().to_str().unwrap()).await;

    let mut graph = base_graph("五分支汇聚", &workspace_id, "serial", true);
    graph["nodes"] = json!([
        trigger_node("t1", json!({"kind": "task", "entry_label": "入口"})),
        bot_node("b1", "分支一", Vec::new(), 0, 10),
        bot_node("b2", "分支二", Vec::new(), 0, 10),
        bot_node("b3", "分支三", Vec::new(), 0, 10),
        bot_node("b4", "分支四", Vec::new(), 0, 10),
        bot_node("b5", "分支五", Vec::new(), 0, 10),
        approval_node("check", 2, None, "fail"),
        {"id": "join", "type": "join", "title": "等待全部", "position": pos(), "mode": "all"},
        bot_node("after", "汇总 BOT", Vec::new(), 0, 10),
        {"id": "out", "type": "output", "title": "交付", "position": pos(), "deliverables": []}
    ]);
    graph["edges"] = json!([
        edge("e1", "t1", "out", "b1", "in", "trigger"),
        edge("e2", "t1", "out", "b2", "in", "trigger"),
        edge("e3", "t1", "out", "b3", "in", "trigger"),
        edge("e4", "t1", "out", "b4", "in", "trigger"),
        edge("e5", "t1", "out", "b5", "in", "trigger"),
        edge("e6", "b1", "out", "join", "in", "b1"),
        edge("e7", "b2", "out", "join", "in", "b2"),
        edge("e8", "b3", "out", "join", "in", "b3"),
        edge("e9", "b4", "out", "join", "in", "b4"),
        edge("e10", "b5", "out", "check", "in", "draft"),
        edge("e11", "check", "out", "join", "in", "approved"),
        edge("e12", "join", "out", "after", "in", "joined"),
        edge("e13", "after", "out", "out", "in", "result")
    ]);
    let workflow_id = harness.create_workflow("五分支汇聚", graph).await;
    let run_id = harness
        .start_test_run(&workflow_id, "t1", &workspace_id, json!({}))
        .await;
    let waiting = harness
        .wait_run_status(&run_id, &["waiting_approval", "failed"])
        .await;
    assert_eq!(waiting.status, "waiting_approval");
    for branch in ["b1", "b2", "b3", "b4", "b5"] {
        assert_eq!(
            harness.agent.call_count(branch),
            1,
            "五条分支应在确认前完成各自执行：{branch}"
        );
    }
    assert_eq!(harness.agent.call_count("after"), 0, "最后一条等待确认时不得放行汇聚");
    let node_execs = harness.reads.node_execs_v2(&run_id).await.unwrap();
    assert!(node_execs.iter().all(|node| node.node_id != "after" && node.node_id != "join"));
    let (approval_id, version) = pending_approval(&harness.reads, &run_id).await;
    harness
        .control
        .workflow_approval_resolve(&WorkflowApprovalResolveRequest {
            approval_id,
            expected_version: version,
            decision: "approve".to_owned(),
            note: None,
            rework_target: None,
        })
        .unwrap();
    let done = harness
        .wait_run_status(&run_id, &["succeeded", "failed"])
        .await;
    assert_eq!(done.status, "succeeded", "error={:?}", done.error);
    assert_eq!(harness.agent.call_count("after"), 1, "五条全部成功后只放行一次");
    assert_eq!(
        harness
            .reads
            .node_execs_v2(&run_id)
            .await
            .unwrap()
            .iter()
            .filter(|node| node.node_id == "after")
            .count(),
        1
    );

    // 五条分支中一条耗尽重试：整次终止，不得执行汇聚/下游。
    let mut failing = base_graph("五分支失败", &workspace_id, "serial", true);
    failing["nodes"] = json!([
        trigger_node("t1", json!({"kind": "task", "entry_label": "入口"})),
        bot_node("b1", "分支一", Vec::new(), 0, 10),
        bot_node("b2", "分支二", Vec::new(), 0, 10),
        bot_node("b3", "分支三", Vec::new(), 0, 10),
        bot_node("b4", "分支四", Vec::new(), 0, 10),
        bot_node("fail_branch", "分支五", Vec::new(), 1, 10),
        {"id": "join", "type": "join", "title": "等待全部", "position": pos(), "mode": "all"},
        bot_node("after", "汇总 BOT", Vec::new(), 0, 10),
        {"id": "out", "type": "output", "title": "交付", "position": pos(), "deliverables": []}
    ]);
    failing["edges"] = json!([
        edge("e1", "t1", "out", "b1", "in", "trigger"),
        edge("e2", "t1", "out", "b2", "in", "trigger"),
        edge("e3", "t1", "out", "b3", "in", "trigger"),
        edge("e4", "t1", "out", "b4", "in", "trigger"),
        edge("e5", "t1", "out", "fail_branch", "in", "trigger"),
        edge("e6", "b1", "out", "join", "in", "b1"),
        edge("e7", "b2", "out", "join", "in", "b2"),
        edge("e8", "b3", "out", "join", "in", "b3"),
        edge("e9", "b4", "out", "join", "in", "b4"),
        edge("e10", "fail_branch", "out", "join", "in", "b5"),
        edge("e11", "join", "out", "after", "in", "joined"),
        edge("e12", "after", "out", "out", "in", "result")
    ]);
    let failing_id = harness.create_workflow("五分支失败", failing).await;
    let failed_run = harness
        .start_test_run(&failing_id, "t1", &workspace_id, json!({}))
        .await;
    let failed = harness
        .wait_run_status(&failed_run, &["failed", "succeeded"])
        .await;
    assert_eq!(failed.status, "failed");
    assert!(failed.error.unwrap_or_default().contains("模型离线"));
    assert_eq!(harness.agent.call_count("fail_branch"), 2, "耗尽 1 次重试即 2 次尝试");
    assert_eq!(harness.agent.call_count("after"), 1, "失败运行不得再次执行下游");
    let failed_nodes = harness.reads.node_execs_v2(&failed_run).await.unwrap();
    assert!(failed_nodes.iter().all(|node| node.node_id != "after" && node.node_id != "join"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn acceptance_ac3_cycle_blocked_and_loop_limit_stops() {
    let root_dir = tempfile::Builder::new()
        .prefix("aether-v2-ac3-cycle-")
        .tempdir()
        .unwrap();
    let harness = Harness::new(Arc::new(|request: &AgentRequest, _attempt: u32| {
        match request.node_id.as_str() {
            "loop_bot" => Ok(json!({"content": "继续", "fields": {"继续": true}})),
            _ => Ok(json!({"content": "ok"})),
        }
    }))
    .await;
    let workspace_id = harness.seed_workspace(root_dir.path().to_str().unwrap()).await;

    // 外层环：可作为停用草稿保存，但测试/启用均被拦截并给出可定位原因。
    let mut cyclic = base_graph("非法环", &workspace_id, "serial", false);
    cyclic["nodes"] = json!([
        trigger_node("t1", json!({"kind": "task", "entry_label": "入口"})),
        bot_node("a", "节点 A", Vec::new(), 0, 10),
        bot_node("b", "节点 B", Vec::new(), 0, 10),
        {"id": "out", "type": "output", "title": "交付", "position": pos(), "deliverables": []}
    ]);
    cyclic["edges"] = json!([
        edge("e1", "t1", "out", "a", "in", "trigger"),
        edge("e2", "a", "out", "b", "in", "a"),
        edge("e3", "b", "out", "a", "in", "b"),
        edge("e4", "b", "out", "out", "in", "b")
    ]);
    let cyclic_id = harness.create_workflow("非法环", cyclic.clone()).await;
    let test = harness.control.workflow_test_run(&WorkflowTestRunRequest {
        workflow_id: cyclic_id.clone(),
        expected_version: None,
        entry_node_id: Some("t1".to_owned()),
        workspace_id: Some(workspace_id.clone()),
        input: Some(json!({})),
    });
    let error = test.expect_err("非法环不得启动测试");
    assert!(error.message.contains("环"), "{}", error.message);
    cyclic["enabled"] = json!(true);
    let updated = harness
        .control
        .workflow_update(&WorkflowUpdateRequest {
            workflow_id: cyclic_id,
            expected_version: 1,
            name: None,
            description: None,
            definition: Some(cyclic),
            is_template: None,
        })
        .unwrap();
    assert_eq!(updated["enabled"], json!(false), "非法环保存后不得保持启用");

    // 循环无退出条件时按上限停止（最大 2 轮，绝不启动第 3 轮）。
    let loop_body = bot_node(
        "loop_bot",
        "补充 BOT",
        vec![field("cont", "继续", "boolean")],
        0,
        10,
    );
    let mut graph = base_graph("循环上限", &workspace_id, "serial", true);
    graph["nodes"] = json!([
        trigger_node("t1", json!({"kind": "task", "entry_label": "入口"})),
        {
            "id": "loop1",
            "type": "loop",
            "title": "有界循环",
            "position": pos(),
            "max_iterations": 2,
            "exit_condition": {
                "kind": "group",
                "combinator": "all",
                "items": [{
                    "kind": "leaf",
                    "field": {"node_id": "loop_bot", "field_id": "cont"},
                    "operator": "is_false",
                    "value": ""
                }]
            },
            "body": {"nodes": [loop_body], "edges": []}
        },
        {"id": "out", "type": "output", "title": "交付", "position": pos(), "deliverables": []}
    ]);
    graph["edges"] = json!([
        edge("e1", "t1", "out", "loop1", "in", "trigger"),
        edge("e2", "loop1", "out", "out", "in", "result")
    ]);
    let workflow_id = harness.create_workflow("循环上限", graph).await;
    let run_id = harness
        .start_test_run(&workflow_id, "t1", &workspace_id, json!({}))
        .await;
    let run = harness.wait_run_status(&run_id, &["succeeded", "failed"]).await;
    assert_eq!(run.status, "succeeded", "error={:?}", run.error);
    assert_eq!(harness.agent.call_count("loop_bot"), 2, "到达上限后停止，不得启动第 3 轮");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn acceptance_ac4_artifact_matrix_covers_large_image_pdf_directory_binary_and_fields() {
    let root_dir = tempfile::Builder::new()
        .prefix("aether-v2-ac4-files-")
        .tempdir()
        .unwrap();
    let root_path = root_dir.path().to_path_buf();
    let writer_root = root_path.clone();
    let harness = Harness::new(Arc::new(move |request: &AgentRequest, _attempt: u32| {
        if request.node_id != "producer" {
            return Err(AgentError::new("unexpected", "未知节点", false));
        }
        std::fs::write(
            writer_root.join("large.txt"),
            format!("LARGE_START{}", "x".repeat(20_000)),
        )
        .map_err(|error| AgentError::new("internal", error.to_string(), false))?;
        std::fs::write(writer_root.join("logo.png"), b"FAKEPNGDATA").unwrap();
        std::fs::write(writer_root.join("report.pdf"), b"%PDF-1.4\nACCEPTANCE_PDF").unwrap();
        std::fs::write(writer_root.join("notes.md"), "# 验收报告\n\n- 项目一").unwrap();
        std::fs::write(writer_root.join("data.bin"), [0u8, 1, 2, 3, 255]).unwrap();
        std::fs::create_dir_all(writer_root.join("bundle").join("nested")).unwrap();
        std::fs::write(writer_root.join("bundle").join("a.txt"), "目录内文件").unwrap();
        std::fs::write(writer_root.join("bundle").join("nested").join("b.bin"), [9u8, 8]).unwrap();
        Ok(json!({
            "content": "完整交付",
            "fields": {
                "标题": "周报",
                "数量": 3,
                "齐全": "是",
                "清单": ["调研", "数据"]
            }
        }))
    }))
    .await;
    let workspace_id = harness.seed_workspace(root_path.to_str().unwrap()).await;
    let mut producer = bot_node(
        "producer",
        "生产 BOT",
        vec![
            field("f_title", "标题", "text"),
            field("f_count", "数量", "number"),
            field("f_ready", "齐全", "boolean"),
            field("f_items", "清单", "list"),
        ],
        0,
        10,
    );
    producer["files"] = json!([
        "large.txt",
        "logo.png",
        "report.pdf",
        "notes.md",
        "bundle",
        "data.bin"
    ]);
    let mut graph = base_graph("产物矩阵", &workspace_id, "serial", true);
    graph["nodes"] = json!([
        trigger_node("t1", json!({"kind": "task", "entry_label": "入口"})),
        producer,
        {
            "id": "out",
            "type": "output",
            "title": "交付",
            "position": pos(),
            "deliverables": [{"edge_id": "e2", "name": "交付包"}]
        }
    ]);
    graph["edges"] = json!([
        edge("e1", "t1", "out", "producer", "in", "trigger"),
        edge("e2", "producer", "out", "out", "in", "bundle")
    ]);
    let workflow_id = harness.create_workflow("产物矩阵", graph).await;
    let run_id = harness
        .start_test_run(&workflow_id, "t1", &workspace_id, json!({}))
        .await;
    let run = harness.wait_run_status(&run_id, &["succeeded", "failed"]).await;
    assert_eq!(run.status, "succeeded", "run error: {:?}", run.error);

    // 移除工作区后仍从受管副本读取受限预览与文件。
    std::fs::remove_dir_all(&root_path).unwrap();
    let detail = harness
        .control
        .workflow_run_get(&WorkflowRunGetRequest {
            workflow_run_id: run_id.clone(),
            include_nodes: Some(true),
        })
        .unwrap();
    let artifacts = detail["artifacts"].as_array().unwrap();
    assert_eq!(artifacts.len(), 6, "六类产物应一一登记：{artifacts:?}");
    let find = |suffix: &str| -> &Value {
        artifacts
            .iter()
            .find(|item| {
                item["name"]
                    .as_str()
                    .is_some_and(|name| name.ends_with(suffix))
            })
            .unwrap_or_else(|| panic!("缺少产物 {suffix}：{artifacts:?}"))
    };
    let text = find("large.txt");
    assert_eq!(text["kind"], json!("text"));
    assert_eq!(text["final"], json!(true), "最终交付必须置顶并标记 final");
    assert!(text["preview"].as_str().unwrap().starts_with("LARGE_START"));
    assert!(text["preview"].as_str().unwrap().len() <= 4096 * 2);
    assert!(harness.data_dir.join(text["path"].as_str().unwrap()).is_file());

    let image = find("logo.png");
    assert_eq!(image["kind"], json!("image"));
    assert!(image["preview"].as_str().unwrap().starts_with("data:image/png;base64,"));

    let pdf = find("report.pdf");
    assert_eq!(pdf["kind"], json!("pdf"));
    assert!(pdf["preview"].as_str().unwrap().starts_with("data:application/pdf;base64,"));

    let markdown = find("notes.md");
    assert_eq!(markdown["kind"], json!("markdown"));
    assert!(markdown["preview"].as_str().unwrap().contains("# 验收报告"));

    let directory = find("bundle");
    assert_eq!(directory["kind"], json!("directory"));
    let directory_preview = directory["preview"].as_str().unwrap();
    assert!(directory_preview.contains("a.txt"));
    assert!(directory_preview.contains("nested/"));
    assert!(harness.data_dir.join(directory["path"].as_str().unwrap()).is_dir());
    assert!(harness
        .data_dir
        .join(directory["path"].as_str().unwrap())
        .join("nested")
        .join("b.bin")
        .is_file());

    let binary = find("data.bin");
    assert_eq!(binary["kind"], json!("file"));
    assert!(binary["preview"].is_null(), "二进制只登记元数据，不读入文本预览");
    assert_eq!(binary["size"], json!(5));
    assert!(harness.data_dir.join(binary["path"].as_str().unwrap()).is_file());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn acceptance_ac4_invalid_handoff_fields_and_paths_are_blocked() {
    let root_dir = tempfile::Builder::new()
        .prefix("aether-v2-ac4-invalid-")
        .tempdir()
        .unwrap();
    let harness = Harness::new(Arc::new(|request: &AgentRequest, _attempt: u32| {
        match request.node_id.as_str() {
            "bad_field" => Ok(json!({"content": "x", "fields": {"数量": "不是数字"}})),
            "missing_field" => Ok(json!({"content": "x", "fields": {}})),
            "missing_file" => Ok(json!({"content": "x"})),
            _ => Ok(json!({"content": "x"})),
        }
    }))
    .await;
    let workspace_id = harness.seed_workspace(root_dir.path().to_str().unwrap()).await;

    let make_single = |name: &str, bot: Value, enabled: bool| {
        let bot_id = bot["id"].as_str().unwrap_or("bot").to_owned();
        let mut graph = base_graph(name, &workspace_id, "serial", enabled);
        graph["nodes"] = json!([
            trigger_node("t1", json!({"kind": "task", "entry_label": "入口"})),
            bot,
            {"id": "out", "type": "output", "title": "交付", "position": pos(), "deliverables": []}
        ]);
        graph["edges"] = json!([
            edge("e1", "t1", "out", &bot_id, "in", "trigger"),
            edge("e2", &bot_id, "out", "out", "in", "result")
        ]);
        graph
    };

    let bad_field = make_single(
        "字段类型错误",
        bot_node("bad_field", "错误字段", vec![field("n", "数量", "number")], 0, 10),
        false,
    );
    let bad_id = harness.create_workflow("字段类型错误", bad_field).await;
    let run_id = harness
        .start_test_run(&bad_id, "t1", &workspace_id, json!({}))
        .await;
    let failed = harness.wait_run_status(&run_id, &["failed", "succeeded"]).await;
    assert_eq!(failed.status, "failed");
    assert!(failed.error.unwrap_or_default().contains("类型应为 number"));

    let missing_field = make_single(
        "缺字段",
        bot_node("missing_field", "缺字段", vec![field("t", "标题", "text")], 0, 10),
        false,
    );
    let missing_id = harness.create_workflow("缺字段", missing_field).await;
    let run_id = harness
        .start_test_run(&missing_id, "t1", &workspace_id, json!({}))
        .await;
    let failed = harness.wait_run_status(&run_id, &["failed", "succeeded"]).await;
    assert_eq!(failed.status, "failed");
    assert!(failed.error.unwrap_or_default().contains("没有交付「标题」"));

    let mut missing_file_bot = bot_node("missing_file", "缺文件", Vec::new(), 0, 10);
    missing_file_bot["files"] = json!(["missing.md"]);
    let missing_file = make_single("缺文件", missing_file_bot, false);
    let missing_file_id = harness.create_workflow("缺文件", missing_file).await;
    let run_id = harness
        .start_test_run(&missing_file_id, "t1", &workspace_id, json!({}))
        .await;
    let failed = harness.wait_run_status(&run_id, &["failed", "succeeded"]).await;
    assert_eq!(failed.status, "failed");
    assert!(failed.error.unwrap_or_default().contains("没有交付文件产物"));

    // 越界路径在测试启动前就被拦截。
    let mut escape_bot = bot_node("ok", "越界文件", Vec::new(), 0, 10);
    escape_bot["files"] = json!(["../outside.txt"]);
    let escape = make_single("越界产物", escape_bot, false);
    let escape_id = harness.create_workflow("越界产物", escape).await;
    let error = harness
        .control
        .workflow_test_run(&WorkflowTestRunRequest {
            workflow_id: escape_id,
            expected_version: None,
            entry_node_id: Some("t1".to_owned()),
            workspace_id: Some(workspace_id.clone()),
            input: Some(json!({})),
        })
        .expect_err("越界文件产物必须拦截");
    assert!(error.message.contains("路径非法"), "{}", error.message);

    // 条件引用不存在/未连接字段在测试启动前被拦截。
    let mut dangling = base_graph("悬空字段", &workspace_id, "serial", false);
    dangling["nodes"] = json!([
        trigger_node("t1", json!({"kind": "task", "entry_label": "入口"})),
        bot_node("bot", "上游 BOT", vec![field("f", "结论", "text")], 0, 10),
        {
            "id": "cond",
            "type": "condition",
            "title": "条件",
            "position": pos(),
            "branches": [{
                "id": "yes",
                "label": "是",
                "condition": {
                    "kind": "group",
                    "combinator": "all",
                    "items": [{
                        "kind": "leaf",
                        "field": {"node_id": "bot", "field_id": "ghost"},
                        "operator": "eq",
                        "value": "x"
                    }]
                }
            }]
        },
        {"id": "out", "type": "output", "title": "交付", "position": pos(), "deliverables": []}
    ]);
    dangling["edges"] = json!([
        edge("e1", "t1", "out", "bot", "in", "trigger"),
        edge("e2", "bot", "out", "cond", "in", "result"),
        edge("e3", "cond", "yes", "out", "in", "yes"),
        edge("e4", "cond", "else", "out", "in", "else")
    ]);
    let dangling_id = harness.create_workflow("悬空字段", dangling).await;
    let error = harness
        .control
        .workflow_test_run(&WorkflowTestRunRequest {
            workflow_id: dangling_id,
            expected_version: None,
            entry_node_id: Some("t1".to_owned()),
            workspace_id: Some(workspace_id.clone()),
            input: Some(json!({})),
        })
        .expect_err("悬空条件字段必须拦截");
    assert!(error.message.contains("条件引用的字段不存在"), "{}", error.message);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn acceptance_ac5_approval_center_lists_business_todos_and_infinite_wait_survives() {
    let root_dir = tempfile::Builder::new()
        .prefix("aether-v2-ac5-")
        .tempdir()
        .unwrap();
    let harness = Harness::new(Arc::new(|request: &AgentRequest, _attempt: u32| {
        match request.node_id.as_str() {
            "write" => Ok(json!({"content": "初稿"})),
            "publish" => Ok(json!({"content": "发布"})),
            _ => Ok(json!({"content": "ok"})),
        }
    }))
    .await;
    let workspace_id = harness.seed_workspace(root_dir.path().to_str().unwrap()).await;
    let graph = approval_graph_with_action(&workspace_id, "fail", None);
    let workflow_id = harness.create_workflow("无限等待", graph).await;
    let run_id = harness
        .start_test_run(&workflow_id, "t1", &workspace_id, json!({}))
        .await;
    harness
        .wait_run_status(&run_id, &["waiting_approval", "failed"])
        .await;

    // 审批中心返回业务待办（独立于工具授权票据），并报告可打回的上游 BOT。
    let listed = harness
        .control
        .approval_list_pending(&ApprovalListPendingRequest {
            workflow_run_id: Some(run_id.clone()),
        })
        .unwrap();
    assert_eq!(listed["business_count"], json!(1));
    assert_eq!(listed["count"], json!(1));
    assert_eq!(listed["tickets"], json!([]), "业务确认不得混入工具授权票据");
    let business = &listed["business_approvals"][0];
    assert_eq!(business["workflow_run_id"], json!(run_id));
    assert_eq!(business["workflow_name"], json!("无限等待"));
    assert_eq!(business["node_title"], json!("人工确认"));
    assert_eq!(business["rework_targets"][0]["id"], json!("write"));
    let approval_id = business["approval_id"].as_str().unwrap().to_owned();
    let version = business["version"].as_i64().unwrap();

    // 无限等待不消耗执行超时预算：时间前进 30 天仍保持等待。
    harness.clock.advance(30 * 24 * 60 * 60 * 1000);
    let mut run = harness
        .reads
        .workflow_run_v2(&run_id)
        .await
        .unwrap()
        .unwrap();
    for _ in 0..5 {
        let _ = harness.runtime.tick().await;
        run = harness
            .reads
            .workflow_run_v2(&run_id)
            .await
            .unwrap()
            .unwrap();
    }
    assert_eq!(run.status, "waiting_approval");

    // 审批中心与运行页并发决定（通过 vs 打回）只有一笔生效。
    let (first, second) = tokio::join!(
        harness.runtime.resolve_approval(
            &approval_id,
            version,
            "approve",
            Some("中心通过"),
            None,
        ),
        harness.runtime.resolve_approval(
            &approval_id,
            version,
            "rework",
            Some("请补充来源"),
            Some("write"),
        )
    );
    assert!(
        first.is_ok() ^ second.is_ok(),
        "并发决定只能一笔成功：first={first:?} second={second:?}"
    );
    let mut succeeded = false;
    for _ in 0..400 {
        let _ = harness.runtime.tick().await;
        run = harness
            .reads
            .workflow_run_v2(&run_id)
            .await
            .unwrap()
            .unwrap();
        if run.status == "succeeded" {
            succeeded = true;
            break;
        }
        if run.status == "waiting_approval" {
            let approvals = harness.reads.approvals_v2(&run_id).await.unwrap();
            if let Some(pending) = approvals
                .iter()
                .find(|item| item.status == "pending" && item.id != approval_id)
            {
                harness
                    .runtime
                    .resolve_approval(
                        &pending.id,
                        pending.version,
                        "approve",
                        Some("打回后通过"),
                        None,
                    )
                    .await
                    .unwrap();
            }
        }
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    assert!(succeeded, "最终决定生效后运行应成功");
    let approvals = harness.reads.approvals_v2(&run_id).await.unwrap();
    assert!(approvals
        .iter()
        .filter(|item| item.status == "approved")
        .count()
        >= 1);
    assert!(approvals
        .iter()
        .filter(|item| item.id == approval_id)
        .all(|item| item.status == "approved" || item.status == "reworked"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn acceptance_ac6_task_due_drag_race_and_dual_source_single_run() {
    let root_dir = tempfile::Builder::new()
        .prefix("aether-v2-ac6-task-")
        .tempdir()
        .unwrap();
    let harness = Harness::new(Arc::new(|request: &AgentRequest, _attempt: u32| {
        if request.node_id == "work" {
            Ok(json!({"content": "任务处理完成"}))
        } else {
            Err(AgentError::new("unexpected", "未知节点", false))
        }
    }))
    .await;
    let workspace_id = harness.seed_workspace(root_dir.path().to_str().unwrap()).await;
    let mut graph = base_graph("任务双来源", &workspace_id, "serial", true);
    graph["nodes"] = json!([
        trigger_node("t_task", json!({"kind": "task", "entry_label": "任务入口"})),
        trigger_node("t_event", json!({"kind": "event", "event_kind": "task_status_changed"})),
        bot_node("work", "处理 BOT", Vec::new(), 0, 10),
        {"id": "out", "type": "output", "title": "交付", "position": pos(), "deliverables": []}
    ]);
    graph["edges"] = json!([
        edge("e1", "t_task", "out", "work", "in", "task"),
        edge("e2", "t_event", "out", "work", "in", "event"),
        edge("e3", "work", "out", "out", "in", "result")
    ]);
    let workflow_id = harness.create_workflow("任务双来源", graph).await;
    let saved = harness
        .control
        .board_task_save(&BoardTaskSaveRequest {
            task_id: None,
            expected_version: None,
            title: "到期任务".to_owned(),
            content: "周报".to_owned(),
            project: "".to_owned(),
            start_at: Some("2020-01-01T00:00".to_owned()),
            end_at: None,
            binding: Some(BoardTaskBindingInput {
                kind: "workflow".to_owned(),
                id: workflow_id.clone(),
                name: "任务双来源".to_owned(),
                entry_node_id: Some("t_task".to_owned()),
            }),
            status: Some("unscheduled".to_owned()),
        })
        .unwrap();
    let task_id = saved["task_id"].as_str().unwrap().to_owned();

    // 到期扫描与用户直接拖动同时命中：只入队一个运行，记录任务绑定与状态订阅两个原因。
    let control = Arc::clone(&harness.control);
    let move_request = BoardTaskMoveRequest {
        task_id: task_id.clone(),
        expected_version: 1,
        status: "in_progress".to_owned(),
    };
    let drag = std::thread::spawn(move || control.board_task_move(&move_request));
    let _ = harness.runtime.tick().await;
    let drag_result = drag.join().unwrap();
    if let Err(error) = &drag_result {
        assert!(
            error.message.contains("版本") || error.message.contains("冲突"),
            "并发拖动只允许出现可刷新的版本冲突：{}",
            error.message
        );
    }
    let runs = harness
        .reads
        .workflow_runs_v2(Some(&workflow_id), &[], 20, 0)
        .await
        .unwrap();
    assert_eq!(runs.len(), 1, "到期与拖动竞争只能启动一次");
    let run_id = runs[0].id.clone();
    let logs = harness
        .reads
        .trigger_logs_v2(Some(&workflow_id), 20)
        .await
        .unwrap();
    assert_eq!(logs.len(), 2, "应记录绑定与状态订阅两条命中：{logs:?}");
    assert!(logs
        .iter()
        .any(|log| log.source_kind == "task" && log.run_id.as_deref() == Some(run_id.as_str())));
    assert!(logs.iter().any(|log| {
        log.source_kind == "event"
            && log.run_id.as_deref() == Some(run_id.as_str())
            && log
                .reason
                .as_deref()
                .unwrap_or("")
                .contains("同时命中")
    }));
    let task = harness.reads.board_task(&task_id).await.unwrap().unwrap();
    assert_eq!(task.enqueue_seq, 1);
    assert_eq!(task.current_run_id.as_deref(), Some(run_id.as_str()));

    let finished = harness.wait_run_status(&run_id, &["succeeded", "failed"]).await;
    assert_eq!(finished.status, "succeeded", "error={:?}", finished.error);
    let mut done_task = None;
    for _ in 0..100 {
        let task = harness.reads.board_task(&task_id).await.unwrap().unwrap();
        if task.status == "done" {
            done_task = Some(task);
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let done_task = done_task.expect("任务结果应回写 done");
    assert_eq!(done_task.current_run_id, None);
    assert_eq!(done_task.last_run_id.as_deref(), Some(run_id.as_str()));

    // 重启后再次扫描：已终态任务不得重复入队。
    let restarted = harness.restarted_runtime().await;
    restarted.tick().await.unwrap();
    let runs_after_restart = harness
        .reads
        .workflow_runs_v2(Some(&workflow_id), &[], 20, 0)
        .await
        .unwrap();
    assert_eq!(runs_after_restart.len(), 1, "重复重启不得重复启动已到期任务");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn acceptance_ac6_serial_fifo_cancel_middle_and_timezone_change_recomputes() {
    let root_dir = tempfile::Builder::new()
        .prefix("aether-v2-ac6-serial-")
        .tempdir()
        .unwrap();
    let started = Arc::new(Mutex::new(Vec::new()));
    let permits = Arc::new(Semaphore::new(0));
    let harness = Harness::new_with_executor(Arc::new(GateAgent {
        started: Arc::clone(&started),
        permits: Arc::clone(&permits),
    }))
    .await;
    let workspace_id = harness.seed_workspace(root_dir.path().to_str().unwrap()).await;
    let mut graph = base_graph("串行取消", &workspace_id, "serial", true);
    graph["nodes"] = json!([
        trigger_node("t1", json!({"kind": "task", "entry_label": "入口"})),
        bot_node("work", "排队 BOT", Vec::new(), 0, 10),
        {"id": "out", "type": "output", "title": "交付", "position": pos(), "deliverables": []}
    ]);
    graph["edges"] = json!([
        edge("e1", "t1", "out", "work", "in", "trigger"),
        edge("e2", "work", "out", "out", "in", "result")
    ]);
    let workflow_id = harness.create_workflow("串行取消", graph).await;
    let mut run_ids = Vec::new();
    for _ in 0..3 {
        run_ids.push(
            harness
                .start_test_run(&workflow_id, "t1", &workspace_id, json!({}))
                .await,
        );
    }
    for _ in 0..200 {
        harness.runtime.tick().await.unwrap();
        if !started.lock().unwrap().is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(started.lock().unwrap().as_slice(), &[run_ids[0].clone()]);
    harness
        .control
        .workflow_run_cancel(&WorkflowRunCancelRequest {
            workflow_run_id: run_ids[1].clone(),
            reason: Some("取消中间项".to_owned()),
        })
        .unwrap();
    let cancelled = harness
        .reads
        .workflow_run_v2(&run_ids[1])
        .await
        .unwrap()
        .unwrap();
    assert_eq!(cancelled.status, "cancelled");
    assert!(
        harness
            .reads
            .node_execs_v2(&run_ids[1])
            .await
            .unwrap()
            .is_empty(),
        "已取消的排队项不得执行"
    );
    permits.add_permits(1);
    let first = harness.wait_run_status(&run_ids[0], &["succeeded", "failed"]).await;
    assert_eq!(first.status, "succeeded");
    for _ in 0..200 {
        harness.runtime.tick().await.unwrap();
        if started.lock().unwrap().len() >= 2 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(
        started.lock().unwrap().as_slice(),
        &[run_ids[0].clone(), run_ids[2].clone()],
        "取消中间项后第三项按 FIFO 继续执行"
    );
    permits.add_permits(1);
    let third = harness.wait_run_status(&run_ids[2], &["succeeded", "failed"]).await;
    assert_eq!(third.status, "succeeded");

    // 时区规则指纹变化后，daemon 启动重算未来计划。
    let tz_graph = {
        let mut g = base_graph("时区重算", &workspace_id, "serial", true);
        g["nodes"] = json!([
            trigger_node("sched", json!({"kind": "schedule", "expression": "0 9 * * *"})),
            bot_node("work", "执行 BOT", Vec::new(), 0, 10),
            {"id": "out", "type": "output", "title": "交付", "position": pos(), "deliverables": []}
        ]);
        g["edges"] = json!([
            edge("e1", "sched", "out", "work", "in", "trigger"),
            edge("e2", "work", "out", "out", "in", "result")
        ]);
        g
    };
    let tz_workflow = harness.create_workflow("时区重算", tz_graph).await;
    let mut trigger = harness
        .reads
        .workflow_triggers_v2(Some(&tz_workflow))
        .await
        .unwrap()
        .remove(0);
    let sentinel = harness.clock.now_ms() + 365 * 24 * 60 * 60 * 1000;
    trigger.next_due_at = Some(sentinel);
    trigger.tz_key = Some("old-timezone".to_owned());
    harness
        .write
        .execute(StoreCommand::WorkflowV2 {
            command: WorkflowV2Command::ReplaceTriggers {
                workflow_id: tz_workflow.clone(),
                triggers: vec![trigger],
            },
        })
        .await
        .unwrap();
    let restarted = harness.restarted_runtime().await;
    restarted.tick().await.unwrap();
    let recomputed = harness
        .reads
        .workflow_triggers_v2(Some(&tz_workflow))
        .await
        .unwrap()
        .remove(0);
    assert_ne!(recomputed.next_due_at, Some(sentinel), "时区变化后不得沿用旧计划");
    let expected = aether_app::workflow::v2_graph::next_cron_after(
        "0 9 * * *",
        harness.clock.now_ms(),
    );
    assert_eq!(recomputed.next_due_at, expected);
    assert_ne!(recomputed.tz_key.as_deref(), Some("old-timezone"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn acceptance_ac7_retry_attempts_default_interval_and_visible_logs() {
    let root_dir = tempfile::Builder::new()
        .prefix("aether-v2-ac7-")
        .tempdir()
        .unwrap();
    let harness = Harness::new(Arc::new(|request: &AgentRequest, _attempt: u32| {
        match request.node_id.as_str() {
            "zero_retry" => Err(AgentError::new("provider_unreachable", "模型离线-零", true)),
            "twice_retry" => Err(AgentError::new("provider_unreachable", "模型离线-两次", true)),
            _ => Ok(json!({"content": "ok"})),
        }
    }))
    .await;
    let workspace_id = harness.seed_workspace(root_dir.path().to_str().unwrap()).await;
    let make_graph = |name: &str, node: Value| {
        let mut graph = base_graph(name, &workspace_id, "serial", true);
        graph["nodes"] = json!([
            trigger_node("t1", json!({"kind": "task", "entry_label": "入口"})),
            node,
            {"id": "out", "type": "output", "title": "交付", "position": pos(), "deliverables": []}
        ]);
        graph["edges"] = json!([
            edge("e1", "t1", "out", "bot", "in", "trigger"),
            edge("e2", "bot", "out", "out", "in", "result")
        ]);
        // 修正节点 id 对应的边端，避免依赖固定 id。
        let node_id = graph["nodes"][1]["id"].as_str().unwrap().to_owned();
        graph["edges"] = json!([
            edge("e1", "t1", "out", &node_id, "in", "trigger"),
            edge("e2", &node_id, "out", "out", "in", "result")
        ]);
        graph
    };

    let zero = make_graph(
        "零次重试",
        bot_node("zero_retry", "零次重试", Vec::new(), 0, 10),
    );
    let zero_id = harness.create_workflow("零次重试", zero).await;
    let run_id = harness
        .start_test_run(&zero_id, "t1", &workspace_id, json!({}))
        .await;
    let failed = harness.wait_run_status(&run_id, &["failed", "succeeded"]).await;
    assert_eq!(failed.status, "failed");
    assert_eq!(harness.agent.call_count("zero_retry"), 1, "0 次重试代表最多 1 次尝试");
    let nodes: Vec<_> = harness
        .reads
        .node_execs_v2(&run_id)
        .await
        .unwrap()
        .into_iter()
        .filter(|node| node.node_id == "zero_retry")
        .collect();
    assert_eq!(nodes.len(), 1);
    assert_eq!(nodes[0].status, "failed");
    assert!(nodes[0].next_attempt_at.is_none());

    let twice = make_graph(
        "两次重试",
        bot_node("twice_retry", "两次重试", Vec::new(), 2, 15),
    );
    let twice_id = harness.create_workflow("两次重试", twice).await;
    let run_id = harness
        .start_test_run(&twice_id, "t1", &workspace_id, json!({}))
        .await;
    let detail = harness
        .control
        .workflow_run_get(&WorkflowRunGetRequest {
            workflow_run_id: run_id.clone(),
            include_nodes: Some(false),
        })
        .unwrap();
    assert_eq!(detail["status"], json!("queued"));
    let failed = harness.wait_run_status(&run_id, &["failed", "succeeded"]).await;
    assert_eq!(failed.status, "failed");
    assert_eq!(harness.agent.call_count("twice_retry"), 3, "2 次重试代表最多 3 次尝试");
    let mut nodes: Vec<_> = harness
        .reads
        .node_execs_v2(&run_id)
        .await
        .unwrap()
        .into_iter()
        .filter(|node| node.node_id == "twice_retry")
        .collect();
    nodes.sort_by_key(|node| node.attempt);
    assert_eq!(nodes.len(), 3);
    assert_eq!(nodes[0].status, "retrying");
    assert_eq!(nodes[1].status, "retrying");
    assert_eq!(nodes[2].status, "failed");
    assert!(nodes[0].next_attempt_at.is_some(), "记录下一次执行时间");
    assert!(nodes[1].next_attempt_at.is_some());
    assert!(nodes[2].next_attempt_at.is_none());
    let detail = harness
        .control
        .workflow_run_get(&WorkflowRunGetRequest {
            workflow_run_id: run_id,
            include_nodes: Some(true),
        })
        .unwrap();
    let logs = detail["logs"].as_array().unwrap();
    assert!(logs
        .iter()
        .any(|log| log["message"].as_str().unwrap_or("").contains("稍后重试")));
    assert!(detail["error"]
        .as_str()
        .unwrap_or("")
        .contains("模型离线-两次"));

    // 省略重试间隔时默认 5 秒。
    let mut default_graph = make_graph(
        "默认间隔",
        bot_node("default_retry", "默认重试", Vec::new(), 2, 10),
    );
    default_graph["nodes"][1]["retry"] = json!({"max_retries": 2});
    let parsed = aether_app::workflow::v2_graph::parse_graph(&default_graph).unwrap();
    assert_eq!(parsed.nodes[1].retry.interval_ms, 5_000);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn acceptance_ac8_workflow_delete_protects_active_and_cleans_artifacts() {
    let root_dir = tempfile::Builder::new()
        .prefix("aether-v2-ac8-delete-")
        .tempdir()
        .unwrap();
    let root_path = root_dir.path().to_path_buf();
    let writer_root = root_path.clone();
    let harness = Harness::new(Arc::new(move |request: &AgentRequest, _attempt: u32| {
        match request.node_id.as_str() {
            "maker" => {
                std::fs::write(writer_root.join("report.md"), "删除清理测试").unwrap();
                Ok(json!({"content": "已生成"}))
            }
            "write" => Ok(json!({"content": "初稿"})),
            "publish" => Ok(json!({"content": "发布"})),
            _ => Ok(json!({"content": "ok"})),
        }
    }))
    .await;
    let workspace_id = harness.seed_workspace(root_path.to_str().unwrap()).await;

    let mut maker = bot_node("maker", "生成 BOT", Vec::new(), 0, 10);
    maker["files"] = json!(["report.md"]);
    let mut artifact_graph = base_graph("产物工作流", &workspace_id, "serial", true);
    artifact_graph["nodes"] = json!([
        trigger_node("t1", json!({"kind": "task", "entry_label": "入口"})),
        maker,
        {
            "id": "out",
            "type": "output",
            "title": "交付",
            "position": pos(),
            "deliverables": [{"edge_id": "e2", "name": "报告.md"}]
        }
    ]);
    artifact_graph["edges"] = json!([
        edge("e1", "t1", "out", "maker", "in", "trigger"),
        edge("e2", "maker", "out", "out", "in", "report")
    ]);
    let artifact_workflow = harness.create_workflow("产物工作流", artifact_graph).await;
    let saved = harness
        .control
        .board_task_save(&BoardTaskSaveRequest {
            task_id: None,
            expected_version: None,
            title: "产物任务".to_owned(),
            content: "内容".to_owned(),
            project: "项目".to_owned(),
            start_at: None,
            end_at: None,
            binding: Some(BoardTaskBindingInput {
                kind: "workflow".to_owned(),
                id: artifact_workflow.clone(),
                name: "产物工作流".to_owned(),
                entry_node_id: Some("t1".to_owned()),
            }),
            status: Some("unscheduled".to_owned()),
        })
        .unwrap();
    let task_id = saved["task_id"].as_str().unwrap().to_owned();
    let moved = harness
        .control
        .board_task_move(&BoardTaskMoveRequest {
            task_id: task_id.clone(),
            expected_version: 1,
            status: "queued".to_owned(),
        })
        .unwrap();
    let run_id = moved["current_run_id"].as_str().unwrap().to_owned();
    let finished = harness.wait_run_status(&run_id, &["succeeded", "failed"]).await;
    assert_eq!(finished.status, "succeeded", "error={:?}", finished.error);
    let artifact_dir = harness.data_dir.join("workflow-artifacts").join(&run_id);
    assert!(artifact_dir.is_dir(), "运行产物应落入受管目录");

    // 等待确认中的活动工作流受保护，不可直接删除。
    let approval_graph = approval_graph_with_action(&workspace_id, "fail", Some(60.0));
    let approval_workflow = harness.create_workflow("活动工作流", approval_graph).await;
    let waiting_run = harness
        .start_test_run(&approval_workflow, "t1", &workspace_id, json!({}))
        .await;
    harness
        .wait_run_status(&waiting_run, &["waiting_approval"])
        .await;
    let error = harness
        .control
        .workflow_delete(&WorkflowDeleteRequest {
            workflow_id: approval_workflow.clone(),
            force: Some(false),
        })
        .expect_err("活动运行应阻止删除工作流");
    assert!(error.message.contains("活动运行"), "{}", error.message);
    assert!(harness
        .reads
        .workflow(&approval_workflow, false)
        .await
        .unwrap()
        .is_some());
    harness
        .control
        .workflow_run_cancel(&WorkflowRunCancelRequest {
            workflow_run_id: waiting_run.clone(),
            reason: Some("删除前取消".to_owned()),
        })
        .unwrap();
    harness.wait_run_status(&waiting_run, &["cancelled"]).await;
    let deleted = harness
        .control
        .workflow_delete(&WorkflowDeleteRequest {
            workflow_id: approval_workflow.clone(),
            force: Some(false),
        })
        .unwrap();
    assert_eq!(deleted["deleted"], json!(true));
    assert!(harness
        .reads
        .workflow(&approval_workflow, false)
        .await
        .unwrap()
        .is_none());

    // 删除已完成工作流：移除受管产物，解除看板绑定但保留任务与结果文字。
    let deleted = harness
        .control
        .workflow_delete(&WorkflowDeleteRequest {
            workflow_id: artifact_workflow.clone(),
            force: Some(false),
        })
        .unwrap();
    assert_eq!(deleted["deleted"], json!(true));
    assert!(!artifact_dir.exists(), "删除工作流后受管产物应清理");
    assert!(harness
        .reads
        .workflow(&artifact_workflow, false)
        .await
        .unwrap()
        .is_none());
    let task = harness.reads.board_task(&task_id).await.unwrap().unwrap();
    assert_eq!(task.title, "产物任务");
    assert_eq!(task.status, "done");
    assert!(task.binding_kind.is_none());
    assert!(task.binding_id.is_none());
    assert!(task.current_run_id.is_none());
    assert!(task.last_run_id.is_none());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn acceptance_ac8_bot_delete_placeholders_and_import_old_new_files() {
    let root_dir = tempfile::Builder::new()
        .prefix("aether-v2-ac8-import-")
        .tempdir()
        .unwrap();
    let harness = Harness::new(Arc::new(|_request: &AgentRequest, _attempt: u32| {
        Ok(json!({"content": "ok"}))
    }))
    .await;
    let workspace_id = harness.seed_workspace(root_dir.path().to_str().unwrap()).await;
    let mut graph = base_graph("BOT 引用流程", &workspace_id, "serial", true);
    graph["nodes"] = json!([
        trigger_node("t1", json!({"kind": "task", "entry_label": "入口"})),
        bot_node("work", "写作 BOT", Vec::new(), 0, 10),
        {"id": "out", "type": "output", "title": "交付", "position": pos(), "deliverables": []}
    ]);
    graph["edges"] = json!([
        edge("e1", "t1", "out", "work", "in", "trigger"),
        edge("e2", "work", "out", "out", "in", "result")
    ]);
    let workflow_id = harness.create_workflow("BOT 引用流程", graph).await;
    let affected = harness
        .runtime
        .handle_bot_deleted("01J0000000000000000000000B")
        .await
        .unwrap();
    assert_eq!(affected.len(), 1);
    let workflow = harness
        .reads
        .workflow(&workflow_id, false)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(workflow.version, 2, "受影响工作流版本递增");
    let definition: Value = serde_json::from_str(&workflow.definition).unwrap();
    assert_eq!(definition["enabled"], json!(false), "删除被引用 BOT 后暂停触发");
    let work = &definition["nodes"][1];
    assert_eq!(work["placeholder"], json!(true));
    assert!(work["bot_id"].is_null());
    assert_eq!(work["allow_workflow"], json!(false));
    assert_eq!(definition["edges"].as_array().unwrap().len(), 2, "保留边与坐标");
    assert_eq!(definition["edges"][0]["to_node"], json!("work"));
    let trigger = harness
        .reads
        .workflow_triggers_v2(Some(&workflow_id))
        .await
        .unwrap()
        .remove(0);
    assert!(!trigger.enabled);
    let placeholder_test = harness.control.workflow_test_run(&WorkflowTestRunRequest {
        workflow_id: workflow_id.clone(),
        expected_version: None,
        entry_node_id: Some("t1".to_owned()),
        workspace_id: Some(workspace_id.clone()),
        input: Some(json!({})),
    });
    let error = placeholder_test.expect_err("占位节点不得执行");
    assert!(error.message.contains("尚未绑定 BOT"), "{}", error.message);

    // 旧版导入明确拒绝；新版导入落为停用草稿。
    let old_path = root_dir.path().join("legacy-workflow.json");
    std::fs::write(
        &old_path,
        serde_json::to_string(&json!({"schema_version": 1, "nodes": [], "edges": []})).unwrap(),
    )
    .unwrap();
    let error = harness
        .control
        .workflow_import(&WorkflowImportRequest {
            source_path: long_path(&old_path),
            name_override: None,
        })
        .expect_err("旧版工作流文件必须拒绝");
    assert!(error.message.contains("旧版工作流文件不再支持导入"), "{}", error.message);

    let mut imported = base_graph("导入的工作流", &workspace_id, "serial", true);
    imported["nodes"] = json!([
        trigger_node("t1", json!({"kind": "task", "entry_label": "入口"})),
        bot_node("work", "导入 BOT", Vec::new(), 0, 10),
        {"id": "out", "type": "output", "title": "交付", "position": pos(), "deliverables": []}
    ]);
    imported["edges"] = json!([
        edge("e1", "t1", "out", "work", "in", "trigger"),
        edge("e2", "work", "out", "out", "in", "result")
    ]);
    let new_path = root_dir.path().join("new-workflow.json");
    std::fs::write(&new_path, serde_json::to_string(&imported).unwrap()).unwrap();
    let result = harness
        .control
        .workflow_import(&WorkflowImportRequest {
            source_path: long_path(&new_path),
            name_override: None,
        })
        .unwrap();
    assert_eq!(result["enabled"], json!(false));
    assert_eq!(result["definition"]["enabled"], json!(false));
    let imported_id = result["workflow_id"].as_str().unwrap().to_owned();
    let trigger = harness
        .reads
        .workflow_triggers_v2(Some(&imported_id))
        .await
        .unwrap()
        .remove(0);
    assert!(!trigger.enabled, "导入文件不能自动启用");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn acceptance_ac8_delete_run_cleans_resources_and_preserves_task() {
    let root_dir = tempfile::Builder::new()
        .prefix("aether-v2-ac8-run-delete-")
        .tempdir()
        .unwrap();
    let root_path = root_dir.path().to_path_buf();
    let writer_root = root_path.clone();
    let harness = Harness::new(Arc::new(move |request: &AgentRequest, _attempt: u32| {
        match request.node_id.as_str() {
            "maker" => {
                std::fs::write(writer_root.join("report.md"), "保留工作区文件").unwrap();
                Ok(json!({"content": "已生成"}))
            }
            "write" => Ok(json!({"content": "初稿"})),
            "publish" => Ok(json!({"content": "发布"})),
            _ => Ok(json!({"content": "ok"})),
        }
    }))
    .await;
    let workspace_id = harness.seed_workspace(root_path.to_str().unwrap()).await;
    let mut maker = bot_node("maker", "生成 BOT", Vec::new(), 0, 10);
    maker["files"] = json!(["report.md"]);
    let mut graph = base_graph("运行删除", &workspace_id, "serial", true);
    graph["nodes"] = json!([
        trigger_node("t1", json!({"kind": "task", "entry_label": "入口"})),
        maker,
        {
            "id": "out",
            "type": "output",
            "title": "交付",
            "position": pos(),
            "deliverables": [{"edge_id": "e2", "name": "报告.md"}]
        }
    ]);
    graph["edges"] = json!([
        edge("e1", "t1", "out", "maker", "in", "trigger"),
        edge("e2", "maker", "out", "out", "in", "report")
    ]);
    let workflow_id = harness.create_workflow("运行删除", graph).await;
    let saved = harness
        .control
        .board_task_save(&BoardTaskSaveRequest {
            task_id: None,
            expected_version: None,
            title: "保留任务".to_owned(),
            content: "内容".to_owned(),
            project: "项目".to_owned(),
            start_at: None,
            end_at: None,
            binding: Some(BoardTaskBindingInput {
                kind: "workflow".to_owned(),
                id: workflow_id.clone(),
                name: "运行删除".to_owned(),
                entry_node_id: Some("t1".to_owned()),
            }),
            status: Some("unscheduled".to_owned()),
        })
        .unwrap();
    let task_id = saved["task_id"].as_str().unwrap().to_owned();
    let moved = harness
        .control
        .board_task_move(&BoardTaskMoveRequest {
            task_id: task_id.clone(),
            expected_version: 1,
            status: "queued".to_owned(),
        })
        .unwrap();
    let run_id = moved["current_run_id"].as_str().unwrap().to_owned();
    let finished = harness.wait_run_status(&run_id, &["succeeded", "failed"]).await;
    assert_eq!(finished.status, "succeeded", "error={:?}", finished.error);
    let artifact_dir = harness.data_dir.join("workflow-artifacts").join(&run_id);
    assert!(artifact_dir.is_dir());
    let task_before = harness.reads.board_task(&task_id).await.unwrap().unwrap();
    assert_eq!(task_before.status, "done");
    let last_result = task_before.last_result.clone();

    let deleted = harness
        .control
        .workflow_run_delete(&WorkflowRunDeleteRequest {
            workflow_run_id: run_id.clone(),
        })
        .unwrap();
    assert_eq!(deleted["deleted"], json!(true));
    assert!(harness.reads.workflow_run_v2(&run_id).await.unwrap().is_none());
    assert!(!artifact_dir.exists(), "删除运行后受管产物应清理");
    assert!(root_path.join("report.md").is_file(), "删除运行不得删除工作区文件");
    assert!(harness
        .reads
        .workflow(&workflow_id, false)
        .await
        .unwrap()
        .is_some());
    let task = harness.reads.board_task(&task_id).await.unwrap().unwrap();
    assert_eq!(task.status, "done");
    assert_eq!(task.title, "保留任务");
    assert_eq!(task.binding_id.as_deref(), Some(workflow_id.as_str()));
    assert_eq!(task.last_result, last_result, "保留任务结果文字");
    assert!(task.current_run_id.is_none());
    assert!(task.last_run_id.is_none());

    // 活动运行受保护，先取消并等到终态后才能删除。
    let approval_graph = approval_graph_with_action(&workspace_id, "fail", Some(60.0));
    let approval_wf = harness.create_workflow("活动运行删除保护", approval_graph).await;
    let waiting_run = harness
        .start_test_run(&approval_wf, "t1", &workspace_id, json!({}))
        .await;
    harness
        .wait_run_status(&waiting_run, &["waiting_approval"])
        .await;
    let error = harness
        .control
        .workflow_run_delete(&WorkflowRunDeleteRequest {
            workflow_run_id: waiting_run.clone(),
        })
        .expect_err("活动运行不可删除");
    assert!(error.message.contains("活动运行"), "{}", error.message);
    harness
        .control
        .workflow_run_cancel(&WorkflowRunCancelRequest {
            workflow_run_id: waiting_run.clone(),
            reason: Some("删除前取消".to_owned()),
        })
        .unwrap();
    harness.wait_run_status(&waiting_run, &["cancelled"]).await;
    harness
        .control
        .workflow_run_delete(&WorkflowRunDeleteRequest {
            workflow_run_id: waiting_run.clone(),
        })
        .unwrap();
    assert!(harness
        .reads
        .workflow_run_v2(&waiting_run)
        .await
        .unwrap()
        .is_none());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn acceptance_ac6_rejected_run_writes_task_failure_reason_and_link() {
    let root_dir = tempfile::Builder::new()
        .prefix("aether-v2-ac6-reject-task-")
        .tempdir()
        .unwrap();
    let harness = Harness::new(Arc::new(|request: &AgentRequest, _attempt: u32| {
        match request.node_id.as_str() {
            "write" => Ok(json!({"content": "初稿"})),
            "publish" => Ok(json!({"content": "发布"})),
            _ => Ok(json!({"content": "ok"})),
        }
    }))
    .await;
    let workspace_id = harness.seed_workspace(root_dir.path().to_str().unwrap()).await;
    let graph = approval_graph_with_action(&workspace_id, "fail", Some(60.0));
    let workflow_id = harness.create_workflow("否决回写", graph).await;
    let saved = harness
        .control
        .board_task_save(&BoardTaskSaveRequest {
            task_id: None,
            expected_version: None,
            title: "会被否决的任务".to_owned(),
            content: "内容".to_owned(),
            project: "".to_owned(),
            start_at: None,
            end_at: None,
            binding: Some(BoardTaskBindingInput {
                kind: "workflow".to_owned(),
                id: workflow_id.clone(),
                name: "否决回写".to_owned(),
                entry_node_id: Some("t1".to_owned()),
            }),
            status: Some("unscheduled".to_owned()),
        })
        .unwrap();
    let task_id = saved["task_id"].as_str().unwrap().to_owned();
    let moved = harness
        .control
        .board_task_move(&BoardTaskMoveRequest {
            task_id: task_id.clone(),
            expected_version: 1,
            status: "queued".to_owned(),
        })
        .unwrap();
    let run_id = moved["current_run_id"].as_str().unwrap().to_owned();
    harness
        .wait_run_status(&run_id, &["waiting_approval"])
        .await;
    let (approval_id, version) = pending_approval(&harness.reads, &run_id).await;
    harness
        .control
        .workflow_approval_resolve(&WorkflowApprovalResolveRequest {
            approval_id,
            expected_version: version,
            decision: "reject".to_owned(),
            note: Some("内容方向不对".to_owned()),
            rework_target: None,
        })
        .unwrap();
    let rejected = harness
        .wait_run_status(&run_id, &["rejected", "failed"])
        .await;
    assert_eq!(rejected.status, "rejected");
    let mut failed_task = None;
    for _ in 0..200 {
        let task = harness.reads.board_task(&task_id).await.unwrap().unwrap();
        if task.status == "failed" {
            failed_task = Some(task);
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let task = failed_task.expect("否决后看板任务应回写 failed");
    assert!(task
        .failure_reason
        .as_deref()
        .unwrap_or("")
        .contains("内容方向不对"));
    assert_eq!(task.last_run_id.as_deref(), Some(run_id.as_str()));
    assert!(task.current_run_id.is_none());
}
