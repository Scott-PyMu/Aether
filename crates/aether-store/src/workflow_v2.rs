//! 新版工作流图（schema_version = 2）持久化：触发索引、FIFO 运行队列、
//! 节点执行/审批/产物台账、触发去重日志与后端任务看板。
//!
//! 所有写路径经单写队列 `StoreCommand::WorkflowV2`；读路径走只读连接池。

use rusqlite::{params, Connection, OptionalExtension, Row};

use crate::error::StoreError;
use crate::ops::{txn_failed, StoreOutcome};
use crate::write_queue::ReadPool;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkflowTriggerRecord {
    pub workflow_id: String,
    pub node_id: String,
    pub kind: String,
    pub config_json: String,
    pub next_due_at: Option<i64>,
    /// 计算下一次到期时的本地时区规则指纹；时区变化后重算未来计划。
    pub tz_key: Option<String>,
    pub enabled: bool,
    pub updated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkflowRunV2Record {
    pub id: String,
    pub workflow_id: String,
    pub definition_version: i64,
    pub snapshot_json: String,
    pub source_kind: String,
    pub source_id: Option<String>,
    pub source_key: Option<String>,
    pub entry_node_id: Option<String>,
    pub queue_seq: i64,
    pub status: String,
    pub run_kind: String,
    pub concurrency_mode: String,
    pub session_id: Option<String>,
    pub workspace_id: Option<String>,
    pub workspace_root: Option<String>,
    pub task_id: Option<String>,
    pub task_enqueue_seq: Option<i64>,
    pub input_json: Option<String>,
    pub error: Option<String>,
    pub result_json: Option<String>,
    pub created_at: i64,
    pub started_at: Option<i64>,
    pub finished_at: Option<i64>,
    pub cancel_requested_at: Option<i64>,
    pub base_branch: Option<String>,
    pub base_commit: Option<String>,
    pub run_branch: Option<String>,
    pub worktree_path: Option<String>,
    pub cleanup_state: String,
    pub changes_json: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkflowNodeExecRecord {
    pub id: String,
    pub run_id: String,
    pub node_id: String,
    pub execution_key: String,
    pub attempt: i64,
    pub status: String,
    pub session_id: Option<String>,
    pub input_json: Option<String>,
    pub output_json: Option<String>,
    pub error: Option<String>,
    pub started_at: Option<i64>,
    pub finished_at: Option<i64>,
    pub next_attempt_at: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkflowTriggerLogRecord {
    pub id: String,
    pub workflow_id: String,
    pub entry_node_id: String,
    pub source_kind: String,
    pub source_key: String,
    pub task_dedupe_key: Option<String>,
    pub status: String,
    pub run_id: Option<String>,
    pub reason: Option<String>,
    pub created_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkflowApprovalRecord {
    pub id: String,
    pub run_id: String,
    pub node_id: String,
    pub execution_key: String,
    pub status: String,
    pub version: i64,
    pub requested_at: i64,
    pub decided_at: Option<i64>,
    pub decision: Option<String>,
    pub note: Option<String>,
    pub rework_target: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkflowArtifactRecord {
    pub id: String,
    pub run_id: String,
    pub node_exec_id: Option<String>,
    pub name: String,
    pub kind: String,
    pub relative_path: Option<String>,
    pub size_bytes: Option<i64>,
    pub is_final: bool,
    pub meta_json: Option<String>,
    pub created_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BoardTaskRecord {
    pub id: String,
    pub title: String,
    pub content: String,
    pub project: String,
    pub start_at: Option<String>,
    pub end_at: Option<String>,
    pub binding_kind: Option<String>,
    pub binding_id: Option<String>,
    pub binding_name: Option<String>,
    pub binding_entry_node_id: Option<String>,
    pub status: String,
    pub version: i64,
    pub enqueue_seq: i64,
    pub current_run_id: Option<String>,
    pub last_run_id: Option<String>,
    pub last_result: Option<String>,
    pub failure_reason: Option<String>,
    pub source: String,
    pub external_id: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WorkflowV2Command {
    ReplaceTriggers {
        workflow_id: String,
        triggers: Vec<WorkflowTriggerRecord>,
    },
    AdvanceTrigger {
        workflow_id: String,
        node_id: String,
        next_due_at: Option<i64>,
        updated_at: i64,
    },
    InsertTriggerLogIfAbsent {
        log: WorkflowTriggerLogRecord,
    },
    EnqueueRun {
        /// 盒装以缩小 `WorkflowV2Command`/`StoreCommand` 尺寸（clippy::large_enum_variant）。
        run: Box<WorkflowRunV2Record>,
        trigger_log: Option<WorkflowTriggerLogRecord>,
        task_id: Option<String>,
        expected_task_version: Option<i64>,
    },
    SaveRun {
        run: Box<WorkflowRunV2Record>,
    },
    UpsertNodeExec {
        record: WorkflowNodeExecRecord,
    },
    InsertApproval {
        record: WorkflowApprovalRecord,
    },
    ResolveApproval {
        id: String,
        expected_version: i64,
        status: String,
        decision: String,
        note: Option<String>,
        rework_target: Option<String>,
        decided_at: i64,
    },
    InsertArtifact {
        record: WorkflowArtifactRecord,
    },
    InsertBoardTask {
        task: BoardTaskRecord,
    },
    UpdateBoardTask {
        task: BoardTaskRecord,
        expected_version: i64,
    },
    CompleteBoardTaskFromRun {
        task_id: String,
        run_id: String,
        enqueue_seq: i64,
        status: String,
        last_result: Option<String>,
        failure_reason: Option<String>,
        updated_at: i64,
    },
    DeleteBoardTask {
        id: String,
    },
    DeleteRun {
        run_id: String,
    },
}

pub(crate) fn apply_command(
    connection: &mut Connection,
    command: &WorkflowV2Command,
) -> Result<StoreOutcome, StoreError> {
    match command {
        WorkflowV2Command::ReplaceTriggers {
            workflow_id,
            triggers,
        } => {
            let tx = connection.transaction().map_err(txn_failed)?;
            tx.execute(
                "DELETE FROM workflow_triggers_v2 WHERE workflow_id = ?1",
                [workflow_id.as_str()],
            )
            .map_err(txn_failed)?;
            let mut affected = 0usize;
            for trigger in triggers {
                affected += tx
                    .execute(
                        "INSERT INTO workflow_triggers_v2 (workflow_id, node_id, kind, config_json, next_due_at, tz_key, enabled, updated_at) \
                         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                        params![
                            trigger.workflow_id,
                            trigger.node_id,
                            trigger.kind,
                            trigger.config_json,
                            trigger.next_due_at,
                            trigger.tz_key,
                            i64::from(trigger.enabled),
                            trigger.updated_at,
                        ],
                    )
                    .map_err(txn_failed)?;
            }
            tx.commit().map_err(txn_failed)?;
            Ok(StoreOutcome::Applied { affected })
        }
        WorkflowV2Command::AdvanceTrigger {
            workflow_id,
            node_id,
            next_due_at,
            updated_at,
        } => {
            let tx = connection.transaction().map_err(txn_failed)?;
            let affected = tx
                .execute(
                    "UPDATE workflow_triggers_v2 SET next_due_at = ?3, updated_at = ?4 \
                     WHERE workflow_id = ?1 AND node_id = ?2",
                    params![workflow_id, node_id, next_due_at, updated_at],
                )
                .map_err(txn_failed)?;
            tx.commit().map_err(txn_failed)?;
            Ok(StoreOutcome::Applied { affected })
        }
        WorkflowV2Command::InsertTriggerLogIfAbsent { log } => {
            let tx = connection.transaction().map_err(txn_failed)?;
            let exists: Option<i64> = tx
                .query_row(
                    "SELECT 1 FROM workflow_trigger_log_v2 \
                     WHERE workflow_id = ?1 AND entry_node_id = ?2 AND source_kind = ?3 AND source_key = ?4",
                    params![log.workflow_id, log.entry_node_id, log.source_kind, log.source_key],
                    |row| row.get(0),
                )
                .optional()
                .map_err(txn_failed)?;
            if exists.is_some() {
                tx.commit().map_err(txn_failed)?;
                return Ok(StoreOutcome::Applied { affected: 0 });
            }
            tx.execute(
                "INSERT INTO workflow_trigger_log_v2 \
                 (id, workflow_id, entry_node_id, source_kind, source_key, task_dedupe_key, status, run_id, reason, created_at) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
                params![
                    log.id,
                    log.workflow_id,
                    log.entry_node_id,
                    log.source_kind,
                    log.source_key,
                    log.task_dedupe_key,
                    log.status,
                    log.run_id,
                    log.reason,
                    log.created_at,
                ],
            )
            .map_err(txn_failed)?;
            tx.commit().map_err(txn_failed)?;
            Ok(StoreOutcome::Applied { affected: 1 })
        }
        WorkflowV2Command::EnqueueRun {
            run,
            trigger_log,
            task_id,
            expected_task_version,
        } => {
            let tx = connection.transaction().map_err(txn_failed)?;
            if let Some(log) = trigger_log {
                let exists: Option<i64> = tx
                    .query_row(
                        "SELECT 1 FROM workflow_trigger_log_v2 \
                         WHERE workflow_id = ?1 AND entry_node_id = ?2 AND source_kind = ?3 AND source_key = ?4",
                        params![log.workflow_id, log.entry_node_id, log.source_kind, log.source_key],
                        |row| row.get(0),
                    )
                    .optional()
                    .map_err(txn_failed)?;
                if exists.is_some() {
                    tx.commit().map_err(txn_failed)?;
                    return Ok(StoreOutcome::Applied { affected: 0 });
                }
            }
            let mut next_seq = run.task_enqueue_seq;
            if let Some(task_id) = task_id {
                let row: Option<(i64, String, i64)> = tx
                    .query_row(
                        "SELECT enqueue_seq, status, version FROM board_tasks WHERE id = ?1",
                        [task_id.as_str()],
                        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                    )
                    .optional()
                    .map_err(txn_failed)?;
                let Some((current_seq, current_status, current_version)) = row else {
                    tx.commit().map_err(txn_failed)?;
                    return Ok(StoreOutcome::Applied { affected: 0 });
                };
                if expected_task_version.is_some_and(|expected| expected != current_version) {
                    tx.commit().map_err(txn_failed)?;
                    return Ok(StoreOutcome::Applied { affected: 0 });
                }
                if matches!(current_status.as_str(), "queued" | "in_progress") {
                    // 并发拖动 / 到期扫描 / 重复投递：已有排队或执行中的任务不能重复入队。
                    tx.commit().map_err(txn_failed)?;
                    return Ok(StoreOutcome::Applied { affected: 0 });
                }
                next_seq = Some(current_seq.saturating_add(1));
                let dedupe_key = format!("task:{}:{}", task_id, current_seq.saturating_add(1));
                let dup: Option<i64> = tx
                    .query_row(
                        "SELECT 1 FROM workflow_trigger_log_v2 \
                         WHERE workflow_id = ?1 AND task_dedupe_key = ?2",
                        params![run.workflow_id, dedupe_key],
                        |row| row.get(0),
                    )
                    .optional()
                    .map_err(txn_failed)?;
                if dup.is_some() {
                    tx.commit().map_err(txn_failed)?;
                    return Ok(StoreOutcome::Applied { affected: 0 });
                }
            }
            let queue_seq: i64 = tx
                .query_row(
                    "SELECT COALESCE(MAX(queue_seq), 0) + 1 FROM workflow_runs_v2 WHERE workflow_id = ?1",
                    [run.workflow_id.as_str()],
                    |row| row.get(0),
                )
                .map_err(txn_failed)?;
            let mut inserted = (**run).clone();
            inserted.queue_seq = queue_seq;
            inserted.task_enqueue_seq = next_seq;
            tx.execute(
                "INSERT INTO workflow_runs_v2 \
                 (id, workflow_id, definition_version, snapshot_json, source_kind, source_id, source_key, \
                  entry_node_id, queue_seq, status, run_kind, concurrency_mode, session_id, workspace_id, \
                  workspace_root, task_id, task_enqueue_seq, input_json, error, result_json, created_at, \
                  started_at, finished_at, cancel_requested_at, base_branch, base_commit, run_branch, \
                  worktree_path, cleanup_state, changes_json) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, \
                         ?20, ?21, ?22, ?23, ?24, ?25, ?26, ?27, ?28, ?29, ?30)",
                params![
                    inserted.id,
                    inserted.workflow_id,
                    inserted.definition_version,
                    inserted.snapshot_json,
                    inserted.source_kind,
                    inserted.source_id,
                    inserted.source_key,
                    inserted.entry_node_id,
                    inserted.queue_seq,
                    inserted.status,
                    inserted.run_kind,
                    inserted.concurrency_mode,
                    inserted.session_id,
                    inserted.workspace_id,
                    inserted.workspace_root,
                    inserted.task_id,
                    inserted.task_enqueue_seq,
                    inserted.input_json,
                    inserted.error,
                    inserted.result_json,
                    inserted.created_at,
                    inserted.started_at,
                    inserted.finished_at,
                    inserted.cancel_requested_at,
                    inserted.base_branch,
                    inserted.base_commit,
                    inserted.run_branch,
                    inserted.worktree_path,
                    inserted.cleanup_state,
                    inserted.changes_json,
                ],
            )
            .map_err(txn_failed)?;
            if let Some(log) = trigger_log {
                let mut log = log.clone();
                log.run_id = Some(inserted.id.clone());
                if task_id.is_some() {
                    if let Some(seq) = inserted.task_enqueue_seq {
                        log.task_dedupe_key = task_id.as_ref().map(|id| format!("task:{}:{}", id, seq));
                    }
                }
                tx.execute(
                    "INSERT INTO workflow_trigger_log_v2 \
                     (id, workflow_id, entry_node_id, source_kind, source_key, task_dedupe_key, status, run_id, reason, created_at) \
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
                    params![
                        log.id,
                        log.workflow_id,
                        log.entry_node_id,
                        log.source_kind,
                        log.source_key,
                        log.task_dedupe_key,
                        log.status,
                        log.run_id,
                        log.reason,
                        log.created_at,
                    ],
                )
                .map_err(txn_failed)?;
            }
            if let Some(task_id) = task_id {
                tx.execute(
                    "UPDATE board_tasks SET status = 'queued', enqueue_seq = ?2, current_run_id = ?3, \
                       last_run_id = ?3, failure_reason = NULL, version = version + 1, updated_at = ?4 \
                     WHERE id = ?1",
                    params![task_id, inserted.task_enqueue_seq, inserted.id, inserted.created_at],
                )
                .map_err(txn_failed)?;
            }
            tx.commit().map_err(txn_failed)?;
            Ok(StoreOutcome::Applied { affected: 1 })
        }
        WorkflowV2Command::SaveRun { run } => {
            let tx = connection.transaction().map_err(txn_failed)?;
            let affected = tx
                .execute(
                    "UPDATE workflow_runs_v2 SET status = ?2, run_kind = ?3, concurrency_mode = ?4, \
                       session_id = ?5, workspace_id = ?6, workspace_root = ?7, task_id = ?8, task_enqueue_seq = ?9, \
                       input_json = ?10, error = ?11, result_json = ?12, started_at = ?13, finished_at = ?14, \
                       cancel_requested_at = ?15, base_branch = ?16, base_commit = ?17, run_branch = ?18, \
                       worktree_path = ?19, cleanup_state = ?20, changes_json = ?21 WHERE id = ?1",
                    params![
                        run.id,
                        run.status,
                        run.run_kind,
                        run.concurrency_mode,
                        run.session_id,
                        run.workspace_id,
                        run.workspace_root,
                        run.task_id,
                        run.task_enqueue_seq,
                        run.input_json,
                        run.error,
                        run.result_json,
                        run.started_at,
                        run.finished_at,
                        run.cancel_requested_at,
                        run.base_branch,
                        run.base_commit,
                        run.run_branch,
                        run.worktree_path,
                        run.cleanup_state,
                        run.changes_json,
                    ],
                )
                .map_err(txn_failed)?;
            tx.commit().map_err(txn_failed)?;
            Ok(StoreOutcome::Applied { affected })
        }
        WorkflowV2Command::UpsertNodeExec { record } => {
            let tx = connection.transaction().map_err(txn_failed)?;
            tx.execute(
                "INSERT INTO workflow_node_exec_v2 \
                 (id, run_id, node_id, execution_key, attempt, status, session_id, input_json, output_json, error, \
                  started_at, finished_at, next_attempt_at) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13) \
                 ON CONFLICT(run_id, execution_key, attempt) DO UPDATE SET \
                   id = excluded.id, node_id = excluded.node_id, status = excluded.status, \
                   session_id = excluded.session_id, input_json = excluded.input_json, \
                   output_json = excluded.output_json, error = excluded.error, \
                   started_at = excluded.started_at, finished_at = excluded.finished_at, \
                   next_attempt_at = excluded.next_attempt_at",
                params![
                    record.id,
                    record.run_id,
                    record.node_id,
                    record.execution_key,
                    record.attempt,
                    record.status,
                    record.session_id,
                    record.input_json,
                    record.output_json,
                    record.error,
                    record.started_at,
                    record.finished_at,
                    record.next_attempt_at,
                ],
            )
            .map_err(txn_failed)?;
            tx.commit().map_err(txn_failed)?;
            Ok(StoreOutcome::Applied { affected: 1 })
        }
        WorkflowV2Command::InsertApproval { record } => {
            let tx = connection.transaction().map_err(txn_failed)?;
            tx.execute(
                "INSERT INTO workflow_approvals_v2 \
                 (id, run_id, node_id, execution_key, status, version, requested_at, decided_at, decision, note, rework_target) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
                params![
                    record.id,
                    record.run_id,
                    record.node_id,
                    record.execution_key,
                    record.status,
                    record.version,
                    record.requested_at,
                    record.decided_at,
                    record.decision,
                    record.note,
                    record.rework_target,
                ],
            )
            .map_err(txn_failed)?;
            tx.commit().map_err(txn_failed)?;
            Ok(StoreOutcome::Applied { affected: 1 })
        }
        WorkflowV2Command::ResolveApproval {
            id,
            expected_version,
            status,
            decision,
            note,
            rework_target,
            decided_at,
        } => {
            let tx = connection.transaction().map_err(txn_failed)?;
            let affected = tx
                .execute(
                    "UPDATE workflow_approvals_v2 SET status = ?3, decision = ?4, note = ?5, \
                       rework_target = ?6, decided_at = ?7, version = version + 1 \
                     WHERE id = ?1 AND version = ?2 AND status = 'pending'",
                    params![id, expected_version, status, decision, note, rework_target, decided_at],
                )
                .map_err(txn_failed)?;
            tx.commit().map_err(txn_failed)?;
            if affected == 0 {
                Ok(StoreOutcome::WorkflowVersionConflict)
            } else {
                Ok(StoreOutcome::Applied { affected })
            }
        }
        WorkflowV2Command::InsertArtifact { record } => {
            let tx = connection.transaction().map_err(txn_failed)?;
            tx.execute(
                "INSERT OR REPLACE INTO workflow_artifacts_v2 \
                 (id, run_id, node_exec_id, name, kind, relative_path, size_bytes, is_final, meta_json, created_at) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
                params![
                    record.id,
                    record.run_id,
                    record.node_exec_id,
                    record.name,
                    record.kind,
                    record.relative_path,
                    record.size_bytes,
                    i64::from(record.is_final),
                    record.meta_json,
                    record.created_at,
                ],
            )
            .map_err(txn_failed)?;
            tx.commit().map_err(txn_failed)?;
            Ok(StoreOutcome::Applied { affected: 1 })
        }
        WorkflowV2Command::InsertBoardTask { task } => {
            let tx = connection.transaction().map_err(txn_failed)?;
            let affected = tx
                .execute(
                    "INSERT OR IGNORE INTO board_tasks \
                     (id, title, content, project, start_at, end_at, binding_kind, binding_id, binding_name, \
                      binding_entry_node_id, status, version, enqueue_seq, current_run_id, last_run_id, \
                      last_result, failure_reason, source, external_id, created_at, updated_at) \
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21)",
                    params![
                        task.id,
                        task.title,
                        task.content,
                        task.project,
                        task.start_at,
                        task.end_at,
                        task.binding_kind,
                        task.binding_id,
                        task.binding_name,
                        task.binding_entry_node_id,
                        task.status,
                        task.version,
                        task.enqueue_seq,
                        task.current_run_id,
                        task.last_run_id,
                        task.last_result,
                        task.failure_reason,
                        task.source,
                        task.external_id,
                        task.created_at,
                        task.updated_at,
                    ],
                )
                .map_err(txn_failed)?;
            tx.commit().map_err(txn_failed)?;
            Ok(StoreOutcome::Applied { affected })
        }
        WorkflowV2Command::UpdateBoardTask {
            task,
            expected_version,
        } => {
            let tx = connection.transaction().map_err(txn_failed)?;
            let affected = tx
                .execute(
                    "UPDATE board_tasks SET title = ?3, content = ?4, project = ?5, start_at = ?6, end_at = ?7, \
                       binding_kind = ?8, binding_id = ?9, binding_name = ?10, binding_entry_node_id = ?11, \
                       status = ?12, version = ?13, enqueue_seq = ?14, current_run_id = ?15, last_run_id = ?16, \
                       last_result = ?17, failure_reason = ?18, updated_at = ?19 \
                     WHERE id = ?1 AND version = ?2",
                    params![
                        task.id,
                        expected_version,
                        task.title,
                        task.content,
                        task.project,
                        task.start_at,
                        task.end_at,
                        task.binding_kind,
                        task.binding_id,
                        task.binding_name,
                        task.binding_entry_node_id,
                        task.status,
                        task.version,
                        task.enqueue_seq,
                        task.current_run_id,
                        task.last_run_id,
                        task.last_result,
                        task.failure_reason,
                        task.updated_at,
                    ],
                )
                .map_err(txn_failed)?;
            tx.commit().map_err(txn_failed)?;
            if affected == 0 {
                Ok(StoreOutcome::WorkflowVersionConflict)
            } else {
                Ok(StoreOutcome::Applied { affected })
            }
        }
        WorkflowV2Command::CompleteBoardTaskFromRun {
            task_id,
            run_id,
            enqueue_seq,
            status,
            last_result,
            failure_reason,
            updated_at,
        } => {
            let tx = connection.transaction().map_err(txn_failed)?;
            let affected = tx
                .execute(
                    "UPDATE board_tasks SET status = ?4, last_result = ?5, failure_reason = ?6, \
                       current_run_id = NULL, last_run_id = ?2, version = version + 1, updated_at = ?7 \
                     WHERE id = ?1 AND current_run_id = ?2 AND enqueue_seq = ?3",
                    params![
                        task_id,
                        run_id,
                        enqueue_seq,
                        status,
                        last_result,
                        failure_reason,
                        updated_at,
                    ],
                )
                .map_err(txn_failed)?;
            tx.commit().map_err(txn_failed)?;
            Ok(StoreOutcome::Applied { affected })
        }
        WorkflowV2Command::DeleteBoardTask { id } => {
            let tx = connection.transaction().map_err(txn_failed)?;
            let affected = tx
                .execute("DELETE FROM board_tasks WHERE id = ?1", [id.as_str()])
                .map_err(txn_failed)?;
            tx.commit().map_err(txn_failed)?;
            Ok(StoreOutcome::Applied { affected })
        }
        WorkflowV2Command::DeleteRun { run_id } => {
            let tx = connection.transaction().map_err(txn_failed)?;
            tx.execute(
                "UPDATE board_tasks SET current_run_id = NULL, version = version + 1 \
                 WHERE current_run_id = ?1",
                [run_id.as_str()],
            )
            .map_err(txn_failed)?;
            tx.execute(
                "UPDATE board_tasks SET last_run_id = NULL, version = version + 1 \
                 WHERE last_run_id = ?1",
                [run_id.as_str()],
            )
            .map_err(txn_failed)?;
            tx.execute(
                "DELETE FROM workflow_trigger_log_v2 WHERE run_id = ?1",
                [run_id.as_str()],
            )
            .map_err(txn_failed)?;
            let affected = tx
                .execute("DELETE FROM workflow_runs_v2 WHERE id = ?1", [run_id.as_str()])
                .map_err(txn_failed)?;
            tx.commit().map_err(txn_failed)?;
            Ok(StoreOutcome::Applied { affected })
        }

    }
}

const RUN_V2_COLUMNS: &str = "id, workflow_id, definition_version, snapshot_json, source_kind, source_id, \
    source_key, entry_node_id, queue_seq, status, run_kind, concurrency_mode, session_id, workspace_id, \
    workspace_root, task_id, task_enqueue_seq, input_json, error, result_json, created_at, started_at, \
    finished_at, cancel_requested_at, base_branch, base_commit, run_branch, worktree_path, cleanup_state, changes_json";

fn read_run_v2(row: &Row<'_>) -> rusqlite::Result<WorkflowRunV2Record> {
    Ok(WorkflowRunV2Record {
        id: row.get(0)?,
        workflow_id: row.get(1)?,
        definition_version: row.get(2)?,
        snapshot_json: row.get(3)?,
        source_kind: row.get(4)?,
        source_id: row.get(5)?,
        source_key: row.get(6)?,
        entry_node_id: row.get(7)?,
        queue_seq: row.get(8)?,
        status: row.get(9)?,
        run_kind: row.get(10)?,
        concurrency_mode: row.get(11)?,
        session_id: row.get(12)?,
        workspace_id: row.get(13)?,
        workspace_root: row.get(14)?,
        task_id: row.get(15)?,
        task_enqueue_seq: row.get(16)?,
        input_json: row.get(17)?,
        error: row.get(18)?,
        result_json: row.get(19)?,
        created_at: row.get(20)?,
        started_at: row.get(21)?,
        finished_at: row.get(22)?,
        cancel_requested_at: row.get(23)?,
        base_branch: row.get(24)?,
        base_commit: row.get(25)?,
        run_branch: row.get(26)?,
        worktree_path: row.get(27)?,
        cleanup_state: row.get(28)?,
        changes_json: row.get(29)?,
    })
}

fn read_trigger(row: &Row<'_>) -> rusqlite::Result<WorkflowTriggerRecord> {
    Ok(WorkflowTriggerRecord {
        workflow_id: row.get(0)?,
        node_id: row.get(1)?,
        kind: row.get(2)?,
        config_json: row.get(3)?,
        next_due_at: row.get(4)?,
        tz_key: row.get(5)?,
        enabled: row.get::<_, i64>(6)? != 0,
        updated_at: row.get(7)?,
    })
}

fn read_trigger_log(row: &Row<'_>) -> rusqlite::Result<WorkflowTriggerLogRecord> {
    Ok(WorkflowTriggerLogRecord {
        id: row.get(0)?,
        workflow_id: row.get(1)?,
        entry_node_id: row.get(2)?,
        source_kind: row.get(3)?,
        source_key: row.get(4)?,
        task_dedupe_key: row.get(5)?,
        status: row.get(6)?,
        run_id: row.get(7)?,
        reason: row.get(8)?,
        created_at: row.get(9)?,
    })
}

fn read_node_exec(row: &Row<'_>) -> rusqlite::Result<WorkflowNodeExecRecord> {
    Ok(WorkflowNodeExecRecord {
        id: row.get(0)?,
        run_id: row.get(1)?,
        node_id: row.get(2)?,
        execution_key: row.get(3)?,
        attempt: row.get(4)?,
        status: row.get(5)?,
        session_id: row.get(6)?,
        input_json: row.get(7)?,
        output_json: row.get(8)?,
        error: row.get(9)?,
        started_at: row.get(10)?,
        finished_at: row.get(11)?,
        next_attempt_at: row.get(12)?,
    })
}

fn read_approval(row: &Row<'_>) -> rusqlite::Result<WorkflowApprovalRecord> {
    Ok(WorkflowApprovalRecord {
        id: row.get(0)?,
        run_id: row.get(1)?,
        node_id: row.get(2)?,
        execution_key: row.get(3)?,
        status: row.get(4)?,
        version: row.get(5)?,
        requested_at: row.get(6)?,
        decided_at: row.get(7)?,
        decision: row.get(8)?,
        note: row.get(9)?,
        rework_target: row.get(10)?,
    })
}

fn read_artifact(row: &Row<'_>) -> rusqlite::Result<WorkflowArtifactRecord> {
    Ok(WorkflowArtifactRecord {
        id: row.get(0)?,
        run_id: row.get(1)?,
        node_exec_id: row.get(2)?,
        name: row.get(3)?,
        kind: row.get(4)?,
        relative_path: row.get(5)?,
        size_bytes: row.get(6)?,
        is_final: row.get::<_, i64>(7)? != 0,
        meta_json: row.get(8)?,
        created_at: row.get(9)?,
    })
}

fn read_board_task(row: &Row<'_>) -> rusqlite::Result<BoardTaskRecord> {
    Ok(BoardTaskRecord {
        id: row.get(0)?,
        title: row.get(1)?,
        content: row.get(2)?,
        project: row.get(3)?,
        start_at: row.get(4)?,
        end_at: row.get(5)?,
        binding_kind: row.get(6)?,
        binding_id: row.get(7)?,
        binding_name: row.get(8)?,
        binding_entry_node_id: row.get(9)?,
        status: row.get(10)?,
        version: row.get(11)?,
        enqueue_seq: row.get(12)?,
        current_run_id: row.get(13)?,
        last_run_id: row.get(14)?,
        last_result: row.get(15)?,
        failure_reason: row.get(16)?,
        source: row.get(17)?,
        external_id: row.get(18)?,
        created_at: row.get(19)?,
        updated_at: row.get(20)?,
    })
}

const TRIGGER_COLUMNS: &str =
    "workflow_id, node_id, kind, config_json, next_due_at, tz_key, enabled, updated_at";
const TRIGGER_LOG_COLUMNS: &str =
    "id, workflow_id, entry_node_id, source_kind, source_key, task_dedupe_key, status, run_id, reason, created_at";
const NODE_EXEC_COLUMNS: &str = "id, run_id, node_id, execution_key, attempt, status, session_id, input_json, \
    output_json, error, started_at, finished_at, next_attempt_at";
const APPROVAL_COLUMNS: &str =
    "id, run_id, node_id, execution_key, status, version, requested_at, decided_at, decision, note, rework_target";
const ARTIFACT_COLUMNS: &str =
    "id, run_id, node_exec_id, name, kind, relative_path, size_bytes, is_final, meta_json, created_at";
const BOARD_TASK_COLUMNS: &str = "id, title, content, project, start_at, end_at, binding_kind, binding_id, \
    binding_name, binding_entry_node_id, status, version, enqueue_seq, current_run_id, last_run_id, \
    last_result, failure_reason, source, external_id, created_at, updated_at";

impl ReadPool {
    pub async fn workflow_triggers_v2(
        &self,
        workflow_id: Option<&str>,
    ) -> Result<Vec<WorkflowTriggerRecord>, StoreError> {
        let workflow_id = workflow_id.map(str::to_owned);
        self.with_connection(move |connection| {
            let mut statement = connection.prepare(&format!(
                "SELECT {TRIGGER_COLUMNS} FROM workflow_triggers_v2 \
                 WHERE (?1 IS NULL OR workflow_id = ?1) ORDER BY workflow_id ASC, node_id ASC"
            ))?;
            let rows = statement.query_map([workflow_id.as_deref()], read_trigger)?;
            let mut items = Vec::new();
            for row in rows {
                items.push(row?);
            }
            Ok(items)
        })
        .await
    }

    pub async fn due_workflow_triggers_v2(
        &self,
        now: i64,
    ) -> Result<Vec<WorkflowTriggerRecord>, StoreError> {
        self.with_connection(move |connection| {
            let mut statement = connection.prepare(&format!(
                "SELECT {TRIGGER_COLUMNS} FROM workflow_triggers_v2 \
                 WHERE enabled = 1 AND next_due_at IS NOT NULL AND next_due_at <= ?1 \
                 ORDER BY next_due_at ASC, workflow_id ASC, node_id ASC"
            ))?;
            let rows = statement.query_map([now], read_trigger)?;
            let mut items = Vec::new();
            for row in rows {
                items.push(row?);
            }
            Ok(items)
        })
        .await
    }

    pub async fn workflow_run_v2(
        &self,
        id: &str,
    ) -> Result<Option<WorkflowRunV2Record>, StoreError> {
        let id = id.to_owned();
        self.with_connection(move |connection| {
            connection
                .query_row(
                    &format!("SELECT {RUN_V2_COLUMNS} FROM workflow_runs_v2 WHERE id = ?1"),
                    [id.as_str()],
                    read_run_v2,
                )
                .optional()
                .map_err(StoreError::from)
        })
        .await
    }

    pub async fn workflow_runs_v2(
        &self,
        workflow_id: Option<&str>,
        statuses: &[String],
        limit: u32,
        offset: u64,
    ) -> Result<Vec<WorkflowRunV2Record>, StoreError> {
        let workflow_id = workflow_id.map(str::to_owned);
        let statuses = statuses.to_vec();
        let limit = i64::from(limit);
        let offset = i64::try_from(offset).unwrap_or(i64::MAX);
        self.with_connection(move |connection| {
            let status_clause = if statuses.is_empty() {
                "1 = 1".to_owned()
            } else {
                let placeholders = (0..statuses.len())
                    .map(|index| format!("?{}", index + 4))
                    .collect::<Vec<_>>()
                    .join(",");
                format!("status IN ({placeholders})")
            };
            let sql = format!(
                "SELECT {RUN_V2_COLUMNS} FROM workflow_runs_v2 \
                 WHERE (?1 IS NULL OR workflow_id = ?1) AND ({status_clause}) \
                 ORDER BY created_at DESC, id DESC LIMIT ?2 OFFSET ?3"
            );
            let mut statement = connection.prepare(&sql)?;
            let mut values: Vec<Box<dyn rusqlite::ToSql>> = vec![
                Box::new(workflow_id.clone()),
                Box::new(limit),
                Box::new(offset),
            ];
            for status in &statuses {
                values.push(Box::new(status.clone()));
            }
            let bound: Vec<&dyn rusqlite::ToSql> =
                values.iter().map(|value| value.as_ref()).collect();
            let rows = statement.query_map(bound.as_slice(), read_run_v2)?;
            let mut items = Vec::new();
            for row in rows {
                items.push(row?);
            }
            Ok(items)
        })
        .await
    }

    pub async fn active_workflow_runs_v2(
        &self,
        workflow_id: Option<&str>,
    ) -> Result<Vec<WorkflowRunV2Record>, StoreError> {
        let workflow_id = workflow_id.map(str::to_owned);
        self.with_connection(move |connection| {
            let mut statement = connection.prepare(&format!(
                "SELECT {RUN_V2_COLUMNS} FROM workflow_runs_v2 \
                 WHERE status IN ('queued','preparing','running','waiting_approval','cancelling') \
                   AND (?1 IS NULL OR workflow_id = ?1) ORDER BY queue_seq ASC, created_at ASC"
            ))?;
            let rows = statement.query_map([workflow_id.as_deref()], read_run_v2)?;
            let mut items = Vec::new();
            for row in rows {
                items.push(row?);
            }
            Ok(items)
        })
        .await
    }

    pub async fn queued_workflow_runs_v2(
        &self,
        limit: u32,
    ) -> Result<Vec<WorkflowRunV2Record>, StoreError> {
        let limit = i64::from(limit);
        self.with_connection(move |connection| {
            let mut statement = connection.prepare(&format!(
                "SELECT {RUN_V2_COLUMNS} FROM workflow_runs_v2 WHERE status = 'queued' \
                 ORDER BY created_at ASC, queue_seq ASC LIMIT ?1"
            ))?;
            let rows = statement.query_map([limit], read_run_v2)?;
            let mut items = Vec::new();
            for row in rows {
                items.push(row?);
            }
            Ok(items)
        })
        .await
    }

    pub async fn node_execs_v2(
        &self,
        run_id: &str,
    ) -> Result<Vec<WorkflowNodeExecRecord>, StoreError> {
        let run_id = run_id.to_owned();
        self.with_connection(move |connection| {
            let mut statement = connection.prepare(&format!(
                "SELECT {NODE_EXEC_COLUMNS} FROM workflow_node_exec_v2 \
                 WHERE run_id = ?1 ORDER BY node_id ASC, attempt ASC"
            ))?;
            let rows = statement.query_map([run_id.as_str()], read_node_exec)?;
            let mut items = Vec::new();
            for row in rows {
                items.push(row?);
            }
            Ok(items)
        })
        .await
    }

    pub async fn approvals_v2(
        &self,
        run_id: &str,
    ) -> Result<Vec<WorkflowApprovalRecord>, StoreError> {
        let run_id = run_id.to_owned();
        self.with_connection(move |connection| {
            let mut statement = connection.prepare(&format!(
                "SELECT {APPROVAL_COLUMNS} FROM workflow_approvals_v2 \
                 WHERE run_id = ?1 ORDER BY requested_at ASC, id ASC"
            ))?;
            let rows = statement.query_map([run_id.as_str()], read_approval)?;
            let mut items = Vec::new();
            for row in rows {
                items.push(row?);
            }
            Ok(items)
        })
        .await
    }

    pub async fn artifacts_v2(
        &self,
        run_id: &str,
    ) -> Result<Vec<WorkflowArtifactRecord>, StoreError> {
        let run_id = run_id.to_owned();
        self.with_connection(move |connection| {
            let mut statement = connection.prepare(&format!(
                "SELECT {ARTIFACT_COLUMNS} FROM workflow_artifacts_v2 \
                 WHERE run_id = ?1 ORDER BY is_final DESC, created_at ASC, id ASC"
            ))?;
            let rows = statement.query_map([run_id.as_str()], read_artifact)?;
            let mut items = Vec::new();
            for row in rows {
                items.push(row?);
            }
            Ok(items)
        })
        .await
    }

    pub async fn trigger_log_by_source_v2(
        &self,
        workflow_id: &str,
        entry_node_id: &str,
        source_kind: &str,
        source_key: &str,
    ) -> Result<Option<WorkflowTriggerLogRecord>, StoreError> {
        let workflow_id = workflow_id.to_owned();
        let entry_node_id = entry_node_id.to_owned();
        let source_kind = source_kind.to_owned();
        let source_key = source_key.to_owned();
        self.with_connection(move |connection| {
            connection
                .query_row(
                    &format!(
                        "SELECT {TRIGGER_LOG_COLUMNS} FROM workflow_trigger_log_v2 \
                         WHERE workflow_id = ?1 AND entry_node_id = ?2 AND source_kind = ?3 AND source_key = ?4"
                    ),
                    params![workflow_id, entry_node_id, source_kind, source_key],
                    read_trigger_log,
                )
                .optional()
                .map_err(StoreError::from)
        })
        .await
    }

    pub async fn trigger_logs_v2(
        &self,
        workflow_id: Option<&str>,
        limit: u32,
    ) -> Result<Vec<WorkflowTriggerLogRecord>, StoreError> {
        let workflow_id = workflow_id.map(str::to_owned);
        let limit = i64::from(limit);
        self.with_connection(move |connection| {
            let mut statement = connection.prepare(&format!(
                "SELECT {TRIGGER_LOG_COLUMNS} FROM workflow_trigger_log_v2 \
                 WHERE (?1 IS NULL OR workflow_id = ?1) ORDER BY created_at DESC LIMIT ?2"
            ))?;
            let rows = statement.query_map(params![workflow_id.as_deref(), limit], read_trigger_log)?;
            let mut items = Vec::new();
            for row in rows {
                items.push(row?);
            }
            Ok(items)
        })
        .await
    }

    pub async fn board_tasks(&self) -> Result<Vec<BoardTaskRecord>, StoreError> {
        self.with_connection(|connection| {
            let mut statement = connection.prepare(&format!(
                "SELECT {BOARD_TASK_COLUMNS} FROM board_tasks ORDER BY updated_at DESC, id DESC"
            ))?;
            let rows = statement.query_map([], read_board_task)?;
            let mut items = Vec::new();
            for row in rows {
                items.push(row?);
            }
            Ok(items)
        })
        .await
    }

    pub async fn board_task(&self, id: &str) -> Result<Option<BoardTaskRecord>, StoreError> {
        let id = id.to_owned();
        self.with_connection(move |connection| {
            connection
                .query_row(
                    &format!("SELECT {BOARD_TASK_COLUMNS} FROM board_tasks WHERE id = ?1"),
                    [id.as_str()],
                    read_board_task,
                )
                .optional()
                .map_err(StoreError::from)
        })
        .await
    }

    /// 到期或漏过的未调度任务绑定：start_at 使用本地日期时间文本（YYYY-MM-DDTHH:MM）。
    pub async fn due_board_tasks(&self, now_local: &str) -> Result<Vec<BoardTaskRecord>, StoreError> {
        let now_local = now_local.to_owned();
        self.with_connection(move |connection| {
            let mut statement = connection.prepare(&format!(
                "SELECT {BOARD_TASK_COLUMNS} FROM board_tasks \
                 WHERE status = 'unscheduled' AND binding_kind = 'workflow' AND binding_id IS NOT NULL \
                   AND start_at IS NOT NULL AND start_at <> '' \
                   AND datetime(replace(start_at, 'T', ' ')) <= ?1 \
                 ORDER BY start_at ASC, id ASC"
            ))?;
            let rows = statement.query_map([now_local.as_str()], read_board_task)?;
            let mut items = Vec::new();
            for row in rows {
                items.push(row?);
            }
            Ok(items)
        })
        .await
    }
}
