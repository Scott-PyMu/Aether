# Aether UI/UX 设计规格 v0.24（v0.24 为 ADR-046：Grok Build 模型/登录锚点；v0.2 已评审通过；v0.3 为 M3-12 锚点登记；v0.4 为 M3-11 前置登记；v0.5 为 ADR-014 P1 锚点与权限模式登记；v0.6 为 ADR-015 热插拔锚点/文案/配色分色/计数登记；v0.7 为 M5-01 批次 ADR-017–ADR-026 锚点/文案/暂停状态/计数登记；v0.8 为 M7-04 标签页/分屏锚点与 C1 修订登记；v0.9 为 ADR-028 v0.4 多供应商选择/记忆/只读锚点与文案登记；v0.10–v0.14 为 ADR-028 复审/旧会话重选/model 状态/补选上下文文案；v0.15–v0.17 为 ADR-029/M9 S-12/S-13/启动门修订；v0.18 为 M10-00 P2 前置登记；v0.19 为 M10 方案决策记录 v0.5；v0.20 为 ADR-039 v1.0；v0.21 为 ADR-040 v1.0；v0.22 为 ADR-043 v0.2；**v0.23 为 ADR-042 v0.7：S-00 升级/恢复/导入维护态、S-12 升级失败/schema too old|too new/rollback_active（复用 `shell-fatal-*`，锚点 29/testid 18 不变）**）

| 项 | 内容 |
|---|---|
| 文档 | Aether UI/UX 设计规格 v0.24（**v0.24 = 2026-12-12 ADR-046：Grok Build 运行时级模型选择/设备码登录/CLI 缺失提示；新增 8 testid（锚点组 29→30、testid 18→26），既有组不变**；**v0.23 = 2026-12-05 ADR-042 v0.7：S-00 升级/恢复/导入维护态、S-12 升级失败/schema too old|too new/rollback_active（复用 `shell-fatal-*`）；锚点 29/testid 18 不变**；**v0.22 = 2026-11-26 ADR-043 v0.2：思考块折叠/fidelity、工具输出 live/preview/完整 artifact、run_no_progress 文案、无 2h 警告；锚点 29/testid 18 不变**；v0.21 = 2026-11-17 ADR-040 v1.0：S-00 x/8 + 已跳过 N + 旧 daemon 兼容、S-08 调度器失败/超时降级、`health.storage_check` `contract_version=2`；锚点 29 组/testid 18 不变**；v0.20 = ADR-039 v1.0：S-00 校验中/进度、S-06 整套备份/旧 `single_file` 禁用/附件提示/维护页、S-08 检查中不显示/失败才降级、S-12 `incomplete_generation`；v0.19 = M10 方案决策记录 v0.5；v0.18 = M10-00 P2 前置登记；v0.17 = ADR-029 v0.4；v0.16 = ADR-029 v0.3；v0.15 = ADR-029 v0.2；其余见版本记录） |
| 依据基线 | 《需求文档》v0.18、《设计文档》**v1.39**（ADR-031–ADR-042、ADR-043、ADR-046；ADR-039 v1.2 amended by ADR-042；ADR-040 v1.0；ADR-042 v0.7 已签署；ADR-043 v0.2）、《实施计划与验收标准》v1.24、`docs/P1-实施计划与验收标准.md` **v0.14**、`docs/P2-架构迁移-实施计划与验收标准.md` **v0.18**、`AGENTS.md`、ADR-010/011/014/015/017–**042、043、046** |
| 参考对象 | Proma（proma-ai/Proma）信息组织范式；Hermes Studio / Ekko Studio（EKKOLearnAI/hermes-studio）界面范式（仅借鉴公开界面思路，不拷贝代码，A11/SE-05） |
| 效力 | **本文件不构成冻结基线**。与设计文档冲突时以设计文档为准；本文件中的实现偏差须先提 ADR（AGENTS §3） |
| 适用范围 | P0 前端（M3-01…M3-12）与 E2E；**P1 新增界面锚点按 ADR-014 / ADR-015 / ADR-017–ADR-028 登记（P1 任务 M5–M8，§7.3）**；**M7-04 任务登记锚点（标签页/分屏）自 v0.8 冻结；M7-10 供应商选择/记忆/只读锚点自 v0.9 冻结（v0.10/v0.11/v0.12/v0.13/v0.14 扩展属性、不新增组）**；**M9 v0.15 新增 S-12/S-13；v0.16 标 S-01/S-01a M9 不可达、S-12 路径/手动移动、`data_dir_locked`；v0.17 去启动门/补 `db_open_failed`（ADR-029 v0.4，锚点 22）**；**M10 v0.18 新增 S-14 工作流管理/运行视图（无画布）、S-15 外观设置、子 Agent 树/结果卡、多模态附件、i18n/主题锚点（ADR-031/032/035/036，锚点 29）；v0.19 父会话授权/深链带 parent、pending/folded、`session_has_children`、87 命令；testid 18 不变**；P1+ 其余仍仅作预留说明，不进入排期；**v0.22 为 ADR-043 v0.2：思考块/工具输出复用既有 `message-bubble`/`tool-call`/`run-status` testid，仅新增 `data-*` 属性；锚点 29/testid 18 不变**；**v0.23 为 ADR-042 v0.7：S-00 升级/恢复/导入维护态、S-12 upgrade/rollback，复用 `shell-fatal-*` 与现有启动页 testid；锚点 29/testid 18 不变**；**v0.24 为 ADR-046：Grok Build 模型/登录锚点（grok-model-* / grok-auth-* / runtime-grok-*；锚点组 29→30、testid 18→26）** |
| 状态 | **已评审通过（2026-09-24，随 ADR-010 批次）**；**M10 文档 v1.0 已冻结（2026-11-05）**；**v0.21（2026-11-17，ADR-040 v1.0）：S-00 x/8+已跳过 N/旧 daemon 兼容、S-08 调度器失败/超时降级、health `contract_version=2`；锚点 29/testid 18 不变**；**v0.23（2026-12-05，ADR-042 v0.7 用户人工签署）：S-00 升级/恢复/导入维护态、S-12 升级失败/schema too old|too new/rollback_active（复用 `shell-fatal-*`）；锚点 29/testid 18 不变**；**v0.22（2026-11-26，ADR-043 v0.2 四角色签署）：思考块折叠/fidelity、工具输出 live/preview/完整 artifact、run_no_progress 文案、无 2h 警告；锚点 29/testid 18 不变**；**v0.19（2026-11-05）：M10 方案决策记录 v0.5——C10 87、父会话授权/深链带 parent、pending/injected/folded、`session_has_children`、testid 18 不变**；**v0.20（2026-11-14，ADR-039 v1.0）：S-00 校验中/进度、S-06 整套备份/旧 `single_file` 禁用/附件提示/维护页、S-08 检查中不显示/失败才降级、S-12 `incomplete_generation`；锚点 29/testid 18 不变**；**v0.18（2026-11-05）：M10-00 P2 前置登记——S-14 工作流管理/运行视图（无画布）、S-15 外观设置、子 Agent 树/结果卡、多模态附件、i18n/主题；锚点 22 → 29；C10 命令 63 → 86 登记；C11 i18n/主题**；v0.2 已回流 ADR-010（文件引用面板 / 思考深度 / 模型与供应商配置，M3-09/M3-10/M3-11）；**v0.3（2026-09-29）：按 ADR-011 决策 5 登记 M3-12 分组锚点契约并冻结（§7.3），依据基线同步计划 v1.18**；**v0.4（2026-09-30）：按 M3-11 DoD6 前置要求登记「模型选择器空态与手动输入共存口径」（ADR-010 §5-9；UI-05 回归防护；实施记录见 `docs/M3-11-证据.md`）**；**v0.5（2026-09-30，ADR-014 合入 / 拟合入）：① §7.3 P1 锚点增量 10 组（含 `permission-mode-boundary` 常驻文案，R14）；② §5 文案表 +2 错误码（`provider_unreachable` / `provider_auth_failed`，ADR-014 附录 C-5）；③ 废止 §5「连通性测试将在 P1 开放」行与 `provider-test-notice` 提示（语义相反，ADR-014 附录 F-2）；④ §2.4 增权限模式选择器（三档）与常驻边界声明（ADR-014 决策 3 / 附录 F-3）**；**v0.6（2026-10-08，ADR-015 合入 / 拟合入）：E-0 头部同步；E-1 §3.2 用户启停边与 `user_disabled` 呈现行；E-2 配色分色注（`user_disabled` 灰 / 故障类红，§4.4/§6.4 同步）；E-3/E-5 §5 文案表 +2（`user_disabled` / `runtime_busy`）；E-4 §7.3 锚点 +2（`runtime-toggle` / `runtime-disable-confirm`，注与计数十组 → 十二组）；E-6 §8#10 补注；E-7 §0.1 C10 计数 36 → 52**；**v0.7（2026-10-09，M5-01 批次 ADR-017–ADR-026 合入 / 拟合入）：① §0.1 C2 更新（P1 起 pause/resume 开放，能力未声明置灰；ADR-017）与 C10 计数 52 → 63（ADR-018）；② §5 文案表 +10（`paused` 状态行 + 9 个新错误码：`pause_unsupported`/`rule_not_found`/`no_candidate_runtime`/`provider_error`/`session_not_found`/`workspace_not_found`/`workspace_in_use`/`preset_not_found`/`builtin_preset_undeletable`）；③ §7.3 锚点 +3（`session-pause-toggle`（M7-03）/ `archive`（M5-05）/ `file-reference`（M7-06）；十二组 → **十五组**）；④ §2.4 增暂停语义常驻声明（ADR-017 A-8）；本文件仍不构成冻结基线（与设计文档冲突以设计文档为准）；「开放问题」未关闭前不得据此定稿**；**v0.8（2026-10-18，M7-04）：① §0.1 C1 修订——P1 起标签页/分屏在单窗口内开放（M7-04；多窗口仍不做）；② §2.1/§2.2 增标签栏与分屏窗格线框说明（布局持久化 = settings ui.layout，ADR-018 附录 A-6）；③ §7.3 登记并冻结 M7-04 锚点组（workbench-tabs / session-tab / session-tab-badge / split-toggle / split-pane 等）；④ §8#1 更新（标签/分屏 P1 已实现，多窗口仍不做）；⑤ §0.2「Chrome 风格 Tab 栏」处置同步为 P1 落地形态（工作台会话视图标签，非多标签窗口）**；**v0.9（2026-10-22，ADR-028 v0.4）：① §2.2 增三运行时供应商选择（全局记忆预填视为已选）；② §2.4 供应商失效/删除只读禁用发送；③ §2.5 当前供应商回显；④ §5 +4 条文案；⑤ §7.3 +5 锚点（15→20）；⑥ §8 增 M7-10 P1 行**；**v0.10（2026-10-23，ADR-028 v0.5）：① §2.2 provider+model 必选、自动路由过滤；② §2.4 旧会话重选/只读中断可用/矩阵；③ §3.3 只读中断；④ §5.1 文案补“可中断”；⑤ §7.3 `session-provider-select` 增 `data-context`、`provider-required-notice` 增 `data-field`（计数仍 20）；⑥ 版本记录 v0.10**；**v0.11（2026-10-23，ADR-028 v0.6）：① §2.4 旧会话适配器准备/失败回滚、model 空/失效补选；② §2.5 `data-model-state`；③ §5.1 +1 条 model 失效文案；④ §7.3 `session-provider-current` 增 `data-model-state`；⑤ 版本记录 v0.11**；**v0.12（2026-10-23，ADR-028 v0.7）：① §2.4/§5.1 model 不属于 provider 文案；② §2.5/§7.3 `data-model-state` 语义补“不属于”；③ §8 M7-10 行；④ 版本记录 v0.12**；**v0.13（2026-10-23，ADR-028 v0.8）：① §2.4 UI 优先级 provider 失效禁用所有补选；② §2.5 provider 空 model_state 语义；③ §5.1 文案优先级；④ 版本记录 v0.13**；**v0.14（2026-10-23，ADR-028 v0.9）：① §2.5/§3.3 provider 空 `model_state` 明确“存在且启用”；② §7.3 `session-provider-select` 锚点日期改 v0.14；③ §2.4/§5.1 补选 `session_busy` 上下文文案（不复用队列满文案）；④ 版本记录 v0.14**；**v0.24（2026-12-12，ADR-046）：Grok Build 运行时级模型选择/设备码登录/CLI 缺失提示；新增 8 testid；锚点组 29→30、testid 18→26，既有组不变** |

**阅读顺序**：§0 硬约束与参考采纳 → §1 界面清单 → §2 线框 → §3 状态图 → §4 组件矩阵 → §5 文案表 → §6 Token/可访问性 → §7 E2E 选择器 → §8 范围冻结 → §9 开放问题。

**与实现现状的关系**（截至 M3-02）：启动加载态、数据目录阻断页、核心健康横幅、会话工作台（左列表 + 中消息流 + 底部输入 + 会话状态条）已实现；本规格中「顶栏合并状态」「右栏辅助面板」「权限审批卡」「备份/恢复页」「设置/诊断/关于页」为 M3-03…M3-08 目标形态，标注了对应任务；v0.2 增补 ADR-010 三项（S-11 文件引用面板、思考深度、模型与供应商配置，M3-09/M3-10/M3-11）；v0.3 按 ADR-011 登记 M3-12 会话列表分组锚点（§7.3，冻结）；v0.8 按 M7-04 落地标签页/双窗格分屏并登记锚点（§2.1/§7.3，冻结）。

---

## 0. 硬约束与参考采纳

### 0.1 不可协商的硬约束（UI 设计边界）

| # | 约束 | 依据 | 对 UI 的直接含义 |
|---|---|---|---|
| C1 | 单窗口；**P1 起标签页/分屏在单窗口内开放（M7-04）；多窗口仍不做** | 设计 §2.3、§4#20、§5 P1；需求 UI-01（P0 单窗口 + 会话切换；P1 完整） | 工作台内提供会话标签栏与双窗格分屏（同一窗口）；禁止窗口拆分/多窗口入口；覆盖层形态不变 |
| C2 | P0：无 pause/resume，仅 interrupt；**P1 起按 ADR-017 开放（核心层受控中断 + Mode R 重放）** | 设计 D8、§4#22；需求 CP-03；**ADR-017** | P1 解除 P0 禁则：运行时声明 `pause_resume` 能力才提供暂停入口（未声明置灰 + `pause_unsupported`）；`sessions.status=paused` P1 可达 |
| C3 | 无 exec/终端面板 | 设计 D9 策略矩阵（**ADR-014 修订：低档 `exec: deny`，顶档 `danger_full_access` 仅门层 `allow`**）、§4#9 | 禁止终端入口、命令输入框、shell 快捷方式（**PF-05 面板维持 P3**；ADR-014 决策 3 开放的仅是门层判定，不新增任何终端 UI） |
| C4 | 无工作流画布/拖拽编排 UI（**P2 起允许工作流列表、JSON 定义编辑/导入、运行状态/节点状态视图；画布仍属 P4**） | 设计 §4#1（引擎 P2、画布 P4）、ADR-031 | 禁止节点/连线/拖拽画布；`workflows` 表只经 M10-01 命令/运行视图呈现 |
| C5 | 无第三方适配器管理 UI | 设计 §2.1 安全边界、§4#28、D5 准入 | 禁止「安装适配器/插件市场/信任确认」入口；仅官方运行时列表（UI-02） |
| C6 | 权限门边界不得被 UI 误述 | 设计 §2.1 第 4 条、D9 | 权限相关文案必须写明「仅约束经线协议上报的工具调用；适配器进程内行为不受此门约束」 |
| C7 | P0 审计仅三类，无全量审计查询界面 | 设计 §2.1 第 5 条、SE-03、ADR-003/004 | 三类信息分别落在会话列表/权限卡/运行时徽标，不提供「审计查询/导出」页 |
| C8 | `persist_degraded` 不可热恢复 | 设计 D4 状态机、ADR-004 | 只提供「修复外部条件 + 重启应用」引导；禁止「一键恢复」按钮 |
| C9 | Electron 安全基线：CSP 禁远程内容 | 设计 D7、ADR-029 §5 | 不加载远程字体/脚本/图片；Markdown 禁原始 HTML；外链转交系统浏览器 |
| C10 | 命令面冻结（**90 已实现（ADR-046）**；按任务增量落地） | 设计 D7、ADR-004/006/007/010/014/015/017/018/031/032/034/035/037/046 | UI 只能调用已实现且已登记命令；未实现命令不得暴露入口；新增交互能力须先扩命令面（ADR） |
| C11 | i18n/主题边界（**P2 起**） | 设计 §4#25、§5 P2、ADR-036 | 用户可见文案走 key（zh-CN/en-US）；颜色/间距走 token（light/dark/system）；禁止组件硬编码文案/色值；RTL 不做 |

### 0.2 参考设计采纳对照表

| 参考项 | 来源 | 处置 | 替代方案 / 理由 |
|---|---|---|---|
| 左栏 + 主输出 + 右侧工作区三段式 | Proma | **采纳（裁剪）** | 右栏收敛为「运行时状态 / 权限待办 / 文件引用面板（只读，ADR-010）/ 诊断入口」四分区；不设改动/预览/浏览器/终端多标签 |
| 右侧工作区多标签（文件/改动/预览/记忆/聊天/浏览器） | Proma | **采纳（裁剪，ADR-010）** | 仅「文件」只读引用面板（会话文件/项目文件；不列目录、不预览、不落内容体）；改动/预览/记忆/聊天/浏览器仍不采纳（P3/P4） |
| Chrome 风格 Tab 栏 | Proma | **P1 落地（M7-04，裁剪）** | C1 仍为单窗口；标签栏收敛为「工作台会话视图标签」（打开/切换/关闭 + 双窗格分屏），不做多标签窗口/多窗口 |
| 侧边栏 Working 分组（按状态聚合） | Proma | **采纳** | 会话列表按 running / waiting_permission / failed 分组 |
| 状态「线条语言」（弱徽标） | Proma | **采纳** | 会话项左侧 3px 状态线 + 文本标签，不用大色块徽标 |
| Agent 灵动岛（常驻浮窗胶囊） | Proma | **不采纳** | 独立浮窗超范围；替代为窗口内顶栏状态条 + 右栏运行时面板 |
| 权限审批期间输入框可用 | Proma | **部分采纳** | 草稿可编辑；发送受 D8 run 串行约束：第 1 条进入等待队列（`queued=true`），第 2 条起 `session_busy` |
| 卡片 + 阴影取代边框、统一控件尺寸 | Proma | **采纳（视觉）** | 见 §6 Token；P0 用原生控件 + CSS Token 实现，不新增 UI 依赖（§2.10 供应链） |
| 模型选择器信息密度 | Proma | **部分采纳** | 从启用供应商+启用模型派生（ADR-010）；创建会话时指定（UI-05 字段透传）；运行期只读展示（无 update 命令） |
| 多 Agent 群聊 / @mention | Hermes | **不采纳** | §4#2（子 Agent P2） |
| 会话创建/重命名/删除/切换 | Hermes | **部分采纳** | 创建/切换采纳；重命名/删除无命令面（D7），不设计入口（见 §9 开放问题） |
| 按来源分组（Telegram/Discord…） | Hermes | **不采纳** | P0 无远程渠道；替代为按状态分组（备选按 `runtime_id`，见 §9） |
| 工具调用卡片展开（参数/结果） | Hermes | **采纳** | 对应 `tool.call_started/completed/failed`（附录 B）；参数脱敏展示 |
| 会话搜索 Ctrl+K | Hermes | **不采纳** | P0 无搜索命令面；不得绕过核心管线直读库；**已由 ADR-014 登记为 P1 直接实施项（M7-07，`session_search`）** |
| 多页面导航（Chat/Dashboard/Files/Terminal/Jobs） | Hermes | **不采纳** | C1；替代为单窗口覆盖层管理视图（设置/备份/诊断/关于） |
| 深墨 + 克制强调色 Token 方向 | Hermes | **采纳（自定义值）** | §6.1 定义 Aether 自有 Token，深浅主题跟随系统（§4#25：无切换 UI） |

---

## 1. P0 页面清单与信息架构

### 1.1 信息架构总览

单窗口内三种承载形态（互斥或叠加）：

```
阻断页（整窗替换，仅启动门命中时；**M9 不可达，A4 走 S-12**）
  S-01 数据目录阻断/迁移页（**M9 不可达**）

主工作台（常驻基座，M3-02 已实现基础版）
  S-02 主工作台（空态 / 加载态 / 正常态）
  ├─ S-03 权限待办（右栏 + 输入区上方审批卡）
  ├─ S-04 运行时状态面板（右栏；顶栏为紧凑徽标）
  ├─ S-11 文件引用面板（右栏只读，ADR-010）
  ├─ S-08 降级横幅 / 只读模式（顶栏下方覆盖条，跨界面常驻）
  └─ S-09 核心未响应（整主区覆盖层）

覆盖层管理视图（从主工作台进入，返回路径固定）
  S-05 设置页
  S-06 备份与恢复页
  S-07 诊断导出页
  S-10 关于页
  S-14 工作流管理/运行视图（P2，无画布）
  S-15 外观设置（P2，S-05 分区；语言/主题）
```

- 覆盖层视图不使用 URL 路由，不新增路由依赖；由 App 层视图状态机管理（建议 `view: "workbench" | "settings" | "backup" | "diagnostics" | "about"`）。
- 启动加载态（S-00）为主工作台之前的前置态，不单独计页。

### 1.2 界面清单

| 编号 | 界面 | 触发条件 | 可达路径 | 核心操作 | 退出/返回 | 依据 | 落地任务 |
|---|---|---|---|---|---|---|---|
| S-00 | 启动加载态/数据校验中/升级维护态 | 窗口创建后 daemon 握手/首个 `health` 未完成，或 `health.storage_check.write_gate=checking`，或 `upgrade-status.json` 的 `operation=upgrade|restore|import|rollback` 活跃 | 进程启动/异常启动检查/升级维护 | 无输入；显示「正在执行启动自检…」或「正在校验数据（x/8；已跳过 N 个未变化分片；主库校验中/已完成）」；**ADR-042：升级/恢复/导入时显示维护态，`data-status="maintenance"`、`data-operation`、`data-phase`、`data-db-index`、`data-db-total`；Electron 在 `updated_at` ≤5min 时不应用 10s 硬超时**；`contract_version` 缺失/1（旧 daemon）仅显示 x/8；检查失败转 S-08 | 自动进入 S-02（检查完成）或 **S-12**（布局致命/升级失败） | D2 启动序列、ADR-029 v0.4、ADR-039 v1.1、**ADR-040 v1.0**、**ADR-042 v0.7** | M1-06/M10-10/M10-14/M13-01/02 |
| S-01 | 数据目录阻断/迁移页 | `startup_get.phase = blocked_sync_dir` | 启动检测命中 A4 同步盘 | 选择目录 → 迁移；退出；未完成迁移续跑 | 迁移成功后自动进入 S-02；退出 = `app_exit` | A4、D1、评审 #9、T13 | **M9 不可达**（ADR-029 v0.4：A4 致命、不提供迁移；保留定义供后续版本） |
| S-01a | 阻断硬错误态 | `phase = blocked_error`（迁移失败/库无法打开/迁移 checksum 不符） | S-01 或启动自检失败 | 查看原因；退出 | 仅退出（修复后重启应用） | D3、ADR-006 | **M9 不可达**（A4/DB 无法打开走 S-12；`quick_check` 失败走 S-08；保留定义） |
| S-02 | 主工作台 | `phase = ready` | 启动完成；任一覆盖层返回 | 会话列表/切换、新建会话、发送、中断、重试、查看工具调用 | 常驻 | D7/D8、UI-01/02/05 | M3-02（已实现基础版；顶栏合并见 §9） |
| S-02a | 主工作台空态 | 无会话 / 无运行时 | 同上 | 新建会话（有运行时）；查看「无可用运行时」说明 | — | M3-02 DoD2 | M3-02（已实现） |
| S-02b | 主工作台加载态 | 列表/历史加载中 | 同上 | 无（骨架/文案） | 自动进入正常态 | D8（帧预算） | M3-02 |
| S-03 | 权限待办 | `permission.requested`（`decision=ask`）或 `permissions_pending` 非空 | 事件驱动；右栏常驻分区；顶栏计数徽标 | 允许（once/session）、拒绝、查看原文/规范化对照 | 决议后卡片转结果态；队列清空后分区隐藏 | D9、SE-02、T6/T7 | M3-03 |
| S-04 | 运行时状态面板 | 常驻 | 右栏分区；顶栏徽标点击 | 查看状态/reason/能力；`runtime_retry`（仅 `disabled+start_failed`）；`runtime_enable`（仅 `disabled`） | 常驻；无模态 | D5、M1-10、M2-01 DoD6 | M3-03（M3-02 已有选择器） |
| S-05 | 设置页 | 顶栏「设置」 | S-02 → 覆盖层 | 查看数据目录/安全级别；工作区绑定（`workspace_set`）；备份提醒开关（M3-05 登记键）；跳转备份/诊断/关于 | 「返回工作台」 | D7、D10、D14、D13、M3-05/M3-08 | M3-05 / M3-08 |
| S-06 | 备份与恢复页/维护态 | 设置页入口；容量告警横幅/S-08 入口；维护态 `health.maintenance` | S-02 → 覆盖层 | 手动备份（`backup_create`）、整套备份列表（`backup_list`）、恢复（`backup_restore`，内部套 id/外部目录或 `manifest.json`）、外部路径空间检查提示；**旧 `single_file` 记录恢复按钮禁用**并提示“请使用整套备份或重建”；恢复成功页提示“附件未随库恢复”；维护中其他功能不可用、仅健康/退出可用；S-08 入口带 `data-mode="restore"` | 「返回工作台」；恢复成功 → 应用重启 | D13、ADR-020 v1.1、ADR-039 v1.0、评审 #6、T9/T8、R10-A | M3-04/M10-09 |
| S-07 | 诊断导出页 | 设置页/关于页/降级横幅入口 | S-02 → 覆盖层 | 选择目录 → `export_diagnostics`；查看容量状态（2GB/5GB） | 「返回工作台」 | D11、D13、ADR-007 | M3-05 |
| S-08 | 降级横幅/只读模式 | `health.storage_state=persist_degraded`（含 DB 可打开但 `quick_check` 失败，或运行期调度器/检查 `state=failed`）；或 L2 `storage_backpressure`（且 `storage_check.write_gate≠checking`）；或过渡窗口 `core_not_ready` | 覆盖条常驻（主工作台上方） | 查看触发源；`app_restart`（confirm:true）；打开诊断导出；**恢复备份（S-06，`data-mode="restore"`；维护例外）**；L2 场景为重试提示；**校验中 `write_gate=checking` 不显示 S-08，显示 S-00；主库校验失败文案“主库校验失败”；调度器监督失败/超时文案“完整性周期检查失败”** | 修复 + 重启后消失；L2 自动消失 | D4、D8、ADR-004/007、ADR-029 §3.5-6、ADR-039 v1.1、**ADR-040 v1.0** | M3-06/M10-10/M10-14（横幅骨架 M2-07 已实现） |
| S-09 | 核心未响应 | UI 15s 无 `health` 响应 | 主区覆盖层 | 重启核心（`app_restart`） | 重启后回 S-00/S-02 | D2、M2-07 DoD4/5 | M2-07（已实现） |
| S-10 | 关于页 | 顶栏/设置页入口 | S-02 → 覆盖层 | 查看版本/线协议版本/数据目录/安全边界声明；Mock-only beta 标记（条件显示）；诊断导出入口 | 「返回工作台」 | D7、§2.1、M2-02M DoD3 | M3-05 |
| S-11 | 文件引用面板（只读） | 常驻（Agent 模式右栏） | S-02 → 右栏 | 查看会话文件/项目文件引用与工作区根路径；添加文件/附加文件夹（`ref_pick`+`artifact_add`）；行内删除（`artifact_remove`） | 常驻；可折叠 | D7/D9、ADR-010 | M3-09 |
| S-12 | 壳级致命页（daemon 启动/握手/初始化/A4/DB 无法打开/checksum/CURRENT/generation/升级失败/回退态） | daemon spawn/`initialize`/预初始化致命；DB 布局工件存在但 `CURRENT` 缺失/损坏、主库 `events` 非空、分片缺失、`shard_id`/`deletion_pending`/`format_version`/`shards_sha256` 非法；**ADR-042：升级/恢复/导入失败、schema too old/too new、rollback marker** | 进程启动 / S-00 | 查看原因/日志路径/数据目录路径；重试；退出；**离线导出诊断**（不依赖 daemon）；**手动移动数据目录说明**（不提供迁移按钮）；**半成品 generation 提示“删除半成品 generation 或重建数据目录”**（`data-reason=db_open_failed` + `data-status=incomplete_generation`）；**ADR-042 新增 `data-reason="upgrade_failed|restore_failed|import_failed|schema_too_old|schema_too_new|rollback_active"`；rollback 显示 `data-status="rollback_active"`；复用 `shell-fatal-*` 按钮** | 重试成功 → S-00/S-02；退出 = 进程结束；rollback → 安装旧版本/`--release-rollback` | ADR-029 v0.4 §3.5/§4.3；**ADR-039 v1.0**；**ADR-042 v0.7**；T13 | M9-07/M10-09/M13-01/02（独立最小 renderer） |
| S-13 | Keychain 重授权/降级提示 | 启动 preflight 失败/旧条目不可读 | S-00 / S-08 / S-09 | 重试授权；备份口令输入；跳过（只读/降级）；查看说明 | 成功回原界面；跳过 → 降级标记 | ADR-029 §5.4；D10/A3；P1-11 | M9-09 |
| S-14 | 工作流管理/运行视图（P2，无画布） | 顶栏/会话操作入口 | S-02 → 覆盖层 | 工作流列表、JSON 定义编辑/校验/导入、运行、运行状态/节点状态、取消/节点重试 | 「返回工作台」 | ADR-031、CP-06/PF-02 | M10-01 |
| S-15 | 外观设置（P2） | 设置页分区 | S-05 → S-15 | 语言（system/zh-CN/en-US）、主题（system/light/dark） | 返回 S-05 | ADR-036、§4#25 | M10-06 |

### 1.2a v0.15/v0.16/v0.17 增补锚点（S-12 / S-13）

| 界面 | data-testid | 关键状态属性 | 文案/行为 |
|---|---|---|---|
| S-12 | `shell-fatal` / `shell-fatal-reason` / `shell-fatal-log-path` / `shell-fatal-data-dir` / `shell-fatal-retry` / `shell-fatal-exit` / `shell-fatal-export-diagnostics` | `data-reason="daemon_start_failed\|handshake_failed\|a4_blocked\|db_open_failed\|schema_checksum_mismatch\|data_dir_locked\|upgrade_failed\|restore_failed\|import_failed\|schema_too_old\|schema_too_new\|rollback_active"`、`data-status="incomplete_generation\|rollback_active"`、`data-result`（导出） | 「核心未能启动」/升级失败/回退态；显示原因/日志路径/数据目录路径；重试/退出；离线导出诊断不依赖 daemon；手动移动说明；半成品 generation 提示删除/重建；rollback 提示安装旧版本/`--release-rollback` |
| S-13 | `keychain-reauth` / `keychain-reauth-reason` / `keychain-reauth-retry` / `keychain-reauth-passphrase` / `keychain-reauth-skip` / `keychain-reauth-notice` | `data-scope="provider\|backup"`、`data-mode="reauth\|passphrase\|degraded"` | 「需要重新授权密钥访问」；重试/口令/跳过（只读/降级）；不删除旧条目 |

> **v0.15（2026-10-26，ADR-029 v0.2 / P1-11）**：新增 S-12/S-13；锚点 20 → **22**；其余文案/布局/锚点不变。S-12 是主 UI 不加载时的壳级页面；S-13 不替代 S-09。
>
> **v0.16（2026-10-26，ADR-029 v0.3）**：S-01/S-01a 标 M9 不可达；S-12 增数据目录路径/手动移动/独立最小 renderer；§5 增 `data_dir_locked` 与 `business_code` 判定顺序；预算续页复用 `history-overflow`/`history-reload`，**不新增锚点组（仍 22）**。
>
> **v0.17（2026-10-26，ADR-029 v0.4 / R6/R10/R11/R13）**：M9 无启动门（A4 致命走 S-12）；状态图去掉 S-01 迁移/S-01a 分支；§5 拆 `startup_blocked`/`sync_dir_blocked`，补 `db_open_failed`（仅 DB 无法打开；`quick_check` 失败走 S-08）与 `schema_checksum_mismatch`；S-08 增恢复备份入口；S-01 信息架构/启动门锚点标 M9 不可达。
>
> **v0.20（2026-11-14，ADR-039 v1.0）**：S-00 增“正在校验数据（x/8，主库校验中/已完成）”；S-06 改为整套 generation 备份/恢复，旧 `single_file` 恢复禁用、附件未随库提示、维护中仅健康/退出可用；S-08 触发排除 `storage_check.write_gate=checking`（校验中显示 S-00，失败才 S-08；主库失败文案“主库校验失败”）；S-12 增 `data-status=incomplete_generation` 与删除/重建提示。**锚点 29/testid 18 不变；不新增 detail testid。**
>
> **v0.21（2026-11-17，ADR-040 v1.0）**：S-00 文案改为“正在校验数据（x/8；已跳过 N 个未变化分片；主库校验中/已完成）”；`contract_version` 缺失/1（旧 daemon）仅显示 x/8，不显示已跳过/不声称全量；S-08 增运行期调度器/检查 `state=failed`（监督失败/超时）触发与“完整性周期检查失败”文案；`health.storage_check` v2 字段（`contract_version`/`planned_shards`/`skipped_shards`/`full_coverage`）只读展示；旧客户端升级/仅支持 v2 由 M10-03 发布门。**锚点 29/testid 18 不变；不新增 detail testid。**

### 1.2b 预算续页 UX（v0.16）

- `messages_page` 首页 `messages` 被预算截断 → `messages_has_more=true`，复用既有 `history-reload` 按钮显示「加载更早消息」；events 补读按不透明 `next_cursor` 续读，自动续读最多 3 帧/交互，之后需用户继续；可取消（`history-reload` 二次点击/`Escape`）。
- `audit_query` 使用 `next_cursor`（与 `offset` 互斥）；`has_more` 含预算截断 → 复用 `history-overflow` 行 + `history-reload`「加载更多」；加载中/结束用 `data-state="loading|end"`。
- 已到最新：`complete=true` 或 `has_more=false` → `history-overflow` 显示「已到最新」；`readback_gap_too_large` 走既有 `history-reload-error` 提示，不做无限重试。
- 任何续页失败必须可见（`data-code`），不得静默丢历史。**不新增锚点组（保持 22）**；仅扩展 `history-overflow`/`history-reload` 的 `data-stream`/`data-has-more`/`data-code`。

**不可达界面（P0 明确无入口）**：审计查询、终端、工作流画布、适配器安装、会话搜索、主题切换、账号/云同步。见 §8。

### 1.3 导航与返回规则

- 覆盖层视图**不卸载**主工作台状态（会话、草稿、事件订阅保持），返回时恢复原滚动位置与焦点。
- 覆盖层内 `Esc` = 返回工作台（恢复进入前焦点）；`Tab` 焦点圈定在覆盖层内（`role="dialog"` + `aria-modal="true"`，仅覆盖层视图使用模态语义）。
- 权限审批卡与降级横幅**不使用模态语义**（不夺焦点），以保证 D9/Proma 参考的「审批期间输入可用」。
- **M9：无启动门**（A4 致命走 S-12；`startup_*` 不暴露）。历史 P0 启动门（S-01/S-01a）期间除 `startup_*`/`app_exit` 外业务命令不可达仅保留为后续迁移定义，M9 不可达。

---

## 2. 主工作台线框

### 2.1 整体线框（目标形态，M3-03 起）

```
┌────────────────────────────────────────────────────────────────────────────────────┐
│ 顶栏  Aether   │ 会话：<标题> [空闲]  run：无进行中   │ ●Claude Code ●Codex ○DSH     │
│                                                      │ 存储:正常  待审批:1  设置 关于 │
├────────────────────┬──────────────────────────────────────────────┬────────────────┤
│ 左栏 18rem          │ 中栏（自适应，最小 28rem）                     │ 右栏 20rem      │
│ ┌ 会话 ──────────┐  │ ┌ 状态条 ──────────────────────────────────┐ │ ┌ 运行时 ────┐ │
│ │ [+ 新建会话]    │  │ │ 会话状态 · run 状态 · [中断] · 已受理#A1 │ │ │ Claude Code│ │
│ │ ─ 运行中 (2)    │  │ └──────────────────────────────────────────┘ │ │ ready      │ │
│ │ │ 会话A   ●    │  │                                              │ │ Codex      │ │
│ │ │ 会话B   ●    │  │ ┌ 消息流（虚拟滚动，锚定底部）────────────┐ │ │ degraded   │ │
│ │ ─ 等待审批 (1)  │  │ │ [你] 用户气泡（纯文本）                  │ │ │ crash_loop │ │
│ │ │ 会话C   等待  │  │ │ [助手] Markdown + 代码高亮               │ │ │ [重试][启用]│ │
│ │ ─ 失败 (1)      │  │ │  ┌ 工具卡片（折叠/展开）──────────────┐  │ │ └────────────┘ │
│ │ │ 会话D   失败  │  │ │  │ fs.write · 完成 · 120ms       ▸   │  │ │ ┌ 权限待办(1)┐ │
│ │ ─ 其他          │  │ │  └────────────────────────────────────┘  │ │ │ 会话C       │ │
│ │ │ 会话E         │  │ │ [助手] 流式…（生成中…）                  │ │ │ fs.write    │ │
│ │ └────────────────┘  │ └──────────────────────────────────────────┘ │ │ [查看]      │ │
│ │ ┌ 运行时 ────────┐  │ ┌ 审批卡（非模态，仅当前会话有 pending 时）┐ │ └────────────┘ │
│ │ │ ○ Claude Code  │  │ │ fs.write · 工作区内文件写入              │ │ ┌ 诊断 ──────┐ │
│ │ │ ○ Codex        │  │ │ 原始：D:\ws\a.txt                        │ │ │ 容量:正常   │ │
│ │ │ ○ DSH          │  │ │ 规范化：D:\ws\a.txt（一致）              │ │ │ [导出诊断]  │ │
│ │ └────────────────┘  │ │ [仅本次允许][本会话允许][拒绝] 剩余 287s │ │ └────────────┘ │
│ │ 标题[____]          │ └──────────────────────────────────────────┘ │ ┌ 文件(只读)┐ │
│ │ 模型[____]          │ ┌ 输入区 ──────────────────────────────────┐ │ │ 会话文件 2 │ │
│ │ [新建会话]          │ │ textarea（Ctrl+Enter 发送）              │ │ │ 项目文件 0 │ │
│ │                     │ │ 模型: deepseek-v4-pro（会话级，只读）     │ │ │[添加][附加]│ │
│ │                     │ │                        [发送]  [中断]    │ │ └───────────┘ │
│ │                     │ └──────────────────────────────────────────┘ │                │
└────────────────────┴──────────────────────────────────────────────┴────────────────┘
```

**断点规则**（窗口 1280×800，min 960×640，D1）：

> 右栏分区（ADR-010）：运行时状态 → 权限待办 → 文件引用面板（只读，§2.6）→ 诊断入口；文件面板为 S-11（M3-09）。

**标签页 / 分屏（P1，M7-04；UI-01 完整、设计 §2.3「多视图」、§4#20）**

```
顶栏（不变）
├─ 标签栏（`workbench-tabs`）────────────────────────────────────────────┐
│ [会话A ×] [会话B × ●运行中] [会话C × 等待审批] …            [分屏]     │
└────────────────────────────────────────────────────────────────────────┘
├─ 左栏 18rem ─┬─ 主窗格（聚焦标签；`pane-primary`）─┬─ 右栏 20rem ─┐
│ 会话列表/运行时│  消息流 + 输入区（P0 形态不变）      │ 运行时/权限/… │
│               ├─ 分屏第二窗格（`split-pane`；同一会话不得占两窗格）─┤
```

- **标签**：点击左栏会话项或新建会话即打开（或聚焦）标签；点击标签切换聚焦会话；`session-tab-close` 仅关闭视图，**不删除会话**（删除属 M7-07）；关闭聚焦标签 → 聚焦相邻标签；关闭分屏标签 → 分屏关闭；关闭全部标签 → 空态（左栏列表仍可用）。
- **分屏（双窗格）**：`split-toggle` 开启后，另一个已打开标签进入右窗格（主窗格 = 聚焦标签）；聚焦分屏窗格会话时两窗格对调；一次只支持两个窗格（不做 >2 窗格/窗口拆分）。分屏窗格含独立消息流与输入区，事件视图按会话隔离（EventStore 按 `(session_id, seq)` 分会话存储，不串流/不重复渲染）。
- **后台会话状态角标（DoD4）**：标签显示 `data-status` = M3-12 分组 id；运行中/等待审批/失败三组渲染 `session-tab-badge`（`data-group` 同值；其他组不渲染，口径同 §2.2「空组隐藏」）；`data-background=true` 表示该标签未显示在任何窗格。
- **布局持久化**：标签顺序/聚焦会话/分屏会话持久化于 settings 键 `ui.layout`（ADR-018 附录 A-6：JSON 对象字符串 ≤64KiB，缺省 `"{}"`）；重启恢复；损坏（非法 JSON/形状/版本）回退默认布局（空标签、无分屏）。

| 宽度 | 布局 |
|---|---|
| ≥1280px | 三栏：18rem / 自适应 / 20rem；分屏时中栏内并排两窗格 |
| 960–1279px | 两栏：18rem / 自适应；右栏折叠为顶栏「状态」按钮打开的抽屉（overlay，Esc 关闭） |
| <960px | 不出现（窗口最小宽度 960） |

### 2.2 左侧会话列表区

- **分组方式（P0 默认）**：按会话状态分组，固定组序：`运行中`（running/creating）→ `等待审批`（waiting_permission）→ `失败`（failed）→ `其他`（idle/completed/cancelled）；组内按 `updated_at` 倒序。空组隐藏。
- **状态指示（线条语言）**：列表项左侧 3px 竖线着色（运行中=accent 且带脉冲点、等待审批=warning、失败=danger、其他=透明/弱边框）+ 右侧小字状态标签；不使用大色块徽标。颜色见 §6.4。
- **交互**：
  - 切换：点击列表项 → 激活态（边框 + 背景提升），加载该会话消息基线（`messages_page` 最近一页）；**M7-04 起同时打开/聚焦对应标签**（标签语义见 §2.1）。
  - 新建：表单（标题输入 ≤256 字符、模型输入（自由文本兜底；选中 provider 后必填）、运行时单选、**供应商选择 + 模型选择**）→ `session_create` → 立即入列表并选中；T1 埋点锚点保留（`create-latency-ms`）。**供应商/模型选择（M7-10 / ADR-028 v0.9，三运行时均显示，不依赖 hello/ready）**：选项来自启用 provider（按运行时协议过滤；**自动路由时按“至少一个候选运行时支持该协议”过滤**）；默认值来自 settings `ui.provider_selection`（按 runtime 预填，**预填视为已选**）；成功创建后写入记忆；**三官方运行时选中 provider 后 `model` 必填（从该 provider 启用模型选择或手动输入且后端校验归属）**；无有效选择（无记忆/失效/未选模型）时创建按钮禁用 + `provider-required-notice`（`data-field="provider|model"`）；锚点 `session-provider-select`（`data-context="create"`）/ `provider-required-notice`。
  - 重命名/删除：**不设计**（D7 命令面无 rename/delete；`session_dispose` 仅关闭不删除）→ 见 §9。
  - 运行中会话置顶于「运行中」组内并显示脉冲点（Hermes 参考；`prefers-reduced-motion` 下降级为静态点，见 §6.7）。
- **运行时选择器**（UI-02）：仅列出官方注册运行时（含 Mock，仅测试构建）；展示 `status` 徽标 + `status_reason` + 能力徽标（`runtimes_list.capabilities` = `hello` 上报能力 ∪ **核心静态表**；三官方运行时 `multi_provider` 始终显示）；`disabled` 运行时不可选（不可创建会话，M3-03 DoD3）。
- 依据：UI-01/02、M3-02、M3-03。

### 2.3 中间消息流区

- **消息气泡**：`messages.role` 四类：
  - `user`：左对齐，纯文本渲染（不解释 Markdown，预格式保留换行；M3-02 现状）。
  - `assistant`：左对齐，Markdown 子集（标题/列表/引用/行内码/代码块/链接），代码块高亮；**禁止原始 HTML**（无 `dangerouslySetInnerHTML`）；链接仅放行 `http(s)`，点击转交系统浏览器（D7 `on_navigation` 兜底）。
  - `system`：居中弱化小字（如「会话已恢复（Mode R）」「原生上下文可能丢失（Mode N）」——重放语义由 M1-11 结论决定，ADR-005）。
  - `tool`：不渲染为独立气泡；按 `run_id`/工具调用 id 并入对应工具调用卡片；无法关联时渲染为折叠的「工具输出」卡片。
- **工具调用卡片**：折叠态 = 工具名 + 状态 + 耗时/elapsed；展开态 = 参数（脱敏后）+ 输出 live tail/preview + 「查看完整输出」artifact 入口；`tool.output_delta` 实时刷新，每工具 1MB 后采样；`output_ref` 可打开完整 artifact；导出/恢复后不可用显示「输出不可用」；`started` 时若该工具调用在等权限，显示「等待审批」并与审批卡联动；**无 2h 警告**；详情见 §4.2。
- **思考块（ADR-043 v0.2）**：assistant 消息可挂折叠思考区块；默认折叠；标题按 fidelity 显示「思考」（raw）/「思考摘要」（summary）/「思考不可用」（omitted）；展开显示 `message.reasoning_delta` 拼接/`message.completed.reasoning`；omitted 无展开；不做 LLM 摘要；不进入工具 artifact。与 §2.4 的「思考深度」滑块不是同一功能。数据属性：`message-bubble[data-reasoning-state="collapsed|expanded|unavailable"]`、`[data-reasoning-fidelity="raw|summary|omitted"]`；复用 `message-bubble`，不新增 testid。
- **虚拟滚动与锚定规则**（D8 帧级批处理；M3-02 DoD4 帧预算）：
  1. 距底部 <48px 视为「贴底」；贴底时新事件/`message.delta` 自动滚动到底部；
  2. 用户上滚超过 48px 后**暂停自动滚动**，出现「有新消息 ↓」浮动按钮；点击回底并恢复自动滚动；
  3. 流式 delta 更新不得使已渲染项的视口位置跳变（以行项 key + 锚点项 offset 补偿）；
  4. 切换会话：默认滚动到底部（P0 不记忆阅读位置）；
  5. 16ms 合并渲染（D8），不得逐事件 flush。
- **空态/错误态**：
  - 无会话：`请选择或新建会话`；
  - 会话无消息：`暂无消息`；
  - 无可用运行时：`无可用运行时（适配器注册随打包里程碑落地）`（M3-02 现状文案）；
  - 历史加载失败：`历史加载失败：{message}` + `重试`（重试 = 重新调用 `messages_page`，不新增命令）；
  - 缺口 >10k：`history-overflow` 提示（M3-01 DoD2，文案见 §5）。
- 依据：D4/D7/D8、附录 B、M3-02、M3-03。

### 2.4 底部输入区

- **文本输入**：`textarea`，Enter 换行、`Ctrl/Cmd+Enter` 发送（M3-02 现状）；草稿为会话级客户端状态（切换会话保留，不落库）。
- **发送/中断**：
  - 发送可用条件：有激活会话 且 非 `persist_degraded` 且 运行时可用 且 草稿非空；
  - 运行中发送：第 1 条 → `queued=true` → 显示「已进入等待队列」（与「已受理」区分）；等待队列已满 → 服务端 `session_busy` → 草稿保留 + 提示，按钮禁用至当前 run 终态（D8 run 串行）；
  - 中断：仅当 `activeRunId != null` 或会话 `running` 时可用（M3-02 现状）；点击 → `session_interrupt` → 等待 `run.cancelled` 事件；按钮进入 pending 态（防重复点击）。
- **模型展示**：会话级模型（`session_create.model`，UI-05）以只读 chip 显示；**运行期不支持切换**（无 update 命令）——见 §9。
- **模型选择器与手动输入共存（M3-11 前置登记，2026-09-30；ADR-010 §5-9）**：
  1. **输入区模型选择器**（`model-selector`）从**启用供应商的启用模型**派生（分组 + 搜索；M3-11 落地）；选择结果写入与 `session-model-input` **同一草稿字段**，经既有 `session.create.model` 透传（UI-05 路径不变）；
  2. **手动输入保留**：新建会话表单的 `session-model-input`（自由文本）**不移除、不改名**（UI-05 验收锚点）；选择器与手动输入二者均作用于新建会话，手动输入为选择器的无配置兜底路径；
  3. **空态**：选择器无可用模型（播种内置供应商默认 `enabled=0` 且无模型的新装态）时显示原型空态文案「没有可用的模型 / 请先在「设置 → 模型与供应商配置」中启用供应商和模型」，**不阻断**手动输入；
  4. **失效回退**：已选模型随供应商/模型停用而从选择器消失时，回退到首个可用模型（无可用模型则清空）；此前未选择过则保持空选择（不自动为新建会话预选模型）；
  5. **不匹配校验**：P0 无「供应商记录 → 适配器消费映射」（ADR-010 决策 3 边界/P1 另立 ADR），选择器**不按 runtime 过滤、不做模型与 runtime 的匹配校验**；模型串仅经既有 `session.create.model` 透传。
- **Grok Build 模型/登录（v0.24，ADR-046）**：新建会话选择 `grok-build` 时隐藏供应商选择，显示运行时级模型选择器 `grok-model-picker`（`grok-model-select` 含 `Auto`；`grok-models-refresh`）；模型来自 `runtime_models_fetch`，失败保留 `session-model-input` 手动兜底并显示 `grok-model-error`（`data-code`）。未登录时显示 `grok-auth-login`；登录返回 URL/设备码时显示 `grok-auth-hint`。SSH 工作区必须携带 `workspace_id`，在远端执行登录/取模型。Grok 不使用 Aether provider：`provider_state=missing`、`model_state=active`（模型非空）。CLI 缺失/未登录在运行时面板分别显示 `runtime-grok-install-hint` / `runtime-grok-auth`（`data-state=authenticated|unauthenticated|cli_missing|unknown`）；本轮不自动安装。
- **思考深度（ADR-010）**：输入区 5 档滑块（关闭/低/高/极高/最大，默认「高」）；运行时未声明 `thinking_depth` 能力时置灰 + tooltip「当前运行时不支持思考深度」；值随 `session_create`（会话级）/ `session_send`（本次 run 覆盖）透传；运行期只读语义与模型一致（无 update 命令）；核心警告（`thinking_depth_unsupported`）为同步判定路径兜底（延迟判定以生效值回显为准）。
- **权限模式选择器（三档，ADR-014 决策 3 / M6-01 DoD8）**：
  - **位置与锚点**：输入区工具条（与模型 chip / 思考深度滑块同排）常驻；容器锚点 `permission-mode-selector`（`data-mode`）、选项锚点 `permission-mode-item`（同属性 `data-mode`；三档取值登记见 §7.3）；
  - **档位（与运行时同名同序）**：`read_only` = 仅查看 / `workspace_write` = 工作区内修改（**缺省**）/ `danger_full_access` = 完全权限；档位**约束「写的作用域」、不约束读**（区外 `fs.read` 三档均放行，ADR-014 附录 B）；
  - **会话级参数**：随 `session_create`（可选 `permission_mode`）/ `session_permission_mode_set` 生效，`SessionSummary` 回显；档位变更入审计；
  - **常驻边界声明**（锚点 `permission-mode-boundary`；R14：弹层内**常驻一行**、不随档位切换而消失；文案为 ADR-014 附录 F-3 定稿）：
    > 「档位由核心权限门与本机运行时沙箱共同执行。权限门只约束经协议上报的工具调用；适配器进程内行为（含其自身执行的命令）不受本门约束（信任级，非沙箱）。『完全权限』= 运行时可读写任意路径、执行命令与联网；『仅查看／工作区内修改』档**本门**不开放命令与网络通道（适配器进程内行为不受本门约束）。」
  - **投影与生效时机**：档位**投影为适配器启动参数**（映射见 ADR-014 附录 C-3；M7-06 DoD1 实测断言），**仅新会话生效**（**在途会话保持原沙箱参数**，R12）；
  - **禁用态与升权**：无激活会话时选择器禁用 + 空态提示；`deny` 类决议**不呈现 allow 按钮**、不提供 UI 升权后门；降级（如顶档 → `read_only`）后既有 `session`/`always` 授权按新档位重新求值、`pending` 票据不被追溯改写（ADR-014 附录 B 不变量 5/9）；
  - **文案纪律**（C6 延伸）：不得出现「完全权限仍无终端/网络通道」式表述（ADR-014 附录 B 不变量 12；信任级边界见设计 §2.1 第 4 条）。
- **暂停/恢复（P1，ADR-017 / M7-03）**：会话操作区提供暂停/恢复入口（锚点 `session-pause-toggle`；运行时未声明 `pause_resume` 或连接未就绪时置灰 + `pause_unsupported`）；常驻语义声明：「暂停 = 中断当前回复并冻结会话；恢复 = 重放被中断的输入（原生会话上下文保留，Mode R）；暂停不承诺保留未完成的生成内容」；`paused` 态发送与 `run_retry` 被拒绝（`session_paused`，恢复后解除）。
- **供应商/模型只读（P1，M7-10 / ADR-028 v0.9）**：当前会话 provider 停用/删除时，历史消息可查看；输入框保留草稿但发送禁用；提示「该供应商已停用或删除，当前会话只读：历史消息可查看，不能发送新消息。」（锚点 `session-provider-readonly`）；**不自动切换 provider、不自动清空记忆**；**不中止当前在途 run，`session_interrupt` 可用**；旧会话（无 `provider_id`）显示重选入口（复用 `session-provider-select`，`data-context="reselect"`）；**model 空/失效/不属于 provider 时显示“补选模型”入口（一次性）；但 `provider_state=invalid` 时只读，禁用所有补选（含 model）**；补选需适配器准备成功，失败不持久化、保持只读；仍拒绝 `session_send`（补选前）、`run_retry`、`session_resume`。**补选命中在途 run → `session_busy`，UI 使用补选专用文案「当前任务仍在运行，暂不能补选供应商/模型，请等当前任务结束后重试。」，不复用队列满文案、不排队。**
- **禁用态矩阵**：

| 场景 | 输入框 | 发送 | 中断 | 提示位置 |
|---|---|---|---|---|
| 正常 idle | 可用 | 可用（草稿非空） | 禁用 | — |
| run 运行中 | 可用 | 可用（进队列） | 可用 | 「已进入等待队列」回执 |
| 等待队列已满 | 可用（草稿保留） | 禁用 | 可用 | composer 下方 `session_busy` 提示 |
| `persist_degraded` | 可用（草稿保留） | 禁用 | 禁用（在途已 cancelled） | S-08 横幅 + 按钮旁说明 |
| `storage_backpressure`（L2） | 可用 | 禁用（服务端拒绝新 run） | 依 run 状态 | composer 内联提示 |
| 运行时 `disabled/degraded` | 可用 | 禁用 | 禁用 | 运行时徽标 + 空态说明 |
| 会话 `paused`（P1，ADR-017） | 可用（草稿保留） | 禁用（`session_paused`；恢复后解除） | 禁用 | 状态条 `paused` 提示 + `session-pause-toggle` |
| 供应商/模型失效（P1，M7-10） | 可用（草稿保留） | 禁用（只读/待补选） | 可用（仅当前在途 run） | 状态条 + `session-provider-readonly`；model 失效显示补选入口；补选遇在途 run 显示补选专用 `session_busy` 文案 |
| 无激活会话 | 禁用 | 禁用 | 禁用 | `请选择或新建会话` |

- 依据：D8、D4、M3-02、M3-06、M3-03。

### 2.5 顶部/侧边状态区

- **顶栏（合并现有状态条 + HealthMonitor + EventBridgeIndicator）**：
  - 左：应用名 + 当前会话标题 + 会话状态 chip + **当前供应商/模型状态**（`session-provider-current`；`data-provider-id`；`data-state` = active/invalid/readonly；`data-model-state` = active/invalid（停用/删除/不属于）/missing；provider 空时 model 在任一启用 provider 中**存在且启用** → active，否则 invalid）；
  - 中：run 状态（无进行中 run / run 运行中 / 等待审批 / 最近终态）；
  - 右：运行时紧凑徽标组（每运行时一个点 + 名称缩写，hover 显示 `status_reason` 中文释义与最近变更时间，点击打开右栏运行时面板）、存储状态（`normal` 时弱化显示，异常时强调并可点击定位横幅）、待审批计数徽标（点击切到对应会话并聚焦审批卡）、`设置`/`关于` 入口；
  - `event-bridge-status`（M3-01 调试指示）移入设置/诊断页，不再出现在主界面（避免用户困惑）。
- **右栏（S-03/S-04/S-11）**：运行时状态面板 + 权限待办 + 文件引用面板（只读，ADR-010，§2.6）+ 诊断入口四分区；右栏在 <1280px 折叠为抽屉。
- **待审批计数来源**：事件流 `permission.requested/resolved` 增量维护 + 打开右栏时 `permissions_pending` 全量校准（不新增轮询）。
- 依据：D5/D9、M2-07、M3-01、M3-03。

### 2.6 右栏文件引用面板（S-11，ADR-010 / M3-09）

- **只读引用**：子 tab「会话文件」（`kind=file`）/「项目文件」（工作区根路径 + `kind=directory`，不递归）；添加文件/附加文件夹经 `ref_pick` → `artifact_add`；行内删除经 `artifact_remove`；搜索仅过滤当前列表；
- **不列目录、不展开文件树、不预览/编辑内容、不读文件字节**；引用路径 canonicalize 后落 `artifacts` 表（跨重启保留）；`改动` tab 无入口；
- **引用 ≠ 预授权**：Agent 读取仍走 `fs.read` 权限门、写入仍走 `fs.write` 审批（D9 不变）；「附加文件夹」不调用 `workspace_set`（工作区绑定仍由 M3-08 承接）；
- 错误呈现：`artifact_path_rejected` 提示路径不可用 + 原因（§5）；`builtin_provider_undeletable` 等供应商错误见设置覆盖层（ADR-010 决策 3）；
- 思考深度滑块见 §2.4；供应商配置页为设置覆盖层内页面（原型 renderModels/renderProviderForm），模型选择器见 §2.4/§9 Q2。

### 2.7 P2 协作底座界面（M10，无画布）

- **子 Agent 树（UI-03，M10-02/ADR-032）**：右栏或会话头部可展开「子 Agent」分区；根为当前会话，子节点按 `depth` 缩进，显示 role/status/verdict；点击进入子会话；父会话提供结果卡（accept/reject/rerun）；`auto_inject` 显示「已回注」，`hold_for_approval` 显示「待处理」。不实现群聊/@mention。
- **工作流管理/运行视图（S-14，M10-01/ADR-031）**：工作流列表（名称/版本/模板/最近运行）、JSON 定义编辑器（校验/保存/导入）、运行视图（节点状态/attempt/错误/取消/节点重试）；**无画布/连线/拖拽**；不实现模板库（P4 画布）。
- **多模态附件（M10-05/ADR-035）**：输入区附件条（粘贴/拖拽/文件选择）、缩略图/预览/删除/重试；单条 ≤8、≤10MiB；不支持运行时/模型置灰或警告；不静默丢弃。
- **外观设置（S-15，M10-06/ADR-036）**：语言 system/zh-CN/en-US；主题 system/light/dark；运行期切换，不重启；文案/颜色走 key/token。
- **导入（S-06，M10-04/ADR-034）**：选择 JSONL → 预览/警告 → 导入进度/取消 → 结果；维护窗口内只读；失败不改变既有数据。

---

## 3. 关键状态流转图

### 3.1 应用启动序列（D2 + A4 + ADR-006/007）

```mermaid
flowchart TD
  A[进程启动] --> B{单实例锁}
  B -- 已有实例 --> B1[聚焦已有窗口<br>第二进程退出]
  B -- 获得锁 --> C[数据目录检测 A4]
  C -- 命中同步盘 --> X[S-12 致命页<br>退出/重试/离线诊断]
  C -- 通过 --> F[DB 打开]
  F -- 无法打开 --> X
  F -- 打开成功 --> I[initialize 握手]
  I --> Q{PRAGMA quick_check}
  Q -- 失败 --> SM[S-08 只读安全模式<br>persist_degraded + 导出/备份]
  Q -- 通过 --> H[孤儿清理 D5 三条件]
  H --> J[适配器预热 cold→starting]
  SM --> K[UI ready 握手]
  J --> K
  K --> L[S-02 主工作台]
  J -. 过渡窗口 .-> M[业务命令 core_not_ready<br>M9 无 startup_* 入口]
  M --> K
```

> **M9 不可达**：S-01（迁移）/S-01a（`blocked_error`）仅保留为后续迁移定义；M9 的 A4 走 S-12，`quick_check` 失败走 S-08。

### 3.2 运行时状态（D5 + D8 + ADR-002/004/008）

```mermaid
stateDiagram-v2
  [*] --> cold: 注册
  cold --> starting: 预热 / runtime_enable
  starting --> ready: initialize 握手成功
  starting --> disabled: start_failed / handshake_timeout
  starting --> disabled: version_mismatch（应用码 1003，ADR-002/008）
  cold --> disabled: untrusted（非官方清单，§2.1）
  cold --> disabled: 用户禁用 runtime_disable（user_disabled）
  ready --> disabled: 用户禁用 runtime_disable（先转移、后终止）
  degraded --> disabled: 用户禁用 runtime_disable
  ready --> degraded: storage_backpressure 隔离（D8 熔断）
  degraded --> starting: 队列回落 ≤1024 且持续 30s（自动解除）
  starting --> ready: 重启成功
  ready --> starting: 心跳连续 3 次失败 / 崩溃自愈重启
  starting --> disabled: 60s 内 ≥5 次崩溃（crash_loop）
  disabled --> cold: runtime_enable（人工；crash_loop / user_disabled / 修复后）
  disabled --> starting: runtime_retry（仅 disabled + start_failed）
  note right of disabled
    untrusted / version_mismatch
    禁止直接启用：必须先修复
    清单 / 版本（D5、ADR-008）
  end note
```

UI 呈现规则：

| 状态 + reason | 顶栏徽标 | 右栏面板 | 可执行操作 |
|---|---|---|---|
| `cold` | 灰点 + 「未启动」 | 状态行 | 无（等预热/配置） |
| `starting` | 脉冲点 + 「启动中」 | 状态行 | 无 |
| `ready` | 绿点 + 「就绪」 | 能力徽标列表 | 可用于新建会话 |
| `degraded` + `storage_backpressure` | 黄点 + 「降级·存储背压」 | 说明「队列回落 ≤1024 持续 30s 自动恢复」 | 无（自动解除） |
| `disabled` + `start_failed` | 红点 + 「已禁用·启动失败」 | stderr 尾 50 行摘要 | `重试`（runtime_retry） |
| `disabled` + `handshake_timeout` | 红点 + 「已禁用·握手超时」 | 说明 | `重新启用`（runtime_enable） |
| `disabled` + `crash_loop` | 红点 + 「已禁用·崩溃循环」 | 「60s 内 5 次崩溃」 | `重新启用`（runtime_enable） |
| `disabled` + `version_mismatch` | 红点 + 「已禁用·版本不匹配」 | 版本对照 + 升级提示 | 禁用态说明，无启用按钮 |
| `disabled` + `untrusted` | 红点 + 「已禁用·未受信任」 | 白名单说明（P3 前仅官方） | 无 |
| `disabled` + `user_disabled` | 灰点 + 「已禁用·手动」 | 说明「已由用户禁用；会话与数据保留，重新启用后可继续或重放」 | `启用`（`runtime_enable`）；开关（`runtime-toggle`） |

> **配色分色注（ADR-015，复审 N5）**：§4.4「`disabled` = 危险红」为故障类统一口径；ADR-015 引入 `user_disabled`（非故障）后按 reason 分色——`user_disabled` = 灰点（非危险色）/ 故障类（`start_failed` / `handshake_timeout` / `crash_loop` / `version_mismatch` / `untrusted`）= `--ae-danger` 红；§4.4 表与 §6.4 色 token 说明按此同步。

> **供应商/模型回显（ADR-028 v0.9）**：会话头当前供应商/模型见 §2.5（`session-provider-current` + `data-model-state`）；供应商停用/删除后的只读态与 `send/retry/resume` 拒绝、`session_interrupt` 可用见 §2.4/§3.3；model 空/失效/不属于补选见 §2.4/§5.1；provider 空时 model 在任一启用 provider 中**存在且启用** → active，否则 invalid。

### 3.3 run 生命周期与会话状态（D8 + D9 + M2-01）

```mermaid
flowchart TD
  subgraph SESS["会话状态 sessions.status"]
    I[idle] -->|session_send 受理| RU[running]
    RU -->|permission.request ask| WP[waiting_permission]
    WP -->|允许 once/session| RU
    WP -->|拒绝 / 300s 超时 deny| RU
    RU -->|run 终态| T[completed / failed / cancelled]
    T -->|可继续发送| I
  end

  subgraph RUNS["run 状态 runs.status"]
    N[无 run] -->|session_send 第 1 条| Q[queued]
    Q -->|前序 run 终态| R[running]
    R -->|run.completed| OK[succeeded]
    R -->|run.failed / 120s 断流| FAIL[failed]
    R -->|session_interrupt| CAN[cancelled]
    Q -->|session_interrupt 取消等待| CAN
    R -->|persist_degraded 在途取消| CAN
  end

  R -. 运行中再发送 .-> Q2[等待队列 1 条<br>ack queued=true]
  Q2 -. 再发送 .-> BUSY[拒绝 session_busy]
  WP -. 会话等待期间 run 仍为 running .-> R
```

要点：同一会话同时仅 1 个 run（D8）；权限等待只改变**会话**状态，不改变 run 状态；`paused` 在 P0 不可达（§4#22）；`timeout` 终态（DDL 枚举）按「失败」呈现，文案见 §5。

- **供应商/模型失效只读（P1，M7-10 / ADR-028 v0.9）**：provider 停用/删除后 `provider_state=invalid`，会话进入只读；`session_send`/`run_retry`/`session_resume` 拒绝；历史消息可查看；当前在途 run 不中止且 **`session_interrupt` 可用**；**不自动切换 provider**。**UI 优先级：provider 失效 → 只读，禁用所有补选（含 model）**；仅 provider 有效且 model 空/失效/不属于时，才显示一次性 `session_send.model` 补选；`model_state=active` 的判定在 provider 空时按“model 在任一启用 provider 中**存在且启用** → active，否则 invalid”，选中 provider 后按归属复核；旧会话无 `provider_id` 为 `provider_state=readonly`，通过 `session-provider-select`（`data-context="reselect"`）补选 provider（必要时 model）并持久化后恢复；适配器准备失败不持久化、保持只读；补选仅在空闲/无在途 run 时允许，有在途 run → `session_busy`。

### 3.4 存储降级（D4 + D8 + ADR-004）

```mermaid
stateDiagram-v2
  [*] --> normal
  normal --> persist_degraded: 连续 3 次写事务尝试失败（含首次）/ 剩余空间 <500MB / quick_check 失败
  persist_degraded --> persist_degraded: 修复外部条件（状态不变，无热恢复）
  persist_degraded --> normal: 修复外部条件 + 重启核心 + 启动自检通过
  note right of normal
    写队列 >4096（L2）= 临时背压：
    拒绝新 run（storage_backpressure），
    回落 ≤1024 自动恢复；不改变存储状态。
    适配器隔离为 degraded+storage_backpressure，
    回落 ≤1024 持续 30s 自动解除（D8）。
  end note
```

降级期 UI 行为（D4 强制语义）：

1. 横幅（S-08）`role="alert"` 常驻：标题「存储已降级为只读」+ 触发源 + 「写入与新任务已停止；运行中的任务已中断」+ 恢复引导（修复磁盘/目录/权限 → 重启应用）；
2. 发送入口禁用、`session_send`/新 run 全部拒绝（命令返回 `persist_degraded`）；
3. 在途 run 由核心置 `cancelled` → 消息流显示「已中断（存储降级）」+ `重试`（修复后可用）；
4. 读查询、备份/导出（可到外部路径）、诊断导出保持可用；
5. 恢复引导仅提供 `app_restart`（confirm:true）入口；**不提供任何「一键恢复/热恢复」按钮**（C8）。

---

## 4. 组件状态矩阵

### 4.1 消息气泡

| 角色 | 状态 | 视觉 | 交互 | 依据 |
|---|---|---|---|---|
| user | 已发送（唯一正常态） | 左侧 3px accent 线；纯文本；`data-role=user` | 可选中复制；不折叠 | M3-02 现状 |
| user | 发送中（乐观） | 半透明 + 「发送中…」小字 | ack 失败 → 移除气泡 + 恢复草稿 + 错误提示 | D7 ack 快路径 |
| assistant | streaming | `data-streaming=true`；「生成中…」指示；`aria-busy=true` | 不可编辑；delta 按 16ms 合并 | D4/D8 |
| assistant | 完成 | `data-streaming=false`；终稿以 `message.completed` 为准 | 复制、代码块滚动 | D4 |
| assistant | 思考块（ADR-043 v0.2） | 折叠态标题按 fidelity；默认折叠；`data-reasoning-state`/`data-reasoning-fidelity` | 展开/折叠；omitted 无展开 | ADR-043 |
| assistant | 失败 | 左侧 3px danger 线 + 「运行失败：{code/message}」+ `重试` 按钮（`run_retry`） | 重试仅终态 run 可用 | ADR-004、M3-06 |
| assistant | 已中断 | 灰化 + 「已中断」标签 + `重试` | 同上 | M2-05、M3-06 |
| system | 信息/恢复 | 居中、弱色、小字（如「已用原生会话恢复（Mode R）」/「原生上下文可能丢失（Mode N）」） | 无 | ADR-005 |
| system | 错误（`error` 事件，`recoverable=false`） | 居中 danger 卡片：`{code}` + 文案 + 建议操作（§5） | 按 §5 提供入口（如重启/导出） | 附录 B、D4 |
| tool | — | 不渲染独立气泡，并入工具卡片 | 见 §4.2 | 附录 B |

### 4.2 工具调用卡片

| 状态（`tool.call_*`） | 折叠态 | 展开态 | 交互 |
|---|---|---|---|
| `started` | 工具名 + 「运行中」脉冲点 + elapsed/参数摘要 | 参数（脱敏）全文；输出区 live tail（`tool.output_delta`）/「等待输出」 | 点击/Enter 展开；`aria-expanded` |
| `started` + 权限等待 | 工具名 + 「等待审批」warning 徽标 | 参数 + 「等待用户决议」 | 与审批卡联动（同 `requestId`） |
| `completed` | 工具名 + 「完成」+ `durationMs` | 参数 + 输出 preview（首尾/采样）+ 「查看完整输出」artifact；不可用显示「输出不可用」 | 展开/折叠；打开 artifact |
| `failed` | 工具名 + 「失败」+ 错误码（如 `denied`/`timeout`） | 参数 + 错误详情 + 失败输出 preview/完整 artifact | 展开/折叠；打开 artifact |
| 关联不到事件的 `tool` 角色消息 | 「工具输出」折叠卡 | 文本 preview/artifact | 展开/折叠 |

约束：参数按 D4/附录 B 为「已脱敏」；工具输出 artifact 64MB 环形、滚动覆盖不提示、30 天 TTL、不进导出/备份/诊断；`tool.output_delta` 每工具 1MB 后采样，artifact 为准；**不显示 2 小时警告**；卡片不提供「重新执行」入口（无命令面；重跑走 `run_retry`）。

### 4.3 权限审批卡（S-03）

| 状态 | 视觉 | 可用操作 | 依据 |
|---|---|---|---|
| `pending` | warning 边框卡片，非模态；标题「权限请求」；字段：会话、`resource:action`、**原始 target 原文**、**规范化结果**（并排对照，一致时标注「规范化后一致」）、原因、剩余倒计时（300s） | `仅本次允许`（once）、`本会话允许`（session）、`拒绝`（deny） | D9、附录 C |
| `resolved` | 弱化结果态（保留在消息流/右栏历史）：`已允许（本次/本会话）` 或 `已拒绝` + 时间 | 无（只读） | D9 |
| `timeout` | 弱化 + `已超时自动拒绝（300s）` | 无（只读） | D9 |

规则：
- 同一会话同时最多 1 个激活卡；其余排队显示「还有 N 条排队」（D9）；
- 卡出现**不抢焦点**，经 `aria-live="assertive"` 播报；Tab 顺序在状态条之后、消息流之前；
- 路径原文与规范化结果必须同时展示（防视觉欺骗，D9 评审 #10）；
- `session` 作用域仅限具体 target（D9）；P0 无 `always` 作用域（§2.3、§4#16）；
- 文案必须包含边界声明：「权限门仅约束经线协议上报的工具调用；适配器进程内行为不受此门约束」（C6）；
- 超时倒计时可由 UI 显示（数据源：`permission.requested` 事件 ts + 300s），超时后以 `permission.resolved(deny)`/`permissions` 状态 `timeout` 为准。

### 4.4 运行时徽标

| 状态 | 颜色（§6.4） | 文案 | hover | 点击 |
|---|---|---|---|---|
| `cold` | 弱灰 | 未启动 | 「等待预热或配置」 | 打开右栏运行时面板 |
| `starting` | 信息蓝（脉冲） | 启动中 | 「正在握手 initialize」 | 同上 |
| `ready` | 成功绿 | 就绪 | 能力列表摘要 | 同上 |
| `degraded` | 警告黄 | 降级 | `status_reason` 中文释义 | 同上 |
| `disabled` | 危险红 | 已禁用 | `status_reason` 中文释义 | 同上 |

`status_reason` 五种 + 文案见 §5；`untrusted` / `version_mismatch` 的 hover 必须说明「不可直接启用」及修复路径（D5/ADR-008）。

### 4.5 降级横幅

| 类型 | 触发 | 视觉 | 文案（标题 + 正文） | 操作入口 | 阻断 |
|---|---|---|---|---|---|
| `persist_degraded` | `health.storage_state`（唯一事实源，D4） | 全宽 danger，`role="alert"`，常驻 | 「存储已降级为只读」+「写入与新任务已停止，运行中的任务已中断。触发源：{degrade_trigger}」 | `重启应用`（`app_restart` confirm:true）、`导出诊断`；说明「P0 无热恢复：修复外部条件后重启」 | 写/新 run；读/备份/导出可用 |
| `storage_backpressure` | L2（写队列 >4096）拒绝新 run；或适配器隔离 `degraded+storage_backpressure` | 内联 warning（composer 内）+ 运行时徽标黄点 | 「存储写入繁忙，暂时无法接受新任务（已有任务不受影响），请稍后重试」；隔离变体：「适配器因存储背压被隔离，队列回落后将自动恢复（≤30s）」 | `重试`（重新发送）；无重启入口 | 仅新 run；自动恢复 |
| `core_not_ready` | 启动过渡窗口 `health` 返回该错误 | 顶部 info 条 | 「核心正在初始化，功能暂不可用…」 | 无（自动消失）；>15s → S-09 | 业务命令；**M9 无 `startup_*` 入口** |

---

## 5. 错误码 / 状态码文案表

> 文案为 UI 展示基准（不得改变语义与操作口径）；`message` 只用于展示；逻辑判断顺序：**`business_code`（若存在）→ `aether_code`（32 枚举）**（ADR-029 v0.4 / ADR-018 A-7）。`business_code` 为增量字段，旧逻辑不命中时回退 `aether_code`。

| 码 / 状态 | 来源与依据 | 用户可见文案（中文） | 建议操作 | 是否阻断交互 |
|---|---|---|---|---|
| `aether_code: startup_blocked` | D7/ADR-006、M1-06 | 「启动门阻断」 | **历史 P0 启动门；M9 不产生/无入口** | 不适用 |
| `business_code: sync_dir_blocked` | A4；ADR-029 v0.4 | 「数据目录检测未通过，应用已停止进入主界面」 | **重试 / 退出 / 离线导出诊断**；**无迁移按钮**（M9；手动移动数据目录后重启） | 阻断：仅 S-12 |
| `business_code: data_dir_locked` | ADR-029 v0.4 | 「另一个 Aether 实例正在使用数据目录」 | 关闭另一实例后重试 / 退出 | 阻断：S-12 |
| `business_code: db_open_failed` | ADR-029 v0.4 / R1；**ADR-039 v1.0** | 「数据库/数据布局无法打开（缺失/权限/加密头损坏/CURRENT 或分片无效）」；半成品 generation 显示「删除半成品 generation 或重建数据目录」 | 重试 / 退出 / 离线诊断；按诊断提示删除半成品/重建/整套恢复；**不把 `quick_check` 失败归入本行** | 阻断：S-12（`data-status=incomplete_generation` 为诊断字段） |
| `business_code: schema_checksum_mismatch` | ADR-029 v0.4 / R11 | 「已应用迁移校验失败，数据库结构可能被改动」 | 退出；按维护流程从备份恢复/修复后重启；不提供忽略入口 | 阻断：S-12 |
| `migration_failed` | D7/ADR-006、M1-06 | 「数据迁移失败：{message}。原目录与副本均已保留」 | **M9 不暴露迁移入口**（命令保留；后续版本启用） | 不适用 |
| `core_not_ready` | ADR-007 增量 2 | 「核心正在初始化，请稍候…」 | 等待自动重试；持续 >15s → 「核心未响应」+ 重启入口 | 过渡期阻断业务命令（**M9 无 `startup_*` 入口**） |
| `business_code: storage_backpressure` | D8 L2、ADR-003/004；ADR-029 v0.4；**ADR-039 v1.0** | L2：「存储写入繁忙，暂时无法接受新任务（已有任务不受影响）」；**校验中（`write_gate=checking`）：「正在校验数据（x/8），暂不接受新任务」→ 显示 S-00，不显示 S-08** | L2 稍后重试；校验中等待检查完成；失败才转 S-08 | 阻断新 run；L2 已有 run 继续；校验中读可用 |
| `persist_degraded` | D4、ADR-004；**ADR-029 v0.4 R1（DB 可打开但 `quick_check` 失败）** | 「存储已降级为只读：写入与新任务已停止，运行中的任务已中断」 | 修复磁盘/目录/权限 → 重启应用（无热恢复）；可先导出/备份 | 阻断写入/新 run；读/备份/诊断可用 |
| `readback_gap_too_large` | D4、ADR-009 | 「历史消息过多，请关闭并重新打开会话。」（现有文案；补充说明可重新加载最近 N 条） | 确认后清缓存重载最近 500 条（不重启核心/应用） | 阻断补读；不阻断输入/发送 |
| `business_code: session_busy` | D8 run 串行；ADR-029 v0.4 | 「当前任务仍在运行，等待队列已满（最多 1 条），请稍后发送」（**补选上下文使用 §5.1 专用文案，不显示本行**） | 等待当前 run 终态后重发（草稿保留） | 阻断该条发送 |
| `version_mismatch` | D5/ADR-002/ADR-008 | 「运行时版本不匹配：需要 {required}，当前 {found}」 | 升级适配器/应用后重启；不可直接启用 | 阻断该 runtime（`disabled`） |
| `untrusted` | §2.1、§4#28、D5 | 「适配器未通过官方白名单校验，已拒绝加载（P3 沙箱前仅支持官方适配器）」 | 无（不提供启用入口） | 阻断该 runtime |
| `crash_loop` | D5 熔断 | 「运行时 60 秒内崩溃 5 次，已熔断停止（防止崩溃循环）」 | `重新启用` 或修复后重启应用 | 阻断该 runtime 直至人工启用 |
| `memory_conflict` | D14 | 「记忆文件已被外部修改，本次写入已中止（未覆盖原文件）」 | 重新读取记忆后重试 | 阻断该次写入；不阻断会话 |
| `start_failed` / `handshake_timeout` | D5 | 「运行时启动失败（{reason}）」+ stderr 尾 50 行摘要 | `重试`；仍失败检查配置/版本 | 阻断该 runtime |
| `user_disabled` | ADR-015 | 「运行时已由用户手动禁用（非故障）」 | `启用`（`runtime_enable`）或重新启用开关（`runtime-toggle`） | 阻断该 runtime（`disabled`）；会话与数据保留 |
| `runtime_busy` | ADR-015（ADR-006 附录 B 登记行 10 → 11）、M7-01 | 「运行时有 {count} 个在途会话；禁用将终止在途任务（会话与数据保留）。确认继续？」 | 确认后重试（携 `confirm_terminate: true`）；取消保留现状 | 阻断该次禁用（不终止在途任务、不写偏好） |
| `paused`（状态） | ADR-017、M7-03 | 「已暂停：当前回复已中断；恢复后将重放该输入（原生上下文保留）」 | 恢复 / 关闭会话 | 阻断该会话新发送与重试（恢复后解除） |
| `pause_unsupported` | ADR-017（ADR-006 附录 B 登记行 11 → 20）、M7-03 | 「当前运行时不支持暂停/恢复（需原生会话恢复能力）」 | 无（暂停按钮置灰） | 阻断暂停入口 |
| `rule_not_found` | ADR-018 / ADR-019、M6-01 | 「规则不存在，已刷新列表」 | 刷新后重试 | 阻断该次规则命令 |
| `no_candidate_runtime` | ADR-022、M7-02 | 「没有可用的运行时：{原因}」 | 手动选择运行时（UI-02） | 阻断该次创建 |
| `provider_error` | ADR-024、M7-06 | 「供应商返回错误（{status}）」 | 展开详情；稍后重试 | 非阻断（仅阻断该次连通性测试/模型获取） |
| `session_not_found` | ADR-025、M7-07 | 「会话不存在，已刷新列表」 | 刷新会话列表 | 阻断该次命令 |
| `workspace_not_found` | ADR-026、M7-08 | 「工作区不存在，已刷新」 | 刷新左栏树 | 阻断该次命令 |
| `workspace_in_use` | ADR-026、M7-08 | 「仍有 {count} 个会话引用该工作区」 | 先改派或删除会话 | 阻断该次删除 |
| `preset_not_found` | ADR-026、M7-09 | 「预设不存在，已刷新列表」 | 刷新预设列表 | 阻断该次命令 |
| `builtin_preset_undeletable` | ADR-026、M7-09 | 「内置预设不可删除」 | 无（删除入口置灰） | 阻断该次删除 |
| `path_rejected` | D9/T7 | 「路径不在允许范围内，已拒绝」 | 无需操作（可展开查看原因） | 阻断该工具调用 |
| `artifact_path_rejected` | ADR-010 | 「引用路径不可用：{message}」 | 重新选择路径 | 阻断该次添加 |
| `builtin_provider_undeletable` | ADR-010 | 「内置供应商不可删除」 | 无（删除入口置灰） | 阻断该次删除 |
| `provider_not_found` / `provider_model_not_found` | ADR-010 | 「供应商/模型不存在，已刷新列表」 | 刷新后重试 | 阻断该命令 |
| `provider_unreachable` | ADR-014 附录 C-5（ADR-006 附录 B 登记行 8 → 10）、M7-06 | 「无法连接供应商（检查网络或 Base URL）」 | 检查网络或 Base URL 后重试；保留表单内容 | 非阻断（仅阻断该次连通性测试/模型获取） |
| `provider_auth_failed` | ADR-014 附录 C-5（ADR-006 附录 B 登记行 8 → 10）、M7-06 | 「API Key 无效或被拒绝」 | 高亮 API Key 字段并跳转表单更正；**不自动清空**既有 `api_key_ref` | 非阻断（仅阻断该次连通性测试/模型获取） |
| `thinking_depth_unsupported`（警告码，非阻断） | ADR-010 | 「当前运行时不支持思考深度，已按默认档位运行」 | 无（滑块置灰） | 非阻断 |
| （UI）连通性测试（**ADR-014 废止原「P1 开放」占位口径**） | ADR-014 附录 F-2 / C-5（取代 ADR-010 占位行）、M7-06 | **P1 起为真实调用（`provider_test`），结果三态呈现（成功 / 不可达 / 凭据无效）** | 不可达 → 检查网络/Base URL；凭据无效 → 更正 API Key；保留表单内容可重试 | 非阻断 |
| `invalid_json` / `unknown_field` / `missing_field` / `invalid_type` / `invalid_value` / `invalid_enum` / `too_large` / `out_of_range` / `invalid_format` | D7/M1-08 | 「输入不合法（{field}）：{message}」 | 修正输入 | 阻断该命令 |
| `not_implemented` | D7 框架 | 「该功能尚未实现（{command}）」 | 无 | 阻断该命令（仅开发期出现） |
| `internal` | ADR-006 | 「内部错误：{message}」 | 重试；持续出现导出诊断 | 阻断该命令 |

### 5.1 供应商选择 / 只读 / 模型补选文案（ADR-028 v0.9，M7-10）

| 场景 | 用户可见文案（中文） | 锚点 / 状态 |
|---|---|---|
| 未选择供应商 | 「请选择供应商后才能创建会话。」 | `provider-required-notice`（`data-state="missing"`、`data-field="provider"`）；创建按钮禁用 |
| 未选择模型 | 「请选择模型后才能创建会话。」 | `provider-required-notice`（`data-state="missing"`、`data-field="model"`）；创建按钮禁用 |
| 模型已停用/删除/不属于所选供应商 | 「该模型已停用、删除或不属于所选供应商，请补选模型后重试。」 | `session-provider-current`（`data-model-state="invalid"`）；补选入口可用 |
| 补选时当前任务仍在运行 | 「当前任务仍在运行，暂不能补选供应商/模型，请等当前任务结束后重试。」 | `session-provider-select`（`data-context="reselect"`、`data-busy="run_in_flight"`）；不排队、不显示队列满文案；草稿保留 |
| 供应商已停用/删除 | 「该供应商已停用或删除，当前会话只读：历史消息可查看，不能发送新消息；当前任务仍可中断。」 | `session-provider-readonly`（`data-reason="provider_disabled\|provider_deleted\|provider_missing"`）；发送禁用、中断可用 |
| 供应商失效 + 模型失效/缺失 | 「该供应商已停用或删除，当前会话只读；不能补选模型或其他供应商。」 | `session-provider-readonly`；**禁用所有补选（含 model）**，优先级高于模型补选入口 |
| 端点用户输入风险 | 「端点由用户填写；API Key 将发送至该地址，请自行确认其可信性。」 | `provider-endpoint-preview`（`data-source="explicit\|base_url\|default"`） |
| 记忆预填 | 「已按上次选择预填供应商，可直接创建或修改。」 | `session-provider-select`（预填视为已选） |

> 文案可微调，语义与操作口径不得改变；不得把“预填”写成“自动选择”，不得承诺端点可信或 HTTPS。

### 5.4 P2 协作底座文案（M10-00 / ADR-031/032/034/035/036/037）

| 场景 | 用户可见文案（中文） | 锚点 / 状态 |
|---|---|---|
| 工作流定义无效 | 「工作流定义无效：{reason}」 | `workflow-editor`（`data-valid="false"`、`data-error-code="workflow_invalid_definition"`） |
| 工作流不存在/已删除 | 「工作流不存在或已删除。」 | 错误 toast；`workflow-item` 移除 |
| 工作流版本冲突 | 「工作流已被修改，请刷新后重试。」 | `workflow-editor`（`data-error-code="workflow_version_conflict"`） |
| 工作流仍在运行 | 「工作流仍在运行，请先取消或等待完成。」 | `workflow-run-view`（`data-status="running"`） |
| 工作流已结束 | 「工作流已结束，无法执行该操作。」 | `workflow-run-view`（`data-status` 终态） |
| 节点不可重试 | 「该节点当前状态不可重试。」 | `workflow-node-status`（`data-retryable="false"`） |
| 取消未在 5 秒内收口 | 「取消未在 5 秒内完成，已标记为强制收口；请查看运行状态。」 | `workflow-run-view`（`data-cancel-timeout="true"`） |
| 子 Agent 已达上限 | 「子 Agent 数量/深度已达上限（{limit}）。」 | `subagent-tree`（`data-limit`） |
| 子 Agent 上下文/权限被拒 | 「子 Agent 上下文或权限请求被拒绝：{reason}」 | 错误 toast / `subagent-result` |
| 子 Agent 结果未就绪 | 「子 Agent 结果尚未就绪。」 | `subagent-result`（`data-state="pending"`） |
| 子 Agent 结果已处理 | 「子 Agent 结果已处理，无法重复操作。」 | `subagent-result-action`（`data-resolution`） |
| 子 Agent 结果待注入/已注入/已折叠 | 「待注入」「已注入」「已折叠」 | `subagent-result`（`data-injection-state="pending\|injected\|folded\|rejected\|superseded"`） |
| 父会话仍有子会话 | 「请先删除子会话，再删除父会话。」 | `session-delete` 置灰；`data-code="session_has_children"` |
| 导入格式/版本无效 | 「导入文件格式无效或版本不受支持。」 | S-06（`data-error-code="import_invalid_format"`） |
| 导入校验失败 | 「导入文件校验失败（行数/哈希不一致）。」 | S-06（`data-error-code="import_checksum_mismatch"`） |
| 导入冲突 | 「导入内容存在 ID/消息冲突。」 | S-06（`data-error-code="import_conflict"`） |
| 导入过大 | 「导入文件超过大小限制。」 | S-06（`data-error-code="import_too_large"`） |
| 导入已取消 | 「导入已取消。」 | S-06（`data-status="cancelled"`） |
| 附件类型不支持 | 「不支持该附件类型（仅支持 PNG/JPEG/WebP/GIF）。」 | `attachment-picker`（`data-error-code="attachment_type_unsupported"`） |
| 附件过大 | 「附件超过 10 MiB 限制。」 | `attachment-item`（`data-error-code="attachment_too_large"`） |
| 附件数量超限 | 「附件数量已达上限（单条 8 个 / 单会话 200 个）。」 | `attachment-picker`（`data-error-code="attachment_limit_exceeded"`） |
| 附件存储失败 | 「附件存储失败，请重试。」 | `attachment-item`（`data-state="failed"`） |
| 模型多模态能力未验证 | 「该模型未声明图像能力，发送可能失败；请确认后继续。」 | `attachment-picker`（`data-warning="multimodal_model_unverified"`） |
| 语言 / 主题 | 「语言」「主题」「跟随系统」「浅色」「深色」「简体中文」「English」 | `locale-select`（`data-locale`）、`theme-select`（`data-theme`） |

> 文案可微调，语义与操作口径不得改变；英文文案由 `en-US` key 提供，必须与中文 key 一一对应（ADR-036）。

### 5.5 运行活性 / 思考 / 工具输出文案（ADR-043 v0.2）

| 场景 | 用户可见文案（中文） | 锚点 / 状态 |
|---|---|---|
| `run_no_progress`（run.failed） | 「无输出且没有工具在运行超过 30 分钟，运行已停止；可重试。」 | `run-status`（`data-idle-state="timeout"`、`data-code="run_no_progress"`）；`run-retry` |
| 25min 无进展提示 | 「已 25 分钟无输出；30 分钟将停止运行。」 | `run-status[data-idle-state="warn"]` |
| answer complete 收尾 | 「已回答完成，正在收尾；请稍候。」 | `run-status[data-answer-complete="true"]` |
| 思考 raw / summary / omitted | 「思考」/「思考摘要」/「思考不可用（运行时未提供文本）」 | `message-bubble[data-reasoning-fidelity="raw/summary/omitted"]` |
| 工具输出等待 / 流式 | 「等待输出…」/「输出中…」 | `tool-call[data-output-state="waiting/streaming"]` |
| 查看完整输出 | 「查看完整输出」 | `tool-call` 内按钮；`data-output-state="available/unavailable"` |
| 输出不可用 | 「输出不可用（未随导出/备份恢复或已滚动覆盖）」 | `tool-call[data-output-state="unavailable"]` |
| agent 工具自超时 | 「工具 {name} 超时（{agent code}）；这是运行时的工具超时，不是 Aether 无进展超时。」 | `tool-call[data-tool-status="failed"]`；不伪造 `run_no_progress` |
| 2h 警告 | **不显示**（Aether 无 2h 工具上限） | 无 |

> 文案可微调，语义与操作口径不得改变；不得把 agent 自超时写成 Aether 超时；不得把 summary 写成 raw CoT；工具输出 artifact 不进导出/备份/诊断。

---

## 6. 设计 Token 与可访问性基线

### 6.1 颜色 Token

**暗色（P0 默认，跟随 `prefers-color-scheme: dark`）**——与现有 `styles.css` 值兼容：

| Token | 值 | 用途 |
|---|---|---|
| `--ae-bg` | `#14161A` | 应用背景 |
| `--ae-surface` | `#1D2026` | 卡片/面板/气泡 |
| `--ae-surface-raised` | `#232830` | 悬浮/抽屉/激活项 |
| `--ae-border` | `#3A3F47` | 输入框/可聚焦控件边框、分隔线 |
| `--ae-text` | `#E8EAED` | 主文本 |
| `--ae-text-muted` | `#9AA0A6` | 次要文本（时间/角色/提示） |
| `--ae-text-faint` | `#6C7278` | 占位/禁用文本（Hermes 次色方向） |
| `--ae-accent` | `#6F9DD8` | 交互主色（选中/链接/用户线） |
| `--ae-accent-strong` | `#82AAFF` | hover/焦点强调 |
| `--ae-success` | `#8FD18F` | ready/完成 |
| `--ae-warning` | `#F6B26B` | 等待审批/降级/熔断 |
| `--ae-danger` | `#E8A7A7` | 失败/禁用/阻断 |
| `--ae-focus-ring` | `#82AAFF` | 焦点环 |

**亮色（跟随 `prefers-color-scheme: light`；P0 无切换 UI，§4#25）**：

| Token | 值 |
|---|---|
| `--ae-bg` | `#F7F8FA` |
| `--ae-surface` | `#FFFFFF` |
| `--ae-surface-raised` | `#FFFFFF`（配阴影分层） |
| `--ae-border` | `#D8DCE2` |
| `--ae-text` | `#1A1C1E`（Hermes 主色方向） |
| `--ae-text-muted` | `#5F6670` |
| `--ae-text-faint` | `#6C7278` |
| `--ae-accent` | `#2F6FBF` |
| `--ae-accent-strong` | `#1F5AA6` |
| `--ae-success` | `#2E7D32` |
| `--ae-warning` | `#B26A00` |
| `--ae-danger` | `#B8422E`（Hermes 第三色方向） |
| `--ae-focus-ring` | `#2F6FBF` |

### 6.2 字体（CSP 禁远程字体，D7）

- 正文：`-apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", system-ui, sans-serif`
- 等宽：`ui-monospace, "Cascadia Mono", Consolas, "SF Mono", Menlo, monospace`
- 字号：12 / 13 / 14（正文）/ 16 / 20 / 24 px；行高 1.5–1.6；正文 14px。

### 6.3 间距 / 圆角 / 阴影

- 间距刻度（4px 基数）：2 / 4 / 8 / 12 / 16 / 24 / 32 / 48。
- 圆角：控件 4px；卡片 6px；胶囊 999px。
- 阴影（Proma 方向：卡片+阴影取代边框）：`--ae-elev-1: 0 1px 2px rgba(0,0,0,.35)`；`--ae-elev-2: 0 4px 12px rgba(0,0,0,.4)`；亮色对应 `rgba(26,28,30,.08)` / `.12`。边框仅用于输入框、可聚焦控件与结构分隔。

### 6.4 状态色语义

| 语义 | Token | 使用 |
|---|---|---|
| 成功/就绪/完成 | `--ae-success` | runtime ready、tool completed、备份成功 |
| 警告/等待/降级 | `--ae-warning` | waiting_permission、degraded、L2 背压 |
| 错误/失败/禁用 | `--ae-danger` | failed、disabled、persist_degraded、路径拒绝 |
| 进行中 | `--ae-accent` | streaming、running 脉冲、链接 |
| 信息 | `--ae-accent-strong` | core_not_ready、提示 |

**禁止仅用颜色表达状态**：每个状态必须同时有文本标签或图标（色盲可辨）。

### 6.5 键盘导航与快捷键

| 场景 | 按键 | 行为 |
|---|---|---|
| 全局 | `Tab` / `Shift+Tab` | 焦点顺序：顶栏 → 左栏（会话列表 → 运行时选择 → 新建表单）→ 状态条/中断 → 权限卡 → 消息流（可滚动区 `tabindex=0`）→ 输入区（textarea → 发送）→ 右栏 → 横幅操作 |
| 输入区 | `Enter` | 换行 |
| 输入区 | `Ctrl/Cmd+Enter` | 发送（M3-02 现状） |
| 消息流 | `PageUp/PageDown/Home/End` | 滚动；`End` 回底并恢复自动滚动 |
| 运行时选择 | `↑/↓` + `Space/Enter` | radiogroup 选择（`role=radio`） |
| 工具卡片/审批卡 | `Enter/Space` | 展开/折叠；按钮逐个 Tab |
| 覆盖层 | `Esc` | 返回工作台（恢复焦点） |
| 权限卡 | `Esc` | **不作出决议**，焦点返回输入区（防止误拒/误许）；决议必须显式点击 |
| 全局 | `Ctrl+K` | **P0 不绑定**（无搜索命令面；P1 登记见 ADR-014 §附录 C-1 / M7-07）；见 §9 |
| 全局 | `Ctrl+1/2/3` | P0 不绑定（避免与系统/浏览器冲突） |

### 6.6 屏幕阅读器标签

- 消息流：`role="log"` + `aria-live="polite"`（仅追加的完成消息播报）；流式气泡 `aria-busy="true"`，完成后播报「助手回复完成」。
- 状态条：`aria-live="polite"` 播报会话/run 状态变化；中断按钮 `aria-label="中断当前运行"`。
- 降级横幅 / 核心未响应：`role="alert"`（assertive）。
- 权限卡：`role="alertdialog"`（**非模态**：`aria-modal="false"`）+ `aria-labelledby` 指向标题；按钮含完整 `aria-label`（如「仅本次允许写入 D:\ws\a.txt」）。
- 运行时徽标：`aria-label="运行时 {name}：{状态中文}，原因 {reason 中文}"`。
- 表单：`label` 显式关联（标题/模型/迁移目标目录）；错误提示 `aria-describedby` 关联输入。
- 列表：会话列表 `aria-label="会话列表"`；分组标题为真实标题元素（`h3`），非纯样式。

### 6.7 动效与 `prefers-reduced-motion`

- 常规过渡 120ms / 180ms `ease-out`（hover、展开、横幅出现）；流式指示脉冲 1.2s 循环。
- `@media (prefers-reduced-motion: reduce)`：关闭脉冲/过渡动画，流式指示改为静态文本「生成中…」，滚动改为瞬时（`behavior: auto`）。
- 不使用自动播放动画、不使用视差/大幅位移。

### 6.8 安全与合规约束（CSP，D7）

- 不加载远程字体/脚本/图片/iframe；图标使用内联 SVG 或本地资源。
- Markdown 不产生原始 HTML；外链仅 `http(s)` 且转交系统浏览器。
- 不实现 `dangerouslySetInnerHTML`；不引入未在白名单的 UI 依赖（§2.10）。
- 诊断/日志类界面不得回显密钥（D10 脱敏）。

---

## 7. E2E 选择器契约（M3-01…M3-12）

### 7.1 命名规则

1. 全部小写 kebab-case，语义命名，**不含位置序号/数据库 id**；
2. 列表项统一 `data-testid` 相同 + `data-*` 区分（如 `session-item` + `data-session-id`/`data-status`）；
3. 状态一律放 `data-*` 属性，供 `getByTestId(...).dataset` 断言，不新增 testid 变体；
4. testid 必须存在于生产构建（不得仅 dev）；
5. 新增 testid 须登记本表；重命名视为破坏性变更（需在任务证据中说明迁移）。

### 7.2 已实现锚点（M3-01/M3-02，冻结，不得重命名）

| 界面 | data-testid | 关键状态属性 |
|---|---|---|
| 启动加载 | `startup-loading` / `startup-load-error` | — |
| 启动门（**M9 不可达**） | `startup-gate` | `phase`（经快照断言） |
| 启动门-硬错误（**M9 不可达**） | `startup-message` | — |
| 启动门-目录/原因（**M9 不可达**） | `startup-data-dir` / `startup-reasons` / `startup-precision-note` | — |
| 启动门-续跑（**M9 不可达**） | `startup-pending` / `startup-pending-target` / `startup-finish-migration` | — |
| 启动门-操作（**M9 不可达**） | `startup-target` / `startup-pick` / `startup-migrate` / `startup-error` / `startup-exit` | — |
| 健康 | `health-normal` / `health-loading` / `storage-degraded` / `core-unresponsive` / `core-restart` / `core-restart-error` | — |
| 工作台 | `workbench` / `create-latency-ms`（`data-ms`） | — |
| 会话列表 | `session-list` / `session-item` / `session-item-status` / `session-item-model` / `session-list-empty` | `data-session-id`、`data-active` |
| 运行时 | `runtime-selector` / `runtime-option` / `runtime-reason` / `runtime-capabilities` / `capability-badge` / `runtime-list-empty` | `data-runtime-id`、`data-status`、`data-selected` |
| 新建会话 | `session-create-form` / `session-title-input` / `session-model-input` / `session-create-submit` | — |
| 状态条 | `status-bar` / `session-status` / `run-status` / `interrupt` / `last-ack` | `data-status`、`data-run-id`、`data-idle-state`、`data-answer-complete` |
| 消息流 | `message-stream` / `message-list` / `message-bubble` / `streaming-indicator` / `message-stream-empty` | `data-role`、`data-streaming`、`data-run-id`、`data-reasoning-state`、`data-reasoning-fidelity` |
| 工具调用 | `tool-calls` / `tool-call` | `data-tool-name`、`data-tool-status`、`data-output-state`、`data-output-ref`、`data-output-bytes` |
| 输入区 | `composer` / `composer-input` / `composer-send` | — |
| 错误 | `workbench-error`（`role=alert`） | 需补 `data-code`（见 §7.3） |
| 历史缺口 | `history-overflow` / `history-reload` / `history-reload-error` | — |
| 事件桥（迁往诊断页） | `event-bridge-status` | — |

### 7.3 待实现锚点（M3-03…M3-12；P1 增量 M5–M8 见 ADR-014）

| 任务 | 界面 | data-testid | 关键状态属性 |
|---|---|---|---|
| M3-03 | 权限待办分区 | `permission-panel` / `permission-queue-count` / `permission-empty` | `data-count` |
| M3-03 | 审批卡 | `permission-card` | `data-status`（pending/resolved/timeout）、`data-request-id` |
| M3-03 | 审批卡-对照 | `permission-target-raw` / `permission-target-canonical` | `data-equal`（原文与规范化是否一致） |
| M3-03 | 审批操作 | `permission-allow-once` / `permission-allow-session` / `permission-deny` | — |
| M3-03 | 超时 | `permission-timeout-note` | `data-remaining-ms` |
| M3-03 | 运行时面板 | `runtime-panel` / `runtime-panel-item` / `runtime-retry` / `runtime-enable` | `data-runtime-id`、`data-status`、`data-reason` |
| M3-03 | 运行时面板-补充 | `runtime-panel-empty`（空注册表）/ `runtime-remedy`（untrusted/version_mismatch 修复说明）/ `runtime-control-notice` | `data-code`（错误元素） |
| M3-03 | 顶栏 | `topbar` / `runtime-badge` / `storage-indicator` / `pending-permission-badge` | `data-status`、`data-count` |
| M3-03 | 右栏/抽屉 | `right-panel` / `right-panel-toggle` | `data-open`（≥1280 常驻；<1280 抽屉） |
| M3-03 | 审批队列补充 | `permission-queue-note`（还有 N 条排队）/ `permission-error` | `data-code`（错误元素） |
| M3-03 | 通用错误码 | `workbench-error` / `permission-error` / `runtime-control-error` 补 `data-code`（M3-03 实现登记；`startup-error` 归 M1-06） | `data-code` |
| M3-06 | 降级横幅操作 | `storage-degraded-restart` / `storage-degraded-diagnostics` | — |
| M3-06 | 背压提示 | `storage-backpressure-notice` | `data-scope`（run/adapter） |
| M3-06 | 过渡窗口 | `core-not-ready-banner` | — |
| M3-06 | run 重试 | `run-retry` | `data-run-id` |
| M3-04 | 备份页 | `backup-page` / `backup-create` / `backup-create-label` / `backup-list` / `backup-item` | `data-backup-id`、`data-kind` |
| M3-04 | 恢复 | `backup-restore` / `backup-restore-external` / `backup-restore-confirm` / `backup-restore-result` | `data-source`（internal/external）、`data-result` |
| M3-04 | 备份页补充（实现登记） | `backup-create-external`（外部目录选择）/ `backup-restore-external-submit` / `backup-open`（顶栏入口）/ `backup-notice` / `backup-empty` / `backup-error` | `data-code`（错误元素） |
| M3-04 | 容量 | `capacity-status` | `data-level`（ok/warn/critical） |
| M3-05 | 诊断页 | `diagnostics-page` / `diagnostics-target` / `diagnostics-pick` / `diagnostics-export` / `diagnostics-result` | `data-result` |
| M3-05 | 设置页 | `settings-page` / `settings-data-dir` / `settings-security-level` / `settings-backup-reminder` / `settings-workspace` | `data-level`（os/degraded） |
| M3-05 | 关于页 | `about-page` / `about-version` / `about-protocol` / `about-security-boundary` / `about-beta-marker` | — |
| M3-05 | 覆盖层导航（实现登记） | `settings-open` / `diagnostics-open` / `about-open`（顶栏入口） | — |
| M3-05 | 诊断页补充（实现登记） | `diagnostics-capacity`（`data-level`）/ `diagnostics-error`（`data-code`） | `data-level` |
| M3-05 | 右栏诊断分区（实现登记） | `right-panel-diagnostics` / `diagnostics-entry-capacity`（`data-level`）/ `diagnostics-entry-open` | `data-level` |
| M3-05 | 设置/关于补充（实现登记） | `settings-open-backup` / `settings-open-diagnostics` / `settings-open-about` / `settings-notice` / `settings-error` / `about-data-dir` / `about-open-diagnostics` | `data-code`（错误元素） |
| M3-05 | 备份提醒（实现登记） | `backup-reminder` / `backup-reminder-dismiss` | `data-reason`（never/stale） |
| M3-08 | 工作区 | `workspace-pick` / `workspace-root` / `workspace-apply` / `workspace-result` | — |
| M3-09 | 文件面板 | `file-panel` / `file-panel-empty` / `file-panel-session-tab` / `file-panel-project-tab` | — |
| M3-09 | 文件引用项 | `ref-item` / `ref-remove` | `data-ref-kind`（session/project）、`data-artifact-id`、`data-path` |
| M3-09 | 引用操作 | `ref-add-file` / `ref-add-folder` / `ref-pick-error` | — |
| M3-10 | 思考深度 | `thinking-slider` / `thinking-disabled-hint` / `thinking-popover` | `data-value`、`data-enabled` |
| M3-11 | 供应商页 | `providers-page` / `provider-card` / `provider-toggle` / `provider-edit` / `provider-delete` / `provider-test` | `data-provider-id`、`data-enabled`、`data-is-builtin` |
| M3-11 | 供应商删除确认 | `provider-delete-confirm` | — |
| M3-11 | 供应商表单 | `provider-form` / `provider-name-input` / `provider-base-url-input` / `provider-api-key-input` / `provider-api-key-ref-readonly` / `provider-enabled-switch` / `provider-form-save` / `provider-form-back` | — |
| M3-11 | 供应商模型 | `provider-model-item` / `provider-model-toggle` / `provider-model-add` | `data-model-id`、`data-enabled` |
| M3-11 | 模型选择器 | `model-selector` / `model-selector-item` / `model-selector-empty` | `data-provider-id`、`data-model-id` |
| M3-11 | 供应商页补充（实现登记，2026-09-30） | `providers-add`（添加供应商）/ `providers-add-custom`（添加自定义供应商）/ `provider-empty`（空态）/ `provider-error`（错误元素，补 `data-code`）/ `provider-test-notice`（**已废止（ADR-014）**，ADR-014 附录 F-2：原「连通性测试将在 P1 开放」提示语义相反；P1 起为真实调用，锚点由 `provider-test-result` 承接，M7-06）/ `providers-notice`（操作回执）/ `provider-type-select`（官方类型选择，仅创建态） | `data-code`（错误元素） |
| M3-11 | 供应商表单补充（实现登记，2026-09-30） | `provider-api-key-reveal`（显示/隐藏密钥）/ `provider-model-id-input` / `provider-model-name-input` / `provider-delete-cancel` / `provider-delete-confirm-button` | — |
| M3-11 | 模型选择器补充（实现登记，2026-09-30） | `model-selector-toggle`（选择器触发按钮；`model-selector` 为容器） / `model-selector-list`（下拉容器）/ `model-selector-search`（搜索框） | — |
| M3-11 | 设置页子导航（实现登记，2026-09-30） | `settings-tab-general` / `settings-tab-providers` | `data-active` |
| M3-12 | 会话列表分组 | `session-group` / `session-group-title` | `data-group`（running/waiting_permission/failed/other；固定组序：运行中 → 等待审批 → 失败 → 其他；空组隐藏） |
| M3-12 | 会话列表容器（结构变更） | `session-list` / `session-item` / `session-item-status`（既有锚点，不重命名；由扁平列表改为分组容器） | `data-session-id`、`data-active`（组内归属不变） |
| 通用 | 覆盖层 | `overlay-<name>`（settings/backup/diagnostics/about）/ `overlay-back` | — |
| 通用 | 错误码 | 所有错误元素补 `data-code`（`workbench-error`、`startup-error`、`permission-*` 等） | `data-code` |
| M6-01 | 权限模式 | `permission-mode-selector` / `permission-mode-item` | `data-mode`（三档） |
| M6-01 | **权限边界声明（常驻一行，R14）** | **`permission-mode-boundary`** | — |
| M7-06 | 供应商测试 | `provider-test-result` | `data-status`（ok / unreachable / auth_failed / timeout） |
| M7-07 | 会话搜索 | `session-search` / `session-search-result` | — |
| M7-07 | 会话管理 | `session-rename` / `session-delete` / `session-delete-confirm` | — |
| M7-07 | 会话检索与管理实现登记（2026-10-20） | `session-search`（搜索框，Ctrl+K 聚焦；250ms 防抖）/ `session-search-clear` / `session-search-loading` / `session-search-results` / `session-search-result`（`data-session-id` / `data-source`；snippet 纯文本）/ `session-search-empty` / `session-rename`（入口，`data-session-id`）/ `session-rename-form` / `session-rename-input` / `session-rename-save` / `session-rename-cancel` / `session-delete`（入口）/ `session-delete-confirm-box`（含「删除后不可恢复」提示）/ `session-delete-confirm` / `session-delete-cancel` / `session-manage-error`（`data-code`） | `session-search-result`：`data-source`（title/message）；`session-manage-error`：`data-code` |
| M7-08 | 工作区 | `workspace-tree` / `workspace-item` / `workspace-create` | `data-workspace-id` |
| M7-08 | 工作区实现登记（2026-10-20） | 左栏树：`workspace-item-toggle`（折叠，`aria-expanded`）/ `workspace-item-name` / `workspace-item-count`（在途/总数）/ `workspace-session`（会话叶子，点击打开标签）/ `workspace-session-empty` / `workspace-assign`（改派当前会话）/ `workspace-rename` / `workspace-rename-input` / `workspace-rename-save` / `workspace-rename-cancel` / `workspace-delete` / `workspace-delete-confirm-box` / `workspace-delete-confirm` / `workspace-delete-cancel` / `workspace-create-form` / `workspace-name-input` / `workspace-root-input` / `workspace-root-pick` / `workspace-create-submit` / `workspace-create-cancel` / `workspace-error`（`data-code`）/ `workspace-assign-notice`（常驻「权限基准不变，如需变更请新建会话」，R5/R15）/ `workspace-assign-result`（`data-result`）/ `workspace-tree-empty` / `workspace-tree-loading`；设置页入口去重：`settings-workspace-entry`（仅缺省绑定，仅新会话生效；不提供第二个全局绑定入口） | `workspace-item`：`data-workspace-id`（未分配合成组为空串）、`data-manageable`；`workspace-item-count`：`data-active` / `data-total`；`workspace-session`：`data-session-id` / `data-active` / `data-status` |
| M7-09 | 预设 | `presets-page` / `preset-item` / `preset-edit` | `data-preset-id` / `data-builtin` |
| M7-09 | 预设实现登记（2026-10-19） | `settings-tab-presets`（设置子导航）/ `preset-name` / `preset-builtin` / `preset-in-use`（「使用中」标记）/ `preset-preview` / `preset-use`（选中/取消）/ `preset-delete`（内置置灰）/ `preset-delete-confirm` / `preset-delete-confirm-button` / `preset-delete-cancel` / `preset-edit-form` / `preset-edit-name` / `preset-edit-prompt` / `preset-edit-save` / `preset-edit-cancel` / `preset-add` / `preset-add-name` / `preset-add-prompt` / `preset-add-submit` / `presets-notice` / `presets-error`（`data-code`）/ `preset-list` / `preset-empty`；新建会话入口 `session-preset-select`（预设可选，缺省「不使用预设」） | `preset-item`：`data-active`（使用中）；`presets-error`：`data-code` |
| M7-10 | 新建会话供应商选择 / 旧会话重选（三运行时；2026-10-23 v0.14） | `session-provider-select` | `data-context="create\|reselect"`、`data-provider-id`、`data-invalid`、`data-disabled`、`data-busy="run_in_flight"` |
| M7-10 | 未选择/失效提示 | `provider-required-notice` | `data-state="missing\|invalid"`、`data-field="provider\|model"` |
| M7-10 | 供应商端点预览 | `provider-endpoint-preview` | `data-protocol`、`data-source="explicit\|base_url\|default"` |
| M7-10 | 会话当前供应商/模型 | `session-provider-current` | `data-provider-id`、`data-state="active\|invalid\|readonly"`、`data-model-state="active\|invalid（停用/删除/不属于）\|missing"` |
| M7-10 | 只读提示 | `session-provider-readonly` | `data-reason="provider_disabled\|provider_deleted\|provider_missing"` |
| M6-03 | 审计 | `audit-page` / `audit-filter` / `audit-export` | — |
| M6-01 | 规则 | `rules-page` / `rule-item` | `data-rule-id` / `data-enabled` |
| M5-02 / M5-04 | 备份与保留设置 | `settings-backup-auto` / `settings-retention` | — |
| M5-02 | 自动备份设置与状态（实现登记，2026-10-10） | `settings-backup-auto-enabled`（开关）/ `settings-backup-auto-frequency`（频率）/ `settings-backup-auto-retention`（保留份数）/ `settings-backup-auto-save`（保存）；`backup-auto-status`（备份页状态） | `data-enabled`（true/false）、`data-last-result`（success/failed/空）、`data-failures`（连续失败数） |
| M5-03 | 加密备份开关（实现登记，2026-10-10） | `settings-backup-encryption`（缺省开启；关闭 → P0 明文 `.db` 形态） | `data-encryption`（on/off） |
| M5-04 | 留存设置（实现登记，2026-10-12） | `settings-retention-enabled`（开关，缺省关闭）/ `settings-retention-days`（窗口 7–365）/ `settings-retention-save`；备份页 `retention-status` | `data-enabled` / `data-level`（ok/warn/critical）/ `data-auto-armed` |
| M5-05 | 归档导出（实现登记，2026-10-12） | `archive`（一键归档，缺省 `archives/`；上文 P1 登记项）/ `archive-external`（外部目录）/ `archive-export-result`；工作台 `session-export`（单会话导出）/ `session-export-result` | `data-result`（ok/failed）/ `data-level`（容量三档联动） |
| M7-01 | 运行时启停开关（S-04） | `runtime-toggle` | `data-runtime-id` / `data-enabled` / `data-status` |
| M7-01 | 禁用二次确认 | `runtime-disable-confirm` | `data-count`（在途会话数） |
| M7-02 | 自动路由开关（实现登记，2026-10-16） | `runtime-auto-route` | `data-auto`（true/false；开启后新建会话不带 `runtime_id`，手动点选运行时即退出） |
| M7-02 | 闸门排队位置（实现登记，2026-10-16） | `queue-position` | `data-position` / `data-limit`（`session_send` 响应 `queue` 快照；run 派发后隐藏） |
| M7-03 | 会话暂停/恢复 | `session-pause-toggle` | `data-session-id` / `data-status`（running/paused/idle）/ `data-disabled`（能力未声明或连接未就绪时置灰） |
| M7-03 | 暂停/恢复实现登记（2026-10-17） | `session-pause-toggle`（顶栏会话操作区；`paused` 时按钮文案「恢复」）+ `paused-notice`（paused 门禁提示 = §5 `paused` 行文案 + §2.4 常驻语义声明） | `data-session-id` / `data-status`（会话状态）/ `data-disabled`（能力未声明 / 连接未就绪 / 降级 / 无会话 / 状态不可暂停） |
| M5-05 | 容量一键归档 | `archive` | `data-result` |
| M7-04 | 标签栏（任务登记，2026-10-18） | `workbench-tabs`（容器）/ `workbench-tabs-empty`（空态）/ `session-tab` / `session-tab-title` / `session-tab-close` | `data-session-id`、`data-active`、`data-status`（M3-12 分组 id：running/waiting_permission/failed/other）、`data-background`（true = 未显示在任何窗格） |
| M7-04 | 后台会话状态角标（任务登记，2026-10-18） | `session-tab-badge` | `data-group`（running/waiting_permission/failed；其他组不渲染——空组隐藏口径同 M3-12） |
| M7-04 | 分屏（任务登记，2026-10-18） | `split-toggle` / `split-pane` / `split-pane-title` / `split-pane-status` / `split-message-stream` / `split-message-list` / `split-message-bubble` / `split-streaming-indicator` / `split-message-stream-empty` / `split-composer-input` / `split-composer-send` | `split-toggle`：`data-enabled`、`data-split`；`split-pane`：`data-session-id`、`data-status`；气泡：`data-role`、`data-streaming`、`data-run-id`、`data-session-id` |
| M7-04 | 主窗格标记（任务登记，2026-10-18） | `pane-primary` | `data-session-id`（聚焦标签会话；无激活会话时为空串） |
| M7-06 | 引用注入入口 | `file-reference` | — |
| M9-07 | S-12 壳级致命页（v0.17；v0.23 ADR-042 扩展 data-reason） | `shell-fatal` / `shell-fatal-reason` / `shell-fatal-log-path` / `shell-fatal-data-dir` / `shell-fatal-retry` / `shell-fatal-exit` / `shell-fatal-export-diagnostics` | `data-reason="daemon_start_failed\|handshake_failed\|a4_blocked\|db_open_failed\|schema_checksum_mismatch\|data_dir_locked\|upgrade_failed\|restore_failed\|import_failed\|schema_too_old\|schema_too_new\|rollback_active"`、`data-status="incomplete_generation\|rollback_active"`、`data-result`（离线导出） |
| M9-09 | S-13 Keychain 重授权/降级（v0.15） | `keychain-reauth` / `keychain-reauth-reason` / `keychain-reauth-retry` / `keychain-reauth-passphrase` / `keychain-reauth-skip` / `keychain-reauth-notice` | `data-scope="provider\|backup"`、`data-mode="reauth\|passphrase\|degraded"` |
| ADR-046 | Grok Build 模型/登录（v0.24） | `grok-model-picker` / `grok-model-select` / `grok-models-refresh` / `grok-auth-login` / `grok-auth-hint` / `grok-model-error` / `runtime-grok-auth` / `runtime-grok-install-hint` | `data-state="authenticated\|unauthenticated\|cli_missing\|unknown"`、`data-code`（错误元素） |

> **ADR-046 锚点契约（v0.24，2026-12-12）**：`grok-model-*` 与 `grok-auth-*` 仅在新建会话选择 `grok-build` 时显示；`runtime-grok-*` 在运行时面板；SSH 工作区登录/取模型必须携带 `workspace_id`；本轮不自动安装 CLI，仅提示安装/登录。锚点组 29→30、testid 18→26；既有锚点组不变。

> **P1 锚点登记（2026-09-30 按 ADR-014 附录 F-1 登记，共 10 组；2026-10-08 按 ADR-015 附录 E-4 增 2 组，共 12 组；2026-10-09 按 M5-01 批次增 3 组——`session-pause-toggle`（ADR-017，M7-03）、`archive`（ADR-021，M5-05）、`file-reference`（ADR-024，M7-06），共 **15 组**；2026-10-22 按 ADR-028 v0.4 增 5 组——`session-provider-select`/`provider-required-notice`/`provider-endpoint-preview`/`session-provider-current`/`session-provider-readonly`（M7-10），共 **20 组**）**：上表 M5–M8 二十组为 P1 登记项，实施时不得重命名（§7.1 规则 5；重命名视为破坏性变更）；正式锚点契约由 M5-01 批次登记（v0.9 由 ADR-028 v0.4 增补），实现与断言由对应任务承担；`permission-mode-boundary` 为**常驻文案**锚点（R14，文案定稿见 ADR-014 附录 F-3，交互与档位语义见 §2.4），`permission-mode-selector` 的 `data-mode` 三档取值为 `read_only` / `workspace_write`（缺省）/ `danger_full_access`；`runtime-toggle` / `runtime-disable-confirm` 为 ADR-015（M7-01）登记项；`provider-test-notice`（M3-11 实现登记）已按 ADR-014 附录 F-2 废止，由 `provider-test-result` 承接（P1 = 真实调用）；`session-provider-*` 五组为 ADR-028 v0.4（M7-10）登记项，**2026-10-23 v0.10-v0.14 扩展 `session-provider-select`（`data-context="create|reselect"`、`data-busy="run_in_flight"`）、`provider-required-notice`（`data-field="provider|model"`）与 `session-provider-current`（`data-model-state`，invalid 含不属于/provider 空语义），不新增锚点组，计数仍 20；**v0.15 增 S-12/S-13 两组 → 22**；**预填视为已选**、旧会话重选、model 空/失效补选、失效只读（中断可用）、端点风险文案与状态见 §2.2/§2.4/§5.1。

> **M3-12 锚点契约（2026-09-29 按 ADR-011 决策 5 登记并冻结）**：`session-group` / `data-group` / `session-group-title` 及 `session-list` 结构变更自本版冻结，实施时不得重命名（§7.1 规则 5；重命名视为破坏性变更）；断言接口（`data-group` 序列 = 非空组固定组序子集、空组不渲染、等待组增删、`session-item` 不得跨组错位）见 `docs/M3-03-遗留项处置草案.md` §5.2 与 `docs/adr/ADR-011-m3-12-waiting-state-grouping.md` 决策 5。

> **M7-04 锚点契约（2026-10-18 任务登记并冻结）**：上表 M7-04 四行（标签栏/后台状态角标/分屏/主窗格标记）自 v0.8 冻结，实施时不得重命名（§7.1 规则 5）；契约口径——`session-tab[data-status]` 与 M3-12 分组同源（`sessionGroupOf`），`session-tab-badge[data-group]` 仅三组渲染（其他组不渲染），`split-toggle[data-enabled]` = 可开启/关闭分屏（未开启时需 ≥2 个标签），`split-pane[data-session-id]` 与 `pane-primary[data-session-id]` 不得相同（同会话不占两窗格）；实现与断言见 `docs/M7-04-证据.md`。

### 7.4 P2 锚点登记（M10-00 / v0.18；实施不得重命名）

| 任务 | 界面 | data-testid | 关键状态属性 |
|---|---|---|---|
| M10-02 | 子 Agent 树（UI-03） | `subagent-tree` / `subagent-node` | `data-parent-session-id`、`data-session-id`、`data-depth`、`data-status`、`data-verdict` |
| M10-02 | 子 Agent 结果卡 | `subagent-result` / `subagent-result-action` | `data-child-session-id`、`data-decision="accept\|reject\|rerun"`、`data-resolution="injected\|accepted\|rejected\|superseded"`、`data-injection-state="pending\|injected\|folded\|rejected\|superseded"` |
| M10-01 | 工作流列表 | `workflow-list` / `workflow-item` | `data-workflow-id`、`data-is-template` |
| M10-01 | 工作流 JSON 编辑/导入 | `workflow-editor` / `workflow-editor-validate` / `workflow-import` | `data-valid`、`data-error-code` |
| M10-01 | 工作流运行视图（无画布） | `workflow-run-view` / `workflow-node-status` / `workflow-run-cancel` / `workflow-node-retry` | `data-run-id`、`data-status`、`data-node-id`、`data-attempt`、`data-retryable` |
| M10-05 | 多模态附件 | `attachment-picker` / `attachment-item` / `attachment-preview` | `data-attachment-id`、`data-kind="image"`、`data-state="uploading\|ready\|failed\|sending"`、`data-error-code` |
| M10-06 | 外观设置 | `locale-select` / `theme-select` | `data-locale="system\|zh-CN\|en-US"`、`data-theme="system\|light\|dark"` |

> **P2 锚点契约（2026-11-05 M10-00 登记并冻结）**：上表 7 组（18 个 testid）自 v0.18 冻结，实施时不得重命名（§7.1 规则 5；重命名视为破坏性变更）；锚点总数由 **22 → 29 组**。断言口径：`subagent-tree` 只渲染当前父会话的子节点；`workflow-run-view` 的 `data-status` 取运行状态枚举；`attachment-item` 必须有 `data-state`；`locale-select`/`theme-select` 必须反映 settings 生效值。实现与断言由 M10-01/02/05/06 承担；未实现前不得在 UI 暴露入口。
>
> **v0.18（2026-11-05，M10-00）**：新增 S-14/S-15；C4 允许工作流列表/JSON 编辑/运行视图（无画布）；C10 命令 63 → 86 登记；C11 i18n/主题；§5.4 文案；锚点 22 → 29；§8 更新工作流/多模态/i18n 行。
>
> **v0.19（2026-11-05，M10 决策记录 v0.5）**：C10 87；父会话授权/深链带 parent；`subagent-result` 增 `data-injection-state`（pending/injected/folded/rejected/superseded）；`session_has_children` 文案；**不新增 testid（18）/锚点组（29）不变**。
>
> **v0.22（2026-11-26，ADR-043 v0.2）**：不新增锚点组/testid（仍 29/18）；仅扩展 `message-bubble`（`data-reasoning-state`/`data-reasoning-fidelity`）、`tool-call`（`data-output-state`/`data-output-ref`/`data-output-bytes`）、`run-status`（`data-idle-state`/`data-answer-complete`）。

> **v0.23（2026-12-05，ADR-042 v0.7）**：不新增锚点组/testid（仍 29/18）；S-00 增加维护态 `data-status="maintenance"`/`data-operation`/`data-phase`/`data-db-index`/`data-db-total`；S-12 复用 `shell-fatal-*`，新增 `data-reason="upgrade_failed|restore_failed|import_failed|schema_too_old|schema_too_new|rollback_active"` 与 `data-status="rollback_active"`；普通启动 10s 超时不变。

### 7.5 使用约束

- 断言优先使用 `data-*` 状态属性（如 `data-status="waiting_permission"`），不依赖文案（文案可微调）；
- 列表断言用 `getAllByTestId` + `data-*` 过滤，禁止 `nth-child` 选择器；
- 流式断言：`data-streaming` + `data-run-id`，不等待动画；
- E2E 不得依赖 `event-bridge-status`（非用户面）。

---

## 8. P0 界面范围冻结声明

以下界面能力在 P0 **明确不做**（代码可留结构，但无入口、不承诺行为）：

| # | 不做的界面能力 | 依据 | 落回阶段 |
|---|---|---|---|
| 1 | ~~分屏 / 标签页 / 多窗口~~ **P1 已实现（M7-04）：标签页 / 双窗格分屏（单窗口内）**；**多窗口仍不做** | §2.3、§4#20、§5 P1；M7-04 | P1（多窗口不计划） |
| 2 | 终端面板 / exec 入口 / 命令输入 | D9（**ADR-014 修订：低档 `exec: deny` / 顶档 `danger_full_access` 仅门层 `allow`**）、§4#9 | P3（**仅门层开放，不构成 P3 提前**，R13） |
| 3 | ~~工作流画布 / 节点编排 / 模板库~~ **P2：工作流列表、JSON 定义编辑/导入、运行状态/节点状态（无画布，M10-01/ADR-031）**；**画布/节点拖拽/模板库仍不做（P4）** | §4#1 | 引擎 P2 / 画布 P4 |
| 4 | 第三方适配器安装 / 管理 / 信任确认 UI | §2.1、§4#28、D5 | P3 |
| 5 | 全量审计查询 / 导出 / 哈希链界面 | §2.1 第 5 条、§4#15、SE-03 | P1（查询导出）/ P3（强化） |
| 6 | pause / resume 按钮 | §4#22、D8 | P1 |
| 7 | 自定义权限规则编辑器 / `always` 作用域 / 自动批准 | D9（ADR-014 修订）、§2.3、§4#16；**权限档位（三档）见 §2.4 与 ADR-014**（档位 ≠ 自定义规则，档位缺省 `workspace_write`、顶档 `danger_full_access`） | P1 |
| 8 | ~~主题切换 UI（P0 深浅色跟随系统即可）~~ **P2 已登记：S-15 `theme-select`（system/light/dark，M10-06/ADR-036）** | §4#25 | P2 |
| 9 | ~~i18n / 语言切换~~ **P2 已登记：S-15 `locale-select`（zh-CN/en-US/system，M10-06/ADR-036）** | §4#25 | P2 |
| 10 | 官方适配器热插拔 / 启用禁用管理 UI（运行期） | §4#7、RA-05、**ADR-015** | P1（命令 `runtime_disable` + `runtime_enable` 扩展；`retry/enable` 故障恢复语义不变；不提供安装/卸载入口） |
| 11 | 会话搜索（Ctrl+K）/ 全文检索 | **ADR-014 附录 C-1 登记**（`session_search`）；直接实施项 M7-07（不构成 P1 门禁） | **P1** |
| 12 | 会话重命名 / 删除 | **ADR-014 附录 C-1 登记**（`session_rename` / `session_delete`）；直接实施项 M7-07 | **P1** |
| 13 | 内嵌浏览器 / 文件浏览器 / 记忆浏览器 | §4#10、D14 | P4（ADR-010 只读引用面板 S-11 为登记例外） |
| 14 | ~~多模态附件上传 UI~~ **P2 已登记：输入区附件条/预览（M10-05/ADR-035）** | §4#19 | P2 |
| 15 | 自动备份 / 加密备份 UI（P0 仅手动） | §4#13、D13 | P1 |
| 16 | 容量「一键归档」按钮（P0 仅提示占位） | D13 | P1 |
| 17 | 更新器 / 自动升级 UI | §4#23 | P3 |
| 18 | 「一键恢复」/ 热恢复按钮 | D4、ADR-004（C8） | 不计划 |
| 19 | 同步盘「仍要在此运行」覆盖开关 | A4、评审 #9 | 不计划 |
| 20 | 多 Agent 群聊 / @mention | §4#2 | P2（仅子 Agent 树 + 结果卡，不含群聊/@mention） |
| 21 | Dashboard / Files / Terminal / Jobs 多页面路由 | C1 单窗口约束 | 不采纳（形态改为覆盖层） |
| 22 | 遥测 / 崩溃上报 UI | §4#26 | 不计划 |
| 23 | 账号 / 云同步 / 多设备 UI | §4#27 | P6（需 ADR） |
| 24 | ~~导入 / 导出（JSON/JSONL）界面~~ **P2 已登记：S-06 导入入口/进度/结果（M10-04/ADR-034）；导出为 P1 既有** | §4#17 | P2 |
| 25 | 多供应商选择 / 全局记忆 / 失效只读 / 旧会话重选 / model 状态补选 | ADR-028 v0.9、M7-10（直接实施项，不构成 P1 门禁）；provider 失效禁用所有补选；只读态中断可用 | **P1** |

> **ADR-010（2026-09-24）登记例外**：S-11 文件引用面板（只读）、思考深度、模型与供应商配置三项 P0 能力为范围冻结的登记例外（豁免对价见 ADR-010 §7）；文件树浏览/改动视图/模型删除仍在 P1+/P4，不因本例外提前。
>
> **ADR-014（2026-09-30）登记更新**：① **真实连通性测试已转正式 P1 任务**（`provider_test` / `provider_models_fetch`，M7-06；超时 10s/5s，错误码 `provider_unreachable` / `provider_auth_failed`）——原「真实连通性测试仍在 P1+」表述作废；② 文件引用**上下文注入**转 P1（并入 M7-06，`session.send.references`），**文件树浏览/内容预览维持 P4**；③ 会话检索与管理（`session_search`/`session_rename`/`session_delete`）登记为 **P1 直接实施项**（M7-07，不构成门禁）；④ 权限档位（三档）见 §2.4 与 ADR-014（档位 ≠ 自定义规则编辑器，后者仍 P1 见 §8#7）。

---

## 9. 开放问题（需产品/架构确认后定稿）

| # | 问题 | 建议默认 | 影响 |
|---|---|---|---|
| Q1 | 会话列表默认分组：按状态 / 按 `runtime_id` / 纯时间倒序 | 按状态分组（§2.2） | 左栏信息架构；若按 runtime 分组需评估多运行时下的组数 |
| Q2 | 模型选择器位置：创建表单 / 输入区工具条 | **已裁定（M3-11 前置登记，2026-09-30）**：输入区选择器（ADR-010：作用于新建会话；会话内只读 chip）+ 保留新建表单手动输入（`session-model-input` 不移除/不改名）；空态/失效回退/不匹配校验口径见 §2.4 | UI-05 交互与后续「运行期切换模型」需求（需 ADR） |
| Q3 | 权限审批形态：非模态卡片（本规格）vs 模态弹窗（D9 措辞「弹窗」） | 非模态卡片（保证输入可用；Proma 参考） | 需评审确认与 D9 口径一致性 |
| Q4 | 右栏辅助面板是否 P0 必需；1280 宽下默认展开还是折叠 | 默认展开（≥1280），<1280 折叠为抽屉；右栏含文件引用面板（ADR-010，四分区） | 三栏在 1280×800 下的可用宽度 |
| Q5 | `session_dispose`（关闭会话）是否在 P0 暴露 UI 入口 | 暂不暴露（M3-02 未要求） | 会话生命周期完整性；暴露需定义关闭语义与二次确认 |
| Q6 | 会话重命名 / 删除是否需要 ADR 扩命令面 | 不扩（P0 不做） | 与 Hermes 参考的差距；**已由 ADR-014 登记（`session_rename` / `session_delete`；P1 直接实施项 M7-07，不构成门禁）** |
| Q7 | `Ctrl+K` 是否保留为 P1 搜索预留（P0 不绑定） | P0 不绑定，文档标注预留 | 快捷键冲突与用户预期 |
| Q8 | 顶栏状态条与 M3-02 已实现状态条如何合并（避免双状态条） | M3-03 将状态条并入顶栏，消息流上移 | 需在 M3-03 任务范围内登记 |
| Q9 | 设置页 P0 范围：`settings` 键白名单当前为空（`SETTINGS_KEY_ALLOWLIST=[]`）；备份提醒开关（M3-05）与工作区绑定（M3-08）键名/语义需登记 | 仅登记「备份提醒开关」与「工作区绑定」两个键，其余只读展示 | 设置页能否落地；键名是稳定契约，需 ADR/任务证据登记 |
| Q10 | 未备份提醒的关闭粒度：全局关闭 / 仅本次 | 全局开关（M3-05 DoD3「可开关」） | 设置键语义 |
| Q11 | Mock-only beta 标记展示位置（仅 mock-only 路径触发时） | 关于页 + 诊断包 + 启动后一次性横幅（M2-02M DoD3） | 当前为 real-adapter 路径，仅需预留 |
| Q12 | 权限卡是否显示 300s 剩余倒计时 | 显示（数据源为事件 ts + 300s） | 增加视觉噪音，但对「超时自动拒绝」的预期管理有益 |
| Q13 | 流式期间用户上滚后是否暂停自动滚动 | 暂停 + 「有新消息 ↓」（§2.3） | 与 Proma 行为对齐，需 E2E 覆盖 |
| Q14 | 会话草稿是否需要会话级隔离（当前实现为单一草稿） | 会话级草稿（客户端内存，不落库） | 切换会话时的数据丢失风险 |
| Q15 | 右栏「诊断入口」是否直接跳 S-07 还是内联显示容量 | 内联容量摘要 + 「导出诊断」按钮；分区顺序随 ADR-010 登记（运行时→权限→文件→诊断） | 减少一次跳转 |

---

## 10. 版本记录

| 版本 | 日期 | 变更 |
|---|---|---|
| v0.8 | 2026-10-18 | M7-04 标签页/分屏锚点与 C1 修订登记 |
| v0.9 | 2026-10-22 | ADR-028 v0.4：三官方运行时多供应商选择（§2.2）、全局记忆预填视为已选、供应商失效/删除只读（§2.4）、当前供应商回显（§2.5）、4 条文案（§5.1）、5 个锚点（§7.3，15→20）、§8 M7-10 P1 行 |
| v0.10 | 2026-10-23 | ADR-028 v0.5：provider+model 必选、旧会话重选（`session-provider-select[data-context=reselect]`）、只读态中断可用（§2.4 矩阵/§3.3）、自动路由过滤（§2.2）、5 条文案（§5.1）、锚点属性扩展（计数仍 20）、§8 M7-10 行 |
| v0.11 | 2026-10-23 | ADR-028 v0.6：旧会话适配器准备/失败回滚、model 空/失效一次性补选、`data-model-state`（§2.5/§7.3）、model 失效文案（§5.1）、§2.4 矩阵、§8 M7-10 行 |
| v0.12 | 2026-10-23 | ADR-028 v0.7：model 不属于 provider 计入 `invalid`（§2.5/§5.1/§7.3）、21 行真相表文案、§8 M7-10 行 |
| v0.13 | 2026-10-23 | ADR-028 v0.8：provider 空 model_state（任一启用 provider 存在→active）、UI 优先级（provider 失效禁用所有补选）、版本标签 |
| v0.14 | 2026-10-23 | ADR-028 v0.9：provider 空 model_state 明确“存在且启用”、`session-provider-select` 锚点日期 v0.14、补选 `session_busy` 上下文文案（不复用队列满文案）、版本记录 |
| v0.18 | 2026-11-05 | M10-00 P2 前置登记：S-14 工作流管理/运行视图（无画布）、S-15 外观设置、子 Agent 树/结果卡、多模态附件、i18n/主题；C4/C10/C11；§5.4 文案；§7.4 锚点 +7 组（22→29）；§8 更新；依据设计 v1.31/P2 v0.9 |
| v0.19 | 2026-11-05 | M10 方案决策记录 v0.5：C10 87；父会话授权/深链带 parent；`subagent-result` `pending/injected/folded`；`session_has_children` 父删除文案；testid 18/29 组不变；依据设计 v1.32/P2 v0.10 |
| v0.20 | 2026-11-14 | ADR-039 v1.0：S-00 校验中/进度、S-06 整套备份/旧 `single_file` 禁用/附件提示/维护页、S-08 检查中不显示/失败才降级、S-12 `incomplete_generation`；锚点 29/testid 18 不变；依据设计 v1.35/P2 v0.14 |
| v0.21 | 2026-11-17 | ADR-040 v1.0：S-00 x/8+已跳过 N/旧 daemon 兼容；S-08 调度器失败/超时降级与“完整性周期检查失败”；`health.storage_check` v2 `contract_version`/`planned_shards`/`skipped_shards`/`full_coverage` 只读展示；旧客户端 M10-03 发布门；锚点 29/testid 18 不变；依据设计 v1.36/P2 v0.15 |
| v0.23 | 2026-12-05 | ADR-042 v0.7 用户人工签署：S-00 升级/恢复/导入维护态（`data-status=maintenance`/`data-operation`/`data-phase`/`data-db-index`/`data-db-total`）；S-12 新增 `upgrade_failed|restore_failed|import_failed|schema_too_old|schema_too_new|rollback_active` 与 `data-status=rollback_active`；复用 `shell-fatal-*`；锚点 29/testid 18 不变；依据设计 v1.39/P2 v0.18 |
| v0.22 | 2026-11-26 | ADR-043 v0.2 四角色签署：思考块折叠/fidelity（`message-bubble[data-reasoning-*]`）、工具输出 live/preview/完整 artifact（`tool-call[data-output-*]`）、`run_no_progress`/25min/answer-complete 文案（`run-status[data-idle-*]`）、无 2h 警告；锚点 29/testid 18 不变；依据设计 v1.38/P2 v0.17 |

---

## 附录：界面 ↔ 需求/设计追溯

| 界面 | 需求编号 | 设计条款 | 实施任务 |
|---|---|---|---|
| S-01 阻断/迁移页 | CP-01（配置注册）、DS-01 | A4、D1、评审 #9 | M1-06 |
| S-02 主工作台 | UI-01、UI-02、UI-05、CP-03、CP-04 | D7、D8、§2.3 | M3-02 |
| S-03 权限待办 | SE-02、CP-05 | D9、附录 C `permissions` | M3-03（回环 M2-10） |
| S-04 运行时状态 | UI-02、RA-04、RA-05（P0 仅故障恢复） | D5、M1-10 | M3-03 |
| S-05 设置 | CP-01、DS-03、DS-05 | D7、D10、D14、D13 | M3-05 / M3-08 |
| S-06 备份与恢复 | DS-05 | D13、评审 #6、T8/T9 | M3-04 |
| S-07 诊断导出 | DS-01、SE-03（诊断非审计） | D11、D13、ADR-007 | M3-05 |
| S-08 降级横幅 | CP-03、CP-05 | D4、D8、ADR-004/007 | M2-07 / M3-06 |
| S-09 核心未响应 | CP-03 | D2、M2-07 | M2-07 |
| S-10 关于 | RA-01（协议版本） | D7、§2.1 | M3-05 |
| S-11 文件引用面板 | UI-07 | D7、D9、ADR-010 | M3-09 |
| S-14 工作流管理/运行视图 | CP-06、PF-02、UI-04（画布除外） | D12、ADR-031 | M10-01 |
| S-15 外观设置 | §4#25 | ADR-036 | M10-06 |

---

*文档结束。本文件为 UI 设计输入，不构成冻结基线；任何与《设计文档》当前冻结版冲突之处以设计文档为准，实现偏差须先提 ADR。*
