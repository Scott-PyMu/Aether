# ADR-044：开发流程自动化与人工门禁分层（外部 harness + 分层验证 + 治理收口）

| 项 | 内容 |
|---|---|
| 编号 | ADR-044（v1.1） |
| 版本 | **v1.1（2026-12-07 用户批准“单人维护者 stable 发布”；不同源评审见 §0.6/§10；L0 仍关闭（I7a/I7b 已完成，开启待治理决策））** |
| 状态 | **v1.1 已接受（2026-12-07 用户签署风险接受；environment/branch/tag protection 已验证）；tag drill + stable dry-run + v0.1.1 正式发布 + rollback drill 已完成（macOS stable 暂不支持）；不修改《设计文档》v1.39 技术基线；I1–I5 完成；I7a/I7b/I8a/I8b 已落地；I6 已按代理口径关闭、复盘已签核；L0 保持关闭（2026-12-09 用户决定）** |
| 决策类型 | 治理/开发流程（非产品架构；不改命令面/事件/错误码/设置键/迁移/UI-UX） |
| 修订关系 | v1.0 修订 `AGENTS.md` §1/§2/§3/§4/§5/§6/§8/§10、`评审要求.md`、新增 `docs/自动化开发流程.md`/`docs/agent-operating-contract.en.md`、ADR-039/040/043 注记、`docs/M10-文档冻结清单.json`/记录、release workflow 人工门。**v1.1 修订 D-044-6/D-044-7/§7 I8/§8/§9/§10/§11：单人维护者 stable 发布改为 self-review environment + 补偿控制；第二人从阻断项降为推荐；更新 release runbook/blockers/英文契约。** |
| 关联 | ADR-029/039/040/041/043；`设计文档.md:827`、`docs/P2-架构迁移-实施计划与验收标准.md:679`、`docs/UI-UX-设计规格.md:10`（既有四角色引用）；`.github/workflows/ci.yml`；`scripts/test/**`；`package.json` 的 114 个 `verify:*`（CI 实际引用 13 个，跨 workflows 14 个） |
| 实施项 | **ADR-044-I1～I8**（见 §7；本 ADR 不写业务代码） |
| 回退 | 见 §8；纯文档/流程回退，无 DB 迁移、无命令/事件/生成物回退 |
| 产品确认 | 2026-11-28 用户确认共识 v2、批准 v0.2，并确认 v0.3/v1.0；L0 自动合并在 I7 前关闭。**2026-12-07 用户批准 v1.1：单人维护者可正式 stable 发布（self-review environment + 补偿控制）；第二人改为推荐，不再是硬阻断。** |

---

## 0. 背景与问题

### 0.1 触发

2026-11-28 用户提出：当前"功能集成后的测试"主要靠人工，耗时且覆盖不稳定；大量修改需要 ADR/评审，迭代效率低；希望"给定任务，自动完成开发、单测、集成测试、CI"，人工只在最关键节点把控。

访谈与仓库核查后，问题被重新定义为**分层问题**，不是"缺测试"或"缺 CI"：

1. **CI 不缺，缺接线**：`ci.yml` 有 20 个 job，但 114 个 `verify:*` 中只有 **13 个在 `ci.yml` 被引用、14 个跨全部 workflows 被引用**（不是约 35 个）；M10-04/05/06/08/10/13/14、M11、M12 的大量验证未进 CI。人工负担主要来自"没接线的 verify + 每次手写 gate 证据"。
2. **存在物理性人工残差**：macOS 签名/公证（secrets 未配置，job skipped）、真实 Claude/Codex/DSH CLI + 用户密钥、1GB/5.22GiB 数据集（单次约 40 分钟）、干净机/无 WebView2 安装器、跨平台真机项。
3. **存在"空绿"机制**：**19 个 `#[ignore]` 属性**（另有 7 处注释提及，不计入）、适配器缺环境变量即 SKIP、多个 `--skip-*` 参数；绿色可能是零测试。现有 19 个 `#[ignore]` 没有 owner/到期日，CI 也没有 zero-test/ignore-count/test-count ratchet。
4. **ADR/评审的真实瓶颈不是人类评审延迟**：`评审要求.md` 是写给 AI 评审 Agent 的提示；M10-00 已有"AI 完成批次评审并签核、人工复核、不阻塞登记"的先例。但"四角色"并非只在 3 份 ADR 出现：`设计文档.md:827`、`docs/P2-架构迁移-实施计划与验收标准.md:679`、`docs/UI-UX-设计规格.md:10` 仍有引用；且无姓名/签名、无正式定义。真正的人类硬闸门目前是**产品/用户确认**与**CI/verify 契约检查**。因此应降低 ADR 的产出量与文档成本、把 ADR 强制范围收窄到冻结面，而不是取消契约保护。
5. **真实适配器 Electron E2E 不存在**：现有 Electron E2E 启动真实 Electron + 真实 `aetherd`，但 runtime 硬编码 Mock；真实适配器 harness 绕过 `aetherd`/Electron 直接走线协议。`真实 Electron + 真实 aetherd + 真实适配器`是**新建一条 E2E 路径**，不是接线。
6. **stable publish 没有真实人工门**：`release-desktop-installers.yml` 由 tag push 触发，`publish` job 无 `environment:`、无 required reviewers；agent 有 push 权限即可创建 tag 并发布。
7. **branch protection 未在仓库内证明**：只有 20 个 CI job 可证；required checks/merge queue/环境审批是 GitHub 外部配置，仓库没有快照。

### 0.2 外部调研（2026-11-28）

| 项目 | 可观察做法 | 对 Aether 的启示 |
|---|---|---|
| EKKOLearnAI/ekko-studio（原 Hermes Studio/Web UI；BSL-1.1，非 OSI） | PR 只要求 **Build/Test/E2E** 三个检查；4 个 Playwright 分片；PR 很小（采样 1–13 文件、4–314 行）；作者/维护者合并，采样 PR 无正式 review 记录；故意删除旧回归套件、允许空套件；`harness:check` 强制模块边界/主题/产物位置 | 门禁要窄、要可执行；小 PR + 机器可读 harness 比把 20 个 CI job 都设为 required check 更有效。**但"删旧测试/空套件"不适用于 Aether 的冻结契约与审计要求。** |
| Zed | 合并队列 `merge_group`；所有 job 汇总为单个 `tests_pass`；明确**禁止自主 agent PR**，要求人理解 diff；nightly → preview → stable 通道 | 单聚合 check + 通道阶梯；I7 后的 L0 自动合并比 Zed 激进，必须用信任阈值兜底。 |
| OpenHands | 25 个 workflow；真实 LLM E2E 只在 `live-e2e` label/manual；PR 证据（截图/GIF）发到 `.pr/` | 真实 provider 测试按成本分层，不阻塞每个 PR；证据机器化。 |
| Cline | 发布 runbook 是 agent skill；硬 preflight + 人工 `publish` 环境批准；曾因 required reviewer 排队导致连续 20 个 nightly 失败 | 人工 gate 只放发布，不放 cron；nightly 必须无人工 gate。 |
| Tauri | 按 crate 路径过滤 workflow；生成物漂移即失败；covector change files → version PR → publish | 路径过滤 + 生成物基线；发布 PR 先行、tag 在后。 |
| Signal Desktop | `changes` job 计算变更面，跳过整族重 job；changesets；weekly Wednesday stable，beta 提前一周 | 路径过滤的 skipped 语义必须集中裁决；发布节奏固定。 |

结论：Aether 应做**成本分层**（PR 快层 / 夜间真实层 / 发布重层），把 required check 收敛为一个聚合 `gate`，把四角色**新门禁**退休，把 ADR 强制范围收窄到冻结面。

### 0.3 真实适配器可行性（仓库核查）

| 适配器 | 无交互认证 | 结论 |
|---|---|---|
| Claude Code | `ANTHROPIC_BASE_URL` + `ANTHROPIC_AUTH_TOKEN`/`ANTHROPIC_API_KEY`；隔离 settings | 可行/高置信，首选 |
| Codex | `OPENAI_API_KEY` + 隔离 `CODEX_HOME/config.toml` | 可行，但有 503/慢跑/flake |
| DeepSeek Harness | `DSH_HOME/settings.yaml` + `.credentials.yaml` 引用，或 provider env；`dsh --profile acp`；精确 `0.2.1-rc.2` + Node 22 | 可行/中高，需 pin |
| `aetherd` 密钥 | Windows CI Credential Manager 可用；macOS 用 A3 加密文件 | Windows 夜间先跑；macOS 放 release/canary；**待 I4 复验** |

关键事实：

- **一把 OpenCode Go key 可派生三个端点**，M11-01 直连 CLI 冒烟本地 15/15，但未接 CI。
- 成本/时间来自 2026-11-28 可行性核查，**是估算、非严格线性**：单适配器整套 Electron E2E 约 20–35 分钟、$0.32–0.56/次；三个因共享 setup 约 45–75 分钟、$0.72–1.20/夜；macOS 约 4–5 倍（待 I4 复验）。PR 层"真实 CLI + 本地 fake upstream"约 5–15 分钟、$0.08–0.24，不需要 secret。
- 真实 CLI 输出**不适合 golden transcript**；适合结构断言（终态、sentinel、delta 拼接、300s harness 超时、N=20 次 ≥95%）。Codex 有 503/慢跑，DSH 有冷启动/模型改名。
- 现有 nightly workflow 不存在（`m4-nightly.yml`/`m8-nightly.yml` 已在 G8 删除）；需要新建。
- **GitHub fork PR 不提供 secrets**，真实网络 provider 测试不能作为 fork PR 的 required check；受信分支/manual/夜间可以。

### 0.4 对抗性评审（v0.1 → v0.2）

v0.1 由同模型评审 agent 按 `评审要求.md` §八之二审查，结论 **FAIL**。v0.2 响应：

| 编号 | v0.1 问题 | v0.2 修复 |
|---|---|---|
| P0-1 | I1 在 ADR 批准前就重录冻结哈希/记录完成 | I1 改为 *staged*；冻结清单/记录标"提案，待批准"；批准后单独提交；不声称完成 |
| P0-2 | tier 清单漏 event/permission/adapter-executor/electron/scripts/tests；未知路径可能落 L0 | fail-closed：未知路径 → L2；L0 仅显式白名单；补执行面/测试/发布 glob；修改既有断言 = L2；契约阈值 = L2 |
| P0-3 | "四角色只在 3 份 ADR"为假；与设计/P2/UI-UX 冲突 | 收窄为**未来门禁**退休；既有条款按历史/已满足处理；不追溯改冻结文档；另立版本升版才能追溯删除 |
| P0-4 | stable publish 无真实人工门 | `publish` 改为 `workflow_dispatch` + `inputs.publish=true` + `environment: release`（required reviewers）；tag push 只构建 |
| P0-5 | 同源验证只记风险，L0 可自动合并 | 验证 attestation（session/model/test commit hash）；L0 需不同模型/供应商或人工抽查；同源仅 L1+人合并 |
| P0-6 | 19 个 ignore 属性/空绿无整改 DoD | I2 建 ignore register/owner/expiry；I3 加 ignore-count、zero-test、touched-crate coverage、test-count ratchet；L0 门禁依赖 |
| P1-1 | `verify:m10-00` 521/525 且未接 CI | I7 专门重录 4 项 post-M10 漂移；当前版本头校验；I3 接线 |
| P1-2 | "114 verify / ~35 接线"错误 | 改为 13（ci.yml）/14（全部 workflows） |
| P1-3 | 三适配器成本算术不一致 | 标为估算、非严格线性，来源 2026-11-28 核查 |
| P1-4 | AGENTS 把未实现机制写成当前 MUST | §2.11 标"target state；I2–I5 落地后生效"；当前门禁仍按 §10 |
| P1-5 | local gitignored 文档在路径 tier 之外 | 单列治理级；每次变更需用户批准 + 冻结哈希；CI 缺失是已知边界，I7 处理 |
| P1-6 | 指标无基线/定义 | 试点建基线；定义 infra/人工时间/coverage 分母/成本 |
| P1-7 | 审计/批准工件缺失 | 固定 evidence 路径：spec hash、approval、adversarial review、verifier attestation、merge eligibility |
| P1-8 | 回退不可执行 | 快照 branch protection；禁用 auto-merge；恢复冻结哈希；policy superseded |
| P1-9 | 多个决策无 I-item | 增 I7（merge trust/audit/M10 baseline）/I8（release ops/bus factor） |
| P1-10 | manifest 100% 空洞 | 覆盖 29 锚点 + P0–P2 用户故事；未登记 UI path 失败；orphan test 失败 |
| P1-11 | I1 验收不查四角色清理 | 增 grep：不得新增四角色门禁；既有引用标历史 |
| P1-12 | 现在时完成声明 | 结论/§6 改目标态；I2–I8 未过 DoD 前不称"已落地" |

### 0.5 不同源评审（v0.2 → v0.3）

v0.2 由 **GLM-5.3-Flash**（不同模型/供应商）评审，结论 **conditional**：四角色收口、事实纠错、staged 纪律、release YAML 门为真；但 P0-A（attestation 可伪造）未真正修复，P1-1～P1-7 需修。v0.3 响应：

| 编号 | 问题 | v0.3 修复 |
|---|---|---|
| P0-A | attestation 是 agent 自写 JSON，可伪造；L0 信任链可一步绕过 | **L0 自动合并在 I7 前关闭**；I7 需 GitHub 服务端锚点（PR/commit author + event timestamp）+ 人工抽查；本地 JSON/同源声明不作为 L0 证据 |
| P1-1 | "test commit 早于实现 commit"不可执行且与"凭 diff 写测试"矛盾；squash 后不可查 | 改为 verifier test PR/commit URL + GitHub event timestamp；squash-safe；不信任本地日期 |
| P1-2 | "26 个 `#[ignore]`"是 grep 行数；实际 19 个属性 + 7 处注释提及 | 全部改为 19；I2 ratchet seed=19；7 处注释不计 |
| P1-3 | 冻结哈希先于批准"祝福"未批准文本；`amended_at` 已生效 | JSON amendment 加 `status: pending`/`pending_at`；`amended_at` 保持 2026-11-19；批准后才置；I1 DoD 把批准排在哈希验证之前 |
| P1-4 | tier glob 漏 per-crate manifest、幽灵 `events/**`、L1 默认未定义、治理级越出四层 | `**/Cargo.toml`、`**/package.json`；删 `events/**`；非冻结非白名单产品代码默认 L1；unknown=新顶层/不可分类→L2；治理=L2+用户批准+本地哈希；`scripts/test` 收窄；allowlist=`docs/ops/l0-allowlist.json`（L1） |
| P1-5 | I1 四角色 grep 与"不追溯改冻结文档"自相矛盾 | grep 只覆盖 ADR-044/新增文档/ADR-039/040/043 注记；冻结设计/P2/UI-UX 不追溯、不要求标注 |
| P1-6 | dispatch 可从 main 发布；同名 `SHA256SUMS.txt` 冲突；workflow 级 write 权限过大 | publish 校验 `^v`；只上传合并 `SHA256SUMS.txt`；top permissions=read，publish=write；`environment: release` required reviewers 为发布前置（I8 验证） |
| P1-7 | AGENTS.md 在 `.gitignore`，不可 git revert | 本地文档回退走 pre-edit 快照；I1 提交前建立 `docs/ops/local-docs-backup-2026-11-28/` 或明确不纳入提交 |
| P2-1..5 | ratchet 细节/owner/范围/记录状态 | I3/I7 补 DoD；owner/target；`scripts/test` 收窄；M10 记录标提案态 |

### 0.6 v1.1 单人维护者 stable 发布（2026-12-07）

**触发**：用户要求“单人可正式发布”。当前仓库只有 `Scott-PyMu` 一个 collaborator；v1.0 的“stable 前无第二人 = 阻断项”使 stable 公开发布永久不可达。

**决策**：

- **stable publish 仍必须** `workflow_dispatch` + `inputs.publish=true` + GitHub `environment: release`；tag push 只构建/冒烟，不发布。
- **required reviewer 可为仓库 owner**；允许 `prevent_self_review=false` 的自审确认；必须设置 `can_admins_bypass=false`，否则 admin 可绕过 reviewer，门禁即失效。
- **environment 必须配置** `wait_timer >= 60` 分钟 + deployment branch policy 仅允许 `v*` tag；发布 job 必须以服务端 deployment activity log 作为批准证据。
- **第二人从硬阻断降为推荐控制**；若有第二人，优先恢复双人复核。
- 单人 stable 必须同时满足补偿控制：
  1. `docs/evidence/ADR-044/single-maintainer-stable-release.json` 风险接受（用户具名、日期、范围、补偿控制、残留风险、评审结论）；
  2. `environment: release` self-review 配置已验证（`docs/ops/release-environment.json` GET 快照/演练记录）；
  3. branch protection（`gate` required）+ tag protection（`v*` deletion/non-fast-forward）+ 只允许 `v*` 发布 ref；快照见 `docs/ops/branch-protection.json`、`docs/ops/tag-protection.json`；
  4. 安装包 SHA256；**stable 当前仅 Windows/Linux，macOS 暂不支持（DMG 不发布；`docs/ops/release-support.json`）**；未来启用 macOS 时按 ADR-030/M9-14 签名/公证并更新支持矩阵；
  5. 发布清单 + wait timer + 发布后审计/回退演练；
  6. 2FA、凭据轮换、离线备份/恢复路径。
- **publish job 必须 preflight**：`ref_type == tag`、`^v`、tag 祖先在 `main`、`release-blockers.json blocked=false`、风险接受已签署且评审 verdict ≠ fail；任一失败不发布。
- **agent 禁止**：不得 `workflow_dispatch` release workflow、不得调用 `pending_deployments` 审批、不得 `gh release create`/手工创建 Release；这些动作只能由用户本人执行。
- **不修改技术基线**：命令面/事件/错误码/设置键/迁移/UI-UX/生成物不变。
- **回退**：若单人 stable 发生治理/安全事件，恢复 v1.0 第二人阻断（见 §8）。

**风险与限制**：

- **token 就是门禁**：本仓库的常态是 AI agent 持有用户 git/GitHub 凭据；environment 审批可通过 `pending_deployments` API 脚本化完成，自审只能证明“持有凭据的人点了批准”，不是独立复核。
- 自审不是独立复核；账号被攻破时无法提供第二道人工闸门；
- bus factor 仍为单人；发布人不可用时无法发布；
- 补偿控制只能降低、不能消除风险；真正的独立性需要 agent 拿不到的第二凭据/硬件密钥，本修订不具备；
- 本修订不改变 “不同源对抗性评审” 要求：v1.1 仍需不同模型/供应商评审（见 §10）。

**评审**：v1.1 由 **GLM-5.3-Flash（opencode-go，不同模型/供应商）** 做对抗性评审；评审结论与修复记录见 `docs/evidence/ADR-044/adversarial-review-v1.1.md` 和 §10。

---

## 1. 术语与口径

| 术语 | 定义 |
|---|---|
| **L0** | 内部实现、重构、补测试；不触碰冻结面；可自动合并（满足信任阈值后）。L0 仅显式白名单，未知路径不得落 L0。 |
| **L1** | 契约相邻：模块行为、非冻结内部 API；自动开 PR，人工合并。 |
| **L2** | 冻结面：迁移/schema、事件、线协议、命令面/生成物、权限网关、依赖、发布配置、执行面脚本/测试、契约阈值；AI 只出 ADR 草案 + 分支，人批准 ADR 后合并。 |
| **L3** | 密钥、安全策略、公开发布；全人工，AI 只做清单。 |
| **冻结面清单** | 从《设计文档》派生的机器可读路径/规则清单（glob + diff 类型 + 说明），由 tier 脚本读取；未知路径 fail-closed 到 L2。 |
| **有效层** | 实际合并权限层 = max(路径层, PR 大小层, 验证层)；只升不降。 |
| **manifest** | `ui-feature-manifest`：每条用户可见功能的 ID、用户故事、Given/When/Then、E2E 路径、适配器、层级。 |
| **PR 层** | Mock Electron + 真实 `aetherd` 的 E2E + 单测/集成/契约检查；合并门槛。 |
| **夜间层** | 真实适配器 + 真实 Electron/`aetherd`（或过渡期 wire-level）的 E2E；不阻塞 PR，阻塞发布信心。 |
| **发布层** | beta/stable：真实适配器全量、安装器、干净机、大数据、macOS 签名/公证。 |
| **逃逸回归** | 夜间/发布发现、本应由 PR 层捕获的回归；infra/provider outage 不算。 |
| **修复循环** | 验证拒绝后，实现 agent 修改代码并重新提交；与"同一状态测试重跑"不同。 |
| **零自动重试** | 测试失败后不自动重跑；任何重试是显式动作，必须记录原因。 |
| **验证 attestation** | 验证 agent 产出的不可变记录：session ID、模型/供应商、时间、spec hash、测试 commit hash。 |
| **merge eligibility** | 合并时生成的工件：tier、approval、30 次零 revert、夜间零逃逸、verifier attestation、branch protection 快照版本。 |

---

## 2. 目标与非目标

**目标**

1. 给定任务后，自动完成 spec/实现/单测/集成测试/PR/CI 证据；人工只在 spec 确认、L1/L2 合并、发布、异常升级出手。
2. 用户可见功能在集成软件上可验收，不是"单测绿了就算完成"。
3. 自动合并可信：fail-closed 分层、禁空绿、独立验证 attestation、反向验证、信任棘轮、可回滚、可审计。
4. 真实适配器验证成本可控：PR 层不跑全量真实网络；夜间分层；发布层保留重测试。
5. 治理成本下降：ADR 只强制 L2+；四角色**新**门禁退休；文档语言/结构机器可读。

**非目标**

- 不修改《设计文档》v1.38、需求文档、P2/P1 计划、UI-UX 的技术基线；既有四角色引用不追溯改（追溯删除需版本升版 ADR）。
- 不新增/修改命令、事件类型、错误码、设置键、迁移、生成物。
- 不把 Aether 自身作为编排器（dogfood）现在落地；M11/M12 收口后另立 ADR 评估。
- 不自动签名/公证 macOS；不自动发布 stable。
- 不删除旧测试来提速；不降低覆盖率/DoD。
- 不在试点期设硬成本上限；只记录。
- 不翻译冻结文档；不手改生成物。
- **I1 批准前不把 I1 说成"已落地"；I2–I8 未过 DoD 前不把目标流程说成现状。**

---

## 3. 决策

### D-044-1 目标与验收指标（操作化）

- manifest 中已登记功能 **100%** 有测试且通过；manifest 对用户可见功能的覆盖率 3 个月内 ≥90%，缺口登记 owner + 到期日，最终 100%。
- 基线在 20 任务试点中测量，不预填：
  - 人工时间 = spec 确认 + 合并 + 升级响应（分钟，来自 session/PR 时间戳）；
  - 逃逸回归 = 夜间/发布发现且归因到已合并 PR 的缺陷；
  - revert 率 = 被 revert 的合并数 / 总合并数；
  - 夜间 green = 非 infra 失败 / 总运行；
  - manifest 覆盖率 = 已登记条目 / 用户可见功能清单（29 锚点 + P0–P2 用户故事）；
  - 成本 = provider 账单 + CI 分钟。
- infra 定义：provider 5xx/timeout/auth/网络/runner 故障；必须记录错误码；不算 adapter 回归。
- 目标：逃逸回归 ≤ 基线、revert ≤5%、夜间 green ≥90%（排除 infra）、人工时间 ≤ 基线 50%；成本只记录。
- 试点 20 个任务；人工合并至少到第 50 个；第 20/50 个后复盘。

### D-044-2 任务输入与 spec 契约

- 自由文本任务 → AI 产出 spec + DoD + 风险 tier + 影响面 + 测试计划 + 回滚；**人确认一次**后全自动。
- spec 固定字段：目标、非目标、Given/When/Then、影响面、tier、测试计划、回滚；spec 存入 `docs/evidence/<task_id>/spec.md` 并记录 sha256。
- DoD 必须是可执行验收场景；写不出 → 视为不可自动化，退回人工。
- 任务入口：手动 prompt/文件 + git worktree；无队列；20 个任务后再评估 GitHub Issue。
- 一任务一逻辑变更。
- spec 批准记录：`docs/evidence/<task_id>/approval.json`（用户、时间、spec hash）；PR 评论不作为唯一批准证据。

### D-044-3 自治矩阵、fail-closed 分层与 PR 大小

- L0：内部实现/重构/补测试；自动 commit/PR/绿后自动合并（满足 D-044-5 信任阈值）。
- L1：契约相邻；自动 PR，人合并。
- L2：冻结面；AI 只出 ADR 草案 + 实现分支；人批准 ADR 后合并。
- L3：密钥/安全/公开发布；全人工，AI 只做清单。
- **fail-closed**：未知路径 → L2；L0 仅显式白名单；tier 脚本必须对大小写/符号链接/生成物/lock/本地 gitignored 路径做对抗测试。有效层只升不降。
- 冻结面至少包括（glob 示例，I2 固化并对仓校验）：
  - `migrations/**`、`crates/aether-store/src/**`（schema/迁移/写队列/保留）；
  - `crates/aether-core/src/event.rs`（事件类型/信封；不存在 `events/**` 子目录）；
  - `crates/aether-rpc/**`、`packages/adapter-sdk/src/{framing,protocol}.ts`（线协议/帧）；
  - `crates/aether-app/src/ipc/**`、`packages/protocol/src/{types,client}.ts`、`command-manifest.json`、`error_codes.json`、`scripts/ci/{command-manifest,error-codes,protocol-types,protocol-client}.mjs`；
  - `crates/aether-security/**`、`crates/aether-control/src/permission.rs`、`crates/aether-app/src/adapter_executor.rs`（权限回环）；
  - `**/Cargo.toml`、`Cargo.lock`、`deny.toml`、`pnpm-lock.yaml`、`**/package.json`（依赖/脚本）、`apps/desktop/electron-builder.config.mjs`、`apps/desktop/electron/**`、`.github/workflows/**`；
  - `scripts/ci/**`；`scripts/test/**` 中**被 gate 引用或修改既有断言**的部分（其他测试辅助/新增脚本 = L1，除非削弱门禁）；
  - `docs/M9-01-baseline/**`、`docs/M10-文档冻结清单.json`、`docs/M10-文档冻结记录.md`、`docs/自动化开发流程.md`、`docs/agent-operating-contract.en.md`；
  - **修改既有测试断言/门禁** = L2；新增测试文件在非冻结区 = L1（除非削弱门禁）；
  - 契约阈值（30min idle、1.5s/8s 启动预算、7d+1h、64MB artifact、30 天保留等）= L2，不得以"常量调参"绕过。
- **默认档**：非冻结、非 L0 白名单的产品代码 = L1；新增顶层目录/无法分类/本地 gitignored 治理文档 = L2；治理文档（AGENTS/评审要求/设计/计划/ADR/UI-UX）= L2 + 用户具名批准 + 本地哈希。
- **L0 白名单**：`docs/ops/l0-allowlist.json`（L1）；扩白名单 PR = L1 人合并；修改 tier 脚本 = L2。白名单本身可审阅，不靠 agent 自判。
- PR 大小**只决定能否自动合并，不决定能否开发**：
  - 试点前 50 个任务（人工合并）：无硬上限；软目标 400 行/10 文件；记录分布。
  - L0：>400 行或 >10 文件 → 自动降为 L1，不要求拆 PR。
  - L1：>800 行或 >20 文件 → 拆 stacked PR 或写 size exception。
  - L2：无行数上限，但必须 ADR + 人审。
  - 生成物/lock/fixture 不计入。
- 措辞统一：命中 L2/L3 是**提升风险层级/降低自治**，不是"降级"。

### D-044-4 分层验证

**PR 层（合并门槛）**

- 所有用户可见功能在 Mock Electron + 真实 `aetherd` 上跑。
- `ui-feature-manifest` 必须覆盖 29 个 UI-UX 锚点 + P0–P2 全部用户可见流程；未登记 UI path 失败；orphan test 失败。
- 每条 manifest 功能必须有测试且通过；工具/权限功能加拒绝/错误路径；关键界面用 Playwright `toHaveScreenshot`（路径 `test-results/screenshots`，人工看 diff，不做像素级断言）。
- CI 检查无孤儿条目/孤儿测试；PR 触及 renderer/UI 必须新增/更新条目 + 测试，或显式"无用户可见变化"（CI 校验 diff）。

**夜间层（不阻塞 PR）**

- Claude 每晚全量 UI；Codex/DSH 每晚敏感子集（会话创建/流式、工具调用/权限、取消/中断、provider/model 选择、错误路径）；每周各给 Codex/DSH 一晚全量。
- adapter-touching PR 合并前跑受影响适配器全量或受影响功能集。
- 过渡：真实 Electron + 真实 `aetherd` + 真实适配器 harness 建好前，夜间先用现有 wire-level 真实 adapter 脚本（m2-11/m2-02）；建好后切到 Electron flow。
- 夜间按 UTC+8 0 点 = 16:00 UTC 排 GitHub 定时 workflow；先 Windows-2022；macOS 只 release/canary；一把 OpenCode Go key 覆盖三个 CLI。
- 断言：结构断言（终态、sentinel、delta 拼接、**300s 为 harness/test 超时，不是产品 run 超时**、N=20 次 ≥95%）；不做 golden transcript；provider outage 标 infra；N 次是统计独立运行，不是失败重试。

**适配器 PR 门禁**

- 真实 CLI + 本地 fake upstream（无 secret，5–15 分钟）；真实网络夜间。
- 路径映射：`packages/adapter-{claude-code,codex,dsh}/**` → 对应 adapter；`adapter-sdk`/`adapter-host`/`aether-adapters`/protocol → 全部三个。
- PR 改了哪个 adapter 的哪个功能，就在 PR 层跑对应的真实 CLI + fake upstream 场景；夜间跑全量敏感子集。

**禁空绿 / 独立验证 / 反向验证**

- CI 设 `AETHER_REQUIRE_*_ADAPTER=1`；PR 门禁禁用 `--skip-*`；每个 `#[ignore]` 有 owner/原因/到期日；新增 skip 失败；0 用例失败；覆盖率不降；测试数 ratchet；ignore-count ratchet。
- **I2 必须先盘点 19 个既有 `#[ignore]` 属性**（另有 7 处注释提及，不计入；owner/原因/到期日/替代证据）；I3 加 ignore-count、zero-test、touched-crate coverage delta、test-count ratchet；L0 自动合并依赖这些门禁。
- 实现者只写单测；验证 agent 不同 session/上下文，只凭 spec/DoD/diff 写验收/集成测试，写完前不看实现者测试，有权拒绝。
- **验证 attestation**：`docs/evidence/<task_id>/verifier-attestation.json`，必须引用 GitHub 服务端可查的 PR/commit URL + author + event timestamp；squash-safe；不信任本地日期或自写 JSON 的模型字段。
- **L0 自动合并在 I7 前关闭**；I7 完成后才评估，且要求 GitHub 服务端 attestation 锚点 + 人工抽查（不同源/同源风险均需可验证）。同源验证只允许 L1/L2（人合并）。
- 反向验证：新增验收/集成测试必须在回退实现后失败；L0/L1 用户可见变更强制；内部重构豁免。
- 零自动重试；任何重试显式记录原因；pass-on-retry 记 flake 不计 green；连续两次 flake 进 quarantine（owner + 到期日）。

### D-044-5 CI gate 与合并信任

- 目标（I3 后）：branch protection 只要求一个 `gate` 聚合检查，fan out 三层：
  - `harness`：协议/生成物/lint/typecheck/tier/manifest；
  - `test`：单测 + 集成 + 覆盖率 diff + 反向验证 + ignore/test-count ratchet；
  - `e2e`：Mock E2E + adapter smoke。
- 路径过滤跳重 job，`gate` 始终运行；skipped 只对显式排除路径算成功。
- **I3 前** branch protection 现状未知；I7 必须快照到 `docs/ops/branch-protection.json`，否则不得开自动合并。
- 前 20 个任务串行；之后最多 2 并发 + git worktree + 路径锁；L2 单独跑。
- 前 50 个任务人合并；**I7 完成前，L0 自动合并保持关闭**（即使第 50 个之后也人合并）。I7 后 L0 自动合并需：
  - 最近 30 次合并零 revert；
  - 夜间零逃逸（排除 infra）；
  - GitHub 服务端 verifier attestation（D-044-4）或人工抽查；
  - merge eligibility 工件 `docs/evidence/<task_id>/merge-eligibility.json` 记录计算快照。
  - 一次 revert 回退一级；L0 初始白名单窄，靠零 revert 扩大。
- main 变红自动 revert 或冻结 + incident；审计链 task → spec → PR → checks → merge → revert 通过固定 evidence 路径与 commit hash 可查询。
- merge queue 先不上；>5 PR/天才上。
- 现有 114 个 `verify:*` 分类到 gate/nightly/release/retire；retire 需 owner + 原因；不删旧测试来提速。
- M10 冻结清单 4 项 post-M10 漂移（设计文档/README/P2/UI-UX）由 **I7** 重录；I1 不声称 `verify:m10-00` 全绿。

### D-044-6 发布通道与人工残差

- `main` nightly（Mock 全量 + 真实 adapter 夜间）→ 每周 beta（真实 adapter 全量 + 安装器冒烟）→ stable（macOS 签名/公证、干净机、5.22GiB 大数据）。
- **stable publish 必须是 `workflow_dispatch` + `inputs.publish=true` + GitHub `environment: release`**；单人维护者下 required reviewer 可为仓库 owner，允许自审（`prevent_self_review=false`），并尽量设置 `can_admins_bypass=false`；tag push 只构建/冒烟，不发布。发布人记录在 release checklist。
- 第二人从阻断项降为推荐控制；若具备第二人，优先启用双人复核。单人 stable 必须满足 §0.6 的风险接受 + 补偿控制。
- 重测试永不进 PR；release PR 先合并再打 tag。
- 人工残差：macOS 签名/公证、干净机/无 WebView2、真实硬件边界、大数据 release；AI 生成清单，人签。
- gate 证据报告从机器证据生成，人只写裁定。
- 人工 gate 只放 publish，不放 cron（Cline 教训）。

### D-044-7 治理收口

- ADR 只强制 L2+；L0/L1 用轻量变更记录。
- 冻结面清单从设计文档派生、机器可读；agent 不能自判。
- **四角色范围**：自 ADR-044 起，**未来 ADR/发布不再新增四角色门禁**；既有 `设计文档.md:827`、P2 `:679`、UI-UX `:10` 与 ADR-039/040/043 的引用按"历史/已满足"处理，不追溯修改冻结文档。已排期的 M12/P2 退出条款若仍引用四角色，按既有 ADR-043 签署记录视为已满足；不得要求新的四角色签核。若要追溯删除，另立版本升版 ADR（设计/P2/UI-UX 升版 + 基线重录）。
- ADR-039/040/043 只加"未来门禁不再使用四角色"的注记，不改正文/签署记录。
- L2 ADR：用户具名批准 + **不同模型/供应商的对抗性评审**；同源评审只算 preliminary（记录限制）。
- 发布：用户具名批准 + 不同模型对抗性评审 + 发布清单；单人 stable 额外需 `docs/evidence/ADR-044/single-maintainer-stable-release.json` 风险接受（见 §0.6）。
- 英文：中文唯一事实源；`docs/agent-operating-contract.en.md` 是 agent 短契约；机器可读 manifest 优先；不回译冻结文档。
- Bus factor：接受单人维护者风险；stable 发布不再以“第二人”为硬阻断，改为 **单人 stable 风险接受 + environment self-review + 补偿控制**；第二人推荐，若有第二人优先恢复双人复核。release runbook 做成 repo skill，凭据有恢复路径。
- 本地受控文档（AGENTS/设计文档/评审要求）在 `.gitignore` 中；其变更按治理级处理：用户批准 + 冻结哈希 + 本地复核。CI checkout 缺失是已知边界，I7 决定是否追踪/失败关闭；不得静默当作已校验。
- 本 ADR 为治理 ADR，不映射产品 D 编号/M-ID；实施项用 `ADR-044-I*` 跟踪。后续产品任务仍用 `M<里程碑>-<序号>`。
- AGENTS.md 本次修订由 ADR-044 授权；**后续 AGENTS 变更需新的治理 ADR 或 ADR-044 修订**，不设永久空白授权。

### D-044-8 自动化载体与失败升级

- 外部 harness（OpenCode/Claude Code/Codex CLI + 脚本 + worktree）；现在不 dogfood Aether；M11/M12 收口后经 ADR 再评估。
- 这是仓库工具链，不是产品里程碑；不能借机扩 Aether 功能范围。
- 每任务最多 3 轮 implement→verify；wall-clock/token 上限（数值后定）；立即停止：L2 路径、spec 歧义、缺凭据、连续两次相同失败、验收场景不可测。
- 升级包：spec 摘录、失败场景、diff 摘要、证据、选项、已花成本；人答一次后恢复或终止。
- 任务内失败自动修复；合并后不静默修：
  - infra/provider/flake → 只报告，不修；quarantine。
  - 可复现回归且归因到自动合并的 L0 PR → 先自动 revert 恢复 main，再生成修复任务；修复任务需用户确认一次 spec。
  - 人工合并/归因不明 → 不自动 revert；报告 + 备好 revert 分支 + 修复任务，由用户点。
  - P0 路径失败 → 冻结合并，直到用户裁定。
  - beta/stable 失败 → 阻断 publish，只报告；修复走正常任务。

### D-044-9 试点与实施项

- 20 个任务试点；人工合并；记录基线；第 20/50 个后复盘。
- 试点任务入口手动；20 个后评估 GitHub Issue。
- 实施项 I1–I8 见 §7；I1 是 bootstrap，允许主工作区；I2 起按 worktree。

---

## 4. 契约与文件影响

| 文件 | 变更 | 是否冻结 | 状态 |
|---|---|---|---|
| `docs/adr/ADR-044-development-workflow-automation.md` | 新增本 ADR；v1.1 单人 stable 修订 | 否 | **已接受 v1.1** |
| `docs/自动化开发流程.md` | 新增操作手册；v1.1 同步单人 stable | 否 | **v1.1（随 ADR-044 v1.1 生效）** |
| `docs/evidence/ADR-044/single-maintainer-stable-release.json` | 单人 stable 风险接受 | 否 | **approved 2026-12-07；stable dry-run passed 2026-12-08** |
| `docs/evidence/ADR-044/stable-dry-run-drill.md` | stable dry-run 演练证据（run 48018968734；无 Release） | 否 | **2026-12-08 PASS** |
| `docs/evidence/ADR-044/stable-release-v0.1.1.md` | 正式 stable v0.1.1 发布证据（Release、资产、SHA256SUMS） | 否 | **2026-12-08 PASS** |
| `docs/evidence/ADR-044/rollback-drill.md` | 回退演练证据（一次性 prerelease 撤回；self-review 恢复） | 否 | **2026-12-09 PASS** |
| `docs/ops/release-support.json` | stable 支持矩阵：Windows/Linux ✅，macOS ❌（暂不发布 DMG） | 否 | **v1.0（2026-12-07）** |
| `docs/ops/release-runbook.md`、`docs/ops/release-blockers.json` | 单人 stable / 第二人推荐 / macOS 不支持 | 否 | **v1.3 同步（v0.1.1 发布 + rollback drill）** |
| `docs/agent-operating-contract.en.md` | 新增英文 agent 契约；v1.1 同步单人 stable | 否 | **v1.1（随 ADR-044 v1.1 生效）** |
| `AGENTS.md` | §1/§2/§3/§4/§5/§6/§8/§10 | **本地受控（gitignored）** | 本地已更新 |
| `评审要求.md` | AI 评审边界 + §八之二 | **本地受控（gitignored）** | 本地已更新 |
| `docs/adr/ADR-039/040/043` | 头部治理注记 | 历史记录 | **已批准，随 v1.0 提交** |
| `docs/M10-文档冻结清单.json` | AGENTS/ADR-039/040 哈希 + ADR-044 修正记录 | 是 | **已批准，随 v1.0 提交** |
| `docs/M10-文档冻结记录.md` | 追加"已批准"记录 | 否 | **已批准** |
| `.github/workflows/release-desktop-installers.yml` | stable publish 人工门 | 发布配置（L2） | **已批准** |

**不修改**：《设计文档》v1.39、需求文档 v0.18、实施计划 v1.24、P2 计划 v0.18、UI-UX v0.23、命令面/事件/错误码/设置键/迁移/生成物。既有四角色引用不追溯删除。

---

## 5. 兼容性与迁移

1. **设计基线不变**：本 ADR 不改技术决策、命令面、事件、schema、UI-UX；设计文档 v1.39 继续有效。
2. **四角色边界**：未来门禁退休；既有设计/P2/UI-UX/ADR-039/040/043 引用保留为历史/已满足；追溯删除需另立版本升版 ADR。
3. **M10 冻结清单**：I1 重录 AGENTS/ADR-039/040 哈希（已批准）；4 项 post-M10 漂移由 I7 重录；I1 不声称 `verify:m10-00` 全绿。
4. **本地受控文档**：AGENTS/设计文档/评审要求不在 CI checkout；治理变更需用户批准 + 本地哈希 + 本地复核；CI 缺失是已知边界。
5. **既有 114 个 `verify:*`**：不删除；I3 分类到 gate/nightly/release/retire，retire 需 owner + 原因 + 替代证据。
6. **回退**：见 §8；纯文档/流程 + release workflow 回退；无 DB/命令/生成物回退。

---

## 6. 验收口径

**I1（本 ADR）**

- 用户具名批准 + 不同源评审条件落实记录（L0 自动合并关闭、P1 修复）；最终文本确认。
- 本 ADR、`docs/自动化开发流程.md`、`docs/agent-operating-contract.en.md` 存在。
- AGENTS/评审要求本地修订；ADR-039/040/043 注记存在；release workflow 人工门存在（`environment: release` 的 required reviewers 属 GitHub 外部配置，I8 验证；I1 不声称外部 gate 已闭环）。
- `pnpm verify:m9-01-baseline` 通过（命令面/契约未变）。
- 批准后，`pnpm verify:m10-00` 的 ADR-044 触及哈希通过；**已知 4 项 post-M10 漂移**（设计/README/P2/UI-UX）由 I7 重录，I1 不得声称全绿。
- 无 `packages/protocol` 生成物、迁移、命令/事件/设置键/UI-UX 变更。
- grep 只覆盖 ADR-044/新增文档/ADR-039/040/043 注记：不得新增四角色门禁；冻结设计/P2/UI-UX 不追溯、不要求标注。
- **I1 已批准（2026-11-28）：冻结哈希/ADR 注记随 v1.0 提交；`amended_at` 2026-11-28，amendment `status: approved`。**

**I2–I8**

- 各自的 DoD 写入 `docs/自动化开发流程.md` §11；不预支完成声明。

---

## 7. 实施项与顺序

| 项 | 内容 | 依赖 | DoD |
|---|---|---|---|
| I1 | 治理层（本 ADR + 政策手册 + 英文契约 + AGENTS/评审要求 + ADR 注记 + release workflow gate + 哈希） | 用户批准 + 不同源评审条件落实 | 批准/评审记录；文档存在；m9 通过；m10 触及哈希通过；四角色 grep（仅新文档/注记）；release gate 存在但 environment 外部配置由 I8 验证；已提交 |
| I2 | fail-closed tier + `ui-feature-manifest` schema/初始清单 + **19 个 ignore 属性** register + `docs/ops/l0-allowlist.json` | I1 | 未知路径→L2；`**/Cargo.toml`/`**/package.json`；L1 默认；治理=L2+用户；19 个 ignore 有 owner/原因/到期日；对抗路径测试 |
| I3 | `gate` 聚合器 + 三层 job + 114 verify 分类 + ratchets | I2 | 单 required check；skipped 正确；ignore-count/zero-test/coverage delta/test-count；PR 元数据；baseline `docs/ops/ratchets.json`；**不包含 branch protection 快照（I7）** |
| I4 | 真实适配器 Electron harness + 夜间 workflow | I2/I3 | Claude 全量 UI 夜间；Codex/DSH 敏感子集；N=20；证据归档；0 自动重试；macOS/keychain 复验 |
| I5 | 适配器 PR 冒烟（真实 CLI + fake upstream） | I3/I4 | 路径映射；5–15 分钟；无 secret；失败分类 |
| I6 | 20 任务试点 + 指标基线 + 复盘 | I1–I5 | 20 个任务记录；人工时间/逃逸/revert/成本基线；复盘结论 |
| I7 | M10 冻结基线重录 + merge trust/audit + **server-side attestation** | I1/I3 | 4 项漂移重录；修改 `verify-m10-00.mjs` 版本头校验/接线；branch protection 快照；GitHub 服务端 attestation（PR author/commit/event timestamp）；**L0 自动合开门（I7 前关闭）**；auto-revert/audit query |
| I8 | 发布运营/bus factor | I1/I7 | beta 通道；release runbook skill；**GitHub `environment: release` required reviewers 配置并验证（单人维护者可自审；第二人推荐）**；`single-maintainer-stable-release.json` 风险接受；成本台账；quarantine registry |

Owner：用户批准，AI 实施。Target：I2/I3 在试点前；I4/I5 在夜间前；I7 在自动合并前；I8 在 stable 前。I1 是 bootstrap，允许主工作区；I2 起按 worktree。I1 的冻结哈希/注记已随 v1.0 提交。

---

## 8. 回退

触发条件（任一）：

1. 新流程导致 PR 合并被阻塞超过 2 个工作日，且 `gate`/branch protection 配置无法修复；
2. 自动合并/四角色边界引发治理争议，用户要求回退；
3. `verify:m9-01-baseline`/I7 基线无法通过，且不能在不变更技术基线的前提下修复；
4. 对抗性评审发现 P0 级安全/审计缺陷；
5. 单人 stable 发布发生治理/安全事件（误发布、账号被攻破、未审批发布）。

回退动作：

1. 禁用 auto-merge；停止 nightly 真实适配器 workflow（如已建）；
2. 从 `docs/ops/branch-protection.json` 快照恢复 branch protection；
3. 恢复 `docs/M10-文档冻结清单.json`/ADR-039/040 哈希到 ADR-044 前；revert 已提交的 ADR 注记/哈希 commit；
4. AGENTS.md/评审要求.md 为 gitignored，不能 git revert；从 `docs/ops/local-docs-backup-2026-11-28/`（pre-edit 快照）恢复，或由用户本地回退；I1 提交前必须建立该快照或明确不纳入提交；
5. release workflow 保持 `workflow_dispatch + environment 审批`；**不得恢复 tag-push 自动发布**；单人 stable 事件时恢复 v1.0 第二人阻断（见下条）；
6. 单人 stable 治理/安全事件：立即禁用 `environment: release` 自审、恢复 v1.0 第二人阻断，并冻结 publish 直到用户裁定；
7. 将本 ADR 标"已回退"，政策手册标 superseded；保留历史记录；
8. 不删除测试、不修改迁移/生成物。

---

## 9. 开放问题

1. 精确 wall-clock/token 上限（试点后）。
2. 告警渠道与值班方式。
3. 第二人类评审的身份/付费方式；v1.1 起为**推荐控制**，不再是 stable 硬阻断；若恢复双人门禁需另立 ADR。
4. worktree 布局、branch 命名、spec 模板文件路径。
5. `ui-feature-manifest`/冻结面路径规则的最终位置与 schema 版本。
6. P0 路径清单最终集合。
7. 114 个 `verify:*` 的具体归类/retire 名单。
8. release runbook skill 的格式与位置。
9. 是否在 M11/M12 收口后 dogfood Aether（另立 ADR）。
10. **四角色追溯删除**：已裁定（2026-11-28）不追溯，后续不沿用；如未来要追溯，另立版本升版 ADR。
11. 本地受控文档（AGENTS/设计文档/评审要求）是否纳入 tracked/CI；I7 决定；回退依赖 pre-edit 快照。
12. N=20、300s harness 超时、截图路径等常量的最终值（I4 复验）。
13. L0 自动合并的 server-side attestation 实现与复审（I7；I7 前关闭）。
14. GitHub `environment: release` required reviewers 配置与发布演练（I8）；v1.1 允许 owner 自审，`can_admins_bypass` 以 API/计划支持为准。

> **2026-12-09 状态**：I8/environment/tag drill/stable dry-run/v0.1.1 正式发布/rollback drill 已完成；I6 已按代理口径关闭（20/20 代理样本；provider cost 未测，2026-12-09 用户批准）；**L0 保持关闭（2026-12-09 用户决定；待第二人复核或明确 trust threshold 后再评估）**；其余开放项：第二人复核（推荐）、macOS 签名/公证（未来启用 macOS stable 时）、告警/值班、本地受控文档是否 tracked/CI、dogfood Aether。

---

## 10. 评审与签核

| 角色 | 结论 | 日期 | 备注 |
|---|---|---|---|
| 用户（产品/最终批准） | **批准 v1.0（v0.2 + v0.3 条件）** | 2026-11-28 | L0 自动合并在 I7 前关闭 |
| 同源对抗性 AI 评审（v0.1） | **FAIL**：P0-1～P0-6、P1-1～P1-12 | 2026-11-28 | DeepSeek V4.1 Flash（opencode-go），与作者同源；只算 preliminary |
| 不同源对抗性 AI 评审（v0.2） | **conditional**：P0-A + P1-1～P1-7；L0 自动合并不得随 v0.2 批准 | 2026-11-28 | GLM-5.3-Flash（opencode-go），不同模型/供应商；共享 repo 先验限制 |
| v0.3 条件落实 | L0 自动合并关闭；P1-1～P1-7 修正；tier/记录/回退补齐 | 2026-11-28 | 见 §0.5；L0 需 I7 服务端 attestation 后再审 |
| 用户（产品/最终批准） | **批准 v1.1 并签署单人 stable 风险接受** | 2026-12-07 | tag drill/macOS/stable 演练仍阻断发布；L0 仍关闭 |
| 不同源对抗性 AI 评审（v1.1） | **conditional**：P0-1～P0-3、P1-4～P1-10/P1-13；条件未修复前不得签署 | 2026-12-07 | GLM-5.3-Flash（opencode-go）；见 `docs/evidence/ADR-044/adversarial-review-v1.1.md` |
| 单人 stable 风险接受 | **approved**（`docs/evidence/ADR-044/single-maintainer-stable-release.json`） | 2026-12-07 | 用户签署；tag drill/macOS/stable 演练仍阻断发布 |
| 架构/安全/QA/产品四角色 | **不再作为新门禁** | — | 历史记录保留；既有引用按历史/已满足处理 |

> 本 ADR 按自身 D-044-7 属于治理级（GOV），适用 L2 签核：用户具名批准 + 不同源对抗性 AI 评审。同源评审不满足批准条件。

---

## 11. 结论（目标态）

目标是把当前流程从"20 个 CI job + 人工集成测试 + 四角色文档门禁"转为：

- **一个 `gate` 聚合检查 + 三层验证**（I3）；
- **PR 层 Mock 全量、夜间真实适配器分层、发布层重测试**（I4/I5）；
- **I7 前关闭 L0 自动合并；I7 后需 GitHub 服务端 attestation + 人工抽查 + 信任阈值；L1 人合并、L2 ADR + 人批准、L3 全人工**；
- **四角色未来门禁退休；L2 = 用户具名批准 + 不同源对抗性评审**；
- **stable 发布：workflow_dispatch + publish=true + environment:release；单人维护者可自审 + 风险接受 + 补偿控制，第二人推荐**；
- **ADR 只强制冻结面，其余走轻量变更记录**。

**本 ADR 只做治理收口与授权，不写业务代码；v1.0 已批准；v1.1 单人 stable 修订已由用户批准并签署风险接受；不同源评审 conditional 条件已修复；tag drill、stable dry-run、v0.1.1 正式发布与 rollback drill 已完成（macOS stable 暂不支持）；I1–I5、I7a/I7b、I8a/I8b 已落地；I6 的 20 任务指标已按代理口径关闭（用户 2026-12-09 批准；provider cost 未测）；L0 自动合并保持关闭（2026-12-09 用户决定）；I2–I8 未全部过 DoD 前不得声称目标流程已全部落地。**
