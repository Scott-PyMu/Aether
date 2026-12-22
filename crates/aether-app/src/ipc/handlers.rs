//! D7 命令面（MVP 全集）：每个命令都走「严格解析 → 语义校验 → 后端」，
//! 校验失败返回结构化错误且不调用后端（不落库、不透传下游）。
//!
//! M1-08 只建立框架与命令面；真实实现由 [`crate::ipc::IpcBackend`] 的后续实现提供。
//! 单测矩阵见 `tests/ipc_validation.rs`。

use serde_json::Value;

use super::dto::{
    AppExitRequest, AppRestartRequest, ApprovalListPendingRequest, ApprovalResolveRequest,
    ArchiveExportRequest, ArtifactAddRequest, ArtifactRemoveRequest, ArtifactsListRequest,
    AttachmentAddRequest, AttachmentListRequest, AttachmentRemoveRequest, AuditExportRequest,
    AuditQueryRequest, BackupCreateRequest, BackupListRequest, BackupRestoreRequest,
    BotDelegationConfirmRequest, BotDelegationPendingRequest, BotDeleteRequest,
    BotDuplicateRequest, BotIdRequest, BotImportRequest, BotMemoryGetRequest, BotMemoryUndoRequest,
    BotMemoryUpdateRequest, BotMemoryWriteConfirmRequest, BotMemoryWritePendingRequest,
    BotSaveRequest, BotsListRequest, ExportDiagnosticsRequest, HealthRequest, ImportCancelRequest,
    ImportRequest, ImportStatusRequest, MessagesPageRequest, PermissionResolveRequest,
    PermissionsPendingRequest, PresetAddRequest, PresetDeleteRequest, PresetUpdateRequest,
    PresetsListRequest, ProviderCreateRequest, ProviderDeleteRequest, ProviderModelAddRequest,
    ProviderModelToggleRequest, ProviderModelsFetchRequest, ProviderTestRequest,
    ProviderToggleRequest, ProviderUpdateRequest, ProvidersListRequest, QueueListRequest,
    RefPickKind, RefPickRequest, RuleAddRequest, RuleDeleteRequest, RuleToggleRequest,
    RuleUpdateRequest, RulesListRequest, RunRetryRequest, RuntimeAuthLoginRequest,
    RuntimeDisableRequest, RuntimeEnableRequest, RuntimeListToolsRequest,
    RuntimeModelsFetchRequest, RuntimeRetryRequest, RuntimesListRequest, SessionCreateRequest,
    SessionDeleteRequest, SessionExportRequest, SessionIdRequest, SessionListRequest,
    SessionPermissionModeSetRequest, SessionRenameRequest, SessionSearchRequest,
    SessionSendRequest, SessionWorkspaceAssignRequest, SettingsGetRequest, SettingsSetRequest,
    SshServerIdRequest, SshServerListDirRequest, SshServerListRequest, SshServerSaveRequest,
    SshServerWorkspaceAddRequest, StartupGetRequest, StartupMigrateRequest,
    StartupPickTargetRequest, SubagentCancelRequest, SubagentListRequest, SubagentResolveRequest,
    SubagentResultGetRequest, SubagentSpawnRequest, WorkflowCreateRequest, WorkflowDeleteRequest,
    WorkflowIdRequest, WorkflowImportRequest, WorkflowListRequest, WorkflowNodeRetryRequest,
    WorkflowRunCancelRequest, WorkflowRunDeleteRequest, WorkflowRunGetRequest,
    WorkflowRunListRequest, WorkflowRunRequest,
    WorkflowUpdateRequest, WorkflowTestRunRequest, WorkflowApprovalResolveRequest,
    WorkflowRunChangesRequest, WorkflowRunWorktreeRequest, BoardTaskListRequest,
    BoardTaskSaveRequest, BoardTaskMoveRequest, BoardTaskDeleteRequest, BoardTaskMigrateRequest,
    WorkflowArtifactExportRequest, WorkflowPlanRequest,
    WorkspaceCreateRequest, WorkspaceDeleteRequest, WorkspaceSetRequest,
    WorkspaceSshProbeRequest, WorkspaceUpdateRequest, WorkspacesListRequest,
};
use super::extension_dto::*;
use super::error::{IpcError, IpcErrorCode};
use super::validate::{parse_no_params, parse_strict};
use super::IpcState;
use crate::json_payload::JsonPayload;

pub(crate) fn runtimes_list(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: RuntimesListRequest = parse_no_params(payload)?;
    state
        .backend_ready()?
        .runtimes_list(&request)
        .map(JsonPayload)
}

pub(crate) fn session_list(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: SessionListRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .session_list(&request)
        .map(JsonPayload)
}

pub(crate) fn session_create(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: SessionCreateRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .session_create(&request)
        .map(JsonPayload)
}

/// M7-07/ADR-025 §2.1-2：会话全文检索（标题 + 消息正文；分页上限 100）。
pub(crate) fn session_search(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: SessionSearchRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .session_search(&request)
        .map(JsonPayload)
}

/// M7-07/ADR-025 §2.1-3：会话改名（单写队列；`session.updated` + 审计）。
pub(crate) fn session_rename(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: SessionRenameRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .session_rename(&request)
        .map(JsonPayload)
}

/// M7-07/ADR-025 §2.1-4：硬删除会话（在途/待审批 → `session_busy`；`events` 不级联）。
pub(crate) fn session_delete(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: SessionDeleteRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .session_delete(&request)
        .map(JsonPayload)
}

pub(crate) fn session_send(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: SessionSendRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .session_send(&request)
        .map(JsonPayload)
}

pub(crate) fn session_interrupt(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: SessionIdRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .session_interrupt(&request)
        .map(JsonPayload)
}

/// M7-03/ADR-017：暂停会话（`pause_resume` 能力门在命令层实时复核——未声明 →
/// `pause_unsupported`，不产生假暂停；回执 `{ session_id, status: "paused" }`）。
pub(crate) fn session_pause(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: SessionIdRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .session_pause(&request)
        .map(JsonPayload)
}

/// M7-03/ADR-017：恢复会话（有暂停标记 → 重放并 `paused → running`；
/// 无标记 → `paused → idle`）。
pub(crate) fn session_resume(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: SessionIdRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .session_resume(&request)
        .map(JsonPayload)
}

pub(crate) fn session_dispose(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: SessionIdRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .session_dispose(&request)
        .map(JsonPayload)
}

pub(crate) fn messages_page(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: MessagesPageRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .messages_page(&request)
        .map(JsonPayload)
}

pub(crate) fn permissions_pending(
    state: &IpcState,
    payload: Value,
) -> Result<JsonPayload, IpcError> {
    let request: PermissionsPendingRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .permissions_pending(&request)
        .map(JsonPayload)
}

pub(crate) fn permission_resolve(
    state: &IpcState,
    payload: Value,
) -> Result<JsonPayload, IpcError> {
    let request: PermissionResolveRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .permission_resolve(&request)
        .map(JsonPayload)
}

/// M6-01/ADR-014 决策 3：设置会话级权限模式（档位为判定权威入参；
/// 仅影响后续工具调用决策，在途会话沙箱参数不变）。
pub(crate) fn session_permission_mode_set(
    state: &IpcState,
    payload: Value,
) -> Result<JsonPayload, IpcError> {
    let request: SessionPermissionModeSetRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .session_permission_mode_set(&request)
        .map(JsonPayload)
}

/// M6-01/ADR-019：用户自定义权限规则清单（无参数；严格解析拒绝未知成员）。
pub(crate) fn rules_list(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let _request: RulesListRequest = parse_no_params(payload)?;
    state.backend_ready()?.rules_list().map(JsonPayload)
}

/// M6-01/ADR-019：新增权限规则（非法规则拒绝且不落库）。
pub(crate) fn rule_add(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: RuleAddRequest = parse_strict(payload)?;
    state.backend_ready()?.rule_add(&request).map(JsonPayload)
}

/// M6-01/ADR-019：更新权限规则（`rule_id` 不存在 → `rule_not_found`）。
pub(crate) fn rule_update(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: RuleUpdateRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .rule_update(&request)
        .map(JsonPayload)
}

/// M6-01/ADR-019：删除权限规则（`rule_id` 不存在 → `rule_not_found`）。
pub(crate) fn rule_delete(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: RuleDeleteRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .rule_delete(&request)
        .map(JsonPayload)
}

/// M6-01/ADR-019：启用/停用权限规则（`enabled` 非布尔由 serde 严格解析拒绝）。
pub(crate) fn rule_toggle(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: RuleToggleRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .rule_toggle(&request)
        .map(JsonPayload)
}

pub(crate) fn settings_get(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: SettingsGetRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .settings_get(&request)
        .map(JsonPayload)
}

pub(crate) fn settings_set(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: SettingsSetRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .settings_set(&request)
        .map(JsonPayload)
}

/// M3-04/D13：手动备份（缺省 = 应用 `backups` 目录；`target_dir` = 系统选择器选中的
/// 外部目录，canonicalize 后进入后端执行空间护栏）。
pub(crate) fn backup_create(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: BackupCreateRequest = parse_strict(payload)?;
    let canonical = request.canonical_target_dir()?;
    state
        .backend_ready()?
        .backup_create(&request, canonical.as_deref())
        .map(JsonPayload)
}

/// ADR-004：无参数命令；缺省载荷等价空对象，任何成员都会被严格模式拒绝。
pub(crate) fn backup_list(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let _request: BackupListRequest = parse_no_params(payload)?;
    state.backend_ready()?.backup_list().map(JsonPayload)
}

/// ADR-007 决策 1：核心健康查询（无参数；严格解析拒绝未知成员）。
///
/// 返回 `HealthReport`（`storage_state` / `write_queue_depth` / `runtimes` 摘要 / `ts`）；
/// 仅本地 IPC，不落库、不产生事件。UI 每 5s 轮询，15s 无响应显示「核心未响应」+ 重启入口。
/// 数据源：`EventPipeline::health()` + 监督器摘要（M2-07 接线）。
///
/// 说明（M2-07）：命令为 async——E2E 探针经 `AETHER_E2E_HEALTH_STALL_MS` 在运行时上
/// 挂起本命令（模拟无响应；不阻塞主线程），生产路径无等待。
pub(crate) fn health(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let _request: HealthRequest = parse_no_params(payload)?;
    state.backend_ready()?.health().map(JsonPayload)
}

/// M10-07/ADR-037：队列位置/等待原因/优先级（只读；`queue_list`）。
pub(crate) fn queue_list(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: QueueListRequest = parse_strict(payload)?;
    state.backend_ready()?.queue_list(&request).map(JsonPayload)
}

/// ADR-004/D13：外部候选先 canonicalize（存在性 + `.db` 后缀）再进入恢复七步。
///
/// M3-04：命令层在候选校验通过后请求应用重启（`restart_required`），第 3–6 步由下次
/// 启动序列在无写者窗口执行（现场日志恢复；D13「恢复流程含核心重启」）。
pub(crate) fn backup_restore(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: BackupRestoreRequest = parse_strict(payload)?;
    let canonical = request.canonical_external_path()?;
    let value = state
        .backend_ready()?
        .backup_restore(&request, canonical.as_deref())?;
    if value
        .get("restart_required")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(false)
    {
        if let Some(shell) = state.shell() {
            shell.request_restart();
        }
    }
    Ok(JsonPayload(value))
}

/// ADR-004/M3-06：显式 `confirm:true` 后触发应用重启（与 `app_exit` 同口径的
/// 命令层实现——重启属应用生命周期动作，不经 `IpcBackend` 下游）。
///
/// 机制：`AppHandle::request_restart()` → `RunEvent::ExitRequested` → 既有退出编排
/// （D2 关闭序列：广播 shutdown → 适配器终止段 → 存储五步）→ 进程重启并重跑启动
/// 序列（A4 检测 + `quick_check` + 孤儿清理 + 重启状态重建）。P0 无热恢复（D4）：
/// 存储降级恢复仅经「修复外部条件 + 本入口重启 + 启动自检」。
pub(crate) fn app_restart(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let _request: AppRestartRequest = parse_strict(payload)?;
    let shell = state.shell().ok_or_else(|| {
        IpcError::new(
            IpcErrorCode::NotImplemented,
            "壳层宿主未接线（仅生产运行形态；框架测试不含壳层）",
        )
    })?;
    shell.request_restart();
    Ok(JsonPayload(serde_json::json!({ "restarting": true })))
}

/// ADR-004/M3-06：仅终态 run 可重试（`run_id` ULID；状态由后端判定）。
pub(crate) fn run_retry(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: RunRetryRequest = parse_strict(payload)?;
    state.backend_ready()?.run_retry(&request).map(JsonPayload)
}

/// ADR-004/M1-10：仅 `disabled + start_failed` 可用（白名单与状态由后端判定）。
pub(crate) fn runtime_retry(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: RuntimeRetryRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .runtime_retry(&request)
        .map(JsonPayload)
}

/// ADR-004/M1-10：仅 `disabled` 可用；`untrusted`/`version_mismatch` 需先修复。
pub(crate) fn runtime_enable(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: RuntimeEnableRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .runtime_enable(&request)
        .map(JsonPayload)
}

/// ADR-046：Grok Build 设备码登录（本地/SSH 工作区；状态由后端判定）。
pub(crate) fn runtime_auth_login(
    state: &IpcState,
    payload: Value,
) -> Result<JsonPayload, IpcError> {
    let request: RuntimeAuthLoginRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .runtime_auth_login(&request)
        .map(JsonPayload)
}

/// ADR-046：Grok Build 账号模型清单（本地/SSH 工作区）。
pub(crate) fn runtime_models_fetch(
    state: &IpcState,
    payload: Value,
) -> Result<JsonPayload, IpcError> {
    let request: RuntimeModelsFetchRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .runtime_models_fetch(&request)
        .map(JsonPayload)
}

/// M7-01/ADR-015：运行期禁用官方适配器（存在在途会话且未确认 → `runtime_busy`；
/// 确认后偏好先写 → `disabled + user_disabled` → 受控终止）。
pub(crate) fn runtime_disable(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: RuntimeDisableRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .runtime_disable(&request)
        .map(JsonPayload)
}

/// ADR-004/D14：`workspace_id` 或 `root_path`（canonicalize + 同步盘拒绝）。
pub(crate) fn workspace_set(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: WorkspaceSetRequest = parse_strict(payload)?;
    let canonical = request.canonical_root_path()?;
    state
        .backend_ready()?
        .workspace_set(&request, canonical.as_deref())
        .map(JsonPayload)
}

/// M7-08/ADR-026 §2.1-1：工作区树清单（无参数；工作区 + 会话计数 + 合成组
/// 「默认（数据目录）」）。
pub(crate) fn workspaces_list(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: WorkspacesListRequest = parse_no_params(payload)?;
    state
        .backend_ready()?
        .workspaces_list(&request)
        .map(JsonPayload)
}

/// M7-08/ADR-026 §2.1-1：新建工作区（名称 ≤64；root canonicalize + 存在目录 +
/// 同步盘拒绝；同根路径已存在 → `invalid_value`）。
pub(crate) fn workspace_create(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: WorkspaceCreateRequest = parse_strict(payload)?;
    let canonical = request.canonical_root_path()?;
    state
        .backend_ready()?
        .workspace_create(&request, &canonical)
        .map(JsonPayload)
}

/// ADR-045：SSH 连接/认证/系统探测/root 校验/远端运行时检查（不落库）。
pub(crate) fn workspace_ssh_probe(
    state: &IpcState,
    payload: Value,
) -> Result<JsonPayload, IpcError> {
    let request: WorkspaceSshProbeRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .workspace_ssh_probe(&request)
        .map(JsonPayload)
}

pub(crate) fn ssh_server_list(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: SshServerListRequest = parse_no_params(payload)?;
    state
        .backend_ready()?
        .ssh_server_list(&request)
        .map(JsonPayload)
}

pub(crate) fn ssh_server_save(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: SshServerSaveRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .ssh_server_save(&request)
        .map(JsonPayload)
}

pub(crate) fn ssh_server_delete(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: SshServerIdRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .ssh_server_delete(&request)
        .map(JsonPayload)
}

pub(crate) fn ssh_server_workspace_add(
    state: &IpcState,
    payload: Value,
) -> Result<JsonPayload, IpcError> {
    let request: SshServerWorkspaceAddRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .ssh_server_workspace_add(&request)
        .map(JsonPayload)
}

pub(crate) fn ssh_server_list_dir(
    state: &IpcState,
    payload: Value,
) -> Result<JsonPayload, IpcError> {
    let request: SshServerListDirRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .ssh_server_list_dir(&request)
        .map(JsonPayload)
}

/// M7-08/ADR-026 §2.1-1：工作区改名（仅名称；`root_path` 不可变）。
pub(crate) fn workspace_update(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: WorkspaceUpdateRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .workspace_update(&request)
        .map(JsonPayload)
}

/// M7-08/ADR-026 §2.1-1：删除工作区（存在会话引用 → `workspace_in_use`；只删行，
/// 不删磁盘文件）。
pub(crate) fn workspace_delete(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: WorkspaceDeleteRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .workspace_delete(&request)
        .map(JsonPayload)
}

/// M7-08/ADR-026 §2.1-1：会话改派工作区（在途 → `session_busy`；记忆注入源切换；
/// 权限基准不重算——R15/不变量 11）。
pub(crate) fn session_workspace_assign(
    state: &IpcState,
    payload: Value,
) -> Result<JsonPayload, IpcError> {
    let request: SessionWorkspaceAssignRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .session_workspace_assign(&request)
        .map(JsonPayload)
}

pub(crate) fn export_diagnostics(
    state: &IpcState,
    payload: Value,
) -> Result<JsonPayload, IpcError> {
    let request: ExportDiagnosticsRequest = parse_strict(payload)?;
    let canonical = request.canonical_target_dir()?;
    state
        .backend_ready()?
        .export_diagnostics(&request, &canonical)
        .map(JsonPayload)
}

/// M5-05/ADR-018：单会话 JSONL 导出（缺省 = 应用 `archives/` 目录；
/// `target_dir` = 系统选择器选中的外部目录，canonicalize 后进入后端空间护栏）。
pub(crate) fn session_export(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: SessionExportRequest = parse_strict(payload)?;
    let canonical = request.canonical_target_dir()?;
    state
        .backend_ready()?
        .session_export(&request, canonical.as_deref())
        .map(JsonPayload)
}

/// M5-05/ADR-018：全库归档导出（容量「一键归档」；锚点 `archive`）。
///
/// 无参数调用（缺省载荷 / `{}`）合法；`target_dir` 可选（系统选择器选中的外部目录）。
pub(crate) fn archive_export(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: ArchiveExportRequest = parse_no_params(payload)?;
    let canonical = request.canonical_target_dir()?;
    state
        .backend_ready()?
        .archive_export(&request, canonical.as_deref())
        .map(JsonPayload)
}

/// M6-03/ADR-023：审计查询（过滤：会话/时间/actor/action/resource；分页；
/// `ts DESC, id DESC` 稳定排序）。缺省载荷（`null` / `{}`）= 空过滤（最近 100 条）。
pub(crate) fn audit_query(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: AuditQueryRequest = parse_no_params(payload)?;
    state
        .backend_ready()?
        .audit_query(&request)
        .map(JsonPayload)
}

/// M6-03/ADR-023：审计导出（过滤同 `audit_query`；缺省写入数据目录 `archives/`，
/// 外部目录经系统选择器 canonicalize 后进入空间护栏；原子写不留半成品）。
pub(crate) fn audit_export(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: AuditExportRequest = parse_no_params(payload)?;
    let canonical = request.canonical_target_dir()?;
    state
        .backend_ready()?
        .audit_export(&request, canonical.as_deref())
        .map(JsonPayload)
}

/// ADR-010/M3-09：引用选择器（`{ kind: "file" | "directory" }`）。
///
/// Rust 侧系统选择器（复用 `DirectoryPicker` 抽象并扩展文件选择；E2E 注入替身），
/// **不新增 WebView capability 权限面**（与 `startup_pick_target` 先例一致）；
/// 路径原样返回、不做 canonicalize（校验在 `artifact_add`）；用户取消 → `{ path: null }`。
pub(crate) fn ref_pick(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: RefPickRequest = parse_strict(payload)?;
    let picker = state.picker().ok_or_else(|| {
        IpcError::new(
            IpcErrorCode::NotImplemented,
            "目录/文件选择器未接线（仅生产运行形态；测试需注入 DirectoryPicker）",
        )
    })?;
    let kind = request.kind;
    // 壳层负责把阻塞式选择器放到阻塞线程池（Tauri：`spawn_blocking`；daemon：直接调用）。
    let picked = match kind {
        RefPickKind::File => picker.pick_file(),
        RefPickKind::Directory => picker.pick_directory(),
        RefPickKind::Save => {
            return Err(IpcError::not_implemented(
                "ref_pick(save) 由桌面壳原生另存为对话框处理",
            ));
        }
    }
    .map_err(|error| IpcError::internal(format!("引用选择器错误：{error}")))?;
    let path = picked.map(|path| path.to_string_lossy().to_string());
    Ok(JsonPayload(serde_json::json!({ "path": path })))
}

/// ADR-010/M3-09：会话引用清单（只读；不触发 `workspace_set`、不产生事件）。
pub(crate) fn artifacts_list(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: ArtifactsListRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .artifacts_list(&request)
        .map(JsonPayload)
}

/// ADR-010/M3-09：登记会话引用（canonicalize + 可访问性检查在命令层；失败
/// `artifact_path_rejected`；同会话同路径幂等）。
pub(crate) fn artifact_add(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: ArtifactAddRequest = parse_strict(payload)?;
    let resolved = request.resolve_path()?;
    state
        .backend_ready()?
        .artifact_add(&request, &resolved)
        .map(JsonPayload)
}

/// ADR-010/M3-09：删除会话引用（不存在 → 幂等 `{ removed: false }`）。
pub(crate) fn artifact_remove(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: ArtifactRemoveRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .artifact_remove(&request)
        .map(JsonPayload)
}

/// ADR-035/M10-05：附件采集（canonicalize 在命令层；魔数/大小/像素/限额在校验后端）。
pub(crate) fn attachment_add(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: AttachmentAddRequest = parse_strict(payload)?;
    request.kind_value()?;
    let resolved = super::path::validate_attachment_source(&request.source_path)?;
    state
        .backend_ready()?
        .attachment_add(&request, &resolved)
        .map(JsonPayload)
}

/// ADR-035/M10-05：会话附件清单（只读元数据）。
pub(crate) fn attachment_list(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: AttachmentListRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .attachment_list(&request)
        .map(JsonPayload)
}

/// ADR-035/M10-05：删除附件（幂等；DB 行 + 无引用文件异步清理）。
pub(crate) fn attachment_remove(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: AttachmentRemoveRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .attachment_remove(&request)
        .map(JsonPayload)
}

/// ADR-010/M3-11：供应商与模型清单（无参数；非空成员一律拒绝）。
pub(crate) fn providers_list(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let _request: ProvidersListRequest = parse_no_params(payload)?;
    state
        .backend_ready()?
        .providers_list(&_request)
        .map(JsonPayload)
}

/// ADR-010/M3-11：新建供应商（`api_key` 明文仅传输 → 核心写 keyring → `api_key_ref`）。
pub(crate) fn provider_create(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: ProviderCreateRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .provider_create(&request)
        .map(JsonPayload)
}

/// ADR-010/M3-11：整体更新供应商（`type` 不可改；`api_key` 三态）。
pub(crate) fn provider_update(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: ProviderUpdateRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .provider_update(&request)
        .map(JsonPayload)
}

/// ADR-010/M3-11：删除供应商（内置硬拒绝 `builtin_provider_undeletable`）。
pub(crate) fn provider_delete(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: ProviderDeleteRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .provider_delete(&request)
        .map(JsonPayload)
}

/// ADR-010/M3-11：快速启用/停用供应商（内置可停用）。
pub(crate) fn provider_toggle(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: ProviderToggleRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .provider_toggle(&request)
        .map(JsonPayload)
}

/// ADR-010/M3-11：新增供应商模型（默认启用；重复 `(provider_id, model_id)` →
/// `invalid_value`）。
pub(crate) fn provider_model_add(
    state: &IpcState,
    payload: Value,
) -> Result<JsonPayload, IpcError> {
    let request: ProviderModelAddRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .provider_model_add(&request)
        .map(JsonPayload)
}

/// ADR-010/M3-11：模型启用/停用（不存在 → `provider_model_not_found`）。
pub(crate) fn provider_model_toggle(
    state: &IpcState,
    payload: Value,
) -> Result<JsonPayload, IpcError> {
    let request: ProviderModelToggleRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .provider_model_toggle(&request)
        .map(JsonPayload)
}

/// M7-06/ADR-024：供应商连通性测试（真实网络请求；五路径错误映射；无密钥不发请求）。
pub(crate) fn provider_test(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: ProviderTestRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .provider_test(&request)
        .map(JsonPayload)
}

/// M7-06/ADR-024：从供应商获取模型列表（归一化 + 幂等 upsert）。
pub(crate) fn provider_models_fetch(
    state: &IpcState,
    payload: Value,
) -> Result<JsonPayload, IpcError> {
    let request: ProviderModelsFetchRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .provider_models_fetch(&request)
        .map(JsonPayload)
}

/// M7-09/ADR-026：Agent 预设清单（无参数；严格解析拒绝未知成员）。
pub(crate) fn presets_list(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: PresetsListRequest = parse_no_params(payload)?;
    state
        .backend_ready()?
        .presets_list(&request)
        .map(JsonPayload)
}

/// M7-09/ADR-026：新增自定义预设（名称 ≤64 字符、提示词 ≤32KiB）。
pub(crate) fn preset_add(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: PresetAddRequest = parse_strict(payload)?;
    state.backend_ready()?.preset_add(&request).map(JsonPayload)
}

/// M7-09/ADR-026：更新预设（内置可编辑；`preset_id` 不存在 → `preset_not_found`）。
pub(crate) fn preset_update(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: PresetUpdateRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .preset_update(&request)
        .map(JsonPayload)
}

/// M7-09/ADR-026：删除预设（内置 → `builtin_preset_undeletable`；硬约束）。
pub(crate) fn preset_delete(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: PresetDeleteRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .preset_delete(&request)
        .map(JsonPayload)
}

/// ADR-047：Bot 清单。
pub(crate) fn bots_list(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: BotsListRequest = parse_no_params(payload)?;
    state.backend_ready()?.bots_list(&request).map(JsonPayload)
}

/// ADR-047：创建或更新 Bot。
pub(crate) fn bot_save(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: BotSaveRequest = parse_strict(payload)?;
    state.backend_ready()?.bot_save(&request).map(JsonPayload)
}

/// ADR-047：克隆 Bot 配置（不复制记忆）。
pub(crate) fn bot_duplicate(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: BotDuplicateRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .bot_duplicate(&request)
        .map(JsonPayload)
}

/// ADR-047：物理删除 Bot（名称确认 + 无活跃 Run）。
pub(crate) fn bot_delete(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: BotDeleteRequest = parse_strict(payload)?;
    state.backend_ready()?.bot_delete(&request).map(JsonPayload)
}

/// ADR-047：导出脱敏 `.bot.json`。
pub(crate) fn bot_export(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: BotIdRequest = parse_strict(payload)?;
    state.backend_ready()?.bot_export(&request).map(JsonPayload)
}

/// ADR-047：导入预览（高危权限高亮 + 依赖检查；不落库）。
pub(crate) fn bot_import_preview(
    state: &IpcState,
    payload: Value,
) -> Result<JsonPayload, IpcError> {
    let request: BotImportRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .bot_import_preview(&request)
        .map(JsonPayload)
}

/// ADR-047：导入确认（重签 id + 重名后缀；缺失依赖允许保存）。
pub(crate) fn bot_import_confirm(
    state: &IpcState,
    payload: Value,
) -> Result<JsonPayload, IpcError> {
    let request: BotImportRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .bot_import_confirm(&request)
        .map(JsonPayload)
}

/// ADR-047：读取 Bot 记忆（活跃/归档 + 字节 + 哈希）。
pub(crate) fn bot_memory_get(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: BotMemoryGetRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .bot_memory_get(&request)
        .map(JsonPayload)
}

/// ADR-047：保存 Bot 记忆（乐观锁 + 8 KiB 上限）。
pub(crate) fn bot_memory_update(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: BotMemoryUpdateRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .bot_memory_update(&request)
        .map(JsonPayload)
}

/// ADR-047：恢复合并前记忆版本。
pub(crate) fn bot_memory_undo(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: BotMemoryUndoRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .bot_memory_undo(&request)
        .map(JsonPayload)
}

/// ADR-047：运行时规范化工具目录 + 隔离等级。
pub(crate) fn runtime_list_tools(
    state: &IpcState,
    payload: Value,
) -> Result<JsonPayload, IpcError> {
    let request: RuntimeListToolsRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .runtime_list_tools(&request)
        .map(JsonPayload)
}

/// ADR-047：全局待审批队列（可选按工作流运行过滤）。
pub(crate) fn approval_list_pending(
    state: &IpcState,
    payload: Value,
) -> Result<JsonPayload, IpcError> {
    let request: ApprovalListPendingRequest = if payload.is_null() {
        ApprovalListPendingRequest::default()
    } else {
        parse_strict(payload)?
    };
    state
        .backend_ready()?
        .approval_list_pending(&request)
        .map(JsonPayload)
}

/// ADR-047：单条或批量审批（allow / deny）。
pub(crate) fn approval_resolve(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: ApprovalResolveRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .approval_resolve(&request)
        .map(JsonPayload)
}

/// ADR-047：待确认的首次派遣组合。
pub(crate) fn bot_delegation_pending(
    state: &IpcState,
    payload: Value,
) -> Result<JsonPayload, IpcError> {
    let request: BotDelegationPendingRequest = if payload.is_null() {
        BotDelegationPendingRequest::default()
    } else {
        parse_strict(payload)?
    };
    state
        .backend_ready()?
        .bot_delegation_pending(&request)
        .map(JsonPayload)
}

/// ADR-047：允许/拒绝一次首次派遣。
pub(crate) fn bot_delegation_confirm(
    state: &IpcState,
    payload: Value,
) -> Result<JsonPayload, IpcError> {
    let request: BotDelegationConfirmRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .bot_delegation_confirm(&request)
        .map(JsonPayload)
}

/// ADR-047 T4-3：待确认的 Agent 记忆写入。
pub(crate) fn bot_memory_write_pending(
    state: &IpcState,
    payload: Value,
) -> Result<JsonPayload, IpcError> {
    let request: BotMemoryWritePendingRequest = if payload.is_null() {
        BotMemoryWritePendingRequest::default()
    } else {
        parse_strict(payload)?
    };
    state
        .backend_ready()?
        .bot_memory_write_pending(&request)
        .map(JsonPayload)
}

/// ADR-047 T4-3：允许/拒绝一次 Agent 记忆写入。
pub(crate) fn bot_memory_write_confirm(
    state: &IpcState,
    payload: Value,
) -> Result<JsonPayload, IpcError> {
    let request: BotMemoryWriteConfirmRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .bot_memory_write_confirm(&request)
        .map(JsonPayload)
}

/// M1-06：启动门快照（拒绝启动时仍可达；UI 据此渲染门界面）。
/// ADR-006：无参数命令；缺省载荷等价空对象，任何成员都会被严格模式拒绝。
pub(crate) fn startup_get(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let _request: StartupGetRequest = parse_no_params(payload)?;
    let gate = state.startup().ok_or_else(|| {
        IpcError::new(
            IpcErrorCode::NotImplemented,
            "启动门未接线（仅生产运行形态；框架测试不含启动门）",
        )
    })?;
    gate.snapshot_json().map(JsonPayload)
}

/// M1-06：迁移目标目录选择（`DirectoryPicker` 抽象：生产为系统对话框，测试/E2E 注入替身；
/// 不新增 WebView capability 权限面）。用户取消返回 `{ "target_dir": null }`。
/// ADR-006：无参数命令；缺省载荷等价空对象，任何成员都会被严格模式拒绝。
pub(crate) fn startup_pick_target(
    state: &IpcState,
    payload: Value,
) -> Result<JsonPayload, IpcError> {
    let _request: StartupPickTargetRequest = parse_no_params(payload)?;
    let picker = state.picker().ok_or_else(|| {
        IpcError::new(
            IpcErrorCode::NotImplemented,
            "目录选择器未接线（仅生产运行形态；测试需注入 DirectoryPicker）",
        )
    })?;
    let picked = picker
        .pick_directory()
        .map_err(|error| IpcError::internal(format!("目录选择器错误：{error}")))?;
    let target_dir = picked.map(|path| path.to_string_lossy().to_string());
    Ok(JsonPayload(serde_json::json!({ "target_dir": target_dir })))
}

/// M1-06/A4：执行迁移（复制 → sha256 校验 → 原子替换 → 指针锁定新目录）。
pub(crate) fn startup_migrate(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: StartupMigrateRequest = parse_strict(payload)?;
    let gate = state.startup_arc().ok_or_else(|| {
        IpcError::new(
            IpcErrorCode::NotImplemented,
            "启动门未接线（仅生产运行形态；框架测试不含启动门）",
        )
    })?;
    let target = request.target_dir.clone();
    gate.migrate(&target).map(JsonPayload)
}

/// M1-06：退出应用（拒绝启动界面「退出」按钮；不暴露窗口控制能力）。
/// ADR-006（v0.3 对齐）：`{ confirm: true }` 显式确认；严格解析拒绝未知成员。
pub(crate) fn app_exit(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let _request: AppExitRequest = parse_strict(payload)?;
    let shell = state.shell().ok_or_else(|| {
        IpcError::new(
            IpcErrorCode::NotImplemented,
            "壳层宿主未接线（仅生产运行形态）",
        )
    })?;
    shell.exit(0);
    Ok(JsonPayload(serde_json::json!({ "exiting": true })))
}

// ===== M10-01/ADR-031：编排命令面（严格解析 → 后端） =====

pub(crate) fn workflow_create(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: WorkflowCreateRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .workflow_create(&request)
        .map(JsonPayload)
}

pub(crate) fn workflow_list(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: WorkflowListRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .workflow_list(&request)
        .map(JsonPayload)
}

pub(crate) fn workflow_get(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: WorkflowIdRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .workflow_get(&request)
        .map(JsonPayload)
}

pub(crate) fn workflow_update(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: WorkflowUpdateRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .workflow_update(&request)
        .map(JsonPayload)
}

pub(crate) fn workflow_delete(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: WorkflowDeleteRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .workflow_delete(&request)
        .map(JsonPayload)
}

pub(crate) fn workflow_import(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: WorkflowImportRequest = parse_strict(payload)?;
    let _canonical = request.canonical_source_path()?;
    state
        .backend_ready()?
        .workflow_import(&request)
        .map(JsonPayload)
}

pub(crate) fn workflow_run(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: WorkflowRunRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .workflow_run(&request)
        .map(JsonPayload)
}

pub(crate) fn workflow_run_get(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: WorkflowRunGetRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .workflow_run_get(&request)
        .map(JsonPayload)
}

pub(crate) fn workflow_run_list(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: WorkflowRunListRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .workflow_run_list(&request)
        .map(JsonPayload)
}

pub(crate) fn workflow_run_cancel(
    state: &IpcState,
    payload: Value,
) -> Result<JsonPayload, IpcError> {
    let request: WorkflowRunCancelRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .workflow_run_cancel(&request)
        .map(JsonPayload)
}

pub(crate) fn workflow_run_delete(
    state: &IpcState,
    payload: Value,
) -> Result<JsonPayload, IpcError> {
    let request: WorkflowRunDeleteRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .workflow_run_delete(&request)
        .map(JsonPayload)
}

pub(crate) fn workflow_node_retry(
    state: &IpcState,
    payload: Value,
) -> Result<JsonPayload, IpcError> {
    let request: WorkflowNodeRetryRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .workflow_node_retry(&request)
        .map(JsonPayload)
}

pub(crate) fn workflow_test_run(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: WorkflowTestRunRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .workflow_test_run(&request)
        .map(JsonPayload)
}

pub(crate) fn workflow_approval_resolve(
    state: &IpcState,
    payload: Value,
) -> Result<JsonPayload, IpcError> {
    let request: WorkflowApprovalResolveRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .workflow_approval_resolve(&request)
        .map(JsonPayload)
}

pub(crate) fn workflow_run_changes(
    state: &IpcState,
    payload: Value,
) -> Result<JsonPayload, IpcError> {
    let request: WorkflowRunChangesRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .workflow_run_changes(&request)
        .map(JsonPayload)
}

pub(crate) fn workflow_run_worktree(
    state: &IpcState,
    payload: Value,
) -> Result<JsonPayload, IpcError> {
    let request: WorkflowRunWorktreeRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .workflow_run_worktree(&request)
        .map(JsonPayload)
}

pub(crate) fn workflow_artifact_export(
    state: &IpcState,
    payload: Value,
) -> Result<JsonPayload, IpcError> {
    let request: WorkflowArtifactExportRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .workflow_artifact_export(&request)
        .map(JsonPayload)
}

pub(crate) fn workflow_plan(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: WorkflowPlanRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .workflow_plan(&request)
        .map(JsonPayload)
}

pub(crate) fn board_task_list(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: BoardTaskListRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .board_task_list(&request)
        .map(JsonPayload)
}

pub(crate) fn board_task_save(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: BoardTaskSaveRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .board_task_save(&request)
        .map(JsonPayload)
}

pub(crate) fn board_task_move(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: BoardTaskMoveRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .board_task_move(&request)
        .map(JsonPayload)
}

pub(crate) fn board_task_delete(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: BoardTaskDeleteRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .board_task_delete(&request)
        .map(JsonPayload)
}

pub(crate) fn board_task_migrate(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: BoardTaskMigrateRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .board_task_migrate(&request)
        .map(JsonPayload)
}

pub(crate) fn subagent_spawn(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: SubagentSpawnRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .subagent_spawn(&request)
        .map(JsonPayload)
}

pub(crate) fn subagent_list(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: SubagentListRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .subagent_list(&request)
        .map(JsonPayload)
}

pub(crate) fn subagent_cancel(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: SubagentCancelRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .subagent_cancel(&request)
        .map(JsonPayload)
}

pub(crate) fn subagent_resolve(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: SubagentResolveRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .subagent_resolve(&request)
        .map(JsonPayload)
}

pub(crate) fn subagent_result_get(
    state: &IpcState,
    payload: Value,
) -> Result<JsonPayload, IpcError> {
    let request: SubagentResultGetRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .subagent_result_get(&request)
        .map(JsonPayload)
}

// ===== M10-04/ADR-034：导入命令面（严格解析 → 外部路径 canonicalize → 后端异步 job） =====

/// `session_import`：单会话 JSONL（`source=session-export`）。
pub(crate) fn session_import(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: ImportRequest = parse_strict(payload)?;
    let canonical = request.canonical_source_path()?;
    state
        .backend_ready()?
        .session_import(&request, &canonical)
        .map(JsonPayload)
}

/// `archive_import`：全库/保留归档 JSONL（`source=archive-export|auto-retention`）。
pub(crate) fn archive_import(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: ImportRequest = parse_strict(payload)?;
    let canonical = request.canonical_source_path()?;
    state
        .backend_ready()?
        .archive_import(&request, &canonical)
        .map(JsonPayload)
}

/// `import_status`：作业状态/进度/警告（`include_warnings` 缺省 false）。
pub(crate) fn import_status(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: ImportStatusRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .import_status(&request)
        .map(JsonPayload)
}

/// `import_cancel`：取消 staging/validating/applying 作业（awaiting_restart 不可取消）。
pub(crate) fn import_cancel(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: ImportCancelRequest = parse_strict(payload)?;
    state
        .backend_ready()?
        .import_cancel(&request)
        .map(JsonPayload)
}

// ===== ADR-048 扩展中心 =====

pub(crate) fn extensions_snapshot(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: ExtensionsSnapshotRequest = parse_strict(payload)?;
    state.backend_ready()?.extensions_snapshot(&request).map(JsonPayload)
}

pub(crate) fn plugin_install(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: PluginInstallRequest = parse_strict(payload)?;
    state.backend_ready()?.plugin_install(&request).map(JsonPayload)
}

pub(crate) fn plugin_trust(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: PluginTrustRequest = parse_strict(payload)?;
    state.backend_ready()?.plugin_trust(&request).map(JsonPayload)
}

pub(crate) fn plugin_untrust(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: PluginUntrustRequest = parse_strict(payload)?;
    state.backend_ready()?.plugin_untrust(&request).map(JsonPayload)
}

pub(crate) fn plugin_enable(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: PluginEnableRequest = parse_strict(payload)?;
    state.backend_ready()?.plugin_enable(&request).map(JsonPayload)
}

pub(crate) fn plugin_disable(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: PluginDisableRequest = parse_strict(payload)?;
    state.backend_ready()?.plugin_disable(&request).map(JsonPayload)
}

pub(crate) fn plugin_update_prepare(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: PluginUpdatePrepareRequest = parse_strict(payload)?;
    state.backend_ready()?.plugin_update_prepare(&request).map(JsonPayload)
}

pub(crate) fn plugin_update_commit(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: PluginUpdateCommitRequest = parse_strict(payload)?;
    state.backend_ready()?.plugin_update_commit(&request).map(JsonPayload)
}

pub(crate) fn plugin_update_discard(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: PluginUpdateDiscardRequest = parse_strict(payload)?;
    state.backend_ready()?.plugin_update_discard(&request).map(JsonPayload)
}

pub(crate) fn plugin_remove(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: PluginRemoveRequest = parse_strict(payload)?;
    state.backend_ready()?.plugin_remove(&request).map(JsonPayload)
}

pub(crate) fn skill_import(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: SkillImportRequest = parse_strict(payload)?;
    state.backend_ready()?.skill_import(&request).map(JsonPayload)
}

pub(crate) fn skill_trust(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: SkillTrustRequest = parse_strict(payload)?;
    state.backend_ready()?.skill_trust(&request).map(JsonPayload)
}

pub(crate) fn skill_untrust(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: SkillUntrustRequest = parse_strict(payload)?;
    state.backend_ready()?.skill_untrust(&request).map(JsonPayload)
}

pub(crate) fn skill_update(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: SkillUpdateRequest = parse_strict(payload)?;
    state.backend_ready()?.skill_update(&request).map(JsonPayload)
}

pub(crate) fn skill_enable(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: SkillEnableRequest = parse_strict(payload)?;
    state.backend_ready()?.skill_enable(&request).map(JsonPayload)
}

pub(crate) fn skill_disable(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: SkillDisableRequest = parse_strict(payload)?;
    state.backend_ready()?.skill_disable(&request).map(JsonPayload)
}

pub(crate) fn skill_remove(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: SkillRemoveRequest = parse_strict(payload)?;
    state.backend_ready()?.skill_remove(&request).map(JsonPayload)
}

pub(crate) fn mcp_add(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: McpAddRequest = parse_strict(payload)?;
    state.backend_ready()?.mcp_add(&request).map(JsonPayload)
}

pub(crate) fn mcp_trust(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: McpTrustRequest = parse_strict(payload)?;
    state.backend_ready()?.mcp_trust(&request).map(JsonPayload)
}

pub(crate) fn mcp_untrust(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: McpUntrustRequest = parse_strict(payload)?;
    state.backend_ready()?.mcp_untrust(&request).map(JsonPayload)
}

pub(crate) fn mcp_update(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: McpUpdateRequest = parse_strict(payload)?;
    state.backend_ready()?.mcp_update(&request).map(JsonPayload)
}

pub(crate) fn mcp_test(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: McpTestRequest = parse_strict(payload)?;
    state.backend_ready()?.mcp_test(&request).map(JsonPayload)
}

pub(crate) fn mcp_tools(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: McpToolsRequest = parse_strict(payload)?;
    state.backend_ready()?.mcp_tools(&request).map(JsonPayload)
}

pub(crate) fn mcp_enable(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: McpEnableRequest = parse_strict(payload)?;
    state.backend_ready()?.mcp_enable(&request).map(JsonPayload)
}

pub(crate) fn mcp_disable(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: McpDisableRequest = parse_strict(payload)?;
    state.backend_ready()?.mcp_disable(&request).map(JsonPayload)
}

pub(crate) fn mcp_remove(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: McpRemoveRequest = parse_strict(payload)?;
    state.backend_ready()?.mcp_remove(&request).map(JsonPayload)
}

pub(crate) fn catalog_refresh(state: &IpcState, payload: Value) -> Result<JsonPayload, IpcError> {
    let request: CatalogRefreshRequest = parse_strict(payload)?;
    state.backend_ready()?.catalog_refresh(&request).map(JsonPayload)
}
