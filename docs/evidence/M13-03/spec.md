# M13-03 Spec：ADR-042 §8 验收、Electron/UI 与证据

```yaml
task_id: M13-03
goal: >
  完成 ADR-042 v0.7 §8 1–18 的验收编排与证据：升级/跨版本恢复/崩溃矩阵/空间/WAL/
  providers/keys/rollback/清理/首启/外部数据/契约/审计；实现 Electron 维护态
  >10s 不杀与 rollback/失败页面映射；执行 Windows 回退演练并记录跨平台 CI 结果；
  归档 M13-01/02/03 证据与发布清单，关闭 M11-01 §5。
non_goals:
  - 修改 ADR-042 决策/命令面/事件/业务码/设置键/迁移/UI-UX 锚点
  - 提供破坏性 reset、运行时降级、v13 及更早搬迁、布局切换
  - macOS 签名/公证发布（人工授权）；外部 CI 基础设施故障修复
impact:
  surfaces:
    - Electron startup/maintenance/fatal UI
    - aether-store/aether-app/aether-daemon 验收测试与证据
    - .github/workflows（M13 跨平台测试 job）
    - docs/evidence + docs/M13-03-证据.md + 发布清单
  tier_candidates: [L2]
  frozen_paths_touched:
    - apps/desktop/electron/**
    - package.json（verify:m13-02/03）
    - .github/workflows/**
  non_frozen_paths_touched:
    - crates/aether-*/tests/**
    - docs/P2-架构迁移-实施计划与验收标准.md
test_plan:
  unit:
    - maintenance status reader/heartbeat/stale/grace、rollback marker/失败原因映射
    - startup.ts 维护态不计 10s 硬超时；普通启动仍 10s
  integration:
    - crates/aether-store/tests/m13_03_acceptance.rs（§8 1–18 合成/回归）
    - crates/aether-app/tests/m13_03_rollback_drill.rs
    - crates/aether-daemon/tests/m13_03_crash_matrix.rs（phase 崩溃/重启）
  e2e:
    - Electron mock daemon：维护态 >10s 不杀、rollback/restore/import 失败页
  real_adapter: none
rollback: >
  按 M13-01/02 任务回退；不得以部分完成宣称 ADR-042 验收；保留旧 generation/证据。
evidence: docs/evidence/M13-03/{spec.md,approval.json,run.log} + docs/M13-03-证据.md + docs/M13-03-发布清单.md
```

## 1. 验收范围（ADR-042 §8 1–18）

1. 真实/合成升级：v14→v15 夹具（首发前）、floor→current 回归项；行数/哈希/关键表；FreshInstall。
2. 进程/phase 崩溃注入：preparing/copying/migrating/verifying/staged/switching/switched/done；copy/每 DB/清单/sidecar/journal/rename/CURRENT/旧改名；attempt/abandoned/Incomplete。
3. 混合/不连续 schema fail-closed。
4. SafeMode/WAL/复制：quick_check 失败不当成功；只允许 VACUUM INTO；热 WAL 先恢复/拒绝；Windows/macOS/Linux 关闭连接后 rename。
5. providers/keys 不变。
6. 旧备份恢复 floor..program；低于 floor/高于 program 拒绝保留；同 schema；命令只 stage；v2 journal。
7. 跨版本 restore journal：v14 program + v15 restore、current > program、v15 program + v14 restore；v1 legacy；min_reader。
8. pending restore/import 无死锁/旧 schema bypass/错改名。
9. 导入：S 后构建；9 库 program；post-preflight；失败回退 `.pre-import-*`；audit 口径。
10. 回退演练：升级→失败→`--rollback-generation`→marker pending/committed 崩溃窗口→旧版本打开旧 generation；rename 失败兜底；marker 阻止自动升级；release。
11. Electron/状态：S/restore/import >10s 不被 10s 杀；无状态普通启动仍 10s；rollback 页；心跳/进度/失败/重试/日志/退出；stale 5min；switching 前退出取消。
12. 清理/空间：`.pre-upgrade`/7 天/Incomplete/引用；CURRENT.tmp；空间公式/大 WAL。
13. 首启检查：ADR-040 全量；health v2；clean_start_count 清零。
14. generation 外数据：attachments/artifacts/logs/backups 不被移动/删除。
15. 契约：命令 87/业务码 35/设置键 11/迁移 0001–0015/事件；verify 脚本。
16. M11-01 §5：证据归档后关闭；发布清单包含批准包。
17. 审计：成功/失败 `system.upgrade`；失败补写；gate 日志/status。
18. 断电：诊断/最佳努力，不声称硬保证。

## 2. Electron/UI 实现口径（UI-UX v0.23）

- 新增 main 进程维护状态读取（`upgrade-status.json`/`rollback-marker.json`）：
  - 活跃 phase 且 updated_at 在 5min 内：S-00 维护态 `data-status="maintenance"`、`data-operation`、`data-phase`、`data-db-index`、`data-db-total`；**不使用 10s 硬超时**，不杀 daemon。
  - 无状态/无 marker：普通启动仍 10s 硬超时。
  - status 缺失/损坏但进程存活：10s grace；仍无则显示启动中/无响应，不自动杀。
  - updated_at 超过 300s：显示“升级/恢复无响应”+重试/日志/退出，不自动杀。
  - rollback marker：S-12 `data-reason="rollback_active"`/`data-status="rollback_active"`；不按 10s 杀。
  - 升级/恢复/导入失败：S-12 `upgrade_failed|restore_failed|import_failed`；重试/日志/退出。
  - 上述优先复用 `shell-fatal-*` testid；锚点 29/testid 18 不变。
- 维护页属性通过启动页 DOM 更新（`startup.html` 无脚本，使用 main `executeJavaScript` 或等效），Playwright/单测覆盖。
- 跨平台：
  - Windows 本机执行全量任务测试/回退演练。
  - `.github/workflows/ci.yml` 增加 M13 store/daemon M13 测试矩阵（windows/ubuntu/macos）；记录运行结果。若外部 CI 不可用，证据标记为“未执行/阻断”，不伪造通过。

## 3. 验收执行与证据

- `cargo test --workspace`、`clippy --workspace -- -D warnings`、`cargo deny check`；
  `pnpm -r test`、`typecheck`、`build`；`pnpm verify:error-codes`、`protocol check`、
  `verify:m9-01-baseline`、`verify:m13-01/02/03`。
- 回退演练：合成升级→注入失败→`--rollback-generation`→旧版本打开旧 generation→`--release-rollback`。
- 证据：`docs/M13-01-证据.md`/`M13-02-证据.md`/`M13-03-证据.md`（含 `git diff --stat`、§8 1–18 表、故障注入、跨平台、未决风险）；`docs/M13-03-发布清单.md`；M11-01 §5 关闭记录。
- 回退：按 M13-01/02 任务回退；不得以部分完成宣称 ADR-042 验收。
