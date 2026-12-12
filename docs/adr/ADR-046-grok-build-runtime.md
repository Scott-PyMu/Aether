# ADR-046：Grok Build（原 Cursor CLI）运行时接入（本地 + SSH 远程）

| 项 | 内容 |
|---|---|
| 编号 | ADR-046（v0.2） |
| 版本 | **v0.2（2026-12-11 实施修正：`acp` 通用入口、无全局 flag、ACP `set_model`、别名 Mode R、`login` + `NO_OPEN_BROWSER`、探测预算与缓存）**；v0.1（2026-12-10 草案） |
| 状态 | **已按用户裁决实施（v0.2）；I5/I6 完成；新 `grok 2.0.15` 远端实机通过（本机待安装），待最终评审/合并批准** |
| 决策日期 | 2026-12-10 |
| 决策类型 | 产品能力 + 架构扩展（官方运行时集合、D6 方法表、命令面、业务码、UI、打包） |
| 关联 | ADR-008（三运行时冻结；本 ADR 部分取代其决策 8）、ADR-015（运行时清单/摘要）、ADR-018（命令面）、ADR-028（供应商/凭据边界；本运行时明确不适用）、ADR-043（run 活性）、ADR-045（SSH 工作区/远端 adapter-host） |
| 上游需求 | 用户 2026-12-10：增加支持 Cursor CLI（现已更名 Grok Build）；本地与 SSH 远程都要可用；不携带 API key/provider，直接使用 CLI 已登录账户；需要获取账号可用模型（含 Auto）；单独分支开发 |
| 回退 | 见 §6 |
| 实施状态 | 草案；批准后按 §4 实施 |

---

## 1. 背景与问题

### 1.1 产品更名与事实基线（2026-12-10 核实）

- Cursor 已正式更名 **Grok Build**（官方产品页明确 "Cursor is now Grok Build"）；CLI 主命令为 **`grok`**，安装器在名称空闲时仍创建 **`cursor-agent`** 兼容别名。
- Grok Build 2.0 统一了 Grok Build 终端与 Cursor 的 agent harness；`grok agent stdio` 提供原生 ACP（JSON-RPC 2.0 over stdio），`grok acp` 为兼容别名。
- `grok login --device-auth` 支持无头/远端设备码登录；`grok models` 列出账号可用模型；`grok about --format json` / `grok whoami` 可探测账号与登录态；`grok version` 输出版本。
- ACP `initialize` 返回 `authMethods`，其中包含 `cached_token`（已登录账户）与 `xai.api_key`（API key 路径）。本 ADR 只允许 `cached_token`，禁止 API key 路径。
- 新版 Grok Build 支持 `--no-auto-update`（应在 run 中追加）；旧 Cursor CLI 不支持，不传。

### 1.2 现状与约束

- Aether 官方运行时集合被 ADR-008 决策 8 冻结为三：`claude-code` / `codex` / `deepseek-harness`；新增运行时须另立 ADR。本 ADR 即该扩展。
- 现有 CLI 运行时以 TypeScript 适配器包实现，统一编译进 `aether-adapter-host`，由 Rust 监督器以 stdio 线协议（D6）监督；SSH 工作区通过 ADR-045 的远端 adapter-host + SSH stdio 桥执行。
- 现有模型选择以 `providers` / `provider_models` 为中心；Grok Build 不使用 Aether provider，也不应注入 API key，因此需要“运行时级模型清单”而不是伪造 provider。
- 当前 Aether 不代装 claude/codex/dsh 本体。用户已裁定：**本轮不做任何安装/修复动作**；通用 CLI 安装能力后续独立 ADR，覆盖所有 CLI。
- 用户已裁定：Grok 子进程**不作为常驻进程**；每次 `session.create` / `session.send` 重新拉起，创建或恢复会话。

---

## 2. 决策

### D-046-1 运行时身份与范围

- 新增官方运行时：
  - id：`grok-build`
  - 展示名：**Grok Build**（ADR/文档注明“原 Cursor CLI”）
  - kind：`grok-build`
  - 适配器包：`packages/adapter-grok-build`
  - 宿主入口：`--adapter grok-build`
- 默认二进制解析顺序：
  1. 显式 `--grok-bin <path>`；
  2. `grok`；
  3. `cursor-agent`（兼容别名；探测到旧版时提示 `cursor-agent update --channel grok`）。
- 启动时探测 `--version` / `about --format json`，并要求 `acp` 子命令可用（新 Grok 亦可用 `agent stdio`，`acp` 为兼容入口）；**不 pin 版本**；记录版本用于诊断。旧版 `cursor-agent` 若 ACP 不可用，按 `runtime_cli_missing` / 版本不兼容处理。
- 本地支持 Windows/macOS/Linux；SSH 远端沿用 ADR-045：**仅 Linux/macOS x64/arm64，明确不支持远端 Windows**。
- 运行时集合由三扩展为四；`OFFICIAL_RUNTIME_IDS` 增加 `grok-build`（数组由 6 → 7，`pi`/`hermes` 占位不变）。

### D-046-2 传输：ACP + 按 run 启停的 Grok 子进程

- 使用 `grok acp`（新 Grok Build 的兼容入口；旧 Cursor CLI 同样支持）作为 ACP 服务端；JSON-RPC 2.0 over stdio。新版若帮助声明支持 `--no-auto-update` 则追加该 flag；旧 Cursor CLI 不支持则不传（不做版本名硬编码）。
- **`aether-adapter-host` 仍由 D5 监督常驻**；不常驻的是其下的 Grok CLI 子进程。
- 生命周期：
  - `session.create`（新会话）：拉起 Grok → `initialize` → `authenticate(cached_token)` → `session/new` 获取 native id → 关闭进程；返回 native id 与 `resumed=false`。
  - `session.create`（Mode R，带 `native_id`）：拉起 Grok → `initialize` → `authenticate(cached_token)` → `session/load(native_id)` 校验 → 关闭；失败按 D-046-5 严格失败。
  - `session.send`：拉起 Grok → `initialize` → `authenticate(cached_token)` → `session/load(native_id)` → `session/prompt` → 事件/权限回环 → 关闭。
  - `session.interrupt`：发 `session/cancel`；5s 未收口则整树回收（D5）。会话状态由 Grok 持久化，下一次 run 再 `session/load`。
  - `session.pause` / `session.dispose`：无常驻子进程；释放适配器侧状态与临时文件。
- **门禁**：实施前用真实 CLI 验证“进程退出后 `session/load` 可恢复且不丢上下文”。若不可用，回退为“每会话常驻 Grok 子进程”（同一 ADR 内的实现回退），不得静默降级为 Mode N。
- `session/load` 的历史重放必须被抑制：加载阶段（`session/load` 返回前、首个 `session/prompt` 前）收到的 `session/update` 不计入 Aether 消息/事件。
- **新会话别名**：`session.create` 返回适配器生成的 ULID 别名作为 `native_id`，不提前创建 ACP 会话；首个 `session.send` 执行 `session/new` 并把「别名 → ACP sessionId」原子写入 `~/.aether/grok-build/sessions.json`，后续 run 用真实 id `session/load`。原因（2026-12-11 实测）：旧 Cursor CLI 的 create-only ACP 会话不会持久化，进程退出后 `session/load` 返回 `Session not found`；且连续两次 `session/load` 后立即 `prompt` 可能 `connection stalled`，故 Mode R 校验放在首个 send，`session.create(native_id)` 不再预加载。
- 仅当 CLI 帮助声明支持 `--no-auto-update` 时每次 run 追加；不传 `--always-approve` / `--yolo`。

### D-046-3 鉴权：仅 CLI 已登录账户

- 不请求 Aether 凭据 broker，不传 `provider_id`，不注入任何 provider/API key；Grok 运行时**不声明** `multi_provider`。
- 子进程环境主动剥离：
  - `XAI_API_KEY`
  - `CURSOR_API_KEY`
  - `CURSOR_AUTH_TOKEN`
  - `AETHER_CREDENTIAL_BROKER`
- ACP `authenticate` 只允许选择 `cached_token`（或等价“已登录账户”方法）；**绝不选择 `xai.api_key`**，即使环境存在 key。
- 未登录：
  - `session.create` / `session.send` / `runtime_models_fetch` 返回 `runtime_auth_required`；
  - UI 展示登录入口与指引，不静默回退到 API key。
- 登录：本地与远端统一走 `grok login`（`NO_OPEN_BROWSER=1` 打印 URL/设备码；新版 `grok` 支持 `--device-auth`）；由 `runtime_auth_login` 命令经适配器发起，返回设备码/URL，后续轮询 `auth.status`。
- 登录态、设备码、token 不写入日志/审计正文；错误信息统一脱敏。

### D-046-4 模型清单与选择

- 模型清单**动态获取**，不静态固化：
  - 适配器 `models.list` 优先执行 ACP `session/new` 读取权威模型 id；失败回退 `grok models`（新版若支持 `--no-auto-update` 则追加），解析 `id - 显示名` 行；
  - ACP `session/new` 返回的模型/configOptions 作为会话创建时的权威校验与兜底；
  - `Auto` 始终置顶；账号/套餐变化后重新获取。
- 默认模型 `auto`；用户未选择时传 `auto`（或省略，由 CLI 默认 Auto）。
- 新增命令 `runtime_models_fetch`，请求 `{ runtime_id, workspace_id? }`：
  - 本地运行时：`workspace_id` 缺省；
  - SSH 工作区：`workspace_id` 指定，核心解析派生运行时并在远端适配器执行，获取远端账号的模型清单。
- 缓存：按 `(runtime_id, workspace_id)` 缓存最近成功结果；登录成功后失效；获取失败保留 `Auto` + 上次缓存 + 允许手动输入模型 ID。
- 会话模型通过 ACP `session/set_model` 设置（失败回退 `session/set_config_option`）；Auto（`default[]`）使用 CLI 默认，不传 `--model auto`（旧 Cursor CLI 会拒绝）。`--effort` 不暴露为 Aether 独立设置（首版不声明 `thinking_depth`）。模型清单在适配器内缓存 5 分钟，登录成功后失效。
- 自动路由：`grok-build` 不参与 `runtime_id` 缺省的自动路由（仅显式选择）；避免与“三官方运行时 provider 必选”语义冲突，也避免把 CLI 登录态运行时误配给 provider 会话。
- `SessionSummary` 对 `grok-build` 特判：`provider_state=missing`，`model` 非空 → `model_state=active`；不显示 provider 失效/补选入口。
- 运行期不提供模型切换入口（与 Aether 现有会话模型语义一致）；旧会话 `session_send.model` 补选若命中 Grok 运行时，按新 run 的 `--model` 生效。

### D-046-5 会话、事件与系统提示词

- Mode R：`native_id` 来自 ACP `session/new`；恢复用 `session/load`。
- `session/load` 失败（会话不存在、团队切换、版本不兼容）→ 严格失败并返回可操作错误；**不自动新建会话、不重放输入**（Q6 裁决）。
- 事件映射（附录 B，不新增事件类型）：
  - `session/update` → `message.delta`（`agent_message_chunk` 文本）、`tool.call_started` / `tool.call_completed|failed`；
  - `session/prompt` settle → `message.completed` + `run.completed`（或 `run.failed` / `run.cancelled`）；
  - `session/request_permission` → `permission.request`，等待核心 `permission.resolve`。
- `tools.list`：静态 Grok Build 工具目录 ∪ 最近一次 ACP 观察到的工具名。
- 系统提示词（预设 + 工作区记忆）：
  - 每次 run 优先传原生 `--system-prompt-file <path>`（临时文件，避免 Windows 命令行长度上限）；
  - 该版本不支持文件参数时，用 `--append-system-prompt` / `--rules` 文本参数；
  - 两者都不可用时，回退为首条 `session/prompt` 前缀文本块；
  - 恢复会话不重复追加（以 Grok 原生会话已保存的上下文为准）。
- 工作区：进程 cwd + ACP `session/new|load.cwd` 同源（不传旧 CLI 不支持的 `--cwd`）；SSH 工作区使用远端 POSIX 路径。
- 首版能力声明：`session.create` / `session.send` / `session.interrupt` / `session.dispose` / `tools.list` / `permission.resolve` / `pause_resume`；**不声明** `thinking_depth`、`multimodal`、`subagent`、`subagent_context`、`reasoning_delta`、`multi_provider`。
- `subagent_context` 若被核心下发：首版按 `message_append` 前缀注入；其他模式返回 `subagent_context_rejected`。

### D-046-6 权限回环与 Grok 配置边界

- 所有 ACP `session/request_permission` 必须 100% 经 `permission.request` 回环到核心，适配器不直通、不落审计。
- 决议映射：
  - 任何 allow（`once` / `session` / `always`）→ 只回 **`allow-once`**；
  - deny → **`reject-once`**；
  - 绝不回 `allow-always`，不修改 Grok 的持久 allowlist；跨请求“记住”由 Aether 权限规则引擎负责。
- Aether 权限模式映射：
  - `read_only` → ACP `plan` 模式（只读）；
  - `workspace_write` / `danger_full_access` → ACP `agent` 模式；具体工具调用由核心权限矩阵/规则决定；
  - **绝不传 `--always-approve` / `--yolo`**。
- `danger_full_access` 下核心矩阵自动 allow，适配器回 `allow-once`，用户不会看到审批弹窗（与现有全权用法一致）。
- 明确登记边界：Grok 自身 `~/.grok` / `~/.cursor` 的审批配置（如 `approvalMode=unrestricted`）可能自动放行并跳过 `session/request_permission`；Aether 不修改用户全局 Grok 配置，该边界与 Claude/Codex 的进程内行为同类，ADR/UI 必须明示。
- 权限超时：适配器侧 300s 兜底 deny；核心超时语义不变。

### D-046-7 命令面、D6 方法与业务码

新增 **2 个命令**（88 → 90）：

1. `runtime_auth_login`
   - 请求：`{ runtime_id, workspace_id? }`（SSH 工作区必须带 `workspace_id`）。
   - 行为：经适配器 `auth.login` 启动 `grok login`（`NO_OPEN_BROWSER=1`；帮助声明支持 `--device-auth` 时追加）；返回 `{ state, login_url?, device_code?, account?, expires_at?, detail? }`；`detail` 用于解析失败时给出可操作指引；重复调用幂等。
   - 登录态查询：`runtimes_list` 增加只读 `auth_state` 字段；UI 可轮询该字段或再次调用本命令。
2. `runtime_models_fetch`
   - 请求：`{ runtime_id, workspace_id? }`。
   - 响应：`{ models: [{ id, display_name, default }], source, fetched_at }`；`Auto` 置顶。

新增 **2 个业务码**（40 → 42）：

| 码 | 含义 |
|---|---|
| `runtime_cli_missing` | 目标机缺少 `grok` / 兼容 `cursor-agent`，或 ACP 不可用；附官方安装文档指引 |
| `runtime_auth_required` | CLI 未登录；需 `grok login`（`NO_OPEN_BROWSER=1` 或 `--device-auth`） |

D6 方法表扩展 **3 个可选方法**（10 → 13；协议版本仍为 `1.0`，未知方法回 `-32601`）：

| 方法 | 超时 | 说明 |
|---|---|---|
| `models.list` | 10s | 返回账号可用模型；未登录 → `runtime_auth_required` |
| `auth.status` | 10s | 返回 `authenticated` / `unauthenticated` / `cli_missing` / `unknown`、账号、CLI 版本 |
| `auth.login` | 30s | 启动设备码登录，返回 URL/设备码；适配器保持登录子进程，`auth.status` 轮询；成功后清理 |

- `runtimes_list` 响应扩展 `auth_state`（`authenticated` / `unauthenticated` / `cli_missing` / `unknown`）与可选 `cli_version`；不新增命令。
- 不新增事件类型；登录/探测如需留痕，仅写 `audit_log`（沿用既有审计动作命名空间，不新增事件）。

### D-046-8 安装、检测与远端

- **本轮不做任何安装/修复动作**：
  - 本地：运行时面板显示 Grok Build 的检测结果（缺失/版本/登录态）与官方安装文档链接/命令，不执行安装脚本；
  - 远端：SSH 工作区/会话创建错误中展示远端 CLI 缺失/未登录指引，不执行安装脚本；
  - 通用 CLI 安装/修复（Claude/Codex/DSH/Grok Build 全覆盖）作为后续独立 ADR，不纳入本 ADR。
- 本地检测：适配器启动时探测 `grok` / `cursor-agent`、版本与 ACP 可用性；缺失按 D-046-7 的 `runtime_cli_missing` 呈现。
- 远端检测：由 `AdapterRunExecutor::client_for` 按 `workspace.transport=ssh` 派生远端监督器（内部键 `ssh:{workspace_id}:{runtime_id}`）启动远端适配器探测；登录经 `runtime_auth_login` + `workspace_id` 在远端执行。
- 远端 OS：沿用 ADR-045，仅 Linux/macOS；远端 Windows 明确不支持。

### D-046-9 打包、注册与 UI

- 打包：
  - `packages/adapter-grok-build` 编入共享 `aether-adapter-host`，通过 `--adapter grok-build` 分发；
  - `scripts/ci/build-runtime-bundles.mjs` 的官方运行时列表增加 `grok-build`；
  - `runtimes.json`、`digests.json`、远端矩阵 `remote-runtimes/<os>-<arch>/` 同步包含；
  - `AdmissionPolicy::official()` 白名单增加 `grok-build`。
- UI：
  - 运行时面板新增 Grok Build 行：CLI 版本、登录态、登录按钮、安装文档指引（无安装按钮）；
  - 新建会话：运行时下拉包含 Grok Build；选中后隐藏 provider 选择器，显示 Cursor/Grok 模型选择器（`Auto` 置顶、刷新、搜索、手动输入兜底）；
  - SSH 工作区：远端 Grok 登录入口（`runtime_auth_login` + `workspace_id`），展示设备码/URL；不新增安装入口；
  - 会话摘要：`provider_state=missing`、`model_state=active`；不显示 provider 补选；
  - 新增 UI 锚点（UI-UX 同步）：`runtime-grok-auth`、`runtime-grok-install-hint`、`grok-model-picker`、`grok-model-select`（同时保留 `session-grok-model-select` 语义）、`grok-models-refresh`、`grok-auth-login`、`grok-auth-hint`。SSH 工作区登录复用同一模型选择器的 `workspace_id` 透传，不另设独立锚点。
- 设置键：不新增；登录态不落设置。

### D-046-10 安全与审计边界

- 信任边界仍是本机用户；远端信任边界由 ADR-045 的 SSH 认证/主机密钥策略承担。
- 不存储、不注入、不记录任何 Grok/XAI API key；只使用 CLI 登录态。
- ACP 权限回环零直通；不写 Grok 持久 allowlist；不传 `--always-approve`。
- Grok 自身配置/规则（`~/.grok`、`~/.cursor`、项目 `.cursor/rules`、`AGENTS.md`）仍由 CLI 读取；Aether 不覆盖，边界在 UI/文档明示。
- 远端设备码/URL 只显示给当前用户；日志/审计/诊断/导出脱敏。
- 不新增事件类型；审计沿用 `audit_log`。

---

## 3. 影响面（冻结面清单）

| 面 | 变更 | 计数 |
|---|---|---|
| 官方运行时集合 | 三 → 四（新增 `grok-build`） | 3 → 4 |
| 命令面 | `runtime_auth_login`、`runtime_models_fetch` 新增 | 88 → 90 |
| 业务码 | `runtime_cli_missing`、`runtime_auth_required` 新增 | 40 → 42 |
| D6 方法表 | `models.list`、`auth.status`、`auth.login` 可选方法 | 10 → 13 |
| 协议版本 | 不变（`1.0`；未知方法 `-32601`） | — |
| 迁移 | 不新增；会话/运行时表结构不变 | 16 |
| 事件类型 | 不新增 | 32 |
| 设置键 | 不新增 | 11 |
| 依赖 | 不新增 Rust crate；外部依赖 `grok`（用户安装） | — |
| 协议生成物/基线 | `packages/protocol` 重新生成；`docs/M9-01-baseline/**` 受控重录 | — |
| 代码 | `packages/adapter-grok-build`、`packages/adapter-host`、`scripts/ci/build-runtime-bundles.mjs`、`crates/aether-adapters`（白名单）、`crates/aether-app`（命令/DTO/模型状态）、`crates/aether-daemon`（路由）、`apps/desktop` | — |
| 文档 | 本 ADR、ADR-008 交叉注记、设计/需求/实施/UI-UX/README/适配器接入指南 | L2 批准后 |

---

## 4. 实施拆分（批准后执行）

| 阶段 | 内容 | 冻结面 |
|---|---|---|
| I1 | 本 ADR 批准；分支 `agent/ADR-046-grok-build`；协议/计数/基线方案冻结 | governance |
| I2 | `packages/adapter-grok-build`：ACP 客户端、按 run 启停、事件映射、权限回环、模型/登录探测、夹具 | adapter |
| I3 | 核心：`models.list` / `auth.status` / `auth.login` 接线；`runtime_auth_login` / `runtime_models_fetch`；`runtimes_list` 扩展；业务码；`model_state` 特判 | ipc/protocol |
| I4 | 桌面：运行时面板、新建会话模型选择器、SSH 登录入口、错误/安装指引 | desktop |
| I5 | 打包：宿主入口、`runtimes.json`、摘要、远端矩阵、准入白名单 | packaging |
| I6 | 测试/证据：夹具、真实账号 opt-in、SSH 冒烟、回退验证、文档同步 | evidence |

**真实 CLI 门禁**：I2 完成前先跑探针，确认：
1. `grok acp` 可用（旧 Cursor CLI 也已验证；新版若支持 `--no-auto-update` 则追加）；
2. 进程退出后 `session/load` 可恢复；
3. `authenticate(cached_token)` 在已登录时成功、未登录时返回可识别错误；
4. `session/request_permission` 的选项形状与 `allow-once` / `reject-once` 映射；
5. `grok models` 输出可解析且含 Auto；
6. `grok login --device-auth` 可输出 URL/设备码。
任一项不成立 → 按 §6 回退或调整，不静默降级。

---

## 5. 验收（Given / When / Then）

1. **本地账号登录**：Given 本机已安装并 `grok login --device-auth` 登录，When 创建/发送会话，Then 不注入任何 API key/provider，ACP 选择 `cached_token`，模型清单含 `Auto`。
2. **模型选择**：Given 已登录账号，When `runtime_models_fetch`，Then 返回账号模型并置顶 `Auto`；When 未登录，Then `runtime_auth_required` 且 UI 保留 `Auto` + 手动输入。
3. **按 run 启停**：Given 已创建会话，When 连续两次 `session.send`，Then 每次拉起独立 Grok 子进程、`session/load` 恢复、无历史重放重复消息；When 中断，Then `session/cancel` + 整树回收，下一次 run 可恢复。
4. **Mode R 严格性**：Given 原生会话不存在/损坏，When `session.create(native_id)` 或 send，Then 返回可操作错误，不自动新建/重放。
5. **权限回环**：Given `workspace_write` 下的写工具，When Grok 发 `session/request_permission`，Then 核心 `permission.request` 出现且决议 allow → `allow-once`、deny → `reject-once`；Then 不写 Grok 持久 allowlist；Then 全程无 `--always-approve`。
6. **全权模式**：Given `danger_full_access`，When 工具调用，Then 核心自动 allow、UI 不弹审批；Then 与现有全权用法一致。
7. **账号隔离**：Given 环境存在 `XAI_API_KEY` / `CURSOR_API_KEY` / `CURSOR_AUTH_TOKEN`，When 启动 Grok run，Then 子进程环境不含这些变量，仍使用登录态；Then 不请求凭据 broker。
8. **SSH 远端**：Given Linux/macOS SSH 工作区、远端已安装并登录 Grok Build，When 创建会话/发送，Then 适配器与 Grok 子进程在远端执行；When 远端未安装/未登录，Then 返回 `runtime_cli_missing` / `runtime_auth_required` 并展示远端登录/安装指引，不回退本地执行。
9. **检测与安装边界**：Given CLI 缺失，When 打开运行时面板/创建会话，Then 展示官方安装文档/命令，不执行安装脚本；自动化测试断言无安装副作用。
10. **打包**：Given 发布包，When 校验 `runtimes.json`/摘要/白名单，Then 含 `grok-build` 且宿主可 `--adapter grok-build` 启动；远端矩阵含四运行时。
11. **门禁**：`cargo test`（单任务/单线程）、`pnpm -r test`、对应 verify 脚本、`cargo deny check`、`git diff --check` 全绿；新增断言在回退实现后失败（反向验证）。

---

## 6. 回退

1. **ADR 未批准**：不合并 `main`；分支保留或删除均可，不产生运行时/命令面变更。
2. **发布后 Grok 路径故障**：移除/隐藏 `grok-build` 运行时清单条目并禁用派生运行时；本地/SSH 既有三运行时不受影响；不新增设置键。
3. **ACP 跨进程 `session/load` 不可用**：按 D-046-2 回退为“每会话常驻 Grok 子进程”；仍不降级为 Mode N。
4. **Grok CLI 版本/ACP 漂移**：运行时置 `disabled + start_failed` / 版本不兼容提示；不静默改用 print 模式或 API key。
5. **远端故障**：隐藏远端 Grok 入口；本地 Grok 不受影响；不得回退到本地执行远端工作区。
6. **权限问题**：若无法保证 ACP 权限回环/不写持久 allowlist，停止 Grok 运行时发布；不得以 `--always-approve` 或放宽权限语义通过测试。
7. **数据**：本 ADR 不新增迁移；回退无需数据修复。已有 Grok 会话保留为不可用/只读，按既有运行时禁用语义处理。

---

## 7. 决议记录（2026-12-10）

1. **接入通道**：ACP（`grok acp`；新版 `agent stdio` 兼容），非 print 模式；权限回环、模型清单、Mode R 均由 ACP 提供。
2. **鉴权**：仅 CLI 已登录账户；不注入 API key/provider；剥离 `XAI_API_KEY` / `CURSOR_API_KEY` / `CURSOR_AUTH_TOKEN` / `AETHER_CREDENTIAL_BROKER`；ACP 仅选 `cached_token`。
3. **进程模型**：adapter-host 常驻；Grok 子进程按 run 启停，`session.create` 创建/恢复，`session.send` 每次 `session/load`；跨进程不可用时回退每会话常驻。
4. **系统提示词**：优先原生 `--system-prompt-file` / `--append-system-prompt`；不可用回退首条 prompt 前缀注入。
5. **登录**：本地/远端统一 `grok login --device-auth`，Aether 展示设备码/URL 并轮询。
6. **安装**：本轮不做任何安装/修复动作；本地/远端只检测 + 指引；通用 CLI 安装后续独立 ADR，覆盖所有 CLI。
7. **模型**：动态获取、`Auto` 默认、失败回退；不静态固化；`runtime_models_fetch` + `models.list`。
8. **权限**：尊重 Aether 三档；`danger_full_access` 自动 allow-once；只 `allow-once` / `reject-once`；不写 Grok 持久 allowlist；不传 `--always-approve`。
9. **恢复**：`session/load` 失败严格失败，不自动 Mode N。
10. **能力**：首版仅 `session.*` / `tools.list` / `permission.resolve` / `pause_resume`；不声明 thinking/multimodal/subagent/reasoning/multi_provider。
11. **命名/分支**：`grok-build` / Grok Build / 优先 `grok`、回退 `cursor-agent`；分支 `agent/ADR-046-grok-build`。
12. **冻结计数**：命令 88 → 90；业务码 40 → 42；D6 方法 10 → 13；迁移/事件/设置键不变；运行时集合 3 → 4。
13. **验收**：夹具 CI 必过；真实账号与 SSH 冒烟为 opt-in（`AETHER_REQUIRE_REAL_GROK=1`），证据归档；真实凭据不进 CI。

---

## 8. 变更记录

| 版本 | 日期 | 变更 | 作者 |
|---|---|---|---|
| v0.1 | 2026-12-10 | 创建草案：Grok Build（原 Cursor CLI）ACP 运行时、按 run 启停、账号登录态、动态模型、权限回环、2 命令/2 业务码/3 D6 方法、无安装检测与回退 | 实现 agent |
| v0.2 | 2026-12-11 | 实施修正：`acp` 通用入口（不硬编码 `agent stdio`）；`--no-auto-update` 按帮助探测；模型走 ACP `set_model`/`set_config_option`；会话别名 + 首个 run `session/new` + 映射持久化；`login` + `NO_OPEN_BROWSER`；initialize 探测并行/3s 预算；auth/models 缓存；权限 deny → `reject-once`；interrupt 使用真实 ACP id；UI 锚点与 ADR 对齐 | 实现 agent |

---

## 9. 实施记录（批准后填写）

- 2026-12-10：用户批准 D6 方法表 10 → 13（`models.list` / `auth.status` / `auth.login`）并进入 I2/I3 实施。
- 2026-12-10：分支 `agent/ADR-046-grok-build` 已建立；ADR 草案落盘。
- 已落：`packages/adapter-grok-build`（ACP 客户端/按 run 启停/权限回环/模型与登录探测/夹具）、`aether-adapter-host` 入口、运行时准入白名单、D6 方法、`runtime_auth_login`/`runtime_models_fetch` 命令与业务码、`runtimes_list.auth_state`、桌面模型选择器/登录入口。
- 已过门禁（2026-12-10/11）：
  - `pnpm --filter @aether/adapter-grok-build test`：41/41（含假 ACP 端到端：create/send/permission allow/deny、interrupt cancel 真实 ACP id、ACP 模型归一化、本地 auth.json 快速探测）。
  - `pnpm --filter @aether/adapter-host build:bun`：宿主含 `grok-build` 入口。
  - `cargo test -j 1 -p aether-app --tests -- --test-threads=1`：全绿（含 90 命令基线矩阵）。
  - `cargo test -j 1 -p aether-adapters --lib -- --test-threads=1`：143/143。
  - `cargo test -j 1 -p aether-daemon --test m9_04_routes -- --test-threads=1`：2/2；`cargo test -p aether-daemon --lib -j 1 -- --test-threads=1`：33/33（42 业务码承载）；`m10_03_api`：6/6（meta 86 daemon 命令）。
  - `pnpm -r test`：全绿（desktop 517/517；adapter-grok-build 41/41；其余适配器 39/40/58/56）。
  - `cargo test --workspace -j 1 -- --test-threads=1`：全绿；`cargo clippy --workspace --all-targets -- -D warnings`：通过。
  - `pnpm verify:m9-01-baseline` / `verify:error-codes` / `scripts/ci` 生成物 check：全绿；`pnpm verify:m9-11` 69 项通过，Windows MSI 冒烟全通过。
- 真实 CLI 冒烟（2026-12-11，远端 Linux x64 `/data2/pymu/.local/bin/cursor-agent` 2026.08.11-e8db854，已登录账号）：
  - `cursor-agent acp` 可用；`initialize` 返回 `protocolVersion=1`、`authMethods=[cursor_login]`、`loadSession=true`。
  - `authenticate(cursor_login)` 成功；`session/new` 返回 sessionId/Auto 模型；`session/prompt` 返回 `stopReason=end_turn`，正文精确为 `AETHER_GROK_SMOKE_OK`。
  - 进程退出后新起 `cursor-agent acp`，`session/load` 同一 sessionId 成功，续聊正文精确为 `AETHER_GROK_RESUME_OK`（跨进程 Mode R 验证通过）。
  - `cursor-agent models`、`status --format json`、`about --format json` 均可用；账号为已登录状态。
- 真实适配器宿主冒烟（2026-12-11，Linux x64 远端；`bun build --compile --target bun-linux-x64` 上传 `/tmp/aether-adapter-grok-test`）：
  - `initialize` 返回 `cli_version=2026.08.11-e8db854`、`auth_state=authenticated`；`auth.status` 返回已登录账号（脱敏）。
  - `models.list` 通过 ACP `session/new` 返回 Auto（`default[]` 归一为 `auto`）+ 参数化模型 id；`source="acp session/new"`。
  - `session.create` 返回本地 ULID 别名；首个 `session.send` 执行 `session/new` 并持久化别名映射，流式 `message.delta` 拼接与 `message.completed` 正文精确为 `AETHER_ADAPTER_SMOKE_OK`。
  - `session.create(native_id=别名)` 返回 `resumed=true`；下一次 run `session/load` 后正文精确为 `AETHER_ADAPTER_RESUME_OK`（真实跨进程 Mode R）。
  - 权限：真实 `session/request_permission` 选项为 `allow-once` / `allow-always` / `reject-once`；适配器只回 `allow-once`；`tool.call_started/completed` 与 `run.completed` 正常。
  - 模型切换：`session.set_model` 接受 ACP 参数化 id `grok-4.7[context=256k,...]`，正文精确为 `MODEL_OK`。
- 新版 `grok 2.0.15` 远端实机（2026-12-12，`pymu@10.30.25.61` Linux x64）：
  - `initialize` / `auth.status` 返回 `authenticated`（`qinjie@streamax.com`）；`models.list` 返回 `auto` + `grok-4.7` 等 11 项。
  - `session.create(model=grok-4.7)` → `session.send` 流式拼接与 `message.completed` 均为 `AETHER_GROK_2_SMOKE_OK`；`session/set_model` 生效。
  - `session.create(native_id)` → `session/load` Mode R 正文 `AETHER_GROK_2_RESUME_OK`。
  - 权限：默认模式写文件触发 `permission.request`，选项 `allow-edits-session`/`allow-once`/`reject-once`；适配器选 `allow-once`，未写持久 allowlist。
  - 中断：ACP session 建立后调用 `session.interrupt`，`acp_session` 非空，`run.cancelled`。
  - 认证探测：新 CLI `grok about` 实测 10–17s；适配器优先读 `~/.grok/auth.json`，保留 20s `about/whoami` 回退，新增 `AETHER_GROK_AUTH_FILE` 覆盖。
- 待填：仅剩本机 `grok`（Grok Build 2.0）安装/实机；远端 Linux x64 `grok 2.0.15` 已完成真实登录、模型、session、Mode R、权限与 interrupt 冒烟。`grok update` 回退/登出可后续补验；I5 Windows MSI/安装冒烟/四目标远端矩阵、I6 回退验证与提交后全量门禁已完成。
- 环境说明：本机未安装 `grok` / `cursor-agent`；真实 CLI 冒烟通过 SSH 在远端账号完成；完整原始输出见 `docs/ADR-046-证据.md`。
- 2026-12-11 评审修正（v0.2）：
  - `session.interrupt` / `session.pause` 的 `session/cancel` 改用 `run.acpSessionId`；假 ACP 测试断言 cancel 使用 `sess-1`。
  - 权限 deny 映射为 `reject-once`；新增 allow/deny 两条假 ACP 端到端断言。
  - `--no-auto-update` 改为按 `--help` 探测（旧 CLI 不传、新 CLI 支持时传）。
  - `initialize` 探测并行 + 3s 单项预算；`auth.status` 30s 缓存、模型清单 5 分钟缓存；登录成功清缓存。
  - `runtimes_list.auth_state` 仅对已 `ready` 的 grok-build 探测，避免 UI 轮询拉起适配器。
  - `login` 按帮助探测 `--device-auth`；`NO_OPEN_BROWSER=1`；响应补 `account`/`detail`。
  - `tools.list` 恢复「静态目录 ∪ 观察名」；`workspace_write`/`danger` 显式 ACP `agent` 模式。
- 合并前文档待办（2026-12-12 更新）：ADR-008/015/018/028/045 交叉注记与《UI-UX-设计规格》v0.24 已同步（Grok Build 锚点组、模型/登录行为、i18n 文案）；仓库内无《设计文档》《需求文档》《实施计划》独立文件，不再单独改；`m10-*`/`m12`/`m13` 历史 verifier 已按 90/42 更新；`m9-04`/`m9-07`/`m9-08` 已按当前计数与 UI-UX v0.24 更新，`m12` 全量 PASS。
