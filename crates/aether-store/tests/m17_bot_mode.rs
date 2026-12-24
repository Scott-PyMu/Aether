//! ADR-047：`presets → bots` 原地迁移与会话形态锁定（WBS T1-1/T1-2）。
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use aether_store::{
    migrate_with, StoreCommand, StoreRuntime, WorkflowCommand, WorkflowRecord, WriteQueueConfig,
    EMBEDDED_MIGRATIONS,
};
use rusqlite::Connection;
use tokio::runtime::Handle;

const PRESET: &str = "01J00000000000000000000P03";
const SESSION: &str = "01J8ZQ5R0N7W9Y8X6V4T2S0K1A";

#[test]
fn migration_backfills_single_bot_sessions_and_preserves_snapshot_after_delete() {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("aether.db");
    let mut connection = Connection::open(&db).unwrap();

    // 历史库：应用到 v16（presets + sessions.preset_id）。
    let before: Vec<_> = EMBEDDED_MIGRATIONS
        .iter()
        .filter(|file| file.version <= 16)
        .copied()
        .collect();
    migrate_with(&mut connection, &before).unwrap();
    connection
        .execute(
            "INSERT INTO runtimes (id, name, kind, version, protocol, capabilities, endpoint, config, \
             status, status_reason, last_seen_at, created_at, updated_at) \
             VALUES ('mock', 'Mock', 'mock', '0.1.0', '1.0', '[]', NULL, '{}', 'ready', NULL, NULL, 1, 1)",
            [],
        )
        .unwrap();
    connection
        .execute(
            "INSERT INTO sessions (id, runtime_id, workspace_id, parent_session_id, title, status, \
             model, thinking_depth, permission_mode, system_prompt, config, token_usage, created_at, \
             updated_at, closed_at, preset_id, shard_id, deletion_pending) \
             VALUES (?1, 'mock', NULL, NULL, '历史审查会话', 'idle', NULL, 2, 'workspace_write', \
             '<!-- aether:preset:01J00000000000000000000P03 -->\n冻结提示词', '{}', '{}', 1, 1, NULL, ?2, 0, 0)",
            rusqlite::params![SESSION, PRESET],
        )
        .unwrap();

    // 应用 0017。
    migrate_with(&mut connection, EMBEDDED_MIGRATIONS).unwrap();

    // bots 保留既有 id / 名称 / 内置标记，并初始化白名单与来源。
    let builtin: (String, i64, String, String) = connection
        .query_row(
            "SELECT name, is_builtin, tool_allowlist_json, accepts_from_json FROM bots WHERE id = ?1",
            [PRESET],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .unwrap();
    assert_eq!(builtin.0, "代码审查");
    assert_eq!(builtin.1, 1);
    assert_eq!(builtin.2, "[\"fs.read\"]");
    assert!(builtin.3.contains("general_assistant"));

    // 历史单 Bot 会话：显式形态 + 名称快照。
    let (session_type, snapshot, bot_id): (String, Option<String>, Option<String>) = connection
        .query_row(
            "SELECT session_type, bot_name_snapshot, bot_id FROM sessions WHERE id = ?1",
            [SESSION],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .unwrap();
    assert_eq!(session_type, "single_bot");
    assert_eq!(snapshot.as_deref(), Some("代码审查"));
    assert_eq!(bot_id.as_deref(), Some(PRESET));

    // 物理删除 Bot：bot_id 置空，session_type 与名称快照保持（不得退化 general）。
    connection
        .execute("DELETE FROM bots WHERE id = ?1", [PRESET])
        .unwrap();
    let (session_type, snapshot, bot_id): (String, Option<String>, Option<String>) = connection
        .query_row(
            "SELECT session_type, bot_name_snapshot, bot_id FROM sessions WHERE id = ?1",
            [SESSION],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .unwrap();
    assert_eq!(session_type, "single_bot");
    assert_eq!(snapshot.as_deref(), Some("代码审查"));
    assert!(bot_id.is_none(), "ON DELETE SET NULL");
}

#[test]
fn migration_keeps_preset_rows_and_renames_columns() {
    let dir = tempfile::tempdir().unwrap();
    let mut connection = Connection::open(dir.path().join("aether.db")).unwrap();
    migrate_with(&mut connection, EMBEDDED_MIGRATIONS).unwrap();

    let presets_table: i64 = connection
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'presets'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(presets_table, 0, "presets 已原地重命名为 bots");
    let bots: i64 = connection
        .query_row("SELECT COUNT(*) FROM bots", [], |row| row.get(0))
        .unwrap();
    assert_eq!(bots, 3, "3 个内置 Bot 无损迁移");

    let columns: Vec<String> = connection
        .prepare("SELECT name FROM pragma_table_info('bots')")
        .unwrap()
        .query_map([], |row| row.get::<_, String>(0))
        .unwrap()
        .map(Result::unwrap)
        .collect();
    for required in [
        "description",
        "runtime_id",
        "model_fallback_json",
        "permission_json",
        "tool_allowlist_json",
        "delegate_limit",
        "accepts_from_json",
        "memory_enabled",
        "archived_at",
        "execution_target",
        "execution_workspace_id",
        "execution_location",
        "execution_server_id",
    ] {
        assert!(
            columns.iter().any(|name| name == required),
            "缺少 {required}"
        );
    }
    let session_columns: Vec<String> = connection
        .prepare("SELECT name FROM pragma_table_info('sessions')")
        .unwrap()
        .query_map([], |row| row.get::<_, String>(0))
        .unwrap()
        .map(Result::unwrap)
        .collect();
    assert!(session_columns.iter().any(|name| name == "bot_id"));
    assert!(!session_columns.iter().any(|name| name == "preset_id"));
    assert!(session_columns.iter().any(|name| name == "session_type"));
    assert!(session_columns
        .iter()
        .any(|name| name == "bot_name_snapshot"));
    assert!(session_columns
        .iter()
        .any(|name| name == "allowed_bots_json"));
    assert!(session_columns
        .iter()
        .any(|name| name == "bot_delegation_counts_json"));
}


/// 工作流定义表硬删除与版本控制（旧 v1 运行/节点表已删除）。
#[tokio::test(flavor = "multi_thread")]
async fn workflow_definition_hard_delete_round_trip() {
    let dir = tempfile::tempdir().unwrap();
    let runtime = StoreRuntime::open(
        dir.path().join("aether.db"),
        WriteQueueConfig::default(),
        &Handle::current(),
    )
    .unwrap();
    let write = runtime.queue().clone();
    let reads = runtime.reads().clone();

    let record = WorkflowRecord {
        id: "wf-1".to_owned(),
        name: "发布检查".to_owned(),
        description: None,
        version: 1,
        definition: "{\"schema_version\":2,\"name\":\"w\",\"nodes\":[],\"edges\":[]}"
            .to_owned(),
        is_template: false,
        created_at: 1,
        updated_at: 1,
    };
    write
        .execute(StoreCommand::Workflow {
            command: WorkflowCommand::InsertWorkflow {
                workflow: record.clone(),
            },
        })
        .await
        .unwrap();
    assert_eq!(reads.workflow("wf-1", false).await.unwrap().unwrap().version, 1);

    let mut updated = record.clone();
    updated.name = "发布检查 v2".to_owned();
    updated.version = 2;
    write
        .execute(StoreCommand::Workflow {
            command: WorkflowCommand::UpdateWorkflow {
                workflow: updated,
                expected_version: 1,
            },
        })
        .await
        .unwrap();
    assert_eq!(reads.workflow("wf-1", false).await.unwrap().unwrap().version, 2);

    write
        .execute(StoreCommand::Workflow {
            command: WorkflowCommand::DeleteWorkflow {
                id: "wf-1".to_owned(),
                updated_at: 3,
            },
        })
        .await
        .unwrap();
    assert!(reads.workflow("wf-1", false).await.unwrap().is_none());

    runtime.shutdown().await.unwrap();
}
