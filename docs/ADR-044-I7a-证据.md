# ADR-044-I7a 证据（M10 冻结基线重录 + verify:m10-00 版本头/CI 接线）

> **历史注记（2026-12-07）**：ADR-044 v1.1 已将“第二人”从 stable 硬阻断降为推荐；本文件保留 I7a 当时（v1.0）状态。

| 项 | 内容 |
|---|---|
| 任务 | **ADR-044-I7a**（I7 第一增量） |
| 日期 | 2026-12-06 |
| 层级 | **L2**（冻结清单/CI/校验脚本；不改产品代码/命令面/事件/迁移/生成物） |
| 工作区 | `adr-044-i7a-baseline` worktree |
| 批准 | 用户 2026-12-06 选择「直接开始 I7a」；spec/approval 见 `docs/evidence/ADR-044-I7a/` |

## 1. 已交付

| 文件 | 变更 |
|---|---|
| `docs/M10-文档冻结清单.json` | 设计 `v1.39`、P2 `v0.18`、UI-UX `v0.23`；`hash_encoding: utf8-lf`；重录 README/AGENTS/设计/P2/UI-UX/ADR-039 哈希；新增 ADR-044-I7 amendment；`amended_at=2026-12-06` |
| `docs/M10-文档冻结记录.md` | 更新状态/校验/冻结基线说明；追加 2026-12-06 I7 变更行 |
| `scripts/test/m10-00/verify-m10-00.mjs` | 新增 `hashArtifact`（UTF-8+LF 规范化）；版本字段格式校验；设计/P2/UI-UX 版本头从冻结清单读取，不再硬编码 v1.36/v0.15/v0.21 |
| `scripts/test/m10-13/verify-m10-13.mjs` | live 冻结清单版本检查改为当前冻结版本/格式；历史归档清单（v1.36/v0.15/v0.21）保持不动 |
| `.github/workflows/ci.yml` | `m9-12-gates` 的“生成物/错误码/基线”步骤增加 `pnpm verify:m10-00` |
| `docs/ops/verify-registry.json` | `verify:m10-00` reason 改为已接入 PR gate |
| `docs/自动化开发流程.md` | §11 记录 I4d/I7a 增量状态；不声称 I4/I7 完成 |
| `docs/evidence/ADR-044-I7a/{spec,approval}.json/md` | 本增量 spec + 用户批准记录 |

关键设计：

- **哈希口径**：文本文档按 `utf8` 读取后把 CRLF 规范化为 LF，再计算 SHA256；这样 Windows CRLF 工作区与 CI LF checkout 得到同一哈希。冻结清单显式记录 `hash_encoding: "utf8-lf"`。
- **版本头**：`verify-m10-00` 不再写死 v1.36/v0.15/v0.21；它从冻结清单读取当前版本，并校验设计/P2/UI-UX 文档包含该版本。升版时只需更新冻结清单，不会因历史版本字符串误报。
- **本地受控文档**：CI checkout 不含 `设计文档.md`/`AGENTS.md` 时保持显式 SKIP（3 条 NOTE），不静默当作已校验。
- **历史归档**：`docs/M10-13-归档清单.json` 仍记录 M10-13 当时版本/哈希；I7a 不改写历史。

## 2. 执行证据

### 2.1 本地完整校验

```text
$ pnpm verify:m10-00
M10-00 校验：526/526 项通过
M10-00 登记/版本/迁移/锚点/生成物一致性：PASS
```

### 2.2 模拟 CI checkout（本地受控文档缺失）

```text
$ Move-Item 设计文档.md/AGENTS.md 到临时名
$ pnpm verify:m10-00
M10-00 校验：472/472 项通过
NOTE  SKIP 冻结哈希 设计文档.md：本地受控文档缺失（CI checkout 不含）
NOTE  SKIP 冻结哈希 AGENTS.md：本地受控文档缺失（CI checkout 不含）
NOTE  SKIP 设计文档.md 标记校验：本地受控文档缺失（CI checkout 不含）
M10-00 登记/版本/迁移/锚点/生成物一致性：PASS
$ 恢复文件
```

确认：CI 不会因缺少本地受控文档误报；tracked 文档的 LF 哈希通过。

### 2.3 契约基线 / ADR-044 门禁

```text
$ pnpm verify:m9-01-baseline
[m9-01-baseline] 通过：commands=87（daemon 83 / shell 4，可达 85 + 保留 2）、entries=87、artifacts=13、响应类型=31、事件 payload=32、risk=8、裁定=2、electron=45.0.0（精确 patch）、阈值全冻结、contract_digest 一致
AETHER_M901_BASELINE PASS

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

### 2.4 M10-13 live 冻结检查

```text
PASS  冻结清单设计版本格式：v1.39
PASS  冻结清单 P2 版本格式：v0.18
PASS  冻结清单 UI-UX 版本格式：v0.23
PASS  冻结清单含 ADR-039/040
PASS  冻结清单修正记录 M10-13
PASS  verify:m10-00（冻结清单/生成物/迁移）：exit=0
```

说明：`verify:m10-13` 在本 worktree 整体仍因**既有**缺失 evidence 产物/历史归档哈希而失败（与 I7a 无关；该脚本当前未接入 PR gate）。I7a 只保证其 live 冻结清单检查不再因版本升版误报。

### 2.5 CI 语法

```text
$ python -c "import yaml; yaml.safe_load(open('.github/workflows/ci.yml', encoding='utf-8')); print('ci.yml YAML OK')"
ci.yml YAML OK
```

## 3. I7 DoD 对照（I7a 增量）

| I7 DoD | 状态 |
|---|---|
| 4 项 post-M10 漂移重录 | **完成**：实际重录 6 项（设计/AGENTS/README/P2/UI-UX/ADR-039）；设计 v1.39 / P2 v0.18 / UI-UX v0.23 |
| 修改 `verify-m10-00.mjs` 版本头校验/接线 | **完成**：动态版本头 + UTF-8/LF 哈希 + PR CI 接线 |
| branch protection 快照 | **未完成（I7b）** |
| GitHub 服务端 attestation | **未完成（I7b）** |
| L0 自动合开门 | **保持关闭**（I7b 前不得开） |
| auto-revert/audit query | **未完成（I7b）** |

## 4. 残余与风险

1. **I7b 仍需 GitHub 管理员权限/API**：`docs/ops/branch-protection.json` 快照、server-side attestation、auto-revert/audit query 不能在当前无 token 环境完成。
2. **历史 archive 漂移**：`docs/M10-13-归档清单.json` 的旧哈希在后续文档变化后会持续失败；它应与 live freeze 解耦或由 I7b 单独处理。
3. **本地受控文档**：CI 仍无法校验 `设计文档.md`/`AGENTS.md` 哈希；I7b 需决定是否追踪/失败关闭（ADR-044 开放问题 11）。
4. **`freeze-docs.mjs` 生成器**：仍是 M10-00 历史版本/未含 ADR-039/040；本次未改，避免覆盖 rich amendments。后续若使用它生成，需先重写为当前清单格式。

## 5. 回滚

- 恢复冻结清单/记录/两个 verify 脚本/CI 步骤/registry reason；
- 不影响产品契约、生成物、迁移；L0 自动合并仍关闭。

## 6. 下一步

1. **I7b**：branch protection 快照、GitHub 服务端 attestation、auto-revert/audit query；需要 GitHub 管理员/token。
2. **I8**：依赖 I7；beta 通道、release runbook、environment reviewers、第二人、成本台账、quarantine registry。
3. **I4 macOS run**：I4d 分支已推送（`agent/adr-044-i4d-macos-canary`）；待 PR 合并到默认分支后 dispatch `macos-canary`。
4. **I6**：20 任务试点，需 I4 收口后启动。
