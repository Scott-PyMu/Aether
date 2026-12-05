//! ADR-042 v0.7 §5.7：`restore-journal.v2` 与跨版本恢复状态机（M13-02）。
//!
//! 新版本只写 `<data_dir>/restore-journal.v2.json`；v1 `restore-journal.json`
//! 仅 legacy 读取；v1+v2 同时存在 fail-closed。恢复在启动序列中先于 detect/S：
//! `staged → switching → switched → done`，staging 按需迁移到 program 并重写清单/hash。

use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::error::StoreError;
use crate::layout::{self, GenerationJournal};
use crate::upgrade::{self, SchemaPolicy, UpgradeStatus};

/// restore journal v2 版本。
pub const RESTORE_V2_VERSION: u32 = 2;

/// `restore-journal.v2.json`（ADR-042 §5.7）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RestoreJournalV2 {
    pub v: u32,
    pub kind: String,
    pub backup_schema: i64,
    pub created_by_app_version: String,
    pub min_reader_app_version: String,
    pub backup_manifest_sha256: String,
    pub old_generation: Option<String>,
    pub new_generation: String,
    pub shards_sha256: String,
    pub phase: String,
    pub requested_at: i64,
    #[serde(default)]
    pub error: Option<String>,
}

/// 启动恢复处理结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RestoreApplyOutcome {
    /// 已提交并清理 journal。
    Applied {
        generation: String,
        schema_version: i64,
    },
    /// 已隔离/拒绝（journal/staging 保留在 `.failed-restore-*` 或保留待新版本）。
    Failed { reason: String, quarantined: bool },
}

/// v2 journal 路径。
pub fn restore_journal_v2_path(data_dir: &Path) -> PathBuf {
    data_dir.join(layout::RESTORE_JOURNAL_V2_NAME)
}

/// 读取 v2 journal（缺失 → `None`；损坏 → fail-closed）。
pub fn read_restore_journal_v2(data_dir: &Path) -> Result<Option<RestoreJournalV2>, StoreError> {
    let path = restore_journal_v2_path(data_dir);
    let bytes = match fs::read(&path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(StoreError::Io(error)),
    };
    let journal: RestoreJournalV2 =
        serde_json::from_slice(&bytes).map_err(|error| StoreError::GenerationJournalInvalid {
            path: path.clone(),
            reason: format!("restore-journal.v2 不是合法 JSON：{error}"),
        })?;
    if journal.v != RESTORE_V2_VERSION || journal.kind != "restore" {
        return Err(StoreError::GenerationJournalInvalid {
            path,
            reason: format!(
                "restore-journal.v2 v={} kind={} 不受支持",
                journal.v, journal.kind
            ),
        });
    }
    if !matches!(
        journal.phase.as_str(),
        "staged" | "switching" | "switched" | "done" | "failed"
    ) {
        return Err(StoreError::GenerationJournalInvalid {
            path,
            reason: format!("restore-journal.v2 phase={} 不受支持", journal.phase),
        });
    }
    Ok(Some(journal))
}

/// 原子写 v2 journal。
pub fn write_restore_journal_v2(
    data_dir: &Path,
    journal: &RestoreJournalV2,
) -> Result<(), StoreError> {
    let bytes = serde_json::to_vec_pretty(journal).map_err(|error| StoreError::Internal {
        reason: format!("restore-journal.v2 序列化失败：{error}"),
    })?;
    layout::write_file_atomic(&restore_journal_v2_path(data_dir), &bytes)
}

/// 删除 v2 journal。
pub fn remove_restore_journal_v2(data_dir: &Path) -> Result<(), StoreError> {
    match fs::remove_file(restore_journal_v2_path(data_dir)) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(StoreError::Io(error)),
    }
}

/// 构造 staged v2 journal（`backup_restore` 命令使用；不做迁移/commit）。
pub fn staged_journal_v2(
    data_dir: &Path,
    backup_schema: i64,
    created_by_app_version: &str,
    backup_manifest_sha256: &str,
    new_generation: &str,
    shards_sha256: &str,
    requested_at: i64,
) -> RestoreJournalV2 {
    RestoreJournalV2 {
        v: RESTORE_V2_VERSION,
        kind: "restore".to_owned(),
        backup_schema,
        created_by_app_version: created_by_app_version.to_owned(),
        min_reader_app_version: created_by_app_version.to_owned(),
        backup_manifest_sha256: backup_manifest_sha256.to_owned(),
        old_generation: layout::read_current(data_dir).map(|pointer| pointer.generation),
        new_generation: new_generation.to_owned(),
        shards_sha256: shards_sha256.to_owned(),
        phase: "staged".to_owned(),
        requested_at,
        error: None,
    }
}

/// 启动序列：处理 v2（优先）或 v1 legacy restore journal。
pub fn apply_pending_restore(
    data_dir: &Path,
    app_version: &str,
    program: i64,
    floor: i64,
    now_ms: i64,
) -> Result<Option<RestoreApplyOutcome>, StoreError> {
    let v2 = read_restore_journal_v2(data_dir)?;
    let v1 = layout::read_generation_journal(data_dir, "restore")?;
    if v2.is_some() && v1.is_some() {
        return Err(StoreError::LayoutInvalid {
            reason: "restore-journal.v2 与 legacy restore-journal.json 同时存在；fail-closed"
                .to_owned(),
        });
    }
    if let Some(journal) = v2 {
        return apply_v2(data_dir, journal, app_version, program, floor, now_ms);
    }
    if let Some(journal) = v1 {
        return apply_v1(data_dir, journal, app_version, program, floor, now_ms);
    }
    Ok(None)
}

fn apply_v2(
    data_dir: &Path,
    mut journal: RestoreJournalV2,
    app_version: &str,
    program: i64,
    floor: i64,
    now_ms: i64,
) -> Result<Option<RestoreApplyOutcome>, StoreError> {
    if !version_gte(app_version, &journal.min_reader_app_version) {
        write_restore_status(data_dir, &journal, "failed", None, now_ms);
        return Err(StoreError::UpgradeFailed {
            phase: "restore".to_owned(),
            reason: format!(
                "restore 需要应用版本 >= {}（当前 {app_version}）",
                journal.min_reader_app_version
            ),
        });
    }
    let current_schema = upgrade::current_schema_version(data_dir)?;
    if let Some(schema) = current_schema {
        if schema > program {
            write_restore_status(data_dir, &journal, "failed", None, now_ms);
            return Err(StoreError::UpgradeFailed {
                phase: "restore".to_owned(),
                reason: format!("current schema v{schema} 高于程序 v{program}，拒绝恢复"),
            });
        }
    }
    if journal.backup_schema > program {
        write_restore_status(data_dir, &journal, "failed", None, now_ms);
        return Err(StoreError::UpgradeFailed {
            phase: "restore".to_owned(),
            reason: format!(
                "backup_schema v{} 高于程序 v{program}；保留 journal/staging，请使用对应版本",
                journal.backup_schema
            ),
        });
    }
    if journal.backup_schema < floor {
        quarantine_restore(data_dir, &journal, now_ms, "backup_schema_too_old");
        return Ok(Some(RestoreApplyOutcome::Failed {
            reason: format!(
                "backup_schema v{} 低于 floor v{floor}；已隔离 journal/staging",
                journal.backup_schema
            ),
            quarantined: true,
        }));
    }
    write_restore_status(data_dir, &journal, "detected", None, now_ms);
    let outcome =
        apply_restore_phases(data_dir, &mut journal, app_version, program, floor, now_ms)?;
    if let Some(RestoreApplyOutcome::Applied {
        generation,
        schema_version,
    }) = &outcome
    {
        remove_restore_journal_v2(data_dir)?;
        write_restore_status(data_dir, &journal, "done", Some(*schema_version), now_ms);
        tracing::info!(generation = %generation, schema_version, "restore v2 完成");
    }
    Ok(outcome)
}

fn apply_v1(
    data_dir: &Path,
    journal: GenerationJournal,
    app_version: &str,
    program: i64,
    floor: i64,
    now_ms: i64,
) -> Result<Option<RestoreApplyOutcome>, StoreError> {
    let staging = layout::staging_generation_dir(data_dir, "restore", &journal.new_generation);
    let backup_schema = if staging.is_dir() {
        staging_schema(&staging)?
    } else {
        let final_new = data_dir
            .join(layout::GENERATIONS_DIR_NAME)
            .join(&journal.new_generation);
        if final_new.is_dir() {
            staging_schema(&final_new)?
        } else {
            0
        }
    };
    let mut v2 = RestoreJournalV2 {
        v: RESTORE_V2_VERSION,
        kind: "restore".to_owned(),
        backup_schema,
        created_by_app_version: String::new(),
        min_reader_app_version: "0.0.0".to_owned(),
        backup_manifest_sha256: journal.backup_manifest_sha256.clone().unwrap_or_default(),
        old_generation: journal.old_generation.clone(),
        new_generation: journal.new_generation.clone(),
        shards_sha256: journal.shards_sha256.clone(),
        phase: match journal.phase.as_str() {
            "switched" | "committed" => "switched".to_owned(),
            _ => "staged".to_owned(),
        },
        requested_at: journal.requested_at,
        error: None,
    };
    let outcome = apply_v2(data_dir, v2.clone(), app_version, program, floor, now_ms)?;
    if matches!(outcome, Some(RestoreApplyOutcome::Applied { .. })) {
        layout::remove_generation_journal(data_dir, "restore")?;
    } else if matches!(outcome, Some(RestoreApplyOutcome::Failed { .. })) {
        // v1 不允许保留为待处理（避免旧版本再次处理）；移动为 failed 文件。
        let source = data_dir.join(layout::RESTORE_JOURNAL_NAME);
        if source.exists() {
            let target = data_dir.join(format!("{}.failed-{now_ms}", layout::RESTORE_JOURNAL_NAME));
            let _ = fs::rename(source, target);
        }
    }
    // v2 中间状态不落盘：v1 只做一次性转换处理。
    if v2.phase == "switched" {
        v2.phase = "done".to_owned();
    }
    Ok(outcome)
}

fn apply_restore_phases(
    data_dir: &Path,
    journal: &mut RestoreJournalV2,
    app_version: &str,
    program: i64,
    floor: i64,
    now_ms: i64,
) -> Result<Option<RestoreApplyOutcome>, StoreError> {
    let staging = layout::staging_generation_dir(data_dir, "restore", &journal.new_generation);
    let final_new = data_dir
        .join(layout::GENERATIONS_DIR_NAME)
        .join(&journal.new_generation);
    let current = layout::read_current(data_dir);
    let current_is_new = current
        .as_ref()
        .is_some_and(|pointer| pointer.generation == journal.new_generation);

    match journal.phase.as_str() {
        "staged" => {
            if current_is_new {
                finalize_restore(data_dir, journal, &final_new, floor, program, now_ms)?;
                return Ok(Some(applied_outcome(journal, program)));
            }
            if !staging.is_dir() {
                quarantine_restore(data_dir, journal, now_ms, "staging_missing");
                return Ok(Some(RestoreApplyOutcome::Failed {
                    reason: "staged 阶段缺少 staging generation".to_owned(),
                    quarantined: true,
                }));
            }
            let verify_now = current_time_ms();
            write_restore_status(data_dir, journal, "migrating", None, now_ms);
            let verified = upgrade::migrate_staged_generation(
                &staging,
                app_version,
                program,
                floor,
                verify_now,
            )
            .inspect_err(|error| {
                quarantine_restore(data_dir, journal, now_ms, &error.to_string());
            })?;
            journal.shards_sha256 = verified.shards_sha256;
            journal.phase = "switching".to_owned();
            write_restore_journal_v2(data_dir, journal)?;
            write_restore_status(data_dir, journal, "switching", None, now_ms);
            commit_restore(data_dir, journal, now_ms)?;
            journal.phase = "switched".to_owned();
            write_restore_journal_v2(data_dir, journal)?;
            finalize_restore(data_dir, journal, &final_new, floor, program, now_ms)?;
            Ok(Some(applied_outcome(journal, program)))
        }
        "switching" => {
            if current_is_new {
                finalize_restore(data_dir, journal, &final_new, floor, program, now_ms)?;
                return Ok(Some(applied_outcome(journal, program)));
            }
            if staging.is_dir() {
                let verified = upgrade::migrate_staged_generation(
                    &staging,
                    app_version,
                    program,
                    floor,
                    now_ms,
                )?;
                journal.shards_sha256 = verified.shards_sha256;
                commit_restore(data_dir, journal, now_ms)?;
                journal.phase = "switched".to_owned();
                write_restore_journal_v2(data_dir, journal)?;
                finalize_restore(data_dir, journal, &final_new, floor, program, now_ms)?;
                return Ok(Some(applied_outcome(journal, program)));
            }
            if final_new.is_dir() {
                let verified = upgrade::verify_generation_dir(
                    &final_new,
                    SchemaPolicy::RequireProgram,
                    program,
                    floor,
                )?;
                journal.shards_sha256 = verified.shards_sha256;
                commit_restore_final(data_dir, journal, now_ms)?;
                journal.phase = "switched".to_owned();
                write_restore_journal_v2(data_dir, journal)?;
                finalize_restore(data_dir, journal, &final_new, floor, program, now_ms)?;
                return Ok(Some(applied_outcome(journal, program)));
            }
            quarantine_restore(data_dir, journal, now_ms, "generation_missing");
            Ok(Some(RestoreApplyOutcome::Failed {
                reason: "switching 阶段缺少 staging/final generation".to_owned(),
                quarantined: true,
            }))
        }
        "switched" | "done" => {
            if current_is_new {
                finalize_restore(data_dir, journal, &final_new, floor, program, now_ms)?;
                Ok(Some(applied_outcome(journal, program)))
            } else {
                quarantine_restore(data_dir, journal, now_ms, "current_not_switched");
                Ok(Some(RestoreApplyOutcome::Failed {
                    reason: "journal 已完成但 CURRENT 未指向新 generation".to_owned(),
                    quarantined: true,
                }))
            }
        }
        "failed" => {
            quarantine_restore(data_dir, journal, now_ms, "failed");
            Ok(Some(RestoreApplyOutcome::Failed {
                reason: "restore journal 已是 failed".to_owned(),
                quarantined: true,
            }))
        }
        other => Err(StoreError::GenerationJournalInvalid {
            path: restore_journal_v2_path(data_dir),
            reason: format!("restore-journal.v2 phase={other} 不受支持"),
        }),
    }
}

fn commit_restore(
    data_dir: &Path,
    journal: &RestoreJournalV2,
    now_ms: i64,
) -> Result<(), StoreError> {
    let temp = GenerationJournal {
        v: layout::JOURNAL_VERSION,
        kind: "restore".to_owned(),
        old_generation: journal.old_generation.clone(),
        new_generation: journal.new_generation.clone(),
        shards_sha256: journal.shards_sha256.clone(),
        backup_manifest_sha256: Some(journal.backup_manifest_sha256.clone()),
        phase: "switching".to_owned(),
        requested_at: journal.requested_at,
    };
    layout::commit_staged_generation(data_dir, "restore", &temp, now_ms)?;
    Ok(())
}

fn commit_restore_final(
    data_dir: &Path,
    journal: &RestoreJournalV2,
    now_ms: i64,
) -> Result<(), StoreError> {
    // staging 不存在但 final 已存在：commit 会校验 final 并写 CURRENT。
    commit_restore(data_dir, journal, now_ms)
}

fn finalize_restore(
    data_dir: &Path,
    journal: &RestoreJournalV2,
    final_new: &Path,
    floor: i64,
    program: i64,
    now_ms: i64,
) -> Result<(), StoreError> {
    let _ =
        upgrade::verify_generation_dir(final_new, SchemaPolicy::RequireProgram, program, floor)?;
    if let Some(old) = journal.old_generation.as_deref() {
        let old_path = data_dir.join(layout::GENERATIONS_DIR_NAME).join(old);
        if old_path.is_dir() {
            let temp = GenerationJournal {
                v: layout::JOURNAL_VERSION,
                kind: "restore".to_owned(),
                old_generation: Some(old.to_owned()),
                new_generation: journal.new_generation.clone(),
                shards_sha256: journal.shards_sha256.clone(),
                backup_manifest_sha256: None,
                phase: "switched".to_owned(),
                requested_at: journal.requested_at,
            };
            layout::finalize_old_generation(data_dir, "restore", Some(&old_path), &temp)?;
        }
    }
    journal_done_status(data_dir, journal, program, now_ms);
    Ok(())
}

fn applied_outcome(journal: &RestoreJournalV2, schema_version: i64) -> RestoreApplyOutcome {
    RestoreApplyOutcome::Applied {
        generation: journal.new_generation.clone(),
        schema_version,
    }
}

fn journal_done_status(data_dir: &Path, journal: &RestoreJournalV2, schema: i64, now_ms: i64) {
    let mut done = journal.clone();
    done.phase = "done".to_owned();
    done.error = None;
    write_restore_status(data_dir, &done, "done", Some(schema), now_ms);
}

fn quarantine_restore(data_dir: &Path, journal: &RestoreJournalV2, now_ms: i64, reason: &str) {
    let staging = layout::staging_generation_dir(data_dir, "restore", &journal.new_generation);
    if staging.is_dir() {
        let target = data_dir.join(layout::GENERATIONS_DIR_NAME).join(format!(
            ".failed-restore-{now_ms}-{}",
            journal.new_generation
        ));
        if let Err(error) = fs::rename(&staging, &target) {
            tracing::warn!(error = %error, "restore staging quarantine 失败（保留现场）");
        }
        if let Some(parent) = staging.parent() {
            let _ = fs::remove_dir(parent);
        }
    }
    if journal.phase != "done" {
        let source = restore_journal_v2_path(data_dir);
        if source.exists() {
            let target = data_dir.join(format!(
                "{}.failed-{now_ms}",
                layout::RESTORE_JOURNAL_V2_NAME
            ));
            let _ = fs::rename(source, target);
        }
    }
    let mut failed = journal.clone();
    failed.phase = "failed".to_owned();
    failed.error = Some(reason.to_owned());
    write_restore_status(data_dir, &failed, "failed", None, now_ms);
}

fn write_restore_status(
    data_dir: &Path,
    journal: &RestoreJournalV2,
    phase: &str,
    schema: Option<i64>,
    now_ms: i64,
) {
    // 不覆盖尚未审计的 upgrade 终态（system.upgrade 需要 status）。
    if let Some(existing) = upgrade::read_upgrade_status(data_dir) {
        if existing.operation == "upgrade" && matches!(existing.phase.as_str(), "done" | "failed") {
            return;
        }
    }
    let status = UpgradeStatus {
        v: 1,
        operation: "restore".to_owned(),
        from_schema: journal.backup_schema,
        to_schema: schema.unwrap_or(program_schema_version()),
        phase: phase.to_owned(),
        db_index: 9,
        total_dbs: 9,
        attempts: 1,
        last_error: journal.error.clone(),
        started_at: journal.requested_at,
        updated_at: now_ms,
        old_generation: journal.old_generation.clone(),
        new_generation: Some(journal.new_generation.clone()),
        failures: Vec::new(),
    };
    if let Err(error) = upgrade::write_upgrade_status(data_dir, &status) {
        tracing::warn!(error = %error, "restore status 写入失败（继续）");
    }
}

fn program_schema_version() -> i64 {
    crate::backup::program_schema_version()
}

fn staging_schema(staging: &Path) -> Result<i64, StoreError> {
    let main = staging.join(layout::MAIN_DB_NAME);
    let connection = crate::Store::open_read_only(&main)?;
    Ok(connection.query_row(
        "SELECT COALESCE(MAX(version), 0) FROM schema_migrations",
        [],
        |row| row.get(0),
    )?)
}

fn version_gte(current: &str, minimum: &str) -> bool {
    fn parse(value: &str) -> Vec<u64> {
        value
            .split('.')
            .map(|part| part.parse::<u64>().unwrap_or(0))
            .collect()
    }
    let mut left = parse(current);
    let mut right = parse(minimum);
    while left.len() < 3 {
        left.push(0);
    }
    while right.len() < 3 {
        right.push(0);
    }
    left >= right
}

fn current_time_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| i64::try_from(duration.as_millis()).unwrap_or(i64::MAX))
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn version_compare_handles_patch_and_short_forms() {
        assert!(version_gte("0.2.0", "0.1.0"));
        assert!(version_gte("0.1.0", "0.1.0"));
        assert!(!version_gte("0.1.0", "0.1.1"));
        assert!(version_gte("1.0", "0.9.9"));
    }

    #[test]
    fn v2_journal_roundtrip() {
        let dir = tempfile::tempdir().expect("temp");
        let journal = RestoreJournalV2 {
            v: 2,
            kind: "restore".to_owned(),
            backup_schema: 14,
            created_by_app_version: "0.1.0".to_owned(),
            min_reader_app_version: "0.1.0".to_owned(),
            backup_manifest_sha256: "m".to_owned(),
            old_generation: None,
            new_generation: "gen-01J8ZQ00000000000000000001".to_owned(),
            shards_sha256: "s".to_owned(),
            phase: "staged".to_owned(),
            requested_at: 1,
            error: None,
        };
        write_restore_journal_v2(dir.path(), &journal).expect("write");
        assert_eq!(
            read_restore_journal_v2(dir.path()).expect("read"),
            Some(journal)
        );
        remove_restore_journal_v2(dir.path()).expect("remove");
        assert!(read_restore_journal_v2(dir.path()).expect("read").is_none());
    }
}
