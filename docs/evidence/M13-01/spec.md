# M13-01 Spec：S 升级管线与状态（ADR-042 v0.7）

```yaml
task_id: M13-01
goal: >
  在 daemon 预 initialize 阶段实现 ADR-042 v0.7 的 S 升级管线：只读检测 v14..program
  旧 generation，使用 VACUUM INTO 构建 staging、迁移 9 库、校验并原子切换 CURRENT；
  提供 upgrade journal/status、attempt gate、崩溃恢复、空间/清理护栏、providers/keys
  不变性与 system.upgrade 审计；失败映射 migration_failed/exit 23 与启动页。
non_goals:
  - M13-02：restore-journal.v2、floor..program 旧备份恢复、pending restore/import 状态机、
    --rollback-generation/rollback-marker/--release-rollback/upgrade-recovery、import post-preflight 回退
  - M13-03：ADR-042 §8 全量验收、真实升级、Electron >10s 维护页/rollback 页面、
    跨平台矩阵、回退演练、发布清单
  - v13 及更早（分片前/扁平单库）搬迁；运行时降级；破坏性 reset；数据布局切换
  - 改变 IPC 命令 87 / 事件类型 / 设置键 11 / 业务码 35 / 迁移 0001–0015 / UI-UX 锚点 29
  - 读写或删除 Keychain 条目；full-state export / provider 目录导出
impact:
  surfaces:
    - daemon 预 initialize 启动序列
    - aether-store generation/迁移/清理/校验内部 API
    - aether-app 启动后审计写入
    - Electron startup.ts 致命原因映射
    - CI verify:m13-01 与证据
  tier_candidates: [L2]
  frozen_paths_touched:
    - crates/aether-store/src/**
    - crates/aether-rpc/src/initialize.rs
    - apps/desktop/electron/startup.ts
    - apps/desktop/electron/startup.test.ts
    - package.json（仅新增 verify:m13-01 脚本）
    - scripts/ci/**（新增 verify-m13-01）
  non_frozen_paths_touched:
    - crates/aether-daemon/src/{lib.rs,bootstrap.rs,serve.rs}
    - crates/aether-app/src/boot.rs
    - docs/P2-架构迁移-实施计划与验收标准.md（进度）
    - docs/M13-01-证据.md
test_plan:
  unit:
    - aether-store::upgrade 检测分支 FreshInstall/UnsupportedFlat/Incomplete/Mixed/SchemaNewer/SchemaOlder/Ready
    - SchemaPolicy Any/AllowSupported/RequireProgram 与 verify_generation_dir
    - staging 快照、9 库迁移、shards.json 重写、哈希校验、SafeMode 失败
    - upgrade journal/status 原子写、attempt gate、retry reset、各 phase 崩溃恢复
    - 空间公式与不足中止；清理引用跳过与 .pre-upgrade 保留
    - daemon BootstrapError migration_failed/exit 23/details 映射
    - aether-app system.upgrade 审计记录与 boot 接线
    - Electron startup.ts migration_failed/details.phase → upgrade_failed
  integration:
    - crates/aether-store/tests/m13_01_upgrade.rs：合成 v14→v15 全流程、providers/keys 不变、
      混合/不连续 schema、热 WAL、空间不足、崩溃 phase 矩阵
    - crates/aether-daemon/tests/m13_01_bootstrap.rs：v14 启动升级、attempt gate、schema too new/old
  e2e: []
  real_adapter: none
rollback: >
  回退 M13-01 代码/常量（MIN_SUPPORTED_SCHEMA、升级入口、状态文件写入、startup 映射）；
  不删除旧 generation、不回滚 CURRENT、不做破坏性操作；迁移文件不变。
evidence: docs/evidence/M13-01/{spec.md,approval.json,run.log} + docs/M13-01-证据.md
```

## 1. 关键口径（本任务冻结）

1. **生产 floor**：`MIN_SUPPORTED_SCHEMA = 14`（v14 是首个 generation + 8 分片 + `sessions.shard_id` 可迁移布局；ADR-042 §1 事实 3）。v13 及更早 fail-closed。
2. **program schema**：继续由 `EMBEDDED_MIGRATIONS` 末项决定（当前 15）；不新增迁移。
3. **不新增依赖**；不引入 `TEST_FLOOR_SCHEMA` 环境变量或 release 二进制钩子。测试直接用 v14 生产支持路径；更早 floor 的合成测试留给 M13-03 的 test-hooks 决策。
4. **`--stdio --retry-upgrade` 纳入 M13-01**：attempt gate 必须可恢复；只重置 failed/abandoned/attempt，不删除 `switching` journal。`--rollback-generation`/`--release-rollback` 仍属 M13-02。
5. **upgrade 审计在服务可写后写**：S 在预 initialize 完成；`build_backend` 在核心/写队列就绪后读取 `upgrade-status.json` 写 `system.upgrade`，成功后清理 status；失败状态下一次可服务启动补写后清理。
6. **FreshInstall 判定包含全部运行期工件**：无 CURRENT/generations/扁平库，且无 upgrade-journal/upgrade-status/restore-journal(.v2)/import-journal/rollback-marker/upgrade-recovery，才走原初始化；否则 fail-closed。

## 2. Given–When–Then（对应 P2 v0.18 M13-01 DoD 1–6）

### DoD 1：SchemaPolicy 与只读检测

- Given 空数据目录（无任何运行期工件），When daemon 启动，Then `FreshInstall` 走原 `preflight_generation` 初始化 v15；不写 upgrade journal/status。
- Given 9 库一致且连续 v14，When `detect_upgrade_state`，Then 返回 `SchemaOlder { schema=14, below_floor=false }`，允许 S。
- Given 9 库一致且连续 v15，Then `Ready`，不执行 S。
- Given 9 库一致且连续 v16（>program），Then `SchemaNewer`，`db_open_failed`/exit 22/`details.reason=schema_too_new`，保留现场。
- Given 9 库一致且连续 v13（<floor），Then fail-closed，`db_open_failed`/22/`details.reason=schema_too_old`。
- Given 主库与任一分片版本不一致，或迁移链 `1..max` 不连续，Then `Mixed`，`db_open_failed`/22/`details.reason=schema_mixed`，不部分升级。
- Given 旧扁平 `aether.db` 无 CURRENT，Then `UnsupportedFlat`，fail-closed/22。
- Given 无 CURRENT 但存在 generations/journal/status/marker/recovery，Then `Incomplete`，fail-closed/22，保留现场。
- Given 当前 9 库有热 WAL，When 启动分类，Then 在 detect 前用临时读写连接完成 WAL 恢复并关闭；无法恢复则 `db_open_failed`/22/`details.reason=wal_recovery_failed`。
- Given 同一数据目录有 upgrade 与 restore/import journal 同时存在，Then 拒绝自动处理，fail-closed 并保留现场（M13-02 完整状态机）。

### DoD 2：staging 与 9 库迁移

- Given v14 current，When S 运行，Then staging 仅由 `VACUUM INTO` 生成（主库 + 8 分片），不裸拷 `.db`/`-wal`；关闭源/目标连接后 rename。
- Given staging 构建，When 迁移 9 库，Then 使用 `open_deferred_check`（或等价）执行缺失迁移；每库 `quick_check` 失败/SafeMode 一律失败，不写 CURRENT；失败 staging 删除/quarantine，旧 generation 不变。
- Given 迁移完成，Then 9 库 schema 都为 program、版本集合连续、checksum 一致；`foreign_key_check`、启动不变量（主库 events=0、shard_id、deletion_pending）通过。
- Given 校验完成，Then 重写 `shards.json`：schema_version=program、app_version=当前 daemon 版本、shard_count=8、路径精确、保留 created_at、重算哈希；CURRENT.shards_sha256 与新文件一致。
- Given staging 任一库迁移/校验失败，Then 不切换，旧 generation/CURRENT 原样保留。

### DoD 3：journal、status 与崩溃恢复

- Given 升级开始，Then 在 copy 前写 `upgrade-journal.json` `phase=preparing`，`attempt += 1` 并持久化；copy/migrate/verify 更新 `copying/migrating/verifying`；切换前写 `switching`，成功后 `switched`/`done`。
- Given 升级期间，Then `upgrade-status.json` 原子写，字段含 operation/from_schema/to_schema/phase/db_index/total_dbs/attempts/last_error/started_at/updated_at/old_generation/new_generation；copy/migrate/verify 至少每 30–60s 心跳；终态 done/failed 保留；last_error 脱敏（绝对数据目录替换为 `<data_dir>`，不含密钥）。
- Given 在 `preparing/copying/migrating/verifying` 崩溃，When 重启，Then staging 删除/quarantine，journal `failed`，attempt 保留，旧 generation 不变。
- Given 在 `staged` 崩溃且 staging 存在，Then `verify_generation_dir` 通过则重试提交；失败则 quarantine、journal failed、旧 generation 保留。
- Given 在 `switching` 崩溃（rename 前/后、CURRENT 前/后），Then 按 ADR-042 §4.6 全窗口恢复：staging/final 校验后重试 rename/CURRENT，或补写 CURRENT，或完成旧 generation 改名。
- Given `switched`/`done` 残留，Then 完成旧 generation 改名/清理并收尾 journal；`done + CURRENT 旧` 删除未引用新 generation，保留旧。
- Given 任一恢复分支，Then 不删除 attempt；只有成功 `done` 或 `--retry-upgrade` 清零；`abandoned=true` 仅在 attempt>=3 的 gate 退出时设置。
- Given 未知 Incomplete/不一致，Then 保留 CURRENT/journal/目录 fail-closed，不猜测、不自动删除。

### DoD 4：attempt gate、错误映射、重试与审计

- Given journal `failed` 且 `attempt>=3`，current 为 `SchemaOlder`，启动参数无 `--retry-upgrade`，Then detect 后、S 前写 journal `phase=failed/abandoned=true/abandoned_at` 与 status failed，返回 `BootstrapError::MigrationFailed`：`IpcErrorCode=migration_failed`、`business_code=None`、exit 23、首帧 `details.phase/reason/attempt`。
- Given `Ready`/`SchemaNewer`/`Mixed`，Then 不应用 attempt gate；`Ready` 清理/忽略旧 upgrade journal。
- Given `--stdio --retry-upgrade`，Then 在 journal 恢复前重置 failed/abandoned/attempt 与 status attempts；不删除 `switching` journal；随后恢复/重试。
- Given 升级成功，Then 核心可写后写 `system.upgrade` 审计（actor=system，result=completed，detail 含 from/to schema、generation、attempt、phase，不含密钥）；写失败只告警不阻断启动。
- Given 升级失败，Then 本次只写 status/journal/日志；下一次可服务启动补写 `system.upgrade`（failed）后清理失败状态；attempt gate 退出至少写日志/status。
- Given Electron 收到首帧 `migration_failed`/`details.phase`，Then `startup.ts` 映射 `ShellFatalReason=upgrade_failed` 并保留 phase/logPath；schema too old/new 映射对应 reason。

### DoD 5：providers / provider_models / Keychain

- Given 升级前已有 provider/provider_model 行（ID、enabled、模型、`api_key_ref=keychain://...`），When v14→v15，Then 所有既有行原值不变；仅允许 0015 新增内置 OpenCode Go 行。
- Given 升级，Then 不读写/删除 OS Keychain；密钥引用保持 `keychain://aether/provider/<id>`；升级失败不得清理 Keychain。

### DoD 6：空间、清理与崩溃注入

- Given `target=generation_live_bytes(db+wal)`，Then `temp=max(64MiB,10%)`、`growth=max(64MiB,10%)`、`required=target+temp+growth`；初始与每库复制前后检查；不足返回 `MigrationFailed`（phase=copying，reason=insufficient_space），删除/quarantine staging，旧 generation 不变。
- Given `.pre-upgrade-*`，Then 始终保留最新一份；出现更新的一份后才清理旧的一份；其他 `.pre-*` 按目录名时间戳保留 7 天；无法解析时间戳的 `.failed-*` 不自动删除（记录告警）。
- Given Incomplete，Then 只有 upgrade journal 为 terminal（done/failed）且 `abandoned=true`、非 CURRENT、未被任何 journal/marker/recovery 引用才可清理；未知 Incomplete fail-closed。
- Given upgrade/restore v2/import journal、rollback marker、upgrade recovery 任一引用，Then 清理/`list_generations`/`cleanup_unreferenced_staging` 一律跳过。
- Given 启动，Then 清理 `CURRENT.tmp-*` 与空 `staging/upgrade-*` 父目录；清理失败只告警。
- Given 崩溃注入覆盖 `preparing/copying/migrating/verifying/staged/switching/switched/done`，When 重启，Then 完成切换或旧 generation 完整；attempt 不丢；无不可清理 Incomplete。

## 3. 实施拆分（同一任务内）

1. `aether-store`：新增 `upgrade.rs`（SchemaPolicy/detect/verify/journal/status/recover/run/space）、扩展 `layout.rs`（staging kind=upgrade、refs、cleanup、invariants-at-path、commit 校验）、`error.rs`、`lib.rs`。
2. `aether-daemon`：bootstrap 插入 detect/gate/S/retry 与错误映射；CLI `--retry-upgrade`；首帧 details；HELP/退出码。
3. `aether-rpc`：新增 `bootstrap_failure_with_details`（保持原函数不变）。
4. `aether-app`：boot 读取 upgrade-status 并写 `system.upgrade` 审计；纯记录构造函数可单测。
5. Electron：`startup.ts` 新增 `upgrade_failed`/`schema_too_old`/`schema_too_new` 映射；`startup.test.ts` 断言。
6. `scripts/ci/verify-m13-01.mjs` + `package.json` `verify:m13-01`：静态契约（命令 87/业务码 35/设置键 11/迁移 15/事件集合/无 TEST_FLOOR 泄漏）与测试入口。
7. 证据：`docs/M13-01-证据.md`（DoD 表、git diff --stat、故障注入、平台说明、未决风险）。

## 4. 验证命令（低内存口径）

```powershell
$env:CARGO_BUILD_JOBS = "1"
$env:CARGO_PROFILE_TEST_DEBUG = "0"
$env:CARGO_PROFILE_TEST_CODEGEN_UNITS = "1"
$env:CARGO_INCREMENTAL = "0"

cargo test -p aether-store --test m13_01_upgrade -j 1 -- --test-threads=1
cargo test -p aether-store --lib upgrade -j 1 -- --test-threads=1
cargo test -p aether-daemon --test m13_01_bootstrap -j 1 -- --test-threads=1
cargo test -p aether-daemon --lib -j 1 -- --test-threads=1
cargo test -p aether-rpc --lib -j 1 -- --test-threads=1
cargo test -p aether-app --lib -j 1 -- --test-threads=1
pnpm --filter @aether/desktop test -- startup.test.ts
cargo check --workspace
cargo clippy --workspace -- -D warnings
cargo deny check
pnpm --filter @aether/protocol check
pnpm verify:error-codes
pnpm verify:m9-01-baseline
pnpm verify:m13-01
```

## 5. 回退

- 代码回退：撤销 M13-01 提交/补丁，恢复旧 bootstrap 预检路径与 `MIN_SUPPORTED_SCHEMA` 行为。
- 数据回退：不删除任何旧 generation；不自动改 CURRENT；升级失败保留旧 generation。M13-02 的 `--rollback-generation` 未实施前，用户仍可安装旧程序打开旧 generation（`CURRENT` 未切换时）。
- 迁移/契约：0001–0015 不变；命令/事件/业务码/设置键不变。

## 6. 未决/转交

- M13-02：restore v2、rollback marker、`upgrade-recovery.json` 写入、import post-preflight。
- M13-03：Electron 维护页/rollback 页 >10s、跨平台矩阵、真实升级、断电 best-effort、M11-01 §5 关闭。
