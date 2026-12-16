//! 领域模型（设计 D2 核心模型层 / D12 数据先行 / 附录 C）。
//!
//! 实体字段与附录 C 表列一一对应（列名 = 字段名），与 `events` 列同规则；
//! 状态枚举与 DDL 的 `CHECK (... IN (...))` 取值一一对应（D5/D8 状态机口径）。

use std::collections::BTreeMap;
use std::fmt;
use std::str::FromStr;

use serde::{Deserialize, Serialize};

use crate::attachments::MULTIMODAL_CAPABILITY;
use crate::error::{parse_variant, UnknownValue};
use crate::ids::{BotId, MessageId, PresetId, RunId, RuntimeId, SessionId, WorkspaceId};

/// 事件/实体内嵌的 token 用量。
///
/// `serde(default)`：缺失字段按 0 处理，与 `sessions.token_usage TEXT NOT NULL DEFAULT '{}'` 语义一致。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct TokenUsage {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub total_tokens: u64,
}

/// 思考深度档位下界（ADR-010 决策 2）。
pub const THINKING_DEPTH_MIN: u8 = 0;
/// 思考深度档位上界（ADR-010 决策 2）。
pub const THINKING_DEPTH_MAX: u8 = 4;
/// 思考深度缺省档位（ADR-010 决策 2：缺省「高」= 2）。
pub const THINKING_DEPTH_DEFAULT: u8 = 2;
/// 思考深度适配器能力项（D6/ADR-010：`hello.runtime.capabilities` 字符串项，存在即支持）。
pub const THINKING_DEPTH_CAPABILITY: &str = "thinking_depth";
/// 暂停/恢复适配器能力项（D6/D5/ADR-017：`hello.runtime.capabilities` 字符串项，
/// 存在即支持；未声明或连接未就绪 → `pause_unsupported`，不产生假暂停）。
pub const PAUSE_RESUME_CAPABILITY: &str = "pause_resume";
/// 会话级多供应商能力项（ADR-028 v0.9：**核心静态清单**，不以 `hello`/runtime
/// ready 为判定门禁；`runtimes_list.capabilities` = hello ∪ 静态表）。
pub const MULTI_PROVIDER_CAPABILITY: &str = "multi_provider";
/// 声明 `multi_provider` 的三官方运行时（ADR-028 §2.1-4；新增运行时须另立 ADR）。
pub const MULTI_PROVIDER_RUNTIMES: [&str; 3] = ["claude-code", "codex", "deepseek-harness"];
/// 子 Agent 派生能力项（ADR-032 D-032-1：三官方运行时静态声明）。
pub const SUBAGENT_CAPABILITY: &str = "subagent";
/// 子 Agent 结果交付能力项（ADR-032 v1.2：版本化、可 ack；未声明不得 auto_inject）。
pub const SUBAGENT_CONTEXT_CAPABILITY: &str = "subagent_context";

/// 官方运行时静态能力表（ADR-028 v0.9）。
///
/// 仅登记**不依赖适配器 hello/ready** 的能力项；其余能力仍以 `hello` 为准。
/// 静态声明与适配器实现必须同批（ADR-028 §3-1）。
#[must_use]
pub fn static_capabilities(runtime_id: &str) -> &'static [&'static str] {
    if MULTI_PROVIDER_RUNTIMES.contains(&runtime_id) {
        return &[
            MULTI_PROVIDER_CAPABILITY,
            SUBAGENT_CAPABILITY,
            SUBAGENT_CONTEXT_CAPABILITY,
            MULTIMODAL_CAPABILITY,
        ];
    }
    &[]
}

/// 运行时是否由核心静态清单声明 `multi_provider`（不读 hello）。
#[must_use]
pub fn supports_multi_provider(runtime_id: &str) -> bool {
    static_capabilities(runtime_id).contains(&MULTI_PROVIDER_CAPABILITY)
}

/// 会话状态（`sessions.status` CHECK 约束，D2/D8）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionStatus {
    Creating,
    Idle,
    Running,
    Paused,
    WaitingPermission,
    Completed,
    Failed,
    Cancelled,
}

impl SessionStatus {
    pub const ALL: [Self; 8] = [
        Self::Creating,
        Self::Idle,
        Self::Running,
        Self::Paused,
        Self::WaitingPermission,
        Self::Completed,
        Self::Failed,
        Self::Cancelled,
    ];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Creating => "creating",
            Self::Idle => "idle",
            Self::Running => "running",
            Self::Paused => "paused",
            Self::WaitingPermission => "waiting_permission",
            Self::Completed => "completed",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
        }
    }
}

/// 运行状态（`runs.status` CHECK 约束）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RunStatus {
    Queued,
    Running,
    Succeeded,
    Failed,
    Cancelled,
    Timeout,
}

impl RunStatus {
    pub const ALL: [Self; 6] = [
        Self::Queued,
        Self::Running,
        Self::Succeeded,
        Self::Failed,
        Self::Cancelled,
        Self::Timeout,
    ];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Queued => "queued",
            Self::Running => "running",
            Self::Succeeded => "succeeded",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
            Self::Timeout => "timeout",
        }
    }
}

/// 运行时监督状态（`runtimes.status` CHECK 约束，D5：与状态机一一对应，不做映射）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RuntimeStatus {
    Cold,
    Starting,
    Ready,
    Degraded,
    Disabled,
}

impl RuntimeStatus {
    pub const ALL: [Self; 5] = [
        Self::Cold,
        Self::Starting,
        Self::Ready,
        Self::Degraded,
        Self::Disabled,
    ];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Cold => "cold",
            Self::Starting => "starting",
            Self::Ready => "ready",
            Self::Degraded => "degraded",
            Self::Disabled => "disabled",
        }
    }
}

/// 消息角色（`messages.role` CHECK 约束）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MessageRole {
    User,
    Assistant,
    System,
    Tool,
}

impl MessageRole {
    pub const ALL: [Self; 4] = [Self::User, Self::Assistant, Self::System, Self::Tool];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::User => "user",
            Self::Assistant => "assistant",
            Self::System => "system",
            Self::Tool => "tool",
        }
    }
}

/// 权限决议（`permissions.decision` CHECK 约束，D9）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PermissionDecision {
    Allow,
    Deny,
    Ask,
}

impl PermissionDecision {
    pub const ALL: [Self; 3] = [Self::Allow, Self::Deny, Self::Ask];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Allow => "allow",
            Self::Deny => "deny",
            Self::Ask => "ask",
        }
    }
}

/// 权限作用域（`permissions.scope` CHECK 约束，D9）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PermissionScope {
    Once,
    Session,
    Always,
}

impl PermissionScope {
    pub const ALL: [Self; 3] = [Self::Once, Self::Session, Self::Always];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Once => "once",
            Self::Session => "session",
            Self::Always => "always",
        }
    }
}

/// 权限请求状态（`permissions.status` CHECK 约束，D9）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PermissionStatus {
    Pending,
    Resolved,
    Timeout,
}

impl PermissionStatus {
    pub const ALL: [Self; 3] = [Self::Pending, Self::Resolved, Self::Timeout];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Resolved => "resolved",
            Self::Timeout => "timeout",
        }
    }
}

/// 会话级权限模式（`sessions.permission_mode` CHECK 约束；ADR-014 决策 3 / D9 修订）。
///
/// 档位值与运行时沙箱**同名同序**（`read_only` / `workspace_write` / `danger_full_access`）；
/// 缺省 [`PermissionMode::WorkspaceWrite`]。档位约束「写的作用域」，不约束读。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PermissionMode {
    ReadOnly,
    #[default]
    WorkspaceWrite,
    DangerFullAccess,
}

impl PermissionMode {
    pub const ALL: [Self; 3] = [Self::ReadOnly, Self::WorkspaceWrite, Self::DangerFullAccess];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::ReadOnly => "read_only",
            Self::WorkspaceWrite => "workspace_write",
            Self::DangerFullAccess => "danger_full_access",
        }
    }

    /// 解析档位码（未知值 → `None`，由调用方按 `invalid_enum` 处理）。
    pub fn from_code(code: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|mode| mode.as_str() == code)
    }
}

/// 引用条目类型（D6 `session.send.references` 的 `kind`；ADR-024 附录 A-3）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReferenceKind {
    File,
    Directory,
}

impl ReferenceKind {
    pub const ALL: [Self; 2] = [Self::File, Self::Directory];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::File => "file",
            Self::Directory => "directory",
        }
    }

    /// 解析 `kind` 码（未知值 → `None`，由调用方按 `invalid_enum` 处理）。
    pub fn from_code(code: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|kind| kind.as_str() == code)
    }
}

/// 随消息附带的文件引用（D6 `session.send.references`；ADR-024 附录 A-3）。
///
/// `path` = 命令层 canonicalize 后的绝对路径（失败 `artifact_path_rejected`）；
/// **引用 ≠ 预授权**：Agent 读取仍经 `fs.read` 权限门（D9 不变）；核心不读取引用文件
/// 内容（仅把路径清单映射为提示词前缀块，由适配器承担，ADR-024 §2.1-5）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MessageReference {
    pub path: String,
    pub kind: ReferenceKind,
}

/// 日志级别（`log` 事件 payload，附录 B）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LogLevel {
    Trace,
    Debug,
    Info,
    Warn,
    Error,
}

impl LogLevel {
    pub const ALL: [Self; 5] = [
        Self::Trace,
        Self::Debug,
        Self::Info,
        Self::Warn,
        Self::Error,
    ];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Trace => "trace",
            Self::Debug => "debug",
            Self::Info => "info",
            Self::Warn => "warn",
            Self::Error => "error",
        }
    }
}

macro_rules! impl_enum_traits {
    ($name:ident) => {
        impl fmt::Display for $name {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str(self.as_str())
            }
        }

        impl FromStr for $name {
            type Err = UnknownValue;

            fn from_str(value: &str) -> Result<Self, Self::Err> {
                parse_variant(stringify!($name), &Self::ALL, Self::as_str, value)
            }
        }
    };
}

impl_enum_traits!(SessionStatus);
impl_enum_traits!(RunStatus);
impl_enum_traits!(RuntimeStatus);
impl_enum_traits!(MessageRole);
impl_enum_traits!(PermissionDecision);
impl_enum_traits!(PermissionScope);
impl_enum_traits!(PermissionStatus);
impl_enum_traits!(PermissionMode);
impl_enum_traits!(LogLevel);

/// 运行时注册实体（`runtimes` 表）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Runtime {
    pub id: RuntimeId,
    pub name: String,
    pub kind: String,
    pub version: String,
    pub protocol: String,
    pub capabilities: Vec<String>,
    pub endpoint: Option<String>,
    pub config: serde_json::Value,
    pub status: RuntimeStatus,
    pub status_reason: Option<String>,
    pub last_seen_at: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// 工作区传输方式（ADR-045）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum WorkspaceTransport {
    /// 本地路径（默认；既有行为不变）。
    #[default]
    Local,
    /// SSH 远端路径。
    Ssh,
}

impl WorkspaceTransport {
    /// 存储值。
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Local => "local",
            Self::Ssh => "ssh",
        }
    }

    /// 从存储值解析。
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "local" => Some(Self::Local),
            "ssh" => Some(Self::Ssh),
            _ => None,
        }
    }
}

/// SSH 认证方式（ADR-045 D-045-4）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkspaceSshAuthKind {
    /// 密码。
    Password,
    /// 私钥文件（可带口令）。
    PrivateKey,
    /// 系统 ssh-agent。
    Agent,
}

impl WorkspaceSshAuthKind {
    /// 存储值。
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Password => "password",
            Self::PrivateKey => "private_key",
            Self::Agent => "agent",
        }
    }

    /// 从存储值解析。
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "password" => Some(Self::Password),
            "private_key" => Some(Self::PrivateKey),
            "agent" => Some(Self::Agent),
            _ => None,
        }
    }
}

/// SSH 工作区元数据（`transport=ssh` 时存在；ADR-045 D-045-3）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkspaceSsh {
    /// 主机名或 IP。
    pub host: String,
    /// 端口。
    pub port: u16,
    /// 登录用户名。
    pub username: String,
    /// 认证方式。
    pub auth_kind: WorkspaceSshAuthKind,
    /// keychain 引用（密码/私钥口令；不含明文）。
    pub credential_ref: Option<String>,
    /// 本地私钥路径（非秘密）。
    pub key_path: Option<String>,
    /// 已登记主机密钥 SHA256 指纹。
    pub host_key_fingerprint: Option<String>,
    /// 探测到的远端 OS。
    pub remote_os: Option<String>,
    /// 探测到的远端架构。
    pub remote_arch: Option<String>,
    /// 远端 adapter-host 版本。
    pub runtime_version: Option<String>,
    /// 最近连接状态。
    pub last_status: Option<String>,
    /// 最近错误（脱敏）。
    pub last_error: Option<String>,
}

/// 工作区实体（`workspaces` 表）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Workspace {
    pub id: WorkspaceId,
    pub name: String,
    pub root_path: String,
    pub memory_files: Vec<String>,
    /// ADR-045：传输方式；默认 `local`。
    #[serde(default)]
    pub transport: WorkspaceTransport,
    /// ADR-045：SSH 元数据；`transport=local` 时为 `None`。
    #[serde(default)]
    pub ssh: Option<WorkspaceSsh>,
    pub created_at: i64,
    pub updated_at: i64,
}

impl Workspace {
    /// 构造本地工作区（测试/兼容路径）。
    pub fn local(
        id: WorkspaceId,
        name: impl Into<String>,
        root_path: impl Into<String>,
        created_at: i64,
        updated_at: i64,
    ) -> Self {
        Self {
            id,
            name: name.into(),
            root_path: root_path.into(),
            memory_files: Vec::new(),
            transport: WorkspaceTransport::Local,
            ssh: None,
            created_at,
            updated_at,
        }
    }
}

/// Bot 名称上限（ADR-047 D-047-1；与预设语义保持一致：≤64 字符）。
pub const BOT_NAME_MAX_CHARS: usize = 64;
/// Bot 描述上限（作为派遣工具说明暴露；≤512 字符）。
pub const BOT_DESCRIPTION_MAX_CHARS: usize = 512;
/// Bot 系统提示词上限（≤32KiB；按 UTF-8 字节数）。
pub const BOT_SYSTEM_PROMPT_MAX_BYTES: usize = 32 * 1024;
/// Bot 自有记忆硬上限（ADR-047 D-047-7：8 KiB）。
pub const BOT_MEMORY_MAX_BYTES: usize = 8 * 1024;
/// Bot 默认派遣次数上限（ADR-047 D-047-9：每会话、每个 Bot 5 次）。
pub const BOT_DELEGATE_LIMIT_DEFAULT: u32 = 5;
/// Bot 派遣次数上限（配置校验上界）。
pub const BOT_DELEGATE_LIMIT_MAX: u32 = 100;
/// 会话内自主派遣深度上限（ADR-047 D-047-9：深度 1，被调起 Bot 不得再派遣）。
pub const BOT_DELEGATION_DEPTH_MAX: u32 = 1;
/// 结构化结果信封 `conclusion` 保底截断上限（ADR-047 D-047-9：4 KiB）。
pub const BOT_ENVELOPE_CONCLUSION_MAX_BYTES: usize = 4 * 1024;
/// Bot 记忆注入块标记前缀（`<!-- aether:bot-memory:<bot_id> -->`）。
pub const BOT_MEMORY_MARKER_PREFIX: &str = "<!-- aether:bot-memory:";
/// Bot 记忆注入块标记后缀。
pub const BOT_MEMORY_MARKER_SUFFIX: &str = " -->";
/// 会话内自主派遣熔断设置键（ADR-047 §7-3；默认 `true`）。
pub const ENABLE_SESSION_BOT_DELEGATION_KEY: &str = "enable_session_bot_delegation";

/// 会话形态（`sessions.session_type`；ADR-047 D-047-3）。
///
/// **严禁**以 `bot_id IS NULL` 推断形态：物理删除 Bot 后历史会话经
/// `session_type = 'single_bot'` + `bot_name_snapshot` 保持只读归档态。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionType {
    /// 普通助手会话（可经 `allowed_bots` 派遣已授权 Bot）。
    #[default]
    General,
    /// 单 Bot 会话（创建时锁定 Bot，生命周期内不可更换，禁止再派遣）。
    SingleBot,
}

impl SessionType {
    pub const ALL: [Self; 2] = [Self::General, Self::SingleBot];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::General => "general",
            Self::SingleBot => "single_bot",
        }
    }

    pub fn from_code(code: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|value| value.as_str() == code)
    }
}

/// Bot 允许被调用的来源（`bots.accepts_from_json`；ADR-047 D-047-9 双向授权）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BotCallSource {
    /// 普通助手会话的模型自主派遣。
    GeneralAssistant,
    /// 工作流 Bot 节点。
    Workflow,
}

impl BotCallSource {
    pub const ALL: [Self; 2] = [Self::GeneralAssistant, Self::Workflow];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::GeneralAssistant => "general_assistant",
            Self::Workflow => "workflow",
        }
    }
}

/// Bot 降级链条目（`model_fallback_json` 元素）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BotModelFallback {
    pub runtime_id: String,
    #[serde(default)]
    pub model_id: Option<String>,
}

/// Bot 权限配置（`permission_json`；ADR-047 D-047-5「仅能更严」）。
///
/// - `full_access = true`：白名单内资源策略均为 `allow`（仍受会话 `ask` 合成约束）；
/// - `rules`：细粒度策略（键 = 资源名，值 = `allow|ask|deny`）；
/// - 未声明资源沿用会话策略（交集取更严者）。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct BotPermission {
    pub full_access: bool,
    pub rules: BTreeMap<String, PermissionDecision>,
}

impl BotPermission {
    /// 解析资源级策略；未声明 → `None`（由调用方沿用会话策略）。
    pub fn rule(&self, resource: &str) -> Option<PermissionDecision> {
        if self.full_access {
            return Some(PermissionDecision::Allow);
        }
        self.rules.get(resource).copied()
    }
}

/// Bot 运行位置（`bots.execution_target`）。
///
/// - `FollowSession`（默认）：跟随会话所属工作区，保持既有行为；
/// - `Local`：固定本机运行时，不能绑定 SSH 会话工作区；
/// - `Workspace`：固定到 `execution_workspace_id` 指定的工作区（本地或 SSH）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum BotExecutionTarget {
    #[default]
    FollowSession,
    Local,
    Workspace,
}

impl BotExecutionTarget {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::FollowSession => "follow_session",
            Self::Local => "local",
            Self::Workspace => "workspace",
        }
    }

    pub fn from_code(value: &str) -> Option<Self> {
        match value.trim() {
            "follow_session" => Some(Self::FollowSession),
            "local" => Some(Self::Local),
            "workspace" => Some(Self::Workspace),
            _ => None,
        }
    }
}

/// Bot 实体（`bots` 表；ADR-047 D-047-2：由原 `presets` 原地演进）。
///
/// 内置 Bot（`is_builtin=true`）**可编辑、不可删除**；归档为软删，物理删除
/// 仅针对已归档且无活跃 Run 的记录。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Bot {
    pub id: BotId,
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub avatar_ref: Option<String>,
    /// 绑定的运行时 id（必填语义；空串 = 迁移时本机无可用运行时，UI 标记不可用）。
    #[serde(default)]
    pub runtime_id: String,
    /// 运行位置（默认跟随会话工作区；见 [`BotExecutionTarget`]）。
    #[serde(default)]
    pub execution_target: BotExecutionTarget,
    /// `execution_target = workspace` 时的目标工作区 id；其他目标必须为 `None`。
    #[serde(default)]
    pub execution_workspace_id: Option<WorkspaceId>,
    #[serde(default)]
    pub model_id: Option<String>,
    #[serde(default)]
    pub thinking_depth: Option<u8>,
    #[serde(default)]
    pub model_fallback: Vec<BotModelFallback>,
    #[serde(default)]
    pub permission: BotPermission,
    /// 规范化工具 ID（ADR-047 D-047-5：`fs.read` / `fs.write` / `exec` / `net` / `memory.*`）。
    #[serde(default)]
    pub tool_allowlist: Vec<String>,
    #[serde(default = "default_delegate_limit")]
    pub delegate_limit: u32,
    #[serde(default = "default_accepts_from")]
    pub accepts_from: Vec<BotCallSource>,
    /// V1 保留字段（UI 不暴露；Bot 互调关闭）。
    #[serde(default)]
    pub can_delegate_to: Vec<BotId>,
    #[serde(default = "default_memory_enabled")]
    pub memory_enabled: bool,
    #[serde(default)]
    pub archived_at: Option<i64>,
    pub system_prompt: String,
    #[serde(default)]
    pub is_builtin: bool,
    pub created_at: i64,
    pub updated_at: i64,
}

const fn default_delegate_limit() -> u32 {
    BOT_DELEGATE_LIMIT_DEFAULT
}

fn default_memory_enabled() -> bool {
    true
}

fn default_accepts_from() -> Vec<BotCallSource> {
    vec![BotCallSource::GeneralAssistant, BotCallSource::Workflow]
}

impl Bot {
    /// Bot 提示词块（沿用 ADR-026 附录 A-4 的预设块标记，历史会话可追溯）。
    pub fn prompt_block(&self) -> String {
        format!(
            "{PRESET_PROMPT_MARKER_PREFIX}{}{PRESET_PROMPT_MARKER_SUFFIX}\n{}",
            self.id.as_str(),
            self.system_prompt
        )
    }

    /// Bot 自有记忆注入块（`<!-- aether:bot-memory:<id> -->`）。
    pub fn memory_block(&self, memory: &str) -> String {
        format!(
            "{BOT_MEMORY_MARKER_PREFIX}{}{BOT_MEMORY_MARKER_SUFFIX}\n{}",
            self.id.as_str(),
            memory
        )
    }

    /// 是否已归档（软删）。
    pub fn is_archived(&self) -> bool {
        self.archived_at.is_some()
    }

    /// 是否接受指定来源调用（默认拒绝）。
    pub fn accepts(&self, source: BotCallSource) -> bool {
        self.accepts_from.contains(&source)
    }

    /// 转换为旧预设投影（兼容既有 `preset_*` 命令与历史调用方）。
    pub fn as_preset(&self) -> Preset {
        Preset {
            id: self.id.clone(),
            name: self.name.clone(),
            system_prompt: self.system_prompt.clone(),
            is_builtin: self.is_builtin,
            created_at: self.created_at,
            updated_at: self.updated_at,
        }
    }
}

impl From<&Bot> for Preset {
    fn from(bot: &Bot) -> Self {
        bot.as_preset()
    }
}

/// Agent 预设名称上限（ADR-026 §2.2-2：≤64 字符）。
pub const PRESET_NAME_MAX_CHARS: usize = 64;
/// Agent 预设系统提示词上限（ADR-026 §2.2-2：≤32KiB；按 UTF-8 字节数）。
pub const PRESET_SYSTEM_PROMPT_MAX_BYTES: usize = 32 * 1024;
/// 预设提示词块标记前缀（ADR-026 附录 A-4：`<!-- aether:preset:<preset_id> -->`）。
pub const PRESET_PROMPT_MARKER_PREFIX: &str = "<!-- aether:preset:";
/// 预设提示词块标记后缀（ADR-026 附录 A-4）。
pub const PRESET_PROMPT_MARKER_SUFFIX: &str = " -->";

/// Agent 预设实体（`presets` 表；M7-09/ADR-026）。
///
/// 内置预设（`is_builtin=true`）**可编辑、不可删除**（与内置供应商语义对齐：
/// 仅删除受保护）；提示词文案随迁移播种，编辑差异记入审计。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Preset {
    pub id: PresetId,
    pub name: String,
    pub system_prompt: String,
    pub is_builtin: bool,
    pub created_at: i64,
    pub updated_at: i64,
}

impl Preset {
    /// 预设提示词块（ADR-026 附录 A-4）：`<!-- aether:preset:<id> -->` + 换行 + 提示词。
    ///
    /// 块内不解析嵌套标记（提示词按原文保留）；空提示词仍保留块头（合成结果可追溯来源）。
    pub fn prompt_block(&self) -> String {
        format!(
            "{PRESET_PROMPT_MARKER_PREFIX}{}{PRESET_PROMPT_MARKER_SUFFIX}\n{}",
            self.id.as_str(),
            self.system_prompt
        )
    }
}

/// 会话实体（`sessions` 表）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Session {
    pub id: SessionId,
    pub runtime_id: RuntimeId,
    pub workspace_id: Option<WorkspaceId>,
    pub parent_session_id: Option<SessionId>,
    pub title: String,
    pub status: SessionStatus,
    pub model: Option<String>,
    /// 会话级思考深度（0–4；缺省 [`THINKING_DEPTH_DEFAULT`]；ADR-010 决策 2）。
    pub thinking_depth: u8,
    /// 会话级权限模式（缺省 [`PermissionMode::WorkspaceWrite`]；ADR-014 决策 3）。
    #[serde(default)]
    pub permission_mode: PermissionMode,
    /// Bot 生效来源（`sessions.bot_id`；ADR-047；`None` = 普通助手会话/来源已删除）。
    #[serde(default)]
    pub bot_id: Option<BotId>,
    /// 显式会话形态（`sessions.session_type`；禁止以 `bot_id IS NULL` 推断）。
    #[serde(default)]
    pub session_type: SessionType,
    /// 创建时 Bot 名称快照（Bot 物理删除后历史标题仍可完整展示）。
    #[serde(default)]
    pub bot_name_snapshot: Option<String>,
    /// 普通助手会话可派遣的 Bot 名册（默认空 = 不可派遣）。
    #[serde(default)]
    pub allowed_bots: Vec<BotId>,
    /// 每会话、每 Bot 派遣计数（键 = `bot_id`）。
    #[serde(default)]
    pub bot_delegation_counts: BTreeMap<String, u32>,
    pub system_prompt: Option<String>,
    pub config: serde_json::Value,
    pub token_usage: TokenUsage,
    pub created_at: i64,
    pub updated_at: i64,
    pub closed_at: Option<i64>,
}

/// 消息实体（`messages` 表）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Message {
    pub id: MessageId,
    pub session_id: SessionId,
    pub run_id: Option<RunId>,
    /// 幂等键（`messages.client_msg_id`，ADR-005）：用户消息必填，系统/助手消息为 `None`；
    /// 持久化去重由 `UNIQUE(session_id, client_msg_id)` 兜底（NULL 互不冲突）。
    #[serde(default)]
    pub client_msg_id: Option<String>,
    pub role: MessageRole,
    pub content: String,
    pub content_parts: Option<serde_json::Value>,
    pub tool_calls: Option<serde_json::Value>,
    pub parent_message_id: Option<MessageId>,
    pub seq: u64,
    pub created_at: i64,
}

/// 运行实体（`runs` 表）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Run {
    pub id: RunId,
    pub session_id: SessionId,
    pub status: RunStatus,
    pub input_message_id: Option<MessageId>,
    /// 该 run 的生效思考深度（会话级值或本次覆盖；迁移前历史行为 `None`；ADR-010）。
    #[serde(default)]
    pub thinking_depth: Option<u8>,
    pub error: Option<String>,
    pub started_at: i64,
    pub finished_at: Option<i64>,
}
