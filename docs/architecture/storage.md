# 存储与恢复

[代际布局](../../crates/aether-store/src/layout.rs) 使用 `CURRENT` 指向活动代。该代包含主库 `aether.db`、八个事件分片和分片清单。排查事件缺失时，先确认活动代和分片，再核对写入与读回。

- 启动时，[预检](../../crates/aether-store/src/preflight.rs) 比对已应用迁移的 SHA-256。[迁移注册表](../../crates/aether-store/src/migration.rs) 内嵌 SQL 原始字节，修改历史注释也会改变校验值。
- 运行时，[写入队列](../../crates/aether-store/src/write_queue.rs) 串行处理写入并分批提交。读连接池使用独立的只读连接。
- 备份时，[代际备份](../../crates/aether-store/src/generation_backup.rs) 将主库、事件分片和清单一起保存。恢复过程见 [restore_v2](../../crates/aether-store/src/restore_v2.rs)。

Bot 迁移从 [0017](../../migrations/0017_bot_mode.sql) 开始。扩展中心实际注册为 [0020](../../migrations/0020_extension_hub.sql)，文件头保留合并前的编号。事件分库预案见 ADR-038，落地布局与启动检查见 ADR-039、040，升级路径见 ADR-042。
