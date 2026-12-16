//! Bot 统一编排内核（ADR-047 D-047-9/D-047-10；WBS T3-1/T3-2/T3-3）。
//!
//! 工作流 Bot 节点与会话内自主派遣共用本模块的语义：
//! - **工具注册**：`delegate_to_<short_uuid>`（默认 8 位；同会话冲突扩展 12 位），
//!   描述首行强制锚定 `【目标角色：<bot.name>】`；
//! - **双向授权 + 深度 1 + 次数上限**：仅普通助手会话可派遣；被调起 Bot 的上下文
//!   不注册任何 `delegate_to_*` 工具；达到上限后不再暴露工具；
//! - **三段式结果信封**：`submit_task_result` → 调用方模型结构化提取 → 4 KiB
//!   截断保底信封；
//! - **树形取消**：按「释放挂起审批 → 级联终止子代理 → 终止主 Runtime」顺序回收。
//!
//! 本模块只承载可测的纯逻辑与编排协议；真实 Runtime 拉起由执行器注入。

use std::collections::BTreeMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex};

use aether_core::{
    truncate_utf8, Bot, BotCallSource, BotId, Session, SessionType, BOT_DELEGATION_DEPTH_MAX,
    BOT_ENVELOPE_CONCLUSION_MAX_BYTES,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

/// 派遣工具名前缀。
pub const DELEGATE_TOOL_PREFIX: &str = "delegate_to_";
/// 短 id 缺省长度（Bot id 前 8 位 ASCII）。
pub const DELEGATE_SHORT_ID_LEN: usize = 8;
/// 冲突时扩展长度。
pub const DELEGATE_SHORT_ID_EXTENDED_LEN: usize = 12;
/// 派遣工具描述固定输入契约行。
pub const DELEGATE_INPUT_CONTRACT: &str =
    "输入契约：请明确描述任务目标、上下文文件路径及预期产物。";

/// 派遣调用方来源。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DelegationCaller {
    GeneralAssistant,
    Workflow,
}

impl DelegationCaller {
    pub const fn source(self) -> BotCallSource {
        match self {
            Self::GeneralAssistant => BotCallSource::GeneralAssistant,
            Self::Workflow => BotCallSource::Workflow,
        }
    }
}

/// 派遣工具（下发给调用方 Runtime 的独立工具定义）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DelegationTool {
    pub name: String,
    pub description: String,
    pub bot_id: BotId,
    pub bot_name: String,
}

/// 派遣拒绝原因（稳定码；命令层映射为 IPC/业务错误）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DelegationError {
    /// 运行期熔断开关关闭（`enable_session_bot_delegation=false`）。
    Disabled,
    /// 单 Bot 会话禁止派遣（等价于 Bot 互调）。
    SingleBotCannotDelegate,
    /// 目标不在会话 `allowed_bots` 名册。
    NotInRoster,
    /// 目标 Bot 不接受该来源（默认拒绝）。
    NotAccepted,
    /// 目标 Bot 已归档。
    Archived,
    /// 超过每会话次数上限。
    LimitReached,
    /// 派遣深度超过 1（检出环）。
    DepthExceeded,
    /// 首次组合尚未确认。
    ConfirmationRequired,
}

impl DelegationError {
    pub const fn code(self) -> &'static str {
        match self {
            Self::Disabled => "session_bot_delegation_disabled",
            Self::SingleBotCannotDelegate => "single_bot_cannot_delegate",
            Self::NotInRoster => "bot_not_in_allowed_bots",
            Self::NotAccepted => "bot_not_accepts_from",
            Self::Archived => "bot_archived",
            Self::LimitReached => "bot_delegate_limit_reached",
            Self::DepthExceeded => "bot_delegation_depth_exceeded",
            Self::ConfirmationRequired => "bot_delegation_confirmation_required",
        }
    }
}

/// 派遣配置（运行期熔断 + 深度）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DelegationConfig {
    /// 系统设置 `enable_session_bot_delegation`（默认 `true`）。
    pub enabled: bool,
    /// 当前调用深度（根普通助手 = 0；被调起 Bot = 1）。
    pub depth: u32,
}

impl Default for DelegationConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            depth: 0,
        }
    }
}

/// 计算当前会话可暴露的派遣工具（ADR-047 D-047-9）。
///
/// 过滤顺序：开关 → 会话形态 → 名册 → 来源授权 → 归档 → 次数上限。
/// Bot 工具名在同一会话内做前缀冲突检测（8 → 12 位）。
pub fn delegation_tools(
    session: &Session,
    bots: &[Bot],
    config: DelegationConfig,
) -> Vec<DelegationTool> {
    delegation_tools_with_exhausted(session, bots, config, false)
}

/// 同上，但可选择包含已达上限的 Bot（工具门用于返回明确的 limit 错误）。
pub fn delegation_tools_with_exhausted(
    session: &Session,
    bots: &[Bot],
    config: DelegationConfig,
    include_exhausted: bool,
) -> Vec<DelegationTool> {
    if !config.enabled
        || session.session_type == SessionType::SingleBot
        || config.depth >= BOT_DELEGATION_DEPTH_MAX
    {
        return Vec::new();
    }
    let roster: Vec<&Bot> = bots
        .iter()
        .filter(|bot| {
            session.allowed_bots.contains(&bot.id)
                && bot.archived_at.is_none()
                && bot.accepts(BotCallSource::GeneralAssistant)
                && (include_exhausted
                    || session
                        .bot_delegation_counts
                        .get(bot.id.as_str())
                        .copied()
                        .unwrap_or(0)
                        < bot.delegate_limit)
        })
        .collect();
    let mut names = assign_tool_names(&roster);
    let mut tools = Vec::new();
    for bot in roster {
        let Some(name) = names.remove(bot.id.as_str()) else {
            continue;
        };
        tools.push(DelegationTool {
            description: tool_description(bot),
            name,
            bot_id: bot.id.clone(),
            bot_name: bot.name.clone(),
        });
    }
    tools
}

/// 计算工具名映射（8 位；冲突时同冲突组统一扩展 12 位）。
pub fn assign_tool_names(bots: &[&Bot]) -> BTreeMap<String, String> {
    let short = |bot: &Bot, len: usize| -> String {
        let id = bot.id.as_str();
        let take = id.len().min(len);
        // Bot id 为 ULID ASCII；防御性处理非 ASCII（按字符截断）。
        id.chars().take(take).collect()
    };
    let mut by_short: BTreeMap<String, Vec<&Bot>> = BTreeMap::new();
    for bot in bots {
        by_short
            .entry(short(bot, DELEGATE_SHORT_ID_LEN))
            .or_default()
            .push(bot);
    }
    let mut mapping = BTreeMap::new();
    for (prefix, group) in by_short {
        if group.len() == 1 {
            mapping.insert(
                group[0].id.as_str().to_owned(),
                format!("{DELEGATE_TOOL_PREFIX}{prefix}"),
            );
            continue;
        }
        for bot in group {
            let extended = short(bot, DELEGATE_SHORT_ID_EXTENDED_LEN);
            mapping.insert(
                bot.id.as_str().to_owned(),
                format!("{DELEGATE_TOOL_PREFIX}{extended}"),
            );
        }
    }
    mapping
}

/// 派遣工具描述（首行强制锚定目标角色；description 作为工具说明暴露）。
pub fn tool_description(bot: &Bot) -> String {
    format!(
        "【目标角色：{}】{}\n{DELEGATE_INPUT_CONTRACT}",
        bot.name, bot.description
    )
}

/// 派遣授权校验（双向授权 + 深度 + 限额 + 首次确认）。
///
/// `confirmed` 为 `(session_id, bot_id)` 组合是否已确认；`false` 时返回
/// [`DelegationError::ConfirmationRequired`]（拒批不消耗配额）。
pub fn authorize_delegation(
    session: &Session,
    bot: &Bot,
    caller: DelegationCaller,
    config: DelegationConfig,
    confirmed: bool,
) -> Result<(), DelegationError> {
    if !config.enabled {
        return Err(DelegationError::Disabled);
    }
    if config.depth >= BOT_DELEGATION_DEPTH_MAX {
        return Err(DelegationError::DepthExceeded);
    }
    if session.session_type == SessionType::SingleBot {
        return Err(DelegationError::SingleBotCannotDelegate);
    }
    if !session.allowed_bots.contains(&bot.id) {
        return Err(DelegationError::NotInRoster);
    }
    if bot.archived_at.is_some() {
        return Err(DelegationError::Archived);
    }
    if !bot.accepts(caller.source()) {
        return Err(DelegationError::NotAccepted);
    }
    let used = session
        .bot_delegation_counts
        .get(bot.id.as_str())
        .copied()
        .unwrap_or(0);
    if used >= bot.delegate_limit {
        return Err(DelegationError::LimitReached);
    }
    if !confirmed {
        return Err(DelegationError::ConfirmationRequired);
    }
    Ok(())
}

/// 递增调用计数（仅在实际拉起 Runtime 时调用；拒批不扣减）。
pub fn increment_delegation(counts: &mut BTreeMap<String, u32>, bot_id: &BotId) -> u32 {
    let entry = counts.entry(bot_id.as_str().to_owned()).or_insert(0);
    *entry = entry.saturating_add(1);
    *entry
}

/// 剩余派遣次数。
pub fn remaining_delegations(session: &Session, bot: &Bot) -> u32 {
    let used = session
        .bot_delegation_counts
        .get(bot.id.as_str())
        .copied()
        .unwrap_or(0);
    bot.delegate_limit.saturating_sub(used)
}

/// 达到上限后注入调用方模型的系统提示说明（不得静默消失）。
pub fn limit_notice(bot: &Bot) -> String {
    format!(
        "Bot「{}」已达本会话调用上限（{} 次）；该工具已从可用工具列表移除。",
        bot.name, bot.delegate_limit
    )
}

/// 信封状态。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EnvelopeStatus {
    Success,
    Failed,
    Aborted,
}

impl EnvelopeStatus {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Success => "success",
            Self::Failed => "failed",
            Self::Aborted => "aborted",
        }
    }
}

/// 结构化结果信封（ADR-047 D-047-9）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BotTaskEnvelope {
    pub status: EnvelopeStatus,
    pub caller: String,
    pub intent: String,
    pub conclusion: String,
    #[serde(default)]
    pub artifacts: Vec<EnvelopeArtifact>,
    #[serde(default)]
    pub open_questions: Vec<String>,
}

/// 产物引用。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EnvelopeArtifact {
    #[serde(rename = "type")]
    pub kind: String,
    pub path: String,
}

/// 调用方模型结构化提取器（第二阶段；复用调用方当前模型）。
pub trait StructuredExtractor: Send + Sync {
    fn extract<'a>(
        &'a self,
        raw: &'a str,
        intent: &'a str,
    ) -> Pin<Box<dyn Future<Output = Option<Value>> + Send + 'a>>;
}

/// 第一/二/三阶段提取。
///
/// 1. `submitted` 为被调起 Bot 通过 `submit_task_result` 主动提交的 JSON；
/// 2. 未提交/非法 → 调用方模型结构化提取；
/// 3. 仍失败 → 保底原文信封（`conclusion` 截断至 4 KiB）。
pub async fn extract_envelope(
    caller: &str,
    intent: &str,
    status: EnvelopeStatus,
    submitted: Option<&Value>,
    raw_final_text: &str,
    extractor: Option<&dyn StructuredExtractor>,
) -> BotTaskEnvelope {
    if let Some(value) = submitted {
        if let Some(envelope) = parse_envelope(value, caller, intent, status) {
            return envelope;
        }
    }
    // 第二阶段确定性降级：末轮文本本身就是 JSON（或 ```json 围栏）时直接解析。
    if let Some(value) = json_candidate(raw_final_text) {
        if let Some(envelope) = parse_envelope(&value, caller, intent, status) {
            return envelope;
        }
    }
    if let Some(extractor) = extractor {
        if let Some(value) = extractor.extract(raw_final_text, intent).await {
            if let Some(envelope) = parse_envelope(&value, caller, intent, status) {
                return envelope;
            }
        }
    }
    fallback_envelope(caller, intent, status, raw_final_text)
}

/// 从末轮文本中提取 JSON 对象（支持纯 JSON 与 ```json 围栏）。
pub(crate) fn json_candidate(raw: &str) -> Option<Value> {
    let trimmed = raw.trim();
    let unfenced = trimmed
        .strip_prefix("```json")
        .or_else(|| trimmed.strip_prefix("```JSON"))
        .or_else(|| trimmed.strip_prefix("```"))
        .and_then(|rest| rest.strip_suffix("```"))
        .map(str::trim)
        .unwrap_or(trimmed);
    if let Ok(value) = serde_json::from_str::<Value>(unfenced) {
        return value.is_object().then_some(value);
    }
    let start = unfenced.find('{')?;
    let end = unfenced.rfind('}')?;
    if end <= start {
        return None;
    }
    let value: Value = serde_json::from_str(&unfenced[start..=end]).ok()?;
    value.is_object().then_some(value)
}

/// 校验并归一化信封（缺 `caller/intent` 时以调用方上下文补齐）。
pub fn parse_envelope(
    value: &Value,
    caller: &str,
    intent: &str,
    fallback_status: EnvelopeStatus,
) -> Option<BotTaskEnvelope> {
    let object = value.as_object()?;
    let status = object
        .get("status")
        .and_then(Value::as_str)
        .and_then(|raw| match raw {
            "success" => Some(EnvelopeStatus::Success),
            "failed" => Some(EnvelopeStatus::Failed),
            "aborted" => Some(EnvelopeStatus::Aborted),
            _ => None,
        })
        .unwrap_or(fallback_status);
    let conclusion = object
        .get("conclusion")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let artifacts = object
        .get("artifacts")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    let kind = item.get("type").and_then(Value::as_str)?;
                    let path = item.get("path").and_then(Value::as_str)?;
                    Some(EnvelopeArtifact {
                        kind: kind.to_owned(),
                        path: path.to_owned(),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    let open_questions = object
        .get("open_questions")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    Some(BotTaskEnvelope {
        status,
        caller: object
            .get("caller")
            .and_then(Value::as_str)
            .filter(|value| !value.trim().is_empty())
            .unwrap_or(caller)
            .to_owned(),
        intent: object
            .get("intent")
            .and_then(Value::as_str)
            .filter(|value| !value.trim().is_empty())
            .unwrap_or(intent)
            .to_owned(),
        conclusion: truncate_utf8(conclusion, BOT_ENVELOPE_CONCLUSION_MAX_BYTES)
            .0
            .to_owned(),
        artifacts,
        open_questions,
    })
}

/// 第三阶段保底信封：原文截断至 4 KiB。
pub fn fallback_envelope(
    caller: &str,
    intent: &str,
    status: EnvelopeStatus,
    raw: &str,
) -> BotTaskEnvelope {
    BotTaskEnvelope {
        status,
        caller: caller.to_owned(),
        intent: intent.to_owned(),
        conclusion: truncate_utf8(raw, BOT_ENVELOPE_CONCLUSION_MAX_BYTES)
            .0
            .to_owned(),
        artifacts: Vec::new(),
        open_questions: Vec::new(),
    }
}

/// 信封 JSON（回灌调用方的稳定形状）。
pub fn envelope_json(envelope: &BotTaskEnvelope) -> Value {
    json!(envelope)
}

/// 取消阶段（严格逆序回收；ADR-047 D-047-10 A）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CancelPhase {
    /// 1. 释放挂起 UI 审批/记忆确认（统一返回 `Cancelled`）。
    ReleaseApprovals,
    /// 2. 级联终止子代理。
    CancelSubagents,
    /// 3. 终止主 Runtime 进程。
    TerminateRuntime,
}

/// 取消回调集合（生产：权限服务/子 Agent 控制/适配器 dispose）。
pub trait CancellationHooks: Send + Sync {
    fn release_pending_approvals(&self);
    fn cancel_subagents(&self);
    fn terminate_runtime(&self);
}

/// 执行三步逆序取消（任一阶段 panic 不得阻断后续清理由调用方兜底）。
pub fn cancel_run(hooks: &dyn CancellationHooks) -> Vec<CancelPhase> {
    hooks.release_pending_approvals();
    hooks.cancel_subagents();
    hooks.terminate_runtime();
    vec![
        CancelPhase::ReleaseApprovals,
        CancelPhase::CancelSubagents,
        CancelPhase::TerminateRuntime,
    ]
}

/// 进程内活跃 Run 标记（物理删除 Bot 前校验）。
#[derive(Debug, Default, Clone)]
pub struct ActiveBotRuns {
    active: Arc<Mutex<BTreeMap<String, u32>>>,
}

impl ActiveBotRuns {
    pub fn begin(&self, bot_id: &str) -> u32 {
        let mut active = self
            .active
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let count = active.entry(bot_id.to_owned()).or_insert(0);
        *count = count.saturating_add(1);
        *count
    }

    pub fn finish(&self, bot_id: &str) {
        let mut active = self
            .active
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(count) = active.get_mut(bot_id) {
            *count = count.saturating_sub(1);
            if *count == 0 {
                active.remove(bot_id);
            }
        }
    }

    pub fn is_active(&self, bot_id: &str) -> bool {
        self.active
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(bot_id)
            .is_some_and(|count| *count > 0)
    }

    pub fn total(&self) -> usize {
        self.active
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use aether_core::{PermissionMode, SessionId, SessionStatus, THINKING_DEPTH_DEFAULT};

    fn bot(id: &str, name: &str) -> Bot {
        Bot {
            id: BotId::new(id).unwrap(),
            name: name.to_owned(),
            description: "desc".to_owned(),
            avatar_ref: None,
            runtime_id: "mock".to_owned(),
            execution_target: aether_core::BotExecutionTarget::FollowSession,
            execution_workspace_id: None,
            model_id: None,
            thinking_depth: None,
            model_fallback: Vec::new(),
            permission: Default::default(),
            tool_allowlist: vec!["fs.read".to_owned()],
            delegate_limit: 2,
            accepts_from: vec![BotCallSource::GeneralAssistant],
            can_delegate_to: Vec::new(),
            memory_enabled: true,
            archived_at: None,
            system_prompt: "prompt".to_owned(),
            is_builtin: false,
            created_at: 1,
            updated_at: 1,
        }
    }

    fn session(allowed: Vec<&str>) -> Session {
        Session {
            id: SessionId::new("01J00000000000000000000S01").unwrap(),
            runtime_id: aether_core::RuntimeId::new("mock").unwrap(),
            workspace_id: None,
            parent_session_id: None,
            title: "t".to_owned(),
            status: SessionStatus::Idle,
            model: None,
            thinking_depth: THINKING_DEPTH_DEFAULT,
            permission_mode: PermissionMode::default(),
            bot_id: None,
            session_type: SessionType::General,
            bot_name_snapshot: None,
            allowed_bots: allowed
                .into_iter()
                .map(|id| BotId::new(id).unwrap())
                .collect(),
            bot_delegation_counts: BTreeMap::new(),
            system_prompt: None,
            config: json!({}),
            token_usage: Default::default(),
            created_at: 1,
            updated_at: 1,
            closed_at: None,
        }
    }

    #[test]
    fn exhausted_delegation_tool_can_still_be_resolved_for_limit_error() {
        let target = bot("01J00000000000000000000B001", "审查");
        let mut exhausted = session(vec![target.id.as_str()]);
        exhausted
            .bot_delegation_counts
            .insert(target.id.as_str().to_owned(), target.delegate_limit);
        assert!(delegation_tools(
            &exhausted,
            std::slice::from_ref(&target),
            DelegationConfig::default()
        )
        .is_empty());
        let listed = delegation_tools_with_exhausted(
            &exhausted,
            std::slice::from_ref(&target),
            DelegationConfig::default(),
            true,
        );
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].bot_id, target.id);
        assert!(limit_notice(&target).contains("已达本会话调用上限"));
    }

    #[test]
    fn tool_names_are_8_chars_and_extend_to_12_on_collision() {
        // 两个 Bot 前 8 位相同 → 同一冲突组扩展 12 位。
        let a = bot("01J00000000000000000000A001", "A");
        let b = bot("01J00000000000000000000A002", "B");
        let tools = delegation_tools(
            &session(vec![a.id.as_str(), b.id.as_str()]),
            &[a, b],
            DelegationConfig::default(),
        );
        assert_eq!(tools.len(), 2);
        assert_eq!(tools[0].name, "delegate_to_01J000000000");
        assert_eq!(tools[1].name, "delegate_to_01J000000000");
        assert!(tools[0].description.starts_with("【目标角色：A】"));
        assert!(tools[0].description.contains(DELEGATE_INPUT_CONTRACT));

        let c = bot("01JC0000000000000000000C01", "C");
        let d = bot("01JD0000000000000000000D01", "D");
        let tools = delegation_tools(
            &session(vec![c.id.as_str(), d.id.as_str()]),
            &[c, d],
            DelegationConfig::default(),
        );
        assert_eq!(tools[0].name, "delegate_to_01JC0000");
        assert_eq!(tools[1].name, "delegate_to_01JD0000");
    }

    #[test]
    fn single_bot_sessions_and_disabled_switch_expose_no_tools() {
        let mut single = session(vec!["01J00000000000000000000A001"]);
        single.session_type = SessionType::SingleBot;
        let tools = delegation_tools(
            &single,
            &[bot("01J00000000000000000000A001", "A")],
            DelegationConfig::default(),
        );
        assert!(tools.is_empty());

        let general = session(vec!["01J00000000000000000000A001"]);
        assert!(delegation_tools(
            &general,
            &[bot("01J00000000000000000000A001", "A")],
            DelegationConfig {
                enabled: false,
                depth: 0
            },
        )
        .is_empty());
    }

    #[test]
    fn authorization_requires_roster_accepts_confirmation_and_quota() {
        let mut target = bot("01J00000000000000000000A001", "A");
        let mut general = session(vec![target.id.as_str()]);
        assert_eq!(
            authorize_delegation(
                &general,
                &target,
                DelegationCaller::GeneralAssistant,
                DelegationConfig::default(),
                false,
            ),
            Err(DelegationError::ConfirmationRequired)
        );
        assert_eq!(
            authorize_delegation(
                &general,
                &target,
                DelegationCaller::GeneralAssistant,
                DelegationConfig::default(),
                true,
            ),
            Ok(())
        );

        target.accepts_from = vec![BotCallSource::Workflow];
        assert_eq!(
            authorize_delegation(
                &general,
                &target,
                DelegationCaller::GeneralAssistant,
                DelegationConfig::default(),
                true,
            ),
            Err(DelegationError::NotAccepted)
        );

        let outsider = bot("01J00000000000000000000B001", "B");
        assert_eq!(
            authorize_delegation(
                &general,
                &outsider,
                DelegationCaller::GeneralAssistant,
                DelegationConfig::default(),
                true,
            ),
            Err(DelegationError::NotInRoster)
        );

        let mut target = bot("01J00000000000000000000A001", "A");
        increment_delegation(&mut general.bot_delegation_counts, &target.id);
        increment_delegation(&mut general.bot_delegation_counts, &target.id);
        assert_eq!(
            authorize_delegation(
                &general,
                &target,
                DelegationCaller::GeneralAssistant,
                DelegationConfig::default(),
                true,
            ),
            Err(DelegationError::LimitReached)
        );
        assert_eq!(remaining_delegations(&general, &target), 0);
        target.delegate_limit = 3;
        assert!(limit_notice(&target).contains("已达本会话调用上限"));
    }

    #[test]
    fn depth_1_blocks_nested_delegation() {
        let target = bot("01J00000000000000000000A001", "A");
        let general = session(vec![target.id.as_str()]);
        assert_eq!(
            authorize_delegation(
                &general,
                &target,
                DelegationCaller::GeneralAssistant,
                DelegationConfig {
                    enabled: true,
                    depth: 1
                },
                true,
            ),
            Err(DelegationError::DepthExceeded)
        );
    }

    struct StaticExtractor(Option<Value>);

    impl StructuredExtractor for StaticExtractor {
        fn extract<'a>(
            &'a self,
            _raw: &'a str,
            _intent: &'a str,
        ) -> Pin<Box<dyn Future<Output = Option<Value>> + Send + 'a>> {
            let value = self.0.clone();
            Box::pin(async move { value })
        }
    }

    #[tokio::test]
    async fn envelope_prefers_submission_then_model_then_fallback() {
        let submitted = json!({
            "status": "success",
            "caller": "session_123",
            "intent": "review",
            "conclusion": "ok",
            "artifacts": [{"type": "report", "path": "r.md"}],
            "open_questions": ["q?"]
        });
        let envelope = extract_envelope(
            "s1",
            "intent",
            EnvelopeStatus::Success,
            Some(&submitted),
            "raw",
            Some(&StaticExtractor(Some(json!({
                "status": "failed",
                "conclusion": "model"
            })))),
        )
        .await;
        assert_eq!(envelope.conclusion, "ok");
        assert_eq!(envelope.artifacts[0].path, "r.md");

        let envelope = extract_envelope(
            "s1",
            "intent",
            EnvelopeStatus::Failed,
            None,
            "raw",
            Some(&StaticExtractor(Some(json!({
                "status": "failed",
                "conclusion": "model"
            })))),
        )
        .await;
        assert_eq!(envelope.conclusion, "model");
        assert_eq!(envelope.status, EnvelopeStatus::Failed);

        let fenced = "```json\n{\"status\":\"success\",\"conclusion\":\"fenced-json\"}\n```";
        let envelope =
            extract_envelope("s1", "intent", EnvelopeStatus::Success, None, fenced, None).await;
        assert_eq!(envelope.conclusion, "fenced-json");

        let long = "x".repeat(BOT_ENVELOPE_CONCLUSION_MAX_BYTES + 100);
        let envelope = extract_envelope(
            "s1",
            "intent",
            EnvelopeStatus::Aborted,
            None,
            &long,
            Some(&StaticExtractor(None)),
        )
        .await;
        assert_eq!(envelope.conclusion.len(), BOT_ENVELOPE_CONCLUSION_MAX_BYTES);
        assert_eq!(envelope.status, EnvelopeStatus::Aborted);
    }

    struct RecordingHooks(Arc<Mutex<Vec<&'static str>>>);

    impl CancellationHooks for RecordingHooks {
        fn release_pending_approvals(&self) {
            self.0.lock().unwrap().push("approvals");
        }
        fn cancel_subagents(&self) {
            self.0.lock().unwrap().push("subagents");
        }
        fn terminate_runtime(&self) {
            self.0.lock().unwrap().push("runtime");
        }
    }

    #[test]
    fn cancellation_runs_in_strict_reverse_order() {
        let log = Arc::new(Mutex::new(Vec::new()));
        let phases = cancel_run(&RecordingHooks(Arc::clone(&log)));
        assert_eq!(
            *log.lock().unwrap(),
            vec!["approvals", "subagents", "runtime"]
        );
        assert_eq!(
            phases,
            vec![
                CancelPhase::ReleaseApprovals,
                CancelPhase::CancelSubagents,
                CancelPhase::TerminateRuntime
            ]
        );
    }

    #[test]
    fn active_run_registry_tracks_overlapping_runs() {
        let active = ActiveBotRuns::default();
        assert_eq!(active.begin("b1"), 1);
        assert_eq!(active.begin("b1"), 2);
        assert!(active.is_active("b1"));
        active.finish("b1");
        assert!(active.is_active("b1"));
        active.finish("b1");
        assert!(!active.is_active("b1"));
        assert_eq!(active.total(), 0);
    }
}
