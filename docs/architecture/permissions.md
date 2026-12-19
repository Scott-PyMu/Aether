# 权限与审计

[会话创建](../../crates/aether-app/src/session_backend.rs) 在调用方省略 `permission_mode` 时使用 `danger_full_access`，并要求绑定工作区。显式档位和旧会话按实际保存值执行。桌面端的档位显示不能单独说明某次工具调用的权限。

| 决策 | 作用 |
| --- | --- |
| [Bot 的 D-047-5](../adr/ADR-047-bot-mode.md) | [能力门禁](../../crates/aether-security/src/bot_gate.rs) 将规范化工具名投影到运行时，合成 Bot 限制和会话权限。 |
| [扩展中心的 D-048-5](../adr/ADR-048-extension-hub.md) | 定义新会话的默认档位和旧会话的兼容行为。 |

适配器的权限请求经 [PermissionServiceGate](../../crates/aether-app/src/permission_loop.rs) 进入 [PermissionService](../../crates/aether-control/src/permission.rs)。需要审批时，服务记录待处理票据，等待决议，写入审计并发送事件。排查超时或中断时，同时核对取消信号与票据最终状态。

决策沿革见 ADR-014、019、023、047、048。
