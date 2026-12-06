# ADR-044-I7b spec：branch protection 快照 + server-side attestation + audit/revert plan

| 项 | 内容 |
|---|---|
| task_id | `ADR-044-I7b` |
| 父项 | ADR-044 I7（M10 冻结基线 + merge trust/audit + server-side attestation） |
| 日期 | 2026-12-06 |
| tier | **L2**（`docs/ops/**`、`scripts/ci/**`、`package.json`、`.github/workflows/**`） |
| 批准 | 用户 2026-12-06 选择「先做 I7b 代码与快照（推荐）」 |

## 目标

完成 I7 第二增量的可执行部分：

1. **branch protection 快照**：通过 GitHub API 记录 `main` 当前保护状态到 `docs/ops/branch-protection.json`；当前实测为 `404 Branch not protected`，快照必须如实记录 `protected=false`，不擅自启用保护。
2. **server-side attestation 校验**：新增 `scripts/ci/verify-attestation.mjs`，用 GitHub API 的 PR author/head SHA/commit 时间/check runs 校验 `docs/evidence/<task_id>/verifier-attestation.json`，不信任本地日期/自写模型字段；L0 仍不可用。
3. **audit query**：新增 `scripts/ci/audit-query.mjs`，输出 task → spec hash → PR → checks → merge 的审计链快照。
4. **revert plan**：新增 `scripts/ci/revert-plan.mjs` 的 **dry-run** 计划；不自动执行 revert（L0 自动合并仍关闭，无自动触发源）。
5. **手动 workflow**：新增 `attestation.yml`（`workflow_dispatch` only），可手动对指定 PR 运行 attestation 校验或 audit query。
6. 更新 I7b 证据/流程状态；L0 自动合并保持关闭。

## 非目标

- **不**启用 branch protection；快照只记录当前状态（protected=false）。启用/规则变更需用户单独确认。
- **不**开启 L0 自动合并；I7 全部完成前保持关闭。
- **不**自动执行 revert；只输出计划/命令，人工确认后执行。
- **不**改命令面、事件、错误码、设置键、迁移、生成物、产品运行时代码。
- **不**新增依赖；脚本只用 Node 内置 `fetch`/`fs`/`crypto`。
- **不**把 attestation/audit 设为 PR required check；它们需要 token/手动参数。

## Given / When / Then

1. Given `main` 当前无 branch protection，When `node scripts/ci/branch-protection.mjs --write`，Then `docs/ops/branch-protection.json` 记录 `protected=false`、`status=404`、`captured_at`、`source`。
2. Given 快照已写入，When `node scripts/ci/branch-protection.mjs --check`，Then 与 live GitHub API 一致；漂移失败。
3. Given PR 有 `verifier-attestation.json`，When `verify-attestation.mjs --pr N --task-id X`，Then 校验 PR author/head SHA/spec sha256/test commit URL/check runs 与 GitHub 服务端数据一致；不一致失败。
4. Given attestation 的 author/head/spec hash 被篡改，When 校验，Then 失败并指出字段。
5. Given 已合并 PR，When `audit-query.mjs --pr N --task-id X`，Then 输出 PR/merge/check/evidence 的审计链 JSON。
6. Given 已合并 PR，When `revert-plan.mjs --pr N --task-id X`（默认 dry-run），Then 输出 revert 分支/命令/PR 计划，不修改远端。
7. Given L0 自动合并仍关闭，When 读取 attestation 输出，Then `l0_eligible=false`，不得据此自动合并。

## 影响面

| 文件 | 变更 |
|---|---|
| `docs/ops/branch-protection.json` | 新增 main 保护状态快照（protected=false） |
| `docs/ops/verifier-attestation.schema.json` | 新增 attestation 机器可读 schema |
| `scripts/ci/branch-protection.mjs` | `--write`/`--check`，GitHub API，无 token fail-closed |
| `scripts/ci/verify-attestation.mjs` | server-side attestation 校验；`--attestation-file` 供测试 |
| `scripts/ci/audit-query.mjs` | 审计链查询 |
| `scripts/ci/revert-plan.mjs` | revert dry-run 计划 |
| `package.json` | `ops:branch-protection`/`ops:attestation`/`ops:audit`/`ops:revert-plan`（不加入 `verify:adr-044` 聚合） |
| `.github/workflows/attestation.yml` | `workflow_dispatch` 手动校验/审计 |
| `docs/自动化开发流程.md` | I7 行记录 I7b 状态；L0 仍关闭 |
| `docs/evidence/ADR-044-I7b/**`、`docs/ADR-044-I7b-证据.md` | spec/approval/证据 |

## 测试计划

| 层 | 命令 / 检查 |
|---|---|
| branch protection | `node scripts/ci/branch-protection.mjs --write`；`--check` |
| attestation 正例 | 用 PR #4 + 临时 attestation 运行 `verify-attestation.mjs`，期望 PASS |
| attestation 负例 | 篡改 author/head/spec hash，期望 FAIL |
| audit | `node scripts/ci/audit-query.mjs --pr 4 --task-id ADR-044-I4e`，输出审计链 |
| revert plan | `node scripts/ci/revert-plan.mjs --pr 4 --task-id ADR-044-I4e`，dry-run 无远端修改 |
| 仓库门禁 | `pnpm verify:adr-044`（不应因新增 ops 脚本改变 130 registry entries） |
| CI 语法 | `python -c "import yaml; yaml.safe_load(open('.github/workflows/attestation.yml', encoding='utf-8'))"` |

## 回滚

- 删除新增脚本/快照/schema/workflow/证据；
- 删除 `package.json` 的 `ops:*` 脚本；
- 恢复 `docs/自动化开发流程.md` I7 行；
- 不影响产品代码/命令面/迁移/生成物；L0 仍关闭。

## 证据路径

- `docs/evidence/ADR-044-I7b/spec.md`
- `docs/evidence/ADR-044-I7b/approval.json`
- `docs/ADR-044-I7b-证据.md`
- `docs/ops/branch-protection.json`
