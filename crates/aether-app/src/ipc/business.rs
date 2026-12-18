//! 业务码常量（**新增字段**，不改变 `IpcErrorCode` 32 枚举）。
//!
//! 来源与口径（ADR-029 v0.4 §4.3 / §16.2；ADR-018 附录 A-7）：
//! - JSON-RPC 错误的 `error.data.business_code` **只取本表 9 项**；
//! - `error.data.aether_code` **只取** [`super::error::IpcErrorCode`] 的 32 枚举
//!   （`IpcErrorCode::as_str()` 是唯一来源）；
//! - 前端判定顺序：`business_code`（若存在）→ `aether_code`；`message` 只用于展示；
//! - 内部 outcome 字符串（如 `already_running`）**不得**直接作为 `aether_code`
//!   或 `business_code`（ADR-029 §4.3）。
//!
//! 生成物一致性：`packages/protocol/src/error_codes.json` 的 `business` 集合必须与
//! [`BusinessCode::ALL`] 逐项一致（`pnpm verify:error-codes --business-set` 校验；
//! M9-03 起启用）。**本文件是该集合在 Rust 侧的唯一事实来源**，新增业务码必须
//! 同批更新 `scripts/ci/error-codes.mjs` 的 `BUSINESS_CODES` 登记表并走 ADR。

/// 业务码（9 项，冻结；新增须走 ADR 并同步生成器/JSON）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum BusinessCode {
    /// 会话在途/运行中，命令被拒（ADR-018 A-7；M5-01 `session_delete`/`session_workspace_assign`）。
    SessionBusy,
    /// 会话已暂停（ADR-018 A-7）。
    SessionPaused,
    /// 存储背压（D8；写队列 L2 阈值）。
    StorageBackpressure,
    /// 记忆冲突（ADR-018 A-7）。
    MemoryConflict,
    /// 权限票据不在待审批集合（`permission_resolve`）。
    PermissionNotPending,
    /// 数据目录 OS 独占锁获取失败（**M9-03**；ADR-029 §3.5/§4.3，退出码 20）。
    DataDirLocked,
    /// A4 同步盘/云目录拒绝启动（ADR-018 A-7；ADR-029 起为**致命**，退出码 21）。
    SyncDirBlocked,
    /// DB 无法打开（**M9-03**；ADR-029 §3.5；仅「无法打开」，不含 `quick_check` 失败）。
    DbOpenFailed,
    /// 已应用迁移 checksum 与内嵌文件不符（**M9-03**；ADR-029 §3.5/R11，致命 22）。
    SchemaChecksumMismatch,
    /// 工作流定义非法（**M10-01**/ADR-031 D-031-1；`invalid_value` + details）。
    WorkflowInvalidDefinition,
    /// 工作流不存在（M10-01/ADR-031）。
    WorkflowNotFound,
    /// 工作流定义版本冲突（M10-01/ADR-031 D-031-5）。
    WorkflowVersionConflict,
    /// 工作流运行不存在（M10-01/ADR-031）。
    WorkflowRunNotFound,
    /// 工作流仍有活动运行（M10-01/ADR-031）。
    WorkflowRunActive,
    /// 工作流运行不在活动状态（M10-01/ADR-031）。
    WorkflowRunNotActive,
    /// 工作流节点运行不存在（M10-01/ADR-031）。
    WorkflowNodeNotFound,
    /// 工作流节点不可重试（M10-01/ADR-031）。
    WorkflowNodeNotRetryable,
    /// 取消超时（M10-01/ADR-031 D-031-4；`internal`）。
    WorkflowCancelTimeout,
    /// 子 Agent 不存在（M10-02/ADR-032；`invalid_value`）。
    SubagentNotFound,
    /// 派生超限（深度/fan-out/并发/累计/context_refs；M10-02/ADR-032 D-032-2）。
    SubagentLimitExceeded,
    /// 子 Agent 上下文/权限/能力拒绝（M10-02/ADR-032 D-032-3）。
    SubagentContextRejected,
    /// 子 Agent 结果尚未就绪（M10-02/ADR-032 D-032-4）。
    SubagentResultNotReady,
    /// 子 Agent 处置冲突（终态重复 resolve/竞态；M10-02/ADR-032）。
    SubagentResolutionConflict,
    /// 父会话仍有子会话，拒绝删除（M10-02/ADR-032 D-032-5；`invalid_value`）。
    SessionHasChildren,
    /// 导入格式/版本/字段非法（**M10-04**/ADR-034 D-034-1；`invalid_format`）。
    ImportInvalidFormat,
    /// 导入 manifest 行数/哈希不一致（M10-04/ADR-034；`invalid_value`）。
    ImportChecksumMismatch,
    /// `preserve` 模式 ID 冲突（M10-04/ADR-034 D-034-3；`invalid_value` + details）。
    ImportConflict,
    /// 导入文件/行/空间超限（M10-04/ADR-034 D-034-1/D-034-2；`too_large`）。
    ImportTooLarge,
    /// 导入已取消（M10-04/ADR-034 D-034-2；`invalid_value`）。
    ImportCancelled,
    /// 导入作业不存在（M10-04/ADR-034 D-034-4；`invalid_value`）。
    ImportJobNotFound,
    /// 导入作业不在活动状态（M10-04/ADR-034 D-034-4；`invalid_value`）。
    ImportJobNotActive,
    /// 附件类型/能力不支持（**M10-05**/ADR-035 D-035-1/D-035-4；`invalid_value`）。
    AttachmentTypeUnsupported,
    /// 附件超过单文件/总量/像素限额（M10-05/ADR-035；`too_large`）。
    AttachmentTooLarge,
    /// 附件数量/单消息条数超限（M10-05/ADR-035；`out_of_range`）。
    AttachmentLimitExceeded,
    /// 附件存储失败（M10-05/ADR-035 D-035-2/D-035-6；`internal`）。
    AttachmentStorageFailed,
    /// SSH 主机不可达/超时（**ADR-045**；`internal`）。
    WorkspaceSshUnreachable,
    /// SSH 认证失败（ADR-045；`permission_denied`/`invalid_value`）。
    WorkspaceSshAuthFailed,
    /// SSH 主机密钥不一致（ADR-045；`permission_denied`）。
    WorkspaceSshHostKeyMismatch,
    /// SSH 工作区远端 root 不存在（ADR-045；`invalid_value`）。
    WorkspaceSshRootMissing,
    /// 远端 adapter-host 缺失或版本不匹配（ADR-045；`invalid_value`）。
    WorkspaceSshRuntimeMissing,
    /// Grok Build CLI 缺失/ACP 不可用（ADR-046；`core_not_ready`）。
    RuntimeCliMissing,
    /// Grok Build CLI 未登录（ADR-046；`invalid_value`）。
    RuntimeAuthRequired,
    TrustRequired,
    TrustStale,
    ExtensionUnsupported,
    LinkConflict,
    UpdateConflict,
    UpdateInProgress,
    UpdateRolledBack,
    NotUserControllable,
}

impl BusinessCode {
    /// 全部业务码（顺序 = `error_codes.json` 的 `business` 顺序 = ADR-018 A-7 登记顺序）。
    pub const ALL: [Self; 50] = [
        Self::SessionBusy,
        Self::SessionPaused,
        Self::StorageBackpressure,
        Self::MemoryConflict,
        Self::PermissionNotPending,
        Self::DataDirLocked,
        Self::SyncDirBlocked,
        Self::DbOpenFailed,
        Self::SchemaChecksumMismatch,
        Self::WorkflowInvalidDefinition,
        Self::WorkflowNotFound,
        Self::WorkflowVersionConflict,
        Self::WorkflowRunNotFound,
        Self::WorkflowRunActive,
        Self::WorkflowRunNotActive,
        Self::WorkflowNodeNotFound,
        Self::WorkflowNodeNotRetryable,
        Self::WorkflowCancelTimeout,
        Self::SubagentNotFound,
        Self::SubagentLimitExceeded,
        Self::SubagentContextRejected,
        Self::SubagentResultNotReady,
        Self::SubagentResolutionConflict,
        Self::SessionHasChildren,
        Self::ImportInvalidFormat,
        Self::ImportChecksumMismatch,
        Self::ImportConflict,
        Self::ImportTooLarge,
        Self::ImportCancelled,
        Self::ImportJobNotFound,
        Self::ImportJobNotActive,
        Self::AttachmentTypeUnsupported,
        Self::AttachmentTooLarge,
        Self::AttachmentLimitExceeded,
        Self::AttachmentStorageFailed,
        Self::WorkspaceSshUnreachable,
        Self::WorkspaceSshAuthFailed,
        Self::WorkspaceSshHostKeyMismatch,
        Self::WorkspaceSshRootMissing,
        Self::WorkspaceSshRuntimeMissing,
        Self::RuntimeCliMissing,
        Self::RuntimeAuthRequired,
        Self::TrustRequired,
        Self::TrustStale,
        Self::ExtensionUnsupported,
        Self::LinkConflict,
        Self::UpdateConflict,
        Self::UpdateInProgress,
        Self::UpdateRolledBack,
        Self::NotUserControllable,
    ];

    /// 线上取值（snake_case；`data.business_code` 唯一来源）。
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::SessionBusy => "session_busy",
            Self::SessionPaused => "session_paused",
            Self::StorageBackpressure => "storage_backpressure",
            Self::MemoryConflict => "memory_conflict",
            Self::PermissionNotPending => "permission_not_pending",
            Self::DataDirLocked => "data_dir_locked",
            Self::SyncDirBlocked => "sync_dir_blocked",
            Self::DbOpenFailed => "db_open_failed",
            Self::SchemaChecksumMismatch => "schema_checksum_mismatch",
            Self::WorkflowInvalidDefinition => "workflow_invalid_definition",
            Self::WorkflowNotFound => "workflow_not_found",
            Self::WorkflowVersionConflict => "workflow_version_conflict",
            Self::WorkflowRunNotFound => "workflow_run_not_found",
            Self::WorkflowRunActive => "workflow_run_active",
            Self::WorkflowRunNotActive => "workflow_run_not_active",
            Self::WorkflowNodeNotFound => "workflow_node_not_found",
            Self::WorkflowNodeNotRetryable => "workflow_node_not_retryable",
            Self::WorkflowCancelTimeout => "workflow_cancel_timeout",
            Self::SubagentNotFound => "subagent_not_found",
            Self::SubagentLimitExceeded => "subagent_limit_exceeded",
            Self::SubagentContextRejected => "subagent_context_rejected",
            Self::SubagentResultNotReady => "subagent_result_not_ready",
            Self::SubagentResolutionConflict => "subagent_resolution_conflict",
            Self::SessionHasChildren => "session_has_children",
            Self::ImportInvalidFormat => "import_invalid_format",
            Self::ImportChecksumMismatch => "import_checksum_mismatch",
            Self::ImportConflict => "import_conflict",
            Self::ImportTooLarge => "import_too_large",
            Self::ImportCancelled => "import_cancelled",
            Self::ImportJobNotFound => "import_job_not_found",
            Self::ImportJobNotActive => "import_job_not_active",
            Self::AttachmentTypeUnsupported => "attachment_type_unsupported",
            Self::AttachmentTooLarge => "attachment_too_large",
            Self::AttachmentLimitExceeded => "attachment_limit_exceeded",
            Self::AttachmentStorageFailed => "attachment_storage_failed",
            Self::WorkspaceSshUnreachable => "workspace_ssh_unreachable",
            Self::WorkspaceSshAuthFailed => "workspace_ssh_auth_failed",
            Self::WorkspaceSshHostKeyMismatch => "workspace_ssh_host_key_mismatch",
            Self::WorkspaceSshRootMissing => "workspace_ssh_root_missing",
            Self::WorkspaceSshRuntimeMissing => "workspace_ssh_runtime_missing",
            Self::RuntimeCliMissing => "runtime_cli_missing",
            Self::RuntimeAuthRequired => "runtime_auth_required",
            Self::TrustRequired => "trust_required",
            Self::TrustStale => "trust_stale",
            Self::ExtensionUnsupported => "extension_unsupported",
            Self::LinkConflict => "link_conflict",
            Self::UpdateConflict => "update_conflict",
            Self::UpdateInProgress => "update_in_progress",
            Self::UpdateRolledBack => "update_rolled_back",
            Self::NotUserControllable => "not_user_controllable",
        }
    }

    /// 由线上取值反解（诊断/测试；未知值返回 `None`）。
    pub fn from_wire(value: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|code| code.as_str() == value)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn business_codes_are_frozen_unique_snake_case_values() {
        // ADR-018 A-7 的 9 项 + M10-01/ADR-031 的 9 项编排业务码 + M10-02/ADR-032 的 6 项
        // + M10-04/ADR-034 的 7 项导入业务码 + M10-05/ADR-035 的 4 项附件业务码。
        assert_eq!(BusinessCode::ALL.len(), 50, "业务码 42 项");
        let mut values: Vec<&str> = BusinessCode::ALL.iter().map(|code| code.as_str()).collect();
        values.sort_unstable();
        values.dedup();
        assert_eq!(values.len(), 50, "业务码取值必须唯一");
        for code in BusinessCode::ALL {
            let text = code.as_str();
            assert!(
                text.chars()
                    .all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '_'),
                "业务码必须是 snake_case：{text}"
            );
            assert_eq!(BusinessCode::from_wire(text), Some(code));
        }
        assert_eq!(BusinessCode::from_wire("already_running"), None);
    }

    #[test]
    fn m9_03_bootstrap_codes_are_registered() {
        // M9-03 DoD-5：四类致命启动检查必须有稳定业务码。
        for expected in [
            "data_dir_locked",
            "sync_dir_blocked",
            "db_open_failed",
            "schema_checksum_mismatch",
        ] {
            assert!(
                BusinessCode::from_wire(expected).is_some(),
                "缺少业务码 {expected}"
            );
        }
    }
}
