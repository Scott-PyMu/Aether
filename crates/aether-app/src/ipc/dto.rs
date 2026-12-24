//! D7 命令面（MVP 全集）的请求 DTO。
//!
//! 全部使用 `#[serde(deny_unknown_fields)]`；可选项显式 `#[serde(default)]`。
//! 语义校验（长度 / 枚举 / 格式）在 `validate` 中完成，保持「解析 → 校验 → 下游」
//! 三段式与错误码稳定。

use std::collections::BTreeMap;

use serde::Deserialize;
use serde_json::Value;

use aether_core::WorkspaceSshAuthKind;

use super::cursor;
pub use super::extension_dto::*;
use super::error::{IpcError, IpcErrorCode};
use super::path;
use super::validate::{
    self, ensure_max_bytes, ensure_max_chars, ensure_not_empty, ensure_value_size, is_ulid,
    reject_control_chars, CommandRequest, MAX_LABEL_CHARS, MAX_MESSAGE_BYTES, MAX_PAGE_LIMIT,
    MAX_PASSPHRASE_CHARS, MAX_PATH_CHARS, MAX_SETTING_VALUE_BYTES, MAX_TITLE_CHARS,
};

/// 权限决议（D9；M6-01/ADR-019 启用 `always` 持久授权「记住」）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, serde::Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum PermissionDecision {
    Once,
    Session,
    Always,
    Deny,
}

/// 会话状态过滤（与附录 C `sessions.status` CHECK 枚举一一对应）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, serde::Serialize, specta::Type)]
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

/// 设置键白名单（默认拒绝）。
///
/// M1-08 尚无已批准设置项；后续里程碑在实现设置能力时，先在此登记键名并同步
/// `settings` 表语义，再放开对应命令。未登记键一律 `invalid_enum`。
/// M3-05 登记：`backup.reminder`（D13「7 天未备份提醒可开关」；布尔，缺省 `true`；
/// UI-UX Q9/Q10 裁定为全局开关）。
/// M5-01/P1 批次登记（ADR-018 附录 A-6；登记先行，功能随各 P1 任务落地）：
/// `backup.auto.enabled` / `backup.auto.frequency` / `backup.auto.retention` /
/// `backup.encryption.enabled`（ADR-020 / M5-02、M5-03）、`events.retention.enabled` /
/// `events.retention.days`（ADR-021 / M5-04）、`ui.layout`（M7-04 布局持久化落点）、
/// `ui.provider_selection`（ADR-028 v0.9 全局供应商记忆：JSON 对象字符串 ≤64KiB）、
/// `ui.locale` / `ui.theme`（M10-06 / ADR-036：语言与主题，枚举字符串，缺省 `system`）。
/// 键名/类型/缺省值/语义/迁移影响见 ADR-018 附录 A-6。
pub const SETTINGS_KEY_ALLOWLIST: &[&str] = &[
    "backup.reminder",
    "backup.auto.enabled",
    "backup.auto.frequency",
    "backup.auto.retention",
    "backup.encryption.enabled",
    "events.retention.enabled",
    "events.retention.days",
    "ui.layout",
    "ui.provider_selection",
    "ui.locale",
    "enable_session_bot_delegation",
    "ssh.servers",
    "ui.theme",
    "extensions.catalog_url",
];

/// SSH server registry setting key (JSON array; credentials only in keychain).
pub const SSH_SERVERS_KEY: &str = "ssh.servers";
/// Maximum serialized size of the SSH server registry setting.
pub const SSH_SERVERS_MAX_BYTES: usize = 128 * 1024;

#[derive(Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct SessionCreateRequest {
    /// 运行时 id（M7-02/ADR-022：由必填改**可选**——缺省 = 自动路由；显式 = 手动指定，
    /// 优先于自动路由且不参与打分；仍须通过可用性校验：未注册 → `invalid_enum`，
    /// 已注册但 `enabled=0`/`disabled` → `invalid_value`）。
    #[serde(default)]
    pub runtime_id: Option<String>,
    pub title: String,
    #[serde(default)]
    pub workspace_id: Option<String>,
    /// ADR-028 v0.9：会话级模型（三官方运行时语义必填；缺失 →
    /// `invalid_value("请选择模型")`；旧会话 `sessions.model` 空/失效/不属于时可一次性
    /// `session_send.model` 补选）。
    #[serde(default)]
    pub model: Option<String>,
    /// ADR-028：会话级供应商 id（可选；`None` = 由模型解析/旧单供应商路径）。
    /// 显式指定时校验供应商存在/启用、模型归属与运行时协议端点。
    #[serde(default)]
    pub provider_id: Option<String>,
    /// 会话级思考深度（ADR-010 决策 2：0–4，缺省 2；越界 `out_of_range`、
    /// 类型非法 `invalid_type`）。
    #[serde(default)]
    pub thinking_depth: Option<i64>,
    /// 会话级权限模式（M6-01/ADR-014 决策 3：`read_only` / `workspace_write`（缺省）/
    /// `danger_full_access`；非法枚举 → `invalid_enum`）。
    #[serde(default)]
    pub permission_mode: Option<String>,
    /// 兼容旧客户端的预设入口（与 `bot_id` 等价；二者同时提供 → `invalid_value`）。
    #[serde(default)]
    pub preset_id: Option<String>,
    /// Bot 选择（ADR-047 D-047-3：可选；ULID；查无 → `preset_not_found`）。
    /// 提供时创建 `single_bot` 会话，运行时/模型/提示词由 Bot 配置决定。
    #[serde(default)]
    pub bot_id: Option<String>,
    /// 普通助手会话可派遣的 Bot 名册（默认空；ADR-047 D-047-9 双向授权）。
    #[serde(default)]
    pub allowed_bots: Option<Vec<String>>,
    /// 标题自动生成（可选；`true` = 新建会话默认启用，首条用户消息后由核心生成）。
    #[serde(default)]
    pub auto_title: Option<bool>,
}

impl SessionCreateRequest {
    /// 请求的思考深度（已校验）；`None` = 缺省（核心按 2 应用）。
    pub fn thinking_depth_value(&self) -> Result<Option<u8>, IpcError> {
        thinking_depth_value(self.thinking_depth)
    }

    /// 请求的权限模式（已校验）；`None` = 缺省 `workspace_write`。
    pub fn permission_mode_value(&self) -> Result<Option<aether_core::PermissionMode>, IpcError> {
        permission_mode_value(self.permission_mode.as_deref())
    }
}

impl CommandRequest for SessionCreateRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if let Some(runtime_id) = &self.runtime_id {
            validate::validate_identifier(runtime_id, "runtime_id")?;
        }
        validate::ensure_not_empty(&self.title, "title")?;
        ensure_max_chars(&self.title, "title", MAX_TITLE_CHARS)?;
        reject_control_chars(&self.title, "title", false)?;
        if let Some(workspace_id) = &self.workspace_id {
            if !is_ulid(workspace_id) {
                return Err(IpcError::invalid_format(
                    "workspace_id",
                    "必须是 26 位 ULID",
                ));
            }
        }
        if let Some(model) = &self.model {
            validate::validate_model(model, "model")?;
        }
        if let Some(provider_id) = &self.provider_id {
            if !is_ulid(provider_id) {
                return Err(IpcError::invalid_format("provider_id", "必须是 26 位 ULID"));
            }
        }
        if let Some(thinking_depth) = self.thinking_depth {
            validate::validate_thinking_depth(thinking_depth, "thinking_depth")?;
        }
        self.permission_mode_value()?;
        if let Some(preset_id) = &self.preset_id {
            if !is_ulid(preset_id) {
                return Err(IpcError::invalid_format("preset_id", "必须是 26 位 ULID"));
            }
        }
        if let Some(bot_id) = &self.bot_id {
            if !is_ulid(bot_id) {
                return Err(IpcError::invalid_format("bot_id", "必须是 26 位 ULID"));
            }
        }
        if self.bot_id.is_some() && self.preset_id.is_some() {
            return Err(IpcError::invalid_value(
                "bot_id 与 preset_id 只能提供其一（preset_id 为兼容入口）",
            ));
        }
        if let Some(allowed_bots) = &self.allowed_bots {
            if allowed_bots.len() > 32 {
                return Err(IpcError::out_of_range(
                    "allowed_bots",
                    "最多 32 个 Bot（会话级名册上限）",
                ));
            }
            for bot_id in allowed_bots {
                if !is_ulid(bot_id) {
                    return Err(IpcError::invalid_format(
                        "allowed_bots",
                        "每个元素必须是 26 位 ULID",
                    ));
                }
            }
        }
        Ok(())
    }
}

/// 思考深度请求值 → `u8`（0–4；越界 `out_of_range`）。
///
/// DTO 以 `i64` 承载以区分错误类别：负数/越界 → `out_of_range`；
/// 浮点/字符串在 serde 反序列化阶段即 `invalid_type`（ADR-010 B.2 校验矩阵）。
pub fn thinking_depth_value(value: Option<i64>) -> Result<Option<u8>, IpcError> {
    match value {
        Some(value) => validate::validate_thinking_depth(value, "thinking_depth").map(Some),
        None => Ok(None),
    }
}

/// 权限模式请求值 → [`aether_core::PermissionMode`]（三档枚举；非法值 → `invalid_enum`）。
pub fn permission_mode_value(
    value: Option<&str>,
) -> Result<Option<aether_core::PermissionMode>, IpcError> {
    match value {
        Some(value) => aether_core::PermissionMode::from_code(value)
            .map(Some)
            .ok_or_else(|| {
                IpcError::invalid_enum(
                    "permission_mode",
                    format!(
                        "权限模式非法（{value}）；允许值：read_only / workspace_write / danger_full_access"
                    ),
                )
            }),
        None => Ok(None),
    }
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct SessionListRequest {
    #[serde(default)]
    pub runtime_id: Option<String>,
    #[serde(default)]
    pub status: Option<SessionStatus>,
    #[serde(default)]
    pub limit: Option<u32>,
    /// M10-02/ADR-032：包含子会话（默认 `false`，避免子会话污染主列表）。
    #[serde(default)]
    pub include_children: Option<bool>,
    /// 设计 v1.1：包含工作流锚点/节点子会话（默认 `false`，普通会话列表排除两类工作流会话）。
    #[serde(default)]
    pub include_workflow: Option<bool>,
}

impl CommandRequest for SessionListRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if let Some(runtime_id) = &self.runtime_id {
            validate::validate_identifier(runtime_id, "runtime_id")?;
        }
        validate_page_limit(self.limit)
    }
}

/// 会话搜索查询上限（ADR-025 §2.1-2：≤256 字符；超限 `too_large`）。
pub const MAX_SESSION_SEARCH_CHARS: usize = 256;
/// 会话搜索分页上限（ADR-025 §2.1-2：`limit` ≤100，缺省 20）。
pub const SESSION_SEARCH_MAX_LIMIT: u32 = 100;
/// 会话搜索缺省分页（ADR-025 §2.1-2）。
pub const SESSION_SEARCH_DEFAULT_LIMIT: u32 = 20;

/// `session_search`（M7-07/ADR-025 §2.1-2）：标题 + 消息正文 FTS5 检索。
#[derive(Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct SessionSearchRequest {
    pub query: String,
    #[serde(default)]
    pub limit: Option<u32>,
    #[serde(default)]
    pub offset: Option<u64>,
}

impl SessionSearchRequest {
    /// 校验后的 limit（缺省 20；1..=100）。
    pub fn limit_value(&self) -> Result<u32, IpcError> {
        let limit = self.limit.unwrap_or(SESSION_SEARCH_DEFAULT_LIMIT);
        if limit == 0 {
            return Err(IpcError::out_of_range(
                "limit",
                "必须在 1..=100 之间（ADR-025）",
            ));
        }
        if limit > SESSION_SEARCH_MAX_LIMIT {
            return Err(IpcError::out_of_range(
                "limit",
                format!("会话搜索分页上限 {SESSION_SEARCH_MAX_LIMIT}（ADR-025）"),
            ));
        }
        Ok(limit)
    }

    /// FTS5 短语查询文本（用户输入按短语处理；不直接拼接 FTS 语法）。
    pub fn phrase(&self) -> String {
        format!("\"{}\"", self.query.trim().replace('"', "\"\""))
    }
}

impl CommandRequest for SessionSearchRequest {
    fn validate(&self) -> Result<(), IpcError> {
        let query = self.query.trim();
        if query.is_empty() {
            return Err(IpcError::invalid_value("搜索关键词不能为空或纯空白"));
        }
        if query.chars().count() > MAX_SESSION_SEARCH_CHARS {
            return Err(IpcError::too_large(
                "query",
                format!("搜索关键词上限 {MAX_SESSION_SEARCH_CHARS} 字符（ADR-025）"),
            ));
        }
        self.limit_value()?;
        Ok(())
    }
}

/// `session_rename`（M7-07/ADR-025 §2.1-3）：会话改名。
#[derive(Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct SessionRenameRequest {
    pub session_id: String,
    pub title: String,
}

impl CommandRequest for SessionRenameRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if !is_ulid(&self.session_id) {
            return Err(IpcError::invalid_format("session_id", "必须是 26 位 ULID"));
        }
        validate::ensure_not_empty(&self.title, "title")?;
        if self.title.trim().is_empty() {
            return Err(IpcError::invalid_value("标题不能为空或纯空白"));
        }
        ensure_max_chars(&self.title, "title", MAX_TITLE_CHARS)?;
        reject_control_chars(&self.title, "title", false)?;
        Ok(())
    }
}

/// `session_delete`（M7-07/ADR-025 §2.1-4）：硬删除会话（UI 二次确认 + 不可恢复提示）。
#[derive(Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct SessionDeleteRequest {
    pub session_id: String,
}

impl CommandRequest for SessionDeleteRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if !is_ulid(&self.session_id) {
            return Err(IpcError::invalid_format("session_id", "必须是 26 位 ULID"));
        }
        Ok(())
    }
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct SessionSendRequest {
    pub session_id: String,
    pub text: String,
    /// 幂等键（ADR-005）：必填 ULID；重复发送同一 `(session_id, client_msg_id)`
    /// 返回既有 message_id/run_id，核心重启后重放同样不重复。
    pub client_msg_id: String,
    /// 本次 run 的思考深度覆盖（ADR-010 决策 2：0–4；缺省 = 会话级值；
    /// 仅本次 run，不回写会话级）。
    #[serde(default)]
    pub thinking_depth: Option<i64>,
    /// 随消息附带的文件引用（M7-06/ADR-024：≤32 条；canonicalize + 可访问性校验，
    /// 失败 `artifact_path_rejected`；**引用 ≠ 预授权**，读取仍走 `fs.read` 权限门）。
    #[serde(default)]
    pub references: Vec<ReferenceEntry>,
    /// ADR-028 v0.9：旧会话补选供应商（仅 `sessions.config.aether.provider_id` 为空时
    /// 生效；已选会话再传 → `invalid_value`）。不新增命令。
    #[serde(default)]
    pub provider_id: Option<String>,
    /// ADR-028 v0.9：旧会话补选模型（`sessions.model` 空/失效/不属于时允许一次性补选；
    /// 已选且有效再传 → `invalid_value`）。
    #[serde(default)]
    pub model: Option<String>,
    /// M10-02/ADR-032：子 Agent 结果回注上下文（版本化、可 ack；≤16KiB）。
    #[serde(default)]
    pub subagent_context: Option<SubagentContextInput>,
    /// M10-05/ADR-035：随消息发送的附件 id（≤8；归属/存在/能力门在核心校验；
    /// 不支持时返回 `attachment_type_unsupported`，不创建 run）。
    #[serde(default)]
    pub attachments: Option<Vec<String>>,
    /// M10-07/ADR-037：调用方优先级（−100…100；缺省 0；只影响排队顺序）。
    #[serde(default)]
    pub priority: Option<i64>,
    /// ADR-043 D-043-13：`session.send.timeout_ms` 已删除；旧客户端字段忽略
    /// （不参与校验/调度，且不进入 `types.ts` / `command-manifest.json`）。
    #[serde(default)]
    #[specta(skip)]
    pub timeout_ms: Option<i64>,
    /// M10-07/ADR-037：最大尝试次数（1–5；缺省 1 = 自动重试关闭）。
    #[serde(default)]
    pub max_attempts: Option<i64>,
}

/// `session.send.subagent_context` 请求体（D6；ADR-032 v1.2）。
#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct SubagentContextInput {
    pub version: i64,
    pub block: String,
    #[serde(default)]
    pub mode: Option<String>,
}

/// 引用条目（D6 `session.send.references` 载荷形态；ADR-024 附录 A-3）。
#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct ReferenceEntry {
    pub path: String,
    /// `file` / `directory`（未知值 → `invalid_enum`）。
    pub kind: String,
}

/// 单次 `session.send` 引用条数上限（ADR-024 §2.1-5：≤32 条）。
pub const MAX_SESSION_REFERENCES: usize = 32;

impl SessionSendRequest {
    /// M10-07/ADR-037（ADR-043 修订）：归一调度选项（缺省 priority=0 / max_attempts=1；
    /// 无 run 墙钟超时字段）。
    pub fn schedule_options(&self) -> aether_control::RunScheduleOptions {
        aether_control::RunScheduleOptions {
            priority: self.priority.unwrap_or(0) as i32,
            max_attempts: u32::try_from(self.max_attempts.unwrap_or(1)).unwrap_or(1),
        }
    }

    /// 请求的思考深度覆盖（已校验）；`None` = 缺省（应用会话级值）。
    pub fn thinking_depth_value(&self) -> Result<Option<u8>, IpcError> {
        thinking_depth_value(self.thinking_depth)
    }

    /// M10-02/ADR-032：解析 `subagent_context`（版本 >0、块 ≤16KiB、mode 枚举）。
    pub fn subagent_context_value(&self) -> Result<Option<aether_core::SubagentContext>, IpcError> {
        let Some(input) = &self.subagent_context else {
            return Ok(None);
        };
        if input.version < 1 {
            return Err(IpcError::out_of_range(
                "subagent_context.version",
                "必须 >= 1（父会话单调版本）",
            ));
        }
        if input.block.len() > aether_core::SUBAGENT_CONTEXT_MAX_BYTES {
            return Err(IpcError::too_large(
                "subagent_context.block",
                format!(
                    "注入块上限 {} 字节（ADR-032）",
                    aether_core::SUBAGENT_CONTEXT_MAX_BYTES
                ),
            ));
        }
        let mode = match input.mode.as_deref() {
            None => aether_core::SubagentDeliveryMode::MessageAppend,
            Some(code) => aether_core::SubagentDeliveryMode::from_code(code).ok_or_else(|| {
                IpcError::invalid_enum(
                    "subagent_context.mode",
                    "允许值：message_append / origin_fork / system_replace",
                )
            })?,
        };
        let version = u64::try_from(input.version)
            .map_err(|_| IpcError::out_of_range("subagent_context.version", "必须为非负整数"))?;
        Ok(Some(aether_core::SubagentContext {
            version,
            block: input.block.clone(),
            mode,
        }))
    }

    /// 解析引用条目为内核形态（canonicalize 后再取一次；与 `validate` 同口径）。
    ///
    /// 返回的顺序与请求一致；`kind` 使用请求声明的值（探测到的文件/目录形态仅作
    /// 可访问性校验，不覆盖用户声明语义）。
    pub fn resolved_references(&self) -> Result<Vec<aether_core::MessageReference>, IpcError> {
        let mut resolved = Vec::with_capacity(self.references.len());
        for entry in &self.references {
            let artifact = path::validate_artifact_path(&entry.path)?;
            let kind = aether_core::ReferenceKind::from_code(&entry.kind).ok_or_else(|| {
                IpcError::invalid_enum(
                    "references[].kind",
                    format!("引用类型非法（{}）；合法值：file / directory", entry.kind),
                )
            })?;
            resolved.push(aether_core::MessageReference {
                path: artifact.canonical.to_string_lossy().into_owned(),
                kind,
            });
        }
        Ok(resolved)
    }
}

impl CommandRequest for SessionSendRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if !is_ulid(&self.session_id) {
            return Err(IpcError::invalid_format("session_id", "必须是 26 位 ULID"));
        }
        ensure_max_bytes(&self.text, "text", MAX_MESSAGE_BYTES)?;
        reject_control_chars(&self.text, "text", true)?;
        if !is_ulid(&self.client_msg_id) {
            return Err(IpcError::invalid_format(
                "client_msg_id",
                "必须是 26 位 ULID（ADR-005 幂等键，必填）",
            ));
        }
        if let Some(thinking_depth) = self.thinking_depth {
            validate::validate_thinking_depth(thinking_depth, "thinking_depth")?;
        }
        if let Some(provider_id) = &self.provider_id {
            if !is_ulid(provider_id) {
                return Err(IpcError::invalid_format("provider_id", "必须是 26 位 ULID"));
            }
        }
        // M10-07/ADR-037：调度选项（越界 → out_of_range；不落库、不调用后端）。
        if let Some(priority) = self.priority {
            if !(-100..=100).contains(&priority) {
                return Err(IpcError::out_of_range(
                    "priority",
                    "必须在 -100..=100 之间（ADR-037）",
                ));
            }
        }
        // ADR-043：旧客户端 `timeout_ms` 忽略（不校验、不调度）。
        if let Some(max_attempts) = self.max_attempts {
            if !(1..=5).contains(&max_attempts) {
                return Err(IpcError::out_of_range(
                    "max_attempts",
                    "必须在 1..=5 之间（ADR-037）",
                ));
            }
        }
        if let Some(model) = &self.model {
            validate::validate_model(model, "model")?;
        }
        if self.references.len() > MAX_SESSION_REFERENCES {
            return Err(IpcError::too_large(
                "references",
                format!(
                    "引用条数超过上限 {MAX_SESSION_REFERENCES}（当前 {}）",
                    self.references.len()
                ),
            ));
        }
        for entry in &self.references {
            if entry.kind.is_empty() || aether_core::ReferenceKind::from_code(&entry.kind).is_none()
            {
                return Err(IpcError::invalid_enum(
                    "references[].kind",
                    format!("引用类型非法（{}）；合法值：file / directory", entry.kind),
                ));
            }
            // 路径 canonicalize + 可访问性校验（失败 `artifact_path_rejected`）。
            path::validate_artifact_path(&entry.path)?;
        }
        self.subagent_context_value()?;
        if let Some(attachments) = &self.attachments {
            if attachments.len() > aether_core::ATTACHMENT_MAX_PER_MESSAGE {
                return Err(IpcError::too_large(
                    "attachments",
                    format!(
                        "单条消息附件上限 {} 个（实际 {}）",
                        aether_core::ATTACHMENT_MAX_PER_MESSAGE,
                        attachments.len()
                    ),
                ));
            }
            let mut seen = std::collections::BTreeSet::new();
            for attachment_id in attachments {
                if !is_ulid(attachment_id) {
                    return Err(IpcError::invalid_format(
                        "attachments[]",
                        "附件 id 必须是 26 位 ULID",
                    ));
                }
                if !seen.insert(attachment_id) {
                    return Err(IpcError::invalid_value("attachments[] 不允许重复附件 id"));
                }
            }
        }
        Ok(())
    }
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct SessionIdRequest {
    pub session_id: String,
}

impl SessionIdRequest {
    fn validate_session_id(&self) -> Result<(), IpcError> {
        if !is_ulid(&self.session_id) {
            return Err(IpcError::invalid_format("session_id", "必须是 26 位 ULID"));
        }
        Ok(())
    }
}

impl CommandRequest for SessionIdRequest {
    fn validate(&self) -> Result<(), IpcError> {
        self.validate_session_id()
    }
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct MessagesPageRequest {
    pub session_id: String,
    #[serde(default)]
    pub last_seq: Option<u64>,
    #[serde(default)]
    pub limit: Option<u32>,
    /// 响应预算（ADR-009 §9：64KiB–1.5MiB，缺省 1MiB）。
    #[serde(default)]
    pub max_bytes: Option<u32>,
    /// 不透明游标（仅 events 补读流；与 `last_seq` 互斥）。
    #[serde(default)]
    pub next_cursor: Option<String>,
}

impl CommandRequest for MessagesPageRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if !is_ulid(&self.session_id) {
            return Err(IpcError::invalid_format("session_id", "必须是 26 位 ULID"));
        }
        validate_page_limit(self.limit)?;
        cursor::validate_max_bytes(self.max_bytes, "max_bytes")?;
        if let Some(token) = &self.next_cursor {
            if self.last_seq.is_some() {
                return Err(IpcError::at_field(
                    IpcErrorCode::InvalidValue,
                    "next_cursor",
                    "next_cursor 与 last_seq 互斥（游标已包含续读位置）",
                ));
            }
            cursor::validate_cursor(token, cursor::STREAM_EVENTS)?;
        }
        Ok(())
    }
}

/// `ref_pick`（ADR-010 决策 1）：引用选择器 kind（文件 / 目录）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, serde::Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum RefPickKind {
    File,
    Directory,
    Save,
}

/// `ref_pick`：`{ kind, default_name? }` 严格解析（未知 kind → `invalid_enum`；未知成员拒绝）。
///
/// Rust 侧系统选择器（复用 `DirectoryPicker` 抽象并扩展文件选择；E2E 注入替身），
/// **不新增 WebView capability 权限面**（与 `startup_pick_target` 先例一致）；
/// `save` 仅由 Electron 壳用原生“另存为”对话框处理（`default_name` 仅作建议文件名）。
#[derive(Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct RefPickRequest {
    pub kind: RefPickKind,
    #[serde(default)]
    pub default_name: Option<String>,
}

impl CommandRequest for RefPickRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if let Some(name) = &self.default_name {
            if self.kind != RefPickKind::Save {
                return Err(IpcError::invalid_value(
                    "default_name 仅可用于 kind=save",
                ));
            }
            ensure_not_empty(name, "default_name")?;
            ensure_max_chars(name, "default_name", 255)?;
            reject_control_chars(name, "default_name", false)?;
            if name.contains('/') || name.contains('\\') || name == "." || name == ".." {
                return Err(IpcError::invalid_value(
                    "default_name 必须是不含路径分隔符的文件名",
                ));
            }
        }
        Ok(())
    }
}

/// `artifacts_list`（ADR-010）：会话引用清单（按 `created_at` 升序）。
#[derive(Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct ArtifactsListRequest {
    pub session_id: String,
}

impl CommandRequest for ArtifactsListRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if !is_ulid(&self.session_id) {
            return Err(IpcError::invalid_format("session_id", "必须是 26 位 ULID"));
        }
        Ok(())
    }
}

/// `artifact_add`（ADR-010）：canonicalize + 可访问性检查在
/// [`path::validate_artifact_path`]（命令层执行；失败 `artifact_path_rejected`）。
#[derive(Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct ArtifactAddRequest {
    pub session_id: String,
    pub path: String,
}

impl ArtifactAddRequest {
    /// 引用路径的规范化与 kind/大小探测结果（命令层在调用后端前完成，失败即拒绝）。
    pub fn resolve_path(&self) -> Result<path::ArtifactPath, IpcError> {
        path::validate_artifact_path(&self.path)
    }
}

impl CommandRequest for ArtifactAddRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if !is_ulid(&self.session_id) {
            return Err(IpcError::invalid_format("session_id", "必须是 26 位 ULID"));
        }
        ensure_not_empty(&self.path, "path")?;
        ensure_max_chars(&self.path, "path", MAX_PATH_CHARS)
    }
}

/// `artifact_remove`（ADR-010）：不存在 → 幂等 `{ removed: false }`（不新增错误码）。
#[derive(Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct ArtifactRemoveRequest {
    pub session_id: String,
    pub artifact_id: String,
}

impl CommandRequest for ArtifactRemoveRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if !is_ulid(&self.session_id) {
            return Err(IpcError::invalid_format("session_id", "必须是 26 位 ULID"));
        }
        if !is_ulid(&self.artifact_id) {
            return Err(IpcError::invalid_format("artifact_id", "必须是 26 位 ULID"));
        }
        Ok(())
    }
}

/// `attachment_add`（M10-05/ADR-035 D-035-3）：`source_path` 由选择器/拖拽提供，
/// 核心 canonicalize + 读取 + 魔数校验 + 哈希；`kind` 缺省/`image`（当前仅图像）。
#[derive(Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct AttachmentAddRequest {
    pub session_id: String,
    pub source_path: String,
    #[serde(default)]
    pub kind: Option<String>,
}

impl AttachmentAddRequest {
    /// `kind` 校验（当前仅 `image`；未提供视为 `image`）。
    pub fn kind_value(&self) -> Result<&'static str, IpcError> {
        match self.kind.as_deref() {
            None | Some("image") => Ok("image"),
            Some(other) => Err(IpcError::invalid_enum(
                "kind",
                format!("附件类型非法（{other}）；当前仅支持 image"),
            )),
        }
    }
}

impl CommandRequest for AttachmentAddRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if !is_ulid(&self.session_id) {
            return Err(IpcError::invalid_format("session_id", "必须是 26 位 ULID"));
        }
        ensure_not_empty(&self.source_path, "source_path")?;
        ensure_max_chars(&self.source_path, "source_path", MAX_PATH_CHARS)?;
        if self.source_path.contains('\0') {
            return Err(IpcError::invalid_value("source_path 包含 NUL 字符"));
        }
        self.kind_value()?;
        Ok(())
    }
}

/// `attachment_list`（M10-05/ADR-035 D-035-3）：只返回元数据，按 `created_at` 升序。
#[derive(Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct AttachmentListRequest {
    pub session_id: String,
}

impl CommandRequest for AttachmentListRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if !is_ulid(&self.session_id) {
            return Err(IpcError::invalid_format("session_id", "必须是 26 位 ULID"));
        }
        Ok(())
    }
}

/// `attachment_remove`（M10-05/ADR-035 D-035-3）：幂等；不存在 → `{ removed: false }`。
#[derive(Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct AttachmentRemoveRequest {
    pub attachment_id: String,
}

impl CommandRequest for AttachmentRemoveRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if !is_ulid(&self.attachment_id) {
            return Err(IpcError::invalid_format(
                "attachment_id",
                "必须是 26 位 ULID",
            ));
        }
        Ok(())
    }
}

/// 供应商类型（ADR-010 决策 3：应用层枚举校验，不加 CHECK；创建后不可改）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, serde::Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum ProviderType {
    Anthropic,
    Openai,
    Deepseek,
    Google,
    Custom,
    /// ADR-041：多厂商模型网关（OpenCode Go / Zen 等），端点按类型模板派生。
    Opencode,
}

/// 供应商名称上限（ADR-010 附录 B.1：≤128 字符）。
pub const MAX_PROVIDER_NAME_CHARS: usize = 128;
/// Base URL 上限（ADR-010 附录 B.1：≤2048 字符）。
pub const MAX_PROVIDER_BASE_URL_CHARS: usize = 2048;
/// API Key 明文上限（ADR-010 附录 B.1：非空 ≤8192 字符；仅传输，不落库）。
pub const MAX_API_KEY_CHARS: usize = 8192;

/// `providers_list`（ADR-010）：无参数命令；`null`/缺省/空对象合法，任何成员拒绝。
#[derive(Debug, Default, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct ProvidersListRequest {}

impl CommandRequest for ProvidersListRequest {}

/// `provider_create`（ADR-010 决策 3）：`api_key` 明文仅传输（核心写 keyring）。
#[derive(Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct ProviderCreateRequest {
    pub name: String,
    #[serde(rename = "type")]
    pub provider_type: ProviderType,
    #[serde(default)]
    pub base_url: Option<String>,
    /// ADR-028：协议端点（`anthropic`/`openai`/`google`/`dsh` → base URL）。
    #[serde(default)]
    pub endpoints: Option<BTreeMap<String, String>>,
    #[serde(default)]
    pub api_key: Option<String>,
    pub enabled: bool,
}

impl CommandRequest for ProviderCreateRequest {
    fn validate(&self) -> Result<(), IpcError> {
        validate_provider_name(&self.name)?;
        if let Some(base_url) = &self.base_url {
            if !base_url.is_empty() {
                validate_provider_base_url(base_url)?;
            }
        }
        if self.provider_type == ProviderType::Custom
            && !self
                .base_url
                .as_deref()
                .is_some_and(|value| !value.is_empty())
        {
            return Err(IpcError::missing_field("base_url"));
        }
        if let Some(api_key) = &self.api_key {
            validate_api_key(api_key)?;
        }
        if let Some(endpoints) = &self.endpoints {
            validate_provider_endpoints(endpoints)?;
        }
        Ok(())
    }
}

/// `provider_update`（ADR-010 决策 3）：整体更新；`type` 不可改；
/// `api_key` 三态（缺省=不变、空串=清除、非空=覆盖）；`base_url` 缺省=不变、空串=清除。
#[derive(Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct ProviderUpdateRequest {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub base_url: Option<String>,
    /// ADR-028：`None` = 不变；`Some(map)` = 整体替换（`{}` 清除）。
    #[serde(default)]
    pub endpoints: Option<BTreeMap<String, String>>,
    #[serde(default)]
    pub api_key: Option<String>,
    pub enabled: bool,
}

impl CommandRequest for ProviderUpdateRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if !is_ulid(&self.id) {
            return Err(IpcError::invalid_format("id", "必须是 26 位 ULID"));
        }
        validate_provider_name(&self.name)?;
        if let Some(base_url) = &self.base_url {
            if !base_url.is_empty() {
                validate_provider_base_url(base_url)?;
            }
        }
        if let Some(api_key) = &self.api_key {
            validate_api_key(api_key)?;
        }
        if let Some(endpoints) = &self.endpoints {
            validate_provider_endpoints(endpoints)?;
        }
        Ok(())
    }
}

/// `provider_delete`（ADR-010 决策 3）：内置拒绝（`builtin_provider_undeletable`）。
#[derive(Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct ProviderDeleteRequest {
    pub id: String,
}

impl CommandRequest for ProviderDeleteRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if !is_ulid(&self.id) {
            return Err(IpcError::invalid_format("id", "必须是 26 位 ULID"));
        }
        Ok(())
    }
}

/// `provider_toggle`（ADR-010 决策 3）：快速启用/停用（内置可停用）。
#[derive(Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct ProviderToggleRequest {
    pub id: String,
    pub enabled: bool,
}

impl CommandRequest for ProviderToggleRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if !is_ulid(&self.id) {
            return Err(IpcError::invalid_format("id", "必须是 26 位 ULID"));
        }
        Ok(())
    }
}

/// `provider_model_add`（ADR-010 决策 3）：新增模型（默认启用）；
/// 重复 `(provider_id, model_id)` → `invalid_value`。
#[derive(Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct ProviderModelAddRequest {
    pub provider_id: String,
    pub model_id: String,
    pub display_name: String,
}

impl CommandRequest for ProviderModelAddRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if !is_ulid(&self.provider_id) {
            return Err(IpcError::invalid_format("provider_id", "必须是 26 位 ULID"));
        }
        validate::validate_model(&self.model_id, "model_id")?;
        ensure_not_empty(&self.display_name, "display_name")?;
        ensure_max_chars(&self.display_name, "display_name", MAX_PROVIDER_NAME_CHARS)?;
        reject_control_chars(&self.display_name, "display_name", false)
    }
}

/// `provider_model_toggle`（ADR-010 决策 3）：模型启用/停用；不存在 →
/// `provider_model_not_found`。
#[derive(Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct ProviderModelToggleRequest {
    pub provider_id: String,
    pub model_id: String,
    pub enabled: bool,
}

impl CommandRequest for ProviderModelToggleRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if !is_ulid(&self.provider_id) {
            return Err(IpcError::invalid_format("provider_id", "必须是 26 位 ULID"));
        }
        validate::validate_model(&self.model_id, "model_id")
    }
}

fn validate_provider_name(name: &str) -> Result<(), IpcError> {
    ensure_not_empty(name, "name")?;
    ensure_max_chars(name, "name", MAX_PROVIDER_NAME_CHARS)?;
    reject_control_chars(name, "name", false)
}

/// M7-06/ADR-024：供应商连通性测试（`provider_test`）。
///
/// `api_key` 可选：表单中尚未保存的密钥仅本次请求使用（不落库、不写 keychain），
/// 便于「输入即可测试」；缺省时使用供应商已保存的 `api_key_ref`。
#[derive(Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct ProviderTestRequest {
    pub provider_id: String,
    #[serde(default)]
    pub api_key: Option<String>,
}

impl CommandRequest for ProviderTestRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if !is_ulid(&self.provider_id) {
            return Err(IpcError::invalid_format("provider_id", "必须是 26 位 ULID"));
        }
        if let Some(api_key) = &self.api_key {
            validate_api_key(api_key)?;
        }
        Ok(())
    }
}

/// M7-06/ADR-024：从供应商获取模型列表（`provider_models_fetch`）。
///
/// `api_key` 可选语义同 [`ProviderTestRequest`]（仅本次请求使用的草稿密钥）。
#[derive(Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct ProviderModelsFetchRequest {
    pub provider_id: String,
    #[serde(default)]
    pub api_key: Option<String>,
}

impl CommandRequest for ProviderModelsFetchRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if !is_ulid(&self.provider_id) {
            return Err(IpcError::invalid_format("provider_id", "必须是 26 位 ULID"));
        }
        if let Some(api_key) = &self.api_key {
            validate_api_key(api_key)?;
        }
        Ok(())
    }
}

/// Base URL 格式（ADR-010 附录 B.1：`https?://` 前缀、≤2048 字符）。
fn validate_provider_base_url(base_url: &str) -> Result<(), IpcError> {
    ensure_max_chars(base_url, "base_url", MAX_PROVIDER_BASE_URL_CHARS)?;
    if !(base_url.starts_with("http://") || base_url.starts_with("https://")) {
        return Err(IpcError::invalid_format(
            "base_url",
            "必须以 http:// 或 https:// 开头",
        ));
    }
    reject_control_chars(base_url, "base_url", false)
}

/// ADR-028：协议端点映射校验（仅允许已知协议；值必须为 HTTP(S) URL）。
fn validate_provider_endpoints(endpoints: &BTreeMap<String, String>) -> Result<(), IpcError> {
    if endpoints.len() > 8 {
        return Err(IpcError::invalid_value("endpoints 最多 8 项"));
    }
    for (protocol, url) in endpoints {
        if !matches!(protocol.as_str(), "anthropic" | "openai" | "google" | "dsh") {
            return Err(IpcError::invalid_enum(
                "endpoints",
                format!("未知协议端点：{protocol}"),
            ));
        }
        if url.trim().is_empty() {
            continue;
        }
        ensure_max_chars(url, "endpoints", MAX_PROVIDER_BASE_URL_CHARS)?;
        if !(url.starts_with("http://") || url.starts_with("https://")) {
            return Err(IpcError::invalid_format(
                "endpoints",
                format!("协议 {protocol} 的端点必须以 http:// 或 https:// 开头"),
            ));
        }
        reject_control_chars(url, "endpoints", false)?;
    }
    Ok(())
}

/// API Key 明文（仅传输）：非空时 ≤8192 字符（`too_large`）；拒绝控制字符。
fn validate_api_key(api_key: &str) -> Result<(), IpcError> {
    if api_key.is_empty() {
        return Ok(());
    }
    ensure_max_chars(api_key, "api_key", MAX_API_KEY_CHARS)?;
    reject_control_chars(api_key, "api_key", false)
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct PermissionsPendingRequest {
    #[serde(default)]
    pub session_id: Option<String>,
}

impl CommandRequest for PermissionsPendingRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if let Some(session_id) = &self.session_id {
            if !is_ulid(session_id) {
                return Err(IpcError::invalid_format("session_id", "必须是 26 位 ULID"));
            }
        }
        Ok(())
    }
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct PermissionResolveRequest {
    pub request_id: String,
    pub decision: PermissionDecision,
}

impl CommandRequest for PermissionResolveRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if !is_ulid(&self.request_id) {
            return Err(IpcError::invalid_format("request_id", "必须是 26 位 ULID"));
        }
        Ok(())
    }
}

/// M6-01/ADR-014 决策 3：会话级权限模式设置（`session_permission_mode_set`）。
#[derive(Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct SessionPermissionModeSetRequest {
    pub session_id: String,
    pub permission_mode: String,
}

impl SessionPermissionModeSetRequest {
    /// 请求的权限模式（三档枚举；非法值 → `invalid_enum`）。
    pub fn permission_mode_value(&self) -> Result<aether_core::PermissionMode, IpcError> {
        permission_mode_value(Some(&self.permission_mode))?.ok_or_else(|| {
            IpcError::invalid_enum("permission_mode", "权限模式不得为空（三档枚举必填）")
        })
    }
}

impl CommandRequest for SessionPermissionModeSetRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if !is_ulid(&self.session_id) {
            return Err(IpcError::invalid_format("session_id", "必须是 26 位 ULID"));
        }
        self.permission_mode_value()?;
        Ok(())
    }
}

/// M6-01/ADR-019：规则名上限（ADR-019 附录 A-1：≤64 字符）。
pub const MAX_RULE_NAME_CHARS: usize = 64;

/// M6-01/ADR-019：权限规则目标长度上限（path 类按路径上限）。
pub const MAX_RULE_TARGET_CHARS: usize = MAX_PATH_CHARS;

/// 规则资源白名单（`permission_rules.resource` CHECK 枚举）。
pub const RULE_RESOURCES: &[&str] = &["fs.read", "fs.write", "exec", "net"];
/// 规则动作白名单（`permission_rules.action` CHECK 枚举）。
pub const RULE_ACTIONS: &[&str] = &["read", "write", "exec", "connect"];
/// 规则目标类型白名单（`permission_rules.target_kind` CHECK 枚举）。
pub const RULE_TARGET_KINDS: &[&str] = &["path", "command", "host", "any"];
/// 规则决议白名单（`permission_rules.decision` CHECK 枚举；规则不产生 `ask`）。
pub const RULE_DECISIONS: &[&str] = &["allow", "deny"];

/// 规则 `resource × target_kind` 兼容矩阵（ADR-019 附录 A-1 硬口径；非法组合 → `invalid_enum`）。
pub fn rule_target_kind_allowed(resource: &str, target_kind: &str) -> bool {
    match resource {
        "fs.read" | "fs.write" => matches!(target_kind, "path" | "any"),
        "exec" => matches!(target_kind, "command" | "any"),
        "net" => matches!(target_kind, "host" | "any"),
        _ => false,
    }
}

fn ensure_enum(value: &str, field: &str, allowed: &[&str]) -> Result<(), IpcError> {
    if !allowed.contains(&value) {
        return Err(IpcError::invalid_enum(
            field,
            format!("取值非法（{value}）；允许值：{}", allowed.join(" / ")),
        ));
    }
    Ok(())
}

fn validate_rule_name(value: &str) -> Result<(), IpcError> {
    ensure_not_empty(value, "name")?;
    ensure_max_chars(value, "name", MAX_RULE_NAME_CHARS)?;
    reject_control_chars(value, "name", false)
}

fn validate_rule_target_field(value: &str) -> Result<(), IpcError> {
    ensure_max_chars(value, "target", MAX_RULE_TARGET_CHARS)
}

/// M6-01/ADR-018：`rules_list`（无参数）。
#[derive(Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct RulesListRequest {}

impl CommandRequest for RulesListRequest {}

/// M6-01/ADR-019：`rule_add` 参数（`{ name, resource, action, target_kind, target?, decision, priority? }`）。
#[derive(Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct RuleAddRequest {
    pub name: String,
    pub resource: String,
    pub action: String,
    pub target_kind: String,
    #[serde(default)]
    pub target: Option<String>,
    pub decision: String,
    #[serde(default)]
    pub priority: Option<i64>,
}

impl RuleAddRequest {
    pub fn priority_value(&self) -> Result<i64, IpcError> {
        match self.priority {
            Some(value) if !(0..=100).contains(&value) => Err(IpcError::out_of_range(
                "priority",
                format!("priority 必须在 0..=100 之间，传入 {value}"),
            )),
            Some(value) => Ok(value),
            None => Ok(0),
        }
    }
}

impl CommandRequest for RuleAddRequest {
    fn validate(&self) -> Result<(), IpcError> {
        validate_rule_name(&self.name)?;
        ensure_enum(&self.resource, "resource", RULE_RESOURCES)?;
        ensure_enum(&self.action, "action", RULE_ACTIONS)?;
        ensure_enum(&self.target_kind, "target_kind", RULE_TARGET_KINDS)?;
        ensure_enum(&self.decision, "decision", RULE_DECISIONS)?;
        if !rule_target_kind_allowed(&self.resource, &self.target_kind) {
            return Err(IpcError::invalid_enum(
                "target_kind",
                format!(
                    "resource={} 不接受 target_kind={}（ADR-019 兼容矩阵）",
                    self.resource, self.target_kind
                ),
            ));
        }
        if let Some(target) = &self.target {
            validate_rule_target_field(target)?;
        }
        self.priority_value()?;
        Ok(())
    }
}

/// M6-01/ADR-019：`rule_update` 参数（至少 1 个变更字段；`rule_id` 存在性由后端判定）。
#[derive(Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct RuleUpdateRequest {
    pub rule_id: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub resource: Option<String>,
    #[serde(default)]
    pub action: Option<String>,
    #[serde(default)]
    pub target_kind: Option<String>,
    #[serde(default)]
    pub target: Option<String>,
    #[serde(default)]
    pub decision: Option<String>,
    #[serde(default)]
    pub priority: Option<i64>,
}

impl RuleUpdateRequest {
    /// 是否至少提供 1 个变更字段。
    pub fn has_changes(&self) -> bool {
        self.name.is_some()
            || self.resource.is_some()
            || self.action.is_some()
            || self.target_kind.is_some()
            || self.target.is_some()
            || self.decision.is_some()
            || self.priority.is_some()
    }
}

impl CommandRequest for RuleUpdateRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if !is_ulid(&self.rule_id) {
            return Err(IpcError::invalid_format("rule_id", "必须是 26 位 ULID"));
        }
        if !self.has_changes() {
            return Err(IpcError::invalid_value(
                "rule_update 至少需要 1 个变更字段（name/resource/action/target_kind/target/decision/priority）",
            ));
        }
        if let Some(name) = &self.name {
            validate_rule_name(name)?;
        }
        if let Some(resource) = &self.resource {
            ensure_enum(resource, "resource", RULE_RESOURCES)?;
        }
        if let Some(action) = &self.action {
            ensure_enum(action, "action", RULE_ACTIONS)?;
        }
        if let Some(target_kind) = &self.target_kind {
            ensure_enum(target_kind, "target_kind", RULE_TARGET_KINDS)?;
        }
        if let Some(decision) = &self.decision {
            ensure_enum(decision, "decision", RULE_DECISIONS)?;
        }
        if let Some(target) = &self.target {
            validate_rule_target_field(target)?;
        }
        if let Some(value) = self.priority {
            if !(0..=100).contains(&value) {
                return Err(IpcError::out_of_range(
                    "priority",
                    format!("priority 必须在 0..=100 之间，传入 {value}"),
                ));
            }
        }
        Ok(())
    }
}

/// M6-01/ADR-019：`rule_delete` 参数。
#[derive(Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct RuleDeleteRequest {
    pub rule_id: String,
}

impl CommandRequest for RuleDeleteRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if !is_ulid(&self.rule_id) {
            return Err(IpcError::invalid_format("rule_id", "必须是 26 位 ULID"));
        }
        Ok(())
    }
}

/// M6-01/ADR-019：`rule_toggle` 参数。
#[derive(Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct RuleToggleRequest {
    pub rule_id: String,
    pub enabled: bool,
}

impl CommandRequest for RuleToggleRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if !is_ulid(&self.rule_id) {
            return Err(IpcError::invalid_format("rule_id", "必须是 26 位 ULID"));
        }
        Ok(())
    }
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct SettingsGetRequest {
    pub key: String,
}

impl CommandRequest for SettingsGetRequest {
    fn validate(&self) -> Result<(), IpcError> {
        validate_settings_key(&self.key)
    }
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct SettingsSetRequest {
    pub key: String,
    pub value: crate::json_payload::JsonPayload,
}

impl CommandRequest for SettingsSetRequest {
    fn validate(&self) -> Result<(), IpcError> {
        validate_settings_key(&self.key)?;
        ensure_value_size(&self.value.0, "value", MAX_SETTING_VALUE_BYTES)?;
        if self.key == "extensions.catalog_url" {
            match &self.value.0 {
                serde_json::Value::Null => {}
                serde_json::Value::String(url) if url.is_empty() || url.starts_with("https://") => {}
                _ => {
                    return Err(IpcError::invalid_value(
                        "extensions.catalog_url 必须为 HTTPS URL 或空值",
                    ));
                }
            }
        }
        Ok(())
    }
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct BackupCreateRequest {
    #[serde(default)]
    pub label: Option<String>,
    /// 外部目标目录（D13：经系统目录选择器选择；缺省 = 应用 `backups` 目录）。
    /// 命令层 canonicalize（绝对路径 + 存在目录）后传入后端；空间校验在后端执行。
    #[serde(default)]
    pub target_dir: Option<String>,
    /// M5-03/ADR-020：口令加密模式（显式可选；仅传输，不落盘、不入日志/诊断/导出）。
    #[serde(default)]
    pub passphrase: Option<String>,
}

impl BackupCreateRequest {
    /// 外部目标目录的规范化结果（缺省来源为 `None`）。
    pub fn canonical_target_dir(&self) -> Result<Option<std::path::PathBuf>, IpcError> {
        match &self.target_dir {
            Some(target_dir) => path::validate_backup_target_dir(target_dir).map(Some),
            None => Ok(None),
        }
    }

    /// 口令（已校验）包装（M5-03；`None` = 缺省主密钥模式/未加密）。
    pub fn passphrase_value(&self) -> Option<aether_security::SecretValue> {
        self.passphrase
            .as_deref()
            .filter(|value| !value.is_empty())
            .map(aether_security::SecretValue::new)
    }
}

impl CommandRequest for BackupCreateRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if let Some(label) = &self.label {
            ensure_not_empty(label, "label")?;
            ensure_max_chars(label, "label", MAX_LABEL_CHARS)?;
            reject_control_chars(label, "label", false)?;
        }
        if let Some(target_dir) = &self.target_dir {
            ensure_not_empty(target_dir, "target_dir")?;
        }
        if let Some(passphrase) = &self.passphrase {
            ensure_not_empty(passphrase, "passphrase")?;
            ensure_max_chars(passphrase, "passphrase", MAX_PASSPHRASE_CHARS)?;
            reject_control_chars(passphrase, "passphrase", false)?;
        }
        Ok(())
    }
}

/// `backup_list`（ADR-004）：无参数命令；非空成员一律拒绝。
#[derive(Debug, Default, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct BackupListRequest {}

impl CommandRequest for BackupListRequest {}

/// `health`（ADR-007 决策 1）：无参数命令（严格解析：任何成员拒绝）。
///
/// 仅本地 IPC 查询：不落库、不产生事件；返回 `HealthReport`
/// （`storage_state` / `write_queue_depth` / `runtimes` 摘要 / `ts`）。
#[derive(Debug, Default, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct HealthRequest {}

impl CommandRequest for HealthRequest {}

/// `queue_list`（M10-07/ADR-037 D-037-5）：队列位置/等待原因/优先级可观测。
#[derive(Debug, Default, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct QueueListRequest {
    /// 仅返回该会话的排队项（缺省 = 全量）。
    #[serde(default)]
    pub session_id: Option<String>,
    /// 单页条数（1–100；缺省 100）。
    #[serde(default)]
    pub limit: Option<i64>,
    /// 偏移（≥0；缺省 0）。
    #[serde(default)]
    pub offset: Option<i64>,
}

impl QueueListRequest {
    pub fn limit_value(&self) -> Result<usize, IpcError> {
        let limit = usize::try_from(self.limit.unwrap_or(100))
            .map_err(|_| IpcError::out_of_range("limit", "必须是 1..=100"))?;
        if !(1..=100).contains(&limit) {
            return Err(IpcError::out_of_range("limit", "必须是 1..=100"));
        }
        Ok(limit)
    }

    pub fn offset_value(&self) -> Result<usize, IpcError> {
        usize::try_from(self.offset.unwrap_or(0))
            .map_err(|_| IpcError::out_of_range("offset", "必须 >= 0"))
    }
}

impl CommandRequest for QueueListRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if let Some(session_id) = &self.session_id {
            if !is_ulid(session_id) {
                return Err(IpcError::invalid_format("session_id", "必须是 26 位 ULID"));
            }
        }
        self.limit_value()?;
        self.offset_value()?;
        Ok(())
    }
}

/// 备份来源（ADR-004 `backup_restore`）：内部备份 id 枚举 或 外部 `.db` 路径。
#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub enum BackupSource {
    /// 内部备份 id（`backups` 表白名单，仅 ULID 格式层校验；存在性由后端判定）。
    Internal { id: String },
    /// 外部 `.db` 路径（canonicalize + 存在性 + 后缀，D13 七步第一步）。
    External { path: String },
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct BackupRestoreRequest {
    pub source: BackupSource,
    /// M5-03/ADR-020：口令模式产物的恢复口令（显式可选；仅传输，不落盘、不入日志）。
    #[serde(default)]
    pub passphrase: Option<String>,
}

impl BackupRestoreRequest {
    /// 外部候选路径的规范化结果（内部来源为 `None`）。
    ///
    /// ADR-039 D-039-5 §4：接受含 `manifest.json` 的备份集目录或 `manifest.json` 文件；
    /// 旧 `.db`/`.aebk` 单文件拒绝（`validate_external_backup_set`）。
    pub fn canonical_external_path(&self) -> Result<Option<std::path::PathBuf>, IpcError> {
        match &self.source {
            BackupSource::Internal { .. } => Ok(None),
            BackupSource::External { path } => path::validate_external_backup_set(path).map(Some),
        }
    }

    /// 口令（已校验）包装（M5-03；`None` = 未提供）。
    pub fn passphrase_value(&self) -> Option<aether_security::SecretValue> {
        self.passphrase
            .as_deref()
            .filter(|value| !value.is_empty())
            .map(aether_security::SecretValue::new)
    }
}

impl CommandRequest for BackupRestoreRequest {
    fn validate(&self) -> Result<(), IpcError> {
        match &self.source {
            BackupSource::Internal { id } => {
                if !is_ulid(id) {
                    return Err(IpcError::invalid_format(
                        "source.internal.id",
                        "必须是 26 位 ULID（内部备份 id）",
                    ));
                }
            }
            BackupSource::External { path } => {
                path::validate_external_backup_set(path).map(|_| ())?;
            }
        }
        if let Some(passphrase) = &self.passphrase {
            ensure_not_empty(passphrase, "passphrase")?;
            ensure_max_chars(passphrase, "passphrase", MAX_PASSPHRASE_CHARS)?;
            reject_control_chars(passphrase, "passphrase", false)?;
        }
        Ok(())
    }
}

/// `app_restart`（ADR-004）：显式 `confirm:true` 才允许复用关闭序列重启。
#[derive(Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct AppRestartRequest {
    pub confirm: bool,
}

impl CommandRequest for AppRestartRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if !self.confirm {
            return Err(IpcError::at_field(
                IpcErrorCode::InvalidValue,
                "confirm",
                "必须显式 confirm:true（重启将中断全部在途 run）",
            ));
        }
        Ok(())
    }
}

/// `app_exit`（ADR-006 决策 1，v0.3 对齐）：拒绝启动页退出；显式 `confirm:true`
/// 才允许退出（与 `app_restart` 的 confirm 约定一致）。
#[derive(Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct AppExitRequest {
    pub confirm: bool,
}

impl CommandRequest for AppExitRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if !self.confirm {
            return Err(IpcError::at_field(
                IpcErrorCode::InvalidValue,
                "confirm",
                "必须显式 confirm:true（与 app_restart 的 confirm 约定一致）",
            ));
        }
        Ok(())
    }
}

/// `run_retry`（ADR-004）：仅终态 run 可重试；格式层校验 ULID，终态由后端判定。
#[derive(Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct RunRetryRequest {
    pub run_id: String,
}

impl CommandRequest for RunRetryRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if !is_ulid(&self.run_id) {
            return Err(IpcError::invalid_format("run_id", "必须是 26 位 ULID"));
        }
        Ok(())
    }
}

/// `runtime_retry`（ADR-004/M1-10）：仅 `disabled + start_failed` 可用；
/// `runtime_id` 必须命中 `runtimes` 白名单（存在性由后端判定）。
#[derive(Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct RuntimeRetryRequest {
    pub runtime_id: String,
}

impl CommandRequest for RuntimeRetryRequest {
    fn validate(&self) -> Result<(), IpcError> {
        validate::validate_identifier(&self.runtime_id, "runtime_id")
    }
}

/// `runtime_enable`（ADR-004/M1-10）：仅 `disabled` 可用；
/// `untrusted` / `version_mismatch` 必须先修复后再启用（后端状态判定）。
#[derive(Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct RuntimeEnableRequest {
    pub runtime_id: String,
}

impl CommandRequest for RuntimeEnableRequest {
    fn validate(&self) -> Result<(), IpcError> {
        validate::validate_identifier(&self.runtime_id, "runtime_id")
    }
}

/// `runtime_disable`（M7-01/ADR-015）：`runtime_id` 命中注册表（存在性由后端判定）；
/// 存在在途会话且未带 `confirm_terminate: true` → `runtime_busy`（不转移、不写偏好）。
#[derive(Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct RuntimeDisableRequest {
    pub runtime_id: String,
    /// 显式确认终止在途会话（缺省 `false`）。
    #[serde(default)]
    pub confirm_terminate: Option<bool>,
}

impl CommandRequest for RuntimeDisableRequest {
    fn validate(&self) -> Result<(), IpcError> {
        validate::validate_identifier(&self.runtime_id, "runtime_id")
    }
}

/// `runtimes_list`（ADR-045/ADR-046）：缺省返回本机运行时快照；带 `workspace_id`
/// 时按工作区解析；带 `server_id` 时按 SSH 服务器探测远端运行时（无需绑定工作区）。
#[derive(Debug, Default, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct RuntimesListRequest {
    #[serde(default)]
    pub workspace_id: Option<String>,
    #[serde(default)]
    pub server_id: Option<String>,
}

impl CommandRequest for RuntimesListRequest {
    fn validate(&self) -> Result<(), IpcError> {
        validate_optional_scope_ids(&self.workspace_id, &self.server_id)
    }
}

/// 运行时/模型作用域参数：`workspace_id` 与 `server_id` 均为可选 ULID 且互斥。
fn validate_optional_scope_ids(
    workspace_id: &Option<String>,
    server_id: &Option<String>,
) -> Result<(), IpcError> {
    if workspace_id.is_some() && server_id.is_some() {
        return Err(IpcError::invalid_value(
            "workspace_id 与 server_id 不能同时提供",
        ));
    }
    if let Some(workspace_id) = workspace_id {
        if !is_ulid(workspace_id) {
            return Err(IpcError::invalid_format(
                "workspace_id",
                "必须是 26 位 ULID",
            ));
        }
    }
    if let Some(server_id) = server_id {
        if !is_ulid(server_id) {
            return Err(IpcError::invalid_format(
                "server_id",
                "必须是 26 位 ULID",
            ));
        }
    }
    Ok(())
}

/// `runtime_auth_login`（ADR-046）：Grok Build 设备码登录；SSH 工作区/服务器可带
/// `workspace_id` 或 `server_id`（核心解析派生运行时并在远端执行）。
#[derive(Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct RuntimeAuthLoginRequest {
    pub runtime_id: String,
    #[serde(default)]
    pub workspace_id: Option<String>,
    #[serde(default)]
    pub server_id: Option<String>,
}

impl CommandRequest for RuntimeAuthLoginRequest {
    fn validate(&self) -> Result<(), IpcError> {
        validate::validate_identifier(&self.runtime_id, "runtime_id")?;
        validate_optional_scope_ids(&self.workspace_id, &self.server_id)
    }
}

/// `runtime_models_fetch`（ADR-046）：按运行时（可选 SSH 工作区/服务器）获取 Grok 模型清单。
#[derive(Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct RuntimeModelsFetchRequest {
    pub runtime_id: String,
    #[serde(default)]
    pub workspace_id: Option<String>,
    #[serde(default)]
    pub server_id: Option<String>,
}

impl CommandRequest for RuntimeModelsFetchRequest {
    fn validate(&self) -> Result<(), IpcError> {
        validate::validate_identifier(&self.runtime_id, "runtime_id")?;
        validate_optional_scope_ids(&self.workspace_id, &self.server_id)
    }
}

/// `workspace_set`（ADR-004/D14）：`workspace_id` 存在性 或 `root_path`
/// canonicalize（目录须存在；命中同步盘拒绝清单则拒绝）。P0 仅对新会话生效。
#[derive(Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct WorkspaceSetRequest {
    #[serde(default)]
    pub workspace_id: Option<String>,
    #[serde(default)]
    pub root_path: Option<String>,
}

impl WorkspaceSetRequest {
    /// 目标工作区根目录的规范化结果（按 `workspace_id` 绑定时为 `None`，由后端解析）。
    pub fn canonical_root_path(&self) -> Result<Option<std::path::PathBuf>, IpcError> {
        match &self.root_path {
            Some(root_path) => path::validate_workspace_root(root_path).map(Some),
            None => Ok(None),
        }
    }
}

impl CommandRequest for WorkspaceSetRequest {
    fn validate(&self) -> Result<(), IpcError> {
        match (&self.workspace_id, &self.root_path) {
            (Some(workspace_id), None) => {
                if !is_ulid(workspace_id) {
                    return Err(IpcError::invalid_format(
                        "workspace_id",
                        "必须是 26 位 ULID",
                    ));
                }
                Ok(())
            }
            (None, Some(root_path)) => path::validate_workspace_root(root_path).map(|_| ()),
            _ => Err(IpcError::invalid_value(
                "必须且只能提供 workspace_id 或 root_path 之一",
            )),
        }
    }
}

/// `startup_migrate`（M1-06/A4）：迁移目标目录。
///
/// 形态校验（绝对路径、存在目录、Windows 特殊路径）在命令内完成；目标自身的 A4
/// 同步盘复核在启动门迁移流内执行（同一检测上下文）。
#[derive(Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct StartupMigrateRequest {
    pub target_dir: String,
}

impl CommandRequest for StartupMigrateRequest {
    fn validate(&self) -> Result<(), IpcError> {
        ensure_not_empty(&self.target_dir, "target_dir")
    }
}

/// `startup_get`（ADR-006）：无参数命令；缺省载荷等价空对象，任何成员都会被严格模式拒绝。
#[derive(Debug, Default, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct StartupGetRequest {}

impl CommandRequest for StartupGetRequest {}

/// `startup_pick_target`（ADR-006）：无参数命令；缺省载荷等价空对象，任何成员都会被严格模式拒绝。
#[derive(Debug, Default, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct StartupPickTargetRequest {}

impl CommandRequest for StartupPickTargetRequest {}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct ExportDiagnosticsRequest {
    pub target_dir: String,
}

impl ExportDiagnosticsRequest {
    /// 导出目标目录的规范化结果（ADR-003 决策 19：导出到外部路径；经系统选择器选择，
    /// 不做默认目录信任；canonicalize + 存在目录，空间护栏在后端执行）。
    pub fn canonical_target_dir(&self) -> Result<std::path::PathBuf, IpcError> {
        path::validate_backup_target_dir(&self.target_dir)
    }
}

impl CommandRequest for ExportDiagnosticsRequest {
    fn validate(&self) -> Result<(), IpcError> {
        ensure_not_empty(&self.target_dir, "target_dir")
    }
}

/// `session_export`（M5-05/ADR-018 附录 A-1；ADR-021 §2.1-8）：单会话 JSONL 导出。
///
/// `target_dir` 缺省 = 应用 `archives/` 目录；提供时经系统选择器 canonicalize
/// （存在目录）后进入后端执行空间护栏（M3-04 同口径）。
#[derive(Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct SessionExportRequest {
    pub session_id: String,
    #[serde(default)]
    pub target_dir: Option<String>,
}

impl SessionExportRequest {
    /// 外部目标目录的规范化结果（缺省来源为 `None`）。
    pub fn canonical_target_dir(&self) -> Result<Option<std::path::PathBuf>, IpcError> {
        match &self.target_dir {
            Some(target_dir) => path::validate_backup_target_dir(target_dir).map(Some),
            None => Ok(None),
        }
    }
}

impl CommandRequest for SessionExportRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if !is_ulid(&self.session_id) {
            return Err(IpcError::invalid_format("session_id", "必须是 26 位 ULID"));
        }
        if let Some(target_dir) = &self.target_dir {
            ensure_not_empty(target_dir, "target_dir")?;
        }
        Ok(())
    }
}

/// `archive_export`（M5-05/ADR-018 附录 A-1）：全库归档导出（容量「一键归档」）。
#[derive(Debug, Default, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct ArchiveExportRequest {
    #[serde(default)]
    pub target_dir: Option<String>,
}

impl ArchiveExportRequest {
    /// 外部目标目录的规范化结果（缺省来源为 `None`）。
    pub fn canonical_target_dir(&self) -> Result<Option<std::path::PathBuf>, IpcError> {
        match &self.target_dir {
            Some(target_dir) => path::validate_backup_target_dir(target_dir).map(Some),
            None => Ok(None),
        }
    }
}

impl CommandRequest for ArchiveExportRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if let Some(target_dir) = &self.target_dir {
            ensure_not_empty(target_dir, "target_dir")?;
        }
        Ok(())
    }
}

/// 导入模式（M10-04/ADR-034 D-034-3）。
#[derive(Debug, Clone, Copy, Default, Deserialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum ImportMode {
    /// 保留原 ID；冲突显式拒绝。
    Preserve,
    /// 生成新 ULID（默认）。
    #[default]
    Remap,
}

impl From<ImportMode> for aether_store::import::ImportMode {
    fn from(value: ImportMode) -> Self {
        match value {
            ImportMode::Preserve => Self::Preserve,
            ImportMode::Remap => Self::Remap,
        }
    }
}

/// `session_import` / `archive_import`（M10-04/ADR-034 D-034-4）：
/// `{ source_path, mode?, dry_run? }`；首行/大小预检同步执行，后续校验异步 job。
#[derive(Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct ImportRequest {
    pub source_path: String,
    #[serde(default)]
    pub mode: Option<ImportMode>,
    #[serde(default)]
    pub dry_run: Option<bool>,
}

impl ImportRequest {
    /// canonicalize 后的源文件路径（存在文件 + `.jsonl` 后缀；目录/相对路径拒绝）。
    pub fn canonical_source_path(&self) -> Result<std::path::PathBuf, IpcError> {
        path::validate_external_file(&self.source_path, "jsonl")
    }

    /// 生效模式（缺省 `remap`）。
    pub fn mode_value(&self) -> aether_store::import::ImportMode {
        self.mode.unwrap_or_default().into()
    }

    /// 是否 dry-run（缺省 false）。
    pub fn dry_run_value(&self) -> bool {
        self.dry_run.unwrap_or(false)
    }
}

impl CommandRequest for ImportRequest {
    fn validate(&self) -> Result<(), IpcError> {
        ensure_not_empty(&self.source_path, "source_path")?;
        ensure_max_chars(&self.source_path, "source_path", MAX_PATH_CHARS)?;
        Ok(())
    }
}

/// `import_status`（M10-04/ADR-034 D-034-4）。
#[derive(Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct ImportStatusRequest {
    pub job_id: String,
    #[serde(default)]
    pub include_warnings: Option<bool>,
}

impl CommandRequest for ImportStatusRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if !is_ulid(&self.job_id) {
            return Err(IpcError::invalid_format("job_id", "必须是 26 位 ULID"));
        }
        Ok(())
    }
}

/// `import_cancel`（M10-04/ADR-034 D-034-4）。
#[derive(Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct ImportCancelRequest {
    pub job_id: String,
}

impl CommandRequest for ImportCancelRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if !is_ulid(&self.job_id) {
            return Err(IpcError::invalid_format("job_id", "必须是 26 位 ULID"));
        }
        Ok(())
    }
}

/// 审计 actor 白名单（ADR-018 附录 A-1：`user` / `agent` / `system`）。
pub const AUDIT_ACTORS: [&str; 3] = ["user", "agent", "system"];
/// 审计 action 上限（ADR-018 附录 A-1：`action` ≤64 字符）。
pub const MAX_AUDIT_ACTION_CHARS: usize = 64;
/// 审计 resource 上限（等值过滤目标；与动作字段同量级）。
pub const MAX_AUDIT_RESOURCE_CHARS: usize = 256;

/// 审计过滤字段校验（`audit_query` / `audit_export` 共用；ADR-018 附录 A-1）。
fn validate_audit_filters(
    session_id: Option<&str>,
    actor: Option<&str>,
    action: Option<&str>,
    resource: Option<&str>,
    from_ts: Option<i64>,
    to_ts: Option<i64>,
) -> Result<(), IpcError> {
    if let Some(session_id) = session_id {
        if !is_ulid(session_id) {
            return Err(IpcError::invalid_format("session_id", "必须是 26 位 ULID"));
        }
    }
    if let Some(actor) = actor {
        if !AUDIT_ACTORS.contains(&actor) {
            return Err(IpcError::invalid_enum(
                "actor",
                format!("必须为 {AUDIT_ACTORS:?} 之一"),
            ));
        }
    }
    if let Some(action) = action {
        ensure_not_empty(action, "action")?;
        ensure_max_chars(action, "action", MAX_AUDIT_ACTION_CHARS)?;
        if !action
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '.' | '_' | '-'))
        {
            return Err(IpcError::invalid_format(
                "action",
                "仅允许小写字母、数字与 . _ -",
            ));
        }
    }
    if let Some(resource) = resource {
        ensure_not_empty(resource, "resource")?;
        ensure_max_chars(resource, "resource", MAX_AUDIT_RESOURCE_CHARS)?;
        reject_control_chars(resource, "resource", false)?;
    }
    if let Some(from_ts) = from_ts {
        if from_ts < 0 {
            return Err(IpcError::out_of_range("from_ts", "必须为非负毫秒时间戳"));
        }
    }
    if let Some(to_ts) = to_ts {
        if to_ts < 0 {
            return Err(IpcError::out_of_range("to_ts", "必须为非负毫秒时间戳"));
        }
    }
    if let (Some(from_ts), Some(to_ts)) = (from_ts, to_ts) {
        if from_ts > to_ts {
            return Err(IpcError::invalid_value("from_ts 不得大于 to_ts"));
        }
    }
    Ok(())
}

/// `audit_query`（M6-03/ADR-023 §2.1-3；ADR-018 附录 A-1）：
/// 审计查询过滤（会话/时间/actor/action/resource）+ 分页（`limit` ≤500 缺省 100、
/// `offset` ≥0；按 `ts DESC, id DESC` 稳定排序）。
#[derive(Debug, Default, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct AuditQueryRequest {
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub actor: Option<String>,
    #[serde(default)]
    pub action: Option<String>,
    #[serde(default)]
    pub resource: Option<String>,
    #[serde(default)]
    pub from_ts: Option<i64>,
    #[serde(default)]
    pub to_ts: Option<i64>,
    #[serde(default)]
    pub limit: Option<u32>,
    #[serde(default)]
    pub offset: Option<u64>,
    /// 响应预算（ADR-018 A-1：64KiB–1.5MiB，缺省 1MiB）。
    #[serde(default)]
    pub max_bytes: Option<u32>,
    /// 不透明游标（与 `offset` 互斥）。
    #[serde(default)]
    pub next_cursor: Option<String>,
}

impl AuditQueryRequest {
    /// 转换为存储层过滤条件（`limit` 缺省 100；上限由校验与存储层双重钳制）。
    pub fn to_store_query(&self) -> Result<aether_store::AuditQuery, IpcError> {
        let offset = usize::try_from(self.offset.unwrap_or(0))
            .map_err(|_| IpcError::out_of_range("offset", "超出本机分页寻址范围"))?;
        self.to_store_query_at(offset)
    }

    /// 指定分页偏移（游标续读用；`next_cursor` 的 `pos` 已含偏移）。
    pub fn to_store_query_at(&self, offset: usize) -> Result<aether_store::AuditQuery, IpcError> {
        Ok(aether_store::AuditQuery {
            session_id: self.session_id.clone(),
            actor: self.actor.clone(),
            action: self.action.clone(),
            resource: self.resource.clone(),
            from_ts: self.from_ts,
            to_ts: self.to_ts,
            limit: self.limit.map(|value| value as usize),
            offset,
        })
    }

    /// 过滤条件指纹（游标复用校验；`limit` 变化也会使游标失效）。
    pub fn filter_fingerprint(&self) -> String {
        let limit = self
            .limit
            .unwrap_or(aether_store::AUDIT_QUERY_DEFAULT_LIMIT as u32)
            .to_string();
        cursor::filter_hash(&[
            cursor::STREAM_AUDIT,
            cursor::stable_text(self.session_id.as_deref()),
            cursor::stable_text(self.actor.as_deref()),
            cursor::stable_text(self.action.as_deref()),
            cursor::stable_text(self.resource.as_deref()),
            &self.from_ts.unwrap_or(-1).to_string(),
            &self.to_ts.unwrap_or(-1).to_string(),
            &limit,
        ])
    }
}

impl CommandRequest for AuditQueryRequest {
    fn validate(&self) -> Result<(), IpcError> {
        validate_audit_filters(
            self.session_id.as_deref(),
            self.actor.as_deref(),
            self.action.as_deref(),
            self.resource.as_deref(),
            self.from_ts,
            self.to_ts,
        )?;
        match self.limit {
            Some(0) => Err(IpcError::out_of_range(
                "limit",
                "必须在 1..=500 之间（ADR-023）",
            )),
            Some(limit) if limit > aether_store::AUDIT_QUERY_MAX_LIMIT as u32 => {
                Err(IpcError::out_of_range(
                    "limit",
                    format!("审计查询上限 {}", aether_store::AUDIT_QUERY_MAX_LIMIT),
                ))
            }
            _ => Ok(()),
        }?;
        cursor::validate_max_bytes(self.max_bytes, "max_bytes")?;
        if let Some(token) = &self.next_cursor {
            if self.offset.is_some() {
                return Err(IpcError::at_field(
                    IpcErrorCode::InvalidValue,
                    "next_cursor",
                    "next_cursor 与 offset 互斥（游标已包含续读位置）",
                ));
            }
            cursor::validate_cursor(token, cursor::STREAM_AUDIT)?;
        }
        Ok(())
    }
}

/// `audit_export`（M6-03/ADR-023 §2.1-4；ADR-018 附录 A-1）：
/// 过滤条件同 `audit_query`；导出 JSONL + manifest（行数/sha256）；外部路径 +
/// 空间检查与 `session_export` 同口径；原子写（中断不留半成品）。
#[derive(Debug, Default, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct AuditExportRequest {
    #[serde(default)]
    pub target_dir: Option<String>,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub actor: Option<String>,
    #[serde(default)]
    pub action: Option<String>,
    #[serde(default)]
    pub resource: Option<String>,
    #[serde(default)]
    pub from_ts: Option<i64>,
    #[serde(default)]
    pub to_ts: Option<i64>,
}

impl AuditExportRequest {
    /// 外部目标目录的规范化结果（缺省来源为 `None` = 数据目录 `archives/`）。
    pub fn canonical_target_dir(&self) -> Result<Option<std::path::PathBuf>, IpcError> {
        match &self.target_dir {
            Some(target_dir) => path::validate_backup_target_dir(target_dir).map(Some),
            None => Ok(None),
        }
    }

    /// 转换为存储层过滤条件（导出忽略分页；全量命中行）。
    pub fn to_store_query(&self) -> aether_store::AuditQuery {
        aether_store::AuditQuery {
            session_id: self.session_id.clone(),
            actor: self.actor.clone(),
            action: self.action.clone(),
            resource: self.resource.clone(),
            from_ts: self.from_ts,
            to_ts: self.to_ts,
            limit: None,
            offset: 0,
        }
    }
}

impl CommandRequest for AuditExportRequest {
    fn validate(&self) -> Result<(), IpcError> {
        validate_audit_filters(
            self.session_id.as_deref(),
            self.actor.as_deref(),
            self.action.as_deref(),
            self.resource.as_deref(),
            self.from_ts,
            self.to_ts,
        )?;
        if let Some(target_dir) = &self.target_dir {
            ensure_not_empty(target_dir, "target_dir")?;
        }
        Ok(())
    }
}

fn validate_page_limit(limit: Option<u32>) -> Result<(), IpcError> {
    match limit {
        Some(0) => Err(IpcError::out_of_range(
            "limit",
            format!("必须在 1..={MAX_PAGE_LIMIT} 之间"),
        )),
        Some(limit) if limit > MAX_PAGE_LIMIT => Err(IpcError::out_of_range(
            "limit",
            format!("分页上限 {MAX_PAGE_LIMIT}（设计 D7）"),
        )),
        _ => Ok(()),
    }
}

fn validate_settings_key(key: &str) -> Result<(), IpcError> {
    validate::ensure_not_empty(key, "key")?;
    ensure_max_chars(key, "key", 64)?;
    if !SETTINGS_KEY_ALLOWLIST.contains(&key) {
        return Err(IpcError::invalid_enum(
            "key",
            format!("未登记的设置键（当前白名单：{SETTINGS_KEY_ALLOWLIST:?}）"),
        ));
    }
    Ok(())
}

/// 预设名称上限（M7-09/ADR-026 §2.2-2：≤64 字符；与核心常量同源）。
pub const MAX_PRESET_NAME_CHARS: usize = aether_core::PRESET_NAME_MAX_CHARS;
/// 预设系统提示词上限（M7-09/ADR-026 §2.2-2：≤32KiB；按 UTF-8 字节数）。
pub const MAX_PRESET_PROMPT_BYTES: usize = aether_core::PRESET_SYSTEM_PROMPT_MAX_BYTES;

/// 预设名称校验（非空 + ≤64 字符 + 无控制字符；ADR-026 §2.2-2）。
fn validate_preset_name(name: &str) -> Result<(), IpcError> {
    ensure_not_empty(name, "name")?;
    ensure_max_chars(name, "name", MAX_PRESET_NAME_CHARS)?;
    reject_control_chars(name, "name", false)
}

/// 预设系统提示词校验（≤32KiB；允许为空——空提示词合成时保留块头，来源仍可追溯）。
fn validate_preset_prompt(system_prompt: &str) -> Result<(), IpcError> {
    ensure_max_bytes(system_prompt, "system_prompt", MAX_PRESET_PROMPT_BYTES)
}

/// `presets_list`（M7-09/ADR-026；ADR-014 附录 C-1 登记为无参数命令）。
#[derive(Debug, Default, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct PresetsListRequest {}

impl CommandRequest for PresetsListRequest {}

/// `preset_add`（M7-09/ADR-026 §2.2-2）：新增自定义预设（`is_builtin=0`）。
#[derive(Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct PresetAddRequest {
    /// 名称（≤64 字符；非空）。
    pub name: String,
    /// 系统提示词（≤32KiB）。
    pub system_prompt: String,
}

impl CommandRequest for PresetAddRequest {
    fn validate(&self) -> Result<(), IpcError> {
        validate_preset_name(&self.name)?;
        validate_preset_prompt(&self.system_prompt)
    }
}

/// `preset_update`（M7-09/ADR-026 §2.2-2）：整体更新名称/提示词（两者至少一项；
/// 内置预设**可编辑**，仅删除受保护）。
#[derive(Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct PresetUpdateRequest {
    /// 预设 id（ULID；查无 → `preset_not_found`）。
    pub preset_id: String,
    /// 新名称（缺省 = 不变；≤64 字符）。
    #[serde(default)]
    pub name: Option<String>,
    /// 新系统提示词（缺省 = 不变；≤32KiB）。
    #[serde(default)]
    pub system_prompt: Option<String>,
}

impl CommandRequest for PresetUpdateRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if !is_ulid(&self.preset_id) {
            return Err(IpcError::invalid_format("preset_id", "必须是 26 位 ULID"));
        }
        if self.name.is_none() && self.system_prompt.is_none() {
            return Err(IpcError::invalid_value(
                "必须至少提供 name 或 system_prompt 之一（空请求不产生变更）",
            ));
        }
        if let Some(name) = &self.name {
            validate_preset_name(name)?;
        }
        if let Some(system_prompt) = &self.system_prompt {
            validate_preset_prompt(system_prompt)?;
        }
        Ok(())
    }
}

/// `preset_delete`（M7-09/ADR-026 §2.2-2）：删除预设；内置 → `builtin_preset_undeletable`。
#[derive(Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct PresetDeleteRequest {
    /// 预设 id（ULID；查无 → `preset_not_found`）。
    pub preset_id: String,
}

impl CommandRequest for PresetDeleteRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if !is_ulid(&self.preset_id) {
            return Err(IpcError::invalid_format("preset_id", "必须是 26 位 ULID"));
        }
        Ok(())
    }
}

// ===== ADR-047：Bot 模式命令面 =====

/// `bots_list`（ADR-047 §6）：Bot 清单。
#[derive(Clone, Debug, Default, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct BotsListRequest {}

impl CommandRequest for BotsListRequest {}

/// Bot 降级链条目（`.bot.json` / `bot.save`）。
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, specta::Type, serde::Serialize)]
#[serde(deny_unknown_fields)]
pub struct BotModelFallbackDto {
    pub runtime_id: String,
    #[serde(default)]
    pub model_id: Option<String>,
}

impl BotModelFallbackDto {
    fn validate(&self, field: &str) -> Result<(), IpcError> {
        validate::validate_identifier(&self.runtime_id, field)?;
        if let Some(model_id) = &self.model_id {
            validate::validate_model(model_id, field)?;
        }
        Ok(())
    }
}

/// Bot 权限配置 DTO（`full_access` 或细粒度资源策略）。
#[derive(Debug, Default, Clone, PartialEq, Eq, Deserialize, specta::Type, serde::Serialize)]
#[serde(deny_unknown_fields)]
pub struct BotPermissionDto {
    #[serde(default)]
    pub full_access: Option<bool>,
    #[serde(default)]
    pub rules: Option<BTreeMap<String, String>>,
}

/// `bot.save`（ADR-047 §6）：创建或更新 Bot。
#[derive(Clone, Debug, Deserialize, specta::Type, serde::Serialize)]
#[serde(deny_unknown_fields)]
pub struct BotSaveRequest {
    /// 缺省 = 新建；提供 = 更新（内置可编辑）。
    #[serde(default)]
    pub bot_id: Option<String>,
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub avatar_ref: Option<String>,
    pub runtime_id: String,
    /// 运行位置：`local`（默认，固定本机）/ `server`（固定到 `execution_server_id` 服务器）。
    /// 缺省 = 保持原值（新建默认本机）。
    #[serde(default)]
    pub execution_target: Option<String>,
    /// `execution_target=server` 时必填：目标 SSH 服务器 id（ULID）。
    #[serde(default)]
    pub execution_server_id: Option<String>,
    #[serde(default)]
    pub model_id: Option<String>,
    #[serde(default)]
    pub thinking_depth: Option<i64>,
    #[serde(default)]
    pub model_fallback: Option<Vec<BotModelFallbackDto>>,
    #[serde(default)]
    pub system_prompt: Option<String>,
    #[serde(default)]
    pub permission: Option<BotPermissionDto>,
    #[serde(default)]
    pub tool_allowlist: Option<Vec<String>>,
    #[serde(default)]
    pub delegate_limit: Option<u32>,
    #[serde(default)]
    pub accepts_from: Option<Vec<String>>,
    #[serde(default)]
    pub memory_enabled: Option<bool>,
}

impl CommandRequest for BotSaveRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if let Some(bot_id) = &self.bot_id {
            if !is_ulid(bot_id) {
                return Err(IpcError::invalid_format("bot_id", "必须是 26 位 ULID"));
            }
        }
        validate_bot_name(&self.name)?;
        if let Some(description) = &self.description {
            ensure_max_chars(
                description,
                "description",
                aether_core::BOT_DESCRIPTION_MAX_CHARS,
            )?;
            reject_control_chars(description, "description", true)?;
        }
        validate::validate_identifier(&self.runtime_id, "runtime_id")?;
        if let Some(target) = &self.execution_target {
            if !matches!(target.as_str(), "local" | "server") {
                return Err(IpcError::invalid_enum(
                    "execution_target",
                    format!("非法取值 {target}；必须是 local / server"),
                ));
            }
            if target == "server"
                && self
                    .execution_server_id
                    .as_deref()
                    .map(str::trim)
                    .unwrap_or("")
                    .is_empty()
            {
                return Err(IpcError::invalid_value(
                    "execution_target=server 时 execution_server_id 必填",
                ));
            }
        }
        if let Some(server_id) = &self.execution_server_id {
            if !server_id.trim().is_empty() && !is_ulid(server_id) {
                return Err(IpcError::invalid_format(
                    "execution_server_id",
                    "必须是 26 位 ULID",
                ));
            }
        }
        if let Some(model_id) = &self.model_id {
            validate::validate_model(model_id, "model_id")?;
        }
        if let Some(depth) = self.thinking_depth {
            validate::validate_thinking_depth(depth, "thinking_depth")?;
        }
        if let Some(system_prompt) = &self.system_prompt {
            ensure_max_bytes(
                system_prompt,
                "system_prompt",
                aether_core::BOT_SYSTEM_PROMPT_MAX_BYTES,
            )?;
        }
        if let Some(fallback) = &self.model_fallback {
            if fallback.len() > 8 {
                return Err(IpcError::out_of_range("model_fallback", "降级链最多 8 项"));
            }
            for (index, item) in fallback.iter().enumerate() {
                item.validate(&format!("model_fallback[{index}]"))?;
            }
        }
        if let Some(allowlist) = &self.tool_allowlist {
            if allowlist.len() > 128 {
                return Err(IpcError::out_of_range(
                    "tool_allowlist",
                    "工具白名单最多 128 项",
                ));
            }
            for (index, tool) in allowlist.iter().enumerate() {
                let tool = tool.trim();
                if tool.is_empty() || tool.chars().count() > 128 {
                    return Err(IpcError::invalid_value(format!(
                        "tool_allowlist[{index}] 必须为 1..=128 字符的规范化工具 ID"
                    )));
                }
            }
        }
        if let Some(limit) = self.delegate_limit {
            if limit > aether_core::BOT_DELEGATE_LIMIT_MAX {
                return Err(IpcError::out_of_range(
                    "delegate_limit",
                    format!("派遣次数上限必须 ≤ {}", aether_core::BOT_DELEGATE_LIMIT_MAX),
                ));
            }
        }
        if let Some(accepts) = &self.accepts_from {
            for source in accepts {
                if !matches!(source.as_str(), "general_assistant" | "workflow") {
                    return Err(IpcError::invalid_enum(
                        "accepts_from",
                        format!("非法来源（{source}）；允许值：general_assistant / workflow"),
                    ));
                }
            }
        }
        if let Some(permission) = &self.permission {
            if let Some(rules) = &permission.rules {
                for (resource, decision) in rules {
                    if resource.trim().is_empty() {
                        return Err(IpcError::invalid_value("permission.rules 的资源名不得为空"));
                    }
                    if !matches!(decision.as_str(), "allow" | "ask" | "deny") {
                        return Err(IpcError::invalid_enum(
                            "permission.rules",
                            format!(
                                "资源 {resource} 的策略非法（{decision}）；允许值：allow / ask / deny"
                            ),
                        ));
                    }
                }
            }
        }
        Ok(())
    }
}

/// `bot.duplicate`：克隆指定 Bot 配置（不复制记忆）。
#[derive(Clone, Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct BotDuplicateRequest {
    pub bot_id: String,
    #[serde(default)]
    pub new_name: Option<String>,
}

impl CommandRequest for BotDuplicateRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if !is_ulid(&self.bot_id) {
            return Err(IpcError::invalid_format("bot_id", "必须是 26 位 ULID"));
        }
        if let Some(name) = &self.new_name {
            validate_bot_name(name)?;
        }
        Ok(())
    }
}

/// `bot.archive` / `bot.restore` / `bot.export` / `bot.memory.get` 共用 id 请求。
#[derive(Clone, Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct BotIdRequest {
    pub bot_id: String,
}

impl CommandRequest for BotIdRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if !is_ulid(&self.bot_id) {
            return Err(IpcError::invalid_format("bot_id", "必须是 26 位 ULID"));
        }
        Ok(())
    }
}

/// `bot.delete`：物理删除已归档 Bot（输入名称二次确认）。
#[derive(Clone, Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct BotDeleteRequest {
    pub bot_id: String,
    pub confirm_name: String,
}

impl CommandRequest for BotDeleteRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if !is_ulid(&self.bot_id) {
            return Err(IpcError::invalid_format("bot_id", "必须是 26 位 ULID"));
        }
        ensure_not_empty(&self.confirm_name, "confirm_name")?;
        ensure_max_chars(
            &self.confirm_name,
            "confirm_name",
            aether_core::BOT_NAME_MAX_CHARS,
        )
    }
}

/// `bot.memory.get` 请求（命令层读取；字节与哈希由存储层提供）。
#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct BotMemoryGetRequest {
    pub bot_id: String,
}

impl CommandRequest for BotMemoryGetRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if !is_ulid(&self.bot_id) {
            return Err(IpcError::invalid_format("bot_id", "必须是 26 位 ULID"));
        }
        Ok(())
    }
}

/// `bot.memory.update`：结构化编辑器保存（乐观锁 + 8 KiB 上限）。
#[derive(Clone, Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct BotMemoryUpdateRequest {
    pub bot_id: String,
    pub content: String,
    #[serde(default)]
    pub archive: Option<String>,
    #[serde(default)]
    pub expected_hash: Option<String>,
}

impl CommandRequest for BotMemoryUpdateRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if !is_ulid(&self.bot_id) {
            return Err(IpcError::invalid_format("bot_id", "必须是 26 位 ULID"));
        }
        if self.content.len() > aether_core::BOT_MEMORY_MAX_BYTES {
            return Err(IpcError::too_large(
                "content",
                format!(
                    "记忆内容 {} 字节超过上限 {} 字节（MEMORY_CAPACITY_EXCEEDED）",
                    self.content.len(),
                    aether_core::BOT_MEMORY_MAX_BYTES
                ),
            ));
        }
        if let Some(archive) = &self.archive {
            ensure_max_bytes(archive, "archive", 1024 * 1024)?;
        }
        Ok(())
    }
}

/// `bot.memory.undo`：恢复合并前版本。
#[derive(Clone, Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct BotMemoryUndoRequest {
    pub bot_id: String,
}

impl CommandRequest for BotMemoryUndoRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if !is_ulid(&self.bot_id) {
            return Err(IpcError::invalid_format("bot_id", "必须是 26 位 ULID"));
        }
        Ok(())
    }
}

/// `bot.import.preview` / `bot.import.confirm`：用户选择的 `.bot.json` 路径。
#[derive(Clone, Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct BotImportRequest {
    pub file_path: String,
}

impl CommandRequest for BotImportRequest {
    fn validate(&self) -> Result<(), IpcError> {
        ensure_not_empty(&self.file_path, "file_path")?;
        ensure_max_chars(&self.file_path, "file_path", MAX_PATH_CHARS)
    }
}

/// `runtime.list_tools`（ADR-047 D-047-5/D-047-6）：运行时规范化工具目录。
#[derive(Clone, Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct RuntimeListToolsRequest {
    pub runtime_id: String,
    #[serde(default)]
    pub force_refresh: Option<bool>,
}

impl CommandRequest for RuntimeListToolsRequest {
    fn validate(&self) -> Result<(), IpcError> {
        validate::validate_identifier(&self.runtime_id, "runtime_id")
    }
}

/// Bot 名称校验（非空 + ≤64 字符 + 无控制字符）。
fn validate_bot_name(name: &str) -> Result<(), IpcError> {
    ensure_not_empty(name, "name")?;
    ensure_max_chars(name, "name", aether_core::BOT_NAME_MAX_CHARS)?;
    reject_control_chars(name, "name", false)
}

// ===== ADR-047：工作流全局审批中心 =====

/// `approval_list_pending`：全局待审批队列（可按工作流运行过滤）。
#[derive(Debug, Default, Clone, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct ApprovalListPendingRequest {
    #[serde(default)]
    pub workflow_run_id: Option<String>,
}

impl CommandRequest for ApprovalListPendingRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if let Some(run_id) = &self.workflow_run_id {
            if !is_ulid(run_id) {
                return Err(IpcError::invalid_format(
                    "workflow_run_id",
                    "必须是 26 位 ULID",
                ));
            }
        }
        Ok(())
    }
}

/// `approval_resolve`：单条或批量审批（`allow` / `deny`）。
#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct ApprovalResolveRequest {
    pub ticket_ids: Vec<String>,
    pub decision: String,
}

impl CommandRequest for ApprovalResolveRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if self.ticket_ids.is_empty() {
            return Err(IpcError::invalid_value(
                "ticket_ids 至少包含 1 项（批量审批上限 100）",
            ));
        }
        if self.ticket_ids.len() > 100 {
            return Err(IpcError::too_large("ticket_ids", "单次最多审批 100 项"));
        }
        for ticket_id in &self.ticket_ids {
            if ticket_id.is_empty() || ticket_id.chars().count() > 128 {
                return Err(IpcError::invalid_value(
                    "ticket_ids 每项必须为 1..=128 字符",
                ));
            }
        }
        if !matches!(self.decision.as_str(), "allow" | "deny") {
            return Err(IpcError::invalid_enum(
                "decision",
                format!("审批决议非法（{}）；允许值：allow / deny", self.decision),
            ));
        }
        Ok(())
    }
}

// ===== ADR-047：Bot 首次派遣确认 =====

/// `bot_delegation_pending`：待确认的首次派遣组合。
#[derive(Debug, Default, Clone, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct BotDelegationPendingRequest {}

impl CommandRequest for BotDelegationPendingRequest {
    fn validate(&self) -> Result<(), IpcError> {
        Ok(())
    }
}

/// `bot_delegation_confirm`：允许/拒绝一次首次派遣；`remember` = 本会话不再询问。
#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct BotDelegationConfirmRequest {
    pub request_id: String,
    pub allow: bool,
    #[serde(default)]
    pub remember: bool,
}

impl CommandRequest for BotDelegationConfirmRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if !is_ulid(&self.request_id) {
            return Err(IpcError::invalid_format("request_id", "必须是 26 位 ULID"));
        }
        Ok(())
    }
}

/// `bot_memory_write_pending`：Agent 记忆写入确认列表（T4-3）。
#[derive(Debug, Default, Clone, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct BotMemoryWritePendingRequest {
    #[serde(default)]
    pub session_id: Option<String>,
}

impl CommandRequest for BotMemoryWritePendingRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if let Some(session_id) = self.session_id.as_deref() {
            if !is_ulid(session_id) {
                return Err(IpcError::invalid_format("session_id", "必须是 26 位 ULID"));
            }
        }
        Ok(())
    }
}

/// `bot_memory_write_confirm`：允许/拒绝一次 Agent 记忆写入。
#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct BotMemoryWriteConfirmRequest {
    pub request_id: String,
    pub allow: bool,
}

impl CommandRequest for BotMemoryWriteConfirmRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if !is_ulid(&self.request_id) {
            return Err(IpcError::invalid_format("request_id", "必须是 26 位 ULID"));
        }
        Ok(())
    }
}

// ===== M7-08/ADR-026 §2.1：工作区管理与多工作区（五命令；ADR-014 附录 C-1 登记）=====

/// 工作区名称上限（ADR-026 §2.1-1：≤64 字符）。
pub const WORKSPACE_NAME_MAX_CHARS: usize = 64;

/// 工作区名称校验（非空、≤64 字符、无控制字符、首尾无空白——保证存储形态稳定）。
fn validate_workspace_name(name: &str) -> Result<(), IpcError> {
    if name.trim() != name {
        return Err(IpcError::invalid_format("name", "首尾不得包含空白字符"));
    }
    ensure_not_empty(name, "name")?;
    ensure_max_chars(name, "name", WORKSPACE_NAME_MAX_CHARS)?;
    reject_control_chars(name, "name", false)
}

/// `workspaces_list`（M7-08/ADR-026 §2.1-1；无参数命令）。
#[derive(Debug, Default, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct WorkspacesListRequest {}

impl CommandRequest for WorkspacesListRequest {}

/// `workspace_create`（M7-08/ADR-026 §2.1-1）：`root_path` canonicalize + 存在目录 +
/// 同步盘拒绝（A4 口径，复用 `workspace_set` 校验链）；同根路径已存在 → `invalid_value`。
/// ADR-045：`ssh` 存在时 `root_path` 为远端 POSIX 绝对路径；连接/认证信息见
/// [`WorkspaceSshConfig`]，凭据明文仅本次请求使用并写 keychain。
#[derive(Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct WorkspaceCreateRequest {
    /// 名称（≤64 字符；非空）。
    pub name: String,
    /// 工作区根目录（本地 canonical 绝对路径；SSH 时为远端 POSIX 绝对路径）。
    pub root_path: String,
    /// ADR-045：SSH 连接信息；缺省 = 本地工作区（既有行为）。
    #[serde(default)]
    pub ssh: Option<WorkspaceSshConfig>,
}

impl WorkspaceCreateRequest {
    /// 规范化后的工作区根（命令层走查用）。
    pub fn canonical_root_path(&self) -> Result<std::path::PathBuf, IpcError> {
        match &self.ssh {
            Some(_) => {
                aether_ssh::validate_remote_path(&self.root_path)
                    .map_err(|error| IpcError::invalid_format("root_path", error.to_string()))?;
                Ok(std::path::PathBuf::from(&self.root_path))
            }
            None => path::validate_workspace_root(&self.root_path),
        }
    }

    /// 是否为 SSH 工作区。
    pub fn is_ssh(&self) -> bool {
        self.ssh.is_some()
    }
}

impl CommandRequest for WorkspaceCreateRequest {
    fn validate(&self) -> Result<(), IpcError> {
        validate_workspace_name(&self.name)?;
        match &self.ssh {
            Some(ssh) => {
                ssh.validate()?;
                aether_ssh::validate_remote_path(&self.root_path)
                    .map_err(|error| IpcError::invalid_format("root_path", error.to_string()))
            }
            None => path::validate_workspace_root(&self.root_path).map(|_| ()),
        }
    }
}

/// SSH 认证草稿（ADR-045 D-045-4）。
/// `password` / `passphrase` 为**只写**字段：核心写 keychain，数据库只保存引用；
/// 命令响应/日志/审计不得回显。
#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct WorkspaceSshAuthRequest {
    /// 认证方式：`password` / `private_key` / `agent`。
    pub kind: String,
    /// 密码（仅 `password`；只写）。
    #[serde(default)]
    pub password: Option<String>,
    /// 私钥路径（仅 `private_key`；非秘密）。
    #[serde(default)]
    pub key_path: Option<String>,
    /// 私钥口令（仅 `private_key`；只写、可空）。
    #[serde(default)]
    pub passphrase: Option<String>,
}

impl WorkspaceSshAuthRequest {
    /// 校验并归一化认证方式。
    pub fn auth_kind(&self) -> Result<WorkspaceSshAuthKind, IpcError> {
        match self.kind.as_str() {
            "password" => {
                let password = self.password.as_deref().unwrap_or_default();
                if password.is_empty() {
                    return Err(IpcError::invalid_value("password 不能为空"));
                }
                if self.key_path.is_some() || self.passphrase.is_some() {
                    return Err(IpcError::invalid_value(
                        "password 认证不能同时提供 key_path/passphrase",
                    ));
                }
                validate_ssh_secret(password, "password")?;
                Ok(WorkspaceSshAuthKind::Password)
            }
            "private_key" => {
                let key_path = self.key_path.as_deref().unwrap_or_default();
                if key_path.is_empty() {
                    return Err(IpcError::invalid_value("key_path 不能为空"));
                }
                if self.password.is_some() {
                    return Err(IpcError::invalid_value(
                        "private_key 认证不能同时提供 password",
                    ));
                }
                validate_ssh_path(key_path, "key_path")?;
                if let Some(passphrase) = &self.passphrase {
                    if passphrase.is_empty() {
                        return Err(IpcError::invalid_value("passphrase 不能为空（缺省请省略）"));
                    }
                    validate_ssh_secret(passphrase, "passphrase")?;
                }
                Ok(WorkspaceSshAuthKind::PrivateKey)
            }
            "agent" => {
                if self.password.is_some() || self.key_path.is_some() || self.passphrase.is_some() {
                    return Err(IpcError::invalid_value(
                        "agent 认证不能同时提供 password/key_path/passphrase",
                    ));
                }
                Ok(WorkspaceSshAuthKind::Agent)
            }
            other => Err(IpcError::invalid_value(format!(
                "kind 必须是 password/private_key/agent，实际 {other}"
            ))),
        }
    }
}

/// SSH 连接信息（ADR-045 D-045-5）。
#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct WorkspaceSshConfig {
    /// 主机名或 IP（IPv6 直接写 `::1`）。
    pub host: String,
    /// 端口（缺省 22）。
    #[serde(default = "default_ssh_port")]
    pub port: u16,
    /// 登录用户名。
    pub username: String,
    /// 认证方式。
    pub auth: WorkspaceSshAuthRequest,
    /// 主机密钥策略：`tofu`（缺省）/ `strict`。
    #[serde(default = "default_host_key_policy")]
    pub host_key_policy: String,
}

impl WorkspaceSshConfig {
    /// 参数校验；失败时不发起网络连接。
    pub fn validate(&self) -> Result<(), IpcError> {
        validate_ssh_host(&self.host)?;
        if self.port == 0 {
            return Err(IpcError::invalid_value("port 必须在 1..=65535"));
        }
        validate_ssh_token(&self.username, "username", 128)?;
        self.auth.auth_kind()?;
        match self.host_key_policy.as_str() {
            "tofu" | "strict" => Ok(()),
            other => Err(IpcError::invalid_value(format!(
                "host_key_policy 必须是 tofu/strict，实际 {other}"
            ))),
        }
    }

    /// 解析主机密钥策略。
    pub fn host_key_policy(&self) -> aether_ssh::HostKeyPolicy {
        match self.host_key_policy.as_str() {
            "strict" => aether_ssh::HostKeyPolicy::Strict,
            _ => aether_ssh::HostKeyPolicy::Tofu,
        }
    }
}

/// `workspace_ssh_probe`（ADR-045）：连接/认证/探测/root 校验/运行时检查；不落库。
#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct WorkspaceSshProbeRequest {
    /// 远端 root（POSIX 绝对路径）。
    pub root_path: String,
    /// 连接与认证信息（草稿凭据仅本次请求使用）。
    pub ssh: WorkspaceSshConfig,
}

impl CommandRequest for WorkspaceSshProbeRequest {
    fn validate(&self) -> Result<(), IpcError> {
        self.ssh.validate()?;
        aether_ssh::validate_remote_path(&self.root_path)
            .map_err(|error| IpcError::invalid_format("root_path", error.to_string()))
    }
}

/// `ssh_server_list`（无参数）：返回已保存的服务器与连接状态。
#[derive(Debug, Default, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct SshServerListRequest {}

impl CommandRequest for SshServerListRequest {}

/// `ssh_server_save`：登录并保存（或更新）一台 SSH 服务器。
#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct SshServerSaveRequest {
    /// 更新已有服务器时提供；新建缺省。
    #[serde(default)]
    pub server_id: Option<String>,
    /// 展示名称（≤64 字符）。
    pub name: String,
    /// 主机名或 IP。
    pub host: String,
    /// 端口（缺省 22）。
    #[serde(default = "default_ssh_port")]
    pub port: u16,
    /// SSH 用户名。
    pub username: String,
    /// 认证方式；密码/私钥口令仅本次登录使用并写入系统 keychain。
    pub auth: WorkspaceSshAuthRequest,
    /// 主机密钥策略：`tofu` / `strict`。
    #[serde(default = "default_host_key_policy")]
    pub host_key_policy: String,
}

impl SshServerSaveRequest {
    pub fn ssh_config(&self) -> WorkspaceSshConfig {
        WorkspaceSshConfig {
            host: self.host.clone(),
            port: self.port,
            username: self.username.clone(),
            auth: self.auth.clone(),
            host_key_policy: self.host_key_policy.clone(),
        }
    }
}

impl CommandRequest for SshServerSaveRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if let Some(server_id) = &self.server_id {
            if !is_ulid(server_id) {
                return Err(IpcError::invalid_format(
                    "server_id",
                    "server_id 必须是 26 位 ULID",
                ));
            }
        }
        validate_workspace_name(&self.name)?;
        self.ssh_config().validate()
    }
}

/// `ssh_server_delete`：删除服务器（仍有关联工作区时拒绝）。
#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct SshServerIdRequest {
    pub server_id: String,
}

impl CommandRequest for SshServerIdRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if !is_ulid(&self.server_id) {
            return Err(IpcError::invalid_format(
                "server_id",
                "server_id 必须是 26 位 ULID",
            ));
        }
        Ok(())
    }
}

/// `ssh_server_workspace_add`：在已连接服务器下增加远端工作路径。
#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct SshServerWorkspaceAddRequest {
    pub server_id: String,
    pub name: String,
    pub root_path: String,
}

impl CommandRequest for SshServerWorkspaceAddRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if !is_ulid(&self.server_id) {
            return Err(IpcError::invalid_format(
                "server_id",
                "server_id 必须是 26 位 ULID",
            ));
        }
        validate_workspace_name(&self.name)?;
        aether_ssh::validate_remote_path(&self.root_path)
            .map_err(|error| IpcError::invalid_format("root_path", error.to_string()))
    }
}

/// `ssh_server_list_dir`：列出已保存服务器上的远端目录（用于选择工作路径）。
#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct SshServerListDirRequest {
    pub server_id: String,
    /// 远端目录；缺省/省略时从服务器用户主目录开始。
    #[serde(default)]
    pub path: Option<String>,
}

impl CommandRequest for SshServerListDirRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if !is_ulid(&self.server_id) {
            return Err(IpcError::invalid_format(
                "server_id",
                "server_id 必须是 26 位 ULID",
            ));
        }
        if let Some(path) = &self.path {
            aether_ssh::validate_remote_path(path)
                .map_err(|error| IpcError::invalid_format("path", error.to_string()))?;
        }
        Ok(())
    }
}

fn default_ssh_port() -> u16 {
    22
}

fn default_host_key_policy() -> String {
    "tofu".to_owned()
}

fn validate_ssh_host(value: &str) -> Result<(), IpcError> {
    validate_ssh_token(value, "host", 253)?;
    if value.contains('@') || value.contains('/') || value.contains('\\') {
        return Err(IpcError::invalid_format(
            "host",
            "不能包含 @ / \\（用户名请放 username）",
        ));
    }
    Ok(())
}

fn validate_ssh_token(value: &str, field: &str, max_chars: usize) -> Result<(), IpcError> {
    ensure_not_empty(value, field)?;
    ensure_max_chars(value, field, max_chars)?;
    reject_control_chars(value, field, false)?;
    if value.chars().any(char::is_whitespace) {
        return Err(IpcError::invalid_format(field, "不能包含空白"));
    }
    Ok(())
}

fn validate_ssh_secret(value: &str, field: &str) -> Result<(), IpcError> {
    ensure_max_chars(value, field, 4096)?;
    reject_control_chars(value, field, false)
}

fn validate_ssh_path(value: &str, field: &str) -> Result<(), IpcError> {
    ensure_max_chars(value, field, 4096)?;
    reject_control_chars(value, field, false)
}

/// `workspace_update`（M7-08/ADR-026 §2.1-1）：**仅改名**；`root_path` 不可变
/// （防权限基准漂移），因此不提供 root 字段（未知字段严格拒绝）。
#[derive(Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct WorkspaceUpdateRequest {
    /// 工作区 id（ULID；查无 → `workspace_not_found`）。
    pub workspace_id: String,
    /// 新名称（≤64 字符；非空）。
    pub name: String,
}

impl CommandRequest for WorkspaceUpdateRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if !is_ulid(&self.workspace_id) {
            return Err(IpcError::invalid_format(
                "workspace_id",
                "必须是 26 位 ULID",
            ));
        }
        validate_workspace_name(&self.name)
    }
}

/// `workspace_delete`（M7-08/ADR-026 §2.1-1）：存在会话引用 → `workspace_in_use`
/// （不级联、不改派）；只删行，不删磁盘文件。
#[derive(Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct WorkspaceDeleteRequest {
    /// 工作区 id（ULID；查无 → `workspace_not_found`）。
    pub workspace_id: String,
}

impl CommandRequest for WorkspaceDeleteRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if !is_ulid(&self.workspace_id) {
            return Err(IpcError::invalid_format(
                "workspace_id",
                "必须是 26 位 ULID",
            ));
        }
        Ok(())
    }
}

/// `session_workspace_assign`（M7-08/ADR-026 §2.1-1/2）：会话改派工作区。
///
/// 在途 run（`running`/`queued`）或 `waiting_permission` → `session_busy`（稳定业务码
/// 前缀，`invalid_value`，ADR-018 附录 A-7）；改派后记忆注入源切换、**权限基准不重算**
/// （R15/不变量 11）。
#[derive(Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct SessionWorkspaceAssignRequest {
    pub session_id: String,
    /// 目标工作区 id（ULID；查无 → `workspace_not_found`）。
    pub workspace_id: String,
}

impl CommandRequest for SessionWorkspaceAssignRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if !is_ulid(&self.session_id) {
            return Err(IpcError::invalid_format("session_id", "必须是 26 位 ULID"));
        }
        if !is_ulid(&self.workspace_id) {
            return Err(IpcError::invalid_format(
                "workspace_id",
                "必须是 26 位 ULID",
            ));
        }
        Ok(())
    }
}

// ===== M10-01/ADR-031：编排命令面（11 条） =====

/// 工作流定义序列化上限（ADR-031 D-031-1：256 KiB）。
pub const WORKFLOW_DEFINITION_MAX_BYTES: usize = 262_144;
/// 工作流名称上限（字符）。
pub const WORKFLOW_NAME_MAX_CHARS: usize = 128;
/// 工作流描述上限（字符）。
pub const WORKFLOW_DESCRIPTION_MAX_CHARS: usize = 1_024;
/// 工作流运行输入上限（字节；节点结果上限 64 KiB）。
pub const WORKFLOW_INPUT_MAX_BYTES: usize = 65_536;
/// 工作流列表分页上限。
pub const WORKFLOW_LIST_MAX_LIMIT: u32 = 200;
/// 工作流运行列表分页上限。
pub const WORKFLOW_RUN_LIST_MAX_LIMIT: u32 = 200;

fn validate_workflow_name(name: &str) -> Result<(), IpcError> {
    validate::ensure_not_empty(name, "name")?;
    ensure_max_chars(name, "name", WORKFLOW_NAME_MAX_CHARS)?;
    reject_control_chars(name, "name", false)
}

fn validate_workflow_description(description: Option<&str>) -> Result<(), IpcError> {
    if let Some(description) = description {
        ensure_max_chars(description, "description", WORKFLOW_DESCRIPTION_MAX_CHARS)?;
        reject_control_chars(description, "description", true)?;
    }
    Ok(())
}

fn validate_workflow_definition(definition: &Value) -> Result<(), IpcError> {
    let bytes = serde_json::to_vec(definition)
        .map_err(|error| IpcError::invalid_value(format!("definition 无法序列化：{error}")))?;
    if bytes.len() > WORKFLOW_DEFINITION_MAX_BYTES {
        return Err(IpcError::too_large(
            "definition",
            format!(
                "工作流定义 {} 字节超过上限 {WORKFLOW_DEFINITION_MAX_BYTES}",
                bytes.len()
            ),
        ));
    }
    Ok(())
}

fn validate_workflow_page(limit: Option<u32>, max: u32) -> Result<(), IpcError> {
    if let Some(limit) = limit {
        if limit == 0 || limit > max {
            return Err(IpcError::out_of_range(
                "limit",
                format!("必须在 1..={max} 之间"),
            ));
        }
    }
    Ok(())
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct WorkflowCreateRequest {
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    #[specta(type = crate::json_payload::JsonPayload)]
    pub definition: Value,
    #[serde(default)]
    pub is_template: Option<bool>,
}

impl CommandRequest for WorkflowCreateRequest {
    fn validate(&self) -> Result<(), IpcError> {
        validate_workflow_name(&self.name)?;
        validate_workflow_description(self.description.as_deref())?;
        validate_workflow_definition(&self.definition)
    }
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct WorkflowListRequest {
    #[serde(default)]
    pub limit: Option<u32>,
    #[serde(default)]
    pub offset: Option<u64>,
    #[serde(default)]
    pub include_templates: Option<bool>,
}

impl CommandRequest for WorkflowListRequest {
    fn validate(&self) -> Result<(), IpcError> {
        validate_workflow_page(self.limit, WORKFLOW_LIST_MAX_LIMIT)
    }
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct WorkflowIdRequest {
    pub workflow_id: String,
}

impl CommandRequest for WorkflowIdRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if !is_ulid(&self.workflow_id) {
            return Err(IpcError::invalid_format("workflow_id", "必须是 26 位 ULID"));
        }
        Ok(())
    }
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct WorkflowUpdateRequest {
    pub workflow_id: String,
    pub expected_version: i64,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    #[specta(type = Option<crate::json_payload::JsonPayload>)]
    pub definition: Option<Value>,
    #[serde(default)]
    pub is_template: Option<bool>,
}

impl CommandRequest for WorkflowUpdateRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if !is_ulid(&self.workflow_id) {
            return Err(IpcError::invalid_format("workflow_id", "必须是 26 位 ULID"));
        }
        if self.expected_version < 1 {
            return Err(IpcError::out_of_range("expected_version", "必须 >= 1"));
        }
        if let Some(name) = &self.name {
            validate_workflow_name(name)?;
        }
        validate_workflow_description(self.description.as_deref())?;
        if let Some(definition) = &self.definition {
            validate_workflow_definition(definition)?;
        }
        Ok(())
    }
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct WorkflowDeleteRequest {
    pub workflow_id: String,
    #[serde(default)]
    pub force: Option<bool>,
}

impl CommandRequest for WorkflowDeleteRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if !is_ulid(&self.workflow_id) {
            return Err(IpcError::invalid_format("workflow_id", "必须是 26 位 ULID"));
        }
        Ok(())
    }
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct WorkflowImportRequest {
    pub source_path: String,
    #[serde(default)]
    pub name_override: Option<String>,
}

impl WorkflowImportRequest {
    /// canonicalize 后的源文件路径（存在文件 + `.json` 后缀）。
    pub fn canonical_source_path(&self) -> Result<std::path::PathBuf, IpcError> {
        path::validate_external_file(&self.source_path, "json")
    }
}

impl CommandRequest for WorkflowImportRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if self.source_path.is_empty() {
            return Err(IpcError::invalid_value("source_path 不能为空"));
        }
        ensure_max_chars(&self.source_path, "source_path", MAX_PATH_CHARS)?;
        if let Some(name) = &self.name_override {
            validate_workflow_name(name)?;
        }
        Ok(())
    }
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct WorkflowRunRequest {
    pub workflow_id: String,
    pub session_id: String,
    #[serde(default)]
    #[specta(type = Option<crate::json_payload::JsonPayload>)]
    pub input: Option<Value>,
    #[serde(default)]
    pub priority: Option<i64>,
}

impl CommandRequest for WorkflowRunRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if !is_ulid(&self.workflow_id) {
            return Err(IpcError::invalid_format("workflow_id", "必须是 26 位 ULID"));
        }
        if !is_ulid(&self.session_id) {
            return Err(IpcError::invalid_format("session_id", "必须是 26 位 ULID"));
        }
        if let Some(input) = &self.input {
            let bytes = serde_json::to_vec(input)
                .map_err(|error| IpcError::invalid_value(format!("input 无法序列化：{error}")))?;
            if bytes.len() > WORKFLOW_INPUT_MAX_BYTES {
                return Err(IpcError::too_large(
                    "input",
                    format!("input 超过上限 {WORKFLOW_INPUT_MAX_BYTES} 字节"),
                ));
            }
        }
        if let Some(priority) = self.priority {
            if !(-100..=100).contains(&priority) {
                return Err(IpcError::out_of_range("priority", "必须在 -100..=100 之间"));
            }
        }
        Ok(())
    }
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct WorkflowRunGetRequest {
    pub workflow_run_id: String,
    #[serde(default)]
    pub include_nodes: Option<bool>,
}

impl CommandRequest for WorkflowRunGetRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if !is_ulid(&self.workflow_run_id) {
            return Err(IpcError::invalid_format(
                "workflow_run_id",
                "必须是 26 位 ULID",
            ));
        }
        Ok(())
    }
}

/// 工作流运行状态（ADR-031 D-031-3；终态 + 活动态）。
pub const WORKFLOW_RUN_STATUSES: [&str; 6] = [
    "queued",
    "running",
    "succeeded",
    "failed",
    "cancelled",
    "interrupted",
];

#[derive(Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct WorkflowRunListRequest {
    #[serde(default)]
    pub workflow_id: Option<String>,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub limit: Option<u32>,
    #[serde(default)]
    pub offset: Option<u64>,
}

impl CommandRequest for WorkflowRunListRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if let Some(workflow_id) = &self.workflow_id {
            if !is_ulid(workflow_id) {
                return Err(IpcError::invalid_format("workflow_id", "必须是 26 位 ULID"));
            }
        }
        if let Some(session_id) = &self.session_id {
            if !is_ulid(session_id) {
                return Err(IpcError::invalid_format("session_id", "必须是 26 位 ULID"));
            }
        }
        if let Some(status) = &self.status {
            if !WORKFLOW_RUN_STATUSES.contains(&status.as_str()) {
                return Err(IpcError::invalid_enum(
                    "status",
                    format!(
                        "运行状态非法（{status}）；允许值：{}",
                        WORKFLOW_RUN_STATUSES.join(" / ")
                    ),
                ));
            }
        }
        validate_workflow_page(self.limit, WORKFLOW_RUN_LIST_MAX_LIMIT)
    }
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct WorkflowRunCancelRequest {
    pub workflow_run_id: String,
    #[serde(default)]
    pub reason: Option<String>,
}

impl CommandRequest for WorkflowRunCancelRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if !is_ulid(&self.workflow_run_id) {
            return Err(IpcError::invalid_format(
                "workflow_run_id",
                "必须是 26 位 ULID",
            ));
        }
        if let Some(reason) = &self.reason {
            ensure_max_chars(reason, "reason", 1_024)?;
            reject_control_chars(reason, "reason", true)?;
        }
        Ok(())
    }
}

/// `workflow_run_delete`：删除终态单次运行及其受管资源，保留看板任务与结果文字。
#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct WorkflowRunDeleteRequest {
    pub workflow_run_id: String,
}

impl CommandRequest for WorkflowRunDeleteRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if !is_ulid(&self.workflow_run_id) {
            return Err(IpcError::invalid_format(
                "workflow_run_id",
                "必须是 26 位 ULID",
            ));
        }
        Ok(())
    }
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct WorkflowNodeRetryRequest {
    pub workflow_run_id: String,
    pub node_id: String,
    #[serde(default)]
    pub reset_downstream: Option<bool>,
}

impl CommandRequest for WorkflowNodeRetryRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if !is_ulid(&self.workflow_run_id) {
            return Err(IpcError::invalid_format(
                "workflow_run_id",
                "必须是 26 位 ULID",
            ));
        }
        if self.node_id.is_empty() || self.node_id.len() > 64 {
            return Err(IpcError::invalid_value("node_id 必须为 1..=64 字符"));
        }
        Ok(())
    }
}

// ===== M10-02/ADR-032：子 Agent 命令面（5 条） =====

/// 子 Agent 角色/模式（`role` 与 `mode` 同一枚举；缺省 `mode=role`）。
pub const SUBAGENT_ROLES: [&str; 3] = ["explore", "review", "custom"];
/// 子 Agent 模板（ADR-032 附录 C）。
pub const SUBAGENT_TEMPLATES: [&str; 3] = ["parallel_explore", "adversarial_review", "custom"];

/// `subagent_spawn`：父会话派生子 Agent（ADR-032 D-032-2）。
#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct SubagentSpawnRequest {
    pub parent_session_id: String,
    pub role: String,
    pub purpose: String,
    #[serde(default)]
    pub mode: Option<String>,
    #[serde(default)]
    pub template: Option<String>,
    #[serde(default)]
    pub context_refs: Vec<SubagentContextRef>,
    #[serde(default)]
    pub runtime_id: Option<String>,
    #[serde(default)]
    pub provider_id: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub permission_mode: Option<String>,
    #[serde(default)]
    pub timeout_ms: Option<i64>,
}

/// 显式上下文引用（ADR-032 D-032-3：子会话只接收显式上下文）。
#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct SubagentContextRef {
    /// `text|file|directory`。
    pub kind: String,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub text: Option<String>,
}

impl SubagentSpawnRequest {
    /// 请求的权限模式（已校验）；`None` = 继承父档位。
    pub fn permission_mode_value(&self) -> Result<Option<aether_core::PermissionMode>, IpcError> {
        permission_mode_value(self.permission_mode.as_deref())
    }

    /// 有效 mode（缺省 = role）。
    pub fn mode_value(&self) -> &str {
        self.mode.as_deref().unwrap_or(&self.role)
    }
}

impl CommandRequest for SubagentSpawnRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if !is_ulid(&self.parent_session_id) {
            return Err(IpcError::invalid_format(
                "parent_session_id",
                "必须是 26 位 ULID",
            ));
        }
        if !SUBAGENT_ROLES.contains(&self.role.as_str()) {
            return Err(IpcError::invalid_enum(
                "role",
                "允许值：explore / review / custom",
            ));
        }
        if let Some(mode) = &self.mode {
            if !SUBAGENT_ROLES.contains(&mode.as_str()) {
                return Err(IpcError::invalid_enum(
                    "mode",
                    "允许值：explore / review / custom",
                ));
            }
        }
        if let Some(template) = &self.template {
            if !SUBAGENT_TEMPLATES.contains(&template.as_str()) {
                return Err(IpcError::invalid_enum(
                    "template",
                    "允许值：parallel_explore / adversarial_review / custom",
                ));
            }
        }
        validate::ensure_not_empty(&self.purpose, "purpose")?;
        ensure_max_chars(&self.purpose, "purpose", 2_048)?;
        reject_control_chars(&self.purpose, "purpose", true)?;
        if self.context_refs.len() > aether_core::SUBAGENT_CONTEXT_REFS_MAX {
            return Err(IpcError::too_large(
                "context_refs",
                format!(
                    "上下文引用上限 {} 条",
                    aether_core::SUBAGENT_CONTEXT_REFS_MAX
                ),
            ));
        }
        let mut total_text = 0usize;
        for entry in &self.context_refs {
            match entry.kind.as_str() {
                "text" => {
                    let Some(text) = &entry.text else {
                        return Err(IpcError::invalid_value(
                            "context_refs[].text：kind=text 时必填",
                        ));
                    };
                    if text.is_empty() {
                        return Err(IpcError::invalid_value("context_refs[].text 不能为空"));
                    }
                    total_text = total_text.saturating_add(text.len());
                }
                "file" | "directory" => {
                    let path = entry.path.as_deref().ok_or_else(|| {
                        IpcError::invalid_value("context_refs[].path：file/directory 时必填")
                    })?;
                    if path.is_empty() {
                        return Err(IpcError::invalid_value("context_refs[].path 不能为空"));
                    }
                    path::validate_artifact_path(path)?;
                }
                other => {
                    return Err(IpcError::invalid_enum(
                        "context_refs[].kind",
                        format!("引用类型非法（{other}）；允许值：text / file / directory"),
                    ))
                }
            }
        }
        if total_text > aether_core::SUBAGENT_CONTEXT_TEXT_MAX_BYTES {
            return Err(IpcError::too_large(
                "context_refs[].text",
                format!(
                    "上下文文本合计上限 {} 字节",
                    aether_core::SUBAGENT_CONTEXT_TEXT_MAX_BYTES
                ),
            ));
        }
        if let Some(runtime_id) = &self.runtime_id {
            validate::validate_identifier(runtime_id, "runtime_id")?;
        }
        if let Some(provider_id) = &self.provider_id {
            if !is_ulid(provider_id) {
                return Err(IpcError::invalid_format("provider_id", "必须是 26 位 ULID"));
            }
        }
        if let Some(model) = &self.model {
            validate::validate_model(model, "model")?;
        }
        self.permission_mode_value()?;
        // ADR-043 D-043-11：取消 2h 上限；参数保留兼容，负值拒绝，运行时按 0（不设）处理。
        if let Some(timeout_ms) = self.timeout_ms {
            if timeout_ms < 0 {
                return Err(IpcError::out_of_range(
                    "timeout_ms",
                    "必须 >= 0（ADR-043：0 = 不设绝对超时）",
                ));
            }
        }
        Ok(())
    }
}

/// `subagent_list`：父会话子 Agent 树（唯一树入口）。
#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct SubagentListRequest {
    pub parent_session_id: String,
    #[serde(default)]
    pub include_completed: Option<bool>,
}

impl CommandRequest for SubagentListRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if !is_ulid(&self.parent_session_id) {
            return Err(IpcError::invalid_format(
                "parent_session_id",
                "必须是 26 位 ULID",
            ));
        }
        Ok(())
    }
}

/// `subagent_cancel`：取消子 Agent（父取消树级联入口；ADR-032 D-032-3）。
#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct SubagentCancelRequest {
    pub child_session_id: String,
    #[serde(default)]
    pub reason: Option<String>,
}

impl CommandRequest for SubagentCancelRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if !is_ulid(&self.child_session_id) {
            return Err(IpcError::invalid_format(
                "child_session_id",
                "必须是 26 位 ULID",
            ));
        }
        if let Some(reason) = &self.reason {
            ensure_max_chars(reason, "reason", 512)?;
            reject_control_chars(reason, "reason", true)?;
        }
        Ok(())
    }
}

/// `subagent_resolve`：父处置（`accept|reject|rerun`；ADR-032 D-032-4）。
#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct SubagentResolveRequest {
    pub child_session_id: String,
    pub decision: String,
    #[serde(default)]
    pub note: Option<String>,
}

impl CommandRequest for SubagentResolveRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if !is_ulid(&self.child_session_id) {
            return Err(IpcError::invalid_format(
                "child_session_id",
                "必须是 26 位 ULID",
            ));
        }
        if !["accept", "reject", "rerun"].contains(&self.decision.as_str()) {
            return Err(IpcError::invalid_enum(
                "decision",
                "允许值：accept / reject / rerun",
            ));
        }
        if let Some(note) = &self.note {
            ensure_max_chars(note, "note", 2_048)?;
            reject_control_chars(note, "note", true)?;
        }
        Ok(())
    }
}

/// `subagent_result_get`：父会话按需拉取完整结果（UTF-8 字节分页）。
#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct SubagentResultGetRequest {
    pub parent_session_id: String,
    pub child_session_id: String,
    #[serde(default)]
    pub offset: Option<u64>,
    #[serde(default)]
    pub limit_bytes: Option<u32>,
}

impl CommandRequest for SubagentResultGetRequest {
    fn validate(&self) -> Result<(), IpcError> {
        for (field, value) in [
            ("parent_session_id", &self.parent_session_id),
            ("child_session_id", &self.child_session_id),
        ] {
            if !is_ulid(value) {
                return Err(IpcError::invalid_format(field, "必须是 26 位 ULID"));
            }
        }
        if let Some(limit_bytes) = self.limit_bytes {
            if !(1..=16_384).contains(&limit_bytes) {
                return Err(IpcError::out_of_range(
                    "limit_bytes",
                    "必须在 1..=16384 字节（ADR-032：16KiB/页）",
                ));
            }
        }
        Ok(())
    }
}

// ===== 新版工作流运行引擎 / 任务看板 / 工作树管理命令（v1.1） =====

/// `workflow_test_run`：从画布发起独立测试运行（不占正式触发记录、不受启用状态限制）。
#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct WorkflowTestRunRequest {
    pub workflow_id: String,
    #[serde(default)]
    pub expected_version: Option<i64>,
    #[serde(default)]
    pub entry_node_id: Option<String>,
    #[serde(default)]
    pub workspace_id: Option<String>,
    #[serde(default)]
    #[specta(type = Option<crate::json_payload::JsonPayload>)]
    pub input: Option<Value>,
}

impl CommandRequest for WorkflowTestRunRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if !is_ulid(&self.workflow_id) {
            return Err(IpcError::invalid_format("workflow_id", "必须是 26 位 ULID"));
        }
        if let Some(version) = self.expected_version {
            if version < 1 {
                return Err(IpcError::out_of_range("expected_version", "必须 >= 1"));
            }
        }
        if let Some(entry) = &self.entry_node_id {
            ensure_not_empty(entry, "entry_node_id")?;
            ensure_max_chars(entry, "entry_node_id", 64)?;
        }
        if let Some(workspace_id) = &self.workspace_id {
            if !is_ulid(workspace_id) {
                return Err(IpcError::invalid_format("workspace_id", "必须是 26 位 ULID"));
            }
        }
        if let Some(input) = &self.input {
            let bytes = serde_json::to_vec(input)
                .map_err(|error| IpcError::invalid_value(format!("input 无法序列化：{error}")))?;
            if bytes.len() > WORKFLOW_INPUT_MAX_BYTES * 4 {
                return Err(IpcError::too_large(
                    "input",
                    format!("input 超过上限 {} 字节", WORKFLOW_INPUT_MAX_BYTES * 4),
                ));
            }
        }
        Ok(())
    }
}

/// `workflow_approval_resolve`：业务人工确认待办决定（与工具授权审批相互独立）。
#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct WorkflowApprovalResolveRequest {
    pub approval_id: String,
    pub expected_version: i64,
    pub decision: String,
    #[serde(default)]
    pub note: Option<String>,
    /// 打回时必须选定的图上上游 BOT 节点标识。
    #[serde(default)]
    pub rework_target: Option<String>,
}

impl CommandRequest for WorkflowApprovalResolveRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if !is_ulid(&self.approval_id) {
            return Err(IpcError::invalid_format("approval_id", "必须是 26 位 ULID"));
        }
        if self.expected_version < 1 {
            return Err(IpcError::out_of_range("expected_version", "必须 >= 1"));
        }
        if !matches!(self.decision.as_str(), "approve" | "reject" | "rework") {
            return Err(IpcError::invalid_enum(
                "decision",
                "只能是 approve / reject / rework",
            ));
        }
        if let Some(note) = &self.note {
            ensure_max_chars(note, "note", 2_048)?;
            reject_control_chars(note, "note", true)?;
        }
        if let Some(target) = &self.rework_target {
            ensure_not_empty(target, "rework_target")?;
            ensure_max_chars(target, "rework_target", 64)?;
        }
        if self.decision == "rework" {
            if self.note.as_deref().is_none_or(|note| note.trim().is_empty()) {
                return Err(IpcError::invalid_value("打回必须填写意见"));
            }
            if self.rework_target.is_none() {
                return Err(IpcError::missing_field("rework_target"));
            }
        }
        Ok(())
    }
}

/// `workflow_run_changes`：读取新版运行的并行工作树差异预览。
#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct WorkflowRunChangesRequest {
    pub workflow_run_id: String,
}

impl CommandRequest for WorkflowRunChangesRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if !is_ulid(&self.workflow_run_id) {
            return Err(IpcError::invalid_format(
                "workflow_run_id",
                "必须是 26 位 ULID",
            ));
        }
        Ok(())
    }
}

/// `workflow_run_worktree`：并行运行工作树操作（diff / merge / discard）。
#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct WorkflowRunWorktreeRequest {
    pub workflow_run_id: String,
    pub action: String,
    #[serde(default)]
    pub note: Option<String>,
}

impl CommandRequest for WorkflowRunWorktreeRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if !is_ulid(&self.workflow_run_id) {
            return Err(IpcError::invalid_format(
                "workflow_run_id",
                "必须是 26 位 ULID",
            ));
        }
        if !matches!(
            self.action.as_str(),
            "diff" | "merge" | "discard" | "cleanup_failed"
        ) {
            return Err(IpcError::invalid_enum(
                "action",
                "只能是 diff / merge / discard / cleanup_failed",
            ));
        }
        if let Some(note) = &self.note {
            ensure_max_chars(note, "note", 2_048)?;
            reject_control_chars(note, "note", true)?;
        }
        Ok(())
    }
}

/// `workflow_artifact_export`：将受管产物导出到用户另存位置（或桌面预览临时路径）。
#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct WorkflowArtifactExportRequest {
    pub workflow_run_id: String,
    pub artifact_id: String,
    /// 最终目标路径（文件目标 = 文件路径；目录产物 = 目标目录路径）；父目录必须存在。
    pub target_path: String,
}

impl CommandRequest for WorkflowArtifactExportRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if !is_ulid(&self.workflow_run_id) {
            return Err(IpcError::invalid_format(
                "workflow_run_id",
                "必须是 26 位 ULID",
            ));
        }
        if !is_ulid(&self.artifact_id) {
            return Err(IpcError::invalid_format(
                "artifact_id",
                "必须是 26 位 ULID",
            ));
        }
        ensure_not_empty(&self.target_path, "target_path")?;
        ensure_max_chars(&self.target_path, "target_path", MAX_PATH_CHARS)?;
        reject_control_chars(&self.target_path, "target_path", false)?;
        Ok(())
    }
}

/// `workflow_plan`：一句话编排的真实模型规划调用（只返回规划 JSON，不执行工具/不落库）。
#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct WorkflowPlanRequest {
    #[specta(type = crate::json_payload::JsonPayload)]
    pub input: Value,
}

impl CommandRequest for WorkflowPlanRequest {
    fn validate(&self) -> Result<(), IpcError> {
        let Some(object) = self.input.as_object() else {
            return Err(IpcError::invalid_type("input 必须是 JSON 对象"));
        };
        if !object.get("goal").is_some_and(Value::is_string) {
            return Err(IpcError::invalid_value("input.goal 必须是字符串"));
        }
        if !object.get("current_graph").is_some_and(Value::is_object) {
            return Err(IpcError::invalid_value("input.current_graph 必须是对象"));
        }
        let bytes = serde_json::to_vec(&self.input)
            .map_err(|error| IpcError::invalid_value(format!("input 无法序列化：{error}")))?;
        if bytes.len() > WORKFLOW_DEFINITION_MAX_BYTES {
            return Err(IpcError::too_large(
                "input",
                format!(
                    "规划输入 {} 字节超过上限 {} 字节",
                    bytes.len(),
                    WORKFLOW_DEFINITION_MAX_BYTES
                ),
            ));
        }
        Ok(())
    }
}

/// `board_task_list`：后端看板任务清单。
#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct BoardTaskListRequest {
    #[serde(default)]
    pub include_terminal: Option<bool>,
}

impl CommandRequest for BoardTaskListRequest {
    fn validate(&self) -> Result<(), IpcError> {
        Ok(())
    }
}

#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct BoardTaskBindingInput {
    pub kind: String,
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub entry_node_id: Option<String>,
}

/// `board_task_save`：新建或编辑看板任务（只绑定不自动启动）。
#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct BoardTaskSaveRequest {
    #[serde(default)]
    pub task_id: Option<String>,
    #[serde(default)]
    pub expected_version: Option<i64>,
    pub title: String,
    #[serde(default)]
    pub content: String,
    #[serde(default)]
    pub project: String,
    #[serde(default)]
    pub start_at: Option<String>,
    #[serde(default)]
    pub end_at: Option<String>,
    #[serde(default)]
    pub binding: Option<BoardTaskBindingInput>,
    #[serde(default)]
    pub status: Option<String>,
}

fn validate_board_task_status(field: &str, status: &str) -> Result<(), IpcError> {
    if !matches!(
        status,
        "unscheduled" | "queued" | "in_progress" | "done" | "failed"
    ) {
        return Err(IpcError::invalid_enum(
            field,
            "只能是 unscheduled / queued / in_progress / done / failed",
        ));
    }
    Ok(())
}

fn validate_board_binding(binding: &BoardTaskBindingInput) -> Result<(), IpcError> {
    if !matches!(binding.kind.as_str(), "bot" | "workflow") {
        return Err(IpcError::invalid_enum(
            "binding.kind",
            "只能是 bot / workflow",
        ));
    }
    ensure_not_empty(&binding.id, "binding.id")?;
    ensure_max_chars(&binding.id, "binding.id", 128)?;
    ensure_not_empty(&binding.name, "binding.name")?;
    ensure_max_chars(&binding.name, "binding.name", 256)?;
    if let Some(entry) = &binding.entry_node_id {
        ensure_not_empty(entry, "binding.entry_node_id")?;
        ensure_max_chars(entry, "binding.entry_node_id", 64)?;
    }
    Ok(())
}

impl CommandRequest for BoardTaskSaveRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if let Some(task_id) = &self.task_id {
            if !is_ulid(task_id) {
                return Err(IpcError::invalid_format("task_id", "必须是 26 位 ULID"));
            }
            if self.expected_version.is_none_or(|version| version < 1) {
                return Err(IpcError::missing_field("expected_version"));
            }
        }
        ensure_not_empty(&self.title, "title")?;
        ensure_max_chars(&self.title, "title", 256)?;
        reject_control_chars(&self.title, "title", false)?;
        ensure_max_chars(&self.content, "content", 65_536)?;
        ensure_max_chars(&self.project, "project", 128)?;
        if let Some(start) = &self.start_at {
            ensure_max_chars(start, "start_at", 64)?;
        }
        if let Some(end) = &self.end_at {
            ensure_max_chars(end, "end_at", 64)?;
        }
        if let Some(binding) = &self.binding {
            validate_board_binding(binding)?;
        }
        if let Some(status) = &self.status {
            validate_board_task_status("status", status)?;
        }
        Ok(())
    }
}

/// `board_task_move`：拖动/推进任务状态；绑定工作流时由后端判定是否入队。
#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct BoardTaskMoveRequest {
    pub task_id: String,
    pub expected_version: i64,
    pub status: String,
}

impl CommandRequest for BoardTaskMoveRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if !is_ulid(&self.task_id) {
            return Err(IpcError::invalid_format("task_id", "必须是 26 位 ULID"));
        }
        if self.expected_version < 1 {
            return Err(IpcError::out_of_range("expected_version", "必须 >= 1"));
        }
        validate_board_task_status("status", &self.status)
    }
}

/// `board_task_delete`：硬删除看板任务（不删除关联运行）。
#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct BoardTaskDeleteRequest {
    pub task_id: String,
}

impl CommandRequest for BoardTaskDeleteRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if !is_ulid(&self.task_id) {
            return Err(IpcError::invalid_format("task_id", "必须是 26 位 ULID"));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct BoardTaskMigrationItem {
    pub local_id: String,
    pub title: String,
    #[serde(default)]
    pub content: String,
    #[serde(default)]
    pub project: String,
    #[serde(default)]
    pub start_at: Option<String>,
    #[serde(default)]
    pub end_at: Option<String>,
    #[serde(default)]
    pub binding: Option<BoardTaskBindingInput>,
    pub status: String,
    #[serde(default)]
    pub created_at: i64,
    #[serde(default)]
    pub updated_at: i64,
}

/// `board_task_migrate`：把桌面本地看板记录批量迁移到后端（按本地来源+原标识去重）。
#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct BoardTaskMigrateRequest {
    pub tasks: Vec<BoardTaskMigrationItem>,
}

impl CommandRequest for BoardTaskMigrateRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if self.tasks.len() > 500 {
            return Err(IpcError::too_large("tasks", "一次最多迁移 500 条任务"));
        }
        for (index, task) in self.tasks.iter().enumerate() {
            ensure_not_empty(&task.local_id, "local_id")?;
            ensure_max_chars(&task.local_id, "local_id", 128)?;
            ensure_not_empty(&task.title, "title")?;
            ensure_max_chars(&task.title, "title", 256)?;
            ensure_max_chars(&task.content, "content", 65_536)?;
            ensure_max_chars(&task.project, "project", 128)?;
            validate_board_task_status("status", &task.status)?;
            if let Some(binding) = &task.binding {
                validate_board_binding(binding)?;
            }
            let _ = index;
        }
        Ok(())
    }
}
