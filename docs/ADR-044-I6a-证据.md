# ADR-044-I6a 证据（20 任务试点台账）

| 项 | 内容 |
|---|---|
| 任务 | **ADR-044-I6a**（I6 第一增量） |
| 日期 | 2026-12-06 |
| 层级 | **L2**（policy/package/CI scripts；台账 docs/ops） |
| 工作区 | `adr-044-i6-pilot` worktree（基于 main `2611eb7`） |
| 批准 | 用户 2026-12-06 选择「开始 I6 试点台账（推荐）」；spec/approval 见 `docs/evidence/ADR-044-I6a/` |

## 1. 已交付

| 文件 | 说明 |
|---|---|
| `docs/ops/pilot-ledger.json` | 20 条任务记录（ADR-044 I1–I8a + M13-01/02/03）；baseline 缺口显式记录 |
| `scripts/ci/pilot-ledger.mjs` | `--check [--file]`；schema/唯一 id/20 条/必填字段/complete 样本门槛 |
| `package.json` / `docs/ops/verify-registry.json` | `verify:adr-044-pilot` 接入 `verify:adr-044` 聚合；registry 132 entries |
| `docs/自动化开发流程.md` | I6 行记录 I6a 已建立、I6 未完成 |
| `docs/evidence/ADR-044-I6a/**`、本文件 | spec/approval/证据 |

## 2. 台账概况

- `target_tasks: 20`
- `completed_task_records: 20`
- `metrics_status: incomplete`

20 条记录：

```text
ADR-044-I1, I2, I3a, I3b, I3c, I3d,
I4a, I4b, I4c, I4c-Stage1, I4d, I4e, I4-closeout, I5,
I7a, I7b, I8a,
M13-01, M13-02, M13-03
```

每条包含：task_id、日期、tier、merge commit、PR（如有）、evidence、checks、revert、escape、human_minutes、cost_usd、notes。

## 3. 基线状态（未伪造）

| 指标 | 状态 | 说明 |
|---|---|---|
| 人工时间 | `not_measured`（samples=0） | 需要 session/PR 时间戳；未回填 |
| 逃逸回归 | `not_measured` | 无已知归因逃逸；未做完整归因 |
| revert 率 | `partial`（known_reverts=0 / 20） | 已知无 revert；尚非统计有效基线 |
| 夜间 green | `partial` | 已知 macOS canary run 47629566442 success；全量夜间历史未汇总 |
| 成本 | `not_measured`（entries=0） | `docs/ops/cost-ledger.json` 仍为空 |
| 20 任务复盘 | `pending` | 未执行 |
| 50 任务复盘 | `not_started` | — |

## 4. 执行证据

### 4.1 正例

```text
$ node scripts/ci/pilot-ledger.mjs --check
[pilot-ledger] PASS entries=20 metrics_status=incomplete

$ pnpm verify:adr-044
[adr-044-registry] PASS 132 entries ({"gate":27,"nightly":101,"release":4,"retire":0})
[adr-044-pilot] PASS entries=20 metrics_status=incomplete
[adr-044-quarantine] PASS entries=0
（其余 tier/manifests/ignores/ratchets/metadata/scope/gate-needs/zero-test/coverage 全部 PASS）
```

### 4.2 负例

```text
missing_merge: exit=1
 - ADR-044-I1: missing merge_commit

duplicate_id: exit=1
 - ADR-044-I1: duplicate task_id

complete_without_samples: exit=1
 - metrics_status=complete requires human_minutes.samples >= target_tasks

too_few_entries: exit=1
 - entries 19 < target_tasks 20
```

## 5. I6 DoD 对照（I6a 增量）

| I6 DoD | 状态 |
|---|---|
| 20 个任务记录 | **完成（台账记录）**：20 条 |
| 人工时间基线 | **未完成**：samples=0，未回填 |
| 逃逸/revert 基线 | **部分**：revert 已知 0；逃逸未归因 |
| 成本基线 | **未完成**：cost ledger 为空 |
| 20 任务复盘 | **未完成**：pending |

## 6. 明确未完成

1. 回填人工时间（spec 确认 + 合并 + 升级响应）。
2. 记录 provider/CI 成本到 `docs/ops/cost-ledger.json`。
3. 执行第 20 任务复盘；第 50 任务后复盘。
4. 汇总夜间 green / 逃逸归因；不得把 infra 失败算 adapter 回归。
5. I6 完成前不得声称试点通过。

## 7. 回滚

- 删除 pilot ledger/checker/证据；
- 从 package/registry 移除 `verify:adr-044-pilot`；
- 恢复 I6 政策行；
- 不影响产品代码/迁移/生成物。

## 8. 下一步

1. 用 session/PR 时间戳回填人工时间；
2. 首次 beta/nightly 后填成本台账；
3. 第 20 任务复盘（记录结论 + 调整）；
4. 继续到第 50 任务后复盘；I8b（environment/second person）仍需用户决策。
