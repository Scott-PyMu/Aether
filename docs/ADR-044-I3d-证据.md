# ADR-044-I3d 证据（per-crate Rust 覆盖率 delta）

| 项 | 内容 |
|---|---|
| 任务 | **ADR-044-I3d**（I3 遗留补齐，I3d） |
| 日期 | 2026-11-28 |
| 层级 | **L2**（`.github/workflows/ci.yml`、`package.json`、`scripts/ci/**`）；合并需用户 |
| 分支 | `agent/adr-044-i3d`（基于 `fc412a6`，不含 I4a） |
| 范围 | 只改 CI/脚本/基线；不改产品代码、命令面、事件、迁移、生成物 |

## 1. 已交付

| 文件/能力 | 说明 |
|---|---|
| `scripts/ci/coverage-delta.mjs` | 读 `cargo llvm-cov report --json --summary-only`；按 `crates/<name>` 聚合行覆盖；按 changed files 找 touched crates；与 baseline 比，允许 ≤ `tolerance_pp` 下降；缺报告/缺 baseline/缺 crate 均 fail-closed；`--update` 生成基线 |
| `docs/ops/coverage-baseline.json` | 8 个 Rust crate 的行覆盖基线；来源 `m9-12 CI artifact 2026-11-03`；tolerance 0.5pp |
| `.github/workflows/ci.yml` | `coverage` job 在现有 `llvm-cov.json` 之后执行 per-crate delta；base/head 取 PR base 或 push before |
| `scripts/test/adr-044/verify-coverage-delta.mjs` | 7 例：无下降 / 超 tolerance / 无 Rust 变更 / baseline 缺 crate / tolerance override / `--update` / allow missing baseline |
| `docs/ops/verify-registry.json` | 125 个 `verify:*`（含 `verify:adr-044-coverage`） |
| `package.json` | `verify:adr-044-coverage`；`verify:adr-044` 聚合 |

## 2. 执行证据

```text
$ node scripts/test/adr-044/verify-coverage-delta.mjs
PASS  no drop  exit=0
PASS  drop beyond tolerance  exit=1
PASS  no touched Rust crate  exit=0
PASS  missing baseline crate  exit=1
PASS  tolerance override  exit=0
PASS  update baseline
PASS  allow missing baseline
[adr-044-coverage] PASS 7/7

$ pnpm verify:adr-044
[adr-044-registry] PASS 125 entries ({"gate":25,"nightly":96,"release":4,"retire":0})
[adr-044-coverage] PASS 7/7
（其余 tier/manifest/ignore/ratchet/metadata/scope/gate-needs/zero-test 全部 PASS）

$ pnpm verify:m9-01-baseline
AETHER_M901_BASELINE PASS

$ python -c "import yaml; yaml.safe_load(open('.github/workflows/ci.yml', encoding='utf-8'))"
ci.yml YAML OK
```

## 3. 基线与刷新

- 当前 baseline 来源是 `E:\Aether\scripts\test\.tmp\m9-12-coverage-artifact\scripts\test\.tmp\m9-12\coverage\llvm-cov.json`（2026-11-03 CI artifact），不是当前 HEAD 的实时覆盖。
- **风险**：M11/M12 之后覆盖率可能已变化；首次 PR 若 touched crate 的当前覆盖低于该基线 >0.5pp，会失败。
- **刷新方式**（main 上，一次）：
  1. 从 main 的 `coverage` job 下载 `m9-12-coverage` artifact 中的 `llvm-cov.json`；
  2. `node scripts/ci/coverage-delta.mjs --report <llvm-cov.json> --update --source "main coverage <date>" --tolerance 0.5`；
  3. 提交 `docs/ops/coverage-baseline.json`。
- 在刷新前，tolerance 0.5pp 是故意紧的；如果噪声大，先临时用 `--tolerance 1` 重录基线，再收紧。

## 4. 范围与未完成

| 项 | 状态 |
|---|---|
| Rust per-crate 行覆盖 delta | **完成** |
| TS/前端覆盖率 delta | 仍由现有 `pnpm -r coverage` + `verify:m9-12` 负责；本脚本不重复 |
| 独立 `harness/test/e2e` layer job | 未拆；仍在 `gate` 内逻辑分组 |
| 运行时 zero-test | 已完成（I3c） |
| branch protection | I7 |
| I4b（Codex/DSH/真实 UI 矩阵） | 未开始 |
