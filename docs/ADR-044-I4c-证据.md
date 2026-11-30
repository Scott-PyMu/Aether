# ADR-044-I4c 证据（真实适配器 UI 矩阵 + 全权运行策略）

| 项 | 内容 |
|---|---|
| 任务 | **ADR-044-I4c**（I4 第三增量） |
| 日期 | 2026-11-29（全权策略更新） |
| 层级 | **L2**（`scripts/test/**`、`.github/workflows/nightly.yml`、`docs/qa/**`、`packages/adapter-dsh/**`、`apps/desktop/**`）；合并需用户 |
| 分支 | `agent/adr-044-i4c-fullaccess` |
| 范围 | 测试 harness/CI/矩阵 + DSH 权限模式映射 + UI 全权提示；不改命令面/事件/迁移/生成物 |

## 1. 已交付

| 文件/能力 | 说明 |
|---|---|
| `scripts/test/i4/real-claude-electron-smoke.mjs` | 场景矩阵：`ui_smoke`/`stream`/`tool`/`cancel`/`provider_model`/`error_path`；官方运行时统一 `danger_full_access`；证据 `attempts:1`、`retries:0` |
| `docs/qa/real-adapter-matrix.json` | `full`/`sensitive`/`stream` 三档；移除 DSH permission 场景；29 锚点映射 |
| `scripts/test/adr-044/verify-manifests.mjs` | profile/scenario 引用、29 锚点三分区、真实锚点覆盖、deferred 不进 profile |
| `packages/adapter-dsh/src/dsh-plugin.ts` | `permissionMode` → DSH `sandbox-policy`/`approval`/`permission` patch（danger-full-access + never 等） |
| `packages/adapter-dsh/src/dsh-adapter.ts` | `session.create.permission_mode` 解析并传入 per-session DSH profile |
| `apps/desktop/src/SessionWorkbench.tsx` | 首屏草稿态可选权限模式；全权模式显示 `full-access-warning` |
| `scripts/test/m9-12/e2e-flows.mjs` | permission_timeout 观测窗口 1.5s → 8s → 30s（macOS 冷启动；生产 300s 不变） |
| `docs/qa/ui-feature-manifest.json` | `permissions.real_adapter` → `none`；`subagent.real_adapter` → `spike` |
| `docs/ADR-044-I4c-Stage1-安全设计.md` | 全权运行的 clone/diff/watchdog + P3 OS 沙箱设计 |

关键行为：

- **全权运行**：Claude `danger_full_access → bypassPermissions`；Codex `danger_full_access → --sandbox danger-full-access`；DSH `danger-full-access + approval never`（per-session profile patch）。
- **无 Aether 审批卡**：官方运行时 CLI 审批被绕过；Aether 仍归一化/审计工具事件。`permission-mode` 锚点由 PR 层 Mock/单测覆盖。
- `stream`：N 次 sentinel，`message.delta` + `run.completed` + assistant sentinel；N 次 ≥95%。
- `tool`：`echo AETHER_I4_TOOL_OK`，断言 `tool.call_started` + `tool.call_completed`。
- `cancel`：30s `node -e` 工具命令制造稳定窗口，UI 点停止/中断，断言 `run.cancelled(user_interrupt)`。
- `provider_model`：缺 model 负例 + UI 选择 provider/model 创建，回读 `permission_mode=danger_full_access`。
- `error_path`：非法 model → `invalid_value`；非法 runtime → `invalid_enum`；`session_list` 数量不变。

## 2. 夜间 profile

| 适配器 | profile | 场景 |
|---|---|---|
| Claude | `full` | `ui_smoke` + `stream` + `tool` + `cancel` + `provider_model` + `error_path` |
| Codex | `sensitive` | `stream` + `tool` + `cancel` + `provider_model` + `error_path` |
| DSH | `sensitive` | `stream` + `tool` + `cancel` + `provider_model` + `error_path` |

## 3. 锚点覆盖

- 29 个锚点组全部有归属：
  - 6 个由真实矩阵场景直接覆盖；
  - 3 个 deferred（`permission-mode`：全权运行无 CLI 审批卡；2 个 subagent 锚点：M10-02 真实 CLI spike，非 UI 矩阵）；
  - 20 个适配器无关锚点由 PR 层 Mock/单测覆盖。
- `verify-manifests.mjs` 校验并集 = 29、真实锚点有场景、deferred/non-adapter 有原因。

## 4. 执行证据

### 4.1 历史 I4c（workspace_write 策略）

- run `46153207846`：Mock UI + Claude full + Codex sensitive + DSH sensitive 全部 success（Codex tool/cancel 使用 `danger_full_access` 特例）。
- 干净 CI blocker 复验：
  - `46210575956`：Codex `workspace_write` tool 失败（无 `tool.call_*`）；DSH permission 失败（无 `permission.*`）。
  - `46215005426`：DSH 专用 workspace + shell escalation 仍无审批卡；升级工具挂起，确认上游 `dsh-acp` 不转发无 `callId` 的 approval。

### 4.2 全权策略

- 2026-11-29 起官方运行时统一 `danger_full_access`；DSH permission 场景移除（全权下不存在 CLI 审批卡）。
- **CI run `46229333930`（2026-11-29T05:45Z，`runs=1`）四个 job 全部 success**：
  - Mock UI E2E（8s 观测窗口）
  - Real claude（full）
  - Real codex（sensitive）
  - Real dsh（sensitive，full-access profile patch）
- DSH tool/cancel 在无审批卡的情况下通过，验证 `sandbox-policy`/`approval`/`permission` patch 生效。
- Stage 1 安全设计见 `docs/ADR-044-I4c-Stage1-安全设计.md`；Stage 1b 已在 `agent/adr-044-i4c-stage1` 分支实现（sandbox worktree + 会话接线），合并前全权运行仍建议只用于一次性测试 workspace。

## 5. DoD 对照（I4c）

| I4 DoD | 状态 |
|---|---|
| Claude 全量 UI 夜间 | **完成**：full 6 场景；全权 CI run 46229333930 success |
| Codex/DSH 敏感子集 | **完成**：sensitive 5 场景；全权 CI run 46229333930 success |
| N=20 / ≥95% / 0 重试 | **完成**：默认 20；95% 阈值；`attempts:1`、`retries:0` |
| 证据归档 | **完成**：每适配器 `evidence.json` + 失败截图 |
| 29 锚点覆盖 | **完成映射**：6 real + 3 deferred + 20 non-adapter |
| permission/tool/cancel | **完成（全权口径）**：tool/cancel 三适配器；权限卡由 PR 层 Mock/单测覆盖 |
| macOS/keychain 复验 | **未完成**：release/canary 层 |

## 6. 安全边界（全权运行）

- **D9**：权限门只约束经线协议上报的工具调用；CLI 进程内行为不受 Aether 审批。全权运行把该已知边界显式化。
- **Stage 1b（已实现）**：`danger_full_access` 自动创建一次性 sandbox（git worktree / 非 git 目录副本），session 指向 `[sandbox]` 工作区；全权会话必须绑定工作区；`session_delete` 按 sidecar 清理且仅在路径位于 `<data_dir>/sandboxes` 时执行；复制跳过 symlink/junction，默认上限 1,000,000 文件 / 20 GiB。原工作区不再被 agent 直接改写/清空。
- **Stage 1 剩余**：UI sandbox 徽标/手动 diff/应用入口、非 git 变更导出/应用、看门狗阈值、apply 冲突处理、崩溃后启动清理；一键 apply 命令需 L2 ADR（87→NN）。
- **Stage 2（P3）**：OS 沙箱（Windows 受限 token/AppContainer/Job Object/ACL、Linux bwrap/Landlock、macOS sandbox-exec）+ 仅 loopback 模型网关；防止越界读写与网络外传。
- **当前边界**：Stage 1 只保护原工作区路径，不阻止绝对路径越界读/写和网络外传；真实敏感工作区仍应等 Stage 2。

## 7. 风险与回滚

1. **全权越界**：Stage 1 不阻止绝对路径读写/网络；生产必须等 Stage 2 或使用一次性工作区。
2. **DSH profile patch 兼容性**：依赖 DSH 0.2.1-rc.2 的 `sandbox-policy`/`approval`/`permission` 行 ID；升级 DSH 需复验。
3. **Codex/Claude 版本漂移**：固定 CLI 版本；升级需重跑全权矩阵。
4. **回滚**：revert 本分支；恢复 workspace_write 矩阵与 I4c 历史策略；全权仅保留在测试分支。
