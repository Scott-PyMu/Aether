//! daemon 侧新版工作流调度器：触发索引同步、定时/任务/事件入队、FIFO 队列领取、
//! 工作区/工作树准备、审批恢复与运行完成事件。

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use aether_control::Clock;
use aether_core::{
    BotId, EventEnvelope, EventPayload, MessageRole, SessionId, Workspace, WorkspaceId,
};
use aether_store::{
    BoardTaskRecord, ReadPool, StoreCommand, StoreOutcome, WorkflowRunV2Record,
    WorkflowTriggerLogRecord, WorkflowTriggerRecord, WorkflowV2Command, WriteQueue,
};
use serde_json::{json, Value};
use tokio::sync::{broadcast, Mutex as AsyncMutex, Notify};

use super::local_time::{local_minute_key, local_offset_at, local_parts_with_offset};
use super::v2_engine::{V2ExecutionOutcome, WorkflowV2Engine};
use super::v2_graph::{next_cron_after, parse_cron, parse_graph, V2Graph, V2Trigger};
use super::worktree::{self, WorktreeInfo};
use crate::ipc::dto::SessionCreateRequest;
use crate::ipc::IpcBackend;

const GLOBAL_RUN_LIMIT: usize = 4;
const SCHEDULER_TICK_MS: u64 = 500;

pub struct WorkflowV2Runtime {
    reads: ReadPool,
    write: WriteQueue,
    engine: Arc<WorkflowV2Engine>,
    clock: Arc<dyn Clock>,
    data_dir: PathBuf,
    inner: Arc<dyn IpcBackend>,
    notify: Notify,
    tick_lock: AsyncMutex<()>,
    running: Mutex<HashSet<String>>,
    started: AtomicBool,
}

impl WorkflowV2Runtime {
    pub fn new(
        reads: ReadPool,
        write: WriteQueue,
        engine: Arc<WorkflowV2Engine>,
        clock: Arc<dyn Clock>,
        data_dir: PathBuf,
        inner: Arc<dyn IpcBackend>,
    ) -> Self {
        Self {
            reads,
            write,
            engine,
            clock,
            data_dir,
            inner,
            notify: Notify::new(),
            tick_lock: AsyncMutex::new(()),
            running: Mutex::new(HashSet::new()),
            started: AtomicBool::new(false),
        }
    }

    pub fn engine(&self) -> &Arc<WorkflowV2Engine> {
        &self.engine
    }

    pub fn clock(&self) -> &Arc<dyn Clock> {
        &self.clock
    }

    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    pub fn notify(&self) {
        self.notify.notify_one();
    }

    pub async fn run_loop(self: Arc<Self>) {
        loop {
            if let Err(error) = self.tick().await {
                tracing::warn!(error = %error, "新版工作流调度 tick 失败");
            }
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_millis(SCHEDULER_TICK_MS)) => {}
                _ = self.notify.notified() => {}
            }
        }
    }

    async fn save_run(&self, run: &WorkflowRunV2Record) -> Result<(), String> {
        self.write
            .execute(StoreCommand::WorkflowV2 {
                command: WorkflowV2Command::SaveRun {
                    run: Box::new(run.clone()),
                },
            })
            .await
            .map_err(|error| format!("保存运行失败：{error}"))?;
        Ok(())
    }

    async fn advance_trigger(
        &self,
        workflow_id: &str,
        node_id: &str,
        next_due_at: Option<i64>,
    ) -> Result<(), String> {
        self.write
            .execute(StoreCommand::WorkflowV2 {
                command: WorkflowV2Command::AdvanceTrigger {
                    workflow_id: workflow_id.to_owned(),
                    node_id: node_id.to_owned(),
                    next_due_at,
                    updated_at: self.clock.now_ms(),
                },
            })
            .await
            .map_err(|error| format!("推进触发器游标失败：{error}"))?;
        Ok(())
    }

    async fn insert_trigger_log(&self, log: WorkflowTriggerLogRecord) -> Result<(), String> {
        self.write
            .execute(StoreCommand::WorkflowV2 {
                command: WorkflowV2Command::InsertTriggerLogIfAbsent { log },
            })
            .await
            .map_err(|error| format!("写入触发记录失败：{error}"))?;
        Ok(())
    }

    /// 从工作流定义同步派生触发器索引；同一节点的 cron 未变化时保留下一次到期游标。
    pub async fn sync_triggers(
        &self,
        workflow_id: &str,
        definition: &Value,
        now: i64,
    ) -> Result<(), String> {
        if definition.get("schema_version").and_then(Value::as_i64) != Some(2) {
            let _ = self
                .write
                .execute(StoreCommand::WorkflowV2 {
                    command: WorkflowV2Command::ReplaceTriggers {
                        workflow_id: workflow_id.to_owned(),
                        triggers: Vec::new(),
                    },
                })
                .await;
            return Ok(());
        }
        let graph = parse_graph(definition)?;
        let enable_blockers = super::v2_graph::enable_issues(definition);
        let existing = self
            .reads
            .workflow_triggers_v2(Some(workflow_id))
            .await
            .map_err(|error| format!("读取触发器索引失败：{error}"))?;
        let existing_map: HashMap<String, WorkflowTriggerRecord> = existing
            .into_iter()
            .map(|row| (row.node_id.clone(), row))
            .collect();
        let timezone_key = super::local_time::local_timezone_key();
        let mut triggers = Vec::new();
        for node in graph.trigger_nodes() {
            let Some(trigger) = &node.trigger else {
                continue;
            };
            let kind = if trigger.kind.is_empty() {
                "pending".to_owned()
            } else {
                trigger.kind.clone()
            };
            let config_json = serde_json::to_string(trigger).unwrap_or_else(|_| "{}".to_owned());
            let enabled = graph.enabled && enable_blockers.is_empty() && kind != "pending";
            let previous = existing_map.get(&node.id);
            let next_due_at = if kind == "schedule" && enabled {
                let same = previous.is_some_and(|row| {
                    row.kind == "schedule"
                        && row.config_json == config_json
                        && row.next_due_at.is_some()
                        && row.tz_key.as_deref() == Some(timezone_key.as_str())
                });
                if same {
                    previous.and_then(|row| row.next_due_at)
                } else {
                    next_cron_after(&trigger.expression, now)
                }
            } else {
                None
            };
            let is_schedule = kind == "schedule";
            triggers.push(WorkflowTriggerRecord {
                workflow_id: workflow_id.to_owned(),
                node_id: node.id.clone(),
                kind,
                config_json,
                next_due_at,
                enabled,
                updated_at: now,
                tz_key: if is_schedule {
                    Some(timezone_key.clone())
                } else {
                    None
                },
            });
        }
        self.write
            .execute(StoreCommand::WorkflowV2 {
                command: WorkflowV2Command::ReplaceTriggers {
                    workflow_id: workflow_id.to_owned(),
                    triggers,
                },
            })
            .await
            .map_err(|error| format!("同步触发器索引失败：{error}"))?;
        Ok(())
    }

    async fn ensure_workspace_for_root(&self, root: &str, name: &str) -> Result<String, String> {
        if let Ok(Some(existing)) = self.reads.workspace_by_root(root).await {
            return Ok(existing.id.as_str().to_owned());
        }
        let id_text = ulid::Ulid::new().to_string();
        let id = WorkspaceId::new(id_text.clone()).map_err(|error| format!("工作区 id 非法：{error}"))?;
        let now = self.clock.now_ms();
        let workspace = Workspace::local(id, name.to_owned(), root.to_owned(), now, now);
        self.write
            .execute(StoreCommand::UpsertWorkspace { workspace })
            .await
            .map_err(|error| format!("登记工作树工作区失败：{error}"))?;
        Ok(id_text)
    }

    fn spawn_run(self: &Arc<Self>, run_id: String) {
        {
            let mut running = match self.running.lock() {
                Ok(guard) => guard,
                Err(poisoned) => poisoned.into_inner(),
            };
            running.insert(run_id.clone());
        }
        let runtime = Arc::clone(self);
        tokio::spawn(async move {
            let result = runtime.execute_claimed(&run_id).await;
            if let Err(error) = result {
                tracing::warn!(run_id = %run_id, error = %error, "新版工作流运行执行失败");
            }
            {
                let mut running = match runtime.running.lock() {
                    Ok(guard) => guard,
                    Err(poisoned) => poisoned.into_inner(),
                };
                running.remove(&run_id);
            }
            runtime.notify();
        });
    }

    async fn execute_claimed(&self, run_id: &str) -> Result<(), String> {
        let mut run = self
            .reads
            .workflow_run_v2(run_id)
            .await
            .map_err(|error| format!("读取运行失败：{error}"))?
            .ok_or_else(|| format!("运行不存在：{run_id}"))?;
        if run.status == "cancelling" || run.cancel_requested_at.is_some() {
            let now = self.clock.now_ms();
            run.status = "cancelled".to_owned();
            run.finished_at = Some(now);
            run.error = Some("已取消".to_owned());
            if run.run_kind == "test" {
                self.cleanup_prepared_worktree(&mut run).await;
            } else if let (Some(worktree_path), Some(base_root)) =
                (run.worktree_path.clone(), run.workspace_root.clone())
            {
                let changes = worktree::diff_worktree(
                    Path::new(&base_root),
                    Path::new(&worktree_path),
                    run.base_branch.as_deref().unwrap_or(""),
                    run.base_commit.as_deref().unwrap_or(""),
                    run.run_branch.as_deref().unwrap_or(""),
                );
                if let Ok(changes) = changes {
                    run.changes_json = Some(changes.to_string());
                }
            }
            self.engine
                .close_pending_approvals(&run.id, "运行已取消，待办自动关闭")
                .await;
            self.save_run(&run).await?;
            self.complete_task(&run, "failed", None, Some("已取消"))
                .await;
            let outcome = cancelled_outcome(&run);
            self.emit_workflow_completed_event(&run, &outcome).await;
            if let Some(task_id) = &run.task_id {
                let ancestors = self.causal_chain_for_run(&run).await;
                self.emit_task_status_changed_with_chain(
                    task_id,
                    "queued",
                    "failed",
                    &run.workflow_id,
                    run.task_enqueue_seq.unwrap_or(0),
                    Some(ancestors),
                )
                .await;
            }
            return Ok(());
        }
        if let Some(task_id) = run.task_id.clone() {
            if let Ok(Some(task)) = self.reads.board_task(&task_id).await {
                if task.current_run_id.as_deref() == Some(run.id.as_str())
                    && task.status == "queued"
                {
                    let mut next = task.clone();
                    next.status = "in_progress".to_owned();
                    next.version = task.version.saturating_add(1);
                    next.updated_at = self.clock.now_ms();
                    let _ = self
                        .write
                        .execute(StoreCommand::WorkflowV2 {
                            command: WorkflowV2Command::UpdateBoardTask {
                                task: next,
                                expected_version: task.version,
                            },
                        })
                        .await;
                }
            }
        }
        if let Err(error) = self.prepare_run(&mut run).await {
            let now = self.clock.now_ms();
            run.status = "failed".to_owned();
            run.error = Some(error.clone());
            run.finished_at = Some(now);
            self.cleanup_prepared_worktree(&mut run).await;
            let _ = self.save_run(&run).await;
            self.complete_task(&run, "failed", None, Some(&error)).await;
            return Ok(());
        }
        let outcome = self.engine.execute(run_id).await?;
        if outcome.outcome != super::v2_engine::V2RunOutcome::WaitingApproval {
            let mut ancestors = Vec::new();
            if let Ok(Some(latest)) = self.reads.workflow_run_v2(run_id).await {
                ancestors = self.causal_chain_for_run(&latest).await;
                self.emit_workflow_completed_event(&latest, &outcome).await;
            }
            if let Some(task_id) = &run.task_id {
                let status = if outcome.outcome == super::v2_engine::V2RunOutcome::Succeeded {
                    "done"
                } else {
                    "failed"
                };
                self.emit_task_status_changed_with_chain(
                    task_id,
                    "queued",
                    status,
                    &outcome.workflow_id,
                    outcome.task_enqueue_seq.unwrap_or(0),
                    Some(ancestors),
                )
                .await;
            }
        }
        Ok(())
    }

    async fn prepare_run(&self, run: &mut WorkflowRunV2Record) -> Result<(), String> {
        if run.session_id.is_some() {
            return Ok(());
        }
        let graph = parse_graph(
            &serde_json::from_str::<Value>(&run.snapshot_json)
                .map_err(|error| format!("快照解析失败：{error}"))?,
        )?;
        let base_workspace_id = run
            .workspace_id
            .clone()
            .ok_or_else(|| "工作流尚未绑定有效工作区".to_owned())?;
        let workspace_id_obj = WorkspaceId::new(base_workspace_id.clone())
            .map_err(|error| format!("工作区 id 非法：{error}"))?;
        let workspace = self
            .reads
            .workspace(&workspace_id_obj)
            .await
            .map_err(|error| format!("读取工作区失败：{error}"))?
            .ok_or_else(|| "绑定的工作区不存在".to_owned())?;
        if workspace.transport.as_str() != "local" {
            return Err("当前仅支持本地工作区运行工作流".to_owned());
        }
        let base_root = PathBuf::from(&workspace.root_path);
        if !base_root.is_dir() {
            return Err(format!(
                "工作区目录不存在：{}",
                base_root.display()
            ));
        }
        let is_git = worktree::is_git_repo(&base_root);
        let mut effective_workspace_id = base_workspace_id;
        run.workspace_root = Some(workspace.root_path.clone());
        if run.run_kind == "test" {
            if is_git {
                let info = worktree::create_test_worktree(
                    &base_root,
                    &self.data_dir.join("worktrees"),
                    &run.id,
                )?;
                let created_workspace =
                    self.ensure_workspace_for_root(&info.worktree_path, &format!("测试工作树 {}", run.id))
                        .await?;
                effective_workspace_id = created_workspace;
                apply_worktree(run, &info);
            }
        } else if run.concurrency_mode == "parallel" {
            if !is_git {
                return Err(
                    "非 Git 工作区仅支持串行；本次并行运行已阻止，请切换为串行后重试".to_owned(),
                );
            }
            let info = worktree::create_run_worktree(
                &base_root,
                &self.data_dir.join("worktrees"),
                &run.id,
            )?;
            let created_workspace =
                self.ensure_workspace_for_root(&info.worktree_path, &format!("运行工作树 {}", run.id))
                    .await?;
            effective_workspace_id = created_workspace;
            apply_worktree(run, &info);
        }
        run.workspace_id = Some(effective_workspace_id.clone());
        let title = if run.run_kind == "test" {
            format!("测试运行 · {}", graph.name)
        } else {
            format!("工作流运行 · {}", graph.name)
        };
        // 锚点会话固定到图中首个已绑定 BOT 的运行时/供应商/模型，子会话可再按
        // 各自 BOT 配置覆盖；官方多供应商运行时缺省这组参数会拒绝创建会话。
        let mut anchor_target = None;
        for node in &graph.nodes {
            if node.kind != "bot" || node.placeholder {
                continue;
            }
            let Some(bot_id) = node
                .bot_id
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
            else {
                continue;
            };
            let Ok(id) = BotId::new(bot_id.to_owned()) else {
                continue;
            };
            let bot = self
                .reads
                .bot(&id)
                .await
                .map_err(|error| format!("读取 BOT 失败：{error}"))?;
            if let Some(bot) = bot {
                anchor_target = Some(
                    super::session_target::resolve_target_for_bot(
                        &self.reads,
                        &bot,
                        Some(node.overrides.model.as_str()),
                    )
                    .await?,
                );
                break;
            }
        }
        let (runtime_id, provider_id, model) = match anchor_target {
            Some(target) => (Some(target.runtime_id), target.provider_id, target.model),
            None => (None, None, None),
        };
        let request = SessionCreateRequest {
            runtime_id,
            title,
            workspace_id: Some(effective_workspace_id),
            model,
            provider_id,
            thinking_depth: Some(2),
            permission_mode: Some("workspace_write".to_owned()),
            preset_id: None,
            bot_id: None,
            allowed_bots: None,
            auto_title: Some(false),
        };
        let created = {
            let inner = Arc::clone(&self.inner);
            tokio::task::spawn_blocking(move || inner.session_create(&request))
                .await
                .map_err(|error| format!("创建运行专属会话任务失败：{error}"))?
                .map_err(|error| format!("创建运行专属会话失败：{}", error.message))?
        };
        let session_id = created
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| "创建运行专属会话失败：响应缺少 id".to_owned())?
            .to_owned();
        run.session_id = Some(session_id.clone());
        if run.status == "preparing" {
            // 保持 preparing，由引擎切换为 running。
        }
        if let Ok(session_id) = aether_core::SessionId::new(session_id.clone()) {
            if let Err(error) = super::session_target::mark_workflow_session(
                &self.reads,
                &self.write,
                &session_id,
                &run.workflow_id,
                &run.id,
                None,
            )
            .await
            {
                tracing::warn!(run_id = %run.id, error = %error, "锚点会话工作流标记写入失败");
            }
        }
        self.save_run(run).await?;
        Ok(())
    }

    async fn cleanup_prepared_worktree(&self, run: &mut WorkflowRunV2Record) {
        let Some(worktree_path) = run.worktree_path.clone() else {
            return;
        };
        let Some(base_root) = run.workspace_root.clone() else {
            return;
        };
        let branch = if run.run_kind == "test" {
            ""
        } else {
            run.run_branch.as_deref().unwrap_or("")
        };
        match worktree::discard_worktree(
            Path::new(&base_root),
            &self.data_dir.join("worktrees"),
            Path::new(&worktree_path),
            branch,
            &run.id,
        ) {
            Ok(()) => {
                run.cleanup_state = if run.run_kind == "test" {
                    "cleaned".to_owned()
                } else {
                    "discarded".to_owned()
                };
                run.changes_json = None;
            }
            Err(_) => {
                run.cleanup_state = "failed".to_owned();
            }
        }
    }

    async fn complete_task(
        &self,
        run: &WorkflowRunV2Record,
        status: &str,
        last_result: Option<&str>,
        failure_reason: Option<&str>,
    ) {
        let (Some(task_id), Some(seq)) = (run.task_id.as_ref(), run.task_enqueue_seq) else {
            return;
        };
        let _ = self
            .write
            .execute(StoreCommand::WorkflowV2 {
                command: WorkflowV2Command::CompleteBoardTaskFromRun {
                    task_id: task_id.clone(),
                    run_id: run.id.clone(),
                    enqueue_seq: seq,
                    status: status.to_owned(),
                    last_result: last_result.map(str::to_owned),
                    failure_reason: failure_reason.map(str::to_owned),
                    updated_at: self.clock.now_ms(),
                },
            })
            .await;
    }

    async fn fail_task_record(&self, task: &BoardTaskRecord, reason: &str) {
        let now = self.clock.now_ms();
        let mut next = task.clone();
        next.status = "failed".to_owned();
        next.failure_reason = Some(reason.to_owned());
        next.version = task.version.saturating_add(1);
        next.updated_at = now;
        if let Ok(StoreOutcome::Applied { affected: 1 }) = self
            .write
            .execute(StoreCommand::WorkflowV2 {
                command: WorkflowV2Command::UpdateBoardTask {
                    task: next,
                    expected_version: task.version,
                },
            })
            .await
        {
            self.emit_task_status_changed(
                &task.id,
                &task.status,
                "failed",
                task.binding_id.as_deref().unwrap_or(""),
            )
            .await;
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn enqueue_for_workflow(
        &self,
        workflow_id: &str,
        entry_node_id: &str,
        source_kind: &str,
        source_id: Option<&str>,
        source_key: &str,
        input: Value,
        task_id: Option<&str>,
        expected_task_version: Option<i64>,
    ) -> Result<Option<WorkflowRunV2Record>, String> {
        let Some(workflow) = self
            .reads
            .workflow(workflow_id, false)
            .await
            .map_err(|error| format!("读取工作流失败：{error}"))?
        else {
            return Err("工作流不存在".to_owned());
        };
        let definition_value: Value = serde_json::from_str(&workflow.definition)
            .map_err(|error| format!("工作流定义损坏：{error}"))?;
        let graph = parse_graph(&definition_value)?;
        if !graph.enabled {
            return Err("工作流未启用".to_owned());
        }
        let blockers = super::v2_graph::enable_issues(&definition_value);
        if let Some(first) = blockers.first() {
            return Err(first.clone());
        }
        let node = graph
            .node(entry_node_id)
            .filter(|node| node.kind == "trigger")
            .ok_or_else(|| "工作流入口不存在或已变化".to_owned())?;
        let trigger_kind = node
            .trigger
            .as_ref()
            .map(|trigger| trigger.kind.as_str())
            .unwrap_or("pending");
        let follow_workspace = node
            .trigger
            .as_ref()
            .is_some_and(|trigger| trigger.follow_source_workspace);
        if trigger_kind == "pending" {
            return Err("触发器尚未配置".to_owned());
        }
        let mut workspace_id = graph.workspace_id.clone();
        if follow_workspace {
            let source_workspace_id = input
                .get("source_workspace_id")
                .and_then(Value::as_str)
                .or_else(|| input.get("workspace_id").and_then(Value::as_str))
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(str::to_owned);
            if let Some(source_id) = source_workspace_id {
                let parsed = WorkspaceId::new(source_id.clone())
                    .map_err(|_| "来源工作区标识非法，无法跟随执行".to_owned())?;
                let source = self
                    .reads
                    .workspace(&parsed)
                    .await
                    .map_err(|error| format!("读取来源工作区失败：{error}"))?;
                let Some(source) = source else {
                    return Err("来源工作区已失效或无权限，无法跟随执行".to_owned());
                };
                workspace_id = Some(source.id.as_str().to_owned());
            } else if let Some(source_root) = input
                .get("workspace_root")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
            {
                let source = self
                    .reads
                    .workspace_by_root(source_root)
                    .await
                    .map_err(|error| format!("读取来源工作区失败：{error}"))?;
                let Some(source) = source else {
                    return Err("来源工作区已失效或无权限，无法跟随执行".to_owned());
                };
                workspace_id = Some(source.id.as_str().to_owned());
            }
        }
        let workspace_id = workspace_id.ok_or_else(|| "工作流未绑定工作区".to_owned())?;
        let workspace = self
            .reads
            .workspace(
                &WorkspaceId::new(workspace_id.clone())
                    .map_err(|error| format!("工作区 id 非法：{error}"))?,
            )
            .await
            .map_err(|error| format!("读取工作区失败：{error}"))?;
        let Some(workspace) = workspace else {
            return Err("绑定的工作区不存在".to_owned());
        };
        let now = self.clock.now_ms();
        let run_id = ulid::Ulid::new().to_string();
        let mut run = WorkflowRunV2Record {
            id: run_id.clone(),
            workflow_id: workflow.id.clone(),
            definition_version: workflow.version,
            snapshot_json: workflow.definition.clone(),
            source_kind: source_kind.to_owned(),
            source_id: source_id.map(str::to_owned),
            source_key: Some(source_key.to_owned()),
            entry_node_id: Some(entry_node_id.to_owned()),
            queue_seq: 0,
            status: "queued".to_owned(),
            run_kind: "formal".to_owned(),
            concurrency_mode: if graph.concurrency == "parallel" {
                "parallel".to_owned()
            } else {
                "serial".to_owned()
            },
            session_id: None,
            workspace_id: Some(workspace_id.clone()),
            workspace_root: Some(workspace.root_path.clone()),
            task_id: task_id.map(str::to_owned),
            task_enqueue_seq: None,
            input_json: Some(input.to_string()),
            error: None,
            result_json: None,
            created_at: now,
            started_at: None,
            finished_at: None,
            cancel_requested_at: None,
            base_branch: None,
            base_commit: None,
            run_branch: None,
            worktree_path: None,
            cleanup_state: "none".to_owned(),
            changes_json: None,
        };
        let _ = &mut run;
        let log = WorkflowTriggerLogRecord {
            id: ulid::Ulid::new().to_string(),
            workflow_id: workflow.id.clone(),
            entry_node_id: entry_node_id.to_owned(),
            source_kind: source_kind.to_owned(),
            source_key: source_key.to_owned(),
            task_dedupe_key: None,
            status: "enqueued".to_owned(),
            run_id: None,
            reason: None,
            created_at: now,
        };
        let outcome = self
            .write
            .execute(StoreCommand::WorkflowV2 {
                command: WorkflowV2Command::EnqueueRun {
                    run: Box::new(run),
                    trigger_log: Some(log),
                    task_id: task_id.map(str::to_owned),
                    expected_task_version,
                },
            })
            .await
            .map_err(|error| format!("入队失败：{error}"))?;
        match outcome {
            StoreOutcome::Applied { affected: 1 } => {
                self.notify();
                // 任务入队后由 store 写入 current_run_id；运行 id 已知。
                Ok(self.reads.workflow_run_v2(&run_id).await.ok().flatten())
            }
            _ => Ok(None),
        }
    }

    pub async fn enqueue_task_bound(&self, task: &BoardTaskRecord) {
        let Some(workflow_id) = task.binding_id.clone() else {
            self.fail_task_record(task, "任务绑定缺少工作流").await;
            return;
        };
        let workflow = match self.reads.workflow(&workflow_id, false).await {
            Ok(Some(workflow)) => workflow,
            Ok(None) => {
                self.fail_task_record(task, "绑定的工作流已不存在，请重新绑定").await;
                return;
            }
            Err(error) => {
                self.fail_task_record(task, &format!("读取绑定工作流失败：{error}"))
                    .await;
                return;
            }
        };
        let definition_value: Value = match serde_json::from_str(&workflow.definition) {
            Ok(value) => value,
            Err(error) => {
                self.fail_task_record(task, &format!("工作流定义损坏：{error}"))
                    .await;
                return;
            }
        };
        let graph = match parse_graph(&definition_value) {
            Ok(graph) => graph,
            Err(error) => {
                self.fail_task_record(task, &error).await;
                return;
            }
        };
        if !graph.enabled {
            self.fail_task_record(task, "绑定的工作流未启用，请先启用或解除绑定")
                .await;
            return;
        }
        let task_triggers = graph.task_trigger_nodes();
        let entry_id = if let Some(selected) = &task.binding_entry_node_id {
            if task_triggers.iter().any(|node| &node.id == selected) {
                selected.clone()
            } else {
                self.fail_task_record(task, "任务入口已不存在，请重新选择工作流入口")
                    .await;
                return;
            }
        } else if task_triggers.len() == 1 {
            task_triggers[0].id.clone()
        } else if task_triggers.is_empty() {
            self.fail_task_record(task, "绑定的工作流没有任务绑定入口，请到画布补齐")
                .await;
            return;
        } else {
            self.fail_task_record(task, "工作流有多个任务入口，请先明确选择一个")
                .await;
            return;
        };
        let input = json!({
            "title": task.title,
            "content": task.content,
            "project": task.project,
            "start_at": task.start_at,
            "end_at": task.end_at,
            "task_id": task.id,
        });
        let source_key = format!("task:{}:{}", task.id, task.version);
        match self
            .enqueue_for_workflow(
                &workflow_id,
                &entry_id,
                "task",
                Some(&task.id),
                &source_key,
                input,
                Some(&task.id),
                Some(task.version),
            )
            .await
        {
            Ok(Some(run)) => {
                if let Ok(Some(latest)) = self.reads.board_task(&task.id).await {
                    let seq = latest.enqueue_seq;
                    self.emit_task_status_changed_with_chain(
                        &task.id,
                        "unscheduled",
                        "queued",
                        &workflow_id,
                        seq,
                        None,
                    )
                    .await;
                    // 同一工作流同时订阅任务状态事件时，记录第二命中原因并共用运行标识。
                    for node in graph.trigger_nodes() {
                        let subscribed = node.trigger.as_ref().is_some_and(|trigger| {
                            trigger.kind == "event" && trigger.event_kind == "task_status_changed"
                        });
                        if !subscribed {
                            continue;
                        }
                        let log = WorkflowTriggerLogRecord {
                            id: ulid::Ulid::new().to_string(),
                            workflow_id: workflow_id.clone(),
                            entry_node_id: node.id.clone(),
                            source_kind: "event".to_owned(),
                            source_key: format!(
                                "event:task_status_changed:{}:{}",
                                task.id, seq
                            ),
                            task_dedupe_key: None,
                            status: "enqueued".to_owned(),
                            run_id: Some(run.id.clone()),
                            reason: Some(
                                "任务绑定与状态订阅同时命中，共用一个运行标识".to_owned(),
                            ),
                            created_at: self.clock.now_ms(),
                        };
                        let _ = self.insert_trigger_log(log).await;
                    }
                }
            }
            Ok(None) => {}
            Err(reason) => self.fail_task_record(task, &reason).await,
        }
    }

    async fn causal_chain_for_run(&self, run: &WorkflowRunV2Record) -> Vec<String> {
        run.input_json
            .as_deref()
            .and_then(|text| serde_json::from_str::<Value>(text).ok())
            .and_then(|value| {
                value.get("causal_chain").and_then(Value::as_array).map(|items| {
                    items
                        .iter()
                        .filter_map(Value::as_str)
                        .map(str::to_owned)
                        .collect()
                })
            })
            .unwrap_or_default()
    }

    pub async fn emit_task_status_changed(
        &self,
        task_id: &str,
        old_status: &str,
        new_status: &str,
        source_workflow_id: &str,
    ) {
        let seq = self
            .reads
            .board_task(task_id)
            .await
            .ok()
            .flatten()
            .map(|task| task.enqueue_seq)
            .unwrap_or(0);
        self.emit_task_status_changed_with_chain(
            task_id,
            old_status,
            new_status,
            source_workflow_id,
            seq,
            None,
        )
        .await;
    }

    #[allow(clippy::too_many_arguments)]
    async fn emit_task_status_changed_with_chain(
        &self,
        task_id: &str,
        old_status: &str,
        new_status: &str,
        source_workflow_id: &str,
        enqueue_seq: i64,
        ancestors: Option<Vec<String>>,
    ) {
        let mut chain = ancestors.unwrap_or_default();
        if !source_workflow_id.is_empty()
            && !chain.iter().any(|item| item == source_workflow_id)
        {
            chain.push(source_workflow_id.to_owned());
        }
        let payload = json!({
            "task_id": task_id,
            "status": new_status,
            "old_status": old_status,
            "new_status": new_status,
            "enqueue_seq": enqueue_seq,
            "causal_chain": chain,
        });
        let event_id = if enqueue_seq > 0 {
            format!("{task_id}:{enqueue_seq}:{new_status}")
        } else {
            format!(
                "{task_id}:{old_status}:{new_status}:{}",
                self.clock.now_ms()
            )
        };
        let source = if source_workflow_id.is_empty() {
            None
        } else {
            Some(source_workflow_id)
        };
        self.emit_event("task_status_changed", &event_id, payload, source)
            .await;
    }

    async fn emit_workflow_completed_event(
        &self,
        run: &WorkflowRunV2Record,
        outcome: &V2ExecutionOutcome,
    ) {
        if run.run_kind == "test" {
            return;
        }
        let mut chain = self.causal_chain_for_run(run).await;
        if !chain.iter().any(|item| item == &run.workflow_id) {
            chain.push(run.workflow_id.clone());
        }
        let payload = json!({
            "run_id": run.id,
            "workflow_id": run.workflow_id,
            "status": outcome.status,
            "result": run.result_json.as_deref().and_then(|text| serde_json::from_str::<Value>(text).ok()),
            "causal_chain": chain,
        });
        self.emit_event(
            "workflow_run_completed",
            &run.id,
            payload,
            Some(&run.workflow_id),
        )
        .await;
    }

    async fn emit_event(
        &self,
        event_kind: &str,
        event_id: &str,
        payload: Value,
        source_workflow_id: Option<&str>,
    ) {
        let workflows = match self.reads.workflows(false, 500, 0).await {
            Ok(items) => items,
            Err(_) => return,
        };
        let causal_chain: Vec<String> = payload
            .get("causal_chain")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_owned)
                    .collect()
            })
            .unwrap_or_default();
        let source_matches = |configured: &str| -> bool {
            if configured.is_empty()
                || configured == event_id
                || configured == source_workflow_id.unwrap_or("")
            {
                return true;
            }
            ["session_id", "task_id", "workflow_id", "run_id", "source_id"]
                .iter()
                .any(|key| payload.get(*key).and_then(Value::as_str) == Some(configured))
        };
        for workflow in workflows {
            if Some(workflow.id.as_str()) == source_workflow_id {
                // 防止工作流自触发环路。
                continue;
            }
            let definition_value: Value = match serde_json::from_str(&workflow.definition) {
                Ok(value) => value,
                Err(_) => continue,
            };
            let graph = match parse_graph(&definition_value) {
                Ok(graph) => graph,
                Err(_) => continue,
            };
            if !graph.enabled {
                continue;
            }
            let loop_blocked = causal_chain.iter().any(|id| id == &workflow.id);
            for node in graph.trigger_nodes() {
                let Some(trigger) = &node.trigger else {
                    continue;
                };
                if trigger.kind != "event" || trigger.event_kind != event_kind {
                    continue;
                }
                if let Some(source_id) = &trigger.source_id {
                    if !source_matches(source_id) {
                        continue;
                    }
                }
                if let Some(filter) = &trigger.filter {
                    if !event_filter_matches(filter, &payload) {
                        continue;
                    }
                }
                let source_key = format!("event:{event_kind}:{event_id}");
                if loop_blocked {
                    let log = WorkflowTriggerLogRecord {
                        id: ulid::Ulid::new().to_string(),
                        workflow_id: workflow.id.clone(),
                        entry_node_id: node.id.clone(),
                        source_kind: "event".to_owned(),
                        source_key: source_key.clone(),
                        task_dedupe_key: None,
                        status: "blocked".to_owned(),
                        run_id: None,
                        reason: Some("检测到工作流循环订阅，已拦截本次触发".to_owned()),
                        created_at: self.clock.now_ms(),
                    };
                    let _ = self.insert_trigger_log(log).await;
                    continue;
                }
                let mut input = payload.clone();
                if !causal_chain.is_empty() {
                    if let Some(object) = input.as_object_mut() {
                        object.insert(
                            "causal_chain".to_owned(),
                            Value::Array(
                                causal_chain
                                    .iter()
                                    .map(|id| Value::String(id.clone()))
                                    .collect(),
                            ),
                        );
                    }
                }
                let _ = self
                    .enqueue_for_workflow(
                        &workflow.id,
                        &node.id,
                        "event",
                        Some(event_id),
                        &source_key,
                        input,
                        None,
                        None,
                    )
                    .await;
            }
        }
    }

    async fn is_internal_workflow_session(&self, session_id: &str) -> bool {
        let Ok(parsed) = SessionId::new(session_id.to_owned()) else {
            return true;
        };
        let Ok(Some(session)) = self.reads.session(&parsed).await else {
            return false;
        };
        let title = session.title.trim();
        title.starts_with("workflow:")
            || title.starts_with("工作流运行 ·")
            || title.starts_with("测试运行 ·")
    }

    async fn session_workspace_id(&self, session_id: &str) -> Option<String> {
        let parsed = SessionId::new(session_id.to_owned()).ok()?;
        let session = self.reads.session(&parsed).await.ok().flatten()?;
        session.workspace_id.map(|id| id.as_str().to_owned())
    }

    /// 用户消息提交后投递给内部事件触发器（仅真实用户会话，不进入审批/测试会话）。
    pub async fn emit_session_user_message(
        &self,
        session_id: &str,
        run_id: Option<&str>,
        text: &str,
    ) {
        if self.is_internal_workflow_session(session_id).await {
            return;
        }
        let workspace_id = self.session_workspace_id(session_id).await;
        let event_id = run_id
            .map(str::to_owned)
            .unwrap_or_else(|| ulid::Ulid::new().to_string());
        let payload = json!({
            "session_id": session_id,
            "run_id": run_id,
            "role": "user",
            "content": truncate_text(text, 32_768),
            "workspace_id": workspace_id,
        });
        self.emit_event("session_user_message", &event_id, payload, None)
            .await;
    }

    /// 订阅会话事件管线：助手回合终稿提交后投递 `assistant_turn_end` 事件。
    pub async fn handle_pipeline_event(&self, envelope: &EventEnvelope) {
        let EventPayload::MessageCompleted(completed) = &envelope.payload else {
            return;
        };
        if completed.message.role != MessageRole::Assistant {
            return;
        }
        let session_id = completed.message.session_id.as_str().to_owned();
        if self.is_internal_workflow_session(&session_id).await {
            return;
        }
        let workspace_id = self.session_workspace_id(&session_id).await;
        let payload = json!({
            "session_id": session_id,
            "run_id": completed.message.run_id.as_ref().map(|id| id.as_str().to_owned()),
            "message_id": completed.message.id.as_str(),
            "role": "assistant",
            "content": truncate_text(&completed.message.content, 32_768),
            "workspace_id": workspace_id,
        });
        self.emit_event(
            "assistant_turn_end",
            completed.message.id.as_str(),
            payload,
            None,
        )
        .await;
    }

    pub async fn run_pipeline_events(
        self: Arc<Self>,
        mut receiver: broadcast::Receiver<EventEnvelope>,
    ) {
        loop {
            match receiver.recv().await {
                Ok(envelope) => self.handle_pipeline_event(&envelope).await,
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => break,
            }
        }
    }

    async fn process_due_schedules(&self, startup: bool) -> Result<(), String> {
        let now = self.clock.now_ms();
        let due = self
            .reads
            .due_workflow_triggers_v2(now)
            .await
            .map_err(|error| format!("读取到期触发器失败：{error}"))?;
        for trigger in due {
            if trigger.kind != "schedule" {
                continue;
            }
            let due_at = trigger.next_due_at.unwrap_or(now);
            let parsed_trigger: V2Trigger =
                serde_json::from_str(&trigger.config_json).unwrap_or_default();
            let expression = parsed_trigger.expression.clone();
            let workflow = self
                .reads
                .workflow(&trigger.workflow_id, false)
                .await
                .ok()
                .flatten();
            let Some(workflow) = workflow else {
                self.advance_trigger(&trigger.workflow_id, &trigger.node_id, None)
                    .await?;
                continue;
            };
            let definition_value: Value = match serde_json::from_str(&workflow.definition) {
                Ok(value) => value,
                Err(_) => {
                    self.advance_trigger(&trigger.workflow_id, &trigger.node_id, None)
                        .await?;
                    continue;
                }
            };
            let graph = match parse_graph(&definition_value) {
                Ok(graph) => graph,
                Err(_) => {
                    self.advance_trigger(&trigger.workflow_id, &trigger.node_id, None)
                        .await?;
                    continue;
                }
            };
            if !graph.enabled {
                self.advance_trigger(&trigger.workflow_id, &trigger.node_id, None)
                    .await?;
                continue;
            }
            if parse_cron(&expression).is_err() {
                self.advance_trigger(&trigger.workflow_id, &trigger.node_id, None)
                    .await?;
                continue;
            }
            // 收集从上次游标到当前时刻之间所有计划时刻（上限防御异常长停机）。
            let mut due_times = Vec::new();
            let mut cursor = due_at;
            loop {
                if due_times.len() >= 500 {
                    break;
                }
                due_times.push(cursor);
                match next_cron_after(&expression, cursor) {
                    Some(next) if next <= now => cursor = next,
                    _ => break,
                }
            }
            let last_due = due_times.last().copied().unwrap_or(due_at);
            let next_due = next_cron_after(&expression, now.max(last_due));
            // 夏令时重复的本地分钟只触发一次：从既有触发记录恢复已命中的本地分钟键。
            let prior_logs = self
                .reads
                .trigger_logs_v2(Some(&trigger.workflow_id), 500)
                .await
                .unwrap_or_default();
            let mut seen_local: HashSet<String> = prior_logs
                .iter()
                .filter(|log| {
                    log.entry_node_id == trigger.node_id && log.source_kind == "schedule"
                })
                .filter_map(|log| log.source_key.parse::<i64>().ok())
                .filter_map(local_minute_key)
                .collect();
            for planned_at in due_times {
                let local_key = local_minute_key(planned_at).unwrap_or_default();
                if !local_key.is_empty() && !seen_local.insert(local_key) {
                    let log = WorkflowTriggerLogRecord {
                        id: ulid::Ulid::new().to_string(),
                        workflow_id: trigger.workflow_id.clone(),
                        entry_node_id: trigger.node_id.clone(),
                        source_kind: "schedule".to_owned(),
                        source_key: planned_at.to_string(),
                        task_dedupe_key: None,
                        status: "duplicate".to_owned(),
                        run_id: None,
                        reason: Some("夏令时重复的本地分钟仅触发一次".to_owned()),
                        created_at: now,
                    };
                    let _ = self.insert_trigger_log(log).await;
                    continue;
                }
                let missed = startup || now.saturating_sub(planned_at) > 60_000;
                if missed {
                    let log = WorkflowTriggerLogRecord {
                        id: ulid::Ulid::new().to_string(),
                        workflow_id: trigger.workflow_id.clone(),
                        entry_node_id: trigger.node_id.clone(),
                        source_kind: "schedule".to_owned(),
                        source_key: planned_at.to_string(),
                        task_dedupe_key: None,
                        status: "missed".to_owned(),
                        run_id: None,
                        reason: Some("daemon 停机或调度延迟，错过的触发不补跑".to_owned()),
                        created_at: now,
                    };
                    let _ = self.insert_trigger_log(log).await;
                    continue;
                }
                let input = json!({
                    "type": "schedule",
                    "planned_at": planned_at,
                    "triggered_at": now,
                    "entry_node_id": trigger.node_id,
                });
                match self
                    .enqueue_for_workflow(
                        &trigger.workflow_id,
                        &trigger.node_id,
                        "schedule",
                        Some(&trigger.node_id),
                        &planned_at.to_string(),
                        input,
                        None,
                        None,
                    )
                    .await
                {
                    Ok(_) => {}
                    Err(reason) => {
                        let log = WorkflowTriggerLogRecord {
                            id: ulid::Ulid::new().to_string(),
                            workflow_id: trigger.workflow_id.clone(),
                            entry_node_id: trigger.node_id.clone(),
                            source_kind: "schedule".to_owned(),
                            source_key: planned_at.to_string(),
                            task_dedupe_key: None,
                            status: "blocked".to_owned(),
                            run_id: None,
                            reason: Some(reason),
                            created_at: now,
                        };
                        let _ = self.insert_trigger_log(log).await;
                    }
                }
            }
            self.advance_trigger(&trigger.workflow_id, &trigger.node_id, next_due)
                .await?;
        }
        Ok(())
    }

    async fn process_due_tasks(&self) -> Result<(), String> {
        let now = self.clock.now_ms();
        let parts = local_parts_with_offset(now, local_offset_at(now));
        let now_local = format!(
            "{:04}-{:02}-{:02} {:02}:{:02}:00",
            parts.year, parts.month, parts.day, parts.hour, parts.minute
        );
        let tasks = self
            .reads
            .due_board_tasks(&now_local)
            .await
            .map_err(|error| format!("读取到期任务失败：{error}"))?;
        for task in tasks {
            self.enqueue_task_bound(&task).await;
        }
        Ok(())
    }

    async fn dispatch_queued(self: &Arc<Self>) -> Result<(), String> {
        let active = self
            .reads
            .active_workflow_runs_v2(None)
            .await
            .map_err(|error| format!("读取活动运行失败：{error}"))?;
        let queued = self
            .reads
            .queued_workflow_runs_v2(200)
            .await
            .map_err(|error| format!("读取排队运行失败：{error}"))?;
        if active.is_empty() && queued.is_empty() {
            return Ok(());
        }
        let active_by_wf: HashMap<&str, Vec<&WorkflowRunV2Record>> = {
            let mut map: HashMap<&str, Vec<&WorkflowRunV2Record>> = HashMap::new();
            for run in &active {
                if run.status == "queued" {
                    continue;
                }
                map.entry(run.workflow_id.as_str()).or_default().push(run);
            }
            map
        };
        let running_count = match self.running.lock() {
            Ok(guard) => guard.len(),
            Err(poisoned) => poisoned.into_inner().len(),
        };
        let mut slots = GLOBAL_RUN_LIMIT.saturating_sub(running_count);
        if slots == 0 {
            return Ok(());
        }
        for run in &active {
            if slots == 0 {
                break;
            }
            if run.status != "cancelling" {
                continue;
            }
            {
                let running = match self.running.lock() {
                    Ok(guard) => guard,
                    Err(poisoned) => poisoned.into_inner(),
                };
                if running.contains(&run.id) {
                    continue;
                }
            }
            slots -= 1;
            self.spawn_run(run.id.clone());
        }
        if slots == 0 {
            return Ok(());
        }
        let is_parallel_formal = |run: &WorkflowRunV2Record| {
            run.run_kind == "formal" && run.concurrency_mode == "parallel"
        };
        let is_independent_test = |run: &WorkflowRunV2Record| {
            run.run_kind == "test" && run.concurrency_mode == "parallel"
        };
        let mut earliest_serial: HashMap<&str, i64> = HashMap::new();
        for run in &queued {
            if is_parallel_formal(run) || is_independent_test(run) {
                continue;
            }
            let entry = earliest_serial
                .entry(run.workflow_id.as_str())
                .or_insert(run.queue_seq);
            if run.queue_seq < *entry {
                *entry = run.queue_seq;
            }
        }
        for run in &queued {
            if slots == 0 {
                break;
            }
            {
                let running = match self.running.lock() {
                    Ok(guard) => guard,
                    Err(poisoned) => poisoned.into_inner(),
                };
                if running.contains(&run.id) {
                    continue;
                }
            }
            let parallel_formal = is_parallel_formal(run);
            let independent_test = is_independent_test(run);
            let active_runs = active_by_wf
                .get(run.workflow_id.as_str())
                .map(Vec::as_slice)
                .unwrap_or(&[]);
            // 正式运行与非 Git 测试共用串行名额；Git 测试使用临时工作树，可独立于正式并发。
            let blocking: Vec<&&WorkflowRunV2Record> = active_runs
                .iter()
                .filter(|item| !is_independent_test(item))
                .collect();
            if !parallel_formal && !independent_test {
                if earliest_serial
                    .get(run.workflow_id.as_str())
                    .is_some_and(|earliest| run.queue_seq > *earliest)
                {
                    // 同工作流串行按 FIFO 先处理更早的排队项。
                    continue;
                }
                if !blocking.is_empty() {
                    continue;
                }
            } else if parallel_formal {
                if earliest_serial
                    .get(run.workflow_id.as_str())
                    .is_some_and(|earliest| *earliest < run.queue_seq)
                {
                    continue;
                }
                if blocking
                    .iter()
                    .any(|item| item.concurrency_mode == "serial")
                {
                    continue;
                }
            }
            let mut claimed = run.clone();
            claimed.status = "preparing".to_owned();
            self.save_run(&claimed).await?;
            slots -= 1;
            self.spawn_run(run.id.clone());
        }
        Ok(())
    }

    async fn reconcile_startup(&self) -> Result<(), String> {
        let now = self.clock.now_ms();
        let active = self
            .reads
            .active_workflow_runs_v2(None)
            .await
            .map_err(|error| format!("读取活动运行失败：{error}"))?;
        for mut run in active {
            if run.status == "running" || run.status == "preparing" {
                run.status = "failed".to_owned();
                run.error = Some("执行中断，结果待核实".to_owned());
                run.finished_at = Some(now);
                if run.run_kind == "test" {
                    self.cleanup_prepared_worktree(&mut run).await;
                }
                self.save_run(&run).await?;
                self.complete_task(&run, "failed", None, Some("执行中断，结果待核实"))
                    .await;
            } else if run.status == "cancelling" {
                run.status = "cancelled".to_owned();
                run.finished_at = Some(now);
                run.error = Some("已取消".to_owned());
                self.save_run(&run).await?;
                self.complete_task(&run, "failed", None, Some("已取消")).await;
            }
        }
        let workflows = self
            .reads
            .workflows(false, 500, 0)
            .await
            .map_err(|error| format!("读取工作流失败：{error}"))?;
        for workflow in workflows {
            if let Ok(definition_value) = serde_json::from_str::<Value>(&workflow.definition) {
                if definition_value.get("schema_version").and_then(Value::as_i64) == Some(2) {
                    let _ = self.sync_triggers(&workflow.id, &definition_value, now).await;
                }
            }
        }
        Ok(())
    }

    /// 定时/任务扫描 + 队列领取；首次 tick 会执行启动恢复与触发器索引重建。
    pub async fn tick(self: &Arc<Self>) -> Result<(), String> {
        let _guard = self.tick_lock.lock().await;
        let startup = !self.started.swap(true, Ordering::SeqCst);
        if startup {
            self.reconcile_startup().await?;
        }
        self.process_due_schedules(startup).await?;
        self.process_due_tasks().await?;
        self.process_approval_timeouts().await?;
        self.dispatch_queued().await?;
        Ok(())
    }

    /// 扫描等待人工确认的运行，处理配置的超时截止时刻。
    async fn process_approval_timeouts(&self) -> Result<(), String> {
        let now = self.clock.now_ms();
        let active = self
            .reads
            .active_workflow_runs_v2(None)
            .await
            .map_err(|error| format!("读取活动运行失败：{error}"))?;
        for run in active {
            if run.status != "waiting_approval" {
                continue;
            }
            let snapshot: Value = match serde_json::from_str(&run.snapshot_json) {
                Ok(value) => value,
                Err(_) => continue,
            };
            let graph = match parse_graph(&snapshot) {
                Ok(graph) => graph,
                Err(_) => continue,
            };
            let approvals = match self.reads.approvals_v2(&run.id).await {
                Ok(items) => items,
                Err(_) => continue,
            };
            let mut changed = false;
            for approval in approvals.iter().filter(|item| item.status == "pending") {
                let Some(node) = graph.node(&approval.node_id) else {
                    continue;
                };
                let Some(minutes) = node.timeout_minutes else {
                    continue;
                };
                if minutes <= 0.0 || !minutes.is_finite() {
                    continue;
                }
                let timeout_ms = (minutes * 60_000.0).round() as i64;
                if now < approval.requested_at.saturating_add(timeout_ms) {
                    continue;
                }
                let action = node.timeout_action.as_deref().unwrap_or("terminate");
                let default_note = match action {
                    "fail" => "人工确认超时，按失败处理",
                    "rework" => "人工确认超时，按预设意见打回",
                    _ => "人工确认超时，已终止运行",
                };
                let mut note = node
                    .timeout_note
                    .clone()
                    .filter(|text| !text.trim().is_empty())
                    .unwrap_or_else(|| default_note.to_owned());
                let mut status = "expired".to_owned();
                let mut decision_value = "expired".to_owned();
                let mut rework_target = None;
                if action == "rework" {
                    let used = approvals
                        .iter()
                        .filter(|item| {
                            item.node_id == approval.node_id && item.status == "reworked"
                        })
                        .count() as i64;
                    let max_rework = node.max_rework.unwrap_or(2).max(1);
                    if used >= max_rework {
                        note = "打回次数已达上限，人工确认超时按失败处理".to_owned();
                    } else {
                        rework_target = node
                            .timeout_target_node_id
                            .clone()
                            .filter(|target| {
                                upstream_bot_nodes(&graph, &approval.node_id).contains(target)
                            })
                            .or_else(|| nearest_upstream_bot(&graph, &approval.node_id));
                        if rework_target.is_some() {
                            status = "reworked".to_owned();
                            decision_value = "rework".to_owned();
                        } else {
                            note = "打回次数已达上限，人工确认超时按失败处理".to_owned();
                        }
                    }
                }
                let outcome = self
                    .write
                    .execute(StoreCommand::WorkflowV2 {
                        command: WorkflowV2Command::ResolveApproval {
                            id: approval.id.clone(),
                            expected_version: approval.version,
                            status,
                            decision: decision_value,
                            note: Some(note),
                            rework_target,
                            decided_at: now,
                        },
                    })
                    .await;
                if matches!(outcome, Ok(StoreOutcome::Applied { affected: 1 })) {
                    changed = true;
                }
            }
            if changed {
                let mut next = run.clone();
                next.status = "queued".to_owned();
                self.save_run(&next).await?;
                self.notify();
            }
        }
        Ok(())
    }

    /// 入队一个测试运行（复用同一引擎与节点状态机）。
    pub async fn create_test_run(
        self: &Arc<Self>,
        workflow_id: &str,
        entry_node_id: Option<&str>,
        workspace_id: Option<&str>,
        input: Value,
    ) -> Result<Value, String> {
        let workflow = self
            .reads
            .workflow(workflow_id, false)
            .await
            .map_err(|error| format!("读取工作流失败：{error}"))?
            .ok_or_else(|| "工作流不存在".to_owned())?;
        let definition_value: Value = serde_json::from_str(&workflow.definition)
            .map_err(|error| format!("工作流定义损坏：{error}"))?;
        super::graph::parse_and_validate_graph(&definition_value)
            .map_err(|error| error.message())?;
        let blockers = super::v2_graph::enable_issues(&definition_value);
        if let Some(first) = blockers.first() {
            return Err(format!("测试运行前校验未通过：{first}"));
        }
        let graph = parse_graph(&definition_value)?;
        let triggers = graph.trigger_nodes();
        let entry = if let Some(entry_id) = entry_node_id {
            triggers
                .iter()
                .find(|node| node.id == entry_id)
                .map(|node| node.id.clone())
                .ok_or_else(|| "模拟入口不存在或不是触发器".to_owned())?
        } else if triggers.len() == 1 {
            triggers[0].id.clone()
        } else {
            return Err("请选择要模拟的入口触发器".to_owned());
        };
        let workspace_id = workspace_id
            .map(str::to_owned)
            .or_else(|| graph.workspace_id.clone())
            .ok_or_else(|| "请选择测试使用的有效工作区".to_owned())?;
        let workspace = self
            .reads
            .workspace(
                &WorkspaceId::new(workspace_id.clone())
                    .map_err(|error| format!("工作区 id 非法：{error}"))?,
            )
            .await
            .map_err(|error| format!("读取工作区失败：{error}"))?
            .ok_or_else(|| "测试使用的工作区不存在".to_owned())?;
        if workspace.transport.as_str() != "local" {
            return Err("当前仅支持本地工作区测试运行".to_owned());
        }
        let is_git = worktree::is_git_repo(Path::new(&workspace.root_path));
        let now = self.clock.now_ms();
        let run_id = ulid::Ulid::new().to_string();
        let run = WorkflowRunV2Record {
            id: run_id.clone(),
            workflow_id: workflow.id.clone(),
            definition_version: workflow.version,
            snapshot_json: workflow.definition.clone(),
            source_kind: "test".to_owned(),
            source_id: None,
            source_key: None,
            entry_node_id: Some(entry),
            queue_seq: 0,
            status: "queued".to_owned(),
            run_kind: "test".to_owned(),
            concurrency_mode: if is_git { "parallel".to_owned() } else { "serial".to_owned() },
            session_id: None,
            workspace_id: Some(workspace_id),
            workspace_root: Some(workspace.root_path.clone()),
            task_id: None,
            task_enqueue_seq: None,
            input_json: Some(input.to_string()),
            error: None,
            result_json: None,
            created_at: now,
            started_at: None,
            finished_at: None,
            cancel_requested_at: None,
            base_branch: None,
            base_commit: None,
            run_branch: None,
            worktree_path: None,
            cleanup_state: "none".to_owned(),
            changes_json: None,
        };
        let outcome = self
            .write
            .execute(StoreCommand::WorkflowV2 {
                command: WorkflowV2Command::EnqueueRun {
                    run: Box::new(run),
                    trigger_log: None,
                    task_id: None,
                    expected_task_version: None,
                },
            })
            .await
            .map_err(|error| format!("创建测试运行失败：{error}"))?;
        if !matches!(outcome, StoreOutcome::Applied { affected: 1 }) {
            return Err("创建测试运行失败".to_owned());
        }
        self.notify();
        Ok(json!({
            "workflow_run_id": run_id,
            "status": "queued",
            "test_mode": true,
            "run_kind": "test",
        }))
    }

    pub async fn resolve_approval(
        &self,
        approval_id: &str,
        expected_version: i64,
        decision: &str,
        note: Option<&str>,
        rework_target: Option<&str>,
    ) -> Result<Value, String> {
        let (status, decision_value) = match decision {
            "approve" | "approved" => ("approved", "approved"),
            "reject" | "rejected" => ("rejected", "rejected"),
            "rework" | "reworked" => ("reworked", "reworked"),
            other => return Err(format!("未知的人工确认决定：{other}")),
        };
        let active = self
            .reads
            .active_workflow_runs_v2(None)
            .await
            .map_err(|error| format!("读取活动运行失败：{error}"))?;
        let mut located = None;
        for run in active {
            if let Ok(approvals) = self.reads.approvals_v2(&run.id).await {
                if let Some(approval) = approvals.into_iter().find(|item| item.id == approval_id) {
                    located = Some((run, approval));
                    break;
                }
            }
        }
        let Some((run, approval)) = located else {
            return Err("找不到对应的人工确认待办".to_owned());
        };
        if approval.status != "pending" || approval.version != expected_version {
            return Err("人工确认已被处理或版本已变化，请刷新后查看最新状态".to_owned());
        }
        if run.status == "cancelling" {
            return Err("运行正在取消，无法处理人工确认待办".to_owned());
        }
        if run.status != "waiting_approval" {
            return Err("运行当前不在等待确认状态".to_owned());
        }
        let snapshot: Value = serde_json::from_str(&run.snapshot_json)
            .map_err(|error| format!("运行快照解析失败：{error}"))?;
        let graph = parse_graph(&snapshot)?;
        let node = graph
            .node(&approval.node_id)
            .ok_or_else(|| "人工确认节点已不在运行快照中".to_owned())?;
        let selected_target = if decision == "rework" {
            let target = rework_target
                .map(str::to_owned)
                .ok_or_else(|| "打回必须选择上游 BOT".to_owned())?;
            let allowed = upstream_bot_nodes(&graph, &approval.node_id);
            if !allowed.contains(&target) {
                return Err("打回目标必须是该确认节点实际依赖的上游 BOT".to_owned());
            }
            let history = self
                .reads
                .approvals_v2(&run.id)
                .await
                .map_err(|error| format!("读取人工确认历史失败：{error}"))?;
            let used = history
                .iter()
                .filter(|item| item.node_id == approval.node_id && item.status == "reworked")
                .count() as i64;
            let max_rework = node.max_rework.unwrap_or(2).max(1);
            if used >= max_rework {
                return Err(format!(
                    "已达打回上限（{max_rework} 次），无法继续打回"
                ));
            }
            Some(target)
        } else {
            None
        };
        let now = self.clock.now_ms();
        let outcome = self
            .write
            .execute(StoreCommand::WorkflowV2 {
                command: WorkflowV2Command::ResolveApproval {
                    id: approval_id.to_owned(),
                    expected_version,
                    status: status.to_owned(),
                    decision: decision_value.to_owned(),
                    note: note.map(str::to_owned),
                    rework_target: selected_target,
                    decided_at: now,
                },
            })
            .await
            .map_err(|error| format!("保存人工确认失败：{error}"))?;
        if matches!(outcome, StoreOutcome::WorkflowVersionConflict) {
            return Err("人工确认已被处理或版本已变化，请刷新后查看最新状态".to_owned());
        }
        if let Some(mut latest) = self
            .reads
            .workflow_run_v2(&run.id)
            .await
            .map_err(|error| format!("读取运行失败：{error}"))?
        {
            if latest.status == "waiting_approval" {
                latest.status = "queued".to_owned();
                self.save_run(&latest).await?;
            }
        }
        self.notify();
        Ok(json!({ "approval_id": approval_id, "status": status }))
    }

    /// 审批中心读取的新版业务人工确认待办（与工具授权票据相互独立）。
    /// BOT 删除后处理新版图引用：保留边与坐标，改为待替换占位并暂停触发、递增版本。
    pub async fn handle_bot_deleted(&self, bot_id: &str) -> Result<Vec<Value>, String> {
        let workflows = self
            .reads
            .workflows(false, 500, 0)
            .await
            .map_err(|error| format!("读取工作流失败：{error}"))?;
        let mut affected = Vec::new();
        for workflow in workflows {
            let Ok(mut definition) = serde_json::from_str::<Value>(&workflow.definition) else {
                continue;
            };
            if definition.get("schema_version").and_then(Value::as_i64) != Some(2) {
                continue;
            }
            fn rewrite_nodes(nodes: &mut [Value], bot_id: &str) -> bool {
                let mut changed = false;
                for node in nodes {
                    let is_bot = node.get("type").and_then(Value::as_str) == Some("bot");
                    if is_bot
                        && node.get("bot_id").and_then(Value::as_str) == Some(bot_id)
                    {
                        if let Some(object) = node.as_object_mut() {
                            object.insert("bot_id".to_owned(), Value::Null);
                            object.insert("placeholder".to_owned(), Value::Bool(true));
                            object.insert("allow_workflow".to_owned(), Value::Bool(false));
                            changed = true;
                        }
                    }
                    if let Some(body) = node.get_mut("body").and_then(Value::as_object_mut) {
                        if let Some(inner) = body.get_mut("nodes").and_then(Value::as_array_mut) {
                            if rewrite_nodes(inner, bot_id) {
                                changed = true;
                            }
                        }
                    }
                }
                changed
            }
            let mut changed = false;
            if let Some(nodes) = definition.get_mut("nodes").and_then(Value::as_array_mut) {
                changed = rewrite_nodes(nodes, bot_id);
            }
            if !changed {
                continue;
            }
            if let Some(object) = definition.as_object_mut() {
                object.insert("enabled".to_owned(), Value::Bool(false));
            }
            let now = self.clock.now_ms();
            let mut updated = workflow.clone();
            updated.definition = serde_json::to_string(&definition)
                .map_err(|error| format!("工作流定义序列化失败：{error}"))?;
            updated.version = workflow.version.saturating_add(1);
            updated.updated_at = now;
            match self
                .write
                .execute(StoreCommand::Workflow {
                    command: aether_store::WorkflowCommand::UpdateWorkflow {
                        workflow: updated.clone(),
                        expected_version: workflow.version,
                    },
                })
                .await
                .map_err(|error| format!("更新工作流失败：{error}"))?
            {
                StoreOutcome::WorkflowVersionConflict => continue,
                StoreOutcome::Applied { affected: 0 } => continue,
                _ => {}
            }
            self.sync_triggers(&updated.id, &definition, now).await?;
            affected.push(json!({
                "workflow_id": updated.id,
                "name": updated.name,
                "version": updated.version,
                "placeholder_nodes": true,
            }));
        }
        Ok(affected)
    }

    pub async fn pending_business_approvals(
        &self,
        filter_run_id: Option<&str>,
    ) -> Result<Vec<Value>, String> {
        let active = self
            .reads
            .active_workflow_runs_v2(None)
            .await
            .map_err(|error| format!("读取活动运行失败：{error}"))?;
        let mut items = Vec::new();
        for run in active {
            if run.status != "waiting_approval" {
                continue;
            }
            if filter_run_id.is_some_and(|wanted| wanted != run.id) {
                continue;
            }
            let snapshot: Value = match serde_json::from_str(&run.snapshot_json) {
                Ok(value) => value,
                Err(_) => continue,
            };
            let graph = match parse_graph(&snapshot) {
                Ok(graph) => graph,
                Err(_) => continue,
            };
            let approvals = match self.reads.approvals_v2(&run.id).await {
                Ok(items) => items,
                Err(_) => continue,
            };
            let workflow_name = self
                .reads
                .workflow(&run.workflow_id, false)
                .await
                .ok()
                .flatten()
                .map(|workflow| workflow.name)
                .unwrap_or_else(|| graph.name.clone());
            for approval in approvals.iter().filter(|item| item.status == "pending") {
                let Some(node) = graph.node(&approval.node_id) else {
                    continue;
                };
                let node_title = if node.title.trim().is_empty() {
                    node.id.clone()
                } else {
                    node.title.clone()
                };
                let used_rework = approvals
                    .iter()
                    .filter(|item| {
                        item.node_id == approval.node_id && item.status == "reworked"
                    })
                    .count() as i64;
                let max_rework = node.max_rework.unwrap_or(2).max(1);
                let rework_targets: Vec<Value> = upstream_bot_nodes(&graph, &approval.node_id)
                    .into_iter()
                    .filter_map(|node_id| {
                        graph.node(&node_id).map(|target| {
                            json!({
                                "id": target.id.clone(),
                                "title": if target.title.trim().is_empty() {
                                    target.id.clone()
                                } else {
                                    target.title.clone()
                                },
                            })
                        })
                    })
                    .collect();
                items.push(json!({
                    "approval_id": approval.id,
                    "workflow_run_id": run.id,
                    "workflow_id": run.workflow_id,
                    "workflow_name": workflow_name,
                    "node_id": approval.node_id,
                    "node_title": node_title,
                    "status": approval.status,
                    "version": approval.version,
                    "requested_at": approval.requested_at,
                    "max_rework": max_rework,
                    "used_rework": used_rework,
                    "rework_targets": rework_targets,
                    "timeout_minutes": node.timeout_minutes,
                }));
            }
        }
        items.sort_by(|left, right| {
            (
                left["workflow_name"].as_str().unwrap_or(""),
                left["requested_at"].as_i64().unwrap_or(0),
                left["approval_id"].as_str().unwrap_or(""),
            )
                .cmp(&(
                    right["workflow_name"].as_str().unwrap_or(""),
                    right["requested_at"].as_i64().unwrap_or(0),
                    right["approval_id"].as_str().unwrap_or(""),
                ))
        });
        Ok(items)
    }

    /// 取消运行：排队/准备中直接终态；执行中/等待确认转入 cancelling，由调度器收口。
    pub async fn cancel_run(&self, run_id: &str, reason: &str) -> Result<Value, String> {
        let Some(mut run) = self
            .reads
            .workflow_run_v2(run_id)
            .await
            .map_err(|error| format!("读取运行失败：{error}"))?
        else {
            return Err("运行不存在".to_owned());
        };
        let now = self.clock.now_ms();
        match run.status.as_str() {
            "queued" | "preparing" => {
                if run.status == "preparing" {
                    self.cleanup_prepared_worktree(&mut run).await;
                }
                run.status = "cancelled".to_owned();
                run.error = Some(reason.to_owned());
                run.finished_at = Some(now);
                run.cancel_requested_at = Some(now);
                self.engine
                    .close_pending_approvals(&run.id, "运行已取消，待办自动关闭")
                    .await;
                self.save_run(&run).await?;
                self.complete_task(&run, "failed", None, Some(reason)).await;
                let outcome = cancelled_outcome(&run);
                self.emit_workflow_completed_event(&run, &outcome).await;
                if let Some(task_id) = &run.task_id {
                    let ancestors = self.causal_chain_for_run(&run).await;
                    self.emit_task_status_changed_with_chain(
                        task_id,
                        "queued",
                        "failed",
                        &run.workflow_id,
                        run.task_enqueue_seq.unwrap_or(0),
                        Some(ancestors),
                    )
                    .await;
                }
                Ok(json!({ "status": "cancelled" }))
            }
            "running" | "waiting_approval" => {
                run.status = "cancelling".to_owned();
                run.cancel_requested_at = Some(now);
                run.error = Some(reason.to_owned());
                self.engine.mark_cancelled(run_id);
                self.save_run(&run).await?;
                self.notify();
                Ok(json!({ "status": "cancelling" }))
            }
            "cancelling" => Ok(json!({ "status": "cancelling" })),
            _ => Err("运行已结束，无法取消".to_owned()),
        }
    }

    pub async fn worktree_action(&self, run_id: &str, action: &str, _reason: Option<&str>) -> Result<Value, String> {
        let mut run = self
            .reads
            .workflow_run_v2(run_id)
            .await
            .map_err(|error| format!("读取运行失败：{error}"))?
            .ok_or_else(|| "运行不存在".to_owned())?;
        let Some(worktree_path) = run.worktree_path.clone() else {
            return Err("该运行没有受管工作树（串行或非 Git 测试直接使用工作区）".to_owned());
        };
        let base_root = run
            .workspace_root
            .clone()
            .ok_or_else(|| "运行缺少基线工作区路径".to_owned())?;
        let managed = self.data_dir.join("worktrees");
        match action {
            "merge" => {
                if run.run_kind == "test" {
                    return Err("测试运行的工作树没有合并入口".to_owned());
                }
                if run.status != "succeeded" && run.status != "failed" {
                    return Err("运行尚未结束，不能合并到基线".to_owned());
                }
                let branch = run.run_branch.clone().unwrap_or_default();
                let result = worktree::merge_to_base(
                    Path::new(&base_root),
                    Path::new(&worktree_path),
                    &branch,
                    &run.id,
                )?;
                run.cleanup_state = "merged".to_owned();
                self.save_run(&run).await?;
                Ok(result)
            }
            "discard" => {
                if run.run_kind != "test"
                    && matches!(run.status.as_str(), "queued" | "preparing" | "running" | "waiting_approval" | "cancelling")
                {
                    return Err("活动运行不能丢弃工作树，请先取消并等待结束".to_owned());
                }
                if let Some(seq) = run.task_enqueue_seq {
                    if run.task_id.is_some() {
                        // 保留任务状态与结果，仅清理工作树。
                        let _ = seq;
                    }
                }
                let branch = run.run_branch.clone().unwrap_or_default();
                if let Err(error) = worktree::discard_worktree(
                    Path::new(&base_root),
                    &managed,
                    Path::new(&worktree_path),
                    &branch,
                    &run.id,
                ) {
                    run.cleanup_state = "failed".to_owned();
                    let _ = self.save_run(&run).await;
                    return Err(format!("受管工作树清理失败：{error}"));
                }
                run.cleanup_state = if run.run_kind == "test" { "cleaned" } else { "discarded" }.to_owned();
                run.changes_json = None;
                self.save_run(&run).await?;
                Ok(json!({ "discarded": true, "run_id": run.id }))
            }
            "diff" => {
                let branch = run.run_branch.clone().unwrap_or_default();
                let base_branch = run.base_branch.clone().unwrap_or_default();
                let base_commit = run.base_commit.clone().unwrap_or_default();
                let changes = worktree::diff_worktree(
                    Path::new(&base_root),
                    Path::new(&worktree_path),
                    &base_branch,
                    &base_commit,
                    &branch,
                )?;
                run.changes_json = Some(changes.to_string());
                self.save_run(&run).await?;
                Ok(changes)
            }
            "cleanup_failed" => {
                if run.run_kind != "test" && run.cleanup_state != "failed" {
                    return Err("该运行没有待重试的清理记录".to_owned());
                }
                if let Some(seq) = run.task_enqueue_seq {
                    if run.task_id.is_some() {
                        // 保留任务状态与结果，仅清理工作树。
                        let _ = seq;
                    }
                }
                let branch = if run.run_kind == "test" {
                    String::new()
                } else {
                    run.run_branch.clone().unwrap_or_default()
                };
                match worktree::discard_worktree(
                    Path::new(&base_root),
                    &managed,
                    Path::new(&worktree_path),
                    &branch,
                    &run.id,
                ) {
                    Ok(()) => {
                        run.cleanup_state = if run.run_kind == "test" {
                            "cleaned".to_owned()
                        } else {
                            "discarded".to_owned()
                        };
                        run.changes_json = None;
                        self.save_run(&run).await?;
                        Ok(json!({ "cleaned": true, "run_id": run.id }))
                    }
                    Err(error) => {
                        run.cleanup_state = "failed".to_owned();
                        let _ = self.save_run(&run).await;
                        Err(format!("受管工作树清理失败：{error}"))
                    }
                }
            }
            other => Err(format!("未知的工作树操作：{other}")),
        }
    }

    fn cleanup_run_artifacts(&self, run_id: &str) -> Result<(), String> {
        if run_id.is_empty()
            || !run_id
                .chars()
                .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
        {
            return Err("运行标识非法，无法清理受管产物".to_owned());
        }
        let root = self.data_dir.join("workflow-artifacts");
        if !root.is_dir() {
            return Ok(());
        }
        let dir = root.join(run_id);
        if !dir.exists() {
            return Ok(());
        }
        let canonical_root = root
            .canonicalize()
            .map_err(|error| format!("受管产物根目录不可访问：{error}"))?;
        let canonical_dir = dir
            .canonicalize()
            .map_err(|error| format!("受管产物目录不可访问：{error}"))?;
        if !canonical_dir.starts_with(&canonical_root) {
            return Err("产物目录越出受管根目录".to_owned());
        }
        std::fs::remove_dir_all(&canonical_dir)
            .map_err(|error| format!("清理受管产物失败：{error}"))
    }

    /// 删除单次运行：仅允许终态；先清理受管工作树与产物，再移除运行关联数据，
    /// 保留看板任务与原结果文字，失败时保留运行记录可重试。
    pub async fn delete_run(&self, run_id: &str) -> Result<Value, String> {
        let run = self
            .reads
            .workflow_run_v2(run_id)
            .await
            .map_err(|error| format!("读取运行失败：{error}"))?
            .ok_or_else(|| "运行不存在".to_owned())?;
        if matches!(
            run.status.as_str(),
            "queued" | "preparing" | "running" | "waiting_approval" | "cancelling"
        ) {
            return Err("活动运行不能删除，请先取消并等待运行结束".to_owned());
        }
        let mut updated = run.clone();
        if let Some(worktree_path) = run.worktree_path.clone() {
            if matches!(run.cleanup_state.as_str(), "active" | "failed") {
                let base_root = run
                    .workspace_root
                    .clone()
                    .ok_or_else(|| "运行缺少基线工作区路径，无法清理工作树".to_owned())?;
                let branch = if run.run_kind == "test" {
                    ""
                } else {
                    run.run_branch.as_deref().unwrap_or("")
                };
                match worktree::discard_worktree(
                    Path::new(&base_root),
                    &self.data_dir.join("worktrees"),
                    Path::new(&worktree_path),
                    branch,
                    &run.id,
                ) {
                    Ok(()) => {
                        updated.cleanup_state = if run.run_kind == "test" {
                            "cleaned".to_owned()
                        } else {
                            "discarded".to_owned()
                        };
                        updated.changes_json = None;
                        self.save_run(&updated).await?;
                    }
                    Err(error) => {
                        updated.cleanup_state = "failed".to_owned();
                        let _ = self.save_run(&updated).await;
                        return Err(format!("受管工作树清理未完成：{error}"));
                    }
                }
            }
        }
        if let Err(error) = self.cleanup_run_artifacts(run_id) {
            return Err(format!("受管产物清理未完成：{error}"));
        }
        let outcome = self
            .write
            .execute(StoreCommand::WorkflowV2 {
                command: WorkflowV2Command::DeleteRun {
                    run_id: run_id.to_owned(),
                },
            })
            .await
            .map_err(|error| format!("删除运行记录失败：{error}"))?;
        match outcome {
            StoreOutcome::Applied { affected: 1 } => Ok(json!({
                "deleted": true,
                "workflow_run_id": run_id,
            })),
            _ => Err("运行不存在".to_owned()),
        }
    }

    /// 删除工作流前清理其全部受管产物副本；失败时保留定义允许重试。
    pub async fn cleanup_workflow_artifacts(&self, workflow_id: &str) -> Result<(), String> {
        let runs = self
            .reads
            .workflow_runs_v2(Some(workflow_id), &[], 1000, 0)
            .await
            .map_err(|error| format!("读取工作流运行失败：{error}"))?;
        let root = self.data_dir.join("workflow-artifacts");
        if !root.is_dir() {
            return Ok(());
        }
        let canonical_root = root
            .canonicalize()
            .map_err(|error| format!("受管产物根目录不可访问：{error}"))?;
        let mut failures = Vec::new();
        for run in runs {
            if run.id.is_empty()
                || !run
                    .id
                    .chars()
                    .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
            {
                continue;
            }
            let dir = root.join(&run.id);
            if !dir.exists() {
                continue;
            }
            let canonical_dir = match dir.canonicalize() {
                Ok(path) => path,
                Err(error) => {
                    failures.push(format!("{}：{error}", run.id));
                    continue;
                }
            };
            if !canonical_dir.starts_with(&canonical_root) {
                failures.push(format!("{}：产物目录越出受管根目录", run.id));
                continue;
            }
            if let Err(error) = std::fs::remove_dir_all(&canonical_dir) {
                failures.push(format!("{}：{error}", run.id));
            }
        }
        if failures.is_empty() {
            Ok(())
        } else {
            Err(format!(
                "受管产物清理未完成，请处理后重试：{}",
                failures.join("；")
            ))
        }
    }

    /// 删除工作流前清理其全部受管工作树；失败时保留记录并返回原因。
    pub async fn cleanup_workflow_worktrees(&self, workflow_id: &str) -> Result<(), String> {
        let runs = self
            .reads
            .workflow_runs_v2(Some(workflow_id), &[], 1000, 0)
            .await
            .map_err(|error| format!("读取工作流运行失败：{error}"))?;
        let managed = self.data_dir.join("worktrees");
        let mut failures = Vec::new();
        for run in runs {
            let Some(worktree_path) = run.worktree_path.clone() else {
                continue;
            };
            if !matches!(run.cleanup_state.as_str(), "active" | "failed") {
                continue;
            }
            let Some(base_root) = run.workspace_root.clone() else {
                continue;
            };
            let branch = if run.run_kind == "test" {
                String::new()
            } else {
                run.run_branch.clone().unwrap_or_default()
            };
            match worktree::discard_worktree(
                Path::new(&base_root),
                &managed,
                Path::new(&worktree_path),
                &branch,
                &run.id,
            ) {
                Ok(()) => {
                    let mut updated = run.clone();
                    updated.cleanup_state = if run.run_kind == "test" {
                        "cleaned".to_owned()
                    } else {
                        "discarded".to_owned()
                    };
                    updated.changes_json = None;
                    let _ = self.save_run(&updated).await;
                }
                Err(error) => {
                    let mut updated = run.clone();
                    updated.cleanup_state = "failed".to_owned();
                    let _ = self.save_run(&updated).await;
                    failures.push(format!("{}：{error}", run.id));
                }
            }
        }
        if failures.is_empty() {
            Ok(())
        } else {
            Err(format!(
                "受管工作树清理未完成，请处理后重试：{}",
                failures.join("；")
            ))
        }
    }
}

fn apply_worktree(run: &mut WorkflowRunV2Record, info: &WorktreeInfo) {
    run.base_branch = Some(info.base_branch.clone());
    run.base_commit = Some(info.base_commit.clone());
    run.run_branch = if info.run_branch.is_empty() {
        None
    } else {
        Some(info.run_branch.clone())
    };
    run.worktree_path = Some(info.worktree_path.clone());
    run.cleanup_state = "active".to_owned();
}

fn event_filter_matches(filter: &Value, payload: &Value) -> bool {
    let Some(field) = filter.get("field").and_then(Value::as_str) else {
        return true;
    };
    if field.is_empty() {
        return true;
    }
    let operator = filter
        .get("operator")
        .and_then(Value::as_str)
        .unwrap_or("eq");
    let expected = filter.get("value").and_then(Value::as_str).unwrap_or("");
    let actual = payload
        .get(field)
        .map(|value| match value {
            Value::String(text) => text.clone(),
            other => other.to_string(),
        })
        .unwrap_or_default();
    match operator {
        "contains" => actual.contains(expected),
        "ne" => actual != expected,
        _ => actual == expected,
    }
}

fn cancelled_outcome(run: &WorkflowRunV2Record) -> V2ExecutionOutcome {
    V2ExecutionOutcome {
        status: "cancelled".to_owned(),
        outcome: super::v2_engine::V2RunOutcome::Cancelled,
        error: Some("已取消".to_owned()),
        workflow_id: run.workflow_id.clone(),
        task_id: run.task_id.clone(),
        task_enqueue_seq: run.task_enqueue_seq,
        finished_at: run.finished_at,
    }
}

fn truncate_text(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text.to_owned();
    }
    let mut cut = String::new();
    for ch in text.chars().take(max_chars) {
        cut.push(ch);
    }
    cut.push('…');
    cut
}

/// 确认节点实际依赖的上游 BOT 节点集合（可反向到达该确认节点的 BOT）。
fn upstream_bot_nodes(graph: &V2Graph, approval_node_id: &str) -> Vec<String> {
    let mut reachable: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut queue = std::collections::VecDeque::new();
    queue.push_back(approval_node_id.to_owned());
    while let Some(current) = queue.pop_front() {
        for edge in graph.incoming(&current) {
            if reachable.insert(edge.from_node.clone()) {
                queue.push_back(edge.from_node.clone());
            }
        }
    }
    let mut bots: Vec<String> = reachable
        .into_iter()
        .filter(|node_id| {
            graph
                .node(node_id)
                .is_some_and(|node| node.kind == "bot" && !node.placeholder && node.bot_id.is_some())
        })
        .collect();
    bots.sort();
    bots
}

/// 最近的上游 BOT（按反向广度优先，用于超时打回未指定目标时的默认值）。
fn nearest_upstream_bot(graph: &V2Graph, approval_node_id: &str) -> Option<String> {
    let mut visited = std::collections::HashSet::new();
    let mut queue = std::collections::VecDeque::new();
    queue.push_back(approval_node_id.to_owned());
    visited.insert(approval_node_id.to_owned());
    while let Some(current) = queue.pop_front() {
        for edge in graph.incoming(&current) {
            if !visited.insert(edge.from_node.clone()) {
                continue;
            }
            if let Some(node) = graph.node(&edge.from_node) {
                if node.kind == "bot" && !node.placeholder && node.bot_id.is_some() {
                    return Some(node.id.clone());
                }
            }
            queue.push_back(edge.from_node.clone());
        }
    }
    None
}
