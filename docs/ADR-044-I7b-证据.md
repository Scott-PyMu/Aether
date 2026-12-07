# ADR-044-I7b 证据（branch protection 快照 + server-side attestation + audit/revert plan）

> **历史注记（2026-12-07）**：ADR-044 v1.1 已将“第二人”从 stable 硬阻断降为推荐；本文件保留 I7b 当时（v1.0）状态。

| 项 | 内容 |
|---|---|
| 任务 | **ADR-044-I7b**（I7 第二增量） |
| 日期 | 2026-12-06 |
| 层级 | **L2**（`docs/ops/**`、`scripts/ci/**`、`package.json`、`.github/workflows/**`） |
| 工作区 | `adr-044-i7b-trust` worktree（基于 main `8d7634f`） |
| 批准 | 用户 2026-12-06 选择「先做 I7b 代码与快照（推荐）」；spec/approval 见 `docs/evidence/ADR-044-I7b/` |

## 1. 已交付

| 文件 | 说明 |
|---|---|
| `docs/ops/branch-protection.json` | main 当前保护状态快照：`protected=false`、`status=404`、`captured_at=2026-12-06T09:18:07.977Z` |
| `docs/ops/verifier-attestation.schema.json` | attestation 机器可读 schema（task/PR/head/spec/test commit/verifier 字段） |
| `scripts/ci/branch-protection.mjs` | `--write`/`--check`；GitHub API；404 如实记录 protected=false；无 token fail-closed |
| `scripts/ci/verify-attestation.mjs` | 用 GitHub 服务端 PR author/head SHA/commit 时间/check runs 校验 attestation；`--require-green-checks`；`l0_eligible=false` |
| `scripts/ci/audit-query.mjs` | task → spec hash → PR → checks → merge 审计链；本地 evidence 哈希；revert 搜索 |
| `scripts/ci/revert-plan.mjs` | revert dry-run 计划；`--execute` 显式禁用（L0 自动合并仍关闭） |
| `.github/workflows/attestation.yml` | `workflow_dispatch` only；verify/audit/revert-plan 三种模式 |
| `package.json` | `ops:branch-protection` / `ops:attestation` / `ops:audit` / `ops:revert-plan`（不加入 `verify:adr-044` 聚合） |
| `docs/自动化开发流程.md` | I7 行记录 I7b 状态；L0 仍关闭 |

## 2. 执行证据

### 2.1 branch protection 快照

```text
$ node scripts/ci/branch-protection.mjs --write
[branch-protection] wrote docs\ops\branch-protection.json protected=false status=404

$ node scripts/ci/branch-protection.mjs --check
[branch-protection] PASS protected=false status=404 repo=Scott-PyMu/Aether branch=main
```

快照要点：

- `protected: false`
- `status: 404`
- `source: GitHub REST /repos/Scott-PyMu/Aether/branches/main/protection`
- `required_status_checks`: strict=false / contexts=[] / checks=[]
- `required_pull_request_reviews: null`
- `enforce_admins: false`
- `allow_force_pushes: false` / `allow_deletions: false`

**结论：main 当前没有 branch protection；I7b 只记录事实，未擅自启用。**

### 2.2 server-side attestation 正例

用 PR #4（I4e，已合并）和临时 attestation 文件验证：

```text
$ node scripts/ci/verify-attestation.mjs --pr 4 --task-id ADR-044-I4e \
    --attestation-file .../attestation-pr4.json --require-green-checks
[attestation] PASS task=ADR-044-I4e pr=#4 author=Scott-PyMu head=3c19fef87206 checks=35 l0_eligible=false
```

校验项：

- `pr_author=Scott-PyMu` 与 GitHub PR author 一致；
- `head_commit=3c19fef...` 与 PR head 一致；
- `spec_sha256` 与 PR head 的 `docs/evidence/ADR-044-I4e/spec.md` 一致；
- `test_commit` 存在且可从 PR head 到达；
- 35 个 check runs 全部 success/skipped；
- `l0_eligible=false`（L0 仍关闭）。

### 2.3 server-side attestation 负例

```text
wrong_author: exit=1
 - pr_author: not-the-author

wrong_head: exit=1
 - head_commit: 0000000000000000000000000000000000000000

wrong_spec: exit=1
 - spec_sha256: expected 33b79fd0... actual 00000000...
```

证明 verifier 不信任自写字段，author/head/spec hash 任一被篡改即失败。

### 2.4 audit query

```text
$ node scripts/ci/audit-query.mjs --pr 4 --task-id ADR-044-I4e --out .../audit-pr4.json
[audit] wrote .../audit-pr4.json ok=true
```

输出包含：

- PR #4 author=`Scott-PyMu`，merged=true，merge commit `ea604eb...`；
- spec `docs/evidence/ADR-044-I4e/spec.md` sha256 `33b79fd0...`；
- evidence `approval.json`/`spec.md` 哈希；
- checks total=35 / failed=0 / pending=0；
- audit chain：task → spec → PR → checks → merge → reverts(0)。

### 2.5 revert plan（dry-run）

```text
$ node scripts/ci/revert-plan.mjs --pr 4 --task-id ADR-044-I4e
{
  "schema": "aether.revert-plan.v1",
  "branch": "revert/ADR-044-I4e-ea604eb172cf",
  "execute": false,
  "safety": "L0 auto-merge is off; this is a plan only...",
  "steps": [
    "git fetch origin main",
    "git switch -c revert/ADR-044-I4e-ea604eb172cf origin/main",
    "git revert -m 1 ea604eb172cf... --no-edit",
    "git push -u origin revert/ADR-044-I4e-ea604eb172cf",
    "Create a PR ..."
  ]
}
```

`--execute` 显式拒绝：L0 自动合并关闭，禁止自动 revert。

### 2.6 仓库门禁 / 语法

```text
$ node --check scripts/ci/branch-protection.mjs
$ node --check scripts/ci/verify-attestation.mjs
$ node --check scripts/ci/audit-query.mjs
$ node --check scripts/ci/revert-plan.mjs
（无输出）

$ python -c "import yaml; yaml.safe_load(open('.github/workflows/attestation.yml', encoding='utf-8')); print('attestation.yml YAML OK')"
attestation.yml YAML OK

$ pnpm verify:adr-044
[adr-044-registry] PASS 130 entries ({"gate":25,"nightly":101,"release":4,"retire":0})
（其余 tier/manifests/ignores/ratchets/metadata/scope/gate-needs/zero-test/coverage 全部 PASS）
```

## 3. I7 DoD 对照（I7b 增量）

| I7 DoD | 状态 |
|---|---|
| M10 漂移重录 | **完成（I7a）** |
| `verify-m10-00` 版本头/接线 | **完成（I7a）** |
| branch protection 快照 | **完成**：`protected=false`，main 当前无保护 |
| GitHub 服务端 attestation | **校验器完成**：author/head/spec/test commit/check runs 锚定 GitHub API；L0 仍不可用 |
| L0 自动合开门 | **保持关闭**（I7 未全部完成 + 信任阈值未满足） |
| auto-revert/audit query | **audit query 完成；revert 为 dry-run 计划，执行禁用** |

## 4. 明确未完成 / 边界

1. **branch protection 未启用**：快照记录 `protected=false`；启用/required checks/reviewers 需用户单独确认。
2. **L0 自动合并仍关闭**：attestation 输出固定 `l0_eligible=false`；需 I7 完成 + 30 次零 revert + 夜间零逃逸 + 人工抽查。
3. **自动 revert 未启用**：只输出计划；L0 关闭期间无自动触发源。
4. **attestation 文件尚未成为 PR 必需项**：当前 PR 没有 `verifier-attestation.json`；工具为手动/后续接入。
5. **不同源验证**：本证据的正例是 fixture，不是独立 verifier attestation；真实任务需验证 agent 产出。

## 5. 回滚

- 删除新增脚本/快照/schema/workflow/证据；
- 删除 `package.json` 的 `ops:*` 脚本；
- 恢复 `docs/自动化开发流程.md` I7 行；
- 不影响产品代码/命令面/迁移/生成物；L0 仍关闭。

## 6. 下一步

1. 用户确认是否启用 branch protection（required checks/reviewers）；确认后 I7b 可补实际配置验证。
2. 在真实 L1/L2 任务中产出 `verifier-attestation.json`，用 `attestation.yml` 跑一次真实校验。
3. 完成 I7 信任阈值后再评估 L0；自动 revert 只在 L0 启用后接入。
4. I8（beta/runbook/environment reviewers/第二人/成本台账/quarantine）与 I6（20 任务试点）仍待做。
