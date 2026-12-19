# 适配器

[执行器](../../crates/aether-app/src/adapter_executor.rs) 按运行时取得连接，维护核心会话与适配器会话的映射。[会话客户端](../../crates/aether-adapters/src/session_client.rs) 封装创建、发送、中断和释放，按本次运行汇总流式事件。

| 问题 | 检查位置 |
| --- | --- |
| 消息字段、方法名或超时不一致 | [Rust 协议](../../crates/aether-adapters/src/protocol.rs) 与 [适配器 SDK](../../packages/adapter-sdk/src/protocol.ts) |
| 连接中断或响应错配 | [连接管理](../../crates/aether-adapters/src/connection.rs) |
| 工具执行受阻 | [权限回环](../../crates/aether-app/src/permission_loop.rs) 与 [注入工具回环](../../crates/aether-adapters/src/tool_loop.rs) |

Bot 记忆工具由 [记忆桥](../../packages/adapter-sdk/src/memory-bridge.ts) 暴露。扩展中心的 MCP 配置来自[会话快照](extensions.md)。二者可共用运行时的 MCP 接口，授权来源各有约束。

决策沿革见 ADR-008、015、027、043、045、046。
