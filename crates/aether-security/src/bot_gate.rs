//! Bot 能力门禁（ADR-047 D-047-5/D-047-6；WBS T0-2/T2-2/T2-3）。
//!
//! 三件事在此收口：
//! 1. **规范化工具 ID**：`tool_allowlist_json` 只存 canonical id；各 Runtime 维护
//!    `canonical_id ↔ native_tool_name` 映射（跨运行时降级不丢工具语义）；
//! 2. **硬白名单过滤**：`allowlist ∩ runtime 支持集`；记忆关闭时剔除所有 `memory.*`；
//!    `submit_task_result` 仅在编排上下文且 Runtime 支持动态注入时豁免注入；
//! 3. **权限交集**：`EffectivePolicy = min(BotPolicy, SessionPolicy)`，宽松度
//!    `allow > ask > deny`（Bot 永远不能比所属会话更宽松）。
//!
//! 隔离分级诚实声明（T0-1 实测矩阵见 `docs/T0-1-工具拦截实测矩阵.md`）：
//! - `claude-code`：`--tools` 硬移除内置工具 + 空 MCP 配置 → `enforced`；
//! - `deepseek-harness`：会话级 profile 关闭工具插件 → `enforced`；
//! - `grok-build`：会话级 `GROK_HOME` 权限规则硬拒绝 → `enforced`；
//! - `codex`：无工具级白名单参数（仅 sandbox/approval/web-search）→ `prompt_only`。

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

use aether_core::{BotPermission, PermissionDecision};

/// 运行时隔离等级（ADR-047 D-047-6）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IsolationLevel {
    /// 工具级强制：Aether 能真正关闭名单外工具。
    Enforced,
    /// 仅提示词约束：无法在进程/网关层拦截名单外工具。
    PromptOnly,
}

impl IsolationLevel {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Enforced => "enforced",
            Self::PromptOnly => "prompt_only",
        }
    }

    /// 是否可以对外宣称「硬隔离」。
    pub const fn is_enforced(self) -> bool {
        matches!(self, Self::Enforced)
    }
}

/// 规范化工具 ID（`bots.tool_allowlist_json` 的唯一存储口径）。
pub mod canonical {
    /// 读取文件（受控路径）。
    pub const FS_READ: &str = "fs.read";
    /// 写入文件（受控路径）。
    pub const FS_WRITE: &str = "fs.write";
    /// 执行命令。
    pub const EXEC: &str = "exec";
    /// 网络访问。
    pub const NET: &str = "net";
    /// 读取 Bot 自有记忆。
    pub const MEMORY_READ: &str = "memory.read";
    /// 追加 Bot 自有记忆。
    pub const MEMORY_APPEND: &str = "memory.append";
    /// 覆盖 Bot 自有记忆。
    pub const MEMORY_WRITE: &str = "memory.write";
    /// 编排收尾工具（仅编排上下文可见）。
    pub const SUBMIT_TASK_RESULT: &str = "submit_task_result";

    /// 全部规范化工具。
    pub const ALL: [&str; 8] = [
        FS_READ,
        FS_WRITE,
        EXEC,
        NET,
        MEMORY_READ,
        MEMORY_APPEND,
        MEMORY_WRITE,
        SUBMIT_TASK_RESULT,
    ];
}

/// 单个规范化工具的运行时映射。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToolMapping {
    pub canonical_id: &'static str,
    pub native_name: &'static str,
}

/// 运行时工具目录（`runtime.list_tools` 的静态基线）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RuntimeToolCatalog {
    pub runtime_id: String,
    pub isolation_level: IsolationLevel,
    /// Runtime 是否支持动态工具注入（决定 `submit_task_result` 豁免通道与信封提取阶段）。
    pub supports_dynamic_tools: bool,
    pub tools: Vec<ToolMapping>,
}

impl RuntimeToolCatalog {
    /// 支持的 canonical id 集合。
    pub fn canonical_ids(&self) -> Vec<&'static str> {
        self.tools.iter().map(|tool| tool.canonical_id).collect()
    }

    /// canonical → native。
    pub fn native_name(&self, canonical_id: &str) -> Option<&'static str> {
        self.tools
            .iter()
            .find(|tool| tool.canonical_id == canonical_id)
            .map(|tool| tool.native_name)
    }
}

/// 解析运行时工具目录（T0-1 实测矩阵的代码化基线）。
///
/// 能由 Aether 在运行时硬移除/硬拒绝名单外工具的适配器标 `enforced`；
/// `codex` 无工具级白名单参数，诚实登记为 `prompt_only`（不放行任何硬过滤）。
/// `mock` 为测试适配器，按注入清单硬过滤 → `enforced`。
pub fn runtime_catalog(runtime_id: &str) -> RuntimeToolCatalog {
    let mapping = |pairs: &[(&'static str, &'static str)]| {
        pairs
            .iter()
            .map(|(canonical_id, native_name)| ToolMapping {
                canonical_id,
                native_name,
            })
            .collect::<Vec<_>>()
    };
    let memory = mapping(&[
        (canonical::MEMORY_READ, "memory.read"),
        (canonical::MEMORY_APPEND, "memory.append"),
        (canonical::MEMORY_WRITE, "memory.write"),
    ]);
    let mut tools = match runtime_id {
        "claude-code" => mapping(&[
            (canonical::FS_READ, "Read"),
            (canonical::FS_WRITE, "Write"),
            (canonical::EXEC, "Bash"),
            (canonical::NET, "WebFetch"),
        ]),
        "codex" => mapping(&[
            (canonical::FS_WRITE, "file_change"),
            (canonical::EXEC, "command_execution"),
            (canonical::NET, "web_search"),
        ]),
        "deepseek-harness" => mapping(&[
            (canonical::FS_READ, "read"),
            (canonical::FS_WRITE, "edit"),
            (canonical::EXEC, "execute"),
            (canonical::NET, "web_search"),
        ]),
        "grok-build" => mapping(&[
            (canonical::FS_READ, "Read"),
            (canonical::FS_WRITE, "Write"),
            (canonical::EXEC, "Shell"),
            (canonical::NET, "WebFetch"),
        ]),
        _ => mapping(&[
            (canonical::FS_READ, "fs.read"),
            (canonical::FS_WRITE, "fs.write"),
            (canonical::EXEC, "exec"),
            (canonical::NET, "net"),
        ]),
    };
    tools.extend(memory);
    let enforced = matches!(
        runtime_id,
        "mock" | "claude-code" | "deepseek-harness" | "grok-build"
    );
    RuntimeToolCatalog {
        runtime_id: runtime_id.to_owned(),
        isolation_level: if enforced {
            IsolationLevel::Enforced
        } else {
            IsolationLevel::PromptOnly
        },
        // 官方适配器尚未实现动态工具注入（A1/收尾工具支持度实测项）；
        // 原生工具白名单由 `session.create.tool_allowlist` 独立下发。
        supports_dynamic_tools: runtime_id == "mock",
        tools,
    }
}

/// 有效工具集（ADR-047 D-047-5）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EffectiveTools {
    pub isolation_level: IsolationLevel,
    /// canonical id（按 allowlist 顺序稳定）。
    pub canonical: Vec<&'static str>,
    /// canonical → native（Runtime 侧真正下发的工具名）。
    pub native: BTreeMap<&'static str, &'static str>,
}

/// 计算 Bot 的有效工具集：
/// - `allowlist ∩ Runtime canonical`；
/// - `memory_enabled == false` → 剔除全部 `memory.*`；
/// - `orchestration_context && supports_dynamic_tools` → 额外豁免注入
///   `submit_task_result`（单 Bot 独立会话不得出现）。
pub fn effective_tools(
    runtime_id: &str,
    allowlist: &[String],
    memory_enabled: bool,
    orchestration_context: bool,
) -> EffectiveTools {
    let catalog = runtime_catalog(runtime_id);
    let mut seen = BTreeSet::new();
    let mut canonical = Vec::new();
    for requested in allowlist {
        let requested = requested.trim();
        if requested.is_empty() || requested == canonical::SUBMIT_TASK_RESULT {
            continue;
        }
        if !memory_enabled && requested.starts_with("memory.") {
            continue;
        }
        let Some(mapping) = catalog
            .tools
            .iter()
            .find(|tool| tool.canonical_id == requested)
        else {
            continue;
        };
        if seen.insert(mapping.canonical_id) {
            canonical.push(mapping.canonical_id);
        }
    }
    if orchestration_context
        && catalog.supports_dynamic_tools
        && !seen.contains(canonical::SUBMIT_TASK_RESULT)
    {
        canonical.push(canonical::SUBMIT_TASK_RESULT);
    }
    let native = canonical
        .iter()
        .filter_map(|id| {
            if *id == canonical::SUBMIT_TASK_RESULT {
                Some((canonical::SUBMIT_TASK_RESULT, "submit_task_result"))
            } else {
                catalog.native_name(id).map(|native| (*id, native))
            }
        })
        .collect();
    EffectiveTools {
        isolation_level: catalog.isolation_level,
        canonical,
        native,
    }
}

/// 原生工具白名单（`session.create.tool_allowlist` 的唯一生成口径）。
///
/// - `prompt_only` 运行时：返回 `None` = 不做硬过滤（按用户裁决「先全部放行」）；
/// - `enforced` 运行时：返回 `Some(canonical ids)`；空数组表示移除全部工具；
/// - 剔除 `submit_task_result`（仅编排注入，不属于 Bot 原生白名单）与
///   `memory_enabled=false` 时的 `memory.*`；
/// - 未知/重复 id 去重后丢弃。
pub fn native_tool_allowlist(
    runtime_id: &str,
    allowlist: &[String],
    memory_enabled: bool,
) -> Option<Vec<String>> {
    let catalog = runtime_catalog(runtime_id);
    if !catalog.isolation_level.is_enforced() {
        return None;
    }
    let mut seen = BTreeSet::new();
    let mut canonical = Vec::new();
    for requested in allowlist {
        let requested = requested.trim();
        if requested.is_empty()
            || requested == canonical::SUBMIT_TASK_RESULT
            || (!memory_enabled && requested.starts_with("memory."))
            || !canonical::ALL.contains(&requested)
        {
            continue;
        }
        if seen.insert(requested.to_owned()) {
            canonical.push(requested.to_owned());
        }
    }
    Some(canonical)
}

/// Bot 记忆工具白名单（`session.create.memory_tools` 的唯一生成口径）。
///
/// 仅当 `memory_enabled` 为真、Bot 白名单显式包含对应 `memory.*`，且 Bot 权限
/// 规则未拒绝时返回；顺序固定为 read → append → write。
pub fn memory_tool_allowlist(
    allowlist: &[String],
    memory_enabled: bool,
    permission: &BotPermission,
) -> Vec<String> {
    if !memory_enabled {
        return Vec::new();
    }
    let requested: BTreeSet<&str> = allowlist
        .iter()
        .map(|item| item.trim())
        .filter(|item| !item.is_empty())
        .collect();
    [
        canonical::MEMORY_READ,
        canonical::MEMORY_APPEND,
        canonical::MEMORY_WRITE,
    ]
    .into_iter()
    .filter(|tool| {
        requested.contains(tool) && !matches!(permission.rule(tool), Some(PermissionDecision::Deny))
    })
    .map(str::to_owned)
    .collect()
}

/// 权限交集（ADR-047 D-047-5）。宽松度：`allow > ask > deny`。
pub fn effective_permission(
    bot: &BotPermission,
    resource: &str,
    session: PermissionDecision,
) -> PermissionDecision {
    let bot_policy = bot.rule(resource).unwrap_or(session);
    stricter(bot_policy, session)
}

/// 取更严者（allow > ask > deny → 取 rank 更小者）。
pub fn stricter(left: PermissionDecision, right: PermissionDecision) -> PermissionDecision {
    if rank(left) <= rank(right) {
        left
    } else {
        right
    }
}

const fn rank(decision: PermissionDecision) -> u8 {
    match decision {
        PermissionDecision::Allow => 2,
        PermissionDecision::Ask => 1,
        PermissionDecision::Deny => 0,
    }
}

/// 受保护的工作区记忆文件名（Bot 禁止读写；ADR-047 D-047-7）。
pub const PROTECTED_WORKSPACE_MEMORY_FILES: [&str; 3] = ["AGENTS.md", "AETHER.md", "CLAUDE.md"];

/// 判断路径是否指向受保护的工作区记忆文件。
pub fn is_workspace_memory_path(path: &Path) -> bool {
    path.file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| {
            PROTECTED_WORKSPACE_MEMORY_FILES
                .iter()
                .any(|candidate| candidate.eq_ignore_ascii_case(name))
        })
}

/// 记忆工具目标重定向（ADR-047 D-047-7）：强制指向 Bot 自有目录。
pub fn bot_memory_path(data_dir: &Path, bot_id: &str, archive: bool) -> PathBuf {
    data_dir
        .join("bots")
        .join(bot_id)
        .join(if archive { "archive.md" } else { "memory.md" })
}

/// 记忆工具路由判定：
/// - 受保护的工作区记忆文件 → 拒绝；
/// - 其它 Bot 的目录 → 拒绝；
/// - 目标不在本 Bot 目录 → 重定向到本 Bot `memory.md` / `archive.md`。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MemoryRoute {
    /// 允许，且应使用重定向后的目标。
    Redirect(PathBuf),
    /// 拒绝（结构性错误码）。
    Forbidden(&'static str),
}

/// 计算记忆工具路由（`tool` ∈ `memory.read|append|write`）。
pub fn route_memory_tool(
    data_dir: &Path,
    bot_id: &str,
    requested_target: Option<&Path>,
    archive: bool,
) -> MemoryRoute {
    if let Some(target) = requested_target {
        if is_workspace_memory_path(target) {
            return MemoryRoute::Forbidden("WORKSPACE_MEMORY_PROTECTED");
        }
        let bots_root = data_dir.join("bots");
        if target.starts_with(&bots_root) && !target.starts_with(bots_root.join(bot_id)) {
            return MemoryRoute::Forbidden("CROSS_BOT_MEMORY_FORBIDDEN");
        }
    }
    MemoryRoute::Redirect(bot_memory_path(data_dir, bot_id, archive))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn allowlist(items: &[&str]) -> Vec<String> {
        items.iter().map(|item| (*item).to_owned()).collect()
    }

    #[test]
    fn canonical_allowlist_intersects_runtime_support_and_keeps_native_mapping() {
        let claude = effective_tools(
            "claude-code",
            &allowlist(&["fs.read", "fs.write", "exec", "net", "unknown.tool"]),
            true,
            false,
        );
        assert_eq!(claude.canonical, vec!["fs.read", "fs.write", "exec", "net"]);
        assert_eq!(claude.native.get("fs.read"), Some(&"Read"));
        assert_eq!(claude.native.get("exec"), Some(&"Bash"));
        assert_eq!(claude.isolation_level, IsolationLevel::Enforced);

        // 同一份白名单在 codex 下降级：不支持的 fs.read 被剔除，其余映射为原生名。
        let codex = effective_tools(
            "codex",
            &allowlist(&["fs.read", "fs.write", "exec"]),
            true,
            false,
        );
        assert_eq!(codex.canonical, vec!["fs.write", "exec"]);
        assert_eq!(codex.native.get("fs.write"), Some(&"file_change"));
    }

    #[test]
    fn memory_disabled_drops_memory_tools_and_submit_result_is_orchestration_only() {
        let disabled = effective_tools(
            "mock",
            &allowlist(&["fs.read", "memory.read", "memory.write"]),
            false,
            false,
        );
        assert_eq!(disabled.canonical, vec!["fs.read"]);

        let standalone = effective_tools("mock", &allowlist(&["fs.read"]), true, false);
        assert!(!standalone
            .canonical
            .contains(&canonical::SUBMIT_TASK_RESULT));
        let orchestrated = effective_tools("mock", &allowlist(&["fs.read"]), true, true);
        assert!(orchestrated
            .canonical
            .contains(&canonical::SUBMIT_TASK_RESULT));

        // 非 mock 运行时不支持动态注入 → 不豁免收尾工具。
        let dynamic = effective_tools("claude-code", &allowlist(&["fs.read"]), true, true);
        assert!(!dynamic.canonical.contains(&canonical::SUBMIT_TASK_RESULT));
    }

    #[test]
    fn isolation_matrix_matches_t0_1_measurements() {
        // `docs/T0-1-工具拦截实测矩阵.md` 的代码化断言。
        for runtime in ["claude-code", "deepseek-harness", "grok-build", "mock"] {
            assert_eq!(
                runtime_catalog(runtime).isolation_level,
                IsolationLevel::Enforced,
                "{runtime} 应登记为 enforced"
            );
        }
        assert_eq!(
            runtime_catalog("codex").isolation_level,
            IsolationLevel::PromptOnly,
            "codex 无工具级白名单，保持 prompt_only"
        );
        assert!(runtime_catalog("deepseek-harness")
            .native_name(canonical::NET)
            .is_some());
    }

    #[test]
    fn memory_tool_allowlist_honors_switch_allowlist_and_deny_rules() {
        let memory_allowlist =
            allowlist(&["memory.read", "memory.append", "memory.write", "fs.read"]);
        assert_eq!(
            memory_tool_allowlist(&memory_allowlist, true, &BotPermission::default()),
            vec![
                "memory.read".to_owned(),
                "memory.append".to_owned(),
                "memory.write".to_owned()
            ]
        );
        assert!(
            memory_tool_allowlist(&memory_allowlist, false, &BotPermission::default()).is_empty()
        );

        let mut permission = BotPermission::default();
        permission
            .rules
            .insert("memory.write".to_owned(), PermissionDecision::Deny);
        assert_eq!(
            memory_tool_allowlist(&memory_allowlist, true, &permission),
            vec!["memory.read".to_owned(), "memory.append".to_owned()]
        );

        // 未显式列入白名单的记忆工具不得下发。
        assert_eq!(
            memory_tool_allowlist(
                &allowlist(&["memory.read"]),
                true,
                &BotPermission::default()
            ),
            vec!["memory.read".to_owned()]
        );
    }

    #[test]
    fn native_allowlist_is_only_emitted_for_enforced_runtimes() {
        let requested = allowlist(&[
            "fs.read",
            "fs.read",
            "exec",
            "submit_task_result",
            "unknown.tool",
        ]);
        assert_eq!(
            native_tool_allowlist("claude-code", &requested, true),
            Some(vec!["fs.read".to_owned(), "exec".to_owned()])
        );
        assert_eq!(
            native_tool_allowlist("deepseek-harness", &requested, true),
            Some(vec!["fs.read".to_owned(), "exec".to_owned()])
        );
        assert_eq!(
            native_tool_allowlist("grok-build", &requested, true),
            Some(vec!["fs.read".to_owned(), "exec".to_owned()])
        );
        // codex 无工具级白名单：不放行任何硬过滤（全部放行）。
        assert_eq!(native_tool_allowlist("codex", &requested, true), None);

        // 空白名单 = 移除全部工具；记忆关闭时剔除 memory.*。
        assert_eq!(
            native_tool_allowlist("claude-code", &[], true),
            Some(Vec::new())
        );
        assert_eq!(
            native_tool_allowlist(
                "claude-code",
                &allowlist(&["fs.read", "memory.read"]),
                false
            ),
            Some(vec!["fs.read".to_owned()])
        );
    }

    #[test]
    fn permission_composition_takes_the_stricter_side() {
        let mut permission = BotPermission::default();
        permission
            .rules
            .insert("fs.write".to_owned(), PermissionDecision::Allow);
        permission
            .rules
            .insert("exec".to_owned(), PermissionDecision::Deny);
        assert_eq!(
            effective_permission(&permission, "fs.write", PermissionDecision::Ask),
            PermissionDecision::Ask,
            "Bot allow 不能放宽会话 ask"
        );
        assert_eq!(
            effective_permission(&permission, "exec", PermissionDecision::Allow),
            PermissionDecision::Deny
        );
        assert_eq!(
            effective_permission(&permission, "fs.read", PermissionDecision::Allow),
            PermissionDecision::Allow,
            "未声明资源沿用会话策略"
        );

        let full = BotPermission {
            full_access: true,
            rules: BTreeMap::new(),
        };
        assert_eq!(
            effective_permission(&full, "fs.write", PermissionDecision::Ask),
            PermissionDecision::Ask,
            "full_access 仍受会话档位约束"
        );
    }

    #[test]
    fn memory_routes_block_workspace_and_cross_bot_paths() {
        let data_dir = Path::new("C:/data");
        assert_eq!(
            route_memory_tool(data_dir, "bot-a", Some(Path::new("AGENTS.md")), false),
            MemoryRoute::Forbidden("WORKSPACE_MEMORY_PROTECTED")
        );
        assert_eq!(
            route_memory_tool(
                data_dir,
                "bot-a",
                Some(Path::new("C:/data/bots/bot-b/memory.md")),
                false
            ),
            MemoryRoute::Forbidden("CROSS_BOT_MEMORY_FORBIDDEN")
        );
        assert_eq!(
            route_memory_tool(
                data_dir,
                "bot-a",
                Some(Path::new("C:/workspace/src.rs")),
                false
            ),
            MemoryRoute::Redirect(data_dir.join("bots/bot-a/memory.md"))
        );
        assert_eq!(
            route_memory_tool(data_dir, "bot-a", None, true),
            MemoryRoute::Redirect(data_dir.join("bots/bot-a/archive.md"))
        );
    }
}
