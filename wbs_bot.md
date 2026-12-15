# 工程开发任务清单（WBS）：Bot 模式（Bot Mode）

| 属性 | 内容 |
| --- | --- |
| **关联设计文档** | 功能设计文档（FDD）：Bot 模式（v1.3 定稿版） |
| **关联 ADR** | ADR-047（v0.1） |
| **目标系统** | Aether Core / Control / Security / Runtime / App UI |
| **状态** | 待排期执行 |

---

## Phase 0：前置技术验证与协议基线（阻塞项，优先启动）

| 任务 ID | 端侧 | 任务名称与关键实现细节 | 前置依赖 | 验收标准（DoD） |
| --- | --- | --- | --- | --- |
| **T0-1** | Core / Runtime | **四大 Runtime 工具拦截实测**：实测 `claude-code`、`codex`、`deepseek-harness`、`grok-build` 的工具白名单参数（如 `--allowedTools`、`--strict-mcp-config`）及收尾工具注入能力，在适配器元数据中硬编码声明 `isolation_level`（`enforced` 或 `prompt_only`）。 | 无 | 产出实测矩阵，4 个适配器均完成 `isolation_level` 与收尾工具支持度标记（矩阵：`docs/T0-1-工具拦截实测矩阵.md`）。 |
| **T0-2** | Core / Security | **规范化工具 ID 映射表（Canonical Tool IDs）**：在 Runtime Adapter 层建立标准能力名（`fs.read`、`fs.write`、`exec`、`memory.*` 等）与各 Runtime 原生工具名的双向映射，解决跨 Runtime 降级时的工具命名空间不一致问题。 | T0-1 | 同一份 `tool_allowlist_json` 在不同 Runtime 间降级切换时能正确映射出交集工具列表。 |
| **T0-3** | Core / Config | **运行期熔断开关**：在系统配置中接入隐藏开关 `enable_session_bot_delegation`（默认 `true`），支持热关闭会话内自主派遣能力而不影响单 Bot 会话与工作流。 | 无 | 修改配置为 `false` 后，普通助手会话不再注册 `delegate_to_*` 工具且拦截已有派遣请求。 |

---

## Phase 1：数据存储层与同步原语（SQLite & Local FS）

| 任务 ID | 端侧 | 任务名称与关键实现细节 | 前置依赖 | 验收标准（DoD） |
| --- | --- | --- | --- | --- |
| **T1-1** | Core / DB | **SQLite `bots` 表幂等迁移**：应用层事务重命名 `presets -> bots` 并扩展字段；动态读取本机可用默认 `runtime_id` 填充存量记录；为 3 个内置项初始化默认白名单及 `accepts_from_json = '["general_assistant", "workflow"]'`（保持可编辑、不可删除）。 | T0-2 | 存量数据与内置预设无损迁移，未安装 `claude-code` 的环境也能自动绑定本机可用运行时。 |
| **T1-2** | Core / DB | **`sessions` 表迁移与显式形态锁定**：重命名 `preset_id -> bot_id`（`ON DELETE SET NULL`），新增 `session_type`（`'general' \| 'single_bot'`）、`bot_name_snapshot`、`allowed_bots_json`、`bot_delegation_counts_json`，废除通过 `bot_id IS NULL` 推断会话类型。 | T1-1 | 物理删除已归档 Bot 后，其历史会话重启加载仍严格保持 `single_bot` 形态与原名称快照。 |
| **T1-3** | Core / Memory | **跨会话记忆存储与单写队列（Single-Writer Queue）**：管理 `<data_dir>/bots/<bot_id>/memory.md`（$8192\text{ Bytes}$ 上限）与 `archive.md`；将 Agent 写入、UI 编辑与物理删除统一纳入内存级串行队列，实现文件哈希乐观锁（含确认卡片落盘前二次哈希校验）及合并前撤销快照。 | T1-1 | 并发写入不发生覆盖；超 $8192\text{ B}$ 返回 `MEMORY_CAPACITY_EXCEEDED`；卡片挂起期间手动改文件后点确认能准确提示冲突。 |

---

## Phase 2：安全门禁、权限合成与运行时适配

| 任务 ID | 端侧 | 任务名称与关键实现细节 | 前置依赖 | 验收标准（DoD） |
| --- | --- | --- | --- | --- |
| **T2-1** | Core / Control | **降级链解析与可用性校验**：按 `[主配置] + model_fallback_json` 顺序检测 Runtime、API 凭据与模型；命中降级项时返回状态供前端常驻展示；全不可用时直接拒绝启动并返回结构化缺失列表（严禁静默回退默认助手）；子代理强制继承父级生效 `runtime_id`。 | T0-2, T1-1 | 模拟主模型凭据失效可平滑降级并返回降级标识；全失效时阻断启动并明确报错。 |
| **T2-2** | Core / Security | **能力白名单与权限合成引擎**：计算 `tool_allowlist_json ∩ CanonicalTools`；实现 `EffectivePolicy = min(BotPolicy, SessionPolicy)`（`allow > ask > deny`）；当 `memory_enabled == 0` 时自动剔除 `memory.*` 工具并拦截写入（返回 `MEMORY_DISABLED`）；为内核 `submit_task_result` 开设白名单豁免通道（仅限编排上下文可见）。 | T0-2, T1-1 | 关闭记忆的 Bot 无法调用任何记忆工具；独立单 Bot 会话中看不到 `submit_task_result`。 |
| **T2-3** | Core / Security | **记忆路由重定向与边界拦截**：工具路由层将 `memory.*` 强制重定向至 `bots/<bot_id>/memory.md`；拦截针对工作区记忆（`AGENTS.md / AETHER.md / CLAUDE.md`）及跨 Bot 目录的读写请求。 | T1-3, T2-2 | Bot 尝试读取或修改工作区 `AGENTS.md` 时被工具门禁直接拒绝（证据：`docs/T2-3-证据.md`）。 |
| **T2-4** | Core / IPC | **运行时工具目录拉取与缓存**：实现 `runtime.list_tools` IPC，拉取 adapter 工具清单并写入本地缓存，离线时返回缓存并标记 `is_cached: true`。 | T0-2 | 断网状态下打开 Bot 编辑器仍可加载上次缓存的工具列表。 |

---

## Phase 3：统一编排内核与生命周期 IPC

| 任务 ID | 端侧 | 任务名称与关键实现细节 | 前置依赖 | 验收标准（DoD） |
| --- | --- | --- | --- | --- |
| **T3-1** | Core / Kernel | **`BotExecutionKernel` 与树形取消令牌**：统一承接自主派遣与工作流节点运行；绑定树形 Cancellation Token，触发 Abort 时严格按「释放挂起 UI 审批/确认 $\rightarrow$ 级联终止子代理 $\rightarrow$ 终止主 Runtime 进程」顺序清理资源。 | T2-1, T2-2 | 任务在等待审批卡片期间点击 Abort，弹窗立即关闭、单写队列解锁且无残留子进程（`session_interrupt` 先释放派遣/记忆确认；权限等待由 run 取消令牌按 `permission.cancelled` 收口，再级联子会话与 Runtime）。 |
| **T3-2** | Core / Kernel | **会话自主派遣协议（General Assistant $\rightarrow$ Bot）**：按 `delegate_to_<short_uuid>`（8位/冲突扩展12位）动态注册工具并在 `description` 首行写入 `【目标角色：<bot.name>】`；校验双向授权与深度=1防环；仅在实际拉起 Runtime 时递增调用计数（拒批首次确认弹窗不扣减），达上限后动态移除工具并注入系统提示。 | T1-2, T3-1 | 中文名与重名 Bot 均能稳定触发派遣；被调起 Bot 无法二次派遣；拒批弹窗不消耗 `delegate_limit`；支持动态工具的适配器物理移除超限工具，其它运行时返回明确的 `bot_delegate_limit_reached` 与移除提示（证据：`docs/T3-2-证据.md`）。 |
| **T3-3** | Core / Kernel | **结构化结果信封三段式提取协议**：优先通过注入的 `submit_task_result` 获取 JSON 信封；若 Runtime 不支持注入或模型未调用，由内核复用**调用方当前模型**执行 Structured Output 兜底提取，仍失败则返回截断（$4\text{ KiB}$）末轮原始输出的保底信封。 | T0-1, T3-1 | 在支持与不支持工具注入的两类 Runtime 上，最终均能稳定向调用方回灌合法结构化信封。 |
| **T3-4** | Core / Workflow | **工作流 Bot 节点与后台审批状态机**：扩展 `NodeType::Bot`，校验 `"workflow" IN accepts_from_json` 及 `.aether/artifacts/<workflow_run_id>/` 边载荷产物与 Schema；支持 Bot 运行权限模式：配置 `full_access` 时直接放行，需审批时当前分支进入 `paused_for_approval` 状态并按 $3\text{ 秒}$ 窗口合并推送系统通知。 | T3-1, T3-3 | 多工作流并发运行同一模板产物路径互不冲突；后台工作流遇到 `ask` 工具时进入 `paused_for_approval` 且合并通知。 |
| **T3-5** | Core / IPC | **生命周期与两阶段导入导出 IPC**：实现 `bot.list`、`bot.save`、`bot.duplicate`、`bot.archive`、`bot.restore`、`bot.delete`（校验无活跃 Run 后删库与目录）、`bot.memory.get/update`、`bot.export`、`bot.import.preview`（返回高危权限高亮标记及依赖检查）与 `bot.import.confirm`（生成新 UUID、重名自动加后缀）。 | T1-3, T2-4 | 正在执行任务的 Bot 无法被物理删除；导出文件不含凭据与记忆；导入缺失运行时 Bot 可成功保存并标记不可用。 |

---

## Phase 4：前端 UI 与人机协同交互

| 任务 ID | 端侧 | 任务名称与关键实现细节 | 前置依赖 | 验收标准（DoD） |
| --- | --- | --- | --- | --- |
| **T4-1** | App UI | **Bot 编辑器与安全提示**：支持基础配置、降级链编排、工具白名单勾选（含手动输入兜底）、运行权限模式（含 `full_access` 选项）及内置 Bot 克隆；当 `isolation_level == "prompt_only"` 或同时开启 `memory_enabled` 与 `exec` 时展示醒目提示。 | T2-4, T3-5 | 切换至 `prompt_only` 运行时或勾选 `exec` + 记忆时，界面实时出现对应的隔离/沙箱提示。 |
| **T4-2** | App UI | **会话入口与状态徽标**：实现输入框 `@bot` 选择手势与 Bot 详情页启动单 Bot 会话；基于 `session_type` 渲染专属图标与前缀；会话头部常驻降级状态徽标与隔离等级标识。 | T1-2, T2-1 | 单 Bot 会话与普通助手会话在侧边栏及头部视觉区分清晰，降级徽标刷新后不丢失。 |
| **T4-3** | App UI | **记忆编辑器与确认/撤销卡片**：提供 `memory.md` 与 `archive.md` 双栏编辑（实时字节计数 $\le 8192\text{ B}$）；对话流内实现记忆写入 Diff 确认卡片、乐观锁冲突刷新提示及合并后的“恢复合并前版本”撤销按钮。 | T1-3, T3-5 | 超出 $8192\text{ B}$ 禁止保存；触发记忆合并确认后点击撤销可完整还原合并前内容（证据：`docs/T4-3-证据.md`）。 |
| **T4-4** | App UI | **全局待办审批中心（Approval Center）**：针对后台工作流多并发进入 `paused_for_approval` 的场景，实现顶栏「待审批队列（带数字角标）」侧滑抽屉与工作流节点琥珀色呼吸灯徽标；按 `工作流实例 > 节点名称` 分组展示来源、目标 Bot、拟执行操作/Diff，支持逐项审批/拒绝、同工作流批量允许，以及新条目尾部追加防跳动与防重复点击锁定。 | T3-4 | 后台同时触发多个工作流审批时，不弹出模态框抢占焦点，抽屉内可稳定分组与批量处理。 |
| **T4-5** | App UI | **导入预览与高危权限高亮弹窗**：调用 `bot.import.preview` 预览配置与缺失依赖；当配置中存在 `full_access` 或预设为 `"allow"` 的高危工具（`exec`、`fs.write` 等）时，在弹窗中以警示色高亮列出申请的高危权限，需用户显式点击确认后调用 `bot.import.confirm` 落库。 | T3-5 | 导入包含高危权限的 `.bot.json` 配置文件时，弹窗明确高亮风险项并阻断静默导入。 |

---

## 研发排期与并行推进建议

* **第 1 周（解耦阻断）**：后端优先完成 **Phase 0（T0-1 ~ T0-3）** 与 **Phase 1（T1-1 ~ T1-3）**，锁定 Canonical Tool IDs 与数据库 Schema；前端同步基于 IPC 契约搭建 **T4-1** 与 **T4-2** 的静态表单与列表视图（Mock 数据联调）。
* **第 2 周（核心闭环）**：后端完成 **Phase 2** 安全门禁与 **Phase 3（T3-1 ~ T3-3, T3-5）** 编排内核及生命周期接口；前端完成 **T4-3** 记忆编辑器与 **T4-5** 导入高危权限弹窗联调。
* **第 3 周（工作流与并发审批联调）**：后端落地 **T3-4** 工作流节点与 `paused_for_approval` 状态机；前后端重点联调 **T4-4** 全局待办审批中心交互及树形取消令牌的极端 Abort 边界测试。