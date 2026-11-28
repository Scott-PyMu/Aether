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

**首次 CI 真跑（2026-11-28，run 46132235649）暴露了两个 harness 缺陷，已修复并完成本机真实复验**：见 §5。修复后本机用真实 CLI + 真实 key 对三个适配器各跑 1 次，均通过；CI nightly 需在修复合并后重跑刷新证据。

## 3. DoD 对照（I4b）

| I4 DoD | 状态 |
|---|---|
| Claude 真实 Electron smoke | **本机真实 1/1 通过**（2026-11-28）；CI 待重跑 |
| Codex 真实 smoke | **本机真实 1/1 通过**（2026-11-28）；CI 待重跑 |
| DSH 真实 smoke | **本机真实 1/1 通过**（2026-11-28）；CI 待重跑 |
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

## 5. 首次 CI 真跑与修复（2026-11-28）

Run `46132235649`（`runs=1`、`model=deepseek-v4.1-flash`）四个 job 均失败：

| Job | 失败步骤 | 根因 |
|---|---|---|
| Mock UI E2E (full regression) | Run Mock UI E2E | 测试仍操作 M12 前的隐藏表单/隐藏 `session-item`；Playwright 的 `force` 对 `display:none` 元素仍会在 scrollIntoView 处失败 |
| Real claude / codex / dsh | Run real adapter Electron smoke | smoke 只声明 `playwright-core`，却 `require("playwright")`；I4a 未真跑，未暴露该缺陷 |

修复（本分支）：

1. `scripts/test/i4/real-claude-electron-smoke.mjs`：`requireFromDesktop("playwright")` → `"playwright-core"`。
2. `scripts/test/m9-12/e2e-flows.mjs`：
   - 隐藏表单（DSH 后仅保留 DOM 锚点）：派发 `input`/`change` 设置 mock 运行时，等待提交按钮解除 `disabled`，再用 DOM click 触发 React `onClick`；
   - 可见性断言：`session-item` → `workspace-session`（会话由工作区树承载，旧列表为 `display:none`）；
   - 权限超时提示：超时提示位于 `.permission-details` 折叠区，先展开再断言可见。

修复后本机验证：

```text
$ pnpm e2e:m9-12
PASS  session_create  id=... runtime=mock createMs=69
PASS  session_send  messages=2 events=12
PASS  session_interrupt  run.cancelled reason=user_interrupt
PASS  permission_allow  audit=1
PASS  permission_deny  tool.call_failed=denied
PASS  permission_timeout  timeoutMs=1500
PASS  backup / export / audit / pause_resume / settings / providers / presets
[m9-12-e2e] 通过 13/13
AETHER_M9_12_E2E PASS

$ AETHER_OPENCODE_KEY=*** pnpm e2e:i4:claude -- --runs 1
PASS  run 1/1  7222ms
[i4-real] PASS 1/1

$ AETHER_OPENCODE_KEY=*** pnpm e2e:i4:codex -- --runs 1
PASS  run 1/1  15010ms
[i4-real] PASS 1/1

$ AETHER_OPENCODE_KEY=*** pnpm e2e:i4:dsh -- --runs 1
PASS  run 1/1  20056ms
[i4-real] PASS 1/1
```

真实运行使用官方 runtime bundle（无 Mock）+ 三个真实 CLI（Claude `2.1.304` / Codex `0.163.0` / DSH `0.2.1-rc.2`）+ OpenCode Go key；key 只经 `provider_update` 写入核心，未进入 Electron/CLI env。

### 5.1 CI 复跑（run 46135593942，修复分支）

- Real claude / codex / dsh：**全部 success**（首次在真实 CI 上通过）。
- Mock UI：仍失败，`waitForFunction` 30s 超时。根因是 `runtimes_list` 异步返回；`select.value='mock'` 在 option 尚未出现时落空，`autoRoute` 保持 true，提交按钮一直 `disabled`（本机加载快，未复现）。
- 补丁：先 `waitForFunction` 等 mock option 出现，再派发 `input`/`change`；同时修正 `waitForFunction` 的 options 参数位置（原实现被当作 arg，实际走默认 30s）。
- 本机复验：`pnpm e2e:m9-12` **13/13 PASS**（2026-11-28T10-49-50Z）。

### 5.2 修复分支最终 CI（run 46137092443）

2026-11-28T11:03Z，四个 job 全部 `success`：

| Job | 结论 |
|---|---|
| Mock UI E2E (full regression) | success |
| Real claude Electron smoke | success |
| Real codex Electron smoke | success |
| Real dsh Electron smoke | success |

`46132235649` 与 `46135593942` 保留为失败记录；`46137092443` 为修复后的夜间证据（`runs=1`、`model=deepseek-v4.1-flash`）。
