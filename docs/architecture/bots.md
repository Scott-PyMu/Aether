# Bot 与编排

[ADR-047](../adr/ADR-047-bot-mode.md) 对应 Bot 模式。[领域类型](../../crates/aether-core/src/domain.rs) 区分普通助手会话和单 Bot 会话。创建时由 [SessionBackend](../../crates/aether-app/src/session_backend.rs) 解析 `bot_id`，旧客户端仍可使用 `preset_id`。

- 单 Bot 会话锁定所选 Bot。创建时加载[自有记忆](../../crates/aether-app/src/bot_memory.rs)，后续保存的记忆在新会话生效。工具范围见[权限与审计](permissions.md)。
- 普通助手会话根据派遣名册和目标 Bot 的授权生成工具。[派遣控制](../../crates/aether-app/src/bot_delegation.rs) 管理首次派遣确认、记忆写入确认和取消。
- 工作流 Bot 节点与会话派遣共用 [Bot 内核](../../crates/aether-app/src/bot_kernel.rs)。[工作流引擎](../../crates/aether-app/src/workflow/engine.rs) 负责节点输入、状态持久化、重试和取消。

预设演进见 ADR-026，工作流与子 Agent 见 ADR-031、032。
