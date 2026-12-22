//! M3-02：会话命令与消息分页后端集成测试。
//!
//! 覆盖：
//! - `messages_page`：按 `last_seq` 分页（升序、`complete` 判定，含
//!   `last_seq >= max_seq` 边界）；`last_seq` 缺省返回最近一页（events 与 messages
//!   均为**尾部** `limit` 条、升序）；`messages` 空值口径（最近一页 `Some([])` /
//!   补读页字段省略）；缺口 > 10k → `readback_gap_too_large`（同码透传）；
//! - `session_create`：`model` 透传落库（UI-05）；`session_list` 可见；
//! - `session_send` / `session_interrupt` / `session_dispose`：run 串行语义由
//!   `SessionManager` 承接，本层只验证命令接线与回执形状（真实适配器路径见
//!   `m3_02_adapter_executor.rs`）；
//! - `runtimes_list`：监督器注册表快照（含能力清单；未接线 → `core_not_ready`）。
//!
//! 测试豁免（AGENTS §2.2）：测试代码允许 unwrap/expect/panic。
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::fs;
use std::path::Path;
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use aether_app::core_health::{boot_core_full, CoreBoot, StaticRuntimeSummaries};
use aether_app::ipc::backend::{IpcBackend, NotImplementedBackend};
use aether_app::ipc::dto::{
    MessagesPageRequest, RuntimesListRequest, SessionCreateRequest, SessionDeleteRequest,
    SessionIdRequest, SessionListRequest, SessionRenameRequest, SessionSendRequest,
    WorkspaceSetRequest, WorkspacesListRequest,
};
use aether_app::ipc::error::IpcErrorCode;
use aether_app::runtime_control::{boot_supervisor, mock_spec};
use aether_app::session_backend::SessionBackend;
use aether_control::{
    ExecutorFuture, ExecutorOutcome, LifecycleConfig, RunExecutor, RunRequest, SessionManager,
    SystemClock,
};
use aether_core::{
    Message, MessageId, MessageRole, PermissionMode, RuntimeId, Session, SessionId, SessionStatus,
    TokenUsage, Workspace, WorkspaceId, WorkspaceSsh, WorkspaceSshAuthKind, WorkspaceTransport,
    THINKING_DEPTH_DEFAULT,
};
use aether_store::{ReadPool, StoreCommand, WriteQueue};
use serde_json::{json, Value};
use tempfile::TempDir;

/// 测试注入的补读缺口上限（默认值等于核心 `READBACK_MAX_GAP`，由单测断言；
/// 此处用小值避免在测试中提交 1 万条事件——常量级调参，见任务证据）。
const GAP_LIMIT: u64 = 8;

/// 测试执行器：记录 `RunRequest` 后等待取消（用于 interrupt 语义）。
#[derive(Default)]
struct StubExecutor {
    requests: Mutex<Vec<RunRequest>>,
}

impl StubExecutor {
    fn requests(&self) -> Vec<RunRequest> {
        match self.requests.lock() {
            Ok(guard) => guard.clone(),
            Err(poisoned) => poisoned.into_inner().clone(),
        }
    }
}

impl RunExecutor for StubExecutor {
    fn execute(&self, request: RunRequest) -> ExecutorFuture<'_> {
        Box::pin(async move {
            match self.requests.lock() {
                Ok(mut guard) => guard.push(request.clone()),
                Err(poisoned) => poisoned.into_inner().push(request.clone()),
            }
            request.cancel.cancelled().await;
            ExecutorOutcome::Cancelled {
                reason: Some("stub_interrupt".to_owned()),
            }
        })
    }
}

struct Harness {
    #[allow(dead_code)]
    dir: TempDir,
    #[allow(dead_code)]
    runtime: tokio::runtime::Runtime,
    #[allow(dead_code)]
    slot: Arc<aether_app::shutdown::StorageSlot>,
    pipeline: aether_control::EventPipeline,
    reads: ReadPool,
    #[allow(dead_code)]
    write: WriteQueue,
    #[allow(dead_code)]
    manager: SessionManager,
    backend: Arc<dyn IpcBackend>,
    stub: Arc<StubExecutor>,
}

fn new_runtime() -> tokio::runtime::Runtime {
    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("构建 tokio 运行时")
}

fn harness() -> Harness {
    let dir = TempDir::new().expect("临时目录");
    let runtime = new_runtime();
    let handle = runtime.handle().clone();
    let CoreBoot {
        storage: slot,
        reads,
        write,
        pipeline,
        ..
    } = boot_core_full(
        dir.path(),
        &handle,
        Arc::new(StaticRuntimeSummaries::unwired()),
    )
    .expect("启动核心（存储 + 管线）");
    let supervisor = Arc::new(
        boot_supervisor(
            vec![mock_spec("mock", "definitely-missing-adapter-binary")],
            Some(&dir.path().join("adapters.json")),
        )
        .expect("构造监督器"),
    );
    let stub = Arc::new(StubExecutor::default());
    let manager = SessionManager::new(
        LifecycleConfig::default(),
        Arc::new(SystemClock),
        write.clone(),
        reads.clone(),
        pipeline.clone(),
        stub.clone(),
    );
    let backend: Arc<dyn IpcBackend> = Arc::new(
        SessionBackend::new(
            Arc::new(NotImplementedBackend),
            Some(manager.clone()),
            None,
            Some(reads.clone()),
            Some(Arc::clone(&supervisor)),
            handle,
        )
        .with_data_dir(dir.path())
        .with_workspace_store(write.clone())
        .with_gap_limit(GAP_LIMIT),
    );
    Harness {
        dir,
        runtime,
        slot,
        pipeline,
        reads,
        write,
        manager,
        backend,
        stub,
    }
}

fn event(index: usize, session: &str) -> Value {
    json!({
        "v": 1,
        "id": format!("01J{index:023}"),
        "session_id": session,
        "run_id": null,
        "runtime_id": "mock",
        "seq": 0,
        "ts": 1_700_000_000_000i64,
        "type": "log",
        "payload": { "level": "info", "message": format!("m3-02-{index}") },
    })
}

/// 大载荷事件（M9-04 响应预算用例；payload 约 `bytes` 字节）。
fn sized_event(index: usize, session: &str, bytes: usize) -> Value {
    json!({
        "v": 1,
        "id": format!("01J{index:023}"),
        "session_id": session,
        "run_id": null,
        "runtime_id": "mock",
        "seq": 0,
        "ts": 1_700_000_000_000i64,
        "type": "log",
        "payload": { "level": "info", "message": "x".repeat(bytes) },
    })
}

fn wait_until(timeout: Duration, predicate: impl Fn() -> bool) -> bool {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if predicate() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    predicate()
}

fn session_create(backend: &dyn IpcBackend, title: &str, model: Option<&str>) -> Value {
    let request = SessionCreateRequest {
        runtime_id: Some("mock".to_owned()),
        title: title.to_owned(),
        workspace_id: None,
        model: model.map(str::to_owned),
        thinking_depth: None,
        // 显式使用 workspace_write，省略时按 ADR-048 默认使用 danger_full_access。
        permission_mode: Some("workspace_write".to_owned()),
        bot_id: None,
        preset_id: None,
        allowed_bots: None,
        provider_id: None,
        auto_title: None,
    };
    backend.session_create(&request).expect("session_create")
}

/// 直接插入会话行（不产生事件/消息）：用于 `messages_page` 空值形状断言。
fn insert_empty_session(h: &Harness, session_id: &str) {
    let session = Session {
        id: SessionId::new(session_id).unwrap(),
        runtime_id: RuntimeId::new("mock").unwrap(),
        workspace_id: None,
        parent_session_id: None,
        title: "M3-02 空会话".to_owned(),
        status: SessionStatus::Idle,
        model: None,
        thinking_depth: THINKING_DEPTH_DEFAULT,
        permission_mode: PermissionMode::default(),
        bot_id: None,
        session_type: aether_core::SessionType::General,
        bot_name_snapshot: None,
        allowed_bots: Vec::new(),
        bot_delegation_counts: std::collections::BTreeMap::new(),
        system_prompt: None,
        config: json!({}),
        token_usage: TokenUsage::default(),
        created_at: 1,
        updated_at: 1,
        closed_at: None,
    };
    h.runtime
        .block_on(h.write.execute(StoreCommand::InsertSession { session }))
        .expect("插入空会话");
}

/// 最近一页（`last_seq` 缺省）。
fn latest_page(h: &Harness, session_id: &str, limit: u32) -> Value {
    h.backend
        .messages_page(&MessagesPageRequest {
            session_id: session_id.to_owned(),
            last_seq: None,
            limit: Some(limit),
            max_bytes: None,
            next_cursor: None,
        })
        .expect("最近一页")
}

/// 响应 `messages` 数组的 seq 列表（升序断言用）。
fn message_seqs(page: &Value) -> Vec<u64> {
    page["messages"]
        .as_array()
        .expect("messages 数组")
        .iter()
        .map(|message| message["seq"].as_u64().expect("message.seq"))
        .collect()
}

#[test]
fn messages_page_pages_backfill_latest_and_guards_gap() {
    let h = harness();
    let session = "01J8ZQ5R0N7W9Y8X6V4T2S0K1M";
    let _seed = session_create(h.backend.as_ref(), "M3-02 运行时种子", None);
    insert_empty_session(&h, session);
    for index in 1..=5 {
        h.runtime
            .block_on(h.pipeline.submit(event(index, session)))
            .expect("提交事件");
    }

    // 补读：seq > 2（升序、complete、max_seq）。
    let page = h
        .backend
        .messages_page(&MessagesPageRequest {
            session_id: session.to_owned(),
            last_seq: Some(2),
            limit: Some(10),
            max_bytes: None,
            next_cursor: None,
        })
        .expect("补读");
    assert_eq!(page["max_seq"], 5);
    assert_eq!(page["complete"], true);
    let seqs: Vec<u64> = page["events"]
        .as_array()
        .expect("events 数组")
        .iter()
        .map(|event| event["seq"].as_u64().expect("seq"))
        .collect();
    assert_eq!(seqs, vec![3, 4, 5]);

    // 最近一页：升序返回尾部。
    let latest = h
        .backend
        .messages_page(&MessagesPageRequest {
            session_id: session.to_owned(),
            last_seq: None,
            limit: Some(2),
            max_bytes: None,
            next_cursor: None,
        })
        .expect("最近一页");
    assert_eq!(latest["max_seq"], 5);
    assert_eq!(latest["complete"], true);
    let seqs: Vec<u64> = latest["events"]
        .as_array()
        .expect("events 数组")
        .iter()
        .map(|event| event["seq"].as_u64().expect("seq"))
        .collect();
    assert_eq!(seqs, vec![4, 5]);

    // 缺口超过注入上限 → readback_gap_too_large（同码透传；不返回事件）。
    // 默认上限等于核心 READBACK_MAX_GAP（10k），由下方 `default_gap_limit_*` 单测锁定；
    // 本用例注入小值以避免在集成测试中提交 1 万条事件。
    for index in 6..=(GAP_LIMIT as usize + 5) {
        h.runtime
            .block_on(h.pipeline.submit(event(index, session)))
            .expect("提交事件");
    }
    let error = h
        .backend
        .messages_page(&MessagesPageRequest {
            session_id: session.to_owned(),
            last_seq: Some(0),
            limit: Some(500),
            max_bytes: None,
            next_cursor: None,
        })
        .expect_err("缺口超过上限必须拒绝自动补发");
    assert_eq!(error.code, IpcErrorCode::ReadbackGapTooLarge);
    assert_eq!(error.code.as_str(), "readback_gap_too_large");

    // 边界内（gap == 上限）仍可补读。
    let page = h
        .backend
        .messages_page(&MessagesPageRequest {
            session_id: session.to_owned(),
            last_seq: Some(5),
            limit: Some(500),
            max_bytes: None,
            next_cursor: None,
        })
        .expect("边界内补读");
    assert_eq!(page["complete"], true);

    // `complete` 边界：last_seq > max_seq（越过最新）→ 空 events + complete=true。
    let boundary = h
        .backend
        .messages_page(&MessagesPageRequest {
            session_id: session.to_owned(),
            last_seq: Some(GAP_LIMIT + 100),
            limit: Some(500),
            max_bytes: None,
            next_cursor: None,
        })
        .expect("越过最新断点");
    assert_eq!(boundary["max_seq"], GAP_LIMIT + 5);
    assert_eq!(
        boundary["complete"], true,
        "越过最新视为已到最新：{boundary}"
    );
    assert_eq!(
        boundary["events"].as_array().expect("events 数组").len(),
        0,
        "越过最新无待补事件：{boundary}"
    );
}

#[test]
fn messages_page_latest_returns_tail_ascending_and_option_shape() {
    let h = harness();

    // 空值口径：最近一页无消息 → `messages` 字段存在且为 `[]`（`Some([])`）。
    // 以无事件、无消息的真实会话行覆盖完整形状（`max_seq=null`）。
    let _seed = session_create(h.backend.as_ref(), "M3-02 运行时种子", None);
    let empty_id = "01J8ZQ5R0N7W9Y8X6V4T2S0K9Z";
    insert_empty_session(&h, empty_id);
    let empty = latest_page(&h, empty_id, 2);
    assert!(
        empty.get("messages").is_some(),
        "最近一页必须返回 messages 字段（空为 []）：{empty}"
    );
    assert_eq!(
        empty["messages"].as_array().expect("messages 数组").len(),
        0
    );
    assert_eq!(empty["max_seq"], Value::Null);
    assert_eq!(empty["complete"], true);

    // 创建会话并插入 3 条消息（store 按会话自增 seq → 1..3）。
    let created = session_create(h.backend.as_ref(), "M3-02 尾部消息", None);
    let session_id = created["id"].as_str().expect("会话 id").to_owned();
    for index in 1..=3u32 {
        let message = Message {
            id: MessageId::new(format!("01J8ZQ5R0N7W9Y8X6V4T2S0K{index}")).expect("message id"),
            session_id: SessionId::new(session_id.clone()).expect("session id"),
            run_id: None,
            client_msg_id: None,
            role: MessageRole::User,
            content: format!("尾部消息 {index}"),
            content_parts: None,
            tool_calls: None,
            parent_message_id: None,
            seq: 0,
            created_at: 1_700_000_000_000 + i64::from(index),
        };
        h.runtime
            .block_on(h.write.execute(StoreCommand::InsertMessage { message }))
            .expect("插入消息");
    }

    // 尾部分页：limit=2 → 最后 2 条、升序、首条 seq=2。
    let latest = latest_page(&h, &session_id, 2);
    assert_eq!(message_seqs(&latest), vec![2, 3], "尾部 limit 条（升序）");
    assert_eq!(latest["messages"][0]["seq"], 2, "首条为尾部窗口起点");
    assert_eq!(latest["messages"][0]["content"], "尾部消息 2");
    assert_eq!(latest["messages"][1]["content"], "尾部消息 3");
    assert_eq!(latest["complete"], true);

    // 补读页：`messages` 字段省略（`None` → 不序列化）。
    let backfill = h
        .backend
        .messages_page(&MessagesPageRequest {
            session_id: session_id.clone(),
            last_seq: Some(0),
            limit: Some(2),
            max_bytes: None,
            next_cursor: None,
        })
        .expect("补读页");
    assert!(
        backfill.get("messages").is_none(),
        "补读热路径不附带消息历史：{backfill}"
    );
}

#[test]
fn default_gap_limit_matches_core_constant() {
    let backend = SessionBackend::new(
        Arc::new(NotImplementedBackend),
        None,
        None,
        None,
        None,
        new_runtime().handle().clone(),
    );
    assert_eq!(
        backend.gap_limit(),
        aether_control::READBACK_MAX_GAP,
        "默认缺口上限必须与核心一致（10k，D4）"
    );
    assert_eq!(backend.gap_limit(), 10_000);
}

#[test]
fn session_create_persists_model_and_send_interrupt_dispose_are_wired() {
    let h = harness();
    let created = session_create(h.backend.as_ref(), "M3-02 工作台", Some("deepseek-v4-pro"));
    let session_id = created["id"].as_str().expect("会话 id").to_owned();
    assert_eq!(created["model"], "deepseek-v4-pro", "UI-05 会话级模型透传");
    assert_eq!(created["status"], "idle");

    // 落库断言：model 写入 sessions.model（读连接池）。
    let stored = h
        .runtime
        .block_on(
            h.reads
                .session(&SessionId::new(session_id.clone()).unwrap()),
        )
        .expect("读会话")
        .expect("会话存在");
    assert_eq!(stored.model.as_deref(), Some("deepseek-v4-pro"));

    // session_list 可见（按 runtime 过滤）。
    let list = h
        .backend
        .session_list(&SessionListRequest {
            runtime_id: Some("mock".to_owned()),
            status: None,
            limit: None,
            include_children: None,
            include_workflow: None,
        })
        .expect("session_list");
    let list = list.as_array().expect("列表数组");
    assert!(list.iter().any(|item| item["id"] == session_id));

    // send：ack 快路径（stub 执行器不产生终态，run 保持执行中）。
    let ack = h
        .backend
        .session_send(&SessionSendRequest {
            session_id: session_id.clone(),
            text: "hello workbench".to_owned(),
            client_msg_id: "01J8ZQ5R0N7W9Y8X6V4T2S0K1N".to_owned(),
            thinking_depth: None,
            references: Vec::new(),
            provider_id: None,
            model: None,
            subagent_context: None,
            attachments: None,
            priority: None,
            timeout_ms: None,
            max_attempts: None,
        })
        .expect("session_send");
    let run_id = ack["run_id"].as_str().expect("run_id").to_owned();
    assert_eq!(ack["queued"], false);
    assert_eq!(ack["duplicate"], false);
    assert!(wait_until(Duration::from_secs(5), || {
        !h.stub.requests().is_empty()
    }));
    assert_eq!(h.stub.requests()[0].text, "hello workbench");

    // 最近一页附带消息历史（工作台基线）：用户消息可读回；补读页不附带。
    let latest = h
        .backend
        .messages_page(&MessagesPageRequest {
            session_id: session_id.clone(),
            last_seq: None,
            limit: Some(50),
            max_bytes: None,
            next_cursor: None,
        })
        .expect("最近一页");
    let messages = latest["messages"].as_array().expect("messages 数组");
    assert!(messages
        .iter()
        .any(|message| message["role"] == "user" && message["content"] == "hello workbench"));
    let backfill = h
        .backend
        .messages_page(&MessagesPageRequest {
            session_id: session_id.clone(),
            last_seq: Some(0),
            limit: Some(50),
            max_bytes: None,
            next_cursor: None,
        })
        .expect("补读页");
    assert!(
        backfill.get("messages").is_none(),
        "补读热路径不附带消息历史：{backfill}"
    );

    // interrupt：在途 run 转 cancelled（会话回 idle 可续聊由 M2-05 覆盖）。
    let report = h
        .backend
        .session_interrupt(&SessionIdRequest {
            session_id: session_id.clone(),
        })
        .expect("session_interrupt");
    assert_eq!(report["interrupted_run"], run_id);

    // dispose：终态 completed/cancelled。
    let disposed = h
        .backend
        .session_dispose(&SessionIdRequest {
            session_id: session_id.clone(),
        })
        .expect("session_dispose");
    let status = disposed["status"].as_str().unwrap_or_default();
    assert!(matches!(status, "completed" | "cancelled"), "{disposed}");
}

#[test]
fn auto_title_fills_from_first_message_and_manual_rename_wins() {
    let h = harness();
    let create = |title: &str, auto_title: bool| SessionCreateRequest {
        runtime_id: Some("mock".to_owned()),
        title: title.to_owned(),
        workspace_id: None,
        model: None,
        provider_id: None,
        thinking_depth: None,
        // 显式使用 workspace_write，省略时按 ADR-048 默认使用 danger_full_access。
        permission_mode: Some("workspace_write".to_owned()),
        bot_id: None,
        preset_id: None,
        allowed_bots: None,
        auto_title: Some(auto_title),
    };
    let send = |session_id: &str, text: &str, client_msg_id: &str| SessionSendRequest {
        session_id: session_id.to_owned(),
        text: text.to_owned(),
        client_msg_id: client_msg_id.to_owned(),
        thinking_depth: None,
        references: Vec::new(),
        provider_id: None,
        model: None,
        subagent_context: None,
        attachments: None,
        priority: None,
        timeout_ms: None,
        max_attempts: None,
    };

    // 1) 未填标题（auto_title=true）：首条用户消息生成标题，并清除标记。
    let created = h
        .backend
        .session_create(&create("会话 12:00", true))
        .expect("session_create");
    let session_id = created["id"].as_str().expect("会话 id").to_owned();
    let ack = h
        .backend
        .session_send(&send(
            &session_id,
            "帮我修复登录 bug\n\n补充复现步骤",
            "01J8ZQ5R0N7W9Y8X6V4T2S0K1P",
        ))
        .expect("session_send");
    assert_eq!(ack["duplicate"], false);
    // 模型/回退标题在后台任务中生成；等待 `session.updated` 对应的 DB 标题落库。
    assert!(
        wait_until(Duration::from_secs(5), || {
            h.runtime
                .block_on(
                    h.reads
                        .session(&SessionId::new(session_id.clone()).unwrap()),
                )
                .ok()
                .flatten()
                .is_some_and(|row| row.title == "帮我修复登录 bug")
        }),
        "自动标题应在后台生成"
    );
    let stored = h
        .runtime
        .block_on(h.reads.session(&SessionId::new(session_id).unwrap()))
        .expect("读会话")
        .expect("会话存在");
    assert_eq!(stored.title, "帮我修复登录 bug");
    assert!(!aether_control::session_title_auto(&stored.config));

    // 2) 首条消息前手动改名：清除自动标题标记，发送后标题不被覆盖。
    let created = h
        .backend
        .session_create(&create("会话 13:00", true))
        .expect("session_create");
    let session_id = created["id"].as_str().expect("会话 id").to_owned();
    h.backend
        .session_rename(&SessionRenameRequest {
            session_id: session_id.clone(),
            title: "手动标题".to_owned(),
        })
        .expect("session_rename");
    h.backend
        .session_send(&send(
            &session_id,
            "这条消息不应成为标题",
            "01J8ZQ5R0N7W9Y8X6V4T2S0K1Q",
        ))
        .expect("session_send");
    // 手动改名已清除自动标题标记：后台任务（若有）不得覆盖手动标题。
    std::thread::sleep(Duration::from_millis(200));
    let stored = h
        .runtime
        .block_on(h.reads.session(&SessionId::new(session_id).unwrap()))
        .expect("读会话")
        .expect("会话存在");
    assert_eq!(stored.title, "手动标题");
    assert!(!aether_control::session_title_auto(&stored.config));
}

#[test]
fn runtimes_list_reports_registry_and_requires_supervisor() {
    let h = harness();
    let list = h
        .backend
        .runtimes_list(&RuntimesListRequest::default())
        .expect("runtimes_list");
    let list = list.as_array().expect("数组");
    assert_eq!(list.len(), 1);
    assert_eq!(list[0]["id"], "mock");
    assert_eq!(list[0]["status"], "cold");
    assert!(list[0]["capabilities"].as_array().is_some());
    assert_eq!(list[0]["enabled"], true);

    // 未接线监督器 → core_not_ready（不伪造空列表）。
    let dir = TempDir::new().expect("临时目录");
    let runtime = new_runtime();
    let CoreBoot { reads, storage, .. } = boot_core_full(
        dir.path(),
        runtime.handle(),
        Arc::new(StaticRuntimeSummaries::unwired()),
    )
    .expect("启动核心");
    let backend = SessionBackend::new(
        Arc::new(NotImplementedBackend),
        None,
        None,
        Some(reads),
        None,
        runtime.handle().clone(),
    );
    let error = backend
        .runtimes_list(&RuntimesListRequest::default())
        .expect_err("未接线必须拒绝");
    assert_eq!(error.code, IpcErrorCode::CoreNotReady);
    let _ = storage;
}

#[test]
fn runtimes_list_is_workspace_scoped_and_requires_executor_for_ssh() {
    let h = harness();
    let local_id = WorkspaceId::new("01J0000000000000000000W01").unwrap();
    let local = Workspace::local(
        local_id.clone(),
        "Local",
        h.dir.path().join("local").to_string_lossy(),
        1,
        1,
    );
    h.runtime
        .block_on(
            h.write
                .execute(StoreCommand::UpsertWorkspace { workspace: local }),
        )
        .expect("本地工作区落库");
    let scoped = h
        .backend
        .runtimes_list(&RuntimesListRequest {
            workspace_id: Some(local_id.to_string()),
            server_id: None,
        })
        .expect("本地工作区运行时列表");
    assert_eq!(scoped.as_array().expect("数组")[0]["id"], "mock");

    let ssh_id = WorkspaceId::new("01J0000000000000000000W02").unwrap();
    let remote = Workspace {
        id: ssh_id.clone(),
        name: "Remote".to_owned(),
        root_path: "/srv/app".to_owned(),
        memory_files: Vec::new(),
        transport: WorkspaceTransport::Ssh,
        ssh: Some(WorkspaceSsh {
            host: "203.0.113.7".to_owned(),
            port: 22,
            username: "deploy".to_owned(),
            auth_kind: WorkspaceSshAuthKind::Password,
            credential_ref: None,
            key_path: None,
            host_key_fingerprint: None,
            remote_os: Some("linux".to_owned()),
            remote_arch: Some("x86_64".to_owned()),
            runtime_version: Some("0.1.0".to_owned()),
            last_status: Some("reachable".to_owned()),
            last_error: None,
        }),
        created_at: 1,
        updated_at: 1,
    };
    h.runtime
        .block_on(
            h.write
                .execute(StoreCommand::UpsertWorkspace { workspace: remote }),
        )
        .expect("SSH 工作区落库");
    let error = h
        .backend
        .runtimes_list(&RuntimesListRequest {
            workspace_id: Some(ssh_id.to_string()),
            server_id: None,
        })
        .expect_err("SSH 工作区探测必须要求执行器接线");
    assert_eq!(error.code, IpcErrorCode::CoreNotReady);

    let missing = h
        .backend
        .runtimes_list(&RuntimesListRequest {
            workspace_id: Some("01J0000000000000000000W03".to_owned()),
            server_id: None,
        })
        .expect_err("不存在的工作区必须拒绝");
    assert_eq!(missing.code, IpcErrorCode::WorkspaceNotFound);
}

#[test]
fn messages_page_requires_read_pool() {
    let backend = SessionBackend::new(
        Arc::new(NotImplementedBackend),
        None,
        None,
        None,
        None,
        new_runtime().handle().clone(),
    );
    let error = backend
        .messages_page(&MessagesPageRequest {
            session_id: "01J8ZQ5R0N7W9Y8X6V4T2S0K1M".to_owned(),
            last_seq: None,
            limit: None,
            max_bytes: None,
            next_cursor: None,
        })
        .expect_err("无读连接池必须拒绝");
    assert_eq!(error.code, IpcErrorCode::CoreNotReady);
}

#[test]
fn messages_page_budget_truncates_cursor_resumes_and_zero_progress_is_safe() {
    let h = harness();
    let session = "01J8ZQ5R0N7W9Y8X6V4T2S0K1M";
    let _seed = session_create(h.backend.as_ref(), "M9-04 预算种子", None);
    insert_empty_session(&h, session);
    for index in 1..=5 {
        h.runtime
            .block_on(h.pipeline.submit(sized_event(index, session, 16 * 1024)))
            .expect("提交大载荷事件");
    }

    let first = h
        .backend
        .messages_page(&MessagesPageRequest {
            session_id: session.to_owned(),
            last_seq: Some(0),
            limit: Some(500),
            max_bytes: Some(64 * 1024),
            next_cursor: None,
        })
        .expect("补读首页（预算 64KiB）");
    let first_events = first["events"].as_array().expect("events");
    assert!(
        first_events.len() < 5,
        "64KiB 预算必须截断 5×16KiB 事件：{}",
        first_events.len()
    );
    assert_eq!(first["complete"], json!(false), "截断时不得标记 complete");
    let cursor = first["next_cursor"]
        .as_str()
        .expect("截断必须给 next_cursor");
    assert!(!cursor.is_empty(), "next_cursor 必须不透明非空");

    let mut collected: Vec<u64> = first_events
        .iter()
        .map(|event| event["seq"].as_u64().expect("seq"))
        .collect();
    let mut next = Some(cursor.to_owned());
    let mut pages = 1;
    while let Some(token) = next.take() {
        pages += 1;
        assert!(pages <= 5, "补读不得死循环（零推进）");
        let page = h
            .backend
            .messages_page(&MessagesPageRequest {
                session_id: session.to_owned(),
                last_seq: None,
                limit: Some(500),
                max_bytes: Some(64 * 1024),
                next_cursor: Some(token),
            })
            .expect("游标续读");
        let events = page["events"].as_array().expect("events");
        collected.extend(
            events
                .iter()
                .map(|event| event["seq"].as_u64().expect("seq")),
        );
        next = page["next_cursor"].as_str().map(str::to_owned);
    }
    collected.sort_unstable();
    collected.dedup();
    assert_eq!(
        collected,
        (1..=5).collect::<Vec<_>>(),
        "续读必须无重复/无空洞"
    );

    // 游标与过滤条件（limit）绑定：篡改后 invalid_value。
    let hash = aether_app::ipc::cursor::filter_hash(&[
        aether_app::ipc::cursor::STREAM_EVENTS,
        session,
        "500",
    ]);
    let last_seq = collected.last().copied().unwrap_or(5);
    let zero_progress = aether_app::ipc::cursor::encode_cursor(
        aether_app::ipc::cursor::STREAM_EVENTS,
        last_seq,
        &hash,
    );
    let page = h
        .backend
        .messages_page(&MessagesPageRequest {
            session_id: session.to_owned(),
            last_seq: None,
            limit: Some(500),
            max_bytes: Some(64 * 1024),
            next_cursor: Some(zero_progress),
        })
        .expect("零推进页");
    assert!(
        page["events"].as_array().is_some_and(Vec::is_empty),
        "已到末尾必须空页：{page}"
    );
    assert!(
        page.get("next_cursor").is_none(),
        "空页不得返回同一游标（零推进）"
    );

    let tampered = h.backend.messages_page(&MessagesPageRequest {
        session_id: session.to_owned(),
        last_seq: None,
        limit: Some(499),
        max_bytes: Some(64 * 1024),
        next_cursor: Some(aether_app::ipc::cursor::encode_cursor(
            aether_app::ipc::cursor::STREAM_EVENTS,
            last_seq,
            &hash,
        )),
    });
    match tampered {
        Ok(value) => panic!("游标 filter_hash 不匹配必须拒绝：{value}"),
        Err(error) => {
            assert_eq!(error.code.as_str(), "invalid_value");
            assert_eq!(error.field.as_deref(), Some("next_cursor"));
        }
    }
}

fn git(cwd: &Path, args: &[&str]) {
    let status = Command::new("git")
        .arg("-C")
        .arg(cwd)
        .args(args)
        .status()
        .expect("git spawn");
    assert!(status.success(), "git {:?} failed", args);
}

#[test]
fn full_access_session_requires_bound_workspace() {
    let h = harness();
    let error = h
        .backend
        .session_create(&SessionCreateRequest {
            runtime_id: Some("mock".to_owned()),
            title: "I4c no workspace".to_owned(),
            workspace_id: None,
            model: None,
            thinking_depth: None,
            permission_mode: Some("danger_full_access".to_owned()),
            bot_id: None,
            preset_id: None,
            allowed_bots: None,
            provider_id: None,
            auto_title: None,
        })
        .expect_err("full access without workspace must fail closed");
    assert_eq!(error.code.as_str(), "invalid_value");
}

#[test]
fn full_access_session_uses_git_sandbox_workspace() {
    let h = harness();
    let base_root = h.dir.path().join("repo");
    fs::create_dir_all(&base_root).expect("repo dir");
    git(&base_root, &["init"]);
    git(
        &base_root,
        &["config", "user.email", "sandbox@example.invalid"],
    );
    git(&base_root, &["config", "user.name", "Aether Sandbox Test"]);
    fs::write(base_root.join("notes.txt"), "original\n").expect("notes");
    git(&base_root, &["add", "notes.txt"]);
    git(&base_root, &["commit", "-m", "initial"]);

    let set = WorkspaceSetRequest {
        workspace_id: None,
        root_path: Some(base_root.to_string_lossy().to_string()),
    };
    let canonical = set
        .canonical_root_path()
        .expect("canonical")
        .expect("root_path");
    let bound = h
        .backend
        .workspace_set(&set, Some(canonical.as_path()))
        .expect("workspace_set");
    let base_id = bound["workspace_id"].as_str().expect("base id").to_owned();

    let created = h
        .backend
        .session_create(&SessionCreateRequest {
            runtime_id: Some("mock".to_owned()),
            title: "I4c sandbox".to_owned(),
            workspace_id: Some(base_id.clone()),
            model: None,
            thinking_depth: None,
            permission_mode: Some("danger_full_access".to_owned()),
            bot_id: None,
            preset_id: None,
            allowed_bots: None,
            provider_id: None,
            auto_title: None,
        })
        .expect("session_create");
    let sandbox_id = created["workspace_id"]
        .as_str()
        .expect("sandbox workspace id");
    assert_ne!(sandbox_id, base_id);

    let list = h
        .backend
        .workspaces_list(&WorkspacesListRequest {})
        .expect("workspaces_list");
    let workspaces = list["workspaces"].as_array().expect("workspaces array");
    let sandbox = workspaces
        .iter()
        .find(|item| item["workspace_id"].as_str() == Some(sandbox_id))
        .expect("sandbox workspace row");
    assert!(
        sandbox["name"]
            .as_str()
            .is_some_and(|name| name.starts_with("[sandbox] ")),
        "sandbox name={}",
        sandbox["name"]
    );
    let sandbox_root = Path::new(sandbox["root_path"].as_str().expect("sandbox root"));
    let sandbox_path = sandbox_root.to_path_buf();
    assert!(sandbox_root.join("notes.txt").is_file());
    assert!(base_root.join("notes.txt").is_file());

    let session_id = created["id"].as_str().expect("session id").to_owned();
    h.backend
        .session_delete(&SessionDeleteRequest { session_id })
        .expect("session_delete");
    assert!(!sandbox_path.exists(), "sandbox worktree must be removed");
    assert!(base_root.join("notes.txt").is_file(), "base must remain");
}

#[test]
fn full_access_session_copies_non_git_workspace() {
    let h = harness();
    let base_root = h.dir.path().join("plain");
    fs::create_dir_all(base_root.join("src")).expect("plain dir");
    fs::write(base_root.join("notes.txt"), "original\n").expect("notes");
    fs::write(base_root.join("src").join("main.txt"), "main\n").expect("main");

    let set = WorkspaceSetRequest {
        workspace_id: None,
        root_path: Some(base_root.to_string_lossy().to_string()),
    };
    let canonical = set
        .canonical_root_path()
        .expect("canonical")
        .expect("root_path");
    let bound = h
        .backend
        .workspace_set(&set, Some(canonical.as_path()))
        .expect("workspace_set");
    let base_id = bound["workspace_id"].as_str().expect("base id").to_owned();

    let created = h
        .backend
        .session_create(&SessionCreateRequest {
            runtime_id: Some("mock".to_owned()),
            title: "I4c copy sandbox".to_owned(),
            workspace_id: Some(base_id.clone()),
            model: None,
            thinking_depth: None,
            permission_mode: Some("danger_full_access".to_owned()),
            bot_id: None,
            preset_id: None,
            allowed_bots: None,
            provider_id: None,
            auto_title: None,
        })
        .expect("session_create");
    let sandbox_id = created["workspace_id"]
        .as_str()
        .expect("sandbox workspace id");
    assert_ne!(sandbox_id, base_id);

    let list = h
        .backend
        .workspaces_list(&WorkspacesListRequest {})
        .expect("workspaces_list");
    let workspaces = list["workspaces"].as_array().expect("workspaces array");
    let sandbox = workspaces
        .iter()
        .find(|item| item["workspace_id"].as_str() == Some(sandbox_id))
        .expect("sandbox workspace row");
    assert!(
        sandbox["name"]
            .as_str()
            .is_some_and(|name| name.starts_with("[sandbox] ")),
        "sandbox name={}",
        sandbox["name"]
    );
    let sandbox_root = Path::new(sandbox["root_path"].as_str().expect("sandbox root"));
    let sandbox_path = sandbox_root.to_path_buf();
    assert!(sandbox_root.join("notes.txt").is_file());
    assert!(sandbox_root.join("src").join("main.txt").is_file());
    assert_eq!(
        fs::read_to_string(base_root.join("notes.txt")).expect("base notes"),
        "original\n"
    );

    let session_id = created["id"].as_str().expect("session id").to_owned();
    h.backend
        .session_delete(&SessionDeleteRequest { session_id })
        .expect("session_delete");
    assert!(!sandbox_path.exists(), "sandbox copy must be removed");
    assert!(base_root.join("notes.txt").is_file(), "base must remain");
}
