# M13-03 收尾 Spec：跨平台 CI 归档与状态口径

```yaml
task_id: M13-03
goal: >
  推送 M13-01/02/03 提交并归档 GitHub Actions m13-upgrade-matrix 的
  Windows/Ubuntu/macOS 实际结果；修正 M13-03 崩溃矩阵口径为批准范围；
  同步 M11-01 为“部分执行、DoD-8/9 保持打开”；补 G13 C2/C3 用户可见
  硬件边界文档。不修改代码、契约计数、阈值或数据布局。
non_goals:
  - 执行 M11-01 DoD-8/9 真实失败路径（无测试账号/密钥；用户选择保持打开）
  - M10-00/I7 冻结基线重录、P3–P6、macOS 签名/公证
  - 修改 ADR-042 决策或正式版 floor
impact:
  surfaces:
    - docs/M13-03-证据.md
    - docs/M13-03-发布清单.md
    - docs/P2-架构迁移-实施计划与验收标准.md（M11-01 状态）
    - docs/M11-01-证据.md
    - README.md
    - docs/M10-G13-硬件与数据规模边界.md（新增）
  tier: L1（docs-only；CI 为外部执行）
test_plan:
  - GitHub Actions ci run（main de6c16b）的 m13-upgrade-matrix：
    windows-latest / ubuntu-latest / macos-latest 三 job；记录 run ID、结论、artifact
  - pnpm verify:m13-03（Windows 本机）
  - 文档检查：命令 87 / 业务码 35 / 设置键 11 / 迁移 0015 / 锚点 29 不变
rollback: >
  仅回退本文档/证据提交；无代码、schema 或数据变更。CI 结果按 GitHub 页面为准，
  不以本机结果替代。
evidence: docs/evidence/M13-03/closeout-spec.md + closeout-approval.json + docs/M13-03-证据.md
```

## 验收

- `m13-upgrade-matrix` 三个 OS job 结果已记录到 `docs/M13-03-证据.md` §3.1；失败则记录失败并停止宣称跨平台项完成。
- M11-01 状态明确为部分执行；DoD-8/9 仍打开，未用离线/fake upstream 冒充。
- README 与专门文档包含最低 SSD、SATA SSD dirty 8、HDD 边界；链接 G13 §5/§10。
