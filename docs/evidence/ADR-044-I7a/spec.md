# ADR-044-I7a spec：M10 冻结基线重录 + verify:m10-00 版本头/CI 接线

| 项 | 内容 |
|---|---|
| task_id | `ADR-044-I7a` |
| 父项 | ADR-044 I7（M10 冻结基线重录 + merge trust/audit + server-side attestation） |
| 日期 | 2026-12-06 |
| tier | **L2**（`docs/M10-文档冻结清单.json`、`scripts/test/m10-00/**`、`.github/workflows/ci.yml`、`scripts/test/m10-13/**`） |
| 批准 | 用户 2026-12-06 在 OpenCode 选择「直接开始 I7a」 |

## 目标

完成 ADR-044 I7 的第一增量：

1. 把 M10 冻结清单从历史基线重录到当前文档版本：设计 `v1.39`、P2 `v0.18`、UI-UX `v0.23`。
2. 重录 README/AGENTS/设计/P2/UI-UX/ADR-039 的 SHA256，并统一哈希口径为 **UTF-8 + LF**，消除 Windows CRLF 工作区与 CI LF checkout 的差异。
3. 修改 `scripts/test/m10-00/verify-m10-00.mjs`：版本头从冻结清单读取，不再硬编码 `v1.36/v0.15/v0.21`；缺失本地受控文档时保持显式 SKIP。
4. 把 `pnpm verify:m10-00` 接入 PR 层 `m9-12-gates`，使冻结基线成为 gate 的一部分。
5. 调整 `scripts/test/m10-13/verify-m10-13.mjs` 的 live 冻结清单检查为版本格式/当前冻结版本，避免每次升版误报；历史归档清单保持不动。

## 非目标

- **不**实现 I7b：不生成 `docs/ops/branch-protection.json`，不实现 server-side attestation、auto-revert/audit query。
- **不**开启 L0 自动合并；I7 前保持关闭。
- **不**改产品代码、命令面、事件、业务码、设置键、迁移、`packages/protocol` 生成物。
- **不**重写 `docs/M10-13-归档清单.json` 的历史版本/哈希；历史归档保持 M10-13 当时状态。
- **不**修复 `verify:m10-13` 的全部历史漂移（缺失本地 evidence、归档哈希）；只保证其 live 冻结清单检查不再因 I7a 误报。
- **不**新增 GitHub 凭据或修改 branch protection。

## Given / When / Then

1. Given 当前本地文档（设计 v1.39 / P2 v0.18 / UI-UX v0.23）和 tracked 文档，When `pnpm verify:m10-00`，Then `526/526` 通过。
2. Given CI checkout 不含 `设计文档.md`/`AGENTS.md`，When `pnpm verify:m10-00`，Then 显式 SKIP 这两项并仍通过（472/472），不得误报或静默当作已校验。
3. Given Windows 工作区是 CRLF、CI checkout 是 LF，When 计算冻结哈希，Then 文本文档按 UTF-8+LF 规范化后得到同一哈希。
4. Given PR 修改命中 `m9-12-gates`，When CI 运行，Then `m9-12-gates` 执行 `pnpm verify:m10-00`。
5. Given 冻结清单版本升级，When 运行 `verify-m10-13`，Then live 冻结清单只校验版本格式/当前版本，不因 `v1.36` 硬编码误报。

## 影响面

| 文件 | 变更 |
|---|---|
| `docs/M10-文档冻结清单.json` | 版本字段、`hash_encoding: utf8-lf`、6 个漂移哈希、ADR-044-I7 amendment、`amended_at` |
| `docs/M10-文档冻结记录.md` | 状态/校验/基线说明 + 2026-12-06 I7 变更行 |
| `scripts/test/m10-00/verify-m10-00.mjs` | `hashArtifact` 规范化；版本格式/版本头动态校验 |
| `scripts/test/m10-13/verify-m10-13.mjs` | live 冻结清单版本检查改为格式/当前版本；历史归档检查保留 |
| `.github/workflows/ci.yml` | `m9-12-gates` 增加 `pnpm verify:m10-00` |
| `docs/ops/verify-registry.json` | `verify:m10-00` reason 改为已接入 PR gate |
| `docs/evidence/ADR-044-I7a/**`、`docs/ADR-044-I7a-证据.md` | spec/approval/证据 |

## 测试计划

| 层 | 命令 / 检查 |
|---|---|
| 冻结基线（本地） | `pnpm verify:m10-00` → 526/526 |
| 冻结基线（模拟 CI） | 临时移走 `设计文档.md`/`AGENTS.md` 后 `pnpm verify:m10-00` → 472/472 + 3 SKIP notes |
| 契约基线 | `pnpm verify:m9-01-baseline` → PASS |
| ADR-044 门禁 | `pnpm verify:adr-044` → PASS |
| 版本头依赖 | `node scripts/test/m10-13/verify-m10-13.mjs` 的冻结检查 → 版本格式 PASS；整体仍可能因历史 evidence/归档漂移失败（非本增量） |
| CI 语法 | `python -c "import yaml; yaml.safe_load(open('.github/workflows/ci.yml', encoding='utf-8'))"` |
| gate 覆盖 | `pnpm verify:adr-044-gate-needs` → PASS |

## 回滚

- 恢复 `docs/M10-文档冻结清单.json`/`docs/M10-文档冻结记录.md` 到 I7a 前版本；
- 恢复 `scripts/test/m10-00/verify-m10-00.mjs` 与 `scripts/test/m10-13/verify-m10-13.mjs`；
- 从 `m9-12-gates` 删除 `pnpm verify:m10-00`；
- 恢复 `docs/ops/verify-registry.json` 的 reason；
- 不影响产品契约/生成物/迁移；L0 自动合并仍关闭。

## 证据路径

- `docs/evidence/ADR-044-I7a/spec.md`（本文件）
- `docs/evidence/ADR-044-I7a/approval.json`
- `docs/ADR-044-I7a-证据.md`
