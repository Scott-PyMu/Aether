# ADR-044 I6 20-Task Pilot Retrospective (Draft)

| 项 | 内容 |
|---|---|
| 日期 | 2026-12-09 |
| 范围 | `docs/ops/pilot-ledger.json` 的 20 条试点任务（I1–I8 子项 + M13-01..03），2026-11-28 至 2026-12-06 |
| 数据源 | pilot ledger、git log、GitHub Actions nightly/beta/macos-canary runs、PR metadata、`cost-ledger.json` |
| 状态 | **Draft**；可测指标已回填，人工 active time 与 provider 成本仍缺，待用户签核 |

## 1. 指标

| 指标 | 结果 | 说明 |
|---|---|---|
| revert rate | **0 / 20（0%）** | `git log 2026-11-28..2026-12-09` 无实际 revert commit；仅匹配到一条含 “revert dry-run” 的提交信息 |
| escape regressions | **0 确认产品回归** | 4 次 scheduled nightly 失败：3 次 real-adapter/provider 环境（12-01/12-03/12-04），1 次 Mock UI E2E `permission_timeout` 20s 超时（11-28，已知 flake，后续修复） |
| nightly green | **6 / 10 scheduled runs（60%）** | 仅统计 `main` 的 schedule 运行；全部 22 次运行（含手动/分支）为 10 success / 10 failure / 2 cancelled |
| macOS canary | 2 / 3 success | 含 I4d/I4e 的 keychain + real Claude canary |
| beta | 0 runs | `beta.yml` 2026-12-06 创建；首个周调度尚未到点 |
| human minutes | **partial：7 个样本** | PR cycle-time 代理（created_at→merged_at，wall-clock）：1122、136、136、48、4、52、70；合计 1568，中位数 70。13 个 direct-merge 任务无 active-time 数据 |
| cost | **partial：CI 451 min** | nightly 378 min + stable v0.1.1 73 min；`provider_usd` 未测 |

## 2. 结论

1. **PR 层 gate 在试点期捕获了回归**：20 个任务中 0 个 revert、0 个确认产品逃逸，说明 fail-closed tier + gate + adapter smoke 的基本方向有效。
2. **nightly 失败主要不是产品回归**：real Claude/Codex/DSH 的 provider/adapter 环境失败占 3/4；剩下的 1 次是 E2E `permission_timeout` 超时 flake。建议对真实 adapter 失败继续做 quarantine/owner 分类，而不是放宽断言。
3. **I6 的主要缺口是度量，不是流程**：human active time 和 provider/LLM 成本没有在任务执行时自动记录，事后只能回填 7 个 PR cycle-time 代理；provider 成本无法从仓库数据推导。
4. **L0 不应在 I6 完成前开启**：当前证据足以支持 L1 人工合并；L0 还需要 20 个完整人工样本、成本基线、trust threshold 与 server-side attestation 抽查。

## 3. 复盘

### 做得好

- fail-closed tier 与 `gate` 单 required check 降低了“空绿”空间。
- adapter smoke + real-adapter nightly 把 provider/adapter 问题和产品回归分开。
- evidence-first（spec/approval/attestation/merge 证据）使回退和审计可行。

### 需要改进

- **度量埋点缺失**：pilot ledger 只记录任务/merge，没有自动记录 session 时间、人工确认时间、provider token/成本。
- **nightly 环境稳定性**：real adapter 受 provider/CLI/凭据环境影响，失败分类需要更细（infra/provider/adapter/regression）。
- **E2E 时序 flake**：`permission_timeout` 类超时仍需固定 wait/anchor，避免把 flake 计为 nightly 红。
- **成本台账为空**：`cost-ledger.json` 在试点期没有条目；本次只回填了 CI wall-clock 估算。

### 行动项

1. 在下一批任务中自动记录 session/active time（或明确接受 PR cycle-time 代理）。
2. 每个 nightly/beta/stable run 记录 provider + CI 成本；provider 成本由用户提供账单/用量。
3. 对 real-adapter 失败维持 quarantine（owner + 到期日），不静默重试。
4. I6 完整关闭前保持 L0 自动合并关闭。

## 4. 签核

| 项 | 状态 |
|---|---|
| 20 任务记录 | ✅ 20/20 |
| revert / escape / nightly | ✅ 已回填 |
| CI minutes | ✅ 部分（nightly + stable） |
| human active minutes | ❌ 仅 7 个代理样本 |
| provider cost | ❌ 未测 |
| 用户签核 | ⏳ 待 |

> 本文件是 Draft；在人工时间与 provider 成本补齐（或用户明确接受代理/部分口径）前，`pilot-ledger.json` 保持 `metrics_status=incomplete`，I6 不声称完成。
