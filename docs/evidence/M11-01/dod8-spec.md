# M11-01 DoD-8 Spec：OpenCode 七类错误文案与故障注入

```yaml
task_id: M11-01
goal: >
  实现 OpenCode Go 供应商错误的分类与可读文案：AUTH / RATE_LIMIT / QUOTA /
  CONTEXT_WINDOW_EXCEEDED / MODEL_DEPRECATED / MODEL_UNAVAILABLE / Region，
  以及 ADR-041 D-041-7 另列的 EntitlementError / Endpoint is unavailable。
  供应商连通性错误在 error.data.details 携带 provider_error_kind；前端
  provider test 与 run.failed 展示对应文案。仅用故障注入/夹具验证，不做真实账户验证。
non_goals:
  - 真实账户的 403/配额/区域/上游故障验证
  - 新增 IpcErrorCode / business_code / 命令 / 事件 / 设置键 / 迁移 / UI-UX 锚点
  - 自动切换供应商、配额治理、额度展示（GET /v1/usage）
  - 修改 ADR-041 决策或 OpenCode 协议
impact:
  surfaces:
    - crates/aether-app/src/provider_connectivity.rs（状态/响应体分类 + details）
    - apps/desktop/src/providerErrors.ts（新增分类器）
    - apps/desktop/src/i18n/index.ts + locales（kind 文案候选）
    - apps/desktop/src/ProvidersPage.tsx（provider test 错误展示）
    - apps/desktop/src/SessionWorkbench.tsx（run.failed 展示）
    - 对应 Rust/前端测试
  tier: L1（错误文案/分类；不改冻结契约）
test_plan:
  backend:
    - provider_connectivity stub server：401/403 Entitlement/Region/Endpoint/
      429/QUOTA/CONTEXT/MODEL_DEPRECATED/MODEL_UNAVAILABLE；断言 code + details.provider_error_kind
  frontend:
    - providerErrors 表驱动：九类真实/合成 payload + details 优先
    - i18n：kind 候选优先于 aether_code；zh-CN/en-US 文案
    - ProvidersPage：provider test 返回 region/entitlement 时显示对应文案
    - SessionWorkbench：run.failed 含 RegionError/QUOTA 时显示对应文案
  gates:
    - cargo test -p aether-app provider_connectivity
    - pnpm --filter @aether/desktop test -- providerErrors m3_11_providers i18n
    - pnpm verify:i18n / verify:error-codes / protocol check / typecheck / build
rollback: 回退本任务提交；无 schema/数据/命令面变更。真实账户验证仍列为外部阻断。
evidence: docs/evidence/M11-01/dod8-spec.md + approval.json + docs/M11-01-证据.md
```

## 分类口径

| kind | 触发 |
|---|---|
| `auth` | 401、`Invalid credential`、`authentication_error` |
| `rate_limit` | 429、`RATE_LIMIT`、`rate limit`、`too many requests` |
| `quota` | `QUOTA`、`quota`、额度耗尽 |
| `context_window_exceeded` | `CONTEXT_WINDOW_EXCEEDED`、`context window` |
| `model_deprecated` | `MODEL_DEPRECATED`、`deprecated` |
| `model_unavailable` | `MODEL_UNAVAILABLE`、`isn't included in OpenCode Go` |
| `region` | `RegionError`、`not available in your country` |
| `entitlement` | `EntitlementError`、无 Go 订阅 |
| `endpoint_unavailable` | `Endpoint is unavailable` |

## 验收

- 九类均有故障注入测试；不依赖真实账户。
- `error_codes.json` / 命令 87 / 业务码 35 / 设置键 11 / 迁移 0015 / UI-UX 锚点 29 不变。
- 供应商 test 与 run failed 均能看到对应文案；未知错误仍走通用 `provider_error`。
