# Aether 发布 Runbook（ADR-044 I8a）

| 项 | 内容 |
|---|---|
| 版本 | **v0.1（2026-12-06，I8a 本地部分）** |
| 适用 | beta / stable 发布人、发布评审、值班 |
| 上位 | ADR-044 §D-044-6、`docs/自动化开发流程.md` §8、ADR-030 v0.2、ADR-042 v0.7 |
| 状态 | beta 通道 + runbook + 成本/隔离区台账已落地；**GitHub `environment: release` required reviewers、第二人、stable 演练仍待 I8b** |

## 0. 一句话

nightly 每天跑；beta 每周跑（无人工 gate，失败阻断发布）；stable 只能 `workflow_dispatch` + `inputs.publish=true` + GitHub `environment: release` 审批 + 用户发布清单；**没有第二人时 stable 公开发布阻断**。

## 1. 通道

| 通道 | 内容 | 触发 | 人工 gate |
|---|---|---|---|
| nightly | Mock 全量 + 真实 adapter 夜间 | 每日 16:00 UTC（UTC+8 0 点） | 无 |
| beta | 复用 nightly + Windows MSI / macOS DMG 冒烟 | 每周三 16:00 UTC（UTC+8 周四 0 点） | 无；失败阻断发布 |
| stable | 安装器 + macOS 签名/公证 + 干净机 + 大数据 | `workflow_dispatch` + `inputs.publish=true` | **`environment: release` required reviewers + 用户发布清单** |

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
- [ ] macOS 签名/公证按 `docs/M9-14-macOS-签名授权方案.md` 人工授权完成；未完成则**不得发布 DMG**。
- [ ] GitHub `environment: release` 已配置 required reviewers，并做过一次演练（I8b）。
- [ ] 第二人已明确（stable 公开发布阻断项；单人风险见 ADR-044 D-044-7）。
- [ ] 用户发布清单已签署。
- [ ] 成本台账已记录本次 release 估算/账单。
- [ ] quarantine 无过期项；有则先处理或登记 owner/到期日。

## 4. Stable 发布步骤

1. 合并 release PR；确认 `main` green。
2. 创建 `v*` tag（tag push 只构建/冒烟，不发布）。
3. 在 GitHub Actions 手动运行 `release-desktop-installers.yml`：
   - `inputs.publish=true`；
   - ref 必须为 `v*` tag；
   - `environment: release` required reviewers 审批。
4. 发布 job 校验 `GITHUB_REF_NAME` 为 `v*`；只上传合并 `SHA256SUMS.txt`。
5. 发布后核对：
   - MSI/DMG/deb/AppImage 与 `SHA256SUMS.txt`；
   - 安装器首启/会话/发送/中断；
   - 干净机（无 WebView2）与 5.22GiB 大数据按发布清单；
   - macOS 签名/公证结果。
6. 记录发布人、时间、审批人、证据链接到发布清单。

## 5. 回退

- stable 发布失败：阻断 publish，不自动回退 tag；由用户裁定是否撤回 release。
- 已发布 stable 出现 P0：停止发布、保留现场、按 ADR-044 §8 / 事故流程处理；不删除证据。
- `main` 变红：按 `docs/自动化开发流程.md` §6.2 自动 revert/冻结 + incident。
- revert 只由人工确认；`scripts/ci/revert-plan.mjs` 只输出计划。

## 6. 人工残差

- macOS 签名/公证；
- 干净机/无 WebView2 安装；
- 真实硬件边界；
- 大数据（5.22GiB）release；
- 第二人复核。

AI 生成清单，人签；不得把人工 gate 放到 cron/beta 路径。

## 7. 证据路径

- `dist-out/` 安装器与冒烟证据；
- GitHub Actions artifacts（nightly/beta/release）；
- `docs/ops/cost-ledger.json`；
- `docs/ops/quarantine.json`；
- `docs/ops/release-blockers.json`；
- 发布评审记录 `docs/发布评审-<版本>.md`（按需）。

## 8. 仍未完成（I8b）

1. GitHub `environment: release` required reviewers 配置与演练；
2. 第二人/公开发布阻断项落人；
3. stable 发布演练（beta → tag → dispatch → environment 审批）；
4. macOS 签名/公证实际执行。
