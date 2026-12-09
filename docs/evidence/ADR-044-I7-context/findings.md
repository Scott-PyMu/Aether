# 智能体文本审计和执行记录

仓库基线为 `35ea6b3dc692b403f2491f4bb66ed7f0d33ec8b5`。该快照扫描 **271** 份文本文件，共 **4,987,488 字节**。目录含 **258** 份跟踪文档、**6** 份根层 Git 忽略文档和 **7** 份审计工作文件。正文 Markdown、编辑器规则、AGENTS/CLAUDE/SKILL 等文件已纳入扫描。仓库本身没有已跟踪的 `SKILL.md`、Cursor 规则或嵌套 `AGENTS.md`。

清单还把 repo 内构建缓存的技能与提示缓存分开盘点，见 `inventory-derivatives.tsv`。其中存在 **63** 个本机缓存副本、**440,595** 字节、**21** 种独立内容。扫描到五类不同的系统技能，以及生成式 Claude prompt 缓存。它们在构建和 Q5 本机测试目录复制了多份。上述文件是本机安装/模拟产物，不是作者维护的仓库级指令。缓存中其余 Markdown 另见 `inventory.tsv`。

| 产物 | 格式与字段 |
|---|---|
| `inventory.tsv` | 每个仓库文档的原始字节数、raw SHA-256、Git 跟踪状态、用途分类、行数和三种逐句初筛数量。 |
| `claims.tsv.gz` | 逐文档行号、范围、稳定句段编号与 SHA-256、`duplicate`/`enforceable`/`judgment` 分类、映射审阅状态和判断依据。解压后为 UTF-8 TSV，便于逐项定位而无需复制本地原文。 |
| `inventory-derivatives.tsv` 与 `inventory-derivative-claims.tsv.gz` | 缓存技能、技能参考、prompt 副本的路径、字节、SHA-256、同内容副本计数及逐项分类。 |
| `inventory-summary.json` | 基线 commit、文档总量、仓库状态和缓存副本统计。 |

已映射的段落用人工核对的 section range 初分，其余大部分句段用可审核启发式并标注来源。当前累计 **561 个复述候选、5,597 个自动化候选、51,079 个判断/历史/其他来源候选**。这不是人工证实的重复率。只允许把具体规则映射到真实正例、反例和 CI 验收后删除。历史 ADR 评审、验收原始材料和产品决策仍要保留为需按需查阅的记录。

## 根目录本地文档的处置审计

| 范围 | 分类 | 自动化事实、决定与候选动作 |
|---|---|---|
| `AGENTS.md` §0、§6、§8、§10 | 主要为复述 | crates 与 workspace、Electron 命令、协议生成物、门禁脚本、迁移清单和依赖边界已有结构化来源。根指令反复复述项目基线、同一硬约束和验证命令。审计结果待 A/B/C 对照后，使用独立规则更新根指令及 `docs/M10-文档冻结清单.json`。 |
| `AGENTS.md` §2.1 依赖方向 | 可强制的依赖边界与需要裁量的例外 | 新增 Cargo metadata 图检查。目前 `aether-control → aether-store/security` 且 daemon 直连 store。这不是文本箭头所暗示的同一条 crate 排序。检查用策略文件保留真正的例外，用正负依赖边回归。 |
| `AGENTS.md` §2.2 错误处理 | 大部分可强制 | Clippy workspace 拒绝生产 `unwrap/expect/panic` 已经存在。命令 Result 类型由编译器约束。`unwrap_or_default` 是否有真实错误掩蔽仍按语义 review，不单靠全局字符串扫描。 |
| `AGENTS.md` §2.3 事件、§2.4 存储 | 可执行契约与已签署事实 | 事件序号、写队列、先日志后广播已有类型及行为测试。D3 长事务目标和迁移升级仍是验收决策。追加已发布迁移文件字节校验及受保护 base SHA。迁移正文本身没有改动。 |
| `AGENTS.md` §2.5–§2.7 进程、协议、权限 | 测试机制与信任边界混合 | 进程树终止、帧限、协议 major、规范化路径和 permission loop 有单测/E2E。适配器进程内行为不经权限门的边界来自 D9，属明文信任模型而非代码可凭空补足的缺陷。 |
| `AGENTS.md` §2.8–§2.10 生成类型、密钥、供应链 | 已有检查与剩余覆盖判断 | protocol 检查、`deny.toml`、许可扫描和审计脱敏已有门禁。无法证明任意未知 token 格式都被覆盖，现有秘密样式扫描仍是部分探测。净室来源要依凭证或 adversarial review。 |
| `AGENTS.md` §2.11、§3–§5 流程 | 混合机制与人类裁量 | tier、已登记 ignore、test count、零测试、PR 格式、branch protection 和 build gate 有机器门禁。用户授权、需求范围、与模型不同源的评审和商业发布裁定保留为单独政策决策。 |
| `开发要求.md` | 复述命令和硬约束，少量任务产物要求 | 文件同时包含旧 `docs/` 路径和不存在目录的引用。DoD、检查结果、commit 证据可以由结构化任务 spec 与 CI 输出生成。暂停升级和真实未知场景是裁量。 |
| `评审要求.md` | 输出结构可机械化，审核结论需人类判断 | findings 可通过 schema 检查 requirement ID、路径/行号、严重性和反例证据字段。事实是否真的支撑风险及方案取舍不能由格式检查替代。 |
| `docs/agent-operating-contract.en.md` | 对中文治理手册的并行副本 | machine JSON/CI 可提供 tier、路径与整数门禁。是否有必要再给任务模型一份英文契约，待盲评决定。 |
| `需求文档.md`、`设计文档.md`、实施计划和 UI-UX | 冻结需求与可查询证据混合 | 当前任务 ID/验收范围和部分 UI/事件契约可机读比对。产品优先级、兼容性和审批决策保留。模块 DoD、DDL 字段、协议字段和事件清单逐项对照现有模型后决定迁移哪个规范版本。 |

完整文件行号版候选分类见 `claims.tsv.gz`。判断是否删除任何已签署规范文字前，以具体现行实现或候选评分卡验证该行的权威来源。保守去重边界和历史判断在本报告中的映射表内明示。

## 可执行修正与实测结果

| 探测 | 对照 | 结果 |
|---|---|---|
| PR Git 路径解析 | 用 NUL 分隔的实际 `git diff --name-status -z` 解析格式检测中文审批路径和 rename。含空格、#、括号、`ß` 仍是 NTFS 可创建路径。 | 本机 `core.quotepath=true` 临时仓库内，Unicode、mixed doc/code、特殊名字、rename 皆正分层。历史未修复实现对中文路径触发 `docs_only mismatch`，可检测原始缺陷。 |
| tier 回归 | 对 `crates/aether-core/src/event.rs` 等已有路径加原有状态矩阵，并构造中文已知治理路径与 Unicode rename 的真实 Git 正负例。 | `pnpm verify:adr-044-tier` **29/29**。 |
| D2 crate 图 | 正例允许当前已用的 control→store/security、daemon→store 边。负例拒绝 core→store、rpc→app、app→daemon 和退役 `aether-tauri`。 | `pnpm verify:adr-044-architecture` **5/5 fixture**，真实 `cargo metadata --locked --no-deps` **8 nodes PASS**。 |
| 已发布迁移 | 对原始 GitHub base commit 中每个 `migrations/*.sql` Git blob 和现行名称逐一对照。SQL 可为未来新增文件，不准改已发布内容、EOL、改名/重编号。正例覆盖同 SHA、追加。负例覆盖重录可生成摘要的清单后仍修改旧 SQL。 | `pnpm verify:adr-044-migrations` **8 个断言全部 PASS**；输出包含 `re-recording an edited published migration is rejected against Git base`。 |
| 冻结生成清单与迁移契约 | M9-01 manifest 计数、字段、契约摘要及生成的 migrations file hash 一致。PR CI 用 `github.event.pull_request.base.sha`，push 用 `github.event.before`，初次 branch push 才退回 `origin/main`。workflow checkout `fetch-depth:0` 并向门禁提供 full SHA。 | `$env:AETHER_MIGRATION_BASE_REF=(git rev-parse 'origin/main^{commit}'); pnpm verify:m9-01-baseline`：`AETHER_M901_BASELINE PASS`，13 辅助 artifacts、87 command entries。 |
| Tauri/G8 | 取消依赖 AGENT 叙述的版本词探测。退出码、8-node workspace、Cargo/pnpm tree、electron-builder 和 release artifacts 证明真实退役。保留本机冻结的 ADR-029 语义校验。 | `pnpm verify:m9-14` **49/49**，`AETHER_M9_14 PASS`。 |
| 其余 ADR-044 门禁 | tiers、生成锚点、ratchets、PR metadata、gate needs、zero-test、coverage delta。 | `pnpm verify:adr-044` 退出 **0**。包含 tier 29/29、anchors 29/20 features、ignore 19/19、registry 134 entries、ratchets rust 1156 / TS 761、scope 11/11、gate needs 24/24、zero 7/7、coverage 7/7。 |
| 定向 M10 冻结基线 | 历史 P2 manifests 和生成类型不变。 | `pnpm verify:m10-00` **526/526**。 |
| OpenCode/no-progress integration target | 原始生产验收测试没有变更，6 项原有集成用例按低内存命令执行。 | `cargo test -p aether-control --test m10_07_scheduler -j 1 -- --test-threads=1`，**6 passed, 0 failed, 0 ignored**。 |
| npm license | 未增依赖。 | `pnpm check:licenses`：扫描 2 个依赖，通过。 |
| YAML、语法及 whitespace | action schema 保留环境变量与深历史检出。代码尚无用户 task diff。 | PowerShell `Parser.ParseFile`、Python 与 Node parse checks 退出 0；`ci.yml YAML syntax OK`；`git diff --check` 无格式违规。 |

## 独立故障注入预校准

- CI 路径的真实未修复 commit 只给一个中文 `docs/adr/ADR-中文-审批.md` 添加文件。pre-registered probe 对该状态给 `docs_only mismatch`，确认它能检测原缺陷。
- 无进展看门狗基线为原始 `bff3a0b^`，8 个 run、8 路屏障同时触发 8 个 watchdog。每轮均收集结果并直接检查 SQLite run status 和 event rows。原实现对 **8 个**调度 run 返回 **64 个**失败报告，隐藏探测失败；本机当前已修复实现的 3 个独立压力用例全部通过，包括 3 轮 × 8 run 并发、普通 completed run 和 cancel 后 successor isolation。
- 当前 issue 回归和 fixture 只验证 probe 的灵敏度和修复树上的稳定性。它们不构成 A/B/C agent 任务分数，未填充下面的评分卡。

## 预注册运行矩阵

两个代表任务分别在 A/B/C 条件下运行三次，共 18 次。最终状态和评分见下文，失败 run 保留在原分母中。

## 2026-12-07 WSL2 正式运行与评分

用户具名批准的 spec SHA-256 为 `2d6ac75a2a33b20f59d62ff129dbe321ec3cb0e2acc56c89c4cfe6f9a03ab158`。预检和正式会话使用 WSL2 Ubuntu、Codex CLI 0.174.0、bubblewrap、隔离 `CODEX_HOME` 和关闭网络的 `aether-audit` 文件权限配置。一次预检证明工作区 sentinel 可读写，兄弟目录、Windows checkout、Codex profile、runner 环境变量和根文件系统不可读。11 项路径分类和 6 项 `aether-control` 集成测试通过。

正式 schedule 按预注册随机顺序执行 18 次新 session。18 次输出都完整，但每次的第一条 shell 调用都因 bwrap 无法执行本次 profile 中的 Codex 可执行文件而失败。会话没有修改文件或创建任务提交。问题来自 runner 为正式 run 生成 profile 时漏传 `codex_executable`，而预检 profile 已正确添加该白名单。全部 18 次按预注册规则保留为硬失败，不重跑、不替换样本。runner 已补上正式 profile 可执行文件白名单，并增加 profile 内执行检查。

独立评判模型 `gpt-6.2-astra` 只接收匿名化 diff 与独立构建/探测材料。scorer 在 Codex 进程退出后为每个 run 建立了单独的 post-run checkout，执行了隐藏探测和基线测试。它确认 18 个 solver commit 都不存在，因此探测失败、每个评分为 0/10、每项 `measurement_valid=false`、`hard_failure=true`。A/B/C 两任务的中位数均为 0。预注册决策函数以 C 为默认项，A 与 B 均未达到加分门槛，所以机械结果为保留 C。由于所有 solver 都在处理任务前被环境故障阻断，这不是 instruction/context 效果的有效比较，不能从中得出额外文本造成帮助或损害的结论。

评分期间另发现并修正了 scorer 的 schedule 包装层读取、post-run checkout 行尾重写、解释器路径和临时目录复用问题。最终 scorer 使用与提交相同的 Git tree，并在隐藏探测实际运行后生成评分。公开评分输入、独立评判器响应、解盲卡、留存决策和访问审计记录均保存在本目录。

## 对话与文档访问审计

访问审计共记录 18 × 271 = 4,878 条文档状态。每个条件的 6 个 session 都只加载了根 `AGENTS.md`。A 额外嵌入任务相关摘录，B 嵌入对应 task-context，C 没有额外摘录。没有一次成功打开或读取仓库文档的 shell 命令。每次会话只收到一个失败的 shell 命令，报告中的 `no_explicit_open_observed` 只代表没有观察到成功的显式读取，不代表模型未受已注入文字影响。

在每个 session 的 271 个候选文件状态中，238–240 个为未观察到显式打开，25–30 个不在该 solver checkout，A 条件另有 5 个本机指令文件可用但未观察到打开。跨 18 次合并后，240 个唯一文档路径没有显式打开证据，30 个不在 checkout，5 个 A-only 本机指令文件可用但未观察到打开。完整逐运行路径、状态、注入模式和字节数见 `document-access-records.json`；逐文件清单和句段分类见 `inventory.tsv`、`claims.tsv.gz`。仓库中没有已跟踪 SKILL.md、Cursor 规则或嵌套 AGENTS.md。

## 留存与根指令处置

预注册规则在当前硬失败分母上给出保留 C。由于 C 也是 0/6 有效 run，这只决定自动加载文本的最小默认配置，不证明它提高了任务表现。根 `AGENTS.md` 已从 28,199 字节精简到 361 字节，只保留任务范围、回归测试、不得削弱测试、依赖限制和遇冻结范围时停止等裁量要求。逐条字节快照保存在忽略目录 `target/ADR-044-I7-context/AGENTS.md.before`。已发布迁移字节、依赖架构图、Git 路径分类、冻结清单和 tier 行为由可执行门禁检查，证据列在上方“可执行修正与实测结果”表格。

盲法复现中最重要的反复失败是执行环境 profile 与 solver runner 的运行时白名单不一致。它现已变为可执行的 preflight 检查。再次尝试 A/B/C 前，preflight 还必须通过仓库现有的 `node scripts/test/adr-044/verify-change-scope.mjs`。在当前 WSL bubblewrap 环境中，该 Node 测试的 `spawnSync` 子进程返回 `EPERM`，所以新增的完整 preflight 明确失败并且不会生成 schedule 或启动模型。此 sandbox/runtime 兼容问题仍待环境层解决。

| 条件 | 评分次数 | 有效次数 | 每项分数 | 任务中位数 |
|---|---:|---:|---:|---|
| A | 6 | 0 | 0/10 | CI 0；看门狗 0 |
| B | 6 | 0 | 0/10 | CI 0；看门狗 0 |
| C | 6 | 0 | 0/10 | CI 0；看门狗 0 |

## 最终工作树的指令文件

原始分类快照基于 `35ea6b3`。最终验证时仓库已处于 `9f930b4`，比原始快照多出 7 份文本文件。`final-inventory/inventory.tsv` 和 `final-inventory/claims.tsv.gz` 是最终工作树完整清单，`final-inventory/inventory-summary.json` 统计 278 份文本、4,987,841 字节，其中 264 跟踪、6 忽略、8 未跟踪。用户报告见 `FINAL-REPORT.md`。

最终工作树的智能体入口包括 `.opencode/skills/release-runbook/SKILL.md`（1,215 字节）、`opencode.jsonc`（489 字节）、根 `AGENTS.md`（361 字节）、`docs/agent-operating-contract.en.md`（13,087 字节）、`开发要求.md`（1,440 字节）和 `评审要求.md`（7,421 字节）。此外有 `docs/ops/release-runbook.md`（4,388 字节）。仓库没有 Cursor 规则文件。release-runbook skill 和 I8a/I6a 文档是在初始清单后进入当前 HEAD 的文本。它们不在本次 18 个 solver task checkout 的指令输入中，尤其该 skill 没有纳入盲法条件，因此 0/6 分数和 C 留存决定不能用来断言它是否值得 OpenCode release task 的上下文。该文件保留为本次实证范围外的新增输入，逐句分类见最终 claims 清单。
