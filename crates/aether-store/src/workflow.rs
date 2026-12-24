//! 工作流定义存储（设计 v1.1）：仅保留新版 `workflows` 定义表，硬删除且有活动运行保护。
//!
//! 旧版 v1 定义/运行/节点台账表及 `WorkflowCommand` 运行写入路径已移除；运行状态、
//! 节点尝试、审批、产物与看板均由 `workflow_v2` 负责。

use rusqlite::{params, Connection, OptionalExtension, Row};

use crate::error::StoreError;
use crate::ops::{txn_failed, StoreOutcome};
use crate::write_queue::ReadPool;

/// `workflows` 行（新版显式图定义）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkflowRecord {
    pub id: String,
    pub name: String,
    pub description: Option<String>,
    pub version: i64,
    pub definition: String,
    pub is_template: bool,
    pub created_at: i64,
    pub updated_at: i64,
}

/// 工作流定义写命令（经 [`crate::WriteQueue::execute`] 串行执行）。
#[derive(Debug, Clone, PartialEq)]
pub enum WorkflowCommand {
    InsertWorkflow {
        workflow: WorkflowRecord,
    },
    /// 版本条件更新：`expected_version` 不匹配返回 [`StoreOutcome::WorkflowVersionConflict`]。
    UpdateWorkflow {
        workflow: WorkflowRecord,
        expected_version: i64,
    },
    /// 硬删除定义及全部派生索引、运行相关数据，解除看板绑定与运行链接。
    /// 仍有活动运行返回 [`StoreOutcome::WorkflowRunActive`] 且不修改任何行。
    DeleteWorkflow {
        id: String,
        updated_at: i64,
    },
}

pub(crate) fn apply_command(
    connection: &mut Connection,
    command: &WorkflowCommand,
) -> Result<StoreOutcome, StoreError> {
    match command {
        WorkflowCommand::InsertWorkflow { workflow } => {
            let transaction = connection.transaction().map_err(txn_failed)?;
            transaction
                .execute(
                    "INSERT INTO workflows (id, name, description, version, definition, is_template, \
                     created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                    params![
                        workflow.id,
                        workflow.name,
                        workflow.description,
                        workflow.version,
                        workflow.definition,
                        i64::from(workflow.is_template),
                        workflow.created_at,
                        workflow.updated_at,
                    ],
                )
                .map_err(txn_failed)?;
            transaction.commit().map_err(txn_failed)?;
            Ok(StoreOutcome::Applied { affected: 1 })
        }
        WorkflowCommand::UpdateWorkflow {
            workflow,
            expected_version,
        } => {
            let transaction = connection.transaction().map_err(txn_failed)?;
            let affected = transaction
                .execute(
                    "UPDATE workflows SET name = ?1, description = ?2, version = ?3, definition = ?4, \
                     is_template = ?5, updated_at = ?6 \
                     WHERE id = ?7 AND version = ?8",
                    params![
                        workflow.name,
                        workflow.description,
                        workflow.version,
                        workflow.definition,
                        i64::from(workflow.is_template),
                        workflow.updated_at,
                        workflow.id,
                        expected_version,
                    ],
                )
                .map_err(txn_failed)?;
            transaction.commit().map_err(txn_failed)?;
            if affected == 0 {
                Ok(StoreOutcome::WorkflowVersionConflict)
            } else {
                Ok(StoreOutcome::Applied { affected })
            }
        }
        WorkflowCommand::DeleteWorkflow { id, updated_at } => {
            let transaction = connection.transaction().map_err(txn_failed)?;
            let active: i64 = transaction
                .query_row(
                    "SELECT COUNT(*) FROM workflow_runs_v2 \
                     WHERE workflow_id = ?1 AND status IN ('queued','preparing','running','waiting_approval','cancelling')",
                    [id.as_str()],
                    |row| row.get(0),
                )
                .map_err(txn_failed)?;
            if active > 0 {
                transaction.commit().map_err(txn_failed)?;
                return Ok(StoreOutcome::WorkflowRunActive {
                    runs: u64::try_from(active).unwrap_or(u64::MAX),
                });
            }
            transaction
                .execute(
                    "UPDATE board_tasks SET binding_kind = NULL, binding_id = NULL, binding_name = NULL, \
                       binding_entry_node_id = NULL, version = version + 1, updated_at = ?2 \
                     WHERE binding_kind = 'workflow' AND binding_id = ?1",
                    params![id.as_str(), updated_at],
                )
                .map_err(txn_failed)?;
            transaction
                .execute(
                    "UPDATE board_tasks SET current_run_id = NULL, last_run_id = NULL, \
                       version = version + 1, updated_at = ?2 \
                     WHERE current_run_id IN (SELECT id FROM workflow_runs_v2 WHERE workflow_id = ?1) \
                        OR last_run_id IN (SELECT id FROM workflow_runs_v2 WHERE workflow_id = ?1)",
                    params![id.as_str(), updated_at],
                )
                .map_err(txn_failed)?;
            transaction
                .execute(
                    "DELETE FROM workflow_triggers_v2 WHERE workflow_id = ?1",
                    [id.as_str()],
                )
                .map_err(txn_failed)?;
            transaction
                .execute(
                    "DELETE FROM workflow_trigger_log_v2 WHERE workflow_id = ?1",
                    [id.as_str()],
                )
                .map_err(txn_failed)?;
            transaction
                .execute(
                    "DELETE FROM workflow_runs_v2 WHERE workflow_id = ?1",
                    [id.as_str()],
                )
                .map_err(txn_failed)?;
            let affected = transaction
                .execute("DELETE FROM workflows WHERE id = ?1", [id.as_str()])
                .map_err(txn_failed)?;
            transaction.commit().map_err(txn_failed)?;
            Ok(StoreOutcome::Applied { affected })
        }
    }
}

fn read_workflow_row(row: &Row<'_>) -> rusqlite::Result<WorkflowRecord> {
    Ok(WorkflowRecord {
        id: row.get(0)?,
        name: row.get(1)?,
        description: row.get(2)?,
        version: row.get(3)?,
        definition: row.get(4)?,
        is_template: row.get::<_, i64>(5)? != 0,
        created_at: row.get(6)?,
        updated_at: row.get(7)?,
    })
}

const WORKFLOW_COLUMNS: &str =
    "id, name, description, version, definition, is_template, created_at, updated_at";

impl ReadPool {
    /// 按 id 读取工作流（`include_deleted` 保留为兼容参数；新版无软删除）。
    pub async fn workflow(
        &self,
        workflow_id: &str,
        _include_deleted: bool,
    ) -> Result<Option<WorkflowRecord>, StoreError> {
        let id = workflow_id.to_owned();
        self.with_connection(move |connection| {
            connection
                .query_row(
                    &format!("SELECT {WORKFLOW_COLUMNS} FROM workflows WHERE id = ?1"),
                    [id.as_str()],
                    read_workflow_row,
                )
                .optional()
                .map_err(StoreError::from)
        })
        .await
    }

    /// 工作流列表（默认排除模板）。
    pub async fn workflows(
        &self,
        include_templates: bool,
        limit: u32,
        offset: u64,
    ) -> Result<Vec<WorkflowRecord>, StoreError> {
        let limit = i64::from(limit);
        let offset = i64::try_from(offset).unwrap_or(i64::MAX);
        self.with_connection(move |connection| {
            let mut statement = connection.prepare(&format!(
                "SELECT {WORKFLOW_COLUMNS} FROM workflows \
                 WHERE (?1 = 1 OR is_template = 0) \
                 ORDER BY updated_at DESC, id DESC LIMIT ?2 OFFSET ?3"
            ))?;
            let rows = statement.query_map(
                params![i64::from(include_templates), limit, offset],
                read_workflow_row,
            )?;
            let mut workflows = Vec::new();
            for row in rows {
                workflows.push(row?);
            }
            Ok(workflows)
        })
        .await
    }

    /// 工作流总数（与 [`Self::workflows`] 同过滤条件）。
    pub async fn workflow_count(&self, include_templates: bool) -> Result<u64, StoreError> {
        self.with_connection(move |connection| {
            let count: i64 = connection.query_row(
                "SELECT COUNT(*) FROM workflows WHERE (?1 = 1 OR is_template = 0)",
                [i64::from(include_templates)],
                |row| row.get(0),
            )?;
            Ok(u64::try_from(count).unwrap_or(u64::MAX))
        })
        .await
    }
}
