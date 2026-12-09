# ADR-044 Stable Release v0.1.1 Evidence

| 项 | 内容 |
|---|---|
| 日期 | 2026-12-08 |
| 结论 | **PASS**；Windows/Linux 正式发布，macOS 暂不支持 |
| Tag | `v0.1.1` → `d226e36a32cbdc8c06290131143a11a1f572aafb` |
| Release | https://github.com/Scott-PyMu/Aether/releases/tag/v0.1.1（published 2026-12-08T16:05:18Z；非 draft/prerelease） |
| Workflow run | https://github.com/Scott-PyMu/Aether/actions/runs/48086650416（success） |
| Environment | `release` deployment success；reviewer `Scott-PyMu`；wait timer 60m；`prevent_self_review=false`（单维护者配置） |
| 资产 | `Aether-0.1.1-x64.msi`（164,540,416 B）、`Aether-0.1.1-amd64.deb`（143,511,760 B）、`Aether-0.1.1-x86_64.AppImage`（142,194,136 B）、`SHA256SUMS.txt`（315 B） |
| macOS | x64/arm64 jobs skipped；**无 DMG** |
| 发布后核对 | Release 资产与 run 产物一致；无 draft/prerelease；tag 指向 `d226e36a` |

## SHA256SUMS

```text
78e37006f62b53901b7d899b14f2454a7f8d03f68d3ac358f468149877d94249  Aether-0.1.1-amd64.deb
20560f89cb2eb334f34395bbfe91827705379f69ff68b975a20755aad7d89db9  Aether-0.1.1-x86_64.AppImage
0329c274014b32b20175be1969318a5c2e87f3086f19f14a88055f4f3dbeb341  Aether-0.1.1-x64.msi
```

## 备注

- 版本单一来源为 `Cargo.toml [workspace.package].version = 0.1.1`；`pnpm version:sync` 同步 package.json / `version.ts`。
- macOS stable 仍不支持；未来启用需 Developer ID 签名/公证 + 新批准/ADR + 更新 `docs/ops/release-support.json`。
- 回退演练见 `docs/evidence/ADR-044/rollback-drill.md`。
