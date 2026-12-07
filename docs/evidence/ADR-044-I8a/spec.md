# ADR-044-I8a spec：beta 通道 + release runbook + 成本/隔离区台账

> **历史注记（2026-12-07）**：ADR-044 v1.1 已将“第二人”从 stable 硬阻断降为推荐；本 spec 保留 I8a 当时（v1.0）状态。

| 项 | 内容 |
|---|---|
| task_id | `ADR-044-I8a` |
| 父项 | ADR-044 I8（发布运营/bus factor） |
| 日期 | 2026-12-06 |
| tier | **L2**（`.github/workflows/**`、`package.json`、`scripts/ci/**`、`docs/自动化开发流程.md`） |
| 批准 | 用户 2026-12-06 选择「先做 I8a 本地部分（推荐）」 |

## 目标

完成 I8 的本地可落地部分：

1. **beta 通道**：新增 `.github/workflows/beta.yml`，每周 + 手动；复用 nightly（Mock UI + 真实 adapter），并加 Windows MSI / macOS DMG 安装器冒烟；无人工 gate，失败阻断发布。
2. **release runbook**：`docs/ops/release-runbook.md` + `.opencode/skills/release-runbook/SKILL.md`；覆盖 nightly/beta/stable、environment 审批、第二人阻断、回退、人工残差。
3. **成本台账**：`docs/ops/cost-ledger.json`（schema + 空 entries；只记录、不设硬上限）。
4. **quarantine registry**：`docs/ops/quarantine.json` + `scripts/ci/quarantine.mjs --check`（owner/expiry/reason；过期失败）；加入 `verify:adr-044` 聚合。
5. **release blockers**：`docs/ops/release-blockers.json` 记录 stable 当前阻断项（无第二人、environment 未验证、macOS 签名未配置、未演练）。
6. 更新 `docs/自动化开发流程.md` I8 状态；**不**声称 I8 完成。

## 非目标

- **不**配置 GitHub `environment: release` required reviewers（I8b，需要管理员/用户确认）。
- **不**指定第二人；stable 公开发布仍阻断。
- **不**执行 stable 发布演练；**不**签名/公证 macOS。
- **不**改产品代码/命令面/事件/迁移/生成物。
- **不**把 beta/stable 设为 PR gate。
- **不**自动发布 stable；publish 仍需 `workflow_dispatch` + `inputs.publish=true` + environment 审批。

## Given / When / Then

1. Given 每周三 16:00 UTC，When beta workflow 触发，Then 运行 nightly（Mock 全量 + 真实 adapter）并跑 Windows MSI / macOS DMG 冒烟；无人工 gate。
2. Given beta 失败，When 查看 workflow，Then 失败阻断发布；不自动 publish stable。
3. Given 发布人打开 runbook/skill，When 按步骤准备 stable，Then 必须检查 environment reviewers、第二人、macOS 签名、成本、quarantine。
4. Given quarantine 有 owner/expiry/reason 且未过期，When `verify:adr-044-quarantine`，Then PASS；缺失/过期则失败。
5. Given cost ledger 为空，When 查看，Then 结构有效；发布后按 provider + CI 分钟记录。
6. Given stable blockers 存在，When 查看 `release-blockers.json`，Then `blocked=true` 且原因明确。

## 影响面

| 文件 | 变更 |
|---|---|
| `.github/workflows/beta.yml` | 新增 weekly/manual beta |
| `.github/workflows/nightly.yml` | 增加 `workflow_call`（供 beta 复用） |
| `docs/ops/release-runbook.md` | 新增发布 runbook |
| `.opencode/skills/release-runbook/SKILL.md` | 新增 repo skill |
| `docs/ops/cost-ledger.json` | 新增成本台账 schema/空表 |
| `docs/ops/quarantine.json` | 新增 quarantine registry |
| `scripts/ci/quarantine.mjs` | 新增静态检查 |
| `package.json` / `docs/ops/verify-registry.json` | `verify:adr-044-quarantine` 接入聚合（131 entries） |
| `docs/ops/release-blockers.json` | 新增 stable 阻断项 |
| `docs/自动化开发流程.md` | I8 行状态 |
| `docs/evidence/ADR-044-I8a/**`、`docs/ADR-044-I8a-证据.md` | spec/approval/证据 |

## 测试计划

| 层 | 命令 / 检查 |
|---|---|
| beta/nightly YAML | `python -c "import yaml; yaml.safe_load(...)"` |
| quarantine | `node scripts/ci/quarantine.mjs --check` |
| ADR-044 聚合 | `pnpm verify:adr-044`（131 registry entries） |
| 负例 | 临时构造空 owner/过期/重复 id quarantine，期望 exit 1（手动验证） |
| CI | 不新增 PR required check；beta 仅 schedule/dispatch |

## 回滚

- 删除 beta workflow、runbook/skill、cost/quarantine/blockers、quarantine 脚本；
- 从 `package.json`/registry 移除 `verify:adr-044-quarantine`；
- 恢复 nightly（移除 `workflow_call`）与 I8 政策行；
- 不影响产品代码/迁移/生成物。

## 证据路径

- `docs/evidence/ADR-044-I8a/spec.md`
- `docs/evidence/ADR-044-I8a/approval.json`
- `docs/ADR-044-I8a-证据.md`
