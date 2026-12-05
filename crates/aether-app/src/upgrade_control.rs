//! ADR-042 v0.7 升级审计（M13-01）。
//!
//! S 在预 `initialize` 完成，此时没有写队列；`build_backend` 在核心/写队列就绪后读取
//! `upgrade-status.json` 写 `system.upgrade` 审计（成功/失败都补写），写成功后清理
//! status。写失败只告警，不阻断启动（下次可服务启动重试）。

use std::path::Path;

use aether_store::{
    current_time_ms, read_upgrade_status, remove_upgrade_status, AuditLogRecord, StoreCommand,
    UpgradeStatus, WriteQueue,
};

/// ADR-023 v0.5 `system.upgrade` 审计动作。
pub const AUDIT_ACTION_UPGRADE: &str = "system.upgrade";

/// 读取本次启动前遗留的升级状态（缺失/损坏 → `None`；Electron 同口径）。
pub fn pending_upgrade_status(data_dir: &Path) -> Option<UpgradeStatus> {
    read_upgrade_status(data_dir).filter(|status| status.operation == "upgrade")
}

/// 读取本次启动前遗留的恢复终态（启动序列已应用后补写 backup.restore 审计）。
pub fn pending_restore_status(data_dir: &Path) -> Option<UpgradeStatus> {
    read_upgrade_status(data_dir).filter(|status| {
        status.operation == "restore" && matches!(status.phase.as_str(), "done" | "failed")
    })
}

/// 核心/写队列就绪后补写恢复审计并清理 restore status；失败只告警。
pub fn write_boot_restore_status_audit(
    write: &WriteQueue,
    handle: &tokio::runtime::Handle,
    data_dir: &Path,
    status: &UpgradeStatus,
) {
    if status.operation != "restore" || !matches!(status.phase.as_str(), "done" | "failed") {
        return;
    }
    let result = if status.phase == "done" {
        "completed"
    } else {
        "failed"
    };
    let detail = serde_json::json!({
        "generation": status.new_generation,
        "old_generation": status.old_generation,
        "from_schema": status.from_schema,
        "to_schema": status.to_schema,
        "phase": status.phase,
        "reason": status.last_error,
    });
    let record = AuditLogRecord {
        id: ulid::Ulid::new().to_string(),
        session_id: None,
        runtime_id: None,
        actor: "user".to_owned(),
        action: crate::backup_control::AUDIT_ACTION_RESTORE.to_owned(),
        resource: None,
        detail: Some(detail.to_string()),
        result: Some(result.to_owned()),
        ts: current_time_ms(),
    };
    match handle.block_on(write.execute(StoreCommand::InsertAudit { record })) {
        Ok(_) => {
            if let Err(error) = remove_upgrade_status(data_dir) {
                tracing::warn!(error = %error, "恢复审计已写但 status 清理失败（下次启动重试）");
            }
        }
        Err(error) => {
            tracing::warn!(error = %error, "恢复审计写入失败（保留 status，下次启动重试）");
        }
    }
}

/// 构造 `system.upgrade` 审计行（纯函数；失败历史 + 终态）。
///
/// 失败尝试由 `UpgradeStatus.failures` 保留；成功/失败终态各一条。写成功后
/// `build_backend` 才清理 status。
pub fn upgrade_audit_records(status: &UpgradeStatus) -> Vec<AuditLogRecord> {
    if status.operation != "upgrade" {
        return Vec::new();
    }
    let mut records = Vec::new();
    for failure in &status.failures {
        records.push(audit_record(
            status,
            "failed",
            &failure.phase,
            Some(&failure.reason),
            failure.attempt,
            failure.at,
        ));
    }
    match status.phase.as_str() {
        "done" => records.push(audit_record(
            status,
            "completed",
            "done",
            None,
            status.attempts,
            status.updated_at,
        )),
        "failed" => {
            let already_recorded = status
                .failures
                .iter()
                .any(|failure| failure.attempt == status.attempts);
            if !already_recorded {
                records.push(audit_record(
                    status,
                    "failed",
                    &status.phase,
                    status.last_error.as_deref(),
                    status.attempts,
                    status.updated_at,
                ));
            }
        }
        _ => {}
    }
    records
}

fn audit_record(
    status: &UpgradeStatus,
    result: &str,
    phase: &str,
    reason: Option<&str>,
    attempt: u32,
    ts: i64,
) -> AuditLogRecord {
    let detail = serde_json::json!({
        "from_schema": status.from_schema,
        "to_schema": status.to_schema,
        "old_generation": status.old_generation,
        "new_generation": status.new_generation,
        "attempt": attempt,
        "phase": phase,
        "reason": reason,
    });
    AuditLogRecord {
        id: ulid::Ulid::new().to_string(),
        session_id: None,
        runtime_id: None,
        actor: "system".to_owned(),
        action: AUDIT_ACTION_UPGRADE.to_owned(),
        resource: None,
        detail: Some(detail.to_string()),
        result: Some(result.to_owned()),
        ts: if ts > 0 { ts } else { current_time_ms() },
    }
}

/// 核心/写队列就绪后补写升级审计并清理 status；失败只告警。
pub fn write_boot_upgrade_audit(
    write: &WriteQueue,
    handle: &tokio::runtime::Handle,
    data_dir: &Path,
    status: &UpgradeStatus,
) {
    let records = upgrade_audit_records(status);
    if records.is_empty() {
        return;
    }
    for record in records {
        if let Err(error) = handle.block_on(write.execute(StoreCommand::InsertAudit { record })) {
            tracing::warn!(error = %error, "升级审计写入失败（保留 status，下次启动重试）");
            return;
        }
    }
    if let Err(error) = remove_upgrade_status(data_dir) {
        tracing::warn!(error = %error, "升级审计已写但 status 清理失败（下次启动重试）");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use aether_store::UpgradeFailureRecord;

    fn status(phase: &str) -> UpgradeStatus {
        UpgradeStatus {
            v: 1,
            operation: "upgrade".to_owned(),
            from_schema: 14,
            to_schema: 15,
            phase: phase.to_owned(),
            db_index: 0,
            total_dbs: 9,
            attempts: 2,
            last_error: None,
            started_at: 1,
            updated_at: 2,
            old_generation: Some("gen-01J8ZQ00000000000000000001".to_owned()),
            new_generation: Some("gen-01J8ZQ00000000000000000002".to_owned()),
            failures: Vec::new(),
        }
    }

    #[test]
    fn audit_records_only_terminal_upgrade_states() {
        assert!(upgrade_audit_records(&status("copying")).is_empty());
        let done = upgrade_audit_records(&status("done"));
        assert_eq!(done.len(), 1);
        assert_eq!(done[0].action, AUDIT_ACTION_UPGRADE);
        assert_eq!(done[0].actor, "system");
        assert_eq!(done[0].result.as_deref(), Some("completed"));
        let failed = upgrade_audit_records(&status("failed"));
        assert_eq!(failed.len(), 1);
        assert_eq!(failed[0].result.as_deref(), Some("failed"));
        let detail: serde_json::Value =
            serde_json::from_str(done[0].detail.as_deref().unwrap_or("{}")).expect("detail JSON");
        assert_eq!(detail["from_schema"], 14);
        assert_eq!(detail["to_schema"], 15);
        assert_eq!(detail["phase"], "done");
        assert!(!done[0]
            .detail
            .clone()
            .unwrap_or_default()
            .contains("keychain://"));
    }

    #[test]
    fn failed_attempt_history_is_audited_before_success() {
        let mut success = status("done");
        success.attempts = 3;
        success.failures = vec![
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
        ];
        let records = upgrade_audit_records(&success);
        assert_eq!(records.len(), 3);
        assert_eq!(records[0].result.as_deref(), Some("failed"));
        assert_eq!(records[1].result.as_deref(), Some("failed"));
        assert_eq!(records[2].result.as_deref(), Some("completed"));
    }
}
