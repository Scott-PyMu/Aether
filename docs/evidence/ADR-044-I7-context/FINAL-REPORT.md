# ADR-044-I7-context 受控文本精简记录

本记录封存 2026-12-07 对自动加载指令与评估 runner 的调整及可复现证据。

## 评估条件与结果

- 具名批准的预注册 SHA-256 为 `2d6ac75a2a33b20f59d62ff129dbe321ec3cb0e2acc56c89c4cfe6f9a03ab158`。
- 两项任务为 Git 中文路径分类与 M12 看门狗终态竞争。A/B/C 各 3 次，共 18 次。
- WSL2 Codex CLI 0.174.0 的独立边界预检通过。workspace 内读写、外部哨兵拒读、Windows checkout/Profile/根文件系统隐藏均通过。边界报告位于 `sandbox-boundary-result.json`。
- 18 次 session 均因正式 run profile 缺少 Codex CLI 二进制的读取白名单，在第一次 shell 执行时报 bwrap `No such file or directory`。没有 task 文件读取、源码修改或任务提交。所有 run 留在分母，均按硬失败 0/10 计分。
- 隐藏探测均在 Codex session 退出后的独立 post-run checkout 执行。A/B/C 的 CI 与 watchdog 中位数均为 0。机械留存决策为 C。因为 18 次均在任务执行前被同一运行器故障阻断，评分不能说明额外指令的帮助或损害，留存 C 只代表采用最小默认指令入口。
- 会话审计确认根 `AGENTS.md` 的自动注入。A 另嵌入任务对应 ADR/DoD 摘录，B 嵌入任务专用上下文，C 没有其他摘录。18 次均没有成功的显式仓库文档打开命令。

## 清单

- 原始快照 `inventory.tsv` / `claims.tsv.gz` 对应 `35ea6b3`。
- 最终工作区完整清单位于 `final-inventory/inventory.tsv` 和 `final-inventory/claims.tsv.gz`。最终包含 278 份文本、4,987,841 字节、63 份本机技能/提示缓存副本、440,595 字节。
- 仓库已跟踪 `.opencode/skills/release-runbook/SKILL.md` 为 1,215 字节，但该技能是在原始快照后加入，没有进入 A/B/C 指令输入。因此本评估不裁定它应否删除。其单独使用的发布流程和剩余人工判断见 `docs/ops/release-runbook.md`。
- 仓库没有 Cursor 规则。根 AGENTS、评审要求、开发要求均为本地忽略文件。

## 根指令

根 `AGENTS.md` 从 28,199 字节精简至 361 字节，仅保留任务范围、行为保真、回归测试、不得削弱测试、依赖限制和冻结范围升级要求。变更前快照位于忽略目录 `target/ADR-044-I7-context/AGENTS.md.before`。`docs/M10-文档冻结清单.json` 的 AGENTS UTF-8/LF SHA-256 已同步更新。

## 可执行替代与验证

- `pnpm verify:adr-044` 全部通过，包括 tier 29/29、迁移字节正负例 8/8、架构依赖正负例 7/7 与 workspace 8 nodes、scope 11/11、zero-test 7/7、coverage 7/7、gate-needs 24/24。
- `pnpm verify:m10-00` 526/526 通过。
- `AETHER_MIGRATION_BASE_REF=(git rev-parse 'origin/main^{commit}'); pnpm verify:m9-01-baseline` 通过，87 command entries、13 artifacts。
- 18 run profile 的 Codex executable 可见性和任务 CI 测试已加到 runner preflight。Node 子进程在当前 bubblewrap 配置里返回 EPERM，因此最终无凭据预检会失败并停止，不会创建 schedule 或启动模型任务。

## 安全与边界

运行结束后删除了 18 个含授权 provider 配置的临时 profile 和 reviewer profile。私有运行根仍处于 WSL `$HOME/.cache/aether-ablation/`，模式 0700。工作区公开证据不含 provider 凭据。正式 solver 的 Codex profile 文件权限白名单缺陷现已修复。Node 子进程 `spawnSync` 的 EPERM 仍阻止复跑，所以没有再次尝试 18 次模型会话。
