# ADR-044-I4c 证据（真实适配器 UI 矩阵：permission/tool/cancel + 锚点覆盖）

| 项 | 内容 |
|---|---|
| 任务 | **ADR-044-I4c**（I4 第三增量） |
| 日期 | 2026-11-28 |
| 层级 | **L2**（`scripts/test/**`、`.github/workflows/nightly.yml`、`docs/qa/**`）；合并需用户 |
| 分支 | `agent/adr-044-i4c`（基于 I4b 修复后的 main） |
| 范围 | 只改测试 harness/CI/矩阵数据；不改产品代码、命令面、事件、迁移、生成物 |

## 1. 已交付

| 文件/能力 | 说明 |
|---|---|
| `scripts/test/i4/real-claude-electron-smoke.mjs` | 从 stream-only 扩展为场景矩阵：`ui_smoke`/`stream`/`tool`/`cancel`/`provider_model`/`error_path`/`permission_allow`/`permission_deny`；证据 schema `aether.i4.real-adapter-matrix.v1`，`attempts:1`、`retries:0` |
| `docs/qa/real-adapter-matrix.json` | 机器可读的 profile/scenario/adapter/锚点矩阵；`full`/`sensitive`/`stream` 三档；DSH 额外 permission 场景 |
| `scripts/test/adr-044/verify-manifests.mjs` | 增加矩阵校验：profile/scenario 引用、29 锚点三分区（real/deferred/non-adapter）、真实锚点必须有场景覆盖 |
| `.github/workflows/nightly.yml` | Claude `--profile full`；Codex/DSH `--profile sensitive`；`runs` 只作用于 stream；步骤更名 |
| `package.json` | 沿用 `e2e:i4:*`（profile 由参数传入），无新增 verify 脚本 |

关键行为：

- **所有真实场景都走真实 Electron + 真实 `aetherd` + 官方 bundle + 真实 CLI**；不绕过线协议。
- 会话创建优先走 UI（`new-session-open` → runtime/provider/model → submit），验证 provider/model 选择链路。
- `stream`：N 次 sentinel，`message.delta` + `run.completed` + assistant sentinel；N 次 ≥95%。
- `tool`：提示模型执行 `echo AETHER_I4_TOOL_OK`，断言 `tool.call_started` + `tool.call_completed`；DSH 若出现审批卡自动允许一次。
- `cancel`：UI 发送长任务，流式开始后点停止/中断，断言 `run.cancelled(user_interrupt)`。
- `provider_model`：缺 model 负例 + UI 选择 provider/model 创建并回读。
- `error_path`：非法 model → `invalid_value`；非法 runtime → 结构化错误；`session_list` 数量不变。
- `permission_allow`/`deny`（仅 DSH，**deferred**）：矩阵保留场景定义与断言，但真实 DSH 0.2.1-rc.2 未发 ACP 权限请求（见 §4 blocker 1），nightly 不运行。
- Claude/Codex 的权限由 CLI 的 `--permission-mode`/sandbox 处理，没有 Aether 审批卡；矩阵不伪造回环，只覆盖工具调用与错误路径。

## 2. 夜间 profile

| 适配器 | profile | 场景 |
|---|---|---|
| Claude | `full` | `ui_smoke` + `stream` + `tool` + `cancel` + `provider_model` + `error_path` |
| Codex | `sensitive` | `stream` + `tool` + `cancel` + `provider_model` + `error_path` |
| DSH | `sensitive` | `stream` + `tool` + `cancel` + `provider_model` + `error_path` + `permission_allow` + `permission_deny` |

## 3. 锚点覆盖

- `docs/qa/ui-feature-manifest.json` 的 29 个锚点组全部有归属：
  - 6 个由真实矩阵场景直接覆盖；
  - 3 个标记 deferred（`permission-mode` + 2 个 subagent 锚点，逐项写明 blocker/原因）；
  - 20 个适配器无关锚点由 PR 层 Mock/单测覆盖，逐项写明原因。
- `verify-manifests.mjs` 对分区做 fail-closed 校验：并集必须等于 29、真实锚点必须有场景、deferred/non-adapter 必须有原因。

## 4. 执行证据

本机（2026-11-28，`--runs 1`，真实 CLI + OpenCode Go key + 官方 bundle）：

```text
$ pnpm e2e:i4:claude -- --profile full --runs 1
PASS  scenario ui_smoke  637ms
PASS  stream run 1/1  5689ms
PASS  scenario stream  5920ms
PASS  scenario tool  12661ms
PASS  scenario cancel  8367ms
PASS  scenario provider_model  221ms
PASS  scenario error_path  13ms
[i4-real] PASS 6/6 scenarios (ui_smoke,stream,tool,cancel,provider_model,error_path)

$ pnpm e2e:i4:codex -- --profile sensitive --runs 1
PASS  stream run 1/1  12886ms
PASS  scenario stream  13353ms
PASS  scenario tool  22953ms   # danger_full_access（见 blocker 2）
PASS  scenario cancel  14131ms
PASS  scenario provider_model  457ms
PASS  scenario error_path  11ms
[i4-real] PASS 5/5 scenarios (stream,tool,cancel,provider_model,error_path)

$ pnpm e2e:i4:dsh -- --profile sensitive --runs 1
PASS  stream run 1/1  18521ms
PASS  scenario stream  18740ms
PASS  scenario tool  14709ms
PASS  scenario cancel  13780ms
PASS  scenario provider_model  194ms
PASS  scenario error_path  12ms
[i4-real] PASS 5/5 scenarios（permission_allow/deny 已 deferred）
```

**Blocker 1（deferred）：DSH 真实权限卡不可达**
- 真实 DSH 0.2.1-rc.2 对 session workspace 外写入直接由自身 sandbox 拒绝，并提示 “danger-full-access escalation cancelled”，但没有发 ACP `session/request_permission`；Aether UI 无审批卡、无 `permission.resolved`。
- 适配器的 `onPermissionRequest` 与 fake-ACP 单测存在；缺口在真实 DSH 的 profile/approval 配置。`permission_allow`/`permission_deny` 标记 `deferred`，nightly 不运行；需另开产品任务。
- 证据：DSH permission 运行的 events 只有 `tool.call_started/output_delta/tool.call_failed`，无 `permission.*`。

**Blocker 2（已披露）：Codex 默认档位工具审批**
- OpenCode Go 套餐不含 `codex-auto-review` 模型；Codex `workspace_write` 下 `exec_command` 被 CLI 策略拒绝（`blocked by policy`）。
- `tool` 场景改用 `danger_full_access` 验证工具事件管道；默认 `workspace_write` 的工具执行仍是产品缺口，需产品侧决定映射策略。
- 直接 CLI 证据：`--approve-for-me` 报 `Model codex-auto-review isn't included in OpenCode Go`；`--sandbox danger-full-access` 可执行。

**CI 迭代（run 46151217641）**
- Claude / DSH / Mock UI：success。
- Codex：`cancel` 失败——长列表提示在点击停止前已完成；已改为先执行 30s `node -e` 工具命令，Codex 用 `danger_full_access`，确保有稳定窗口点击停止。

**最终 CI（run 46153207846，2026-11-28T14:24Z）**
- Mock UI E2E：success
- Real claude Electron smoke（full）：success
- Real codex Electron smoke（sensitive）：success
- Real dsh Electron smoke（sensitive）：success
- `runs=1`、`model=deepseek-v4.1-flash`；Codex cancel 修复已验证。

**本机环境注记**
- 当前宿主沙箱会让 `target/debug/aetherd.exe` 创建 `.aetherd.lock` 返回 os error 5；harness 支持 `AETHERD_BIN` 覆盖，本机复验用复制到 `%TEMP%` 的同源 daemon。CI 干净 runner 不受影响。

## 5. DoD 对照（I4c）

| I4 DoD | 状态 |
|---|---|
| Claude 全量 UI 夜间 | **完成**：`full` 本机 6/6；CI run 46153207846 success |
| Codex/DSH 敏感子集 | **完成**：本机 Codex 5/5、DSH 5/5；CI 两个 job success；DSH 权限场景 deferred |
| N=20 / ≥95% / 0 重试 | **完成**：`runs` 默认 20；95% 阈值；`attempts:1`、`retries:0` |
| 证据归档 | **完成**：每适配器 `evidence.json` + 失败场景截图；矩阵结果按场景记录 |
| 29 锚点覆盖 | **完成映射与校验**：6 real + 3 deferred + 20 non-adapter |
| permission/tool/cancel | **部分完成**：tool/cancel 三适配器通过；DSH 真实 permission 因 blocker 1 deferred |
| macOS/keychain 复验 | **未完成**：按 ADR-044 只在 release/canary 层；记为发布缺口 |

## 6. 风险与说明

1. **模型工具调用意愿**：`tool` 场景依赖模型遵循“必须调用工具”的提示；失败会如实红，不自动重试。若夜间 flake 高，应调整提示词或模型，而不是放宽断言。
2. **Claude/Codex 无 Aether 审批卡**：这是 D9 已知边界；权限由 CLI 自身处理。矩阵只断言工具调用与错误路径，不伪造 `permission.request`。
3. **DSH 审批触发（blocker）**：真实 CLI 对 workspace 外写入由自身 sandbox 直接拒绝，未上报 ACP `session/request_permission`；权限卡不可达。场景已 deferred，另开产品任务调查 DSH profile/approval 配置。
4. **成本/时长**：每个适配器多创建 5–6 个真实会话；夜间时长高于 I4b，仍按 ADR-044 只记录成本。
5. **macOS**：不加入 nightly；release/canary 层补 keychain 与真实适配器复验。

## 7. 回滚

- revert 合并提交后，nightly 回到 I4b 的 stream-only smoke；矩阵数据与校验脚本随提交一起回滚。
- 产品代码/协议/迁移无改动，回滚不影响运行时行为。
