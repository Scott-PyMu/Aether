//! 新版显式工作流图运行引擎（schema_version = 2）。
//!
//! 确定性执行：条件按画布顺序取首个命中分支，汇聚等待全部激活分支成功后放行一次，
//! 有界循环按退出条件/次数上限停止，人工确认持久化待办并暂停/恢复。
//! 每次状态变化持久化节点尝试、检查点与终态；进程中断不自动重放副作用。

use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use aether_control::Clock;
use aether_store::{
    StoreCommand, StoreOutcome, WorkflowApprovalRecord, WorkflowArtifactRecord, WorkflowNodeExecRecord,
    WorkflowRunV2Record, WorkflowV2Command, WriteQueue,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use super::agent::{AgentError, AgentExecutor, AgentRequest};
use super::v2_graph::{
    evaluate_condition_group, parse_graph, V2Edge, V2Graph, V2Node,
};
use super::worktree;

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct Checkpoint {
    #[serde(default)]
    node_status: HashMap<String, String>,
    #[serde(default)]
    node_outputs: HashMap<String, HashMap<String, Value>>,
    #[serde(default)]
    fields: HashMap<String, Value>,
    #[serde(default)]
    waiting_approval: HashMap<String, Value>,
    #[serde(default)]
    skipped_ports: HashMap<String, Vec<String>>,
    #[serde(default)]
    rework_notes: HashMap<String, Vec<String>>,
    #[serde(default)]
    rounds: HashMap<String, i64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum V2RunOutcome {
    Succeeded,
    Failed,
    Rejected,
    Cancelled,
    WaitingApproval,
}

pub struct V2ExecutionOutcome {
    pub status: String,
    pub outcome: V2RunOutcome,
    pub error: Option<String>,
    pub workflow_id: String,
    pub task_id: Option<String>,
    pub task_enqueue_seq: Option<i64>,
    pub finished_at: Option<i64>,
}

enum SliceOutcome {
    Succeeded,
    Waiting,
    Failed(String),
    Cancelled,
}

pub struct WorkflowV2Engine {
    reads: aether_store::ReadPool,
    write: WriteQueue,
    agent: Arc<dyn AgentExecutor>,
    clock: Arc<dyn Clock>,
    data_dir: std::path::PathBuf,
    cancel_flags: Mutex<HashMap<String, Arc<AtomicBool>>>,
}

impl WorkflowV2Engine {
    pub fn new(
        reads: aether_store::ReadPool,
        write: WriteQueue,
        agent: Arc<dyn AgentExecutor>,
        clock: Arc<dyn Clock>,
        data_dir: std::path::PathBuf,
    ) -> Self {
        Self {
            reads,
            write,
            agent,
            clock,
            data_dir,
            cancel_flags: Mutex::new(HashMap::new()),
        }
    }

    pub fn cancel_flag(&self, run_id: &str) -> Arc<AtomicBool> {
        let mut flags = match self.cancel_flags.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        Arc::clone(
            flags
                .entry(run_id.to_owned())
                .or_insert_with(|| Arc::new(AtomicBool::new(false))),
        )
    }

    pub fn mark_cancelled(&self, run_id: &str) {
        self.cancel_flag(run_id).store(true, Ordering::SeqCst);
    }

    fn is_cancel_requested(&self, run: &WorkflowRunV2Record) -> bool {
        run.cancel_requested_at.is_some()
            || self.cancel_flag(&run.id).load(Ordering::SeqCst)
    }

    async fn save_run(&self, run: &WorkflowRunV2Record) -> Result<(), String> {
        self.write
            .execute(StoreCommand::WorkflowV2 {
                command: WorkflowV2Command::SaveRun {
                    run: Box::new(run.clone()),
                },
            })
            .await
            .map_err(|error| format!("保存运行状态失败：{error}"))?;
        Ok(())
    }

    async fn save_node_exec(&self, record: &WorkflowNodeExecRecord) -> Result<(), String> {
        self.write
            .execute(StoreCommand::WorkflowV2 {
                command: WorkflowV2Command::UpsertNodeExec {
                    record: record.clone(),
                },
            })
            .await
            .map_err(|error| format!("保存节点尝试失败：{error}"))?;
        Ok(())
    }

    async fn save_approval(&self, record: &WorkflowApprovalRecord) -> Result<(), String> {
        self.write
            .execute(StoreCommand::WorkflowV2 {
                command: WorkflowV2Command::InsertApproval {
                    record: record.clone(),
                },
            })
            .await
            .map_err(|error| format!("保存人工确认失败：{error}"))?;
        Ok(())
    }

    pub(crate) async fn close_pending_approvals(&self, run_id: &str, note: &str) {
        let Ok(approvals) = self.reads.approvals_v2(run_id).await else {
            return;
        };
        let now = self.clock.now_ms();
        for approval in approvals
            .into_iter()
            .filter(|item| item.status == "pending")
        {
            let _ = self
                .write
                .execute(StoreCommand::WorkflowV2 {
                    command: WorkflowV2Command::ResolveApproval {
                        id: approval.id,
                        expected_version: approval.version,
                        status: "expired".to_owned(),
                        decision: "closed".to_owned(),
                        note: Some(note.to_owned()),
                        rework_target: None,
                        decided_at: now,
                    },
                })
                .await;
        }
    }

    async fn save_artifact(&self, record: &WorkflowArtifactRecord) -> Result<(), String> {
        self.write
            .execute(StoreCommand::WorkflowV2 {
                command: WorkflowV2Command::InsertArtifact {
                    record: record.clone(),
                },
            })
            .await
            .map_err(|error| format!("保存产物登记失败：{error}"))?;
        Ok(())
    }

    /// 执行（或从检查点恢复）一次新版图运行。
    pub async fn execute(&self, run_id: &str) -> Result<V2ExecutionOutcome, String> {
        let mut run = self
            .reads
            .workflow_run_v2(run_id)
            .await
            .map_err(|error| format!("读取运行失败：{error}"))?
            .ok_or_else(|| format!("运行不存在：{run_id}"))?;
        let graph = parse_graph(
            &serde_json::from_str::<Value>(&run.snapshot_json)
                .map_err(|error| format!("运行快照解析失败：{error}"))?,
        )?;
        let mut checkpoint = load_checkpoint(&run);
        if self.is_cancel_requested(&run) || run.status == "cancelling" {
            if run.cancel_requested_at.is_none() {
                run.cancel_requested_at = Some(self.clock.now_ms());
            }
            return self.finish_cancelled(run, &checkpoint).await;
        }
        if run.status == "queued" || run.status == "preparing" {
            run.status = "running".to_owned();
            if run.started_at.is_none() {
                run.started_at = Some(self.clock.now_ms());
            }
            self.save_run(&run).await?;
        } else if run.status == "running" || run.status == "waiting_approval" {
            // 恢复检查点继续执行（等待确认由下方审批恢复逻辑处理）。
        } else {
            return Ok(V2ExecutionOutcome {
                status: run.status.clone(),
                outcome: if run.status == "succeeded" {
                    V2RunOutcome::Succeeded
                } else if run.status == "rejected" {
                    V2RunOutcome::Rejected
                } else {
                    V2RunOutcome::Failed
                },
                error: run.error.clone(),
                workflow_id: run.workflow_id.clone(),
                task_id: run.task_id.clone(),
                task_enqueue_seq: run.task_enqueue_seq,
                finished_at: run.finished_at,
            });
        }

        // 处理等待中的人工确认决定（审批通过后控制层会把运行重新排回队列）。
        if !checkpoint.waiting_approval.is_empty() {
            match self.resume_approval(&run, &graph, &mut checkpoint).await? {
                ApprovalResume::StillWaiting => {
                    run.status = "waiting_approval".to_owned();
                    self.save_run(&run).await?;
                    return Ok(self.waiting_outcome(&run));
                }
                ApprovalResume::Approved => {
                    run.status = "running".to_owned();
                    self.save_run(&run).await?;
                }
                ApprovalResume::Rework {
                    approval_node,
                    target,
                    note,
                } => {
                    if let Err(error) =
                        apply_rework(&graph, &mut checkpoint, &approval_node, &target, &note)
                    {
                        return self.finish_failed(run, &checkpoint, error).await;
                    }
                    persist_checkpoint(&mut run, &checkpoint);
                    run.status = "running".to_owned();
                    self.save_run(&run).await?;
                }
                ApprovalResume::Rejected(note) => {
                    return self.finish_rejected(run, &checkpoint, note).await;
                }
                ApprovalResume::Failed(message) => {
                    return self.finish_failed(run, &checkpoint, message).await;
                }
            }
        }
        run.status = "running".to_owned();
        self.save_run(&run).await?;

        let anchor_session = run.session_id.clone().unwrap_or_default();
        let workflow_name = graph.name.clone();
        let entry_node_id = run
            .entry_node_id
            .clone()
            .or_else(|| graph.trigger_nodes().first().map(|node| node.id.clone()))
            .ok_or_else(|| "工作流缺少入口触发器".to_owned())?;
        let trigger_value = build_trigger_value(&run);
        let nodes = graph.nodes.clone();
        let edges = graph.edges.clone();

        // 触发器：只激活选定入口，其余入口视为未选中。
        if !checkpoint.node_status.contains_key(&entry_node_id) {
            let trigger_node = graph
                .node(&entry_node_id)
                .filter(|node| node.kind == "trigger")
                .ok_or_else(|| "模拟入口不存在或不是触发器".to_owned())?
                .clone();
            let exec_id = ulid::Ulid::new().to_string();
            let now = self.clock.now_ms();
            let record = WorkflowNodeExecRecord {
                id: exec_id.clone(),
                run_id: run.id.clone(),
                node_id: trigger_node.id.clone(),
                execution_key: trigger_node.id.clone(),
                attempt: 1,
                status: "succeeded".to_owned(),
                session_id: None,
                input_json: None,
                output_json: Some(trigger_value.to_string()),
                error: None,
                started_at: Some(now),
                finished_at: Some(now),
                next_attempt_at: None,
            };
            self.save_node_exec(&record).await?;
            checkpoint
                .node_status
                .insert(trigger_node.id.clone(), "succeeded".to_owned());
            checkpoint.node_outputs.insert(
                trigger_node.id.clone(),
                HashMap::from([("out".to_owned(), trigger_value.clone())]),
            );
        }
        for trigger in graph.trigger_nodes() {
            if trigger.id != entry_node_id {
                checkpoint
                    .node_status
                    .entry(trigger.id.clone())
                    .or_insert_with(|| "skipped".to_owned());
            }
        }
        persist_checkpoint(&mut run, &checkpoint);

        let slice = self
            .run_graph_slice(
                &mut run,
                &mut checkpoint,
                &nodes,
                &edges,
                "",
                None,
                &anchor_session,
                &workflow_name,
            )
            .await;

        match slice {
            SliceOutcome::Waiting => {
                run.status = "waiting_approval".to_owned();
                run.result_json = Some(serde_json::to_string(&checkpoint).unwrap_or_default());
                self.save_run(&run).await?;
                Ok(self.waiting_outcome(&run))
            }
            SliceOutcome::Cancelled => self.finish_cancelled(run, &checkpoint).await,
            SliceOutcome::Failed(error) => self.finish_failed(run, &checkpoint, error).await,
            SliceOutcome::Succeeded => {
                // 确保所有 output 节点完成并登记最终交付物。
                let deliverables = self
                    .collect_deliverables(&run, &graph, &checkpoint)
                    .await?;
                let now = self.clock.now_ms();
                run.status = "succeeded".to_owned();
                run.finished_at = Some(now);
                run.error = None;
                let summary = format!("运行成功，交付 {} 项产物", deliverables.len());
                run.result_json = Some(
                    json!({ "deliverables": deliverables, "summary": summary }).to_string(),
                );
                self.finalize_worktree(&mut run, true).await;
                self.save_run(&run).await?;
                self.complete_task(&run, "done", Some(&summary), None).await;
                Ok(V2ExecutionOutcome {
                    status: run.status.clone(),
                    outcome: V2RunOutcome::Succeeded,
                    error: None,
                    workflow_id: run.workflow_id.clone(),
                    task_id: run.task_id.clone(),
                    task_enqueue_seq: run.task_enqueue_seq,
                    finished_at: Some(now),
                })
            }
        }
    }

    fn waiting_outcome(&self, run: &WorkflowRunV2Record) -> V2ExecutionOutcome {
        V2ExecutionOutcome {
            status: "waiting_approval".to_owned(),
            outcome: V2RunOutcome::WaitingApproval,
            error: None,
            workflow_id: run.workflow_id.clone(),
            task_id: run.task_id.clone(),
            task_enqueue_seq: run.task_enqueue_seq,
            finished_at: None,
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn run_graph_slice(
        &self,
        run: &mut WorkflowRunV2Record,
        checkpoint: &mut Checkpoint,
        nodes: &[V2Node],
        edges: &[V2Edge],
        prefix: &str,
        external_input: Option<Value>,
        anchor_session: &str,
        workflow_name: &str,
    ) -> SliceOutcome {
        let field_map = build_field_map(nodes);
        let mut guard = 0usize;
        let limit = 1024usize;
        loop {
            guard += 1;
            if guard > limit {
                return SliceOutcome::Failed("节点调度超过执行预算".to_owned());
            }
            if self.is_cancel_requested(run) {
                return SliceOutcome::Cancelled;
            }
            let mut progressed = false;
            for node in nodes {
                let status = checkpoint
                    .node_status
                    .get(&node.id)
                    .cloned()
                    .unwrap_or_else(|| "pending".to_owned());
                if status == "succeeded" || status == "skipped" {
                    continue;
                }
                if status == "waiting_approval" {
                    continue;
                }
                if node.kind == "trigger" {
                    if !checkpoint.node_status.contains_key(&node.id) {
                        checkpoint
                            .node_status
                            .insert(node.id.clone(), "skipped".to_owned());
                        progressed = true;
                    }
                    continue;
                }
                let incoming: Vec<&V2Edge> =
                    edges.iter().filter(|edge| edge.to_node == node.id).collect();
                let all_resolved = incoming.iter().all(|edge| {
                    checkpoint
                        .node_status
                        .get(&edge.from_node)
                        .is_some_and(|state| state == "succeeded" || state == "skipped")
                });
                if !all_resolved {
                    continue;
                }
                let mut input_map = Map::new();
                let mut has_selected = incoming.is_empty();
                for edge in &incoming {
                    let delivered = checkpoint
                        .node_outputs
                        .get(&edge.from_node)
                        .and_then(|ports| ports.get(&edge.from_port))
                        .cloned();
                    if let Some(value) = delivered {
                        has_selected = true;
                        let key = edge
                            .alias
                            .clone()
                            .unwrap_or_else(|| edge.artifact.clone());
                        input_map.insert(key, value);
                    }
                }
                if !has_selected || input_map.is_empty() && !incoming.is_empty() {
                    checkpoint
                        .node_status
                        .insert(node.id.clone(), "skipped".to_owned());
                    progressed = true;
                    continue;
                }
                let input_value = if !input_map.is_empty() {
                    Value::Object(input_map.clone())
                } else {
                    external_input.clone().unwrap_or(Value::Null)
                };
                if self.is_cancel_requested(run) {
                    return SliceOutcome::Cancelled;
                }
                match node.kind.as_str() {
                    "bot" => {
                        match self
                            .execute_bot_node(
                                run,
                                checkpoint,
                                node,
                                input_value.clone(),
                                prefix,
                                anchor_session,
                                workflow_name,
                            )
                            .await
                        {
                            Ok(output) => {
                                checkpoint
                                    .node_outputs
                                    .entry(node.id.clone())
                                    .or_default()
                                    .insert("out".to_owned(), output);
                                checkpoint
                                    .node_status
                                    .insert(node.id.clone(), "succeeded".to_owned());
                            }
                            Err(ExecError::Cancelled) => return SliceOutcome::Cancelled,
                            Err(ExecError::Failed(message)) => return SliceOutcome::Failed(message),
                        }
                    }
                    "condition" => {
                        let chosen = match self.select_condition_port(node, checkpoint, &field_map, prefix) {
                            Ok(port) => port,
                            Err(message) => return SliceOutcome::Failed(message),
                        };
                        let execution_key = node_exec_key(prefix, checkpoint, &node.id);
                        let now = self.clock.now_ms();
                        let exec_id = ulid::Ulid::new().to_string();
                        let _ = self
                            .save_node_exec(&WorkflowNodeExecRecord {
                                id: exec_id,
                                run_id: run.id.clone(),
                                node_id: node.id.clone(),
                                execution_key,
                                attempt: 1,
                                status: "succeeded".to_owned(),
                                session_id: None,
                                input_json: Some(input_value.to_string()),
                                output_json: Some(
                                    json!({ "selected_port": chosen, "input": input_value }).to_string(),
                                ),
                                error: None,
                                started_at: Some(now),
                                finished_at: Some(now),
                                next_attempt_at: None,
                            })
                            .await;
                        checkpoint
                            .node_outputs
                            .entry(node.id.clone())
                            .or_default()
                            .insert(chosen, input_value);
                        checkpoint
                            .node_status
                            .insert(node.id.clone(), "succeeded".to_owned());
                    }
                    "join" => {
                        if node.mode.as_deref().is_some_and(|mode| mode != "all") || node.quorum.is_some() {
                            return SliceOutcome::Failed(
                                "汇聚节点包含不受支持的提前放行配置".to_owned(),
                            );
                        }
                        let execution_key = node_exec_key(prefix, checkpoint, &node.id);
                        let now = self.clock.now_ms();
                        let exec_id = ulid::Ulid::new().to_string();
                        let _ = self
                            .save_node_exec(&WorkflowNodeExecRecord {
                                id: exec_id,
                                run_id: run.id.clone(),
                                node_id: node.id.clone(),
                                execution_key,
                                attempt: 1,
                                status: "succeeded".to_owned(),
                                session_id: None,
                                input_json: Some(input_value.to_string()),
                                output_json: Some(input_value.to_string()),
                                error: None,
                                started_at: Some(now),
                                finished_at: Some(now),
                                next_attempt_at: None,
                            })
                            .await;
                        checkpoint
                            .node_outputs
                            .entry(node.id.clone())
                            .or_default()
                            .insert("out".to_owned(), input_value);
                        checkpoint
                            .node_status
                            .insert(node.id.clone(), "succeeded".to_owned());
                    }
                    "approval" => {
                        if !prefix.is_empty() {
                            return SliceOutcome::Failed(
                                "循环体内暂不支持人工确认节点".to_owned(),
                            );
                        }
                        let execution_key = node_exec_key(prefix, checkpoint, &node.id);
                        let now = self.clock.now_ms();
                        let exec_id = ulid::Ulid::new().to_string();
                        let record = WorkflowApprovalRecord {
                            id: exec_id.clone(),
                            run_id: run.id.clone(),
                            node_id: node.id.clone(),
                            execution_key: execution_key.clone(),
                            status: "pending".to_owned(),
                            version: 1,
                            requested_at: now,
                            decided_at: None,
                            decision: None,
                            note: None,
                            rework_target: None,
                        };
                        if let Err(error) = self.save_approval(&record).await {
                            return SliceOutcome::Failed(error);
                        }
                        let _ = self
                            .save_node_exec(&WorkflowNodeExecRecord {
                                id: exec_id,
                                run_id: run.id.clone(),
                                node_id: node.id.clone(),
                                execution_key: execution_key.clone(),
                                attempt: 1,
                                status: "waiting_approval".to_owned(),
                                session_id: None,
                                input_json: Some(input_value.to_string()),
                                output_json: None,
                                error: None,
                                started_at: Some(now),
                                finished_at: None,
                                next_attempt_at: None,
                            })
                            .await;
                        checkpoint
                            .waiting_approval
                            .insert(node.id.clone(), input_value);
                        checkpoint
                            .node_status
                            .insert(node.id.clone(), "waiting_approval".to_owned());
                        return SliceOutcome::Waiting;
                    }
                    "loop" => {
                        match self
                            .execute_loop_node(
                                run,
                                checkpoint,
                                node,
                                input_value.clone(),
                                anchor_session,
                                workflow_name,
                            )
                            .await
                        {
                            Ok(output) => {
                                checkpoint
                                    .node_outputs
                                    .entry(node.id.clone())
                                    .or_default()
                                    .insert("out".to_owned(), output);
                                checkpoint
                                    .node_status
                                    .insert(node.id.clone(), "succeeded".to_owned());
                            }
                            Err(SliceOutcome::Waiting) => return SliceOutcome::Waiting,
                            Err(SliceOutcome::Cancelled) => return SliceOutcome::Cancelled,
                            Err(SliceOutcome::Failed(message)) => return SliceOutcome::Failed(message),
                            Err(SliceOutcome::Succeeded) => {}
                        }
                    }
                    "output" => {
                        let execution_key = node_exec_key(prefix, checkpoint, &node.id);
                        let now = self.clock.now_ms();
                        let exec_id = ulid::Ulid::new().to_string();
                        let _ = self
                            .save_node_exec(&WorkflowNodeExecRecord {
                                id: exec_id.clone(),
                                run_id: run.id.clone(),
                                node_id: node.id.clone(),
                                execution_key,
                                attempt: 1,
                                status: "succeeded".to_owned(),
                                session_id: None,
                                input_json: Some(input_value.to_string()),
                                output_json: Some(input_value.to_string()),
                                error: None,
                                started_at: Some(now),
                                finished_at: Some(now),
                                next_attempt_at: None,
                            })
                            .await;
                        checkpoint
                            .node_outputs
                            .entry(node.id.clone())
                            .or_default()
                            .insert("out".to_owned(), input_value);
                        checkpoint
                            .node_status
                            .insert(node.id.clone(), "succeeded".to_owned());
                    }
                    other => {
                        return SliceOutcome::Failed(format!("暂不支持的节点类型：{other}"));
                    }
                }
                progressed = true;
                persist_checkpoint(run, checkpoint);
                if let Err(error) = self.save_run(run).await {
                    return SliceOutcome::Failed(error);
                }
            }
            if !progressed {
                break;
            }
        }
        let pending: Vec<&V2Node> = nodes
            .iter()
            .filter(|node| {
                let state = checkpoint
                    .node_status
                    .get(&node.id)
                    .map(String::as_str)
                    .unwrap_or("pending");
                state == "pending"
            })
            .collect();
        if pending.is_empty() {
            SliceOutcome::Succeeded
        } else {
            // 剩余 pending 说明存在未激活或不可达节点；只要有输出节点成功即视为流程完成。
            let any_output = nodes
                .iter()
                .any(|node| {
                    node.kind == "output"
                        && checkpoint
                            .node_status
                            .get(&node.id)
                            .is_some_and(|state| state == "succeeded")
                });
            if any_output {
                SliceOutcome::Succeeded
            } else {
                let names: Vec<String> = pending
                    .iter()
                    .map(|node| node.title.clone().if_empty_then(&node.id))
                    .collect();
                SliceOutcome::Failed(format!("流程无法继续，以下节点未就绪：{}", names.join("、")))
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn execute_bot_node(
        &self,
        run: &mut WorkflowRunV2Record,
        checkpoint: &mut Checkpoint,
        node: &V2Node,
        input: Value,
        prefix: &str,
        anchor_session: &str,
        workflow_name: &str,
    ) -> Result<Value, ExecError> {
        if node.placeholder || node.bot_id.is_none() {
            return Err(ExecError::Failed(format!(
                "「{}」尚未绑定 BOT",
                node.title
            )));
        }
        let bot_id = node.bot_id.clone().unwrap_or_default();
        let max_retries = node.retry.max_retries.clamp(0, 10) as u32;
        let interval = node.retry.interval_ms.max(10) as u64;
        let timeout_ms = node.overrides.timeout_ms.unwrap_or(1_800_000).max(1_000);
        let model_override = node.overrides.model.trim();
        let mut node_target = None;
        if let Ok(id) = aether_core::BotId::new(bot_id.clone()) {
            match self.reads.bot(&id).await {
                Ok(Some(bot)) => {
                    node_target = Some(
                        super::session_target::resolve_target_for_bot(
                            &self.reads,
                            &bot,
                            Some(model_override),
                        )
                        .await
                        .map_err(ExecError::Failed)?,
                    );
                }
                Ok(None) => {}
                Err(error) => {
                    return Err(ExecError::Failed(format!("读取 BOT 失败：{error}")));
                }
            }
        }
        let model = match &node_target {
            Some(target) => target.model.clone(),
            None => {
                if model_override.is_empty() {
                    None
                } else {
                    Some(model_override.to_owned())
                }
            }
        };
        let mut prompt = if node.overrides.prompt.trim().is_empty() {
            node.title.clone()
        } else {
            node.overrides.prompt.clone()
        };
        if !node.fields.is_empty() {
            let list: Vec<String> = node
                .fields
                .iter()
                .map(|field| format!("{}({})", field.name, field.field_type))
                .collect();
            prompt.push_str(&format!(
                "\n\n[output_fields]\n请返回 JSON 对象，至少包含以下字段：{}",
                list.join("、")
            ));
        }
        let declared_files: Vec<&str> = node
            .files
            .iter()
            .map(|value| value.trim())
            .filter(|value| !value.is_empty())
            .collect();
        if !declared_files.is_empty() {
            prompt.push_str(&format!(
                "\n\n[output_files]\n请在工作区生成以下文件（相对路径）：{}",
                declared_files.join("、")
            ));
        }
        if let Some(notes) = checkpoint.rework_notes.get(&node.id) {
            for note in notes {
                if !note.trim().is_empty() {
                    prompt.push_str(&format!("\n\n[rework_feedback]\n{}", note.trim()));
                }
            }
        }
        let execution_key = node_exec_key(prefix, checkpoint, &node.id);
        let cancel = self.cancel_flag(&run.id);
        for attempt in 1..=u64::from(max_retries) + 1 {
            if self.is_cancel_requested(run) {
                return Err(ExecError::Cancelled);
            }
            let now = self.clock.now_ms();
            let exec_id = ulid::Ulid::new().to_string();
            let running = WorkflowNodeExecRecord {
                id: exec_id.clone(),
                run_id: run.id.clone(),
                node_id: node.id.clone(),
                execution_key: execution_key.clone(),
                attempt: i64::try_from(attempt).unwrap_or(1),
                status: "running".to_owned(),
                session_id: None,
                input_json: Some(input.to_string()),
                output_json: None,
                error: None,
                started_at: Some(now),
                finished_at: None,
                next_attempt_at: None,
            };
            self.save_node_exec(&running).await.map_err(ExecError::Failed)?;
            let request = AgentRequest {
                workflow_run_id: run.id.clone(),
                workflow_id: run.workflow_id.clone(),
                workflow_name: workflow_name.to_owned(),
                session_id: anchor_session.to_owned(),
                node_id: node.id.clone(),
                node_run_id: exec_id.clone(),
                attempt: u32::try_from(attempt).unwrap_or(1),
                bot_id: Some(bot_id.clone()),
                prompt: prompt.clone(),
                context_refs: Vec::new(),
                runtime_id: node_target
                    .as_ref()
                    .map(|target| target.runtime_id.clone()),
                provider_id: node_target
                    .as_ref()
                    .and_then(|target| target.provider_id.clone()),
                model: model.clone(),
                permission_mode: None,
                timeout_ms,
                priority: 0,
                input: input.clone(),
                cancel: Arc::clone(&cancel),
            };
            match self.agent.execute(request).await {
                Ok(outcome) => match extract_fields(node, &outcome.output) {
                    Ok((mut artifact, fields)) => {
                        if let Err(message) = self
                            .publish_node_files(run, node, &exec_id, &mut artifact)
                            .await
                        {
                            let failed = WorkflowNodeExecRecord {
                                status: "failed".to_owned(),
                                error: Some(message.clone()),
                                finished_at: Some(self.clock.now_ms()),
                                ..running
                            };
                            self.save_node_exec(&failed).await.map_err(ExecError::Failed)?;
                            return Err(ExecError::Failed(message));
                        }
                        for (field_id, value) in fields {
                            checkpoint
                                .fields
                                .insert(format!("{}::{}", node.id, field_id), value);
                        }
                        let finished = WorkflowNodeExecRecord {
                            status: "succeeded".to_owned(),
                            session_id: outcome.session_id.clone(),
                            output_json: Some(artifact.to_string()),
                            finished_at: Some(self.clock.now_ms()),
                            ..running
                        };
                        self.save_node_exec(&finished).await.map_err(ExecError::Failed)?;
                        return Ok(artifact);
                    }
                    Err(message) => {
                        let failed = WorkflowNodeExecRecord {
                            status: "failed".to_owned(),
                            error: Some(message.clone()),
                            finished_at: Some(self.clock.now_ms()),
                            ..running
                        };
                        self.save_node_exec(&failed).await.map_err(ExecError::Failed)?;
                        return Err(ExecError::Failed(message));
                    }
                },
                Err(error) => {
                    let finished_at = self.clock.now_ms();
                    let cancelled =
                        error.code == "cancelled" || self.is_cancel_requested(run);
                    let retryable = error.retryable && !cancelled && attempt <= u64::from(max_retries);
                    let next_attempt_at = if retryable {
                        Some(finished_at.saturating_add(interval as i64))
                    } else {
                        None
                    };
                    let failed = WorkflowNodeExecRecord {
                        status: if cancelled {
                            "cancelled".to_owned()
                        } else if retryable {
                            "retrying".to_owned()
                        } else {
                            "failed".to_owned()
                        },
                        error: Some(error.message.clone()),
                        finished_at: Some(finished_at),
                        next_attempt_at,
                        ..running
                    };
                    let _ = self.save_node_exec(&failed).await;
                    if cancelled {
                        return Err(ExecError::Cancelled);
                    }
                    if retryable {
                        tokio::time::sleep(Duration::from_millis(interval)).await;
                        continue;
                    }
                    return Err(ExecError::Failed(format_agent_error(node, &error)));
                }
            }
        }
        Err(ExecError::Failed(format!("「{}」执行失败", node.title)))
    }

    fn select_condition_port(
        &self,
        node: &V2Node,
        checkpoint: &Checkpoint,
        field_map: &HashMap<String, (String, String)>,
        _prefix: &str,
    ) -> Result<String, String> {
        for branch in &node.branches {
            if evaluate_condition_group(&branch.condition, &checkpoint.fields, field_map)? {
                return Ok(branch.id.clone());
            }
        }
        Ok("else".to_owned())
    }

    async fn execute_loop_node(
        &self,
        run: &mut WorkflowRunV2Record,
        checkpoint: &mut Checkpoint,
        node: &V2Node,
        input: Value,
        anchor_session: &str,
        workflow_name: &str,
    ) -> Result<Value, SliceOutcome> {
        let Some(body) = &node.body else {
            return Err(SliceOutcome::Failed(format!(
                "循环「{}」缺少循环体",
                node.title
            )));
        };
        let max_iterations = node.max_iterations.unwrap_or(1).clamp(1, 50);
        let field_map = build_field_map(&body.nodes);
        let exit_condition = node.exit_condition.clone().unwrap_or_default();
        let mut last_outputs = Value::Null;
        let mut final_round = 0i64;
        let mut exit_reason = "limit".to_owned();
        for round in 1..=max_iterations {
            if self.is_cancel_requested(run) {
                return Err(SliceOutcome::Cancelled);
            }
            let mut local = Checkpoint {
                fields: checkpoint.fields.clone(),
                ..Checkpoint::default()
            };
            let outcome = Box::pin(self.run_graph_slice(
                run,
                &mut local,
                &body.nodes,
                &body.edges,
                &format!("{}/round-{round}/", node.id),
                Some(input.clone()),
                anchor_session,
                workflow_name,
            ))
            .await;
            match outcome {
                SliceOutcome::Succeeded => {}
                SliceOutcome::Waiting => return Err(SliceOutcome::Waiting),
                SliceOutcome::Cancelled => return Err(SliceOutcome::Cancelled),
                SliceOutcome::Failed(message) => return Err(SliceOutcome::Failed(message)),
            }
            for (key, value) in &local.fields {
                checkpoint.fields.insert(key.clone(), value.clone());
            }
            last_outputs = Value::Object(
                local
                    .node_outputs
                    .iter()
                    .map(|(node_id, ports)| {
                        (
                            node_id.clone(),
                            ports.get("out").cloned().unwrap_or(Value::Null),
                        )
                    })
                    .collect(),
            );
            final_round = round;
            let exit = evaluate_condition_group(&exit_condition, &local.fields, &field_map)
                .map_err(SliceOutcome::Failed)?;
            if exit {
                exit_reason = "condition".to_owned();
                break;
            }
            // 局部节点字段在下一轮执行前保留到外层检查点，便于条件退出求值一致。
        }
        Ok(json!({
            "round": final_round,
            "exit_reason": exit_reason,
            "outputs": last_outputs,
        }))
    }

    async fn resume_approval(
        &self,
        run: &WorkflowRunV2Record,
        graph: &V2Graph,
        checkpoint: &mut Checkpoint,
    ) -> Result<ApprovalResume, String> {
        let mut waiting: Vec<String> = checkpoint.waiting_approval.keys().cloned().collect();
        waiting.sort();
        if waiting.is_empty() {
            return Ok(ApprovalResume::Approved);
        }
        let approvals = self
            .reads
            .approvals_v2(&run.id)
            .await
            .map_err(|error| format!("读取人工确认失败：{error}"))?;
        for node_id in &waiting {
            let expected_key = node_exec_key("", checkpoint, node_id);
            let Some(record) = approvals
                .iter()
                .rev()
                .find(|item| &item.node_id == node_id && item.execution_key == expected_key)
                .or_else(|| {
                    approvals
                        .iter()
                        .rev()
                        .find(|item| &item.node_id == node_id)
                })
            else {
                return Ok(ApprovalResume::StillWaiting);
            };
            match record.status.as_str() {
                "approved" => {
                    let value = checkpoint
                        .waiting_approval
                        .remove(node_id)
                        .unwrap_or(Value::Null);
                    checkpoint
                        .node_outputs
                        .entry(node_id.clone())
                        .or_default()
                        .insert("out".to_owned(), value.clone());
                    checkpoint
                        .node_status
                        .insert(node_id.clone(), "succeeded".to_owned());
                    let _ = self
                        .save_node_exec(&WorkflowNodeExecRecord {
                            id: record.id.clone(),
                            run_id: run.id.clone(),
                            node_id: node_id.clone(),
                            execution_key: record.execution_key.clone(),
                            attempt: 1,
                            status: "succeeded".to_owned(),
                            session_id: None,
                            input_json: Some(value.to_string()),
                            output_json: Some(value.to_string()),
                            error: None,
                            started_at: Some(record.requested_at),
                            finished_at: Some(self.clock.now_ms()),
                            next_attempt_at: None,
                        })
                        .await;
                }
                "reworked" => {
                    let Some(node) = graph.node(node_id) else {
                        return Ok(ApprovalResume::Failed(
                            "人工确认节点已不在运行快照中".to_owned(),
                        ));
                    };
                    let target = record
                        .rework_target
                        .clone()
                        .or_else(|| engine_nearest_upstream_bot(graph, node_id))
                        .ok_or_else(|| "被打回的人工确认节点找不到可重做的上游 BOT".to_owned())?;
                    if !engine_upstream_bots(graph, node_id).contains(&target) {
                        return Ok(ApprovalResume::Failed(
                            "打回目标不是该确认节点的上游 BOT".to_owned(),
                        ));
                    }
                    let used = approvals
                        .iter()
                        .filter(|item| item.node_id == *node_id && item.status == "reworked")
                        .count() as i64;
                    let max_rework = node.max_rework.unwrap_or(2).max(1);
                    if used > max_rework {
                        return Ok(ApprovalResume::Failed(format!(
                            "已达打回上限（{max_rework} 次），无法继续打回"
                        )));
                    }
                    let note = record
                        .note
                        .clone()
                        .filter(|text| !text.trim().is_empty())
                        .unwrap_or_else(|| "请根据人工确认意见修改后重新提交".to_owned());
                    return Ok(ApprovalResume::Rework {
                        approval_node: node_id.clone(),
                        target,
                        note,
                    });
                }
                "rejected" => {
                    return Ok(ApprovalResume::Rejected(
                        record
                            .note
                            .clone()
                            .unwrap_or_else(|| "人工确认已否决".to_owned()),
                    ));
                }
                "expired" => {
                    let Some(node) = graph.node(node_id) else {
                        return Ok(ApprovalResume::Failed(
                            "人工确认节点已不在运行快照中".to_owned(),
                        ));
                    };
                    let action = node.timeout_action.as_deref().unwrap_or("terminate");
                    let note = record
                        .note
                        .clone()
                        .filter(|text| !text.trim().is_empty())
                        .unwrap_or_else(|| match action {
                            "fail" => "人工确认超时，按失败处理".to_owned(),
                            "rework" => "人工确认超时，按预设意见打回".to_owned(),
                            _ => "人工确认超时，已终止运行".to_owned(),
                        });
                    match action {
                        "fail" => return Ok(ApprovalResume::Failed(note)),
                        "rework" => {
                            let used = approvals
                                .iter()
                                .filter(|item| item.node_id == *node_id && item.status == "reworked")
                                .count() as i64;
                            let max_rework = node.max_rework.unwrap_or(2).max(1);
                            if used >= max_rework {
                                return Ok(ApprovalResume::Failed(
                                    "打回次数已达上限，人工确认超时按失败处理".to_owned(),
                                ));
                            }
                            let target = record
                                .rework_target
                                .clone()
                                .or_else(|| node.timeout_target_node_id.clone())
                                .or_else(|| engine_nearest_upstream_bot(graph, node_id));
                            let Some(target) = target else {
                                return Ok(ApprovalResume::Failed(
                                    "打回次数已达上限，人工确认超时按失败处理".to_owned(),
                                ));
                            };
                            if !engine_upstream_bots(graph, node_id).contains(&target) {
                                return Ok(ApprovalResume::Failed(
                                    "超时打回目标不是该确认节点的上游 BOT".to_owned(),
                                ));
                            }
                            return Ok(ApprovalResume::Rework {
                                approval_node: node_id.clone(),
                                target,
                                note,
                            });
                        }
                        _ => return Ok(ApprovalResume::Rejected(note)),
                    }
                }
                _ => return Ok(ApprovalResume::StillWaiting),
            }
        }
        Ok(ApprovalResume::Approved)
    }

    async fn publish_node_files(
        &self,
        run: &WorkflowRunV2Record,
        node: &V2Node,
        exec_id: &str,
        artifact: &mut Value,
    ) -> Result<(), String> {
        let declared: Vec<String> = node
            .files
            .iter()
            .map(|value| value.trim().to_owned())
            .filter(|value| !value.is_empty())
            .collect();
        if declared.is_empty() {
            return Ok(());
        }
        let workspace_id_text = run
            .workspace_id
            .as_deref()
            .filter(|value| !value.is_empty())
            .ok_or_else(|| "运行未绑定有效工作区，无法发布文件产物".to_owned())?;
        let workspace_id = aether_core::WorkspaceId::new(workspace_id_text.to_owned())
            .map_err(|error| format!("运行工作区 id 非法：{error}"))?;
        let workspace = self
            .reads
            .workspace(&workspace_id)
            .await
            .map_err(|error| format!("读取运行工作区失败：{error}"))?
            .ok_or_else(|| "运行工作区不存在，无法发布文件产物".to_owned())?;
        let root = PathBuf::from(&workspace.root_path);
        let root_canonical = root
            .canonicalize()
            .map_err(|error| format!("运行工作区不可访问：{error}"))?;

        struct PendingFile {
            id: String,
            name: String,
            kind: String,
            relative_path: String,
            source: PathBuf,
            destination: PathBuf,
            size: u64,
            is_directory: bool,
        }

        fn copy_artifact_tree(source: &Path, destination: &Path, total: &mut u64) -> Result<(), String> {
            let metadata = std::fs::symlink_metadata(source)
                .map_err(|error| format!("读取产物失败：{error}"))?;
            if metadata.file_type().is_symlink() {
                return Err("文件产物目录内不支持符号链接".to_owned());
            }
            if metadata.is_dir() {
                std::fs::create_dir_all(destination)
                    .map_err(|error| format!("创建产物目录失败：{error}"))?;
                for entry in std::fs::read_dir(source)
                    .map_err(|error| format!("读取产物目录失败：{error}"))?
                {
                    let entry = entry.map_err(|error| format!("读取产物目录项失败：{error}"))?;
                    copy_artifact_tree(
                        &entry.path(),
                        &destination.join(entry.file_name()),
                        total,
                    )?;
                }
            } else if metadata.is_file() {
                if let Some(parent) = destination.parent() {
                    std::fs::create_dir_all(parent)
                        .map_err(|error| format!("创建产物目录失败：{error}"))?;
                }
                std::fs::copy(source, destination)
                    .map_err(|error| format!("复制文件产物失败：{error}"))?;
                *total = total.saturating_add(metadata.len());
            }
            Ok(())
        }

        fn directory_preview(root: &Path) -> Option<String> {
            let mut lines = Vec::new();
            let mut stack = vec![(root.to_path_buf(), String::new())];
            while let Some((dir, prefix)) = stack.pop() {
                if lines.len() >= 200 {
                    lines.push("…（目录内容较多，仅展示前 200 项）".to_owned());
                    break;
                }
                let Ok(entries) = std::fs::read_dir(&dir) else {
                    continue;
                };
                for entry in entries.flatten() {
                    let name = entry.file_name().to_string_lossy().into_owned();
                    let relative = if prefix.is_empty() {
                        name
                    } else {
                        format!("{prefix}/{name}")
                    };
                    let is_dir = entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false);
                    lines.push(if is_dir {
                        format!("{relative}/")
                    } else {
                        relative.clone()
                    });
                    if is_dir && lines.len() < 200 {
                        stack.push((entry.path(), relative));
                    }
                }
            }
            Some(lines.join("\n"))
        }

        let mut pending = Vec::new();
        let mut seen = HashSet::new();
        for declaration in declared {
            if !seen.insert(declaration.clone()) {
                continue;
            }
            let normalized = super::artifact::validate_artifact_path(&declaration)
                .map_err(|reason| format!("文件产物「{declaration}」路径非法：{reason}"))?;
            let resolved_relative =
                normalized.replace(super::artifact::RUN_ID_PLACEHOLDER, &run.id);
            let source = root_canonical.join(&resolved_relative);
            let canonical = source.canonicalize().map_err(|error| {
                format!(
                    "「{}」没有交付文件产物「{declaration}」：{error}",
                    node.title
                )
            })?;
            if !canonical.starts_with(&root_canonical) {
                return Err(format!("文件产物「{declaration}」越出运行工作区"));
            }
            let metadata = std::fs::metadata(&canonical)
                .map_err(|error| format!("文件产物「{declaration}」不可访问：{error}"))?;
            if !metadata.is_file() && !metadata.is_dir() {
                return Err(format!(
                    "文件产物「{declaration}」必须是文件或目录"
                ));
            }
            let is_directory = metadata.is_dir();
            let id = ulid::Ulid::new().to_string();
            let basename = resolved_relative
                .rsplit('/')
                .next()
                .filter(|value| !value.is_empty())
                .unwrap_or("artifact");
            let relative_path = format!(
                "workflow-artifacts/{}/{}/{}-{}",
                run.id, node.id, id, basename
            );
            let destination = self.data_dir.join(&relative_path);
            let size = if is_directory {
                let mut total = 0u64;
                fn sum_tree(path: &Path, total: &mut u64) -> Result<(), String> {
                    let meta = std::fs::symlink_metadata(path)
                        .map_err(|error| format!("读取目录产物失败：{error}"))?;
                    if meta.file_type().is_symlink() {
                        return Err("文件产物目录内不支持符号链接".to_owned());
                    }
                    if meta.is_dir() {
                        for entry in std::fs::read_dir(path)
                            .map_err(|error| format!("读取目录产物失败：{error}"))?
                        {
                            sum_tree(&entry.map_err(|error| format!("读取目录项失败：{error}"))?.path(), total)?;
                        }
                    } else if meta.is_file() {
                        *total = total.saturating_add(meta.len());
                    }
                    Ok(())
                }
                sum_tree(&canonical, &mut total)?;
                total
            } else {
                metadata.len()
            };
            pending.push(PendingFile {
                id,
                name: declaration,
                kind: if is_directory {
                    "directory".to_owned()
                } else {
                    guess_artifact_kind(&normalized).to_owned()
                },
                relative_path,
                source: canonical,
                destination,
                size,
                is_directory,
            });
        }

        let mut files = Vec::new();
        let now = self.clock.now_ms();
        for item in pending {
            if item.is_directory {
                if let Some(parent) = item.destination.parent() {
                    std::fs::create_dir_all(parent)
                        .map_err(|error| format!("创建产物目录失败：{error}"))?;
                }
                let mut copied = 0u64;
                copy_artifact_tree(&item.source, &item.destination, &mut copied).map_err(
                    |error| format!("复制目录产物「{}」失败：{error}", item.name),
                )?;
            } else {
                if let Some(parent) = item.destination.parent() {
                    std::fs::create_dir_all(parent)
                        .map_err(|error| format!("创建产物目录失败：{error}"))?;
                }
                std::fs::copy(&item.source, &item.destination).map_err(|error| {
                    format!("复制文件产物「{}」失败：{error}", item.name)
                })?;
            }
            let size = i64::try_from(item.size)
                .map_err(|_| "文件产物大小超出可登记范围".to_owned())?;
            let mut meta = Map::new();
            meta.insert("source".to_owned(), Value::String("workspace_file".to_owned()));
            meta.insert("original_path".to_owned(), Value::String(item.name.clone()));
            if item.is_directory {
                meta.insert("is_directory".to_owned(), Value::Bool(true));
            }
            if let Some(preview) = if item.is_directory {
                directory_preview(&item.destination)
            } else {
                build_file_preview(&item.destination, &item.kind, item.size)
            } {
                meta.insert("preview".to_owned(), Value::String(preview));
            }
            let record = WorkflowArtifactRecord {
                id: item.id.clone(),
                run_id: run.id.clone(),
                node_exec_id: Some(exec_id.to_owned()),
                name: item.name.clone(),
                kind: item.kind.clone(),
                relative_path: Some(item.relative_path.clone()),
                size_bytes: Some(size),
                is_final: false,
                meta_json: Some(Value::Object(meta).to_string()),
                created_at: now,
            };
            self.save_artifact(&record).await?;
            files.push(json!({
                "id": item.id,
                "name": item.name,
                "kind": item.kind,
                "relative_path": item.relative_path,
                "size_bytes": size,
            }));
        }
        if let Some(object) = artifact.as_object_mut() {
            object.insert("files".to_owned(), Value::Array(files));
        }
        Ok(())
    }

    async fn collect_deliverables(
        &self,
        run: &WorkflowRunV2Record,
        graph: &V2Graph,
        checkpoint: &Checkpoint,
    ) -> Result<Vec<Value>, String> {
        let existing_artifacts: HashMap<String, WorkflowArtifactRecord> = self
            .reads
            .artifacts_v2(&run.id)
            .await
            .map_err(|error| format!("读取产物失败：{error}"))?
            .into_iter()
            .map(|item| (item.id.clone(), item))
            .collect();
        let mut deliverables = Vec::new();
        for node in graph.nodes.iter().filter(|node| node.kind == "output") {
            if checkpoint
                .node_status
                .get(&node.id)
                .is_none_or(|state| state != "succeeded")
            {
                continue;
            }
            let incoming: Vec<&V2Edge> = graph.incoming(&node.id);
            let selections: Vec<(String, Option<String>)> = if node.deliverables.is_empty() {
                incoming
                    .iter()
                    .map(|edge| (edge.artifact.clone(), Some(edge.id.clone())))
                    .collect()
            } else {
                node.deliverables
                    .iter()
                    .map(|item| (item.name.clone(), Some(item.edge_id.clone())))
                    .collect()
            };
            for (name, edge_id) in selections {
                let value = edge_id
                    .as_deref()
                    .and_then(|id| incoming.iter().find(|edge| edge.id == id))
                    .and_then(|edge| {
                        checkpoint
                            .node_outputs
                            .get(&edge.from_node)
                            .and_then(|ports| ports.get(&edge.from_port))
                            .cloned()
                    })
                    .unwrap_or_else(|| {
                        checkpoint
                            .node_outputs
                            .get(&node.id)
                            .and_then(|ports| ports.get("out"))
                            .cloned()
                            .unwrap_or(Value::Null)
                    });
                let file_refs = value
                    .get("files")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                if !file_refs.is_empty() {
                    for file_ref in &file_refs {
                        let Some(id) = file_ref.get("id").and_then(Value::as_str) else {
                            continue;
                        };
                        let Some(stored) = existing_artifacts.get(id) else {
                            continue;
                        };
                        let original_name = file_ref
                            .get("name")
                            .and_then(Value::as_str)
                            .unwrap_or(&stored.name);
                        let display_name = if file_refs.len() == 1 && !name.trim().is_empty() {
                            name.clone()
                        } else if file_refs.len() == 1 {
                            stored.name.clone()
                        } else {
                            format!("{} · {}", name, original_name)
                        };
                        let mut record = stored.clone();
                        record.name = display_name;
                        record.is_final = true;
                        self.save_artifact(&record).await?;
                        deliverables.push(json!({
                            "id": record.id,
                            "name": record.name,
                            "kind": record.kind,
                            "final": true,
                        }));
                    }
                    continue;
                }
                let kind = guess_artifact_kind(&name);
                let record = WorkflowArtifactRecord {
                    id: ulid::Ulid::new().to_string(),
                    run_id: run.id.clone(),
                    node_exec_id: None,
                    name: name.clone(),
                    kind: kind.to_owned(),
                    relative_path: None,
                    size_bytes: None,
                    is_final: true,
                    meta_json: Some(value.to_string()),
                    created_at: self.clock.now_ms(),
                };
                self.save_artifact(&record).await?;
                deliverables.push(json!({
                    "id": record.id,
                    "name": name,
                    "kind": kind,
                    "final": true,
                }));
            }
        }
        Ok(deliverables)
    }

    async fn finalize_worktree(&self, run: &mut WorkflowRunV2Record, success: bool) {
        let Some(worktree_path) = run.worktree_path.clone() else {
            return;
        };
        let Some(base_root) = run.workspace_root.clone() else {
            return;
        };
        let managed = self.data_dir.join("worktrees");
        if run.run_kind == "test" {
            match worktree::discard_worktree(
                Path::new(&base_root),
                &managed,
                Path::new(&worktree_path),
                "",
                &run.id,
            ) {
                Ok(()) => {
                    run.cleanup_state = "cleaned".to_owned();
                    run.changes_json = None;
                }
                Err(_) => {
                    run.cleanup_state = "failed".to_owned();
                }
            }
        } else if success || run.status == "failed" || run.status == "cancelled" {
            let base_branch = run.base_branch.clone().unwrap_or_default();
            let base_commit = run.base_commit.clone().unwrap_or_default();
            let run_branch = run.run_branch.clone().unwrap_or_default();
            if let Ok(changes) = worktree::diff_worktree(
                Path::new(&base_root),
                Path::new(&worktree_path),
                &base_branch,
                &base_commit,
                &run_branch,
            ) {
                run.changes_json = Some(changes.to_string());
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

    async fn finish_failed(
        &self,
        mut run: WorkflowRunV2Record,
        checkpoint: &Checkpoint,
        error: String,
    ) -> Result<V2ExecutionOutcome, String> {
        let now = self.clock.now_ms();
        run.status = "failed".to_owned();
        run.error = Some(error.clone());
        run.finished_at = Some(now);
        run.result_json = Some(serde_json::to_string(checkpoint).unwrap_or_default());
        self.finalize_worktree(&mut run, false).await;
        self.close_pending_approvals(&run.id, "运行已失败，待办自动关闭")
            .await;
        self.save_run(&run).await?;
        self.complete_task(&run, "failed", None, Some(&error)).await;
        Ok(V2ExecutionOutcome {
            status: "failed".to_owned(),
            outcome: V2RunOutcome::Failed,
            error: Some(error),
            workflow_id: run.workflow_id.clone(),
            task_id: run.task_id.clone(),
            task_enqueue_seq: run.task_enqueue_seq,
            finished_at: Some(now),
        })
    }

    async fn finish_rejected(
        &self,
        mut run: WorkflowRunV2Record,
        checkpoint: &Checkpoint,
        note: String,
    ) -> Result<V2ExecutionOutcome, String> {
        let now = self.clock.now_ms();
        run.status = "rejected".to_owned();
        run.error = Some(note.clone());
        run.finished_at = Some(now);
        run.result_json = Some(serde_json::to_string(checkpoint).unwrap_or_default());
        self.finalize_worktree(&mut run, false).await;
        self.close_pending_approvals(&run.id, "运行已否决，待办自动关闭")
            .await;
        self.save_run(&run).await?;
        self.complete_task(&run, "failed", None, Some(&note)).await;
        Ok(V2ExecutionOutcome {
            status: "rejected".to_owned(),
            outcome: V2RunOutcome::Rejected,
            error: Some(note),
            workflow_id: run.workflow_id.clone(),
            task_id: run.task_id.clone(),
            task_enqueue_seq: run.task_enqueue_seq,
            finished_at: Some(now),
        })
    }

    async fn finish_cancelled(
        &self,
        mut run: WorkflowRunV2Record,
        checkpoint: &Checkpoint,
    ) -> Result<V2ExecutionOutcome, String> {
        let now = self.clock.now_ms();
        run.status = "cancelled".to_owned();
        run.error = Some("已取消".to_owned());
        run.finished_at = Some(now);
        if run.cancel_requested_at.is_none() {
            run.cancel_requested_at = Some(now);
        }
        run.result_json = Some(serde_json::to_string(checkpoint).unwrap_or_default());
        self.finalize_worktree(&mut run, false).await;
        self.close_pending_approvals(&run.id, "运行已取消，待办自动关闭")
            .await;
        self.save_run(&run).await?;
        self.complete_task(&run, "failed", None, Some("已取消")).await;
        Ok(V2ExecutionOutcome {
            status: "cancelled".to_owned(),
            outcome: V2RunOutcome::Cancelled,
            error: Some("已取消".to_owned()),
            workflow_id: run.workflow_id.clone(),
            task_id: run.task_id.clone(),
            task_enqueue_seq: run.task_enqueue_seq,
            finished_at: Some(now),
        })
    }
}

enum ApprovalResume {
    StillWaiting,
    Approved,
    Rework {
        approval_node: String,
        target: String,
        note: String,
    },
    Rejected(String),
    Failed(String),
}

fn node_exec_key(prefix: &str, checkpoint: &Checkpoint, node_id: &str) -> String {
    let round = checkpoint.rounds.get(node_id).copied().unwrap_or(0);
    if round > 0 {
        format!("{prefix}{node_id}#r{round}")
    } else {
        format!("{prefix}{node_id}")
    }
}

fn engine_upstream_bots(graph: &V2Graph, approval_node_id: &str) -> Vec<String> {
    let mut reachable: HashSet<String> = HashSet::new();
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

fn engine_nearest_upstream_bot(graph: &V2Graph, approval_node_id: &str) -> Option<String> {
    let mut visited = HashSet::new();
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

/// 打回：只重置从目标上游 BOT 到确认节点之间受影响的路径，复用未受影响分支的成功结果。
fn apply_rework(
    graph: &V2Graph,
    checkpoint: &mut Checkpoint,
    approval_node_id: &str,
    target_node_id: &str,
    note: &str,
) -> Result<(), String> {
    let Some(target) = graph.node(target_node_id) else {
        return Err("打回目标节点不存在".to_owned());
    };
    if target.kind != "bot" || target.placeholder || target.bot_id.is_none() {
        return Err("打回目标必须是已绑定 BOT 的可重做上游节点".to_owned());
    }
    if !engine_upstream_bots(graph, approval_node_id).contains(&target_node_id.to_owned()) {
        return Err("打回目标不是该确认节点的上游 BOT".to_owned());
    }
    if graph.node(approval_node_id).is_none() {
        return Err("确认节点不存在".to_owned());
    }
    // 反向计算可到达确认节点的节点集合，保证不影响确认路径之外的分支。
    let mut can_reach: HashSet<String> = HashSet::new();
    let mut queue = std::collections::VecDeque::new();
    queue.push_back(approval_node_id.to_owned());
    while let Some(current) = queue.pop_front() {
        for edge in graph.incoming(&current) {
            if can_reach.insert(edge.from_node.clone()) {
                queue.push_back(edge.from_node.clone());
            }
        }
    }
    // 从打回目标沿受影响路径向下重置到确认节点（不包含确认节点本身）。
    let mut affected: HashSet<String> = HashSet::new();
    let mut queue = std::collections::VecDeque::new();
    queue.push_back(target_node_id.to_owned());
    affected.insert(target_node_id.to_owned());
    while let Some(current) = queue.pop_front() {
        for edge in graph.outgoing(&current) {
            if edge.to_node == approval_node_id {
                continue;
            }
            if !can_reach.contains(&edge.to_node) {
                continue;
            }
            if affected.insert(edge.to_node.clone()) {
                queue.push_back(edge.to_node.clone());
            }
        }
    }
    for node_id in &affected {
        checkpoint.node_status.remove(node_id);
        checkpoint.node_outputs.remove(node_id);
        let prefix = format!("{node_id}::");
        checkpoint
            .fields
            .retain(|key, _| !key.starts_with(&prefix));
        let round = checkpoint.rounds.get(node_id).copied().unwrap_or(0);
        checkpoint.rounds.insert(node_id.clone(), round + 1);
    }
    checkpoint.waiting_approval.remove(approval_node_id);
    checkpoint.node_status.remove(approval_node_id);
    checkpoint.node_outputs.remove(approval_node_id);
    let approval_round = checkpoint
        .rounds
        .get(approval_node_id)
        .copied()
        .unwrap_or(0);
    checkpoint
        .rounds
        .insert(approval_node_id.to_owned(), approval_round + 1);
    checkpoint
        .rework_notes
        .entry(target_node_id.to_owned())
        .or_default()
        .push(note.to_owned());
    Ok(())
}

enum ExecError {
    Failed(String),
    Cancelled,
}

trait EmptyTitle {
    fn if_empty_then(self, fallback: &str) -> String;
}

impl EmptyTitle for String {
    fn if_empty_then(self, fallback: &str) -> String {
        if self.trim().is_empty() {
            fallback.to_owned()
        } else {
            self
        }
    }
}

fn load_checkpoint(run: &WorkflowRunV2Record) -> Checkpoint {
    run.result_json
        .as_deref()
        .and_then(|text| serde_json::from_str::<Checkpoint>(text).ok())
        .unwrap_or_default()
}

fn persist_checkpoint(run: &mut WorkflowRunV2Record, checkpoint: &Checkpoint) {
    run.result_json = Some(serde_json::to_string(checkpoint).unwrap_or_default());
}

fn build_trigger_value(run: &WorkflowRunV2Record) -> Value {
    let input: Value = run
        .input_json
        .as_deref()
        .and_then(|text| serde_json::from_str(text).ok())
        .unwrap_or(Value::Null);
    json!({
        "artifact": "trigger",
        "source_kind": run.source_kind,
        "source_id": run.source_id,
        "entry_node_id": run.entry_node_id,
        "run_kind": run.run_kind,
        "triggered_at": run.created_at,
        "data": input,
    })
}

fn build_field_map(nodes: &[V2Node]) -> HashMap<String, (String, String)> {
    let mut map = HashMap::new();
    for node in nodes {
        if node.kind == "bot" {
            for field in &node.fields {
                map.insert(
                    format!("{}::{}", node.id, field.id),
                    (field.name.clone(), field.field_type.clone()),
                );
            }
        }
        if let Some(body) = &node.body {
            for (key, value) in build_field_map(&body.nodes) {
                map.insert(key, value);
            }
        }
    }
    map
}

fn extract_fields(
    node: &V2Node,
    output: &Value,
) -> Result<(Value, HashMap<String, Value>), String> {
    let mut candidate: Option<Value> = None;
    if let Some(fields) = output.get("fields") {
        if fields.is_object() {
            candidate = Some(fields.clone());
        }
    }
    if candidate.is_none() {
        if let Some(content) = output.get("content").and_then(Value::as_str) {
            let trimmed = content.trim();
            let cleaned = trimmed
                .trim_start_matches("```json")
                .trim_start_matches("```")
                .trim_end_matches("```")
                .trim();
            if let Ok(parsed) = serde_json::from_str::<Value>(cleaned) {
                if parsed.is_object() {
                    candidate = Some(parsed);
                }
            }
        }
    }
    if candidate.is_none() && output.is_object() && output.get("content").is_none() {
        candidate = Some(output.clone());
    }
    let candidate = candidate.unwrap_or_else(|| json!({}));
    let content = output
        .get("content")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .unwrap_or_else(|| {
            if candidate.is_object() && !candidate.as_object().is_some_and(Map::is_empty) {
                candidate.to_string()
            } else {
                output.to_string()
            }
        });
    let mut fields = HashMap::new();
    if node.fields.is_empty() {
        return Ok((
            json!({
                "content": content,
                "raw": output,
            }),
            fields,
        ));
    }
    let object = candidate.as_object();
    for field in &node.fields {
        let value = object
            .and_then(|map| {
                map.get(&field.name)
                    .or_else(|| map.get(&field.id))
                    .cloned()
            })
            .ok_or_else(|| {
                format!(
                    "{} 没有交付「{}」字段，请检查输出设置",
                    node.title, field.name
                )
            })?;
        validate_declared_field_type(node, field, &value)?;
        fields.insert(field.id.clone(), value);
    }
    let fields_by_name: Map<String, Value> = node
        .fields
        .iter()
        .filter_map(|field| {
            fields
                .get(&field.id)
                .map(|value| (field.name.clone(), value.clone()))
        })
        .collect();
    Ok((
        json!({
            "content": content,
            "fields": fields_by_name,
        }),
        fields,
    ))
}

fn validate_declared_field_type(
    node: &V2Node,
    field: &super::v2_graph::V2Field,
    value: &Value,
) -> Result<(), String> {
    let valid = match field.field_type.as_str() {
        "text" => value.is_string(),
        "number" => {
            value.is_number()
                || value
                    .as_str()
                    .is_some_and(|text| text.trim().parse::<f64>().is_ok())
        }
        "boolean" => {
            value.is_boolean()
                || value.as_str().is_some_and(|text| {
                    matches!(
                        text.trim().to_ascii_lowercase().as_str(),
                        "true" | "false" | "是" | "否" | "1" | "0"
                    )
                })
        }
        "list" => value.is_array(),
        _ => true,
    };
    if valid {
        Ok(())
    } else {
        Err(format!(
            "「{}」的字段「{}」类型应为 {}，实际输出类型不符",
            node.title, field.name, field.field_type
        ))
    }
}

fn format_agent_error(node: &V2Node, error: &AgentError) -> String {
    if error.message.trim().is_empty() {
        format!("「{}」执行失败（{}）", node.title, error.code)
    } else {
        format!("「{}」执行失败：{}", node.title, error.message)
    }
}

fn guess_artifact_kind(name: &str) -> &'static str {
    let lower = name.to_ascii_lowercase();
    if lower.ends_with(".pdf") {
        "pdf"
    } else if lower.ends_with(".png")
        || lower.ends_with(".jpg")
        || lower.ends_with(".jpeg")
        || lower.ends_with(".gif")
        || lower.ends_with(".webp")
    {
        "image"
    } else if lower.ends_with(".md") || lower.ends_with(".markdown") {
        "markdown"
    } else if lower.ends_with(".txt")
        || lower.ends_with(".json")
        || lower.ends_with(".csv")
        || lower.ends_with(".yaml")
        || lower.ends_with(".yml")
        || lower.ends_with(".log")
        || lower.ends_with(".xml")
    {
        "text"
    } else {
        "file"
    }
}

fn image_mime_for_path(path: &Path) -> Option<&'static str> {
    let extension = path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    match extension.as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        _ => None,
    }
}

fn build_file_preview(path: &Path, kind: &str, size: u64) -> Option<String> {
    const TEXT_PREVIEW_BYTES: u64 = 4096;
    const IMAGE_PREVIEW_BYTES: u64 = 512 * 1024;
    const PDF_PREVIEW_BYTES: u64 = 2 * 1024 * 1024;
    match kind {
        "text" | "markdown" => {
            let file = std::fs::File::open(path).ok()?;
            let mut buffer = Vec::new();
            file.take(TEXT_PREVIEW_BYTES).read_to_end(&mut buffer).ok()?;
            Some(String::from_utf8_lossy(&buffer).into_owned())
        }
        "image" if size <= IMAGE_PREVIEW_BYTES => {
            let bytes = std::fs::read(path).ok()?;
            let mime = image_mime_for_path(path).unwrap_or("image/png");
            Some(format!("data:{mime};base64,{}", base64_encode(&bytes)))
        }
        "pdf" if size <= PDF_PREVIEW_BYTES => {
            let bytes = std::fs::read(path).ok()?;
            Some(format!("data:application/pdf;base64,{}", base64_encode(&bytes)))
        }
        _ => None,
    }
}

fn base64_encode(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] =
        b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut output = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let first = chunk.first().copied().unwrap_or(0);
        let second = chunk.get(1).copied().unwrap_or(0);
        let third = chunk.get(2).copied().unwrap_or(0);
        let triple = (u32::from(first) << 16) | (u32::from(second) << 8) | u32::from(third);
        output.push(TABLE[((triple >> 18) & 0x3f) as usize] as char);
        output.push(TABLE[((triple >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            output.push(TABLE[((triple >> 6) & 0x3f) as usize] as char);
        } else {
            output.push('=');
        }
        if chunk.len() > 2 {
            output.push(TABLE[(triple & 0x3f) as usize] as char);
        } else {
            output.push('=');
        }
    }
    output
}

/// 后台事件通知（由调度器调用）：查找订阅了指定事件的工作流入口并入队。
pub fn event_trigger_matches(trigger: &super::v2_graph::V2Trigger, event_kind: &str) -> bool {
    trigger.kind == "event" && trigger.event_kind == event_kind
}

pub fn collect_causal_workflows(value: &Value) -> HashSet<String> {
    value
        .get("causal_chain")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default()
}

#[allow(dead_code)]
fn _store_outcome_is_used(outcome: StoreOutcome) -> bool {
    matches!(outcome, StoreOutcome::Applied { .. } | StoreOutcome::WorkflowVersionConflict)
}
