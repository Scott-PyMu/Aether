//! 迁移框架（设计 D3 / 评审修订 #2）：`schema_migrations(version, checksum, applied_at)`。
//!
//! - **唯一版本机制**：不使用 `PRAGMA user_version`；
//! - 迁移文件经 `include_bytes!` 内嵌，checksum 为文件字节的 sha256；
//! - 单版本单事务（`BEGIN`/`COMMIT` 由框架包裹，迁移文件内禁止出现事务控制）；
//! - 启动时已应用版本的 checksum 与内嵌文件不一致 → 拒绝启动（防历史被改）。

use std::collections::BTreeMap;

use rusqlite::{params, Connection};
use sha2::{Digest, Sha256};

use crate::error::StoreError;

/// 迁移版本表名（唯一版本机制；禁止使用 `PRAGMA user_version`）。
pub const MIGRATIONS_TABLE: &str = "schema_migrations";

/// 内嵌迁移文件（`crates/aether-store/src/migration.rs` → 仓库 `migrations/`）。
#[derive(Debug, Clone, Copy)]
pub struct MigrationFile {
    pub version: i64,
    pub name: &'static str,
    /// 迁移文件原始字节；sha256 即校验口径。
    pub bytes: &'static [u8],
}

/// 全部已发布迁移（按版本升序）。
///
/// 已发布迁移文件不可修改（AGENTS.md §8）；差异一律追加 `NNNN_*.sql`（ADR-004 决策 6）。
pub const EMBEDDED_MIGRATIONS: &[MigrationFile] = &[
    MigrationFile {
        version: 1,
        name: "0001_init.sql",
        bytes: include_bytes!("../../../migrations/0001_init.sql"),
    },
    MigrationFile {
        version: 2,
        name: "0002_unique_keys.sql",
        bytes: include_bytes!("../../../migrations/0002_unique_keys.sql"),
    },
    MigrationFile {
        version: 3,
        name: "0003_p0_ui_extensions.sql",
        bytes: include_bytes!("../../../migrations/0003_p0_ui_extensions.sql"),
    },
    MigrationFile {
        version: 4,
        name: "0004_permission_mode_and_rules.sql",
        bytes: include_bytes!("../../../migrations/0004_permission_mode_and_rules.sql"),
    },
    MigrationFile {
        version: 5,
        name: "0005_audit_indexes.sql",
        bytes: include_bytes!("../../../migrations/0005_audit_indexes.sql"),
    },
    // M7-01/ADR-015：runtimes.enabled（用户启停偏好；启动矩阵与 runtime_disable/enable）。
    MigrationFile {
        version: 6,
        name: "0006_runtime_enabled.sql",
        bytes: include_bytes!("../../../migrations/0006_runtime_enabled.sql"),
    },
    // M7-09/ADR-026：presets 表 + 3 条内置播种 + sessions.preset_id（预设生效来源）。
    MigrationFile {
        version: 7,
        name: "0007_presets.sql",
        bytes: include_bytes!("../../../migrations/0007_presets.sql"),
    },
    // M7-07/ADR-025：会话检索 FTS5（sessions_fts/messages_fts + 同步触发器）。
    MigrationFile {
        version: 8,
        name: "0008_session_search_fts.sql",
        bytes: include_bytes!("../../../migrations/0008_session_search_fts.sql"),
    },
    // ADR-028/M7-10：供应商协议端点（providers.endpoints JSON；不存密钥）。
    MigrationFile {
        version: 9,
        name: "0009_provider_endpoints.sql",
        bytes: include_bytes!("../../../migrations/0009_provider_endpoints.sql"),
    },
    // ADR-031/M10-01：编排软删除/运行锚点/定义快照/attempt 幂等/运行视图索引。
    MigrationFile {
        version: 10,
        name: "0010_workflow_orchestration.sql",
        bytes: include_bytes!("../../../migrations/0010_workflow_orchestration.sql"),
    },
    // ADR-032/M10-02：子 Agent 结果表 + 注入体表 + 父会话树索引。
    MigrationFile {
        version: 11,
        name: "0011_subagent_results.sql",
        bytes: include_bytes!("../../../migrations/0011_subagent_results.sql"),
    },
    // ADR-035/M10-05：多模态附件外置元数据 + provider_models.capabilities。
    MigrationFile {
        version: 12,
        name: "0012_attachments.sql",
        bytes: include_bytes!("../../../migrations/0012_attachments.sql"),
    },
    // ADR-037/M10-07：调度器优先级/等待/重试元数据 + 队列索引。
    MigrationFile {
        version: 13,
        name: "0013_scheduler_queue.sql",
        bytes: include_bytes!("../../../migrations/0013_scheduler_queue.sql"),
    },
    // ADR-039 v1.0/M10-09：会话分片映射 + 删除 tombstone（主库/分片库均完整执行）。
    MigrationFile {
        version: 14,
        name: "0014_session_shard.sql",
        bytes: include_bytes!("../../../migrations/0014_session_shard.sql"),
    },
    // ADR-041/M11-01：内置供应商 OpenCode Go（固定 ULID；enabled=0、is_builtin=1）。
    MigrationFile {
        version: 15,
        name: "0015_opencode_go_provider.sql",
        bytes: include_bytes!("../../../migrations/0015_opencode_go_provider.sql"),
    },
    // ADR-045 v0.2：工作区 SSH 传输维度（只增列/索引；既有行默认 local）。
    MigrationFile {
        version: 16,
        name: "0016_workspace_ssh_transport.sql",
        bytes: include_bytes!("../../../migrations/0016_workspace_ssh_transport.sql"),
    },
    // ADR-047：presets → bots 原地演进 + sessions 显式会话形态/派遣名册。
    MigrationFile {
        version: 17,
        name: "0017_bot_mode.sql",
        bytes: include_bytes!("../../../migrations/0017_bot_mode.sql"),
    },
    // Bot 运行位置（跟随会话 / 本机 / 指定工作区）+ 目标工作区 id（历史列保留）。
    MigrationFile {
        version: 18,
        name: "0018_bot_execution_target.sql",
        bytes: include_bytes!("../../../migrations/0018_bot_execution_target.sql"),
    },
    // Bot 运行位置改为本机 / 服务器绑定（新列 execution_location + execution_server_id）。
    MigrationFile {
        version: 19,
        name: "0019_bot_execution_server.sql",
        bytes: include_bytes!("../../../migrations/0019_bot_execution_server.sql"),
    },
    // ADR-048 扩展中心（Skill / MCP / Plugin）：10 表 + 4 触发器。
    MigrationFile {
        version: 20,
        name: "0020_extension_hub.sql",
        bytes: include_bytes!("../../../migrations/0020_extension_hub.sql"),
    },
    // ADR-048 修订：扩展绑定归属 Bot（Bot 决定实际执行的 Agent 与本地/远端位置）。
    MigrationFile {
        version: 21,
        name: "0021_bot_extension_bindings.sql",
        bytes: include_bytes!("../../../migrations/0021_bot_extension_bindings.sql"),
    },
    // 设计 v1.1：新版显式工作流图运行引擎、触发队列、任务看板与工作树管理。
    MigrationFile {
        version: 22,
        name: "0022_workflow_v2.sql",
        bytes: include_bytes!("../../../migrations/0022_workflow_v2.sql"),
    },
];

/// 迁移文件 sha256（小写十六进制）。
pub fn checksum(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

/// 迁移记录。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AppliedMigration {
    pub version: i64,
    pub checksum: String,
    pub applied_at: i64,
}

/// 应用内嵌迁移清单（0 → 最新）。
///
/// 返回本次实际应用的迁移（幂等：重复调用返回空列表）。
pub fn migrate(conn: &mut Connection) -> Result<Vec<AppliedMigration>, StoreError> {
    migrate_with(conn, EMBEDDED_MIGRATIONS)
}

/// 以指定迁移清单执行迁移（测试用于注入「被篡改的文件」）。
///
/// 流程：读 `schema_migrations` → 校验已应用版本 checksum → 逐版本单事务执行 → 写版本记录。
pub fn migrate_with(
    conn: &mut Connection,
    migrations: &[MigrationFile],
) -> Result<Vec<AppliedMigration>, StoreError> {
    validate(migrations)?;
    let program_max = migrations.last().map_or(0, |item| item.version);
    let recorded = read_recorded(conn)?;

    for (version, row) in &recorded {
        let Some(file) = migrations.iter().find(|item| item.version == *version) else {
            return Err(StoreError::SchemaNewerThanProgram {
                database: *version,
                program: program_max,
            });
        };
        let recomputed = checksum(file.bytes);
        if recomputed != row.checksum {
            return Err(StoreError::MigrationChecksumMismatch {
                version: *version,
                name: file.name,
                recorded: row.checksum.clone(),
                recomputed,
            });
        }
    }

    let mut applied = Vec::new();
    for file in migrations {
        if recorded.contains_key(&file.version) {
            continue;
        }
        let sql = std::str::from_utf8(file.bytes)
            .map_err(|_| StoreError::InvalidMigrationEncoding { name: file.name })?;
        let digest = checksum(file.bytes);
        let applied_at = now_ms();

        let transaction = conn.transaction()?;
        transaction.execute_batch(sql)?;
        transaction.execute(
            "INSERT INTO schema_migrations (version, checksum, applied_at) VALUES (?1, ?2, ?3)",
            params![file.version, digest, applied_at],
        )?;
        transaction.commit()?;

        applied.push(AppliedMigration {
            version: file.version,
            checksum: digest,
            applied_at,
        });
    }
    Ok(applied)
}

/// 已应用的迁移记录（按版本升序；`schema_migrations` 不存在时为空）。
pub fn applied_migrations(conn: &Connection) -> Result<Vec<AppliedMigration>, StoreError> {
    Ok(read_recorded(conn)?.into_values().collect())
}

fn validate(migrations: &[MigrationFile]) -> Result<(), StoreError> {
    if migrations.is_empty() {
        return Err(StoreError::InvalidMigrationSet {
            reason: "迁移清单为空".to_owned(),
        });
    }
    let mut previous = 0;
    for migration in migrations {
        if migration.version <= previous {
            return Err(StoreError::InvalidMigrationSet {
                reason: format!(
                    "迁移版本必须严格升序：v{} 出现在 v{previous} 之后",
                    migration.version
                ),
            });
        }
        if migration.name.is_empty() {
            return Err(StoreError::InvalidMigrationSet {
                reason: format!("迁移 v{} 缺少文件名", migration.version),
            });
        }
        previous = migration.version;
    }
    Ok(())
}

fn read_recorded(conn: &Connection) -> Result<BTreeMap<i64, AppliedMigration>, StoreError> {
    let exists: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1)",
        [MIGRATIONS_TABLE],
        |row| row.get(0),
    )?;
    if !exists {
        return Ok(BTreeMap::new());
    }

    let mut statement = conn
        .prepare("SELECT version, checksum, applied_at FROM schema_migrations ORDER BY version")?;
    let rows = statement.query_map([], |row| {
        Ok(AppliedMigration {
            version: row.get(0)?,
            checksum: row.get(1)?,
            applied_at: row.get(2)?,
        })
    })?;
    let mut recorded = BTreeMap::new();
    for row in rows {
        let row = row?;
        recorded.insert(row.version, row);
    }
    Ok(recorded)
}

fn now_ms() -> i64 {
    match std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH) {
        Ok(duration) => i64::try_from(duration.as_millis()).unwrap_or(i64::MAX),
        Err(_) => 0,
    }
}
