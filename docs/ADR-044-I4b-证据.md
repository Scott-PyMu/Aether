# ADR-044-I4b 证据（Codex/DSH 真实适配器 smoke + nightly 矩阵）

| 项 | 内容 |
|---|---|
| 任务 | **ADR-044-I4b**（I4 第二增量） |
| 日期 | 2026-11-28 |
| 层级 | **L2**（`.github/workflows/nightly.yml`、`package.json`、`scripts/test/i4/**`）；合并需用户 |
| 分支 | `agent/adr-044-i4b-adapters`（基于 I4a 已合并的 main） |
| 范围 | 只改测试 harness/CI/脚本；不改产品代码、命令面、事件、迁移、生成物 |

## 1. 已交付

| 文件/能力 | 说明 |
|---|---|
| `scripts/test/i4/real-claude-electron-smoke.mjs` | 适配器映射：`claude → claude-code`、`codex → codex`、`dsh → deepseek-harness`；sentinel 分别为 `AETHER_I4_CLAUDE_OK`/`AETHER_I4_CODEX_OK`/`AETHER_I4_DSH_OK`；CLI `claude`/`codex`/`dsh`；其余流程（provider seed、session、send、delta、run.completed、95%、evidence）与 I4a 相同 |
| `scripts/test/i4/prepare-real-adapter.mjs` | 接受 `claude/codex/dsh`；同一官方 bundle（无 Mock）+ 匹配 digest 的 `aetherd` + desktop；按适配器检查 CLI；`prepare.json` 记录 CLI 名称/版本 |
| `.github/workflows/nightly.yml` | `real-adapter` matrix（claude/codex/dsh），`fail-fast: false`；安装 `@anthropic-ai/claude-code@2.1.304` / `@openai/codex@0.163.0` / `@deepseek-ai/dsh@0.2.1-rc.2`；每个矩阵 job 独立 artifact |
| `package.json` | `prepare:i4:codex`/`dsh`、`e2e:i4:codex`/`dsh`、对应 dry-run |

关键行为：

- 三个适配器共用同一 OpenCode Go provider seed（`provider_update` + `provider_model_add`）；key 只经 RPC 写入 A3，不进入 Electron/CLI env。
- 每个 job 只跑自己的适配器；`--runs` 默认 20，成功 ≥95%，零自动重试。
- Codex/DSH 复用 I4a 的 `run.completed` + `message.delta` + assistant sentinel 断言；没有为某个适配器放宽断言。
- DSH 固定 `0.2.1-rc.2` + Node 22（与 ADR-027/适配器 pin 一致）；Codex 固定 `0.163.0`（M10-02 证据版本）。

## 2. 执行证据

```text
$ node --check scripts/test/i4/real-claude-electron-smoke.mjs
$ node --check scripts/test/i4/prepare-real-adapter.mjs
（无输出）

$ python -c "import yaml; yaml.safe_load(open('.github/workflows/nightly.yml', encoding='utf-8'))"
nightly.yml YAML OK

$ node scripts/test/i4/real-claude-electron-smoke.mjs --adapter nope
[i4-real] unsupported adapter: nope (allowed: claude/codex/dsh)
exit 2

$ node scripts/test/i4/real-claude-electron-smoke.mjs --adapter codex --dry-run
[i4-real] missing OpenCode Go key (AETHER_OPENCODE_KEY or ...)
exit 2（预期：本机未配置 key/CLI）
```

**未在本机执行真实 Codex/DSH run**：本机无 `OPENCODE_GO_KEY`，且未安装/配置对应 CLI；真实执行由 nightly matrix 在 Windows-2022 + secret 下完成。首次运行前必须配置 `OPENCODE_GO_KEY`。

## 3. DoD 对照（I4b）

| I4 DoD | 状态 |
|---|---|
| Claude 真实 Electron smoke | **完成 harness**（I4a）；待 CI 首次真跑 |
| Codex 真实 smoke | **完成 harness**；待 CI 首次真跑 |
| DSH 真实 smoke | **完成 harness**；待 CI 首次真跑 |
| 三适配器 nightly matrix | **完成**：矩阵 + 独立 artifact；`fail-fast:false` |
| N 次 ≥95% / 0 重试 | **完成**：同一断言与阈值；`attempts:1` |
| 证据归档 | **完成**：`dist-out/i4-e2e/**` + 每适配器 `prepare.json` |
| 真实 UI 全量矩阵（29 锚点 × 适配器） | **未完成**：当前只覆盖 session create/send/stream/complete；permission/tool/cancel 与全量 UI 仍待 I4c |
| macOS release/canary | **未完成** |

## 4. 风险

1. **Codex flake**：503/慢跑/首 token 慢；95% 阈值 + 零重试会让夜间红，evidence 必须保留失败分类（infra vs adapter）。
2. **DSH 冷启动/模型改名**：固定 `0.2.1-rc.2` + Node 22；若 runner 冷启动超 10s initialize，需按 evidence 调整 harness 超时，而非放宽断言。
3. **CLI 版本漂移**：workflow pin 了版本；升级 CLI 必须同批更新 evidence/版本说明。
4. **成本**：三适配器 × 20 runs 的夜间成本高于单 Claude；按 ADR-044 成本只记录、不设硬上限（试点期）。
5. **文件名**：`real-claude-electron-smoke.mjs` 是历史文件名，I4b 起实际是 adapter-generic；不重命名以避免 I4a 证据/链接漂移。
