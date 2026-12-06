# ADR-044-I4d spec：macOS 真实适配器 canary + Keychain 探针

| 项 | 内容 |
|---|---|
| task_id | `ADR-044-I4d` |
| 父项 | ADR-044 I4（真实适配器 Electron harness + 夜间 workflow） |
| 日期 | 2026-12-06 |
| tier | **L2**（`.github/workflows/**`；不改产品代码/命令面/事件/迁移/生成物） |
| 批准 | 用户 2026-12-06 在 OpenCode 选择「先加 I4 macOS canary job」 |

## 目标

为 ADR-044 I4 的 `macOS/keychain 复验` 增加一个独立的 macOS canary workflow：

- 每周一次 + 手动 dispatch，在 `macos-latest` 上跑真实 Claude/Codex/DSH 适配器 Electron smoke；
- 默认 Claude + `sensitive` profile + `runs=1`，避免 macOS 成本失控；
- 同时运行 M9-09 `m9_09_keychain` 探针，记录 macOS Keychain 可用性；
- 证据归档到 GitHub Actions artifact，供 I4 DoD 复核。

## 非目标

- **不**在本次声明 I4 完成；真实 macOS CI run 未发生前，`macOS/keychain 复验` 仍是 open DoD。
- **不**替代 M9-11 签名产物上的 Keychain ACL 验证；CI 未签名二进制的 Keychain 探针仅作报告，不构成签名发布结论。
- **不**改 Windows nightly 的既有矩阵、不改产品代码、命令面、事件、迁移、生成物。
- **不**改 `scripts/test/i4/**`；仅更新 `docs/qa/real-adapter-matrix.json` 的说明文字。
- **不**把 macOS canary 设为 PR required check；它不阻塞 PR。
- **不**默认跑 `runs=20`；需要时手动 dispatch 指定。

## Given / When / Then

1. Given 仓库配置了 `OPENCODE_GO_KEY` secret 和 macOS runner，When `macos-canary` 按周定时或手动 dispatch，Then workflow 在 macOS 上完成真实适配器 Electron smoke 并上传 `dist-out/i4-e2e/**` 证据。
2. Given 手动 dispatch 选择 `adapter=claude/codex/dsh`、`profile=stream/sensitive/full`、`runs=N`，When workflow 运行，Then 对应适配器和 profile 被执行，默认值为 Claude/sensitive/1。
3. Given macOS runner 的 Keychain 可用，When 运行 `cargo test -p aether-app --test m9_09_keychain -- --nocapture`，Then 日志记录 `test result: ok` 并归档。
4. Given macOS runner 的 Keychain 不可用，When M9-09 测试打印 `SKIP`，Then workflow 仍保留真实适配器结果，并在 job summary 明确标记 `I4d Keychain evidence remains open`（不伪造通过）。
5. Given 真实适配器 smoke 失败，When workflow 结束，Then job 失败并上传日志/截图；不自动重试。

## 影响面

- 新增 `.github/workflows/macos-canary.yml`。
- 新增本 spec、`approval.json` 与 `docs/ADR-044-I4d-证据.md`。
- 更新 `docs/qa/real-adapter-matrix.json` 的 `keychain-reauth` 说明。
- 不改 `nightly.yml`、不改 `scripts/test/i4/**`。
- 需要 GitHub secret：`OPENCODE_GO_KEY`；可选 `AETHER_SECRETS_PASSPHRASE`（缺省使用 canary 专用 passphrase）。
- 需要 macOS runner（GitHub `macos-latest`）与 Actions artifact 权限。

## 测试计划

| 层 | 命令 / 检查 |
|---|---|
| 静态 YAML | `python -c "import yaml; yaml.safe_load(open('.github/workflows/macos-canary.yml', encoding='utf-8'))"` |
| 脚本语法 | `node --check scripts/test/i4/prepare-real-adapter.mjs`；`node --check scripts/test/i4/real-claude-electron-smoke.mjs` |
| 仓库门禁 | `pnpm verify:adr-044`（确认新增 workflow 未破坏 tier/registry/ratchets/gate-needs） |
| 本地 dry-run | `node scripts/test/i4/real-claude-electron-smoke.mjs --adapter claude --profile sensitive --runs 1 --dry-run`（无 key 时预期 exit 2；只验证参数/CLI 前置） |
| 真实 macOS | 手动 dispatch `macos-canary` 或等周定时；要求真实适配器 job success，Keychain 日志按实际 PASS/SKIP 记录 |

## 回退

- 删除 `.github/workflows/macos-canary.yml`；
- 删除 `docs/evidence/ADR-044-I4d/**` 与 `docs/ADR-044-I4d-证据.md`；
- 不影响 nightly/Windows 矩阵和任何产品契约。

## 证据路径

- `docs/evidence/ADR-044-I4d/spec.md`（本文件）
- `docs/evidence/ADR-044-I4d/approval.json`
- `docs/ADR-044-I4d-证据.md`
- GitHub Actions artifact `macos-canary-<adapter>`
