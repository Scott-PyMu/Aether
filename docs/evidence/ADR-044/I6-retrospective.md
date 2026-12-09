# ADR-044 I6 20-Task Pilot Retrospective (Draft)

| 项 | 内容 |
|---|---|
| 日期 | 2026-12-09 |
| 范围 | `docs/ops/pilot-ledger.json` 的 20 条试点任务（I1–I8 子项 + M13-01..03），2026-11-28 至 2026-12-06 |
| 数据源 | pilot ledger、git log、GitHub Actions nightly/beta/macos-canary runs、PR metadata、`cost-ledger.json` |
| 状态 | **Accepted (proxy caveats) 2026-12-09**；用户批准代理口径关闭 I6；provider cost 仍未测 |

## 1. 指标

| 指标 | 结果 | 说明 |
|---|---|---|
| revert rate | **0 / 20（0%）** | `git log 2026-11-28..2026-12-09` 无实际 revert commit；仅匹配到一条含 “revert dry-run” 的提交信息 |
| escape regressions | **0 确认产品回归** | 4 次 scheduled nightly 失败：3 次 real-adapter/provider 环境（12-01/12-03/12-04），1 次 Mock UI E2E `permission_timeout` 20s 超时（11-28，已知 flake，后续修复） |
| nightly green | **6 / 10 scheduled runs（60%）** | 仅统计 `main` 的 schedule 运行；全部 22 次运行（含手动/分支）为 10 success / 10 failure / 2 cancelled |
| macOS canary | 2 / 3 success | 含 I4d/I4e 的 keychain + real Claude canary |
| beta | 0 runs | `beta.yml` 2026-12-06 创建；首个周调度尚未到点 |
| human minutes | **complete_proxy：20 个样本** | 7 个 PR cycle-time + 13 个相邻 merge wall-clock 间隔；合计 12,665 min，中位数 84.2。**是 wall-clock 代理，不是人工 active time** |
| cost | **complete_proxy：CI 451 min** | nightly 378 min + stable v0.1.1 73 min；`provider_usd` 未测（用户批准代理口径） |

## 2. 结论

1. **PR 层 gate 在试点期捕获了回归**：20 个任务中 0 个 revert、0 个确认产品逃逸，说明 fail-closed tier + gate + adapter smoke 的基本方向有效。
2. **nightly 失败主要不是产品回归**：real Claude/Codex/DSH 的 provider/adapter 环境失败占 3/4；剩下的 1 次是 E2E `permission_timeout` 超时 flake。建议对真实 adapter 失败继续做 quarantine/owner 分类，而不是放宽断言。
3. **I6 的主要缺口是度量，不是流程**：human active time 和 provider/LLM 成本没有在任务执行时自动记录，事后只能回填 7 个 PR cycle-time 代理；provider 成本无法从仓库数据推导。
4. **I6 已按代理口径关闭**：用户 2026-12-09 批准用 wall-clock 代理 + CI minutes 关闭 I6；L0 开启仍需 trust threshold + attestation 抽查，代理指标不构成充分证据。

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
| human active minutes | ✅ 20/20 代理样本（用户 2026-12-09 批准） |
| provider cost | ⚠️ 未测；代理口径已批准，保留为已知缺口 |
| 用户签核 | ✅ 2026-12-09 |

> 本文件已按用户 2026-12-09 的代理口径批准关闭 I6；`pilot-ledger.json` 为 `metrics_status=complete`，`human_minutes` 明确标注为 wall-clock 代理，provider cost 仍未测。L0 开启仍需 trust threshold + attestation 抽查。
