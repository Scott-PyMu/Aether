# ADR-042：正式版数据升级路径（staging 重建、原子切换与可恢复回退）

| 项 | 内容 |
|---|---|
| 编号 | ADR-042（v0.7） |
| 版本 | **v0.7（2026-12-03 应用 v0.6 终评的 4 个 Major；2026-12-05 用户人工签署；替代 v0.1–v0.6）** |
| 状态 | **已批准（2026-12-05 用户人工签署；证据 `docs/evidence/ADR-042/approval.json`）；批准包已并入：ADR-020 v1.2 / ADR-023 v0.5 / ADR-039 v1.2 / ADR-029 v0.5 / 设计 v1.39 / UI-UX v0.23 / P2 v0.18 / AGENTS** |
| 决策类型 | 数据兼容、升级路径、备份恢复边界（发布门禁相关） |
| 修订关系 | 修订 **ADR-039 D-039-5/D-039-6/D-039-8**、**ADR-020 §2.2/§3.1（升版 v1.2：废止“备份产物不做跨版本自动迁移”）**、**ADR-029 D-029-9 与 §3.5**（数据兼容/启动超时例外）；**ADR-040** 加注首启检查；**ADR-034** 导入 audit 口径澄清；**ADR-023** 新增 `system.upgrade` 审计动作；涉及设计 **D2/D3/D4/D13**、UI-UX 下一版本、P2 v0.18、AGENTS 基线；**不改变 IPC 命令 87 / 事件类型 / 设置键 11 / 业务码 35 / 迁移 0001–0015**；新增内部运行期工件与 CLI 维护开关（见 §9 契约表） |
| 关联 | `docs/M11-01-证据.md` §5；`crates/aether-store/src/{preflight.rs,layout.rs,store.rs,write_queue.rs,generation_backup.rs,import.rs,archive.rs}`；`crates/aether-daemon/src/{bootstrap.rs,lib.rs,serve.rs,lock.rs}`；`crates/aether-app/src/{boot.rs,backup_control.rs,import_control.rs}`；`apps/desktop/electron/{startup.ts,daemonClient.ts}`；ADR-020/021/023/029/034/039/040/043/044 |
| 实施任务 | **已批准：M13-01（S 管线/状态/journal/崩溃注入 + providers/keys）、M13-02（恢复/导入边界 + rollback 工具）、M13-03（验收/证据/发布清单）；P2 v0.18 登记** |
| 回退 | 见 §7；`aetherd --rollback-generation` + `rollback-marker` + 旧安装包；不自动降级；无破坏性 reset |

> **治理注记（2026-12-05，ADR-044）**：v0.5 终评为 `approve with changes`（治理）与 `reject`（代码，3 个 Blocker）；v0.6 按 v5-B1–B3、v5-M1–M4、M1–M5 修订；v0.6 终评为**无 Blocker、`approve with changes`**（4 个 Major）；v0.7 逐条应用这 4 个 Major。**2026-12-05 用户人工签署批准 v0.7；证据 `docs/evidence/ADR-042/approval.json`。** 两轮终评为独立上下文评审；不同模型/供应商评审未执行，批准记录已注明该限制。批准包（ADR-020 v1.2/ADR-023 v0.5/ADR-039 v1.2/ADR-029 v0.5/设计 v1.39/UI-UX v0.23/P2 v0.18/AGENTS）已并入。

---

## 0. 背景与问题

M11-01 新增迁移 `0015` 后，既有开发库（schema v14）无法启动：

- `preflight_generation` 要求主库与 8 个分片的 `schema_version` **严格等于**程序版本；
- 不相等即 `db_open_failed` 致命退出，**迁移没有机会执行**；
- `startup_migrate` 是 A4 数据目录搬迁的保留命令，**不是 schema 升级入口**；
- 文档口径为「开发阶段不支持旧库迁移，重建数据目录或恢复整套备份」。

预发布阶段可以接受重建，但**正式版不能要求用户每次升级都清空数据**。本 ADR 定义升级路径、恢复/导入边界、失败回退与验收，不写业务代码。

v0.7 按 v0.6 终评修正的关键口径：

1. **attempt 在 copy 前持久化**：upgrade journal 增加 `preparing/copying/migrating/verifying` 阶段；attempt 不再依赖 `staged` 后写。gate 只在 `current < program` 且需要新尝试时生效；restore/upgrade 成功后旧 journal 不再误 gate。
2. **restore journal v2**：使用独立 `restore-journal.v2.json`，旧版本不认识/不会处理；新版本写 v2、读 v1 legacy；跨版本 restore 不再被旧版本删除/覆盖。
3. **rollback marker 在 CURRENT 前写**：`pending → committed`；启动序列在 S 之前检查 marker；Electron 有 rollback 页面；`--release-rollback` 取锁清除。
4. **rollback 目标兜底**：`generations/<old>` 仅在 upgrade journal 记录的 `old_generation` 匹配时允许，覆盖旧 generation rename 失败的场景。
5. **Incomplete 清理无歧义**：active journal 引用一律跳过；只有 terminal journal `abandoned=true` 且非 CURRENT 才清理；未知半成品 fail-closed。
6. **热 WAL 先于检测**：布局校验后先做 9 库只读可打开性/临时 WAL 恢复，再 detect；避免检测阶段被热 WAL 挡住。
7. **import journal 保留到 post-preflight**：commit 后再次 preflight；失败按 journal 回退 CURRENT 到 `.pre-import-*`。
8. **空间按 live（db+wal）**：`target = generation_live_bytes`，避免大 WAL 低估。
9. **final generation 校验 API**：`verify_generation_dir(path, policy)` 同时服务 switching 恢复、rollback、restore/import final 校验。
10. **错误/CLI/UI/审计落点**：`migration_failed`/exit 23 + details；`--stdio --retry-upgrade`/`--rollback-generation`/`--release-rollback`；UI 状态表；`system.upgrade` 动作。

## 1. 事实与边界

| # | 事实 | 影响 |
|---|---|---|
| 1 | 启动预检在迁移之前执行，主库与 8 分片都要求 schema 严格相等；不相等即 `db_open_failed` | 升级必须在预检之前完成；preflight 保持严格相等 |
| 2 | `Store::open` 在 `quick_check` 失败时进入 `SafeMode` 并跳过迁移；`open_deferred_check` 直接迁移并传播打开错误 | S 不得把 `SafeMode` 当成功；必须用 deferred/显式检查模式 |
| 3 | v14 是第一个「generation 布局 + 8 分片 + `sessions.shard_id`」的 schema；v13 及更早是分片前/扁平单库 | 支持基线从 v14 起才具备可迁移布局；v13 及更早不可升级 |
| 4 | `0014` 只加列 + 索引，不 `UPDATE` 回填 `shard_id`；生产代码没有 reshard/backfill | v13→v14 不是 0001–0015 能完成的普通迁移；v13 及更早非目标 |
| 5 | 迁移不更新 `shards.json` 的 `schema_version`；`build_layout` 只校验哈希/分片/路径，不校验 `schema_version`/`app_version` | 不能把 `== program` 做成全局 `build_layout` 校验；需显式 `SchemaPolicy` |
| 6 | `staging_generation_dir` 当前只对 `restore` 特判，其他 kind 一律映射为 `staging/import-<gen>/generation`；`commit_staged_generation` 先 rename 到 `generations/`，再失效 sidecar、校验 hash、写 `CURRENT`、改名旧 generation | 必须新增 `upgrade` kind；rename 后、`CURRENT` 前崩溃会留下无 journal 的 `Incomplete` generation |
| 7 | 恢复当前是「命令只 staging + journal；下次启动 commit」；`verify_staged_generation` 只做 quick_check + `shards.json` 存在性；`validate_backup_set` 只拒绝高于程序的 schema | 低版本备份可能恢复成功但启动失败；必须收紧到实际 9 库校验，并处理迁移后清单/hash |
| 8 | `session_export`/`archive_export` 只含 sessions/messages/events（archive 另含 runs 摘要）；`audit_export` 单独存在，但不是 `archive_import` 的输入源；不含 providers/settings/workspaces/presets/permissions/attachments/artifacts/schedules/subagent results/workspace memory/native session | 导出不是备份；不能作为升级或 reset 的恢复承诺 |
| 9 | `providers`/`provider_models` 的权威在主库；8 分片也执行完整迁移链，0015 会在主库 + 各分片插入固定内置行；`api_key_ref` 只存 `keychain://aether/provider/<id>`，密钥本体在 OS Keychain | S 复制主库、不动 Keychain 可保留既有 provider/model/ref/key；验收需允许迁移新增内置行 |
| 10 | 多 Agent 现有能力：`sessions.workspace_id` 可多会话共享工作区；`sessions.parent_session_id` + ADR-032 子 Agent 共享父工作区；尚无 workspace registry/lease/task board | 当前布局适合共享工作空间；协调层另立 ADR，本 ADR 不预留表 |
| 11 | 仓库尚未定义「首个正式版」的版本号/schema 值 | ADR 冻结 `MIN_SUPPORTED_SCHEMA` 规则与落点；具体值在首发时写入代码常量与发布证据 |
| 12 | Electron 当前 `INITIALIZE_HARD_TIMEOUT_MS = 10_000`，超时后杀 daemon；没有读取维护状态/rollback marker 的逻辑 | S/restore/import 都在 `initialize` 前，可能超过 10s；必须显式修订 ADR-029 §3.5 的例外 |
| 13 | `cleanup_old_generations` 完全忽略 `now_ms`，按目录名排序（先 kind 后时间），只清理 `Pre`/`Failed`，不清理 `Incomplete`/改名失败留下的普通 `gen-*` | ADR 的「7 天/最近一个」与代码不符；可能删错恢复点或泄漏 |
| 14 | `preflight` 只比较各库 `MAX(version)`，不要求 `1..program` 连续；也不检查 9 库是否同版本 | S 的检测/校验必须补连续性与混合状态 fail-closed |
| 15 | Windows `sync_directory` 为空实现；`CURRENT`/目录 rename 的断电持久化没有保证 | 本 ADR 只承诺进程崩溃恢复；断电/掉盘 best-effort |
| 16 | `restore-journal.json` v1 是 `deny_unknown_fields`，没有 `backup_schema`/`created_by_app_version`；旧版本会解析/处理 v1 | 跨版本 restore 必须用新文件名/版本信封；旧版本只认 v1、忽略 v2 |
| 17 | `GenerationJournal` 有 `deny_unknown_fields` 且无 `attempt`/`updated_at`；upgrade journal 不能直接复用 | 定义独立 `UpgradeJournal` 类型；`commit_staged_generation` 用临时映射 |
| 18 | `journal_generation_refs`/`cleanup_unreferenced_staging` 只认 restore/import journal | 清理必须识别 `upgrade-journal`；恢复必须先于清理 |
| 19 | 只读连接读取热 WAL 可能失败；`VACUUM INTO` 也使用只读连接 | 热 WAL 检查/恢复必须在 `detect_upgrade_state` 之前；否则检测先失败，S 没有机会 |
| 20 | `import.rs` 在 `commit_staged_generation` 成功后立即删除 import journal | 若 commit 后 preflight 失败，没有 journal 回退；必须保留到 post-preflight 成功 |
| 21 | `generation_live_bytes` 是 `db+wal`；空间公式若只算 `.db` 会低估大 WAL | `target` 必须用 live（db+wal） |
| 22 | `commit_staged_generation` 旧 generation rename 失败只告警，保留 `generations/<old>` | rollback 必须接受 journal 记录的 `generations/<old>`，否则最需要回退时无目标 |

## 2. 目标与非目标

**目标**

1. 从 `MIN_SUPPORTED_SCHEMA` 以上的任意旧 schema 升到当前程序版本，不丢数据、不要求用户手工搬目录。
2. 进程崩溃/daemon 被杀可恢复：`preparing` 到 `switched` 的每个 phase 都有 journal/attempt；切换前旧 generation 原样；切换后 `CURRENT` 指向完整新 generation；不产生不可清理的 `Incomplete`。
3. 有界磁盘预算与可见进度；不设墙钟升级超时，`switching` 前允许用户取消。
4. 失败可诊断、可重试；3 次后停止自动升级；失败后可回退到旧 generation（旧安装包），不自动降级。
5. **既有 providers / provider_models / `api_key_ref` / Keychain 条目在正常升级中不丢**；迁移允许新增内置行。
6. 旧整套备份（`floor..program`）可作为灾难恢复路径，走与升级相同的 staging 迁移/校验/提交；跨版本 restore journal 不被旧版本破坏。
7. 升级路径对未来 schema 迁移通用（包括后续多 Agent workspace 表），不需要为新表另造升级机制。

**非目标**

- 运行时降级（新程序直接打开旧 schema）。
- v13 及更早（分片前/扁平单库）的搬迁。
- **破坏性 reset**；不提供「导出后重置」的恢复承诺。
- 切换到 Codex/DSH 的 per-session JSONL 布局，或 ekko/Proma 的单库/文件布局。
- 把 export→import 当备份替代或 reset 恢复路径。
- 多 Agent 共享工作空间的 registry/lease/task board；另立 ADR。
- full-state export / provider 目录导出；另立 ADR。
- **断电/掉盘的硬恢复保证**；只承诺进程崩溃恢复。
- 改变 IPC 命令 87 / 事件类型 / 设置键 11 / 业务码 35 / 迁移 0001–0015。

## 3. 候选方案与选型

### 方案 A：原地增量迁移

放宽预检为 `<= program`，在主库与 8 分片就地迁移。

**优点**：磁盘最小。**缺点**：9 库部分迁移只能靠重试收敛；迁移 bug 直接污染原库；无旧 generation 隔离。**不采用。**

### 方案 B：导出 / 导入

升级前 `archive_export`，升级后 `archive_import`。

**优点**：复用既有命令。**缺点**：导出只覆盖会话/消息/事件/runs 摘要，providers/settings/workspaces/attachments/artifacts/audit 丢失；不能作为正式版升级路径。**不采用。**

### 方案 C：新 generation 复制 + 迁移 + 原子切换

在 staging 构建新 generation，迁移副本，校验后写 `CURRENT`。

**优点**：崩溃安全、旧库隔离、与现有 generation/备份/启动检查一致。**缺点**：需要约 1x 额外磁盘与复制时间。C 是 S 的基础。

### 方案 D：维持现状（重建 / 重置）

开发阶段可用；正式版不可接受。**不采用。**

### 方案 S：staging 重建管线（采用）

S = C + journal/恢复/回退：

- 升级只走「创建 journal/attempt → 构建 staging → 迁移 9 库 → 校验 → 原子切 `CURRENT`」；
- 复用 `open_deferred_check` 的幂等迁移器、`commit_staged_generation` 的原子切换、备份的 `VACUUM INTO` 一致快照；
- **不放宽 `preflight`**；新程序只打开切换后的新 generation；
- 增加 `upgrade-journal.json` + `attempt`，覆盖 `preparing` 到 `done` 的每个窗口；
- 恢复/导入保持各自路径：旧整套备份按 §5.7 走 S 的 migration/verify/commit；导入按 §5.8 在 S 之后构建 staging；
- 增加 `--rollback-generation` + `rollback-marker`，让旧 generation 在操作层面可回退且不被新 daemon 再次自动升级。

### 3.4 为什么不切换到 Codex/DSH/ekko/Proma 的布局

- **Codex**：每会话 `CODEX_HOME` + JSONL rollout + 多个独立 SQLite；会话隔离好，但没有跨会话共享核心。Aether 的 per-session `CODEX_HOME` 是适配器为 provider 隔离而加，不能替代主库的共享状态。
- **DSH**：每会话 `session.v4.jsonl.zstd` + 投影缓存；无 DB，适合单会话 CLI，不适合多会话搜索/审计/任务板。
- **ekko-studio / Proma**：单库/文件布局，升级简单，但 schema 版本/密钥保护更弱（ekko 主库无全局版本；Proma 密钥是 safeStorage 密文落在 `channels.json`，不可用时明文 fallback）。
- **Aether**：共享关系主库 + 每会话事件分片 + per-session runtime 隔离。多 Agent 共享工作空间需要的正是共享主库；切换布局会把问题从「9 库升级」换成「缺少共享协调层」。

结论：**布局不换；升级问题用 S 解决。** 如果未来要质疑 8 分片是否过度设计，另立 ADR。

## 4. 决策：S 管线

### 4.1 启动顺序

daemon 启动序列固定为：

1. 取数据目录 OS 独占锁；A4 同步盘检查。
2. **布局分类与校验（SchemaPolicy::Any）**：
   - `FreshInstall`：无 `CURRENT`/`generations/`/旧扁平 `aether.db`，且无 marker/journal/`upgrade-recovery`；交给原 `preflight_generation`/`initialize` 路径，跳过后续步骤。若 FreshInstall 但存在 marker/journal/recovery，fail-closed，保留现场。
   - `UnsupportedFlat`/`Incomplete`：fail-closed，保留 journal/staging。
   - 已有布局：校验 `CURRENT` 合法、`generations/<gen>` 存在、`shards.json` 8 分片/精确路径/哈希、路径不越界/canonicalize；失败按 ADR-039 D-039-6 fail-closed。`shards.json.schema_version` 仅作 hint，不作权威。
3. **rollback marker 检测（仅文件级）**：检查 `rollback-marker.json`，只记录 marker/target，**不打开 DB、不校验目标**。存在 marker 时设置维护模式并准备跳过 journal 恢复/restore/detect/S/attempt gate；损坏/目标字段缺失 fail-closed。
4. **热 WAL/只读检查**：
   - 若有 marker pending，对 marker 记录的**目标旧 generation**做只读打开/临时 WAL 恢复；若 marker committed，可只做文件校验；若无 marker，对 current 9 库做同样检查。
   - 无 marker 时，使用 9 库实际 `schema_migrations` 最大版本判断 `current > program`（不是 `shards.json`）；若 current `> program`，拒绝启动并保留全部 journal/staging，不恢复/清理/restore。
   - 热 WAL 需要恢复时用临时读写连接完成 WAL 恢复（不改变业务数据）并关闭，或拒绝并提示。
5. **marker pending 完成/校验**：在热 WAL 之后，用 `verify_generation_dir` 校验 marker 目标；通过则完成 pending→committed（若尚未写 `CURRENT`，按 marker 的 `target_path/target_kind` 完成）；失败 fail-closed、保留现场。marker 存在时在此停止后续启动流程：显示 rollback 页面并退出/等待，`--release-rollback` 后才重新走正常启动。
6. **retry reset（仅无 marker）**：若 `--stdio --retry-upgrade`，在 journal 恢复前重置 upgrade journal/status attempts、`failed`/`abandoned` 状态；不删除 `switching` journal（仍需恢复）。
7. **upgrade journal 恢复（仅无 marker）**：处理 `upgrade-journal.json`（§4.6）；必须早于清理、restore、检测/S。
8. **待处理 restore（仅无 marker）**：处理 `restore-journal.v2.json`（或 legacy v1，§5.7），必须早于检测/S；先检查 `min_reader_app_version`，不满足则保留 journal/staging、fail-closed。
9. **只读检测（仅无 marker）** `detect_upgrade_state`（§4.2）：对 restore/恢复后的 current 重新检测；不初始化、不恢复、不调用 `preflight_generation`。
10. **attempt gate（仅无 marker）**：在 detect 之后、S 之前，只对 `SchemaOlder` 且 `>= floor` 且 `attempt >=3` 且无 `--retry-upgrade` 的 current：`migration_failed`/exit 23。`Ready`/`SchemaNewer`/`Mixed` 不 gate；`Ready` 时忽略/清理旧 upgrade journal。
11. **S 升级 current**：若 `floor <= current_schema < program`，执行 §4.3–§4.6；若 `< floor`，拒绝并提示导出/重建；若 `> program`，已在第 4 步拒绝。
12. **preflight**：严格相等；新 generation 必须满足 program。
13. **待处理 import**：在 S 之后、服务启动之前，基于已升级的 current 构建 staging（§5.8）；commit 后再次 preflight。
14. 启动服务。

`commit_staged_generation` 必须校验 `journal.old_generation == CURRENT.generation`；若 restore/S 已改变 CURRENT，拒绝或显式重绑，不允许按过期 journal 改名旧目录。

### 4.2 SchemaPolicy 与只读检测

**SchemaPolicy**（`build_layout`/`read_existing` 显式参数，禁止全局 `== program`）：

- `Any`：只校验结构/哈希/路径，不约束 schema/app_version；用于检测、rollback、旧备份 staging 迁移前、旧 generation 最终校验。
- `AllowSupported`：要求 `floor <= schema <= program`；用于已确认支持的旧 generation/备份。
- `RequireProgram`：要求 `schema == program`；用于 S 提交后、正常 current preflight、最终新 generation 校验。
- `app_version` 只校验非空/格式；旧 generation 允许旧版本；app_version 不一致由 ADR-040 首启全量检查处理。

新增内部 `detect_upgrade_state`：

- 只做布局读取，不调用 `open_or_initialize`/`preflight_generation`；不初始化、不恢复 journal、不写文件。
- 每库以只读连接读取 `schema_migrations` 的版本集合与 checksum；**要求版本连续 1..max**；9 库 max 必须一致。
- 返回：`FreshInstall`、`UnsupportedFlat`、`Incomplete`、`SchemaNewer`、`SchemaOlder`（`>= floor` 才允许 S）、`Mixed`（9 库不一致/链不连续，fail-closed）、`Ready`；热 WAL 在 §4.1 第 4 步已处理，检测不再承担恢复。
- 检测前完成 `CURRENT`/`shards.json`/路径校验；不把 schema 0 当 `< floor`；新装走 `FreshInstall`。
- 检测/rollback/恢复使用 `Any`，不因旧 schema 清单被 `RequireProgram` 提前拒绝。

新增 `verify_generation_dir(path, policy)`：

- 对任意 generation 目录（staging、final、`.pre-*` 候选）检查 9 库 schema/连续、quick_check、foreign_key_check、启动不变量、`shards.json` 版本/哈希。
- 用于 `switching` 恢复、rollback 旧 generation（`Any`）、restore/import final 校验；不得依赖 `CURRENT`/staging 路径。

### 4.3 staging 构建

- `<data_dir>/staging/upgrade-<new_generation>/generation`；`staging_generation_dir` 新增 `upgrade` kind，不得借用 `import`。
- 主库 + 8 分片只用 **SQLite 一致快照**：`VACUUM INTO` 或 backup API；不允许裸拷 `.db` 或未定义顺序的 `-wal/-shm`。
- 复制前关闭所有 source/staging 连接；复制后关闭目标连接，确保 Windows 目录 `rename` 不被句柄阻塞。
- 热 WAL 已在 §4.1 第 4 步恢复；staging 复制不得跳过 WAL 已提交内容。
- staging 与 `generations/` 同卷；任何构建失败删除/quarantine staging，旧 generation 不变。

### 4.4 迁移

- 使用 `open_deferred_check` 或等价路径执行缺失迁移；每库每版本单事务、幂等。
- **禁止把 `Store::open` 的 `SafeMode` 当成功**；任何库 SafeMode/quick_check 失败立即失败并删除/quarantine staging。
- 迁移后 9 库 schema 必须都等于 program；版本集合连续 1..program；checksum 一致。
- 任一库失败：删除/quarantine staging，旧 generation 不变；不写 `CURRENT`。

### 4.5 校验

1. `shards.json` 重写：`schema_version = program`、`app_version = 当前 daemon 版本`、`shard_count=8`、路径精确；保留/设置 `created_at`；重算哈希。
2. 9 库 `quick_check`；9 库 `foreign_key_check`。
3. 启动不变量：主库 `events=0`；`sessions.shard_id` 与稳定哈希一致；`deletion_pending ∈ {0,1}`。
4. 9 库 schema 严格等于 program；版本连续；checksum 一致。
5. `CURRENT.shards_sha256` 与新 `shards.json` 哈希一致；`shards.json.schema_version == program`；`app_version` 非空。正常启动/preflight 使用 `RequireProgram`；检测/回滚/旧备份使用 `Any`。
6. **restore staging 迁移后**：重写 `shards.json` 并更新/清空 `restore-journal.v2.shards_sha256`；否则 commit 会因旧 hash 拒绝。
7. **final generation**：`switching` 恢复、rollback、import/restore commit 后统一用 `verify_generation_dir` 校验，不能只信 staging/manifest。

### 4.6 upgrade journal 与切换

新增独立 `<data_dir>/upgrade-journal.json`（v1，原子写），**不复用** `GenerationJournal` 的 `deny_unknown_fields` 结构：

`v, kind="upgrade", new_generation, old_generation, shards_sha256, phase, attempt, abandoned, abandoned_at, from_schema, to_schema, requested_at, updated_at`。

phase：`preparing | copying | migrating | verifying | staged | switching | switched | done | failed`。`abandoned` 默认 `false`；`failed && attempt>=3` 且 gate 退出时置 `true`（或支持显式放弃）；`--retry-upgrade` 清零。

流程：

1. **attempt 开始即写 journal**：`phase=preparing`，`attempt += 1` 并持久化；staging 可以尚不存在。
2. copy/migrate/verify 期间更新 `copying/migrating/verifying`；完成后写 `phase=staged`。
3. 写 `phase=switching`（先于 rename）。
4. 复用 `commit_staged_generation`（内部用临时 `GenerationJournal` 映射）：staging `rename` 到 `generations/<new>`；失效新 sidecar；校验 hash；写 `CURRENT`；旧 generation 改名 `.pre-upgrade-<ts>-<old>`。
5. 写 `phase=switched`；清理后写 `done`/删除 journal。

启动恢复（§4.1 第 6 步，先于清理/restore/检测）：

- `preparing`/`copying`/`migrating`/`verifying`：staging 可能不完整；quarantine/删除 staging，journal `failed`，attempt 保留；不删除旧 generation。
- `staged` + staging 存在：用 `verify_generation_dir` 校验；通过则进入 switching/commit；失败则 quarantine、journal `failed`，旧 generation 保留。
- `staged` + staging 不存在：journal `failed`，attempt 保留；清理。
- `switching` + staging 存在 + `generations/<new>` 不存在 + `CURRENT` 旧：校验 staging；通过则重试 rename/commit；失败则 quarantine staging、journal `failed`，旧保留。
- `switching` + `generations/<new>` 存在 + `CURRENT` 旧：用 `verify_generation_dir` 校验新 generation；通过则补写 `CURRENT`；失败则删除新 generation，旧保留。
- `switching` + `CURRENT` 已指向新：按 `switched` 处理，完成旧 generation 改名/清理。
- `switched` + `CURRENT` 新：完成旧 generation 改名/清理，journal `done`/删除。
- `done` + `CURRENT` 新：删除 journal；`done` + `CURRENT` 旧：删除未引用新 generation，保留旧。
- `failed`：`attempt <3` 且 `abandoned=false` 时**只清理失败 staging**，不得清理任何 `Incomplete`/未引用 generation；下次重试。`attempt >=3` 由 gate 退出并置 `abandoned=true`；只有 `abandoned=true` 的 Incomplete 才可清理。
- 任何其他不一致：保留 `CURRENT`、journal/目录供诊断，fail-closed，不猜测。
- restore/import/upgrade journal 同时存在：拒绝自动处理，保留现场，fail-closed 并提示支持。
- **attempt 保留**：恢复分支不得删除 journal 的 `attempt` 字段；只有成功 `done` 或 `--retry-upgrade` 清零。

**断电**：journal/目录持久化只做 best-effort；硬保证是进程崩溃/daemon 被杀。

### 4.7 状态与进度

- daemon 在数据目录写 `upgrade-status.json`（v1，原子写）；**daemon 是唯一写者，Electron 只读**。
- `operation`：`upgrade | restore | import | rollback`；字段至少：`v`、`operation`、`from_schema`、`to_schema`、`phase`、`db_index`、`total_dbs`、`attempts`、`last_error`（脱敏）、`started_at`、`updated_at`、`old_generation`、`new_generation`。
- phase：`detected | copying | migrating | verifying | staged | switching | switched | done | failed`；`detected` 映射 journal `preparing`，`staged`/`switched` 仅中间态；用户退出不保证写 `cancelled`，下次按 stale/staging 清理。
- 心跳常量：`STATUS_HEARTBEAT_MS=30_000`；`STATUS_STALE_MS=300_000`（5min，且 `max(5min, 3×heartbeat)`）；`STATUS_GRACE_MS=10_000`。copying/migrating/verifying 期间至少每 30–60s 更新 `updated_at`，并按 DB 更新 `db_index`。
- 终态 `done`/`failed` 保留供 Electron 显示；下一次成功启动或 `--retry-upgrade` 时清理；`done` 超过 24h 不作为当前状态。
- 损坏/不可读：Electron 视为无状态；若进程仍存活且无维护迹象，回退普通启动；若存在维护迹象，给 10s grace，不立即杀。
- 不进备份/导出；诊断包可包含 `upgrade-status`/`upgrade-journal`/`restore-journal.v2`/`rollback-marker`/`upgrade-recovery` 的脱敏副本（绝对路径替换为 `<data_dir>`，不含密钥）。
- 重试：Electron 以 `--stdio --retry-upgrade` 重启 daemon；daemon 在 journal 恢复前重置 journal/status attempts。
- 状态/journal phase 映射：status `detected` ↔ journal `preparing`；status `copying/migrating/verifying` ↔ journal 同 phase；status `switching` ↔ journal `switching`；status `done/failed` ↔ journal `done/failed`；status 只用于 UI/诊断，恢复以 journal 为准。

### 4.8 Electron 启动等待与超时例外

- 当前 Electron `INITIALIZE_HARD_TIMEOUT_MS=10_000`；S/restore/import 都在 `initialize` 前，可能超过 10s。
- Electron spawn daemon 后：
  - 无 `upgrade-status.json`、无 `rollback-marker.json`：使用原 10s 启动流程。
  - marker 存在：显示 rollback 页面，不按 10s 杀；提示安装旧版本或 `--release-rollback`。
  - status 存在、`operation` 为 upgrade/restore/import/rollback、phase 活跃且 `updated_at` 在 5 分钟内：显示维护页，**不应用 10s 硬超时**，不杀 daemon。
  - status 缺失/损坏但进程仍存活：给 `STATUS_GRACE_MS=10s` 等待；仍无则显示「启动中/无响应」，不自动杀。
  - `updated_at` 超过 `STATUS_STALE_MS`：显示「升级/恢复无响应」+ 重试/查看日志/退出；不自动杀进程，由用户选择退出（退出即取消或崩溃恢复，取决于 journal phase）。
  - phase=`done`：进入正常 initialize/health；phase=`failed`：失败页 + 重试/日志/退出 + 回退说明。
- 这是对 ADR-029 §3.5 / 设计 D2 10s 启动预算的**显式例外**，覆盖所有 pre-initialize 维护操作；普通启动超时不变。
- CLI：
  - `aetherd --stdio --retry-upgrade`：在 journal 恢复前重置 journal/status attempts，再恢复/重试。
  - `aetherd --rollback-generation <id>`：独立维护模式（§5.5）。
  - `aetherd --release-rollback`：清除 rollback marker（§5.5）。
- 更新 HELP、`parse_args`、退出码、测试；不增加 IPC 命令计数。

### 4.9 UI 状态映射（UI-UX 下一版本）

| 场景 | 页面/属性 | 复用 testid |
|---|---|---|
| upgrade/restore/import 进行中 | S-00 启动页：`data-status="maintenance"`、`data-operation`、`data-phase`、`data-db-index`、`data-db-total` | 复用现有启动 loading 页 testid；以 UI-UX 规格为准 |
| upgrade/restore/import 失败 | S-12 致命页：`data-reason="upgrade_failed"|"restore_failed"|"import_failed"`；重试/日志路径/退出 | `shell-fatal` / `shell-fatal-reason` / `shell-fatal-log-path` / `shell-fatal-retry` / `shell-fatal-exit` |
| schema 太低/太高 | S-12：`data-reason="schema_too_old"|"schema_too_new"`；指引用旧/新版本 | 同上 |
| rollback marker 存在 | S-12：`data-status="rollback_active"`、`data-reason="rollback_active"`；安装旧版本/日志/退出 | 同上 |
| 升级完成 | 正常进入 S-00/health；不使用 S-06（升级期间 daemon 尚未提供 health） | 现有 |

UI-UX 下一版本登记以上属性/文案；**优先复用 `shell-fatal-*` 与现有启动页 testid**。若维护页没有可用 testid，必须登记新 testid 并同步 testid 计数，不得口头声称 18 不变；Playwright 断言覆盖。锚点 29 不变。

### 4.10 preflight 与首启检查

- `preflight` 保持严格相等；升级后的新 generation 必须满足 program（`RequireProgram`）。
- 旧 generation 永远不由新程序打开；旧程序打开新 generation 时 `schema_newer_than_program` 拒绝。
- 升级后首次启动按 ADR-040 走全量检查（新 generation 无 sidecar 是主因，app_version 差异是附加条件），不走选择性捷径；`clean_start_count` 清零；`health.storage_check` v2。

### 4.11 并发与写入

- 升级在 daemon 持独占锁、未开始服务、未打开写队列时执行；升级期间无其他写入者。
- 复制/迁移前关闭所有 SQLite 连接；`rename` 前确保没有打开句柄（Windows）。
- 升级完成后才进入正常 `initialize`/服务路径。

## 5. 产品与运行口径

### 5.1 版本窗口与 floor

- 代码常量 `MIN_SUPPORTED_SCHEMA` 定义生产 floor；**首发版本确定时**写入该常量与发布证据，之后不得随意降低。
- 支持 **floor 以上任意旧 schema** 一次性补齐，不限 N-1。
- 首发前：生产路径允许使用当前 schema 作为临时 floor；`TEST_FLOOR_SCHEMA` 仅 `cfg(test)`/test-hooks 编译，**不得读取生产环境变量、不得进入 release 二进制**；集成测试用 test-hooks feature；M13-03 发布清单检查 release 二进制。
- v14 仅测试夹具：若 floor > v14，v14→v15 不是生产支持路径，只在测试中用测试专用 floor 覆盖执行。
- v13 及更早非目标：fail-closed，提示导出/用旧版本恢复/重建。
- `schema > program` 拒绝；降级不支持。
- 混合 schema 或迁移链不连续：fail-closed，不猜测、不部分升级。

### 5.2 空间、时间与取消

- 升级前先恢复 upgrade journal、清理无引用 staging/Incomplete（仅 `abandoned=true`）/孤儿 generation；再测量可用空间。
- 空间公式：`target = generation_live_bytes`（db+wal）；`temp = max(64MiB, 10% target)`；`growth = max(64MiB, 10% target)`；`required = target + temp + growth`（约 1.2× live + 64MiB）。
- 每个 DB 复制前/后检查剩余空间；低于 `temp + growth` 余量则中止，删除/quarantine staging。
- 旧 generation 已在 used 中，不额外要求 free；若存在多个 `.pre-*`，按 §5.4 清理。
- **不设墙钟升级超时**；维护态时长作为发布后 KPI（ADR-013）。
- 进度通过 `upgrade-status.json` 可见；`switching` 前退出即取消，staging 丢弃、旧 generation 不变；`switching` 后退出属于崩溃恢复，可能完成切换。

### 5.3 失败、重试与错误映射

- `attempt` 唯一权威 = upgrade journal；status `attempts` 只镜像。journal 在 `preparing` 阶段创建并递增 attempt；copy/migrate/verify 失败也计数；锁/数据目录不可用不计。
- 最多 **3 次连续失败**；`attempt >=3` 且无 `--retry-upgrade` 时，daemon 在 detect 后、S 前、且只对 `SchemaOlder` 的 current `migration_failed`/exit 23；gate 退出前写 journal `phase=failed`、`abandoned=true`、`abandoned_at`，并写 status；`current == program` 时不 gate，清理/忽略旧 journal。
- 3 次后写 `phase=failed`；保留 journal/旧 generation/日志；Electron 显示「重试 / 查看日志 / 退出 / 回退说明」。
- `--stdio --retry-upgrade` 在 journal 恢复前重置 journal/status attempts、清理 failed staging，然后恢复/重试。
- 失败分类：空间不足、权限、复制失败、迁移失败、校验失败、切换失败、journal 恢复失败；每类有 `details.reason` 与可执行提示。
- 错误映射（不新增业务码）：
  - 布局/schema 高于程序/低于 floor/DB 打不开：`IpcErrorCode=internal`，`business_code=db_open_failed`，exit 22，`details.reason=schema_*`。
  - 升级/恢复/导入的执行失败（copy/migrate/verify/switch/journal recovery）：`IpcErrorCode=migration_failed`（既有 IPC code），`business_code=None`，exit 23，`details.phase/reason`。
  - 新增 `BootstrapError::MigrationFailed`（或等价）；`bootstrap_failure` 首帧扩展可选 `details`；`startup.ts` 映射 `migration_failed`/`details.phase` 到升级失败页；无 status 时回退 S-12。
  - `exit 23` 不再保留；与 ADR-029 的“迁移执行失败”语义一致。
- 升级审计：
  - 成功切换后写 `system.upgrade`（ADR-023 台账增行；`actor/detail` 由 M13-01 spec 定）。
  - 开始/失败在服务未启动时写 status/journal/日志；不写旧 generation 的 DB。
  - 失败后下一次可服务启动补写 `system.upgrade`（failed）再清理失败状态；attempt gate 退出时至少写日志/status，不承诺 DB 审计。
  - 不新增事件/业务码。

### 5.4 旧 generation 保留与清理

- **`.pre-upgrade-*` 独立保留**：始终保留最新一份作为 `--rollback-generation` 目标；只有出现更新 `.pre-upgrade-*` 或用户显式确认后才清理旧的一份。
- 其他 `.pre-*`（restore/import）：按目录名解析时间戳，保留最近一份 7 天；更早清理。
- `.failed-*` 若名称含 nonce 无法解析时间戳：不自动删除；记录告警，交支持/用户清理。
- `Incomplete` 清理规则（无歧义）：
  - `preparing/copying/migrating/verifying/staged/switching/switched` 期间，任何 journal/marker/recovery 引用的 staging/generation 一律跳过；
  - 只有 upgrade journal 为 terminal（`done`/`failed`）且 `abandoned=true`、且非 CURRENT、未被任何 journal/marker/recovery 引用的对象才可清理；
  - `failed && abandoned=false`（`attempt<3`）是可重试状态，不得清理；
  - 未知 `Incomplete` 保留并按 ADR-039 D-039-6 fail-closed/提示；**不得自动删除未知半成品 generation**。
- 清理 `CURRENT.tmp-*`、空 `staging/upgrade-*` 父目录；正常启动也执行（不只 `initialize`）。
- 清理必须在 upgrade journal 恢复、restore v2 处理、marker gate 之后；`journal_generation_refs`/`cleanup_unreferenced_staging`/`list_generations` 必须识别 `upgrade-journal.json`、`restore-journal.v2.json`、legacy `restore-journal.json`、`import-journal.json`、`rollback-marker.json`、`upgrade-recovery.json`；上述任何引用一律跳过。
- quarantine 命名统一：`.failed-restore-<ts>-<gen>` / `.failed-import-<ts>-<gen>` / `.failed-upgrade-<ts>-<gen>`；与现有 `.failed-*` 兼容，不自动删除未知 nonce。
- 容量超过 1.5× live 时告警，不静默删除唯一恢复点。
- 清理失败只告警、不阻塞；下次重试。
- 修订 ADR-039 D-039-8 的保留/清理条款。

### 5.5 失败回退与 rollback marker

- 旧 generation 改名 `.pre-upgrade-<ts>-<old>`；不能直接作为 `CURRENT` 目标。
- 新增 `aetherd --rollback-generation <id>`：
  - 解析数据目录（`AETHER_DATA_DIR`/指针）；执行 A4 检查（同步盘警告/拒绝）；取 `DataDirLock`，daemon 运行时拒绝。
  - 目标：
    1. `.pre-upgrade-<ts>-<id>`（正常）；
    2. `generations/<id>` **仅当** upgrade journal/status/`upgrade-recovery.json` 记录 `old_generation == id`、不是 CURRENT、不是 journal 引用的 new generation、不是未知 `Incomplete`；
    3. 多份同 id/不同 kind 拒绝歧义。
  - 若存在未处理的 restore/import journal，拒绝 rollback 并提示先处理；不得在回退后被下一次启动的 restore/import 覆盖。
  - 使用 `SchemaPolicy::Any` + `verify_generation_dir` 校验旧 generation（文件/路径/哈希/9 库只读 schema）；**不打开写连接、不迁移**。
  - **先写 `rollback-marker.json` v1 `phase=pending`**（原子写），再改回 `generations/<id>`、重算 `CURRENT.shards_sha256`、写 `CURRENT`、失效 sidecar；成功后写 `phase=committed`；清理 upgrade journal/status。
  - 若在 marker pending 后、CURRENT 前崩溃：下次启动 marker gate 完成/校验回退；若目标无效则 fail-closed，保留现场。
  - marker pending 的目标校验复用 §4.1 第 4 步热 WAL/只读检查；目标带热 WAL 时用临时读写恢复（不改变业务数据）或 fail-closed。
  - 退出并提示安装旧版本；`--release-rollback` 清除 marker。
- `commit_staged_generation` 旧 generation 改名失败时，必须写 `upgrade-recovery.json`（v1：`v, old_generation, reason, timestamp`；原子写；诊断脱敏副本；不进备份/导出），不能只告警；没有该记录或 journal/status 记录的 `generations/<id>` 不接受 rollback；rollback 成功后清理该记录。
- `rollback-marker.json`（v1）：`v, phase(pending|committed), from_generation, to_generation, target_path, target_kind(pre|generation), created_at, reason`；原子写；损坏/目标无效 fail-closed。`target_path/target_kind` 让 pending 崩溃恢复无需猜测 `.pre`/`generations`。
- 启动 marker gate：marker 存在时跳过 S/restore/import 的数据提交；`pending` 完成/校验回退，`committed` 等待旧版本或 release；`pending + CURRENT==to_generation` 直接标 `committed`，`committed + CURRENT!=to_generation` fail-closed/提示修复，不猜测；Electron 显示 rollback 页面。
- `--release-rollback`：解析数据目录/A4/`DataDirLock`；marker 不存在时 no-op（exit 0）；清除 marker 后新 daemon 才可再次自动 S；发布说明明确“清除 marker 即恢复自动升级”。
- 回退演练：升级 → 模拟新版本失败 → `--rollback-generation` → 安装旧版本 → 旧程序打开旧 generation → 数据完整；再装新版本默认不自动升级，直到 `--release-rollback`。
- 不自动降级；`--rollback-generation` 是数据回退 + 旧安装包，不是运行时 downgrade。
- 旧程序二进制无法修改：发布说明/支持文档警告「不要按旧程序的『重建数据目录』提示操作」；本 ADR 不承诺旧程序会提示升级。

### 5.6 providers / provider_models / Keychain

- 主库 `providers`/`provider_models` 是权威；8 分片执行完整迁移链，含 0015 的固定内置行。
- 升级前已存在的 provider/provider_model 行、ID、启用状态、模型行、`api_key_ref` 必须保持不变；迁移允许按定义新增内置行（0015 会在主库 + 分片插入 OpenCode Go）。
- Keychain 条目在 OS 凭据库，升级不读写、不删除；引用仍为 `keychain://aether/provider/<id>`。
- Keychain 不可解析时进入 **S-13 重授权**，不自动删除旧条目；升级失败不得清理 Keychain。
- 跨机恢复仍需重新授权/输入密钥；这是已知限制，不是升级丢失。
- 本 ADR 不包含 reset；不承诺「导出后重置」恢复 providers/keys。

### 5.7 备份恢复

- 新增 **`restore-journal.v2.json`**（v2，独立文件）字段至少：`v=2, kind="restore", backup_schema, created_by_app_version, min_reader_app_version, backup_manifest_sha256, old_generation, new_generation, shards_sha256, phase(staged|switching|switched|done|failed), requested_at`。
  - 新版本只写 v2；旧版本只认 v1，不认识/不处理 v2（因此不会删除/覆盖新 journal）。
  - 新版本启动：优先 v2；只有 v1 时按 legacy 处理（读取实际 9 库 schema，缺少元数据时保守处理）；v1+v2 同时存在时 fail-closed，保留现场。
  - 处理 v2 前检查 `current_app_version >= min_reader_app_version`；不满足则保留 journal/staging、fail-closed，提示使用对应版本。
  - v2 的 phase 映射到临时 `GenerationJournal`：`staged→staged`、`switching→switching`、`switched→switched`、`done→done`、`failed→failed`；`commit_staged_generation` 只接收临时映射。
  - v1 仍保留兼容读取；不向 v1 加 `deny_unknown_fields` 字段。
  - `restore-journal.v2.json` 必须纳入 `journal_generation_refs`/`cleanup_unreferenced_staging`/`list_generations`/`recover_pending_generation`；v2 staging 不被误清理。
- `backup_restore` 命令只做：manifest 校验 → staging → 写 `restore-journal.v2.json` → 返回 `restart_required`；**不在命令内迁移/commit**。
- 启动时（§4.1 第 7 步）处理 restore journal：
  - `current_schema > program`：拒绝启动，保留 journal/staging；旧程序不得覆盖新库。
  - `backup_schema > program`：标记 `backup_schema_too_new`，**保留** journal/staging，不删除；提示使用对应版本。
  - `backup_schema < floor`：标记 `backup_schema_too_old`，quarantine journal/staging 到 `.failed-restore-*`（不删除）；提示用旧版本恢复；若 current 可启动则继续。
  - `floor <= backup_schema <= program`：在 staging 上按需迁移到 program；重写 `shards.json` 并更新/清空 `journal.shards_sha256`；执行 `verify_generation_dir`；`commit_staged_generation`。
  - 迁移/校验失败：quarantine staging/journal，current 不变；记录错误；若 current 可启动则继续，否则退出。
- **restore v2 phase 恢复状态机**（`recover_pending_generation` 不得把 `switching` 当 failed）：
  - `staged` + `CURRENT` 旧：留给启动 apply；不得删除 staging。
  - `switching` + `CURRENT` 旧：校验 staging/final；通过则补写 `CURRENT`；失败则 quarantine，不删除。
  - `switching`/`switched` + `CURRENT` 新：完成旧 generation 改名/清理。
  - `done`：清理 journal/未引用 staging；`failed`：quarantine/删除按策略。
  - 任何阶段不得因“CURRENT 未指向新”直接删除 restore staging；只有 `failed`/显式回滚才删除。
- `validate_backup_set`：manifest schema 范围检查；staging 后实际读取 9 库 schema（不只信 manifest）。
- `verify_generation_dir` 完整校验：9 库 schema 相等/连续、quick_check、foreign_key_check、启动不变量、`shards.json` 版本/哈希。
- 同 schema 但不同 app 版本允许恢复；app_version 差异由 ADR-040 首启全量检查处理。
- 旧备份是灾难恢复路径，不是主升级路径；**ADR-020 §2.2 第 49 行废止，ADR-020 升版 v1.2**。

### 5.8 导入

- 导入在 S 之后执行；`session_import` 接受 `session-export`，`archive_import` 接受 `archive-export|auto-retention`。
- `create_staging_snapshot` 迁移的是**当前库副本**，不是导入源数据库；导入行写入 staging 后走正常提交。
- `build_import_generation` 复制的是当前 program generation 的分片；写 `shards.json` 前必须实际校验 9 库 schema == program。
- **import journal 保留到 post-preflight 成功后再删除**；commit 后执行**不触发 journal recovery**的 `preflight_generation_no_recover`/等价校验，或在 `recover_pending_generation` 对 import `staged` + `CURRENT` 新时保留 journal 直到显式确认；不得让 preflight 提前删除 import journal。失败时按 journal 重写 `CURRENT` 到 `.pre-import-*`，恢复 sidecar/清理 staging，标记 job failed；current 不变。
- 旧 app 导出的 archive v1 在字段/事件类型仍有效时可导入；未知 event.type 跳过并警告；格式版本不符拒绝。
- **audit 口径**：`archive_export` 不含 audit；`audit_export` 不是 `archive_import` 输入源；ADR-034 的 archive 格式仍支持 `kind=audit`，若归档内含 audit 行则按 ADR-034 处理。
- 当前实现只写 sessions/messages/events/runs/audit；permissions/artifacts 等 ADR-034 规划 kind 未实现，不在本 ADR 扩大。
- 导入**不恢复** providers/settings/workspaces/presets/permissions/attachments/artifacts/schedules/subagent results/workspace memory/native session；不承诺 ID/seq 原样保留。
- 导入不是备份替代；不用于 reset 恢复。

### 5.9 契约与文件影响

| 项 | 变化 | 计数/契约 |
|---|---|---|
| IPC 命令 | 不变 | 87 |
| 事件类型 | 不变 | 附录 B 集合不变 |
| 设置键 | 不变 | 11 |
| 业务码 | 不变；执行失败用既有 IPC `migration_failed` + exit 23 | 35 |
| 迁移 | 不新增；0001–0015 不变 | 15 |
| 生成物 | types/client/manifest/error_codes 不因本 ADR 改变 | — |
| `backup_restore` | 语义变化：schema 范围 `floor..program`；命令只 stage，boot migrate/verify/commit；v2 journal | 无计数 |
| bootstrap 错误 | 新增 `BootstrapError::MigrationFailed`/exit 23；首帧可选 `details`；`db_open_failed`/22 用于 schema/布局 | 复用既有 IPC/exit |
| 数据目录 | `upgrade-status.json`、`upgrade-journal.json`、`restore-journal.v2.json`、`rollback-marker.json`、`upgrade-recovery.json`、`staging/upgrade-*` | 内部运行期工件；不进备份/导出；诊断脱敏副本 |
| CLI | `--stdio --retry-upgrade`、`--rollback-generation`、`--release-rollback` | 非 IPC 命令 |
| UI-UX | 下一版本增加维护/失败/rollback 状态与 `data-*`；锚点 29 不变；testid 优先复用 `shell-fatal-*`，新增则登记并同步计数 | 需升版登记 |
| 审计 | 新增 `system.upgrade` 动作（ADR-023 台账） | 非事件/业务码 |
| 验证 | `verify:m9-01-baseline`、`verify:error-codes`、新增 `verify:m13-*` | 需补 |

### 5.10 未来迁移不变量

- 迁移必须 append-only、幂等、可在任意 floor+ 快照上直接应用；必要的数据回填必须内置且幂等。
- 不得依赖某个中间版本才可执行；不得要求先跑一次不可重复的脚本。
- 新增迁移若无法满足，必须另立 ADR 或引入分步升级；不得把「floor 以上任意版本」偷偷缩成 N-1。
- 验收增加跨多版本 gap 的合成测试。

## 6. 已收敛的产品口径

| # | 问题 | v0.7 决定 |
|---|---|---|
| 1 | 支持跨几个版本升级？ | floor 以上任意旧 schema 一次性补齐；低于 floor 拒绝；不限制 N-1 |
| 2 | 升级前是否强制整套备份？ | 不强制；最新 `.pre-upgrade` 独立保留是恢复点；发布说明说明同盘不能防磁盘故障 |
| 3 | 升级失败默认行为 | 3 次后停止；Electron 重试/日志/退出；旧 generation 保留；不自动降级 |
| 4 | 破坏性大版本是否允许重置？ | **不允许**；reset 移出 ADR-042；未来另立 full-state export / provider 目录导出 ADR |
| 5 | 时间/磁盘预算 | `target(live db+wal)+temp+growth`（约 1.2× live + 64MiB）；无墙钟；进度可见；`switching` 前可取消 |
| 6 | 旧备份恢复 | **允许 floor..program 走 S 迁移恢复**；低于 floor/高于 program 拒绝但保留 journal/staging；v2 journal |
| 7 | 导入 | S 之后执行；commit 后再次 preflight；显式转换；不恢复 providers/settings/workspaces 等 |
| 8 | providers/keys | 既有行不变；允许迁移新增内置行；Keychain 不动；跨机需重授权 |
| 9 | 多 Agent 共享工作空间 | 另立 ADR（协调者 + 任务板 + registry/lease/task board）；不预留表 |
| 10 | 3 次失败后的恢复 | `--rollback-generation` + `rollback-marker` + 旧安装包；不自动降级 |
| 11 | 断电/掉盘 | 只承诺进程崩溃；断电 best-effort |
| 12 | 任务编号 | M13-01/02/03（待 P2 v0.18 登记） |

## 7. 回退与降级

- **切换前失败/取消**：删除/quarantine staging、清理 upgrade journal；旧 generation/`CURRENT` 不变。
- **preparing–switching 崩溃**：upgrade journal + attempt 恢复；`staged`/`switching` 按 §4.6 校验/重试；无有效 staging 则保留旧、quarantine 新。
- **切换后发现问题**：`.pre-upgrade-*` 独立保留；`--rollback-generation` 先写 marker pending，再恢复旧 generation/CURRENT，marker committed；安装旧版本；新 daemon 在 marker 存在时不再自动 S。
- **rename 失败**：旧 generation 留在 `generations/<old>`；rollback 仅在该 id == journal `old_generation` 时接受。
- **3 次失败**：attempt gate 退出；Electron 显示重试/日志/退出/回退说明；支持流程按 §5.5。
- **旧程序打开新库**：`schema_newer_than_program` 拒绝；旧程序无法修改，发布说明警告不要按旧提示重建。
- **新程序打开旧库**：低于 floor 拒绝；floor..program 走 S/恢复；高于 program 拒绝。
- **reset**：不在本 ADR；不提供「导出后重置」承诺。

## 8. 验收口径

1. **真实/合成升级**：首发前 `TEST_FLOOR+1→current` 与 v14→v15 夹具；首发后 `floor→current` 作为发布后回归/清单项；会话/消息/事件/运行/审计/备份引用（行数/哈希/关键表计数）完整；**空数据目录首次启动走 FreshInstall，不被 CURRENT 校验挡住**。
2. **进程崩溃注入**：`preparing/copying/migrating/verifying/staged/switching/switched/done` 每个 phase；copy、每个 DB 迁移、`shards.json` 重写、sidecar 失效、journal 写后、rename 后/`CURRENT` 前/后、旧 generation 改名、`done` 残留；重启后完成或旧 generation 完整；attempt 计数不丢；`abandoned` 只在 `attempt>=3` 设置；无不可清理 `Incomplete`。
3. **混合/不连续 schema**：9 库版本不一致或迁移链缺口 → fail-closed，不部分升级。
4. **SafeMode/WAL/复制**：quick_check 失败不得当迁移成功；只允许 `VACUUM INTO`/backup API；kill -9 后热 WAL 在 detect 前恢复/拒绝；Windows/macOS/Linux 关闭连接后 rename；分片/主库任一失败不切换。
5. **providers/keys**：既有行/ID/启用/模型/`api_key_ref` 不变；0015 新增内置行允许；Keychain 引用可解析或 S-13；升级不清理 Keychain。
6. **旧备份恢复**：`floor..program` 成功（实际 9 库迁移/校验/清单/hash 更新）；低于 floor/高于 program 拒绝且保留 journal/staging；同 schema 恢复成功；命令只 stage、boot 执行；v2 journal 旧版本不处理。
7. **跨版本 restore journal**：v14 program + v15 restore、current > program + pending restore、v15 program + v14 restore；不删除较新 journal、不覆盖新库、不静默取消低于 floor 的恢复；v1 legacy 可读；`min_reader_app_version` 不满足时保留/fail-closed。
8. **待处理 restore/import**：v14 current + v15 restore、v14 current + v14 restore、v15 current + pending restore/import；无死锁、无旧 schema 绕过、无 `old_generation` 错改名。
9. **导入**：S 后构建；9 库 schema 实际等于 program；commit 后 preflight；失败按 journal 回退 `.pre-import-*`；audit 口径符合 ADR-034；不恢复 providers/settings/workspaces 等。
10. **回退演练**：升级 → 模拟新版本失败 → `--rollback-generation` → marker pending/committed 崩溃窗口 → 安装旧版本 → 旧程序打开旧 generation；rename 失败时 `generations/<old>` 兜底；marker pending 目标带热 WAL 时可恢复；marker 阻止新 daemon 自动升级；`--release-rollback` 后可恢复。
11. **Electron/状态**：S/restore/import >10s 不被 10s 超时杀；无状态文件普通启动仍 10s；rollback marker 页面；心跳/进度/失败页/重试/日志/退出；stale 5min；`switching` 前退出取消，之后按崩溃恢复。
12. **清理/空间**：`.pre-upgrade` 独立保留；其他 `.pre-*` 7 天；Incomplete 仅 `abandoned=true`；未知半成品不自动删；upgrade/restore v2/import/marker/recovery 引用全部跳过；`CURRENT.tmp-*`/空 staging 清理；空间公式/每 DB 检查；大 WAL 测试；失败残留不累积。
13. **首启检查**：ADR-040 全量检查；`health.storage_check` v2；`clean_start_count` 清零；新 generation 无 sidecar 是主因。
14. **generation 外数据**：`attachments/`、`artifacts/`、`logs/`、`backups/` 不被升级移动/删除；路径仍可解析。
15. **契约**：命令 87 / 业务码 35 / 设置键 11 / 迁移 0001–0015 / 事件类型不变；`verify:m9-01-baseline`、`verify:error-codes`、`protocol check` 通过；新增 `verify:m13-*`。
16. **M11-01 §5**：保持打开，直到 M13-03 证据归档；发布清单包含 ADR-042 实现/证据、floor 常量、release 二进制不含 `TEST_FLOOR_SCHEMA`、ADR-020 v1.2/ADR-023 台账已并入。
17. **审计**：成功 `system.upgrade`；失败 status/journal/日志 + 下次可服务启动补写；attempt gate 退出至少日志/status。
18. **断电**：不作为硬 DoD；只做诊断/最佳努力；不得声称已保证。

## 9. 治理与实施落点

### 9.1 批准与并入

1. v0.6 终评无 Blocker；v0.7 应用 4 个 Major。
2. **2026-12-05 用户人工签署批准 v0.7**；证据 `docs/evidence/ADR-042/approval.json`（含 ADR SHA-256、评审结论、同源限制记录）。
3. 批准包已并入：ADR-020 v1.2（废止第 49 行）、ADR-023 v0.5 `system.upgrade` 台账行、ADR-039 v1.2（D-039-5/6/8）、ADR-029 v0.5（D-029-9/§3.5）、ADR-040 注记、ADR-034 澄清、设计 v1.39、UI-UX v0.23、P2 v0.18、AGENTS 基线、M11-01 §5 引用更新为 v0.7 状态；记录冻结哈希。
4. 实现 M13-01/02/03；M11-01 §5 保持打开直到证据归档。

### 9.2 任务建议

- **M13-01**：S 管线、SchemaPolicy/只读检测、staging、9 库迁移、`verify_generation_dir`、upgrade journal `preparing–done`、`upgrade-status.json`、attempt gate、自动升级、崩溃注入、清理/空间、providers/keys、`system.upgrade` 审计、`BootstrapError::MigrationFailed`/details/startup 映射。
- **M13-02**：旧备份恢复（floor..program）、`restore-journal.v2` 状态机、跨版本保护、pending restore/import 状态机、`--rollback-generation`/marker/release、`upgrade-recovery`、import journal post-preflight 回退。
- **M13-03**：§8 全量验收、真实/合成升级、Electron >10s/UI 状态、跨平台、回退演练、发布清单、证据归档。

P2 v0.18 新增 M13；不属于 G13；不得以“P2 需要”放宽 DoD。

### 9.3 修订与验证

- 修订 ADR-039 D-039-5/D-039-6/D-039-8、ADR-020 §2.2/§3.1（升版 v1.2）、ADR-029 D-029-9/§3.5、ADR-040 注记、ADR-034 导入 audit 澄清、ADR-023 `system.upgrade`、设计 D2/D3/D4/D13、UI-UX 下一版本。
- 计数不变：命令 87 / 业务码 35 / 设置键 11 / 迁移 0001–0015 / UI-UX 锚点 29；testid 优先复用 `shell-fatal-*`，若新增则登记并同步计数。新增仅内部运行期工件、CLI 维护开关、审计动作与 UI 状态属性。
- `verify:m9-01-baseline`、`verify:error-codes`、`protocol check` 必须保持通过；新增 `verify:m13-01/02/03`。
- 本 ADR 不写业务代码；实现按 L2 走独立验证与证据。

## 10. 明确不做与未来 ADR

- **不切换数据布局**：不采用 Codex/DSH per-session JSONL，不采用 ekko/Proma 单库/文件布局。
- **不做破坏性 reset**：不提供「导出后重置」的恢复承诺。
- **不做 full-state export / provider 目录导出**：若未来需要 reset 或跨机迁移 providers/keys，另立 ADR。
- **不做多 Agent workspace 协调层**：另立 ADR（协调者 + 任务板 + registry/lease/task board）；S 对未来迁移同样适用。
- **不做 v13 及更早迁移/reshard**：保持 ADR-039 D-039-6 的 fail-closed 口径；resharding 另立 ADR。
- **不承诺断电/掉盘硬恢复**：只承诺进程崩溃；断电 best-effort。

## 11. 复评处置与版本变更

### 11.1 v0.4 复评处置

| 复评项 | v0.4 问题 | v0.5 处置 |
|---|---|---|
| 治理 NB-A / 代码 v4-B1 | attempt 在 copy 前不可持久化；restore 后误 gate | §4.1 第 5/6/8 步；§4.6 `preparing` 起写 journal/attempt；§5.3 gate 仅 current<program |
| 治理 NB-B / 代码 v4-B3 | marker 在 CURRENT 后写、启动未检查 | §5.5 marker pending→committed；§4.1 第 3 步 marker gate；§4.8/§4.9 UI |
| 治理 NB-C | rename 失败无 rollback 目标 | §5.5 接受 journal 记录的 `generations/<old>` |
| 代码 v4-B2 / 治理 M-A | restore journal v1 deny_unknown_fields | §5.7 `restore-journal.v2.json`；旧版本忽略 v2 |
| 代码 v4-B4 | Incomplete 清理自相矛盾 | §5.4 terminal abandoned + journal refs 跳过 |
| 代码 v4-B5 | 热 WAL 在 detect 后 | §4.1 第 4 步先检查/恢复 |
| 代码 v4-B6 | import journal 提前删除 | §5.8 保留到 post-preflight；失败回退 |
| 代码 v4-B7 | 空间 target 未含 WAL | §5.2 `generation_live_bytes`（db+wal） |
| 代码 v4-M1 | migration_failed/details/startup 映射 | §5.3/§5.9 `BootstrapError::MigrationFailed`/exit 23/details |
| 代码 v4-M2 | stale 无数值 | §4.7 30s/5min/10s 常量 |
| 代码 v4-M3 | release-rollback 缺锁/目录 | §5.5 共用目录/A4/DataDirLock |
| 代码 v4-M4 | rollback 未处理 restore/import journal | §5.5 检查三类 journal；marker 先写 |
| 代码 v4-M5 | final generation 校验 API 缺失 | §4.2/§4.5 `verify_generation_dir` |
| 代码 v4-M6 | retry 与 journal 恢复顺序 | §4.1 第 5 步先 reset 再恢复 |
| 代码 v4-M7 / 治理 M-B | UI-UX 无具体映射 | §4.9 状态表 + §5.9 UI-UX 升版 |
| 代码 v4-M8 / 治理 M-D | `system.upgrade` 落点 | §5.3 新增动作 + 成功/失败路径 |
| 治理 M-C | ADR-020/023 实际编辑未发生 | §9.1 批准包强制包含；状态列未并入 |
| 治理 M-E | §8.1 首发后 floor→current | §8.1 标为发布后回归/清单项 |
| Minors | journal/marker 诊断、marker 原子、TEST_FLOOR 集成、M11 引用、audit 台账、release 说明 | §4.7/§5.4/§5.9/§8/§9.1 收口 |

### 11.1b v0.5 终评处置

| 终评项 | v0.5 问题 | v0.6 处置 |
|---|---|---|
| 代码 v5-B1 | `FreshInstall` 在第 2 步被 `CURRENT` 要求挡住 | §4.1 第 2 步增加 FreshInstall 分支；空目录首次启动验收 |
| 代码 v5-B2 | 清理引用未覆盖 restore v2/marker/recovery | §5.4 扩展 `journal_generation_refs` 等识别全部工件；active 引用跳过 |
| 代码 v5-B3 | Incomplete 的 abandoned 无字段 | §4.6 upgrade journal 增 `abandoned/abandoned_at`；§5.4 仅 `abandoned=true` 清理 |
| 代码 v5-M1 | UI 复用不存在的 `startup-*` testid | §4.9 改用 `shell-fatal-*`；维护页无 testid 则登记并同步计数 |
| 代码 v5-M2 / 治理 M5 | `upgrade-recovery` 未入契约/清理/诊断 | §5.5/§5.9/§4.7/§5.4 登记 v1/原子/诊断/清理引用 |
| 代码 v5-M3 / 治理 M2 | attempt gate 在 restore 后可能用旧 current | §4.1 gate 移到 detect 之后，只对 `SchemaOlder` |
| 代码 v5-M4 / 治理 M4 | marker pending 校验早于热 WAL | §4.1 marker pending 目标校验复用第 4 步热 WAL/只读恢复 |
| 治理 M1 | `shards.json` 被当 `current > program` 权威 | §4.1 第 2/4 步：hint + 9 库实际 schema 权威 |
| 治理 M2 | restore v2 未入清理/恢复 refs | §5.4/§5.7 纳入 `journal_generation_refs`/`cleanup_unreferenced_staging`/`list_generations` |
| 治理 M3 | `min_reader_app_version` 未使用 | §5.7 处理 v2 前检查 app 版本，不满足保留/fail-closed |
| 治理 M5 | `upgrade-recovery` 未入 §5.9 | §5.9 数据目录行 + 诊断/清理 |

### 11.1c v0.6 终评处置

| 终评项 | v0.6 问题 | v0.7 处置 |
|---|---|---|
| 治理 M1 | `failed attempt<3` 清理 staging 与“Incomplete 仅 abandoned”冲突 | §4.6 只清 staging；Incomplete 仅 `abandoned=true`；§5.4/§8 对齐 |
| 代码 M1 | marker pending 校验与热 WAL 顺序矛盾 | §4.1 第 3 步仅文件级检测；第 4 步热 WAL；第 5 步 pending 校验/完成 |
| 代码 M2 | restore v2 `switching` 被 `recover_pending_generation` 当 failed 回滚 | §5.7 增加 v2 phase 状态机；不得直接删除 staging |
| 代码 M3 | import post-preflight 的 `preflight_generation` 提前删 journal | §5.8 使用 `preflight_generation_no_recover`/保留 import staged journal |
| Minor | FreshInstall 排除 recovery；operation=rollback；M13-02 upgrade-recovery；M11 引用；S-00 testid | §4.1/§4.8/§9.2/§9.1/§4.9 收口 |

### 11.2 版本变更

| 版本 | 日期 | 变更 |
|---|---|---|
| v0.1 | 2026-11-25 | 草案；C 优先、A 备选；开放版本窗口/备份/失败/重置/预算；未评审、未排期 |
| v0.2 | 2026-12-02 | 重审收敛：S 管线；floor 以上任意版本；自动升级 + 状态文件；3 次重试；1.2x/无墙钟；7 天保留；同 schema 恢复；导入显式转换；providers/keys 硬验收；移除 reset；布局不切换；多 Agent 另立 ADR；建议 M12-08/M12-09 |
| v0.3 | 2026-12-03 | 按 v0.2 两轮评审修订：允许 floor..program 旧备份恢复；upgrade journal；`--rollback-generation`；restore→S→import；状态文件/10s 例外；M13-01/02/03；只承诺进程崩溃 |
| v0.4 | 2026-12-03 | 按 v0.3 两轮复评修订：SchemaPolicy；restore journal 元数据/跨版本保留；switching 全窗口恢复；清理识别 upgrade journal/Incomplete 边界；restore/import 10s 覆盖；rollback lock/marker/release；attempt gate；`migration_failed`/exit 23；空间公式；`.pre-upgrade` 独立保留；ADR-020 v1.2；`system.upgrade`；import commit 后 preflight |
| v0.5 | 2026-12-03 | 按 v0.4 两轮复评修订：attempt 在 `preparing` 持久化；restore journal v2 独立文件；marker pending→committed + 启动 gate；rollback 支持 rename 失败的 `generations/<old>`；Incomplete 仅 terminal abandoned；热 WAL 先于 detect；import journal 保留到 post-preflight；空间含 WAL；`verify_generation_dir`；migration_failed/details/startup 映射；stale 常量；UI 状态表；审计落点 |
| v0.6 | 2026-12-03 | 按 v0.5 终评修订：FreshInstall 分支；清理引用覆盖 restore v2/marker/recovery；`abandoned` 字段；attempt gate 移到 detect 后；`current > program` 以 9 库实际 schema 为准；marker pending 先热 WAL；`min_reader_app_version` 检查；`upgrade-recovery` 入契约/诊断/清理；UI 改用 `shell-fatal-*` |
| v0.7 | 2026-12-03 | 按 v0.6 终评应用 4 个 Major：failed attempt<3 只清 staging；marker 仅文件级检测→热 WAL→pending 校验；restore v2 switching 状态机；import post-preflight 不提前删 journal。Minor：FreshInstall 排除 recovery、operation=rollback、M13-02 upgrade-recovery、M11 引用、S-00 testid。**2026-12-05 用户人工签署批准** |
