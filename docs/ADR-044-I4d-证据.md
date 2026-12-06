# ADR-044-I4d 证据（macOS 真实适配器 canary + Keychain 探针）

| 项 | 内容 |
|---|---|
| 任务 | **ADR-044-I4d**（I4 第四增量；只补 macOS/keychain 复验入口） |
| 日期 | 2026-12-06 |
| 层级 | **L2**（`.github/workflows/**`；不改产品代码/命令面/事件/迁移/生成物） |
| 工作区 | `adr-044-i4d-macos-canary` worktree |
| 批准 | 用户 2026-12-06 选择「先加 I4 macOS canary job」；spec/approval 见 `docs/evidence/ADR-044-I4d/` |

## 1. 已交付

| 文件 | 说明 |
|---|---|
| `.github/workflows/macos-canary.yml` | 独立的 macOS canary：每周一 17:00 UTC（UTC+8 周二 01:00）+ 手动 dispatch；默认 Claude + `sensitive` + `runs=1`；可选 Claude/Codex/DSH、stream/sensitive/full |
| `docs/qa/real-adapter-matrix.json` | `keychain-reauth` 说明更新：macOS canary 探针见 I4d，签名 ACL 仍待 M9-11/release |
| `docs/evidence/ADR-044-I4d/spec.md` | 本增量 spec（目标/非目标/Given-When-Then/影响面/tier/测试/回退） |
| `docs/evidence/ADR-044-I4d/approval.json` | 用户批准记录 + spec sha256 |
| `docs/ADR-044-I4d-证据.md` | 本文件 |

工作流要点：

- `runs-on: macos-latest`，`timeout-minutes: 180`，`permissions: contents: read`。
- 使用与 nightly 相同的 `OPENCODE_GO_KEY` secret；启动前显式检查 secret，缺失时 fail-closed。key 只经 `provider_update` 写入核心，不进入 Electron/CLI env（沿用 I4 harness）。
- 真实适配器运行复用 `pnpm prepare:i4:<adapter>` + `pnpm e2e:i4:<adapter>`；没有复制一套 harness。
- `profile=full` 仅 Claude 可用（`ui_smoke` 是 Claude-only）；workflow 前置校验直接报错，避免运行到 harness 才失败。
- M9-09 Keychain 探针使用 `cargo test -p aether-app --test m9_09_keychain`；测试自身在 OS 凭据库不可用时打印 `SKIP`，真实失败会让 canary 失败；job summary 明确区分 PASS/SKIP/NOT RUN。
- 证据上传：`i4-macos-*.log`、`m9-09-keychain-macos.log`、`dist-out/i4-e2e/**`、`dist-out/i4-*/prepare.json`，保留 30 天。
- 不自动重试；不把 macOS canary 设为 PR required check；不改 Windows nightly 矩阵。

## 2. 本地验证

```text
$ python -c "import yaml; yaml.safe_load(open('.github/workflows/macos-canary.yml', encoding='utf-8')); print('macos-canary.yml YAML OK')"
macos-canary.yml YAML OK

$ node --check scripts/test/i4/prepare-real-adapter.mjs
$ node --check scripts/test/i4/real-claude-electron-smoke.mjs
（无输出）

$ pnpm verify:adr-044
[adr-044-tier] PASS 28/28
[adr-044-manifests] PASS anchors=29 features=20 ignores=19 scenarios=6 realAnchors=6
[adr-044-ignores] PASS 19/19
[adr-044-registry] PASS 130 entries ({"gate":25,"nightly":101,"release":4,"retire":0})
[adr-044-ratchets] PASS ignore=19 rust=1154 ts=753
[adr-044-pr] PASS 5/5
[adr-044-scope] PASS 11/11
[adr-044-gate-needs] PASS 24 needs = 24 jobs
[adr-044-zero] PASS 7/7
[adr-044-coverage] PASS 7/7
```

## 3. I4 DoD 对照（I4d 增量）

| I4 DoD | 状态 |
|---|---|
| Claude 全量 UI 夜间 | Windows nightly 已由 I4c 覆盖；macOS canary 默认 `sensitive`，手动可选 `full` |
| Codex/DSH 敏感子集 | Windows nightly 已由 I4c 覆盖；macOS canary 支持手动选 Codex/DSH |
| N=20 / ≥95% / 0 重试 | 沿用 harness；macOS canary 默认 `runs=1`，需要时手动指定 `runs=20` |
| 证据归档 | **已实现**：artifact 30 天 |
| **macOS/keychain 复验** | **入口已实现；真实 CI run 尚未发生，I4 仍为 open** |
| 不声称完成 | 本证据不把 I4 标成完成；需等 macOS run + Keychain 日志复核 |

## 4. 未完成 / 外部依赖

1. **真实 macOS run 未发生**：当前环境为 Windows，无 macOS runner；需要 GitHub Actions 触发或用户提供 macOS 机器。
2. **Keychain 探针结果未知**：GitHub `macos-latest` 的 Keychain 可能可用，也可能因未签名测试二进制/ACL 打印 `SKIP`；必须按 artifact 复核，不能预填 PASS。
3. **签名产物 Keychain ACL** 仍属 M9-11/release/签核范围，本 canary 不替代。
4. **Codex/DSH macOS** 未默认运行；如需发布信心，手动 dispatch 三个适配器或另排 release 矩阵。
5. **成本**：macOS runner 成本高于 Windows；默认每周一次 + `runs=1`，避免每天跑。

## 5. 回滚

- 删除 `.github/workflows/macos-canary.yml`；
- 删除 `docs/evidence/ADR-044-I4d/` 与 `docs/ADR-044-I4d-证据.md`；
- 不影响 `nightly.yml`、Windows 矩阵、产品契约或生成物。

## 6. 下一步

1. 在 GitHub 上手动 dispatch `macos-canary`（建议先 Claude/sensitive/runs=1）。
2. 若 Keychain 探针 `SKIP`，记录为 open，并评估是否需要在签名产物/M9-11 上补验。
3. 真实 run 绿后，再更新 ADR-044 I4 状态与 `docs/自动化开发流程.md` §11；在此之前不声称 I4 完成。
