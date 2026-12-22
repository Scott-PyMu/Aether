//! M13-02（ADR-042 v0.7）restore v2 / 跨版本恢复 / import journal 集成测试。
//!
//! 测试豁免（AGENTS §2.2）：测试代码允许 unwrap/expect/panic。
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::fs;
use std::path::Path;

use aether_store::layout;
use aether_store::layout::{
    initialize as initialize_layout, read_current, read_existing as read_layout,
    write_generation_journal, StorageLayout,
};
use aether_store::{
    apply_pending_restore, boot_prepare, create_backup_set, preflight_generation,
    read_restore_journal_v2, remove_restore_journal_v2, stage_restore, staged_journal_v2,
    validate_backup_set, write_restore_journal_v2, BootUpgradeOutcome, RestoreApplyOutcome,
    RestoreJournalV2, Store, RESTORE_V2_VERSION,
};
use rusqlite::params;

const CUSTOM_PROVIDER: &str = "01J8ZQ00000000000000000099";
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
    layout::write_current(
        layout.data_dir(),
        &layout::CurrentPointer {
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
        let store = Store::open(layout.main_db()).expect("main");
        store
            .execute_write(&format!(
                "INSERT INTO providers (id, name, type, base_url, endpoints, api_key_ref, enabled, is_builtin, created_at, updated_at) \
                 VALUES ('{CUSTOM_PROVIDER}', 'Custom', 'custom', 'https://example.test', '{{}}', \
                         'keychain://aether/provider/{CUSTOM_PROVIDER}', 1, 0, 1, 1)"
            ))
            .expect("provider");
    }
    downgrade_to_v14(&layout);
    (dir, layout)
}

fn backup_path(source: &StorageLayout, target: &Path, id: &str) -> std::path::PathBuf {
    let outcome = create_backup_set(source, target, id, "manual", 1, "0.1.0", false, "none")
        .expect("backup set");
    outcome.record.path
}

fn stage_into(
    data_dir: &Path,
    backup: &Path,
    new_generation: &str,
    backup_schema: i64,
    requested_at: i64,
) -> (RestoreJournalV2, std::path::PathBuf) {
    let set = validate_backup_set(backup).expect("validate set");
    let journal = stage_restore(data_dir, &set, new_generation, requested_at).expect("stage");
    let mut v2 = staged_journal_v2(
        data_dir,
        backup_schema,
        &set.manifest.app_version,
        &set.manifest_sha256,
        new_generation,
        &journal.shards_sha256,
        requested_at,
    );
    v2.min_reader_app_version = "0.1.0".to_owned();
    write_restore_journal_v2(data_dir, &v2).expect("v2 journal");
    (
        v2,
        aether_store::layout::staging_generation_dir(data_dir, "restore", new_generation),
    )
}

#[test]
fn restore_v2_migrates_floor_backup_and_commits() {
    let (source_dir, source_layout) = v14_fixture();
    let backup_dir = tempfile::tempdir().expect("backup");
    let backup = backup_path(
        &source_layout,
        backup_dir.path(),
        "01J8ZQ0000000000000000BK02",
    );
    let (current_dir, _) = v14_fixture();
    let new_generation = "gen-01J8ZQ00000000000000000002";
    let (_, staging) = stage_into(current_dir.path(), &backup, new_generation, 14, 2);
    assert!(staging.is_dir());
    let old = read_current(current_dir.path())
        .expect("old current")
        .generation;

    let outcome = apply_pending_restore(current_dir.path(), "0.1.0", 22, 14, 3)
        .expect("apply")
        .expect("outcome");
    assert_eq!(
        outcome,
        RestoreApplyOutcome::Applied {
            generation: new_generation.to_owned(),
            schema_version: 22
        }
    );
    assert!(read_restore_journal_v2(current_dir.path())
        .expect("journal")
        .is_none());
    let layout = read_layout(current_dir.path()).expect("layout");
    assert_eq!(layout.generation(), new_generation);
    let preflight = preflight_generation(current_dir.path(), "0.1.0", 4).expect("preflight");
    assert_eq!(preflight.main.schema_version, 22);
    assert!(
        fs::read_dir(current_dir.path().join("generations"))
            .expect("generations")
            .flatten()
            .any(|entry| entry
                .file_name()
                .to_string_lossy()
                .starts_with(".pre-restore-")),
        "旧 generation 必须保留 .pre-restore-*"
    );
    let main = rusqlite::Connection::open(layout.main_db()).expect("main");
    let custom: i64 = main
        .query_row(
            "SELECT COUNT(*) FROM providers WHERE id = ?1",
            params![CUSTOM_PROVIDER],
            |row| row.get(0),
        )
        .expect("custom");
    assert_eq!(custom, 1, "备份数据保留");
    let builtin: i64 = main
        .query_row(
            "SELECT COUNT(*) FROM providers WHERE id = ?1",
            params![BUILTIN_OPENCODE],
            |row| row.get(0),
        )
        .expect("builtin");
    assert_eq!(builtin, 1, "迁移允许新增 0015 内置行");
    drop(source_dir);
    let _ = old;
}

#[test]
fn restore_v2_rejects_above_program_and_below_floor_without_losing_journal() {
    let (source_dir, source_layout) = v14_fixture();
    let backup_dir = tempfile::tempdir().expect("backup");
    let backup = backup_path(
        &source_layout,
        backup_dir.path(),
        "01J8ZQ0000000000000000BK03",
    );
    let (current_dir, _) = v14_fixture();
    let (_, _) = stage_into(
        current_dir.path(),
        &backup,
        "gen-01J8ZQ00000000000000000003",
        23,
        2,
    );
    let error = apply_pending_restore(current_dir.path(), "0.1.0", 22, 14, 3)
        .expect_err("too new backup must fail");
    assert!(error.to_string().contains("backup_schema"), "{error:?}");
    assert!(
        read_restore_journal_v2(current_dir.path())
            .expect("journal")
            .is_some(),
        "高于 program 必须保留 journal"
    );
    assert!(
        aether_store::layout::staging_generation_dir(
            current_dir.path(),
            "restore",
            "gen-01J8ZQ00000000000000000003"
        )
        .is_dir(),
        "高于 program 必须保留 staging"
    );

    let (_, _) = stage_into(
        current_dir.path(),
        &backup,
        "gen-01J8ZQ00000000000000000004",
        13,
        2,
    );
    let outcome = apply_pending_restore(current_dir.path(), "0.1.0", 22, 14, 3)
        .expect("apply")
        .expect("outcome");
    assert!(matches!(
        outcome,
        RestoreApplyOutcome::Failed {
            quarantined: true,
            ..
        }
    ));
    assert!(
        read_restore_journal_v2(current_dir.path())
            .expect("journal")
            .is_none(),
        "低于 floor 的 journal 必须 quarantine"
    );
    assert!(
        fs::read_dir(current_dir.path().join("generations"))
            .expect("generations")
            .flatten()
            .any(|entry| entry
                .file_name()
                .to_string_lossy()
                .starts_with(".failed-restore-")),
        "低于 floor 的 staging 必须 quarantine"
    );
    let _ = source_dir;
}

#[test]
fn restore_v2_min_reader_is_enforced_and_journal_kept() {
    let (source_dir, source_layout) = v14_fixture();
    let backup_dir = tempfile::tempdir().expect("backup");
    let backup = backup_path(
        &source_layout,
        backup_dir.path(),
        "01J8ZQ0000000000000000BK04",
    );
    let (current_dir, _) = v14_fixture();
    let (mut journal, _) = stage_into(
        current_dir.path(),
        &backup,
        "gen-01J8ZQ00000000000000000005",
        14,
        2,
    );
    journal.min_reader_app_version = "9.9.9".to_owned();
    write_restore_journal_v2(current_dir.path(), &journal).expect("journal");
    let error = apply_pending_restore(current_dir.path(), "0.1.0", 22, 14, 3)
        .expect_err("min reader must fail");
    assert!(error.to_string().contains(">= 9.9.9"), "{error:?}");
    assert!(read_restore_journal_v2(current_dir.path())
        .expect("journal")
        .is_some());
    let _ = source_dir;
}

#[test]
fn v1_restore_journal_is_processed_legacy() {
    let (source_dir, source_layout) = v14_fixture();
    let backup_dir = tempfile::tempdir().expect("backup");
    let backup = backup_path(
        &source_layout,
        backup_dir.path(),
        "01J8ZQ0000000000000000BK05",
    );
    let (current_dir, _) = v14_fixture();
    let set = validate_backup_set(&backup).expect("set");
    let new_generation = "gen-01J8ZQ00000000000000000006";
    let journal = stage_restore(current_dir.path(), &set, new_generation, 2).expect("stage");
    write_generation_journal(current_dir.path(), &journal).expect("v1 journal");
    let outcome = apply_pending_restore(current_dir.path(), "0.1.0", 22, 14, 3)
        .expect("apply")
        .expect("outcome");
    assert!(matches!(outcome, RestoreApplyOutcome::Applied { .. }));
    assert!(
        aether_store::read_generation_journal(current_dir.path(), "restore")
            .expect("journal")
            .is_none(),
        "v1 journal 成功后收尾"
    );
    let _ = source_dir;
}

#[test]
fn v1_and_v2_together_fail_closed() {
    let (source_dir, source_layout) = v14_fixture();
    let backup_dir = tempfile::tempdir().expect("backup");
    let backup = backup_path(
        &source_layout,
        backup_dir.path(),
        "01J8ZQ0000000000000000BK06",
    );
    let (current_dir, _) = v14_fixture();
    let (v2, _) = stage_into(
        current_dir.path(),
        &backup,
        "gen-01J8ZQ00000000000000000007",
        14,
        2,
    );
    let set = validate_backup_set(&backup).expect("set");
    let v1 = stage_restore(
        current_dir.path(),
        &set,
        "gen-01J8ZQ00000000000000000008",
        2,
    )
    .expect("stage v1");
    write_generation_journal(current_dir.path(), &v1).expect("v1");
    let error =
        apply_pending_restore(current_dir.path(), "0.1.0", 22, 14, 3).expect_err("v1+v2 must fail");
    assert!(error.to_string().contains("同时存在"), "{error:?}");
    assert!(read_restore_journal_v2(current_dir.path())
        .expect("v2")
        .is_some());
    let _ = (source_dir, v2);
}

#[test]
fn boot_prepare_applies_restore_before_upgrade_detect() {
    let (source_dir, source_layout) = v14_fixture();
    let backup_dir = tempfile::tempdir().expect("backup");
    let backup = backup_path(
        &source_layout,
        backup_dir.path(),
        "01J8ZQ0000000000000000BK07",
    );
    let (current_dir, _) = v14_fixture();
    let (_, _) = stage_into(
        current_dir.path(),
        &backup,
        "gen-01J8ZQ00000000000000000009",
        14,
        2,
    );
    let outcome = boot_prepare(
        current_dir.path(),
        "0.1.0",
        3,
        false,
        2 * 1024 * 1024 * 1024,
    )
    .expect("boot prepare");
    assert!(
        matches!(
            outcome,
            BootUpgradeOutcome::Ready { schema: 22 } | BootUpgradeOutcome::Upgraded(_)
        ),
        "{outcome:?}"
    );
    assert_eq!(
        read_current(current_dir.path())
            .expect("CURRENT")
            .generation,
        "gen-01J8ZQ00000000000000000009"
    );
    assert!(read_restore_journal_v2(current_dir.path())
        .expect("journal")
        .is_none());
    assert!(read_upgrade_journal_none(current_dir.path()));
    let _ = source_dir;
}

fn read_upgrade_journal_none(data_dir: &Path) -> bool {
    aether_store::read_upgrade_journal(data_dir)
        .expect("upgrade journal")
        .is_none()
}

#[test]
fn restore_status_is_written_for_terminal_outcome() {
    let dir = tempfile::tempdir().expect("temp");
    let _ = initialize_layout(dir.path(), "0.1.0", 1).expect("init");
    let journal = RestoreJournalV2 {
        v: RESTORE_V2_VERSION,
        kind: "restore".to_owned(),
        backup_schema: 13,
        created_by_app_version: "0.1.0".to_owned(),
        min_reader_app_version: "0.1.0".to_owned(),
        backup_manifest_sha256: "m".to_owned(),
        old_generation: None,
        new_generation: "gen-01J8ZQ0000000000000000000A".to_owned(),
        shards_sha256: "s".to_owned(),
        phase: "staged".to_owned(),
        requested_at: 1,
        error: None,
    };
    write_restore_journal_v2(dir.path(), &journal).expect("journal");
    let _ = apply_pending_restore(dir.path(), "0.1.0", 22, 14, 2);
    let status = aether_store::read_upgrade_status(dir.path()).expect("status");
    assert_eq!(status.operation, "restore");
    assert_eq!(status.phase, "failed");
    remove_restore_journal_v2(dir.path()).ok();
}
