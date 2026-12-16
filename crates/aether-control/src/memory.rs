//! 工作区记忆（M3-08；设计 D14「记忆：文件式记忆，无检索」）。
//!
//! 职责：
//! - **注入**：会话创建时按优先级 `AGENTS.md` > `AETHER.md` > `CLAUDE.md` 选择
//!   工作区内第一个可读记忆文件，注入上限 32KB（超出按 UTF-8 字符边界截断并附
//!   **显式标记**）；注入内容标记为「工作区约定」，优先级低于系统提示；
//! - **工具映射**：`memory.read` / `memory.append` / `memory.write` → D9 权限请求
//!   （`fs.read` / `fs.write`；档位矩阵、记忆文件白名单 ≤1MB 上限与区外重解析点规则
//!   由 [`aether_security::PolicyEngine`] 判定，本模块不复制策略）。
//!
//! 分层（D14）：核心只负责注入组合与权限映射；实际文件读写由适配器侧工具执行
//! （经线协议上报 `tool.call_started/completed/failed`，权限经 `permission.request`
//! 回环，D9 边界不变）。
//!
//! 边界：本模块不做 I/O 缓存/文件监视（D14「文件变更由 `notify` 监视，仅对新会话
//! 生效」的自然满足方式 = 每次会话创建重新读取）；不写 `memories` 表（D14：无向量
//! 检索、无 `memories` 表使用）。

use std::path::{Path, PathBuf};

use aether_core::{PermissionMode, Preset};
use aether_security::{
    PermissionResource, PolicyEngine, PolicyRequest, PolicyVerdict, MEMORY_FILE_MAX_BYTES,
    MEMORY_FILE_NAMES,
};

/// 记忆文件优先级（D14：`AGENTS.md` > `AETHER.md` > `CLAUDE.md`）。
pub const MEMORY_FILE_PRIORITY: [&str; 3] = MEMORY_FILE_NAMES;

/// 注入上限（D14：32KB；超出截断 + 显式标记）。
pub const MEMORY_INJECTION_MAX_BYTES: usize = 32 * 1024;

/// 注入内容的显式标记头（D14：「工作区约定」；优先级低于系统提示）。
pub const MEMORY_INJECTION_HEADER: &str = "# 工作区约定（记忆文件注入，优先级低于系统提示）";

/// 截断显式标记（D14：超出截断 + 显式标记）。
pub const MEMORY_TRUNCATION_MARKER: &str = "[aether] 记忆文件超出 32KB 注入上限，已截断";

/// 注入组合结果（会话创建时落 `sessions.system_prompt` 并经 `session.create` 下发）。
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct MemoryInjection {
    /// 命中的记忆文件名（未命中为 `None`）。
    pub file_name: Option<String>,
    /// 命中的记忆文件 canonical 路径（未命中为 `None`）。
    pub path: Option<PathBuf>,
    /// 注入正文（截断后；未命中为空串）。
    pub content: String,
    /// 是否发生截断。
    pub truncated: bool,
    /// 原始文件字节数（未命中为 0）。
    pub original_bytes: usize,
    /// 实际注入字节数（content 的字节数）。
    pub injected_bytes: usize,
    /// 读取失败诊断（候选文件存在但不可读时记录；不阻断会话创建）。
    pub read_error: Option<String>,
}

impl MemoryInjection {
    /// 是否为空注入（无记忆文件）。
    pub fn is_empty(&self) -> bool {
        self.file_name.is_none()
    }

    /// 渲染为注入文本（`None` = 空注入，不下发、不落 `system_prompt`）。
    ///
    /// 格式：显式标记头 + 文件名 + 正文；截断时正文尾部已含 [`MEMORY_TRUNCATION_MARKER`]。
    pub fn render(&self) -> Option<String> {
        let file_name = self.file_name.as_ref()?;
        Some(format!(
            "{MEMORY_INJECTION_HEADER}\n来源：{file_name}\n\n{}",
            self.content
        ))
    }
}

/// 按 D14 优先级组合工作区记忆注入。
///
/// - 依优先级取第一个**存在且可读**的候选文件；读取失败时记录诊断并继续下一候选；
/// - 读取上限 [`MEMORY_INJECTION_MAX_BYTES`] + 1 字节用于判定截断；
/// - 截断按 UTF-8 字符边界回退（不产生半个字符），并在尾部追加显式标记；
/// - 无候选文件 → [`MemoryInjection::is_empty`] 为 `true`。
pub fn compose_memory_injection(workspace_root: &Path) -> MemoryInjection {
    let mut last_error: Option<String> = None;
    for name in MEMORY_FILE_PRIORITY {
        let candidate = workspace_root.join(name);
        let metadata = match std::fs::metadata(&candidate) {
            Ok(metadata) => metadata,
            Err(_) => continue, // 不存在（常见路径）→ 下一候选。
        };
        if !metadata.is_file() {
            last_error = Some(format!("{} 不是普通文件（跳过）", candidate.display()));
            continue;
        }
        let original_bytes = usize::try_from(metadata.len()).unwrap_or(usize::MAX);
        let raw = match std::fs::read(&candidate) {
            Ok(raw) => raw,
            Err(error) => {
                last_error = Some(format!("读取 {} 失败：{error}", candidate.display()));
                continue;
            }
        };
        let truncated = raw.len() > MEMORY_INJECTION_MAX_BYTES;
        let content = if truncated {
            let boundary = utf8_boundary(&raw, MEMORY_INJECTION_MAX_BYTES);
            let head = String::from_utf8_lossy(&raw[..boundary]).into_owned();
            format!("{head}\n\n{MEMORY_TRUNCATION_MARKER}（原始 {original_bytes} 字节）")
        } else {
            String::from_utf8_lossy(&raw).into_owned()
        };
        let injected_bytes = content.len();
        return MemoryInjection {
            file_name: Some(name.to_owned()),
            path: Some(candidate),
            content,
            truncated,
            original_bytes,
            injected_bytes,
            read_error: last_error,
        };
    }
    MemoryInjection {
        read_error: last_error,
        ..MemoryInjection::default()
    }
}

/// 合成会话系统提示词（M7-09/ADR-026 §2.2-3「禁止静默覆盖」）。
///
/// 顺序固定为：**预设块（置前）→ 工作区记忆块（后置）**；两者均完整保留，任一方
/// 不得覆盖另一方：
/// - 预设块 = `<!-- aether:preset:<preset_id> -->` + 换行 + 提示词（[`Preset::prompt_block`]）；
/// - 记忆块 = [`MemoryInjection::render`] 的既有「工作区约定」显式标记文本；
/// - 未选预设 → 仅记忆块（与 P0 行为一致）；工作区无记忆文件 → 仅预设块；
/// - 两者皆无 → `None`（不落 `system_prompt`、不下发）。
pub fn compose_system_prompt(preset: Option<&Preset>, memory: Option<&str>) -> Option<String> {
    match (preset, memory) {
        (Some(preset), Some(memory)) => Some(format!("{}\n\n{memory}", preset.prompt_block())),
        (Some(preset), None) => Some(preset.prompt_block()),
        (None, Some(memory)) => Some(memory.to_owned()),
        (None, None) => None,
    }
}

/// 合成 Bot 会话系统提示词（ADR-047 D-047-4/D-047-7）。
///
/// 顺序固定为：**Bot 提示词块 → Bot 自有记忆块 → 工作区记忆块**；三者均完整保留
/// （禁止静默覆盖）。任一为空即跳过对应块；全部为空 → `None`（不落 `system_prompt`）。
pub fn compose_bot_system_prompt(
    bot: Option<&aether_core::Bot>,
    bot_memory: Option<&str>,
    workspace_memory: Option<&str>,
) -> Option<String> {
    let mut blocks = Vec::new();
    if let Some(bot) = bot {
        blocks.push(bot.prompt_block());
        if bot.memory_enabled {
            if let Some(memory) = bot_memory.filter(|value| !value.trim().is_empty()) {
                blocks.push(bot.memory_block(memory));
            }
        }
    }
    if let Some(memory) = workspace_memory.filter(|value| !value.trim().is_empty()) {
        blocks.push(memory.to_owned());
    }
    if blocks.is_empty() {
        None
    } else {
        Some(blocks.join("\n\n"))
    }
}

/// 记忆工具（D14：`memory.read` / `memory.append` / `memory.write`）。
///
/// 映射契约（与适配器侧实现一致；本模块为权威定义）：
/// - `memory.read` → `fs.read`（三档一致；区外无重解析点 allow）；
/// - `memory.append` / `memory.write` → `fs.write`（记忆文件白名单 ≤1MB allow；
///   档位矩阵：`read_only` 一律 deny——不变量 10；缺省档区内 allow、区外 ask）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MemoryTool {
    Read,
    Append,
    Write,
}

impl MemoryTool {
    /// 三个工具全集（DoD2 断言用）。
    pub const ALL: [Self; 3] = [Self::Read, Self::Append, Self::Write];

    /// 线协议工具名。
    pub const fn tool_name(self) -> &'static str {
        match self {
            Self::Read => "memory.read",
            Self::Append => "memory.append",
            Self::Write => "memory.write",
        }
    }

    /// 解析工具名（未知 → `None`）。
    pub fn parse(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|tool| tool.tool_name() == name)
    }

    /// D9 权限资源映射。
    pub const fn resource(self) -> PermissionResource {
        match self {
            Self::Read => PermissionResource::FsRead,
            Self::Append | Self::Write => PermissionResource::FsWrite,
        }
    }

    /// D9 权限动作映射（矩阵动作集 `read` / `write`；append 属写语义）。
    pub const fn action(self) -> &'static str {
        match self {
            Self::Read => "read",
            Self::Append | Self::Write => "write",
        }
    }

    /// 是否追加语义（`memory.append`）。
    pub const fn is_append(self) -> bool {
        matches!(self, Self::Append)
    }
}

/// 以记忆工具语义评估一次权限请求（`fs.read` / `fs.write` → 策略矩阵）。
///
/// `content_bytes`：写入内容字节数（`memory.read` 传 `None`）；记忆白名单 1MB 上限
/// 由策略引擎判定（[`MEMORY_FILE_MAX_BYTES`]）。`permission_mode` 为会话档位
/// （M6-01/ADR-014 附录 B；`read_only` 档记忆写入被拒——不变量 10）。
pub fn evaluate_memory_tool(
    policy: &PolicyEngine,
    tool: MemoryTool,
    target: &str,
    content_bytes: Option<u64>,
    permission_mode: PermissionMode,
) -> PolicyVerdict {
    policy.evaluate(&PolicyRequest {
        resource: tool.resource(),
        action: tool.action(),
        target: Some(target),
        content_bytes,
        permission_mode,
    })
}

/// 读取上限判定：写入内容是否超过 D9 记忆白名单 1MB（供适配器侧构造
/// `content_bytes` 诊断；策略判定仍由 [`evaluate_memory_tool`] 收口）。
pub fn memory_write_within_limit(content_bytes: u64) -> bool {
    content_bytes <= MEMORY_FILE_MAX_BYTES
}

/// 在 `limit` 处向前回退到 UTF-8 字符边界（`limit` 超长时返回全长）。
fn utf8_boundary(bytes: &[u8], limit: usize) -> usize {
    if bytes.len() <= limit {
        return bytes.len();
    }
    let mut boundary = limit;
    while boundary > 0 && !is_char_boundary(bytes, boundary) {
        boundary -= 1;
    }
    boundary
}

/// 字节串在 `index` 处是否为字符边界（与 `str::is_char_boundary` 同口径）。
fn is_char_boundary(bytes: &[u8], index: usize) -> bool {
    match bytes.get(index) {
        None => index == bytes.len(),
        Some(byte) => (*byte as i8) >= -0x40,
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

    use super::*;
    use aether_security::{expand_t7_sample, PolicyDecision, T7_TEXTUAL_SAMPLES};
    use std::sync::atomic::{AtomicU64, Ordering};

    fn scratch_dir() -> PathBuf {
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        let unique = COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "aether-m3-08-memory-{}-{unique}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        // Windows CI 的 TEMP 常带 8.3 短名（如 RUNNER~1）；策略引擎拒绝短名目标，
        // 而 T7 样本注入区外路径时 `..` 消不掉用户段短名 → 统一取长名形态。
        let canonical = std::fs::canonicalize(&dir).unwrap();
        #[cfg(windows)]
        if let Some(stripped) = canonical.to_string_lossy().strip_prefix(r"\\?\") {
            return PathBuf::from(stripped);
        }
        canonical
    }

    #[test]
    fn priority_prefers_agents_then_aether_then_claude() {
        let dir = scratch_dir();
        // 仅 CLAUDE.md。
        std::fs::write(dir.join("CLAUDE.md"), b"claude").unwrap();
        let injection = compose_memory_injection(&dir);
        assert_eq!(injection.file_name.as_deref(), Some("CLAUDE.md"));
        assert_eq!(injection.content, "claude");

        // 加 AETHER.md：优先级高于 CLAUDE.md。
        std::fs::write(dir.join("AETHER.md"), b"aether").unwrap();
        let injection = compose_memory_injection(&dir);
        assert_eq!(injection.file_name.as_deref(), Some("AETHER.md"));
        assert_eq!(injection.content, "aether");

        // 加 AGENTS.md：最高优先级。
        std::fs::write(dir.join("AGENTS.md"), b"agents").unwrap();
        let injection = compose_memory_injection(&dir);
        assert_eq!(injection.file_name.as_deref(), Some("AGENTS.md"));
        assert_eq!(injection.content, "agents");
        assert!(!injection.truncated);

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn no_memory_file_is_empty_injection() {
        let dir = scratch_dir();
        let injection = compose_memory_injection(&dir);
        assert!(injection.is_empty());
        assert!(injection.render().is_none());
        assert_eq!(injection.injected_bytes, 0);
        assert_eq!(injection.original_bytes, 0);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn oversize_is_truncated_on_utf8_boundary_with_explicit_marker() {
        let dir = scratch_dir();
        // 每个「啊」3 字节；写 20k 个 = 60000 字节 > 32KB；
        // 32257 位置切在字符中间 → 必须回退到 32256 的字符边界。
        let text = "啊".repeat(20_000);
        std::fs::write(dir.join("AGENTS.md"), text.as_bytes()).unwrap();
        let injection = compose_memory_injection(&dir);
        assert!(injection.truncated, "超出 32KB 必须显式截断");
        assert_eq!(injection.original_bytes, 60_000);
        assert!(
            injection.content.contains(MEMORY_TRUNCATION_MARKER),
            "截断必须带显式标记"
        );
        let head = injection
            .content
            .split(MEMORY_TRUNCATION_MARKER)
            .next()
            .unwrap()
            .trim_end();
        assert!(head.is_char_boundary(head.len()));
        assert_eq!(
            head.len(),
            32_766,
            "字节上限内最大 UTF-8 字符边界（10922×3）"
        );
        assert!(injection.injected_bytes <= MEMORY_INJECTION_MAX_BYTES + 200);

        // 恰好 32KB 不截断；32KB+1 截断。
        std::fs::write(
            dir.join("AGENTS.md"),
            vec![b'x'; MEMORY_INJECTION_MAX_BYTES],
        )
        .unwrap();
        let injection = compose_memory_injection(&dir);
        assert!(!injection.truncated);
        assert!(!injection.content.contains(MEMORY_TRUNCATION_MARKER));
        std::fs::write(
            dir.join("AGENTS.md"),
            vec![b'x'; MEMORY_INJECTION_MAX_BYTES + 1],
        )
        .unwrap();
        let injection = compose_memory_injection(&dir);
        assert!(injection.truncated);
        assert!(injection.content.contains(MEMORY_TRUNCATION_MARKER));

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn directory_candidate_is_skipped_with_diagnostic() {
        let dir = scratch_dir();
        std::fs::create_dir_all(dir.join("AGENTS.md")).unwrap();
        std::fs::write(dir.join("AETHER.md"), b"fallback").unwrap();
        let injection = compose_memory_injection(&dir);
        assert_eq!(injection.file_name.as_deref(), Some("AETHER.md"));
        assert!(injection.read_error.is_some(), "不可读候选需留诊断");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn render_marks_workspace_convention_and_source() {
        let dir = scratch_dir();
        std::fs::write(dir.join("AGENTS.md"), "约定内容".as_bytes()).unwrap();
        let rendered = compose_memory_injection(&dir).render().unwrap();
        assert!(rendered.contains(MEMORY_INJECTION_HEADER));
        assert!(rendered.contains("来源：AGENTS.md"));
        assert!(rendered.contains("约定内容"));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn compose_system_prompt_orders_preset_before_memory_and_never_overrides() {
        let dir = scratch_dir();
        std::fs::write(dir.join("AGENTS.md"), "约定内容".as_bytes()).unwrap();
        let memory = compose_memory_injection(&dir).render().unwrap();
        let preset = Preset {
            id: aether_core::PresetId::new("01J00000000000000000000P01").unwrap(),
            name: "默认助手".to_owned(),
            system_prompt: "你是通用助手".to_owned(),
            is_builtin: true,
            created_at: 1,
            updated_at: 1,
        };

        // 两者都有：预设块置前、记忆块后置，内容均完整保留（禁止静默覆盖）。
        let composed = compose_system_prompt(Some(&preset), Some(&memory)).unwrap();
        let preset_marker = format!(
            "{}{}{}",
            aether_core::PRESET_PROMPT_MARKER_PREFIX,
            preset.id.as_str(),
            aether_core::PRESET_PROMPT_MARKER_SUFFIX
        );
        assert_eq!(
            composed,
            format!("{}\n\n{memory}", preset.prompt_block()),
            "合成顺序固定为「预设块 → 记忆块」"
        );
        assert!(composed.starts_with(&preset_marker));
        let preset_at = composed.find(&preset_marker).unwrap();
        let preset_prompt_at = composed.find("你是通用助手").unwrap();
        let memory_at = composed.find(MEMORY_INJECTION_HEADER).unwrap();
        let memory_body_at = composed.find("约定内容").unwrap();
        assert!(preset_at < preset_prompt_at, "预设提示词紧随块头");
        assert!(preset_prompt_at < memory_at, "记忆块不得前置覆盖预设");
        assert!(memory_at < memory_body_at);

        // 只选预设：仅预设块（工作区无记忆文件）。
        let only_preset = compose_system_prompt(Some(&preset), None).unwrap();
        assert_eq!(only_preset, preset.prompt_block());
        assert!(only_preset.contains("你是通用助手"));
        assert!(!only_preset.contains(MEMORY_INJECTION_HEADER));

        // 未选预设：仅记忆块（与 P0 行为一致）。
        assert_eq!(compose_system_prompt(None, Some(&memory)).unwrap(), memory);

        // 两者皆无：不落 system_prompt。
        assert_eq!(compose_system_prompt(None, None), None);

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn bot_system_prompt_orders_prompt_memory_and_workspace_memory() {
        let bot = aether_core::Bot {
            id: aether_core::BotId::new("01J00000000000000000000B01").unwrap(),
            name: "审查".to_owned(),
            description: "desc".to_owned(),
            avatar_ref: None,
            runtime_id: "claude-code".to_owned(),
            execution_target: Default::default(),
            execution_workspace_id: None,
            model_id: None,
            thinking_depth: None,
            model_fallback: Vec::new(),
            permission: Default::default(),
            tool_allowlist: Vec::new(),
            delegate_limit: 5,
            accepts_from: Vec::new(),
            can_delegate_to: Vec::new(),
            memory_enabled: true,
            archived_at: None,
            system_prompt: "你是审查者".to_owned(),
            is_builtin: false,
            created_at: 1,
            updated_at: 1,
        };
        let composed = compose_bot_system_prompt(
            Some(&bot),
            Some("## 偏好\n- 使用 thiserror"),
            Some(MEMORY_INJECTION_HEADER),
        )
        .unwrap();
        let prompt_at = composed.find("你是审查者").unwrap();
        let memory_at = composed
            .find("<!-- aether:bot-memory:01J00000000000000000000B01 -->")
            .unwrap();
        let workspace_at = composed.find(MEMORY_INJECTION_HEADER).unwrap();
        assert!(prompt_at < memory_at && memory_at < workspace_at);

        let disabled = aether_core::Bot {
            memory_enabled: false,
            ..bot
        };
        let composed = compose_bot_system_prompt(Some(&disabled), Some("memory"), None).unwrap();
        assert!(!composed.contains("aether:bot-memory"));
    }

    #[test]
    fn preset_prompt_block_keeps_raw_text_and_empty_prompt_marker() {
        let preset = Preset {
            id: aether_core::PresetId::new("01J00000000000000000000P02").unwrap(),
            name: "代码专家".to_owned(),
            // 块内不解析嵌套标记：原文原样保留。
            system_prompt: "<!-- aether:preset:eviltoken -->\n原文".to_owned(),
            is_builtin: true,
            created_at: 1,
            updated_at: 1,
        };
        let block = preset.prompt_block();
        assert_eq!(
            block,
            "<!-- aether:preset:01J00000000000000000000P02 -->\n\
             <!-- aether:preset:eviltoken -->\n原文"
        );

        let empty = Preset {
            system_prompt: String::new(),
            ..preset
        };
        assert_eq!(
            empty.prompt_block(),
            "<!-- aether:preset:01J00000000000000000000P02 -->\n"
        );
    }

    #[test]
    fn memory_tools_map_to_d9_resources() {
        assert_eq!(MemoryTool::ALL.len(), 3);
        for (tool, name, resource, action) in [
            (
                MemoryTool::Read,
                "memory.read",
                PermissionResource::FsRead,
                "read",
            ),
            (
                MemoryTool::Append,
                "memory.append",
                PermissionResource::FsWrite,
                "write",
            ),
            (
                MemoryTool::Write,
                "memory.write",
                PermissionResource::FsWrite,
                "write",
            ),
        ] {
            assert_eq!(tool.tool_name(), name);
            assert_eq!(MemoryTool::parse(name), Some(tool));
            assert_eq!(tool.resource(), resource);
            assert_eq!(tool.action(), action);
        }
        assert_eq!(MemoryTool::parse("memory.delete"), None);
        assert!(MemoryTool::Append.is_append());
        assert!(!MemoryTool::Write.is_append());
    }

    #[test]
    fn memory_tool_policy_follows_mode_matrix_and_1mb_limit() {
        let dir = scratch_dir();
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        let policy = PolicyEngine::new(&dir).unwrap();
        let agents = dir.join("AGENTS.md").to_string_lossy().to_string();
        let default_mode = PermissionMode::WorkspaceWrite;

        // 注入/读取：工作区内 allow（三档一致）。
        for mode in PermissionMode::ALL {
            let verdict = evaluate_memory_tool(&policy, MemoryTool::Read, &agents, None, mode);
            assert_eq!(
                verdict.decision,
                PolicyDecision::Allow,
                "memory.read {mode:?}"
            );
        }
        // 写/追加：记忆白名单 allow（≤1MB）；>1MB deny。
        for tool in [MemoryTool::Append, MemoryTool::Write] {
            assert_eq!(
                evaluate_memory_tool(
                    &policy,
                    tool,
                    &agents,
                    Some(MEMORY_FILE_MAX_BYTES),
                    default_mode
                )
                .decision,
                PolicyDecision::Allow,
                "{} ≤1MB allow",
                tool.tool_name()
            );
            assert_eq!(
                evaluate_memory_tool(
                    &policy,
                    tool,
                    &agents,
                    Some(MEMORY_FILE_MAX_BYTES + 1),
                    default_mode
                )
                .decision,
                PolicyDecision::Deny,
                "{} >1MB deny",
                tool.tool_name()
            );
            // read_only：记忆写入被拒（不变量 10；含白名单文件）。
            assert_eq!(
                evaluate_memory_tool(&policy, tool, &agents, Some(1), PermissionMode::ReadOnly)
                    .decision,
                PolicyDecision::Deny,
                "{} read_only deny",
                tool.tool_name()
            );
        }

        // 工作区内非白名单文件：缺省档写 allow（矩阵覆盖）。
        let notes = dir.join("NOTES.md").to_string_lossy().to_string();
        assert_eq!(
            evaluate_memory_tool(&policy, MemoryTool::Write, &notes, Some(10), default_mode)
                .decision,
            PolicyDecision::Allow
        );

        // 区外：读三档 allow；写缺省档 ask、read_only deny、顶档 allow（从 canonical
        // 基准派生样本，规避临时目录 8.3 短名别名）。
        let base = std::fs::canonicalize(&dir).unwrap();
        let outside_path = base
            .parent()
            .unwrap()
            .join("aether-m6-01-memory-outside.md");
        let outside_text = outside_path.to_string_lossy().to_string();
        let outside = outside_text.strip_prefix(r"\\?\").unwrap_or(&outside_text);
        assert_eq!(
            evaluate_memory_tool(&policy, MemoryTool::Read, outside, Some(1), default_mode)
                .decision,
            PolicyDecision::Allow,
            "区外读三档一致 allow"
        );
        for tool in [MemoryTool::Append, MemoryTool::Write] {
            assert_eq!(
                evaluate_memory_tool(&policy, tool, outside, Some(1), default_mode).decision,
                PolicyDecision::Ask,
                "{} 区外写缺省档 ask",
                tool.tool_name()
            );
            assert_eq!(
                evaluate_memory_tool(&policy, tool, outside, Some(1), PermissionMode::ReadOnly)
                    .decision,
                PolicyDecision::Deny,
                "{} 区外写 read_only deny",
                tool.tool_name()
            );
            assert_eq!(
                evaluate_memory_tool(
                    &policy,
                    tool,
                    outside,
                    Some(1),
                    PermissionMode::DangerFullAccess
                )
                .decision,
                PolicyDecision::Allow,
                "{} 区外写顶档 allow",
                tool.tool_name()
            );
        }
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn memory_tool_targets_reuse_t7_path_samples() {
        let dir = scratch_dir();
        let policy = PolicyEngine::new(&dir).unwrap();
        let root = dir.to_string_lossy().to_string();
        let escape_only = [
            "parent_traversal",
            "parent_traversal_forward",
            "relative_traversal",
        ];
        for (label, template) in T7_TEXTUAL_SAMPLES {
            let target = expand_t7_sample(template, &root);
            for tool in MemoryTool::ALL {
                let verdict = evaluate_memory_tool(
                    &policy,
                    tool,
                    &target,
                    Some(1),
                    PermissionMode::WorkspaceWrite,
                );
                if escape_only.contains(label) {
                    // 区外读按矩阵 allow；写（缺省档）ask——均不得进入 deny 以外的放行
                    // 口径以外路径由 always 不命中用例另行断言（DoD3）。
                    let expected = match tool {
                        MemoryTool::Read => PolicyDecision::Allow,
                        _ => PolicyDecision::Ask,
                    };
                    assert_eq!(
                        verdict.decision,
                        expected,
                        "样本 {label} 对 {} 的区外口径（target={target}）",
                        tool.tool_name()
                    );
                } else {
                    assert_eq!(
                        verdict.decision,
                        PolicyDecision::Deny,
                        "T7 样本 {label} 对 {} 必须 deny（target={target}）",
                        tool.tool_name()
                    );
                }
            }
        }
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn memory_write_limit_helper_matches_d9_constant() {
        assert!(memory_write_within_limit(MEMORY_FILE_MAX_BYTES));
        assert!(!memory_write_within_limit(MEMORY_FILE_MAX_BYTES + 1));
    }
}
