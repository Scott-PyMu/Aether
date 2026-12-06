# ADR-044-I4e 证据（macOS 凭据 broker 短 socket 路径）

| 项 | 内容 |
|---|---|
| 任务 | **ADR-044-I4e**（I4 macOS 复验修复） |
| 日期 | 2026-12-06 |
| 层级 | **L1**（`crates/aether-app/src/credential_broker.rs`；不改命令面/事件/迁移/生成物） |
| 工作区 | `adr-044-i4e-broker-path` worktree |
| 批准 | 用户 2026-12-06 选择「修 broker 短路径并重跑」；spec/approval 见 `docs/evidence/ADR-044-I4e/` |

## 1. 失败现场

macOS canary run `47622852401`（main，I4d workflow）：

- **M9-09 Keychain 探针 PASS**：`test result: ok. 1 passed`（真实 macOS Keychain 可读/保留）。
- 真实 Claude smoke **4/5 失败**：`stream`/`tool`/`cancel`/`provider_model` 均在
  `session_create via UI` 120s 超时；`error_path` PASS。
- 截图错误：**「凭据 broker 未连接（multi_provider 不可用；不回退单供应商 env）」**。
- 根因：macOS `sun_path` 上限 **104 字节**；CI data_dir 下
  `/Users/runner/work/Aether/Aether/dist-out/i4-e2e/work/run-*/data/credential-<ULID>.sock`
  约 **114 字节**，`UnixListener::bind` 失败 → `credential_broker::start` 返回 `None`
  → `ProviderEnvHook::broker_available() == false` → `session_create` 预检失败。
- Windows named pipe 无路径长度限制，因此 nightly Windows 一直通过。

## 2. 修复

`crates/aether-app/src/credential_broker.rs`：

- Unix 下 endpoint 改为 `/tmp/aether-credential-<ULID>.sock`（约 54 字节）；
- 保留 0600 权限；
- 清理 `/tmp` 与旧 data_dir 中超过 1 小时的
  `aether-credential-*.sock` / `credential-*.sock`；
- 路径仍超过 100 字节时 fail-closed，返回明确错误；
- Windows 分支不变（named pipe）；
- 新增 `#[cfg(all(test, unix))] unix_endpoint_uses_short_tmp_socket`：
  用 CI 长 data_dir 断言 endpoint 在 `/tmp`、`.sock` 结尾、长度 ≤100。

## 3. 本地验证

```text
$ cargo check -p aether-app
Finished `dev` profile ...（Windows；Unix 分支不编译）

$ cargo test -p aether-app --lib credential_broker
running 0 tests
test result: ok. 0 passed; 0 failed; 109 filtered out
（Unix test 在 Windows 不编译；由 CI Linux 编译执行）

$ rustfmt --edition 2021 --check crates/aether-app/src/credential_broker.rs
（无输出）
```

> 本地 Windows 无法执行 `#[cfg(unix)]` 测试；`cargo check --target x86_64-unknown-linux-gnu`
> 因本机缺少 libdbus/pkg-config 交叉环境失败，未作为证据。Unix 编译/测试由 CI
> `m9-12-rust-gates`（ubuntu-22.04）覆盖。

## 4. 待完成验证

1. 推送分支 + 开 PR；CI `m9-12-rust-gates` 应编译并运行 Unix 测试。
2. 合并后重新 dispatch `macos-canary`（Claude/sensitive/runs=1）。
3. 要求真实 Claude smoke 5/5 通过，Keychain 探针仍 PASS；在此之前 I4 `macOS/keychain` DoD 仍 open。

## 5. 风险

- `/tmp` 为共享目录；socket 0600 + 随机 ULID 名，仅当前用户可连；路径随机避免碰撞。
- 多用户/沙箱环境若无 `/tmp` 写权限，broker 仍会 fail-closed 返回 `None`，不回退单供应商 env。
- 旧 data_dir 中历史 socket 会被 best-effort 清理；不影响当前会话。
- 签名产物 Keychain ACL 仍属 M9-11/release，不由本修复替代。

## 6. 回滚

恢复 `credential_broker.rs` 的 Unix endpoint 逻辑并重新 dispatch canary；Windows/命令面/迁移/生成物不受影响。
