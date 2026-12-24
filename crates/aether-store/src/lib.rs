//! Aether 存储层（设计 D3：单文件 SQLite + WAL + 单写任务）。
//!
//! 依赖方向（AGENTS.md §2.1）：仅依赖 `aether-core`，禁止依赖其他内部 crate。
//! M1-03 交付：rusqlite 打开 + PRAGMA 全集（[`pragma`]）、迁移框架
//! （[`migration`]：schema_migrations + 文件 sha256，禁用 `PRAGMA user_version`）、
//! 附录 C DDL（`migrations/0001_init.sql`）、启动 `quick_check` 与安全模式
//! （只读 + 备份/导出入口，[`store`]）。
//! M1-04 交付：单写队列与 group commit（[`write_queue`]：`mpsc(4096)`、
//! 16ms/256 条批量提交、4 读连接池、L1/L2 背压信号与 `storage_backpressure` 准入接口）。
//! M2-06 交付：关闭序列五步（drain → 关读连接 → `wal_checkpoint(TRUNCATE)` →
//! 关写连接 → 退出，`write_queue` 的 shadow 日志）+ WAL checkpoint 退避纪律
//! （[`checkpoint`]：读锁失败退避重试 + 诊断；运行期 256MB 强制入口）。
//! M13-01/ADR-042 交付：[`upgrade`] S 管线（只读 schema 检测、`VACUUM INTO` staging、
//! 9 库迁移/校验、upgrade journal/status、attempt gate、原子切换与崩溃恢复）。
//!
//! 硬约束（AGENTS.md §2.2）：禁止 `unwrap()` / `expect()` / `panic!()`
//! （经 workspace clippy lint 强制；测试代码在 crate 级显式豁免）。

#![cfg_attr(test, allow(clippy::unwrap_used, clippy::expect_used, clippy::panic))]

pub mod archive;
pub mod backup;
pub mod checkpoint;
pub mod error;
pub mod extensions;
pub mod generation_backup;
pub mod import;
pub mod layout;
pub mod migration;
pub mod ops;
pub mod pragma;
pub mod preflight;
pub mod restore_v2;
pub mod rollback;
pub mod store;
pub mod subagent;
pub mod upgrade;
pub mod workflow;
pub mod workflow_v2;
pub mod write_queue;

pub use archive::{
    archive_line_whitelist, archive_retention_batch, audit_archive_file_name,
    cleanup_archive_temps, compact_date_utc, explain_retention_batch, export_audit_archive,
    export_full_archive, export_full_archive_generation, export_session_archive,
    export_session_archive_generation, full_archive_file_name, retention_archive_file_name,
    select_retention_batch, select_retention_batch_generation, session_archive_file_name,
    unique_archive_path, verify_archive_file, ArchiveCounts, ArchiveManifest, ArchiveReport,
    ArchiveSanitizer, ArchiveVerification, RetentionEventRow, ARCHIVE_BUFFER_BYTES,
    ARCHIVE_FORMAT_VERSION, ARCHIVE_MANIFEST_KIND, ARCHIVE_PARTIAL_INFIX,
    ARCHIVE_SOURCE_ARCHIVE_EXPORT, ARCHIVE_SOURCE_AUDIT_EXPORT, ARCHIVE_SOURCE_AUTO_RETENTION,
    ARCHIVE_SOURCE_SESSION_EXPORT, ARCHIVE_TEMP_INFIX, RETENTION_BATCH_MAX, RETENTION_EVENT_TYPES,
    RETENTION_SELECT_SQL,
};

pub use backup::{
    backup_file_name, backup_file_name_for, backup_file_name_for_with_extension,
    backup_file_name_with_extension, backup_temp_path, cleanup_backup_temps,
    cleanup_restore_candidates, create_backup_file, create_backup_file_verified,
    create_backup_staging, execute_restore, finalize_restore, program_schema_version, prune_plan,
    prune_plan_for_kind, read_restore_journal, recover_or_apply_pending_restore, request_restore,
    required_space_bytes, restore_journal_path, rollback_scene, validate_candidate,
    write_restore_journal, BackupIntegrity, BackupRecord, CandidateReport, RestoreFault,
    RestoreJournal, RestoreReport, RestoreRequest, RestoreStartupOutcome, RestoreStep,
    RestoreStepRecord, SceneProtection, BACKUP_RETENTION, BACKUP_TEMP_INFIX,
    ENCRYPTED_BACKUP_EXTENSION, PRE_RESTORE_INFIX, RESTORE_CANDIDATE_INFIX, RESTORE_JOURNAL_SUFFIX,
    RESTORE_TEMP_INFIX, SPACE_MARGIN_DENOMINATOR, SPACE_MARGIN_NUMERATOR,
};
pub use generation_backup::{
    assert_generation_ready, cleanup_generations, create_backup_set, events_count,
    generation_diagnostics, new_generation_id, restore_space_required, rewrite_backup_set_manifest,
    stage_restore, stage_restore_plain, stage_restore_with, staging_generation,
    validate_backup_set, validate_relative_path, verify_layout, verify_staged_generation,
    BackupFileEntry, BackupSetManifest, BackupSetOutcome, ValidatedBackupSet,
    BACKUP_FORMAT_SHARDED_SET, BACKUP_FORMAT_SINGLE_FILE, BACKUP_GENERATION_DIR,
    BACKUP_SET_TEMP_PREFIX, BACKUP_SET_VERSION, ENCRYPTED_SET_SUFFIX, MANIFEST_FILE_NAME,
    MANIFEST_SHA256_FILE_NAME, RESTORE_ATTACHMENTS_NOTICE,
};

pub use checkpoint::{
    checkpoint_truncate_once, checkpoint_truncate_with_backoff, CheckpointAttempt,
    CheckpointConfig, CheckpointReport, CHECKPOINT_INITIAL_BACKOFF, CHECKPOINT_MAX_ATTEMPTS,
    CHECKPOINT_MAX_BACKOFF, WAL_FORCE_CHECKPOINT_BYTES,
};
pub use error::StoreError;
pub use extensions::{
    canonical_json_text, session_snapshot_hash, ExtensionsCommand, McpBindingRecord,
    McpServerRecord, McpToolCacheGuard, McpToolRecord, PluginBindingRecord, PluginRecord,
    PluginUpdateCommit, PluginUpdateJournalRecord, SessionMcpSnapshotRecord, SkillBindingRecord,
    SkillRecord, SkillViewEntryRecord, EMPTY_MCP_SERVERS_JSON,
};
pub use import::{
    apply_source_to_staging, boot_apply_pending_import, build_import_generation, cleanup_imports,
    cleanup_staging, create_staging_snapshot, current_time_ms, has_active_job, has_marker,
    import_root, is_valid_job_id, job_dir, job_path, job_status_value, mark_staging, new_ulid,
    pending_exists, pending_path, precheck_source, read_job, read_pending,
    reconcile_interrupted_imports, remove_pending, validate_source, verify_staging, work_db_path,
    write_job, write_pending, ImportApplyReport, ImportBootReport, ImportFailure,
    ImportFailureInfo, ImportFailureKind, ImportGeneration, ImportJob, ImportJobStatus,
    ImportManifest, ImportMode, ImportProgress, ImportSummary, ImportValidation, ImportWarning,
    PendingImport, StagingVerification, ARCHIVE_IMPORT_SOURCES, AUDIT_ACTION_IMPORT_CANCELLED,
    AUDIT_ACTION_IMPORT_COMPLETED, AUDIT_ACTION_IMPORT_FAILED, AUDIT_ACTION_IMPORT_STARTED,
    IMPORT_BATCH_ROWS, IMPORT_BUFFER_BYTES, IMPORT_CONFLICT_MAX, IMPORT_DIR, IMPORT_FILE_MAX_BYTES,
    IMPORT_FORMAT_VERSION, IMPORT_JOB_FILE, IMPORT_JOB_VERSION, IMPORT_LINE_MAX_BYTES,
    IMPORT_MANIFEST_LINE_MAX_BYTES, IMPORT_PENDING_FILE, IMPORT_SOURCE_ARCHIVE_EXPORT,
    IMPORT_SOURCE_AUDIT_EXPORT, IMPORT_SOURCE_AUTO_RETENTION, IMPORT_SOURCE_SESSION_EXPORT,
    IMPORT_STALE_HOURS, IMPORT_WARNING_MAX, IMPORT_WORK_DB, PRE_IMPORT_INFIX,
    SESSION_IMPORT_SOURCES,
};
pub use layout::{
    assert_invariants, assert_invariants_at, clean_shutdown_is_strict, cleanup_old_generations,
    cleanup_unreferenced_staging, commit_staged_generation, database_fingerprint, file_size,
    generation_capacity, generation_live_bytes, generations_total_bytes, header_change_counter,
    initialize as initialize_layout, invalidate_clean_shutdown, is_valid_generation_id,
    journal_file_name, list_generations, open_or_initialize as open_layout, pending_deletions,
    plan_startup_checks, read_clean_shutdown, read_current, read_existing as read_layout,
    read_generation_journal, remove_generation_journal, replace_file_atomic, shard_file_name,
    shard_for, shard_last_seq, sqlite_sidecar, write_clean_shutdown, write_current,
    write_generation_journal, CleanShutdown, CurrentPointer, DatabaseFingerprint,
    GenerationCapacity, GenerationInfo, GenerationJournal, GenerationRecovery, GenerationStatus,
    ShardEntry, ShardFingerprint, ShardsManifest, StartupCheckPlan, StorageLayout,
    CLEAN_SHUTDOWN_NAME, CURRENT_FILE_NAME, EVENTS_DIR_NAME, FAILED_GENERATION_PREFIX,
    FORMAT_VERSION, GENERATIONS_DIR_NAME, IMPORT_JOURNAL_NAME, JOURNAL_VERSION, MAIN_DB_NAME,
    PRE_GENERATION_PREFIX, PRE_UPGRADE_PREFIX, RESTORE_JOURNAL_NAME, RESTORE_JOURNAL_V2_NAME,
    ROLLBACK_MARKER_NAME, SHARDS_MANIFEST_NAME, SHARD_COUNT, SIDECAR_FORMAT_VERSION,
    STAGING_DIR_NAME, STARTUP_CHECK_SELECTIVE_ENABLED, UPGRADE_JOURNAL_NAME, UPGRADE_RECOVERY_NAME,
    UPGRADE_STATUS_NAME,
};
pub use migration::{
    checksum, migrate, migrate_with, AppliedMigration, MigrationFile, EMBEDDED_MIGRATIONS,
    MIGRATIONS_TABLE,
};
pub use ops::{
    ArtifactRecord, AttachmentRecord, AttachmentUsage, AuditLogRecord, AuditQuery,
    AuditQueryResult, PermissionGrantRecord, PermissionRecord, PermissionRuleRecord,
    ProviderModelRecord, ProviderRecord, RunAttemptRef, RunSchedule, SessionQuery,
    SessionSearchHit, StoreCommand, StoreOutcome, StoreSummary, WorkspaceSessionCount,
    WorkspaceSessionCounts, AUDIT_QUERY_DEFAULT_LIMIT, AUDIT_QUERY_MAX_LIMIT, SUMMARY_TABLES,
};
pub use pragma::PragmaSnapshot;
pub use preflight::{
    preflight, preflight_generation, preflight_generation_no_recover, GenerationPreflight,
    PreflightReport,
};
pub use restore_v2::{
    apply_pending_restore, read_restore_journal_v2, remove_restore_journal_v2,
    restore_journal_v2_path, staged_journal_v2, write_restore_journal_v2, RestoreApplyOutcome,
    RestoreJournalV2, RESTORE_V2_VERSION,
};
pub use rollback::{
    apply_pending_rollback_marker, read_rollback_marker, release_rollback, remove_rollback_marker,
    rollback_generation, rollback_marker_path, write_rollback_marker, RollbackMarker,
    RollbackReport, ROLLBACK_MARKER_VERSION,
};
pub use store::{
    integrity_check, integrity_check_path, quick_check, quick_check_path, ExportReport,
    IntegrityReport, Store, StoreMode, TableExport,
};
pub use subagent::{SubagentCommand, SubagentInjectionRecord, SubagentResultRecord};
pub use upgrade::{
    boot_prepare, classify_boot_layout, detect_upgrade_state, detect_upgrade_state_with,
    min_supported_schema, program_schema, read_upgrade_journal, read_upgrade_status,
    recover_hot_wal, recover_upgrade_journal, remove_upgrade_journal, remove_upgrade_status,
    reset_retry, run_upgrade, sanitize_status_error, upgrade_space_margin, upgrade_space_required,
    verify_generation_dir, write_upgrade_journal, write_upgrade_status, BootLayoutClass,
    BootUpgradeOutcome, SchemaPolicy, UpgradeDetection, UpgradeFailureRecord, UpgradeJournal,
    UpgradeRecovery, UpgradeReport, UpgradeState, UpgradeStatus, VerifiedGeneration,
    MAX_UPGRADE_ATTEMPTS, MIN_SUPPORTED_SCHEMA, STATUS_GRACE_MS, STATUS_HEARTBEAT_MS,
    STATUS_STALE_MS, UPGRADE_JOURNAL_VERSION, UPGRADE_SPACE_MIN_MARGIN_BYTES,
    UPGRADE_STATUS_VERSION,
};
pub use workflow::{WorkflowCommand, WorkflowRecord};
pub use workflow_v2::{
    BoardTaskRecord, WorkflowApprovalRecord, WorkflowArtifactRecord, WorkflowNodeExecRecord,
    WorkflowRunV2Record, WorkflowTriggerLogRecord, WorkflowTriggerRecord, WorkflowV2Command,
};
pub use write_queue::{
    BatchTrigger, CommitReceipt, MaintenanceWriteGuard, QueueMetrics, QueuePressureLevel,
    QueuePressurePhase, ReadPool, ReadPoolCloseReport, ShutdownConfig, ShutdownReport,
    ShutdownStep, ShutdownStepRecord, StoreRuntime, WriteQueue, WriteQueueAlert, WriteQueueConfig,
    FLUSH_INTERVAL, L1_THRESHOLD, L2_THRESHOLD, MAX_BATCH_ENTRIES, QUEUE_CAPACITY,
    READ_CONNECTION_COUNT, SHUTDOWN_DRAIN_TIMEOUT, SHUTDOWN_READ_CLOSE_TIMEOUT,
};

#[cfg(test)]
mod tests {
    #[test]
    fn store_depends_on_core_with_single_version_source() {
        assert_eq!(aether_core::version(), env!("CARGO_PKG_VERSION"));
    }
}
