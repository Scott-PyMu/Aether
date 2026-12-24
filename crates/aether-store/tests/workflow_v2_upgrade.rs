//! 设计 v1.1 AC-8a：0022 升级迁移永久清除旧版工作流定义/运行/节点台账/内部任务，
//! 保留无关任务、工作区等数据，并创建新版表与索引。
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

mod common;

use aether_store::{
    migrate_with, Store, EMBEDDED_MIGRATIONS,
};
use rusqlite::Connection;

#[test]
fn migration_0022_clears_legacy_workflow_records_and_keeps_unrelated_data() {
    let dir = common::temp_dir("workflow-v2-upgrade-cleanup");
    let path = common::db_path(&dir);
    {
        let mut conn = Connection::open(&path).unwrap();
        let before: Vec<_> = EMBEDDED_MIGRATIONS
            .iter()
            .take_while(|migration| migration.version <= 21)
            .copied()
            .collect();
        migrate_with(&mut conn, &before).unwrap();
        conn.execute_batch(
            "INSERT INTO runtimes (id, name, kind, version, protocol, status, config, created_at, updated_at) \
               VALUES ('mock', 'Mock', 'mock', '0.1.0', '1.0', 'ready', '{}', 1, 1);
             INSERT INTO workspaces (id, name, root_path, created_at, updated_at) \
               VALUES ('ws-keep', '保留工作区', 'E:\\keep', 1, 1);
             INSERT INTO workflows (id, name, version, definition, is_template, created_at, updated_at, deleted_at) \
               VALUES ('wf-old', '旧编排', 1, '{\"schema_version\":1}', 0, 1, 1, NULL),
                      ('wf-soft-deleted', '旧软删编排', 2, '{\"schema_version\":1}', 0, 1, 1, 2);
             INSERT INTO workflow_runs (id, workflow_id, status, context, started_at, finished_at) \
               VALUES ('run-old', 'wf-old', 'succeeded', '{}', 1, 2);
             INSERT INTO node_runs (id, workflow_run_id, node_id, status, input, output, attempt, started_at, finished_at) \
               VALUES ('node-old', 'run-old', 'n1', 'succeeded', '{}', '{}', 1, 1, 2);
             INSERT INTO tasks (id, workflow_run_id, node_id, type, status, created_at, updated_at) \
               VALUES ('task-old', 'run-old', 'n1', 'workflow_node', 'completed', 1, 2),
                      ('task-unrelated', NULL, NULL, 'chat', 'queued', 1, 2);",
        )
        .unwrap();
    }

    let store = Store::open(&path).unwrap();
    let conn = store.connection();
    let count = |sql: &str| -> i64 { conn.query_row(sql, [], |row| row.get(0)).unwrap() };
    assert_eq!(
        count("SELECT COUNT(*) FROM workflows"),
        0,
        "升级前旧定义（含软删）必须清零"
    );
    assert_eq!(
        count("SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name IN ('workflow_runs','node_runs')"),
        0,
        "旧版运行/节点表必须直接删除"
    );
    assert_eq!(
        count("SELECT COUNT(*) FROM pragma_table_info('workflows') WHERE name = 'deleted_at'"),
        0,
        "新版 workflows 表不含旧软删列"
    );
    assert_eq!(
        count("SELECT COUNT(*) FROM tasks WHERE workflow_run_id IS NOT NULL"),
        0,
        "旧工作流内部任务必须清零"
    );
    assert_eq!(
        count("SELECT COUNT(*) FROM tasks WHERE id = 'task-unrelated'"),
        1,
        "无关任务必须保留"
    );
    assert_eq!(
        count("SELECT COUNT(*) FROM workspaces WHERE id = 'ws-keep'"),
        1,
        "无关工作区必须保留"
    );
    assert_eq!(
        count("SELECT COUNT(*) FROM runtimes WHERE id = 'mock'"),
        1,
        "运行时表数据必须保留"
    );
    assert_eq!(
        count("SELECT COUNT(*) FROM workflow_runs_v2"),
        0
    );
    assert_eq!(
        count("SELECT COUNT(*) FROM board_tasks"),
        0
    );
    assert_eq!(
        count("SELECT COUNT(*) FROM pragma_table_info('workflow_triggers_v2') WHERE name = 'tz_key'"),
        1,
        "新触发器表包含时区规则指纹列"
    );
    assert_eq!(
        conn.query_row(
            "SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1",
            [],
            |row| row.get::<_, i64>(0)
        )
        .unwrap(),
        22
    );
}
