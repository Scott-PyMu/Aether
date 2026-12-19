# 扩展中心

[ADR-048](../adr/ADR-048-extension-hub.md) 对应 Skill、MCP 和 Plugin。桌面端从 [ExtensionsPage](../../apps/desktop/src/ExtensionsPage.tsx) 调用 [IPC 客户端](../../apps/desktop/src/extensions.ts)。[服务层](../../crates/aether-app/src/extensions/service.rs) 编排安装、信任、启用、更新与恢复。

| 现象 | 检查位置 |
| --- | --- |
| 安装或更新失败 | [包校验与暂存](../../crates/aether-app/src/extensions/packages.rs)、[存储操作](../../crates/aether-store/src/extensions.rs) |
| Skill 已启用但运行时找不到 | [共享视图](../../crates/aether-app/src/extensions/views.rs) 中的链接身份与目标路径 |
| MCP 已绑定但会话不可用 | [快照核验](../../crates/aether-app/src/extensions/snapshot.rs) 中的资产哈希、信任代次与凭据引用 |

会话创建时把 MCP 快照与会话记录一同提交。首次连接、重建和恢复前再次核验。旧会话缺少快照时按当前有效绑定建立初始快照。凭据服务暂不可用时返回可重试错误。

迁移 0020 的文件头与 Codex 配置中的受管区段标记保留合并前的编号，分别用于校验迁移和识别旧配置。当前业务码的来源以 [协议清单](../../packages/protocol/src/error_codes.json) 为准。
