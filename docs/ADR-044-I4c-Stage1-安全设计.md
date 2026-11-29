# ADR-044 I4c 全权运行 Stage 1 安全设计（草案）

| 项 | 内容 |
|---|---|
| 状态 | Stage 1b 已实现：sandbox 模块 + session_create clone + session_delete 清理；diff/apply UI 待续 |
| 关联 | ADR-044 I4c；AGENTS §2.7 D9；P3 OS 沙箱 |
| 日期 | 2026-11-29 |
| 层级 | L2（产品安全边界） |

## 1. 背景与决策

真实 Claude/Codex/DSH 在 Windows 上无法在 CLI 自身 sandbox 内可靠执行工具：
- Codex `workspace-write` 阻断进程创建；
- DSH sandbox escalation 不产生 Aether 审批卡；
- Ekko Studio（BSL-1.1，仅研究行为，未复制代码）对三者统一全权运行：Claude `--dangerously-skip-permissions`、Codex `--dangerously-bypass-approvals-and-sandbox`、DSH `danger-full-access + approval never`。

Aether 决定采用全权运行，但**不把 CLI flag 当作安全边界**。安全边界由 Aether 外层提供，分阶段落地。

## 2. 威胁模型

| 威胁 | 例子 | Stage 1 | Stage 2 |
|---|---|---|---|
| 工作区被清空 | `rm -rf .` / 批量删除 | clone 隔离 + 快照/回滚 | 同左 |
| 越界写 | 写 `%USERPROFILE%`、其他项目、系统目录 | clone 只保护原工作区；绝对路径仍可能越界 | OS ACL/AppContainer/bwrap 只允许 clone |
| 越界读/密钥读取 | 读 `.ssh`、浏览器数据、其他仓库 | 不阻止 | OS sandbox 只读最小路径 |
| 网络外传 | 上传文件到外部 | 不阻止 | 只允许 loopback 模型网关 |
| 进程/资源破坏 | fork bomb、长时间占用 | Job Object + 超时/看门狗 | 同左 + 受限 token |
| 密钥泄漏 | CLI env 带 provider key | 只注入 scoped token | 同左 + egress 代理 |

**Stage 1 的明确边界**：能防止“原工作区被清空/被直接改写”；不能完整防止绝对路径越界和网络外传。生产全权运行必须等 Stage 2（或用户明确接受 Stage 1 风险 + 一次性工作区）。

## 3. Stage 1（MVP）

### 3.1 会话工作区 clone

- 全权（`danger_full_access`）session 创建时：
  - 必须已绑定工作区（否则 cwd 落在数据目录，可能破坏 Aether 自身数据 → `invalid_value`）；
  - git 工作区：`git worktree add --detach <sandbox>/<session_id> HEAD`；
  - 非 git：Stage 1b 暂 fail-closed（robocopy/`cp -a` 复制回退待 Stage 1c，避免复制未知体量/含密钥目录）；
  - 原始工作区只读挂载/只读 ACL（至少不把原路径作为 cwd）。
- 把 clone 路径作为 session 的 `workspace`/cwd 下发给适配器；Aether 权限基线指向 clone。
- session 删除/归档时清理 clone；异常残留由启动清理任务回收。

### 3.2 变更回收

- run 结束：`git -C <clone> diff` / 文件清单 + 内容摘要。
- UI 展示“待应用变更”；按 tier：
  - L0/L1：可按策略自动 apply；
  - L2/L3：必须人工确认。
- 丢弃即删 clone；应用失败保留 clone 供诊断。
- 非 git 工作区：Stage 1 只提供“导出变更目录/手动合并”，不自动 apply。

### 3.3 快照与删除看门狗

- 每个全权 run 前对 clone 打快照（git commit/tree 或目录副本）。
- 监视 clone 内文件变更：
  - 单 run 删除/重命名 > 100 文件或 > 10% 文件 → kill run + 标记 destructive；
  - 写放大/异常进程数 → kill + 诊断。
- kill 后 clone 回滚到快照；原始工作区不受影响。

### 3.4 UI

- `full-access-warning` 文案已更新：git 工作区在一次性 sandbox 副本中运行、原工作区不被直接改写；绝对路径读写与网络外传仍未隔离（P3）。
- “Sandbox: clone”徽标 + 变更应用入口仍待实现（导航可直接看到 `[sandbox]` 工作区）。

### 3.5 验收

- `rm -rf`/批量删除只影响 clone；原工作区文件哈希不变。
- 变更 diff 可视化；拒绝应用后 clone 丢弃、原工作区不变。
- 看门狗在阈值触发时 kill run 并保留证据。
- 现有 mock/real E2E 仍通过。

### 3.6 Stage 1a 已实现的 core

- `crates/aether-app/src/sandbox.rs`：
  - `prepare`：git worktree `add --detach`；
  - `diff_summary` / `diff_patch`：status + diffstat + binary patch；
  - `apply_patch`：`git apply --3way`；
  - `remove`：worktree remove + prune；
  - `default_sandbox_path` / 名称前缀；
  - 4 个单测：round-trip、删除隔离、非 git 拒绝、名称前缀。
- **已 wiring（Stage 1b）**：
  - `session_create`：`danger_full_access` + git 工作区时创建 sandbox worktree，并用 `UpsertWorkspace` 建 `[sandbox] ...` 工作区行；session 指向 clone，权限基线也在 clone；
  - 全权会话必须已绑定工作区；未绑定直接 `invalid_value`（避免 cwd 落在数据目录）；
  - 非 git 工作区默认 fail-closed；`AETHER_FULL_ACCESS_ALLOW_DIRECT=1` 显式 opt-in 才允许直连；
  - `session_delete`：从 worktree 的 `--git-common-dir` 反推 base root，删除 worktree + workspace 行；失败保留行供后续清理；
  - 清理前校验 sandbox 路径确实位于 `<data_dir>/sandboxes` 下，防止用户自建同名 `[sandbox]` 工作区被误删；
  - 集成测试 `full_access_session_uses_git_sandbox_workspace` 覆盖创建/命名/clone/删除/原工作区保留；`full_access_session_requires_bound_workspace` 覆盖未绑定工作区的 fail-closed。
- **剩余**：
  - UI sandbox 徽标与手动 diff/应用入口；
  - 一键 apply 的新命令需要 L2 命令面 ADR（87→NN）与生成物/基线更新，另开任务；
  - 非 git 工作区、看门狗阈值、diff 应用冲突处理、崩溃后的启动清理仍是后续 Stage 1c。

### 3.7 Stage 1b 验证

| 命令 | 结果 |
|---|---|
| `cargo test -p aether-app --lib sandbox -j 1 -- --test-threads=1` | 6 passed |
| `cargo test -p aether-app --test m3_02_session_backend -j 1 -- --test-threads=1` | 10 passed |
| `cargo test -p aether-app -j 1 -- --test-threads=1` | 全 crate 通过 |
| `cargo clippy -p aether-app --lib -- -D warnings` | 通过 |
| `pnpm verify:adr-044` | 全子项 PASS |
| `pnpm verify:m9-01-baseline` | PASS（命令面 87 不变） |

## 4. Stage 2（P3 OS 沙箱）

- Windows：受限 token/AppContainer + Job Object；clone 目录 ACL 只给 sandbox SID；用户 profile/系统目录拒绝写入；网络仅 loopback。
- Linux：bwrap/Landlock，只 bind clone + 必要只读配置；`--unshare-net`。
- macOS：sandbox-exec profile，同最小权限。
- 密钥：provider key 只留在 Aether 模型网关；CLI 注入 scoped token；egress 代理白名单。
- 验收：越界读/写、网络外传、读取密钥路径均失败；正常工具调用/流式/取消不受影响。

## 5. 回滚与开关

- 全权运行按工作区 opt-in；默认仍走现有 sandbox。
- 全局 kill switch：关闭全权运行时立即回退到 sandbox/只读。
- Stage 1 出现问题可只关闭 clone/apply，不影响 I4c 测试层（临时 workspace）。

## 6. 与 ADR-044 的关系

- 测试层（I4c/I5）使用一次性 workspace + 全权 flag，不触碰用户真实工作区。
- 产品层先 Stage 1，再 P3 Stage 2；期间 UI 必须明确“CLI 审批已绕过”。
- 本文档是 Stage 1 实施前的 spec；实现需要用户确认与独立验证。
