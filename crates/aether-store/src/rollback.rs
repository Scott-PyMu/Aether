//! ADR-042 v0.7 §5.5：rollback marker、`--rollback-generation` 数据回退（M13-02）。
//!
//! 回退是「数据回退 + 旧安装包」，不是运行时 downgrade；不自动降级，不提供 reset。
//! marker 在 `CURRENT` 前写 `pending`，完成后写 `committed`；启动序列在 restore/detect/S
//! 之前检查 marker，存在时停在回退态，直到 `--release-rollback`。

use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::error::StoreError;
use crate::layout;
use crate::upgrade::{self, SchemaPolicy};

/// rollback marker 版本。
pub const ROLLBACK_MARKER_VERSION: u32 = 1;

/// `rollback-marker.json`（ADR-042 §5.5）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RollbackMarker {
    pub v: u32,
    pub phase: String,
    pub from_generation: String,
    pub to_generation: String,
    pub target_path: String,
    pub target_kind: String,
    pub created_at: i64,
    pub reason: String,
}

/// 回退结果（CLI/证据）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RollbackReport {
    pub from_generation: String,
    pub to_generation: String,
    pub target_path: PathBuf,
    pub target_kind: String,
    pub marker_phase: String,
}

/// marker 路径。
pub fn rollback_marker_path(data_dir: &Path) -> PathBuf {
    data_dir.join(layout::ROLLBACK_MARKER_NAME)
}

/// 读取 marker（缺失 → None；损坏 → fail-closed）。
pub fn read_rollback_marker(data_dir: &Path) -> Result<Option<RollbackMarker>, StoreError> {
    let path = rollback_marker_path(data_dir);
    let bytes = match fs::read(&path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(StoreError::Io(error)),
    };
    let marker: RollbackMarker =
        serde_json::from_slice(&bytes).map_err(|error| StoreError::GenerationJournalInvalid {
            path: path.clone(),
            reason: format!("rollback marker 不是合法 JSON：{error}"),
        })?;
    validate_marker(&marker, &path)?;
    Ok(Some(marker))
}

fn validate_marker(marker: &RollbackMarker, path: &Path) -> Result<(), StoreError> {
    if marker.v != ROLLBACK_MARKER_VERSION {
        return Err(StoreError::GenerationJournalInvalid {
            path: path.to_path_buf(),
            reason: format!("rollback marker v={} 不受支持", marker.v),
        });
    }
    if !matches!(marker.phase.as_str(), "pending" | "committed") {
        return Err(StoreError::GenerationJournalInvalid {
            path: path.to_path_buf(),
            reason: format!("rollback marker phase={} 不受支持", marker.phase),
        });
    }
    if !matches!(marker.target_kind.as_str(), "pre" | "generation") {
        return Err(StoreError::GenerationJournalInvalid {
            path: path.to_path_buf(),
            reason: format!(
                "rollback marker target_kind={} 不受支持",
                marker.target_kind
            ),
        });
    }
    if !layout::is_valid_generation_id(&marker.to_generation) {
        return Err(StoreError::GenerationJournalInvalid {
            path: path.to_path_buf(),
            reason: format!(
                "rollback marker to_generation 非法：{}",
                marker.to_generation
            ),
        });
    }
    Ok(())
}

/// 原子写 marker。
pub fn write_rollback_marker(data_dir: &Path, marker: &RollbackMarker) -> Result<(), StoreError> {
    let bytes = serde_json::to_vec_pretty(marker).map_err(|error| StoreError::Internal {
        reason: format!("rollback marker 序列化失败：{error}"),
    })?;
    layout::write_file_atomic(&rollback_marker_path(data_dir), &bytes)
}

/// 删除 marker（`--release-rollback`；不存在为 no-op）。
pub fn remove_rollback_marker(data_dir: &Path) -> Result<bool, StoreError> {
    match fs::remove_file(rollback_marker_path(data_dir)) {
        Ok(()) => Ok(true),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(StoreError::Io(error)),
    }
}

/// 启动 marker gate：pending 完成/校验，committed 只校验并停在回退态。
pub fn apply_pending_rollback_marker(
    data_dir: &Path,
    program: i64,
    floor: i64,
) -> Result<Option<RollbackMarker>, StoreError> {
    let Some(mut marker) = read_rollback_marker(data_dir)? else {
        return Ok(None);
    };
    if marker.phase == "committed" {
        let current = layout::read_current(data_dir).ok_or_else(|| StoreError::LayoutInvalid {
            reason: "rollback marker committed 但 CURRENT 缺失".to_owned(),
        })?;
        if current.generation != marker.to_generation {
            return Err(StoreError::LayoutInvalid {
                reason: format!(
                    "rollback marker committed 但 CURRENT={}（期望 {}）；fail-closed",
                    current.generation, marker.to_generation
                ),
            });
        }
        return Ok(Some(marker));
    }
    // pending：hot WAL → verify Any → 完成 rename/CURRENT → committed。
    let mut target = PathBuf::from(&marker.target_path);
    if !target.is_dir() && marker.target_kind == "pre" {
        // 崩溃窗口：rename 已完成但 marker 仍记录旧 `.pre-*` 路径。
        let fallback = data_dir
            .join(layout::GENERATIONS_DIR_NAME)
            .join(&marker.to_generation);
        if fallback.is_dir() {
            target = fallback;
        }
    }
    if !target.is_dir() {
        return Err(StoreError::LayoutInvalid {
            reason: format!("rollback target 不存在：{}", target.display()),
        });
    }
    let generations_root = data_dir.join(layout::GENERATIONS_DIR_NAME);
    layout::ensure_within(&target, &generations_root)?;
    upgrade::recover_hot_wal_generation(&target)?;
    let verified = upgrade::verify_generation_dir(&target, SchemaPolicy::Any, program, floor)?;
    let target = if marker.target_kind == "pre" {
        let destination = generations_root.join(&marker.to_generation);
        if target == destination {
            target
        } else {
            if destination.exists() {
                return Err(StoreError::LayoutInvalid {
                    reason: format!(
                        "rollback 目标 generation 已存在（{}）；拒绝歧义",
                        destination.display()
                    ),
                });
            }
            fs::rename(&target, &destination).map_err(|error| StoreError::Internal {
                reason: format!(
                    "rollback target rename 失败（{} → {}）：{error}",
                    target.display(),
                    destination.display()
                ),
            })?;
            destination
        }
    } else {
        target
    };
    layout::write_current(
        data_dir,
        &layout::CurrentPointer {
            format_version: layout::FORMAT_VERSION,
            generation: marker.to_generation.clone(),
            shards_sha256: verified.shards_sha256,
            switched_at: current_time_ms(),
        },
    )?;
    layout::invalidate_sidecar_at(&target);
    marker.phase = "committed".to_owned();
    marker.target_path = target.to_string_lossy().to_string();
    write_rollback_marker(data_dir, &marker)?;
    Ok(Some(marker))
}

/// `--release-rollback`：清除 marker；返回是否实际删除。
pub fn release_rollback(data_dir: &Path) -> Result<bool, StoreError> {
    remove_rollback_marker(data_dir)
}

/// `--rollback-generation <id>`：校验目标 → marker pending → CURRENT 回退 → marker committed。
pub fn rollback_generation(
    data_dir: &Path,
    target_generation: &str,
    program: i64,
    floor: i64,
    now_ms: i64,
) -> Result<RollbackReport, StoreError> {
    if !layout::is_valid_generation_id(target_generation) {
        return Err(StoreError::LayoutInvalid {
            reason: format!("rollback generation 非法：{target_generation}"),
        });
    }
    let current = layout::read_current(data_dir).ok_or_else(|| StoreError::LayoutInvalid {
        reason: "CURRENT 缺失；无法回退".to_owned(),
    })?;
    if current.generation == target_generation {
        return Err(StoreError::LayoutInvalid {
            reason: "目标 generation 已是 CURRENT；无需回退".to_owned(),
        });
    }
    let (target, target_kind) = resolve_rollback_target(data_dir, target_generation, &current)?;
    upgrade::recover_hot_wal_generation(&target)?;
    let verified = upgrade::verify_generation_dir(&target, SchemaPolicy::Any, program, floor)?;
    let marker = RollbackMarker {
        v: ROLLBACK_MARKER_VERSION,
        phase: "pending".to_owned(),
        from_generation: current.generation.clone(),
        to_generation: target_generation.to_owned(),
        target_path: target.to_string_lossy().to_string(),
        target_kind: target_kind.clone(),
        created_at: now_ms,
        reason: "cli_rollback".to_owned(),
    };
    // 先写 marker pending，再改 CURRENT（ADR-042 §5.5）。
    write_rollback_marker(data_dir, &marker)?;
    let final_path = if target_kind == "pre" {
        let destination = data_dir
            .join(layout::GENERATIONS_DIR_NAME)
            .join(target_generation);
        if destination.exists() {
            return Err(StoreError::LayoutInvalid {
                reason: format!(
                    "rollback 目标 generation 已存在（{}）；拒绝歧义",
                    destination.display()
                ),
            });
        }
        fs::rename(&target, &destination).map_err(|error| StoreError::Internal {
            reason: format!(
                "rollback target rename 失败（{} → {}）：{error}",
                target.display(),
                destination.display()
            ),
        })?;
        destination
    } else {
        target
    };
    layout::write_current(
        data_dir,
        &layout::CurrentPointer {
            format_version: layout::FORMAT_VERSION,
            generation: target_generation.to_owned(),
            shards_sha256: verified.shards_sha256,
            switched_at: now_ms,
        },
    )?;
    layout::invalidate_sidecar_at(&final_path);
    let mut committed = marker;
    committed.phase = "committed".to_owned();
    committed.target_path = final_path.to_string_lossy().to_string();
    write_rollback_marker(data_dir, &committed)?;
    // 回退成功后清理 upgrade 维护工件（旧 generation 已由旧版本打开）。
    let _ = upgrade::remove_upgrade_journal(data_dir);
    let _ = upgrade::remove_upgrade_status(data_dir);
    let _ = fs::remove_file(data_dir.join(layout::UPGRADE_RECOVERY_NAME));
    Ok(RollbackReport {
        from_generation: current.generation,
        to_generation: target_generation.to_owned(),
        target_path: final_path,
        target_kind,
        marker_phase: "committed".to_owned(),
    })
}

fn resolve_rollback_target(
    data_dir: &Path,
    target: &str,
    current: &layout::CurrentPointer,
) -> Result<(PathBuf, String), StoreError> {
    let generations = data_dir.join(layout::GENERATIONS_DIR_NAME);
    let mut pre_matches = Vec::new();
    if let Ok(entries) = fs::read_dir(&generations) {
        for entry in entries.flatten() {
            if !entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false) {
                continue;
            }
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with(".pre-upgrade-") && name.ends_with(&format!("-{target}")) {
                pre_matches.push(entry.path());
            }
        }
    }
    pre_matches.sort();
    if pre_matches.len() > 1 {
        return Err(StoreError::LayoutInvalid {
            reason: format!(
                "rollback 目标不唯一（{target}）：{}",
                pre_matches
                    .iter()
                    .map(|path| path.display().to_string())
                    .collect::<Vec<_>>()
                    .join(", ")
            ),
        });
    }
    if let Some(path) = pre_matches.pop() {
        return Ok((path, "pre".to_owned()));
    }
    let recorded = recorded_old_generation(data_dir, target)?;
    let fallback = generations.join(target);
    if recorded && fallback.is_dir() && current.generation != target {
        // 必须是 journal 记录过的旧 generation，且不是 journal 引用的 new generation。
        if journal_new_generations(data_dir)?
            .iter()
            .any(|value| value == target)
        {
            return Err(StoreError::LayoutInvalid {
                reason: format!("rollback 目标 {target} 是 journal 引用的新 generation；拒绝"),
            });
        }
        return Ok((fallback, "generation".to_owned()));
    }
    Err(StoreError::LayoutInvalid {
        reason: format!(
            "找不到可回退目标 {target}（需要 .pre-upgrade-* 或 journal/status/upgrade-recovery 记录的 generations/<old>）"
        ),
    })
}

fn recorded_old_generation(data_dir: &Path, target: &str) -> Result<bool, StoreError> {
    if let Some(journal) = upgrade::read_upgrade_journal(data_dir)? {
        if journal.old_generation.as_deref() == Some(target) {
            return Ok(true);
        }
    }
    if let Some(status) = upgrade::read_upgrade_status(data_dir) {
        if status.operation == "upgrade" && status.old_generation.as_deref() == Some(target) {
            return Ok(true);
        }
    }
    let recovery = data_dir.join(layout::UPGRADE_RECOVERY_NAME);
    if let Ok(bytes) = fs::read(&recovery) {
        if let Ok(value) = serde_json::from_slice::<serde_json::Value>(&bytes) {
            if value
                .get("old_generation")
                .and_then(serde_json::Value::as_str)
                == Some(target)
            {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

fn journal_new_generations(data_dir: &Path) -> Result<Vec<String>, StoreError> {
    let mut values = Vec::new();
    if let Some(journal) = upgrade::read_upgrade_journal(data_dir)? {
        values.push(journal.new_generation);
    }
    if let Ok(Some(journal)) = layout::read_generation_journal(data_dir, "restore") {
        values.push(journal.new_generation);
    }
    if let Ok(Some(journal)) = layout::read_generation_journal(data_dir, "import") {
        values.push(journal.new_generation);
    }
    Ok(values)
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
    fn marker_roundtrip_and_phase_validation() {
        let dir = tempfile::tempdir().expect("temp");
        let marker = RollbackMarker {
            v: 1,
            phase: "pending".to_owned(),
            from_generation: "gen-01J8ZQ00000000000000000001".to_owned(),
            to_generation: "gen-01J8ZQ00000000000000000002".to_owned(),
            target_path: dir
                .path()
                .join("generations/x")
                .to_string_lossy()
                .to_string(),
            target_kind: "pre".to_owned(),
            created_at: 1,
            reason: "test".to_owned(),
        };
        write_rollback_marker(dir.path(), &marker).expect("write");
        assert_eq!(
            read_rollback_marker(dir.path()).expect("read"),
            Some(marker)
        );
        assert!(remove_rollback_marker(dir.path()).expect("remove"));
        assert!(!remove_rollback_marker(dir.path()).expect("noop"));
    }
}
