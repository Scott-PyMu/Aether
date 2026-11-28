# ADR-044-I3b 证据（docs-only path filters + gate 分层/跳过语义 + 静态 zero-test）

| 项 | 内容 |
|---|---|
| 任务 | **ADR-044-I3b**（I3 第二增量） |
| 日期 | 2026-11-28 |
| 层级 | **L2**（`.github/workflows/ci.yml`、`package.json`、`scripts/ci/**`）；合并需用户 |
| 分支 | `agent/adr-044-i3b` |
| 范围 | 只改 CI/脚本/清单；不改产品代码、命令面、事件、迁移、生成物 |

## 1. 已交付

| 文件/能力 | 说明 |
|---|---|
| `.github/workflows/ci.yml` → `changes` | `change-scope.mjs` 计算 `docs_only/code/desktop/adapters/installer/bigdata/protocol/workflows`；`fetch-depth: 0`；PR 用 base/head，push 用 before/after（全零回退 `HEAD^..HEAD`） |
| `.github/workflows/ci.yml` → 15 个 heavy job | 加 `needs: changes` + `if: needs.changes.outputs.docs_only != 'true'`；docs-only PR 跳过 |
| `.github/workflows/ci.yml` → `gate` | `needs` 含 `changes`；仅当 `docs_only=true` 且对应 job 为 `skipped` 时允许跳过；其他情况非 `success` 即失败；脚本按 metadata/harness/test/e2e 四段分组 |
| `.github/workflows/ci.yml` → `pr-metadata` | 保持 I3a 行为；push 无 PR 上下文放行 |
| `scripts/ci/change-scope.mjs` | 9 例自测（docs/code/desktop/adapter/installer/bigdata/protocol/workflow/mixed/empty） |
| `scripts/ci/check-gate-needs.mjs` | 校验 `gate.needs` 覆盖 `ci.yml` 全部 job（22/22），新增/重命名 job 时防漏 |
| `scripts/ci/ratchets.mjs` | 增加静态 zero-test 文件检测（`crates/**/tests/*.rs` 无任何测试属性）；当前 0 |
| `docs/ops/ratchets.json` | ignore=19 / rust=1093 / ts=722 / zero_test_files=0 / coverage floor=70 |
| `docs/ops/verify-registry.json` | 123 个 `verify:*`：23 gate / 96 nightly / 4 release / 0 retire |
| `package.json` | `verify:adr-044-scope` / `verify:adr-044-gate-needs`；`verify:adr-044` 聚合 |

## 2. 执行证据

```text
$ pnpm verify:adr-044
[adr-044-tier] PASS 28/28
[adr-044-manifests] PASS anchors=29 features=20 ignores=19
[adr-044-ignores] PASS 19/19
[adr-044-registry] PASS 123 entries ({"gate":23,"nightly":96,"release":4,"retire":0})
[adr-044-ratchets] PASS ignore=19 rust=1093 ts=722
[adr-044-pr] PASS 5/5
[adr-044-scope] PASS 9/9
[adr-044-gate-needs] PASS 22 needs = 22 jobs

$ python -c "import yaml; yaml.safe_load(open('.github/workflows/ci.yml', encoding='utf-8'))"
ci.yml YAML OK

$ pnpm verify:m9-01-baseline
AETHER_M901_BASELINE PASS
```

## 3. DoD 对照（I3b）

| I3 DoD | 状态 |
|---|---|
| path filters + skipped 语义 | **docs-only 已实现**；15 个 heavy job 仅在非 docs-only 运行；`gate` 仅在该条件下把 skipped 当成功 |
| 三层 job | **逻辑分组**：`gate` 内按 metadata/harness/test/e2e 四段检查；未拆成独立 layer job |
| 单 required check `gate` | 已由 I3a 提供；branch protection 外部配置仍归 I7 |
| ignore-count / test-count ratchet | 已由 I3a/I3b 提供；静态计数 |
| zero-test | **静态守卫**：无测试属性的 test 文件 = 0；运行时“执行 0 条用例”检测仍未做 |
| coverage delta | **未完成**：只有 70% floor；per-crate delta 留 I4 |
| PR 元数据检查 | 已由 I3a 提供 |

## 4. 明确未完成（后续）

1. **细粒度 path filters**：`desktop/adapters/installer/bigdata/protocol/workflows` 已计算并输出，但当前只使用 `docs_only`；后续可把 installer/bigdata 等进一步分层。
2. **独立 layer job**：当前是 `gate` 脚本内分组，不是 `harness/test/e2e` 三个独立聚合 job。
3. **运行时 zero-test**：静态守卫不证明每个测试二进制执行了用例；I4 的 E2E/真实 adapter harness 需要运行时检测。
4. **per-crate coverage delta**：需要 coverage baseline + 触及 crate 计算；I4。
5. **branch protection**：required `gate` 的 GitHub 外部配置/快照/验证归 I7。
6. **retire**：0 个 retire；未删除任何测试。

## 5. 风险与说明

- `docs_only` 判定：所有 changed file 为 `docs/**`、`*.md`、`README.md` 才为 true；空 diff 为 false（fail-closed，避免“无变更”绕过）。
- `gate` 的 `allow_skip` 只对 docs-only 和 15 个 heavy job 生效；其他 job 的 skipped 仍失败。
- `check-gate-needs` 只校验 `ci.yml` 内部一致性；新增 workflow/required check 仍需人工确认。
- 本增量不改产品代码/迁移/生成物。
