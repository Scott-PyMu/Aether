//! M13-01（ADR-042 v0.7）升级审计集成测试。
//!
//! 测试豁免（AGENTS §2.2）：测试代码允许 unwrap/expect/panic。
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use aether_app::upgrade_control::{
    pending_upgrade_status, upgrade_audit_records, write_boot_upgrade_audit, AUDIT_ACTION_UPGRADE,
};
use aether_store::{
    read_upgrade_status, write_upgrade_status, AuditQuery, StoreRuntime, UpgradeFailureRecord,
    UpgradeStatus, WriteQueueConfig,
};

fn status(phase: &str) -> UpgradeStatus {
    UpgradeStatus {
        v: 1,
        operation: "upgrade".to_owned(),
        from_schema: 14,
        to_schema: 15,
        phase: phase.to_owned(),
        db_index: 0,
        total_dbs: 9,
        attempts: 3,
        last_error: None,
        started_at: 1,
        updated_at: 2,
        old_generation: Some("gen-01J8ZQ00000000000000000001".to_owned()),
        new_generation: Some("gen-01J8ZQ00000000000000000002".to_owned()),
        failures: vec![
            UpgradeFailureRecord {
                attempt: 1,
                phase: "migrating".to_owned(),
                reason: "quick_check_failed".to_owned(),
                at: 10,
            },
            UpgradeFailureRecord {
                attempt: 2,
                phase: "copying".to_owned(),
                reason: "insufficient_space".to_owned(),
                at: 20,
            },
        ],
    }
}

#[test]
fn audit_records_are_pure_and_do_not_contain_secrets() {
    let records = upgrade_audit_records(&status("done"));
    assert_eq!(records.len(), 3);
    assert!(records
        .iter()
        .all(|record| record.action == AUDIT_ACTION_UPGRADE));
    assert!(records.iter().all(|record| record.actor == "system"));
    assert!(!records
        .iter()
        .filter_map(|record| record.detail.as_deref())
        .any(|detail| detail.contains("keychain://")));
}

#[test]
fn boot_audit_writes_failed_history_and_clears_status() {
    let dir = tempfile::tempdir().expect("temp");
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .expect("tokio");
    let storage = StoreRuntime::open(
        dir.path().join("aether.db"),
        WriteQueueConfig::default(),
        runtime.handle(),
    )
    .expect("store runtime");
    let status = status("done");
    write_upgrade_status(dir.path(), &status).expect("status");
    assert!(pending_upgrade_status(dir.path()).is_some());
    write_boot_upgrade_audit(storage.queue(), runtime.handle(), dir.path(), &status);

    let rows = runtime
        .block_on(storage.reads().audit_query(AuditQuery {
            action: Some(AUDIT_ACTION_UPGRADE.to_owned()),
            ..AuditQuery::default()
        }))
        .expect("audit query");
    let results: Vec<&str> = rows
        .rows
        .iter()
        .map(|row| row.result.as_deref().unwrap_or(""))
        .collect();
    assert_eq!(results, vec!["failed", "failed", "completed"]);
    assert!(
        read_upgrade_status(dir.path()).is_none(),
        "审计写成功后 status 必须清理"
    );
    runtime.block_on(storage.shutdown()).expect("shutdown");
}
