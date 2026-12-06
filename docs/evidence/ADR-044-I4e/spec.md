# ADR-044-I4e spec：macOS 凭据 broker 短 socket 路径

| 项 | 内容 |
|---|---|
| task_id | `ADR-044-I4e` |
| 父项 | ADR-044 I4（macOS/keychain 复验） |
| 日期 | 2026-12-06 |
| tier | **L1**（`crates/aether-app/src/credential_broker.rs`；不在 tier-rules 的 L2 glob 内） |
| 批准 | 用户 2026-12-06 选择「修 broker 短路径并重跑」 |

## 背景

macOS canary run `47622852401` 中：

- M9-09 Keychain 探针 **PASS**；
- 真实 Claude smoke 4/5 场景在 `session_create via UI` 超时，截图显示「凭据 broker 未连接」；
- 根因：macOS `sun_path` 上限 104 字节；CI data_dir 下
  `/Users/runner/work/Aether/Aether/dist-out/i4-e2e/work/run-*/data/credential-<ULID>.sock`
  约 114 字节，`UnixListener::bind` 失败，broker 未启动；
- Windows named pipe 无此限制，所以 nightly Windows 一直通过。

## 目标

Unix 下把 broker socket 放到短路径 `/tmp/aether-credential-<ULID>.sock`：

- 路径长度 ≤ 100 字节（保守低于 macOS 104）；
- 权限仍为 0600；
- 清理 `/tmp` 与旧 data_dir 中超过 1 小时的 `aether-credential-*.sock` / `credential-*.sock`；
- 新增 Unix 单元测试，证明长 data_dir 不会导致长 socket 路径。

## 非目标

- **不**改线协议、命令面、事件、错误码、设置键、迁移、生成物。
- **不**改 Windows named pipe 行为。
- **不**替代 M9-11 签名产物 Keychain ACL 验证。
- **不**开启 L0 自动合并。

## Given / When / Then

1. Given data_dir 为 CI 长路径，When Unix `endpoint_path(data_dir)`，Then 返回 `/tmp/aether-credential-<ULID>.sock` 且长度 ≤100。
2. Given macOS broker 启动，When `UnixListener::bind`，Then 短路径可绑定，`ProviderEnvHook::broker_available()` 为 true，`session_create` 预检不再返回「凭据 broker 未连接」。
3. Given `/tmp` 或旧 data_dir 中存在超过 1 小时的 broker socket，When 启动 broker，Then best-effort 清理；失败不影响启动。
4. Given Windows，When `endpoint_path`，Then 仍返回 `\\.\pipe\aether-credential-<ULID>`。

## 影响面

- `crates/aether-app/src/credential_broker.rs`：Unix endpoint path + stale cleanup + test。
- `docs/evidence/ADR-044-I4e/**`、`docs/ADR-044-I4e-证据.md`。
- 不改 Cargo 依赖、迁移、生成物、命令面。

## 测试计划

| 层 | 命令 / 检查 |
|---|---|
| 编译 | `cargo check -p aether-app`（Windows） |
| 单元测试（Windows） | `cargo test -p aether-app --lib credential_broker`（Unix test 不编译，0 个匹配） |
| 单元测试（Unix） | CI `m9-12-rust-gates` 编译并运行 `unix_endpoint_uses_short_tmp_socket` |
| 格式化 | `rustfmt --edition 2021 --check crates/aether-app/src/credential_broker.rs` |
| 真实 macOS | 重新 dispatch `macos-canary`；要求真实 Claude smoke 通过、Keychain 探针仍 PASS |

## 回滚

- 恢复 `credential_broker.rs` 的 Unix endpoint 逻辑；
- 重新 dispatch canary 确认旧行为；
- 不影响 Windows/命令面/迁移/生成物。

## 证据路径

- `docs/evidence/ADR-044-I4e/spec.md`
- `docs/evidence/ADR-044-I4e/approval.json`
- `docs/ADR-044-I4e-证据.md`
- GitHub macOS canary run（修复后）
