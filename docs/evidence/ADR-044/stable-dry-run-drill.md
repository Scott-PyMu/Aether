# ADR-044 Stable Dry-Run Drill Evidence

| 项 | 内容 |
|---|---|
| 日期 | 2026-12-08 |
| 结论 | **PASS**（dry-run；未创建/上传公开 Release） |
| Tag | `v0.0.0-stable-drill-20261208c` → `186fcec15be12cf346b0067143e9e1ebd942cefb` |
| Workflow run | https://github.com/Scott-PyMu/Aether/actions/runs/48018968734 |
| Publish job | job `147320714441`；`environment: release` deployment `success` |
| Environment | required reviewer `Scott-PyMu`；wait timer 60m；deployment `waiting` 08:33:19Z → `queued` 11:47:36Z → `in_progress` 11:47:39Z → `success` 11:47:56Z |
| Builds | Windows MSI success；Linux deb/AppImage success；macOS x64/arm64 skipped（`M9_11_MAC_SIGNING_READY != true`） |
| Preflight | `ref_type=tag` + `v*` + tag ancestor of `main` + `verify-release-blockers --check --require-clear --require-signed` PASS |
| Publish matrix | Windows/Linux success；macOS skipped as designed |
| Release | 未创建新 GitHub Release；仓库仅有既有 `v0.1.0` Release |
| Dry-run output | `DRY RUN: publish preflight/hash checks passed; skipping gh release create/upload.` |

## SHA256SUMS（dry-run 生成，未上传）

```text
50e6e0f00b93e09e2f58b4649198fc7b6fa348c370e416d90deae7861b06ad32  release/linux/Aether-0.1.0-amd64.deb
fd59c7c5d13ee35f5c5e17b262df55d282f103c475196f787191393b7c7b385f  release/linux/Aether-0.1.0-x86_64.AppImage
dea65d3fbef5359b0b89f02fbee1bffa021833d48d4ff33bb9cf4bc0baf756ef  release/windows/Aether-0.1.0-x64.msi
```

## 前置 drill 与修复

- `release-gate-drill`（`v0.0.0-drill-20261207`，run 47790502409）：environment 审批 + `v*` tag policy + support matrix 验证通过。
- PR #14：修复 `publish` job 在 macOS skipped 时被 `needs` 连带 skip 的问题（`always()` + 显式 `needs.*.result` 检查）。
- PR #15：preflight 命令补 `--check`，否则 `verify-release-blockers.mjs` 以 usage 退出。
- macOS arm64 runner 容量取消、Windows runner 失去通信：均按基础设施问题记录并重试；同一 commit 的 tag push run 构建/冒烟通过，无断言放宽。

## 仍未完成

- 回退演练：撤回已发布 Release、禁用 self-review、恢复 v1.0 第二人阻断。
- macOS stable 仍不支持；未来启用需 Developer ID 签名/公证 + 新批准/ADR + 更新 `docs/ops/release-support.json`。
