# ADR-041：OpenCode Go 作为内置模型供应商（新增 ProviderType `opencode`，兼容判定改为端点驱动）

| 项 | 内容 |
|---|---|
| 编号 | ADR-041（v1.0） |
| 版本 | **v1.1（2026-11-25 事实修正：`x-opencode-session` 为强制要求；v1.0 已签署）**；v1.0（2026-11-25 签署；v0.2 定稿，P-P0-1 经产品驳回，见 §0）；v0.2（2026-11-25，按 `docs/ADR-041-评审意见.md` 修订）；v0.1（2026-11-25 草案） |
| 状态 | **v1.1 已签署（2026-11-25，按修正后签署；v1.0 同日签署）**；M11-01 离线验收完成，真实冒烟 15/15（见 `docs/M11-01-证据.md`） |
| 决策类型 | 产品接入 + 架构规则修订（供应商类型枚举扩展、供应商↔运行时兼容判定变更、模型发现地址规则） |
| 修订关系 | 修订 **ADR-010 决策 3**（`ProviderType` 枚举 5 → 6，新增 `opencode`；内置行改名约束）；修订 **ADR-028 §2.1-3**（协议端点解析与兼容判定：官方运行时改为「端点驱动」）；修订 **ADR-024**（模型拉取按 provider 类型决定发现地址）；**不修改 ADR-008**（运行时集合仍为三个） |
| 关联 | 《设计文档》v1.36（D7/D10）；《需求文档》v0.18（UI-09）；《实施计划与验收标准》v1.24；`docs/P2-架构迁移-实施计划与验收标准.md` v0.15；`docs/UI-UX-设计规格.md` v0.21；`migrations/0003_p0_ui_extensions.sql`、`0009_provider_endpoints.sql`；`crates/aether-app/src/{ipc/dto.rs,provider_control.rs,provider_catalog.rs,provider_connectivity.rs,provider_env.rs,session_backend.rs}`；`apps/desktop/src/{providers.ts,ProvidersPage.tsx}`；`scripts/test/verify-m9-01-baseline.mjs`、`scripts/test/m3-11/verify-m3-11.mjs` |
| 实施任务 | **M11-01**（新增里程碑 M11「供应商网关接入」） |
| 证据 | 待实施阶段产出（见 §5） |
| 回退 | 见 §7 |
| 产品确认 | 2026-11-25 访谈 + 评审裁定：模型网关而非新运行时；先接 Go、Zen 后置；「内置」= 预置条目 + 只填 key；每机一 key 自填；手动拉模型；不做自动回退与配额治理；三 runtime 一次做完；参考实现不引依赖不拷代码；**不新增自动启用（沿用现有「配置→测试/拉取→保存→启用」流程）**；**DSH 本机可运行，必须真实冒烟** |

---

## 0. 评审响应（v0.2）

| 编号 | 级别 | 结论 | 落点 |
|---|---|---|---|
| A-P0-1 | P0 | 接受 | §D-041-9 澄清 `dsh` 为传输绑定、`DEEPSEEK_API_KEY` 仅为变量名；代码注释同步 |
| A-P0-2 | P0 | 接受 | §D-041-5 限定端点驱动仅用于官方三运行时；legacy spawn env 通路保持；验收加回归 |
| S-P0-1 | P0 | 接受（范围收敛） | §D-041-8：`is_builtin=1 && type=opencode` 禁止改名；是否统一收紧全部内置行另议 |
| Q-P0-1 | P0 | 接受 | §4/§5 补 M9-01 基线受控重录（`migrations` 14→15、`contract/migrations.json` 哈希） |
| Q-P0-2 | P0 | 接受 | §4 点名 `m3_11_providers.rs` 与 `verify-m3-11.mjs` |
| P-P0-1 | P0 | **产品驳回** | 不新增自动启用。现有流程已覆盖：填密钥 → 手动测试连通/拉取模型 → 保存（含启用）→ 才可创建会话。§D-041-3 记录该决议，不写自动启用 |
| A-P1-1 | P1 | 接受 | §D-041-6：发现地址 `{base}/v1/models`；失败**不回落** `{base}/models` |
| A-P1-2 | P1 | 接受 | §D-041-4/§D-041-8：`opencode` 类型 UI 隐藏端点编辑，端点恒由 `base_url` 派生 |
| S-P1-1 | P1 | 接受 | §3 + §D-041-8：provider 卡片静态标注「第三方网关」，不做确认弹窗，不新增锚点 |
| S-P1-2 | P1 | 接受 | §D-041-8：内置不可删，但 `api_key=""` 可清空密钥（现有三态） |
| Q-P1-1 | P1 | 接受（收紧） | §5：DSH 真实冒烟**必须执行**，不得延后或以 fake 替代 |
| Q-P1-2 | P1 | 接受 | §5：`scripts/test/m10-02/real-provider-delivery.mjs` 既有断言不改 |
| Q-P1-3 | P1 | 接受 | §5：新增 opencode-go 夹具；保持「spawn env 仅 `AETHER_CREDENTIAL_BROKER`（len==1）」断言 |
| P-P1-1 | P1 | 接受 | §D-041-7 增第七类文案「区域策略未开启」 |
| P-P1-2 | P1 | 接受 | §3 记录「全量展示、首次失败告知」 |
| A-P2-1 / S-P2-1 / Q-P2-1 / P-P2-1 / P-P2-2 | P2 | 接受 | 见各决策条款，实施期落地 |

---

## 1. 背景与问题

Aether 的模型供应商体系（ADR-028）设计于「每个供应商对应一家模型厂商、每种运行时只说一种协议」的前提。OpenCode Go 打破了这个前提：它是**多厂商模型网关**，同时暴露 Anthropic Messages、OpenAI Responses/Chat、Google Generative 三种协议，一个 key 覆盖 Claude、GPT、Kimi、Qwen、GLM、DeepSeek 等模型。

要接入它，必须回答四个问题：

1. 它是「供应商」还是「运行时」？——是供应商（模型网关），不新增运行时。
2. 一个 provider 如何同时服务三个运行时？——依赖网关的协议互译（官方文档：每个文本模型在所有 API 上可用）。
3. `ProviderType` 固定 5 值枚举是否扩展？——扩展为 6 值。
4. 兼容判定（provider ↔ runtime）还能不能靠「类型匹配」？——不能，官方运行时改为端点驱动。

## 2. 决策

### D-041-1 范围：模型网关，不新增运行时

OpenCode Go 作为**模型供应商**接入；ADR-008 的三运行时集合（Claude Code / Codex / DeepSeek Harness）不变。不引入 opencode 自身的 agent 能力，不新增 `runtime_id`，不改 ADR-015 准入模型。

### D-041-2 新增 `ProviderType = opencode`（枚举 5 → 6）

`anthropic | openai | deepseek | google | custom | opencode`。该值用于 UI 分组、预设、默认端点模板与改名约束；协议能力仍由 `endpoints` 表达。协议白名单不变（`anthropic | openai | google | dsh`）。

### D-041-3 内置种子行 `opencode-go`

| 字段 | 值 |
|---|---|
| `id` | `opencode-go` |
| `name` | `OpenCode Go` |
| `type` | `opencode` |
| `base_url` | `https://opencode.ai/inference/go` |
| `endpoints` | 写入时固化，见 D-041-4 |
| `api_key_ref` | NULL（首次填写密钥时写入 `keychain://aether/provider/opencode-go`） |
| `enabled` | 0 |
| `is_builtin` | 1 |
| 固定 ULID | 实施时生成并固化（与迁移 0003 种子风格一致，供测试断言） |

**启用流程不新增逻辑**（产品决议）：用户填写密钥 → 手动「测试连通」/「获取模型」→ 保存（含启用）→ 方可创建会话。不实现「保存密钥后自动启用」。

未来接入 OpenCode Zen 时，新增 `opencode-zen`（同类型、独立行），**不需迁移改动**。

### D-041-4 端点模板：一个根 URL，写入时固化三条端点

用户只需提供根 URL 与 API key。核心在创建/更新时按类型模板派生并写入 `providers.endpoints`（读取时不再派生）：

| 协议 | 派生值 |
|---|---|
| `anthropic` | `{base_url}/anthropic` |
| `openai` | `{base_url}/openai/v1` |
| `google` | `{base_url}/google/v1beta` |
| `dsh` | `{base_url}/openai/v1`（DSH 适配器以 openai-completions 通信，见 D-041-9；该别名在 ADR 中显式登记，不是隐式回退） |

- 用户修改 `base_url` 后重算全部派生端点；提供「恢复默认」。
- **`type=opencode` 的 UI 不暴露端点编辑**：端点恒由 `base_url` 派生，避免「改了 URL、端点还是旧的」。
- 模型发现地址不写入 `endpoints`，按类型规则取 `{base_url}/v1/models`。
- 已知限制（备选否决）：按协议拆三行会让 UI 出现三个「OpenCode Go」；模型级端点字段需改 schema/DTO/真相表——均不在本期。

**理由**：读路径（`resolve_protocol_base_url`）零改动；数据库自描述，排障可见实际地址；避免解析器出现只对某类型生效的分支。

### D-041-5 供应商 ↔ 运行时兼容判定：官方三运行时改为端点驱动

修订 ADR-028 §2.1-3：对**官方三运行时**（`claude-code` / `codex` / `deepseek-harness`）的会话路径，判定规则改为「该 provider 存在该运行时所需协议的端点（或 `type=custom` 且有 `base_url`）即可用」；既有类型的兜底映射保留以免破坏现有 4 条内置供应商。

**范围限制**：`provider_env.rs` 的 legacy spawn env 通路（历史运行时 `pi/hermes/mock` 等）**保持原行为**，不改为端点驱动；验收含该通路回归。

### D-041-6 模型发现：类型规则 + 手动触发 + 带密钥

- 发现地址：`{base_url}/v1/models`（OpenAI list 形状；Go 的清单不在 `base_url + /models` 层）。该规则按 provider 类型生效，构成对 ADR-024 的修订。
- **失败不回落**到 `{base}/models`：静默拿到错误清单比报错更难排查。
- 触发：用户点击「获取模型」（沿用现有流程），失败不阻断供应商保存，可重试。
- 请求携带用户密钥；服务端按 workspace 过滤可用模型。
- 落库沿用 `provider_models`（id + 显示名 + enabled），不引入模型级协议/限额字段。
- 模型 id 不做前缀改写；同名模型（如 `deepseek-v4.1-flash`）在 UI 中按供应商分组区分。

### D-041-7 失败语义：不自动回退、不新增错误码、七类文案

- 不自动切换供应商（ADR-028 禁止自动选默认 provider 的延伸）；不做配额治理。
- 不新增 `business_code`（维持 35）；以下七类以可读文案区分：
  1. `AUTH`（401，密钥无效）
  2. `RATE_LIMIT`（限流）
  3. `QUOTA`（额度耗尽）
  4. `CONTEXT_WINDOW_EXCEEDED`（超上下文）
  5. `MODEL_DEPRECATED`（模型下线）
  6. `MODEL_UNAVAILABLE`（模型不可用）
  7. **区域策略未开启**（workspace Regions 未允许该模型，如需 Global 的 DeepSeek V4.1 Flash / LongCat）
- 另需覆盖：403 `EntitlementError`（无 Go 订阅）、403 `Endpoint is unavailable`（上游不可用）。
- 额度展示（`GET {base_url}/v1/usage`，rolling/weekly/monthly）**后置**；该能力需新增命令，会变更 87 命令面基线。

### D-041-8 内置行可变性

- 可禁用、**不可删除**（沿用 `is_builtin=1` 与 ADR-010 决策 3）。
- **禁止改名**：`is_builtin=1 && type=opencode` 时 `provider_update` 硬拒绝 `name` 变更；是否统一收紧全部内置行另议（避免本期改变 4 条既有内置供应商的行为）。
- `base_url`/派生端点可改并支持恢复默认；端点字段不可直接编辑（D-041-4）。
- **密钥可清空**：`api_key=""` 走现有三态清除，内置行同样适用（不可删 ≠ 不可撤权）。
- provider 卡片静态标注「第三方网关」；不做确认弹窗，不新增 UI 锚点。

### D-041-9 DSH 接入与已知限制

- DSH 适配器固定以 `openai-completions` 通信，故 DSH 使用 D-041-4 中登记的 `dsh` 别名端点。
- **术语澄清**：本仓库的 `dsh` 协议实为「DSH 适配器的传输绑定」，底层是 `openai-completions`；`auth_env_for(dsh)` 返回的 `DEEPSEEK_API_KEY` **只是环境变量名**，其值来自凭据代理（broker），与 DeepSeek 厂商无关。代码注释同步。
- Go 官方将 DeepSeek Harness 列为 **Known problematic clients**。**2026-11-25 实测修正：`x-opencode-session` 是强制要求，不是优化项**——缺少时三种协议一律返回 `400 MissingSessionID`，请求不可用。因此：
  - DSH：适配器在 per-session overlay patch 注入 `headers: {"x-opencode-session": <Aether 会话 id>}`（已实现）；
  - 标题生成：核心在 `opencode` 供应商的标题请求中携带同一会话头（已实现）；
  - Claude Code / Codex：当前版本自带原生会话头且被 Go 识别（冒烟通过），**不额外注入**；以真实冒烟作回归哨兵，若上游升级后失效则补注入（Claude Code 走 `ANTHROPIC_CUSTOM_HEADERS`，Codex 走 `model_providers.<id>.http_headers`）。
- **先验证 DSH 配置层能否透传自定义 header**（A+）：能，则由适配器在生成的 patch 中注入稳定的 `x-opencode-session`（不透明值，禁止拼接工作区路径/用户名/项目名）；不能，则接受无会话头并作为已知限制登记，不做进程内反代（另立 ADR 再说）。
- 已知限制：网关的「模型级协议偏好」不被表达；某模型若只在部分协议可用，在其它运行时上会以 `ModelProtocolUnsupported` 失败。

### D-041-10 凭据模型

每台机器一个 key、用户自填；密钥只入 OS Keychain，配置只存 `keychain://` 引用（D10）。不做密钥分发、吊销与集中账单（「团队统一账单」明确不在本期范围）。

### D-041-11 参考实现的边界

存在第三方 DSH 插件 `dsh-llm-opencode-go`（MIT），已实现三协议、会话亲和与额度展示。**仅作行为与协议参考**：不引入运行时依赖、不复制源码（AGENTS §2.10 净室合规）。

## 3. 事实依据

| # | 事实 | 来源 |
|---|---|---|
| 1 | Go 提供三种协议端点与全模型互译 | `opencode.ai/docs/console/go/`、`/console/harnesses` |
| 2 | 模型清单 `GET /inference/go/v1/models`；带 key 时按 workspace 过滤 | `opencode.ai/docs/console/api/models/` |
| 3 | 额度接口 `GET /inference/go/v1/usage`（rolling/weekly/monthly） | `opencode.ai/docs/console/go/#usage` |
| 4 | Go 将 DSH 列为 Known problematic clients（会话头缺失） | `opencode.ai/docs/console/go/` |
| 5 | Claude Code 官方声明不支持经网关路由到非 Claude 模型（技术上由网关翻译） | `code.claude.com/docs/en/llm-gateway*` |
| 6 | Codex 的 `wire_api` 仅支持 `responses`；Go 提供 `/openai/v1/responses` | Codex 官方配置文档；事实 1 |
| 7 | Aether 现有 provider 为数据行；`ProviderType` 固定 5 值；内置 4 条种子；内置不可删；`provider_update` 当前允许改内置名；迁移至 0014 | 仓库代码与迁移 |
| 8 | `deepseek-v4.1-flash` 需 workspace Regions=Global | 事实 1 |

## 4. 风险与影响面

### 4.1 风险与已知限制

1. **上游对 Claude Code 不作支持承诺**：升级可能打掉非 Claude 模型路径；以 `glm-5.3-flash` / `deepseek-v4.1-flash` 作哨兵回归。
2. **会话头强制**：`x-opencode-session` 缺失 → 400 `MissingSessionID`（已实测）。DSH 与标题生成由 Aether 注入；Claude Code / Codex 依赖原生头，**上游升级可能导致全部请求失败**，以真实冒烟为哨兵。
3. **模型级协议不支持**：特定 runtime 上失败，只能换模型或换供应商。
4. **上游不可用**（403 `Endpoint is unavailable`）：用户手动切换；本期不自动回退。
5. **数据出境**：代码经第三方网关转发；以用户显式填写密钥视为知情，卡片静态标注。
6. **上游目录变动**：模型下线/新增频繁，清单仅代表拉取时刻；不可用模型全量展示，首次失败后告知。
7. **ZDR 协议时效**：DeepSeek 的零留存协议按月续签（当前有效期至 2026-11-30），到期需复核。

### 4.2 影响面

**变更**：
- 迁移新增 `0015`（1 条种子行；固定 ULID）。
- `ProviderType` 5→6，重生成 `packages/protocol/src/types.ts`（禁止手改）。
- `provider_control.rs`（类型分支、改名硬拒绝、端点派生）、`provider_env.rs`（端点驱动仅官方运行时）、`provider_connectivity.rs`（发现地址与鉴权头按类型）。
- `apps/desktop/src/providers.ts`（预设、兼容判定、端点字段隐藏）、`ProvidersPage.tsx`（文案与第三方网关标注）。
- 文档：`设计文档.md` v1.37、`docs/UI-UX-设计规格.md` 版本递增（仅文案）、实施计划条目。

**需同步的既有断言/基线**：
- `crates/aether-store/tests/m3_11_providers.rs`（内置 4 → 5）。
- `scripts/test/m3-11/verify-m3-11.mjs`（种子条数）。
- **M9-01 冻结基线受控重录**：`scripts/test/verify-m9-01-baseline.mjs` 的 `counts.migrations` 14 → 15，`contract/migrations.json` 哈希重录。沿用 ADR-039/040 的基线重录模式，**不得手改断言绕过校验**。

**不变**：命令面 87、`business_code` 35、设置键 11、UI 锚点 29、运行时集合 3、事件类型、线协议、迁移 0001–0014。

## 5. 实施任务与验收（M11-01）

1. 迁移/种子：内置 5 条、不可删、可禁用、固定 ULID、`enabled=0`、无密钥。
2. `ProviderType` 枚举与生成物：`pnpm --filter @aether/protocol check`。
3. 端点派生与固化：根 URL 改动后重算、恢复默认；端点字段对 `opencode` 不可编辑。
4. 端点驱动兼容判定单测（含既有 4 条内置供应商不回归）。
5. 官方三运行时 fake-CLI E2E：各自拿到正确 `base_url` 与密钥；保持「spawn env 仅 `AETHER_CREDENTIAL_BROKER`（len==1）」断言不放宽。
6. **真实冒烟（必须执行，不得以 fake 替代）**：本机 DSH CLI 环境已具备。
   - Claude Code × {`glm-5.3-flash`, `deepseek-v4.1-flash`}
   - Codex × 同上
   - DeepSeek Harness × 同上
   - **2026-11-25 执行结果：15/15 通过**（L1 端点/三协议 9 项 + L2 三 CLI 6 项；脚本 `scripts/test/m11-01/opencode-go-smoke.mjs`）。
7. 失败路径：401、403 `EntitlementError`、配额打满、模型下线、区域策略未开启。
8. 密钥不落日志与诊断包；`api_key=""` 可清空。
9. **既有 DeepSeek 内置供应商通路回归**（新增不得影响原有通路）。
10. 标题生成对 `opencode` 供应商携带 `x-opencode-session`（单测 `title_generation::tests::openai_request_posts_prompt_and_parses_title`）。
11. legacy spawn env 通路回归（`pi/hermes/mock` 行为不变）。
12. `scripts/test/m10-02/real-provider-delivery.mjs` 既有用例断言不改。
13. M9-01 基线受控重录并跑通 `pnpm verify:m9-01-baseline`。

## 6. 待验证事实（实施前置）

- DSH 配置层能否透传自定义 header（决定 D-041-9 走 A+ 还是接受已知限制）；本机 DSH 环境已验证存在。

## 7. 回退

- **Level 1（关闭）**：禁用 `opencode-go` 行、UI 隐藏预设；类型枚举与迁移保留（向后兼容，不影响既有供应商）。
- **Level 2（移除）**：新迁移删除种子行 + 回退类型枚举与生成物；`provider_models` 经 `ON DELETE CASCADE` 无孤儿。**注意**：迁移无法清理 Keychain 中的 `keychain://aether/provider/opencode-go`，需在回退说明中要求用户先执行「清空密钥」（`api_key=""`），或由应用启动时清理孤立引用。
- 触发条件：上游不可用且无替代路径、Claude Code 升级导致非 Claude 模型全部失效、安全/QA 不接受数据出境风险。

## 8. 备选方案与否决理由

| 方案 | 否决理由 |
|---|---|
| 用 `type=custom` + 内置种子行 | 用户要求「像内置供应商一样」的语义与稳定类型；custom 无法承载默认端点模板，且后续网关会持续堆积特例 |
| 按协议拆成三条 provider 行 | UI 出现三个「OpenCode Go」，违背「一个供应商」的产品口径 |
| 模型级端点/协议字段 | 表达力最强但需改 schema、DTO 与真相表；当前无第二个网关需求 |
| 核心内建统一反代 | 把推理流量引入 Rust 侧，属新架构组件，超出本期范围 |
| 引入第三方 DSH 插件作依赖 | 单作者供应链风险；且无法统一进 Aether 的供应商目录与密钥体系 |
| 等待 DSH 上游修复 #5495 再接入 | 阻塞另外两条已确定可行的路径；本机 DSH 环境已具备，冒烟可执行 |
| 保存密钥后自动启用内置行 | 产品驳回：现有「配置 → 测试/拉取 → 保存 → 启用」流程已覆盖，不新增隐式状态变更 |
