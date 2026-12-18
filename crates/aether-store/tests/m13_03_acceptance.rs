//! M13-03（ADR-042 §8）验收补充：generation 外数据不随升级/恢复移动或删除。
//!
//! 测试豁免（AGENTS §2.2）：测试代码允许 unwrap/expect/panic。
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::fs;
use std::path::Path;

use aether_store::layout::{
    initialize as initialize_layout, read_existing as read_layout, StorageLayout,
};
use aether_store::{boot_prepare, BootUpgradeOutcome};

const SESSION: &str = "01J8ZQ00000000000000000001";
const BUILTIN_OPENCODE: &str = "01J00000000000000000000B05";

fn downgrade_to_v14(layout: &StorageLayout) {
    for path in layout.all_db_paths() {
        let connection = rusqlite::Connection::open(&path).expect("open db");
        connection
            .execute(
                "DELETE FROM providers WHERE id = ?1",
                rusqlite::params![BUILTIN_OPENCODE],
            )
            .expect("delete builtin");
        connection
            .execute("DELETE FROM schema_migrations WHERE version >= 15", [])
            .expect("delete v15+ record");
        connection
            .execute_batch(
                "DROP INDEX IF EXISTS idx_workspaces_transport_root;\
                 ALTER TABLE workspaces DROP COLUMN ssh_last_error;\
                 ALTER TABLE workspaces DROP COLUMN ssh_last_status;\
                 ALTER TABLE workspaces DROP COLUMN remote_runtime_version;\
                 ALTER TABLE workspaces DROP COLUMN remote_arch;\
                 ALTER TABLE workspaces DROP COLUMN remote_os;\
                 ALTER TABLE workspaces DROP COLUMN ssh_host_key_fingerprint;\
                 ALTER TABLE workspaces DROP COLUMN ssh_key_path;\
                 ALTER TABLE workspaces DROP COLUMN ssh_credential_ref;\
                 ALTER TABLE workspaces DROP COLUMN ssh_auth_kind;\
                 ALTER TABLE workspaces DROP COLUMN ssh_username;\
                 ALTER TABLE workspaces DROP COLUMN ssh_port;\
                 ALTER TABLE workspaces DROP COLUMN ssh_host;\
                 ALTER TABLE workspaces DROP COLUMN transport;\
                 DROP INDEX IF EXISTS idx_bots_archived_at;\
                 DROP INDEX IF EXISTS idx_bots_runtime_id;\
                 DROP INDEX IF EXISTS idx_sessions_bot_id;\
                 ALTER TABLE sessions DROP COLUMN session_type;\
                 ALTER TABLE sessions DROP COLUMN bot_name_snapshot;\
                 ALTER TABLE sessions DROP COLUMN allowed_bots_json;\
                 ALTER TABLE sessions DROP COLUMN bot_delegation_counts_json;\
                 ALTER TABLE sessions RENAME COLUMN bot_id TO preset_id;\
                 ALTER TABLE bots DROP COLUMN execution_server_id;\
                 ALTER TABLE bots DROP COLUMN execution_location;\
                 ALTER TABLE bots DROP COLUMN execution_workspace_id;\
                 ALTER TABLE bots DROP COLUMN execution_target;\
                 ALTER TABLE bots RENAME TO presets;\
                 ALTER TABLE presets DROP COLUMN description;\
                 ALTER TABLE presets DROP COLUMN avatar_ref;\
                 ALTER TABLE presets DROP COLUMN runtime_id;\
                 ALTER TABLE presets DROP COLUMN model_id;\
                 ALTER TABLE presets DROP COLUMN thinking_depth;\
                 ALTER TABLE presets DROP COLUMN model_fallback_json;\
                 ALTER TABLE presets DROP COLUMN permission_json;\
                 ALTER TABLE presets DROP COLUMN tool_allowlist_json;\
                 ALTER TABLE presets DROP COLUMN delegate_limit;\
                 ALTER TABLE presets DROP COLUMN accepts_from_json;\
                 ALTER TABLE presets DROP COLUMN can_delegate_to_json;\
                 ALTER TABLE presets DROP COLUMN memory_enabled;\
                 ALTER TABLE presets DROP COLUMN archived_at;\
                 DROP TABLE IF EXISTS skill_view_entries;\
                 DROP TABLE IF EXISTS skill_bindings;\
                 DROP TABLE IF EXISTS mcp_bindings;\
                 DROP TABLE IF EXISTS mcp_tool_cache;\
                 DROP TABLE IF EXISTS plugin_update_journal;\
                 DROP TABLE IF EXISTS session_mcp_snapshots;\
                 DROP TABLE IF EXISTS mcp_servers;\
                 DROP TABLE IF EXISTS skills;\
                 DROP TABLE IF EXISTS plugin_bindings;\
                 DROP TABLE IF EXISTS plugins;",
            )
            .expect("drop 0016/0017/0018 columns");
    }
    let mut manifest: serde_json::Value =
        serde_json::from_slice(&fs::read(layout.shards_json()).expect("read shards"))
            .expect("parse");
    manifest["schema_version"] = serde_json::json!(14);
    if let Some(shards) = manifest["shards"].as_array_mut() {
        for shard in shards {
            shard["schema_version"] = serde_json::json!(14);
        }
    }
    let bytes = serde_json::to_vec_pretty(&manifest).expect("bytes");
    fs::write(layout.shards_json(), &bytes).expect("write shards");
    let pointer = aether_store::read_current(layout.data_dir()).expect("CURRENT");
    aether_store::write_current(
        layout.data_dir(),
        &aether_store::CurrentPointer {
            shards_sha256: aether_store::checksum(&bytes),
            ..pointer
        },
    )
    .expect("CURRENT hash");
}

fn v14_fixture() -> (tempfile::TempDir, StorageLayout) {
    let dir = tempfile::tempdir().expect("temp");
    let layout = initialize_layout(dir.path(), "0.1.0", 1_700_000_000_000).expect("init");
    {
        let store = aether_store::Store::open(layout.main_db()).expect("main");
        store
            .execute_write(
                "INSERT OR IGNORE INTO runtimes (id, name, kind, version, created_at, updated_at) \
                 VALUES ('mock', 'Mock', 'mock', '0.1.0', 1, 1)",
            )
            .expect("runtime");
        store
            .execute_write(&format!(
                "INSERT INTO sessions (id, runtime_id, title, status, created_at, updated_at, shard_id) \
                 VALUES ('{SESSION}', 'mock', 't', 'idle', 1, 1, {})",
                aether_store::shard_for(SESSION)
            ))
            .expect("session");
    }
    downgrade_to_v14(&layout);
    (dir, layout)
}

fn seed_external(data_dir: &Path) -> Vec<(String, Vec<u8>)> {
    let files = [
        ("attachments/sha256/aa/file.bin", b"attachment".to_vec()),
        ("artifacts/run-1/tool.txt", b"artifact".to_vec()),
        ("logs/aetherd.log", b"log".to_vec()),
        ("backups/external/manifest.json", b"backup".to_vec()),
        ("workspaces/memory/notes.md", b"memory".to_vec()),
    ];
    for (relative, bytes) in &files {
        let path = data_dir.join(relative);
        fs::create_dir_all(path.parent().expect("parent")).expect("dirs");
        fs::write(&path, bytes).expect("write external");
    }
    files
        .into_iter()
        .map(|(path, bytes)| (path.to_owned(), bytes))
        .collect()
}

#[test]
fn upgrade_does_not_touch_generation_external_data() {
    let (dir, layout) = v14_fixture();
    let external = seed_external(dir.path());
    let outcome =
        boot_prepare(dir.path(), "0.1.0", 2, false, 2 * 1024 * 1024 * 1024).expect("upgrade");
    assert!(matches!(outcome, BootUpgradeOutcome::Upgraded(_)));
    for (relative, expected) in external {
        let actual = fs::read(dir.path().join(&relative)).expect("external remains");
        assert_eq!(actual, expected, "{relative} 不得被升级移动/删除");
    }
    let new_layout = read_layout(dir.path()).expect("new layout");
    assert_ne!(new_layout.generation(), layout.generation());
    assert!(dir.path().join("attachments").is_dir());
    assert!(dir.path().join("artifacts").is_dir());
    assert!(dir.path().join("backups").is_dir());
}
