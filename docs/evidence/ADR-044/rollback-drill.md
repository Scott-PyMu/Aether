# ADR-044 Rollback Drill Evidence

| 项 | 内容 |
|---|---|
| 日期 | 2026-12-09 |
| 结论 | **PASS**；未影响 `v0.1.1` 正式发布 |
| 一次性 tag | `v0.0.0-rollback-drill-20261209` → `d226e36a32cbdc8c06290131143a11a1f572aafb`（保留） |
| 撤回 Release | 创建一次性 prerelease（https://github.com/Scott-PyMu/Aether/releases/tag/v0.0.0-rollback-drill-20261209），随后删除；Release API 返回 404；tag 仍存在 |
| v1.0 第二人门禁 | `environment: release` 的 `prevent_self_review` 由 `false` 切到 `true`，确认 reviewer=`Scott-PyMu` 时单维护者无法自审；随后恢复 `false` |
| 生产快照 | `docs/ops/release-environment.json` 保持 `prevent_self_review=false`（单维护者 + 风险接受 + 补偿控制） |
| 影响 | 无；`v0.1.1` Release、资产与 tag 均未受影响 |

## 验证记录

- 一次性 prerelease 删除后：`GET /releases/tags/v0.0.0-rollback-drill-20261209` → 404。
- tag：`GET /git/ref/tags/v0.0.0-rollback-drill-20261209` → 200，SHA `d226e36a`。
- 环境切换：`prevent_self_review=true` 确认后恢复为 `false`；reviewer 保持 `Scott-PyMu`。
- 回退路径不需要改动 `v0.1.1`，也不涉及真实安装器资产。
