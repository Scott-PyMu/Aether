# ADR-044-I3c 证据（运行时 zero-test 检测 + 真实 cargo test 接线）

| 项 | 内容 |
|---|---|
| 任务 | **ADR-044-I3c**（I3 第三增量；堆叠在 I3b 上） |
| 日期 | 2026-11-28 |
| 层级 | **L2**（`.github/workflows/ci.yml`、`package.json`、`scripts/ci/**`）；合并需用户 |
| 分支 | `agent/adr-044-i3c`（基于 `agent/adr-044-i3b`） |
| 范围 | 只改 CI/脚本/清单；不改产品代码、命令面、事件、迁移、生成物 |

## 1. 已交付

| 文件/能力 | 说明 |
|---|---|
| `scripts/ci/zero-test-runtime.mjs` | 运行命令（`2>&1` 合并 stdout/stderr，保持 target 顺序），解析 `Running <target>` + `running N tests`；任何非 Doc-tests 的 `running 0 tests` 默认失败 |
| `docs/ops/zero-test-allowlist.json` | 空表，fail-closed；每条必须有 owner/reason/expires；Doc-tests 自动允许 |
| `.github/workflows/ci.yml` | `m9-12-rust-gates` 的 `cargo test --workspace -j 1` 改为 `zero-test-runtime.mjs --command ...`；同时加 `set -e`，防止 build/test 失败被后续命令掩盖 |
| `scripts/test/adr-044/verify-zero-test-runtime.mjs` | 7 例自测：unexpected zero / allowlisted / clean / doctest-only / expired / command mode 两种 |
| `scripts/test/adr-044/fixtures/zero-test-*.log` | 解析器 fixtures |
| `package.json` | `verify:adr-044-zero-test`；`verify:adr-044` 聚合 |
| `docs/ops/verify-registry.json` | 124 个 `verify:*`（24 gate / 96 nightly / 4 release / 0 retire） |

## 2. 执行证据

```text
$ node scripts/test/adr-044/verify-zero-test-runtime.mjs
PASS  unexpected zero  exit=1
PASS  allowlisted zero  exit=0
PASS  clean  exit=0
PASS  doctest only  exit=0
PASS  expired allowlist  exit=1
PASS  command mode catches zero  exit=1
PASS  command mode clean  exit=0
[adr-044-zero] PASS 7/7

$ $env:CARGO_BUILD_JOBS="1"; node scripts/ci/zero-test-runtime.mjs --command "cargo test -p aether-core --lib -j 1"
     Running unittests src\lib.rs (...)
running 21 tests
...
[adr-044-zero] targets=1 zero=0 allowlisted=0
[adr-044-zero] PASS

$ pnpm verify:adr-044
[adr-044-tier] PASS 28/28
[adr-044-manifests] PASS anchors=29 features=20 ignores=19
[adr-044-ignores] PASS 19/19
[adr-044-registry] PASS 124 entries ({"gate":24,"nightly":96,"release":4,"retire":0})
[adr-044-ratchets] PASS ignore=19 rust=1093 ts=722
[adr-044-pr] PASS 5/5
[adr-044-scope] PASS 9/9
[adr-044-gate-needs] PASS 22 needs = 22 jobs
[adr-044-zero] PASS 7/7

$ python -c "import yaml; yaml.safe_load(open('.github/workflows/ci.yml', encoding='utf-8'))"
ci.yml YAML OK
```

## 3. DoD 对照（I3c）

| DoD | 状态 |
|---|---|
| 运行时 zero-test 检测 | **完成**：包装真实 `cargo test --workspace`，解析每个 target 的 `running N tests` |
| 非预期 0 条用例失败 | **完成**：默认失败；Doc-tests 自动允许；allowlist 需 owner/reason/expires |
| 防伪/防绕过 | **fail-closed**：无 target 解析失败；过期 allowlist 失败；allowlist 空表默认拒绝 |
| CI 接线 | **完成**：`m9-12-rust-gates` 的 workspace test 已包装；`gate` 依赖该 job |
| 真实运行验证 | **完成**：`aether-core --lib` 实跑 21 tests，zero=0，PASS |
| 发现“绿但零测试” | **完成**：fixtures + command mode 均验证 exit 1 |

## 4. 附带修复

`m9-12-rust-gates` 原本只有 `set -o pipefail`，`cargo build`/`cargo test` 失败可能被后续命令掩盖；I3c 加了 `set -e`，让 build/test 失败直接失败。这属于 I3c 的必要前置，否则 zero-test 包装的失败也可能被掩盖。

## 5. 明确未完成

1. **TS/Playwright zero-test**：当前只覆盖 cargo/libtest；Vitest/Playwright 的执行数未纳入同一包装。I4 的 E2E 可扩展。
2. **per-crate coverage delta**：仍只有 70% floor；I4。
3. **branch protection**：required `gate` 的 GitHub 外部配置/快照仍归 I7。
4. **allowlist 初始为空**：CI 若发现合法的 0 target，需要按 owner/reason/expires 添加；默认 fail-closed 是故意的。
5. **full workspace 本地未跑**：本机低内存只跑了 `aether-core --lib` 真实验证；完整 `cargo test --workspace` 由 CI 的 `m9-12-rust-gates` 执行。
