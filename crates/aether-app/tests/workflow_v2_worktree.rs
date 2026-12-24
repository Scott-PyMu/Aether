//! 新版工作流 Git 并行工作树、测试隔离与非 Git 串行行为回归。
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::process::Command;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;

use aether_app::ipc::dto::*;
use aether_app::ipc::{IpcBackend, IpcError};
use aether_app::workflow::agent::{
    AgentError, AgentExecutor, AgentOutcome, AgentRequest,
};
use aether_app::workflow::worktree;
use aether_app::workflow::WorkflowControlBackend;
use aether_control::{Clock, ManualClock};
use aether_store::{
    ReadPool, StoreCommand, StoreRuntime, WorkflowRunV2Record, WriteQueue, WriteQueueConfig,
};
use serde_json::{json, Value};
use tempfile::TempDir;

struct WriteAgent {
    reads: ReadPool,
    write_in_run_dir: bool,
    content: String,
    delay_ms: u64,
    include_run_id: bool,
}

impl AgentExecutor for WriteAgent {
    fn execute(
        &self,
        request: AgentRequest,
    ) -> Pin<Box<dyn std::future::Future<Output = Result<AgentOutcome, AgentError>> + Send + '_>> {
        let reads = self.reads.clone();
        let write_in_run_dir = self.write_in_run_dir;
        let content = self.content.clone();
        let delay_ms = self.delay_ms;
        let include_run_id = self.include_run_id;
        Box::pin(async move {
            if request.cancel.load(Ordering::SeqCst) {
                return Err(AgentError::new("cancelled", "cancelled", false));
            }
            if delay_ms > 0 {
                tokio::time::sleep(Duration::from_millis(delay_ms)).await;
            }
            if write_in_run_dir {
                if let Ok(Some(run)) = reads.workflow_run_v2(&request.workflow_run_id).await {
                    let dir = run
                        .worktree_path
                        .clone()
                        .or_else(|| run.workspace_root.clone());
                    if let Some(dir) = dir {
                        std::fs::write(
                            PathBuf::from(dir).join(format!("bot-{}.txt", request.node_id)),
                            if include_run_id {
                                format!("{content}-{}\n", request.workflow_run_id)
                            } else {
                                format!("{content}\n")
                            },
                        )
                        .unwrap();
                    }
                }
            }
            Ok(AgentOutcome {
                output: json!({"content": "done"}),
                session_id: Some(request.session_id.clone()),
            })
        })
    }
}

struct FakeBackend;

impl IpcBackend for FakeBackend {
    fn session_create(&self, _request: &SessionCreateRequest) -> Result<Value, IpcError> {
        Ok(json!({"id": ulid::Ulid::new().to_string()}))
    }
}

struct Harness {
    _dir: TempDir,
    _slot: StoreRuntime,
    reads: ReadPool,
    write: WriteQueue,
    clock: Arc<ManualClock>,
    data_dir: PathBuf,
    control: Arc<WorkflowControlBackend>,
    runtime: Arc<aether_app::workflow::v2_runtime::WorkflowV2Runtime>,
}

impl Harness {
    async fn new(write_in_run_dir: bool, content: &str) -> Self {
        Self::build(write_in_run_dir, content, 0).await
    }

    async fn new_with_delay(write_in_run_dir: bool, content: &str, delay_ms: u64) -> Self {
        Self::build(write_in_run_dir, content, delay_ms).await
    }

    async fn build(write_in_run_dir: bool, content: &str, delay_ms: u64) -> Self {
        Self::build_mode(write_in_run_dir, content, delay_ms, false).await
    }

    async fn new_conflicting_content() -> Self {
        Self::build_mode(true, "conflict", 0, true).await
    }

    async fn build_mode(
        write_in_run_dir: bool,
        content: &str,
        delay_ms: u64,
        include_run_id: bool,
    ) -> Self {
        let dir = tempfile::Builder::new()
            .prefix("aether-workflow-v2-git-")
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
        let agent = Arc::new(WriteAgent {
            reads: reads.clone(),
            write_in_run_dir,
            content: content.to_owned(),
            delay_ms,
            include_run_id,
        });
        let control = WorkflowControlBackend::new(
            Arc::new(FakeBackend),
            reads.clone(),
            write.clone(),
            clock.clone(),
            tokio::runtime::Handle::current(),
        )
        .with_v2_engine(agent, data_dir.clone());
        let runtime = control.v2_runtime().unwrap();
        Self {
            _dir: dir,
            _slot: slot,
            reads,
            write,
            clock,
            data_dir,
            control: Arc::new(control),
            runtime,
        }
    }

    async fn seed_workspace(&self, root: &Path) -> String {
        let id = ulid::Ulid::new().to_string();
        let now = self.clock.now_ms();
        let workspace = aether_core::Workspace::local(
            aether_core::WorkspaceId::new(id.clone()).unwrap(),
            "workspace",
            root.to_str().unwrap(),
            now,
            now,
        );
        self.write
            .execute(StoreCommand::UpsertWorkspace { workspace })
            .await
            .unwrap();
        id
    }

    async fn create_task_workflow(
        &self,
        name: &str,
        workspace_id: &str,
        concurrency: &str,
    ) -> String {
        let graph = json!({
            "schema_version": 2,
            "name": name,
            "description": "",
            "workspace_id": workspace_id,
            "concurrency": concurrency,
            "enabled": true,
            "nodes": [
                {
                    "id": "t1",
                    "type": "trigger",
                    "title": "任务入口",
                    "position": {"x": 0, "y": 0},
                    "trigger": {"kind": "task", "entry_label": "入口"}
                },
                {
                    "id": "work",
                    "type": "bot",
                    "title": "执行 BOT",
                    "position": {"x": 0, "y": 0},
                    "bot_id": "01J0000000000000000000000B",
                    "bot_name": "执行",
                    "placeholder": false,
                    "allow_workflow": false,
                    "overrides": {"prompt": "", "model": "", "timeout_ms": null},
                    "retry": {"max_retries": 0, "interval_ms": 10},
                    "fields": [],
                    "files": []
                },
                {
                    "id": "out",
                    "type": "output",
                    "title": "交付",
                    "position": {"x": 0, "y": 0},
                    "deliverables": []
                }
            ],
            "edges": [
                {
                    "id": "e1",
                    "from_node": "t1",
                    "from_port": "out",
                    "to_node": "work",
                    "to_port": "in",
                    "artifact": "trigger"
                },
                {
                    "id": "e2",
                    "from_node": "work",
                    "from_port": "out",
                    "to_node": "out",
                    "to_port": "in",
                    "artifact": "work"
                }
            ],
            "layout": {"version": 1}
        });
        let result = self
            .control
            .workflow_create(&WorkflowCreateRequest {
                name: name.to_owned(),
                description: None,
                definition: graph,
                is_template: None,
            })
            .unwrap();
        result["workflow_id"].as_str().unwrap().to_owned()
    }

    async fn run_task_once(&self, workflow_id: &str) -> WorkflowRunV2Record {
        let saved = self
            .control
            .board_task_save(&BoardTaskSaveRequest {
                task_id: None,
                expected_version: None,
                title: "执行任务".to_owned(),
                content: "".to_owned(),
                project: "".to_owned(),
                start_at: None,
                end_at: None,
                binding: Some(BoardTaskBindingInput {
                    kind: "workflow".to_owned(),
                    id: workflow_id.to_owned(),
                    name: "流程".to_owned(),
                    entry_node_id: Some("t1".to_owned()),
                }),
                status: Some("unscheduled".to_owned()),
            })
            .unwrap();
        let task_id = saved["task_id"].as_str().unwrap().to_owned();
        let moved = self
            .control
            .board_task_move(&BoardTaskMoveRequest {
                task_id,
                expected_version: 1,
                status: "queued".to_owned(),
            })
            .unwrap();
        let run_id = moved["current_run_id"].as_str().unwrap().to_owned();
        self.wait_run(&run_id).await
    }

    async fn wait_run(&self, run_id: &str) -> WorkflowRunV2Record {
        for _ in 0..300 {
            let _ = self.runtime.tick().await;
            if let Ok(Some(run)) = self.reads.workflow_run_v2(run_id).await {
                if matches!(run.status.as_str(), "succeeded" | "failed" | "rejected" | "cancelled")
                {
                    return run;
                }
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
        panic!("运行等待超时");
    }
}

fn git(repo: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .arg("-C")
        .arg(repo)
        .args(args)
        .output()
        .expect("启动 git");
    assert!(
        output.status.success(),
        "git {:?} 失败：{}",
        args,
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stdout).trim().to_owned()
}

fn init_repo(dir: &Path) {
    let output = Command::new("git")
        .arg("init")
        .arg("-q")
        .arg(dir)
        .output()
        .expect("init git");
    assert!(output.status.success());
    git(dir, &["config", "user.email", "test@example.com"]);
    git(dir, &["config", "user.name", "Tester"]);
    std::fs::write(dir.join("README.md"), "hello\n").unwrap();
    git(dir, &["add", "-A"]);
    git(dir, &["commit", "-q", "-m", "init"]);
}

#[test]
fn worktree_create_diff_merge_conflict_and_safe_discard() {
    let base_dir = tempfile::Builder::new()
        .prefix("aether-git-base-")
        .tempdir()
        .unwrap();
    let managed_dir = tempfile::Builder::new()
        .prefix("aether-git-managed-")
        .tempdir()
        .unwrap();
    init_repo(base_dir.path());
    let base = base_dir.path();
    assert!(worktree::is_git_repo(base));

    // 创建并行工作树并生成未提交改动。
    let info = worktree::create_run_worktree(base, managed_dir.path(), "01JTESTRUN0000000000000001")
        .unwrap();
    assert!(info.run_branch.starts_with("aether/run-"));
    assert!(!info.run_branch.is_empty());
    let wt = PathBuf::from(&info.worktree_path);
    assert!(wt.is_dir());
    assert_eq!(info.base_commit, worktree::current_commit(base).unwrap());
    std::fs::write(wt.join("change.txt"), "from run\n").unwrap();
    let changes = worktree::diff_worktree(base, &wt, &info.base_branch, &info.base_commit, &info.run_branch)
        .unwrap();
    let files = changes["files"].as_array().unwrap();
    assert!(files.iter().any(|file| file["path"] == json!("change.txt")
        && file["status"] == json!("added")));
    assert_eq!(changes["base_branch"], json!(info.base_branch));
    assert_eq!(changes["branch"], json!(info.run_branch));

    // 合并到基线：未提交改动先纳入运行分支，再合入基线。
    let merged = worktree::merge_to_base(base, &wt, &info.run_branch, "01JTESTRUN0000000000000001")
        .unwrap();
    assert_eq!(merged["merged"], json!(true));
    assert_eq!(merged["committed_local_changes"], json!(true));
    assert_eq!(
        std::fs::read_to_string(base.join("change.txt")).unwrap(),
        "from run\n"
    );

    // 冲突：保留现场与分支，不自动选边。
    let info2 = worktree::create_run_worktree(base, managed_dir.path(), "01JTESTRUN0000000000000002")
        .unwrap();
    let wt2 = PathBuf::from(&info2.worktree_path);
    std::fs::write(wt2.join("README.md"), "run-side\n").unwrap();
    std::fs::write(base.join("README.md"), "base-side\n").unwrap();
    git(base, &["add", "-A"]);
    git(base, &["commit", "-q", "-m", "base change"]);
    let conflict = worktree::merge_to_base(base, &wt2, &info2.run_branch, "01JTESTRUN0000000000000002");
    assert!(conflict.is_err());
    assert!(conflict.unwrap_err().contains("README.md"));
    assert!(wt2.is_dir(), "冲突后保留运行工作树现场");
    let branches = git(base, &["branch", "--list", &info2.run_branch]);
    assert!(branches.contains(&info2.run_branch), "冲突后保留运行分支");
    git(base, &["merge", "--abort"]);

    // 安全回收：拒绝受管根目录之外的路径。
    let outside = tempfile::Builder::new()
        .prefix("aether-outside-")
        .tempdir()
        .unwrap();
    let rejected = worktree::discard_worktree(
        base,
        managed_dir.path(),
        outside.path(),
        "",
        "01JTESTRUN0000000000000003",
    );
    assert!(rejected.is_err());
    assert!(outside.path().is_dir());

    // 受管工作树可安全丢弃。
    worktree::discard_worktree(base, managed_dir.path(), &wt2, &info2.run_branch, "01JTESTRUN0000000000000002")
        .unwrap();
    assert!(!wt2.exists());
    assert!(!git(base, &["branch", "--list", &info2.run_branch]).contains(&info2.run_branch));
    worktree::discard_worktree(base, managed_dir.path(), &wt, &info.run_branch, "01JTESTRUN0000000000000001")
        .unwrap();
    assert!(!wt.exists());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn git_parallel_formal_worktree_diff_merge_discard_and_test_isolation() {
    let repo_dir = tempfile::Builder::new()
        .prefix("aether-git-runtime-")
        .tempdir()
        .unwrap();
    init_repo(repo_dir.path());
    let harness = Harness::new(true, "run-output").await;
    let workspace_id = harness
        .seed_workspace(&repo_dir.path().canonicalize().unwrap())
        .await;
    let workflow_id = harness
        .create_task_workflow("并行流程", &workspace_id, "parallel")
        .await;

    // 正式并行运行：在独立工作树写入，基线不变。
    let run = harness.run_task_once(&workflow_id).await;
    assert_eq!(run.status, "succeeded", "run error: {:?}", run.error);
    assert_eq!(run.concurrency_mode, "parallel");
    let wt = PathBuf::from(run.worktree_path.clone().expect("并行运行应有工作树"));
    assert!(wt.is_dir());
    assert!(!run.run_branch.clone().unwrap_or_default().is_empty());
    assert!(!repo_dir.path().join("bot-work.txt").exists(), "基线不得被直接写入");
    let changes = harness
        .control
        .workflow_run_changes(&WorkflowRunChangesRequest {
            workflow_run_id: run.id.clone(),
        })
        .unwrap();
    let files = changes["files"].as_array().unwrap();
    assert!(files.iter().any(|file| file["path"] == json!("bot-work.txt")));
    assert_eq!(changes["branch"], json!(run.run_branch.clone().unwrap()));
    assert_eq!(run.cleanup_state, "active");

    // 合并到基线。
    let merged = harness
        .control
        .workflow_run_worktree(&WorkflowRunWorktreeRequest {
            workflow_run_id: run.id.clone(),
            action: "merge".to_owned(),
            note: None,
        })
        .unwrap();
    assert_eq!(merged["merged"], json!(true));
    assert_eq!(
        std::fs::read_to_string(repo_dir.path().join("bot-work.txt")).unwrap(),
        "run-output\n"
    );
    let after_merge = harness.reads.workflow_run_v2(&run.id).await.unwrap().unwrap();
    assert_eq!(after_merge.cleanup_state, "merged");

    // 第二次正式并行运行后丢弃：仅移除该运行的改动、工作树与分支。
    let second = harness.run_task_once(&workflow_id).await;
    assert_eq!(second.status, "succeeded");
    let second_wt = PathBuf::from(second.worktree_path.clone().unwrap());
    assert!(second_wt.is_dir());
    std::fs::write(repo_dir.path().join("base-only.txt"), "keep\n").unwrap();
    let discarded = harness
        .control
        .workflow_run_worktree(&WorkflowRunWorktreeRequest {
            workflow_run_id: second.id.clone(),
            action: "discard".to_owned(),
            note: None,
        })
        .unwrap();
    assert_eq!(discarded["discarded"], json!(true));
    assert!(!second_wt.exists());
    assert!(repo_dir.path().join("base-only.txt").exists(), "丢弃不得影响基线");
    let branch = second.run_branch.clone().unwrap();
    assert!(!git(repo_dir.path(), &["branch", "--list", &branch]).contains(&branch));

    // Git 测试运行：在临时工作树写入，结束后自动回收，真实工作区不变。
    let started = harness
        .control
        .workflow_test_run(&WorkflowTestRunRequest {
            workflow_id: workflow_id.clone(),
            expected_version: None,
            entry_node_id: Some("t1".to_owned()),
            workspace_id: Some(workspace_id.clone()),
            input: Some(json!({"sample": true})),
        })
        .unwrap();
    let test_run_id = started["workflow_run_id"].as_str().unwrap().to_owned();
    let test_run = harness.wait_run(&test_run_id).await;
    assert_eq!(test_run.status, "succeeded", "test error: {:?}", test_run.error);
    assert_eq!(test_run.run_kind, "test");
    assert_eq!(test_run.cleanup_state, "cleaned");
    let test_wt = PathBuf::from(test_run.worktree_path.clone().unwrap());
    assert!(!test_wt.exists(), "测试结束应回收临时工作树");
    assert_eq!(
        std::fs::read_to_string(repo_dir.path().join("bot-work.txt")).unwrap(),
        "run-output\n",
        "测试不得改动真实工作区"
    );
    let trigger_logs = harness
        .reads
        .trigger_logs_v2(Some(&workflow_id), 20)
        .await
        .unwrap();
    assert!(trigger_logs
        .iter()
        .all(|log| log.source_kind != "test" && log.run_id.as_deref() != Some(test_run_id.as_str())));

    // 删除工作流时清理仍保留的受管工作树。
    let third = harness.run_task_once(&workflow_id).await;
    assert_eq!(third.status, "succeeded");
    let third_wt = PathBuf::from(third.worktree_path.clone().unwrap());
    assert!(third_wt.is_dir());
    harness
        .control
        .workflow_delete(&WorkflowDeleteRequest {
            workflow_id: workflow_id.clone(),
            force: Some(false),
        })
        .unwrap();
    assert!(!third_wt.exists(), "删除工作流应清理受管工作树");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn non_git_workspace_rejects_parallel_and_runs_test_directly_without_repo_or_copy() {
    let work_dir = tempfile::Builder::new()
        .prefix("aether-nongit-ws-")
        .tempdir()
        .unwrap();
    let harness = Harness::new(true, "direct-write").await;
    let workspace_id = harness
        .seed_workspace(&work_dir.path().canonicalize().unwrap())
        .await;
    let parallel_id = harness
        .create_task_workflow("非Git并行", &workspace_id, "parallel")
        .await;
    let run = harness.run_task_once(&parallel_id).await;
    assert_eq!(run.status, "failed");
    assert!(run
        .error
        .as_deref()
        .unwrap_or("")
        .contains("非 Git 工作区仅支持串行"));
    assert!(!work_dir.path().join(".git").exists());
    assert!(!work_dir.path().join("bot-work.txt").exists());

    // 非 Git 测试运行直接写入工作区且结束不回滚。
    let started = harness
        .control
        .workflow_test_run(&WorkflowTestRunRequest {
            workflow_id: parallel_id.clone(),
            expected_version: None,
            entry_node_id: Some("t1".to_owned()),
            workspace_id: Some(workspace_id.clone()),
            input: Some(json!({"sample": true})),
        })
        .unwrap();
    let test_run_id = started["workflow_run_id"].as_str().unwrap().to_owned();
    let test_run = harness.wait_run(&test_run_id).await;
    assert_eq!(test_run.status, "succeeded", "test error: {:?}", test_run.error);
    assert_eq!(test_run.concurrency_mode, "serial");
    assert!(test_run.worktree_path.is_none());
    assert_eq!(test_run.cleanup_state, "none");
    assert_eq!(
        std::fs::read_to_string(work_dir.path().join("bot-work.txt")).unwrap(),
        "direct-write\n"
    );
    assert!(!work_dir.path().join(".git").exists(), "非 Git 测试不得初始化 Git");

    // 非 Git 串行正式运行同样直接写入工作区，测试与正式串行均保留修改。
    let serial_id = harness
        .create_task_workflow("非Git串行", &workspace_id, "serial")
        .await;
    let formal = harness.run_task_once(&serial_id).await;
    assert_eq!(formal.status, "succeeded", "formal error: {:?}", formal.error);
    assert_eq!(formal.concurrency_mode, "serial");
    assert!(formal.worktree_path.is_none());
    assert_eq!(
        std::fs::read_to_string(work_dir.path().join("bot-work.txt")).unwrap(),
        "direct-write\n"
    );
    assert!(!work_dir.path().join(".git").exists());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn git_parallel_formal_runs_execute_concurrently_in_distinct_worktrees() {
    let repo_dir = tempfile::Builder::new()
        .prefix("aether-git-parallel-")
        .tempdir()
        .unwrap();
    init_repo(repo_dir.path());
    let harness = Harness::new_with_delay(true, "parallel-write", 400).await;
    let workspace_id = harness
        .seed_workspace(&repo_dir.path().canonicalize().unwrap())
        .await;
    let workflow_id = harness
        .create_task_workflow("并行并发流程", &workspace_id, "parallel")
        .await;
    let mut run_ids = Vec::new();
    for index in 0..2 {
        let saved = harness
            .control
            .board_task_save(&BoardTaskSaveRequest {
                task_id: None,
                expected_version: None,
                title: format!("并行任务 {index}"),
                content: "".to_owned(),
                project: "".to_owned(),
                start_at: None,
                end_at: None,
                binding: Some(BoardTaskBindingInput {
                    kind: "workflow".to_owned(),
                    id: workflow_id.clone(),
                    name: "并行并发流程".to_owned(),
                    entry_node_id: Some("t1".to_owned()),
                }),
                status: Some("unscheduled".to_owned()),
            })
            .unwrap();
        let task_id = saved["task_id"].as_str().unwrap().to_owned();
        let moved = harness
            .control
            .board_task_move(&BoardTaskMoveRequest {
                task_id,
                expected_version: 1,
                status: "queued".to_owned(),
            })
            .unwrap();
        run_ids.push(moved["current_run_id"].as_str().unwrap().to_owned());
    }
    harness.runtime.tick().await.unwrap();
    let mut concurrent = false;
    for _ in 0..200 {
        harness.runtime.tick().await.unwrap();
        let first = harness.reads.workflow_run_v2(&run_ids[0]).await.unwrap().unwrap();
        let second = harness.reads.workflow_run_v2(&run_ids[1]).await.unwrap().unwrap();
        if first.status == "running" && second.status == "running" {
            concurrent = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(concurrent, "两个 Git 并行正式运行应能同时执行");
    let first = harness.wait_run(&run_ids[0]).await;
    let second = harness.wait_run(&run_ids[1]).await;
    assert_eq!(first.status, "succeeded", "error={:?}", first.error);
    assert_eq!(second.status, "succeeded", "error={:?}", second.error);
    let first_wt = first.worktree_path.clone().unwrap();
    let second_wt = second.worktree_path.clone().unwrap();
    assert_ne!(first_wt, second_wt, "并行运行必须使用独立工作树");
    assert!(Path::new(&first_wt).is_dir());
    assert!(Path::new(&second_wt).is_dir());
    assert!(Path::new(&first_wt).join("bot-work.txt").is_file());
    assert!(Path::new(&second_wt).join("bot-work.txt").is_file());
    assert!(!repo_dir.path().join("bot-work.txt").exists());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn git_test_run_cancel_cleans_temporary_worktree() {
    let repo_dir = tempfile::Builder::new()
        .prefix("aether-git-test-cancel-")
        .tempdir()
        .unwrap();
    init_repo(repo_dir.path());
    let harness = Harness::new(true, "test-cancel").await;
    let workspace_id = harness
        .seed_workspace(&repo_dir.path().canonicalize().unwrap())
        .await;
    let graph = json!({
        "schema_version": 2,
        "name": "Git 测试取消",
        "description": "",
        "workspace_id": workspace_id,
        "concurrency": "parallel",
        "enabled": true,
        "nodes": [
            {
                "id": "t1", "type": "trigger", "title": "任务入口", "position": {"x": 0, "y": 0},
                "trigger": {"kind": "task", "entry_label": "入口"}
            },
            {
                "id": "work", "type": "bot", "title": "执行 BOT", "position": {"x": 0, "y": 0},
                "bot_id": "01J0000000000000000000000B", "bot_name": "执行", "placeholder": false,
                "allow_workflow": true,
                "overrides": {"prompt": "", "model": "", "timeout_ms": null},
                "retry": {"max_retries": 0, "interval_ms": 100},
                "fields": [], "files": []
            },
            {
                "id": "check", "type": "approval", "title": "人工确认", "position": {"x": 0, "y": 0},
                "max_rework": 2, "timeout_minutes": 60, "timeout_action": "fail",
                "timeout_note": "", "timeout_target_node_id": null
            },
            {"id": "out", "type": "output", "title": "交付", "position": {"x": 0, "y": 0}, "deliverables": []}
        ],
        "edges": [
            {"id": "e1", "from_node": "t1", "from_port": "out", "to_node": "work", "to_port": "in", "artifact": "trigger"},
            {"id": "e2", "from_node": "work", "from_port": "out", "to_node": "check", "to_port": "in", "artifact": "draft"},
            {"id": "e3", "from_node": "check", "from_port": "out", "to_node": "out", "to_port": "in", "artifact": "approved"}
        ],
        "layout": {"version": 1}
    });
    let created = harness
        .control
        .workflow_create(&WorkflowCreateRequest {
            name: "Git 测试取消".to_owned(),
            description: None,
            definition: graph,
            is_template: None,
        })
        .unwrap();
    let workflow_id = created["workflow_id"].as_str().unwrap().to_owned();
    let started = harness
        .control
        .workflow_test_run(&WorkflowTestRunRequest {
            workflow_id,
            expected_version: None,
            entry_node_id: Some("t1".to_owned()),
            workspace_id: Some(workspace_id),
            input: Some(json!({})),
        })
        .unwrap();
    let run_id = started["workflow_run_id"].as_str().unwrap().to_owned();
    let test_wt = harness.data_dir.join("worktrees").join(format!("test-{run_id}"));
    let mut waiting = false;
    for _ in 0..300 {
        let _ = harness.runtime.tick().await;
        if let Ok(Some(run)) = harness.reads.workflow_run_v2(&run_id).await {
            if run.status == "waiting_approval" {
                waiting = true;
                break;
            }
            if matches!(run.status.as_str(), "failed" | "cancelled") {
                panic!("测试运行提前结束：{} {:?}", run.status, run.error);
            }
        }
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    assert!(waiting, "测试运行应进入等待确认");
    assert!(test_wt.is_dir(), "等待确认期间临时测试工作树应存在");
    harness
        .control
        .workflow_run_cancel(&WorkflowRunCancelRequest {
            workflow_run_id: run_id.clone(),
            reason: Some("user cancel test".to_owned()),
        })
        .unwrap();
    let mut cancelled = false;
    for _ in 0..300 {
        let _ = harness.runtime.tick().await;
        if let Ok(Some(run)) = harness.reads.workflow_run_v2(&run_id).await {
            if run.status == "cancelled" {
                cancelled = true;
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    assert!(cancelled, "取消后测试运行应到达 cancelled");
    assert!(!test_wt.exists(), "取消 Git 测试运行应回收临时工作树");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn git_parallel_merge_conflict_keeps_scene_and_discard_only_removes_run_resources() {
    let repo_dir = tempfile::Builder::new()
        .prefix("aether-git-conflict-")
        .tempdir()
        .unwrap();
    init_repo(repo_dir.path());
    let harness = Harness::new_conflicting_content().await;
    let workspace_id = harness
        .seed_workspace(&repo_dir.path().canonicalize().unwrap())
        .await;
    let workflow_id = harness
        .create_task_workflow("并行冲突", &workspace_id, "parallel")
        .await;
    let first = harness.run_task_once(&workflow_id).await;
    let second = harness.run_task_once(&workflow_id).await;
    assert_eq!(first.status, "succeeded", "error={:?}", first.error);
    assert_eq!(second.status, "succeeded", "error={:?}", second.error);
    let second_wt = PathBuf::from(second.worktree_path.clone().unwrap());
    let second_branch = second.run_branch.clone().unwrap();
    assert!(second_wt.is_dir());

    let merged = harness
        .control
        .workflow_run_worktree(&WorkflowRunWorktreeRequest {
            workflow_run_id: first.id.clone(),
            action: "merge".to_owned(),
            note: None,
        })
        .unwrap();
    assert_eq!(merged["merged"], json!(true));
    let base_content = std::fs::read_to_string(repo_dir.path().join("bot-work.txt")).unwrap();
    assert!(base_content.contains(&first.id));

    let conflict = harness
        .control
        .workflow_run_worktree(&WorkflowRunWorktreeRequest {
            workflow_run_id: second.id.clone(),
            action: "merge".to_owned(),
            note: None,
        })
        .expect_err("第二次合并应发生冲突");
    assert!(conflict.message.contains("冲突"), "{}", conflict.message);
    assert!(second_wt.is_dir(), "冲突后保留工作树现场");
    assert!(git(repo_dir.path(), &["branch", "--list", &second_branch]).contains(&second_branch));
    assert!(repo_dir.path().join("bot-work.txt").is_file());
    let conflict_status = git(repo_dir.path(), &["status", "--porcelain"]);
    assert!(
        conflict_status
            .lines()
            .any(|line| line.contains("bot-work.txt") && !line.starts_with("??")),
        "基线应保留冲突现场：{conflict_status}"
    );
    let base_branch = second.base_branch.clone().unwrap();
    assert!(!base_branch.is_empty());

    // 清理冲突现场后丢弃本次运行，只移除它自己的临时分支与工作树。
    git(repo_dir.path(), &["merge", "--abort"]);
    let discarded = harness
        .control
        .workflow_run_worktree(&WorkflowRunWorktreeRequest {
            workflow_run_id: second.id.clone(),
            action: "discard".to_owned(),
            note: None,
        })
        .unwrap();
    assert_eq!(discarded["discarded"], json!(true));
    assert!(!second_wt.exists());
    assert!(!git(repo_dir.path(), &["branch", "--list", &second_branch]).contains(&second_branch));
    assert_eq!(
        std::fs::read_to_string(repo_dir.path().join("bot-work.txt")).unwrap(),
        base_content,
        "丢弃不得改动已合并的基线内容"
    );
    assert_eq!(
        std::fs::read_to_string(repo_dir.path().join("README.md")).unwrap(),
        "hello\n"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn delete_parallel_run_removes_its_worktree_and_branch_only() {
    let repo_dir = tempfile::Builder::new()
        .prefix("aether-git-delete-run-")
        .tempdir()
        .unwrap();
    init_repo(repo_dir.path());
    let harness = Harness::new(true, "delete-run").await;
    let workspace_id = harness
        .seed_workspace(&repo_dir.path().canonicalize().unwrap())
        .await;
    let workflow_id = harness
        .create_task_workflow("并行删除运行", &workspace_id, "parallel")
        .await;
    let run = harness.run_task_once(&workflow_id).await;
    assert_eq!(run.status, "succeeded", "error={:?}", run.error);
    let worktree_path = PathBuf::from(run.worktree_path.clone().unwrap());
    let branch = run.run_branch.clone().unwrap();
    assert!(worktree_path.is_dir());

    let deleted = harness
        .control
        .workflow_run_delete(&WorkflowRunDeleteRequest {
            workflow_run_id: run.id.clone(),
        })
        .unwrap();
    assert_eq!(deleted["deleted"], json!(true));
    assert!(!worktree_path.exists(), "删除并行运行应回收其工作树");
    assert!(!git(repo_dir.path(), &["branch", "--list", &branch]).contains(&branch));
    assert!(harness
        .reads
        .workflow_run_v2(&run.id)
        .await
        .unwrap()
        .is_none());
    assert!(harness
        .reads
        .workflow(&workflow_id, false)
        .await
        .unwrap()
        .is_some());
    assert!(repo_dir.path().join("README.md").is_file());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cleanup_failure_retains_record_and_retry_cleans_worktree() {
    let repo_dir = tempfile::Builder::new()
        .prefix("aether-git-cleanup-")
        .tempdir()
        .unwrap();
    init_repo(repo_dir.path());
    let harness = Harness::new(true, "cleanup-retry").await;
    let workspace_id = harness
        .seed_workspace(&repo_dir.path().canonicalize().unwrap())
        .await;
    let workflow_id = harness
        .create_task_workflow("清理重试", &workspace_id, "parallel")
        .await;
    let run = harness.run_task_once(&workflow_id).await;
    assert_eq!(run.status, "succeeded", "error={:?}", run.error);
    let worktree_path = PathBuf::from(run.worktree_path.clone().unwrap());
    let branch = run.run_branch.clone().unwrap();
    assert!(worktree_path.is_dir());

    let managed_root = harness.data_dir.join("worktrees");
    let parked_root = harness.data_dir.join("worktrees-parked");
    std::fs::rename(&managed_root, &parked_root).unwrap();
    let failed = harness
        .control
        .workflow_run_worktree(&WorkflowRunWorktreeRequest {
            workflow_run_id: run.id.clone(),
            action: "discard".to_owned(),
            note: None,
        })
        .expect_err("受管根目录不可用时清理应失败");
    assert!(failed.message.contains("清理"), "{}", failed.message);
    let persisted = harness
        .reads
        .workflow_run_v2(&run.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(persisted.cleanup_state, "failed", "失败状态必须持久化");
    assert!(parked_root.is_dir(), "失败时不得丢失工作树目录归属");

    std::fs::rename(&parked_root, &managed_root).unwrap();
    let retried = harness
        .control
        .workflow_run_worktree(&WorkflowRunWorktreeRequest {
            workflow_run_id: run.id.clone(),
            action: "cleanup_failed".to_owned(),
            note: None,
        })
        .unwrap();
    assert_eq!(retried["cleaned"], json!(true));
    let cleaned = harness
        .reads
        .workflow_run_v2(&run.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(cleaned.cleanup_state, "discarded");
    assert!(!worktree_path.exists());
    assert!(!git(repo_dir.path(), &["branch", "--list", &branch]).contains(&branch));

    // 删除工作流时若受管工作树清理失败：保留工作流定义，修复后重试删除成功。
    let second = harness.run_task_once(&workflow_id).await;
    assert_eq!(second.status, "succeeded", "error={:?}", second.error);
    let second_wt = PathBuf::from(second.worktree_path.clone().unwrap());
    let second_branch = second.run_branch.clone().unwrap();
    std::fs::rename(&managed_root, &parked_root).unwrap();
    let delete_failed = harness
        .control
        .workflow_delete(&WorkflowDeleteRequest {
            workflow_id: workflow_id.clone(),
            force: Some(false),
        })
        .expect_err("工作树清理失败时不得删除工作流定义");
    assert!(delete_failed.message.contains("未完成") || delete_failed.message.contains("清理"));
    assert!(
        harness
            .reads
            .workflow(&workflow_id, false)
            .await
            .unwrap()
            .is_some(),
        "清理失败时工作流定义必须保留"
    );
    std::fs::rename(&parked_root, &managed_root).unwrap();
    harness
        .control
        .workflow_delete(&WorkflowDeleteRequest {
            workflow_id: workflow_id.clone(),
            force: Some(false),
        })
        .unwrap();
    assert!(!second_wt.exists());
    assert!(!git(repo_dir.path(), &["branch", "--list", &second_branch]).contains(&second_branch));
    assert!(harness
        .reads
        .workflow(&workflow_id, false)
        .await
        .unwrap()
        .is_none());
}
