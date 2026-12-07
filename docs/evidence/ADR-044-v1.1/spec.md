# ADR-044 v1.1 spec：单人维护者 stable 发布

| 项 | 内容 |
|---|---|
| task_id | `ADR-044-v1.1` |
| 父项 | ADR-044（治理 ADR 修订） |
| 日期 | 2026-12-07 |
| tier | **L2 治理**（ADR/流程/发布 runbook/发布配置；不改产品技术基线） |
| 批准 | 用户 2026-12-07 要求“单人可正式发布”，并选择 self-review environment + 补偿控制、不同模型/供应商评审 |

## 目标

把 ADR-044 v1.0 的“stable 前无第二人 = 公开发布阻断项”改为：

- **单人维护者可以正式 stable 发布**；
- 保留 `workflow_dispatch` + `inputs.publish=true` + `environment: release`；
- required reviewer 可为仓库 owner，允许自审；
- 第二人从硬阻断降为推荐控制；
- 单人 stable 必须签署风险接受并满足补偿控制（环境 self-review、tag/branch protection、校验和/签名、发布清单、演练、2FA/备份等）。

## 非目标

- **不**开启 L0 自动合并；I7 前保持关闭。
- **不**修改《设计文档》v1.39 技术基线、命令面、事件、错误码、设置键、迁移、UI-UX、生成物。
- **不**取消 L2 ADR 的不同源对抗性评审要求；v1.1 自身必须完成。
- **不**自动发布 stable；仍必须人工 dispatch + environment 审批。
- **不**删除 branch protection/tag protection/CI gate；这些是补偿控制的一部分。
- **不**声称第二人已满足；自审明确不是独立复核。

## Given / When / Then

1. Given 单人维护者、环境 self-review 已配置、风险接受已签署，When 手动 dispatch `release-desktop-installers.yml` 且 `inputs.publish=true`、ref 为 `v*`，Then 进入 `environment: release` 等待 owner 批准；批准后发布。
2. Given 非 `v*` ref，When dispatch publish=true，Then 即使 environment 批准，publish job 也必须因 ref 校验失败而不发布。
3. Given tag push，When workflow 运行，Then 只构建/冒烟，不发布。
4. Given 未签署风险接受，When 准备 stable，Then `release-blockers.json` 阻断发布。
5. Given 风险接受/环境/签名/演练任一缺失，When 准备 stable，Then 停止并报告，不模拟发布。
6. Given v1.1 变更，When `pnpm verify:adr-044`，Then 现有 ADR-044 门禁仍通过；不新增产品契约变更。

## 影响面

| 文件 | 变更 |
|---|---|
| `docs/adr/ADR-044-development-workflow-automation.md` | v1.1：§0.6、D-044-6、D-044-7、§7 I8、§8/§9/§10/§11 |
| `docs/自动化开发流程.md` | v1.1：§8/§9/§11 |
| `docs/agent-operating-contract.en.md` | stable/bus factor 条款 |
| `docs/ops/release-runbook.md` / `.opencode/skills/release-runbook/SKILL.md` | 单人 stable 门禁 |
| `docs/ops/release-blockers.json` | 移除“无第二人”阻断，加入风险接受/环境/签名/演练 |
| `docs/evidence/ADR-044/single-maintainer-stable-release.json` | 风险接受 |
| `docs/evidence/ADR-044/adversarial-review-v1.1.md` | 不同源评审记录 |

## 测试计划

| 层 | 命令 / 检查 |
|---|---|
| ADR-044 门禁 | `pnpm verify:adr-044` |
| 发布 workflow YAML | `python -c "import yaml; yaml.safe_load(open('.github/workflows/release-desktop-installers.yml', encoding='utf-8'))"` |
| 环境配置 | GitHub API `PUT/GET /repos/.../environments/release` + 自审 reviewer 快照 |
| 发布演练 | `workflow_dispatch publish=true` 非 `v*` ref：应等待 environment 审批，批准后因 ref 校验失败不发布 |
| 风险接受 | JSON 存在、字段完整、用户签署、评审结论非 fail |

## 回退

- 恢复 ADR-044 v1.0 的第二人阻断；
- 禁用 `environment: release` 自审/恢复 required reviewer 规则；
- 恢复 release runbook/blockers/英文契约；
- 保留风险接受与评审记录为历史；
- 不删除测试/迁移/生成物。

## 证据路径

- `docs/evidence/ADR-044-v1.1/spec.md`（本文件）
- `docs/evidence/ADR-044-v1.1/approval.json`
- `docs/evidence/ADR-044/single-maintainer-stable-release.json`
- `docs/evidence/ADR-044/adversarial-review-v1.1.md`
