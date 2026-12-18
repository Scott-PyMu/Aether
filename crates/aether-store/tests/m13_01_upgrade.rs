//! M13-01（ADR-042 v0.7）S 升级管线集成测试。
//!
//! 覆盖：FreshInstall、v14→v15、9 库迁移/校验、providers/keys 不变、混合/不连续
//! schema、热 WAL、空间不足、attempt gate/retry、journal phase 崩溃恢复、清理引用。
//!
//! 测试豁免（AGENTS §2.2）：测试代码允许 unwrap/expect/panic。
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::fs;
use std::path::{Path, PathBuf};

use aether_store::layout::{
    initialize as initialize_layout, read_current, read_existing as read_layout, shard_for,
    staging_generation_dir, write_current, StorageLayout,
};
use aether_store::{
    boot_prepare, cleanup_old_generations, cleanup_unreferenced_staging, detect_upgrade_state,
    list_generations, preflight_generation, read_upgrade_journal, read_upgrade_status,
    recover_hot_wal, recover_upgrade_journal, write_upgrade_journal, BootUpgradeOutcome,
    CurrentPointer, GenerationStatus, SchemaPolicy, StoreError, UpgradeJournal, UpgradeRecovery,
    UpgradeState, UPGRADE_JOURNAL_NAME,
};
use rusqlite::{params, Connection};

const SESSION: &str = "01J8ZQ00000000000000000001";
const CUSTOM_PROVIDER: &str = "01J8ZQ00000000000000000099";
const BUILTIN_OPENCODE: &str = "01J00000000000000000000B05";

fn seed_session(layout: &StorageLayout) {
    let store = aether_store::Store::open(layout.main_db()).expect("主库");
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
            shard_for(SESSION)
        ))
        .expect("session");
    store
        .execute_write(&format!(
            "INSERT INTO messages (id, session_id, role, content, seq, created_at) \
             VALUES ('m1', '{SESSION}', 'user', 'hello', 1, 1)"
        ))
        .expect("message");
    store
        .execute_write(&format!(
            "INSERT INTO runs (id, session_id, status, started_at) VALUES ('r1', '{SESSION}', 'succeeded', 1)"
        ))
        .expect("run");
    store
        .execute_write(
            "INSERT INTO audit_log (id, actor, action, result, ts) VALUES ('a1', 'user', 'test', 'success', 1)",
        )
        .expect("audit");
    store
        .execute_write(&format!(
            "INSERT INTO providers (id, name, type, base_url, endpoints, api_key_ref, enabled, is_builtin, created_at, updated_at) \
             VALUES ('{CUSTOM_PROVIDER}', 'Custom', 'custom', 'https://example.test', '{{}}', \
                     'keychain://aether/provider/{CUSTOM_PROVIDER}', 1, 0, 1, 1)"
        ))
        .expect("provider");
    store
        .execute_write(&format!(
            "INSERT INTO provider_models (id, provider_id, model_id, display_name, enabled, created_at) \
             VALUES ('pm1', '{CUSTOM_PROVIDER}', 'model-x', 'Model X', 1, 1)"
        ))
        .expect("provider model");
    // 事件必须落在会话分片；主库 events 恒空。
    let shard_id = shard_for(SESSION);
    let shard = layout.shard_path(shard_id).expect("shard").to_path_buf();
    let connection = Connection::open(shard).expect("shard conn");
    connection
        .execute(
            "INSERT INTO events (id, session_id, runtime_id, seq, type, payload, ts, v) \
             VALUES ('e1', ?1, 'mock', 1, 'log', '{}', 1, 1)",
            params![SESSION],
        )
        .expect("event");
}

/// 把 v15 新装库降为 v14 夹具（0015 只插入内置行，无表结构变化）。
fn downgrade_to_v14(layout: &StorageLayout) {
    for path in layout.all_db_paths() {
        let connection = Connection::open(&path).expect("open db");
        connection
            .execute(
                "DELETE FROM providers WHERE id = ?1",
                params![BUILTIN_OPENCODE],
            )
            .expect("delete builtin provider");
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
            .expect("parse shards");
    manifest["schema_version"] = serde_json::json!(14);
    if let Some(shards) = manifest["shards"].as_array_mut() {
        for shard in shards {
            shard["schema_version"] = serde_json::json!(14);
        }
    }
    let bytes = serde_json::to_vec_pretty(&manifest).expect("manifest bytes");
    fs::write(layout.shards_json(), &bytes).expect("write shards");
    let pointer = read_current(layout.data_dir()).expect("CURRENT");
    write_current(
        layout.data_dir(),
        &CurrentPointer {
            shards_sha256: aether_store::checksum(&bytes),
            ..pointer
        },
    )
    .expect("rewrite CURRENT");
}

fn v14_fixture() -> (tempfile::TempDir, String) {
    let dir = tempfile::tempdir().expect("temp");
    let layout = initialize_layout(dir.path(), "0.1.0", 1_700_000_000_000).expect("init");
    seed_session(&layout);
    downgrade_to_v14(&layout);
    (dir, layout.generation().to_owned())
}

fn copy_tree(source: &Path, target: &Path) {
    fs::create_dir_all(target).expect("mkdir");
    for entry in fs::read_dir(source).expect("read dir") {
        let entry = entry.expect("entry");
        let source_path = entry.path();
        let target_path = target.join(entry.file_name());
        if entry.file_type().expect("type").is_dir() {
            copy_tree(&source_path, &target_path);
        } else {
            fs::copy(&source_path, &target_path).expect("copy file");
        }
    }
}

/// 在 data_dir 构建一个完整 v15 staging generation（独立临时新装库复制）。
fn build_v15_staging(data_dir: &Path, new_generation: &str) -> PathBuf {
    let source = tempfile::tempdir().expect("source temp");
    let layout = initialize_layout(source.path(), "0.1.0", 1_700_000_000_000).expect("init");
    let staging = staging_generation_dir(data_dir, "upgrade", new_generation);
    copy_tree(layout.generation_dir(), &staging);
    staging
}

fn journal_for(
    old_generation: &str,
    new_generation: &str,
    phase: &str,
    attempt: u32,
    shards_sha256: String,
) -> UpgradeJournal {
    UpgradeJournal {
        v: 1,
        kind: "upgrade".to_owned(),
        new_generation: new_generation.to_owned(),
        old_generation: Some(old_generation.to_owned()),
        shards_sha256,
        phase: phase.to_owned(),
        attempt,
        abandoned: false,
        abandoned_at: None,
        from_schema: 14,
        to_schema: 20,
        requested_at: 1,
        updated_at: 1,
    }
}

fn staging_hash(staging: &Path) -> String {
    let bytes = fs::read(staging.join("events/shards.json")).expect("shards");
    aether_store::checksum(&bytes)
}

#[test]
fn fresh_install_uses_original_initialize_path() {
    let dir = tempfile::tempdir().expect("temp");
    let detection = detect_upgrade_state(dir.path()).expect("detect");
    assert_eq!(detection.state, UpgradeState::FreshInstall);
    let outcome =
        boot_prepare(dir.path(), "0.1.0", 1, false, 2 * 1024 * 1024 * 1024).expect("boot prepare");
    assert_eq!(outcome, BootUpgradeOutcome::FreshInstall);
    assert!(!dir.path().join(UPGRADE_JOURNAL_NAME).exists());
    let preflight = preflight_generation(dir.path(), "0.1.0", 2).expect("preflight");
    assert_eq!(preflight.main.schema_version, 20);
}

#[test]
fn v14_upgrade_preserves_rows_and_providers() {
    let (dir, old_generation) = v14_fixture();
    let detection = detect_upgrade_state(dir.path()).expect("detect");
    assert_eq!(
        detection.state,
        UpgradeState::SchemaOlder {
            schema: 14,
            program: 20,
            below_floor: false
        }
    );
    let outcome =
        boot_prepare(dir.path(), "0.1.0", 2, false, 2 * 1024 * 1024 * 1024).expect("upgrade");
    let BootUpgradeOutcome::Upgraded(report) = outcome else {
        panic!("期望 Upgraded，实际 {outcome:?}");
    };
    assert_eq!(report.from_schema, 14);
    assert_eq!(report.to_schema, 20);
    assert_eq!(report.old_generation, old_generation);
    assert_ne!(report.new_generation, old_generation);

    let layout = read_layout(dir.path()).expect("new layout");
    assert_eq!(layout.generation(), report.new_generation);
    let preflight = preflight_generation(dir.path(), "0.1.0", 3).expect("preflight");
    assert_eq!(preflight.main.schema_version, 20);

    // 旧 generation 保留为 .pre-upgrade-*。
    let generations = list_generations(dir.path());
    assert!(
        generations
            .iter()
            .any(|info| info.status == GenerationStatus::Pre
                && info
                    .path
                    .file_name()
                    .unwrap_or_default()
                    .to_string_lossy()
                    .contains("pre-upgrade")),
        "必须保留 .pre-upgrade-*：{generations:?}"
    );
    // journal 收尾、status done 保留给 boot 审计。
    assert!(read_upgrade_journal(dir.path()).expect("journal").is_none());
    assert_eq!(
        read_upgrade_status(dir.path()).map(|status| status.phase),
        Some("done".to_owned())
    );

    // 关键行保持（主库）。
    let main = Connection::open(layout.main_db()).expect("main");
    let sessions: i64 = main
        .query_row("SELECT COUNT(*) FROM sessions", [], |row| row.get(0))
        .expect("sessions");
    assert_eq!(sessions, 1);
    let messages: i64 = main
        .query_row("SELECT COUNT(*) FROM messages", [], |row| row.get(0))
        .expect("messages");
    assert_eq!(messages, 1);
    let runs: i64 = main
        .query_row("SELECT COUNT(*) FROM runs", [], |row| row.get(0))
        .expect("runs");
    assert_eq!(runs, 1);
    let audit: i64 = main
        .query_row("SELECT COUNT(*) FROM audit_log", [], |row| row.get(0))
        .expect("audit");
    assert_eq!(audit, 1);
    let (enabled, api_key_ref, is_builtin): (i64, Option<String>, i64) = main
        .query_row(
            "SELECT enabled, api_key_ref, is_builtin FROM providers WHERE id = ?1",
            params![CUSTOM_PROVIDER],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .expect("custom provider");
    assert_eq!(enabled, 1);
    assert_eq!(
        api_key_ref.as_deref(),
        Some(format!("keychain://aether/provider/{CUSTOM_PROVIDER}").as_str())
    );
    assert_eq!(is_builtin, 0);
    let model: i64 = main
        .query_row(
            "SELECT COUNT(*) FROM provider_models WHERE id = 'pm1' AND provider_id = ?1 AND model_id = 'model-x'",
            params![CUSTOM_PROVIDER],
            |row| row.get(0),
        )
        .expect("model");
    assert_eq!(model, 1);
    let builtin: i64 = main
        .query_row(
            "SELECT COUNT(*) FROM providers WHERE id = ?1 AND is_builtin = 1 AND enabled = 0",
            params![BUILTIN_OPENCODE],
            |row| row.get(0),
        )
        .expect("builtin");
    assert_eq!(builtin, 1, "0015 允许新增内置行");

    // 分片事件保留；主库 events 恒空。
    let shard = layout.shard_path(shard_for(SESSION)).expect("shard");
    let shard_conn = Connection::open(shard).expect("shard");
    let events: i64 = shard_conn
        .query_row("SELECT COUNT(*) FROM events", [], |row| row.get(0))
        .expect("events");
    assert_eq!(events, 1);
    let shard_builtin: i64 = shard_conn
        .query_row(
            "SELECT COUNT(*) FROM providers WHERE id = ?1",
            params![BUILTIN_OPENCODE],
            |row| row.get(0),
        )
        .expect("shard builtin");
    assert_eq!(shard_builtin, 1);
    let main_events: i64 = main
        .query_row("SELECT COUNT(*) FROM events", [], |row| row.get(0))
        .expect("main events");
    assert_eq!(main_events, 0);

    // shards.json 重写为 program。
    let manifest: serde_json::Value =
        serde_json::from_slice(&fs::read(layout.shards_json()).expect("read")).expect("json");
    assert_eq!(manifest["schema_version"], 20);
    assert_eq!(manifest["app_version"], "0.1.0");
}

#[test]
fn schema_policy_any_and_allow_supported_accept_v14_generation() {
    let (dir, _) = v14_fixture();
    let layout = read_layout(dir.path()).expect("layout");
    let any =
        aether_store::verify_generation_dir(layout.generation_dir(), SchemaPolicy::Any, 20, 14)
            .expect("Any");
    assert_eq!(any.schema_version, 14);
    let supported = aether_store::verify_generation_dir(
        layout.generation_dir(),
        SchemaPolicy::AllowSupported,
        20,
        14,
    )
    .expect("AllowSupported");
    assert_eq!(supported.schema_version, 14);
    let error = aether_store::verify_generation_dir(
        layout.generation_dir(),
        SchemaPolicy::RequireProgram,
        20,
        14,
    )
    .expect_err("RequireProgram must reject v14");
    assert!(error.to_string().contains("必须等于程序"), "{error:?}");
}

#[test]
fn mixed_and_non_contiguous_schema_fail_closed() {
    let (dir, _) = v14_fixture();
    let layout = read_layout(dir.path()).expect("layout");
    // 只迁移一个分片到 v15 → 9 库不一致。
    let shard = layout.shard_path(0).expect("shard");
    drop(aether_store::Store::open(shard).expect("migrate one shard"));
    let detection = detect_upgrade_state(dir.path()).expect("detect");
    match detection.state {
        UpgradeState::Mixed { .. } => {}
        other => panic!("期望 Mixed，实际 {other:?}"),
    }
    let error = boot_prepare(dir.path(), "0.1.0", 2, false, 2 * 1024 * 1024 * 1024)
        .expect_err("mixed must fail");
    assert!(matches!(error, StoreError::SchemaMixed { .. }), "{error:?}");

    // 9 库一致但迁移链缺口 → Mixed（fail-closed，不部分升级）。
    let (dir, _) = v14_fixture();
    let layout = read_layout(dir.path()).expect("layout");
    for path in layout.all_db_paths() {
        let connection = Connection::open(path).expect("db");
        connection
            .execute("DELETE FROM schema_migrations WHERE version = 13", [])
            .expect("gap");
    }
    let detection = detect_upgrade_state(dir.path()).expect("detect gap");
    assert!(matches!(detection.state, UpgradeState::Mixed { .. }));
    let error = boot_prepare(dir.path(), "0.1.0", 2, false, 2 * 1024 * 1024 * 1024)
        .expect_err("gap must fail");
    assert!(matches!(error, StoreError::SchemaMixed { .. }), "{error:?}");
}

#[test]
fn schema_newer_and_too_old_are_rejected() {
    let dir = tempfile::tempdir().expect("temp");
    let layout = initialize_layout(dir.path(), "0.1.0", 1).expect("init");
    {
        let main = Connection::open(layout.main_db()).expect("main");
        main.execute(
            "INSERT INTO schema_migrations (version, checksum, applied_at) VALUES (21, 'future', 1)",
            [],
        )
        .expect("future schema row");
    }
    let detection = detect_upgrade_state(dir.path()).expect("detect");
    assert!(matches!(
        detection.state,
        UpgradeState::SchemaNewer {
            schema: 21,
            program: 20
        }
    ));
    let error = boot_prepare(dir.path(), "0.1.0", 2, false, 2 * 1024 * 1024 * 1024)
        .expect_err("newer must fail");
    assert!(
        matches!(
            error,
            StoreError::SchemaNewerThanProgram {
                database: 21,
                program: 20
            }
        ),
        "{error:?}"
    );

    let (dir, _) = v14_fixture();
    let layout = read_layout(dir.path()).expect("layout");
    for path in layout.all_db_paths() {
        let connection = Connection::open(path).expect("db");
        connection
            .execute("DELETE FROM schema_migrations WHERE version >= 14", [])
            .expect("v13");
    }
    let detection = detect_upgrade_state(dir.path()).expect("detect");
    assert_eq!(
        detection.state,
        UpgradeState::SchemaOlder {
            schema: 13,
            program: 20,
            below_floor: true
        }
    );
    let error = boot_prepare(dir.path(), "0.1.0", 2, false, 2 * 1024 * 1024 * 1024)
        .expect_err("too old must fail");
    assert!(
        matches!(
            error,
            StoreError::SchemaTooOld {
                database: 13,
                floor: 14
            }
        ),
        "{error:?}"
    );
}

#[test]
fn attempt_gate_then_retry_upgrade_recovers() {
    let (dir, _) = v14_fixture();
    for expected in 1..=3 {
        let error = boot_prepare(dir.path(), "0.1.0", 10, false, 0).expect_err("no space");
        assert!(
            matches!(error, StoreError::UpgradeSpaceInsufficient { .. }),
            "attempt {expected}: {error:?}"
        );
        let journal = read_upgrade_journal(dir.path())
            .expect("journal")
            .expect("exists");
        assert_eq!(journal.attempt, expected);
        assert_eq!(journal.phase, "failed");
        assert!(!journal.abandoned);
    }
    let error = boot_prepare(dir.path(), "0.1.0", 20, false, 0).expect_err("gate");
    assert!(
        matches!(error, StoreError::UpgradeAttemptsExhausted { attempt: 3 }),
        "{error:?}"
    );
    let journal = read_upgrade_journal(dir.path())
        .expect("journal")
        .expect("exists");
    assert!(journal.abandoned);
    assert!(journal.abandoned_at.is_some());
    assert_eq!(
        read_upgrade_status(dir.path()).map(|status| status.phase),
        Some("failed".to_owned())
    );

    let outcome =
        boot_prepare(dir.path(), "0.1.0", 30, true, 2 * 1024 * 1024 * 1024).expect("retry upgrade");
    assert!(matches!(outcome, BootUpgradeOutcome::Upgraded(_)));
    assert!(read_upgrade_journal(dir.path()).expect("journal").is_none());
    let status = read_upgrade_status(dir.path()).expect("status");
    assert_eq!(status.phase, "done");
    assert_eq!(
        status.failures.len(),
        3,
        "每次失败尝试必须保留给 system.upgrade failed 审计：{status:?}"
    );
}

#[test]
fn hot_wal_is_recovered_before_detect() {
    let dir = tempfile::tempdir().expect("temp");
    let layout = initialize_layout(dir.path(), "0.1.0", 1).expect("init");
    let connection = Connection::open(layout.main_db()).expect("open");
    connection
        .execute_batch(
            "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;\
             CREATE TABLE IF NOT EXISTS hot_wal_probe(value INTEGER);\
             INSERT INTO hot_wal_probe(value) VALUES (7);",
        )
        .expect("write hot wal");
    let wal = aether_store::sqlite_sidecar(layout.main_db(), "-wal");
    assert!(aether_store::file_size(&wal) > 0, "测试需要非空 -wal");
    recover_hot_wal(&layout.all_db_paths()).expect("recover");
    drop(connection);
    let check = Connection::open(layout.main_db()).expect("check");
    let value: i64 = check
        .query_row("SELECT value FROM hot_wal_probe", [], |row| row.get(0))
        .expect("probe value");
    assert_eq!(value, 7);
    assert!(aether_store::file_size(&wal) < 1024 || !wal.exists());
}

#[test]
fn pre_switch_phases_are_recovered_as_failed_without_touching_old() {
    for phase in ["preparing", "copying", "migrating", "verifying"] {
        let (dir, old_generation) = v14_fixture();
        let new_generation = "gen-01J8ZQ00000000000000000002";
        let staging = staging_generation_dir(dir.path(), "upgrade", new_generation);
        fs::create_dir_all(&staging).expect("staging");
        fs::write(staging.join("partial"), b"x").expect("partial");
        write_upgrade_journal(
            dir.path(),
            &journal_for(
                &old_generation,
                new_generation,
                phase,
                2,
                "deadbeef".to_owned(),
            ),
        )
        .expect("journal");
        let recovery = recover_upgrade_journal(dir.path(), 20, 14, 5)
            .expect("recover")
            .expect("outcome");
        assert!(
            matches!(recovery, UpgradeRecovery::Failed { .. }),
            "{phase}"
        );
        assert!(!staging.exists(), "staging 必须丢弃（{phase}）");
        assert_eq!(
            read_current(dir.path()).expect("CURRENT").generation,
            old_generation
        );
        let journal = read_upgrade_journal(dir.path())
            .expect("journal")
            .expect("exists");
        assert_eq!(journal.phase, "failed");
        assert_eq!(journal.attempt, 2, "attempt 不得丢失");
    }
}

#[test]
fn staged_and_switching_recovery_commits() {
    // staged + staging → 验证后提交。
    let (dir, old_generation) = v14_fixture();
    let new_generation = "gen-01J8ZQ00000000000000000003";
    let staging = build_v15_staging(dir.path(), new_generation);
    write_upgrade_journal(
        dir.path(),
        &journal_for(
            &old_generation,
            new_generation,
            "staged",
            1,
            staging_hash(&staging),
        ),
    )
    .expect("journal");
    let recovery = recover_upgrade_journal(dir.path(), 20, 14, 6)
        .expect("recover")
        .expect("outcome");
    assert!(matches!(recovery, UpgradeRecovery::Committed { .. }));
    assert_eq!(
        read_current(dir.path()).expect("CURRENT").generation,
        new_generation
    );

    // switching + final 存在 + CURRENT 旧 → 校验 final 后补写 CURRENT。
    let (dir, old_generation) = v14_fixture();
    let new_generation = "gen-01J8ZQ00000000000000000004";
    let staging = build_v15_staging(dir.path(), new_generation);
    let hash = staging_hash(&staging);
    let final_new = dir.path().join("generations").join(new_generation);
    fs::rename(&staging, &final_new).expect("rename to final");
    write_upgrade_journal(
        dir.path(),
        &journal_for(&old_generation, new_generation, "switching", 1, hash),
    )
    .expect("journal");
    let recovery = recover_upgrade_journal(dir.path(), 20, 14, 7)
        .expect("recover")
        .expect("outcome");
    assert!(matches!(recovery, UpgradeRecovery::Committed { .. }));
    assert_eq!(
        read_current(dir.path()).expect("CURRENT").generation,
        new_generation
    );
    assert!(read_upgrade_journal(dir.path()).expect("journal").is_none());

    // journal 哈希与 staging 不一致 → 拒绝提交，旧 generation 保留。
    let (dir, old_generation) = v14_fixture();
    let new_generation = "gen-01J8ZQ0000000000000000000A";
    build_v15_staging(dir.path(), new_generation);
    write_upgrade_journal(
        dir.path(),
        &journal_for(
            &old_generation,
            new_generation,
            "staged",
            1,
            "deadbeef".to_owned(),
        ),
    )
    .expect("journal");
    let error =
        recover_upgrade_journal(dir.path(), 20, 14, 8).expect_err("hash mismatch must fail");
    assert!(
        matches!(error, StoreError::LayoutInvalid { .. }),
        "{error:?}"
    );
    assert_eq!(
        read_current(dir.path()).expect("CURRENT").generation,
        old_generation
    );
}

#[test]
fn switched_and_done_recovery_is_idempotent() {
    // switched + CURRENT 新：完成旧 generation 改名/清理。
    let (dir, old_generation) = v14_fixture();
    let new_generation = "gen-01J8ZQ00000000000000000005";
    let staging = build_v15_staging(dir.path(), new_generation);
    let hash = staging_hash(&staging);
    let final_new = dir.path().join("generations").join(new_generation);
    fs::rename(&staging, &final_new).expect("rename");
    let manifest = fs::read(final_new.join("events/shards.json")).expect("manifest");
    write_current(
        dir.path(),
        &CurrentPointer {
            format_version: 1,
            generation: new_generation.to_owned(),
            shards_sha256: aether_store::checksum(&manifest),
            switched_at: 8,
        },
    )
    .expect("current");
    write_upgrade_journal(
        dir.path(),
        &journal_for(&old_generation, new_generation, "switched", 1, hash),
    )
    .expect("journal");
    let recovery = recover_upgrade_journal(dir.path(), 20, 14, 8)
        .expect("recover")
        .expect("outcome");
    assert!(matches!(recovery, UpgradeRecovery::Committed { .. }));
    assert!(read_upgrade_journal(dir.path()).expect("journal").is_none());

    // done + CURRENT 旧：删除未引用新 generation，旧保留，journal failed。
    let (dir, old_generation) = v14_fixture();
    let new_generation = "gen-01J8ZQ00000000000000000006";
    let staging = build_v15_staging(dir.path(), new_generation);
    let hash = staging_hash(&staging);
    let final_new = dir.path().join("generations").join(new_generation);
    fs::rename(&staging, &final_new).expect("rename");
    write_upgrade_journal(
        dir.path(),
        &journal_for(&old_generation, new_generation, "done", 2, hash),
    )
    .expect("journal");
    let recovery = recover_upgrade_journal(dir.path(), 20, 14, 9)
        .expect("recover")
        .expect("outcome");
    assert!(matches!(recovery, UpgradeRecovery::Failed { .. }));
    assert_eq!(
        read_current(dir.path()).expect("CURRENT").generation,
        old_generation
    );
    assert!(!final_new.exists(), "未引用新 generation 必须隔离");
    let journal = read_upgrade_journal(dir.path())
        .expect("journal")
        .expect("exists");
    assert_eq!(journal.phase, "failed");
    assert_eq!(journal.attempt, 2);
}

#[test]
fn verify_generation_dir_checks_foreign_keys_and_invariants() {
    let dir = tempfile::tempdir().expect("temp");
    let layout = initialize_layout(dir.path(), "0.1.0", 1).expect("init");
    let main = Connection::open(layout.main_db()).expect("main");
    main.execute_batch("PRAGMA foreign_keys=OFF;")
        .expect("disable fk for fixture");
    main.execute(
        "INSERT INTO messages (id, session_id, role, content, seq, created_at) \
         VALUES ('bad', 'missing-session', 'user', 'x', 1, 1)",
        [],
    )
    .expect("fk violation");
    let error = aether_store::verify_generation_dir(
        layout.generation_dir(),
        SchemaPolicy::RequireProgram,
        20,
        14,
    )
    .expect_err("foreign key violation must fail");
    assert!(error.to_string().contains("foreign_key_check"), "{error:?}");
}

#[test]
fn cleanup_skips_upgrade_refs_and_keeps_latest_pre_upgrade() {
    let (dir, old_generation) = v14_fixture();
    let new_generation = "gen-01J8ZQ00000000000000000007";
    let staging = staging_generation_dir(dir.path(), "upgrade", new_generation);
    fs::create_dir_all(&staging).expect("staging");
    write_upgrade_journal(
        dir.path(),
        &journal_for(&old_generation, new_generation, "failed", 1, String::new()),
    )
    .expect("journal");
    cleanup_unreferenced_staging(dir.path()).expect("cleanup staging");
    assert!(staging.exists(), "upgrade journal 引用必须跳过");

    let now = 1_700_000_000_000_i64;
    let generations = dir.path().join("generations");
    let older = generations.join(format!(".pre-upgrade-{}-{old_generation}", now - 10_000));
    let newer = generations.join(format!(".pre-upgrade-{}-{old_generation}", now - 1_000));
    let old_restore = generations.join(format!(
        ".pre-restore-{}-old",
        now - 8 * 24 * 60 * 60 * 1000
    ));
    let recent_restore = generations.join(format!(".pre-restore-{}-old", now - 1_000));
    for path in [&older, &newer, &old_restore, &recent_restore] {
        fs::create_dir_all(path).expect("dir");
    }
    cleanup_old_generations(dir.path(), now);
    assert!(!older.exists(), "旧 .pre-upgrade 清理");
    assert!(newer.exists(), "最新 .pre-upgrade 保留");
    assert!(!old_restore.exists(), "超过 7 天的 .pre-restore 清理");
    assert!(recent_restore.exists(), "7 天内 .pre-restore 保留");

    // terminal abandoned 的 Incomplete 才可清理。
    let abandoned_generation = "gen-01J8ZQ00000000000000000008";
    let incomplete = generations.join(abandoned_generation);
    fs::create_dir_all(&incomplete).expect("incomplete");
    let mut journal = journal_for(
        &old_generation,
        abandoned_generation,
        "failed",
        3,
        String::new(),
    );
    journal.abandoned = true;
    journal.abandoned_at = Some(now);
    write_upgrade_journal(dir.path(), &journal).expect("journal");
    cleanup_old_generations(dir.path(), now);
    assert!(
        !incomplete.exists(),
        "terminal abandoned 的 Incomplete 必须清理"
    );
}
