//! M13-02（ADR-042 v0.7）rollback marker/CLI 数据回退集成测试。
//!
//! 测试豁免（AGENTS §2.2）：测试代码允许 unwrap/expect/panic。
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::fs;

use aether_store::layout::{
    initialize as initialize_layout, read_current, read_existing as read_layout, StorageLayout,
};
use aether_store::{
    apply_pending_rollback_marker, boot_prepare, read_rollback_marker, release_rollback,
    rollback_generation, write_rollback_marker, BootUpgradeOutcome, RollbackMarker, StoreError,
};
use rusqlite::params;

const BUILTIN_OPENCODE: &str = "01J00000000000000000000B05";

fn downgrade_to_v14(layout: &StorageLayout) {
    for path in layout.all_db_paths() {
        let connection = rusqlite::Connection::open(&path).expect("open db");
        connection
            .execute(
                "DELETE FROM providers WHERE id = ?1",
                params![BUILTIN_OPENCODE],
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
    let pointer = read_current(layout.data_dir()).expect("CURRENT");
    aether_store::layout::write_current(
        layout.data_dir(),
        &aether_store::layout::CurrentPointer {
            shards_sha256: aether_store::checksum(&bytes),
            ..pointer
        },
    )
    .expect("CURRENT hash");
}

fn v14_fixture() -> (tempfile::TempDir, String) {
    let dir = tempfile::tempdir().expect("temp");
    let layout = initialize_layout(dir.path(), "0.1.0", 1_700_000_000_000).expect("init");
    downgrade_to_v14(&layout);
    (dir, layout.generation().to_owned())
}

#[test]
fn rollback_uses_pre_upgrade_and_marker_blocks_auto_upgrade() {
    let (dir, old_generation) = v14_fixture();
    let outcome =
        boot_prepare(dir.path(), "0.1.0", 2, false, 2 * 1024 * 1024 * 1024).expect("upgrade");
    let BootUpgradeOutcome::Upgraded(report) = outcome else {
        panic!("期望 Upgraded，实际 {outcome:?}");
    };
    assert_eq!(report.old_generation, old_generation);
    let new_generation = read_current(dir.path()).expect("current").generation;
    assert_ne!(new_generation, old_generation);

    let rollback = rollback_generation(dir.path(), &old_generation, 20, 14, 10).expect("rollback");
    assert_eq!(rollback.to_generation, old_generation);
    assert_eq!(
        read_current(dir.path()).expect("CURRENT").generation,
        old_generation
    );
    let marker = read_rollback_marker(dir.path())
        .expect("marker")
        .expect("exists");
    assert_eq!(marker.phase, "committed");
    // 旧版本打开旧 generation：只读读取 v14 schema/数据（不迁移）。
    let old_layout = read_layout(dir.path()).expect("old layout");
    let old_db = rusqlite::Connection::open_with_flags(
        old_layout.main_db(),
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
    )
    .expect("old read-only");
    let old_schema: i64 = old_db
        .query_row(
            "SELECT COALESCE(MAX(version), 0) FROM schema_migrations",
            [],
            |row| row.get(0),
        )
        .expect("old schema");
    assert_eq!(old_schema, 14, "旧 generation 必须保持 v14");
    let sessions: i64 = old_db
        .query_row("SELECT COUNT(*) FROM sessions", [], |row| row.get(0))
        .expect("old sessions");
    assert_eq!(sessions, 0);
    drop(old_db);
    assert!(matches!(
        apply_pending_rollback_marker(dir.path(), 20, 14).expect("gate"),
        Some(RollbackMarker { .. })
    ));

    let error = boot_prepare(dir.path(), "0.1.0", 11, false, 2 * 1024 * 1024 * 1024)
        .expect_err("marker must block startup");
    assert!(
        matches!(error, StoreError::RollbackActive { .. }),
        "{error:?}"
    );

    assert!(release_rollback(dir.path()).expect("release"));
    assert!(read_rollback_marker(dir.path()).expect("marker").is_none());
    let outcome = boot_prepare(dir.path(), "0.1.0", 12, false, 2 * 1024 * 1024 * 1024)
        .expect("upgrade after release");
    assert!(matches!(outcome, BootUpgradeOutcome::Upgraded(_)));
    assert_ne!(
        read_current(dir.path()).expect("CURRENT").generation,
        old_generation
    );
    assert_eq!(
        aether_store::preflight_generation(dir.path(), "0.1.0", 13)
            .expect("preflight")
            .main
            .schema_version,
        20
    );
}

#[test]
fn stale_pending_marker_is_completed_from_pre_upgrade_target() {
    let (dir, old_generation) = v14_fixture();
    let _ = boot_prepare(dir.path(), "0.1.0", 2, false, 2 * 1024 * 1024 * 1024).expect("upgrade");
    let generations = dir.path().join("generations");
    let pre = fs::read_dir(&generations)
        .expect("generations")
        .flatten()
        .map(|entry| entry.path())
        .find(|path| {
            path.file_name()
                .map(|name| name.to_string_lossy().starts_with(".pre-upgrade-"))
                .unwrap_or(false)
        })
        .expect("pre-upgrade");
    let marker = RollbackMarker {
        v: 1,
        phase: "pending".to_owned(),
        from_generation: read_current(dir.path()).expect("current").generation,
        to_generation: old_generation.clone(),
        target_path: pre.to_string_lossy().to_string(),
        target_kind: "pre".to_owned(),
        created_at: 1,
        reason: "crash_window".to_owned(),
    };
    write_rollback_marker(dir.path(), &marker).expect("marker");
    let gate = apply_pending_rollback_marker(dir.path(), 20, 14)
        .expect("gate")
        .expect("marker");
    assert_eq!(gate.phase, "committed");
    assert_eq!(
        read_current(dir.path()).expect("CURRENT").generation,
        old_generation
    );
    assert!(!pre.exists(), "pre 目标必须 rename 到 generations/<id>");
    assert!(generations.join(&old_generation).is_dir());
}

#[test]
fn rollback_rejects_unknown_generation_without_marker() {
    let (dir, _) = v14_fixture();
    let error = rollback_generation(dir.path(), "gen-01J8ZQ00000000000000000099", 20, 14, 2)
        .expect_err("unknown target must fail");
    assert!(
        matches!(error, StoreError::LayoutInvalid { .. }),
        "{error:?}"
    );
    assert!(read_rollback_marker(dir.path()).expect("marker").is_none());
    assert!(read_layout(dir.path()).is_ok(), "current 不变");
}

#[test]
fn rollback_accepts_journal_recorded_old_generation_after_rename_failure() {
    let (dir, old_generation) = v14_fixture();
    let _ = boot_prepare(dir.path(), "0.1.0", 2, false, 2 * 1024 * 1024 * 1024).expect("upgrade");
    // 模拟 rename 失败：把 .pre-upgrade-* 移回 generations/<old>，并记录 upgrade-recovery。
    let generations = dir.path().join("generations");
    let pre = fs::read_dir(&generations)
        .expect("generations")
        .flatten()
        .map(|entry| entry.path())
        .find(|path| {
            path.file_name()
                .map(|name| {
                    name.to_string_lossy()
                        .ends_with(&format!("-{old_generation}"))
                })
                .unwrap_or(false)
        })
        .expect("pre");
    let fallback = generations.join(&old_generation);
    fs::rename(&pre, &fallback).expect("rename fallback");
    let recovery = serde_json::json!({
        "v": 1,
        "old_generation": old_generation,
        "reason": "rename_failed",
        "timestamp": 3
    });
    fs::write(
        dir.path().join("upgrade-recovery.json"),
        serde_json::to_vec(&recovery).expect("json"),
    )
    .expect("recovery");
    let report =
        rollback_generation(dir.path(), &old_generation, 20, 14, 4).expect("fallback rollback");
    assert_eq!(report.target_kind, "generation");
    assert_eq!(
        read_current(dir.path()).expect("CURRENT").generation,
        old_generation
    );
}

#[test]
fn rollback_refuses_ambiguous_pre_upgrade_targets() {
    let (dir, _) = v14_fixture();
    let target = "gen-01J8ZQ00000000000000000099";
    let generations = dir.path().join("generations");
    fs::create_dir_all(generations.join(format!(".pre-upgrade-1-{target}"))).expect("first");
    fs::create_dir_all(generations.join(format!(".pre-upgrade-2-{target}"))).expect("second");
    let error =
        rollback_generation(dir.path(), target, 20, 14, 1).expect_err("ambiguous must fail");
    assert!(error.to_string().contains("不唯一"), "{error:?}");
    assert!(read_rollback_marker(dir.path()).expect("marker").is_none());
}

#[test]
fn v1_restore_journal_does_not_block_rollback_marker_gate() {
    // 仅确保 marker gate 优先于 restore v1/v2 处理：marker committed + CURRENT==target。
    let (dir, old_generation) = v14_fixture();
    let marker = RollbackMarker {
        v: 1,
        phase: "committed".to_owned(),
        from_generation: old_generation.clone(),
        to_generation: old_generation.clone(),
        target_path: dir
            .path()
            .join("generations")
            .join(&old_generation)
            .to_string_lossy()
            .to_string(),
        target_kind: "generation".to_owned(),
        created_at: 1,
        reason: "test".to_owned(),
    };
    write_rollback_marker(dir.path(), &marker).expect("marker");
    let error = boot_prepare(dir.path(), "0.1.0", 2, false, 2 * 1024 * 1024 * 1024)
        .expect_err("rollback active");
    assert!(matches!(error, StoreError::RollbackActive { .. }));
}
