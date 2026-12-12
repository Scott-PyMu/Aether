# 功能设计文档（FDD）：Bot 模式（Bot Mode）

| 属性 | 内容 | 
| ----- | ----- | 
| **文档版本** | v1.3（最终开发基线定稿） | 
| **关联 ADR** | ADR-047（v0.1） | 
| **目标系统** | Aether Core / Control / Security / App UI | 
| **状态** | 已定稿（对应 ADR-047 V1 交付范围） | 

## 1. 概述与设计目标

### 1.1 背景

当前系统仅提供轻量级的 `Preset`（预设），缺乏独立的能力边界、专属跨会话记忆以及多实体编排能力。本设计旨在将 `Preset` 原地演进为 **Bot（职责配置单元）**，构建包含**身份与配置、能力硬隔离、跨会话文件记忆、工作流与会话内编排**的完整功能闭环。

### 1.2 核心设计原则

1. **配置复用与引用**：Bot 是静态配置单元（非常驻进程），通过引用绑定运行时（Runtime）、模型与工具，避免配置冗余与状态漂移。

2. **安全与隔离底线**：工具白名单严格独立（不继承调用方），权限取交集（就严原则），严禁 Bot 之间互相调用（防死循环与权限逃逸）。

3. **诚实分级**：根据底层 Runtime 的实际能力，在 UI 明确标识隔离等级（工具级强制 vs 仅提示词约束），不夸大安全能力。

4. **单一真相源（SSOT）**：Bot 元数据以 SQLite 为真相源；Bot 记忆以本地 Markdown 文件为真相源，杜绝双写同步问题。

## 2. 系统架构与核心概念

### 2.1 实体关系与分层架构

```
+-------------------------------------------------------------------+
|                           UI & IPC Layer                          |
|  [Bot 编辑器]   [@bot 会话入口]   [记忆编辑器]   [全局审批抽屉/视图] |
+---------------------------------+---------------------------------+
                                  |
+---------------------------------v---------------------------------+
|                     Control & Orchestration Layer                 |
|  +-----------------------+   +---------------------------------+  |
|  |   Session Manager     |   |   Unified Bot Execution Kernel  |  |
|  | (单Bot锁定 / 普通助手)  |   | (工作流节点 & 会话自主派遣共用)    |  |
|  +-----------------------+   +---------------------------------+  |
+----------------+---------------------------------+----------------+
                 |                                 |
+----------------v----------------+   +------------v----------------+
|    Capability & Security Gate   |   |       Memory Subsystem      |
|  - 规范化工具ID & 硬白名单过滤   |   |  - <data_dir>/bots/<id>/    |
|  - 权限交集 (Bot ∩ Session)     |   |  - 统一单写队列 & 乐观锁     |
|  - 隔离分级声明与拦截             |   |  - 8KiB上限 & 写入确认回环   |
+----------------+----------------+   +-----------------------------+
                 |
+----------------v--------------------------------------------------+
|                    Runtime & Adapter Layer                        |
|  claude-code  |  codex  |  deepseek-harness  |  grok-build        |
+-------------------------------------------------------------------+

```

### 2.2 会话形态定义

系统通过数据库显式字段 `session_type` 严格区分两种会话形态（**严禁**通过 `bot_id IS NULL` 隐式推断，防止物理删除 Bot 后历史单 Bot 会话发生状态退化），并在会话列表通过**专属图标 + 标题前缀**进行视觉区分：

| 维度 | 单 Bot 会话（`session_type = 'single_bot'`） | 普通助手会话（`session_type = 'general'`） | 
| ----- | ----- | ----- | 
| **创建入口** | 输入框 `@bot` 选择手势 / Bot 详情页发起 | 默认新建会话 | 
| **绑定关系** | 创建时锁定 `bot_id` 与 `bot_name_snapshot`，生命周期内**不可更换**；若原 Bot 被物理删除，`bot_id` 置空后会话转为只读归档态 | `bot_id = NULL`，使用全局默认运行时与模型 | 
| **系统提示词** | 创建时拼装（Bot 提示词 + Bot 记忆 + 工作区记忆）并冻结 | 创建时拼装（默认提示词 + 工作区记忆）并冻结 | 
| **自主派遣权** | **禁止**派遣其他 Bot（等价于 Bot 互调） | **允许**调用当前会话已勾选授权的 Bot | 
| **记忆写入目标** | 仅写入该 Bot 自有记忆（`bots/<id>/memory.md`） | 仅写入工作区记忆（`AGENTS.md` 等） | 

## 3. 数据模型与存储设计

### 3.1 SQLite 数据库迁移（`presets` $\rightarrow$ `bots`）

迁移在应用层事务中幂等执行，原地演进 `presets` 表，保留既有 `id` 与 3 个内置项（内置项保持“可编辑、不可删除”，支持克隆）。

```
-- 1. 重命名并扩展表结构
ALTER TABLE presets RENAME TO bots;

ALTER TABLE bots ADD COLUMN description TEXT DEFAULT '';
ALTER TABLE bots ADD COLUMN avatar_ref TEXT;
-- 注意：迁移时由应用层动态读取当前系统默认运行时并写入，而非硬编码特定厂商
ALTER TABLE bots ADD COLUMN runtime_id TEXT NOT NULL DEFAULT '';
ALTER TABLE bots ADD COLUMN model_id TEXT;
ALTER TABLE bots ADD COLUMN thinking_depth TEXT;
ALTER TABLE bots ADD COLUMN model_fallback_json TEXT DEFAULT '[]'; -- JSON 数组: [{"runtime_id": "...", "model_id": "..."}]
ALTER TABLE bots ADD COLUMN permission_json TEXT DEFAULT '{}'; -- 权限配置（支持细粒度策略或 full_access 模式）
ALTER TABLE bots ADD COLUMN tool_allowlist_json TEXT DEFAULT '[]'; -- 存储规范化工具 ID: ["fs.read", "exec", ...]
ALTER TABLE bots ADD COLUMN delegate_limit INTEGER NOT NULL DEFAULT 5;
ALTER TABLE bots ADD COLUMN accepts_from_json TEXT DEFAULT '["general_assistant", "workflow"]'; -- 允许被调用的来源枚举
ALTER TABLE bots ADD COLUMN can_delegate_to_json TEXT DEFAULT '[]'; -- V1 保留字段，UI 不暴露
ALTER TABLE bots ADD COLUMN memory_enabled INTEGER NOT NULL DEFAULT 1;
ALTER TABLE bots ADD COLUMN archived_at INTEGER;

-- 2. 会话表关联更新
ALTER TABLE sessions RENAME COLUMN preset_id TO bot_id;
-- 显式区分会话形态，避免 Bot 物理删除导致 ON DELETE SET NULL 后历史单 Bot 会话异变为普通助手会话
ALTER TABLE sessions ADD COLUMN session_type TEXT NOT NULL DEFAULT 'general'; -- 'general' | 'single_bot'
ALTER TABLE sessions ADD COLUMN bot_name_snapshot TEXT; -- 创建时快照 Bot 名称，Bot 删除后仍可完整展示历史标题
ALTER TABLE sessions ADD COLUMN allowed_bots_json TEXT DEFAULT '[]'; -- 普通助手会话可派遣的 Bot 名册
ALTER TABLE sessions ADD COLUMN bot_delegation_counts_json TEXT DEFAULT '{}'; -- 记录 {"<bot_id>": count}

```

**应用层迁移后置填充规则**：

1. 查询当前全局默认 `runtime_id`（若未配置则回退至本机首个已安装的可用 Runtime），批量填充存量 `bots` 记录的 `runtime_id`。

2. 针对历史 `sessions` 表中 `bot_id IS NOT NULL` 的既有记录，回填 `session_type = 'single_bot'` 及对应的 `bot_name_snapshot`。

3. 针对 3 个存量内置预设：显式初始化其职责对应的默认规范化 `tool_allowlist_json`（如只读代码分析工具集），并将 `accepts_from_json` 初始化为 `'["general_assistant", "workflow"]'`，确保开箱即可被派遣与编排。

### 3.2 本地文件系统存储（记忆真相源）

每个开启记忆的 Bot 在应用数据目录下拥有独立目录：

* **活跃记忆**：`<data_dir>/bots/<bot_id>/memory.md`（大小硬上限 $8\text{ KiB} = 8192\text{ Bytes}$）

* **归档记忆**：`<data_dir>/bots/<bot_id>/archive.md`（用于存放用户手动停用的记忆条目）

**`memory.md` 格式规范**：

```
## 代码风格偏好
- 优先使用 Rust 的 `thiserror` 定义库级错误，应用层使用 `anyhow`。 <!-- source: session_89a2f, time: 2026-12-11T14:30:00Z -->
- 严禁在异步锁（Mutex）跨越 `.await` 边界。 <!-- source: session_90b1c, time: 2026-12-11T16:10:00Z -->

```

## 4. 核心子系统详细设计

### 4.1 运行时绑定、降级链与隔离分级

1. **启动与降级解析**：

   * 启动 Bot 会话或执行 Bot 任务时，按 `[主配置] + model_fallback_json` 顺序检查可用性（检查项：Runtime 是否已安装、API 凭据是否就绪、Model 是否在清单内）。

   * 若命中降级项，启动运行并在**会话头部常驻展示降级状态徽标**（如：`已降级至 DeepSeek-V3`），不使用一次性 Toast。

   * 若所有项均不可用，**直接拒绝启动**，返回结构化错误明确列出缺失项（如 `缺失运行时: codex; 缺失凭据: OPENAI_API_KEY`），严禁静默回退到全局默认助手。

   * **子代理约束**：Bot 派生子代理（ADR-032）时，强制继承父级当前生效的 `runtime_id`，禁止跨运行时派生。

2. **规范化工具目录与隔离分级**：

   * **规范化工具 ID 映射（Canonical Tool IDs）**：为解决不同 Runtime 原生工具命名不一致（如 `Read` vs `fs.read`、`Bash` vs `exec`）导致的跨 Runtime 降级工具丢失问题，所有 Runtime Adapter 必须维护 `canonical_id <-> native_tool_name` 的双向映射表；Bot 配置的 `tool_allowlist_json` 统一存储 `canonical_id`。

   * 新增 IPC `runtime.list_tools(runtime_id)`：拉取 adapter 的 `tools.list` 并附带其支持的 `canonical_id` 列表写入本地缓存；运行时离线时返回上次缓存，同时允许用户在 UI 手动输入工具名兜底。

   * **隔离分级声明**：每个 Runtime 在元数据中声明 `isolation_level: "enforced" | "prompt_only"`。

     * `enforced`（工具级强制）：Aether 在拉起 adapter 参数或网关层硬过滤名单外工具。

     * `prompt_only`（仅提示词约束）：注入系统提示词约束，并在 UI 编辑器与会话头部醒目标注“仅提示词约束，非硬隔离”。

### 4.2 能力白名单与权限合成引擎

1. **工具硬白名单、记忆状态联动与内置收尾工具豁免**：

   * 传递给 Runtime 的工具列表，先通过 `bot.tool_allowlist_json` 与目标 Runtime 支持的 `canonical_id` 集合求交集，再映射为该 Runtime 对应的 `native_tool_name`。

   * **记忆开关联动过滤**：当 `bot.memory_enabled == 0` 时，Capability & Security Gate 自动从运行时有效工具集中剔除所有 `memory.*` 工具（防止记忆关闭后仍静默写入永不注入的 `memory.md`）；若底层适配器未支持硬过滤仍发起调用，工具路由层直接拦截并返回 `MEMORY_DISABLED` 结构化错误。

   * 当普通助手调用 Bot 时，被调起 Bot **完全使用自身的白名单**，不与调用方会话取交集。

   * **内核收尾工具豁免通道**：仅当 Bot 运行在 `BotExecutionKernel` 编排上下文（会话派遣或工作流节点）且目标 Runtime 支持动态工具注入时，Capability & Security Gate 允许额外注入内置收尾工具 `submit_task_result`（免受 `tool_allowlist_json` 拦截）；在单 Bot 独立会话中严禁注入该工具。

2. **权限合成算法与 `full_access` 模式**：

   * 权限决策支持在 Bot 配置中指定 `full_access`（全放行预设，所有白名单内资源策略均为 `allow`）或细粒度策略映射，最终遵循 **就严原则（交集）**：
     

     $$
     \text{EffectivePolicy}(r) = \min\big(\text{BotPolicy}(r), \text{SessionPolicy}(r)\big)
     $$

     
     其中权限宽松度排序为：`allow` > `ask` > `deny`。

   * 任何写操作（如 `fs.write`）若最终合成策略为 `ask`，必须通过 `permission.request` 请求用户审批；若 Bot 配置为 `full_access` 且运行在无会话受限的独立工作流中，直接放行无需人工干预。

3. **Shell 工具与文件隔离边界声明**：

   * 路径级隔离规则仅对受控文件工具（`fs.*`、`memory.*`）生效。若用户为 Bot 授权了终端执行工具（如 `exec` / `bash`），进程内命令受限于底层 OS 沙箱权限，可能绕过应用层路径拦截。

   * 当开启跨会话记忆的 Bot 勾选 `exec` 类工具时，Bot 编辑器需展示风险提示告知上述隔离边界。

### 4.3 跨会话记忆子系统

1. **注入机制**：

   * 建会话时，若 `bot.memory_enabled == 1` 且 `memory.md` 存在，读取全文作为 `<bot_memory>` 块拼入 `sessions.system_prompt` 并冻结。

   * **生效时机**：当前会话写入的记忆在**下一次新建会话**时生效（按决策要求，UI 不做额外提示）。

2. **读写隔离与重定向**：

   * 在单 Bot 会话或 Bot 被编排执行时，工具路由层将 `memory.read / memory.append / memory.write` **强制重定向**至 `<data_dir>/bots/<bot_id>/memory.md`。

   * **禁止** Bot 读写工作区记忆文件（`AGENTS.md / AETHER.md / CLAUDE.md`）及其他 Bot 的记忆目录，底层权限闸门直接拦截针对受保护路径的受控文件工具请求。

3. **统一单写队列、乐观锁与 8 KiB 容量控制**：

   * **全链路并发控制**：所有对 `memory.md` 与 `archive.md` 的写入（包括 Agent 工具调用与 UI 端 `bot.memory.update` 手动保存）均路由至按 `bot_id` 分区的内存级**串行单写队列（Single-Writer Queue）**，防止前后台并发覆盖。

   * **双向乐观锁与挂起卡片二次校验**：

     * UI 手动保存需携带读取时的内容哈希（`expected_hash`）；若期间后台已落盘新记忆，返回版本冲突错误由前端引导刷新合并。

     * 当 Agent 发起记忆写入并触发 UI 确认卡片时，系统记录卡片生成时的 `base_hash`。用户在前端点击“确认”落盘前，队列内部必须二次比对当前文件哈希与 `base_hash`；若期间用户已在记忆编辑器手动修改过文件，拒绝直接覆盖并提示“记忆文件已更新，请重新确认”。

   * **容量校验**：计算写入后的 `memory.md` 字节数。若 $> 8192\text{ Bytes}$，拒绝写入并向模型返回可操作错误：`MEMORY_CAPACITY_EXCEEDED (Current: X bytes, Attempted: Y bytes, Limit: 8192 bytes)`，引导模型在对话中提议合并/精简现有条目。

   * **用户确认**：若该 Bot 开启了写入确认（默认开启），暂停工具执行并向 UI 推送确认卡片（展示 Diff / 拟写入内容）；用户确认后落盘，若为合并操作需保留撤销快照。

### 4.4 统一编排内核（工作流 & 会话自主派遣）

工作流 Bot 节点与会话内自主派遣底层共用 **`BotExecutionKernel`**，确保一致的审计日志（Run 记录）、信封格式与中止控制。

#### A. 任务生命周期与级联中止协议（Cancellation Tree）

* 每个通过 `BotExecutionKernel` 启动的 Run 均绑定一个树形取消令牌（`CancellationToken`）。

* 当用户点击前端「中止（Abort）」、工作流整体终止或父级会话被关闭时，内核严格按以下三步逆序回收资源，杜绝孤儿进程与队列死锁：

  1. **释放挂起审批**：立即关闭当前 Run 关联的所有挂起 UI 审批通道（包括首次派遣确认、工具权限审批 `permission.request`、记忆写入确认卡片），统一向等待协程返回 `Cancelled` 错误并通知前端移除对应卡片。

  2. **级联终止子代理**：向该 Run 派生的所有子代理（ADR-032）广播取消信号并等待退出。

  3. **终止主 Runtime 进程**：向底层 adapter 进程发送 `SIGTERM`/`SIGKILL` 并写入 `status: "aborted"` 审计记录。

#### B. 会话内自主派遣（普通助手 $\rightarrow$ Bot）

1. **工具映射与命名碰撞检测**：普通助手创建/配置时，用户在 `allowed_bots_json` 中显式勾选可调用的 Bot（默认空）。系统将每个勾选的 Bot 动态注册为一个独立工具：

   * `name`: `delegate_to_<short_uuid>`（默认取 `bot_id` 前 8 位纯 ASCII 字符；构建会话工具表时执行前缀冲突检测，若发生碰撞则自动扩展至 12 位）

   * `description`: `"【目标角色：<bot.name>】<bot.description>\n输入契约：请明确描述任务目标、上下文文件路径及预期产物。"`（首行强制锚定目标 Bot 名称，确保模型准确识别）

2. **双向授权校验**：

   * 调用前校验：`target_bot.id IN session.allowed_bots_json` **AND** `("general_assistant" IN target_bot.accepts_from_json)`。任一不满足直接拒绝。

3. **限额与防环**：

   * **深度限制 = 1**：被调起的 Bot 运行时，其上下文中**不注册**任何 `delegate_to_*` 工具，从物理上杜绝嵌套调用与环形调用。

   * **次数上限与扣减时机**：检查 `session.bot_delegation_counts_json[bot_id] < bot.delegate_limit`（默认 5 次）。**仅当 `BotExecutionKernel` 正式拉起 Runtime 执行任务时递增计数**（用户在首次确认弹窗中点击“拒绝”不消耗配额；任务启动后的执行失败计入配额）。达到上限时，立即从当前会话可用工具列表中移除该 Bot 工具，并向模型注入系统提示说明已达调用上限。

4. **首次确认与三段式结构化信封生成协议**：

   * 某 `(session_id, bot_id)` 组合首次调用时，触发确认弹窗（展示调用意图与目标 Bot 信息，提供“本会话不再询问”勾选）。

   * 执行期间前端展示可展开的工具卡片，支持点击**中止（Abort）**。

   * **三段式信封生成协议**：为兼容不同 Runtime 能力并保证稳定回灌标准 JSON 信封，`BotExecutionKernel` 按以下优先级执行提取：

     1. **第一阶段（内置收尾工具）**：若目标 Runtime 支持动态工具注入，注入 `submit_task_result` 引导被调起 Bot 主动提交结构化结果。

     2. **第二阶段（调用方模型结构化提取）**：若目标 Runtime 不支持动态工具注入，或模型未调用 `submit_task_result` 即结束回合，内核截取其末轮文本输出，**复用调用方（普通助手）的当前模型**执行一次轻量 Structured Output 提取。

     3. **第三阶段（保底原文信封）**：若上述结构化提取仍因模型能力或格式异常失败，内核直接封装保底信封（将截断至 $4\text{ KiB}$ 的原始末轮输出填入 `conclusion`），确保编排流程永不因解析失败中断：

     ```
     {
       "status": "success | failed | aborted",
       "caller": "session_123",
       "intent": "审查 auth.rs 的并发安全性",
       "conclusion": "发现 2 处潜在死锁风险...",
       "artifacts": [
         { "type": "report", "path": ".aether/artifacts/run_7f3a/review_01.md" }
       ],
       "open_questions": ["是否允许引入 tokio::sync::RwLock 替代 std::sync::Mutex？"]
     }
     
     ```

#### C. 工作流编排（Workflow Bot Node）与多并发审批交互设计

1. **节点扩展与调用鉴权**：

   * 在 ADR-031 的 `NodeType` 中新增 `NodeType::Bot { bot_id: String }`。

   * 调度执行节点前，校验 `"workflow" IN target_bot.accepts_from_json` 且目标 Bot 未被归档；若未授权，直接将节点置为失败并按 `on_failure` 策略流转。

2. **权限挂起与全局审批队列交互规范（`paused_for_approval`）**：

   * **免打扰放行**：若节点绑定的 Bot 权限配置为 `full_access`，执行期间所有白名单内操作直接放行，无需挂起。

   * **状态切换与节流通知**：当非 `full_access` 节点触发需要审批的操作（如策略为 `ask` 的工具调用或记忆写入确认）时，该节点立即进入 `paused_for_approval` 状态（仅挂起当前分支协程，不阻塞工作流中其他并行分支）。系统触发操作系统级通知与应用内角标提醒；为避免并行分支同时触发产生“通知风暴”，**同一工作流实例在 $3\text{ 秒}$ 窗口内的多次审批请求合并为一条聚合系统通知**（如：`工作流「发布检查」有 3 项操作等待审批`），点击通知直接定位至全局审批中心。

   * **全局待办审批中心（Approval Center）与防抢占弹窗**：

     * **禁止堆叠全屏模态框**：后台工作流产生的审批请求**严禁**在屏幕中央连续弹出模态框打断用户当前操作，而是统一进入应用顶栏「待审批队列（带数字角标）」侧滑抽屉，同时在工作流画布对应节点上显示琥珀色呼吸灯徽标。

     * **分组展示与批量决策**：审批抽屉默认按 `工作流实例 > 节点名称` 分组，清晰展示「来源工作流 / 节点名 / 目标 Bot / 请求操作（工具名+参数或记忆 Diff） / 等待时长」，支持单条「允许 / 拒绝」以及同工作流下的「全部允许（仅限本次工作流运行）」。

     * **队列防跳动与并发保护**：新审批到达时默认追加至队列尾部，不抢占用户当前正在阅读或操作的高亮条目；用户点击决策按钮时锁定该条目防重复提交，决策完成后平滑移除并自动聚焦下一条待办。

3. **边载荷契约（Edge Payload Contract）与多实例路径隔离**：

   * 上游节点输出必须落盘至工作区指定文件或实例隔离的产物目录 `.aether/artifacts/<workflow_run_id>/` 下（避免并发运行多个相同工作流实例时发生路径覆盖）。

   * 边定义中声明 `artifacts` 引用路径及可选的 JSON Schema，执行器在节点流转前校验产物存在性与 Schema 合法性。

4. **失败策略**：由工作流边/节点配置的 `on_failure: "abort" | "retry(n)" | "branch(target_node_id)"` 决定走向，上游 Bot 仅接收失败信封，无权自行更改路由。

## 5. 导入导出与生命周期管理

### 5.1 导出与导入（`.bot.json`）

* **导出格式**：纯 JSON 文件，包含 `schema_version`、`name`、`description`、`runtime_id`、`model_id`、`thinking_depth`、`model_fallback`、`system_prompt`、`permission`、`tool_allowlist`、`delegate_limit`、`accepts_from`、`memory_enabled`。**严格剥离** API 凭据、历史会话 ID 及 `memory.md` 内容。

* **两阶段安全导入流程（预览高亮确认）**：

  1. **解析与预览（`bot.import.preview`）**：前端选择 `.bot.json` 后先调用解析接口，弹出**安全导入确认弹窗**，在弹窗中显式列出该 Bot 申请的工具白名单与权限级别，并对高危权限（如 `full_access` 模式、允许执行 `exec` / `fs.write`）进行**醒目高亮警示**，用户点击「确认导入」后才真正写入数据库。

  2. **落库与冲突处理（`bot.import.confirm`）**：

     * 重新生成全局唯一 `UUID` 作为新 `id`（避免与本地 ID 冲突）。

     * 若 `name` 与本地未归档 Bot 重名，自动追加后缀（如 `代码审查 (导入 1)`）。

     * **宽容校验**：若本机未安装对应的 `runtime_id` 或缺少 `model_id`，**允许导入成功**，但在列表与详情页标记为“配置不可用”并明确列出缺失依赖，不静默篡改配置。

### 5.2 归档、恢复与物理删除

* **默认归档（软删）与恢复**：设置 `archived_at = now()`。归档后从 `@bot` 列表及可选派遣名册中隐藏；保留 `memory.md` 与历史会话，支持随时通过恢复操作将 `archived_at` 置空。

* **物理删除安全校验**：仅针对已归档 Bot 开放，需弹窗二次确认（输入 Bot 名称确认）。执行删除前，系统必须向 `BotExecutionKernel` 校验当前无该 `bot_id` 的活跃执行任务（若有则拒绝删除并提示等待或中止）；校验通过后，清除该 `bot_id` 的单写队列、删除 SQLite 记录（历史会话 `bot_id` 置空但保留 `session_type = 'single_bot'` 与 `bot_name_snapshot`）并同步删除 `<data_dir>/bots/<bot_id>/` 目录。

## 6. 关键 IPC 接口契约草案

| IPC 命令 | 参数 | 返回值 | 说明 | 
| ----- | ----- | ----- | ----- | 
| `bot.list` | `{ include_archived?: bool }` | `BotSummary[]` | 获取 Bot 列表及当前本机可用性状态 | 
| `bot.save` | `BotUpsertDto` | `BotDetail` | 创建或更新 Bot（校验 `runtime_id` 必填） | 
| `bot.duplicate` | `{ bot_id: string, new_name?: string }` | `BotDetail` | 克隆指定 Bot 配置（常用于基于内置模板微调，不复制记忆） | 
| `bot.archive` | `{ bot_id: string }` | `void` | 归档 Bot（内置 Bot 禁止归档/删除） | 
| `bot.restore` | `{ bot_id: string }` | `void` | 恢复已归档的 Bot | 
| `bot.delete` | `{ bot_id: string, confirm_name: string }` | `void` | 物理删除已归档 Bot（校验名称与无活跃 Run） | 
| `bot.export` | `{ bot_id: string }` | `{ file_path: string }` | 导出脱敏 `.bot.json` 配置文件 | 
| `bot.import.preview` | `{ file_path: string }` | `ImportPreviewDto` | 解析 `.bot.json`，返回工具清单、高危权限高亮标记及依赖检查结果 | 
| `bot.import.confirm` | `{ file_path: string }` | `ImportResult` | 用户在确认弹窗高亮审阅后执行落库导入 | 
| `bot.memory.get` | `{ bot_id: string }` | `{ content: string, archive: string, bytes: number, hash: string }` | 读取活跃/归档记忆文件、字节数与内容哈希 | 
| `bot.memory.update` | `{ bot_id: string, content: string, archive: string, expected_hash: string }` | `{ bytes: number, hash: string }` | UI 结构化编辑器保存（经统一单写队列校验乐观锁与 $\le 8192$ 字节上限） | 
| `approval.list_pending` | `{ workflow_run_id?: string }` | `ApprovalTicket[]` | 获取全局待审批队列（支持按工作流实例过滤） | 
| `approval.resolve` | `{ ticket_ids: string[], decision: "allow" \| "deny" }` | `void` | 单条或批量审批工作流挂起请求 | 
| `runtime.list_tools` | `{ runtime_id: string, force_refresh?: bool }` | `{ tools: ToolMeta[], isolation_level: string, is_cached: bool }` | 获取运行时规范化工具目录与隔离等级 | 

## 7. 前置验证与风险应对清单

在进入正式代码合并前，必须完成以下关键验证与兜底机制落地：

1. **前置实测（阻塞项 A1）**：

   * 逐一实测 `claude-code`、`codex`、`deepseek-harness`、`grok-build` 禁用自带工具的 CLI/API 参数（如 `--allowedTools`、`--strict-mcp-config` 等）。

   * 实测确认无法在进程/网关层拦截工具调用的运行时，在代码中硬编码声明为 `isolation_level = "prompt_only"`，UI 同步隐藏“硬隔离”文案。

2. **记忆容量摩擦缓解**：

   * 当触发 `8 KiB` 上限拦截并由模型生成合并方案时，UI 确认卡片必须提供“恢复合并前版本”的撤销按钮（通过内存临时备份实现）。

3. **运行期熔断开关**：

   * 在系统设置中内置隐藏开关 `enable_session_bot_delegation`（默认 `true`）。若上线后发现自主派遣存在越权或成本异常风险，可通过配置热关闭会话自主派遣，保留单 Bot 会话与工作流功能不受影响。