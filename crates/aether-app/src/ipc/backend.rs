//! IPC 命令后端接口（M1-08：仅框架，实现随里程碑落地）。
//!
//! 命令层职责固定为：严格解析 → 语义校验 → 调用 [`IpcBackend`]。校验失败时后端
//! 方法不会被调用（不落库、不透传下游）。M2/M3 将提供实现该 trait 的真实后端
//! （aether-control / aether-store），命令签名与错误契约保持不变。

use std::path::Path;

use serde_json::Value;

use super::extension_dto::*;
use super::dto::{
    AppRestartRequest, ApprovalListPendingRequest, ApprovalResolveRequest, ArchiveExportRequest,
    ArtifactAddRequest, ArtifactRemoveRequest, ArtifactsListRequest, AttachmentAddRequest,
    AttachmentListRequest, AttachmentRemoveRequest, AuditExportRequest, AuditQueryRequest,
    BackupCreateRequest, BackupRestoreRequest, BotDelegationConfirmRequest,
    BotDelegationPendingRequest, BotDeleteRequest, BotDuplicateRequest, BotIdRequest,
    BotImportRequest, BotMemoryGetRequest, BotMemoryUndoRequest, BotMemoryUpdateRequest,
    BotMemoryWriteConfirmRequest, BotMemoryWritePendingRequest, BotSaveRequest, BotsListRequest,
    ExportDiagnosticsRequest, ImportCancelRequest, ImportRequest, ImportStatusRequest,
    MessagesPageRequest, PermissionResolveRequest, PermissionsPendingRequest, PresetAddRequest,
    PresetDeleteRequest, PresetUpdateRequest, PresetsListRequest, ProviderCreateRequest,
    ProviderDeleteRequest, ProviderModelAddRequest, ProviderModelToggleRequest,
    ProviderModelsFetchRequest, ProviderTestRequest, ProviderToggleRequest, ProviderUpdateRequest,
    ProvidersListRequest, QueueListRequest, RuleAddRequest, RuleDeleteRequest, RuleToggleRequest,
    RuleUpdateRequest, RunRetryRequest, RuntimeAuthLoginRequest, RuntimeDisableRequest,
    RuntimeEnableRequest, RuntimeListToolsRequest, RuntimeModelsFetchRequest, RuntimeRetryRequest,
    RuntimesListRequest, SessionCreateRequest, SessionDeleteRequest, SessionExportRequest,
    SessionIdRequest, SessionListRequest, SessionPermissionModeSetRequest, SessionRenameRequest,
    SessionSearchRequest, SessionSendRequest, SessionWorkspaceAssignRequest, SettingsGetRequest,
    SettingsSetRequest, SshServerIdRequest, SshServerListDirRequest, SshServerListRequest,
    SshServerSaveRequest, SshServerWorkspaceAddRequest, SubagentCancelRequest, SubagentListRequest,
    SubagentResolveRequest, SubagentResultGetRequest, SubagentSpawnRequest, WorkflowCreateRequest,
    WorkflowApprovalResolveRequest, WorkflowDeleteRequest, WorkflowIdRequest, WorkflowImportRequest,
    WorkflowListRequest, WorkflowNodeRetryRequest, WorkflowRunCancelRequest,
    WorkflowRunDeleteRequest,
    WorkflowRunChangesRequest, WorkflowRunGetRequest, WorkflowRunListRequest, WorkflowRunRequest,
    WorkflowRunWorktreeRequest, WorkflowTestRunRequest, WorkflowUpdateRequest,
    WorkflowArtifactExportRequest, WorkflowPlanRequest,
    WorkspaceCreateRequest, BoardTaskDeleteRequest, BoardTaskListRequest, BoardTaskMigrateRequest,
    BoardTaskMoveRequest, BoardTaskSaveRequest, WorkspaceDeleteRequest, WorkspaceSetRequest,
    WorkspaceSshProbeRequest, WorkspaceUpdateRequest, WorkspacesListRequest,
};
use super::error::IpcError;
use super::path::ArtifactPath;

/// 命令后端：默认实现全部返回 `not_implemented`（供未接线阶段使用）。
pub trait IpcBackend: Send + Sync + 'static {
    fn runtimes_list(&self, _request: &RuntimesListRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("runtimes_list"))
    }

    /// ADR-007 决策 1：核心健康查询（无参数；`HealthReport`；不落库、不产生事件）。
    ///
    /// 真实实现归属 M2-07：映射 `EventPipeline::health()` 的 `storage_state` /
    /// `write_queue_depth` 与监督器 runtime 摘要；默认未接线返回 `not_implemented`。
    fn health(&self) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("health"))
    }

    /// M10-07/ADR-037：队列位置/等待原因/优先级查询。
    fn queue_list(&self, _request: &QueueListRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("queue_list"))
    }

    fn session_list(&self, _request: &SessionListRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("session_list"))
    }

    /// M7-07/ADR-025 §2.1-2：会话全文检索（标题 + 消息正文；FTS5 短语查询）。
    fn session_search(&self, _request: &SessionSearchRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("session_search"))
    }

    /// M7-07/ADR-025 §2.1-3：会话改名（单写队列 + `session.updated`）。
    fn session_rename(&self, _request: &SessionRenameRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("session_rename"))
    }

    /// M7-07/ADR-025 §2.1-4：硬删除会话（在途/待审批 → `session_busy`）。
    fn session_delete(&self, _request: &SessionDeleteRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("session_delete"))
    }

    fn session_create(&self, _request: &SessionCreateRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("session_create"))
    }

    fn session_send(&self, _request: &SessionSendRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("session_send"))
    }

    fn session_interrupt(&self, _request: &SessionIdRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("session_interrupt"))
    }

    /// M7-03/ADR-017：暂停会话（核心层受控中断 + 能力门 `pause_resume`；
    /// 未声明 → `pause_unsupported`，不产生假暂停）。
    fn session_pause(&self, _request: &SessionIdRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("session_pause"))
    }

    /// M7-03/ADR-017：恢复会话（有暂停标记 → 重放 `paused → running`；无标记 →
    /// `paused → idle`）。
    fn session_resume(&self, _request: &SessionIdRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("session_resume"))
    }

    fn session_dispose(&self, _request: &SessionIdRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("session_dispose"))
    }

    fn messages_page(&self, _request: &MessagesPageRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("messages_page"))
    }

    fn permissions_pending(&self, _request: &PermissionsPendingRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("permissions_pending"))
    }

    fn permission_resolve(&self, _request: &PermissionResolveRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("permission_resolve"))
    }

    /// M6-01/ADR-018：设置会话级权限模式（`read_only` / `workspace_write` /
    /// `danger_full_access`；档位为判定权威入参，仅影响后续工具调用决策）。
    fn session_permission_mode_set(
        &self,
        _request: &SessionPermissionModeSetRequest,
    ) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("session_permission_mode_set"))
    }

    /// M6-01/ADR-019：用户自定义权限规则清单（无参数；按创建时间升序）。
    fn rules_list(&self) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("rules_list"))
    }

    /// M6-01/ADR-019：新增权限规则（形态校验 + canonicalize；非法拒绝且不落库）。
    fn rule_add(&self, _request: &RuleAddRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("rule_add"))
    }

    /// M6-01/ADR-019：更新权限规则（`rule_id` 不存在 → `rule_not_found`）。
    fn rule_update(&self, _request: &RuleUpdateRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("rule_update"))
    }

    /// M6-01/ADR-019：删除权限规则（`rule_id` 不存在 → `rule_not_found`）。
    fn rule_delete(&self, _request: &RuleDeleteRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("rule_delete"))
    }

    /// M6-01/ADR-019：启用/停用权限规则（`rule_id` 不存在 → `rule_not_found`）。
    fn rule_toggle(&self, _request: &RuleToggleRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("rule_toggle"))
    }

    fn settings_get(&self, _request: &SettingsGetRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("settings_get"))
    }

    fn settings_set(&self, _request: &SettingsSetRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("settings_set"))
    }

    /// ADR-004/D13：手动备份（保留 10）；`canonical_target_dir` 为外部目标目录的
    /// canonicalize 结果（`None` = 应用默认 `backups` 目录）。
    fn backup_create(
        &self,
        _request: &BackupCreateRequest,
        _canonical_target_dir: Option<&Path>,
    ) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("backup_create"))
    }

    /// ADR-004：无参数；返回内部备份清单（M3-04 落地；M5-02 增 `auto` 段）。
    fn backup_list(&self) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("backup_list"))
    }

    /// M5-02（内部接线，非 IPC 命令）：自动备份运行状态（诊断包 `backup_auto` 段）。
    ///
    /// 默认 `None` = 未接线（降级启动/无调度器）；`Some(status)` 由
    /// `BackupControlBackend` 提供（`backup_list.auto` 的超集：含补备标记与耗时/体积）。
    fn backup_auto_status(&self) -> Result<Option<Value>, IpcError> {
        Ok(None)
    }

    /// ADR-004/D13：恢复七步；`canonical_external_path` 为外部候选的 canonicalize 结果。
    fn backup_restore(
        &self,
        _request: &BackupRestoreRequest,
        _canonical_external_path: Option<&Path>,
    ) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("backup_restore"))
    }

    /// ADR-004：显式 confirm 后复用 D2 关闭序列重启（M3-06 落地）。
    fn app_restart(&self, _request: &AppRestartRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("app_restart"))
    }

    /// ADR-004/M3-06：仅终态 run 可重试；重放按 M1-11 恢复模式（Mode R/N）。
    fn run_retry(&self, _request: &RunRetryRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("run_retry"))
    }

    /// ADR-004/M1-10：仅 `disabled + start_failed` 可用。
    fn runtime_retry(&self, _request: &RuntimeRetryRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("runtime_retry"))
    }

    /// ADR-004/M1-10：仅 `disabled` 可用；`untrusted`/`version_mismatch` 需先修复。
    fn runtime_enable(&self, _request: &RuntimeEnableRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("runtime_enable"))
    }

    /// ADR-046：Grok Build 设备码登录（本地/SSH 工作区）。
    fn runtime_auth_login(&self, _request: &RuntimeAuthLoginRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("runtime_auth_login"))
    }

    /// ADR-046：Grok Build 账号模型清单（本地/SSH 工作区）。
    fn runtime_models_fetch(
        &self,
        _request: &RuntimeModelsFetchRequest,
    ) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("runtime_models_fetch"))
    }

    /// M7-01/ADR-015：运行期禁用官方适配器；在途未确认 → `runtime_busy`；
    /// 确认后偏好先写、`→ disabled + user_disabled`、受控终止（整树回收）。
    fn runtime_disable(&self, _request: &RuntimeDisableRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("runtime_disable"))
    }

    /// ADR-004/D14：绑定/切换工作区；`canonical_root_path` 为 root_path 的 canonicalize 结果。
    fn workspace_set(
        &self,
        _request: &WorkspaceSetRequest,
        _canonical_root_path: Option<&Path>,
    ) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("workspace_set"))
    }

    /// M7-08/ADR-026 §2.1-1：工作区树清单（工作区 + 会话计数；未分配会话以合成组
    /// 「默认（数据目录）」呈现，不建 `workspaces` 行）。
    fn workspaces_list(&self, _request: &WorkspacesListRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("workspaces_list"))
    }

    /// M7-08/ADR-026 §2.1-1：新建工作区（canonicalize + 存在目录 + 同步盘拒绝 +
    /// 同根路径唯一性）；`canonical_root_path` 为命令层校验结果。
    fn workspace_create(
        &self,
        _request: &WorkspaceCreateRequest,
        _canonical_root_path: &Path,
    ) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("workspace_create"))
    }

    /// ADR-045：SSH 连接/认证/系统探测/root 校验/远端运行时检查（不落库）。
    fn workspace_ssh_probe(&self, _request: &WorkspaceSshProbeRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("workspace_ssh_probe"))
    }

    /// SSH server registry: list saved servers.
    fn ssh_server_list(&self, _request: &SshServerListRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("ssh_server_list"))
    }

    /// SSH server registry: login/probe and save server metadata + keychain credential.
    fn ssh_server_save(&self, _request: &SshServerSaveRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("ssh_server_save"))
    }

    /// SSH server registry: delete server (blocked while workspaces still reference it).
    fn ssh_server_delete(&self, _request: &SshServerIdRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("ssh_server_delete"))
    }

    /// SSH server registry: add a remote workspace path under a saved server.
    fn ssh_server_workspace_add(
        &self,
        _request: &SshServerWorkspaceAddRequest,
    ) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("ssh_server_workspace_add"))
    }

    /// SSH server registry: browse remote directories under a saved server.
    fn ssh_server_list_dir(
        &self,
        _request: &SshServerListDirRequest,
    ) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("ssh_server_list_dir"))
    }

    /// ADR-045 内部辅助（**不是命令**）：SSH 工作区创建流程（探测 + 默认安装 + 落库）。
    fn workspace_create_ssh(&self, _request: &WorkspaceCreateRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("workspace_create_ssh"))
    }

    /// M7-08/ADR-026 §2.1-1：工作区改名（`root_path` 不可变；查无 → `workspace_not_found`）。
    fn workspace_update(&self, _request: &WorkspaceUpdateRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("workspace_update"))
    }

    /// M7-08/ADR-026 §2.1-1：删除工作区（存在会话引用 → `workspace_in_use`；
    /// 只删行、不删磁盘文件；写审计）。
    fn workspace_delete(&self, _request: &WorkspaceDeleteRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("workspace_delete"))
    }

    /// M7-08/ADR-026 §2.1-1：会话改派工作区（在途 → `session_busy`；记忆注入源切换；
    /// **权限基准不重算**——R15/不变量 11）。
    fn session_workspace_assign(
        &self,
        _request: &SessionWorkspaceAssignRequest,
    ) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("session_workspace_assign"))
    }

    /// ADR-010/M3-09：会话引用清单（按 `created_at` 升序；不存在会话 → `invalid_value`）。
    fn artifacts_list(&self, _request: &ArtifactsListRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("artifacts_list"))
    }

    /// ADR-010/M3-09：登记会话引用；`resolved` 为命令层 canonicalize + 探测结果
    /// （失败已在命令层以 `artifact_path_rejected` 拒绝）。
    fn artifact_add(
        &self,
        _request: &ArtifactAddRequest,
        _resolved: &ArtifactPath,
    ) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("artifact_add"))
    }

    /// ADR-010/M3-09：删除会话引用（不存在 → 幂等 `{ removed: false }`）。
    fn artifact_remove(&self, _request: &ArtifactRemoveRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("artifact_remove"))
    }

    /// M10-05/ADR-035：附件采集（`resolved` 为命令层 canonicalize 结果）。
    fn attachment_add(
        &self,
        _request: &AttachmentAddRequest,
        _resolved: &std::path::Path,
    ) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("attachment_add"))
    }

    /// M10-05/ADR-035：会话附件元数据清单。
    fn attachment_list(&self, _request: &AttachmentListRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("attachment_list"))
    }

    /// M10-05/ADR-035：删除附件元数据（幂等）。
    fn attachment_remove(&self, _request: &AttachmentRemoveRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("attachment_remove"))
    }

    /// ADR-010/M3-11：供应商与模型清单（无参数；**不含 `api_key` 本体**，
    /// 以 `api_key_ref` 引用呈现；按 `created_at` 升序）。
    fn providers_list(&self, _request: &ProvidersListRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("providers_list"))
    }

    /// ADR-010/M3-11：新建供应商；`api_key` 非空 → 经 `aether-security` 写 keyring
    /// （A3 降级走加密文件）→ 返回/落库 `api_key_ref`。
    fn provider_create(&self, _request: &ProviderCreateRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("provider_create"))
    }

    /// ADR-010/M3-11：整体更新（`type` 不可改；`api_key` 三态）。
    fn provider_update(&self, _request: &ProviderUpdateRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("provider_update"))
    }

    /// ADR-010/M3-11：删除供应商（内置 → `builtin_provider_undeletable`）。
    fn provider_delete(&self, _request: &ProviderDeleteRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("provider_delete"))
    }

    /// ADR-010/M3-11：快速启用/停用（内置可停用）。
    fn provider_toggle(&self, _request: &ProviderToggleRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("provider_toggle"))
    }

    /// ADR-010/M3-11：新增模型（默认启用；重复 `(provider_id, model_id)` → `invalid_value`）。
    fn provider_model_add(&self, _request: &ProviderModelAddRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("provider_model_add"))
    }

    /// ADR-010/M3-11：模型启用/停用（不存在 → `provider_model_not_found`）。
    fn provider_model_toggle(
        &self,
        _request: &ProviderModelToggleRequest,
    ) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("provider_model_toggle"))
    }

    /// M7-09/ADR-026：Agent 预设清单（无参数；内置在前、创建时间升序）。
    fn presets_list(&self, _request: &PresetsListRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("presets_list"))
    }

    /// M7-09/ADR-026：新增自定义预设（名称 ≤64 字符、提示词 ≤32KiB）。
    fn preset_add(&self, _request: &PresetAddRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("preset_add"))
    }

    /// M7-09/ADR-026：更新预设（内置可编辑；`preset_id` 不存在 → `preset_not_found`）。
    fn preset_update(&self, _request: &PresetUpdateRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("preset_update"))
    }

    /// M7-09/ADR-026：删除预设（内置 → `builtin_preset_undeletable`）。
    fn preset_delete(&self, _request: &PresetDeleteRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("preset_delete"))
    }

    // ===== ADR-047：Bot 模式命令面 =====

    fn bots_list(&self, _request: &BotsListRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("bots_list"))
    }

    fn bot_save(&self, _request: &BotSaveRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("bot_save"))
    }

    fn bot_duplicate(&self, _request: &BotDuplicateRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("bot_duplicate"))
    }

    fn bot_delete(&self, _request: &BotDeleteRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("bot_delete"))
    }

    fn bot_export(&self, _request: &BotIdRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("bot_export"))
    }

    fn bot_import_preview(&self, _request: &BotImportRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("bot_import_preview"))
    }

    fn bot_import_confirm(&self, _request: &BotImportRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("bot_import_confirm"))
    }

    fn bot_memory_get(&self, _request: &BotMemoryGetRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("bot_memory_get"))
    }

    fn bot_memory_update(&self, _request: &BotMemoryUpdateRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("bot_memory_update"))
    }

    fn bot_memory_undo(&self, _request: &BotMemoryUndoRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("bot_memory_undo"))
    }

    fn runtime_list_tools(&self, _request: &RuntimeListToolsRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("runtime_list_tools"))
    }

    fn approval_list_pending(
        &self,
        _request: &ApprovalListPendingRequest,
    ) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("approval_list_pending"))
    }

    fn approval_resolve(&self, _request: &ApprovalResolveRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("approval_resolve"))
    }

    fn bot_delegation_pending(
        &self,
        _request: &BotDelegationPendingRequest,
    ) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("bot_delegation_pending"))
    }

    fn bot_delegation_confirm(
        &self,
        _request: &BotDelegationConfirmRequest,
    ) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("bot_delegation_confirm"))
    }

    fn bot_memory_write_pending(
        &self,
        _request: &BotMemoryWritePendingRequest,
    ) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("bot_memory_write_pending"))
    }

    fn bot_memory_write_confirm(
        &self,
        _request: &BotMemoryWriteConfirmRequest,
    ) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("bot_memory_write_confirm"))
    }

    /// M7-06/ADR-024：供应商连通性测试（真实网络请求；总超时 10s / 连接 5s；
    /// 五路径错误映射见 ADR-024 §2.1-3）。
    fn provider_test(&self, _request: &ProviderTestRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("provider_test"))
    }

    /// M7-06/ADR-024：从供应商获取模型列表（归一化 + 幂等 upsert）。
    fn provider_models_fetch(
        &self,
        _request: &ProviderModelsFetchRequest,
    ) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("provider_models_fetch"))
    }

    fn export_diagnostics(
        &self,
        _request: &ExportDiagnosticsRequest,
        _canonical_target_dir: &Path,
    ) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("export_diagnostics"))
    }

    /// M5-05/ADR-018：单会话 JSONL 归档导出；`canonical_target_dir` 为外部目标目录的
    /// canonicalize 结果（`None` = 默认 `archives/` 目录）。
    fn session_export(
        &self,
        _request: &SessionExportRequest,
        _canonical_target_dir: Option<&Path>,
    ) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("session_export"))
    }

    /// M5-05/ADR-018：全库归档导出（容量「一键归档」）；路径口径同 `session_export`。
    fn archive_export(
        &self,
        _request: &ArchiveExportRequest,
        _canonical_target_dir: Option<&Path>,
    ) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("archive_export"))
    }

    /// M6-03/ADR-023：审计查询（过滤 + 分页；`ts DESC, id DESC` 稳定排序）。
    fn audit_query(&self, _request: &AuditQueryRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("audit_query"))
    }

    /// M6-03/ADR-023：审计导出（JSONL + manifest；外部路径与空间检查同
    /// `session_export` 口径；中断不留半成品）。
    fn audit_export(
        &self,
        _request: &AuditExportRequest,
        _canonical_target_dir: Option<&Path>,
    ) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("audit_export"))
    }

    /// M5-04（内部接线，非 IPC 命令）：保留策略运行状态（诊断包 `retention` 段与
    /// `backup_list.retention` 段）。
    fn retention_status(&self) -> Result<Option<Value>, IpcError> {
        Ok(None)
    }

    /// M5-05（内部接线，非 IPC 命令）：最近一次导出指标（诊断包 `export` 段；
    /// ADR-021 附录 A-3）。
    fn export_metrics_status(&self) -> Result<Option<Value>, IpcError> {
        Ok(None)
    }

    // ===== M10-01/ADR-031：编排命令面（11 条） =====

    fn workflow_create(&self, _request: &WorkflowCreateRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("workflow_create"))
    }

    fn workflow_list(&self, _request: &WorkflowListRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("workflow_list"))
    }

    fn workflow_get(&self, _request: &WorkflowIdRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("workflow_get"))
    }

    fn workflow_update(&self, _request: &WorkflowUpdateRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("workflow_update"))
    }

    fn workflow_delete(&self, _request: &WorkflowDeleteRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("workflow_delete"))
    }

    fn workflow_import(&self, _request: &WorkflowImportRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("workflow_import"))
    }

    fn workflow_run(&self, _request: &WorkflowRunRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("workflow_run"))
    }

    fn workflow_run_get(&self, _request: &WorkflowRunGetRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("workflow_run_get"))
    }

    fn workflow_run_list(&self, _request: &WorkflowRunListRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("workflow_run_list"))
    }

    fn workflow_run_cancel(&self, _request: &WorkflowRunCancelRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("workflow_run_cancel"))
    }

    fn workflow_run_delete(&self, _request: &WorkflowRunDeleteRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("workflow_run_delete"))
    }

    fn workflow_node_retry(&self, _request: &WorkflowNodeRetryRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("workflow_node_retry"))
    }

    fn workflow_test_run(&self, _request: &WorkflowTestRunRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("workflow_test_run"))
    }

    fn workflow_approval_resolve(
        &self,
        _request: &WorkflowApprovalResolveRequest,
    ) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("workflow_approval_resolve"))
    }

    fn workflow_run_changes(
        &self,
        _request: &WorkflowRunChangesRequest,
    ) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("workflow_run_changes"))
    }

    fn workflow_run_worktree(
        &self,
        _request: &WorkflowRunWorktreeRequest,
    ) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("workflow_run_worktree"))
    }

    fn workflow_artifact_export(
        &self,
        _request: &WorkflowArtifactExportRequest,
    ) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("workflow_artifact_export"))
    }

    fn workflow_plan(&self, _request: &WorkflowPlanRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("workflow_plan"))
    }

    fn board_task_list(&self, _request: &BoardTaskListRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("board_task_list"))
    }

    fn board_task_save(&self, _request: &BoardTaskSaveRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("board_task_save"))
    }

    fn board_task_move(&self, _request: &BoardTaskMoveRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("board_task_move"))
    }

    fn board_task_delete(&self, _request: &BoardTaskDeleteRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("board_task_delete"))
    }

    fn board_task_migrate(&self, _request: &BoardTaskMigrateRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("board_task_migrate"))
    }

    // ===== M10-02/ADR-032：子 Agent 命令面（5 条） =====

    fn subagent_spawn(&self, _request: &SubagentSpawnRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("subagent_spawn"))
    }

    fn subagent_list(&self, _request: &SubagentListRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("subagent_list"))
    }

    fn subagent_cancel(&self, _request: &SubagentCancelRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("subagent_cancel"))
    }

    fn subagent_resolve(&self, _request: &SubagentResolveRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("subagent_resolve"))
    }

    fn subagent_result_get(&self, _request: &SubagentResultGetRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("subagent_result_get"))
    }

    // ===== M10-04/ADR-034：导入命令面（4 条） =====

    /// 单会话 JSONL 导入（`source=session-export`；异步 job）。
    fn session_import(
        &self,
        _request: &ImportRequest,
        _canonical_source_path: &Path,
    ) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("session_import"))
    }

    /// 归档 JSONL 导入（`source=archive-export|auto-retention`；异步 job）。
    fn archive_import(
        &self,
        _request: &ImportRequest,
        _canonical_source_path: &Path,
    ) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("archive_import"))
    }

    /// 导入作业状态（轮询；`include_warnings` 控制警告列表）。
    fn import_status(&self, _request: &ImportStatusRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("import_status"))
    }

    /// 取消活动导入作业（staging/validating/applying 有效）。
    fn import_cancel(&self, _request: &ImportCancelRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("import_cancel"))
    }

    /// 维护窗口原因（M10-04/ADR-034）：`Some` 时命令层拒绝变更类命令。
    fn extensions_snapshot(
        &self,
        _request: &ExtensionsSnapshotRequest,
    ) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("extensions_snapshot"))
    }

    fn plugin_install(&self, _request: &PluginInstallRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("plugin_install"))
    }

    fn plugin_trust(&self, _request: &PluginTrustRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("plugin_trust"))
    }

    fn plugin_untrust(&self, _request: &PluginUntrustRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("plugin_untrust"))
    }

    fn plugin_enable(&self, _request: &PluginEnableRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("plugin_enable"))
    }

    fn plugin_disable(&self, _request: &PluginDisableRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("plugin_disable"))
    }

    fn plugin_update_prepare(
        &self,
        _request: &PluginUpdatePrepareRequest,
    ) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("plugin_update_prepare"))
    }

    fn plugin_update_commit(
        &self,
        _request: &PluginUpdateCommitRequest,
    ) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("plugin_update_commit"))
    }

    fn plugin_update_discard(
        &self,
        _request: &PluginUpdateDiscardRequest,
    ) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("plugin_update_discard"))
    }

    fn plugin_remove(&self, _request: &PluginRemoveRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("plugin_remove"))
    }

    fn skill_import(&self, _request: &SkillImportRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("skill_import"))
    }

    fn skill_trust(&self, _request: &SkillTrustRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("skill_trust"))
    }

    fn skill_untrust(&self, _request: &SkillUntrustRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("skill_untrust"))
    }

    fn skill_update(&self, _request: &SkillUpdateRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("skill_update"))
    }

    fn skill_enable(&self, _request: &SkillEnableRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("skill_enable"))
    }

    fn skill_disable(&self, _request: &SkillDisableRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("skill_disable"))
    }

    fn skill_remove(&self, _request: &SkillRemoveRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("skill_remove"))
    }

    fn mcp_add(&self, _request: &McpAddRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("mcp_add"))
    }

    fn mcp_trust(&self, _request: &McpTrustRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("mcp_trust"))
    }

    fn mcp_untrust(&self, _request: &McpUntrustRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("mcp_untrust"))
    }

    fn mcp_update(&self, _request: &McpUpdateRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("mcp_update"))
    }

    fn mcp_test(&self, _request: &McpTestRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("mcp_test"))
    }

    fn mcp_tools(&self, _request: &McpToolsRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("mcp_tools"))
    }

    fn mcp_enable(&self, _request: &McpEnableRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("mcp_enable"))
    }

    fn mcp_disable(&self, _request: &McpDisableRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("mcp_disable"))
    }

    fn mcp_remove(&self, _request: &McpRemoveRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("mcp_remove"))
    }

    fn catalog_refresh(&self, _request: &CatalogRefreshRequest) -> Result<Value, IpcError> {
        Err(IpcError::not_implemented("catalog_refresh"))
    }

    fn maintenance_state(&self) -> Option<String> {
        None
    }
}

/// 未接线阶段的默认后端：命令面可见，但真实实现随对应里程碑接入。
#[derive(Debug, Default)]
pub struct NotImplementedBackend;

impl IpcBackend for NotImplementedBackend {}
