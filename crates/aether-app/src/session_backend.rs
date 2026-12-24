//! 会话命令与消息分页的真实后端（M3-02；M3-03 增加权限中心命令面）。
//!
//! 覆盖 D7 命令面中的会话族与消息分页：
//! - `session_list` / `session_create` / `session_send` / `session_interrupt` /
//!   `session_dispose`：薄适配 [`aether_control::SessionManager`]（状态机/run 串行/
//!   幂等/ack 快路径语义全部在控制层，本层不复刻）；`session_create` 额外拒绝
//!   `disabled` 运行时（D5：`disabled` 不可用于新会话，M3-03 DoD3）；
//! - `messages_page`：双层契约（详见 [`MessagesPageResponse`]）——按 `last_seq` 读
//!   **events 表**（D4 补读语义；`messages.seq` 与 `events.seq` 是两条独立序列，
//!   事件流连续性只能由 events 表承载）；`last_seq` 缺省返回**尾部**一页事件
//!   （升序）并叠加 `messages` 表**尾部**一页消息基线（升序；仅该分支返回）。
//!   缺口 > [`aether_control::READBACK_MAX_GAP`]（10k）→ `readback_gap_too_large`
//!   同码透传（ADR-009 决策 2）；
//! - `runtimes_list`：监督器注册表快照（含 hello 上报的能力清单）；
//! - `permissions_pending` / `permission_resolve`（M3-03）：薄适配
//!   [`aether_control::PermissionService`]（策略/审批队列/300s 超时/审计语义全部在
//!   控制层，本层不复刻）；响应形状与错误映射见本模块文档与 M3-03 证据。
//!
//! 桥接口径与 `runtime_control` 一致：async 服务 spawn 到核心运行时 + `std::sync::mpsc`
//! 同步等待（不阻塞运行时线程），30s 硬超时。

use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::future::Future;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use aether_adapters::connection::ConnectionState;
use aether_adapters::supervisor::Supervisor;
use aether_control::{
    compose_memory_injection, config_with_session_baseline, session_baseline_from_config,
    session_title_auto, LifecycleError, MemoryInjection, PermissionError, PermissionService,
    SessionCreateOptions, SessionManager, MEMORY_INJECTION_HEADER, READBACK_MAX_GAP,
};
use aether_core::{
    auto_session_title, BotExecutionTarget, BotId, ErrorInfo, EventEnvelope, Message,
    PermissionDecision, PermissionMode, PermissionScope, Runtime, RuntimeId, RuntimeStatus,
    SessionId, SessionStatus, Workspace, WorkspaceId, WorkspaceSsh, WorkspaceTransport,
    PAUSE_RESUME_CAPABILITY, THINKING_DEPTH_CAPABILITY, THINKING_DEPTH_DEFAULT,
};
use aether_security::{
    normalize_rule_target, ApprovalTicket, PermissionResource, RuleError, RuleTargetKind,
};
use aether_store::{
    ArtifactRecord, AttachmentRecord, AuditLogRecord, PermissionRuleRecord, ReadPool, SessionQuery,
    StoreCommand, StoreOutcome, WriteQueue,
};
use serde::Serialize;
use serde_json::{json, Value};

use crate::approval_center::ApprovalContext;
use crate::ipc::backend::IpcBackend;
use crate::ipc::business::BusinessCode;
use crate::ipc::cursor;
use crate::ipc::dto::{
    ApprovalListPendingRequest, ApprovalResolveRequest, ArtifactAddRequest, ArtifactRemoveRequest,
    ArtifactsListRequest, AttachmentAddRequest, AttachmentListRequest, AttachmentRemoveRequest,
    BotDelegationConfirmRequest, BotDelegationPendingRequest, BotDeleteRequest,
    BotDuplicateRequest, BotIdRequest, BotImportRequest, BotMemoryGetRequest, BotMemoryUndoRequest,
    BotMemoryUpdateRequest, BotMemoryWriteConfirmRequest, BotMemoryWritePendingRequest,
    BotSaveRequest, BotsListRequest, MessagesPageRequest, PermissionResolveRequest,
    PermissionsPendingRequest, PresetAddRequest, PresetDeleteRequest, PresetUpdateRequest,
    PresetsListRequest, ProviderCreateRequest, ProviderDeleteRequest, ProviderModelAddRequest,
    ProviderModelToggleRequest, ProviderModelsFetchRequest, ProviderTestRequest,
    ProviderToggleRequest, ProviderUpdateRequest, ProvidersListRequest, QueueListRequest,
    RuleAddRequest, RuleDeleteRequest, RuleToggleRequest, RuleUpdateRequest,
    RuntimeAuthLoginRequest, RuntimeListToolsRequest, RuntimeModelsFetchRequest,
    RuntimesListRequest, SessionCreateRequest, SessionDeleteRequest, SessionIdRequest,
    SessionListRequest, SessionPermissionModeSetRequest, SessionRenameRequest,
    SessionSearchRequest, SessionSendRequest, SessionWorkspaceAssignRequest, SshServerIdRequest,
    SshServerListDirRequest, SshServerListRequest, SshServerSaveRequest,
    SshServerWorkspaceAddRequest, WorkspaceCreateRequest, WorkspaceDeleteRequest,
    WorkspaceSshProbeRequest, WorkspaceUpdateRequest, WorkspacesListRequest,
};
use crate::ipc::error::{IpcError, IpcErrorCode};
use crate::ipc::path::ArtifactPath;
use crate::json_payload::JsonPayload;

use crate::adapter_executor::AdapterRunExecutor;
use crate::preset_control::PresetControl;
use crate::provider_control::ProviderControl;
use crate::ssh_control::StoredSshServer;

/// 会话命令硬超时（`session.create`/`session.send` 含适配器调用预算，D6 方法表 30s）。
pub const SESSION_COMMAND_TIMEOUT: Duration = Duration::from_secs(30);

/// 全权会话准备预算：非 git 工作区复制可能远超普通命令的 30s。
pub const SANDBOX_PREPARE_TIMEOUT: Duration = Duration::from_secs(15 * 60);

/// `messages_page` 响应（ADR-009 决策 1；字段表见下）。
///
/// 双层契约（两条独立 seq 序列，仅 `events` 承载补读水位）：
/// - `events`：D4 补读语义（`last_seq` 断点 / 最近一页）→ `EventBackfillSource`；
///   缺省分支取**尾部** `limit` 条（升序，D4「上限 10k」为缺口上限而非页大小）；
/// - `messages`：会话消息历史（`messages` 表**尾部** `limit` 条，升序）→ 工作台消息
///   基线。**仅最近一页（`last_seq` 缺省）返回**：无消息时为 `Some([])`（字段存在为
///   `[]`）；补读热路径为 `None`（字段省略），不读消息表。
///
/// `complete` 边界：补读分支为「末条 seq == max_seq **或** `last_seq >= max_seq`」
/// （后者视为已到最新，返回空 `events`）；`max_seq` 缺失与最近一页分支恒 `true`。
#[derive(Debug, Clone, Serialize)]
pub struct MessagesPageResponse {
    pub session_id: String,
    /// 请求断点（`None` = 最近一页）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_seq: Option<u64>,
    /// 会话当前最大 seq（无事件为 `null`）。
    pub max_seq: Option<u64>,
    pub events: Vec<EventEnvelope>,
    /// 会话消息历史（升序；仅最近一页返回；无消息为 `Some([])`，补读页为 `None`）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub messages: Option<Vec<Message>>,
    /// 本页是否已到最新（`false` = 可能仍有后续缺口，调用方续读）。
    pub complete: bool,
    /// 不透明续读游标（仅 events 补读流；ADR-009 §9；无更多条目时省略）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
    /// 最近一页 `messages` 是否因预算/页大小被截断（ADR-009 §9；补读页恒 `false`）。
    pub messages_has_more: bool,
}

/// 非阻断警告条目（ADR-010 决策 4：`warnings[].code` 为独立命名空间，非
/// `IpcErrorCode`；登记位 = ADR-006 附录 B「警告码」子表，首项
/// `thinking_depth_unsupported`）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, specta::Type)]
pub struct SessionWarning {
    /// 警告码（稳定契约；当前唯一取值 `thinking_depth_unsupported`）。
    pub code: String,
    /// 关联请求字段。
    pub field: String,
    /// 关联运行时 id。
    pub runtime_id: String,
    /// 展示文案（不参与逻辑判断）。
    pub message: String,
}

/// `session_list` / `session_create` 响应元素定型 DTO（ADR-010 附录 B.4）。
///
/// 字段与核心 `Session` 域实体一一对应；新增可选 `workspace_root`（由
/// `sessions.workspace_id` → `workspaces.root_path` 解析，**未绑定工作区省略**；
/// 只出现在响应、不进事件 payload）与可选 `thinking_depth`（会话级档位，M3-10）。
/// 可选 `warnings` 为 `session_create` 同步能力门判定结果（ADR-010 决策 2：
/// 尽力而为交付；`session_list` 不回填、无警告省略）。
///
/// `config` / `token_usage` 用 [`JsonPayload`] 透传（与 `AetherEvent.payload` 同口径：
/// specta rc.25 对 `serde_json::Value` 的内联递归定义会栈溢出）。
#[derive(Debug, Clone, Serialize, specta::Type)]
pub struct SessionSummary {
    pub id: String,
    pub runtime_id: String,
    pub workspace_id: Option<String>,
    pub parent_session_id: Option<String>,
    pub title: String,
    pub status: crate::ipc::dto::SessionStatus,
    pub model: Option<String>,
    /// ADR-028 v0.9：会话级供应商回显（`sessions.config.aether.provider_id`；未选省略）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider_id: Option<String>,
    /// ADR-028 v0.9：供应商名称回显（供应商已删除时省略）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider_name: Option<String>,
    /// ADR-028 v0.9：供应商状态（`active|invalid|missing`；`invalid` = 停用/删除，
    /// UI 只读并禁用所有补选）。
    pub provider_state: String,
    /// ADR-028 v0.9：模型状态（`active|invalid|missing`；provider 空时 model 在任一
    /// 启用供应商中**存在且启用** → active，否则 invalid）。
    pub model_state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thinking_depth: Option<u8>,
    /// 会话级权限模式（M6-01/ADR-014 决策 3；`SessionSummary` 回显档位）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub permission_mode: Option<String>,
    /// Bot 生效来源（`sessions.bot_id`；普通助手会话省略）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bot_id: Option<String>,
    /// Bot 名称回显（优先创建时快照；Bot 已删除仍保留历史名称）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bot_name: Option<String>,
    /// 兼容旧客户端的预设投影（与 `bot_id` 同值）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preset_id: Option<String>,
    /// 兼容旧客户端的预设名称投影。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preset_name: Option<String>,
    /// 显式会话形态（`general` / `single_bot`）。
    pub session_type: String,
    /// 普通助手会话可派遣的 Bot 名册。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub allowed_bots: Vec<String>,
    /// ADR-047：Bot 会话是否命中降级链（会话头部常驻徽标依据）。
    #[serde(default, skip_serializing_if = "is_false")]
    pub bot_degraded: bool,
    pub system_prompt: Option<String>,
    pub config: JsonPayload,
    pub token_usage: JsonPayload,
    pub created_at: i64,
    pub updated_at: i64,
    pub closed_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace_root: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub warnings: Option<Vec<SessionWarning>>,
    /// M10-02/ADR-032：是否有子会话（父删除按钮置灰；默认 `false`）。
    #[serde(default)]
    pub has_children: bool,
}

fn is_false(value: &bool) -> bool {
    !*value
}

impl SessionSummary {
    /// 由核心会话实体构造；`workspace_root` 为调用方解析的工作区根（无绑定/无行 = None）。
    pub fn from_session(
        session: &aether_core::Session,
        workspace_root: Option<String>,
    ) -> Result<Self, IpcError> {
        let token_usage = serde_json::to_value(session.token_usage)
            .map_err(|error| IpcError::internal(format!("token_usage 序列化失败：{error}")))?;
        Ok(Self {
            id: session.id.as_str().to_owned(),
            runtime_id: session.runtime_id.as_str().to_owned(),
            workspace_id: session
                .workspace_id
                .as_ref()
                .map(|id| id.as_str().to_owned()),
            parent_session_id: session
                .parent_session_id
                .as_ref()
                .map(|id| id.as_str().to_owned()),
            title: session.title.clone(),
            status: session_status_to_dto(session.status),
            model: session.model.clone(),
            provider_id: session
                .config
                .get("aether")
                .and_then(|value| value.get("provider_id"))
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .map(str::to_owned),
            provider_name: None,
            provider_state: "missing".to_owned(),
            model_state: "missing".to_owned(),
            thinking_depth: Some(session.thinking_depth),
            permission_mode: Some(session.permission_mode.as_str().to_owned()),
            bot_id: session.bot_id.as_ref().map(|id| id.as_str().to_owned()),
            bot_name: session.bot_name_snapshot.clone(),
            preset_id: session.bot_id.as_ref().map(|id| id.as_str().to_owned()),
            preset_name: None,
            session_type: session.session_type.as_str().to_owned(),
            allowed_bots: session
                .allowed_bots
                .iter()
                .map(|id| id.as_str().to_owned())
                .collect(),
            bot_degraded: session
                .config
                .get("aether")
                .and_then(|value| value.get("bot_degraded"))
                .and_then(Value::as_bool)
                .unwrap_or(false),
            system_prompt: session.system_prompt.clone(),
            config: JsonPayload(session.config.clone()),
            token_usage: JsonPayload(token_usage),
            created_at: session.created_at,
            updated_at: session.updated_at,
            closed_at: session.closed_at,
            workspace_root,
            warnings: None,
            has_children: false,
        })
    }

    /// 同步能力门警告（`session_create`：runtime ready 且未声明 `thinking_depth`）。
    pub fn with_warnings(mut self, warnings: Option<Vec<SessionWarning>>) -> Self {
        self.warnings = warnings;
        self
    }

    /// ADR-047：标记 Bot 会话命中降级链。
    #[must_use]
    pub fn with_bot_degraded(mut self, degraded: bool) -> Self {
        self.bot_degraded = degraded;
        self
    }

    /// 回显 Bot 生效来源（ADR-047：`bot_id` 已在 `from_session` 落位，此处补齐名称；
    /// 无 Bot → 两者均省略）。
    #[must_use]
    pub fn with_bot(mut self, bot: Option<&aether_core::Bot>) -> Self {
        match bot {
            Some(bot) => {
                self.bot_id = Some(bot.id.as_str().to_owned());
                self.bot_name = Some(bot.name.clone());
                self.preset_id = Some(bot.id.as_str().to_owned());
                self.preset_name = Some(bot.name.clone());
            }
            None => {
                self.bot_id = None;
                self.bot_name = None;
                self.preset_id = None;
                self.preset_name = None;
            }
        }
        self
    }

    /// ADR-028 v0.9：按当前供应商/模型目录回显 `provider_state` / `model_state`。
    #[must_use]
    pub fn with_provider_selection(
        mut self,
        providers: &[aether_store::ProviderRecord],
        models: &[aether_store::ProviderModelRecord],
    ) -> Self {
        let (name, provider_state, model_state) = provider_selection_state(
            self.provider_id.as_deref(),
            self.model.as_deref(),
            &self.runtime_id,
            providers,
            models,
        );
        self.provider_name = name;
        self.provider_state = provider_state.to_owned();
        self.model_state = model_state.to_owned();
        self
    }
}

/// 供应商/模型状态判定（ADR-028 v0.9 §2.1-4 回显状态）。
///
/// - `provider_state`：未选 → `missing`；存在且启用 → `active`；停用/删除 → `invalid`；
/// - `model_state`：provider 已选 → 仅该 provider 的启用模型算 `active`；provider 空 →
///   任一启用 provider 中**存在且启用** → `active`，否则 `invalid`；无 model → `missing`；
/// - provider 失效优先：`provider_state=invalid` 时 `model_state=invalid`（UI 只读，
///   禁用所有补选）。
fn is_account_login_runtime(runtime_id: &str) -> bool {
    runtime_id == "grok-build" || runtime_id.starts_with("cursor")
}

fn provider_selection_state(
    provider_id: Option<&str>,
    model: Option<&str>,
    runtime_id: &str,
    providers: &[aether_store::ProviderRecord],
    models: &[aether_store::ProviderModelRecord],
) -> (Option<String>, &'static str, &'static str) {
    let model = model.filter(|value| !value.is_empty());
    // ADR-046：账号登录型运行时（Grok Build / Cursor）不使用 provider；
    // 模型为运行时级清单，非空即 active。
    if is_account_login_runtime(runtime_id) && provider_id.is_none() && model.is_some() {
        return (None, "missing", "active");
    }
    let Some(provider_id) = provider_id.filter(|value| !value.is_empty()) else {
        let model_state = match model {
            None => "missing",
            Some(model) => {
                if providers.iter().any(|provider| {
                    provider.enabled
                        && models.iter().any(|candidate| {
                            candidate.provider_id == provider.id
                                && candidate.model_id == model
                                && candidate.enabled
                        })
                }) {
                    "active"
                } else {
                    "invalid"
                }
            }
        };
        return (None, "missing", model_state);
    };
    let Some(provider) = providers.iter().find(|item| item.id == provider_id) else {
        return (None, "invalid", "invalid");
    };
    if !provider.enabled {
        return (Some(provider.name.clone()), "invalid", "invalid");
    }
    let model_state = match model {
        None => "missing",
        Some(model) => {
            if models.iter().any(|candidate| {
                candidate.provider_id == provider_id
                    && candidate.model_id == model
                    && candidate.enabled
            }) {
                "active"
            } else {
                "invalid"
            }
        }
    };
    (Some(provider.name.clone()), "active", model_state)
}

/// 能力门同步判定（ADR-010 决策 2）：runtime ready 且未声明 `thinking_depth` 能力时
/// 返回 `warnings[0].code="thinking_depth_unsupported"`（非阻断；延迟判定路径——
/// runtime 未 ready——不产生响应警告，以 `SessionSummary.thinking_depth` 回显为准）。
pub fn thinking_depth_warning(
    runtime_ready: bool,
    capabilities: &[String],
    runtime_id: &str,
) -> Option<Vec<SessionWarning>> {
    if runtime_ready
        && !capabilities
            .iter()
            .any(|item| item == THINKING_DEPTH_CAPABILITY)
    {
        return Some(vec![SessionWarning {
            code: "thinking_depth_unsupported".to_owned(),
            field: "thinking_depth".to_owned(),
            runtime_id: runtime_id.to_owned(),
            message: "当前运行时不支持思考深度，已按默认档位运行".to_owned(),
        }]);
    }
    None
}

/// 模型硬条件（M7-02/ADR-022 §2.1#2②）：存在**启用**供应商提供该模型（供应商行与
/// 模型行均 `enabled`）。M7-06 完成消费映射物化前的既有数据口径判定。
async fn provider_provides_model(reads: &ReadPool, model: &str) -> Result<bool, IpcError> {
    let providers = reads
        .providers()
        .await
        .map_err(|error| IpcError::internal(format!("供应商读取失败：{error}")))?;
    if !providers.iter().any(|provider| provider.enabled) {
        return Ok(false);
    }
    let models = reads
        .provider_models()
        .await
        .map_err(|error| IpcError::internal(format!("供应商模型读取失败：{error}")))?;
    Ok(models.iter().any(|candidate| {
        candidate.enabled
            && candidate.model_id == model
            && providers
                .iter()
                .any(|provider| provider.enabled && provider.id == candidate.provider_id)
    }))
}

/// 候选摘要（`no_candidate_runtime` 消息「可用运行时清单一旁展示」文本）。
fn candidate_summary(candidates: &[aether_control::RouteCandidate]) -> String {
    if candidates.is_empty() {
        return "（无）".to_owned();
    }
    candidates
        .iter()
        .map(|candidate| {
            format!(
                "{}[{}，enabled={}]",
                candidate.id,
                candidate.status.as_str(),
                candidate.enabled
            )
        })
        .collect::<Vec<_>>()
        .join("，")
}

/// 工作区绑定（M3-08；设计 D14/ADR-004 决策 3；M7-08/R15 语义收敛）。
///
/// 语义：`root_path` 为 canonical 路径；`workspace_set` 后**新会话**按该工作区注入
/// 记忆文件并把**缺省**权限基准目录换绑到同一根（`PermissionService` 策略引擎重建）；
/// **既有会话保持创建时基准**（M7-08/R15：`sessions.config.aether.workspace_baseline_root`
/// 快照，不因换根迁移；见 ADR-014 附录 B 不变量 11）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkspaceBinding {
    pub id: WorkspaceId,
    pub name: String,
    pub root_path: std::path::PathBuf,
}

impl WorkspaceBinding {
    fn from_row(workspace: &Workspace) -> Self {
        Self {
            id: workspace.id.clone(),
            name: workspace.name.clone(),
            root_path: std::path::PathBuf::from(&workspace.root_path),
        }
    }

    /// 响应形状（`workspace_set` 回执；字段与 `workspaces` 表一致）。
    fn to_json(&self) -> Value {
        json!({
            "workspace_id": self.id.as_str(),
            "name": self.name,
            "root_path": self.root_path.to_string_lossy(),
        })
    }
}

/// 会话命令后端（装饰器：其余命令透传内层）。
/// 自动标题任务清理守卫（任务结束/panic 时从去重集合移除）。
struct TitleJobGuard {
    jobs: Arc<Mutex<HashSet<SessionId>>>,
    session: SessionId,
}

impl Drop for TitleJobGuard {
    fn drop(&mut self) {
        let mut jobs = match self.jobs.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        jobs.remove(&self.session);
    }
}

#[derive(Debug, Clone, Copy)]
enum RuntimeAction {
    Models,
    AuthLogin,
}

/// 工作区是否属于指定 SSH 服务器（按 host/port/username 三元组匹配）。
fn workspace_matches_ssh_server(workspace: &Workspace, server: &StoredSshServer) -> bool {
    workspace.transport == WorkspaceTransport::Ssh
        && workspace.ssh.as_ref().is_some_and(|ssh| {
            ssh.host == server.host && ssh.port == server.port && ssh.username == server.username
        })
}

async fn load_ssh_servers(reads: &ReadPool) -> Result<Vec<StoredSshServer>, IpcError> {
    let raw = reads
        .setting(crate::ipc::dto::SSH_SERVERS_KEY)
        .await
        .map_err(|error| IpcError::internal(format!("读取 SSH 服务器列表失败：{error}")))?;
    match raw {
        None => Ok(Vec::new()),
        Some(text) => serde_json::from_str::<Vec<StoredSshServer>>(&text)
            .map_err(|error| IpcError::internal(format!("SSH 服务器列表损坏：{error}"))),
    }
}

async fn find_ssh_server(reads: &ReadPool, server_id: &str) -> Result<StoredSshServer, IpcError> {
    let servers = load_ssh_servers(reads).await?;
    servers
        .into_iter()
        .find(|server| server.server_id == server_id)
        .ok_or_else(|| IpcError::invalid_value(format!("SSH 服务器不存在（{server_id}）")))
}

/// 服务器级探测用工作区：优先复用该服务器下已有工作区（cwd 为真实远端路径），
/// 否则用服务器元数据构造临时 SSH 工作区（根 `/`）供运行时列表探测。
fn workspace_for_server_probe(
    server: &StoredSshServer,
    workspaces: &[Workspace],
) -> Result<Workspace, IpcError> {
    if let Some(workspace) = workspaces
        .iter()
        .find(|workspace| workspace_matches_ssh_server(workspace, server))
    {
        return Ok(workspace.clone());
    }
    let id = WorkspaceId::new(server.server_id.clone())
        .map_err(|error| IpcError::internal(format!("服务器 id 非法：{error}")))?;
    let ssh = WorkspaceSsh {
        host: server.host.clone(),
        port: server.port,
        username: server.username.clone(),
        auth_kind: server.auth_kind,
        credential_ref: server.credential_ref.clone(),
        key_path: server.key_path.clone(),
        host_key_fingerprint: server.host_key_fingerprint.clone(),
        remote_os: server.remote_os.clone(),
        remote_arch: server.remote_arch.clone(),
        runtime_version: server.runtime_version.clone(),
        last_status: server.last_status.clone(),
        last_error: server.last_error.clone(),
    };
    Ok(Workspace {
        id,
        name: server.name.clone(),
        root_path: "/".to_owned(),
        memory_files: Vec::new(),
        transport: WorkspaceTransport::Ssh,
        ssh: Some(ssh),
        created_at: server.created_at,
        updated_at: server.updated_at,
    })
}

async fn probe_workspace_for_server(
    reads: &ReadPool,
    server: &StoredSshServer,
) -> Result<Workspace, IpcError> {
    let workspaces = reads
        .workspaces()
        .await
        .map_err(|error| IpcError::internal(format!("读取工作区失败：{error}")))?;
    workspace_for_server_probe(server, &workspaces)
}

async fn resolve_scope_workspace(
    reads: &ReadPool,
    workspace_id: Option<&str>,
    server_id: Option<&str>,
) -> Result<Option<Workspace>, IpcError> {
    if let Some(server_id) = server_id {
        let server = find_ssh_server(reads, server_id).await?;
        return Ok(Some(probe_workspace_for_server(reads, &server).await?));
    }
    match workspace_id {
        Some(value) => {
            let id = WorkspaceId::new(value)
                .map_err(|error| IpcError::internal(format!("workspace_id 非法：{error}")))?;
            let workspace = reads
                .workspace(&id)
                .await
                .map_err(|error| IpcError::internal(format!("工作区读取失败：{error}")))?
                .ok_or_else(|| IpcError::workspace_not_found(id.as_str()))?;
            Ok(Some(workspace))
        }
        None => Ok(None),
    }
}

/// ADR-046：适配器 `business_code` → IPC 业务码（登录/CLI 缺失可操作错误）。
fn runtime_error_to_ipc(error: ErrorInfo) -> IpcError {
    match error.code.as_str() {
        "runtime_auth_required" => IpcError::invalid_value(error.message)
            .with_business_code(BusinessCode::RuntimeAuthRequired),
        "runtime_cli_missing" => IpcError::core_not_ready(error.message)
            .with_business_code(BusinessCode::RuntimeCliMissing),
        _ if error.message.contains("runtime_cli_missing")
            || error.message.contains("未找到 Grok Build CLI") =>
        {
            IpcError::core_not_ready(error.message)
                .with_business_code(BusinessCode::RuntimeCliMissing)
        }
        _ if error.message.contains("runtime_auth_required")
            || error.message.contains("Grok Build 未登录") =>
        {
            IpcError::invalid_value(error.message)
                .with_business_code(BusinessCode::RuntimeAuthRequired)
        }
        _ => IpcError::internal(error.message),
    }
}

pub struct SessionBackend {
    inner: Arc<dyn IpcBackend>,
    manager: Option<SessionManager>,
    executor: Option<Arc<AdapterRunExecutor>>,
    reads: Option<ReadPool>,
    supervisor: Option<Arc<Supervisor>>,
    /// 权限服务（M3-03；`None` = 未接线 → 权限命令回 `core_not_ready`）。
    permissions: Option<PermissionService>,
    /// 工作区写路径（M3-08 `workspace_set` 的 `workspaces` 落库；`None` = 未接线）。
    write: Option<WriteQueue>,
    /// 供应商命令执行体（M3-11；`None` = 未接线 → 供应商命令回 `core_not_ready`）。
    providers: Option<ProviderControl>,
    /// Agent 预设命令执行体（M7-09；`None` = 未接线 → 预设命令回 `core_not_ready`）。
    presets: Option<PresetControl>,
    /// ADR-047：Bot 命令执行体（`None` = 未接线 → Bot 命令回 `core_not_ready`）。
    bots: Option<crate::bot_control::BotControl>,
    /// ADR-047：工作流全局审批中心（上下文 + 3s 通知聚合）。
    approvals: Option<Arc<crate::approval_center::ApprovalCenter>>,
    /// ADR-047：Bot 首次派遣确认（待确认列表 + 决议）。
    delegation: Option<Arc<crate::bot_delegation::BotDelegationGate>>,
    /// ADR-045：SSH 工作区命令执行体（`None` = 未接线 → SSH 命令回 `core_not_ready`）。
    ssh: Option<crate::ssh_control::SshControl>,
    /// ADR-048 扩展中心服务。
    extensions: Option<crate::extensions::ExtensionsService>,
    /// ADR-028 v0.9：供应商凭据预检（broker 可用性 + key 可读；读取后立即丢弃）。
    provider_env: Option<Arc<crate::provider_env::ProviderEnvHook>>,
    /// 当前工作区绑定（M3-08；`None` = 未绑定）。
    workspace: Arc<Mutex<Option<WorkspaceBinding>>>,
    /// 数据目录（M7-08 `workspaces_list` 合成组「默认（数据目录）」的根路径展示）。
    data_dir: Option<std::path::PathBuf>,
    handle: tokio::runtime::Handle,
    timeout: Duration,
    /// 自动补读缺口上限（默认 [`READBACK_MAX_GAP`]；常量级调参，测试注入用）。
    gap_limit: u64,
    /// 自动标题生成在途任务（按会话去重；避免首条消息并发发送触发多次模型调用）。
    title_jobs: Arc<Mutex<HashSet<SessionId>>>,
}

impl SessionBackend {
    pub fn new(
        inner: Arc<dyn IpcBackend>,
        manager: Option<SessionManager>,
        executor: Option<Arc<AdapterRunExecutor>>,
        reads: Option<ReadPool>,
        supervisor: Option<Arc<Supervisor>>,
        handle: tokio::runtime::Handle,
    ) -> Self {
        Self {
            inner,
            manager,
            executor,
            reads,
            supervisor,
            permissions: None,
            write: None,
            providers: None,
            presets: None,
            bots: None,
            approvals: None,
            delegation: None,
            ssh: None,
            extensions: None,
            provider_env: None,
            workspace: Arc::new(Mutex::new(None)),
            data_dir: None,
            handle,
            timeout: SESSION_COMMAND_TIMEOUT,
            gap_limit: READBACK_MAX_GAP,
            title_jobs: Arc::new(Mutex::new(HashSet::new())),
        }
    }

    /// 只读连接池句柄（M10-01 编排 agent 节点轮询 run/消息；`None` = 未接线）。
    pub fn read_pool(&self) -> Option<ReadPool> {
        self.reads.clone()
    }

    /// ADR-047 T3-2：派遣达上限后刷新调用方会话的注入工具目录。
    pub fn refresh_delegation_tools(&self, session_id: SessionId) -> Result<bool, IpcError> {
        let executor = self
            .executor
            .clone()
            .ok_or_else(|| IpcError::core_not_ready("执行器未接线：无法刷新派遣工具目录"))?;
        let reads = self
            .reads
            .clone()
            .ok_or_else(|| IpcError::core_not_ready("存储未就绪：无法刷新派遣工具目录"))?;
        self.call(async move {
            let session = reads
                .session(&session_id)
                .await
                .map_err(|error| IpcError::internal(format!("会话读取失败：{error}")))?
                .ok_or_else(|| IpcError::session_not_found(session_id.as_str()))?;
            executor
                .refresh_delegation_tools(&session)
                .await
                .map_err(|error| IpcError::internal(error.message))
        })
    }

    /// 单写队列句柄（M10-01 agent 节点写 `sessions.parent_session_id`；`None` = 未接线）。
    pub fn write_queue(&self) -> Option<WriteQueue> {
        self.write.clone()
    }

    /// 注入数据目录（M7-08：合成组「默认（数据目录）」的根路径展示；`None` = 不展示）。
    #[must_use]
    pub fn with_data_dir(mut self, data_dir: impl Into<std::path::PathBuf>) -> Self {
        self.data_dir = Some(data_dir.into());
        self
    }

    /// 注入权限服务（M3-03；`permissions_pending` / `permission_resolve` 的真实数据源）。
    #[must_use]
    pub fn with_permissions(mut self, permissions: PermissionService) -> Self {
        self.permissions = Some(permissions);
        self
    }

    /// 注入存储写路径（M3-08 `workspace_set` 的 `workspaces` 落库与换绑；
    /// M3-09 `artifact_add`/`artifact_remove` 的 `artifacts` 落库复用同一队列）。
    #[must_use]
    pub fn with_workspace_store(mut self, write: WriteQueue) -> Self {
        self.write = Some(write);
        self
    }

    /// 注入供应商命令执行体（M3-11：`providers_list` / `provider_*` 七命令）。
    #[must_use]
    pub fn with_providers(mut self, providers: ProviderControl) -> Self {
        self.providers = Some(providers);
        self
    }

    /// ADR-045：注入 SSH 工作区命令执行体。
    #[must_use]
    pub fn with_ssh(mut self, ssh: crate::ssh_control::SshControl) -> Self {
        self.ssh = Some(ssh);
        self
    }

    /// ADR-048 扩展中心服务注入。
    #[must_use]
    pub fn with_extensions(mut self, extensions: crate::extensions::ExtensionsService) -> Self {
        self.extensions = Some(extensions);
        self
    }

    fn extensions_required(&self) -> Result<&crate::extensions::ExtensionsService, IpcError> {
        self.extensions.as_ref().ok_or_else(|| {
            IpcError::core_not_ready("扩展中心服务未启用（core_not_ready）")
        })
    }

    fn reconcile_extensions_after_bot_change(&self) {
        let Some(service) = self.extensions.as_ref() else {
            return;
        };
        if let Err(error) = service.reconcile_bot_bindings() {
            tracing::warn!(
                error = %error,
                "Bot 配置变更后同步扩展本机视图失败（下次快照/会话会重试）"
            );
        }
    }

    fn ssh_required(&self) -> Result<&crate::ssh_control::SshControl, IpcError> {
        self.ssh.as_ref().ok_or_else(|| {
            IpcError::not_implemented("workspace_ssh_probe 未接线（core_not_ready）")
        })
    }

    fn read_ssh_servers(&self) -> Result<Vec<StoredSshServer>, IpcError> {
        let reads = self.reads_required()?.clone();
        self.call(async move {
            let raw = reads
                .setting(crate::ipc::dto::SSH_SERVERS_KEY)
                .await
                .map_err(|error| IpcError::internal(format!("读取 SSH 服务器列表失败：{error}")))?;
            match raw {
                None => Ok(Vec::new()),
                Some(text) => serde_json::from_str::<Vec<StoredSshServer>>(&text)
                    .map_err(|error| IpcError::internal(format!("SSH 服务器列表损坏：{error}"))),
            }
        })
    }

    fn write_ssh_servers(
        &self,
        servers: &[StoredSshServer],
        updated_at: i64,
    ) -> Result<(), IpcError> {
        let write = self.write_required()?.clone();
        let text = serde_json::to_string(servers)
            .map_err(|error| IpcError::internal(format!("序列化 SSH 服务器列表失败：{error}")))?;
        self.call(async move {
            write
                .execute(StoreCommand::UpsertSetting {
                    key: crate::ipc::dto::SSH_SERVERS_KEY.to_owned(),
                    value: text,
                    updated_at,
                })
                .await
                .map(|_| ())
                .map_err(|error| IpcError::internal(format!("保存 SSH 服务器列表失败：{error}")))
        })
    }

    fn workspaces_referencing_server(&self, server: &StoredSshServer) -> Result<usize, IpcError> {
        let reads = self.reads_required()?.clone();
        let host = server.host.clone();
        let port = server.port;
        let username = server.username.clone();
        self.call(async move {
            let workspaces = reads
                .workspaces()
                .await
                .map_err(|error| IpcError::internal(format!("读取工作区失败：{error}")))?;
            Ok(workspaces
                .iter()
                .filter(|workspace| {
                    workspace.transport == WorkspaceTransport::Ssh
                        && workspace.ssh.as_ref().is_some_and(|ssh| {
                            ssh.host == host && ssh.port == port && ssh.username == username
                        })
                })
                .count())
        })
    }

    /// 供应商命令执行体（未接线 → 供应商命令回 `core_not_ready`）。
    fn providers_required(&self) -> Result<&ProviderControl, IpcError> {
        self.providers.as_ref().ok_or_else(|| {
            IpcError::core_not_ready(
                "供应商后端未接线：providers_list / provider_* 不可用（启动序列未完成）",
            )
        })
    }

    /// 注入 Agent 预设命令执行体（M7-09：`presets_list` / `preset_*` 四命令）。
    #[must_use]
    pub fn with_presets(mut self, presets: PresetControl) -> Self {
        self.presets = Some(presets);
        self
    }

    /// ADR-047：注入 Bot 命令执行体（`bots_list` / `bot_*` / `runtime_list_tools`）。
    #[must_use]
    pub fn with_bots(mut self, bots: crate::bot_control::BotControl) -> Self {
        self.bots = Some(bots);
        self
    }

    /// ADR-047：注入工作流审批中心（工作流执行器与命令层共享）。
    #[must_use]
    pub fn with_approvals(
        mut self,
        approvals: Arc<crate::approval_center::ApprovalCenter>,
    ) -> Self {
        self.approvals = Some(approvals);
        self
    }

    /// 工作流审批中心句柄（工作流 session executor 注入用）。
    pub fn approvals(&self) -> Option<Arc<crate::approval_center::ApprovalCenter>> {
        self.approvals.clone()
    }

    /// ADR-047：注入 Bot 首次派遣确认门。
    #[must_use]
    pub fn with_delegation_gate(
        mut self,
        delegation: Arc<crate::bot_delegation::BotDelegationGate>,
    ) -> Self {
        self.delegation = Some(delegation);
        self
    }

    pub fn delegation(&self) -> Option<Arc<crate::bot_delegation::BotDelegationGate>> {
        self.delegation.clone()
    }

    /// Bot 命令执行体（未接线 → Bot 命令回 `core_not_ready`）。
    fn bots_required(&self) -> Result<&crate::bot_control::BotControl, IpcError> {
        self.bots.as_ref().ok_or_else(|| {
            IpcError::core_not_ready(
                "Bot 后端未接线：bots_list / bot_* / runtime_list_tools 不可用（启动序列未完成）",
            )
        })
    }

    /// 注入供应商凭据预检（ADR-028 v0.9：`session_create` fail-fast + 旧会话补选）。
    #[must_use]
    pub fn with_provider_env(
        mut self,
        provider_env: Arc<crate::provider_env::ProviderEnvHook>,
    ) -> Self {
        self.provider_env = Some(provider_env);
        self
    }

    /// 预设命令执行体（未接线 → 预设命令回 `core_not_ready`）。
    fn presets_required(&self) -> Result<&PresetControl, IpcError> {
        self.presets.as_ref().ok_or_else(|| {
            IpcError::core_not_ready(
                "预设后端未接线：presets_list / preset_* 不可用（启动序列未完成）",
            )
        })
    }

    /// 存储写路径（未接线 → 引用写命令回 `core_not_ready`）。
    fn write_required(&self) -> Result<&WriteQueue, IpcError> {
        self.write.as_ref().ok_or_else(|| {
            IpcError::core_not_ready(
                "存储写路径未接线：artifact_add / artifact_remove 不可用（启动序列未完成）",
            )
        })
    }

    /// 当前工作区绑定（诊断/测试；`None` = 未绑定）。
    pub fn workspace_binding(&self) -> Option<WorkspaceBinding> {
        lock_workspace(&self.workspace).clone()
    }

    /// 启动恢复：最近绑定的工作区（M3-08；无绑定/根不存在 → 不绑定，权限基准保持
    /// 启动默认）。在核心启动序列内调用一次（存储/权限服务就绪后）。
    pub async fn restore_workspace_binding(&self) -> Result<Option<WorkspaceBinding>, IpcError> {
        let Some(reads) = &self.reads else {
            return Ok(None);
        };
        let Some(workspace) = reads
            .workspaces_latest()
            .await
            .map_err(|error| IpcError::internal(format!("工作区恢复读取失败：{error}")))?
        else {
            return Ok(None);
        };
        let binding = WorkspaceBinding::from_row(&workspace);
        if !binding.root_path.is_dir() {
            tracing::warn!(
                workspace_id = %binding.id,
                root_path = %binding.root_path.display(),
                "工作区根不存在：跳过启动绑定（权限基准保持启动默认）"
            );
            return Ok(None);
        }
        if let Some(service) = &self.permissions {
            service
                .set_workspace_root(&binding.root_path)
                .map_err(|error| {
                    IpcError::invalid_value(format!("工作区根不可用（策略引擎换根失败）：{error}"))
                })?;
        }
        *lock_workspace(&self.workspace) = Some(binding.clone());
        Ok(Some(binding))
    }

    /// 覆盖自动补读缺口上限（测试/故障注入；默认 `READBACK_MAX_GAP`）。
    #[must_use]
    pub fn with_gap_limit(mut self, gap_limit: u64) -> Self {
        self.gap_limit = gap_limit;
        self
    }

    /// 当前缺口上限（诊断）。
    pub fn gap_limit(&self) -> u64 {
        self.gap_limit
    }

    fn manager_required(&self) -> Result<&SessionManager, IpcError> {
        self.manager.as_ref().ok_or_else(|| {
            IpcError::core_not_ready("会话后端未接线：启动序列尚未完成存储/管线注入")
        })
    }

    fn reads_required(&self) -> Result<&ReadPool, IpcError> {
        self.reads.as_ref().ok_or_else(|| {
            IpcError::core_not_ready("会话后端未接线：read 连接池不可用（启动失败或未完成）")
        })
    }

    fn permissions_required(&self) -> Result<&PermissionService, IpcError> {
        self.permissions.as_ref().ok_or_else(|| {
            IpcError::core_not_ready(
                "权限服务未接线：permissions_pending / permission_resolve 不可用",
            )
        })
    }

    /// ADR-046：运行时级命令（模型/登录）统一解析工作区/服务器作用域 + 派生运行时。
    fn runtime_command(
        &self,
        runtime_id: String,
        workspace_id: Option<String>,
        server_id: Option<String>,
        action: RuntimeAction,
    ) -> Result<Value, IpcError> {
        if runtime_id != "grok-build" {
            return Err(IpcError::invalid_value(format!(
                "运行时 {runtime_id} 不支持该命令（当前仅 grok-build）"
            )));
        }
        let executor = self.executor.clone().ok_or_else(|| {
            IpcError::core_not_ready(
                "run 执行器未接线：运行时模型/登录命令不可用（启动序列未完成）",
            )
        })?;
        let reads = self.reads.clone();
        let timeout = match action {
            RuntimeAction::Models => self.timeout,
            RuntimeAction::AuthLogin => Duration::from_secs(60),
        };
        self.call_with_timeout(
            async move {
                let workspace = match (workspace_id, server_id) {
                    (None, None) => None,
                    (workspace_id, server_id) => {
                        let reads = reads.ok_or_else(|| {
                            IpcError::core_not_ready("存储未就绪：无法解析运行时作用域")
                        })?;
                        resolve_scope_workspace(
                            &reads,
                            workspace_id.as_deref(),
                            server_id.as_deref(),
                        )
                        .await?
                    }
                };
                let runtime = RuntimeId::new(runtime_id)
                    .map_err(|error| IpcError::internal(format!("runtime_id 非法：{error}")))?;
                let result = match action {
                    RuntimeAction::Models => {
                        executor.runtime_models(&runtime, workspace.as_ref()).await
                    }
                    RuntimeAction::AuthLogin => {
                        executor
                            .runtime_auth_login(&runtime, workspace.as_ref())
                            .await
                    }
                };
                result.map_err(runtime_error_to_ipc)
            },
            timeout,
        )
    }

    /// 同步桥接：spawn 到核心运行时并等待（与 `SupervisorControl::call` 同口径）。
    fn call<T, F>(&self, future: F) -> Result<T, IpcError>
    where
        T: Send + 'static,
        F: Future<Output = Result<T, IpcError>> + Send + 'static,
    {
        self.call_with_timeout(future, self.timeout)
    }

    fn call_with_timeout<T, F>(&self, future: F, timeout: Duration) -> Result<T, IpcError>
    where
        T: Send + 'static,
        F: Future<Output = Result<T, IpcError>> + Send + 'static,
    {
        let (sender, receiver) = std::sync::mpsc::channel();
        self.handle.spawn(async move {
            let _ = sender.send(future.await);
        });
        receiver.recv_timeout(timeout).map_err(|_| {
            IpcError::internal(format!("会话命令超时（>{timeout:?}，核心未在预算内返回）"))
        })?
    }
}

impl IpcBackend for SessionBackend {
    fn health(&self) -> Result<Value, IpcError> {
        self.inner.health()
    }

    /// M10-07/ADR-037：队列位置/等待原因/优先级（只读；`queue_list`）。
    fn queue_list(&self, request: &QueueListRequest) -> Result<Value, IpcError> {
        let manager = self.manager_required()?.clone();
        let session_id = request.session_id.clone();
        let limit = request.limit_value()?;
        let offset = request.offset_value()?;
        self.call(async move {
            let session_id = match session_id {
                Some(value) => Some(
                    aether_core::SessionId::new(value)
                        .map_err(|_| IpcError::invalid_format("session_id", "必须是 26 位 ULID"))?,
                ),
                None => None,
            };
            let report = manager.queue_list(session_id.as_ref(), limit, offset).await;
            let items = report
                .items
                .iter()
                .map(|entry| {
                    json!({
                        "run_id": entry.run_id.as_str(),
                        "session_id": entry.session_id.as_str(),
                        "position": entry.position,
                        "priority": entry.priority,
                        "score": entry.score,
                        "queued_at": entry.queued_at,
                        "wait_ms": entry.wait_ms,
                        "wait_reason": entry.wait_reason,
                    })
                })
                .collect::<Vec<_>>();
            Ok(json!({
                "items": items,
                "total": report.total,
                "gate": {
                    "limit": report.gate.limit,
                    "active": report.gate.active,
                    "queued": report.gate.queued,
                },
            }))
        })
    }

    fn runtimes_list(&self, request: &RuntimesListRequest) -> Result<Value, IpcError> {
        let supervisor = self.supervisor.clone().ok_or_else(|| {
            IpcError::core_not_ready("监督器未接线：runtimes_list 不可用（启动序列未完成）")
        })?;
        let reads = self.reads.clone();
        let executor = self.executor.clone();
        let workspace_id = request.workspace_id.clone();
        let server_id = request.server_id.clone();
        self.call(async move {
            // M7-01/ADR-015 决策 6：`enabled` 取持久化偏好（`runtimes.enabled`），
            // `active_sessions` = 在途计数（与 `runtime_disable` 确认门同源读路径）。
            // 无存储接线的测试构造回退构建期缺省（`RuntimeManifest.enabled`；计数 0）。
            let preferences = match &reads {
                Some(reads) => reads.runtime_preferences().await.map_err(|error| {
                    IpcError::internal(format!("运行时启停偏好读取失败：{error}"))
                })?,
                None => std::collections::BTreeMap::new(),
            };
            let active_work = match &reads {
                Some(reads) => reads.active_work_counts().await.map_err(|error| {
                    IpcError::internal(format!("在途会话计数读取失败：{error}"))
                })?,
                None => std::collections::BTreeMap::new(),
            };
            // ADR-045/ADR-046：带 `server_id` 时按 SSH 服务器探测；带 `workspace_id` 时
            // 按工作区解析；SSH 服务器/工作区派生远端监督器探测，本地保持本机快照。
            let workspace = if workspace_id.is_some() || server_id.is_some() {
                let scope_reads = reads.as_ref().ok_or_else(|| {
                    IpcError::core_not_ready("存储未就绪：无法解析运行时作用域")
                })?;
                resolve_scope_workspace(
                    scope_reads,
                    workspace_id.as_deref(),
                    server_id.as_deref(),
                )
                .await?
            } else {
                None
            };
            let remote_workspace = workspace
                .as_ref()
                .filter(|workspace| workspace.transport == WorkspaceTransport::Ssh);
            let supervisor = match remote_workspace {
                Some(workspace) => {
                    let executor = executor.as_ref().ok_or_else(|| {
                        IpcError::core_not_ready(
                            "执行器未接线：SSH 工作区运行时探测不可用（启动序列未完成）",
                        )
                    })?;
                    executor
                        .prepare_workspace_runtimes(workspace, &preferences)
                        .await
                        .map_err(runtime_error_to_ipc)?
                }
                None => supervisor,
            };
            let mut runtimes = Vec::new();
            for id in supervisor.runtime_ids() {
                let Some(runtime) = supervisor.get(&id) else {
                    continue;
                };
                let (status, reason) = runtime.summary_snapshot();
                let manifest = runtime.manifest();
                let capabilities = match runtime.connection().await {
                    Some(connection) => match connection.state() {
                        ConnectionState::Ready(hello) | ConnectionState::Degraded { hello, .. } => {
                            let mut capabilities = hello.runtime.capabilities;
                            for capability in aether_core::static_capabilities(&id) {
                                if !capabilities.iter().any(|item| item == capability) {
                                    capabilities.push((*capability).to_owned());
                                }
                            }
                            capabilities
                        }
                        ConnectionState::Connecting | ConnectionState::Disconnected(_) => {
                            aether_core::static_capabilities(&id)
                                .iter()
                                .map(|capability| (*capability).to_owned())
                                .collect()
                        }
                    },
                    None => aether_core::static_capabilities(&id)
                        .iter()
                        .map(|capability| (*capability).to_owned())
                        .collect(),
                };
                let enabled = preferences.get(&id).copied().unwrap_or(manifest.enabled);
                let active_sessions = active_work.get(&id).copied().unwrap_or(0);
                // ADR-046：Grok Build 登录态（best-effort；失败不阻断运行时列表）。
                let mut auth_state: Option<String> = None;
                if id == "grok-build" && status == RuntimeStatus::Ready {
                    // 只对已就绪运行时探测；本地轮询不拉起适配器，SSH 已在上面按需探测。
                    if let Some(executor) = &executor {
                        if let Ok(runtime_id) = RuntimeId::new(id.clone()) {
                            if let Ok(value) = executor
                                .runtime_auth_status(&runtime_id, remote_workspace)
                                .await
                            {
                                auth_state = value["state"].as_str().map(str::to_owned);
                            }
                        }
                    }
                }
                let mut entry = json!({
                    "id": manifest.id,
                    "name": manifest.name,
                    "kind": manifest.kind,
                    "version": manifest.version,
                    "protocol": manifest.protocol,
                    "capabilities": capabilities,
                    "enabled": enabled,
                    "status": status.as_str(),
                    "status_reason": reason.map(|reason| reason.as_str()),
                    "active_sessions": active_sessions,
                });
                if let Some(state) = auth_state {
                    entry["auth_state"] = Value::String(state);
                }
                runtimes.push(entry);
            }
            runtimes.sort_by(|left, right| {
                left["id"]
                    .as_str()
                    .unwrap_or("")
                    .cmp(right["id"].as_str().unwrap_or(""))
            });
            Ok(Value::Array(runtimes))
        })
    }

    /// ADR-010 附录 B.4：响应元素定型为 [`SessionSummary`]（新增可选 `workspace_root`，
    /// 由 `sessions.workspace_id` → `workspaces.root_path` 解析；未绑定省略）。
    fn session_list(&self, request: &SessionListRequest) -> Result<Value, IpcError> {
        let reads = self.reads_required()?.clone();
        let include_children = request.include_children.unwrap_or(false);
        let include_workflow = request.include_workflow.unwrap_or(false);
        let query = SessionQuery {
            runtime_id: request.runtime_id.clone(),
            status: request.status.map(map_session_status),
            parent_session_id: None,
            include_children,
            limit: request.limit,
        };
        self.call(async move {
            let sessions = reads
                .sessions(query)
                .await
                .map_err(|error| IpcError::internal(format!("会话列表读取失败：{error}")))?;
            let sessions: Vec<_> = if include_workflow {
                sessions
            } else {
                sessions
                    .into_iter()
                    .filter(|session| {
                        !crate::workflow::session_target::is_workflow_session(session)
                    })
                    .collect()
            };
            // 工作区根解析：按 workspace_id 去重读取（会话数有界，含工作区行时一次读）。
            let mut roots: std::collections::HashMap<String, Option<String>> =
                std::collections::HashMap::new();
            for session in &sessions {
                let Some(workspace_id) = &session.workspace_id else {
                    continue;
                };
                let key = workspace_id.as_str().to_owned();
                if roots.contains_key(&key) {
                    continue;
                }
                let root = reads
                    .workspace(workspace_id)
                    .await
                    .map_err(|error| IpcError::internal(format!("工作区读取失败：{error}")))?
                    .map(|workspace| workspace.root_path);
                roots.insert(key, root);
            }
            // ADR-047：Bot 名称回显（名称快照优先；Bot 已删除的历史会话仍可展示）。
            let mut bots: std::collections::HashMap<String, String> =
                std::collections::HashMap::new();
            for session in &sessions {
                let Some(bot_id) = &session.bot_id else {
                    continue;
                };
                let key = bot_id.as_str().to_owned();
                if bots.contains_key(&key) {
                    continue;
                }
                if let Some(bot) = reads
                    .bot(bot_id)
                    .await
                    .map_err(|error| IpcError::internal(format!("Bot 读取失败：{error}")))?
                {
                    bots.insert(key, bot.name);
                }
            }
            let providers = reads
                .providers()
                .await
                .map_err(|error| IpcError::internal(format!("供应商读取失败：{error}")))?;
            let provider_models = reads
                .provider_models()
                .await
                .map_err(|error| IpcError::internal(format!("供应商模型读取失败：{error}")))?;
            let child_counts = reads
                .child_session_counts()
                .await
                .map_err(|error| IpcError::internal(format!("子会话计数读取失败：{error}")))?;
            let summaries = sessions
                .iter()
                .map(|session| {
                    let root = session
                        .workspace_id
                        .as_ref()
                        .and_then(|id| roots.get(id.as_str()).cloned().flatten());
                    let mut summary = SessionSummary::from_session(session, root)?;
                    summary.has_children =
                        child_counts.get(session.id.as_str()).copied().unwrap_or(0) > 0;
                    if let Some(name) = session.bot_id.as_ref().and_then(|id| bots.get(id.as_str()))
                    {
                        summary.bot_name = Some(name.clone());
                        summary.preset_name = Some(name.clone());
                    }
                    if let Some(snapshot) = &session.bot_name_snapshot {
                        summary.bot_name = Some(snapshot.clone());
                        summary.preset_name = Some(snapshot.clone());
                    }
                    Ok(summary.with_provider_selection(&providers, &provider_models))
                })
                .collect::<Result<Vec<_>, IpcError>>()?;
            serde_json::to_value(summaries)
                .map_err(|error| IpcError::internal(format!("会话列表序列化失败：{error}")))
        })
    }

    /// M7-07/ADR-025 §2.1-2：会话全文检索（标题 + 消息正文；`snippet` + 命中来源）。
    fn session_search(&self, request: &SessionSearchRequest) -> Result<Value, IpcError> {
        let reads = self.reads_required()?.clone();
        let phrase = request.phrase();
        let limit = request.limit_value()?;
        let offset = request.offset.unwrap_or(0);
        self.call(async move {
            let hits = reads
                .search_sessions(&phrase, limit, offset)
                .await
                .map_err(|error| IpcError::internal(format!("会话检索失败：{error}")))?;
            let providers = reads
                .providers()
                .await
                .map_err(|error| IpcError::internal(format!("供应商读取失败：{error}")))?;
            let provider_models = reads
                .provider_models()
                .await
                .map_err(|error| IpcError::internal(format!("供应商模型读取失败：{error}")))?;
            let mut items = Vec::with_capacity(hits.len());
            for hit in hits {
                if crate::workflow::session_target::is_workflow_session(&hit.session) {
                    continue;
                }
                let summary = SessionSummary::from_session(&hit.session, None)?
                    .with_provider_selection(&providers, &provider_models);
                let mut value = serde_json::to_value(summary)
                    .map_err(|error| IpcError::internal(format!("会话检索序列化失败：{error}")))?;
                if let Some(object) = value.as_object_mut() {
                    object.insert("snippet".to_owned(), Value::from(hit.snippet));
                    object.insert("source".to_owned(), Value::from(hit.source));
                }
                items.push(value);
            }
            Ok(Value::Array(items))
        })
    }

    /// M7-07/ADR-025 §2.1-3：会话改名（单写队列；`session.updated` + 审计）。
    fn session_rename(&self, request: &SessionRenameRequest) -> Result<Value, IpcError> {
        let manager = self.manager_required()?.clone();
        let session_id = parse_session_id(&request.session_id)?;
        let title = request.title.clone();
        self.call(async move {
            let session = manager
                .rename_session(&session_id, &title)
                .await
                .map_err(map_lifecycle_error)?;
            Ok(json!({
                "session_id": session.id.as_str(),
                "title": session.title,
                "updated_at": session.updated_at,
            }))
        })
    }

    /// M7-07/ADR-025 §2.1-4：硬删除会话（在途/待审批 → `session_busy`；
    /// `events` 不级联，R7）。M10-02/ADR-032：存在任一子会话 → `session_has_children`
    /// （不级联、不改父指针、不产生 `session.closed`；审计 `session.deleted` denied）。
    fn session_delete(&self, request: &SessionDeleteRequest) -> Result<Value, IpcError> {
        let manager = self.manager_required()?.clone();
        let reads = self.reads_required()?.clone();
        let write = self.write.clone();
        let data_dir = self.data_dir.clone();
        let executor = self.executor.clone();
        let session_id = parse_session_id(&request.session_id)?;
        self.call(async move {
            let children = reads
                .child_session_count(session_id.as_str())
                .await
                .map_err(|error| IpcError::internal(format!("子会话计数失败：{error}")))?;
            if children > 0 {
                if let Some(write) = write {
                    let now = std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .map(|duration| i64::try_from(duration.as_millis()).unwrap_or(i64::MAX))
                        .unwrap_or(0);
                    let record = AuditLogRecord {
                        id: ulid::Ulid::new().to_string(),
                        session_id: Some(session_id.as_str().to_owned()),
                        runtime_id: None,
                        actor: "user".to_owned(),
                        action: "session.deleted".to_owned(),
                        resource: Some(format!("session:{session_id}")),
                        detail: Some(
                            json!({"reason": "has_children", "children": children}).to_string(),
                        ),
                        result: Some("denied".to_owned()),
                        ts: now,
                    };
                    let _ = write.execute(StoreCommand::InsertAudit { record }).await;
                }
                return Err(IpcError::invalid_value(
                    "请先删除子会话（父会话仍有子 Agent，不级联、不改父指针）",
                )
                .with_business_code(BusinessCode::SessionHasChildren));
            }
            let session_before_delete = reads
                .session(&session_id)
                .await
                .map_err(|error| IpcError::internal(format!("会话读取失败：{error}")))?;
            manager
                .delete_session(&session_id)
                .await
                .map_err(map_lifecycle_error)?;
            // ADR-028：会话删除同步释放适配器会话（清理 per-session DSH profile/Codex home）。
            if let Some(executor) = executor {
                executor.dispose_session(&session_id).await;
            }
            // ADR-044 I4c Stage 1b：全权会话的 sandbox 目录/工作区行随会话清理。
            if let Some(workspace_id) = session_before_delete
                .as_ref()
                .and_then(|session| session.workspace_id.clone())
            {
                match reads.workspace(&workspace_id).await {
                    Ok(Some(workspace))
                        if crate::sandbox::is_sandbox_workspace_name(&workspace.name) =>
                    {
                        let sandbox_root = std::path::PathBuf::from(&workspace.root_path);
                        // 名称前缀不足以防误删：用户可自建同名工作区。仅当路径确实位于
                        // `<data_dir>/sandboxes` 下才允许删除目录。
                        let managed = data_dir.as_ref().is_some_and(|dir| {
                            crate::sandbox::is_managed_sandbox_root(dir, &sandbox_root)
                        });
                        if !managed {
                            tracing::warn!(
                                workspace = %workspace.id,
                                root = %workspace.root_path,
                                "工作区带 sandbox 名称但不在受管目录，拒绝删除文件"
                            );
                        } else {
                            let meta = data_dir.as_ref().and_then(|dir| {
                                crate::sandbox::read_sandbox_meta(dir, workspace.id.as_str())
                            });
                            let kind = meta.as_ref().map(|meta| meta.kind).unwrap_or_else(|| {
                                if sandbox_root.join(".git").exists() {
                                    crate::sandbox::SandboxKind::Worktree
                                } else {
                                    crate::sandbox::SandboxKind::Copy
                                }
                            });
                            let removed =
                                if std::fs::symlink_metadata(&sandbox_root).is_err() {
                                true
                            } else {
                                match kind {
                                    crate::sandbox::SandboxKind::Worktree => {
                                        let base_root = meta
                                            .as_ref()
                                            .map(|meta| {
                                                std::path::PathBuf::from(&meta.base_root)
                                            })
                                            .or_else(|| {
                                                crate::sandbox::base_root_of(&sandbox_root)
                                            });
                                        match base_root {
                                            Some(base_root) => {
                                                match crate::sandbox::remove(
                                                    &base_root,
                                                    &sandbox_root,
                                                ) {
                                                    Ok(()) => true,
                                                    Err(error) => {
                                                        tracing::warn!(
                                                            workspace = %workspace.id,
                                                            error = %error,
                                                            "sandbox worktree 清理失败（保留 workspace 行供后续清理）"
                                                        );
                                                        false
                                                    }
                                                }
                                            }
                                            None => {
                                                tracing::warn!(
                                                    workspace = %workspace.id,
                                                    "sandbox worktree 基路径不可解析（保留 workspace 行供后续清理）"
                                                );
                                                false
                                            }
                                        }
                                    }
                                    crate::sandbox::SandboxKind::Copy => {
                                        match crate::sandbox::remove_copy(&sandbox_root) {
                                            Ok(()) => true,
                                            Err(error) => {
                                                tracing::warn!(
                                                    workspace = %workspace.id,
                                                    error = %error,
                                                    "sandbox 副本清理失败（保留 workspace 行供后续清理）"
                                                );
                                                false
                                            }
                                        }
                                    }
                                }
                            };
                            if removed {
                                if let Some(write) = write.as_ref() {
                                    let _ = write
                                        .execute(StoreCommand::DeleteWorkspace {
                                            id: workspace.id,
                                        })
                                        .await;
                                }
                                if let Some(dir) = data_dir.as_ref() {
                                    crate::sandbox::remove_sandbox_meta(
                                        dir,
                                        workspace_id.as_str(),
                                    );
                                }
                            }
                        }
                    }
                    Ok(_) => {}
                    Err(error) => {
                        tracing::warn!(
                            workspace = %workspace_id,
                            error = %error,
                            "sandbox workspace 读取失败（跳过清理）"
                        );
                    }
                }
            }
            // ADR-043 D-043-7：会话删除同步清理 owned artifact 文件（DB 行已级联）。
            if let (Some(data_dir), Some(write)) = (data_dir, write) {
                let store =
                    crate::artifact_store::ArtifactStore::new(&data_dir, reads.clone(), write);
                let _ = store.remove_session_files(session_id.as_str()).await;
            }
            Ok(json!({
                "session_id": session_id.as_str(),
                "deleted": true,
            }))
        })
    }

    fn session_create(&self, request: &SessionCreateRequest) -> Result<Value, IpcError> {
        let manager = self.manager_required()?.clone();
        let supervisor = self.supervisor.clone();
        let executor = self.executor.clone();
        let reads = self.reads.clone();
        let permissions = self.permissions.clone();
        let write = self.write.clone();
        let data_dir = self.data_dir.clone();
        let binding = lock_workspace(&self.workspace).clone();
        let requested_runtime_id = request.runtime_id.clone();
        let title = request.title.clone();
        let workspace_id = request.workspace_id.clone();
        let model = request.model.clone();
        let provider_id_request = request.provider_id.clone();
        let provider_env = self.provider_env.clone();
        let extensions = self.extensions.clone();
        let thinking_depth_request = request.thinking_depth_value()?;
        // ADR-048 D-048-5：省略权限档位默认完全放行；显式受限档位与旧会话一致。
        let permission_mode = request
            .permission_mode_value()?
            .unwrap_or(PermissionMode::DangerFullAccess);
        // ADR-047：`bot_id` 为主入口，`preset_id` 保留为旧客户端兼容别名。
        let bot_selection = request.bot_id.clone().or_else(|| request.preset_id.clone());
        let allowed_bots_request = request.allowed_bots.clone();
        let auto_title = request.auto_title.unwrap_or(false);
        let command_timeout = if permission_mode == PermissionMode::DangerFullAccess {
            SANDBOX_PREPARE_TIMEOUT
        } else {
            self.timeout
        };
        let command = async move {
            let supervisor = supervisor.ok_or_else(|| {
                IpcError::core_not_ready("监督器未接线：无法解析 runtime_id（启动序列未完成）")
            })?;
            // ADR-047 D-047-3/D-047-4：单 Bot 会话在创建时锁定 Bot，运行时/模型/提示词
            // 由 Bot 配置决定；先解析 Bot，固定运行位置可决定/校验会话工作区。
            let bot = match &bot_selection {
                Some(bot_id) => {
                    let reads = reads.as_ref().ok_or_else(|| {
                        IpcError::core_not_ready("会话后端未接线：bot_id 存在性校验需要读连接池")
                    })?;
                    let id = BotId::new(bot_id.clone())
                        .map_err(|error| IpcError::internal(format!("bot_id 非法：{error}")))?;
                    let bot = reads
                        .bot(&id)
                        .await
                        .map_err(|error| IpcError::internal(format!("Bot 读取失败：{error}")))?
                        .ok_or_else(|| IpcError::bot_not_found(bot_id))?;
                    Some(bot)
                }
                None => None,
            };
            // 固定运行位置（本机 / 服务器）：
            // - server：会话工作区必须是该服务器下的 SSH 工作区（显式传入其他服务器/本机工作区拒绝；
            //   未传时自动取该服务器下第一个工作区）；
            // - local：禁止使用 SSH 工作区；
            // - 普通助手（无 Bot）：沿用既有请求/绑定工作区逻辑。
            let bot_server = match bot.as_ref() {
                Some(bot) if bot.execution_target == BotExecutionTarget::Server => {
                    match &bot.execution_server_id {
                        Some(server_id) if !server_id.trim().is_empty() => {
                            Some(server_id.trim().to_owned())
                        }
                        _ => {
                            return Err(IpcError::invalid_value(format!(
                                "Bot「{}」绑定服务器运行但缺少服务器 id；请重新配置 Bot",
                                bot.name
                            )));
                        }
                    }
                }
                _ => None,
            };
            let local_only = bot
                .as_ref()
                .is_some_and(|bot| bot.execution_target == BotExecutionTarget::Local);
            // M3-08/D14：先解析工作区（显式 `workspace_id` 白名单校验 → 行存在；
            // 缺省 = 当前绑定）。SSH 工作区按服务器准备远端运行时后再做可用性判定，
            // 避免用本机 CLI 状态误判远端运行时。
            let mut resolved_workspace = if let Some(server_id) = bot_server {
                let reads = reads.as_ref().ok_or_else(|| {
                    IpcError::core_not_ready("会话后端未接线：Bot 服务器解析需要读连接池")
                })?;
                let server = find_ssh_server(reads, &server_id).await.map_err(|error| {
                    if error.message.contains("SSH 服务器不存在") {
                        IpcError::invalid_value(format!("Bot 绑定的服务器不存在：{server_id}"))
                    } else {
                        error
                    }
                })?;
                if let Some(requested) = workspace_id.as_deref() {
                    let id = WorkspaceId::new(requested).map_err(|error| {
                        IpcError::internal(format!("workspace_id 非法：{error}"))
                    })?;
                    let workspace = reads
                        .workspace(&id)
                        .await
                        .map_err(|error| IpcError::internal(format!("工作区读取失败：{error}")))?
                        .ok_or_else(|| {
                            IpcError::invalid_value(format!(
                                "workspace_id 不存在（{}）；请先经 workspace_set 绑定",
                                id.as_str()
                            ))
                        })?;
                    if !workspace_matches_ssh_server(&workspace, &server) {
                        return Err(IpcError::invalid_value(format!(
                            "Bot 绑定服务器「{}」，不能使用工作区「{}」创建会话；请选择该服务器下的远端工作区",
                            server.name, workspace.name
                        )));
                    }
                    Some(workspace)
                } else {
                    let workspaces = reads.workspaces().await.map_err(|error| {
                        IpcError::internal(format!("读取工作区失败：{error}"))
                    })?;
                    let workspace = workspaces
                        .iter()
                        .find(|workspace| workspace_matches_ssh_server(workspace, &server))
                        .cloned()
                        .ok_or_else(|| {
                            IpcError::invalid_value(format!(
                                "Bot 绑定的服务器「{}」下没有可用工作区；请先在设置 → 服务器中添加远端工作路径",
                                server.name
                            ))
                        })?;
                    Some(workspace)
                }
            } else {
                match workspace_id.as_deref() {
                    Some(value) => {
                        let id = WorkspaceId::new(value).map_err(|error| {
                            IpcError::internal(format!("workspace_id 非法：{error}"))
                        })?;
                        let reads = reads.clone().ok_or_else(|| {
                            IpcError::core_not_ready(
                                "会话后端未接线：workspace_id 存在性校验需要读连接池",
                            )
                        })?;
                        let workspace = reads
                            .workspace(&id)
                            .await
                            .map_err(|error| IpcError::internal(format!("工作区读取失败：{error}")))?
                            .ok_or_else(|| {
                                IpcError::invalid_value(format!(
                                    "workspace_id 不存在（{}）；请先经 workspace_set 绑定",
                                    id.as_str()
                                ))
                            })?;
                        Some(workspace)
                    }
                    None => binding.as_ref().map(|binding| Workspace {
                        id: binding.id.clone(),
                        name: binding.name.clone(),
                        root_path: binding.root_path.to_string_lossy().to_string(),
                        memory_files: Vec::new(),
                        transport: WorkspaceTransport::Local,
                        ssh: None,
                        created_at: 0,
                        updated_at: 0,
                    }),
                }
            };
            if local_only
                && resolved_workspace
                    .as_ref()
                    .is_some_and(|workspace| workspace.transport == WorkspaceTransport::Ssh)
            {
                return Err(IpcError::invalid_value(
                    "Bot 固定在本机运行，不能使用 SSH 工作区创建会话",
                ));
            }
            let preferences = match &reads {
                Some(reads) => reads.runtime_preferences().await.map_err(|error| {
                    IpcError::internal(format!("运行时启停偏好读取失败：{error}"))
                })?,
                None => std::collections::BTreeMap::new(),
            };
            let remote_workspace = resolved_workspace
                .as_ref()
                .filter(|workspace| workspace.transport == WorkspaceTransport::Ssh);
            let supervisor = match remote_workspace {
                Some(workspace) => {
                    let executor = executor.as_ref().ok_or_else(|| {
                        IpcError::core_not_ready(
                            "执行器未接线：SSH 工作区运行时探测不可用（启动序列未完成）",
                        )
                    })?;
                    executor
                        .prepare_workspace_runtimes(workspace, &preferences)
                        .await
                        .map_err(runtime_error_to_ipc)?
                }
                None => supervisor,
            };
            // ADR-047 D-047-4：Bot 主配置 + 降级链顺序检查可用性；命中降级项时
            // 继续启动并在会话摘要标记（前端常驻徽标）；全部不可用 → 拒绝启动并
            // 列出缺失项（严禁静默回退默认助手）。
            let (requested_runtime_id, model, bot_degraded) = match &bot {
                Some(bot) => {
                    if let Some(requested) = &requested_runtime_id {
                        if requested != &bot.runtime_id {
                            return Err(IpcError::invalid_value(format!(
                                "单 Bot 会话的运行时由 Bot 配置锁定（bot.runtime_id={}），\
                                 请求 runtime_id={requested} 不可覆盖",
                                bot.runtime_id
                            )));
                        }
                    }
                    let mut candidates: Vec<(String, Option<String>)> =
                        vec![(bot.runtime_id.clone(), bot.model_id.clone())];
                    for fallback in &bot.model_fallback {
                        candidates.push((
                            fallback.runtime_id.clone(),
                            fallback.model_id.clone().or_else(|| bot.model_id.clone()),
                        ));
                    }
                    let mut missing = Vec::new();
                    let mut chosen = None;
                    for (index, (runtime_id, model_id)) in candidates.iter().enumerate() {
                        let Some(runtime) = supervisor.get(runtime_id) else {
                            missing.push(format!("缺失运行时: {runtime_id}"));
                            continue;
                        };
                        let (status, _) = runtime.summary_snapshot();
                        let enabled = preferences
                            .get(runtime_id)
                            .copied()
                            .unwrap_or(runtime.manifest().enabled);
                        if !enabled {
                            missing.push(format!("运行时已禁用: {runtime_id}"));
                            continue;
                        }
                        if matches!(status, RuntimeStatus::Disabled | RuntimeStatus::Degraded) {
                            missing.push(format!("运行时不可用: {runtime_id}"));
                            continue;
                        }
                        if !is_account_login_runtime(runtime_id) {
                            if let (Some(model_id), Some(reads)) = (model_id, reads.as_ref()) {
                                if !provider_provides_model(reads, model_id).await? {
                                    missing.push(format!("缺失模型: {model_id}"));
                                    continue;
                                }
                            }
                        }
                        chosen = Some((
                            Some(runtime_id.clone()),
                            model_id.clone().or_else(|| model.clone()),
                            index > 0,
                        ));
                        break;
                    }
                    chosen.ok_or_else(|| {
                        IpcError::core_not_ready(format!(
                            "Bot「{}」无可用运行时/模型：{}",
                            bot.name,
                            missing.join("; ")
                        ))
                    })?
                }
                None => (requested_runtime_id.clone(), model, false),
            };
            let thinking_depth_request = match &bot {
                Some(bot) => bot.thinking_depth.or(thinking_depth_request),
                None => thinking_depth_request,
            };
            // M7-02/ADR-022 §2.1：`runtime_id` 缺省 = 自动路由（固定优先级）；显式 =
            // 手动指定（优先，不参与打分；仍须通过可用性校验）。候选快照每次现读
            // （无粘性缓存）——与热插拔联动：禁用即排除、恢复即重新纳入。
            let (runtime_id, route) = match &requested_runtime_id {
                Some(runtime_id) => (runtime_id.clone(), None),
                None => {
                    let loads = manager.runtime_loads().await;
                    let mut candidates = Vec::new();
                    for id in supervisor.runtime_ids() {
                        // ADR-046：Grok Build 使用 CLI 登录态、无 Aether provider，
                        // 不参与自动路由（仅显式选择；避免与 provider 必选语义冲突）。
                        if id == "grok-build" {
                            continue;
                        }
                        let Some(runtime) = supervisor.get(&id) else {
                            continue;
                        };
                        let (status, _reason) = runtime.summary_snapshot();
                        let enabled = preferences
                            .get(&id)
                            .copied()
                            .unwrap_or(runtime.manifest().enabled);
                        candidates.push(aether_control::RouteCandidate {
                            id: id.clone(),
                            enabled,
                            status,
                            // DSH 直通由 M7-06 实测登记投影映射后置位（当前恒 false）。
                            model_passthrough: false,
                            // M10-07/ADR-037 D-037-3：同分候选按负载 tie-break。
                            active_runs: loads.get(&id).copied().unwrap_or(0),
                        });
                    }
                    // 模型硬条件：存在启用 provider 提供该模型（ADR-022 §2.1#2②；
                    // M7-06 物化消费前，该判定即「模型可路由」的既有数据口径）。
                    let model_available = match (&model, &reads) {
                        (Some(model), Some(reads)) => provider_provides_model(reads, model).await?,
                        _ => false,
                    };
                    let decision = aether_control::route_runtime(
                        model.as_deref(),
                        model_available,
                        &candidates,
                    )
                    .map_err(|failure| {
                        IpcError::no_candidate_runtime(
                            &failure.reason(),
                            &candidate_summary(&candidates),
                        )
                    })?;
                    (decision.runtime_id.clone(), Some(decision))
                }
            };
            let runtime = {
                let runtime = supervisor.get(&runtime_id).ok_or_else(|| {
                    IpcError::invalid_enum(
                        "runtime_id",
                        format!("runtime_id {runtime_id:?} 不在注册表（监督器白名单）"),
                    )
                })?;
                let (status, reason) = runtime.summary_snapshot();
                // M7-02/ADR-022 §2.1#5：手动/自动选中均须通过可用性校验——偏好
                // `enabled=0` 或监督状态 `disabled` → `invalid_value`（提示启用或改选）。
                let enabled = preferences
                    .get(&runtime_id)
                    .copied()
                    .unwrap_or(runtime.manifest().enabled);
                if !enabled {
                    return Err(IpcError::invalid_value(format!(
                        "runtime {runtime_id:?} 已被用户禁用（enabled=0），不可创建会话；\
                         请先启用或改选其他运行时"
                    )));
                }
                // M3-03 DoD3（D5）：`disabled` 运行时不可创建会话；修复后经
                // `runtime_enable` / `runtime_retry` 恢复。校验在命令层委托的此处，
                // 防止 UI 之外的调用路径绕过。
                if status == RuntimeStatus::Disabled {
                    let detail = reason.map(|reason| reason.as_str()).unwrap_or("disabled");
                    return Err(IpcError::invalid_value(format!(
                        "runtime {runtime_id:?} 已禁用（{detail}），不可创建会话；请先修复并重新启用"
                    )));
                }
                // M10-07/ADR-037 D-037-3：健康过滤——手动指定同样排除 degraded
                // （路由不静默回退/不把新会话交给降级运行时）。
                if status == RuntimeStatus::Degraded {
                    let detail = reason.map(|reason| reason.as_str()).unwrap_or("degraded");
                    return Err(IpcError::invalid_value(format!(
                        "runtime {runtime_id:?} 处于 degraded（{detail}），不可创建会话；请先修复或改选其他运行时"
                    )));
                }
                let manifest = runtime.manifest();
                // `connection_ready`：ADR-010 能力门判定时机——runtime ready（连接
                // Ready/Degraded）时同步判定；cold/starting（Connecting/无连接）接受
                // 请求并按延迟判定处理（会话照常创建，不做响应警告）。
                let (version, capabilities, connection_ready) = match runtime.connection().await {
                    Some(connection) => match connection.state() {
                        ConnectionState::Ready(hello) | ConnectionState::Degraded { hello, .. } => {
                            let mut capabilities = hello.runtime.capabilities.clone();
                            // ADR-028 v0.9：`runtimes_list.capabilities` = hello ∪ 核心静态表。
                            for capability in aether_core::static_capabilities(&runtime_id) {
                                if !capabilities.iter().any(|item| item == capability) {
                                    capabilities.push((*capability).to_owned());
                                }
                            }
                            (hello.runtime.version, capabilities, true)
                        }
                        ConnectionState::Connecting | ConnectionState::Disconnected(_) => {
                            let mut capabilities = Vec::new();
                            for capability in aether_core::static_capabilities(&runtime_id) {
                                capabilities.push((*capability).to_owned());
                            }
                            (manifest.version.clone(), capabilities, false)
                        }
                    },
                    None => {
                        let mut capabilities = Vec::new();
                        for capability in aether_core::static_capabilities(&runtime_id) {
                            capabilities.push((*capability).to_owned());
                        }
                        (manifest.version.clone(), capabilities, false)
                    }
                };
                let now = now_ms();
                let runtime_row = Runtime {
                    id: RuntimeId::new(manifest.id.clone()).map_err(|error| {
                        IpcError::internal(format!("runtime_id 非法（监督器 manifest）：{error}"))
                    })?,
                    name: manifest.name.clone(),
                    kind: manifest.kind.clone(),
                    version,
                    protocol: manifest.protocol.clone(),
                    capabilities,
                    endpoint: Some(manifest.program.display().to_string()),
                    config: json!({}),
                    status,
                    status_reason: reason.map(|reason| reason.as_str().to_owned()),
                    last_seen_at: None,
                    created_at: now,
                    updated_at: now,
                };
                (runtime_row, connection_ready)
            };
            let (runtime, connection_ready) = runtime;
            // ADR-047 D-047-7：Bot 自有记忆在建会话时整文注入并冻结（之后写入下次会话生效）。
            let bot_memory_prompt = match (&bot, &data_dir) {
                (Some(bot), Some(data_dir)) if bot.memory_enabled => {
                    let store = crate::bot_memory::BotMemoryStore::new(data_dir);
                    match store.read(bot.id.as_str()) {
                        Ok(snapshot) if !snapshot.content.trim().is_empty() => {
                            Some(snapshot.content)
                        }
                        Ok(_) => None,
                        Err(error) => {
                            tracing::warn!(
                                bot_id = %bot.id,
                                error = %error,
                                "Bot 记忆读取失败（继续会话创建）"
                            );
                            None
                        }
                    }
                }
                _ => None,
            };
            // ADR-047：普通助手会话的派遣名册（默认空；单 Bot 会话禁止派遣）。
            let allowed_bots: Vec<BotId> = if bot.is_some() {
                Vec::new()
            } else {
                allowed_bots_request
                    .unwrap_or_default()
                    .iter()
                    .filter_map(|value| BotId::new(value.clone()).ok())
                    .collect()
            };
            let session_type = if bot.is_some() {
                aether_core::SessionType::SingleBot
            } else {
                aether_core::SessionType::General
            };
            // M3-10/ADR-010 能力门（同步判定路径）：runtime ready 且未声明
            // `thinking_depth` → 会话级落缺省 2 + 响应携带非阻断警告（尽力而为）；
            // ready 且声明 → 维持请求值；runtime 未 ready → 接受请求并按延迟判定
            // （会话照常创建；无响应警告，以 `SessionSummary.thinking_depth` 回显为准，
            // run 启动时由执行器再判定）。
            let warnings = thinking_depth_warning(
                connection_ready,
                &runtime.capabilities,
                runtime.id.as_str(),
            );
            let effective_depth = if connection_ready && warnings.is_some() {
                THINKING_DEPTH_DEFAULT
            } else {
                thinking_depth_request.unwrap_or(THINKING_DEPTH_DEFAULT)
            };
            // ADR-028 v0.9：`multi_provider` 为**核心静态能力**，不以 hello/runtime ready
            // 为判定门禁（ADR-028 §3-1）。
            let supports_multi_provider = aether_core::supports_multi_provider(runtime.id.as_str());
            let provider_id = resolve_session_provider(
                reads.as_ref(),
                runtime.id.as_str(),
                provider_id_request.as_deref(),
                model.as_deref(),
                supports_multi_provider,
                provider_env.as_deref(),
            )
            .await?;
            // ADR-044 I4c Stage 1b：全权运行在一次性 sandbox 中执行（git 用
            // worktree，非 git 用目录副本），原工作区不被 agent 直接改写/清空。
            // 放在预设/供应商校验之后，尽量减少创建后才失败的沙箱残留。
            if permission_mode == PermissionMode::DangerFullAccess {
                // 未绑定工作区时 cwd 落在数据目录，全权运行可能破坏 Aether 自身数据；
                // 因此 Stage 1 要求全权会话必须有工作区作为 sandbox 基座。
                let base = resolved_workspace.as_ref().ok_or_else(|| {
                    IpcError::invalid_value("全权会话需要先绑定工作区（Stage 1 sandbox 基座）")
                })?;
                let data_dir = data_dir.as_ref().ok_or_else(|| {
                    IpcError::core_not_ready("全权 sandbox 需要数据目录（启动序列未完成）")
                })?;
                let write = write.as_ref().ok_or_else(|| {
                    IpcError::core_not_ready("全权 sandbox 需要工作区写路径（启动序列未完成）")
                })?;
                let sandbox_id =
                    WorkspaceId::new(ulid::Ulid::new().to_string()).map_err(|error| {
                        IpcError::internal(format!("sandbox workspace_id 生成失败：{error}"))
                    })?;
                let base_for_prepare = base.clone();
                let data_dir_for_prepare = data_dir.to_path_buf();
                let sandbox_workspace = tokio::task::spawn_blocking(move || {
                    crate::sandbox::prepare_workspace(
                        &base_for_prepare,
                        &data_dir_for_prepare,
                        sandbox_id,
                    )
                })
                .await
                .map_err(|error| IpcError::internal(format!("sandbox 准备任务失败：{error}")))?
                .map_err(IpcError::internal)?;
                let outcome = match write
                    .execute(StoreCommand::UpsertWorkspace {
                        workspace: sandbox_workspace.clone(),
                    })
                    .await
                {
                    Ok(outcome) => outcome,
                    Err(error) => {
                        crate::sandbox::discard_workspace(data_dir, &sandbox_workspace);
                        return Err(IpcError::internal(format!(
                            "sandbox 工作区落库失败：{error}"
                        )));
                    }
                };
                if let StoreOutcome::Applied { affected } = outcome {
                    if affected == 0 {
                        crate::sandbox::discard_workspace(data_dir, &sandbox_workspace);
                        return Err(IpcError::internal(
                            "sandbox 工作区落库未影响任何行（不变量破坏）",
                        ));
                    }
                }
                tracing::info!(
                    base = %base.id,
                    sandbox = %sandbox_workspace.id,
                    root = %sandbox_workspace.root_path,
                    "全权会话使用 sandbox 工作区"
                );
                resolved_workspace = Some(sandbox_workspace);
            }
            // 记忆注入读取最终工作区（sandbox）：全权会话不会把 base 的未提交
            // 记忆文件带进 prompt，而 git worktree 只包含 HEAD 内容。
            // ADR-048：创建会话前按 Bot 当前有效绑定生成 MCP 快照种子（与 sessions 同事务落库）。
            let mcp_snapshot = match extensions.as_ref() {
                Some(service) => match service
                    .session_mcp_plan_for_bot(
                        "",
                        runtime.id.as_str(),
                        bot.as_ref().map(|bot| bot.id.as_str()),
                    )
                    .await
                {
                    Ok(plan) => Some(aether_control::SessionMcpSnapshotSeed {
                        servers_json: plan.servers_json,
                        snapshot_hash: plan.snapshot_hash,
                    }),
                    Err(error) => {
                        tracing::warn!(error = %error, "生成会话 MCP 快照失败，将写入空快照");
                        None
                    }
                },
                None => None,
            };
            let (workspace_id, memory_prompt) = match &resolved_workspace {
                Some(workspace) => {
                    let injection: MemoryInjection =
                        compose_memory_injection(Path::new(&workspace.root_path));
                    if let Some(error) = &injection.read_error {
                        tracing::warn!(
                            workspace_id = %workspace.id,
                            error = %error,
                            "记忆文件候选读取诊断（继续会话创建）"
                        );
                    }
                    (Some(workspace.id.clone()), injection.render())
                }
                None => (None, None),
            };
            let system_prompt = aether_control::compose_bot_system_prompt(
                bot.as_ref(),
                bot_memory_prompt.as_deref(),
                memory_prompt.as_deref(),
            );
            let session = match manager
                .create_session_with_options(
                    runtime,
                    &title,
                    SessionCreateOptions {
                        workspace_id,
                        model,
                        system_prompt,
                        bot_id: bot.as_ref().map(|bot| bot.id.clone()),
                        session_type,
                        bot_name_snapshot: bot.as_ref().map(|bot| bot.name.clone()),
                        allowed_bots,
                        bot_degraded,
                        thinking_depth: effective_depth,
                        permission_mode,
                        provider_id,
                        // M7-02/ADR-022：自动路由决策随创建入控制层（审计
                        // `route.decided` + `session.created.routed=true`）；手动为 `None`。
                        route,
                        // 标题自动生成：首条用户消息后由核心生成（新建会话默认启用）。
                        auto_title,
                        mcp_snapshot,
                    },
                )
                .await
            {
                Ok(session) => session,
                Err(error) => {
                    // 创建失败时回收刚准备的沙箱，避免 [sandbox] 行/目录泄漏。
                    if permission_mode == PermissionMode::DangerFullAccess {
                        if let (Some(dir), Some(write), Some(workspace)) = (
                            data_dir.as_ref(),
                            write.as_ref(),
                            resolved_workspace.as_ref().filter(|workspace| {
                                crate::sandbox::is_sandbox_workspace_name(&workspace.name)
                            }),
                        ) {
                            let removed = crate::sandbox::discard_workspace(dir, workspace);
                            if removed {
                                let _ = write
                                    .execute(StoreCommand::DeleteWorkspace {
                                        id: workspace.id.clone(),
                                    })
                                    .await;
                            }
                        }
                    }
                    return Err(map_lifecycle_error(error));
                }
            };
            // M7-08/R15（ADR-014 附录 B 不变量 11）：**权限基准按会话创建固定**——
            // 登记创建时工作区根（`workspace_id IS NULL` → 数据目录）到权限服务，并把
            // 同一快照持久化到 `sessions.config.aether.workspace_baseline_root`
            // （跨重启不变；`workspace_set` 换根与改派均不重算）。
            let baseline_root = resolved_workspace
                .as_ref()
                .map(|workspace| std::path::PathBuf::from(&workspace.root_path));
            persist_session_baseline(
                write.as_ref(),
                permissions.as_ref(),
                &session,
                baseline_root.as_deref(),
            )
            .await;
            // ADR-010 附录 B.4：响应定型为 `SessionSummary`（`workspace_root` 取自
            // 本会话解析出的工作区；未绑定省略；`thinking_depth` 回显生效值）；
            // M7-09/ADR-026 §2.2-4：`preset_id`/`preset_name` 回显生效来源。
            let workspace_root = resolved_workspace
                .as_ref()
                .map(|workspace| workspace.root_path.clone());
            let (providers, provider_models) = match &reads {
                Some(reads) => (
                    reads
                        .providers()
                        .await
                        .map_err(|error| IpcError::internal(format!("供应商读取失败：{error}")))?,
                    reads.provider_models().await.map_err(|error| {
                        IpcError::internal(format!("供应商模型读取失败：{error}"))
                    })?,
                ),
                None => (Vec::new(), Vec::new()),
            };
            let summary = SessionSummary::from_session(&session, workspace_root)?
                .with_bot(bot.as_ref())
                .with_bot_degraded(bot_degraded)
                .with_provider_selection(&providers, &provider_models)
                .with_warnings(warnings);
            serde_json::to_value(summary)
                .map_err(|error| IpcError::internal(format!("会话序列化失败：{error}")))
        };
        self.call_with_timeout(command, command_timeout)
    }

    /// M3-08 `workspace_set`：绑定/切换工作区（ADR-004 决策 3 / D14）。
    ///
    /// - `workspace_id`：ULID 形态已由 DTO 校验；存在性在此复核（不存在 → `invalid_value`）；
    /// - `root_path`：canonical 路径（命令层已做存在目录 + 同步盘拒绝）→ 复用同路径既有行，
    ///   否则新建 `workspaces` 行（经单写队列，AGENTS §2.4）；重复绑定幂等；
    /// - 换绑：更新进程内绑定；`PermissionService` 策略引擎换根到同一 canonical 路径
    ///   （权限基准与工作区同源，M3-08 DoD7）；已有会话不迁移（P0）。
    fn workspace_set(
        &self,
        request: &crate::ipc::dto::WorkspaceSetRequest,
        canonical_root_path: Option<&std::path::Path>,
    ) -> Result<Value, IpcError> {
        let reads = self.reads_required()?.clone();
        let write = self.write.clone().ok_or_else(|| {
            IpcError::core_not_ready("工作区写路径未接线：workspace_set 不可用（启动序列未完成）")
        })?;
        let permissions = self.permissions.clone();
        let binding_slot = Arc::clone(&self.workspace);
        let workspace_id = request.workspace_id.clone();
        let canonical_root = canonical_root_path.map(std::path::Path::to_path_buf);
        self.call(async move {
            let workspace = match workspace_id {
                Some(value) => {
                    let id = WorkspaceId::new(value).map_err(|error| {
                        IpcError::internal(format!("workspace_id 非法：{error}"))
                    })?;
                    reads
                        .workspace(&id)
                        .await
                        .map_err(|error| IpcError::internal(format!("工作区读取失败：{error}")))?
                        .ok_or_else(|| {
                            IpcError::invalid_value(format!(
                                "workspace_id 不存在（{}）；无法绑定未知工作区",
                                id.as_str()
                            ))
                        })?
                }
                None => {
                    let root = canonical_root.ok_or_else(|| {
                        IpcError::invalid_value("必须且只能提供 workspace_id 或 root_path 之一")
                    })?;
                    let root_path = root.to_string_lossy().to_string();
                    match reads.workspace_by_root(&root_path).await.map_err(|error| {
                        IpcError::internal(format!("工作区按路径读取失败：{error}"))
                    })? {
                        Some(existing) => existing,
                        None => {
                            let now = now_ms();
                            let name = root
                                .file_name()
                                .and_then(|value| value.to_str())
                                .filter(|value| !value.is_empty())
                                .map(str::to_owned)
                                .unwrap_or_else(|| root_path.clone());
                            let workspace = Workspace {
                                id: WorkspaceId::new(ulid::Ulid::new().to_string()).map_err(
                                    |error| {
                                        IpcError::internal(format!(
                                            "workspace_id 生成失败：{error}"
                                        ))
                                    },
                                )?,
                                name,
                                root_path,
                                // P0 记忆文件清单固定为 D14 三文件名（内置优先级），
                                // 本列保留用于未来自定义白名单（P1 设置项）。
                                memory_files: Vec::new(),
                                transport: WorkspaceTransport::Local,
                                ssh: None,
                                created_at: now,
                                updated_at: now,
                            };
                            let outcome = write
                                .execute(StoreCommand::UpsertWorkspace {
                                    workspace: workspace.clone(),
                                })
                                .await
                                .map_err(|error| {
                                    IpcError::internal(format!("工作区落库失败：{error}"))
                                })?;
                            if let StoreOutcome::Applied { affected } = outcome {
                                if affected == 0 {
                                    return Err(IpcError::internal(
                                        "工作区落库未影响任何行（不变量破坏）",
                                    ));
                                }
                            }
                            workspace
                        }
                    }
                }
            };
            let binding = WorkspaceBinding::from_row(&workspace);
            // 权限基准目录与工作区同源（策略引擎换根；换绑失败 → 不更新绑定，
            // 避免注入基准与权限基准不一致）。
            if let Some(service) = &permissions {
                service
                    .set_workspace_root(&binding.root_path)
                    .map_err(|error| {
                        IpcError::invalid_value(format!(
                            "工作区根不可用（策略引擎换根失败）：{error}"
                        ))
                    })?;
            }
            *lock_workspace(&binding_slot) = Some(binding.clone());
            Ok(binding.to_json())
        })
    }

    // ===== M7-08/ADR-026 §2.1：工作区管理与多工作区（五命令）=====

    /// M7-08 `workspaces_list`（ADR-026 §2.1-1）：工作区清单 + 会话计数
    /// （`active`/`total`）。未分配会话（`workspace_id IS NULL`）以合成组
    /// 「默认（数据目录）」呈现，**不建 `workspaces` 行**。
    fn workspaces_list(&self, _request: &WorkspacesListRequest) -> Result<Value, IpcError> {
        let reads = self.reads_required()?.clone();
        let data_dir = self.data_dir.clone();
        self.call(async move {
            let workspaces = reads
                .workspaces()
                .await
                .map_err(|error| IpcError::internal(format!("工作区清单读取失败：{error}")))?;
            let counts = reads
                .workspace_session_counts()
                .await
                .map_err(|error| IpcError::internal(format!("工作区会话计数读取失败：{error}")))?;
            Ok(json!({
                "workspaces": workspaces
                    .iter()
                    .map(|workspace| {
                        let count = counts
                            .by_workspace
                            .get(workspace.id.as_str())
                            .copied()
                            .unwrap_or_default();
                        workspace_json(workspace, count)
                    })
                    .collect::<Vec<_>>(),
                "unassigned": {
                    "name": "默认（数据目录）",
                    "root_path": data_dir
                        .as_ref()
                        .map(|path| path.to_string_lossy().to_string()),
                    "active_sessions": counts.unassigned.active,
                    "total_sessions": counts.unassigned.total,
                },
            }))
        })
    }

    /// M7-08 `workspace_create`（ADR-026 §2.1-1）：canonicalize + 存在目录 + 同步盘拒绝
    /// 已在命令层完成；本层复核**同根路径唯一性**（已存在 → `invalid_value`，提示使用
    /// 既有工作区），经单写队列落行并写审计 `workspace.created`。
    fn workspace_create(
        &self,
        request: &WorkspaceCreateRequest,
        canonical_root_path: &Path,
    ) -> Result<Value, IpcError> {
        if request.is_ssh() {
            return self.workspace_create_ssh(request);
        }
        let reads = self.reads_required()?.clone();
        let write = self.write_required()?.clone();
        let name = request.name.clone();
        let root_path = canonical_root_path.to_string_lossy().to_string();
        self.call(async move {
            if let Some(existing) = reads
                .workspace_by_root(&root_path)
                .await
                .map_err(|error| IpcError::internal(format!("工作区按路径读取失败：{error}")))?
            {
                return Err(IpcError::invalid_value(format!(
                    "工作区根路径已存在（{}，workspace_id={}）；请直接在左栏树中使用既有工作区",
                    existing.root_path,
                    existing.id.as_str()
                )));
            }
            let now = now_ms();
            let workspace = Workspace {
                id: WorkspaceId::new(ulid::Ulid::new().to_string()).map_err(|error| {
                    IpcError::internal(format!("workspace_id 生成失败：{error}"))
                })?,
                name,
                root_path,
                // ADR-026 §2.1-4：`memory_files` P1 不启用（恒空数组；D14 三文件名优先级不变）。
                memory_files: Vec::new(),
                transport: WorkspaceTransport::Local,
                ssh: None,
                created_at: now,
                updated_at: now,
            };
            let outcome = write
                .execute(StoreCommand::UpsertWorkspace {
                    workspace: workspace.clone(),
                })
                .await
                .map_err(|error| IpcError::internal(format!("工作区落库失败：{error}")))?;
            if let StoreOutcome::Applied { affected } = outcome {
                if affected == 0 {
                    return Err(IpcError::internal("工作区落库未影响任何行（不变量破坏）"));
                }
            }
            insert_workspace_audit(
                &write,
                "workspace.created",
                json!({
                    "workspace_id": workspace.id.as_str(),
                    "name": workspace.name,
                    "root_path": workspace.root_path,
                    "memory_files_enabled": false,
                }),
                now,
            )
            .await?;
            Ok(workspace_json(
                &workspace,
                aether_store::WorkspaceSessionCount::default(),
            ))
        })
    }

    /// ADR-045：SSH 连接/探测/安装（不落库）。
    fn ssh_server_list(&self, _request: &SshServerListRequest) -> Result<Value, IpcError> {
        let servers = self.read_ssh_servers()?;
        Ok(json!({
            "servers": servers.iter().map(StoredSshServer::summary_json).collect::<Vec<_>>(),
        }))
    }

    fn ssh_server_save(&self, request: &SshServerSaveRequest) -> Result<Value, IpcError> {
        let ssh = self.ssh_required()?;
        let servers = self.read_ssh_servers()?;
        let existing = match &request.server_id {
            Some(id) => servers
                .iter()
                .find(|server| server.server_id == *id)
                .cloned()
                .ok_or_else(|| IpcError::invalid_value("SSH 服务器不存在"))?
                .into(),
            None => None,
        };
        let server_id = match &request.server_id {
            Some(id) => id.clone(),
            None => ulid::Ulid::new().to_string(),
        };
        let config = request.ssh_config();
        let auth_kind = config.auth.auth_kind()?;
        if servers.iter().any(|server| {
            server.server_id != server_id
                && server.host == config.host
                && server.port == config.port
                && server.username == config.username
        }) {
            return Err(IpcError::invalid_value(
                "该 SSH 服务器（host/port/username）已存在",
            ));
        }
        if let Some(old) = &existing {
            let identity_changed = old.host != config.host
                || old.port != config.port
                || old.username != config.username
                || old.auth_kind != auth_kind
                || old.key_path != config.auth.key_path;
            if identity_changed && self.workspaces_referencing_server(old)? > 0 {
                return Err(IpcError::invalid_value(
                    "该服务器仍有关联工作区；删除工作区后才能修改连接地址、用户名、认证方式或私钥路径",
                ));
            }
        }
        let login = ssh.login_server(&config, Some(&server_id))?;
        let now = now_ms();
        let old_credential_ref = existing
            .as_ref()
            .and_then(|server| server.credential_ref.clone());
        let server = StoredSshServer {
            server_id: server_id.clone(),
            name: request.name.clone(),
            host: config.host.clone(),
            port: config.port,
            username: config.username.clone(),
            auth_kind,
            credential_ref: login.credential_ref.clone(),
            key_path: config.auth.key_path.clone(),
            host_key_policy: config.host_key_policy.clone(),
            host_key_fingerprint: login.host_key_fingerprint.clone(),
            remote_os: Some(login.os),
            remote_arch: Some(login.arch),
            runtime_version: Some(login.runtime_version),
            last_status: Some("reachable".to_owned()),
            last_error: None,
            created_at: existing.as_ref().map_or(now, |item| item.created_at),
            updated_at: now,
        };
        let mut next = servers;
        if let Some(index) = next.iter().position(|item| item.server_id == server_id) {
            next[index] = server.clone();
        } else {
            next.push(server.clone());
        }
        self.write_ssh_servers(&next, now)?;
        if old_credential_ref != server.credential_ref {
            if let Some(reference) = old_credential_ref.as_deref() {
                ssh.delete_credential(reference);
            }
        }
        Ok(server.summary_json())
    }

    fn ssh_server_delete(&self, request: &SshServerIdRequest) -> Result<Value, IpcError> {
        let servers = self.read_ssh_servers()?;
        let server = servers
            .iter()
            .find(|item| item.server_id == request.server_id)
            .cloned()
            .ok_or_else(|| IpcError::invalid_value("SSH 服务器不存在"))?;
        let linked = self.workspaces_referencing_server(&server)?;
        if linked > 0 {
            return Err(IpcError::invalid_value(format!(
                "该服务器仍关联 {linked} 个工作区，请先删除对应工作区"
            )));
        }
        let next: Vec<StoredSshServer> = servers
            .into_iter()
            .filter(|item| item.server_id != request.server_id)
            .collect();
        let now = now_ms();
        self.write_ssh_servers(&next, now)?;
        if let (Some(ssh), Some(reference)) = (self.ssh.as_ref(), server.credential_ref.as_deref())
        {
            ssh.delete_credential(reference);
        }
        Ok(json!({ "server_id": request.server_id, "deleted": true }))
    }

    fn ssh_server_workspace_add(
        &self,
        request: &SshServerWorkspaceAddRequest,
    ) -> Result<Value, IpcError> {
        let servers = self.read_ssh_servers()?;
        let server = servers
            .iter()
            .find(|item| item.server_id == request.server_id)
            .cloned()
            .ok_or_else(|| IpcError::invalid_value("SSH 服务器不存在"))?;
        let ssh = self.ssh_required()?;
        let reads = self.reads_required()?.clone();
        let host = server.host.clone();
        let port = server.port;
        let username = server.username.clone();
        let root_for_check = request.root_path.clone();
        let reads_for_check = reads.clone();
        let duplicate = self.call(async move {
            let existing = reads_for_check
                .workspaces()
                .await
                .map_err(|error| IpcError::internal(format!("读取工作区失败：{error}")))?;
            Ok(existing.iter().any(|workspace| {
                workspace.transport == WorkspaceTransport::Ssh
                    && workspace.root_path == root_for_check
                    && workspace.ssh.as_ref().is_some_and(|ssh| {
                        ssh.host == host && ssh.port == port && ssh.username == username
                    })
            }))
        })?;
        if duplicate {
            return Err(IpcError::invalid_value(format!(
                "该服务器下的远端路径已存在工作区：{}",
                request.root_path
            )));
        }
        let auth = ssh.server_auth_request(
            server.auth_kind,
            server.key_path.as_deref(),
            server.credential_ref.as_deref(),
        )?;
        let probe = WorkspaceSshProbeRequest {
            root_path: request.root_path.clone(),
            ssh: crate::ipc::dto::WorkspaceSshConfig {
                host: server.host.clone(),
                port: server.port,
                username: server.username.clone(),
                auth,
                host_key_policy: server.host_key_policy.clone(),
            },
        };
        let workspace_id = WorkspaceId::new(ulid::Ulid::new().to_string())
            .map_err(|error| IpcError::internal(format!("workspace_id 构造失败：{error}")))?;
        let prepared = ssh.prepare_for_server_workspace(&probe, server.credential_ref.clone())?;
        let metadata = crate::ssh_control::workspace_ssh_for_server(&server, &prepared);
        let write = self.write_required()?.clone();
        let name = request.name.clone();
        let root_path = request.root_path.clone();
        let server_id = server.server_id.clone();
        self.call(async move {
            let now = now_ms();
            let workspace = Workspace {
                id: workspace_id,
                name,
                root_path,
                memory_files: Vec::new(),
                transport: WorkspaceTransport::Ssh,
                ssh: Some(metadata.clone()),
                created_at: now,
                updated_at: now,
            };
            let outcome = write
                .execute(StoreCommand::UpsertWorkspace {
                    workspace: workspace.clone(),
                })
                .await
                .map_err(|error| IpcError::internal(format!("写入工作区失败：{error}")))?;
            if let StoreOutcome::Applied { affected } = outcome {
                if affected == 0 {
                    return Err(IpcError::internal("写入工作区未生效"));
                }
            }
            insert_workspace_audit(
                &write,
                "workspace.created",
                json!({
                    "workspace_id": workspace.id.as_str(),
                    "name": workspace.name,
                    "root_path": workspace.root_path,
                    "transport": workspace.transport.as_str(),
                    "ssh_server_id": server_id,
                    "ssh_host": metadata.host,
                    "ssh_port": metadata.port,
                    "ssh_username": metadata.username,
                    "remote_os": metadata.remote_os,
                    "runtime_version": metadata.runtime_version,
                    "memory_files_enabled": false,
                }),
                now,
            )
            .await?;
            Ok(workspace_json(
                &workspace,
                aether_store::WorkspaceSessionCount::default(),
            ))
        })
    }

    fn ssh_server_list_dir(&self, request: &SshServerListDirRequest) -> Result<Value, IpcError> {
        let servers = self.read_ssh_servers()?;
        let server = servers
            .iter()
            .find(|item| item.server_id == request.server_id)
            .cloned()
            .ok_or_else(|| IpcError::invalid_value("SSH 服务器不存在"))?;
        self.ssh_required()?
            .list_server_dir(&server, request.path.as_deref())
    }

    fn workspace_ssh_probe(&self, request: &WorkspaceSshProbeRequest) -> Result<Value, IpcError> {
        self.ssh_required()?.probe(request)
    }

    /// ADR-045：新建 SSH 工作区（探测 + 默认安装 + 凭据写 keychain + 落库 + 审计）。
    fn workspace_create_ssh(&self, request: &WorkspaceCreateRequest) -> Result<Value, IpcError> {
        let ssh_config = request
            .ssh
            .as_ref()
            .ok_or_else(|| IpcError::invalid_value("缺少 ssh 配置"))?
            .clone();
        let workspace_id = WorkspaceId::new(ulid::Ulid::new().to_string())
            .map_err(|error| IpcError::internal(format!("workspace_id 生成失败：{error}")))?;
        let probe = WorkspaceSshProbeRequest {
            root_path: request.root_path.clone(),
            ssh: ssh_config,
        };
        let prepared = self
            .ssh_required()?
            .prepare_for_workspace(&probe, workspace_id.as_str())?;
        let metadata = crate::ssh_control::workspace_ssh_metadata(&probe, &prepared)?;

        let reads = self.reads_required()?.clone();
        let write = self.write_required()?.clone();
        let name = request.name.clone();
        let root_path = request.root_path.clone();
        self.call(async move {
            let existing = reads
                .workspaces()
                .await
                .map_err(|error| IpcError::internal(format!("工作区清单读取失败：{error}")))?;
            let duplicate = existing.iter().any(|workspace| {
                workspace.transport == WorkspaceTransport::Ssh
                    && workspace.root_path == root_path
                    && workspace.ssh.as_ref().is_some_and(|ssh| {
                        ssh.host == metadata.host
                            && ssh.port == metadata.port
                            && ssh.username == metadata.username
                    })
            });
            if duplicate {
                return Err(IpcError::invalid_value(format!(
                    "SSH 工作区已存在（{}@{}:{}{}）",
                    metadata.username, metadata.host, metadata.port, root_path
                )));
            }
            let now = now_ms();
            let workspace = Workspace {
                id: workspace_id,
                name,
                root_path,
                memory_files: Vec::new(),
                transport: WorkspaceTransport::Ssh,
                ssh: Some(metadata),
                created_at: now,
                updated_at: now,
            };
            let outcome = write
                .execute(StoreCommand::UpsertWorkspace {
                    workspace: workspace.clone(),
                })
                .await
                .map_err(|error| IpcError::internal(format!("工作区落库失败：{error}")))?;
            if let StoreOutcome::Applied { affected } = outcome {
                if affected == 0 {
                    return Err(IpcError::internal("工作区落库未影响任何行（不变量破坏）"));
                }
            }
            let ssh = workspace.ssh.as_ref();
            insert_workspace_audit(
                &write,
                "workspace.created",
                json!({
                    "workspace_id": workspace.id.as_str(),
                    "name": workspace.name,
                    "root_path": workspace.root_path,
                    "transport": workspace.transport.as_str(),
                    "ssh_host": ssh.map(|value| value.host.as_str()),
                    "ssh_port": ssh.map(|value| value.port),
                    "ssh_username": ssh.map(|value| value.username.as_str()),
                    "remote_os": ssh.and_then(|value| value.remote_os.as_deref()),
                    "runtime_version": ssh.and_then(|value| value.runtime_version.as_deref()),
                    "memory_files_enabled": false,
                }),
                now,
            )
            .await?;
            Ok(workspace_json(
                &workspace,
                aether_store::WorkspaceSessionCount::default(),
            ))
        })
    }

    /// M7-08 `workspace_update`（ADR-026 §2.1-1）：**仅改名**；`root_path` 不可变
    /// （防权限基准漂移）。查无 → `workspace_not_found`；写审计 `workspace.updated`。
    fn workspace_update(&self, request: &WorkspaceUpdateRequest) -> Result<Value, IpcError> {
        let reads = self.reads_required()?.clone();
        let write = self.write_required()?.clone();
        let workspace_id = WorkspaceId::new(request.workspace_id.clone())
            .map_err(|error| IpcError::internal(format!("workspace_id 非法：{error}")))?;
        let name = request.name.clone();
        self.call(async move {
            let workspace = reads
                .workspace(&workspace_id)
                .await
                .map_err(|error| IpcError::internal(format!("工作区读取失败：{error}")))?
                .ok_or_else(|| IpcError::workspace_not_found(workspace_id.as_str()))?;
            let previous_name = workspace.name.clone();
            let now = now_ms();
            let outcome = write
                .execute(StoreCommand::RenameWorkspace {
                    id: workspace_id.clone(),
                    name: name.clone(),
                    updated_at: now,
                })
                .await
                .map_err(|error| IpcError::internal(format!("工作区改名落库失败：{error}")))?;
            if let StoreOutcome::Applied { affected } = outcome {
                if affected == 0 {
                    return Err(IpcError::workspace_not_found(workspace_id.as_str()));
                }
            }
            insert_workspace_audit(
                &write,
                "workspace.updated",
                json!({
                    "workspace_id": workspace_id.as_str(),
                    "from": previous_name,
                    "to": name,
                    "root_path_immutable": workspace.root_path,
                }),
                now,
            )
            .await?;
            let counts = reads
                .workspace_session_counts()
                .await
                .map_err(|error| IpcError::internal(format!("工作区会话计数读取失败：{error}")))?;
            let count = counts
                .by_workspace
                .get(workspace_id.as_str())
                .copied()
                .unwrap_or_default();
            let mut updated = workspace;
            updated.name = name;
            updated.updated_at = now;
            Ok(workspace_json(&updated, count))
        })
    }

    /// M7-08 `workspace_delete`（ADR-026 §2.1-1）：存在会话引用 → `workspace_in_use`
    /// （**不级联、不改派**；引用检查在存储事务内复核）；**只删行、不删磁盘文件**；
    /// 无引用 → 删除并写审计 `workspace.deleted`。
    fn workspace_delete(&self, request: &WorkspaceDeleteRequest) -> Result<Value, IpcError> {
        let reads = self.reads_required()?.clone();
        let write = self.write_required()?.clone();
        let workspace_id = WorkspaceId::new(request.workspace_id.clone())
            .map_err(|error| IpcError::internal(format!("workspace_id 非法：{error}")))?;
        self.call(async move {
            let workspace = reads
                .workspace(&workspace_id)
                .await
                .map_err(|error| IpcError::internal(format!("工作区读取失败：{error}")))?
                .ok_or_else(|| IpcError::workspace_not_found(workspace_id.as_str()))?;
            let now = now_ms();
            let outcome = write
                .execute(StoreCommand::DeleteWorkspace {
                    id: workspace_id.clone(),
                })
                .await
                .map_err(|error| IpcError::internal(format!("工作区删除失败：{error}")))?;
            match outcome {
                StoreOutcome::WorkspaceInUse { sessions } => {
                    return Err(IpcError::workspace_in_use(workspace_id.as_str(), sessions));
                }
                StoreOutcome::Applied { affected } => {
                    if affected == 0 {
                        return Err(IpcError::workspace_not_found(workspace_id.as_str()));
                    }
                }
                other => {
                    return Err(IpcError::internal(format!(
                        "工作区删除返回了非预期结果：{other:?}"
                    )));
                }
            }
            insert_workspace_audit(
                &write,
                "workspace.deleted",
                json!({
                    "workspace_id": workspace_id.as_str(),
                    "name": workspace.name,
                    "root_path": workspace.root_path,
                    "sessions": 0,
                    "disk_untouched": true,
                }),
                now,
            )
            .await?;
            Ok(json!({
                "workspace_id": workspace_id.as_str(),
                "deleted": true,
                // ADR-026 §2.1-1：只删行，不删磁盘文件（回归断言锚点）。
                "disk_untouched": true,
            }))
        })
    }

    /// M7-08 `session_workspace_assign`（ADR-026 §2.1-1/2）：会话改派工作区。
    ///
    /// - 在途 run（`running`/`queued`）或 `waiting_permission`（含 `creating` 过渡态）
    ///   → `invalid_value` + `session_busy` 稳定业务码前缀（ADR-018 附录 A-7）；
    /// - 改派后**记忆注入源即时切换**（按目标工作区根重合成 `system_prompt` 的记忆块；
    ///   既有预设块原样保留——预设内容不随改派重算）；
    /// - **权限基准不重算**（R5/R15，不变量 11）：创建时快照优先；未登记（升级前会话）
    ///   按当前 `workspace_id` 派生后固定（防改派放大权限）；
    /// - 写审计 `session.workspace_assigned`（detail 显式记录「权限基准不重算」）。
    fn session_workspace_assign(
        &self,
        request: &SessionWorkspaceAssignRequest,
    ) -> Result<Value, IpcError> {
        let reads = self.reads_required()?.clone();
        let write = self.write_required()?.clone();
        let permissions = self.permissions.clone();
        let session_id = parse_session_id(&request.session_id)?;
        let workspace_id = WorkspaceId::new(request.workspace_id.clone())
            .map_err(|error| IpcError::internal(format!("workspace_id 非法：{error}")))?;
        self.call(async move {
            let session = reads
                .session(&session_id)
                .await
                .map_err(|error| IpcError::internal(format!("会话读取失败：{error}")))?
                .ok_or_else(|| assign_session_not_found(&session_id))?;
            // 在途前置：状态非空闲或存在 queued/running run → session_busy（不转移）。
            let active_run = reads
                .session_has_active_run(&session_id)
                .await
                .map_err(|error| IpcError::internal(format!("在途 run 读取失败：{error}")))?;
            if is_session_busy(session.status, active_run) {
                return Err(IpcError::invalid_value(format!(
                    "session_busy：会话 {} 在途（status={}，active_run={active_run}），不可改派工作区；\
                     请先等待 run 结束或中断",
                    session_id.as_str(),
                    session.status.as_str()
                ))
                .with_business_code(BusinessCode::SessionBusy));
            }
            let target = reads
                .workspace(&workspace_id)
                .await
                .map_err(|error| IpcError::internal(format!("工作区读取失败：{error}")))?
                .ok_or_else(|| IpcError::workspace_not_found(workspace_id.as_str()))?;
            let previous = session.workspace_id.clone();
            let baseline = match session_baseline_from_config(&session.config) {
                Some(root) => root,
                None => match &session.workspace_id {
                    Some(current) => reads
                        .workspace(current)
                        .await
                        .map_err(|error| {
                            IpcError::internal(format!("工作区读取失败：{error}"))
                        })?
                        .map(|workspace| std::path::PathBuf::from(workspace.root_path)),
                    None => None,
                },
            };
            if let Some(service) = &permissions {
                service.set_session_baseline(&session_id, baseline.as_deref());
            }
            if previous.as_ref() == Some(&workspace_id) {
                // 幂等：不重复改写 `workspace_id`/提示词；升级前会话首次改派时仍固化基准
                // 快照（未登记 → 按当前工作区派生），使跨重启语义稳定。
                if session_baseline_from_config(&session.config).is_none() {
                    let config =
                        config_with_session_baseline(&session.config, baseline.as_deref());
                    if let Err(error) = write
                        .execute(StoreCommand::UpdateSessionConfig {
                            session_id: session_id.clone(),
                            config,
                            updated_at: now_ms(),
                        })
                        .await
                    {
                        tracing::warn!(
                            session_id = %session_id,
                            error = %error,
                            "幂等改派的基准快照落库失败（进程内基准仍生效）"
                        );
                    }
                }
                return Ok(assign_response(
                    &session_id,
                    &workspace_id,
                    previous.as_ref(),
                    baseline.as_deref(),
                    false,
                ));
            }
            let config = config_with_session_baseline(&session.config, baseline.as_deref());
            let memory = compose_memory_injection(Path::new(&target.root_path)).render();
            let system_prompt =
                replace_workspace_memory_block(session.system_prompt.as_deref(), memory);
            let now = now_ms();
            let outcome = write
                .execute(StoreCommand::AssignSessionWorkspace {
                    session_id: session_id.clone(),
                    workspace_id: workspace_id.clone(),
                    config,
                    system_prompt: system_prompt.clone(),
                    updated_at: now,
                })
                .await
                .map_err(|error| IpcError::internal(format!("会话改派落库失败：{error}")))?;
            if let StoreOutcome::Applied { affected } = outcome {
                if affected == 0 {
                    return Err(assign_session_not_found(&session_id));
                }
            }
            write
                .execute(StoreCommand::InsertAudit {
                    record: AuditLogRecord {
                        id: new_audit_id(),
                        session_id: Some(session_id.as_str().to_owned()),
                        runtime_id: Some(session.runtime_id.as_str().to_owned()),
                        actor: "user".to_owned(),
                        action: "session.workspace_assigned".to_owned(),
                        resource: Some("session".to_owned()),
                        detail: Some(
                            json!({
                                "from": previous.as_ref().map(WorkspaceId::as_str),
                                "to": workspace_id.as_str(),
                                "root_path": target.root_path,
                                "baseline_root": baseline.as_ref().map(|path| path.to_string_lossy().to_string()),
                                "baseline_recomputed": false,
                                "memory_injection_switched": true,
                            })
                            .to_string(),
                        ),
                        result: Some("updated".to_owned()),
                        ts: now,
                    },
                })
                .await
                .map_err(|error| IpcError::internal(format!("审计落库失败：{error}")))?;
            Ok(assign_response(
                &session_id,
                &workspace_id,
                previous.as_ref(),
                baseline.as_deref(),
                true,
            ))
        })
    }

    /// M3-09 `artifacts_list`（ADR-010 决策 1）：会话引用清单（按 `created_at` 升序）。
    ///
    /// 只读：不触发 `workspace_set`、不产生事件；不存在会话 → `invalid_value`。
    fn artifacts_list(&self, request: &ArtifactsListRequest) -> Result<Value, IpcError> {
        let reads = self.reads_required()?.clone();
        let session_id = parse_session_id(&request.session_id)?;
        self.call(async move {
            let session = reads
                .session(&session_id)
                .await
                .map_err(|error| IpcError::internal(format!("会话读取失败：{error}")))?;
            if session.is_none() {
                return Err(session_not_found(&session_id));
            }
            let artifacts = reads
                .artifacts(&session_id)
                .await
                .map_err(|error| IpcError::internal(format!("引用清单读取失败：{error}")))?;
            Ok(json!({
                "artifacts": artifacts.iter().map(artifact_json).collect::<Vec<_>>(),
            }))
        })
    }

    /// M3-09 `artifact_add`（ADR-010 决策 1）：登记会话引用。
    ///
    /// `resolved` 为命令层 canonicalize + 可访问性检查结果（失败已在命令层以
    /// `artifact_path_rejected` 拒绝）；写路径经单写队列（D3）；
    /// 同会话同路径幂等（`UNIQUE(session_id, path)` 兜底）。
    fn artifact_add(
        &self,
        request: &ArtifactAddRequest,
        resolved: &ArtifactPath,
    ) -> Result<Value, IpcError> {
        let reads = self.reads_required()?.clone();
        let write = self.write_required()?.clone();
        let session_id = parse_session_id(&request.session_id)?;
        let path = resolved.canonical.to_string_lossy().to_string();
        let kind = resolved.kind.to_owned();
        let size_bytes = resolved.size_bytes;
        self.call(async move {
            let session = reads
                .session(&session_id)
                .await
                .map_err(|error| IpcError::internal(format!("会话读取失败：{error}")))?;
            if session.is_none() {
                return Err(session_not_found(&session_id));
            }
            let artifact = ArtifactRecord {
                id: ulid::Ulid::new().to_string(),
                session_id: session_id.as_str().to_owned(),
                path,
                kind,
                size_bytes,
                created_at: now_ms(),
            };
            let outcome = write
                .execute(StoreCommand::InsertArtifact { artifact })
                .await
                .map_err(|error| IpcError::internal(format!("引用落库失败：{error}")))?;
            match outcome {
                StoreOutcome::ArtifactRecorded { artifact, .. } => Ok(artifact_json(&artifact)),
                other => Err(IpcError::internal(format!(
                    "引用落库返回了非预期结果：{other:?}"
                ))),
            }
        })
    }

    /// M3-09 `artifact_remove`（ADR-010 决策 1）：删除会话引用；不存在 →
    /// 幂等 `{ removed: false }`（不新增错误码）。
    fn artifact_remove(&self, request: &ArtifactRemoveRequest) -> Result<Value, IpcError> {
        let write = self.write_required()?.clone();
        let reads = self.reads_required()?.clone();
        let data_dir = self.data_dir.clone();
        let session_id = parse_session_id(&request.session_id)?;
        let artifact_id = request.artifact_id.clone();
        self.call(async move {
            if let Some(data_dir) = data_dir {
                // ADR-043 D-043-7：手动删除 owned artifact 时同步删文件。
                let store = crate::artifact_store::ArtifactStore::new(&data_dir, reads, write);
                let removed = store
                    .remove_one(&session_id, &artifact_id)
                    .await
                    .map_err(IpcError::internal)?;
                return Ok(json!({ "removed": removed }));
            }
            let outcome = write
                .execute(StoreCommand::RemoveArtifact {
                    session_id,
                    artifact_id,
                })
                .await
                .map_err(|error| IpcError::internal(format!("引用删除失败：{error}")))?;
            match outcome {
                StoreOutcome::Applied { affected } => Ok(json!({ "removed": affected > 0 })),
                other => Err(IpcError::internal(format!(
                    "引用删除返回了非预期结果：{other:?}"
                ))),
            }
        })
    }

    // ===== M10-05/ADR-035：多模态附件（内容寻址外置；DB 只存元数据）=====

    /// `attachment_add`：魔数/限额/像素校验 → 内容哈希 → 原子外置存储 → 元数据落库。
    ///
    /// 失败不产生附件行/不落文件（临时文件在原子写失败时清理）；同会话同内容幂等。
    fn attachment_add(
        &self,
        request: &AttachmentAddRequest,
        resolved: &std::path::Path,
    ) -> Result<Value, IpcError> {
        let reads = self.reads_required()?.clone();
        let write = self.write_required()?.clone();
        let data_dir = self.data_dir.clone().ok_or_else(|| {
            IpcError::core_not_ready("数据目录未接线：附件存储不可用（启动序列未完成）")
        })?;
        let session_id = parse_session_id(&request.session_id)?;
        let source = resolved.to_path_buf();
        self.call(async move {
            let session = reads
                .session(&session_id)
                .await
                .map_err(|error| IpcError::internal(format!("会话读取失败：{error}")))?;
            if session.is_none() {
                return Err(session_not_found(&session_id));
            }
            // 1) 文件头嗅探（不整图解码；先于任何解码器构造）。
            let (mime, dimensions) = crate::attachment::sniff_file(&source).map_err(|error| {
                if error.contains("不受支持") {
                    IpcError::invalid_value(error)
                        .with_business_code(BusinessCode::AttachmentTypeUnsupported)
                } else {
                    IpcError::path_rejected(error)
                }
            })?;
            if !dimensions.within_limits() {
                return Err(IpcError::too_large(
                    "source_path",
                    format!(
                        "图像超限：{}×{}（上限 {} 像素且最长边 ≤ {}）",
                        dimensions.width,
                        dimensions.height,
                        aether_core::ATTACHMENT_MAX_PIXELS,
                        aether_core::ATTACHMENT_MAX_EDGE
                    ),
                )
                .with_business_code(BusinessCode::AttachmentTooLarge));
            }
            // 2) 读取 + 哈希（单文件 ≤10 MiB）。
            let (bytes, sha256) =
                crate::attachment::read_and_hash(&source).map_err(|error| match error {
                    crate::attachment::AttachmentReadError::TooLarge(size) => IpcError::too_large(
                        "source_path",
                        format!(
                            "单文件上限 {} 字节（实际 {size}）",
                            aether_core::ATTACHMENT_MAX_BYTES
                        ),
                    )
                    .with_business_code(BusinessCode::AttachmentTooLarge),
                    crate::attachment::AttachmentReadError::Io(error) => {
                        IpcError::path_rejected(format!("附件源读取失败：{error}"))
                    }
                })?;
            // 3) 会话限额（200 个 / 1 GiB）。
            let usage = reads
                .attachment_usage(&session_id)
                .await
                .map_err(|error| IpcError::internal(format!("附件用量读取失败：{error}")))?;
            if usage.count >= aether_core::ATTACHMENT_MAX_PER_SESSION as u64
                || usage.bytes.saturating_add(bytes.len() as u64)
                    > aether_core::ATTACHMENT_MAX_SESSION_BYTES
            {
                return Err(IpcError::out_of_range(
                    "session_id",
                    format!(
                        "会话附件限额：≤{} 个且 ≤{} 字节（当前 {} 个 / {} 字节）",
                        aether_core::ATTACHMENT_MAX_PER_SESSION,
                        aether_core::ATTACHMENT_MAX_SESSION_BYTES,
                        usage.count,
                        usage.bytes
                    ),
                )
                .with_business_code(BusinessCode::AttachmentLimitExceeded));
            }
            // 4) 原子外置存储（全局内容寻址；已存在不覆盖）。
            let storage_path = crate::attachment::relative_content_path(&sha256, mime);
            crate::attachment::store_content(&data_dir, &sha256, mime, &bytes).map_err(
                |error| {
                    IpcError::internal(error)
                        .with_business_code(BusinessCode::AttachmentStorageFailed)
                },
            )?;
            // 5) 元数据落库（同会话同内容幂等；不覆盖既有 id/created_at）。
            let record = AttachmentRecord {
                id: ulid::Ulid::new().to_string(),
                session_id: session_id.as_str().to_owned(),
                message_id: None,
                sha256,
                mime: mime.as_str().to_owned(),
                size_bytes: i64::try_from(bytes.len())
                    .map_err(|_| IpcError::internal("附件字节数超出 SQLite INTEGER 范围"))?,
                width: Some(i64::from(dimensions.width)),
                height: Some(i64::from(dimensions.height)),
                storage_path,
                created_at: now_ms(),
            };
            let outcome = write
                .execute(StoreCommand::InsertAttachment { attachment: record })
                .await
                .map_err(|error| {
                    IpcError::internal(format!("附件元数据落库失败：{error}"))
                        .with_business_code(BusinessCode::AttachmentStorageFailed)
                })?;
            match outcome {
                StoreOutcome::AttachmentRecorded { attachment, .. } => {
                    Ok(attachment_summary_json(&attachment))
                }
                other => Err(IpcError::internal(format!(
                    "附件落库返回了非预期结果：{other:?}"
                ))),
            }
        })
    }

    /// `attachment_list`：按 `created_at` 升序返回元数据（不返回 `storage_path`）。
    fn attachment_list(&self, request: &AttachmentListRequest) -> Result<Value, IpcError> {
        let reads = self.reads_required()?.clone();
        let session_id = parse_session_id(&request.session_id)?;
        self.call(async move {
            let session = reads
                .session(&session_id)
                .await
                .map_err(|error| IpcError::internal(format!("会话读取失败：{error}")))?;
            if session.is_none() {
                return Err(session_not_found(&session_id));
            }
            let attachments = reads
                .attachments(&session_id)
                .await
                .map_err(|error| IpcError::internal(format!("附件读取失败：{error}")))?;
            Ok(json!({
                "items": attachments
                    .iter()
                    .map(attachment_summary_json)
                    .collect::<Vec<_>>(),
            }))
        })
    }

    /// `attachment_remove`：删除 DB 行；无其他引用时异步删文件（幂等）。
    fn attachment_remove(&self, request: &AttachmentRemoveRequest) -> Result<Value, IpcError> {
        let write = self.write_required()?.clone();
        let data_dir = self.data_dir.clone();
        let attachment_id = request.attachment_id.clone();
        self.call(async move {
            let outcome = write
                .execute(StoreCommand::RemoveAttachment { attachment_id })
                .await
                .map_err(|error| IpcError::internal(format!("附件删除失败：{error}")))?;
            match outcome {
                StoreOutcome::AttachmentRemoved {
                    removed,
                    storage_path,
                } => {
                    if let (Some(data_dir), Some(relative)) = (data_dir.as_ref(), storage_path) {
                        if let Err(error) =
                            crate::attachment::remove_content_if_unreferenced(data_dir, &relative)
                        {
                            // 文件清理失败不撤销 DB 删除；启动孤儿扫描兜底（24h）。
                            tracing::warn!(error = %error, "附件文件清理失败（孤儿扫描兜底）");
                        }
                    }
                    Ok(json!({ "removed": removed }))
                }
                other => Err(IpcError::internal(format!(
                    "附件删除返回了非预期结果：{other:?}"
                ))),
            }
        })
    }

    // ===== M7-09（ADR-026 §2.2）：Agent 预设四命令（薄转发 [`PresetControl`]；
    // 校验/内置保护/审计语义全部在 preset_control，本层不复刻）。=====

    fn presets_list(&self, request: &PresetsListRequest) -> Result<Value, IpcError> {
        self.presets_required()?.presets_list(request)
    }

    fn preset_add(&self, request: &PresetAddRequest) -> Result<Value, IpcError> {
        self.presets_required()?.preset_add(request)
    }

    fn preset_update(&self, request: &PresetUpdateRequest) -> Result<Value, IpcError> {
        self.presets_required()?.preset_update(request)
    }

    fn preset_delete(&self, request: &PresetDeleteRequest) -> Result<Value, IpcError> {
        self.presets_required()?.preset_delete(request)
    }

    // ===== ADR-047：Bot 模式命令面（薄转发 [`crate::bot_control::BotControl`]；
    // 校验/生命周期/记忆/导入导出语义全部在 bot_control，本层不复刻）。=====

    fn bots_list(&self, request: &BotsListRequest) -> Result<Value, IpcError> {
        self.bots_required()?.bots_list(request)
    }

    fn bot_save(&self, request: &BotSaveRequest) -> Result<Value, IpcError> {
        let result = self.bots_required()?.bot_save(request)?;
        self.reconcile_extensions_after_bot_change();
        Ok(result)
    }

    fn bot_duplicate(&self, request: &BotDuplicateRequest) -> Result<Value, IpcError> {
        let result = self.bots_required()?.bot_duplicate(request)?;
        self.reconcile_extensions_after_bot_change();
        Ok(result)
    }

    fn bot_delete(&self, request: &BotDeleteRequest) -> Result<Value, IpcError> {
        let result = self.bots_required()?.bot_delete(request)?;
        self.reconcile_extensions_after_bot_change();
        Ok(result)
    }

    fn bot_export(&self, request: &BotIdRequest) -> Result<Value, IpcError> {
        self.bots_required()?.bot_export(request)
    }

    fn bot_import_preview(&self, request: &BotImportRequest) -> Result<Value, IpcError> {
        self.bots_required()?.bot_import_preview(request)
    }

    fn bot_import_confirm(&self, request: &BotImportRequest) -> Result<Value, IpcError> {
        let result = self.bots_required()?.bot_import_confirm(request)?;
        self.reconcile_extensions_after_bot_change();
        Ok(result)
    }

    fn bot_memory_get(&self, request: &BotMemoryGetRequest) -> Result<Value, IpcError> {
        self.bots_required()?.bot_memory_get(request)
    }

    fn bot_memory_update(&self, request: &BotMemoryUpdateRequest) -> Result<Value, IpcError> {
        self.bots_required()?.bot_memory_update(request)
    }

    fn bot_memory_undo(&self, request: &BotMemoryUndoRequest) -> Result<Value, IpcError> {
        self.bots_required()?.bot_memory_undo(request)
    }

    fn runtime_list_tools(&self, request: &RuntimeListToolsRequest) -> Result<Value, IpcError> {
        self.bots_required()?.runtime_list_tools(request)
    }

    // ===== ADR-047：工作流全局审批中心（票据本体仍在 PermissionService）=====

    fn approval_list_pending(
        &self,
        request: &ApprovalListPendingRequest,
    ) -> Result<Value, IpcError> {
        let permissions = self
            .permissions
            .clone()
            .ok_or_else(|| IpcError::core_not_ready("审批中心未接线：PermissionService 不可用"))?;
        let approvals = self
            .approvals
            .clone()
            .ok_or_else(|| IpcError::core_not_ready("审批中心未接线：ApprovalCenter 不可用"))?;
        let filter = request.workflow_run_id.clone();
        self.call(async move {
            let contexts = approvals.contexts();
            let items = merge_pending_approvals(
                &permissions.pending_list(None),
                &contexts,
                filter.as_deref(),
                now_ms(),
            );
            let paused_runs: Vec<Value> = approvals
                .paused_runs()
                .into_iter()
                .filter(|(run_id, _, _)| filter.as_deref().is_none_or(|wanted| run_id == wanted))
                .map(|(run_id, name, count)| {
                    json!({
                        "workflow_run_id": run_id,
                        "workflow_name": name,
                        "paused_nodes": count,
                    })
                })
                .collect();
            Ok(json!({
                "tickets": items,
                "count": items.len(),
                "paused_runs": paused_runs,
            }))
        })
    }

    fn bot_delegation_pending(
        &self,
        _request: &BotDelegationPendingRequest,
    ) -> Result<Value, IpcError> {
        let delegation = self
            .delegation
            .clone()
            .ok_or_else(|| IpcError::core_not_ready("Bot 派遣确认未接线"))?;
        let items = delegation.pending_list();
        Ok(json!({"items": items, "count": items.len()}))
    }

    fn bot_delegation_confirm(
        &self,
        request: &BotDelegationConfirmRequest,
    ) -> Result<Value, IpcError> {
        let delegation = self
            .delegation
            .clone()
            .ok_or_else(|| IpcError::core_not_ready("Bot 派遣确认未接线"))?;
        let allow = delegation
            .resolve_confirmation(&request.request_id, request.allow, request.remember)
            .map_err(|error| IpcError::invalid_value(error.message))?;
        Ok(json!({"request_id": request.request_id, "allow": allow}))
    }

    fn bot_memory_write_pending(
        &self,
        request: &BotMemoryWritePendingRequest,
    ) -> Result<Value, IpcError> {
        let delegation = self
            .delegation
            .clone()
            .ok_or_else(|| IpcError::core_not_ready("Bot 记忆写入确认未接线"))?;
        let items = delegation.pending_memory_writes(request.session_id.as_deref());
        Ok(json!({"items": items, "count": items.len()}))
    }

    fn bot_memory_write_confirm(
        &self,
        request: &BotMemoryWriteConfirmRequest,
    ) -> Result<Value, IpcError> {
        let delegation = self
            .delegation
            .clone()
            .ok_or_else(|| IpcError::core_not_ready("Bot 记忆写入确认未接线"))?;
        delegation
            .resolve_memory_write(&request.request_id, request.allow)
            .map_err(|error| IpcError::invalid_value(error.message))
    }

    fn approval_resolve(&self, request: &ApprovalResolveRequest) -> Result<Value, IpcError> {
        let permissions = self
            .permissions
            .clone()
            .ok_or_else(|| IpcError::core_not_ready("审批中心未接线：PermissionService 不可用"))?;
        let approvals = self
            .approvals
            .clone()
            .ok_or_else(|| IpcError::core_not_ready("审批中心未接线：ApprovalCenter 不可用"))?;
        let request = request.clone();
        self.call(async move {
            let decision = if request.decision == "allow" {
                PermissionDecision::Allow
            } else {
                PermissionDecision::Deny
            };
            let pending = permissions.pending_list(None);
            let mut resolved = 0u64;
            let mut missing = Vec::new();
            let mut touched_sessions = BTreeSet::new();
            let mut seen = BTreeSet::new();
            for ticket_id in &request.ticket_ids {
                if !seen.insert(ticket_id.as_str()) {
                    continue;
                }
                let Some(ticket) = pending.iter().find(|ticket| &ticket.id == ticket_id) else {
                    missing.push(ticket_id.clone());
                    continue;
                };
                let scope =
                    (decision == PermissionDecision::Allow).then_some(PermissionScope::Once);
                permissions
                    .resolve(&ticket.request_id, decision, scope)
                    .await
                    .map_err(|error| {
                        IpcError::invalid_value(format!("审批决议失败（{ticket_id}）：{error}"))
                    })?;
                if let Some(session_id) = &ticket.session_id {
                    touched_sessions.insert(session_id.clone());
                }
                resolved = resolved.saturating_add(1);
            }
            // 同一子会话可能并行挂着多张票据：只有该会话全部决议后才恢复工作流状态，
            // 否则会让节点在最后一个 `permission.request` 仍等待时提前显示 running。
            let remaining = permissions.pending_list(None);
            for session_id in touched_sessions {
                let still_pending = remaining
                    .iter()
                    .any(|ticket| ticket.session_id.as_deref() == Some(session_id.as_str()));
                if !still_pending {
                    let _ = approvals.resume(&session_id).await;
                }
            }
            Ok(json!({
                "resolved": resolved,
                "missing": missing,
            }))
        })
    }

    // ===== M3-11（ADR-010 决策 3）：模型与供应商配置七命令（薄转发 [`ProviderControl`]；
    // 校验/密钥写入/落库语义全部在 provider_control，本层不复刻）。=====

    fn providers_list(&self, request: &ProvidersListRequest) -> Result<Value, IpcError> {
        self.providers_required()?.providers_list(request)
    }

    fn provider_create(&self, request: &ProviderCreateRequest) -> Result<Value, IpcError> {
        self.providers_required()?.provider_create(request)
    }

    fn provider_update(&self, request: &ProviderUpdateRequest) -> Result<Value, IpcError> {
        self.providers_required()?.provider_update(request)
    }

    fn provider_delete(&self, request: &ProviderDeleteRequest) -> Result<Value, IpcError> {
        self.providers_required()?.provider_delete(request)
    }

    fn provider_toggle(&self, request: &ProviderToggleRequest) -> Result<Value, IpcError> {
        self.providers_required()?.provider_toggle(request)
    }

    fn provider_model_add(&self, request: &ProviderModelAddRequest) -> Result<Value, IpcError> {
        self.providers_required()?.provider_model_add(request)
    }

    fn provider_model_toggle(
        &self,
        request: &ProviderModelToggleRequest,
    ) -> Result<Value, IpcError> {
        self.providers_required()?.provider_model_toggle(request)
    }

    // M7-06/ADR-024：连通性测试与模型获取（薄转发；网络/错误码/upsert 语义在
    // provider_control，本层不复刻）。
    fn provider_test(&self, request: &ProviderTestRequest) -> Result<Value, IpcError> {
        self.providers_required()?.provider_test(request)
    }

    fn provider_models_fetch(
        &self,
        request: &ProviderModelsFetchRequest,
    ) -> Result<Value, IpcError> {
        self.providers_required()?.provider_models_fetch(request)
    }

    fn session_send(&self, request: &SessionSendRequest) -> Result<Value, IpcError> {
        let manager = self.manager_required()?.clone();
        let reads = self.reads.clone();
        let supervisor = self.supervisor.clone();
        let executor = self.executor.clone();
        let write = self.write.clone();
        let provider_env = self.provider_env.clone();
        let data_dir = self.data_dir.clone();
        let session_id = request.session_id.clone();
        let text = request.text.clone();
        let client_msg_id = request.client_msg_id.clone();
        let request_provider = request.provider_id.clone();
        let request_model = request.model.clone();
        let thinking_override = request.thinking_depth_value()?;
        // M10-05/ADR-035：附件 id（≤8 已在命令层校验；归属/能力门在本层）。
        let attachment_ids = request.attachments.clone().unwrap_or_default();
        // M7-06/ADR-024：引用在命令层已校验（canonicalize + 可访问性）；此处解析为
        // 内核形态（canonical 路径 + kind）随 `session.send` 透传。
        let references = request.resolved_references()?;
        // M10-02/ADR-032：子 Agent 结果回注（仅内部交付路径；普通用户消息为 None）。
        let request_context = request.subagent_context_value()?;
        // M10-07/ADR-037：调度选项（priority/timeout_ms/max_attempts；命令层已校验）。
        let schedule = request.schedule_options();
        // 自动标题后台任务句柄与去重集合（模型调用不阻塞 `session_send` ack）。
        let title_handle = self.handle.clone();
        let title_jobs = Arc::clone(&self.title_jobs);
        self.call(async move {
            let session_id = parse_session_id(&session_id)?;
            let session_row = match &reads {
                Some(reads) => reads
                    .session(&session_id)
                    .await
                    .map_err(|error| IpcError::internal(format!("会话读取失败：{error}")))?,
                None => None,
            };
            // ADR-028 v0.9：三官方运行时旧会话补选（21 行真相表；未列组合默认拒绝）。
            if let (Some(reads), Some(session)) = (&reads, &session_row) {
                if aether_core::supports_multi_provider(session.runtime_id.as_str()) {
                    let providers = reads
                        .providers()
                        .await
                        .map_err(|error| IpcError::internal(format!("供应商读取失败：{error}")))?;
                    let models = reads.provider_models().await.map_err(|error| {
                        IpcError::internal(format!("供应商模型读取失败：{error}"))
                    })?;
                    let plan = plan_session_selection(
                        session,
                        &providers,
                        &models,
                        request_provider.as_deref(),
                        request_model.as_deref(),
                    )?;
                    if let Some(plan) = plan {
                        // 补选仅空闲/无在途 run；有在途 run → `session_busy`（不排队）。
                        // 第 21 行已在 plan 内先返回 `invalid_value`（优先级见 ADR）。
                        if reads
                            .session_has_active_run(&session_id)
                            .await
                            .map_err(|error| {
                                IpcError::internal(format!("在途 run 检查失败：{error}"))
                            })?
                        {
                            return Err(selection_busy_error());
                        }
                        let (provider_id, new_model) = match &plan {
                            SelectionPlan::Provider { provider_id, model } => {
                                (provider_id.clone(), model.clone())
                            }
                            SelectionPlan::Model { model } => (
                                session_provider_id(session)
                                    .map(str::to_owned)
                                    .ok_or_else(|| IpcError::invalid_value("请选择供应商"))?,
                                Some(model.clone()),
                            ),
                        };
                        // 校验目标（provider 启用 + model 归属/启用）——失败不准备、
                        // 不持久化、保持只读。
                        let target_model = new_model.as_deref().or(session.model.as_deref());
                        if let Some(model) = target_model {
                            validate_selection_target(&provider_id, model, &providers, &models)?;
                        } else {
                            return Err(IpcError::invalid_value("请选择模型"));
                        }
                        // 创建前同等预检（broker + key 可读 + 端点）；失败不准备、不持久化。
                        let protocol =
                            crate::provider_env::runtime_protocol(session.runtime_id.as_str())
                                .ok_or_else(|| {
                                    IpcError::invalid_value("运行时没有可用的供应商协议")
                                })?;
                        let Some(provider_env) = provider_env.as_ref() else {
                            return Err(IpcError::core_not_ready(
                                "凭据 broker 未接线：旧会话补选失败（不回退单供应商 env）",
                            ));
                        };
                        provider_env
                            .preflight_credential(&provider_id, protocol)
                            .await
                            .map_err(|error| {
                                if error.contains("broker") || error.contains("未接线") {
                                    IpcError::core_not_ready(error)
                                } else {
                                    IpcError::invalid_value(error)
                                }
                            })?;
                        // 准备成功判定 = 配置物化 + 原生状态采用 + 适配器 ack；
                        // 失败 → `core_not_ready`，不持久化、不重建原生会话。
                        let executor = executor.as_ref().ok_or_else(|| {
                            IpcError::core_not_ready("执行器未接线：无法准备旧会话补选（不持久化）")
                        })?;
                        executor
                            .prepare_session_selection(
                                &session_id,
                                &provider_id,
                                new_model.as_deref(),
                            )
                            .await
                            .map_err(|error| {
                                IpcError::core_not_ready(format!(
                                    "适配器准备失败（未持久化，保持只读）：{}",
                                    error.message
                                ))
                            })?;
                        let write = write.as_ref().ok_or_else(|| {
                            IpcError::core_not_ready(
                                "存储写路径未接线：补选成功后无法持久化（不发送）",
                            )
                        })?;
                        let mut config = session.config.clone();
                        let Some(object) = config.as_object_mut() else {
                            return Err(IpcError::internal(
                                "会话 config 不是 JSON 对象（不变量破坏）",
                            ));
                        };
                        let aether = object
                            .entry("aether".to_owned())
                            .or_insert_with(|| json!({}));
                        let Some(aether) = aether.as_object_mut() else {
                            return Err(IpcError::internal(
                                "会话 config.aether 不是 JSON 对象（不变量破坏）",
                            ));
                        };
                        aether.insert("provider_id".to_owned(), Value::String(provider_id.clone()));
                        let persisted_model = new_model.or_else(|| session.model.clone());
                        let outcome = write
                            .execute(StoreCommand::UpdateSessionSelection {
                                session_id: session_id.clone(),
                                config,
                                model: persisted_model,
                                updated_at: now_ms(),
                            })
                            .await
                            .map_err(|error| {
                                IpcError::internal(format!("补选持久化失败：{error}"))
                            })?;
                        if let StoreOutcome::Applied { affected } = outcome {
                            if affected == 0 {
                                return Err(IpcError::internal(
                                    "补选持久化未影响任何行（不变量破坏）",
                                ));
                            }
                        }
                    }
                }
            }
            // M10-02/ADR-032：子 Agent 结果回注能力门（未声明 → 拒绝，不静默降级）。
            if let Some(context) = &request_context {
                if context.mode != aether_core::SubagentDeliveryMode::MessageAppend {
                    return Err(IpcError::invalid_value(format!(
                        "适配器仅支持 message_append（请求 {}）",
                        context.mode.as_str()
                    ))
                    .with_business_code(BusinessCode::SubagentContextRejected));
                }
                let supported = match (&supervisor, session_row.as_ref()) {
                    (Some(supervisor), Some(session)) => {
                        match supervisor.get(session.runtime_id.as_str()) {
                            Some(runtime) => match runtime.connection().await {
                                Some(connection) => match connection.state() {
                                    aether_adapters::connection::ConnectionState::Ready(hello)
                                    | aether_adapters::connection::ConnectionState::Degraded {
                                        hello,
                                        ..
                                    } => hello.runtime.capabilities.iter().any(|item| {
                                        item == aether_core::SUBAGENT_CONTEXT_CAPABILITY
                                    }),
                                    _ => false,
                                },
                                None => false,
                            },
                            None => false,
                        }
                    }
                    _ => false,
                };
                if !supported {
                    return Err(IpcError::invalid_value(
                        "运行时不支持 subagent_context：拒绝结果回注（不静默降级）",
                    )
                    .with_business_code(BusinessCode::SubagentContextRejected));
                }
            }
            // M10-05/ADR-035：附件能力门 + 归属校验 + 线协议引用组装。
            let mut multimodal_warning = None;
            let mut outbound_attachments = Vec::new();
            if !attachment_ids.is_empty() {
                let Some(session) = session_row.as_ref() else {
                    return Err(IpcError::core_not_ready(
                        "会话读取未接线：无法校验附件归属与能力（启动序列未完成）",
                    ));
                };
                let Some(data_dir) = data_dir.as_ref() else {
                    return Err(IpcError::core_not_ready(
                        "数据目录未接线：附件发送不可用（启动序列未完成）",
                    ));
                };
                // 运行时 `multimodal`：静态表（三官方）优先，未声明时看 hello/initialize。
                let mut supported = aether_core::static_capabilities(session.runtime_id.as_str())
                    .contains(&aether_core::MULTIMODAL_CAPABILITY);
                if !supported {
                    if let Some(supervisor) = supervisor.as_ref() {
                        if let Some(runtime) = supervisor.get(session.runtime_id.as_str()) {
                            if let Some(connection) = runtime.connection().await {
                                supported = match connection.state() {
                                    ConnectionState::Ready(hello)
                                    | ConnectionState::Degraded { hello, .. } => hello
                                        .runtime
                                        .capabilities
                                        .iter()
                                        .any(|item| item == aether_core::MULTIMODAL_CAPABILITY),
                                    _ => false,
                                };
                            }
                        }
                    }
                }
                if !supported {
                    return Err(IpcError::invalid_value(format!(
                        "运行时 {} 未声明 multimodal：拒绝发送附件（不静默丢弃）",
                        session.runtime_id.as_str()
                    ))
                    .with_business_code(BusinessCode::AttachmentTypeUnsupported));
                }
                // 模型能力：`vision` 允许；`vision=false` 拒绝；未知 → 非阻断警告。
                let mut model_state = VisionState::Unknown;
                if let (Some(provider_id), Some(model)) =
                    (session_provider_id(session), session.model.as_deref())
                {
                    let models = reads
                        .as_ref()
                        .ok_or_else(|| {
                            IpcError::core_not_ready("供应商模型读取未接线：无法判定 vision 能力")
                        })?
                        .provider_models()
                        .await
                        .map_err(|error| {
                            IpcError::internal(format!("供应商模型读取失败：{error}"))
                        })?;
                    if let Some(record) = models
                        .iter()
                        .find(|item| item.provider_id == provider_id && item.model_id == model)
                    {
                        model_state = vision_state(&record.capabilities);
                    }
                }
                if model_state == VisionState::Blocked {
                    return Err(IpcError::invalid_value(format!(
                        "模型 {} 明确声明 vision=false：拒绝发送附件（不静默丢弃）",
                        session.model.as_deref().unwrap_or("<未选择>")
                    ))
                    .with_business_code(BusinessCode::AttachmentTypeUnsupported));
                }
                if model_state == VisionState::Unknown {
                    multimodal_warning = Some(SessionWarning {
                        code: aether_core::MULTIMODAL_MODEL_UNVERIFIED.to_owned(),
                        field: "attachments".to_owned(),
                        runtime_id: session.runtime_id.as_str().to_owned(),
                        message: "模型未声明 vision 能力：附件将按运行时能力发送（未验证）"
                            .to_owned(),
                    });
                }
                for attachment_id in &attachment_ids {
                    let record = reads
                        .as_ref()
                        .ok_or_else(|| {
                            IpcError::core_not_ready("附件读取未接线：无法校验附件归属")
                        })?
                        .attachment(attachment_id)
                        .await
                        .map_err(|error| IpcError::internal(format!("附件读取失败：{error}")))?
                        .ok_or_else(|| {
                            IpcError::invalid_value(format!("附件不存在或已删除：{attachment_id}"))
                        })?;
                    if record.session_id != session.id.as_str() {
                        return Err(IpcError::invalid_value(format!(
                            "附件不属于当前会话：{attachment_id}"
                        )));
                    }
                    let mime =
                        aether_core::AttachmentMime::from_wire(&record.mime).ok_or_else(|| {
                            IpcError::internal(format!(
                                "附件 MIME 非白名单（DB 不变量破坏）：{}",
                                record.mime
                            ))
                        })?;
                    let absolute =
                        crate::attachment::resolve_storage_path(data_dir, &record.storage_path)
                            .map_err(|error| {
                                IpcError::internal(format!("附件路径校验失败：{error}"))
                            })?;
                    if !absolute.is_file() {
                        return Err(IpcError::internal(format!(
                            "附件文件缺失：{attachment_id}（拒绝发送，不静默丢弃）"
                        ))
                        .with_business_code(BusinessCode::AttachmentStorageFailed));
                    }
                    outbound_attachments.push(aether_core::OutboundAttachment {
                        attachment_id: record.id.clone(),
                        mime,
                        width: record.width.and_then(|value| u32::try_from(value).ok()),
                        height: record.height.and_then(|value| u32::try_from(value).ok()),
                        path: absolute.to_string_lossy().to_string(),
                        size_bytes: record.size_bytes,
                        sha256: record.sha256.clone(),
                    });
                }
            }
            // M3-10/ADR-010 能力门（同步判定路径，尽力而为）：run 执行前的 runtime
            // ready 快照；未 ready（cold/starting）→ 延迟判定（不产生响应警告，
            // run 启动时由执行器按同一门再判定）。覆盖请求仅影响本次 run。
            let warnings = match (&reads, &supervisor) {
                (Some(_reads), Some(supervisor)) => {
                    let mut warnings = None;
                    if let Some(session) = session_row.as_ref() {
                        if let Some(runtime) = supervisor.get(session.runtime_id.as_str()) {
                            if let Some(connection) = runtime.connection().await {
                                let (capabilities, ready) = match connection.state() {
                                    ConnectionState::Ready(hello)
                                    | ConnectionState::Degraded { hello, .. } => {
                                        (hello.runtime.capabilities, true)
                                    }
                                    ConnectionState::Connecting
                                    | ConnectionState::Disconnected(_) => (Vec::new(), false),
                                };
                                warnings = thinking_depth_warning(
                                    ready,
                                    &capabilities,
                                    session.runtime_id.as_str(),
                                );
                            }
                        }
                    }
                    warnings
                }
                _ => None,
            };
            let applied_context = request_context.clone();
            // 新建会话未填标题的标记（首条用户消息到达后消费；与 provider 补选互不影响）。
            let auto_title_pending = session_row
                .as_ref()
                .is_some_and(|session| session_title_auto(&session.config));
            // 仅普通用户消息触发自动标题（子 Agent 结果回注等内部投递不参与）。
            let auto_title_eligible = request_context.is_none();
            let ack = manager
                .send_with_schedule(
                    &session_id,
                    &text,
                    &client_msg_id,
                    thinking_override,
                    references,
                    outbound_attachments,
                    request_context,
                    schedule,
                )
                .await
                .map_err(map_lifecycle_error)?;
            // 新建会话未填标题：首条用户消息到达后自动生成（模型标题；失败回退本地首行）。
            // 标记由 `session_create.auto_title` 置位，生成后清除；手动改名也会清除。
            // 模型调用在后台任务中执行，不阻塞 `session_send` 的 ack 快路径。
            if !ack.duplicate
                && auto_title_pending
                && auto_title_eligible
                && !text.trim().is_empty()
            {
                let claimed = match title_jobs.lock() {
                    Ok(mut jobs) => jobs.insert(session_id.clone()),
                    Err(poisoned) => poisoned.into_inner().insert(session_id.clone()),
                };
                if claimed {
                    let manager = manager.clone();
                    let provider_env = provider_env.clone();
                    let session_for_title = session_row.clone();
                    let user_text = text.clone();
                    let session_id_for_title = session_id.clone();
                    let title_jobs = Arc::clone(&title_jobs);
                    title_handle.spawn(async move {
                        let _guard = TitleJobGuard {
                            jobs: title_jobs,
                            session: session_id_for_title.clone(),
                        };
                        let generated = match (provider_env.as_deref(), session_for_title.as_ref())
                        {
                            (Some(env), Some(session)) => {
                                crate::title_generation::generate_title_for_session(
                                    env, session, &user_text,
                                )
                                .await
                            }
                            _ => None,
                        };
                        let title = generated.or_else(|| auto_session_title(&user_text));
                        if let Some(title) = title {
                            if let Err(error) = manager
                                .auto_title_session(&session_id_for_title, &title)
                                .await
                            {
                                tracing::warn!(
                                    session_id = %session_id_for_title,
                                    error = %error,
                                    "自动生成会话标题失败（不阻断发送）"
                                );
                            }
                        }
                    });
                }
            }
            let mut response = json!({
                "session_id": ack.session_id.as_str(),
                "message_id": ack.message_id.as_str(),
                "run_id": ack.run_id.as_str(),
                "queued": ack.queued,
                "duplicate": ack.duplicate,
            });
            // M7-02/ADR-022 附录 A-5：超闸门进入全局 FIFO 时附 `queue: { position, limit }`。
            if let Some(queue) = ack.queue {
                response["queue"] = json!({
                    "position": queue.position,
                    "limit": queue.limit,
                });
            }
            let mut warning_items = Vec::new();
            if let Some(warnings) = warnings {
                warning_items.extend(warnings);
            }
            if let Some(warning) = multimodal_warning {
                warning_items.push(warning);
            }
            if !warning_items.is_empty() {
                response["warnings"] = serde_json::to_value(warning_items)
                    .map_err(|error| IpcError::internal(format!("警告序列化失败：{error}")))?;
            }
            if let Some(context) = applied_context {
                response["applied_context_version"] = json!(context.version);
                response["applied_context_mode"] = json!(context.mode.as_str());
            }
            Ok(response)
        })
    }

    fn session_interrupt(&self, request: &SessionIdRequest) -> Result<Value, IpcError> {
        let manager = self.manager_required()?.clone();
        let delegation = self.delegation.clone();
        let session_id = request.session_id.clone();
        self.call(async move {
            let session_id = parse_session_id(&session_id)?;
            // ADR-047 T3-1：先释放挂起的首次派遣/记忆写入确认，再取消 run；
            // 权限等待由 run 取消令牌收口（保留 `permission.cancelled` 审计语义）。
            if let Some(delegation) = &delegation {
                delegation.cancel_pending(session_id.as_str());
            }
            let report = manager
                .interrupt(&session_id)
                .await
                .map_err(map_lifecycle_error)?;
            Ok(json!({
                "session_id": report.session_id.as_str(),
                "interrupted_run": report.interrupted_run.as_ref().map(|run| run.as_str()),
                "cancelled_waiting_run": report.cancelled_waiting_run.as_ref().map(|run| run.as_str()),
            }))
        })
    }

    /// M7-03/ADR-017 `session_pause`：能力门（`pause_resume`）实时复核 → 核心层
    /// 受控中断收口 → `paused`。未声明/连接未就绪 → `pause_unsupported`（不转移、
    /// 不产生假暂停）；非 `idle`/`running`/`waiting_permission` → `invalid_value`。
    fn session_pause(&self, request: &SessionIdRequest) -> Result<Value, IpcError> {
        let manager = self.manager_required()?.clone();
        let reads = self.reads_required()?.clone();
        let supervisor = self.supervisor.clone().ok_or_else(|| {
            IpcError::core_not_ready("监督器未接线：无法复核 pause_resume 能力（启动序列未完成）")
        })?;
        let session_id = request.session_id.clone();
        self.call(async move {
            let session_id = parse_session_id(&session_id)?;
            let session = reads
                .session(&session_id)
                .await
                .map_err(|error| IpcError::internal(format!("会话读取失败：{error}")))?
                .ok_or_else(|| IpcError::session_not_found(session_id.as_str()))?;
            ensure_pause_supported(&supervisor, &session.runtime_id).await?;
            let report = manager
                .pause(&session_id)
                .await
                .map_err(map_lifecycle_error)?;
            Ok(json!({
                "session_id": report.session_id.as_str(),
                "status": report.to.as_str(),
                "from": report.from.as_str(),
                "interrupted_run": report.interrupted_run.as_ref().map(|run| run.as_str()),
                "waiting_kept": report.waiting_kept.as_ref().map(|run| run.as_str()),
            }))
        })
    }

    /// M7-03/ADR-017 `session_resume`：能力门 + 运行时可用性（disabled/未注册 →
    /// 拒绝并保持 `paused`）→ 有标记重放（`paused → running`）/ 无标记 `paused → idle`。
    fn session_resume(&self, request: &SessionIdRequest) -> Result<Value, IpcError> {
        let manager = self.manager_required()?.clone();
        let reads = self.reads_required()?.clone();
        let supervisor = self.supervisor.clone().ok_or_else(|| {
            IpcError::core_not_ready("监督器未接线：无法复核运行时可用性（启动序列未完成）")
        })?;
        let session_id = request.session_id.clone();
        self.call(async move {
            let session_id = parse_session_id(&session_id)?;
            let session = reads
                .session(&session_id)
                .await
                .map_err(|error| IpcError::internal(format!("会话读取失败：{error}")))?
                .ok_or_else(|| IpcError::session_not_found(session_id.as_str()))?;
            // ADR-028 v0.9：provider 失效只读；model 失效/缺失补选前拒绝恢复。
            ensure_session_writable(&reads, &session).await?;
            ensure_pause_supported(&supervisor, &session.runtime_id).await?;
            ensure_runtime_available(&reads, &supervisor, &session.runtime_id).await?;
            let report = manager
                .resume(&session_id)
                .await
                .map_err(map_lifecycle_error)?;
            let mut response = json!({
                "session_id": report.session_id.as_str(),
                "status": report.to.as_str(),
                "from": report.from.as_str(),
            });
            if let Some(run_id) = report.run_id {
                response["run_id"] = json!(run_id.as_str());
            }
            Ok(response)
        })
    }

    fn session_dispose(&self, request: &SessionIdRequest) -> Result<Value, IpcError> {
        let manager = self.manager_required()?.clone();
        let executor = self.executor.clone();
        let session_id = request.session_id.clone();
        self.call(async move {
            let session_id = parse_session_id(&session_id)?;
            let status = manager
                .dispose(&session_id)
                .await
                .map_err(map_lifecycle_error)?;
            if let Some(executor) = executor {
                executor.dispose_session(&session_id).await;
            }
            Ok(json!({
                "session_id": session_id.as_str(),
                "status": status.as_str(),
            }))
        })
    }

    /// M3-06 `run_retry`：一键重放（仅终态 run；重放按 ADR-005 Mode R/N，由执行器
    /// 按 `sessions.config.native_id` 与适配器能力决定）。产生新 run 且旧 run 保留审计。
    fn run_retry(&self, request: &crate::ipc::dto::RunRetryRequest) -> Result<Value, IpcError> {
        let manager = self.manager_required()?.clone();
        let reads = self.reads.clone();
        let run_id = request.run_id.clone();
        self.call(async move {
            let run_id = aether_core::RunId::new(run_id)
                .map_err(|error| IpcError::internal(format!("run_id 非法：{error}")))?;
            // ADR-028 v0.9：provider 失效只读 → 拒绝 run_retry；model 空/失效 →
            // 补选前拒绝（不自动重建/切换）。
            if let Some(reads) = &reads {
                let run = reads
                    .run(&run_id)
                    .await
                    .map_err(|error| IpcError::internal(format!("run 读取失败：{error}")))?
                    // M3-06 契约：未知 run 必须保留稳定业务码 `run_not_found`
                    // （`LifecycleError::RunNotFound` 的唯一映射，供 UI/测试判定）。
                    .ok_or_else(|| {
                        map_lifecycle_error(LifecycleError::RunNotFound {
                            run_id: run_id.clone(),
                        })
                    })?;
                let session = reads
                    .session(&run.session_id)
                    .await
                    .map_err(|error| IpcError::internal(format!("会话读取失败：{error}")))?
                    .ok_or_else(|| IpcError::session_not_found(run.session_id.as_str()))?;
                ensure_session_writable(reads, &session).await?;
            }
            let ack = manager
                .retry_run(&run_id)
                .await
                .map_err(map_lifecycle_error)?;
            Ok(json!({
                "session_id": ack.session_id.as_str(),
                "run_id": ack.run_id.as_str(),
                "input_message_id": ack.input_message_id.as_str(),
                "queued": ack.queued,
            }))
        })
    }

    fn messages_page(&self, request: &MessagesPageRequest) -> Result<Value, IpcError> {
        let reads = self.reads_required()?.clone();
        let session_id = request.session_id.clone();
        let limit = request.limit.unwrap_or(500) as usize;
        let max_bytes = cursor::validate_max_bytes(request.max_bytes, "max_bytes")? as usize;
        let filter_hash = messages_filter_hash(&session_id, limit);
        // 游标（ADR-009 §9）：仅 events 补读流；`pos` 即续读 `last_seq`。
        let cursor_pos = match &request.next_cursor {
            Some(token) => {
                let (pos, hash) = cursor::decode_cursor(token, cursor::STREAM_EVENTS)?;
                if hash != filter_hash {
                    return Err(IpcError::at_field(
                        IpcErrorCode::InvalidValue,
                        "next_cursor",
                        "游标与当前过滤条件不匹配（session_id/limit 已变化），请从首页重新读取",
                    ));
                }
                Some(pos)
            }
            None => None,
        };
        let last_seq = cursor_pos.or(request.last_seq);
        let gap_limit = self.gap_limit;
        self.call(async move {
            let session_id = parse_session_id(&session_id)?;
            // M7-07/ADR-025 §2.1-4：删除后 `messages_page`/补读 → `session_not_found`
            // （events 不级联，但会话行已不存在；不得把孤立事件当作有效补读页）。
            if reads
                .session(&session_id)
                .await
                .map_err(|error| IpcError::internal(format!("会话读取失败：{error}")))?
                .is_none()
            {
                return Err(IpcError::session_not_found(session_id.as_str()));
            }
            let max_seq = reads
                .max_seq(&session_id)
                .await
                .map_err(|error| IpcError::internal(format!("events.max(seq) 读取失败：{error}")))?;
            // 多取 1 条探测「还有下一页」（不改变单条/分页上限）。
            let fetch_limit = limit.saturating_add(1);
            let mut events = match last_seq {
                Some(last_seq) => {
                    if let Some(max_seq) = max_seq {
                        let gap = max_seq.saturating_sub(last_seq);
                        if gap > gap_limit {
                            return Err(IpcError::new(
                                IpcErrorCode::ReadbackGapTooLarge,
                                format!(
                                    "补读缺口过大（readback_gap_too_large）：{gap} > {gap_limit}，拒绝自动补发；请重开会话"
                                ),
                            ));
                        }
                    }
                    reads
                        .events_page(&session_id, Some(last_seq), fetch_limit)
                        .await
                        .map_err(|error| {
                            IpcError::internal(format!("补读分页失败：{error}"))
                        })?
                }
                None => reads
                    .events_latest(&session_id, fetch_limit)
                    .await
                    .map_err(|error| IpcError::internal(format!("最近事件分页失败：{error}")))?,
            };
            // 分页上限 500：多取的一条只用于 `has_more` 探测，不进入响应。
            let store_more_events = events.len() > limit;
            if store_more_events {
                if last_seq.is_some() {
                    events.truncate(limit);
                } else {
                    // 最近一页保持「尾部」语义：丢弃最早的一条。
                    let drop = events.len() - limit;
                    events.drain(0..drop);
                }
            }
            // 最近一页附带消息历史（工作台基线；`messages` 表尾部 limit 条，升序；
            // 无消息为 `Some([])`；补读热路径不读消息表，字段省略）。
            let (mut messages, mut messages_has_more) = if last_seq.is_none() {
                let mut latest = reads
                    .messages_latest(&session_id, fetch_limit)
                    .await
                    .map_err(|error| IpcError::internal(format!("消息历史分页失败：{error}")))?;
                let more = latest.len() > limit;
                if more {
                    let drop = latest.len() - limit;
                    latest.drain(0..drop);
                }
                (Some(latest), more)
            } else {
                (None, false)
            };
            // 预算：events 优先（补读主路径），messages 使用剩余预算；各至少 1 条。
            let (budgeted_events, events_truncated) =
                cursor::fit_budget(events, max_bytes)?;
            let used_events = cursor::value_bytes(&budgeted_events)?;
            let remaining = max_bytes.saturating_sub(used_events).max(1);
            if let Some(items) = messages.take() {
                let (budgeted, budget_truncated) = cursor::fit_budget_tail(items, remaining)?;
                messages_has_more = messages_has_more || budget_truncated;
                messages = Some(budgeted);
            }
            // 整帧 ≤2MiB（D6）：两数组叠加仍超限时，先裁 messages，再裁 events。
            let mut events = budgeted_events;
            if let Some(items) = &mut messages {
                let total = cursor::value_bytes(&events)?
                    .saturating_add(cursor::value_bytes(items)?);
                if total > cursor::FRAME_LIMIT_BYTES && items.len() > 1 {
                    items.drain(0..items.len() - 1);
                    messages_has_more = true;
                }
            }
            let messages_bytes = match &messages {
                Some(items) => cursor::value_bytes(items)?,
                None => 0,
            };
            let total = cursor::value_bytes(&events)?.saturating_add(messages_bytes);
            if total > cursor::FRAME_LIMIT_BYTES {
                if events.len() > 1 {
                    events.drain(0..events.len() - 1);
                }
                let messages_bytes = match &messages {
                    Some(items) => cursor::value_bytes(items)?,
                    None => 0,
                };
                let retry = cursor::value_bytes(&events)?.saturating_add(messages_bytes);
                if retry > cursor::FRAME_LIMIT_BYTES {
                    return Err(IpcError::too_large(
                        "result",
                        format!(
                            "分页响应 {retry} 字节超过单帧上限 {}（单条载荷超限）",
                            cursor::FRAME_LIMIT_BYTES
                        ),
                    ));
                }
            }
            // `next_cursor` 仅用于 events 补读流（ADR-009 §9）：最近一页的
            // `complete` 语义不变（更早历史属「基线」，不构成后续缺口）。
            let more_events = last_seq.is_some() && (store_more_events || events_truncated);
            let next_cursor = if more_events && !events.is_empty() {
                let pos = events.last().map(|event| event.seq).unwrap_or_default();
                Some(cursor::encode_cursor(
                    cursor::STREAM_EVENTS,
                    pos,
                    &filter_hash,
                ))
            } else {
                None
            };
            let complete = match (last_seq, max_seq) {
                // 补读分支：无更多条目且末条到达最新水位才 complete。
                (Some(last_seq), Some(max_seq)) => {
                    !more_events
                        && (last_seq >= max_seq
                            || events.last().map(|event| event.seq) == Some(max_seq))
                }
                (Some(_), None) => true,
                // 最近一页即会话尾部（更早历史属于「基线」，不构成后续缺口）。
                (None, _) => true,
            };
            serde_json::to_value(MessagesPageResponse {
                session_id: session_id.as_str().to_owned(),
                last_seq,
                max_seq,
                events,
                messages,
                complete,
                next_cursor,
                messages_has_more,
            })
            .map_err(|error| IpcError::internal(format!("消息分页序列化失败：{error}")))
        })
    }

    /// M3-03 `permissions_pending`：待审批清单（D9；可按会话过滤）。
    ///
    /// 响应为数组（按 `requested_at` 升序，即审批队列顺序），条目字段见 M3-03 证据
    /// （`id` / `request_id` / `session_id` / `resource` / `action` / `target` /
    /// `canonical_target` / `requested_at` / `timeout_ms`）。UI 以 `target` 与
    /// `canonical_target` 并排对照展示（D9 评审 #10 防视觉欺骗）。
    fn permissions_pending(&self, request: &PermissionsPendingRequest) -> Result<Value, IpcError> {
        let service = self.permissions_required()?;
        let filter = match &request.session_id {
            Some(session_id) => Some(
                SessionId::new(session_id.clone())
                    .map_err(|error| IpcError::invalid_format("session_id", error.to_string()))?,
            ),
            None => None,
        };
        let timeout_ms = service.config().ask_timeout_ms;
        let items: Vec<Value> = service
            .pending_list(filter.as_ref())
            .iter()
            .map(|ticket| {
                json!({
                    "id": ticket.id,
                    "request_id": ticket.request_id,
                    "session_id": ticket.session_id,
                    "resource": ticket.resource,
                    "action": ticket.action,
                    "target": ticket.target,
                    "canonical_target": ticket.canonical_target,
                    "requested_at": ticket.requested_at,
                    "timeout_ms": timeout_ms,
                })
            })
            .collect();
        Ok(Value::Array(items))
    }

    /// M3-03 `permission_resolve`：用户决议（D9；M6-01/ADR-019 启用 `always` 持久授权）。
    ///
    /// DTO 决策 → 控制层（`once` → allow+once；`session` → allow+session；
    /// `always` → allow+always（「记住」；绑定 canonical target，重启重建））；
    /// `deny` → deny。
    /// 非待审批（已决议/已超时/不存在）→ `invalid_value` + 稳定业务码
    /// `permission_not_pending`（不新增 IPC 错误码枚举，口径同 `session_busy`）。
    fn permission_resolve(&self, request: &PermissionResolveRequest) -> Result<Value, IpcError> {
        let service = self.permissions_required()?.clone();
        let request_id = request.request_id.clone();
        let (decision, scope) = match request.decision {
            crate::ipc::dto::PermissionDecision::Once => {
                (PermissionDecision::Allow, Some(PermissionScope::Once))
            }
            crate::ipc::dto::PermissionDecision::Session => {
                (PermissionDecision::Allow, Some(PermissionScope::Session))
            }
            crate::ipc::dto::PermissionDecision::Always => {
                (PermissionDecision::Allow, Some(PermissionScope::Always))
            }
            crate::ipc::dto::PermissionDecision::Deny => (PermissionDecision::Deny, None),
        };
        self.call(async move {
            let ticket = service
                .resolve(&request_id, decision, scope)
                .await
                .map_err(map_permission_error)?;
            Ok(json!({
                "request_id": request_id,
                "decision": decision.as_str(),
                "scope": scope.map(|scope| scope.as_str()),
                "ticket_id": ticket.id,
            }))
        })
    }

    /// M6-01 DoD8：`session_permission_mode_set`——会话级权限模式设置。
    ///
    /// 语义（ADR-014 决策 3）：档位为判定权威入参，仅影响后续工具调用决策；
    /// 在途会话沙箱参数不变（投影由 M7-06 承接）；档位变更入审计
    /// （`session.permission_mode_changed`，actor=user，resource=session）。
    fn session_permission_mode_set(
        &self,
        request: &SessionPermissionModeSetRequest,
    ) -> Result<Value, IpcError> {
        let session_id = parse_session_id(&request.session_id)?;
        let mode = request.permission_mode_value()?;
        let reads = self.reads_required()?.clone();
        let write = self.write_required()?.clone();
        self.call(async move {
            let session = reads
                .session(&session_id)
                .await
                .map_err(|error| IpcError::internal(format!("会话读取失败：{error}")))?
                .ok_or_else(|| session_not_found(&session_id))?;
            let previous = session.permission_mode;
            let now = now_ms();
            let outcome = write
                .execute(StoreCommand::UpdateSessionPermissionMode {
                    session_id: session_id.clone(),
                    permission_mode: mode,
                    updated_at: now,
                })
                .await
                .map_err(|error| IpcError::internal(format!("会话档位落库失败：{error}")))?;
            if let StoreOutcome::Applied { affected } = outcome {
                if affected == 0 {
                    return Err(session_not_found(&session_id));
                }
            }
            write
                .execute(StoreCommand::InsertAudit {
                    record: AuditLogRecord {
                        id: new_audit_id(),
                        session_id: Some(session_id.as_str().to_owned()),
                        runtime_id: None,
                        actor: "user".to_owned(),
                        action: "session.permission_mode_changed".to_owned(),
                        resource: Some("session".to_owned()),
                        detail: Some(
                            json!({
                                "from": previous.as_str(),
                                "to": mode.as_str(),
                            })
                            .to_string(),
                        ),
                        result: Some("updated".to_owned()),
                        ts: now,
                    },
                })
                .await
                .map_err(|error| IpcError::internal(format!("审计落库失败：{error}")))?;
            Ok(json!({
                "session_id": session_id.as_str(),
                "permission_mode": mode.as_str(),
                "previous_permission_mode": previous.as_str(),
            }))
        })
    }

    /// M6-01 DoD4：`rules_list`——用户自定义权限规则清单（按创建时间升序）。
    fn rules_list(&self) -> Result<Value, IpcError> {
        let reads = self.reads_required()?.clone();
        self.call(async move {
            let rules = reads
                .permission_rules()
                .await
                .map_err(|error| IpcError::internal(format!("规则清单读取失败：{error}")))?;
            Ok(Value::Array(rules.iter().map(rule_record_json).collect()))
        })
    }

    /// M6-01 DoD4：`rule_add`——新增规则（形态校验 + `path` canonicalize；
    /// 非法规则拒绝且不落库；`priority` 缺省 0）。
    fn rule_add(&self, request: &RuleAddRequest) -> Result<Value, IpcError> {
        let write = self.write_required()?.clone();
        let service = self.permissions_required()?.clone();
        let name = request.name.clone();
        let resource_code = request.resource.clone();
        let action = request.action.clone();
        let target_kind_code = request.target_kind.clone();
        let target = request.target.clone();
        let decision = request.decision.clone();
        let priority = request.priority_value()?;
        self.call(async move {
            let resource = PermissionResource::from_code(&resource_code)
                .ok_or_else(|| IpcError::invalid_enum("resource", "资源枚举非法"))?;
            let target_kind = RuleTargetKind::from_code(&target_kind_code)
                .ok_or_else(|| IpcError::invalid_enum("target_kind", "目标类型枚举非法"))?;
            ensure_rule_resource_action(resource, &action)?;
            let normalized = normalize_rule_target(resource, target_kind, target.as_deref())
                .map_err(map_rule_error)?;
            let now = now_ms();
            let record = PermissionRuleRecord {
                id: new_rule_id(),
                name: name.clone(),
                resource: resource_code.clone(),
                action: action.clone(),
                target_kind: target_kind_code.clone(),
                target: normalized,
                decision: decision.clone(),
                priority,
                enabled: true,
                created_at: now,
                updated_at: now,
            };
            let outcome = write
                .execute(StoreCommand::InsertPermissionRule {
                    rule: record.clone(),
                })
                .await
                .map_err(|error| IpcError::internal(format!("规则落库失败：{error}")))?;
            ensure_rule_applied(outcome)?;
            insert_rule_audit(
                &write,
                "rule.created",
                &record.id,
                "created",
                json!({
                    "name": record.name,
                    "resource": record.resource,
                    "action": record.action,
                    "target_kind": record.target_kind,
                    "target": record.target,
                    "decision": record.decision,
                    "priority": record.priority,
                }),
            )
            .await?;
            service
                .restore_rules()
                .await
                .map_err(map_permission_error)?;
            Ok(rule_record_json(&record))
        })
    }

    /// M6-01 DoD4：`rule_update`——更新规则（`rule_id` 不存在 → `rule_not_found`；
    /// `resource` 变更须同时提供匹配的 `action`）。
    fn rule_update(&self, request: &RuleUpdateRequest) -> Result<Value, IpcError> {
        let reads = self.reads_required()?.clone();
        let write = self.write_required()?.clone();
        let service = self.permissions_required()?.clone();
        let rule_id = request.rule_id.clone();
        let patch = RuleUpdatePatch {
            name: request.name.clone(),
            resource: request.resource.clone(),
            action: request.action.clone(),
            target_kind: request.target_kind.clone(),
            target: request.target.clone(),
            decision: request.decision.clone(),
            priority: request.priority,
        };
        self.call(async move {
            let existing = reads
                .permission_rules()
                .await
                .map_err(|error| IpcError::internal(format!("规则清单读取失败：{error}")))?
                .into_iter()
                .find(|rule| rule.id == rule_id)
                .ok_or_else(|| IpcError::rule_not_found(&rule_id))?;
            if patch.resource.is_some() && patch.action.is_none() {
                return Err(IpcError::invalid_value(
                    "resource 变更须同时提供匹配的 action（ADR-018 附录 A-1）",
                ));
            }
            let resource_code = patch
                .resource
                .clone()
                .unwrap_or_else(|| existing.resource.clone());
            let action = patch
                .action
                .clone()
                .unwrap_or_else(|| existing.action.clone());
            let target_kind_code = patch
                .target_kind
                .clone()
                .unwrap_or_else(|| existing.target_kind.clone());
            let resource = PermissionResource::from_code(&resource_code)
                .ok_or_else(|| IpcError::invalid_enum("resource", "资源枚举非法"))?;
            let target_kind = RuleTargetKind::from_code(&target_kind_code)
                .ok_or_else(|| IpcError::invalid_enum("target_kind", "目标类型枚举非法"))?;
            ensure_rule_resource_action(resource, &action)?;
            let target = match target_kind {
                RuleTargetKind::Any => None,
                _ => patch.target.clone().or_else(|| existing.target.clone()),
            };
            let normalized = normalize_rule_target(resource, target_kind, target.as_deref())
                .map_err(map_rule_error)?;
            let record = PermissionRuleRecord {
                id: existing.id.clone(),
                name: patch.name.clone().unwrap_or_else(|| existing.name.clone()),
                resource: resource_code,
                action,
                target_kind: target_kind_code,
                target: normalized,
                decision: patch
                    .decision
                    .clone()
                    .unwrap_or_else(|| existing.decision.clone()),
                priority: patch.priority.unwrap_or(existing.priority),
                enabled: existing.enabled,
                created_at: existing.created_at,
                updated_at: now_ms(),
            };
            let outcome = write
                .execute(StoreCommand::UpdatePermissionRule {
                    rule: record.clone(),
                })
                .await
                .map_err(|error| IpcError::internal(format!("规则落库失败：{error}")))?;
            ensure_rule_applied(outcome)?;
            insert_rule_audit(
                &write,
                "rule.updated",
                &record.id,
                "updated",
                json!({
                    "before": rule_record_json(&existing),
                    "after": rule_record_json(&record),
                }),
            )
            .await?;
            service
                .restore_rules()
                .await
                .map_err(map_permission_error)?;
            Ok(rule_record_json(&record))
        })
    }

    /// M6-01 DoD4：`rule_delete`——删除规则（`rule_id` 不存在 → `rule_not_found`）。
    fn rule_delete(&self, request: &RuleDeleteRequest) -> Result<Value, IpcError> {
        let reads = self.reads_required()?.clone();
        let write = self.write_required()?.clone();
        let service = self.permissions_required()?.clone();
        let rule_id = request.rule_id.clone();
        self.call(async move {
            let existing = reads
                .permission_rules()
                .await
                .map_err(|error| IpcError::internal(format!("规则清单读取失败：{error}")))?
                .into_iter()
                .find(|rule| rule.id == rule_id)
                .ok_or_else(|| IpcError::rule_not_found(&rule_id))?;
            let outcome = write
                .execute(StoreCommand::DeletePermissionRule {
                    id: rule_id.clone(),
                })
                .await
                .map_err(|error| IpcError::internal(format!("规则删除失败：{error}")))?;
            ensure_rule_applied(outcome)?;
            insert_rule_audit(
                &write,
                "rule.deleted",
                &rule_id,
                "deleted",
                json!({ "name": existing.name }),
            )
            .await?;
            service
                .restore_rules()
                .await
                .map_err(map_permission_error)?;
            Ok(json!({ "rule_id": rule_id, "deleted": true }))
        })
    }

    /// M6-01 DoD4：`rule_toggle`——启用/停用规则（`rule_id` 不存在 → `rule_not_found`）。
    fn rule_toggle(&self, request: &RuleToggleRequest) -> Result<Value, IpcError> {
        let reads = self.reads_required()?.clone();
        let write = self.write_required()?.clone();
        let service = self.permissions_required()?.clone();
        let rule_id = request.rule_id.clone();
        let enabled = request.enabled;
        self.call(async move {
            let existing = reads
                .permission_rules()
                .await
                .map_err(|error| IpcError::internal(format!("规则清单读取失败：{error}")))?
                .into_iter()
                .find(|rule| rule.id == rule_id)
                .ok_or_else(|| IpcError::rule_not_found(&rule_id))?;
            let now = now_ms();
            let outcome = write
                .execute(StoreCommand::SetPermissionRuleEnabled {
                    id: rule_id.clone(),
                    enabled,
                    updated_at: now,
                })
                .await
                .map_err(|error| IpcError::internal(format!("规则落库失败：{error}")))?;
            ensure_rule_applied(outcome)?;
            insert_rule_audit(
                &write,
                "rule.toggled",
                &rule_id,
                "toggled",
                json!({ "enabled": enabled, "name": existing.name }),
            )
            .await?;
            service
                .restore_rules()
                .await
                .map_err(map_permission_error)?;
            Ok(json!({ "rule_id": rule_id, "enabled": enabled }))
        })
    }

    // ===== 装饰器透传（M3-04 修正）：外层未覆写的方法必须显式委派给内层，
    // 否则会命中 trait 默认 `not_implemented`，令内层已实现命令在生产链路上不可达
    // （设置、运行时控制、工作区、诊断导出、备份族）。=====

    fn settings_get(
        &self,
        request: &crate::ipc::dto::SettingsGetRequest,
    ) -> Result<Value, IpcError> {
        self.inner.settings_get(request)
    }

    fn settings_set(
        &self,
        request: &crate::ipc::dto::SettingsSetRequest,
    ) -> Result<Value, IpcError> {
        self.inner.settings_set(request)
    }

    fn runtime_auth_login(&self, request: &RuntimeAuthLoginRequest) -> Result<Value, IpcError> {
        self.runtime_command(
            request.runtime_id.clone(),
            request.workspace_id.clone(),
            request.server_id.clone(),
            RuntimeAction::AuthLogin,
        )
    }

    fn runtime_models_fetch(&self, request: &RuntimeModelsFetchRequest) -> Result<Value, IpcError> {
        self.runtime_command(
            request.runtime_id.clone(),
            request.workspace_id.clone(),
            request.server_id.clone(),
            RuntimeAction::Models,
        )
    }

    fn runtime_retry(
        &self,
        request: &crate::ipc::dto::RuntimeRetryRequest,
    ) -> Result<Value, IpcError> {
        self.inner.runtime_retry(request)
    }

    fn runtime_enable(
        &self,
        request: &crate::ipc::dto::RuntimeEnableRequest,
    ) -> Result<Value, IpcError> {
        self.inner.runtime_enable(request)
    }

    fn runtime_disable(
        &self,
        request: &crate::ipc::dto::RuntimeDisableRequest,
    ) -> Result<Value, IpcError> {
        self.inner.runtime_disable(request)
    }

    fn export_diagnostics(
        &self,
        request: &crate::ipc::dto::ExportDiagnosticsRequest,
        canonical_target_dir: &std::path::Path,
    ) -> Result<Value, IpcError> {
        self.inner.export_diagnostics(request, canonical_target_dir)
    }

    fn backup_create(
        &self,
        request: &crate::ipc::dto::BackupCreateRequest,
        canonical_target_dir: Option<&std::path::Path>,
    ) -> Result<Value, IpcError> {
        self.inner.backup_create(request, canonical_target_dir)
    }

    fn backup_list(&self) -> Result<Value, IpcError> {
        self.inner.backup_list()
    }

    fn backup_restore(
        &self,
        request: &crate::ipc::dto::BackupRestoreRequest,
        canonical_external_path: Option<&std::path::Path>,
    ) -> Result<Value, IpcError> {
        self.inner.backup_restore(request, canonical_external_path)
    }

    fn session_export(
        &self,
        request: &crate::ipc::dto::SessionExportRequest,
        canonical_target_dir: Option<&std::path::Path>,
    ) -> Result<Value, IpcError> {
        self.inner.session_export(request, canonical_target_dir)
    }

    fn archive_export(
        &self,
        request: &crate::ipc::dto::ArchiveExportRequest,
        canonical_target_dir: Option<&std::path::Path>,
    ) -> Result<Value, IpcError> {
        self.inner.archive_export(request, canonical_target_dir)
    }

    /// M9-12：M6-03 审计命令由 `ArchiveControlBackend` 实现在内层，`SessionBackend`
    /// 作为外层装饰器必须显式委派，否则生产链路命中 trait 默认 `not_implemented`
    /// （M9-12 E2E 发现；`audit_query`/`audit_export` 不经过会话状态机）。
    fn audit_query(&self, request: &crate::ipc::dto::AuditQueryRequest) -> Result<Value, IpcError> {
        self.inner.audit_query(request)
    }

    fn audit_export(
        &self,
        request: &crate::ipc::dto::AuditExportRequest,
        canonical_target_dir: Option<&std::path::Path>,
    ) -> Result<Value, IpcError> {
        self.inner.audit_export(request, canonical_target_dir)
    }

    fn extensions_snapshot(
        &self,
        request: &crate::ipc::dto::ExtensionsSnapshotRequest,
    ) -> Result<Value, IpcError> {
        self.extensions_required()?.extensions_snapshot(request)
    }

    fn plugin_install(&self, request: &crate::ipc::dto::PluginInstallRequest) -> Result<Value, IpcError> {
        self.extensions_required()?.plugin_install(request)
    }

    fn plugin_trust(&self, request: &crate::ipc::dto::PluginTrustRequest) -> Result<Value, IpcError> {
        self.extensions_required()?.plugin_trust(request)
    }

    fn plugin_untrust(&self, request: &crate::ipc::dto::PluginUntrustRequest) -> Result<Value, IpcError> {
        self.extensions_required()?.plugin_untrust(request)
    }

    fn plugin_enable(&self, request: &crate::ipc::dto::PluginEnableRequest) -> Result<Value, IpcError> {
        self.extensions_required()?.plugin_enable(request)
    }

    fn plugin_disable(&self, request: &crate::ipc::dto::PluginDisableRequest) -> Result<Value, IpcError> {
        self.extensions_required()?.plugin_disable(request)
    }

    fn plugin_update_prepare(
        &self,
        request: &crate::ipc::dto::PluginUpdatePrepareRequest,
    ) -> Result<Value, IpcError> {
        self.extensions_required()?.plugin_update_prepare(request)
    }

    fn plugin_update_commit(
        &self,
        request: &crate::ipc::dto::PluginUpdateCommitRequest,
    ) -> Result<Value, IpcError> {
        self.extensions_required()?.plugin_update_commit(request)
    }

    fn plugin_update_discard(
        &self,
        request: &crate::ipc::dto::PluginUpdateDiscardRequest,
    ) -> Result<Value, IpcError> {
        self.extensions_required()?.plugin_update_discard(request)
    }

    fn plugin_remove(&self, request: &crate::ipc::dto::PluginRemoveRequest) -> Result<Value, IpcError> {
        self.extensions_required()?.plugin_remove(request)
    }

    fn skill_import(&self, request: &crate::ipc::dto::SkillImportRequest) -> Result<Value, IpcError> {
        self.extensions_required()?.skill_import(request)
    }

    fn skill_trust(&self, request: &crate::ipc::dto::SkillTrustRequest) -> Result<Value, IpcError> {
        self.extensions_required()?.skill_trust(request)
    }

    fn skill_untrust(&self, request: &crate::ipc::dto::SkillUntrustRequest) -> Result<Value, IpcError> {
        self.extensions_required()?.skill_untrust(request)
    }

    fn skill_update(&self, request: &crate::ipc::dto::SkillUpdateRequest) -> Result<Value, IpcError> {
        self.extensions_required()?.skill_update(request)
    }

    fn skill_enable(&self, request: &crate::ipc::dto::SkillEnableRequest) -> Result<Value, IpcError> {
        self.extensions_required()?.skill_enable(request)
    }

    fn skill_disable(&self, request: &crate::ipc::dto::SkillDisableRequest) -> Result<Value, IpcError> {
        self.extensions_required()?.skill_disable(request)
    }

    fn skill_remove(&self, request: &crate::ipc::dto::SkillRemoveRequest) -> Result<Value, IpcError> {
        self.extensions_required()?.skill_remove(request)
    }

    fn mcp_add(&self, request: &crate::ipc::dto::McpAddRequest) -> Result<Value, IpcError> {
        self.extensions_required()?.mcp_add(request)
    }

    fn mcp_trust(&self, request: &crate::ipc::dto::McpTrustRequest) -> Result<Value, IpcError> {
        self.extensions_required()?.mcp_trust(request)
    }

    fn mcp_untrust(&self, request: &crate::ipc::dto::McpUntrustRequest) -> Result<Value, IpcError> {
        self.extensions_required()?.mcp_untrust(request)
    }

    fn mcp_update(&self, request: &crate::ipc::dto::McpUpdateRequest) -> Result<Value, IpcError> {
        self.extensions_required()?.mcp_update(request)
    }

    fn mcp_test(&self, request: &crate::ipc::dto::McpTestRequest) -> Result<Value, IpcError> {
        self.extensions_required()?.mcp_test(request)
    }

    fn mcp_tools(&self, request: &crate::ipc::dto::McpToolsRequest) -> Result<Value, IpcError> {
        self.extensions_required()?.mcp_tools(request)
    }

    fn mcp_enable(&self, request: &crate::ipc::dto::McpEnableRequest) -> Result<Value, IpcError> {
        self.extensions_required()?.mcp_enable(request)
    }

    fn mcp_disable(&self, request: &crate::ipc::dto::McpDisableRequest) -> Result<Value, IpcError> {
        self.extensions_required()?.mcp_disable(request)
    }

    fn mcp_remove(&self, request: &crate::ipc::dto::McpRemoveRequest) -> Result<Value, IpcError> {
        self.extensions_required()?.mcp_remove(request)
    }

    fn catalog_refresh(&self, request: &crate::ipc::dto::CatalogRefreshRequest) -> Result<Value, IpcError> {
        self.extensions_required()?.catalog_refresh(request)
    }
}

fn parse_session_id(value: &str) -> Result<SessionId, IpcError> {
    SessionId::new(value).map_err(|error| IpcError::internal(format!("session_id 非法：{error}")))
}

/// 工作区绑定互斥锁（中毒恢复语义与其他模块一致：不因单次 panic 永久拒绝绑定）。
fn lock_workspace(
    slot: &Arc<Mutex<Option<WorkspaceBinding>>>,
) -> std::sync::MutexGuard<'_, Option<WorkspaceBinding>> {
    match slot.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    }
}

/// 核心会话状态 → DTO（`SessionSummary` 响应字段；取值一一对应）。
fn session_status_to_dto(status: SessionStatus) -> crate::ipc::dto::SessionStatus {
    match status {
        SessionStatus::Creating => crate::ipc::dto::SessionStatus::Creating,
        SessionStatus::Idle => crate::ipc::dto::SessionStatus::Idle,
        SessionStatus::Running => crate::ipc::dto::SessionStatus::Running,
        SessionStatus::Paused => crate::ipc::dto::SessionStatus::Paused,
        SessionStatus::WaitingPermission => crate::ipc::dto::SessionStatus::WaitingPermission,
        SessionStatus::Completed => crate::ipc::dto::SessionStatus::Completed,
        SessionStatus::Failed => crate::ipc::dto::SessionStatus::Failed,
        SessionStatus::Cancelled => crate::ipc::dto::SessionStatus::Cancelled,
    }
}

/// `rule_update` 补丁字段（`None` = 不变；字段级校验在 DTO 层先行完成）。
#[derive(Debug, Clone, Default)]
struct RuleUpdatePatch {
    name: Option<String>,
    resource: Option<String>,
    action: Option<String>,
    target_kind: Option<String>,
    target: Option<String>,
    decision: Option<String>,
    priority: Option<i64>,
}

/// 新 ULID（规则 id / 审计 id；与核心 `ulid` 生成器同源，26 位 Crockford Base32）。
fn new_rule_id() -> String {
    ulid::Ulid::new().to_string()
}

fn new_audit_id() -> String {
    ulid::Ulid::new().to_string()
}

/// 规则 `resource × action` 匹配校验（ADR-019 附录 A-1：`fs.read→read` 等）。
fn ensure_rule_resource_action(resource: PermissionResource, action: &str) -> Result<(), IpcError> {
    if resource.rule_action() != action {
        return Err(IpcError::invalid_value(format!(
            "resource={} 要求 action={}，收到 {action}（ADR-019 兼容矩阵）",
            resource.as_str(),
            resource.rule_action()
        )));
    }
    Ok(())
}

/// 规则写命令必须影响 1 行（0 行 = 不变量破坏）。
fn ensure_rule_applied(outcome: StoreOutcome) -> Result<(), IpcError> {
    if let StoreOutcome::Applied { affected } = outcome {
        if affected == 0 {
            return Err(IpcError::internal("规则写入未影响任何行（不变量破坏）"));
        }
    }
    Ok(())
}

/// 规则条目响应形状（`rules_list` / `rule_*` 回执；字段与 `permission_rules` 表一致）。
fn rule_record_json(record: &PermissionRuleRecord) -> Value {
    json!({
        "id": record.id,
        "name": record.name,
        "resource": record.resource,
        "action": record.action,
        "target_kind": record.target_kind,
        "target": record.target,
        "decision": record.decision,
        "priority": record.priority,
        "enabled": record.enabled,
        "created_at": record.created_at,
        "updated_at": record.updated_at,
    })
}

/// 规则变更审计（M6-01/ADR-019 附录 A-3：`rule.created/updated/deleted/toggled`）。
async fn insert_rule_audit(
    write: &WriteQueue,
    action: &str,
    rule_id: &str,
    result: &str,
    detail: Value,
) -> Result<(), IpcError> {
    write
        .execute(StoreCommand::InsertAudit {
            record: AuditLogRecord {
                id: new_audit_id(),
                session_id: None,
                runtime_id: None,
                actor: "user".to_owned(),
                action: action.to_owned(),
                resource: Some(format!("rule:{rule_id}")),
                detail: Some(detail.to_string()),
                result: Some(result.to_owned()),
                ts: now_ms(),
            },
        })
        .await
        .map_err(|error| IpcError::internal(format!("审计落库失败：{error}")))?;
    Ok(())
}

/// 规则校验错误 → 结构化 IPC 错误（ADR-019 附录 A-1：非法组合 → `invalid_enum`）。
fn map_rule_error(error: RuleError) -> IpcError {
    match error {
        RuleError::TargetKindMismatch { .. } => {
            IpcError::invalid_enum("target_kind", error.message())
        }
        RuleError::ResourceActionMismatch { .. } | RuleError::InvalidTargetForm { .. } => {
            IpcError::invalid_value(error.message())
        }
    }
}

/// 会话不存在（引用命令面：`artifacts_list` / `artifact_add`）。
fn session_not_found(session_id: &SessionId) -> IpcError {
    IpcError::invalid_value(format!(
        "session_id 不存在（{}）；引用操作仅对既有会话可用",
        session_id.as_str()
    ))
}

/// 会话不存在（M7-08 `session_workspace_assign`；`session_not_found` 稳定业务码前缀，
/// 口径同 ADR-018 附录 A-7：不入错误码枚举、UI 按 message 展示）。
fn assign_session_not_found(session_id: &SessionId) -> IpcError {
    IpcError::invalid_value(format!(
        "session_not_found：会话不存在（{}）；无法改派工作区",
        session_id.as_str()
    ))
}

// ===== M7-08：工作区/权限基准辅助 =====

/// 会话当前是否「在途」（ADR-026 §2.1-1 改派前置）：非空闲会话状态或存在在途 run。
///
/// 口径：`creating` / `running` / `waiting_permission` 或 `queued`/`running` run →
/// `session_busy`；`paused` 无在途 run（受控中断已收口）不阻断——与 ADR 文本
/// 「在途 run（`running`/`queued`）或 `waiting_permission`」一致。
fn is_session_busy(status: SessionStatus, active_run: bool) -> bool {
    active_run
        || matches!(
            status,
            SessionStatus::Creating | SessionStatus::Running | SessionStatus::WaitingPermission
        )
}

/// 工作区响应条目（`workspaces_list` / `workspace_create` / `workspace_update`）。
fn workspace_json(workspace: &Workspace, count: aether_store::WorkspaceSessionCount) -> Value {
    let ssh = workspace.ssh.as_ref();
    json!({
        "workspace_id": workspace.id.as_str(),
        "name": workspace.name,
        "root_path": workspace.root_path,
        // ADR-026 §2.1-4：P1 不启用（恒空数组；字段保留待 P4 记忆检索时重议）。
        "memory_files": workspace.memory_files,
        // ADR-045：传输维度（本地工作区新增字段为默认值/null）。
        "transport": workspace.transport.as_str(),
        "ssh_host": ssh.map(|value| value.host.as_str()),
        "ssh_port": ssh.map(|value| value.port),
        "ssh_username": ssh.map(|value| value.username.as_str()),
        "remote_os": ssh.and_then(|value| value.remote_os.as_deref()),
        "remote_arch": ssh.and_then(|value| value.remote_arch.as_deref()),
        "remote_runtime_version": ssh.and_then(|value| value.runtime_version.as_deref()),
        "ssh_last_status": ssh.and_then(|value| value.last_status.as_deref()),
        "ssh_host_key_fingerprint": ssh.and_then(|value| value.host_key_fingerprint.as_deref()),
        "active_sessions": count.active,
        "total_sessions": count.total,
        "is_git": workspace_is_git(workspace),
        "created_at": workspace.created_at,
        "updated_at": workspace.updated_at,
    })
}

/// 设计 v1.1：本地工作区是否是 Git 项目（供桌面端并行模式与测试运行提示使用）。
/// SSH 或目录不存在时返回 `None`，由调用方按未知处理，不猜测项目类型。
fn workspace_is_git(workspace: &Workspace) -> Option<bool> {
    if workspace.transport.as_str() != "local" {
        return None;
    }
    let root = std::path::Path::new(&workspace.root_path);
    if !root.is_dir() {
        return None;
    }
    Some(root.join(".git").exists())
}

/// 工作区管理审计（`workspace.created` / `workspace.updated` / `workspace.deleted`；
/// actor=`user`，ADR-026 附录 A-3）。
async fn insert_workspace_audit(
    write: &WriteQueue,
    action: &str,
    detail: Value,
    ts: i64,
) -> Result<(), IpcError> {
    write
        .execute(StoreCommand::InsertAudit {
            record: AuditLogRecord {
                id: new_audit_id(),
                session_id: None,
                runtime_id: None,
                actor: "user".to_owned(),
                action: action.to_owned(),
                resource: Some("workspace".to_owned()),
                detail: Some(detail.to_string()),
                result: Some("updated".to_owned()),
                ts,
            },
        })
        .await
        .map_err(|error| IpcError::internal(format!("工作区审计落库失败：{error}")))?;
    Ok(())
}

/// 改派响应（ADR-026 §2.1-1；UI 提示「权限基准不变，如需变更请新建会话」）。
fn assign_response(
    session_id: &SessionId,
    workspace_id: &WorkspaceId,
    previous: Option<&WorkspaceId>,
    baseline_root: Option<&Path>,
    changed: bool,
) -> Value {
    json!({
        "session_id": session_id.as_str(),
        "workspace_id": workspace_id.as_str(),
        "previous_workspace_id": previous.map(WorkspaceId::as_str),
        "changed": changed,
        // R15：改派不重算权限基准（防改派放大权限）。
        "baseline_unchanged": true,
        "baseline_root": baseline_root.map(|path| path.to_string_lossy().to_string()),
        "memory_injection_switched": changed,
        "notice": "权限基准不变，如需变更请新建会话",
    })
}

/// 会话创建时固定权限基准（M7-08/R15）：进程内登记 + 持久化快照。
///
/// 持久化失败不阻断会话创建（进程内基准已生效；重启后该会话按「未登记」沿用缺省
/// 基准——保守方向：不放大权限），仅告警。
async fn persist_session_baseline(
    write: Option<&WriteQueue>,
    permissions: Option<&PermissionService>,
    session: &aether_core::Session,
    baseline: Option<&Path>,
) {
    if let Some(service) = permissions {
        service.set_session_baseline(&session.id, baseline);
    }
    let Some(write) = write else {
        return;
    };
    let config = config_with_session_baseline(&session.config, baseline);
    if config == session.config {
        return;
    }
    if let Err(error) = write
        .execute(StoreCommand::UpdateSessionConfig {
            session_id: session.id.clone(),
            config,
            updated_at: now_ms(),
        })
        .await
    {
        tracing::warn!(
            session_id = %session.id,
            error = %error,
            "权限基准快照落库失败（进程内基准仍生效；重启后按未登记兼容）"
        );
    }
}

/// 替换 `system_prompt` 中的工作区记忆块（记忆注入源切换；D14/ADR-026 §2.1-1）。
///
/// 结构：`[预设块]\n\n[工作区约定记忆块]`（M7-09/ADR-026 合成顺序）。
/// 改派只替换记忆块，**既有预设块原样保留**（预设内容不随改派重算，禁止静默覆盖）；
/// 记忆块按 [`MEMORY_INJECTION_HEADER`] 定位（`rfind`：记忆块恒在末尾），
/// `memory=None` 时仅保留预设块。
fn replace_workspace_memory_block(
    existing: Option<&str>,
    memory: Option<String>,
) -> Option<String> {
    let marker = format!("{MEMORY_INJECTION_HEADER}\n来源：");
    let preset_block = existing
        .map(|text| match text.rfind(&marker) {
            Some(index) => text[..index].trim_end(),
            None => text.trim_end(),
        })
        .filter(|text| !text.is_empty())
        .map(str::to_owned);
    match (preset_block, memory) {
        (Some(preset), Some(memory)) => Some(format!("{preset}\n\n{memory}")),
        (Some(preset), None) => Some(preset),
        (None, Some(memory)) => Some(memory),
        (None, None) => None,
    }
}

/// 引用条目响应形状（ADR-010 附录 B.1：`{ id, path, kind, size_bytes, created_at }`）。
fn artifact_json(artifact: &ArtifactRecord) -> Value {
    json!({
        "id": artifact.id,
        "path": artifact.path,
        "kind": artifact.kind,
        "size_bytes": artifact.size_bytes,
        "created_at": artifact.created_at,
    })
}

/// 附件摘要（ADR-035 Q10 A：**不返回 `storage_path`**；renderer 用 `sha256` 构造
/// `aether-attachment://thumb/<sha256>`）。
fn attachment_summary_json(attachment: &AttachmentRecord) -> Value {
    json!({
        "attachment_id": attachment.id,
        "sha256": attachment.sha256,
        "mime": attachment.mime,
        "size_bytes": attachment.size_bytes,
        "width": attachment.width,
        "height": attachment.height,
        "created_at": attachment.created_at,
    })
}

/// 模型视觉能力判定（ADR-035 D-035-4 / 附录 C）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum VisionState {
    Allowed,
    Blocked,
    Unknown,
}

/// `provider_models.capabilities` → 视觉能力三态。
///
/// - 含 `vision` → 允许；
/// - 含 `vision=false` / `vision:false` → 明确拒绝；
/// - 其余（空/未知）→ 警告继续。
pub(crate) fn vision_state(capabilities: &[String]) -> VisionState {
    if capabilities
        .iter()
        .any(|item| matches!(item.as_str(), "vision=false" | "vision:false"))
    {
        return VisionState::Blocked;
    }
    if capabilities
        .iter()
        .any(|item| item == aether_core::VISION_CAPABILITY)
    {
        return VisionState::Allowed;
    }
    VisionState::Unknown
}

/// DTO 会话状态 → 核心状态（取值一一对应；DTO 校验已限定枚举）。
fn map_session_status(status: crate::ipc::dto::SessionStatus) -> SessionStatus {
    match status {
        crate::ipc::dto::SessionStatus::Creating => SessionStatus::Creating,
        crate::ipc::dto::SessionStatus::Idle => SessionStatus::Idle,
        crate::ipc::dto::SessionStatus::Running => SessionStatus::Running,
        crate::ipc::dto::SessionStatus::Paused => SessionStatus::Paused,
        crate::ipc::dto::SessionStatus::WaitingPermission => SessionStatus::WaitingPermission,
        crate::ipc::dto::SessionStatus::Completed => SessionStatus::Completed,
        crate::ipc::dto::SessionStatus::Failed => SessionStatus::Failed,
        crate::ipc::dto::SessionStatus::Cancelled => SessionStatus::Cancelled,
    }
}

/// `pause_resume` 能力门（M7-03/ADR-017 附录 A-5：Ready/Degraded 可判；
/// Connecting/Disconnected/未注册/无连接视为未声明 → `pause_unsupported`，
/// 不做任何状态转移）。命令层实时复核（pause 与 resume 共用）。
async fn ensure_pause_supported(
    supervisor: &Supervisor,
    runtime_id: &RuntimeId,
) -> Result<(), IpcError> {
    let Some(runtime) = supervisor.get(runtime_id.as_str()) else {
        return Err(IpcError::pause_unsupported(
            runtime_id.as_str(),
            "运行时未注册",
        ));
    };
    let (reason, supported) = match runtime.connection().await {
        Some(connection) => match connection.state() {
            ConnectionState::Ready(hello) | ConnectionState::Degraded { hello, .. } => (
                "未声明 pause_resume 能力",
                hello
                    .runtime
                    .capabilities
                    .iter()
                    .any(|capability| capability == PAUSE_RESUME_CAPABILITY),
            ),
            ConnectionState::Connecting => ("连接未就绪（Connecting）", false),
            ConnectionState::Disconnected(_) => ("连接未就绪（Disconnected）", false),
        },
        None => ("连接未就绪（无活动连接）", false),
    };
    if supported {
        Ok(())
    } else {
        Err(IpcError::pause_unsupported(runtime_id.as_str(), reason))
    }
}

/// ADR-028 v0.9：校验会话级供应商（三官方运行时 `provider_id` + `model` 语义必填）。
///
/// 校验：provider 存在/启用、模型必填且属于该 provider 并启用、运行时协议端点可解析、
/// provider → protocol 兼容、broker 可用且 `api_key_ref` 可读（预检读取后立即丢弃）。
/// 任一失败 → 创建前拒绝，无部分会话；不自动选择默认 provider。
async fn resolve_session_provider(
    reads: Option<&ReadPool>,
    runtime_id: &str,
    requested: Option<&str>,
    model: Option<&str>,
    supports_multi_provider: bool,
    broker: Option<&crate::provider_env::ProviderEnvHook>,
) -> Result<Option<String>, IpcError> {
    if !supports_multi_provider {
        return if requested.is_some() {
            Err(IpcError::invalid_value(format!(
                "运行时 {runtime_id} 暂不支持会话级多供应商（缺少 multi_provider 能力）"
            )))
        } else {
            Ok(None)
        };
    }
    let Some(provider_id) = requested.filter(|value| !value.is_empty()) else {
        return Err(IpcError::invalid_value("请选择供应商"));
    };
    let Some(model) = model.filter(|value| !value.is_empty()) else {
        return Err(IpcError::invalid_value("请选择模型"));
    };
    let Some(reads) = reads else {
        return Err(IpcError::core_not_ready(
            "存储未就绪：无法校验 provider_id/model",
        ));
    };
    let provider = reads
        .provider(provider_id)
        .await
        .map_err(|error| IpcError::internal(format!("读取供应商失败：{error}")))?
        .ok_or_else(|| IpcError::invalid_value(format!("供应商不存在：{provider_id}")))?;
    if !provider.enabled {
        return Err(IpcError::invalid_value(format!(
            "供应商已停用：{provider_id}"
        )));
    }
    let models = reads
        .provider_models()
        .await
        .map_err(|error| IpcError::internal(format!("读取供应商模型失败：{error}")))?;
    let owned = models
        .iter()
        .any(|entry| entry.provider_id == provider_id && entry.model_id == model && entry.enabled);
    if !owned {
        return Err(IpcError::invalid_value(format!(
            "模型 {model} 不属于供应商 {provider_id} 或未启用"
        )));
    }
    let protocol = crate::provider_env::runtime_protocol(runtime_id).ok_or_else(|| {
        IpcError::invalid_value(format!("运行时 {runtime_id} 没有可用的供应商协议"))
    })?;
    crate::provider_env::resolve_protocol_base_url(&provider, protocol).map_err(|error| {
        IpcError::invalid_value(format!(
            "供应商 {provider_id} 未配置运行时 {runtime_id} 所需协议端点：{error}"
        ))
    })?;
    let Some(broker) = broker else {
        return Err(IpcError::core_not_ready(
            "凭据 broker 未接线：multi_provider 会话创建失败（不回退单供应商 env）",
        ));
    };
    broker
        .preflight_credential(provider_id, protocol)
        .await
        .map_err(|error| {
            if error.contains("broker") || error.contains("未接线") {
                IpcError::core_not_ready(error)
            } else {
                IpcError::invalid_value(error)
            }
        })?;
    Ok(Some(provider_id.to_owned()))
}

/// 旧会话补选计划（ADR-028 v0.9 21 行真相表）。
#[derive(Debug, Clone, PartialEq, Eq)]
enum SelectionPlan {
    /// 补选 provider（`model` = 一次性覆盖；`None` = 沿用会话现有有效 model）。
    Provider {
        provider_id: String,
        model: Option<String>,
    },
    /// 仅一次性补选 model（provider 不变）。
    Model { model: String },
}

/// 会话当前选择的 provider id（`sessions.config.aether.provider_id`）。
pub(crate) fn session_provider_id(session: &aether_core::Session) -> Option<&str> {
    session
        .config
        .get("aether")
        .and_then(|value| value.get("provider_id"))
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
}

/// 补选并发错误文案（ADR-028 v0.9：不复用等待队列满文案；业务码保留 `session_busy`）。
pub const SESSION_SELECTION_BUSY_MESSAGE: &str =
    "当前任务仍在运行，暂不能补选供应商/模型，请等当前任务结束后重试。（session_busy）";

fn selection_busy_error() -> IpcError {
    IpcError::invalid_value(SESSION_SELECTION_BUSY_MESSAGE)
        .with_business_code(BusinessCode::SessionBusy)
}

fn readonly_selection_error() -> IpcError {
    IpcError::invalid_value(
        "供应商已停用/删除：当前会话只读（可查看历史、可中断在途任务），禁止发送/重试/恢复及补选",
    )
}

/// 21 行真相表（ADR-028 v0.9 §2.1-4；未列组合默认拒绝）。
///
/// 返回 `Ok(None)` = 正常发送；`Ok(Some(plan))` = 补选后发送；`Err` = 拒绝。
fn plan_session_selection(
    session: &aether_core::Session,
    providers: &[aether_store::ProviderRecord],
    models: &[aether_store::ProviderModelRecord],
    request_provider: Option<&str>,
    request_model: Option<&str>,
) -> Result<Option<SelectionPlan>, IpcError> {
    let request_provider = request_provider.filter(|value| !value.is_empty());
    let request_model = request_model.filter(|value| !value.is_empty());
    let session_model = session.model.as_deref().filter(|value| !value.is_empty());
    let session_provider = session_provider_id(session);
    let model_active_for = |provider_id: &str, model: &str| {
        models.iter().any(|entry| {
            entry.provider_id == provider_id && entry.model_id == model && entry.enabled
        })
    };
    let provider_active = |provider_id: &str| {
        providers
            .iter()
            .any(|provider| provider.id == provider_id && provider.enabled)
    };
    let model_anywhere = |model: &str| {
        providers
            .iter()
            .any(|provider| provider.enabled && model_active_for(&provider.id, model))
    };
    let session_model_state = match session_provider {
        Some(provider_id) if !provider_active(provider_id) => "invalid",
        Some(provider_id) => match session_model {
            None => "missing",
            Some(model) if model_active_for(provider_id, model) => "active",
            Some(_) => "invalid",
        },
        None => match session_model {
            None => "missing",
            Some(model) if model_anywhere(model) => "active",
            Some(_) => "invalid",
        },
    };
    match session_provider {
        Some(provider_id) => {
            // 第 21 行：provider 失效 → 只读；**优先于并发检查**返回 invalid_value。
            if !provider_active(provider_id) {
                return Err(readonly_selection_error());
            }
            match (request_provider, request_model) {
                // 第 13/17/20 行：provider 已选，禁止切换（即使 model 任意）。
                (Some(_), _) => Err(IpcError::invalid_value(
                    "会话已选择供应商，禁止运行期切换供应商（provider 已选且 model 有效）",
                )),
                // 第 14 行：model 有效时禁止运行期修改。
                (None, Some(_)) if session_model_state == "active" => Err(IpcError::invalid_value(
                    "会话模型有效，禁止运行期修改模型（禁止运行期切换）",
                )),
                // 第 15/18 行：model 空/失效/不属于 → 一次性补选。
                (None, Some(model)) => Ok(Some(SelectionPlan::Model {
                    model: model.to_owned(),
                })),
                // 第 16/19 行：需要补选 model 但未提供。
                (None, None) if session_model_state != "active" => {
                    Err(IpcError::invalid_value("请选择模型（模型缺失或已失效）"))
                }
                // 第 12 行：正常发送。
                (None, None) => Ok(None),
            }
        }
        None => {
            // 第 4/8/11 行：无 provider 且未携带 provider → 拒绝（含“旧会话正常 send”）。
            let Some(provider_id) = request_provider else {
                return Err(IpcError::invalid_value("请选择供应商"));
            };
            match (request_model, session_model_state) {
                // 第 1/6/9 行：补选 provider（+ model 覆盖/沿用/修复失效）。
                (Some(model), _) => Ok(Some(SelectionPlan::Provider {
                    provider_id: provider_id.to_owned(),
                    model: Some(model.to_owned()),
                })),
                // 第 2/10 行：补选 provider 但 model 缺失/失效 → 拒绝。
                (None, "active") => Ok(Some(SelectionPlan::Provider {
                    provider_id: provider_id.to_owned(),
                    model: None,
                })),
                (None, _) => Err(IpcError::invalid_value("请选择模型")),
            }
        }
    }
}

/// 补选目标校验（provider 有效、model 属于该 provider 并启用）。
fn validate_selection_target(
    provider_id: &str,
    model: &str,
    providers: &[aether_store::ProviderRecord],
    models: &[aether_store::ProviderModelRecord],
) -> Result<(), IpcError> {
    if !providers
        .iter()
        .any(|provider| provider.id == provider_id && provider.enabled)
    {
        return Err(IpcError::invalid_value(format!(
            "供应商不存在或已停用：{provider_id}"
        )));
    }
    if !models
        .iter()
        .any(|entry| entry.provider_id == provider_id && entry.model_id == model && entry.enabled)
    {
        return Err(IpcError::invalid_value(format!(
            "模型 {model} 不属于供应商 {provider_id} 或未启用"
        )));
    }
    Ok(())
}

/// 旧会话/只读判定：官方运行时 provider 失效 → 拒绝；model 空/失效 → 拒绝补选前操作。
async fn ensure_session_writable(
    reads: &ReadPool,
    session: &aether_core::Session,
) -> Result<(), IpcError> {
    if !aether_core::supports_multi_provider(session.runtime_id.as_str()) {
        return Ok(());
    }
    let providers = reads
        .providers()
        .await
        .map_err(|error| IpcError::internal(format!("供应商读取失败：{error}")))?;
    let models = reads
        .provider_models()
        .await
        .map_err(|error| IpcError::internal(format!("供应商模型读取失败：{error}")))?;
    let Some(provider_id) = session_provider_id(session) else {
        return Err(IpcError::invalid_value("请选择供应商"));
    };
    if !providers
        .iter()
        .any(|provider| provider.id == provider_id && provider.enabled)
    {
        return Err(readonly_selection_error());
    }
    let Some(model) = session.model.as_deref().filter(|value| !value.is_empty()) else {
        return Err(IpcError::invalid_value("请选择模型（模型缺失或已失效）"));
    };
    if !models
        .iter()
        .any(|entry| entry.provider_id == provider_id && entry.model_id == model && entry.enabled)
    {
        return Err(IpcError::invalid_value("请选择模型（模型缺失或已失效）"));
    }
    Ok(())
}

/// 恢复前的运行时可用性复核（M7-03/ADR-017 §2.1-4①：`enabled=0` 或
/// `disabled` → 拒绝并保持 `paused`；注册表缺失同样拒绝）。
async fn ensure_runtime_available(
    reads: &ReadPool,
    supervisor: &Supervisor,
    runtime_id: &RuntimeId,
) -> Result<(), IpcError> {
    let Some(runtime) = supervisor.get(runtime_id.as_str()) else {
        return Err(IpcError::invalid_value(format!(
            "运行时 {} 未注册，无法恢复（保持 paused）；请先修复运行时注册",
            runtime_id.as_str()
        )));
    };
    let enabled = reads
        .runtime_preferences()
        .await
        .map_err(|error| IpcError::internal(format!("运行时启停偏好读取失败：{error}")))?
        .get(runtime_id.as_str())
        .copied()
        .unwrap_or(runtime.manifest().enabled);
    if !enabled {
        return Err(IpcError::invalid_value(format!(
            "运行时 {} 已被用户禁用（enabled=0），无法恢复（保持 paused）；请先启用",
            runtime_id.as_str()
        )));
    }
    let (status, reason) = runtime.summary_snapshot();
    if status == RuntimeStatus::Disabled {
        let detail = reason.map(|reason| reason.as_str()).unwrap_or("disabled");
        return Err(IpcError::invalid_value(format!(
            "运行时 {} 已禁用（{detail}），无法恢复（保持 paused）；请先修复并重新启用",
            runtime_id.as_str()
        )));
    }
    Ok(())
}

/// 生命周期错误 → IPC 结构化错误（状态冲突用 `invalid_value`；内部错误用 `internal`）。
///
/// `session_busy` / `storage_backpressure` / `persist_degraded` 的专用 IPC 错误码
/// 未在本任务登记（避免超出 M3-02 范围新增错误码面）；消息保留稳定业务码，
/// 供 UI 展示与后续 M3-06 降级 UX 消费。
/// M7-03/ADR-017：`SessionPaused`（`session_paused`）与 `PauseState` 同样以
/// `invalid_value` + 稳定业务码/当前状态呈现（ADR-018 附录 A-7 业务码口径；
/// `pause_unsupported` 为 ADR-006 附录 B 登记码，由能力门路径专门返回）。
pub fn map_lifecycle_error(error: LifecycleError) -> IpcError {
    match error {
        LifecycleError::Internal { .. } => IpcError::internal(error.to_string()),
        LifecycleError::Storage { .. } | LifecycleError::Pipeline { .. } => {
            IpcError::internal(error.to_string())
        }
        LifecycleError::SessionNotFound { session_id } => {
            IpcError::session_not_found(session_id.as_str())
        }
        LifecycleError::SessionBusy { .. } => {
            IpcError::invalid_value(error.to_string()).with_business_code(BusinessCode::SessionBusy)
        }
        LifecycleError::AttachmentRejected { kind, message } => match kind {
            aether_control::AttachmentResolveErrorKind::Unsupported => {
                IpcError::invalid_value(message)
                    .with_business_code(BusinessCode::AttachmentTypeUnsupported)
            }
            aether_control::AttachmentResolveErrorKind::TooLarge => {
                IpcError::too_large("attachments", message)
                    .with_business_code(BusinessCode::AttachmentTooLarge)
            }
            aether_control::AttachmentResolveErrorKind::LimitExceeded => {
                IpcError::out_of_range("attachments", message)
                    .with_business_code(BusinessCode::AttachmentLimitExceeded)
            }
            aether_control::AttachmentResolveErrorKind::StorageFailed
            | aether_control::AttachmentResolveErrorKind::Invalid => IpcError::internal(message)
                .with_business_code(BusinessCode::AttachmentStorageFailed),
        },
        LifecycleError::SessionPaused { .. } => IpcError::invalid_value(error.to_string())
            .with_business_code(BusinessCode::SessionPaused),
        LifecycleError::StorageBackpressure { .. } => IpcError::invalid_value(error.to_string())
            .with_business_code(BusinessCode::StorageBackpressure),
        LifecycleError::RetryNotAllowed { .. } => {
            IpcError::invalid_value(error.to_string()).with_details(json!({ "retryable": false }))
        }
        LifecycleError::InvalidOption { field, reason } => IpcError::out_of_range(field, reason),
        LifecycleError::SessionClosed { .. }
        | LifecycleError::InvalidTransition { .. }
        | LifecycleError::RunNotFound { .. }
        | LifecycleError::RunNotRetryable { .. }
        | LifecycleError::PauseState { .. }
        | LifecycleError::PersistDegraded { .. }
        | LifecycleError::AdapterIsolated { .. } => IpcError::invalid_value(error.to_string()),
    }
}

/// 权限服务错误 → IPC 结构化错误（M3-03；不新增 IPC 错误码枚举）。
///
/// 业务类错误（不在待审批队列 / 非法资源 / 会话不存在）用 `invalid_value` 并在消息中
/// 携带稳定业务码（`permission_not_pending` / `invalid_permission_resource` /
/// `session_not_found`），口径同 `session_busy`：UI 按 `message` 展示，行为判定
/// 不依赖文案。存储/管线/内部错误用 `internal`。
pub fn map_permission_error(error: PermissionError) -> IpcError {
    match &error {
        PermissionError::NotPending { .. } => {
            IpcError::invalid_value(format!("{error}（permission_not_pending）"))
                .with_business_code(BusinessCode::PermissionNotPending)
        }
        PermissionError::InvalidResource { .. } => {
            IpcError::invalid_value(format!("{error}（invalid_permission_resource）"))
        }
        PermissionError::SessionNotFound { .. } => {
            IpcError::invalid_value(format!("{error}（session_not_found）"))
        }
        PermissionError::Storage { .. }
        | PermissionError::Pipeline { .. }
        | PermissionError::Internal { .. } => IpcError::internal(error.to_string()),
    }
}

/// `messages_page` 游标过滤指纹（ADR-009 §9：session_id + limit；`max_bytes` 不参与）。
fn messages_filter_hash(session_id: &str, limit: usize) -> String {
    cursor::filter_hash(&[cursor::STREAM_EVENTS, session_id, &limit.to_string()])
}

fn now_ms() -> i64 {
    match std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH) {
        Ok(duration) => i64::try_from(duration.as_millis()).unwrap_or(i64::MAX),
        Err(_) => 0,
    }
}

/// 把待审批票据与工作流上下文合并成审批中心条目（无上下文的票据不属于工作流，
/// 不进入全局审批抽屉）。排序稳定：运行 > 节点 > 请求时间 > 票据 id。
fn merge_pending_approvals(
    pending: &[ApprovalTicket],
    contexts: &BTreeMap<String, ApprovalContext>,
    filter: Option<&str>,
    now: i64,
) -> Vec<Value> {
    let mut items = Vec::new();
    for ticket in pending {
        let Some(session_id) = ticket.session_id.as_deref() else {
            continue;
        };
        let Some(context) = contexts.get(session_id) else {
            continue;
        };
        if filter.is_some_and(|run_id| context.workflow_run_id != run_id) {
            continue;
        }
        items.push(json!({
            "ticket_id": ticket.id,
            "request_id": ticket.request_id,
            "session_id": session_id,
            "workflow_run_id": context.workflow_run_id,
            "workflow_name": context.workflow_name,
            "node_id": context.node_id,
            "bot_id": context.bot_id,
            "resource": ticket.resource,
            "action": ticket.action,
            "target": ticket.target,
            "canonical_target": ticket.canonical_target,
            "requested_at": ticket.requested_at,
            "waiting_ms": now.saturating_sub(ticket.requested_at),
        }));
    }
    items.sort_by(|left, right| {
        let key = |value: &Value| {
            (
                value["workflow_run_id"].as_str().unwrap_or("").to_owned(),
                value["node_id"].as_str().unwrap_or("").to_owned(),
                value["requested_at"].as_i64().unwrap_or(0),
                value["ticket_id"].as_str().unwrap_or("").to_owned(),
            )
        };
        key(left).cmp(&key(right))
    });
    items
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

    use super::*;

    #[test]
    fn lifecycle_errors_map_to_structured_ipc_codes() {
        let busy = map_lifecycle_error(LifecycleError::SessionBusy {
            session_id: SessionId::new("01J0000000000000000000000S").unwrap(),
        });
        assert_eq!(busy.code, IpcErrorCode::InvalidValue);
        assert!(busy.message.contains("session_busy"));

        let internal = map_lifecycle_error(LifecycleError::Internal {
            reason: "boom".to_owned(),
        });
        assert_eq!(internal.code, IpcErrorCode::Internal);
    }

    fn approval_ticket(id: &str, session_id: &str, requested_at: i64) -> ApprovalTicket {
        ApprovalTicket {
            id: id.to_owned(),
            request_id: format!("req-{id}"),
            session_id: Some(session_id.to_owned()),
            resource: "exec".to_owned(),
            action: "execute".to_owned(),
            target: Some("cargo test".to_owned()),
            canonical_target: None,
            requested_at,
        }
    }

    fn approval_context(session: &str, run: &str, node: &str) -> ApprovalContext {
        ApprovalContext {
            session_id: session.to_owned(),
            workflow_run_id: run.to_owned(),
            workflow_name: Some("发布检查".to_owned()),
            node_id: node.to_owned(),
            bot_id: Some("bot-1".to_owned()),
            node_run_id: None,
        }
    }

    #[test]
    fn approval_merge_keeps_only_workflow_tickets_and_sorts_stably() {
        let mut contexts = BTreeMap::new();
        contexts.insert("s1".to_owned(), approval_context("s1", "run-1", "node-a"));
        contexts.insert("s3".to_owned(), approval_context("s3", "run-2", "node-b"));
        let pending = vec![
            approval_ticket("t1", "s1", 100),
            approval_ticket("t2", "s2", 120),
            approval_ticket("t3", "s3", 50),
        ];

        let items = merge_pending_approvals(&pending, &contexts, None, 500);
        assert_eq!(items.len(), 2, "无工作流上下文的票据不得进入审批中心");
        assert_eq!(items[0]["ticket_id"], "t1");
        assert_eq!(items[0]["workflow_run_id"], "run-1");
        assert_eq!(items[0]["node_id"], "node-a");
        assert_eq!(items[0]["waiting_ms"], 400);
        assert_eq!(items[1]["ticket_id"], "t3");

        let filtered = merge_pending_approvals(&pending, &contexts, Some("run-2"), 500);
        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0]["ticket_id"], "t3");
        assert_eq!(filtered[0]["workflow_name"], "发布检查");
    }

    #[test]
    fn session_status_mapping_is_total() {
        assert_eq!(
            map_session_status(crate::ipc::dto::SessionStatus::WaitingPermission),
            SessionStatus::WaitingPermission
        );
        assert_eq!(
            map_session_status(crate::ipc::dto::SessionStatus::Cancelled),
            SessionStatus::Cancelled
        );
    }

    #[test]
    fn readback_gap_code_is_stable() {
        assert_eq!(
            IpcErrorCode::ReadbackGapTooLarge.as_str(),
            "readback_gap_too_large"
        );
        assert_eq!(
            IpcErrorCode::ReadbackGapTooLarge.as_str(),
            aether_control::PipelineError::ReadbackGapTooLarge {
                gap: 10_001,
                limit: 10_000
            }
            .code(),
            "与核心管线错误码一致（同码透传）"
        );
    }

    #[test]
    fn provider_id_validates_model_endpoint_and_capability() {
        use std::sync::Arc;

        use aether_security::{KeychainRef, SecretError, SecretStore, SecretValue, SecurityLevel};
        use aether_store::{
            ProviderModelRecord, ProviderRecord, StoreCommand, StoreRuntime, WriteQueueConfig,
        };

        #[derive(Default)]
        struct MemorySecrets {
            values: std::sync::Mutex<std::collections::HashMap<String, String>>,
        }
        impl SecretStore for MemorySecrets {
            fn level(&self) -> SecurityLevel {
                SecurityLevel::OsKeychain
            }
            fn get(&self, reference: &KeychainRef) -> Result<SecretValue, SecretError> {
                self.values
                    .lock()
                    .map_err(|_| SecretError::NotFound {
                        reference: reference.clone(),
                    })?
                    .get(&reference.to_uri())
                    .map(|value| SecretValue::new(value.clone()))
                    .ok_or_else(|| SecretError::NotFound {
                        reference: reference.clone(),
                    })
            }
            fn set(&self, reference: &KeychainRef, value: &SecretValue) -> Result<(), SecretError> {
                self.values
                    .lock()
                    .map_err(|_| SecretError::NotFound {
                        reference: reference.clone(),
                    })?
                    .insert(reference.to_uri(), value.expose().to_owned());
                Ok(())
            }
            fn delete(&self, reference: &KeychainRef) -> Result<(), SecretError> {
                self.values
                    .lock()
                    .map_err(|_| SecretError::NotFound {
                        reference: reference.clone(),
                    })?
                    .remove(&reference.to_uri())
                    .map(|_| ())
                    .ok_or_else(|| SecretError::NotFound {
                        reference: reference.clone(),
                    })
            }
        }

        let dir = tempfile::TempDir::new().unwrap();
        let runtime = tokio::runtime::Runtime::new().unwrap();
        let storage = StoreRuntime::open(
            dir.path().join("aether.db"),
            WriteQueueConfig::default(),
            runtime.handle(),
        )
        .unwrap();
        let provider_id = "01J0000000000000000000M710";
        runtime
            .block_on(storage.queue().execute(StoreCommand::InsertProvider {
                provider: ProviderRecord {
                    id: provider_id.to_owned(),
                    name: "DeepSeek".to_owned(),
                    provider_type: "deepseek".to_owned(),
                    base_url: Some("https://api.deepseek.com".to_owned()),
                    endpoints: r#"{"anthropic":"https://api.deepseek.com/anthropic"}"#.to_owned(),
                    api_key_ref: Some(format!("keychain://aether/provider/{provider_id}")),
                    enabled: true,
                    is_builtin: false,
                    created_at: 1,
                    updated_at: 10,
                },
            }))
            .unwrap();
        runtime
            .block_on(storage.queue().execute(StoreCommand::InsertProviderModel {
                model: ProviderModelRecord {
                    id: "01J0000000000000000000M711".to_owned(),
                    provider_id: provider_id.to_owned(),
                    model_id: "deepseek-flash".to_owned(),
                    display_name: "DeepSeek Flash".to_owned(),
                    enabled: true,
                    created_at: 1,
                    capabilities: Vec::new(),
                },
            }))
            .unwrap();

        let secrets = Arc::new(MemorySecrets::default());
        let reference = KeychainRef::new("provider", provider_id).unwrap();
        secrets
            .set(&reference, &SecretValue::new("test-key".to_owned()))
            .unwrap();
        let hook = crate::provider_env::ProviderEnvHook::new(dir.path().to_path_buf());
        hook.wire(
            storage.reads().clone(),
            Some(Arc::clone(&secrets) as Arc<dyn SecretStore>),
        );
        hook.set_broker_info(crate::credential_broker::BrokerInfo {
            endpoint: "test-endpoint".to_owned(),
            token: "test-token".to_owned(),
        });

        // 三官方运行时语义必填：缺省 provider/model → 创建前拒绝。
        let missing_provider = runtime
            .block_on(resolve_session_provider(
                Some(storage.reads()),
                "claude-code",
                None,
                Some("deepseek-flash"),
                true,
                Some(&hook),
            ))
            .unwrap_err();
        assert_eq!(missing_provider.code, IpcErrorCode::InvalidValue);
        assert!(missing_provider.message.contains("请选择供应商"));
        let missing_model = runtime
            .block_on(resolve_session_provider(
                Some(storage.reads()),
                "claude-code",
                Some(provider_id),
                None,
                true,
                Some(&hook),
            ))
            .unwrap_err();
        assert_eq!(missing_model.code, IpcErrorCode::InvalidValue);
        assert!(missing_model.message.contains("请选择模型"));
        assert_eq!(
            runtime
                .block_on(resolve_session_provider(
                    Some(storage.reads()),
                    "claude-code",
                    Some(provider_id),
                    Some("deepseek-flash"),
                    true,
                    Some(&hook),
                ))
                .unwrap(),
            Some(provider_id.to_owned())
        );
        // 显式 provider 与模型归属不一致 → 创建前拒绝。
        let wrong_model = runtime
            .block_on(resolve_session_provider(
                Some(storage.reads()),
                "claude-code",
                Some(provider_id),
                Some("claude-opus"),
                true,
                Some(&hook),
            ))
            .unwrap_err();
        assert_eq!(wrong_model.code, IpcErrorCode::InvalidValue);
        // 显式 provider 缺少运行时协议端点 → 创建前拒绝。
        let wrong_protocol = runtime
            .block_on(resolve_session_provider(
                Some(storage.reads()),
                "google",
                Some(provider_id),
                Some("deepseek-flash"),
                true,
                Some(&hook),
            ))
            .unwrap_err();
        assert_eq!(wrong_protocol.code, IpcErrorCode::InvalidValue);
        // 未声明 multi_provider 的运行时拒绝显式 provider_id，避免传了被忽略而串 key。
        let unsupported = runtime
            .block_on(resolve_session_provider(
                Some(storage.reads()),
                "codex",
                Some(provider_id),
                None,
                false,
                Some(&hook),
            ))
            .unwrap_err();
        assert_eq!(unsupported.code, IpcErrorCode::InvalidValue);
        assert!(unsupported.message.contains("multi_provider"));
        // broker 未接线 → core_not_ready（不得回退单供应商 env）。
        let broker_missing = runtime
            .block_on(resolve_session_provider(
                Some(storage.reads()),
                "claude-code",
                Some(provider_id),
                Some("deepseek-flash"),
                true,
                None,
            ))
            .unwrap_err();
        assert_eq!(broker_missing.code, IpcErrorCode::CoreNotReady);
    }

    fn truth_table_fixture() -> (
        aether_core::Session,
        Vec<aether_store::ProviderRecord>,
        Vec<aether_store::ProviderModelRecord>,
    ) {
        let session = aether_core::Session {
            id: aether_core::SessionId::new("01J0000000000000000000T00").unwrap(),
            runtime_id: aether_core::RuntimeId::new("claude-code").unwrap(),
            workspace_id: None,
            parent_session_id: None,
            title: "真相表".to_owned(),
            status: aether_core::SessionStatus::Idle,
            model: None,
            thinking_depth: aether_core::THINKING_DEPTH_DEFAULT,
            permission_mode: aether_core::PermissionMode::default(),
            bot_id: None,
            session_type: aether_core::SessionType::General,
            bot_name_snapshot: None,
            allowed_bots: Vec::new(),
            bot_delegation_counts: std::collections::BTreeMap::new(),
            system_prompt: None,
            config: json!({}),
            token_usage: aether_core::TokenUsage::default(),
            created_at: 1,
            updated_at: 1,
            closed_at: None,
        };
        let provider_id = "01J0000000000000000000T01".to_owned();
        let providers = vec![
            aether_store::ProviderRecord {
                id: provider_id.clone(),
                name: "启用供应商".to_owned(),
                provider_type: "anthropic".to_owned(),
                base_url: Some("https://api.anthropic.com".to_owned()),
                endpoints: "{}".to_owned(),
                api_key_ref: None,
                enabled: true,
                is_builtin: false,
                created_at: 1,
                updated_at: 1,
            },
            aether_store::ProviderRecord {
                id: "01J0000000000000000000T02".to_owned(),
                name: "停用供应商".to_owned(),
                provider_type: "anthropic".to_owned(),
                base_url: None,
                endpoints: "{}".to_owned(),
                api_key_ref: None,
                enabled: false,
                is_builtin: false,
                created_at: 1,
                updated_at: 1,
            },
        ];
        let models = vec![
            aether_store::ProviderModelRecord {
                id: "01J0000000000000000000T03".to_owned(),
                provider_id,
                model_id: "claude-opus".to_owned(),
                display_name: "Opus".to_owned(),
                enabled: true,
                created_at: 1,
                capabilities: Vec::new(),
            },
            aether_store::ProviderModelRecord {
                id: "01J0000000000000000000T04".to_owned(),
                provider_id: "01J0000000000000000000T01".to_owned(),
                model_id: "claude-disabled".to_owned(),
                display_name: "Disabled".to_owned(),
                enabled: false,
                created_at: 1,
                capabilities: Vec::new(),
            },
        ];
        (session, providers, models)
    }

    fn with_provider(
        mut session: aether_core::Session,
        provider_id: Option<&str>,
    ) -> aether_core::Session {
        session.config = match provider_id {
            Some(provider_id) => json!({"aether": {"provider_id": provider_id}}),
            None => json!({}),
        };
        session
    }

    #[test]
    fn selection_truth_table_is_exhaustive_and_rejects_unlisted_combinations() {
        let (base, providers, models) = truth_table_fixture();
        let enabled = "01J0000000000000000000T01";
        let disabled = "01J0000000000000000000T02";
        let missing = "01J0000000000000000000T99";
        let expect_provider = |session, model: Option<&str>| {
            matches!(
                plan_session_selection(
                    &with_provider(session, None),
                    &providers,
                    &models,
                    Some(enabled),
                    model
                )
                .unwrap(),
                Some(SelectionPlan::Provider { .. })
            )
        };
        let expect_model = |session, model: &str| {
            matches!(
                plan_session_selection(&session, &providers, &models, None, Some(model)).unwrap(),
                Some(SelectionPlan::Model { .. })
            )
        };
        let error_of =
            |session: &aether_core::Session, provider: Option<&str>, model: Option<&str>| {
                plan_session_selection(session, &providers, &models, provider, model)
                    .unwrap_err()
                    .message
            };

        // 1：provider 空 + model 空 + send provider/model → 允许补选。
        assert!(expect_provider(base.clone(), Some("claude-opus")));
        // 2：provider 空 + model 空 + send provider only → 请选择模型。
        assert!(error_of(&base, Some(enabled), None).contains("请选择模型"));
        // 3/4：provider 空 + model 空 + 无 provider → 请选择供应商。
        assert!(error_of(&base, None, Some("claude-opus")).contains("请选择供应商"));
        assert!(error_of(&base, None, None).contains("请选择供应商"));
        // 5：provider 空 + model 有效 + send provider only → 允许沿用 model。
        let valid_model = aether_core::Session {
            model: Some("claude-opus".to_owned()),
            ..base.clone()
        };
        assert!(expect_provider(valid_model.clone(), None));
        // 6：provider 空 + model 有效 + send provider/model → 允许覆盖。
        assert!(expect_provider(valid_model.clone(), Some("claude-opus")));
        // 7/8：provider 空 + model 有效 + 无 provider → 请选择供应商。
        assert!(error_of(&valid_model, None, Some("claude-opus")).contains("请选择供应商"));
        assert!(error_of(&valid_model, None, None).contains("请选择供应商"));
        // 9：provider 空 + model 失效 + send provider/model → 允许。
        let invalid_model = aether_core::Session {
            model: Some("gone".to_owned()),
            ..base.clone()
        };
        assert!(expect_provider(invalid_model.clone(), Some("claude-opus")));
        // 10：provider 空 + model 失效 + send provider only → 请选择模型。
        assert!(error_of(&invalid_model, Some(enabled), None).contains("请选择模型"));
        // 11：provider 空 + model 失效 + 无 provider（任意 model）→ 请选择供应商。
        assert!(error_of(&invalid_model, None, Some("claude-opus")).contains("请选择供应商"));
        // 12：provider 有 + model 有效 + 无 send 字段 → 正常发送。
        let selected = with_provider(
            aether_core::Session {
                model: Some("claude-opus".to_owned()),
                ..base.clone()
            },
            Some(enabled),
        );
        assert!(
            plan_session_selection(&selected, &providers, &models, None, None)
                .unwrap()
                .is_none()
        );
        // 13：provider 有 + model 有效 + send provider → 禁止切换。
        assert!(error_of(&selected, Some(enabled), None).contains("禁止运行期切换供应商"));
        // 14：provider 有 + model 有效 + send model → 禁止改 model。
        assert!(error_of(&selected, None, Some("claude-opus")).contains("禁止运行期修改模型"));
        // 15：provider 有 + model 空 + send model → 允许一次性补选。
        let empty_model = with_provider(
            aether_core::Session {
                model: None,
                ..base.clone()
            },
            Some(enabled),
        );
        assert!(expect_model(empty_model.clone(), "claude-opus"));
        // 16：provider 有 + model 空 + 无 send model → 请选择模型。
        assert!(error_of(&empty_model, None, None).contains("请选择模型"));
        // 17：provider 有 + model 空 + send provider → 禁止切换。
        assert!(error_of(&empty_model, Some(enabled), Some("claude-opus"))
            .contains("禁止运行期切换供应商"));
        // 18：provider 有 + model 失效 + send model → 允许补选。
        let stale_model = with_provider(
            aether_core::Session {
                model: Some("claude-disabled".to_owned()),
                ..base.clone()
            },
            Some(enabled),
        );
        assert!(expect_model(stale_model.clone(), "claude-opus"));
        // 19：provider 有 + model 失效 + 无 send model → 请选择模型。
        assert!(error_of(&stale_model, None, None).contains("请选择模型"));
        // 20：provider 有 + model 失效 + send provider → 禁止切换。
        assert!(error_of(&stale_model, Some(enabled), Some("claude-opus"))
            .contains("禁止运行期切换供应商"));
        // 21：provider 停用/删除 → 只读（优先于并发检查）。
        let readonly = with_provider(
            aether_core::Session {
                model: Some("claude-opus".to_owned()),
                ..base.clone()
            },
            Some(disabled),
        );
        assert!(error_of(&readonly, None, None).contains("只读"));
        let deleted = with_provider(
            aether_core::Session {
                model: Some("claude-opus".to_owned()),
                ..base.clone()
            },
            Some(missing),
        );
        assert!(error_of(&deleted, None, Some("claude-opus")).contains("只读"));
        // 未列组合默认拒绝：provider 有 + 任意 send 字段组合均已覆盖；额外防护：
        // provider 空 + model 空 + send provider（model 非法）等由目标校验拒绝。
        let mut invalid_target = base.clone();
        invalid_target.model = None;
        // provider 空 + send provider/model（model 不属于）→ plan 允许，但目标校验拒绝。
        assert!(
            validate_selection_target(enabled, "claude-disabled", &providers, &models).is_err()
        );
    }

    #[test]
    fn provider_selection_state_handles_provider_empty_and_disabled_models() {
        let (_, providers, models) = truth_table_fixture();
        // provider 空 + model 在任一启用 provider 中存在且启用 → active。
        assert_eq!(
            provider_selection_state(
                None,
                Some("claude-opus"),
                "claude-code",
                &providers,
                &models
            )
            .2,
            "active"
        );
        // provider 空 + model 停用 → invalid（不得判 active）。
        assert_eq!(
            provider_selection_state(
                None,
                Some("claude-disabled"),
                "claude-code",
                &providers,
                &models
            )
            .2,
            "invalid"
        );
        // provider 空 + model 不存在 → invalid。
        assert_eq!(
            provider_selection_state(None, Some("gone"), "claude-code", &providers, &models).2,
            "invalid"
        );
        // provider 有效但 model 不属于 → invalid。
        assert_eq!(
            provider_selection_state(
                Some("01J0000000000000000000T01"),
                Some("gone"),
                "claude-code",
                &providers,
                &models
            )
            .2,
            "invalid"
        );
        // provider 失效 → invalid（UI 只读）。
        assert_eq!(
            provider_selection_state(
                Some("01J0000000000000000000T02"),
                Some("claude-opus"),
                "claude-code",
                &providers,
                &models
            )
            .1,
            "invalid"
        );
        // ADR-046：Grok Build 无 provider，模型非空即 active。
        let (name, provider_state, model_state) =
            provider_selection_state(None, Some("auto"), "grok-build", &providers, &models);
        assert_eq!(name, None);
        assert_eq!(provider_state, "missing");
        assert_eq!(model_state, "active");
        assert!(is_account_login_runtime("grok-build"));
        assert!(is_account_login_runtime("cursor-agent"));
        assert!(!is_account_login_runtime("claude-code"));
    }
}
