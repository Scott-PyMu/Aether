# ADR-045：SSH 远程工作区（远端运行时 + SSH stdio 通道）

| 项 | 内容 |
|---|---|
| 编号 | ADR-045（v0.2） |
| 版本 | **v0.3（2026-12-10 实施修正：命令顺序放到既有命令之后；bridge 配置 0600 保留以支持重启；其余同 v0.2）**；v0.2（2026-12-10 用户批准：默认在远端自动安装运行时）；v0.1（2026-12-09 草案） |
| 状态 | **已批准并实施（I1–I5 代码完成；证据/文档同步见 §9）** |
| 决策日期 | 2026-12-10 |
| 决策类型 | 产品能力 + 架构扩展（工作区传输、命令面、迁移、UI、依赖） |
| 关联 | ADR-026（工作区语义）、ADR-029（Electron + aetherd）、ADR-015（运行时清单/摘要）、ADR-010/018（命令面与错误码）、ADR-042（数据升级/回退）、ADR-044（L2 流程） |
| 上游需求 | 用户 2026-12-09：SSH 连接服务器、以服务器目录为工作区、探测远端系统、按 OS 执行对应指令；对齐 opencode Desktop v2 的 Add SSH server |
| 回退 | 见 §6 |
| 实施状态 | I1 原型完成；I2–I6 按本 ADR 执行中 |

---

## 1. 背景与问题

### 1.1 现状

- Aether 是“本地优先”桌面平台：`aetherd` 在本机运行，适配器 CLI（claude-code / codex / dsh）由本机 `aetherd` 以本地子进程启动（`crates/aether-adapters/src/process.rs`）。
- `workspaces.root_path` 只有本地绝对路径语义；`workspace_create` 必须本地 `canonicalize` 并通过同步盘拒绝（ADR-026 §2.1）。
- 路径守卫、权限基准快照、会话工作区下发都基于本地路径。
- 运行时清单与摘要在构建期固定（ADR-015），`aether-adapter-host` 是 Bun 单文件宿主，按 `--adapter <id>` 分发。

### 1.2 市面方案对比

| 方案 | 代表 | 任务执行位置 | 结论 |
|---|---|---|---|
| A. 远端运行时 + SSH 隧道 | VS Code Remote-SSH、opencode Desktop v2、JetBrains Gateway | 远端 | **采用**：环境一致，适配器能直接访问远端文件 |
| B. 本地适配器 + SSH 文件/命令代理 | 部分远程插件、网络盘 | 本地 | **不可行**：适配器 CLI 自行读写文件，不经过 Aether 路径守卫 |
| C. 端口转发到用户预启动的服务 | OCUI | 远端 | 只作为兼容/高级用法，不作为主路径 |

opencode Desktop v2 的事实（issue #33273 / #7790、2026-10/11 发布说明）：Add SSH server 读取 `~/.ssh/config`，在远端 `~/.opencode/desktop-ssh/` 安装同版本 CLI，`opencode service start` 后经 SSH 端口转发连接；会话与文件都在远端；MVP 仅 Linux/macOS x64/arm64；本机使用系统 OpenSSH。

### 1.3 为什么 Aether 必须选 A

Aether 的适配器是外部 CLI，它们直接访问工作区文件、自行 spawn 子进程。方案 B 只能代理 Aether 自己的文件操作，适配器仍然看本地磁盘，语义不成立。因此远端工作区必须把**适配器进程放到远端**运行。

---

## 2. 决策

### D-045-1 模型：远端适配器宿主 + SSH stdio 通道

- 远端运行现有 `aether-adapter-host`（Bun 单文件），由本地 `aetherd` 通过 SSH stdio 通道监督。
- 线协议仍是现有适配器 JSONL；不新增适配器协议版本，不改 D6 信封。
- 本地 `aetherd` 仍是唯一控制面；不引入“多 aetherd 客户端”架构，不改 Electron 单连接模型。
- 远端工作目录 = 工作区 `root_path`（POSIX 绝对路径）；`session.create.workspace` 下发该路径。

### D-045-2 传输层：新增叶子 crate `aether-ssh`

- 新 crate `crates/aether-ssh`（无内部依赖），提供：
  - 连接/认证：密码、私钥文件（可带口令）、ssh-agent；
  - 主机密钥：TOFU / strict，文件登记 `known_hosts`；
  - 系统探测：POSIX `uname -s` / `uname -m`，回退 Windows `ver`；
  - 远程执行/目录/文件/上传/运行时版本校验；
  - 交互式 stdio 通道（`RemoteProcess`）。
- 依赖：`russh 0.66.1`（Apache-2.0；修复 RUSTSEC-2026-0495，`rsa 0.10` 稳定版）。
- **MSRV**：`russh 0.66` 要求 Rust 1.89。本 ADR 批准将 workspace `rust-version` 由 **1.85 → 1.89**，同步更新 `README`、`docs/M10-00-登记表.json` 与 `scripts/test/m10-00/verify-m10-00.mjs` 的断言。该改动属于 L2，随本 ADR 批准执行。
- 使用 `ring` 后端，避免 `aws-lc-rs` 的 CMake/NASM 构建依赖；`cargo deny` 必须通过。

### D-045-3 数据模型：迁移 0016（工作区传输维度）

迁移 `0016_workspace_ssh_transport.sql`（只增列，不改既有列）：

```sql
ALTER TABLE workspaces ADD COLUMN transport TEXT NOT NULL DEFAULT 'local';
ALTER TABLE workspaces ADD COLUMN ssh_host TEXT;
ALTER TABLE workspaces ADD COLUMN ssh_port INTEGER;
ALTER TABLE workspaces ADD COLUMN ssh_username TEXT;
ALTER TABLE workspaces ADD COLUMN ssh_auth_kind TEXT;
ALTER TABLE workspaces ADD COLUMN ssh_credential_ref TEXT;
ALTER TABLE workspaces ADD COLUMN ssh_key_path TEXT;
ALTER TABLE workspaces ADD COLUMN ssh_host_key_fingerprint TEXT;
ALTER TABLE workspaces ADD COLUMN remote_os TEXT;
ALTER TABLE workspaces ADD COLUMN remote_arch TEXT;
ALTER TABLE workspaces ADD COLUMN remote_runtime_version TEXT;
ALTER TABLE workspaces ADD COLUMN ssh_last_status TEXT;
ALTER TABLE workspaces ADD COLUMN ssh_last_error TEXT;
CREATE INDEX idx_workspaces_transport_root ON workspaces(transport, root_path);
```

- `transport` 取值 `local` / `ssh`；既有行默认 `local`，行为不变。
- `root_path`：`local` 仍是本地 canonical 路径；`ssh` 是远端 POSIX 绝对路径。
- `ssh_auth_kind`：`password` / `private_key` / `agent`；`ssh_credential_ref` 是 keychain URI（密码或私钥口令），**不存明文**。
- `ssh_key_path`：本地私钥路径（非秘密）；`ssh_host_key_fingerprint`：SHA256 指纹。
- `remote_os` / `remote_arch` / `remote_runtime_version`：探测/校验结果。
- `ssh_last_status`：`unknown|reachable|unreachable|auth_failed|host_key_mismatch|root_missing|runtime_missing|runtime_mismatch`。
- 唯一性：代码层按 `(transport, root_path)` 判重；不新增 UNIQUE 约束，避免既有数据迁移失败。
- 迁移计数 **15 → 16**；`docs/M9-01-baseline/contract/migrations.json` 与基线按 ADR-041 Q-P0-1 同样流程受控重录。

### D-045-4 凭据与主机密钥

- 密码/私钥口令：命令面明文仅经本地 IPC 传输，核心写入 keychain（复用 `aether-security` 的 `KeychainRef`/`SecretStore` 模式），数据库只存 `ssh_credential_ref`。
- 私钥路径与 ssh-agent 不产生密钥副本。
- 主机密钥：`<data_dir>/ssh/known_hosts`；首次连接按 `tofu` 记录并回显 SHA256 指纹；后续不一致返回 `workspace_ssh_host_key_mismatch` 并拒绝。`strict` 只接受已登记指纹。
- 日志/审计/诊断/导出不得包含密码、口令、私钥内容；错误信息统一脱敏。

### D-045-5 命令面（冻结面，按 ADR-018 登记）

新增 **1** 个命令，扩展 **3** 个既有命令；命令总数 **87 → 88**（daemon 83 → 84，shell 4 不变）。

> **ADR-046 注记（2026-12-12）**：Grok Build 新增 `runtime_auth_login` / `runtime_models_fetch`，命令面 **88 → 90**、业务码 **40 → 42**；SSH 工作区登录/模型清单通过 `workspace_id` 在远端 adapter-host 执行，复用本 ADR 的 SSH stdio 通道，不改远端安装/探测语义。

1. 新增 `workspace_ssh_probe`
   - 请求：`{ host, port, username, root_path, auth, host_key_policy }`（`auth` 可为草稿明文，仅本次请求使用）。
   - 响应：`{ os, arch, supported, root_exists, adapter_host_path, adapter_host_version, host_key_fingerprint, newly_trusted, status }`。
   - 用途：UI「测试连接」；不落库；探测到 Windows 返回 `workspace_ssh_platform_unsupported`。
2. 扩展 `workspace_create`
   - 新增可选 `ssh` 对象；存在时执行 probe、校验远端 root、落库 `transport=ssh` 与探测结果；凭据写 keychain。
   - `ssh` 缺省 = 现行为完全不变。
3. 扩展 `workspaces_list`
   - 每项新增 `transport`、`remote_os`、`remote_arch`、`remote_runtime_version`、`ssh_last_status`；本地项取默认值。
4. 扩展 `workspace_set`
   - `workspace_id` 绑定不变；`root_path` 形式仅允许 `local`（SSH 工作区必须用 id，避免路径来源歧义）。

**错误码/业务码**新增 5 项（35 → 40）：

| 码 | 含义 |
|---|---|
| `workspace_ssh_unreachable` | TCP/SSH 不可达、超时 |
| `workspace_ssh_auth_failed` | 密码/私钥/agent 认证失败 |
| `workspace_ssh_host_key_mismatch` | 主机密钥不一致（中间人风险） |
| `workspace_ssh_root_missing` | 远端 root 不存在或不是目录 |
| `workspace_ssh_runtime_missing` | 远端 adapter-host 缺失或版本不匹配 |

`workspace_ssh_platform_unsupported` 复用 `invalid_value`/业务码表中的通用“不支持”语义，若需独立码则计入上表（批准时二选一）。

### D-045-6 远端执行（核心）

- 新增隐藏 CLI 模式 `aetherd ssh-exec --config <path>`（不进入 JSON-RPC 命令面）：
  - 读取 bridge 配置（0600）中的目标、认证引用、known_hosts、远端 cwd、远端命令；
  - **v0.3**：配置保留在数据目录（Unix 0600）以支持监督器重启后重新 spawn；后续改为 keychain 引用后可恢复「读后删除」；
  - 用 `aether-ssh` 打开远端进程，桥接 stdin/stdout/stderr，透传退出码；
  - 认证失败/主机密钥不匹配以非零退出并写脱敏 stderr。
- 适配器监督器对 SSH 工作区使用**派生运行时**：
  - 每个 `(workspace_id, base_runtime_id)` 注册一个派生运行时（id 形如 `<base>@ssh:<workspace_id>`），`runtimes` 行由工作区创建/首次会话时写入；
  - 该运行时的 `manifest.program` = 当前 `aetherd` 可执行文件，`args` = `ssh-exec --config ... -- <remote adapter-host> --adapter <base_id>`；
  - 其余监督/终止/退避/事件逻辑复用现有实现。
- **默认自动安装（v0.2，用户批准）**：本地桌面首次连接 SSH 工作区时，探测远端 OS/架构，选择匹配的 `aether-adapter-host` 产物，上传到 `~/.aether/ssh-runtime/<version>/` 并校验 `--version`；与 opencode Desktop 首次连接安装远端 CLI 的行为一致。
  - 产物来源优先级：① 安装包内置矩阵 `runtime-bundle/remote-runtimes/<os>-<arch>/`；② 与本地同平台的 `runtime-bundle/`；③ 受控下载清单（后续，带 SHA256 与离线回退）。
  - 无匹配产物时返回 `workspace_ssh_runtime_missing` 并给出明确指引，绝不回退到本地执行。
  - 远端仍需对应适配器 CLI（`claude` / `codex` / `dsh`）；缺失由适配器启动错误透传。
- 内置 `mock` 运行时仅测试构建；SSH 工作区 MVP 只支持三个官方运行时。

### D-045-7 系统探测与命令映射

- 探测顺序：`uname -s; uname -m` → 回退 `ver`。
- `linux` / `darwin`：执行 `sh -lc`；`windows`：探测但**明确拒绝**（MVP 对齐 opencode，仅 Linux/macOS）。
- 架构：`x86_64` / `aarch64` / `armv7` / `other`；与远端 adapter-host 产物匹配，不匹配返回 `workspace_ssh_runtime_missing`。
- 路径：远端 root 必须是 POSIX 绝对路径；拒绝 `..`、NUL、换行；相对路径在 app 层拼接后再校验。
- 输出：stdout/stderr 独立上限、命令超时、超限即失败；不做静默截断。

### D-045-8 UI（UI-UX 增量）

- 左栏工作区树新增「添加 SSH 工作区」入口（与本地「添加目录」并列）；锚点沿用 `workspace-create`，新增 `workspace-ssh-form` / `workspace-ssh-test` / `workspace-ssh-os`。
- 表单字段：host、port、username、认证方式（密码/私钥/agent）、root_path、主机密钥策略；「测试连接」调用 `workspace_ssh_probe` 并展示 OS/架构/root 校验/指纹。
- 工作区行展示 OS 徽标与连接状态；状态失败可重试；删除工作区不删除远端文件（沿用 ADR-026 口径）。
- 会话创建/首屏工作区下拉可选择 SSH 工作区；不可用时禁用并提示原因。

### D-045-9 兼容与版本

- 远端 adapter-host 版本必须与本地运行时清单版本一致；不一致阻止会话创建并提示升级。
- 本地工作区、既有命令、既有事件、既有设置键行为不变。
- 不新增事件类型（连接状态通过命令响应与 UI 轮询/刷新呈现）；如后续需要进度事件，另立 ADR（事件集合冻结）。
- 不新增设置键；SSH 能力由“是否存在 SSH 工作区”自然启用，回退见 §6。

### D-045-10 安全边界

- 信任边界仍是本机用户；SSH 凭据仅在 keychain 与内存中。
- 主机密钥不匹配一律失败，不提供“仍然连接”后门（strict/TOFU 均由用户首次确认）。
- 远端 root 之外的文件不通过工作区 API 访问；命令执行仍受既有权限模式与会话权限门约束（权限门在本地控制面，远端命令由适配器执行）。
- 审计新增 `workspace.ssh.probed` / `workspace.ssh.runtime_checked`（沿用 `audit_log`，不新增事件类型）。

---

## 3. 影响面（冻结面清单）

| 面 | 变更 | 计数 |
|---|---|---|
| 命令面 | `workspace_ssh_probe` 新增；`workspace_create` / `workspaces_list` / `workspace_set` 扩展 | 87 → 88 |
| 错误码/业务码 | 新增 5 个业务码 | 35 → 40 |
| 迁移 | `0016_workspace_ssh_transport.sql` | 15 → 16 |
| 设置键 | 不变 | 11 |
| 事件类型 | 不变 | 32 |
| 依赖 | `aether-ssh` + `russh 0.66.1`；workspace MSRV 1.85 → 1.89 | Cargo.lock/deny |
| 协议生成物 | `packages/protocol` 重新生成（禁止手改） | — |
| 基线 | `docs/M9-01-baseline/**` 受控重录 | 88 命令 / 16 迁移 |
| 文档 | 设计文档、需求文档、实施计划、UI-UX、README、ADR-045 | L2 批准后 |
| 代码 | `crates/aether-ssh`、`aether-core`、`aether-store`、`aether-app`、`aether-adapters`、`aether-daemon`、`apps/desktop` | — |

---

## 4. 实施拆分（批准后执行）

| 阶段 | 内容 | 冻结面 |
|---|---|---|
| I1 | `aether-ssh` crate 收口（已原型）+ MSRV/依赖/架构规则 | Cargo、architecture |
| I2 | 迁移 0016 + core/store 工作区字段 | migrations、store |
| I3 | DTO/命令/错误码/协议生成 + 基线重录 | ipc、protocol、baseline |
| I4 | `ssh-exec` 桥 + 派生运行时 + 监督器接入 | adapters、daemon |
| I5 | UI（SSH 表单/探测/OS 徽标/会话选择）+ 回归 | desktop |
| I6 | 证据、失败演练、回退验证 | docs/evidence |

后续（另立 ADR）：远端 adapter-host 自动分发/安装、远端 Windows、连接进度事件、端口转发模式。

---

## 5. 验收（Given / When / Then）

1. **本地回归**：Given 既有本地工作区，When 执行全部既有工作区/会话命令，Then 行为、错误码、响应字段与 ADR-026 一致。
2. **探测**：Given 可达的 Linux/macOS SSH 主机，When `workspace_ssh_probe`，Then 返回正确 OS/架构/root 校验；Windows 返回不支持且不落库。
3. **主机密钥**：Given 首次连接，When TOFU 确认，Then 指纹登记；再次连接同名不同密钥，Then `workspace_ssh_host_key_mismatch` 且拒绝。
4. **凭据**：Given 密码/私钥口令，When 创建工作区，Then 数据库仅有 keychain 引用，日志/审计/导出无明文。
5. **自动安装**：Given 远端缺少或版本不匹配的 adapter-host，When 桌面首次连接/创建工作区，Then 按远端 OS/架构上传匹配产物并通过 `--version` 校验；无匹配产物时明确失败，不本地执行。
6. **远端执行**：Given SSH 工作区与自动安装的 adapter-host，When 创建会话并运行任务，Then 适配器进程在远端 root 执行，事件/消息与本地运行时一致。
7. **版本**：Given 远端 adapter-host 版本不一致且无法安装，When 创建会话，Then `workspace_ssh_runtime_missing` 并阻止。
7. **删除**：Given SSH 工作区，When `workspace_delete`，Then 只删行，不删除远端文件，不残留派生运行时（或标记禁用）。
8. **门禁**：`cargo test --workspace`、`pnpm -r test`、`pnpm verify:m9-01-baseline`、`cargo deny check`、`git diff --check` 全绿；新增断言在回退实现后失败（反向验证）。

---

## 6. 回退

1. **ADR 未批准**：不实施；`aether-ssh` 原型可保留在独立分支/不合并。
2. **发布后 SSH 路径故障**：UI 隐藏 SSH 入口 + 命令返回 `invalid_value`（功能开关为代码常量，不新增设置键）；本地工作区不受影响。
3. **数据库**：迁移只增列；旧版本对新增列不感知（查询显式列名）。若旧版本仍拒绝新 schema，按 ADR-042 升级/回退与备份恢复流程处理；禁止修改 0001–0015。
4. **远端执行事故**：禁用派生运行时，会话回退到本地工作区；不得为通过测试放宽主机密钥/权限语义。
5. **依赖问题**：`russh` 供应链/漏洞阻断时，停止 SSH 功能并回退依赖；不得加入 advisory ignore。

---

## 7. 决议记录（v0.2）

1. **远端 adapter-host 分发**：**默认自动安装**（用户 2026-12-10 批准；与 opencode 一致）。按远端 OS/架构选择产物，上传后 `--version` 校验；无匹配产物明确失败。
2. **MSRV**：同意 workspace 1.85 → 1.89（`russh 0.66` 要求）。
3. **命令/错误码计数**：接受 87 → 88、35 → 40、迁移 15 → 16。
4. **远端 Windows**：MVP 明确不支持（对齐 opencode）。
5. **派生运行时可见性**：设置页隐藏，仅内部使用。

未决（后续 ADR）：受控下载清单/离线回退、连接进度事件、远端 Windows、端口转发模式。

---

## 8. 变更记录

| 版本 | 日期 | 变更 | 作者 |
|---|---|---|---|
| v0.1 | 2026-12-09 | 创建草案：A 模型、`aether-ssh`、迁移 0016、1 新命令、远端执行桥、UI 与验收；待用户批准 | 实现 agent |
| v0.2 | 2026-12-10 | 用户批准；决议：远端默认自动安装 adapter-host、MSRV 1.89、命令 88/业务码 40/迁移 16、Windows 不支持、派生运行时隐藏 | 实现 agent |
| v0.3 | 2026-12-10 | 实施修正：`workspace_ssh_probe` 追加到命令清单末尾（避免冻结索引漂移）；bridge 配置 0600 保留以支持监督器重启；记录 I1–I5 完成与验证 | 实现 agent |

---

## 9. 实施记录（v0.3）

- **I1**：`aether-ssh`（russh 0.66.1、TOFU/strict、探测、执行、上传、运行时安装、stdio 桥）。
- **I2**：迁移 `0016_workspace_ssh_transport.sql` + `aether-core::WorkspaceSsh*` + store 读写/查询（本地按 root 查询隔离 SSH 行）。
- **I3**：`workspace_ssh_probe`（命令 88；追加到清单末尾避免 M9 索引漂移）、`workspace_create` 扩展、`workspaces_list` 响应字段、5 个业务码（35→40）、协议生成物与 M9-01 基线重录（迁移 16）。
- **I4**：`aetherd ssh-exec` + `BridgeConfig` + `Supervisor::derive` + `AdapterRunExecutor` 按 SSH 工作区派生监督器；bridge 仅转发 allowlist 环境变量（模型密钥等）。
- **I5**：WorkspaceTree SSH 表单（`workspace-ssh-add/form/test/os/create`）、`workspace.ts` 类型、桌面测试。
- **验证**：`cargo test -j 1 -p aether-ssh -- --test-threads=1`（29+9）、`aether-store`（6）、`aether-app`（全部）、`pnpm --filter @aether/desktop test`（510）、`pnpm --filter @aether/protocol test`（10）、`verify:m9-01-baseline`、`cargo deny check`。
- **后续**：bridge 配置改 keychain 引用（去掉明文 0600 文件）；受控下载清单/离线回退；真实 SSH + 三官方适配器冒烟；设计/需求/UI-UX 文档版本同步。
| v0.3 | 2026-12-10 | 实施修正：`workspace_ssh_probe` 追加到命令清单末尾（避免冻结索引漂移）；bridge 配置 0600 保留以支持监督器重启；记录 I1–I5 完成与验证 | 实现 agent |
