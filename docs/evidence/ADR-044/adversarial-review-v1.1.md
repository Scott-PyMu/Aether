# ADR-044 v1.1 不同源对抗性评审

| 项 | 内容 |
|---|---|
| Reviewer | **GLM-5.3-Flash**（opencode-go；不同模型/供应商） |
| 日期 | 2026-12-07 |
| 范围 | ADR-044 v1.1 单人 stable 修订、流程手册、release runbook、release workflow、branch protection 快照、风险接受 |
| 结论 | **conditional → conditions 1/2/4/5 fixed; risk acceptance signed 2026-12-07; tag drill/macOS/stable drill remain release blockers** |

> 评审为只读；评审者未编辑文件，也不代表用户批准。原始评审输出由 subagent session `ses_db0f9e808ffebhu3WRa8etwqY3` 产出。

## 1. P0 / P1 findings

| # | 严重度 | 问题 | 修复要求 | 状态 |
|---|---|---|---|---|
| 1 | P0 | `branch-protection.json` 仍是 `protected:false`；branch protection 不存在，补偿控制 #3 是空话；§8 回退“从快照恢复”恢复不了任何东西 | 实际创建 branch protection + tag protection，重录快照；§8 描述恢复目标配置 | **fixed**: branch protection `gate`/strict/enforce_admins=true; tag ruleset `v*` deletion+non-fast-forward; snapshots updated |
| 2 | P0 | `environment: release` 未配置 required reviewers；发布 job 当前可在无审批下 publish；blockers JSON 没有机器执行 | 配置 environment；publish job 增加 preflight（blockers + 风险接受 + ref） | **preflight implemented; environment configured** (`release-environment.json`); tag drill pending |
| 3 | P0 | 自审 + owner 唯一 reviewer 可被 `pending_deployments` API 脚本化；agent 持有 token 是常态 | §0.6 明说“token 就是门禁”；强制 wait_timer ≥60；runbook/SKILL 禁止 agent dispatch/approve/release；post-release audit | **docs fixed; environment wait_timer=60/can_admins_bypass=false**; post-release drill pending |
| 4 | P1 | `^v` 只校验 ref 名，branch 名 `v*` 也可 dispatch；`gh release create` 可自动建 tag | 校验 `github.ref_type == tag` + tag 祖先在 main；environment deployment branch policy `v*` | **fixed**: workflow `ref_type=tag`+ancestor; environment policy `v*` tag |
| 5 | P1 | `can_admins_bypass` 默认 true；原文“尽量设置”是 hedge | 强制 `can_admins_bypass=false`；GET 快照验证 | **fixed**: GET snapshot `can_admins_bypass=false` |
| 6 | P1 | 直接 `gh release create` / GitHub UI Release 绕过 workflow 与 environment | post-release reconciliation：Releases vs approved dispatch/activity log | **runbook fixed; drill pending** |
| 7 | P1 | ADR 头部写“已接受 v1.1/用户批准”但评审仍 pending，违反自身 D-044-7 | 头部/§10 改为 provisional，评审回填后才可 accepted | **fixed** |
| 8 | P1 | 手册仍保留“测试 commit 必须早于实现 commit”，与 ADR §0.5 P1-2 冲突 | 改为 server-side PR/commit URL + author + event timestamp，squash-safe | **fixed** |
| 9 | P1 | GWT “未签风险接受 → blockers 阻断”不可测；无 verify 脚本读 JSON | 新增 `verify-release-blockers.mjs` + publish preflight | **fixed** |
| 10 | P1 | §8 回退“恢复 tag-push 发布”比 v1.0 更弱 | 删除；回退到 dispatch + environment 审批（自审关闭/第二人阻断恢复） | **fixed** |
| 11 | P2 | EN contract 头部仍 v1.0 | bump v1.1 | **fixed** |
| 12 | P2 | approval.json 的 approved_by 不是具名身份 | 记录 GitHub handle + session pointer；最终签名在风险接受 | **fixed** |
| 13 | P2 | I8b 没有 rollback/recovery drill owner/date；证据路径缺 activity log | runbook 增加 drill + activity log | **fixed** |
| 14 | P2 | AGENTS.md 本地受控，未记录 v1.1 同步 | 记录本地 AGENTS v1.1 同步哈希 | **pending local sync** |
| 15 | P2 | 未校验 tag 目标 commit 在 main lineage | publish job 加 ancestor 校验 | **fixed** |

## 2. 未破坏项（评审确认）

- tag push 不发布；publish 仍受 `workflow_dispatch + inputs.publish=true` 约束。
- 没有从 main 直接 dispatch 发布；只上传合并 `SHA256SUMS.txt`；top permissions=read，publish=write。
- beta/nightly 只上传 artifact，不创建 Release；cron 无人工 gate。
- macOS 签名/公证仍在 publish job 强制。
- v1.1 未修改冻结契约/生成物/迁移/命令面/事件/错误码。
- L0 自动合并仍关闭；attestation/四角色/tier 规则未减弱。

## 3. 签核前必须完成

1. **[done]** 配置 `environment: release`：reviewer=`Scott-PyMu`、`prevent_self_review=false`、`can_admins_bypass=false`、wait_timer=60、deployment branch policy `v*`；快照 `docs/ops/release-environment.json`。
2. **[done]** 创建 branch protection（`gate` required, strict, enforce_admins=true）+ tag protection（`v*` deletion/non-fast-forward）；快照 `docs/ops/branch-protection.json` 与 `docs/ops/tag-protection.json`。
3. **[pending]** publish job preflight（已实现）在真实 tag 演练中通过；非 `v*`/branch/未签风险接受必须失败。
4. **[done]** 风险接受 `single-maintainer-stable-release.json` 由用户 `Scott-PyMu` 于 2026-12-07 签署；review verdict 回填 conditional。
5. **[done]** 回填本评审文件 + ADR §10；ADR 状态改为 accepted（tag drill/macOS 仍阻断发布）。
6. **[pending]** 记录 AGENTS.md 本地 v1.1 同步哈希。

## 4. 残余风险（必须写入风险接受）

1. **token 就是门禁**：所有 GitHub 侧控制都可被同一 admin 凭据修改；补偿控制是程序性的，不是结构性的。真正独立性需要 agent 拿不到的第二凭据/硬件密钥，本仓库不具备。
2. environment 配置可能在演练与实际发布之间漂移；preflight + 每次发布前 GET 快照是唯一检测。
3. 账号被攻破可通过任意路径发布；reconciliation 是 detective，不是 preventive。
4. self-review 仍是一个人检查自己的发布决定；本修订不应被解读为“stable 低风险”。


> 用户于 2026-12-07 签署风险接受，明确接受 tag drill、macOS 签名/公证、stable 演练仍未完成的残留风险；这些仍是 release blockers。
