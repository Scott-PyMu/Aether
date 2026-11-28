# ADR-043：Run 活性判定、内容转发与工具超时口径（单一 run 级 30min 空闲上限 + 全量思考/工具输出 + 无工具超时）

| 项 | 内容 |
|---|---|
| 编号 | ADR-043（v0.2） |
| 版本 | **v0.2（2026-11-26 四角色签署；AI 代记，用户授权；替代 v0.1 草案）** |
| 状态 | **已签署（架构/安全/QA/产品，2026-11-26；AI 代记，用户授权）；设计文档 v1.38 生效；M12-01～M12-07 已排期（P2 v0.17）** |
| 决策类型 | 运行时活性/超时/内容转发/事件契约 |
| 修订关系 | 替代 ADR-043 v0.1；修订设计文档 **D4/D6/D7/D8/D10/D13/附录 B/C**；修订 **ADR-037 D-037-2**（删除 `session.send.timeout_ms` 与 30min 墙钟缺省）、**ADR-021**（retention 白名单增加 reasoning/tool delta）、**ADR-032**（取消子 Agent 2h 上限）；启用附录 B 预留 `message.reasoning_delta`、新增 `tool.output_delta`、扩 `message.completed`/`tool.call_*` 可选字段；不新增命令/不改变权限矩阵/不做 DB 迁移 |
| 关联 | 设计 D4/D6/D7/D8/D9/D10/D13/附录 B/C；ADR-003/005/008/014/017/021/024/028/032/037；`crates/aether-control/src/lifecycle.rs`；`crates/aether-app/src/adapter_executor.rs`；`packages/adapter-{dsh,claude-code,codex}`；`apps/desktop/src/{sessionProjection.ts,SessionWorkbench.tsx}` |
| 实施任务 | **已排期：M12-01～M12-07（P2 计划 v0.17；post-P2，不属于 G13）** |
| 回退 | 见 §8；无 DB 迁移，回退为常量/代码/文档回滚 |

> **治理注记（2026-11-28，ADR-044）**：本 ADR 头部的“四角色签署/AI 代记”记录保留为历史事实；自 ADR-044 起，四角色不再构成**新**门禁，既有引用按历史/已满足处理。现行 L2 批准 = 用户具名批准 + **不同源**对抗性 AI 评审。正文/决策/签署记录不改。

---

## 0. 背景与问题

2026-11-25/26 的实际故障链：

1. 一次 run 在模型已输出半句后长时间无新事件；
2. 核心 120s 断流看门狗把 run 判失败（`run_stream_timeout`）；
3. 用户点「重试」时，DSH 里原来的 `session/prompt` 仍在途，DSH 返回
   `a prompt is already in flight for this session`，适配器映射为
   `dsh_prompt_error`。

根因不是权限，而是**活性判定口径过粗**：

- 只看「有没有事件」，不看「有没有工具正在执行」；
- 长工具（例如构建/测试 40min）在 120s 就会被误杀；
- 长思考（DSH 思考增量未上报、Claude `thinking_delta` 未发射、Codex reasoning item 未映射）也会被误杀；
- 断流超时收口**不取消适配器**，导致重试撞上 in-flight prompt；
- 适配器自身 `runTimeoutMs` 默认 30min，即使核心放宽也会在 30min 失败；
- 核心 per-run `timeout_ms` 是墙钟时间，与「工具时间不应计入」冲突；
- 工具输出/思考内容在 Aether 侧完全没有落库：`tool.call_completed` 只有 `duration_ms`，`message.reasoning_delta` 是 reserved 且被 normalizer 拒绝，桌面端也没有思考/工具输出展示。

v0.1 草案的事实前提在评审中被逐条核对，以下**事实修正**一并纳入 v0.2：

1. `设计文档.md` D8 **没有** 120s 断流规则；120s 实际在 `crates/aether-control/src/lifecycle.rs` + M2-01 DoD5。D8 只写了可选 `timeout_ms`，没有缺省/语义。
2. 线协议**没有 per-tool cancel**：核心→适配器只有 `session.interrupt`/`session.pause`（会话级）；`subagent.cancel` 是子会话级。任何工具超时都只能是整 run 中断。
3. `tool.call_progress` **不存在**；`message.reasoning_delta` 是 reserved，normalizer 主动拒绝；三个官方适配器都不发思考/工具输出。
4. 工具结果**不在任何事件里**：`tool.call_started` 有 args（Claude/DSH 原样，Codex 只投影 6 个 key）；`tool.call_completed` 只有 `duration_ms`；`tool.call_failed` 只有 error。
5. **没有 ephemeral/UI-only 通道**：先日志后广播，凡是广播的都落库；`artifact_ref` 是通知帧，production consumer 直接忽略。
6. `run_stream_timeout`/`run_timeout` **不在** `error_codes.json`（32 IPC / 35 business）；它们是 `run.failed.error.code` 字符串。
7. `message.completed` **没有 `stop_reason`**，只有 message + usage；一个 run 可以有多条 `message.completed`。
8. **pause 是 cancel-and-gate**：有在途 run 时 pause 先取消该 run；`paused` 下没有 active run，ADR-017 明确 watchdog 不适用。真正需要豁免的是 `waiting_permission`（当前 watchdog 没有豁免，权限事件 `run_id=null` 也不刷新活性）。
9. 子 Agent 自身有 2h 上限（`SUBAGENT_TIMEOUT_MAX_MS=2h`，SDK 同）；它与「工具 2h」是两套机制。
10. 适配器 30min 行为不一致：DSH 只是 prompt 超时失败、不 cancel/不杀进程；Claude/Codex 超时会 kill 进程树。

用户最终裁定（2026-11-26）：

> 可以完全转发 agent 的内容，尽量少做时间限制；工具调用不设 Aether 侧超时，完全依赖 agent 自己的管理；只有整个会话没有任何输出、也没有工具在跑时，才开始 30 分钟硬上限；工具一开始执行就暂停计时；回答完整后不能把「无输出」当成失败；子 Agent 与主会话同一套规则。

本 ADR 定义口径、契约与验收；合入后同步升设计文档版本。**本 ADR 不写业务代码。**

## 1. 术语与口径

| 术语 | 定义 |
|---|---|
| `open_tool_calls` | 某个 run 内已 `tool.call_started`、尚未 `tool.call_completed/failed` 的 `tool_call_id` 集合；按 id 幂等 |
| `last_activity_at` | 最近一次带该 `run_id` 的真实活动事件时间（文本/推理/工具起止/权限请求等）；run 派发时初始化 |
| `IDLE_CAP_MS` | **30min**。仅当 `open_tool_calls` 为空、且无输出时计时；任何工具 open 期间**暂停**，不是重置后继续 |
| `answer_complete` | adapter 在 agent loop 真正结束、且**已停住运行时**后发出 `run.completed`；core 收到即 finalize completed |
| `tool_output_artifact` | 单个工具调用的完整输出文件（stdout/stderr/结构化结果 + 元数据）；不是思考容器 |
| `reasoning_block` | 单条 assistant message 的完整思考块；durable 形态挂 `message.completed.reasoning` |
| `fidelity` | 思考信号保真度：`raw`（原始/增量）、`summary`（运行时只给摘要）、`omitted`（运行时未给文本） |
| **明确不存在** | `TOOL_CEILING_MS`、per-tool 计时器、`run_per_tool_timeout`、`run.answer_complete`、`tool.call_progress`、`run.heartbeat`、`session.send.timeout_ms`、绝对墙钟 run 上限 |

## 2. 目标与非目标

**目标**

1. 长工具（含 40min/2h）在 agent 自身超时允许时不被 Aether 误杀。
2. 真卡死（无工具、无输出）在 30min 内可检测并收口。
3. 单个工具只要 open 就暂停计时；Aether **不管理工具超时**，不做 per-tool 计时、不做 2h、不做绝对墙钟。
4. 不引入 Aether 侧完整 agent 状态机；不复制 agent 的工具超时策略。
5. 任何 Aether 主动收口都先发 `session.interrupt`，但**不等待 5s**；session 保持 busy 直到 adapter 确认停止；重试/新 send 被门禁。
6. 思考/工具内容全量转发；思考 durable block + live delta；工具输出 live delta + 完整 artifact；缺失时按能力降级并标注 fidelity。
7. 回答完整后不把「无输出」当失败；由 adapter 级 `run.completed` 判定，不由 `message.completed.stop_reason` 猜。
8. 子 Agent 与主会话同一套规则；取消 2h 子 Agent 上限；父 run 在子 run active 期间暂停计时。

**非目标**

- 不推断 agent 的 thinking/tool/stuck 精确状态；状态展示可由事件流临时推导。
- 不替代 agent 的工具超时；不维护 per-tool 超时表；不做 per-tool cancel。
- 不改变权限档位、审批矩阵、沙箱口径。
- 不转发原始协议帧（ACP/stream-json 原始 JSON）；不新建 raw-frame 诊断通道。
- 不做 LLM 摘要；UI 只做结构化折叠。
- 不把「适配器进程存活」当作 run 活性；`health.ping` 只做进程级兜底。
- 不新增 30 天自动删会话；只做 delta/artifact 的 TTL。
- 不把工具输出/推理 artifact 放进导出/备份/诊断包。

## 3. 候选方案

### 方案 A：v0.1 基线（120s 断流 + 30min 墙钟 + 2h 工具 ceiling + 5s settle）

- 40min 工具仍会被 120s/30min 误杀；2h ceiling 与「尽量少做时间限制」冲突；5s settle 与「直接停止」冲突。
- **否决。**

### 方案 B：完整状态机 + per-tool deadline 表 + 心跳

- Aether 维护 `thinking / generating / tool_running / waiting_permission / stalled` 状态机和工具超时表。
- 复制 agent 状态与工具策略，易漂移；并行工具、子 agent、暂停恢复、审批等待迁移复杂。
- **不作为本 ADR 方案。**

### 方案 C：单一 run 级 30min 空闲上限 + 全量内容转发 + adapter 权威（采纳）

- 核心只判断「有没有工具 open、有没有真实输出」；
- 工具超时完全交给 agent；Aether 只保留 30min 空闲兜底；
- 任何工具 open 暂停计时；工具永久 open 则 run 永久挂着（用户 cancel/adapter 进程死是唯一出口）；
- 思考/工具输出全量转发；artifact 承载大输出；
- 回答完整由 adapter `run.completed` 判定，停止运行时后发出；无 5s；
- 子 Agent 同一套规则，取消 2h 上限。
- **采纳。**

### 方案 D：原始全量转发 + 单一硬上限

- 原始 ACP/stream-json 帧直接进主事件流：事件类型冻结、DB 膨胀、密钥风险、2MiB 帧限制；原始帧本身也不能解决「真静默」判定。
- **不作为主方案；原始帧不转发。**

### 方案 E：per-tool 30min 无进展

- 每个 open tool 独立 30min 无进展 → 中断。
- 用户明确改为「任何工具 open 就暂停；全部工具无进展才计时」；且当前没有工具进度事件，无法可靠判定。
- **不作为本 ADR 方案。**

## 4. 决策

### D-043-1 单一 run 级空闲计时器（唯一活性判据）

- 每个 active run 维护：
  - `open_tool_calls`（按 `tool_call_id` 幂等）；
  - `last_activity_at`（run 派发时初始化）。
- **计时条件（全部满足）**：
  - `open_tool_calls` 为空；
  - `now - last_activity_at >= IDLE_CAP_MS`（30min）；
  - run 已派发（非 queued）、非 `waiting_permission`、非 `paused`。
- **活动事件**（刷新 `last_activity_at`）：`message.delta`、`message.reasoning_delta`、`tool.call_started`、`tool.call_completed/failed`、`permission.requested/resolved`。**禁止盲心跳**；不允许适配器用定时器伪造活动。
- **任何工具 open → 暂停计时，无限期**。Aether 不设工具超时、不做 per-tool 计时、不做 2h、不做绝对墙钟；挂死工具只能用户 cancel 或 adapter 进程死。
- `waiting_permission` 暂停；审批自身 300s 超时按 D9 路径收口，不叠加空闲判定。
- queued/paused 没有 active run，不适用；子 run 各自独立计时。
- `session.interrupt` 仍是唯一中断手段；没有 per-tool cancel。

### D-043-2 30min 到点收口（无 5s settle，busy 门禁）

- 到点顺序：
  1. 向适配器发 `session.interrupt`（fire-and-forget）；
  2. **不等待 5s**；立即 `run.failed` + `error.code=run_no_progress`（`recoverable=true`），`runs.status=failed`（`session.interrupt` 的 5s RPC 超时仍保留为传输层超时，不是 core 的 settle 等待；core 不阻塞在它上面）；
  3. session 保持 busy，直到 adapter 发终态（`run.cancelled`/`run.failed`/`run.completed`）确认已停止；
  4. busy 期间 `run_retry`/新 `session_send` 返回 `session_busy` 或等待，不得派发第二个 prompt；
  5. 写审计 `run.no_progress_timeout`（run/session、已用时长、open tool 摘要，不含敏感内容）。
- 若 adapter 不停止、也不发终态：session 保持 busy；用户可 cancel/重启适配器；core 不做 5s 强制收口，也不无限重试 interrupt。
- 若 adapter 在 core finalize 之后才发终态：run 终态不可变；该终态只用于清除 session busy（迟到事件忽略 run 状态）。
- `run_no_progress` 是 run 级错误码字符串，不是 `error_codes.json` 的 business code；32/35 不变。

### D-043-3 Answer complete：adapter 级 `run.completed`（停止运行时后发出）

- **判定**：adapter 在 agent loop 真正结束（没有后续工具调用）、**且已停住运行时**后发 `run.completed`。core 收到立即 finalize completed；**无 5s settle**。
- **不新增** `run.answer_complete`；**不以** `message.completed.stop_reason` 作判定；`message.completed` 仍只承载 message + usage + 可选 reasoning 块。
- **停不住**：adapter 不得发 `run.completed`；session 保持 busy；用户可 cancel；adapter 在停止前必须对新的 `session.send` 返回 `session_busy`，不得静默接受第二个 prompt。
- **部分结论 + 后台工具**：工具 open → 计时暂停；adapter 不会在 turn 未结束时发 `run.completed`；不会把半句结论当成最终回答误砍。
- **旧 adapter**：没有「停止后发 `run.completed`」保证 → 无 answer-complete 豁免，30min 规则照常；登记兼容性限制，要求升级。禁止用启发式（最后一条 message + 静默 X）猜答案完整。

### D-043-4 内容转发基线（全量，不做有损摘要）

- **文本**：`message.delta` / `message.completed`（既有）。
- **思考**：启用附录 B 预留 `message.reasoning_delta`（reserved → MVP）：
  - 合并 16ms/8KB；payload `{message_id, text, kind?}`；`kind ∈ raw|summary`；
  - durable block 挂 `message.completed.reasoning`（见 D-043-5）；
  - 不进入 `message.completed` 正文；UI 默认折叠。
- **工具参数**：`tool.call_started.args` 已有；Claude/DSH 原样转发；**Codex 停止 6-key 子集投影**，转发完整 `function_call.arguments`。
- **工具输出**：新增 `tool.output_delta`；`tool.call_completed`/`tool.call_failed` 增可选 `output_ref`/`output_preview`/`output_bytes`；完整输出在 artifact（见 D-043-6）。
- **不新增** `tool.call_progress`（被 `tool.output_delta` 取代）；**不新增** `run.heartbeat`；**不转发原始协议帧**；**不做 LLM 摘要**。
- **能力项**（`hello.runtime.capabilities` / `initialize`，建议命名）：`reasoning_delta`（raw/summary）、`tool_output_delta`、`tool_result_artifact`、`answer_complete`（保证 `run.completed` 在停止运行时后发出）。旧适配器缺失 → 基线降级，不阻塞核心正确性。

### D-043-5 思考 durable 形态与 fidelity

- `message.completed` 增可选：
  - `reasoning: String`：完整思考块；inline 上限 **1MiB**（留 2MiB 帧头空间）；
  - `reasoning_ref: String`：超过 1MiB 时指向本地 content artifact（`kind=reasoning`）；
  - `reasoning_kind: raw|summary|omitted`：标注 fidelity。
- `message.reasoning_delta` 只做实时 UI；durable block 是权威；不新增 `message.reasoning_completed`。
- **fidelity 按运行时**：
  - Claude Code：可 token 级 `thinking_delta`（需 `--include-partial-messages`）；部分 Anthropic 托管模型可能 `thinking.display=omitted`，只有 signature；
  - Codex CLI：`exec --json` 只有最终 reasoning summary；token 级 delta 需 app-server；
  - DSH：ACP `agent_thought_chunk` 是整段 committed thought，不是 token delta。
- UI 必须标 `raw`/`summary`/`omitted`，不把 summary 伪装成 raw CoT。

### D-043-6 工具输出事件与 artifact

- `tool.output_delta` payload：`{tool_call_id, tool_name, stream?: "stdout"|"stderr"|"result", text, offset?}`；合并 16ms/8KB；每工具超过 **1MB** 后采样/聚合，只做 UI 预览。
- `tool.call_completed`/`tool.call_failed` 增可选 `output_ref`（artifact 引用）、`output_preview`（小预览，建议 ≤4KiB）、`output_bytes`。
- **artifact 内容**：单个工具调用的 stdout/stderr/结构化结果 + exit code + tool name/args/duration；**不含**思考、不含最终回答；按 tool call 一个 artifact。
- **artifact 规则**：
  - 单 artifact **64MB 环形滚动**，保留最后 64MB；超过直接覆盖，**不设 UI 警告**；
  - 存 workspace/session artifacts 目录（`<data_dir>/artifacts/` 或 session artifacts 子目录）；不进 DB；
  - **不进导出/备份/诊断，不提供勾选**；恢复/导入后 `output_ref` 显示「输出不可用」；
  - adapter 写 staging → core 读入 → 脱敏 → 提交 artifact store（`kind=tool_output`）→ 发 `output_ref`；64MB 数据体不过线；
  - artifact 提交失败：`output_ref` 缺省、保留 `output_preview`、写审计 `artifact.commit_failed`、UI 显示输出不可用；不改变 tool 终态。
- 思考 >1MiB 的 `reasoning_ref` 复用同一 artifact store（`kind=reasoning`），同样的 64MB 环形/30 天/不导出/脱敏。

### D-043-7 Artifact 生命周期

- 每个 tool call 一个 artifact；`kind=tool_output`；推理大块 `kind=reasoning`。
- 保留：随会话删除 + **30 天 TTL** + 手动删除。
- 不进备份集（D13）、不进 `session_export`/`archive_export`、不进诊断包；不提供用户勾选。
- 导出/恢复后的会话保留事件里的 `output_ref`/`reasoning_ref`，但文件不在；UI 必须显示「输出/思考不可用」，不得静默当完整。

### D-043-8 脱敏（D10 扩展）

- **ingest 脱敏**：`tool.call_started.args`、`message.reasoning_delta`、`message.completed.reasoning`、`tool.output_delta`、`tool.call_completed/failed.output_preview`、以及工具输出/推理 artifact，在写库/提交 artifact 前统一过滤已知密钥模式（`sk-`、`eyJ`、PEM 等）与 keychain 值，替换为 `[REDACTED]`；原文不可从 DB/artifact 恢复。
- artifact 由 adapter 写 staging，core 读入→脱敏→提交；不信任 adapter 侧脱敏。
- 日志/诊断/导出继续走既有脱敏；D10「密钥不进日志/诊断/导出」不变，并扩展到事件 payload 与 artifact。
- 脱敏失败（无法读取/写入）：artifact 不提交；事件保留 preview；审计记录；不阻塞 run 终态。

### D-043-9 保留与导出（ADR-021 修订）

- 将 `message.reasoning_delta`、`tool.output_delta` 加入可清理白名单；**30 天 TTL**，独立于 `events.retention.enabled` 的默认关闭；随会话删除一起清理。
- durable `message.completed.reasoning` 随会话保留（不单独 30 天清理）；**不新增 30 天自动删会话**；会话级保留仍按 ADR-021/ADR-025 的删除/归档策略。
- `session_export`/`archive_export`：包含 durable `message.completed.reasoning` + tool preview；**不包含** artifact 文件；导出/归档的脱敏 0 命中口径不变。
- artifact 不进备份/诊断；D13 的「附件未随库恢复」提示扩展到「工具输出/思考 artifact 未随库恢复」。

### D-043-10 适配器与超时对齐

- **删除** 120s `RUN_STREAM_TIMEOUT_MS` / `run_stream_timeout` 发射；历史事件保留。
- **删除** `session.send.timeout_ms`（IPC 命令参数）；删除 `DEFAULT_RUN_TIMEOUT_MS`/`MIN/MAX` 校验；删除 core `adapter_executor` 的 30min `RUN_EXECUTOR_TIMEOUT`；**无绝对墙钟上限**。
- 三官方适配器 `runTimeoutMs=0`（不设）；若 SDK 强制要求超时值，设 24h 仅作传输层兜底，不参与活性判定。
- 适配器必须映射：
  - Claude Code：`thinking_delta`（可用时）→ `message.reasoning_delta`；`tool_result.content` → tool output artifact/preview；`tool_use.input` 全量 args；
  - Codex：`reasoning` item / app-server deltas → reasonings；`function_call.arguments` 全量；`function_call_output.output` → tool output；
  - DSH：ACP `agent_thought_chunk` → reasoning（整段）；`tool_call.rawInput` 全量；`tool_call_update.content` → tool output。
- answer complete：三适配器都必须在停住运行时后发 `run.completed`；不能停住则不发终态、保持 busy。
- 旧适配器：无 reasoning/tool output/answer-complete；`runTimeoutMs` 仍 30min，可能杀 40min 工具；登记兼容性限制并提示升级，核心不得假装其支持。

### D-043-11 子 Agent

- 取消 `SUBAGENT_TIMEOUT_MAX_MS=2h` 与 SDK 子 Agent `timeout_ms` 2h 上限；子 run 使用与主会话相同的 **30min 空闲**规则；无绝对上限。
- 父 run 在子 run active 期间**暂停计时**；子 run 自己的 30min 是唯一判据；子 run 失败 → 父 run 收到工具失败。
- `subagent.spawned` 不是普通工具调用，不按 tool 计时；与 ADR-032 对齐并修订其 2h 上限。

### D-043-12 UI / 可观测性

- **紧凑视图（默认）**：最终回答 + 工具时间线（name/status/duration/error）+ 思考折叠 + 工具输出 preview。
- **详细视图**：展开思考（标 `raw`/`summary`/`omitted`）、打开完整 artifact。
- 结构化折叠，**不做 LLM 摘要**。
- 运行中工具显示 elapsed；**没有 2h 警告**；可在 25min 给「即将无进展超时」提示，30min 收口。
- answer complete 立即收口；等待 adapter 停止期间显示 busy，不显示「收尾中」长态。
- 超时文案：无输出且**没有工具在跑**超过 30 分钟；工具自超时显示 agent 的错误，不伪装成 Aether 超时。
- 工具 artifact 滚动覆盖不提示；导出/恢复后显示「输出不可用」。

### D-043-13 错误码 / 协议 / 兼容

- 新增 run 级字符串 `run_no_progress`（`run.failed.error.code`，recoverable）；`run_stream_timeout`/`run_timeout` 保留为 legacy 字符串，不再发射；**不动 `error_codes.json` 的 32/35**。
- `session.send.timeout_ms` 删除；旧客户端传该字段忽略；`types.ts`/`command-manifest.json` 同步删除；命令数 **87/87 不变**。
- 无 DB 迁移；`artifacts.kind` 复用（新增应用层值 `tool_output`/`reasoning`）；`runs` 表无 `timeout_ms` 列（`tasks.timeout_ms` 是工作流节点，不动）。
- EventEnvelope 9 字段不变；事件类型为增量（reasoning 启用 + tool.output_delta 新增），协议 major 保持 1.0；旧 renderer 忽略未知事件，不崩溃。
- 修正 D8 归属：120s 规则实际在 `lifecycle.rs`/M2-01，不在 D8；设计文档 v1.38 在 D8 补入本 ADR 的活性规则。

## 5. 契约与生成物影响

| 项 | 影响 |
|---|---|
| 事件类型 | 启用 `message.reasoning_delta`（reserved→MVP）；新增 `tool.output_delta`；`message.completed` 增可选 `reasoning`/`reasoning_kind`/`reasoning_ref`；`tool.call_completed/failed` 增可选 `output_ref`/`output_preview`/`output_bytes`；**不新增** `tool.call_progress`/`run.heartbeat`/`run.answer_complete` |
| 事件校验/白名单 | `message.reasoning_delta` 从 reserved 移入 MVP；`tool.output_delta` 加入白名单；未知类型策略不变 |
| 命令面 | 不新增命令；`session.send.timeout_ms` 删除；**87/87 不变** |
| 错误码 | 新增 run 级字符串 `run_no_progress`；`run_stream_timeout`/`run_timeout` 保留 legacy；`error_codes.json` 不变（32/35） |
| 设置键 | 无新增；artifact 生命周期常量走代码/诊断，不做 UI 开关 |
| DB | 无迁移；`artifacts.kind` 新增应用层值；`runs` 无 `timeout_ms` 列 |
| 协议版本 | 事件类型增量为兼容性变更；Aether 线协议 major 不变；能力项 `reasoning_delta`/`tool_output_delta`/`tool_result_artifact`/`answer_complete` |
| 设计文档 | 合入后升 **v1.38**：D4/D6/D7/D8/D10/D13/附录 B/C、ADR 列表、AGENTS 基线 |
| UI-UX | v0.22 已同步（2026-11-26）：思考折叠/fidelity、工具输出 preview/artifact、无 2h 警告；锚点 29/testid 18 不变 |

## 6. 兼容性

- **旧适配器**：无 reasoning/tool output/answer-complete；`runTimeoutMs=30min` 仍可能杀 40min 工具；核心按基线降级并登记兼容性限制，要求升级。
- **旧核心/旧 renderer**：新增事件类型按既有未知类型策略处理；不得因未知类型崩溃；旧客户端发 `timeout_ms` 忽略。
- **既有事件**：`run_stream_timeout`/`run_timeout` 历史事件保留；UI 文案按新口径显示（历史消息不回溯改写）。
- **既有测试/文档**：ADR-037 的 30min 墙钟测试、D8/120s 测试、M2-01/M10-07 文档需同步更新；不得修改断言以掩盖行为变化（按新 ADR 重写测试）。
- **暂停/审批**：pause 仍是 cancel-and-gate；`paused` 无 active run；`waiting_permission` 显式暂停 30min。
- **无 DB 迁移**；不触碰已发布迁移文件。

## 7. 验收口径

1. **长工具不误杀**：时钟注入模拟 40min/2h 工具；工具 open 期间不触发 30min；无 120s 失败；无 2h ceiling。
2. **工具永久 open**：Aether 不杀；用户 cancel 可收口；adapter 进程死按 D5 收口；无 per-tool 计时。
3. **30min 空闲**：无工具、无输出 30min → `run.failed` + `run_no_progress`；`session.interrupt` fire-and-forget；**无 5s settle**；session busy 到 adapter 确认停止；重试被门禁。
4. **审批等待豁免**：`waiting_permission` 下不触发 30min；审批超时 300s 按既有路径收口。
5. **answer complete**：adapter 在停止运行时后发 `run.completed`；core 立即 finalize completed；无 5s；下一条 send 不被 in-flight prompt 撞上；旧 adapter 无豁免。
6. **部分结论 + 后台工具**：先输出半句、工具 open 时不 finalize；工具完成后重新思考再 `run.completed`；不误砍。
7. **agent 自超时优先**：agent 自己的 tool timeout 先到 → Aether 记录 `tool.call_failed`/遵循 agent run 结果，不覆盖。
8. **适配器超时对齐**：40min/2h 工具在 `runTimeoutMs=0` 后不被适配器提前杀死；旧 adapter 有明确兼容性提示；core `adapter_executor` 30min wait 删除。
9. **内容转发**：文本/推理/工具 args/工具输出全量；`message.reasoning_delta` 合并 16ms/8KB；`tool.output_delta` 1MB 后采样；artifact 64MB 环形；Codex args 全量；三适配器映射 reasoning/tool result。
10. **fidelity**：raw/summary/omitted 标注；Claude omitted、Codex summary、DSH whole thought 均不伪装；UI 可展开/折叠。
11. **artifact**：64MB 环形覆盖；无 UI 警告；30 天 TTL；会话删除/手动删除；不进导出/备份/诊断；恢复后显示输出不可用。
12. **脱敏**：args/reasoning/tool output/preview/artifact ingest 脱敏；已知密钥 0 命中；原文不可恢复；日志/诊断/导出仍脱敏。
13. **导出/保留**：delta 30 天 TTL；durable reasoning 随会话；不新增 30 天自动删会话；导出含 durable reasoning + preview，不含 artifact。
14. **子 Agent**：2h 上限取消；子 run 同一套 30min；父 run 在子 run active 期间暂停；子 run 失败传父。
15. **UI**：运行中工具 elapsed；无 2h 警告；25min 提示；超时文案区分无进展/agent 自超时；answer complete 收口无长态。
16. **协议/计数**：`session.send.timeout_ms` 删除；旧客户端忽略；87/87；32/35；EventEnvelope 9；无 DB 迁移。
17. **门禁**：任何 Aether 主动收口都先 interrupt；adapter 停不住时 session busy；`session_busy` 拒绝新 prompt；迟到终态不清 run 状态。

## 8. 回退

- 无 DB 迁移；回退为代码/常量/文档回滚。
- 常量（`IDLE_CAP_MS=30min`、artifact 64MB、live delta 1MB、reasoning inline 1MiB、TTL 30 天）可调参，但必须在任务证据中记录，不得以开关绕过 DoD。
- 若 reasoning/tool output 造成存储/性能问题：通过能力协商关闭增强（适配器不回退事件类型定义）；不得删除已发布事件类型。
- 若 30min 空闲造成误杀：先评估是否真有输出/工具信号缺失，再调常量（记录证据）；不得静默改为无限。
- 若 artifact 出现密钥/体积问题：关闭 `tool_result_artifact` 能力，退回 preview-only；不得绕过脱敏。

## 9. 开放/后续（不阻塞本 ADR 合入）

1. ~~四角色签署与评审归档日期~~ 已完成（2026-11-26；签署记录见 §10）。
2. ~~UI-UX 规格 v0.22 同步~~ 已完成（2026-11-26；v0.22）。
3. 三运行时 fidelity 实测证据（Claude omitted、Codex app-server、DSH whole thought）与适配器升级排期。
4. artifact 提交失败/恢复后「输出不可用」的 UI 细节。
5. 是否引入会话级 30 天自动删除（本 ADR 不做；需另立 ADR 修订 ADR-021/025）。
6. 是否建立 raw-frame 诊断通道（本 ADR 不做；需另立 ADR）。

## 10. 评审与签核记录

| 日期 | 角色 | 结论 | 备注 |
|---|---|---|---|
| 2026-11-26 | 架构 | 通过 | 单一 run 级 30min、无工具超时、answer-complete、事件/artifact 分层 |
| 2026-11-26 | 安全 | 通过 | ingest 脱敏、artifact 不进导出/备份/诊断、D10 边界 |
| 2026-11-26 | QA | 通过 | §7 17 条验收可执行；旧 adapter 降级；无 DB 迁移 |
| 2026-11-26 | 产品 | 通过 | 用户 2026-11-26 确认；UI 折叠/fidelity/无 2h |

> **ADR-043 v0.2 已由架构/安全/QA/产品四角色签署（2026-11-26，AI 代记，用户授权）。** 本签署仅确认设计口径；实现任务、适配器升级、UI-UX v0.22 实现与 §7 验收另验。

## 11. 结论

- **采纳方案 C**：单一 run 级 30min 空闲上限 + 全量思考/工具输出 + adapter 权威。
- Aether 不做 agent 状态机、不维护 per-tool 超时表、不做 per-tool cancel、不做 2h、不做绝对墙钟。
- 工具一 open 就暂停计时；只有无工具且无输出 30min 才收口。
- answer complete 由 adapter `run.completed` 在停止运行时后发出；core 立即 finalize，无 5s；停不住则 busy 门禁。
- 思考/工具输出全量转发；artifact 承载大输出；ingest 脱敏；artifact 不进导出/备份/诊断。
- 子 Agent 取消 2h 上限，同一套 30min 规则；父 run 在子 run active 期间暂停。
- 本 ADR 为 v0.2 四角色签署稿（2026-11-26，AI 代记，用户授权）；设计文档 v1.38 生效；实现任务已排期 **M12-01～M12-07**（P2 v0.17）。
