//! M13-01（ADR-042 v0.7）daemon 启动升级/错误映射集成测试。
//!
//! 测试豁免（AGENTS §2.2）：测试代码允许 unwrap/expect/panic。
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::fs;
use std::path::Path;
use std::sync::Arc;

use aether_app::startup::detect::{
    DetectionContext, NetworkDriveSource, PlatformKind, RegistrySource, ReparseSource,
};
use aether_app::startup::{DataDirSource, StartupGate};
use aether_daemon::bootstrap::{
    bootstrap_with_gate_options, BootstrapError, EXIT_DB_OPEN_FAILED, EXIT_MIGRATION_FAILED,
};
use aether_store::layout::{initialize as initialize_layout, read_current, write_current};
use aether_store::{
    read_upgrade_journal, write_upgrade_journal, CurrentPointer, StorageLayout, UpgradeJournal,
};
use rusqlite::{params, Connection};

const CUSTOM_PROVIDER: &str = "01J8ZQ00000000000000000099";
const BUILTIN_OPENCODE: &str = "01J00000000000000000000B05";

fn gate_at(dir: &Path) -> Arc<StartupGate> {
    Arc::new(StartupGate::bootstrap_at(
        dir.to_path_buf(),
        DataDirSource::EnvOverride,
        DetectionContext {
            platform: PlatformKind::Other,
            home: None,
            env: std::collections::BTreeMap::new(),
            registry: RegistrySource::Unavailable,
            reparse: ReparseSource::Unavailable,
            network_drives: NetworkDriveSource::Unavailable,
        },
        None,
    ))
}

fn downgrade_to_v14(layout: &StorageLayout) {
    for path in layout.all_db_paths() {
        let connection = Connection::open(&path).expect("open db");
        connection
            .execute(
                "DELETE FROM providers WHERE id = ?1",
                params![BUILTIN_OPENCODE],
            )
            .expect("delete builtin");
        connection
            .execute("DELETE FROM schema_migrations WHERE version >= 15", [])
            .expect("delete v15+");
        // 0016 是 ALTER TABLE ADD COLUMN（非幂等）；模拟 v14 时需移除新增列与索引，
        // 否则重放迁移会报 `duplicate column name: transport`。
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
    write_current(
        layout.data_dir(),
        &CurrentPointer {
            shards_sha256: aether_store::checksum(&bytes),
            ..pointer
        },
    )
    .expect("CURRENT hash");
}

fn v14_data_dir() -> (tempfile::TempDir, String) {
    let dir = tempfile::tempdir().expect("temp");
    let layout = initialize_layout(dir.path(), "0.1.0", 1_700_000_000_000).expect("init");
    let main = Connection::open(layout.main_db()).expect("main");
    main.execute(
        "INSERT INTO providers (id, name, type, base_url, endpoints, api_key_ref, enabled, is_builtin, created_at, updated_at) \
         VALUES (?1, 'Custom', 'custom', 'https://example.test', '{}', ?2, 1, 0, 1, 1)",
        params![
            CUSTOM_PROVIDER,
            format!("keychain://aether/provider/{CUSTOM_PROVIDER}")
        ],
    )
    .expect("provider");
    drop(main);
    downgrade_to_v14(&layout);
    (dir, layout.generation().to_owned())
}

#[test]
fn daemon_boot_upgrades_v14_and_keeps_lock_ordering() {
    let (dir, old_generation) = v14_data_dir();
    let bootstrap = bootstrap_with_gate_options(gate_at(dir.path()), false).expect("bootstrap");
    assert_eq!(bootstrap.preflight.main.schema_version, 21);
    assert_ne!(bootstrap.preflight.layout.generation(), old_generation);
    assert!(bootstrap.lock_path().exists());
    assert!(read_upgrade_journal(dir.path()).expect("journal").is_none());
    let main = Connection::open(bootstrap.preflight.layout.main_db()).expect("main");
    let (enabled, api_key_ref): (i64, Option<String>) = main
        .query_row(
            "SELECT enabled, api_key_ref FROM providers WHERE id = ?1",
            params![CUSTOM_PROVIDER],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .expect("provider");
    assert_eq!(enabled, 1);
    assert_eq!(
        api_key_ref.as_deref(),
        Some(format!("keychain://aether/provider/{CUSTOM_PROVIDER}").as_str())
    );
    drop(main);
    drop(bootstrap);
}

#[test]
fn schema_newer_maps_to_db_open_failed_with_reason() {
    let dir = tempfile::tempdir().expect("temp");
    let layout = initialize_layout(dir.path(), "0.1.0", 1).expect("init");
    {
        let main = Connection::open(layout.main_db()).expect("main");
        main.execute(
            "INSERT INTO schema_migrations (version, checksum, applied_at) VALUES (22, 'future', 1)",
            [],
        )
        .expect("future");
    }
    let (error, _) = bootstrap_with_gate_options(gate_at(dir.path()), false)
        .err()
        .expect("newer must fail");
    assert_eq!(error.exit_code(), EXIT_DB_OPEN_FAILED);
    assert_eq!(error.aether_code(), "internal");
    assert!(matches!(
        error,
        BootstrapError::SchemaTooNew {
            database: 22,
            program: 21
        }
    ));
    let details = error.details().expect("details");
    assert_eq!(details["reason"], "schema_too_new");
}

#[test]
fn failed_upgrade_maps_to_migration_failed_23_with_phase_details() {
    let (dir, old_generation) = v14_data_dir();
    let layout = aether_store::read_layout(dir.path()).expect("layout");
    // 移除主库 providers 表 → 0015 迁移失败（迁移执行失败，而非布局/检测失败）。
    {
        let main = Connection::open(layout.main_db()).expect("main");
        main.execute("DROP TABLE providers", [])
            .expect("drop providers");
    }
    let (error, _) = bootstrap_with_gate_options(gate_at(dir.path()), false)
        .err()
        .expect("migration must fail");
    assert_eq!(error.exit_code(), EXIT_MIGRATION_FAILED);
    assert_eq!(error.aether_code(), "migration_failed");
    assert_eq!(error.business_code(), None);
    let details = error.details().expect("details");
    assert!(details["phase"].is_string(), "{details}");
    assert!(details["reason"].is_string(), "{details}");
    // 旧 generation 仍为 CURRENT；journal failed 保留 attempt。
    assert_eq!(
        read_current(dir.path()).expect("CURRENT").generation,
        old_generation
    );
    let journal = read_upgrade_journal(dir.path())
        .expect("journal")
        .expect("exists");
    assert_eq!(journal.phase, "failed");
    assert_eq!(journal.attempt, 1);
}

#[test]
fn attempt_gate_returns_migration_failed_and_retry_recovers() {
    let (dir, old_generation) = v14_data_dir();
    let journal = UpgradeJournal {
        v: 1,
        kind: "upgrade".to_owned(),
        new_generation: "gen-01J8ZQ00000000000000000042".to_owned(),
        old_generation: Some(old_generation),
        shards_sha256: String::new(),
        phase: "failed".to_owned(),
        attempt: 3,
        abandoned: false,
        abandoned_at: None,
        from_schema: 14,
        to_schema: 21,
        requested_at: 1,
        updated_at: 1,
    };
    write_upgrade_journal(dir.path(), &journal).expect("journal");

    let (error, _) = bootstrap_with_gate_options(gate_at(dir.path()), false)
        .err()
        .expect("gate must fail");
    assert_eq!(error.exit_code(), EXIT_MIGRATION_FAILED);
    assert_eq!(error.aether_code(), "migration_failed");
    let details = error.details().expect("details");
    assert_eq!(details["phase"], "gate");
    assert_eq!(details["reason"], "attempts_exhausted");
    assert_eq!(details["attempt"], 3);
    let journal = read_upgrade_journal(dir.path())
        .expect("journal")
        .expect("exists");
    assert!(journal.abandoned);

    let bootstrap =
        bootstrap_with_gate_options(gate_at(dir.path()), true).expect("retry should upgrade");
    assert_eq!(bootstrap.preflight.main.schema_version, 21);
    assert!(read_upgrade_journal(dir.path()).expect("journal").is_none());
}
