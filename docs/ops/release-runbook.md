# Aether 发布 Runbook（ADR-044 I8a）

| 项 | 内容 |
|---|---|
| 版本 | **v0.6（2026-12-09，ADR-044 v1.1；stable v0.1.1 已发布；tag/stable dry-run/rollback drill 完成；macOS 暂不支持）** |
| 适用 | beta / stable 发布人、发布评审、值班 |
| 上位 | ADR-044 v1.1 §D-044-6/§0.6、`docs/自动化开发流程.md` §8、ADR-030 v0.2、ADR-042 v0.7 |
| 状态 | beta 通道 + runbook + 成本/隔离区台账已落地；environment/protection 已配置；**stable v0.1.1 已发布 2026-12-08；tag drill + stable dry-run + rollback drill 完成；macOS stable 暂不支持** |

## 0. 一句话

nightly 每天跑；beta 每周跑（无人工 gate，失败阻断发布）；stable 只能 `workflow_dispatch` + `inputs.publish=true` + GitHub `environment: release` 审批 + 用户发布清单；**单人维护者可自审（风险接受 + 补偿控制），第二人推荐但不再是硬阻断**。

## 1. 通道

| 通道 | 内容 | 触发 | 人工 gate |
|---|---|---|---|
| nightly | Mock 全量 + 真实 adapter 夜间 | 每日 16:00 UTC（UTC+8 0 点） | 无 |
| beta | 复用 nightly + Windows MSI / macOS DMG 冒烟 | 每周三 16:00 UTC（UTC+8 周四 0 点） | 无；失败阻断发布 |
| stable | Windows MSI + Linux deb/AppImage + 干净机/大数据；**macOS 暂不支持，DMG 不发布** | `workflow_dispatch` + `inputs.publish=true` | **`environment: release` required reviewers（单人可自审；第二人推荐）+ 用户发布清单 + 风险接受 + 支持矩阵** |

- tag push 只构建/冒烟，不发布。
- 重测试永不进 PR；release PR 先合并再打 tag。
- beta/stable 失败：阻断 publish，只报告；修复走正常任务，不自动发布。

## 2. Beta 发布步骤

1. 确认 `beta.yml` 最近一次 weekly / manual run 为 success。
2. 检查 artifact：
   - `beta-installer-windows`：MSI + `installer-smoke-*`；
   - `beta-installer-macos`：DMG + JSON 证据。
3. 若失败：按 `docs/自动化开发流程.md` §7 分类 infra/provider/adapter/回归；不静默重试。
4. 记录成本到 `docs/ops/cost-ledger.json`（provider 账单 + CI 分钟）。
5. beta 不需要人工 publish gate；但不得把 beta 当 stable。

## 3. Stable 发布前检查

- [ ] beta 至少一次 green，且无未归因回归。
- [ ] 核对 `docs/ops/release-support.json`：Windows/Linux `supported=true`；**macOS `supported=false`，DMG 不得上传公开 Release**。
- [ ] macOS 签名/公证仍不执行（stable 暂不支持 macOS）；未来启用需另立 ADR/批准并更新支持矩阵。
- [ ] GitHub `environment: release` 已配置 required reviewers（单人维护者 = owner 自审），并做过一次演练（I8b）。
- [ ] `docs/evidence/ADR-044/single-maintainer-stable-release.json` 风险接受已签署；第二人若存在则优先安排复核（推荐，不是硬阻断）。
- [ ] 用户发布清单已签署。
- [ ] 成本台账已记录本次 release 估算/账单。
- [ ] quarantine 无过期项；有则先处理或登记 owner/到期日。

## 4. Stable 发布步骤

1. 合并 release PR；确认 `main` green。
2. 创建 `v*` tag（tag push 只构建/冒烟，不发布）。
3. **由用户本人**在 GitHub Actions 手动运行 `release-desktop-installers.yml`：
   - `inputs.publish=true`；
   - ref 必须为 `v*` tag；
   - `environment: release` required reviewers 审批（单人 owner 自审；wait timer ≥60 分钟）。
4. 发布 job preflight 必须全部通过：`ref_type == tag`、`v*`、tag 祖先在 `main`、`release-blockers.json blocked=false`、风险接受已签署且评审 verdict ≠ fail；只上传合并 `SHA256SUMS.txt`。
5. 发布后核对：
   - MSI/deb/AppImage 与 `SHA256SUMS.txt`；**不应出现 DMG**；
   - 安装器首启/会话/发送/中断；
   - 干净机（无 WebView2）与 5.22GiB 大数据按发布清单；
   - 支持矩阵与 `release-support.json` 一致（macOS 不在公开 Release）。
6. **发布后 reconciliation**：对照 deployment activity log 与 GitHub Releases，确认没有绕过 workflow 的直接 `gh release create`/手工 Release；把 activity log URL 作为证据。
7. 记录发布人、时间、审批人、activity log URL、证据链接到发布清单。

## 5. 回退

- stable 发布失败：阻断 publish，不自动回退 tag；由用户裁定是否撤回 release。
- 已发布 stable 出现 P0：停止发布、保留现场、按 ADR-044 §8 / 事故流程处理；不删除证据。
- `main` 变红：按 `docs/自动化开发流程.md` §6.2 自动 revert/冻结 + incident。
- 单人 stable 治理/安全事件：立即禁用 `environment: release` 自审、恢复 v1.0 第二人阻断、冻结 publish；撤回已发布 Release 由用户裁定；保留 activity log。
- revert 只由人工确认；`scripts/ci/revert-plan.mjs` 只输出计划。

## 6. 人工残差

- macOS stable **暂不支持**；未来启用需签名/公证 + 新 ADR/批准；
- 干净机/无 WebView2 安装；
- 真实硬件边界；
- 大数据（5.22GiB）release；
- 第二人复核（推荐；单人 stable 用风险接受 + self-review 替代）。

AI 生成清单，人签；不得把人工 gate 放到 cron/beta 路径。

## 7. 证据路径

- `dist-out/` 安装器与冒烟证据；
- GitHub Actions artifacts（nightly/beta/release）；
- `docs/ops/cost-ledger.json`；
- `docs/ops/quarantine.json`；
- `docs/ops/release-blockers.json`；
- `docs/ops/release-environment.json`（environment GET 快照）；
- `docs/ops/branch-protection.json` / `docs/ops/tag-protection.json`；
- deployment activity log URL（environment 审批的唯一服务端记录）；
- 发布评审记录 `docs/发布评审-<版本>.md`（按需）。

## 8. I8b 状态

1. **[done]** GitHub `environment: release` required reviewers（单人 owner 自审）+ wait timer + v* branch policy 配置；branch protection + tag protection 配置；
2. **[done]** `single-maintainer-stable-release.json` 风险接受于 2026-12-07 签署；tag drill + stable dry-run 已完成 2026-12-08；macOS 签名仍未启用；
3. **[done]** stable dry-run 2026-12-08（run 48018968734，未创建 Release）；正式 `v0.1.1` 发布 2026-12-08（Release `v0.1.1`；无 DMG）；
4. **[done]** 回退演练（一次性 prerelease 撤回 + `prevent_self_review` true→false 恢复）2026-12-09；`v0.1.1` 未受影响；
5. macOS stable 暂不支持；未来启用需签名/公证 + 新 ADR/批准；
6. 第二人若存在，恢复双人复核（推荐）。
