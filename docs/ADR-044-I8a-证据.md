# ADR-044-I8a 证据（beta 通道 + release runbook + 成本/隔离区台账）

> **历史注记（2026-12-07）**：ADR-044 v1.1 已将“第二人”从 stable 硬阻断降为推荐；本文件保留 I8a 当时（v1.0）状态。

| 项 | 内容 |
|---|---|
| 任务 | **ADR-044-I8a**（I8 第一增量） |
| 日期 | 2026-12-06 |
| 层级 | **L2**（workflows/package/CI scripts/policy doc） |
| 工作区 | `adr-044-i7b-trust` worktree（基于 main `8d7634f`） |
| 批准 | 用户 2026-12-06 选择「先做 I8a 本地部分（推荐）」；spec/approval 见 `docs/evidence/ADR-044-I8a/` |

## 1. 已交付

| 文件 | 说明 |
|---|---|
| `.github/workflows/beta.yml` | 每周三 16:00 UTC + 手动；复用 nightly（Mock + 真实 adapter）并跑 Windows MSI / macOS DMG 冒烟；无人工 gate |
| `.github/workflows/nightly.yml` | 增加 `workflow_call`（供 beta 复用）；原 nightly schedule/dispatch 不变 |
| `docs/ops/release-runbook.md` | nightly/beta/stable 步骤、environment 审批、第二人阻断、回退、人工残差 |
| `.opencode/skills/release-runbook/SKILL.md` | repo skill；发布前必须先读 runbook |
| `docs/ops/cost-ledger.json` | 成本台账 schema + 空 entries（provider + CI 分钟；只记录、不设硬上限） |
| `docs/ops/quarantine.json` | quarantine registry（owner/expiry/reason；空表） |
| `scripts/ci/quarantine.mjs` | `--check [--file]`；缺失/过期/重复/缺 owner 失败 |
| `package.json` / `docs/ops/verify-registry.json` | `verify:adr-044-quarantine` 接入 `verify:adr-044` 聚合；registry 131 entries |
| `docs/ops/release-blockers.json` | stable 当前阻断项：无第二人、environment 未验证、macOS 签名未配置、未演练 |
| `docs/自动化开发流程.md` | I8 行记录 I8a 已实现、I8b 未完成 |

## 2. 执行证据

### 2.1 beta / nightly YAML

```text
$ python -c "import yaml; yaml.safe_load(open('.github/workflows/beta.yml', encoding='utf-8')); yaml.safe_load(open('.github/workflows/nightly.yml', encoding='utf-8'))"
beta.yml + nightly.yml YAML OK
```

beta 结构：

- `nightly` job：`uses: ./.github/workflows/nightly.yml`，`secrets: inherit`，`runs=20`。
- `installer-windows`：`package:desktop:test` + `smoke:installer --variant test`。
- `installer-macos`：`package:desktop --mac` + `smoke:installer:macos`。
- schedule：`0 16 * * 3`（UTC+8 周四 00:00）；workflow_dispatch 也可手动。

### 2.2 quarantine 正/负例

```text
valid: exit=0
[quarantine] PASS entries=1

missing_owner: exit=1
 - q-1: missing owner

expired: exit=1
 - q-1: expired (2000-01-01)

duplicate: exit=1
 - q-1: duplicate id
```

### 2.3 ADR-044 聚合

```text
$ pnpm verify:adr-044
[adr-044-registry] PASS 131 entries ({"gate":26,"nightly":101,"release":4,"retire":0})
[adr-044-quarantine] PASS entries=0
（其余 tier/manifests/ignores/ratchets/metadata/scope/gate-needs/zero-test/coverage 全部 PASS）
```

## 3. I8 DoD 对照（I8a 增量）

| I8 DoD | 状态 |
|---|---|
| beta 通道 | **完成（workflow）**：weekly + dispatch；尚未实际触发运行 |
| release runbook skill | **完成**：runbook + repo skill |
| GitHub `environment: release` required reviewers 配置并验证 | **未完成（I8b）** |
| 第二人/阻断项 | **已记录阻断**：`release-blockers.json` `blocked=true`；未指定第二人 |
| 成本台账 | **完成（结构）**：`cost-ledger.json`；尚无实际条目 |
| quarantine registry | **完成**：registry + `verify:adr-044-quarantine` |

## 4. 未完成 / 外部依赖

1. **environment:release** 未配置/未验证；stable publish 仍不能作为可信人工门。
2. **第二人**未指定；stable 公开发布阻断。
3. **stable 发布演练**未执行（beta → tag → dispatch → environment 审批）。
4. **macOS 签名/公证**未配置；DMG 公开发布阻断。
5. **beta workflow 尚未实际运行**；首次 schedule/dispatch 后需记录结果/成本。
6. **成本台账为空**；首次 beta/nightly 后需填入 provider + CI 分钟。

## 5. 回滚

- 删除 beta workflow、runbook/skill、cost/quarantine/blockers、quarantine 脚本；
- 从 package/registry 移除 `verify:adr-044-quarantine`；
- 恢复 nightly（移除 `workflow_call`）与 I8 政策行；
- 不影响产品代码/迁移/生成物。

## 6. 下一步（I8b）

1. 配置 GitHub `environment: release` required reviewers，并做一次演练；
2. 指定第二人/公开发布阻断项；
3. 首次 beta run + 成本记录；
4. macOS 签名/公证实际执行；
5. stable 发布演练（只构建/审批，不公开 stable）。
