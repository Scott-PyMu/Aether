# ADR-044-I6a spec：20 任务试点台账（记录 + 校验）

| 项 | 内容 |
|---|---|
| task_id | `ADR-044-I6a` |
| 父项 | ADR-044 I6（20 任务试点 + 指标基线 + 复盘） |
| 日期 | 2026-12-06 |
| tier | **L2**（`docs/自动化开发流程.md`、`package.json`、`scripts/ci/**`；台账本身 docs/ops） |
| 批准 | 用户 2026-12-06 选择「开始 I6 试点台账（推荐）」 |

## 目标

建立 I6 的 20 任务试点台账：

1. `docs/ops/pilot-ledger.json`：20 条任务记录（ADR-044 I1–I8a + M13-01/02/03），字段包含 task_id/date/tier/merge_commit/evidence/checks/revert/escape/human_minutes/cost。
2. `scripts/ci/pilot-ledger.mjs --check`：校验 schema、task_id 唯一、记录数 ≥20、必填字段；不要求指标已完成，显式记录 `metrics_status=incomplete`。
3. `verify:adr-044-pilot` 接入 `verify:adr-044` 聚合；registry 132 entries。
4. `docs/automation` 政策 §11 I6 行记录 I6a 状态；**不**声称 I6 完成。

## 非目标

- **不**伪造人工时间/逃逸/revert/成本数字；未测项写 `null` + `status=not_measured`。
- **不**执行 20 任务复盘；`review.after_task_20.status=pending`。
- **不**声称达到 30 次零 revert / 夜间 green 等发布阈值。
- **不**改产品代码/命令面/事件/迁移/生成物。
- **不**替代 I4 的 nightly/macOS 证据或 I7 的 attestation。

## Given / When / Then

1. Given pilot ledger，When `node scripts/ci/pilot-ledger.mjs --check`，Then 20 条唯一记录、必填字段齐全、`metrics_status=incomplete` 时 PASS。
2. Given 某条缺 merge_commit/owner/date，When check，Then FAIL。
3. Given `metrics_status=complete` 但 human_minutes.samples <20，When check，Then FAIL。
4. Given 查看 ledger，When 读取 baseline，Then 人工时间/逃逸/成本明确标 `not_measured`，revert 已知 0 但标 `partial`。
5. Given `pnpm verify:adr-044`，When 运行，Then registry 132 entries + pilot check PASS。

## 影响面

| 文件 | 变更 |
|---|---|
| `docs/ops/pilot-ledger.json` | 20 条任务记录 + baseline 缺口 |
| `scripts/ci/pilot-ledger.mjs` | 静态校验 |
| `package.json` / `docs/ops/verify-registry.json` | `verify:adr-044-pilot` 接入聚合（132 entries） |
| `docs/自动化开发流程.md` | I6 行状态 |
| `docs/evidence/ADR-044-I6a/**`、`docs/ADR-044-I6a-证据.md` | spec/approval/证据 |

## 测试计划

| 层 | 命令 / 检查 |
|---|---|
| ledger | `node scripts/ci/pilot-ledger.mjs --check` |
| 负例 | 缺字段/重复 id/`complete` 但样本不足 → exit 1 |
| 聚合 | `pnpm verify:adr-044`（132 registry entries） |
| JSON | `node -e "JSON.parse(...)"` |

## 回滚

- 删除 pilot ledger/checker/证据；
- 从 package/registry 移除 `verify:adr-044-pilot`；
- 恢复 I6 政策行；
- 不影响产品代码/迁移/生成物。

## 证据路径

- `docs/evidence/ADR-044-I6a/spec.md`
- `docs/evidence/ADR-044-I6a/approval.json`
- `docs/ADR-044-I6a-证据.md`
- `docs/ops/pilot-ledger.json`
