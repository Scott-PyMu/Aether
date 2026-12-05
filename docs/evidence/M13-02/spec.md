# M13-02 Spec：恢复/导入/回滚边界（ADR-042 v0.7）

```yaml
task_id: M13-02
goal: >
  完成 ADR-042 v0.7 的恢复/导入/回滚边界：restore-journal.v2 状态机、
  floor..program 旧备份恢复、pending restore→detect/S→pending import 顺序、
  --rollback-generation/rollback-marker/--release-rollback、upgrade-recovery、
  import journal 保留到 post-preflight 并在失败时回退 CURRENT。
non_goals:
  - M13-03：ADR-042 §8 全量验收、Electron >10s 维护页、跨平台矩阵、回退演练证据、发布清单
  - v13 及更早/扁平单库搬迁；运行时降级；破坏性 reset；数据布局切换
  - 改变 IPC 命令 87 / 事件类型 / 业务码 35 / 设置键 11 / 迁移 0001–0015 / UI-UX 锚点 29
impact:
  surfaces:
    - aether-store 恢复/导入/journal/rollback 内部 API
    - aether-app backup/import 启动序列
    - aether-daemon bootstrap/CLI 维护开关
    - Electron startup 失败/维护原因映射
  tier_candidates: [L2]
  frozen_paths_touched:
    - crates/aether-store/src/**
    - apps/desktop/electron/startup.ts
    - package.json（仅 verify:m13-02）
  non_frozen_paths_touched:
    - crates/aether-app/src/{backup_control.rs,import_control.rs,boot.rs}
    - crates/aether-daemon/src/{bootstrap.rs,lib.rs,cli.rs,maintenance.rs}
    - docs/P2-架构迁移-实施计划与验收标准.md（进度）
    - docs/M13-02-证据.md
test_plan:
  unit:
    - restore v2 字段/phase/min_reader/v1 legacy/v1+v2 fail-closed
    - floor..program staging 迁移、shards.json 重写、hash 更新、低于 floor/高于 program 拒绝
    - pending restore→S→pending import 顺序；commit old_generation==CURRENT
    - rollback marker pending→committed、目标解析/歧义拒绝、startup gate、release
    - import post-preflight、失败回退 CURRENT 到 .pre-import-*、journal 保留/清理
  integration:
    - crates/aether-store/tests/m13_02_restore_import.rs
    - crates/aether-app/tests/m13_02_backup_import.rs
    - crates/aether-daemon/tests/m13_02_rollback.rs
  e2e: []
  real_adapter: none
rollback: >
  代码回退；保留旧 generation；不自动降级；不提供破坏性 reset；迁移文件不变。
evidence: docs/evidence/M13-02/{spec.md,approval.json,run.log} + docs/M13-02-证据.md
```

## 1. 关键口径

1. **restore v2**：新文件 `<data_dir>/restore-journal.v2.json`，字段至少：
   `v=2, kind="restore", backup_schema, created_by_app_version, min_reader_app_version, backup_manifest_sha256, old_generation, new_generation, shards_sha256, phase(staged|switching|switched|done|failed), requested_at`。
   新版本只写 v2；v1 `restore-journal.json` 仅 legacy 读取；v1+v2 同时存在 fail-closed。
2. **boot 顺序**：marker gate → retry reset → upgrade journal 恢复 → pending restore → detect → attempt gate → S → pending import → strict preflight。
3. **restore 范围**：`floor..program` 在 staging 上迁移 9 库到 program；重写 `shards.json`、更新/清空 v2 hash；`verify_generation_dir`；commit。低于 floor/高于 program 拒绝并保留 journal/staging。
4. **rollback**：`--rollback-generation <id>` 独立维护模式（A4+锁）；先写 marker pending，再 rename/CURRENT；marker pending→committed；启动 marker gate；`--release-rollback` 清 marker。目标只接受 `.pre-upgrade-*` 或 journal/status/upgrade-recovery 记录的 `generations/<old>`；歧义/未知 Incomplete 拒绝。
5. **upgrade-recovery**：`commit_staged_generation` 旧 generation 改名失败写 `upgrade-recovery.json`（v1：old_generation/reason/timestamp）；rollback 接受该记录。
6. **import**：S 之后执行；journal 保留到 post-preflight 成功；失败按 journal 回退 `CURRENT` 到 `.pre-import-*`，标记 job failed，current 不变。
7. 不新增 IPC 命令/事件/设置键/业务码/迁移；`--rollback-generation`/`--release-rollback`/`--retry-upgrade` 为 CLI 维护开关。

## 2. Given–When–Then

### DoD 1：restore v2 / floor..program

- Given `backup_restore` 命令，When staging 完成，Then 写 `restore-journal.v2.json`（phase=staged），不写 v1；返回 restart_required。
- Given v2 `min_reader_app_version > 当前 app_version`，When 启动，Then 保留 journal/staging，fail-closed 提示使用对应版本。
- Given v2 `backup_schema > program`，Then 保留 journal/staging，标记 backup_schema_too_new，不删除；启动失败/维护诊断。
- Given v2 `backup_schema < floor`，Then quarantine journal/staging 到 `.failed-restore-*`，保留现场；current 可启动时可继续。
- Given v2 `floor <= backup_schema <= program` 且 current schema <= program，Then staging 9 库迁移到 program、重写 manifest/hash、`verify_generation_dir`、commit；旧 generation 保留 `.pre-restore-*`。
- Given v1 `restore-journal.json`，Then legacy 读取/处理；v1+v2 同时存在 → fail-closed。

### DoD 2：pending restore→S→pending import

- Given v14 current + v15 restore staging，When 启动，Then restore 先迁移/校验/commit，随后 detect 看到 v15 Ready；不发生死锁或旧 schema bypass。
- Given restore/S 改变 CURRENT 后，Then `commit_staged_generation` 对旧 journal 的 `old_generation != CURRENT` 拒绝（CURRENT 缺失的 T9 恢复允许写新 CURRENT）。
- Given pending import 与 pending restore 同时存在，Then restore 先处理；import 在 S 之后构建 staging；成功/失败均不覆盖未处理 restore。
- Given `--retry-upgrade`，Then 只重置 upgrade attempt，不影响 restore/import journal。

### DoD 3：rollback / marker / release

- Given `--rollback-generation <id>`，Then 取数据目录/A4/`DataDirLock`；目标 `.pre-upgrade-*` 唯一或 journal/status/recovery 记录的 `generations/<old>`；`verify_generation_dir(Any)`。
- Given 目标有效，Then 先写 `rollback-marker.json` v1 pending（target_path/target_kind），再 rename/CURRENT/失效 sidecar，最后 committed；清理 upgrade journal/status/recovery。
- Given marker pending 后崩溃，When 重启，Then marker gate 在 restore/detect/S 前完成或校验回退；无效目标 fail-closed 保留现场。
- Given marker committed，Then 启动不自动 S，显示 rollback 状态；`--release-rollback` 清 marker 后恢复自动升级。
- Given 多份同 id/不同 kind、目标为未知 Incomplete/当前/新 journal 引用，Then 拒绝歧义，保留现场。
- Given `commit_staged_generation` 旧 generation 改名失败，Then 写 `upgrade-recovery.json`；rollback 接受 `generations/<old>` 兜底。

### DoD 4：import post-preflight

- Given 导入 commit 成功，Then 不立即删除 import journal；执行 `preflight_generation_no_recover`（9 库 program/checksum/invariants）。
- Given post-preflight 失败，Then 按 journal 将 `CURRENT` 回退到 `.pre-import-*`（或记录的 `generations/<old>`），恢复 sidecar/清理 staging，标记 job failed；current 不变。
- Given post-preflight 成功，Then 删除 journal/清理 staging，job completed，写 import 审计。
- Given 导入过程中 crash，Then 重启按 journal/pending 状态机处理，不自动重放已失败作业。

## 3. 验证与回退

- 测试：store `m13_02_restore_import`、app `m13_02_backup_import`、daemon `m13_02_rollback`；全量 `cargo test --workspace`/clippy/deny；协议/错误码/baseline。
- 回退：代码回退；旧 generation/journal/staging 保留；不自动降级；不提供 reset。
- M13-03 承接：§8 全量验收、Electron 维护/rollback 页面、跨平台、真实回退演练、发布清单。
