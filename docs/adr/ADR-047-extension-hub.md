# ADR-047：扩展中心（Skill / MCP / Plugin）

- 状态：**Final（v1.0，2026-12-15 定稿）**。八轮技术评审无未关闭 P0/P1；R8-P2-01 验收措辞已修订。**进入实现前仍需按评审清单 §0 完成各角色确认并在 §9 正式签字。**
- 版本：v0.1（2026-12-12）；v0.2（2026-12-15）；v0.3（2026-12-15）；v0.4（2026-12-15）；v0.5（2026-12-15）；v0.6（2026-12-15）；v0.7（2026-12-15）；v0.8（2026-12-15）；v0.9（2026-12-15 R8-P2-01 验收措辞修订）；**v1.0（2026-12-15 定稿）**
- 评审：
  - `docs/ADR-047-评审意见.md`（2026-12-15 首轮：5 P0 / 5 P1 / 3 P2）
  - `docs/ADR-047-v0.2-评审意见.md`（2026-12-15 二轮：4 P0 / 6 P1；复审结论退回修改）
  - `docs/ADR-047-v0.3-评审意见.md`（2026-12-15 三轮：2 P0 / 2 P1；复审结论退回修改）
  - `docs/ADR-047-v0.4-评审意见.md`（2026-12-15 四轮：1 P0 / 2 P1；建议退回修改）
  - `docs/ADR-047-v0.5-评审意见.md`（2026-12-15 五轮：1 P0 / 1 P1；建议退回修改）
  - `docs/ADR-047-v0.6-评审意见.md`（2026-12-15 六轮：1 P0 / 1 P1；建议退回修改）
  - `docs/ADR-047-v0.7-评审意见.md`（2026-12-15 七轮：0 P0 / 1 P1 / 1 P2；建议退回修改）
  - `docs/ADR-047-v0.8-评审意见.md`（2026-12-15 八轮：建议关闭上轮两项；无新 P0/P1；1 项非阻断验收措辞 P2）
  - 评审清单：`docs/ADR-047-评审清单.md`
- 决策者：产品 / 架构 / 安全（待批准）
- 关联：ADR-014（权限档位）、ADR-015（热插拔与注册清单）、ADR-029（Electron 壳与 Rust daemon）、ADR-046（Grok Build 运行时）、UI-UX 设计规格（C5/C10/§0.1a）
- 修订 / 范围澄清：
  - UI-UX 设计规格 C5 收窄为「无第三方运行时适配器管理 UI」；新增声明式扩展包（Skill / MCP / Plugin）管理面；C10 加法：新增扩展中心命令组。
  - ADR-015 决策 1 的「不提供安装 / 卸载 / 信任确认入口」对 runtime adapter 继续有效；本 ADR 仅新增独立的扩展包安装/信任面，不改变第三方 adapter 准入、D5 热插拔状态机与注册清单。
  - ADR-014 的权限 selector / RulesPage 隐藏；**任何会话（旧会话或 API 显式创建）的受限 `permission_mode` 语义保留**（见 D-047-5）；DB/API 兼容保留。
  - ADR-029 D-029-8 在本方案中不适用：Aether 不托管 MCP 服务，MCP 由各 runtime 原生连接。

> 编号说明：当前 `docs/adr` 最新为 ADR-046。本文件使用 ADR-047；若其他分支已有 ADR-047 草稿，合并时重编号。当前迁移注册表最高为 `0016`，本 ADR 使用 `0017_extension_hub.sql`（P2-01）。

---

## 1. 背景

Aether 目前没有应用内的 Skill、MCP 或 Plugin 能力：

- Skill：无表、无加载器；仓库内 `SKILL.md` 仅用于开发工具链。
- MCP：被各 adapter 主动抑制（Claude `--strict-mcp-config`、Codex 隔离 `CODEX_HOME`、DSH/Grok 传 `mcpServers: []`）。
- Plugin：第三方运行时适配器被 `admission.rs` 白名单拒绝；`adapter_plugins` 表建而未用。
- 配置：无应用级配置文件，SQLite 为真相源；settings 键有 allowlist；命令面、错误码、权限词汇均为冻结契约。
- UI：无路由；管理页是 `AppView` overlay + 用户菜单；Settings 使用 tab。
- 现有约束：UI-UX C5 禁止「安装适配器 / 插件市场 / 信任确认」入口；ADR-015 决策 1 同样不提供安装/卸载/信任确认。

产品方向：增加 Skill / MCP / Plugin 功能，以及界面配置、安装插件、主界面插件入口，参考 ChatGPT 桌面版与 ekko-studio 的管理面。首轮评审（2026-12-15）退回修改后，v0.2 补齐了旧会话权限、三类资产信任、stdio MCP 测试前授权、更新失败恢复、会话快照、绑定优先级、链接所有权、数据约束、凭据脱敏与兼容矩阵。第二轮复审退回，v0.3 逐项修订；第三轮复审退回，v0.4 引入 `trust_epoch` 与 `verified_target`/`link_target`、更新并发串行/CAS 并修正延迟读取语义；第四轮复审退回，v0.5 引入 `candidate_id`、放弃持久化顺序与 `sync_status` 优先状态表；第五轮复审退回，v0.6 引入 `discarding` 放弃状态与首次创建计划管理；第六轮复审退回，v0.7 引入链接文件身份归属判据并统一 `staged→discarding` 恢复流程；第七轮复审（`docs/ADR-047-v0.7-评审意见.md`）1 项 P1 + 1 项 P2，v0.8 修订。第八轮复审（`docs/ADR-047-v0.8-评审意见.md`）建议关闭上轮两项意见，复核范围内无新 P0/P1，另有 1 项非阻断验收措辞建议（R8-P2-01）。v0.9 按 R8-P2-01 修订验收措辞并冻结为 **v1.0 定稿**；关闭记录见附录 D；保留三类资产信任、`trust_epoch`、MCP 测试前确认、更新暂存/恢复日志、`verified_target`/`link_target` 与文件身份归属、`candidate_id`、`discarding`、父插件统一开关、凭据引用与未验证组合默认禁用策略。定稿不替代实施前评审清单 §0/§9 的角色确认与签字。

本 ADR 的关键取舍不变：**Aether 是能力包管理器与 hub，不是执行或审批宿主。** 新会话省略权限档位时默认完全放行；任何会话只要实际 `permission_mode` 是 `read_only` / `workspace_write`，就按该档位的既有语义、适配器映射与审批流程处理——**行为由会话实际档位决定，不由「新建/旧会话」决定**。

---

## 2. 目标与非目标

### 2.1 目标

1. 主界面提供统一的「插件」入口，管理 Skill、MCP、Plugin 三类资产。
2. 支持安装、配置、启停、更新、卸载；per-runtime 绑定；禁用/移除不依赖信任状态。
3. 兼容 Agent Skills 与 Agent Plugins 1.0.0 portable 生态。
4. Skill 使用 canonical 中心目录 + per-runtime 视图，零拷贝；每条实际链接有所有权记录（`skill_view_entries`）。
5. MCP 使用各 runtime 原生配置注入，Aether 只做定义、绑定、连通性与工具缓存；测试前必须先信任。
6. 三类资产都有首次信任、内容变更、信任失效、撤销信任、重新确认的状态与操作；插件子资产继承父插件信任。
7. 更新采用「暂存 → 校验 → 确认 → 切换 → 清理」事务；子资产增删改、视图条目、工具缓存与父插件/信任在同一数据库事务中对齐；崩溃后可恢复一致状态（不是历史版本回滚）。
8. 会话创建时持久化 MCP 快照；恢复时以当前信任/资产存在性/凭据引用为闸门校验快照，快照不绕过当前信任。
9. 受限权限档位（`read_only` / `workspace_write`）对旧会话和 API 显式新建会话一视同仁；新会话省略档位默认 `danger_full_access`。
10. 数据约束、命令面与验收可增量落地，不改写既有会话/工作流语义。

### 2.2 非目标

- Aether 自建 MCP server / 网关 / 反向代理。
- Aether 脚本 runner；脚本由 runtime 的 shell 执行。
- Aether 运行时 auto-review、审批卡、pending 队列（受限档位会话既有 gate 除外，见 D-047-5）。
- 代码插件平台（ekko-studio 式 server/client JS、views/navigation/commands/hooks）。
- 插件 hooks、browser extensions、第三方 adapter 安装。
- 历史版本回滚 / 多版本并存 / 更新 diff；事务恢复不等同于回滚。
- 保留旧版本目录给运行中会话做延迟读取（见 D-047-11 的明确失败语义）。
- per-bot binding（留给 bot mode 后续 ADR，另行编号）。
- 远程插件市场；本 ADR 只做远程目录（catalog）元数据。
- MCP 工具级 allowlist；只做 server 级开关、工具全读展示。
- 旧会话自动迁移到 unattended；不做原地切换。

---

## 3. 决策

### D-047-1 产品定位：能力包管理器 + hub

Aether 负责：资产目录与安装记录、包校验/信任/版本与来源、Skill canonical store 与 per-runtime 视图及链接条目、MCP 定义/绑定/连通性/工具缓存、UI/审计/i18n。

Aether 不负责：运行 MCP server 或代理工具调用；执行 Skill/Plugin 脚本；运行时逐次审批/沙箱/auto-review（受限档位会话既有 gate 除外）；代替 runtime 的工具循环。

runtime 原生工具仍归各 runtime 自己。

### D-047-2 插件模型：Agent Plugins 1.0.0 portable + Agent Skills

插件包采用 Agent Plugins 1.0.0 portable 布局：`plugin.json`、`skills/<skill>/SKILL.md`、`mcp.json`、`assets/`。Skill 采用 Agent Skills（`SKILL.md` + frontmatter + `scripts/` / `references/` / `assets/`）。

- 不支持代码插件、hooks、browser extensions、第三方 adapter。
- 单版本安装；旧目录仅作为更新事务的临时恢复副本，不提供历史回滚。
- 安装来源：本地 folder / ZIP、Git URL（跟 branch，记录 commit hash）、远程 catalog（HTTPS JSON + 本地缓存 + 离线 fallback）。
- 远程 catalog 只提供元数据与来源，不自动安装；包仍走信任流程（D-047-10）。
- 私有字段放在 `extensions.<vendor>`；不修改 portable schema 必填字段。
- 插件内 Skill/MCP 的信任由父插件继承，不单独信任（D-047-10）；但插件内 Skill 的每条视图链接仍有 `skill_view_entries` 所有权记录（D-047-13）。

### D-047-3 Skill 交付：canonical store + per-runtime 视图 + 所有权

- 真相源：Aether 数据目录下的 canonical skills store；DB 存元数据、hash、来源、信任、绑定。
- 每个 runtime 使用独立视图目录，只包含该 runtime 已启用的 skill：Claude 在 `~/.claude/skills` 下 per-skill junction/symlink；Codex 使用 per-session `$CODEX_HOME/skills` 视图；DSH 用 `customSkillDirs` 指向视图；Grok 用 `[skills] paths` 指向视图（用户级配置）。
- 纯 Skill 进入 Aether SKILL 列表与 `/`；插件内 Skill 只在插件详情展示，不进 SKILL 列表与 `/`。
- Skill/Plugin 脚本由 runtime shell 执行；Aether 不审查脚本。信任弹窗展示脚本清单与来源，但不构成执行期门禁。
- 只有「信任有效 + 可用（standalone 绑定启用 / 插件 binding 启用）+ runtime 支持」的 Skill 才创建视图链接条目（D-047-10 / D-047-14）。
- **每条实际链接**（独立 Skill 与插件子 Skill 统一）记录在 `skill_view_entries`：`view_path`、`link_target`、`link_managed`、`sync_status`；`skill_bindings` 只保留 standalone 的启用开关与同步状态（D-047-8 / D-047-13）。
- 同名冲突、用户替换链接、卸载清理规则见 D-047-13；Aether 不得覆盖或删除用户自有内容。
- 卸载：删除 canonical 副本、绑定、**仅 Aether 管理的**链接条目；失败标记 `sync_status=error/conflict`，不静默成功。

### D-047-4 MCP 管理：定义 + binding + 信任前置 + 连通性；不做网关

- Aether 存 MCP server 定义：transport（stdio / streamable HTTP）、command/args/env 或 url/headers、来源、hash、插件归属、凭据引用（D-047-8）。
- per-runtime binding 决定 standalone server 对哪个 runtime 启用；插件内 MCP 由父插件 binding 派生，无独立开关（D-047-8）。
- 注入方式：Claude `--mcp-config` 文件；Codex per-session `$CODEX_HOME/config.toml` 的 `[mcp_servers.*]`；DSH/Grok ACP `session/new|load` 的 `mcpServers` 数组。
- **信任前置顺序（P0-03）**：
  1. `mcp_add` / `mcp_update`：校验并保存定义，计算 hash；状态为 untrusted（或 changed）；binding 默认禁用；**不启动进程、不发起网络连接**。
  2. `mcp_trust`：展示完整 command/args/env 键/URL/header 键与凭据引用（值脱敏）；用户显式确认后写入 `trusted_at` / `trust_hash`。
  3. `mcp_test` / `mcp_tools`：仅当 `trust_hash == hash` 才允许；Aether 作为 MCP client 启动/连接并缓存工具列表；失败结构化返回，不自动重试未信任配置。
  4. `mcp_enable`：仅当 `trust_hash == hash` 才允许写入 binding；绑定在**下一次会话创建**时 snapshot 生效（D-047-12）。
- `mcp_update` 修改 command/args/env/url/headers（含非敏感 header 值）/凭据引用后 hash 变化 → trust 变 stale；`mcp_test`/`mcp_enable` 被拒绝，必须重新 `mcp_trust`。hash 规范化规则见 D-047-10（R2-P1-01）。
- 插件内 MCP：先 `plugin_trust`（覆盖全部子 MCP），之后才允许 `mcp_test`/`mcp_tools`；插件更新通过 `plugin_update_commit` **一次确认**同时完成新版本信任（D-047-11），成功后子 MCP 直接 effective trusted，**不存在第二次 `plugin_trust`**；拒绝/失败保持旧信任（R2-P1-03）。
- **前置条件区分（R2-P1-02）**：`mcp_enable` / `mcp_test` / `mcp_tools` 需要 trust 有效；`mcp_disable` / `mcp_remove` / `mcp_untrust` 不需要 trust，`changed` / untrusted 状态仍可禁用、清理与撤销。
- 开关粒度：server 级；工具全部暴露；工具列表只读展示。
- Aether 不是 MCP server，不代理工具调用，不做逐次审批；MCP 调用由 runtime 原生连接执行。
- 会话创建/恢复的 MCP 快照与校验规则见 D-047-12。

### D-047-5 运行姿态与权限档位：行为由会话实际 `permission_mode` 决定

**规则（P0-01 / R2-P0-01）**：

1. **省略参数**：`session_create` 省略 `permission_mode` 时默认 **`danger_full_access`**。UI 的 mode selector 隐藏，因此 UI 新建会话省略参数，默认即 unattended。
2. **显式受限档位**：API 显式传 `read_only` / `workspace_write` 仍接受；其适配器行为、审批流程、UI 提示与旧会话同档位**完全一致**（不因「新建/旧」而不同）。`NULL`/非法存储值按 `workspace_write` 处理。
3. **旧会话不改写**：已有会话按其 `sessions.permission_mode` 原值恢复；API 返回原值；不得静默改写为 `danger_full_access`。
4. **审批与提示由实际档位决定**：

| 实际 mode | 来源 | API 返回值 | 适配器实际行为 | UI 提示 | 审批 / 面板 |
|---|---|---|---|---|---|
| `read_only` | 旧会话；API 显式 | `read_only` | Claude `--permission-mode plan`；Codex `--sandbox read-only`；DSH/Grok plan/read-only + 现有 Aether gate | 「只读（受限档位）」 | DSH/Grok 现有 gate，待审批时显示 `PermissionPanel`（新建/旧会话一致）；Claude/Codex 既有行为 |
| `workspace_write` | 旧会话；API 显式；NULL/非法回退 | `workspace_write` | Claude `--permission-mode acceptEdits`；Codex `--sandbox workspace-write`；DSH/Grok 现有映射 + 现有 Aether gate | 「工作区内修改（受限档位）」 | DSH/Grok 现有 gate，待审批时显示 `PermissionPanel`（新建/旧会话一致）；Claude/Codex 既有行为 |
| `danger_full_access` | 省略参数默认（含 UI 新建）；旧值；API 显式 | `danger_full_access` | Claude `--dangerously-skip-permissions`；Codex `--dangerously-bypass-approvals-and-sandbox`；DSH `approval: never` + danger-full-access；Grok native always-approve；DSH/Grok 意外 ACP → auto-allow（修 Grok allow→deny bug） | 「unattended / no sandbox」 | 无 Aether 审批；不显示 `PermissionPanel` |

5. **旧会话不自动迁移、不做原地切换**：`read_only` / `workspace_write` 旧会话保持受限；若要 unattended，用户新建会话（省略参数）。V1 不提供原地升级按钮。旧会话不发生迁移，因此没有迁移确认弹窗；若未来提供原地切换，须独立 ADR 并要求用户显式确认。
6. **隐藏范围**：permission mode selector、`RulesPage` 隐藏；`permission_rules` / `permissions` DB/API 保留兼容。
7. **`PermissionPanel` 规则**：仅当会话实际 `permission_mode` 为 `read_only` / `workspace_write` 且 runtime 为 DSH/Grok 并出现待审批请求时显示；新建的 API 受限会话与旧受限会话一致。`danger_full_access` 会话永不显示、不走 Aether 审批。
8. **信任边界**：放行姿态只影响 runtime 执行；安装/更新/测试前的信任仍由 Aether 把关（D-047-10）。

### D-047-6 安装 / 更新 / 卸载与信任流程

- 新安装默认 **untrusted + disabled**；首次启用必须经过显式 `*_trust`（D-047-10）与 `*_enable`。
- 信任弹窗展示：manifest、Skill 清单、脚本清单、MCP command/URL、来源、version/commit hash、作者/license；凭据值脱敏（D-047-8）。
- 更新采用两阶段事务（D-047-11）：`plugin_update_prepare` 暂存候选并校验；展示新版本 + commit hash + 文件清单（**不展示 diff**）；用户确认后 `plugin_update_commit` **一次确认同时完成新版本信任与切换**（无二次 `plugin_trust`）；拒绝则 `plugin_update_discard`，活动版本/信任不变。
- **前置条件**：`*_enable` 需要 trust 有效；`*_disable` / `*_remove` / `*_untrust` / `plugin_update_discard` 不需要 trust，`changed` / untrusted 状态仍可执行并清理（R2-P1-02）。
- 单版本覆盖；无历史回滚、无多版本目录；旧目录只用于更新事务崩溃恢复，提交后清理。
- 卸载：删除 bindings、`skill_view_entries` 中 Aether 管理的链接、runtime 原生配置、包目录、插件数据；不保留旧版本；失败标记错误并允许重试。
- Git 安装跟 branch，但记录 commit hash，重装可复现；catalog：HTTPS JSON + 本地缓存 + 离线 fallback；不做签名校验（二期）。
- 三类资产的信任状态、hash 定义、内容变更、撤销信任与继承规则见 D-047-10。

### D-047-7 UI / 信息架构

- 侧边栏一级「插件」入口；hub 为 `AppView` overlay；Settings「插件」tab（catalog 源/刷新；无 permission/rules）。
- Hub：发现 / 已安装；搜索；类型筛选（技能 / MCP / 插件）；状态徽标（enabled / disabled / needs trust / trust changed / update staged / update failed / error / unsupported / conflict）；卡片列表 + 详情抽屉。
- **信任状态**：untrusted / trusted / changed 在所有资产卡片与详情可见；`mcp_test` 在未信任或 changed 时禁用并说明原因；插件子项显示「继承自插件」；`*_disable` / `*_remove` / `*_untrust` 在 changed/untrusted 时仍可用。
- **权限档位提示**：任何 `read_only` / `workspace_write` 会话（旧会话或 API 显式新建）显示「受限档位」徽标；`danger_full_access` 显示「unattended / no sandbox」；不显示 mode selector；`RulesPage` 隐藏；受限 DSH/Grok 待审批时显示原有 `PermissionPanel`；`danger_full_access` 永不显示。
- **安装 / 信任**：安装弹窗（本地 folder/ZIP、Git URL、catalog 选择）；默认 untrusted+disabled；信任弹窗展示内容与风险；「信任并启用」一键；撤销信任有确认与影响说明（禁用绑定、清理受管链接、阻止新会话/恢复、不杀运行中 run）；凭据输入脱敏、回显仅 `set/not set`。
- **更新**：staged 候选展示新版本 + commit + 文件清单；确认 / 放弃；提交失败/恢复状态提示；无 diff / 无历史 rollback 提示；并发提交/放弃/卸载按 D-047-11 串行化（过期候选 `update_conflict`，切换中 `update_in_progress`）；**运行中会话提示**：更新后按路径重新打开时，仍存在的相对路径读到新版本，已删除/改名且未复用的路径返回文件不存在；已打开文件句柄不保证；建议更新后重启会话（D-047-11 / R3-P1-01）。
- **会话快照**：绑定启用/禁用显示「下次新建会话生效」；恢复时若快照条目因资产变更/信任失效/撤销代次变化/凭据缺失/卸载被过滤，显示 `snapshot_stale` 提示与被移除条目（含 `trust_epoch_changed`）；运行中会话按创建时快照（D-047-12）。
- **链接冲突**：共享目录同名/非 Aether 链接/被用户替换（含指向同一目标的用户链接）时按 `skill_view_entries` 的文件身份判据（`link_identity` / `pending_identity`，仅目标相同不认领）显示 `conflict` 与解决说明；不提供强制覆盖；首次创建/切换/恢复按 D-047-13 分流程完成；卸载只清理身份匹配的受管链接（D-047-13 / R6-P0-01）。
- **不支持**：runtime / transport / 平台组合未验证或不支持时，按钮禁用 + tooltip 原因；命令返回结构化错误；不静默拷贝/降级（D-047-14 / 附录 A）。
- 空态 / 错误态：无已安装、目录离线 / 为空、加载失败、更新失败、信任失效、链接冲突、快照 stale。
- 会话内：`@` 文件 + 当前 runtime 已启用的插件（bot 留位置）；未启用/禁用/未信任插件不进 `@`；`/` 纯 Skill，只显示名字。
- i18n 双语；`data-testid` 沿用现有 kebab-case 约定。

### D-047-8 数据模型与命令面

- 迁移文件：`0017_extension_hub.sql`（当前迁移注册表最高 `0016`；`0017` 未被占用/预留。若后续 bot mode 或其他 ADR 恢复 `0017`，合并时统一重编号；迁移器允许跳跃，但本 ADR 不预留空号）。P2-01。
- 新增表：`plugins`、`skills`、`mcp_servers`、`plugin_bindings`、`skill_bindings`、`mcp_bindings`、`skill_view_entries`、`mcp_tool_cache`、`plugin_update_journal`、`session_mcp_snapshots`。
- 不新增 `plugin_versions`、`capability_approvals`、gateway 表；`adapter_plugins` 继续不使用；`permissions` / `permission_rules` 保留兼容。
- **字段定义统一（P1-03 / R2-P0-03 / R3-P0-02）**：
  - `skill_view_entries`：**每条实际视图链接**的持久记录（独立 Skill 与插件子 Skill 统一）；`id` 为唯一标识；`view_path` / `link_target`（本次期望目标）/ `verified_target`（上次核验的受管目标）/ `link_managed` / `sync_status`。**`link_managed` 默认 1**：表示 Aether 计划管理（尚未创建时 `verified_target`、`link_identity` 为 NULL）；检测到用户已有内容或用户替换后置 0（冲突/交还用户）；`pending_remove` 只清理。
  - **链接身份与归属判据（R6-P0-01）**：`link_identity` 保存已发布受管链接的文件系统身份（type + 设备/卷 + inode/file ID，跨重启稳定）；`pending_identity` 保存新建/切换用临时链接在发布前捕获的身份；`temp_path` 为条目保留的临时链接路径（`<view_path>.aether-tmp-<id>`）。**归属判据 = `link_managed=1` 且最终路径的文件系统身份等于 `link_identity`（已核验）或 `pending_identity`（已发布未回写）**；仅目标相同不构成归属。身份不匹配/无法读取 → 视为用户内容/冲突，保留且不删除。`skill_id` 与 `plugin_id` 可空并 `ON DELETE SET NULL`，确保资产删除后仍能按条目清理链接（R5-P1-01 / R6-P0-01）。
  - `trust_epoch`：`plugins`、`skills`、`mcp_servers` 各增整数代次（默认 0）；每次 `*_trust`、`*_untrust`、`plugin_update_commit` 递增；插件子项使用父插件代次；会话快照记录条目代次（R3-P0-01，见 D-047-10/D-047-12）。
  - `plugin_update_journal.candidate_id`：每次 `plugin_update_prepare` 生成的唯一候选标识（ULID，唯一索引）；`commit`/`discard` 必须同时核对 `candidate_id`、`plugin_id`、阶段与预期 `new_hash`；内容 hash 继续用于核对用户确认的内容（R4-P1-01，见 D-047-11）；日志阶段为 `staged` / `discarding` / `switching` / `committed`（R5-P0-01）。
  - `skill_bindings`：仅 standalone Skill 的用户启用开关与同步状态；不再包含 `view_path` / `link_target` / `link_managed`（已迁至 `skill_view_entries`）。
  - `mcp_bindings.config_path`：写入该 runtime 原生配置的文件路径；ACP 按会话注入（DSH/Grok）时为 `NULL`。
  - `plugin_bindings` 无路径字段（插件面由子资产视图/配置派生）。
- **绑定优先级（P1-01 / R2-P0-03）**：
  - `plugin_bindings` 是插件内全部 Skill/MCP 的唯一用户开关；插件子资产**不写** `skill_bindings` / `mcp_bindings` 行，不提供单独启停；对子资产调用 enable/disable 返回 `invalid_operation` / `not_user_controllable`。
  - 插件子 Skill 的每条实际链接仍有 `skill_view_entries` 行（`source='plugin'`，`plugin_id` 非空）；它们不是用户开关，仅记录真实链接、归属与同步状态。
  - `skill_bindings` / `mcp_bindings` 仅存 standalone 资产；由 store 层校验 + SQLite 触发器双重强制（R2-P1-04，见附录 B）：直接对子资产写入 binding 会被拒绝并记录测试。
  - 有效状态 = 信任有效（D-047-10）AND 可用（standalone binding 启用 / 插件 binding 启用）AND runtime 支持（D-047-14）；按 `runtime_id` 隔离，跨 runtime 不继承。
  - 状态表：

    | 父插件 binding | 父插件 trust | 子资产有效状态（同一 runtime） | 允许操作 |
    |---|---|---|---|
    | disabled | 任意 | disabled | 仅启用父插件（需 trust 有效） |
    | enabled | untrusted / changed | disabled（needs trust） | 信任/重新信任父插件；可禁用/撤销信任 |
    | enabled | trusted | enabled | 无子级开关；禁用父插件、撤销信任或卸载 |
    | 其它 runtime 的状态 | — | 与本 runtime 隔离 | 不影响本 runtime |

  - 父插件重新启用且 trust 有效 → 同一 runtime 的子资产恢复 enabled；无需也不允许单独启用子项。子资产单独启用/禁用请求一律返回 `not_user_controllable`。
- **秘密/凭据（P1-04）**：`mcp_servers.config_json` 只存非敏感配置；`env` / `headers` / URL 中的凭据值存现有凭据代理/keychain，DB 仅存 `secret_refs_json` 引用；`extensions_snapshot`、MCP 详情/工具读命令返回脱敏/`set` 标记；日志、事件、审计、会话快照、导出不得含明文；编辑时未提交的 secret 保留旧引用，显式清空才删除；runtime 注入/测试时由后端解析引用。信任 hash 覆盖引用身份，不覆盖 secret 值（轮换 secret 值不要求重新信任；改引用需要）。
- **数据约束**：完整列类型、CHECK、唯一索引、外键、级联与触发器见附录 B；正文与附录统一使用 `skill_view_entries.view_path` 与 `mcp_bindings.config_path` 定义。
- **命令面**：
  - `extensions_snapshot`（聚合读；脱敏）。
  - `plugin_install / plugin_trust / plugin_untrust / plugin_enable / plugin_disable / plugin_update_prepare / plugin_update_commit / plugin_update_discard / plugin_remove`。
  - `skill_import / skill_trust / skill_untrust / skill_update / skill_enable / skill_disable / skill_remove`。
  - `mcp_add / mcp_trust / mcp_untrust / mcp_update / mcp_test / mcp_tools / mcp_enable / mcp_disable / mcp_remove`。
  - `catalog_refresh`。
  - 前置条件：`*_enable`、`mcp_test`、`mcp_tools` 需要 trust 有效；`*_disable`、`*_remove`、`*_untrust`、`plugin_update_discard` 不需要 trust（R2-P1-02）。
  - `plugin_update_commit` 是更新的唯一信任确认（无二次 `plugin_trust`，R2-P1-03）。
  - `plugin_update_prepare` 生成并返回 `candidate_id` + 候选 hash；`plugin_update_commit` / `plugin_update_discard` 必须携带 `expected_candidate_id` 与 `expected_hash`，核对 `candidate_id`、`plugin_id`、阶段、`new_hash`（R4-P1-01）。
  - 同一插件的 `prepare/commit/discard/remove/install/trust/untrust` 按 per-plugin 串行执行；`commit` 只允许从 `staged` 原子 CAS 到 `switching`，并在切换目录前复算 staging 包树 hash 必须等于 `new_hash`；`discard` 只允许从 `staged` 原子 CAS 到 `discarding`（同候选重试从 `discarding` 继续清理），目录确认缺失后按 `candidate_id` 删除 journal；`discarding` 不允许提交；失败返回 `update_conflict`（候选过期/不匹配/不可提交）或 `update_in_progress`（切换/提交中或并发）。（R3-P1-02 / R4-P1-01 / R5-P0-01，见 D-047-11 / 附录 C）
  - 业务错误码（不扩展冻结的 IPC 枚举）：`trust_required`、`trust_stale`、`extension_unsupported`、`link_conflict`、`update_conflict`、`update_in_progress`、`update_rolled_back`、`not_user_controllable`。`snapshot_stale` 作为事件/提示使用，原因含 `asset_removed` / `asset_changed` / `trust_stale` / `trust_epoch_changed` / `secret_missing` / `plugin_changed`。
- 命令组、manifest 计数、错误码、Specta DTO、daemon 路由、协议生成与冻结测试同步更新；settings 新键进 allowlist/校验/UI 常量。

### D-047-9 验收主线

1. **Skill**：本地导入 → untrusted/disabled → 拒绝信任（无 view、无 `/` 入口）→ 信任并启用 → canonical + hash → `skill_view_entries` + per-runtime 视图 → SKILL 列表 / `/` → 内容变更（`skill_update`）→ trust changed，入口/视图失效 → 重新信任 → 禁用/卸载仅清理 Aether 管理链接条目，无残留。
2. **MCP**：添加 stdio / HTTP 定义 → untrusted/disabled（**不启动进程/不联网**）→ 拒绝信任（`mcp_test`/`mcp_enable` 拒绝，无进程）→ `mcp_trust` → `mcp_test` / `mcp_tools` 成功并缓存 → `mcp_enable` → 下个会话 snapshot 注入 → 修改 command/URL/非敏感 header 值（`mcp_update`）→ trust changed，测试/启用受阻 → 重新信任 → 禁用后新会话不再有；`changed` 资产仍可 `mcp_disable` / `mcp_remove` / `mcp_untrust` 并清理。
3. **Plugin**：Git 安装 → untrusted/disabled → 拒绝信任（无 view、无 MCP 注入、无测试）→ `plugin_trust` + 启用 → 子 Skill 只进详情、子 MCP 测试/注入 → `plugin_update_prepare` 展示新版本/commit/文件清单 → 拒绝（`discard`）→ 确认 `plugin_update_commit` **一次确认**新信任并切换（无二次 `plugin_trust`）→ 子资产增删改同步、缓存失效、条目更新 → 提交失败回滚 / 中途退出重启恢复 → 卸载清理；子资产无独立开关。
- **新建受限会话（R2-P0-01）**：API 显式创建 DSH/Grok `read_only` 与 `workspace_write` 会话：首次创建返回对应 mode、适配器按档位执行、待审批请求显示 `PermissionPanel`；重启恢复后 API/实际权限/面板一致；同一档位的旧会话行为相同；省略参数（UI 新建）→ `danger_full_access` 无面板。
- **更新子资产同步（R2-P0-02）**：更新包删除一个 Skill、重命名另一个、修改一个 MCP 定义：提交成功/失败/切换中断/提交后重启四种情况；核对目录、父子行、`skill_view_entries`、`mcp_tool_cache` 失效、信任与 journal/children hash 一致。失败/拒绝/中断后旧版本旧子资产/旧信任保持一致。
- **插件多 Skill 链接（R2-P0-03）**：同一插件含多个 Skill，用户替换其中一条链接，随后禁用/卸载插件：保留用户内容，清理其余受管链接与条目；`skill_view_entries` 逐条核验；冲突显示正确。
- **会话快照与信任（R2-P0-04）**：创建会话 A → 分别执行：MCP 定义变更（未重新信任）、撤销信任、凭据引用删除、资产卸载 → 重启 → 恢复 A（逐项校验后过滤条目、重写快照、发 `snapshot_stale`）→ 新建 B（当前绑定/信任，未信任则受阻）；核对实际注入条目与事件。
- **旧会话权限**：恢复 `read_only` 旧会话 → API `read_only`、适配器只读、写入被拒；`workspace_write` → 既有映射；新会话省略 mode → `danger_full_access` + dangerous flags；旧会话不自动迁移；`NULL/非法` → `workspace_write`；`m6_01_permission_modes` 旧档回归通过。
- **信任细节**：只修改非敏感 header 值 → trust changed；轮换同一 secret 引用的值 → trust 不变；修改凭据引用 → trust changed。
- **撤销信任**：`plugin_untrust` / `skill_untrust` / `mcp_untrust` 清除信任、递增 `trust_epoch`、禁用相关绑定、清理受管链接、失效工具缓存；新会话/恢复受阻；运行中 run 不被杀；重新信任不自动重新启用。
- **撤销-重新信任（R3-P0-01）**：独立 MCP 与插件子 MCP 分别验证：A 创建 → 撤销 → 撤销期间恢复 A（`trust_stale` 过滤）；A 创建 → 撤销 → 重新信任同内容且绑定保持禁用 → 重启恢复 A（`trust_epoch_changed` 过滤）→ 新会话 B 仅在显式启用后获得该项；普通禁用（未撤销）仍保留 A 的快照注入语义。
- **受管链接换目标（R3-P0-02）**：同名 Skill 视图路径不变、包内目标 A→B：正常更新同步到 B；DB 提交后退出（记录期望 B、实际仍 A）恢复后同步到 B；链接切换到 B 后退出（`verified_target` 尚未回写）恢复确认 B；用户改指第三目标 C 保留用户链接并标冲突；逐项检查卸载结果。
- **切换旧临时链接清理（R7-P1-01 / R8-P2-01，逐项连续恢复两次后再卸载）**：按 D-047-13 A→B 切换流程第 3 步收尾：① A 已移至 `old_temp_path`、B 未发布 → 定位/核验两条临时链接完成切换；② B 已发布、A 未清理 → 保持 `pending`、`link_identity=A`、`pending_identity=B`，先核验清理 A；③ A 已删、B 身份未回写（旧路径缺失、最终为 B）→ 确认旧路径缺失且最终路径身份为 B 后完成回写 `link_identity=B` 并 `synced`，重复恢复不再创建链接；④ `old_temp_path` 身份可读且确认被用户替换（!= A）→ 保留用户内容，记录 `link_conflict` 与 `sync_error`；最终 B 已确认归属时回写 B 身份并 `synced`，卸载仅清理受管 B；⑤ 旧身份暂不可读（权限/IO）或删除失败 → 保留 `pending` 和 `link_identity=A`/`pending_identity=B` 两份身份以便重试，恢复读取/删除能力后继续清理，不丢失核验依据。最终只存在 B 的受管链接，卸载清理正确。
- **更新并发（R3-P1-02）**：过期候选 `commit`/`discard`、重复 `commit`、切换中 `discard`、切换中 `remove`；返回 `update_conflict` / `update_in_progress`，不得删除 `switching`/`committed` journal；中断后仍按原提交点恢复。
- **相同内容两次暂存（R4-P1-01）**：暂存候选 A（hash H）→ 放弃 A → 再次暂存内容相同的 B（hash H，不同 `candidate_id`）→ 执行 A 的迟到 `commit` 与 `discard` → 均返回 `update_conflict`，B 的 journal/staging/活动版本/信任不变；随后 B 自己的 `commit` 成功。
- **放弃中断恢复（R4-P1-02）**：`discard` 在清理 staging 目录前退出、目录已删但 journal 未删时退出、模拟目录删除失败；恢复后重复完成放弃，活动包/信任/绑定不变，不误清其它候选、不把正常放弃报告为活动包损坏；删除失败保留 `staged` journal 可重试。
- **待删除链接恢复（R4-P0-01）**：独立 Skill 与插件子 Skill 分别测试——标记 `pending_remove` 后退出恢复；删除受管链接后、删除条目前退出并连续恢复两次；受管链接与条目清理干净、**不重建已撤销链接**；用户替换的链接保留并标冲突；撤销后的绑定保持禁用。
- **放弃部分失败后的迟到提交（R5-P0-01）**：候选 C 的 `discard` 删除一个资源文件后失败 → journal 保持 `discarding`、目录仍在；**不重启**对同一 C 发起迟到 `commit` → 在移动 active 目录前返回 `update_conflict`，日志/目录保留供重试；立即重试 `discard` 可完成并清日志；另一轮重启恢复也能继续清理；活动包/信任代次/绑定保持原值；下一次正常 prepare/commit 成功。
- **首次创建链接与归属（R5-P1-01 / R6-P0-01）**：独立 Skill 与插件子 Skill 分别覆盖：① 仅写创建计划、路径为空 → 创建唯一受管链接；② 用户首次创建前放置**指向同一目标**的链接 → 身份不匹配，保留用户链接并标 `conflict`，后续禁用/卸载保留；③ Aether 已创建临时/发布链接并持久化 `pending_identity`、未回写核验 → 按身份确认、重复恢复不重复创建；④ 尚未核验即撤销/卸载 → 只清理身份匹配 `pending_identity`/`link_identity` 的链接；`pending_remove` 仍只清理不重建。
- **启动恢复阶段统一（R6-P1-01）**：从 `staged` 启动恢复，模拟删除一个文件后失败 → 首次删除前日志已持久化为 `discarding`；迟到 `commit` 返回 `update_conflict`、不移动 active；同候选重试 `discard` 成功、再重启可完成清理；活动包/信任代次/绑定保持原值。
- **运行中延迟读取（R2-P1-05 / R3-P1-01）**：更新前已加载 Skill，更新提交后按路径重新打开：相对路径仍存在 → 读到新版本；路径被删除/改名且未复用 → 返回文件不存在（ENOENT）；已打开文件句柄不保证；UI 更新提示区分这些结果并建议重启会话。
- **链接冲突**：同名用户技能、已有非 Aether 链接、用户替换 Aether 链接 → `conflict`，不覆盖、不删除用户内容；卸载仅删 Aether 管理链接。
- **跨 runtime 隔离**：父插件仅对 Claude 启用，Codex 无子资产；重新启用后同 runtime 恢复，另一 runtime 不受影响；子资产 enable/disable 被拒（`not_user_controllable`）。
- **凭据**：snapshot/命令/日志/事件/导出无明文；编辑保留旧 secret，显式清空才删除。
- **兼容/不支持**：未验证 runtime/transport/平台组合默认禁用并返回 `extension_unsupported`；无静默拷贝/降级。
- 负例：缺 `SKILL.md`、frontmatter 非法、重名、路径穿越、命令不存在、握手超时、URL 非法、manifest 非法、Git 不可达、hash 不一致、更新候选 hash 不匹配、runtime 不支持、链接冲突、直接写子资产 binding 被触发器/store 拒绝。

### D-047-10 资产信任模型（P0-02 / R2-P1-01/02/03/06）

**hash 定义**：

| 资产 | `hash` 覆盖内容 | 信任记录 | 首次信任操作 | 内容变更 | 继承 |
|---|---|---|---|---|---|
| Plugin | 规范化包树（`plugin.json` + `skills/` + `mcp.json` + assets；排除 `.git`/临时文件） | `plugins.trusted_at` / `trust_hash` | `plugin_trust`（首次安装） | 更新由 `plugin_update_commit` 一次确认新 hash；拒绝/失败保持旧信任 | 覆盖全部子 Skill/MCP |
| 独立 Skill | 技能目录（`SKILL.md` + scripts/references/assets；相对路径 + 内容） | `skills.trusted_at` / `trust_hash` | `skill_trust` | `skill_update` / 内容替换后 hash 变化 → `changed`；需重新 `skill_trust` | 无 |
| 独立 MCP | 规范化定义（见下方规范化规则） | `mcp_servers.trusted_at` / `trust_hash` | `mcp_trust` | `mcp_update` 后 hash 变化 → `changed`；需重新 `mcp_trust` | 无 |
| 插件内 Skill/MCP | 不单独计算/存储 trust；有效信任 = 父插件 trust | 无独立记录 | 仅 `plugin_trust` / `plugin_update_commit` | 父插件变化即子项 `changed` | 继承父插件 |

**MCP hash 规范化规则（R2-P1-01）**：`mcp_servers.hash` 为规范 JSON 的 SHA-256，覆盖：

- `transport`；
- `command` + `args`（顺序敏感）；
- `env`：按 key 排序；非敏感值按原值纳入；敏感值纳入 `ref:<id>`；
- `url`：scheme/host 小写、规范 port/path、query 按 key 排序；userinfo 与敏感 query 值转为引用；非敏感值纳入；
- `headers`：header 名小写化；**非敏感 header 值按原值（去除首尾 OWS）纳入**；敏感值纳入 `ref:<id>`；
- `secret_refs_json` 的 key → 引用 ID 映射。

因此：只修改非敏感 header 值、env 非敏感值、args、command 或 URL 非敏感部分 → hash 变化 → `changed`；轮换同一引用下的 secret 值 → hash 不变；修改引用 ID → hash 变化。

**撤销代次（`trust_epoch`，R3-P0-01）**：`plugins`、`skills`、`mcp_servers` 各存整数 `trust_epoch`（默认 0）；每次 `*_trust`、`*_untrust`、`plugin_update_commit` 递增；插件子项使用父插件 `trust_epoch`。会话 MCP 快照为每个条目记录创建时的资产（或父插件）`trust_epoch`；恢复时要求当前代次等于快照代次（D-047-12）。因此「撤销 → 重新信任同内容」后，未恢复的旧会话也会因代次不匹配被过滤；普通禁用不改变代次，保留旧快照语义。

**状态**（由 hash 与 trust 记录派生，不用独立枚举列）：

- `untrusted`：`trust_hash IS NULL`；
- `trusted`：`trusted_at IS NOT NULL AND trust_hash = hash`；
- `changed`：`trust_hash IS NOT NULL AND trust_hash != hash`；
- `disabled` 是 binding 状态，与 trust 独立；有效可用 = `trusted` AND 可用（standalone binding enabled / 父插件 binding enabled）AND runtime supported。

**操作规则**：

- 未信任/`changed` 资产：不创建 Skill 视图链接、不注入 MCP、不启动 `mcp_test`/`mcp_tools`、不允许 `*_enable`；命令返回 `trust_required` / `trust_stale`。资产变为 untrusted/changed 时，已存在的相关 `skill_view_entries` 标 `pending_remove` 并清理受管链接；MCP 新会话/恢复按 D-047-12 阻断；重新信任后需重新启用/同步。
- `*_enable` 不隐式信任；必须先 `*_trust`（或更新时的 `plugin_update_commit`）。
- **`*_disable` / `*_remove` / `*_untrust` / `plugin_update_discard` 不需要信任**；`changed` / untrusted 状态仍可禁用、清理与撤销（R2-P1-02）。
- `*_trust` 记录 `trusted_at` 与当前 `hash`，并递增 `trust_epoch`；`plugin_update_commit` 一次确认同时写入新 hash 信任并递增 `trust_epoch`（R2-P1-03 / R3-P0-01）；不存在更新后的第二次 `plugin_trust`。
- **`*_untrust`（R2-P1-06 / R3-P0-01）**：清除 `trusted_at`/`trust_hash`，递增 `trust_epoch`；把该资产相关 bindings 置 `enabled=0`（插件为全部 `plugin_bindings`）；相关 `skill_view_entries`（standalone 或插件子 Skill）标 `pending_remove` 并清理受管链接；删除相关 `mcp_tool_cache`；新会话/恢复受阻（D-047-12）；运行中 run 不被杀；重新信任不自动重新启用，需再次 `*_enable`。
- **加载前复核**：会话创建与恢复（D-047-12）均复核当前 hash、trust 与 `trust_epoch`；`changed` 或代次不匹配的条目不被注入。撤销后重新信任同内容时，旧快照仍因 `trust_epoch_changed` 失效；普通禁用不改代次，不影响既有快照。
- 插件子资产不能独立 trust/enable/untrust；只通过父插件操作。
- 安装/解包本身不执行包内代码；信任是执行/测试/注入前的唯一闸门。
- 卸载/删除资产：信任记录随行删除；相关 bindings 级联删除；`skill_view_entries` 保留至清理完成（见 D-047-13）。
- **插件更新信任状态（R2-P1-03）**：

  | 结果 | 父插件 hash / trust | 子 MCP 有效信任 | bindings / 缓存 |
  |---|---|---|---|
  | `plugin_update_commit` 成功 | new / new | trusted（继承） | bindings pending→sync；子 MCP 工具缓存已清，待重新测试 |
  | 用户拒绝 / `discard` | old / old | 旧 trusted 保持 | 不变 |
  | 目录切换或 DB 提交失败 | 回滚为 old / old | 旧 trusted 保持 | 不变；返回 `update_rolled_back` |
  | 提交后崩溃、重启恢复 | new / new（DB 提交点） | trusted（继承） | 恢复流程重同步 bindings/条目；缓存清空 |

### D-047-11 更新事务与启动恢复（P0-04 / R2-P0-02 / R2-P1-03 / R2-P1-05 / R3-P1-02 / R4-P1-01 / R4-P1-02 / R5-P0-01 / R5-P1-01 / R6-P1-01）

**命令**：`plugin_update_prepare`（暂存 + 校验 + 生成并返回 `candidate_id`、候选 hash、候选元数据/子资产 diff）、`plugin_update_commit`（要求 `expected_candidate_id` + expected candidate hash；**一次确认同时写入新版本信任**）、`plugin_update_discard`（要求 `expected_candidate_id` + expected candidate hash；放弃暂存；不需要 trust）。同一插件的 `prepare/commit/discard/remove/install/trust/untrust` 按 per-plugin 串行队列执行；`commit` / `discard` 还必须通过 journal 原子 CAS 取得操作权（R3-P1-02 / R4-P1-01）。

**阶段与操作矩阵（R6-P1-01；手动放弃与启动恢复共用）**：

| 当前阶段（候选身份匹配） | `commit` | `discard` / 启动清理 |
|---|---|---|
| `staged` | 复核实际包树 hash == `new_hash` 后竞争 CAS 进入 `switching` | 先持久化 CAS 进入 `discarding`，再删除首个文件 |
| `discarding` | `update_conflict`（不可提交） | 允许同候选继续清理；目录确认缺失后按 `candidate_id` 删除 journal；失败保留 `discarding` 重试 |
| `switching` / `committed` | 重复提交返回 `update_in_progress` | 放弃请求返回 `update_in_progress`；启动时按提交恢复表处理 |

- 候选身份或 hash 不匹配：`commit` / `discard` 均返回 `update_conflict`；阶段为 `switching` / `committed` 时返回 `update_in_progress`。不存在「所有非 `staged` 一律 `update_conflict`」的规则：`discarding` 的同候选 `discard` 重试是合法操作。

**顺序**：

1. **暂存**：拉取/解包候选到 staging 目录；校验 manifest/布局与子资产列表；生成唯一 `candidate_id`（ULID）；计算候选 hash/version/commit/文件清单、`old_children_hash`、`new_children_hash`；若该插件存在**任意阶段**的 journal 行（`staged` / `discarding` / `switching` / `committed`）即返回 `update_in_progress`；否则写 `plugin_update_journal(candidate_id, stage='staged', old_hash, new_hash, old_children_hash, new_children_hash, old_path, new_path)` 并返回 `candidate_id` + 候选 hash；**活动目录、DB 记录、子资产、信任均不变**。
2. **确认/拒绝**：展示候选（版本/commit/文件清单/子资产变更）。
   - 拒绝 → `plugin_update_discard(candidate_id, expected_hash)`：
     - 串行队列内核对 `candidate_id` + `plugin_id` + `new_hash == expected_hash`；
     - 若 journal 为 `staged`：**在删除任何文件前**原子 CAS `UPDATE plugin_update_journal SET stage='discarding' WHERE plugin_id=? AND candidate_id=? AND stage='staged' AND new_hash=?`，取得放弃操作权；changes=1 才继续；`discarding` 只允许继续清理，不能回到 `staged`；
     - 若 journal 已为 `discarding` 且 `candidate_id` / `new_hash` 匹配：允许重试继续清理；
     - 若为 `switching` / `committed` → `update_in_progress`；若 `candidate_id` / hash 不匹配 → `update_conflict`；**不得清除 `switching` / `committed` / `discarding` journal**；
     - 清理 staging 目录（目录已缺失视为完成；删除失败返回错误、**保留 `discarding` journal** 供重试，不转回 `staged`）；确认目录不可用后按 `candidate_id`（且 `stage='discarding'`）删除 journal；活动版本/信任/绑定不变。
   - 确认 → `plugin_update_commit(candidate_id, expected_hash)`：
     - 串行队列内核对 `candidate_id` + `plugin_id` + `new_hash == expected_hash`；仅接受 `stage='staged'`；`discarding` → `update_conflict`（候选已开始放弃，不可提交）；`switching` / `committed` → `update_in_progress`；不匹配 → `update_conflict`；
     - **切换目录前复算 staging 包树 hash 必须等于 `new_hash`**（并核对 `candidate_id`）；不符返回 `update_conflict`，不移动 active 目录、不改变 journal；
     - 以 `candidate_id` + `plugin_id` + `stage='staged'` + `new_hash` 原子 CAS：`UPDATE plugin_update_journal SET stage='switching' WHERE plugin_id=? AND candidate_id=? AND stage='staged' AND new_hash=?`；只有 changes=1 才继续，否则返回 `update_in_progress` / `update_conflict`。
3. **切换前记录**：CAS 成功即 journal `stage='switching'`（含该 `candidate_id`）已提交，确保崩溃可见。
4. **目录切换**：`active → old_path`，`staging → active`；第二步失败则把 `old_path` 改回 `active`。此阶段不更新信任。
5. **DB 提交点（单事务，R2-P0-02 / R3-P0-02）**：
   - 更新 `plugins`（version/source_ref/commit_hash/hash/install_path/trusted_at/trust_hash、`trust_epoch = trust_epoch + 1`、updated_at）；
   - 按候选 manifest 与旧子资产 diff：删除被移除的 `skills` / `mcp_servers` 行；更新同名项（name/path/hash/metadata/config/secret refs/hash）；插入新增项；子资产不写独立 trust；
   - 删除该插件全部子 MCP 的 `mcp_tool_cache`（变更/移除后不保留旧工具缓存）；
   - 维护 `skill_view_entries`：移除的技能对应条目置 `pending_remove`（保留 `view_path` / `link_target` / `verified_target` / `link_identity` / `pending_identity` / `temp_path` / `plugin_id` 供清理）；新增/路径变化的技能 upsert 条目，**`link_target` 写本次期望目标，`verified_target` / `link_identity` 保持上次核验值不覆盖**，置 `pending`（仅对已启用 runtime 建条目；**新条目 `verified_target=NULL`、`link_identity=NULL`、`pending_identity=NULL`、`link_managed=1`、`temp_path=<view_path>.aether-tmp-<id>`**，仅表示创建计划）；`skill_id` 对已删技能变 NULL；
   - `plugin_bindings.sync_status='pending'`；
   - `plugin_update_journal` stage='committed'；校验 `skills`/`mcp_servers` 子行计算出的 children hash 与 `new_children_hash` 一致。
   - 提交成功即新版本、信任/代次、子资产、缓存失效与条目计划生效。
6. **提交后**：按绑定同步 `skill_view_entries`，**归属与切换按 D-047-13 的身份判据（不以目标相同判定）**：首次创建仅在最终路径不存在时创建保留临时链接、捕获并持久化 `pending_identity` 后再发布并核对最终身份；已受管链接从 A 切到 B 仅对 `link_identity` 核验通过的链接执行——临时链接→发布 B→按 `link_identity=A` 严格依 D-047-13 切换流程第 3 步收尾（① 旧路径缺失或身份匹配删除成功 → 回写 B 身份并 `synced`；② 身份可读且确认被用户替换 → 保留用户内容、记录 `link_conflict`/`sync_error`，最终 B 已确认归属时回写 B 并 `synced`，卸载仅清理受管 B；③ 身份暂不可读/删除失败 → 保留 `pending` 与两份身份供重试，不误报冲突）；`pending_remove` 仅删除身份匹配 `link_identity`/`pending_identity` 的链接及对应旧临时/临时链接；用户内容/身份不匹配保留并标 `conflict`。MCP 配置由新会话快照使用；清理 old/staging；**仅在同步/清理完成后删除 journal**。绑定同步失败则 `sync_status='error'`（不静默成功）；恢复流程可重试。新会话用新版本。
7. **提交失败**：若第 5 步 DB 事务失败，立即按「`switching` + DB=old」规则把 active 恢复为 `old_path`、删除 staging、**仅当 journal 仍为 `switching` 且 `candidate_id` / `new_hash` 匹配时**清 journal（DB 事务回滚确保子资产/信任/缓存/`link_target`/`verified_target` 为旧值），返回 `update_rolled_back`；活动版本/信任/子资产保持旧值。目录切换第 4 步失败时同样恢复旧目录后返回错误。

**并发与操作权（R3-P1-02 / R4-P1-01 / R4-P1-02）**：

- 同一插件的 `prepare/commit/discard/remove/install/trust/untrust` 走 per-plugin 串行队列；`commit` / `discard` 再以 journal 的原子 CAS 作为第二道（`commit`: `staged`→`switching`；`discard`: `staged`→`discarding`，完成后按 `candidate_id` 删除 `discarding`）；`plugin_update_journal` 每插件一行只限制行数，不替代 CAS/串行化。
- **候选标识（R4-P1-01）**：每次 `prepare` 生成唯一 `candidate_id`；`commit` / `discard` 必须核对 `candidate_id`、`plugin_id`、预期 `new_hash`；**阶段判断统一引用上方「阶段与操作矩阵」（`staged` / `discarding` / `switching` / `committed` 各自规则），不在此重复定义**（R7-P2-01）。即使同一插件连续两次暂存**内容完全相同**（hash 相同），A 的迟到 `commit` / `discard` 也因 `candidate_id` 不匹配返回 `update_conflict`，不改变 B 的 journal / staging / 活动版本；B 自己的提交仍可成功。
- 过期/不匹配候选（`candidate_id` 或 `new_hash` 不匹配）：`commit` / `discard` 返回 `update_conflict`，不改变 journal / 目录 / 活动版本 / 信任；阶段为 `switching` / `committed` 时返回 `update_in_progress`；`discarding` 同候选只允许 `discard` 重试，`commit` 返回 `update_conflict`（按上方阶段矩阵）。
- 重复 `commit` / 切换或提交中的 `commit`：返回 `update_in_progress`（或 `update_conflict` 若候选不同），不二次切换、不删除 journal。
- 切换/提交中的 `discard`：返回 `update_in_progress`，**保留 `switching`/`committed` journal 与 staging/old_path**；提交方继续，崩溃后仍按原提交点恢复。
- **放弃的持久化顺序（R4-P1-02 / R5-P0-01）**：`staged` 的 `discard` 必须在删除首个文件前原子 CAS 到 `discarding`；`discarding` 只允许继续清理，失败/中断保留 `discarding` journal 供重试，不能回到 `staged`；清理 staging 目录（缺失视为完成；失败返回错误并保留 journal）后按 `candidate_id` 删除 journal。不能在删除目录前删除 journal；目录清理失败/中断不得进入「无 journal 残留」异常隔离。
- **`discarding` 不可提交（R5-P0-01）**：对 `discarding` 候选的 `commit` 一律返回 `update_conflict`，即使 `candidate_id` 与 `new_hash` 相同也不得转 `switching` 或移动 active 目录；只有继续 `discard` 或启动恢复能清理该日志。`commit` 在 CAS 前及切换目录前复算 staging 包树 hash；与 `new_hash` 不符即 `update_conflict`，不移动 active。
- 切换/提交中的 `plugin_remove`（卸载）：返回 `update_in_progress`，不清理 journal/目录/子资产；待提交/恢复/结束（`committed` 清理完成）后再卸载。`staged` / `discarding` 状态下卸载可先完成丢弃暂存（`discard`）或返回 `update_in_progress` 要求先丢弃；不允许绕过 journal 直接删目录。
- 只有 `discarding` 清理完成（目录缺失/已删后）、启动恢复清理 `staged`、或 `committed` 清理完成后的正常结束才删除 journal；无 journal 恢复分支只在确认无活动事务时执行（启动时若发现 staging/old_path 残留但无 journal，隔离并标 error，不静默删除/覆盖）。

**启动恢复**（`plugin_update_journal` 与 DB `plugins.hash`、子资产 children hash 对账）：

| journal 状态 | DB 当前 hash | 子资产 hash 核对 | 恢复动作 | 结果 |
|---|---|---|---|---|
| 无 | — | 校验 active 与 DB hash、子行与 active 清单；`skill_view_entries` 按 `verified_target`/`link_target` 恢复 | 一致则继续；不一致或发现无 journal 的 staging/old 残留 → 隔离并标 error，不静默删除/覆盖 | 一致则继续；不一致不静默提供 |
| `staged` | old | — | **先按 `candidate_id` + `new_hash` 原子 CAS `staged→discarding`（与手动放弃同一流程）；不得在 `staged` 阶段直接删除文件**；随后按 `discarding` 行清理（存在则删；缺失视为已删；删除失败保留 `discarding` journal 供重试，不标活动包损坏）→ 目录确认不可用后按 `candidate_id` 删除 journal | 活动/信任/绑定不变；不进入无日志隔离；致命失败停在 `discarding` 可重试，不会回到可提交的 `staged` |
| `discarding` | old | — | 继续清理 staging（存在则删；缺失视为已删；删除失败保留 `discarding` journal 供重试，不标活动包损坏）→ 目录确认不可用后按 `candidate_id` 删除 journal；**绝不转 `switching`/`staged`** | 活动/信任/绑定不变；已开始放弃的候选不会复活 |
| `switching` | old | 应等于 `old_children_hash` | 用 `old_path` 恢复 active（若已被换走），删除 staging/新目录，清 journal；子 hash 不符则隔离并标 error | 回滚到旧版本；信任/sub-资产旧值 |
| `switching` | new | 应等于 `new_children_hash` | 前滚：确保 active=new，清旧路径与 journal；子 hash 不符则隔离并标 error | 新版本生效；信任为 new |
| `committed` | new | 必须等于 `new_children_hash` | 清理 old/staging；重同步 pending 绑定/`skill_view_entries`；清 journal；不符则 error 不静默 | 新版本一致；绑定恢复 synced 或标 error |
| 任意 | 既非 old 也非 new | 任意 | 隔离 staging/active，标 error，不删除未知内容 | 需人工处理；不静默覆盖 |

- 首次安装复用「暂存 → 校验 → 移动 → DB 插入」；失败清理 staging，不产生 active 记录；子资产随安装插入。
- 历史版本回滚仍是非目标；`old_path` 仅用于本事务恢复，`committed` 并清理后删除。
- **视图条目恢复（R3-P0-02 / R4-P0-01 / R5-P1-01 / R6-P0-01）**：**先按 `sync_status` 选择动作，再按 D-047-13 的链接身份判据核验归属**（不按目标相同判定）。仅 `pending` 条目允许创建/切换，且**首次创建与 A→B 切换分别按 D-047-13 的子流程处理**；`pending_remove` 只清理：仅当最终路径身份匹配 `link_identity` 或 `pending_identity` 才删除，路径缺失则删除条目并清理身份匹配的临时链接（**不得重建**），身份不匹配/用户内容保留并标 `conflict`；删除/验证失败保留 `pending_remove` + error 供重试。无身份证据的最终路径一律不认领。
- **运行中会话与延迟读取（R2-P1-05 / R3-P1-01）**：更新不中断运行中的 run；MCP 继续使用会话快照（D-047-12）。Skill 已加载的说明文本不受影响。更新后 `active` 路径固定，按路径**重新打开**脚本/资源时：相对路径仍存在 → 读到**新版本**；路径被删除/改名且未被新版复用 → 返回**文件不存在（ENOENT）**；继续使用已打开的文件句柄不保证内容（取决于 OS/运行时，本 ADR 不承诺）；不保留旧版本目录。UI 在更新确认时提示上述差异并建议需要严格旧版本的会话在更新前完成或更新后重启。
- 信任状态随更新成功/拒绝/失败的结果见 D-047-10 表（一次确认，无二次 `plugin_trust`）。

### D-047-12 会话 MCP 快照（P0-05 / R2-P0-04）

- **生成时点**：会话创建时，在解析该会话 `runtime_id` 的有效 MCP 集合（standalone 启用且信任 + 插件启用且信任的子 MCP）后、调用 adapter `session.create` 前，写入 `session_mcp_snapshots`（与 session 创建同事务或失败回滚）。
- **内容**：`session_id`（PK/FK sessions）、`runtime_id`、`servers_json`（解析后的非敏感配置 + 凭据引用 + 来源资产 ID / asset hash / server hash / 创建时的 `trust_epoch`：standalone 用自身代次，插件子项用父插件代次）、`snapshot_hash`、`created_at`。不含明文凭据。
- **恢复**：adapter `session.create`、`session.load` / `session.resume` 一律使用该会话的快照配置，不使用当前 bindings；Grok/DSH 的 ACP `mcpServers` 从快照填入（不再传 `[]`）；Claude/Codex 使用快照生成的 per-session 配置。
- **当前信任/存在性是闸门（R2-P0-04）**：快照只决定「选哪些 server / 用哪份配置」，**不绕过当前信任与资产存在性**。恢复时逐条校验：

  | 校验项 | 失败原因码（`snapshot_stale`） | 处理 |
  |---|---|---|
  | 来源资产存在（standalone `mcp_servers` 行 / 插件父行存在） | `asset_removed` | 过滤该条目 |
  | 当前资产 hash == 快照记录的 asset hash（standalone `mcp_servers.hash`；插件用 `plugins.hash`） | `asset_changed` / `plugin_changed` | 过滤该条目 |
  | 当前 trust 有效（`trust_hash == hash` 且 `trusted_at` 非空；插件子项看父插件） | `trust_stale` | 过滤该条目 |
  | 当前 `trust_epoch` == 快照记录代次（插件子项看父插件 `trust_epoch`） | `trust_epoch_changed` | 过滤该条目 |
  | 快照引用的凭据引用均可解析 | `secret_missing` | 过滤该条目 |

  - 全部通过 → 按快照注入（凭据值按引用解析当前值；轮换同一引用的 secret 值不影响 trust）。
  - 任一失败 → 过滤该条目，**重写快照**（更新 `servers_json`/`snapshot_hash`），记录 `snapshot_stale` 事件（含原因与被移除条目），恢复后的会话 UI 显示提示；不启动/注入失败条目。
  - 新会话 B 始终使用当前绑定与当前信任；`changed`/untrusted 资产不会进入 B，直到重新信任；撤销后重新信任不会自动恢复绑定，B 仍需显式 `*_enable` 才获得该项。
  - **撤销后重新信任（R3-P0-01）**：A 创建 → 撤销 → 在恢复 A 之前重新信任相同内容（绑定保持禁用）：hash 与 trust 校验通过，但当前 `trust_epoch` 已递增、与快照代次不符 → 过滤，原因 `trust_epoch_changed`；若在撤销期间先恢复 A，则因 `trust_stale` 过滤。无论打开会话的时点如何，A 都不会重新注入；**普通禁用（未撤销）不改变 `trust_epoch`**，A 仍按快照注入。
  - 定义变更后旧会话 A 的该条目被过滤；重新信任后 B 使用新定义；A 需要新建会话才能获得新配置。
  - 凭据引用被删除：A 过滤该条目并提示；恢复引用后仍需新建会话（快照条目已重写）。
- **不可变性**：快照创建后正常情况不因绑定/信任变更而改写；仅在恢复时因上述过滤而重写（记录 `snapshot_stale`，新 `snapshot_hash`）。
- **变更影响**：
  - 绑定启用/禁用/修改：只影响**新会话**；既有快照不变（hub 显示「下次新建会话生效」）。
  - 撤销信任 / 内容更新：恢复旧会话按上表过滤；新会话被阻断直到重新信任；撤销后即使重新信任相同内容，旧快照也因 `trust_epoch_changed` 不再注入，新会话需显式启用。
  - 卸载资产：恢复会话时过滤引用该资产的条目（`asset_removed`），重写快照并记事件。
  - 插件更新：恢复会话时若插件父 hash 与快照记录不一致，过滤子项（`plugin_changed`）；standalone MCP 按自身 hash/trust 校验。
  - 旧会话（功能上线前创建、无快照）：首次恢复时按当时有效绑定生成一次快照（可能为空），在 `servers_json` 顶层记录 `legacy_baseline=true`，之后按上述规则处理。
- **QA 流程**：创建会话 A → 分别执行定义变更（未重新信任）/撤销信任/撤销后重新信任同内容（保持绑定禁用）/凭据引用删除/资产卸载 → 重启 → 恢复 A（用 A 快照，逐项过滤并提示，含 `trust_epoch_changed`）→ 新建 B（当前绑定/信任，撤销重信任后需显式启用才获得）；另测普通禁用保留 A 快照注入；核对实际注入条目与 `snapshot_stale` 事件。
- 命令面不新增用户命令；会话恢复/创建内部读取快照。

### D-047-13 共享目录链接所有权与 `skill_view_entries`（P1-02 / R2-P0-03 / R3-P0-02 / R4-P0-01 / R5-P1-01 / R6-P0-01）

- **持久化**：每条实际视图链接对应 `skill_view_entries` 一行（独立 Skill 与插件子 Skill 统一）；`id` 为唯一标识；记录 `skill_id`（可空 `ON DELETE SET NULL`）、`plugin_id`（可空 `ON DELETE SET NULL`）、`source`（standalone/plugin）、`runtime_id`、`view_path`、`link_target`（本次期望目标）、`verified_target`（上次核验的受管目标；尚未创建时为 NULL）、`link_identity`（已发布受管链接的文件系统身份）、`pending_identity`（新建/切换临时链接在发布前捕获的身份）、`temp_path`（保留临时路径 `<view_path>.aether-tmp-<id>`）、`link_managed`、`sync_status`。**旧临时路径**为 `old_temp_path = <view_path>.aether-old-<id>`（保留命名空间、可重复定位，不新增列）；切换时先保留旧 `link_identity` 以便按身份核验并清理该路径（R7-P1-01）。**`link_managed` 默认 1**：`pending` + `verified_target=NULL` + `link_identity=NULL` + `pending_identity=NULL` 表示仅创建计划、尚未创建链接；检测到用户内容/用户替换/交还用户后置 0；`pending_remove` 只清理（R5-P1-01 / R6-P0-01）。`skill_bindings` 不再保存链接字段。
- **唯一归属判据（R6-P0-01，首次创建、切换、删除共用）**：
  - **`owned(entry, final_path)` 当且仅当** `link_managed=1` 且最终路径的文件系统身份（type + 设备/卷 + inode/file ID）等于 `link_identity`（已核验受管）或 `pending_identity`（Aether 已发布但尚未回写核验）；**目标相同不等于归属**；
  - 身份不匹配、身份不可读取、或 `link_managed=0` → 视为用户内容/不可确认，**保留且永不删除**，置 `link_managed=0`/`conflict`（已为 0 则展示）；
  - 临时路径 `temp_path` 位于 Aether 保留命名空间；临时链接仅在身份 == `pending_identity`（或 `pending_identity` 为空、属于未完成创建的同条目保留临时路径）时可清理/发布，绝不触碰最终路径上的用户内容；
  - 文件身份在创建临时链接后捕获并在发布（rename）前持久化；无法捕获/核对身份的平台按 `extension_unsupported` 或冲突处理，不静默删除（R6-P0-01）。
- **首次创建流程（与 A→B 切换分开）**：
  1. 新条目：`pending`、`link_managed=1`、`verified_target/link_identity/pending_identity=NULL`、`temp_path` 已记录（仅计划）。
  2. 最终路径**不存在**：确保存在指向 `link_target` 的临时链接（若临时链接身份匹配 `pending_identity` 则复用；若 `pending_identity` 为空则重建/清理保留临时路径后新建）→ 捕获身份并持久化 `pending_identity` → **发布**（rename 临时→最终）→ 核对最终身份 == `pending_identity` → 写 `link_identity=pending_identity`、`verified_target=link_target`、清空 `pending_identity/temp_path`、`synced`。
  3. 最终路径**已存在**：仅当身份 == `link_identity` 或 `pending_identity` 时确认归属（前者按已核验受管；后者按已发布未回写→回写 `link_identity=pending_identity`、`verified_target=link_target`、`synced`）；否则（包括用户预建的同目标链接）**不认领**，保留用户内容并置 `link_managed=0`/`conflict`，清理仅限身份匹配的本条目临时链接。
  4. 重复恢复不重复创建：同一最终路径只保留一条受管链接；崩溃在「仅计划」「临时已建但身份未写」「身份已写未发布」「已发布未回写」各点均可按上述身份证据恢复。
- **A→B 切换流程（仅已核验受管链接；R7-P1-01）**：
  1. **前提与建临时链接**：`link_managed=1` 且最终路径身份 == `link_identity`（旧 A）、`verified_target=A`、`link_target=B`；创建指向 B 的新临时链接于 `temp_path`，捕获身份并**先持久化 `pending_identity=B`**（此时仍保持 `link_identity=A`）。
  2. **移动旧链接并发布 B**：将旧最终链接 A 移至 `old_temp_path`（核对身份 == 旧 `link_identity=A`）→ 将新临时链接 rename 到最终路径 → 核对最终身份 == `pending_identity=B`。
  3. **先清旧、后回写（关键顺序）**：B 已发布后**不得立即写 `link_identity=B`/`synced`**；保持 `sync_status='pending'`、`link_identity=A`、`pending_identity=B`、`verified_target=A`，按 `old_temp_path` 核验并清理旧链接 A：
     - `old_temp_path` 缺失或身份 == `link_identity=A` 且删除成功 → 再回写 `link_identity=pending_identity(B)`、`verified_target=link_target(B)`、`pending_identity=NULL`、`temp_path=NULL`、`synced`；
     - 旧临时链接删除失败（权限/IO）→ 保留上述 `pending` 状态与 `pending_identity=B`/`link_identity=A`，记录 `sync_error` 供重试，不标记 `synced`；
     - `old_temp_path` 存在且身份可读但 != A（用户替换） → **保留用户内容、不删除**；最终 B 已确认归属（最终身份 == `pending_identity=B`）→ 回写 B 身份并 `synced`，记录 `link_conflict` 事件与 `sync_error` 提示；`old_temp_path` 用户内容永不删除；
     - `old_temp_path` 身份暂不可读（权限/IO，非身份不匹配）→ 视为**可重试读取错误**：保留 `pending` 状态与两身份供重试，不按冲突处理。
  4. **恢复**：最终身份 == 旧 `link_identity=A` → 旧链接仍生效，按 `pending_identity` 继续/重建切换；最终身份 == `pending_identity=B` → 按第 3 步先清理/确认旧临时 A，再回写 B；最终身份既非 A 也非 B（含用户改指第三目标）→ 保留用户内容、`link_managed=0`/`conflict`，仅清理身份匹配的本条目临时/旧临时链接；首次创建永不进入旧链接分支。旧临时路径被用户替换时保留用户内容并记录冲突（见第 3 步：B 已确认归属则回写 B 并 `synced`）；旧身份暂不可读或删除失败保留 `pending` 与两份身份供重试。
- **同步状态优先的状态表（R4-P0-01 / R6-P0-01；D-047-11 启动恢复共用）**：先看 `sync_status`，再用身份判据确认归属；**只有 `pending` 允许创建/切换；`pending_remove` 只清理，永不重建**。

  | `sync_status` | 条件（身份优先） | 动作 | 结果 |
  |---|---|---|---|
  | `pending` | 最终身份 == `link_identity`（旧受管）且目标/期望不同 | 按 A→B 切换流程；成功后 `link_identity=新`、`verified_target=link_target`、`synced` | 新版本生效 |
  | `pending` | 最终身份 == `pending_identity`（B 已发布） | 首次创建：直接回写 `link_identity=B`、`verified_target=link_target`、`synced`；A→B 切换：严格按 A→B 切换流程第 3 步收尾（保持 `pending` + `link_identity=A`/`pending_identity=B`）：旧路径缺失或身份 == A 且删除成功 → 回写 B 并 `synced`；身份可读且确认被用户替换 → 保留用户内容、记 `link_conflict`/`sync_error`，最终 B 已确认归属时回写 B 并 `synced`（仅清理受管 B）；身份暂不可读（权限/IO）或删除失败 → 保留 `pending` 与两份身份供重试 | 确认/切换收尾；替换不判失败，读取错误不误报冲突 |
  | `pending` | 最终路径不存在、`link_managed=1` | 按首次创建流程（或切换恢复，视 `link_identity`/`pending_identity` 是否存在）；创建唯一链接 | 首次创建 / 切换恢复；重复恢复只一条 |
  | `pending` | 最终身份非 `link_identity`/`pending_identity`（含用户同目标链接），或 `link_managed=0` | 不认领、不删除；置 `link_managed=0`、`conflict`；仅清理身份匹配的保留临时链接 | 冲突，保留用户内容 |
  | `pending_remove` | 最终身份 == `link_identity` 或 `pending_identity` | 删除该受管链接 → 删除条目 | 清理完成 |
  | `pending_remove` | 最终路径不存在 | 删除条目（并清理身份匹配的保留临时链接） | 清理完成；**绝不重建** |
  | `pending_remove` | 最终身份不匹配/不可读（含用户替换、同目标用户链接） | 保留用户内容，`link_managed=0`/`conflict`，保留冲突记录；仅清理身份匹配的保留临时链接 | 用户内容保留 |
  | `pending_remove` | 删除/验证失败（权限/错误） | 保留 `pending_remove` + `sync_error` | 重试，不静默成功 |
  | `synced` / `conflict` / `error` / `unsupported` | — | 不主动创建新链接；仅在操作触发同步/清理时按身份判据处理（`conflict` 保留展示） | 保持现状 |

- **禁用 / 卸载 / 插件更新**：
  - 先按 `skill_view_entries` 将待移除条目标 `pending_remove`（保留 `view_path` / `link_target` / `verified_target` / `link_identity` / `pending_identity` / `temp_path` / `plugin_id`）；
  - 清理严格按上表 `pending_remove` 行 + 身份判据：仅删除身份匹配 `link_identity` 或 `pending_identity` 的最终链接；身份不匹配/不可读（含同目标用户链接）→ 保留用户内容、`link_managed=0`/`conflict`，**不删除**；路径已不存在 → 删除条目并清理身份匹配的临时链接，**不得重建**；未完成切换的清理：`old_temp_path` 仅在身份 == `link_identity`（旧 A）时删除、`temp_path` 仅在身份 == `pending_identity`（新 B）时删除，替换/用户内容保留并记录冲突，读取错误保留重试；权限/错误 → 保留 `pending_remove` + error 重试；
  - 受管链接删除完成后删除条目；若资产已删除，`skill_id`/`plugin_id` 可为 NULL，仍凭身份字段与路径完成清理；
  - 用户内容/冲突条目在卸载后保留为 `conflict` 记录（`link_managed=0`）供 UI 显示与手动处理，不删除用户内容；
  - 同一插件含多个 Skill、用户替换其中一条时：仅其余身份匹配的受管链接被清理，被替换条目保留用户内容并标冲突；
  - Codex/DSH/Grok 专用视图目录同样只清理身份匹配的受管条目；发现未知内容 → conflict，不删除。
- **恢复场景（R3-P0-02 / R4-P0-01 / R5-P1-01 / R6-P0-01）**：
  - 首次创建四情形（独立 Skill 与插件子 Skill 均适用）：① 仅写计划、路径为空 → 创建唯一受管链接，后续可清理；② 用户首次创建前放置**指向同一目标**的链接 → 身份不匹配，保留用户链接并标 `conflict`，后续禁用/卸载也保留；③ Aether 已创建链接并持久化 `pending_identity`、尚未回写核验 → 按身份确认归属、回写 `link_identity`/`verified_target`，重复恢复不重复创建；④ 尚未核验首次创建结果就撤销或卸载 → 只清理身份匹配 `pending_identity`/`link_identity` 的链接，用户链接保留。
  - 切换场景（R7-P1-01 / R8-P2-01，按 A→B 切换流程第 3 步，逐项连续恢复两次后再卸载）：① A 已移至 `old_temp_path`、B 尚未发布 → 可定位并核验两条临时链接，完成切换；② B 已发布、A 尚未清理 → 保持 `pending` + `link_identity=A`/`pending_identity=B`，先核验并清理 A，再按第 3 步各结果收尾；③ A 已删除、B 身份尚未回写（旧路径缺失、最终为 B）→ 确认旧路径缺失且最终身份为 B 后完成回写，重复恢复不再创建链接，最终只有 B；④ `old_temp_path` 身份可读且确认被用户替换（!= A）→ 保留用户内容，记录 `link_conflict`/`sync_error`；B 已确认归属时回写 B 并 `synced`，卸载仅清理受管 B；⑤ 旧身份暂不可读（权限/IO）或删除失败 → 保留 `pending` 与 `link_identity=A`/`pending_identity=B` 供重试，不按冲突处理、不丢失核验依据；用户改指第三目标 → 保留用户链接、`link_managed=0`/`conflict`；卸载后冲突条目保留供查看，只清理身份匹配的链接。
  - `pending_remove` 中断：标记后删除链接前退出 → 恢复只删身份匹配链接与条目；删除链接后删条目前退出（路径缺失）→ 删除条目、不重建；连续恢复两次一致；用户替换链接保留并冲突；撤销后绑定保持禁用。
  - 启动/恢复统一使用上表（配合 D-047-11 启动恢复）；孤儿条目（资产已删）按身份判据清理受管链接后删除，不删除用户内容。
- **Windows**：junction/symlink 使用绝对本地路径；文件身份需可跨重启核对（type + 卷/设备 + file ID）；跨卷/UNC/身份不可捕获或权限不足按冲突或 `extension_unsupported` 处理，不静默降级为拷贝（D-047-14）。

### D-047-14 兼容性与不支持行为（P1-05）

- 兼容矩阵见附录 A：按 runtime 列出 CLI 基线/验证状态、Skill 投递、MCP 传输、审批/放行 flags、Windows、SSH/远程工作区、不支持时的界面行为。
- 当前验证基线（2026-12-15）：Claude Code `2.1.304`、Codex CLI `0.174.0` 在本机存在；DSH / Grok Build 本机未安装，相关组合标「待实现批次验证」。
- **未验证或已验证不支持的 runtime / transport / 平台组合**：默认禁用 UI 入口（标灰 + 原因 tooltip），命令返回 `extension_unsupported`；不静默拷贝、不降级、不尝试执行；实现批次补测并更新矩阵后才启用。
- SSH/远程工作区（ADR-045）：V1 不保证本地 canonical Skill 视图与本地 stdio MCP 在远端可见；默认标 unsupported；远端同步/物化为后续 ADR。
- Windows：junction 本地路径、无需管理员；跨卷/UNC/用户替换链接按 D-047-13 处理；未实测组合默认禁用。
- CLI 版本在实现批次 pin 并写入 QA 证据；升级破坏矩阵时按 unsupported 处理并更新 ADR。

---

## 4. 后果

### 4.1 正面

- 架构最小：不新增 MCP 网关、脚本 runner、审批状态机或代码插件运行时；保留统一管理 + 原生注入方向。
- 三类资产都有信任记录与状态；MCP 首次测试不会绕过信任；撤销信任与禁用不依赖信任，可随时止损。
- 更新事务把父插件、子资产、视图条目、工具缓存与信任纳入同一提交点；崩溃后可对账。
- 会话 MCP 快照不再绕过当前信任；定义变更/撤销信任/凭据缺失/卸载的影响明确。
- 受限权限档位（旧会话或 API 显式新建）行为一致，新会话缺省值独立。
- `skill_view_entries` 为每条链接提供所有权与冲突记录，卸载不会误删用户内容。

### 4.2 负面 / 风险

- **新会话（省略档位）运行时不设防**：默认 `danger_full_access`；安装/更新/测试信任是唯一闸门。
- 受限档位会话与 unattended 行为不同；UI 需清晰提示，避免误解。
- 无历史 rollback、无更新 diff；事务恢复只保证一致性，不能恢复旧版本；恶意更新只能靠信任弹窗与文件清单发现。
- 更新后运行中会话按路径重新打开 Skill 资源：同路径存在读到新版本；删除/改名且未复用返回 ENOENT；已打开文件句柄不保证（不保留旧目录）；需要重启会话。
- 信任/测试/更新/条目引入更多状态与 IPC，命令面与 UI 复杂度上升。
- Git 跟 branch：上游可 force-push；commit hash 只记录，不阻止更新。
- 远程 catalog 无签名（二期）。
- 未验证 runtime/transport/平台默认禁用（DSH/Grok/SSH 在验证前不可用），功能覆盖受影响。
- 与现有安全方向（第三方 adapter 拒绝、P3 沙箱、D9 边界）相反，需要安全负责人签字。
- 隐藏 permission UI 但受限档位会话仍依赖既有 gate，认知与测试成本上升。

---

## 5. 备选方案

1. **Aether MCP 网关 + 脚本 runner + auto-review**：可实现统一审批/审计，但需要新 MCP server/client、runner、审批队列、风险模型；本次范围与安全成本过高。已否决。
2. **ekko-studio 代码插件平台**：需要插件运行时、API 版本、UI 插槽、沙箱、开发工具；等于第二个产品。已否决。
3. **Aether 运行时逐次审批 / auto-review**：与 manager/hub 定位冲突；Claude/Codex 需 bridge。已否决。
4. **旧会话自动迁移到 `danger_full_access`**：会造成保存为 `read_only` 的会话 API 仍返回只读但实际可写，违背既有回归测试与用户预期；已否决（D-047-5）。
5. **API 显式受限会话不显示审批面板**：会让新建受限会话的待审批请求无人处理；已否决（R2-P0-01，按实际档位显示）。
6. **插件更新后二次 `plugin_trust`**：与 `plugin_update_commit` 的确认重复且状态易分叉；已否决（R2-P1-03，一次确认）。
7. **更新时保留旧版本目录给运行中会话**：等同隐式多版本/回滚；本 ADR 明确失败语义并提示重启会话（R2-P1-05）。
8. **单版本 + 历史版本回滚**：回滚仍是非目标；只保留事务恢复临时副本。
9. **只支持 Claude/Codex**：放弃 DSH/Grok；与产品目标不符；未验证组合先禁用，不放弃。

---

## 6. 迁移与兼容

- 修订 UI-UX C5/C10/§0.1a（C5 收窄为「无第三方运行时适配器管理 UI」；C10 新增扩展中心命令组；§0.1a 纳入受限档位/信任/更新/快照/条目规则）；ADR-015 决策 1 对 runtime adapter 继续有效，本 ADR 仅新增扩展包面；ADR-014 的权限 selector/RulesPage 隐藏，但**任何** `read_only` / `workspace_write` 会话（旧会话或 API 显式新建）的既有语义与 gate 保留（D-047-5）。
- `session_create` 省略 `permission_mode` 的默认值改为 `danger_full_access`；显式 `read_only` / `workspace_write` 仍接受并走受限档位语义与审批（DSH/Grok 待审批显示 `PermissionPanel`）；旧会话不改写、不自动迁移；`NULL`/非法回退 `workspace_write`。
- `permissions` / `permission_rules` 保留表与 API；`PermissionPanel` 仅受限档位 DSH/Grok 待审批时保留；`danger_full_access` 不显示。
- 命令面追加新命令（D-047-8/附录 C）；更新 `COMMANDS`、manifest group/counts、错误码、Specta、daemon 路由、协议生成与冻结测试。
- 迁移 `0017_extension_hub.sql` 注册到 `EMBEDDED_MIGRATIONS`；`summary`/schema 测试按需更新；`adapter_plugins` 保持未用；新增 `skill_view_entries`（含 `verified_target`）、`trust_epoch` 列、`plugin_update_journal`（含 children hash；commit/discard 用 CAS + per-plugin 串行）、`session_mcp_snapshots`（条目含代次）、store 层校验与触发器；新增错误码 `update_in_progress` 等。
- 现有会话不需要权限数据迁移；会话 MCP 快照按 D-047-12 对旧会话首次恢复时惰性生成；Skill 链接条目在首次同步时建立。
- 远程 / SSH 工作区：默认 unsupported（附录 A）；后续 ADR 处理远端同步。
- 回退路径：ADR-047 未批准时，C5/C10 原口径仍有效；已写草案可整体回退。

---

## 7. 验收

- 三条 vertical slice（D-047-9）端到端 UI + IPC + 真实 adapter 验证；覆盖信任拒绝、内容变更、撤销信任、更新拒绝/提交失败/子资产增删改/重启恢复、会话快照 A/B 与四类失效、插件多 Skill 链接替换/卸载、跨 runtime 隔离、受限档位新建/恢复与面板、运行中延迟读取、凭据脱敏、不支持组合。
- 负例与结构化错误码覆盖；直接写子资产 binding 被 store/触发器拒绝；QA 矩阵按附录 A 的已验证组合执行，未验证组合验证「默认禁用」。
- `pnpm --filter @aether/protocol check`、`pnpm verify:error-codes`、`pnpm verify:api-schema`。
- Rust 测试按仓库约束串行：`cargo test -j 1 ... -- --test-threads=1`；包含 `m6_01_permission_modes` 旧档回归、API 显式受限会话、新会话默认值测试。
- `git diff --check`。
- 安全评审：确认「新会话默认完全放行 + 受限档位保留 + 安装/更新/测试信任唯一闸门」被产品/安全负责人接受。

---

## 8. 开放问题

| # | 问题 | 责任人 | 关闭条件 | 证据位置 |
|---|---|---|---|---|
| 1 | 远程 catalog 签名 / 审核 / 默认 URL 与离线策略 | 产品 / 架构 | 公开 catalog 前定 | 后续 catalog ADR / 配置文档 |
| 2 | rollback / 更新 diff / 多版本目录是否二期 | 产品 / 架构 | 二期立项前定 | 后续 ADR |
| 3 | per-bot binding 与 `@` bot 入口 | bot mode owner | bot mode V2 前定 | bot mode ADR |
| 4 | 代码插件 API 是否独立立项 | 架构 | 二期评估前定 | 独立 ADR |
| 5 | MCP 工具级 allowlist / annotations 风险分级 | 架构 / 安全 | 二期评估前定 | ADR-047 增补 |
| 6 | `RulesPage` 代码/API 永久保留还是删除 | 架构 | 实现批次前定 | 迁移任务 / 后续 ADR |
| 7 | unattended 审计粒度与 runtime 日志聚合 | 安全 / 后端 | 发布前定 | QA / 审计证据 |
| 8 | UI `data-testid` / i18n 最终清单 | UI-UX / QA | 实现批次前定 | UI-UX 版本 / 测试清单 |

（版本/平台兼容性不再是设计开放问题：按 D-047-14 / 附录 A 的矩阵与「未验证默认禁用」规则执行。**实现批次验证项（非设计开放问题）**：DSH/Grok、SSH、Windows 跨卷/替换链接的实测与 CLI 版本 pin；对应组合验证通过前默认禁用，证据归档 QA 报告 / 附录 A。）

---

## 附录 A：runtime 配置与兼容矩阵

**验证基线（2026-12-15）**：Claude Code `2.1.304`、Codex CLI `0.174.0` 已在本机安装（`claude --version` / `codex --version` 确认）；DSH / Grok Build 本机未安装，未做真实运行验证。Skill/MCP 的路径与参数来自仓库 adapter 代码与官方文档/本地 CLI help；标「待验证」的组合在实现批次补测前默认禁用。

| Runtime | CLI 基线 / 验证 | Skill 投递 | MCP 传输/注入 | 新会话省略档位（`danger_full_access`）放行 | 受限档位（`read_only` / `workspace_write`） | Windows | SSH / 远程 | 不支持 / 未验证时 UI |
|---|---|---|---|---|---|---|---|---|
| Claude | 2.1.304（本机，已确认）；实现批次 pin | `~/.claude/skills` per-skill junction/symlink；无 skills-only 根参数 | `--mcp-config` 文件；stdio + streamable HTTP（实现批次实测） | `--dangerously-skip-permissions` | 既有 mode 映射（plan / acceptEdits），无新增 bridge | junction 本地路径；跨卷/替换按 D-047-13 | 本地视图不可见 → unsupported | 按钮禁用 + 原因；`extension_unsupported` |
| Codex | 0.174.0（本机，已确认）；实现批次 pin | per-session `$CODEX_HOME/skills` 视图；`.agents/skills` 为 legacy 兼容路径 | per-session `CODEX_HOME/config.toml` `[mcp_servers.*]`；stdio + HTTP（实测待补） | `--dangerously-bypass-approvals-and-sandbox` | 既有 mode 映射（read-only / workspace-write），无新增 bridge | 同上 | 同上 | 同上 |
| DSH | 本机未安装；待实现批次验证/ pin | `customSkillDirs` 指向视图 | ACP `mcpServers`；stdio + streamable HTTP（待验证） | `approval: never` + danger-full-access；意外 ACP auto-allow | 既有映射 + 既有 Aether gate；待审批显示 `PermissionPanel`（新建/旧会话一致） | 待实测 | 待实测；默认 unsupported | 未验证前默认禁用/标灰 |
| Grok Build | 本机未安装；待实现批次验证/ pin | `[skills] paths` 指向视图（用户级） | ACP `mcpServers`；stdio + HTTP（待验证） | native always-approve；意外 ACP auto-allow；修 allow→deny bug | 既有映射 + 既有 Aether gate；待审批显示 `PermissionPanel`（新建/旧会话一致） | 待实测 | 待实测；默认 unsupported | 未验证前默认禁用/标灰 |

**通用规则**：

- 未在实现批次验证的 runtime / transport / 平台组合：UI 入口禁用并显示原因；命令返回 `extension_unsupported`；不静默降级为拷贝或其它传输。
- Windows：junction 不需要管理员，目标为本地绝对路径；跨卷、UNC、权限不足、用户替换链接按冲突/不支持处理（D-047-13）。
- SSH/远程工作区：V1 不支持本地 canonical Skill 视图与本地 stdio MCP 的远端可见性；后续 ADR 处理远端同步；当前 UI 标 unsupported。
- 权限档位：行为由会话实际 `permission_mode` 决定；受限档位（旧会话或 API 显式新建）与 `danger_full_access` 的差异见 D-047-5。

---

## 附录 B：数据模型（约束 / 索引 / 外键 / CHECK）

> 迁移：`0017_extension_hub.sql`（当前注册表最高 `0016`；`0017` 未预留）。SQLite 规则沿仓库约定：无 `PRAGMA`、无显式事务、不写 `schema_migrations`、TEXT 主键用 ULID、时间戳为 INTEGER 毫秒、JSON 存 TEXT。以下为语义 DDL，最终以迁移文件与测试为准。

```sql
CREATE TABLE plugins (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  version       TEXT NOT NULL,
  source        TEXT NOT NULL CHECK (source IN ('local','zip','git','catalog')),
  source_ref    TEXT,                         -- branch/ref（如 git）
  commit_hash   TEXT,                         -- 安装/更新时记录
  manifest_json TEXT NOT NULL,
  hash          TEXT NOT NULL,                -- 规范化包树 hash
  install_path  TEXT NOT NULL,
  trusted_at    INTEGER,
  trust_hash    TEXT,                         -- 信任通过的 hash；NULL=untrusted
  trust_epoch   INTEGER NOT NULL DEFAULT 0,   -- 每次 trust/untrust/update commit 递增（R3-P0-01）
  status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','error')),
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  UNIQUE (name)
);
CREATE INDEX idx_plugins_source ON plugins(source);

CREATE TABLE skills (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  source        TEXT NOT NULL CHECK (source IN ('standalone','plugin')),
  plugin_id     TEXT REFERENCES plugins(id) ON DELETE CASCADE,
  path          TEXT NOT NULL,                -- standalone: canonical 目录；plugin: 包内目录
  hash          TEXT NOT NULL,
  metadata_json TEXT,
  trusted_at    INTEGER,
  trust_hash    TEXT,                         -- 仅 standalone 使用；plugin 子项继承父插件
  trust_epoch   INTEGER NOT NULL DEFAULT 0,   -- standalone 使用；plugin 子项看父插件
  status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','error')),
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  CHECK ((source = 'standalone' AND plugin_id IS NULL) OR (source = 'plugin' AND plugin_id IS NOT NULL))
);
CREATE UNIQUE INDEX uq_skills_standalone_name ON skills(name) WHERE plugin_id IS NULL;
CREATE UNIQUE INDEX uq_skills_plugin_name ON skills(plugin_id, name) WHERE plugin_id IS NOT NULL;

CREATE TABLE mcp_servers (
  id               TEXT PRIMARY KEY,
  name             TEXT NOT NULL,
  source           TEXT NOT NULL CHECK (source IN ('standalone','plugin')),
  plugin_id        TEXT REFERENCES plugins(id) ON DELETE CASCADE,
  transport        TEXT NOT NULL CHECK (transport IN ('stdio','streamable_http')),
  config_json      TEXT NOT NULL,             -- 非敏感字段：command/args/env(non-secret)/url/header names+non-secret values
  secret_refs_json TEXT NOT NULL DEFAULT '{}',-- env/header/url secret -> 凭据引用 ID（keychain/credential broker）
  hash             TEXT NOT NULL,             -- 规范化定义 hash（含非敏感 header 值/secret refs ID，不含 secret 值）
  trusted_at       INTEGER,
  trust_hash       TEXT,
  trust_epoch      INTEGER NOT NULL DEFAULT 0, -- standalone 使用；plugin 子项看父插件
  status           TEXT NOT NULL DEFAULT 'configured' CHECK (status IN ('configured','error')),
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL,
  CHECK ((source = 'standalone' AND plugin_id IS NULL) OR (source = 'plugin' AND plugin_id IS NOT NULL))
);
CREATE UNIQUE INDEX uq_mcp_standalone_name ON mcp_servers(name) WHERE plugin_id IS NULL;
CREATE UNIQUE INDEX uq_mcp_plugin_name ON mcp_servers(plugin_id, name) WHERE plugin_id IS NOT NULL;

CREATE TABLE plugin_bindings (
  plugin_id   TEXT NOT NULL REFERENCES plugins(id) ON DELETE CASCADE,
  runtime_id  TEXT NOT NULL,
  enabled     INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0,1)),
  sync_status TEXT NOT NULL DEFAULT 'pending' CHECK (sync_status IN ('pending','synced','error','unsupported','conflict')),
  sync_error  TEXT,
  updated_at  INTEGER NOT NULL,
  PRIMARY KEY (plugin_id, runtime_id)
);
CREATE INDEX idx_plugin_bindings_runtime ON plugin_bindings(runtime_id);

-- 仅 standalone Skill 的用户开关；插件内 Skill 由 plugin_bindings 派生，不写本表
CREATE TABLE skill_bindings (
  skill_id     TEXT NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
  runtime_id   TEXT NOT NULL,
  enabled      INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0,1)),
  sync_status  TEXT NOT NULL DEFAULT 'pending' CHECK (sync_status IN ('pending','synced','error','unsupported','conflict')),
  sync_error   TEXT,
  updated_at   INTEGER NOT NULL,
  PRIMARY KEY (skill_id, runtime_id)
);
CREATE INDEX idx_skill_bindings_runtime ON skill_bindings(runtime_id);
CREATE INDEX idx_skills_plugin ON skills(plugin_id);

-- 仅 standalone MCP 的用户开关；插件内 MCP 由 plugin_bindings 派生，不写本表
CREATE TABLE mcp_bindings (
  server_id   TEXT NOT NULL REFERENCES mcp_servers(id) ON DELETE CASCADE,
  runtime_id  TEXT NOT NULL,
  enabled     INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0,1)),
  sync_status TEXT NOT NULL DEFAULT 'pending' CHECK (sync_status IN ('pending','synced','error','unsupported','conflict')),
  config_path TEXT,                           -- 原生配置文件路径；ACP 按会话注入时为 NULL
  sync_error  TEXT,
  updated_at  INTEGER NOT NULL,
  PRIMARY KEY (server_id, runtime_id)
);
CREATE INDEX idx_mcp_bindings_runtime ON mcp_bindings(runtime_id);
CREATE INDEX idx_mcp_servers_plugin ON mcp_servers(plugin_id);

-- 每条实际 Skill 视图链接的唯一所有权记录（standalone + plugin 子 Skill）
CREATE TABLE skill_view_entries (
  id           TEXT PRIMARY KEY,              -- ULID；每条链接的唯一标识
  skill_id     TEXT REFERENCES skills(id) ON DELETE SET NULL,
  plugin_id    TEXT REFERENCES plugins(id) ON DELETE SET NULL,
  source       TEXT NOT NULL CHECK (source IN ('standalone','plugin')),
  runtime_id   TEXT NOT NULL,
  view_path    TEXT NOT NULL,
  link_target  TEXT NOT NULL,                 -- 本次期望目标（新版本）
  verified_target TEXT,                       -- 上次核验的受管目标（旧版本；尚未创建时为 NULL）
  link_identity TEXT,                         -- 已发布受管链接的文件系统身份（type+卷/设备+file ID；R6-P0-01）
  pending_identity TEXT,                      -- 发布前临时链接身份；发布前必须先持久化
  temp_path    TEXT,                          -- 保留临时路径 <view_path>.aether-tmp-<id>
  link_managed INTEGER NOT NULL DEFAULT 1 CHECK (link_managed IN (0,1)), -- 默认 1=计划管理；0=用户内容/冲突（R5-P1-01）
  sync_status  TEXT NOT NULL DEFAULT 'pending' CHECK (sync_status IN ('pending','synced','pending_remove','error','conflict','unsupported')),
  sync_error   TEXT,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  UNIQUE (runtime_id, view_path),
  CHECK ((source = 'standalone' AND plugin_id IS NULL) OR (source = 'plugin'))
);
CREATE INDEX idx_skill_view_entries_skill ON skill_view_entries(skill_id, runtime_id);
CREATE INDEX idx_skill_view_entries_plugin ON skill_view_entries(plugin_id, runtime_id);
CREATE INDEX idx_skill_view_entries_status ON skill_view_entries(sync_status);

CREATE TABLE mcp_tool_cache (
  server_id       TEXT NOT NULL REFERENCES mcp_servers(id) ON DELETE CASCADE,
  tool_name       TEXT NOT NULL,
  description     TEXT,
  annotations_json TEXT,
  fetched_at      INTEGER NOT NULL,
  PRIMARY KEY (server_id, tool_name)
);

CREATE TABLE plugin_update_journal (
  plugin_id          TEXT PRIMARY KEY REFERENCES plugins(id) ON DELETE CASCADE,
  candidate_id       TEXT NOT NULL,              -- 每次 prepare 生成的唯一候选标识（R4-P1-01）
  old_hash           TEXT,
  new_hash           TEXT NOT NULL,
  old_children_hash  TEXT,
  new_children_hash  TEXT NOT NULL,
  old_path           TEXT,
  new_path           TEXT NOT NULL,
  stage              TEXT NOT NULL CHECK (stage IN ('staged','discarding','switching','committed')), -- discarding 不可提交（R5-P0-01）
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL
);
CREATE UNIQUE INDEX uq_plugin_update_journal_candidate ON plugin_update_journal(candidate_id);

CREATE TABLE session_mcp_snapshots (
  session_id    TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  runtime_id    TEXT NOT NULL,
  servers_json  TEXT NOT NULL,                -- 解析后的非敏感配置 + 凭据引用 + 来源/资产 hash；可含 legacy_baseline
  snapshot_hash TEXT NOT NULL,
  created_at    INTEGER NOT NULL
);
CREATE INDEX idx_session_mcp_snapshots_runtime ON session_mcp_snapshots(runtime_id);

-- R2-P1-04：子资产禁止写入 standalone binding（数据库层防御；store 层同时校验）
CREATE TRIGGER trg_skill_bindings_standalone_ins
BEFORE INSERT ON skill_bindings
FOR EACH ROW
WHEN (SELECT source FROM skills WHERE id = NEW.skill_id) IS NOT 'standalone'
BEGIN
  SELECT RAISE(ABORT, 'skill_bindings_standalone_only');
END;
CREATE TRIGGER trg_skill_bindings_standalone_upd
BEFORE UPDATE OF skill_id ON skill_bindings
FOR EACH ROW
WHEN (SELECT source FROM skills WHERE id = NEW.skill_id) IS NOT 'standalone'
BEGIN
  SELECT RAISE(ABORT, 'skill_bindings_standalone_only');
END;
CREATE TRIGGER trg_mcp_bindings_standalone_ins
BEFORE INSERT ON mcp_bindings
FOR EACH ROW
WHEN (SELECT source FROM mcp_servers WHERE id = NEW.server_id) IS NOT 'standalone'
BEGIN
  SELECT RAISE(ABORT, 'mcp_bindings_standalone_only');
END;
CREATE TRIGGER trg_mcp_bindings_standalone_upd
BEFORE UPDATE OF server_id ON mcp_bindings
FOR EACH ROW
WHEN (SELECT source FROM mcp_servers WHERE id = NEW.server_id) IS NOT 'standalone'
BEGIN
  SELECT RAISE(ABORT, 'mcp_bindings_standalone_only');
END;
```

**约束与强制说明**：

- 信任状态由 `trust_hash` 与 `hash` 派生（D-047-10），不设独立枚举列；`trusted_at` 仅记录首次/最近确认时间；`trust_epoch` 在 `*_trust` / `*_untrust` / `plugin_update_commit` 时递增（D-047-10 / R3-P0-01）；插件子项使用父插件代次。
- `plugin_update_journal` 每插件最多一行；`staged`/`discarding`/`switching`/`committed` 与 D-047-11 恢复表对应；`old/new_children_hash` 用于子资产一致性核对（R2-P0-02）；`candidate_id` 唯一索引，`commit` / `discard` 必须核对 `candidate_id` + `plugin_id` + 阶段 + `new_hash`；同插件操作串行化（R3-P1-02 / R4-P1-01，D-047-11）；`discard` 必须先 CAS 到 `discarding` 再清理 staging、确认目录不可用后按 `candidate_id` 删 journal；`discarding` 不可提交（R4-P1-02 / R5-P0-01）。
- `skill_view_entries.link_managed` 默认 1（计划管理，`verified_target` 为 NULL 表示尚未创建）；`pending` + `link_managed=1` + 路径缺失允许首次创建；检测到用户内容/替换后置 0；`pending_remove` 只清理不重建（R5-P1-01 / R4-P0-01）。
- `skill_bindings` / `mcp_bindings` 仅由 standalone 资产写入；插件子资产由 `plugin_bindings` 派生；**store 层在写入前校验资产 `source='standalone'`，SQLite 触发器作为第二道防线**；直接对子资产写入 binding 被拒绝（R2-P1-04）。
- `skill_view_entries` 统一记录独立 Skill 与插件子 Skill 的每条实际链接；`skill_id`/`plugin_id` 删除后置 NULL，条目保留至清理完成（R2-P0-03）；`link_target` 为期望目标、`verified_target` 为上次核验受管目标、`link_identity`/`pending_identity`/`temp_path` 为链接身份与发布证据；更新/恢复按 D-047-13 身份判据处理（R3-P0-02 / R6-P0-01）——**仅目标相同不构成归属，最终路径身份必须等于 `link_identity` 或 `pending_identity` 才可删除/认领**。
- `session_mcp_snapshots.servers_json` 每个条目记录创建时的资产 hash 与 `trust_epoch`（插件子项记父插件代次）；恢复校验见 D-047-12（R3-P0-01）。
- 链接身份捕获：创建临时链接后立即读取文件系统身份并在发布前写入 `pending_identity`；发布后 `link_identity` 与最终路径身份核对。无法捕获/核对身份的平台按冲突或 `extension_unsupported` 处理，不静默删除（R6-P0-01）。
- 旧临时路径 `old_temp_path = <view_path>.aether-old-<id>` 为保留命名空间派生路径（不新增列）；A→B 切换发布 B 后保持 `pending`、`link_identity=A`、`pending_identity=B`，严格按 **D-047-13 A→B 切换流程第 3 步**收尾：① 旧路径缺失或身份 == A 且删除成功 → 回写 `link_identity=B` 并 `synced`；② 旧路径身份可读且确认被用户替换（!= A）→ 保留用户内容，记录 `link_conflict` 与 `sync_error`，在最终 B 身份已确认时回写 B 并 `synced`（卸载仅清理受管 B）；③ 旧身份暂不可读（权限/IO）或删除失败 → 保留 `pending` 与 `link_identity=A`/`pending_identity=B` 供重试。第 ② 项不得按“未清理成功”判为失败，第 ③ 项不得误报为已确认冲突（R7-P1-01 / R8-P2-01）。
- `plugin_bindings` 无路径字段；`skill_view_entries.view_path` 与 `mcp_bindings.config_path` 定义见 D-047-8；ACP 注入时 `config_path IS NULL`。
- `mcp_servers.hash` 覆盖非敏感 header 值等，规则见 D-047-10（R2-P1-01）。
- `sessions.permission_mode` 不改写；新会话默认值在应用层变更（D-047-5）；`permissions` / `permission_rules` 保持原 schema。

---

## 附录 C：命令面与错误码

| 命令 | 作用 | 前置条件 / 说明 |
|---|---|---|
| `extensions_snapshot` | hub 聚合读（脱敏） | 返回 plugins/skills/mcp_servers/bindings/`skill_view_entries`/trust 状态/更新/冲突；不返回明文凭据 |
| `plugin_install` | 安装本地/ZIP/Git/catalog 插件 | 校验 manifest/布局；结果 untrusted+disabled；不执行代码 |
| `plugin_trust` | 记录首次插件信任 | 展示内容；覆盖全部子 Skill/MCP；写 `trusted_at`/`trust_hash` 并递增 `trust_epoch`；更新流程不走本命令（`plugin_update_commit` 一次确认） |
| `plugin_untrust` | 撤销插件信任 | 不需要 trust；清信任并递增 `trust_epoch`、禁用全部 plugin bindings、标/清理受管链接、失效工具缓存；不杀运行中 run；需确认 |
| `plugin_enable` / `plugin_disable` | per-runtime 插件绑定 | enable 需 trusted；**disable 不需要 trust**（changed/untrusted 仍可禁用并清理）；子资产随父状态 |
| `plugin_update_prepare` | 暂存候选并校验 | 同插件串行；已有任意 journal 行（含 `discarding`）→ `update_in_progress`；生成唯一 `candidate_id` 写入 journal 并返回 `candidate_id` + 候选 hash/version/commit/文件清单与子资产 diff；不动活动版本/信任 |
| `plugin_update_commit` | 确认更新并一次完成信任与切换 | 需 `expected_candidate_id` + expected candidate hash；仅接受 `stage='staged'` 并经 journal CAS `staged→switching`（核对 `candidate_id` + `plugin_id` + 阶段 + `new_hash`）；`discarding` → `update_conflict`，`switching`/`committed` → `update_in_progress`；**切换目录前复算 staging 包树 hash == `new_hash`**，不符 `update_conflict` 不移动 active；**一次确认即对候选授权信任并递增 `trust_epoch`**；无二次 `plugin_trust`；失败按 D-047-11 回滚/恢复 |
| `plugin_update_discard` | 放弃候选 | 不需要 trust；核对 `expected_candidate_id` + `plugin_id` + expected hash；`staged` 先 CAS `staged→discarding` 取得放弃权；`discarding` 同候选允许重试继续清理；清理 staging（缺失视为完成；失败保留 `discarding` journal 可重试）→ 目录确认不可用后按 `candidate_id` 删除 journal；不匹配返回 `update_conflict`，`switching`/`committed` 返回 `update_in_progress`；**不得清除 `switching`/`committed`/`discarding` journal（除清理完成后删 discarding）**；启动恢复对 `staged` 使用同一流程（先 CAS 到 `discarding` 再删文件） |
| `plugin_remove` | 卸载 | 不需要 trust；同插件串行；`switching`/`committed` 期间返回 `update_in_progress`；`staged`/`discarding` 需先完成丢弃或返回 `update_in_progress`；清理 bindings/受管视图条目/原生配置/包目录/数据；仅清理 Aether 管理链接 |
| `skill_import` | 导入独立 Skill | untrusted+disabled；不建视图 |
| `skill_trust` / `skill_untrust` | 首次信任 / 撤销信任 | trust/untrust 均递增 `trust_epoch`；untrust 不需要 trust；清信任、禁用绑定、清理受管链接；需确认 |
| `skill_update` | 更新独立 Skill 内容 | 后 hash 变化 → changed，需重新 trust |
| `skill_enable` / `skill_disable` | per-runtime Skill 绑定 | enable 需 trusted；**disable 不需要 trust**；运行时支持；链接冲突按 D-047-13 |
| `skill_remove` | 卸载独立 Skill | 不需要 trust；清理 canonical/绑定/受管链接条目 |
| `mcp_add` | 添加独立 MCP 定义 | untrusted+disabled；不启动进程/不联网 |
| `mcp_trust` / `mcp_untrust` | 首次信任 / 撤销信任 | trust/untrust 均递增 `trust_epoch`；untrust 不需要 trust；清信任、禁用绑定、删工具缓存、清理条目；需确认 |
| `mcp_update` | 修改定义 | hash 变化（含非敏感 header 值）→ trust changed；不自动测试 |
| `mcp_test` / `mcp_tools` | 连通性/工具缓存 | 需 trusted；首次启动/连接发生在此；失败结构化返回 |
| `mcp_enable` / `mcp_disable` | per-runtime MCP 绑定 | enable 需 trusted；**disable 不需要 trust**（changed 仍可禁用清理）；下次会话创建时快照生效 |
| `mcp_remove` | 删除独立 MCP | 不需要 trust；清理绑定/工具缓存；恢复会话按 D-047-12 过滤 |
| `catalog_refresh` | 刷新远程目录缓存 | HTTPS + 缓存；不自动安装 |

**业务错误码（新增，不扩展冻结 IPC 枚举）**：`trust_required`、`trust_stale`、`extension_unsupported`、`link_conflict`、`update_conflict`、`update_in_progress`、`update_rolled_back`、`not_user_controllable`。`snapshot_stale` 作为事件/提示使用（原因含 `asset_removed` / `asset_changed` / `trust_stale` / `trust_epoch_changed` / `secret_missing` / `plugin_changed`）。

---

## 附录 D：评审意见响应

### D-1 首轮评审（`docs/ADR-047-评审意见.md`）→ v0.2 已响应；二轮复核状态

| 编号 | 意见摘要 | v0.2 修订位置 | 二轮复核 |
|---|---|---|---|
| P0-01 | 旧会话权限冲突 | D-047-5、§6、D-047-9 | 部分关闭 → R2-P0-01（v0.3 再修） |
| P0-02 | 独立 Skill/MCP 缺信任记录与操作 | D-047-6、D-047-10、D-047-8、附录 B/C、D-047-9 | 部分关闭 → R2-P1-01/02/03/06（v0.3 再修） |
| P0-03 | stdio MCP 首次测试授权时机 | D-047-4、D-047-10、D-047-9 | 通过 |
| P0-04 | 单版本更新缺失败恢复 | D-047-6、D-047-11、附录 B、D-047-9 | 部分关闭 → R2-P0-02 / R2-P1-05（v0.3 再修） |
| P0-05 | 会话恢复缺 MCP 快照来源 | D-047-12、附录 B、D-047-9 | 部分关闭 → R2-P0-04（v0.3 再修） |
| P1-01 | 插件与子资产绑定优先级 | D-047-8、D-047-9 | 通过 |
| P1-02 | 共享目录链接所有权 | D-047-13、D-047-3、附录 B、D-047-9 | 部分关闭 → R2-P0-03（v0.3 再修） |
| P1-03 | 数据约束与字段定义 | D-047-8、附录 B | 部分关闭 → R2-P0-03 / R2-P1-04（v0.3 再修） |
| P1-04 | env/headers 凭据处理 | D-047-4、D-047-8、附录 B、D-047-9 | 通过 |
| P1-05 | 兼容矩阵与不支持行为 | D-047-14、附录 A、D-047-7 | 设计通过，待实测 |
| P2-01 | 迁移编号 0016 vs 0018 | D-047-8、§6、附录 B/E | 通过 |
| P2-02 | 评审结论选项不一致 | 评审清单开头 / §9 | 通过 |
| P2-03 | 清单引用 Q46 无定位 | 评审清单 §0 改为 `ADR-047 §3 D-047-9 验收主线` | 通过 |

### D-2 二轮评审（`docs/ADR-047-v0.2-评审意见.md`）→ v0.3 修订

| 编号 | 意见摘要 | v0.3 修订位置（决策/数据/命令/验收） | 状态 |
|---|---|---|---|
| R2-P0-01 | 新建受限会话审批规则冲突 | D-047-5（实际档位决定/逐档表/显式受限）、§6、D-047-9（DSH/Grok 新建+恢复+面板）、附录 A、清单 §0/§2/§6 | 已修订，待复审 |
| R2-P0-02 | 更新事务遗漏子资产同步 | D-047-11 第 5 步（skills/mcp_servers 增删改、`skill_view_entries`、`mcp_tool_cache` 失效、journal children hash、恢复表）、附录 B、D-047-9、清单 §0/§6 | 已修订，待复审 |
| R2-P0-03 | 插件 Skill 链接缺少所有权记录 | 新增 `skill_view_entries`（D-047-8/D-047-13/附录 B）；`skill_bindings` 移除链接字段；D-047-9 多 Skill/用户替换/卸载；清单 §0/§4/§6 | 已修订，待复审 |
| R2-P0-04 | 快照与信任失效规则冲突 | D-047-12 校验表（资产存在/hash/trust/凭据）；D-047-10 加载前复核；D-047-9 四类失效 A/B 场景；清单 §0/§2/§6 | 已修订，待复审 |
| R2-P1-01 | header 值未纳入 hash | D-047-10 MCP 规范化规则（非敏感 header 值/URL/args/env）；D-047-9 仅改 header 值/轮换 secret；附录 B 注释；清单 §2/§6 | 已修订，待复审 |
| R2-P1-02 | 启用/禁用统一要求 trusted | 附录 C 分列前置条件；D-047-6/D-047-10/D-047-4 明确 disable/remove/untrust 不需 trust；D-047-9 验证 changed 可禁用清理；清单 §0/§2/§6 | 已修订，待复审 |
| R2-P1-03 | 更新后二次 plugin_trust | D-047-4/D-047-6/D-047-10/附录 C：`plugin_update_commit` 一次确认；D-047-10 状态表（成功/拒绝/失败/崩溃）；D-047-9；清单 §0/§2/§6 | 已修订，待复审 |
| R2-P1-04 | 子资产绑定缺强制校验 | D-047-8 store 层校验 + 附录 B SQLite 触发器；D-047-9 负例；清单 §0/§4/§6 | 已修订，待复审 |
| R2-P1-05 | 运行中延迟读取未定义 | D-047-11 运行中延迟读取语义（新版本/旧路径失败/提示重启、不保留旧目录）；D-047-9 场景；D-047-7 UI 提示；清单 §0/§5/§6 | 已修订，待复审 |
| R2-P1-06 | 撤销信任缺少命令 | D-047-8/附录 C 增 `plugin_untrust`/`skill_untrust`/`mcp_untrust`；D-047-10 状态转换与既有会话影响；D-047-9；清单 §0/§2/§4/§6 | 已修订，待复审 |

### D-3 三轮评审（`docs/ADR-047-v0.3-评审意见.md`）→ v0.4 修订

三轮复核概况：R2-P0-01、R2-P0-02、R2-P1-01、R2-P1-02、R2-P1-03、R2-P1-04 通过；R2-P0-03/04、R2-P1-05/06 部分关闭，转入下列 R3 项。

| 编号 | 意见摘要 | v0.4 修订位置（决策/数据/命令/验收） | 状态 |
|---|---|---|---|
| R3-P0-01 | 撤销后重新信任，未恢复旧会话可能重新加载 MCP | D-047-10 `trust_epoch`（每次 trust/untrust/update commit 递增；插件子项用父代次）；D-047-12 校验表新增 `trust_epoch_changed` + 撤销/重信任/普通禁用 A/B 场景；D-047-8/附录 B 列；D-047-9；清单 §0/§2/§4/§6 | 已修订，待复审 |
| R3-P0-02 | 更新先写新目标导致受管链接无法通过所有权核验 | D-047-13 拆 `verified_target`（上次核验）/ `link_target`（期望）并定义所有权切换/恢复四场景；D-047-11 第 5/6 步与恢复表；D-047-8/附录 B；D-047-9；清单 §0/§3/§4/§6 | 已修订，待复审 |
| R3-P1-01 | 旧绝对路径必然失效的验收预期不成立 | D-047-11 运行中延迟读取（同路径存在→新版本；删除/改名未复用→ENOENT；已打开句柄不保证）；D-047-7 更新提示；D-047-9；清单 §0/§5/§6 | 已修订，待复审 |
| R3-P1-02 | 放弃更新可能清掉正在使用的恢复日志 | D-047-11 并发与操作权（per-plugin 串行 + journal CAS；过期/重复/切换中放弃/切换中卸载的返回与 journal 保留）；D-047-8/附录 C `update_in_progress`；D-047-9；清单 §0/§2/§4/§6 | 已修订，待复审 |

### D-4 四轮评审（`docs/ADR-047-v0.4-评审意见.md`）→ v0.5 修订

四轮复核概况：R3-P0-01、R3-P0-02、R3-P1-01 设计通过；R3-P1-02 部分关闭（转入 R4-P1-01 / R4-P1-02）。

| 编号 | 意见摘要 | v0.5 修订位置（决策/数据/命令/验收） | 状态 |
|---|---|---|---|
| R4-P0-01 | 待删除链接在重启时可能被重建 | D-047-13 新增「同步状态优先状态表」并与 D-047-11 启动恢复共用：仅 `pending` 可创建/切换；`pending_remove` 只清理、路径缺失直接删条目、绝不重建；D-047-11 视图条目恢复改为先按 `sync_status` 再核验；D-047-9 新增中断/双次恢复/独立 Skill+插件子 Skill 场景；清单 §0/§2/§3/§6 | 已修订，待复审 |
| R4-P1-01 | 相同内容两次暂存无法区分，过期请求可操作新候选 | D-047-11 每次 `prepare` 生成唯一 `candidate_id`，`commit`/`discard` 核对 `candidate_id` + `plugin_id` + `staged` + `new_hash`；附录 B `candidate_id` 唯一索引；附录 C；D-047-8；D-047-9 同内容 A/B 场景；清单 §0/§2/§4/§6 | 已修订，待复审 |
| R4-P1-02 | 放弃候选时 DB/文件系统中断缺少恢复规则 | D-047-11 明确 `discard` 持久化顺序（保留 `staged` journal → 清理 staging → 确认删除/缺失 → 按 `candidate_id` 删 journal；失败保留重试）；启动恢复 `staged` 行同步；附录 B/C；D-047-9 中断/失败模拟；清单 §0/§2/§4/§6 | 已修订，待复审 |

### D-5 五轮评审（`docs/ADR-047-v0.5-评审意见.md`）→ v0.6 修订

五轮复核概况：R4-P0-01、R4-P1-01 设计通过；R4-P1-02 部分关闭（转入 R5-P0-01）。

| 编号 | 意见摘要 | v0.6 修订位置（决策/数据/命令/验收） | 状态 |
|---|---|---|---|
| R5-P0-01 | 放弃清理部分失败后，候选仍可提交 | D-047-11 `discard` 在删首个文件前 CAS `staged→discarding`，`discarding` 只清理不可提交/不可回 `staged`；删除失败保留 `discarding` 重试；`commit` 仅接受 `staged`，切换目录前复算 staging 包树 hash == `new_hash`；附录 B stage CHECK 增 `discarding`；附录 C 行更新；启动恢复表增 `discarding` 行；D-047-9 部分失败迟到提交/重试/重启场景；清单 §0/§2/§4/§6 | 已修订，待复审 |
| R5-P1-01 | 首次创建链接在重启后可能被判为冲突 | D-047-8/D-047-13 `link_managed` 默认 1（计划管理；`pending`+`verified_target=NULL` 表示未创建）；仅 `pending`+`link_managed=1`+路径缺失允许首次创建（重复恢复只一条）；用户占用路径保留并标冲突/0；`pending_remove` 仍只清理；D-047-11 第 5 步新条目初始值；附录 B 默认值/注释；D-047-9 首次创建中断/两次恢复/用户占用；清单 §0/§3/§4/§6 | 已修订，待复审 |

### D-6 六轮评审（`docs/ADR-047-v0.6-评审意见.md`）→ v0.7 修订

六轮复核概况：R5-P0-01 正常放弃路径设计通过、启动恢复待统一（转 R6-P1-01）；R5-P1-01 部分关闭（转 R6-P0-01）。

| 编号 | 意见摘要 | v0.7 修订位置（决策/数据/命令/验收） | 状态 |
|---|---|---|---|
| R6-P0-01 | 首次创建时可能接管并删除用户已有的同目标链接 | D-047-13 引入唯一归属判据（`link_identity`/`pending_identity`/`temp_path` 文件身份；仅目标相同不构成归属）；首次创建、A→B 切换、`pending_remove` 分流程；状态表按身份核验；D-047-8 字段；D-047-11 第 5/6 步与恢复；附录 B 列与约束；D-047-9 四情形 + 同目标用户链接/未回写/未核验撤销；清单 §0/§2/§4/§6 | 已修订，待复审 |
| R6-P1-01 | 启动恢复与放弃重试的阶段规则仍有冲突 | D-047-11 新增「阶段与操作矩阵」（`staged` 提交前复核/CAS；`discarding` 同候选可重试、不可提交；`switching`/`committed` 规则）；修正过期候选规则；启动恢复 `staged` 行改为先 CAS `staged→discarding` 再删文件；附录 C 行；D-047-9 启动 staged 失败/迟到提交/重试/重启；清单 §0/§2/§4/§6 | 已修订，待复审 |

### D-7 七轮评审（`docs/ADR-047-v0.7-评审意见.md`）→ v0.8 修订；八轮复核通过

七轮复核概况：R6-P0-01、R6-P1-01 设计通过；本轮无新 P0，1 项 P1 + 1 项 P2。八轮复核：R7-P1-01、R7-P2-01 设计通过并建议关闭（v0.9 进一步按 R8-P2-01 细化验收措辞）。

| 编号 | 意见摘要 | v0.8 修订位置（决策/数据/命令/验收） | 状态 |
|---|---|---|---|
| R7-P1-01 | 切换完成后可能留下无法核验的旧临时链接 | D-047-13 A→B 切换重写：B 发布后保持 `pending` + `link_identity=A` + `pending_identity=B`，按派生 `old_temp_path` 核验清理 A 后再回写 B 身份并 `synced`（v0.9 按 R8-P2-01 明确区分缺失/匹配删除、用户替换、暂不可读/删除失败三类收尾）；状态表/清理/恢复；D-047-11 第 6 步；附录 B 约束；D-047-9 恢复两次后卸载；清单 §0/§3/§4/§6 | 八轮复核设计通过，建议关闭（R8-P2-01 已修订） |
| R7-P2-01 | 更新阶段描述仍有两处旧表述 | D-047-11 第 1 步改为「任意阶段 journal（含 `discarding`）→ `update_in_progress`」；候选标识条目阶段判断统一引用「阶段与操作矩阵」（不再重复写 `staged`）；清单 §0/§2/§4/§6 | 八轮复核设计通过，建议关闭 |

### D-8 八轮评审（`docs/ADR-047-v0.8-评审意见.md`）→ v0.9 修订；v1.0 定稿

八轮复核概况：R7-P1-01、R7-P2-01 设计通过并建议关闭；复核范围内未发现新的 P0/P1；另有 1 项非阻断验收措辞建议（R8-P2-01）。v0.9 按 R8-P2-01 修订后冻结为 v1.0 定稿；清单 §0 的 22 项与 §9 角色签字仍待实施前完成，定稿不替代这些确认。

| 编号 | 意见摘要 | v0.8 复核 / v0.9 修订位置（决策/数据/命令/验收） | 状态 |
|---|---|---|---|
| R7-P1-01 | 切换完成后可能留下无法核验的旧临时链接 | 八轮复核设计通过（D-047-11 第 6 步、D-047-13 第 3/4 步与状态表、附录 B 派生 `old_temp_path`）；v0.9 按 R8-P2-01 进一步直接引用第 3 步并明确替换与暂不可读两类收尾结果；清单 §0/§3/§4/§6 同步 | 建议关闭（技术复核通过） |
| R7-P2-01 | 更新阶段描述仍有两处旧表述 | 八轮复核设计通过（D-047-11 第 1 步任意阶段 journal 含 `discarding`；候选标识条目阶段判断引用阶段与操作矩阵；附录 C 一致）；清单 §0/§2/§4/§6 同步 | 建议关闭（技术复核通过） |
| R8-P2-01 | 验收措辞把旧临时链接清理成功/缺失概括为唯一回写条件，可能误判用户替换结果 | D-047-9 切换场景④/⑤；D-047-13 A→B 切换流程第 3 步、状态表与恢复场景；附录 B 约束条直接引用第 3 步，区分「身份可读且确认被替换」→ 保留用户内容/记录冲突/确认 B 后 `synced` 与「身份暂不可读/删除失败」→ 保留 `pending` 与两份身份重试；评审清单 §0/§2/§3/§4/§6、UI-UX §0.1a 同步 | 已修订（v0.9），技术评审关闭 |

**定稿说明**：v1.0 为文档定稿（Final），技术评审无未关闭的 P0/P1；正式实施仍需按评审清单 §0 完成产品/架构/安全/UI-UX/QA 确认并在 §9 签字。

---

## 附录 E：关键触点（实现时参考）

- 协议 / IPC：`crates/aether-app/src/ipc/{dispatch,dto,handlers,backend}.rs`、`packages/protocol/src/{command-manifest.json,client.ts}`、`scripts/ci/{command-manifest,protocol-client,error-codes}.mjs`。
- 存储：`migrations/0017_extension_hub.sql`（含 `skill_view_entries` / `verified_target` / `link_identity` / `pending_identity` / `temp_path` / `link_managed` 默认 1、触发器、`plugin_update_journal` candidate_id/children hash 与 CAS/`discarding` 阶段、`trust_epoch` 列）、`crates/aether-store/src/{migration.rs,ops.rs}`（store 层 standalone binding 校验、per-plugin 串行/CAS、阶段与操作矩阵、discard `staged→discarding` 持久化顺序与恢复、链接身份捕获/核对与首次创建/切换/`pending_remove` 状态表）、`crates/aether-core/src/domain.rs`。
- 会话：`crates/aether-control/src/lifecycle.rs`、`crates/aether-app/src/adapter_executor.rs`、`sessions.config` / `session_mcp_snapshots`（含条目 `trust_epoch`）、`session_create` 默认值、`session_resume` 读取快照并执行校验表（含代次/凭据）。
- Adapter：`packages/adapter-claude-code/src/claude-cli.ts`（mode 映射/dangerous flag/MCP config/skill 视图）、`packages/adapter-codex/src/codex-cli.ts`（sandbox/dangerous flag/config.toml）、`packages/adapter-dsh/src/{dsh-plugin.ts,dsh-adapter.ts}`（ACP mcpServers/approval/受限档位 gate）、`packages/adapter-grok-build/src/grok-adapter.ts`（mode/ACP mcpServers/allow→deny 修复/受限档位 gate）。
- UI：`apps/desktop/src/App.tsx`、`SessionWorkbench.tsx`、`SettingsPage.tsx`、新增 hub / detail / install / trust / update / conflict 组件、`styles.css`、`i18n/locales/{zh-CN,en-US}.json`。
- 测试：现有 `ProvidersPage` 模式、`data-testid`、`m5/m6/m9/m13` 系列、`crates/aether-control/tests/m6_01_permission_modes.rs` 旧档回归、API 显式受限会话测试、真实 adapter QA 矩阵。
