//! 维护模式 CLI（ADR-042 §5.5）：`--rollback-generation` / `--release-rollback`。
//!
//! 与正常 daemon 启动共用：数据目录解析 + A4 检测 + `DataDirLock`；不启动服务。

use std::path::PathBuf;

use aether_app::startup::{StartupGate, StartupPhase};

use crate::bootstrap::{
    EXIT_DATA_DIR_LOCKED, EXIT_INTERNAL, EXIT_MIGRATION_FAILED, EXIT_OK, EXIT_SYNC_DIR_BLOCKED,
};
use crate::lock::DataDirLock;

fn resolve() -> Result<PathBuf, u8> {
    let gate = StartupGate::bootstrap();
    let snapshot = gate.snapshot();
    if snapshot.phase == StartupPhase::BlockedError {
        eprintln!(
            "[aetherd] 维护模式无法解析数据目录：{}",
            snapshot.message.unwrap_or_else(|| "未提供原因".to_owned())
        );
        return Err(EXIT_INTERNAL);
    }
    if snapshot.phase == StartupPhase::BlockedSyncDir {
        eprintln!(
            "[aetherd] 维护模式拒绝同步盘/云目录（A4）：{}",
            snapshot
                .detection
                .as_ref()
                .map(|report| report.reasons.join("；"))
                .filter(|text| !text.is_empty())
                .unwrap_or_else(|| "A4 检测命中".to_owned())
        );
        return Err(EXIT_SYNC_DIR_BLOCKED);
    }
    if snapshot.data_dir.is_empty() {
        eprintln!("[aetherd] 维护模式数据目录为空");
        return Err(EXIT_INTERNAL);
    }
    Ok(PathBuf::from(snapshot.data_dir))
}

/// `aetherd --rollback-generation <id>`。
pub fn run_rollback_generation(generation: &str) -> u8 {
    let data_dir = match resolve() {
        Ok(path) => path,
        Err(code) => return code,
    };
    let _lock = match DataDirLock::acquire(&data_dir) {
        Ok(lock) => lock,
        Err(error) => {
            eprintln!("[aetherd] 维护模式无法取得数据目录锁：{error}");
            return EXIT_DATA_DIR_LOCKED;
        }
    };
    let now = now_ms();
    match aether_store::rollback_generation(
        &data_dir,
        generation,
        aether_store::program_schema(),
        aether_store::MIN_SUPPORTED_SCHEMA,
        now,
    ) {
        Ok(report) => {
            println!(
                "rollback committed: {} -> {} ({}, target={})",
                report.from_generation,
                report.to_generation,
                report.target_kind,
                report.target_path.display()
            );
            EXIT_OK
        }
        Err(error) => {
            eprintln!("[aetherd] rollback 失败：{error}");
            EXIT_MIGRATION_FAILED
        }
    }
}

/// `aetherd --release-rollback`。
pub fn run_release_rollback() -> u8 {
    let data_dir = match resolve() {
        Ok(path) => path,
        Err(code) => return code,
    };
    let _lock = match DataDirLock::acquire(&data_dir) {
        Ok(lock) => lock,
        Err(error) => {
            eprintln!("[aetherd] 维护模式无法取得数据目录锁：{error}");
            return EXIT_DATA_DIR_LOCKED;
        }
    };
    match aether_store::release_rollback(&data_dir) {
        Ok(true) => {
            println!("rollback marker released: {}", data_dir.display());
            EXIT_OK
        }
        Ok(false) => {
            println!("rollback marker not present: no-op");
            EXIT_OK
        }
        Err(error) => {
            eprintln!("[aetherd] release-rollback 失败：{error}");
            EXIT_MIGRATION_FAILED
        }
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| i64::try_from(duration.as_millis()).unwrap_or(i64::MAX))
        .unwrap_or(0)
}
