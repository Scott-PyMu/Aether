//! ADR-042 v0.7 S 升级管线（M13-01）。
//!
//! 启动序列（预 `initialize`）：
//! 1. 文件级布局分类（FreshInstall/UnsupportedFlat/Incomplete/Existing）；
//! 2. `--retry-upgrade` 重置 attempt（不删除 `switching` journal）；
//! 3. upgrade journal 恢复（早于 restore/import/检测）；
//! 4. 热 WAL 恢复（detect 前）；
//! 5. 只读 `detect_upgrade_state`（9 库实际 schema，`shards.json` 仅 hint）；
//! 6. attempt gate（detect 后、S 前）；
//! 7. S：staging `VACUUM INTO` → 9 库迁移 → 校验 → `CURRENT` 原子切换。
//!
//! 硬约束：
//! - 不放宽 `preflight`；S 只构建/切换新 generation，旧 generation 原样保留；
//! - staging 只用 `VACUUM INTO`（禁止裸拷 `.db`/`-wal`）；
//! - `SafeMode`/`quick_check` 失败不得当迁移成功；
//! - 不新增 IPC 命令/事件/业务码/迁移；密钥只在 Keychain，升级不读写。
//!
//! 本模块只做文件/数据库操作，不依赖 `aether-app`/daemon；空间探针由调用方注入。

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;

use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};

use crate::backup::program_schema_version;
use crate::error::StoreError;
use crate::layout::{self, GenerationJournal, ShardsManifest, StorageLayout};
use crate::migration::{self, AppliedMigration, EMBEDDED_MIGRATIONS};
use crate::store::Store;

/// 生产支持的最低 schema（ADR-042 §5.1；v14 = 首个 generation + 8 分片布局）。
pub const MIN_SUPPORTED_SCHEMA: i64 = 14;
/// upgrade journal 版本。
pub const UPGRADE_JOURNAL_VERSION: u32 = 1;
/// upgrade status 版本。
pub const UPGRADE_STATUS_VERSION: u32 = 1;
/// 连续失败上限（ADR-042 §5.3）。
pub const MAX_UPGRADE_ATTEMPTS: u32 = 3;
/// status 心跳（ADR-042 §4.7）。
pub const STATUS_HEARTBEAT_MS: i64 = 30_000;
/// status stale（ADR-042 §4.7）。
pub const STATUS_STALE_MS: i64 = 300_000;
/// status grace（ADR-042 §4.7）。
pub const STATUS_GRACE_MS: i64 = 10_000;
/// 空间公式最小余量（64MiB）。
pub const UPGRADE_SPACE_MIN_MARGIN_BYTES: u64 = 64 * 1024 * 1024;

const MIB: u64 = 1024 * 1024;
const UPGRADE_JOURNAL_FILE: &str = layout::UPGRADE_JOURNAL_NAME;
const UPGRADE_STATUS_FILE: &str = layout::UPGRADE_STATUS_NAME;

/// 程序 schema 版本（内嵌迁移末项；当前 16）。
pub fn program_schema() -> i64 {
    program_schema_version()
}

/// 生产 floor（ADR-042 §5.1）。
pub fn min_supported_schema() -> i64 {
    MIN_SUPPORTED_SCHEMA
}

/// schema 校验策略（ADR-042 §4.2；禁止把 `== program` 做成全局布局校验）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SchemaPolicy {
    /// 只校验结构/哈希/路径，不约束 schema/app_version（检测、rollback、旧备份 staging）。
    Any,
    /// `floor <= schema <= program`（已确认支持的旧 generation/备份）。
    AllowSupported,
    /// `schema == program`（S 提交后、正常 current preflight、最终新 generation）。
    RequireProgram,
}

impl SchemaPolicy {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Any => "any",
            Self::AllowSupported => "allow_supported",
            Self::RequireProgram => "require_program",
        }
    }
}

/// 只读检测结果（ADR-042 §4.2）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum UpgradeState {
    /// 空数据目录首次启动：走原 `initialize` 路径。
    FreshInstall,
    /// 旧扁平单库（无 CURRENT；v13 及更早非目标）。
    UnsupportedFlat { path: PathBuf },
    /// 存在 generations/journal/marker 但无 CURRENT，或半成品无法判定。
    Incomplete { generations: Vec<PathBuf> },
    /// 9 库版本不一致或迁移链不连续。
    Mixed { reason: String },
    /// 9 库一致且高于程序。
    SchemaNewer { schema: i64, program: i64 },
    /// 9 库一致且低于程序；`below_floor` 时拒绝 S。
    SchemaOlder {
        schema: i64,
        program: i64,
        below_floor: bool,
    },
    /// 9 库一致且等于程序。
    Ready { schema: i64 },
}

impl UpgradeState {
    pub fn is_ready(&self) -> bool {
        matches!(self, Self::Ready { .. })
    }

    pub fn is_schema_older(&self) -> bool {
        matches!(
            self,
            Self::SchemaOlder {
                below_floor: false,
                ..
            }
        )
    }

    pub fn schema(&self) -> Option<i64> {
        match self {
            Self::SchemaNewer { schema, .. }
            | Self::SchemaOlder { schema, .. }
            | Self::Ready { schema } => Some(*schema),
            _ => None,
        }
    }
}

/// 检测结果（state + 当前 generation/schema 诊断）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UpgradeDetection {
    pub state: UpgradeState,
    pub generation: Option<String>,
    pub schema: Option<i64>,
}

/// 只读检测（生产 floor/program）。
pub fn detect_upgrade_state(data_dir: &Path) -> Result<UpgradeDetection, StoreError> {
    detect_upgrade_state_with(data_dir, program_schema(), MIN_SUPPORTED_SCHEMA)
}

/// 只读检测（显式 program/floor；测试/未来版本复用）。
///
/// 不初始化、不恢复 journal、不写文件；每库只读读取 `schema_migrations` 并校验
/// 版本连续/checksum；9 库 max 必须一致。
pub fn detect_upgrade_state_with(
    data_dir: &Path,
    program: i64,
    floor: i64,
) -> Result<UpgradeDetection, StoreError> {
    let current_path = data_dir.join(layout::CURRENT_FILE_NAME);
    let flat_db = data_dir.join(layout::MAIN_DB_NAME);
    let generations_dir = data_dir.join(layout::GENERATIONS_DIR_NAME);
    let generations = list_generation_dirs(&generations_dir);

    if !current_path.exists() {
        if flat_db.is_file() {
            return Ok(UpgradeDetection {
                state: UpgradeState::UnsupportedFlat { path: flat_db },
                generation: None,
                schema: None,
            });
        }
        if !generations.is_empty() || has_runtime_artifacts(data_dir) {
            return Ok(UpgradeDetection {
                state: UpgradeState::Incomplete { generations },
                generation: None,
                schema: None,
            });
        }
        return Ok(UpgradeDetection {
            state: UpgradeState::FreshInstall,
            generation: None,
            schema: None,
        });
    }

    if flat_db.is_file() {
        return Err(StoreError::LayoutInvalid {
            reason: format!(
                "数据目录同时存在旧扁平布局 {} 与 CURRENT；拒绝双库歧义",
                flat_db.display()
            ),
        });
    }

    let layout = layout::read_existing(data_dir)?;
    let mut snapshots: Vec<(PathBuf, Vec<AppliedMigration>)> = Vec::new();
    for path in layout.all_db_paths() {
        match read_schema_snapshot(&path) {
            Ok(applied) => snapshots.push((path, applied)),
            Err(StoreError::SchemaMixed { reason }) => {
                return Ok(UpgradeDetection {
                    state: UpgradeState::Mixed { reason },
                    generation: Some(layout.generation().to_owned()),
                    schema: None,
                });
            }
            Err(error) => return Err(error),
        }
    }
    let mut max_versions: Vec<i64> = snapshots
        .iter()
        .map(|(_, applied)| applied.last().map_or(0, |record| record.version))
        .collect();
    max_versions.sort_unstable();
    max_versions.dedup();

    if max_versions.iter().any(|version| *version > program) {
        return Ok(UpgradeDetection {
            state: UpgradeState::SchemaNewer {
                schema: *max_versions.iter().max().unwrap_or(&0),
                program,
            },
            generation: Some(layout.generation().to_owned()),
            schema: max_versions.iter().max().copied(),
        });
    }
    if max_versions.len() != 1 {
        return Ok(UpgradeDetection {
            state: UpgradeState::Mixed {
                reason: format!(
                    "9 库 schema 版本不一致：{}",
                    max_versions
                        .iter()
                        .map(i64::to_string)
                        .collect::<Vec<_>>()
                        .join(",")
                ),
            },
            generation: Some(layout.generation().to_owned()),
            schema: max_versions.iter().max().copied(),
        });
    }
    let schema = max_versions.first().copied().unwrap_or(0);
    if schema == 0 {
        return Ok(UpgradeDetection {
            state: UpgradeState::Mixed {
                reason: "CURRENT 存在但 9 库 schema 均为 0（半成品/非迁移库）".to_owned(),
            },
            generation: Some(layout.generation().to_owned()),
            schema: Some(0),
        });
    }
    let state = if schema > program {
        UpgradeState::SchemaNewer { schema, program }
    } else if schema == program {
        UpgradeState::Ready { schema }
    } else {
        UpgradeState::SchemaOlder {
            schema,
            program,
            below_floor: schema < floor,
        }
    };
    Ok(UpgradeDetection {
        state,
        generation: Some(layout.generation().to_owned()),
        schema: Some(schema),
    })
}

/// 任意 generation 目录校验结果（ADR-042 §4.2 `verify_generation_dir`）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedGeneration {
    pub schema_version: i64,
    pub shards_sha256: String,
    pub app_version: String,
}

/// 校验任意 generation 目录（staging/final/`.pre-*` 候选）：9 库 schema/连续/
/// quick_check/foreign_key_check/启动不变量 + `shards.json` 版本/哈希。
///
/// 不依赖 `CURRENT`/staging 路径；同时服务 switching 恢复、rollback、restore/import
/// final 校验（M13-02 复用）。
pub fn verify_generation_dir(
    path: &Path,
    policy: SchemaPolicy,
    program: i64,
    floor: i64,
) -> Result<VerifiedGeneration, StoreError> {
    if !path.is_dir() {
        return Err(StoreError::LayoutInvalid {
            reason: format!("generation 目录不存在：{}", path.display()),
        });
    }
    let main_db = path.join(layout::MAIN_DB_NAME);
    if !main_db.is_file() {
        return Err(StoreError::LayoutInvalid {
            reason: format!("主库文件缺失：{}", main_db.display()),
        });
    }
    let shards_json = path
        .join(layout::EVENTS_DIR_NAME)
        .join(layout::SHARDS_MANIFEST_NAME);
    let manifest_bytes = fs::read(&shards_json).map_err(|error| StoreError::LayoutInvalid {
        reason: format!(
            "读取 shards.json 失败（{}）：{error}",
            shards_json.display()
        ),
    })?;
    let manifest: ShardsManifest =
        serde_json::from_slice(&manifest_bytes).map_err(|error| StoreError::LayoutInvalid {
            reason: format!("shards.json 非法（{}）：{error}", shards_json.display()),
        })?;
    if manifest.shard_count != layout::SHARD_COUNT || manifest.shards.len() != layout::SHARD_COUNT {
        return Err(StoreError::LayoutInvalid {
            reason: format!(
                "shards.json shard_count={} / shards={}（期望 {}）",
                manifest.shard_count,
                manifest.shards.len(),
                layout::SHARD_COUNT
            ),
        });
    }
    if manifest.app_version.trim().is_empty() {
        return Err(StoreError::LayoutInvalid {
            reason: "shards.json app_version 为空".to_owned(),
        });
    }

    let mut schema_versions = Vec::with_capacity(1 + layout::SHARD_COUNT);
    let mut db_paths = vec![main_db];
    for index in 0..layout::SHARD_COUNT {
        let id = u8::try_from(index).unwrap_or(0);
        let expected_path = layout::shard_file_name(id);
        let entry = manifest
            .shards
            .iter()
            .find(|entry| entry.id == id)
            .ok_or_else(|| StoreError::LayoutInvalid {
                reason: format!("shards.json 缺少 shard_id={id}"),
            })?;
        if entry.path != expected_path {
            return Err(StoreError::LayoutInvalid {
                reason: format!(
                    "shards[{}].path 必须是相对路径 {expected_path}（实际 {}）",
                    id, entry.path
                ),
            });
        }
        let shard_path = path.join(&expected_path);
        if !shard_path.is_file() {
            return Err(StoreError::LayoutInvalid {
                reason: format!("分片文件缺失：{}", shard_path.display()),
            });
        }
        db_paths.push(shard_path);
    }

    for db_path in &db_paths {
        let schema = verify_db(db_path, policy, program, floor)?;
        schema_versions.push(schema);
    }
    let unique: Vec<i64> = {
        let mut values = schema_versions.clone();
        values.sort_unstable();
        values.dedup();
        values
    };
    if unique.len() != 1 {
        return Err(StoreError::LayoutInvalid {
            reason: format!(
                "generation 9 库 schema 不一致：{}",
                unique
                    .iter()
                    .map(i64::to_string)
                    .collect::<Vec<_>>()
                    .join(",")
            ),
        });
    }
    let schema = unique[0];
    if manifest.schema_version != schema {
        return Err(StoreError::LayoutInvalid {
            reason: format!(
                "shards.json schema_version={} 与 9 库实际 v{schema} 不一致",
                manifest.schema_version
            ),
        });
    }
    if manifest
        .shards
        .iter()
        .any(|entry| entry.schema_version != schema)
    {
        return Err(StoreError::LayoutInvalid {
            reason: "shards.json 条目 schema_version 与 9 库实际不一致".to_owned(),
        });
    }
    layout::assert_invariants_at(path)?;
    Ok(VerifiedGeneration {
        schema_version: schema,
        shards_sha256: layout::sha256_hex(&manifest_bytes),
        app_version: manifest.app_version,
    })
}

/// 当前 generation 的 9 库实际 schema（缺失 CURRENT → `None`；不一致 fail-closed）。
pub(crate) fn current_schema_version(data_dir: &Path) -> Result<Option<i64>, StoreError> {
    if layout::read_current(data_dir).is_none() {
        return Ok(None);
    }
    let layout = layout::read_existing(data_dir)?;
    let mut versions = Vec::new();
    for path in layout.all_db_paths() {
        let applied = read_schema_snapshot(&path)?;
        versions.push(applied.last().map_or(0, |record| record.version));
    }
    versions.sort_unstable();
    versions.dedup();
    if versions.len() != 1 {
        return Err(StoreError::SchemaMixed {
            reason: format!(
                "当前 9 库 schema 不一致：{}",
                versions
                    .iter()
                    .map(i64::to_string)
                    .collect::<Vec<_>>()
                    .join(",")
            ),
        });
    }
    Ok(versions.first().copied())
}

/// 任意 generation 目录的 9 库路径（主库 + 8 分片）。
pub(crate) fn generation_db_paths(generation_dir: &Path) -> Vec<PathBuf> {
    let mut paths = vec![generation_dir.join(layout::MAIN_DB_NAME)];
    for index in 0..layout::SHARD_COUNT {
        let id = u8::try_from(index).unwrap_or(0);
        paths.push(generation_dir.join(layout::shard_file_name(id)));
    }
    paths
}

/// 对任意 generation 目录做热 WAL 恢复（rollback/marker 目标）。
pub(crate) fn recover_hot_wal_generation(generation_dir: &Path) -> Result<(), StoreError> {
    recover_hot_wal(&generation_db_paths(generation_dir))
}

/// 迁移/校验一个已存在的 staging generation（restore v2 / 旧备份恢复复用）。
///
/// 9 库 `open_deferred_check` → `quick_check` → checkpoint → 重写 `shards.json` →
/// `verify_generation_dir(RequireProgram)`。返回最新清单哈希。
pub(crate) fn migrate_staged_generation(
    staging: &Path,
    app_version: &str,
    program: i64,
    floor: i64,
    now_ms: i64,
) -> Result<VerifiedGeneration, StoreError> {
    if !staging.is_dir() {
        return Err(StoreError::LayoutInvalid {
            reason: format!("staging generation 不存在：{}", staging.display()),
        });
    }
    for database in staged_db_paths(staging)? {
        let store = Store::open_deferred_check(&database)?;
        let report = store.quick_check();
        if !report.ok {
            return Err(StoreError::UpgradeFailed {
                phase: "migrating".to_owned(),
                reason: format!(
                    "{} quick_check 失败：{}",
                    database.display(),
                    report.summary()
                ),
            });
        }
        store
            .connection()
            .execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")?;
        drop(store);
    }
    rewrite_shards_manifest(staging, app_version, program, now_ms)?;
    verify_generation_dir(staging, SchemaPolicy::RequireProgram, program, floor)
}

fn verify_db(
    path: &Path,
    policy: SchemaPolicy,
    program: i64,
    floor: i64,
) -> Result<i64, StoreError> {
    let applied = read_schema_snapshot(path)?;
    let schema = applied.last().map_or(0, |record| record.version);
    match policy {
        SchemaPolicy::Any => {}
        SchemaPolicy::AllowSupported if schema < floor || schema > program => {
            return Err(StoreError::LayoutInvalid {
                reason: format!(
                    "{} schema v{schema} 不在允许范围 v{floor}..=v{program}",
                    path.display()
                ),
            });
        }
        SchemaPolicy::RequireProgram if schema != program => {
            return Err(StoreError::LayoutInvalid {
                reason: format!(
                    "{} schema v{schema} 必须等于程序 v{program}",
                    path.display()
                ),
            });
        }
        _ => {}
    }
    let connection = Store::open_read_only(path)?;
    let report = crate::store::quick_check(&connection);
    if !report.ok {
        return Err(StoreError::LayoutInvalid {
            reason: format!("{} quick_check 失败：{}", path.display(), report.summary()),
        });
    }
    let mut statement = connection.prepare("PRAGMA foreign_key_check")?;
    let mut rows = statement.query([])?;
    if let Some(row) = rows.next()? {
        let table: String = row.get(0).unwrap_or_else(|_| "<unknown>".to_owned());
        return Err(StoreError::LayoutInvalid {
            reason: format!("{} foreign_key_check 失败（表 {table}）", path.display()),
        });
    }
    Ok(schema)
}

/// 读取单库已应用迁移（只读；连续 1..max + 内嵌 checksum）。
fn read_schema_snapshot(path: &Path) -> Result<Vec<AppliedMigration>, StoreError> {
    let connection = Store::open_read_only(path)?;
    let applied = migration::applied_migrations(&connection)?;
    let program = program_schema();
    let mut expected = 1_i64;
    for record in &applied {
        if record.version != expected {
            return Err(StoreError::SchemaMixed {
                reason: format!(
                    "{} 迁移链不连续：期望 v{expected}，实际 v{}",
                    path.display(),
                    record.version
                ),
            });
        }
        expected = expected.saturating_add(1);
        if record.version <= program {
            let Some(file) = EMBEDDED_MIGRATIONS
                .iter()
                .find(|file| file.version == record.version)
            else {
                return Err(StoreError::SchemaMixed {
                    reason: format!(
                        "{} 记录的 v{} 不在内嵌迁移清单内",
                        path.display(),
                        record.version
                    ),
                });
            };
            let recomputed = migration::checksum(file.bytes);
            if recomputed != record.checksum {
                return Err(StoreError::MigrationChecksumMismatch {
                    version: record.version,
                    name: file.name,
                    recorded: record.checksum.clone(),
                    recomputed,
                });
            }
        }
    }
    Ok(applied)
}

/// 热 WAL 恢复（ADR-042 §4.1 第 4 步；detect 前）。
///
/// 对存在非空 `-wal` 的库用临时读写连接 `wal_checkpoint(TRUNCATE)` 后关闭；
/// 不改变业务数据。失败 fail-closed（`HotWalRecoveryFailed`）。
pub fn recover_hot_wal(paths: &[PathBuf]) -> Result<(), StoreError> {
    for path in paths {
        let wal = layout::sqlite_sidecar(path, "-wal");
        let size = fs::metadata(&wal)
            .map(|metadata| metadata.len())
            .unwrap_or(0);
        if size == 0 {
            continue;
        }
        let connection = Connection::open_with_flags(
            path,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .map_err(|error| StoreError::HotWalRecoveryFailed {
            path: path.clone(),
            reason: format!("打开读写连接失败：{error}"),
        })?;
        connection
            .execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")
            .map_err(|error| StoreError::HotWalRecoveryFailed {
                path: path.clone(),
                reason: format!("wal_checkpoint(TRUNCATE) 失败：{error}"),
            })?;
        drop(connection);
    }
    Ok(())
}

/// upgrade journal（ADR-042 §4.6；独立结构，不复用 `GenerationJournal`）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct UpgradeJournal {
    pub v: u32,
    pub kind: String,
    pub new_generation: String,
    pub old_generation: Option<String>,
    pub shards_sha256: String,
    pub phase: String,
    pub attempt: u32,
    #[serde(default)]
    pub abandoned: bool,
    #[serde(default)]
    pub abandoned_at: Option<i64>,
    pub from_schema: i64,
    pub to_schema: i64,
    pub requested_at: i64,
    pub updated_at: i64,
}

impl UpgradeJournal {
    fn new(
        old_generation: String,
        new_generation: String,
        from_schema: i64,
        to_schema: i64,
        attempt: u32,
        now_ms: i64,
    ) -> Self {
        Self {
            v: UPGRADE_JOURNAL_VERSION,
            kind: "upgrade".to_owned(),
            new_generation,
            old_generation: Some(old_generation),
            shards_sha256: String::new(),
            phase: "preparing".to_owned(),
            attempt,
            abandoned: false,
            abandoned_at: None,
            from_schema,
            to_schema,
            requested_at: now_ms,
            updated_at: now_ms,
        }
    }
}

/// 写入 upgrade journal（原子）。
pub fn write_upgrade_journal(data_dir: &Path, journal: &UpgradeJournal) -> Result<(), StoreError> {
    let bytes = serde_json::to_vec_pretty(journal).map_err(|error| StoreError::Internal {
        reason: format!("upgrade journal 序列化失败：{error}"),
    })?;
    layout::write_file_atomic(&data_dir.join(UPGRADE_JOURNAL_FILE), &bytes)
}

/// 读取 upgrade journal（缺失 → `None`；损坏 → fail-closed）。
pub fn read_upgrade_journal(data_dir: &Path) -> Result<Option<UpgradeJournal>, StoreError> {
    let path = data_dir.join(UPGRADE_JOURNAL_FILE);
    let bytes = match fs::read(&path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(StoreError::Io(error)),
    };
    let journal: UpgradeJournal =
        serde_json::from_slice(&bytes).map_err(|error| StoreError::GenerationJournalInvalid {
            path: path.clone(),
            reason: format!("upgrade journal 不是合法 JSON：{error}"),
        })?;
    if journal.v != UPGRADE_JOURNAL_VERSION || journal.kind != "upgrade" {
        return Err(StoreError::GenerationJournalInvalid {
            path,
            reason: format!(
                "upgrade journal v={} kind={} 不受支持",
                journal.v, journal.kind
            ),
        });
    }
    if !is_valid_phase(&journal.phase) {
        return Err(StoreError::GenerationJournalInvalid {
            path,
            reason: format!("upgrade journal phase={} 不受支持", journal.phase),
        });
    }
    if journal.attempt > MAX_UPGRADE_ATTEMPTS {
        return Err(StoreError::GenerationJournalInvalid {
            path,
            reason: format!(
                "upgrade journal attempt={} 超过上限 {MAX_UPGRADE_ATTEMPTS}",
                journal.attempt
            ),
        });
    }
    Ok(Some(journal))
}

/// 删除 upgrade journal。
pub fn remove_upgrade_journal(data_dir: &Path) -> Result<(), StoreError> {
    match fs::remove_file(data_dir.join(UPGRADE_JOURNAL_FILE)) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(StoreError::Io(error)),
    }
}

/// 单次失败尝试（供下次可服务启动补写 `system.upgrade` failed；ADR-042 §5.3/§8.17）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UpgradeFailureRecord {
    pub attempt: u32,
    pub phase: String,
    pub reason: String,
    pub at: i64,
}

/// upgrade status（ADR-042 §4.7；daemon 唯一写者，Electron 只读）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UpgradeStatus {
    pub v: u32,
    pub operation: String,
    pub from_schema: i64,
    pub to_schema: i64,
    pub phase: String,
    pub db_index: u32,
    pub total_dbs: u32,
    pub attempts: u32,
    pub last_error: Option<String>,
    pub started_at: i64,
    pub updated_at: i64,
    pub old_generation: Option<String>,
    pub new_generation: Option<String>,
    /// 失败尝试历史（至少字段之外的诊断扩展；不含密钥/绝对路径）。
    #[serde(default)]
    pub failures: Vec<UpgradeFailureRecord>,
}

impl UpgradeStatus {
    fn new(
        from_schema: i64,
        to_schema: i64,
        attempt: u32,
        old_generation: String,
        new_generation: String,
        now_ms: i64,
    ) -> Self {
        Self {
            v: UPGRADE_STATUS_VERSION,
            operation: "upgrade".to_owned(),
            from_schema,
            to_schema,
            phase: "detected".to_owned(),
            db_index: 0,
            total_dbs: u32::try_from(1 + layout::SHARD_COUNT).unwrap_or(9),
            attempts: attempt,
            last_error: None,
            started_at: now_ms,
            updated_at: now_ms,
            old_generation: Some(old_generation),
            new_generation: Some(new_generation),
            failures: Vec::new(),
        }
    }

    fn touch(&mut self, phase: &str, db_index: u32, now_ms: i64) {
        self.phase = phase.to_owned();
        self.db_index = db_index;
        self.updated_at = now_ms;
    }
}

/// 原子写 upgrade status。
pub fn write_upgrade_status(data_dir: &Path, status: &UpgradeStatus) -> Result<(), StoreError> {
    let bytes = serde_json::to_vec_pretty(status).map_err(|error| StoreError::Internal {
        reason: format!("upgrade status 序列化失败：{error}"),
    })?;
    layout::write_file_atomic(&data_dir.join(UPGRADE_STATUS_FILE), &bytes)
}

/// 读取 upgrade status（缺失/损坏 → `None`；Electron 口径）。
pub fn read_upgrade_status(data_dir: &Path) -> Option<UpgradeStatus> {
    let bytes = fs::read(data_dir.join(UPGRADE_STATUS_FILE)).ok()?;
    serde_json::from_slice(&bytes).ok()
}

/// 删除 upgrade status（审计写成功后清理）。
pub fn remove_upgrade_status(data_dir: &Path) -> Result<(), StoreError> {
    match fs::remove_file(data_dir.join(UPGRADE_STATUS_FILE)) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(StoreError::Io(error)),
    }
}

/// 失败原因脱敏：绝对数据目录替换为 `<data_dir>`。
pub fn sanitize_status_error(data_dir: &Path, text: &str) -> String {
    let data_dir_text = data_dir.to_string_lossy();
    let needle: &str = data_dir_text.as_ref();
    text.replace(needle, "<data_dir>")
        .chars()
        .take(1024)
        .collect()
}

/// 空间公式（ADR-042 §5.2）：`target(live db+wal) + temp + growth`，
/// `temp = growth = max(64MiB, 10% target)`。
pub fn upgrade_space_required(target_live_bytes: u64) -> u64 {
    let margin = upgrade_space_margin(target_live_bytes);
    target_live_bytes
        .saturating_add(margin)
        .saturating_add(margin)
}

/// 单个空间余量（`max(64MiB, 10%)`）。
pub fn upgrade_space_margin(target_live_bytes: u64) -> u64 {
    let ten_percent = target_live_bytes.div_ceil(10);
    ten_percent.max(UPGRADE_SPACE_MIN_MARGIN_BYTES).max(MIB)
}

/// boot 分类（仅文件级；不打开 DB、不写文件）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BootLayoutClass {
    FreshInstall,
    UnsupportedFlat { path: PathBuf },
    Incomplete { generations: Vec<PathBuf> },
    Existing,
}

/// 文件级分类（ADR-042 §4.1 第 2 步）。
pub fn classify_boot_layout(data_dir: &Path) -> BootLayoutClass {
    let current = data_dir.join(layout::CURRENT_FILE_NAME);
    let flat = data_dir.join(layout::MAIN_DB_NAME);
    let generations = list_generation_dirs(&data_dir.join(layout::GENERATIONS_DIR_NAME));
    let has_journal = has_any_journal(data_dir);
    if current.exists() {
        return BootLayoutClass::Existing;
    }
    if flat.is_file() {
        return BootLayoutClass::UnsupportedFlat { path: flat };
    }
    if has_journal {
        // 有 journal：交给既有 open_or_initialize/recovery 处理（M13-02 完整状态机）。
        return BootLayoutClass::Existing;
    }
    if !generations.is_empty() || has_runtime_artifacts(data_dir) {
        return BootLayoutClass::Incomplete { generations };
    }
    BootLayoutClass::FreshInstall
}

/// boot 阶段升级结果（daemon 映射首帧/退出码）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BootUpgradeOutcome {
    FreshInstall,
    Ready { schema: i64 },
    Upgraded(UpgradeReport),
}

/// 成功升级报告（诊断/审计）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UpgradeReport {
    pub from_schema: i64,
    pub to_schema: i64,
    pub old_generation: String,
    pub new_generation: String,
    pub attempt: u32,
    pub copied_bytes: u64,
    pub duration_ms: u64,
}

/// daemon 预 initialize 升级入口（ADR-042 §4.1 第 2–11 步，M13-01 范围）。
///
/// 调用方已取 OS 独占锁并完成 A4 判定；`available_bytes` 由壳层磁盘探针注入。
pub fn boot_prepare(
    data_dir: &Path,
    app_version: &str,
    now_ms: i64,
    retry_upgrade: bool,
    available_bytes: u64,
) -> Result<BootUpgradeOutcome, StoreError> {
    let program = program_schema();
    let floor = MIN_SUPPORTED_SCHEMA;
    // rollback marker gate 在 restore/detect/S 之前（ADR-042 §4.1 第 3–5 步）。
    if data_dir.join(layout::ROLLBACK_MARKER_NAME).exists() {
        let marker = crate::rollback::apply_pending_rollback_marker(data_dir, program, floor)
            .map_err(|error| StoreError::UpgradeFailed {
                phase: "rollback".to_owned(),
                reason: error.to_string(),
            })?
            .ok_or_else(|| StoreError::UpgradeFailed {
                phase: "rollback".to_owned(),
                reason: "rollback marker 存在但无法读取".to_owned(),
            })?;
        return Err(StoreError::RollbackActive {
            phase: marker.phase.clone(),
            generation: marker.to_generation.clone(),
            message: format!(
                "rollback marker 存在（phase={}）；请安装旧版本或使用 --release-rollback",
                marker.phase
            ),
        });
    }
    match classify_boot_layout(data_dir) {
        BootLayoutClass::FreshInstall => return Ok(BootUpgradeOutcome::FreshInstall),
        BootLayoutClass::UnsupportedFlat { path } => {
            return Err(StoreError::UnsupportedFlatLayout { path });
        }
        BootLayoutClass::Incomplete { generations } => {
            return Err(StoreError::IncompleteGeneration { generations });
        }
        BootLayoutClass::Existing => {}
    }
    reject_multiple_journals(data_dir)?;
    if retry_upgrade {
        reset_retry(data_dir, now_ms).map_err(|error| StoreError::UpgradeFailed {
            phase: "retry".to_owned(),
            reason: error.to_string(),
        })?;
    }
    // 升级 journal 恢复早于 restore/import/检测（ADR-042 §4.1 第 7 步）。
    let recovery = recover_upgrade_journal(data_dir, program, floor, now_ms).map_err(|error| {
        StoreError::UpgradeFailed {
            phase: "recovering".to_owned(),
            reason: error.to_string(),
        }
    })?;
    if let Some(outcome) = &recovery {
        tracing::warn!(?outcome, "启动序列已处理 upgrade journal");
    }
    // 待处理 restore（v2 优先；v1 legacy）早于 detect/S（ADR-042 §4.1 第 8 步）。
    match crate::restore_v2::apply_pending_restore(data_dir, app_version, program, floor, now_ms)
        .map_err(|error| StoreError::UpgradeFailed {
            phase: "restore".to_owned(),
            reason: error.to_string(),
        })? {
        Some(crate::restore_v2::RestoreApplyOutcome::Applied {
            generation,
            schema_version,
        }) => {
            tracing::info!(
                generation = %generation,
                schema_version,
                "启动序列已应用 pending restore"
            );
        }
        Some(crate::restore_v2::RestoreApplyOutcome::Failed {
            reason,
            quarantined,
        }) => {
            tracing::error!(
                reason = %reason,
                quarantined,
                "restore 未应用（journal/staging 按策略隔离或保留）"
            );
        }
        None => {}
    }
    // CURRENT 必须真实存在；FreshInstall 已在上面返回，其余半成品 fail-closed。
    if layout::read_current(data_dir).is_none() {
        return Err(StoreError::IncompleteGeneration {
            generations: list_generation_dirs(&data_dir.join(layout::GENERATIONS_DIR_NAME)),
        });
    }
    let layout = layout::read_existing(data_dir)?;
    // 清理 CURRENT.tmp-* 与无引用 staging（upgrade/restore v2/import journal 引用跳过）。
    layout::cleanup_unreferenced_staging(data_dir)?;
    recover_hot_wal(&layout.all_db_paths())?;
    let detection = detect_upgrade_state_with(data_dir, program, floor)?;
    let outcome = match detection.state {
        UpgradeState::FreshInstall => Ok(BootUpgradeOutcome::FreshInstall),
        UpgradeState::Ready { schema } => {
            // Ready 时忽略/清理旧 upgrade journal（ADR-042 §4.1 第 10 步）。
            if read_upgrade_journal(data_dir)?.is_some() {
                remove_upgrade_journal(data_dir)?;
            }
            Ok(BootUpgradeOutcome::Ready { schema })
        }
        UpgradeState::SchemaNewer { schema, program } => Err(StoreError::SchemaNewerThanProgram {
            database: schema,
            program,
        }),
        UpgradeState::SchemaOlder {
            schema,
            below_floor: true,
            ..
        } => Err(StoreError::SchemaTooOld {
            database: schema,
            floor,
        }),
        UpgradeState::SchemaOlder {
            schema,
            below_floor: false,
            ..
        } => {
            apply_attempt_gate(data_dir, program, floor, now_ms)?;
            let report = run_upgrade(
                data_dir,
                &layout,
                app_version,
                schema,
                now_ms,
                available_bytes,
            )?;
            Ok(BootUpgradeOutcome::Upgraded(report))
        }
        UpgradeState::Mixed { reason } => Err(StoreError::SchemaMixed { reason }),
        UpgradeState::UnsupportedFlat { path } => Err(StoreError::UnsupportedFlatLayout { path }),
        UpgradeState::Incomplete { generations } => {
            Err(StoreError::IncompleteGeneration { generations })
        }
    }?;
    // 待处理 import 在 S 之后、服务启动/严格 preflight 之前（ADR-042 §4.1 第 13 步）。
    crate::import::boot_apply_pending_import(data_dir, now_ms, |_| Ok(available_bytes)).map_err(
        |error| StoreError::UpgradeFailed {
            phase: "import".to_owned(),
            reason: error.message,
        },
    )?;
    Ok(outcome)
}

/// attempt gate（ADR-042 §4.1 第 10 步/§5.3）：仅 `SchemaOlder` + journal failed +
/// attempt>=3 且未 abandoned（或已 abandoned）时退出。
fn apply_attempt_gate(
    data_dir: &Path,
    _program: i64,
    _floor: i64,
    now_ms: i64,
) -> Result<(), StoreError> {
    let Some(mut journal) = read_upgrade_journal(data_dir)? else {
        return Ok(());
    };
    if journal.attempt < MAX_UPGRADE_ATTEMPTS {
        return Ok(());
    }
    if journal.phase != "failed" {
        return Ok(());
    }
    if !journal.abandoned {
        journal.abandoned = true;
        journal.abandoned_at = Some(now_ms);
        journal.updated_at = now_ms;
        write_upgrade_journal(data_dir, &journal)?;
    }
    let mut status = read_upgrade_status(data_dir).unwrap_or_else(|| {
        UpgradeStatus::new(
            journal.from_schema,
            journal.to_schema,
            journal.attempt,
            journal.old_generation.clone().unwrap_or_default(),
            journal.new_generation.clone(),
            journal.requested_at,
        )
    });
    status.touch("failed", 0, now_ms);
    status.attempts = journal.attempt;
    status.last_error = Some("升级连续失败达到上限（attempt>=3）".to_owned());
    write_upgrade_status(data_dir, &status)?;
    Err(StoreError::UpgradeAttemptsExhausted {
        attempt: journal.attempt,
    })
}

/// `--retry-upgrade`：在 journal 恢复前重置 attempt/failed/abandoned；不删除
/// `switching` journal。
pub fn reset_retry(data_dir: &Path, now_ms: i64) -> Result<(), StoreError> {
    if let Some(mut journal) = read_upgrade_journal(data_dir)? {
        if journal.phase == "done" {
            remove_upgrade_journal(data_dir)?;
        } else {
            journal.attempt = 0;
            journal.abandoned = false;
            journal.abandoned_at = None;
            journal.updated_at = now_ms;
            write_upgrade_journal(data_dir, &journal)?;
        }
    }
    if let Some(mut status) = read_upgrade_status(data_dir) {
        if status.phase == "done" {
            remove_upgrade_status(data_dir)?;
        } else {
            // 保留 failures 供下次可服务启动补写 failed 审计；只重置 attempt/error。
            status.attempts = 0;
            status.last_error = None;
            status.updated_at = now_ms;
            write_upgrade_status(data_dir, &status)?;
        }
    }
    Ok(())
}

/// upgrade journal 恢复结果（ADR-042 §4.6）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum UpgradeRecovery {
    Committed {
        generation: String,
        attempt: u32,
    },
    Failed {
        phase: String,
        attempt: u32,
        reason: String,
    },
}

/// 启动恢复 upgrade journal（必须早于清理/restore/检测/S）。
pub fn recover_upgrade_journal(
    data_dir: &Path,
    program: i64,
    floor: i64,
    now_ms: i64,
) -> Result<Option<UpgradeRecovery>, StoreError> {
    let Some(mut journal) = read_upgrade_journal(data_dir)? else {
        return Ok(None);
    };
    let current = layout::read_current(data_dir);
    let staged = layout::staging_generation_dir(data_dir, "upgrade", &journal.new_generation);
    let final_new = data_dir
        .join(layout::GENERATIONS_DIR_NAME)
        .join(&journal.new_generation);
    let old_path = journal
        .old_generation
        .as_deref()
        .map(|generation| data_dir.join(layout::GENERATIONS_DIR_NAME).join(generation));

    match journal.phase.as_str() {
        "preparing" | "copying" | "migrating" | "verifying" => {
            if final_new.is_dir() {
                return Err(StoreError::LayoutInvalid {
                    reason: format!(
                        "upgrade journal phase={} 但已存在最终 generation {}；拒绝猜测",
                        journal.phase,
                        final_new.display()
                    ),
                });
            }
            layout::remove_dir_if_exists(&staged);
            let phase = journal.phase.clone();
            mark_journal_failed(
                data_dir,
                &mut journal,
                &phase,
                "升级在构建/迁移阶段中断，staging 已丢弃",
                now_ms,
            )?;
            Ok(Some(UpgradeRecovery::Failed {
                phase: journal.phase,
                attempt: journal.attempt,
                reason: "staging_discarded".to_owned(),
            }))
        }
        "staged" => {
            if !staged.is_dir() {
                mark_journal_failed(
                    data_dir,
                    &mut journal,
                    "staged",
                    "staged 阶段缺少 staging generation",
                    now_ms,
                )?;
                return Ok(Some(UpgradeRecovery::Failed {
                    phase: "staged".to_owned(),
                    attempt: journal.attempt,
                    reason: "staging_missing".to_owned(),
                }));
            }
            match verify_generation_dir(&staged, SchemaPolicy::RequireProgram, program, floor) {
                Ok(verified) => {
                    ensure_journal_hash(&journal, &verified)?;
                    journal.shards_sha256 = verified.shards_sha256.clone();
                    journal.phase = "switching".to_owned();
                    journal.updated_at = now_ms;
                    write_upgrade_journal(data_dir, &journal)?;
                    commit_and_finish(data_dir, &journal, now_ms, verified.shards_sha256)?;
                    Ok(Some(UpgradeRecovery::Committed {
                        generation: journal.new_generation,
                        attempt: journal.attempt,
                    }))
                }
                Err(error) => {
                    layout::remove_dir_if_exists(&staged);
                    mark_journal_failed(
                        data_dir,
                        &mut journal,
                        "staged",
                        &error.to_string(),
                        now_ms,
                    )?;
                    Ok(Some(UpgradeRecovery::Failed {
                        phase: "staged".to_owned(),
                        attempt: journal.attempt,
                        reason: "verify_failed".to_owned(),
                    }))
                }
            }
        }
        "switching" => {
            let current_is_new = current
                .as_ref()
                .is_some_and(|pointer| pointer.generation == journal.new_generation);
            if current_is_new {
                // CURRENT 已指向新：按 switched 处理，完成旧 generation 改名/清理。
                let verified = verify_generation_dir(
                    &final_new,
                    SchemaPolicy::RequireProgram,
                    program,
                    floor,
                )?;
                if let (Some(old), Some(old_generation)) =
                    (old_path.as_deref(), journal.old_generation.as_deref())
                {
                    let temp = temporary_journal(&journal, verified.shards_sha256);
                    layout::finalize_old_generation(data_dir, "upgrade", Some(old), &temp)?;
                    let _ = old_generation;
                }
                finish_done(data_dir, &mut journal, now_ms)?;
                return Ok(Some(UpgradeRecovery::Committed {
                    generation: journal.new_generation,
                    attempt: journal.attempt,
                }));
            }
            if staged.is_dir() && !final_new.exists() {
                match verify_generation_dir(&staged, SchemaPolicy::RequireProgram, program, floor) {
                    Ok(verified) => {
                        ensure_journal_hash(&journal, &verified)?;
                        journal.shards_sha256 = verified.shards_sha256.clone();
                        journal.updated_at = now_ms;
                        write_upgrade_journal(data_dir, &journal)?;
                        commit_and_finish(data_dir, &journal, now_ms, verified.shards_sha256)?;
                        Ok(Some(UpgradeRecovery::Committed {
                            generation: journal.new_generation,
                            attempt: journal.attempt,
                        }))
                    }
                    Err(error) => {
                        layout::remove_dir_if_exists(&staged);
                        mark_journal_failed(
                            data_dir,
                            &mut journal,
                            "switching",
                            &error.to_string(),
                            now_ms,
                        )?;
                        Ok(Some(UpgradeRecovery::Failed {
                            phase: "switching".to_owned(),
                            attempt: journal.attempt,
                            reason: "verify_failed".to_owned(),
                        }))
                    }
                }
            } else if final_new.is_dir() && !staged.is_dir() {
                match verify_generation_dir(
                    &final_new,
                    SchemaPolicy::RequireProgram,
                    program,
                    floor,
                ) {
                    Ok(verified) => {
                        ensure_journal_hash(&journal, &verified)?;
                        journal.shards_sha256 = verified.shards_sha256.clone();
                        journal.updated_at = now_ms;
                        write_upgrade_journal(data_dir, &journal)?;
                        commit_and_finish(data_dir, &journal, now_ms, verified.shards_sha256)?;
                        Ok(Some(UpgradeRecovery::Committed {
                            generation: journal.new_generation,
                            attempt: journal.attempt,
                        }))
                    }
                    Err(error) => {
                        layout::mark_failed(&final_new);
                        mark_journal_failed(
                            data_dir,
                            &mut journal,
                            "switching",
                            &error.to_string(),
                            now_ms,
                        )?;
                        Ok(Some(UpgradeRecovery::Failed {
                            phase: "switching".to_owned(),
                            attempt: journal.attempt,
                            reason: "verify_failed".to_owned(),
                        }))
                    }
                }
            } else if staged.is_dir() && final_new.is_dir() {
                Err(StoreError::LayoutInvalid {
                    reason: "switching 阶段同时存在 staging 与最终 generation；拒绝猜测".to_owned(),
                })
            } else {
                mark_journal_failed(
                    data_dir,
                    &mut journal,
                    "switching",
                    "switching 阶段既无 staging 也无最终 generation",
                    now_ms,
                )?;
                Ok(Some(UpgradeRecovery::Failed {
                    phase: "switching".to_owned(),
                    attempt: journal.attempt,
                    reason: "generation_missing".to_owned(),
                }))
            }
        }
        "switched" | "done" => {
            let current_is_new = current
                .as_ref()
                .is_some_and(|pointer| pointer.generation == journal.new_generation);
            if current_is_new {
                let verified = verify_generation_dir(
                    &final_new,
                    SchemaPolicy::RequireProgram,
                    program,
                    floor,
                )?;
                ensure_journal_hash(&journal, &verified)?;
                if let Some(old) = old_path.as_deref() {
                    let temp = temporary_journal(&journal, verified.shards_sha256);
                    layout::finalize_old_generation(data_dir, "upgrade", Some(old), &temp)?;
                }
                finish_done(data_dir, &mut journal, now_ms)?;
                Ok(Some(UpgradeRecovery::Committed {
                    generation: journal.new_generation,
                    attempt: journal.attempt,
                }))
            } else {
                // `done + CURRENT 旧`：删除未引用新 generation，保留旧；按失败保留 attempt。
                if final_new.is_dir() {
                    layout::mark_failed(&final_new);
                }
                layout::remove_dir_if_exists(&staged);
                let phase = journal.phase.clone();
                mark_journal_failed(
                    data_dir,
                    &mut journal,
                    &phase,
                    "journal 已完成但 CURRENT 未指向新 generation",
                    now_ms,
                )?;
                Ok(Some(UpgradeRecovery::Failed {
                    phase: journal.phase,
                    attempt: journal.attempt,
                    reason: "current_not_switched".to_owned(),
                }))
            }
        }
        "failed" => {
            // 只清理失败 staging；不得清理任何 Incomplete/未引用 generation（ADR-042 §4.6）。
            layout::remove_dir_if_exists(&staged);
            write_status_failed(data_dir, &journal, "failed", "升级失败状态待重试", now_ms)?;
            Ok(Some(UpgradeRecovery::Failed {
                phase: "failed".to_owned(),
                attempt: journal.attempt,
                reason: "failed".to_owned(),
            }))
        }
        other => Err(StoreError::GenerationJournalInvalid {
            path: data_dir.join(UPGRADE_JOURNAL_FILE),
            reason: format!("upgrade journal phase={other} 不受支持"),
        }),
    }
}

/// 执行 S（detect 已确认 `SchemaOlder and >=floor`）。
pub fn run_upgrade(
    data_dir: &Path,
    layout: &StorageLayout,
    app_version: &str,
    from_schema: i64,
    now_ms: i64,
    available_bytes: u64,
) -> Result<UpgradeReport, StoreError> {
    let program = program_schema();
    let floor = MIN_SUPPORTED_SCHEMA;
    let old_generation = layout.generation().to_owned();
    let previous_attempt = read_upgrade_journal(data_dir)?
        .map(|journal| journal.attempt)
        .unwrap_or(0);
    let attempt = previous_attempt.saturating_add(1);
    if attempt > MAX_UPGRADE_ATTEMPTS {
        return Err(StoreError::UpgradeAttemptsExhausted { attempt });
    }
    let new_generation = crate::generation_backup::new_generation_id();
    let mut journal = UpgradeJournal::new(
        old_generation.clone(),
        new_generation.clone(),
        from_schema,
        program,
        attempt,
        now_ms,
    );
    let mut status = UpgradeStatus::new(
        from_schema,
        program,
        attempt,
        old_generation.clone(),
        new_generation.clone(),
        now_ms,
    );
    if let Some(previous) = read_upgrade_status(data_dir) {
        status.failures = previous.failures;
    }
    write_upgrade_journal(data_dir, &journal).map_err(|error| StoreError::UpgradeFailed {
        phase: "preparing".to_owned(),
        reason: error.to_string(),
    })?;
    write_upgrade_status(data_dir, &status).map_err(|error| StoreError::UpgradeFailed {
        phase: "preparing".to_owned(),
        reason: error.to_string(),
    })?;
    let started = std::time::Instant::now();
    let live_bytes = layout::generation_live_bytes(layout);
    let required = upgrade_space_required(live_bytes);
    if available_bytes < required {
        let error = StoreError::UpgradeSpaceInsufficient {
            required,
            available: available_bytes,
        };
        fail_before_switch(
            data_dir,
            &mut journal,
            &mut status,
            "copying",
            &error,
            now_ms,
        )?;
        return Err(error);
    }
    let staging = layout::staging_generation_dir(data_dir, "upgrade", &new_generation);
    let heartbeat_status = Arc::new(Mutex::new(status.clone()));
    let (heartbeat_stop, heartbeat_handle) =
        spawn_status_heartbeat(data_dir.to_path_buf(), Arc::clone(&heartbeat_status));

    let result = (|| -> Result<(u64, String), StoreError> {
        // copying：VACUUM INTO 快照（主库 + 8 分片）并复制 shards.json。
        journal.phase = "copying".to_owned();
        journal.updated_at = current_time_ms();
        write_upgrade_journal(data_dir, &journal)?;
        fs::create_dir_all(staging.join(layout::EVENTS_DIR_NAME))?;
        let mut copied = 0_u64;
        let mut db_index = 0_u32;
        let total = u32::try_from(1 + layout::SHARD_COUNT).unwrap_or(9);
        status.touch("copying", db_index, now_ms);
        write_upgrade_status(data_dir, &status)?;
        sync_status_heartbeat(&heartbeat_status, &status);
        for source in layout.all_db_paths() {
            let margin = upgrade_space_margin(live_bytes);
            let remaining = available_bytes.saturating_sub(copied);
            if remaining < margin.saturating_mul(2) {
                return Err(StoreError::UpgradeSpaceInsufficient {
                    required: margin.saturating_mul(2),
                    available: remaining,
                });
            }
            let relative =
                source
                    .strip_prefix(layout.generation_dir())
                    .map_err(|_| StoreError::Internal {
                        reason: format!("源库不在当前 generation 内：{}", source.display()),
                    })?;
            let target = staging.join(relative);
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent)?;
            }
            vacuum_into(&source, &target)?;
            copied = copied.saturating_add(layout::file_size(&target));
            db_index = db_index.saturating_add(1);
            status.touch("copying", db_index, current_time_ms());
            write_upgrade_status(data_dir, &status)?;
            sync_status_heartbeat(&heartbeat_status, &status);
        }
        // 旧 shards.json 先复制到 staging，迁移后重写。
        fs::copy(
            layout.shards_json(),
            staging
                .join(layout::EVENTS_DIR_NAME)
                .join(layout::SHARDS_MANIFEST_NAME),
        )?;
        let margin = upgrade_space_margin(live_bytes);
        let remaining = available_bytes.saturating_sub(copied);
        if remaining < margin.saturating_mul(2) {
            return Err(StoreError::UpgradeSpaceInsufficient {
                required: margin.saturating_mul(2),
                available: remaining,
            });
        }
        status.db_index = total;
        status.touch("copying", total, current_time_ms());
        write_upgrade_status(data_dir, &status)?;
        sync_status_heartbeat(&heartbeat_status, &status);

        // migrating：9 库 open_deferred_check + quick_check；SafeMode 不得当成功。
        journal.phase = "migrating".to_owned();
        journal.updated_at = current_time_ms();
        write_upgrade_journal(data_dir, &journal)?;
        let mut db_index = 0_u32;
        status.touch("migrating", db_index, current_time_ms());
        write_upgrade_status(data_dir, &status)?;
        sync_status_heartbeat(&heartbeat_status, &status);
        for database in staged_db_paths(&staging)? {
            let store = Store::open_deferred_check(&database)?;
            let report = store.quick_check();
            if !report.ok {
                return Err(StoreError::UpgradeFailed {
                    phase: "migrating".to_owned(),
                    reason: format!(
                        "{} quick_check 失败：{}",
                        database.display(),
                        report.summary()
                    ),
                });
            }
            store
                .connection()
                .execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")?;
            drop(store);
            db_index = db_index.saturating_add(1);
            status.touch("migrating", db_index, current_time_ms());
            write_upgrade_status(data_dir, &status)?;
            sync_status_heartbeat(&heartbeat_status, &status);
        }

        // verifying：重写 shards.json → verify_generation_dir。
        journal.phase = "verifying".to_owned();
        journal.updated_at = current_time_ms();
        write_upgrade_journal(data_dir, &journal)?;
        status.touch("verifying", 0, current_time_ms());
        write_upgrade_status(data_dir, &status)?;
        sync_status_heartbeat(&heartbeat_status, &status);
        rewrite_shards_manifest(&staging, app_version, program, now_ms)?;
        let verified =
            verify_generation_dir(&staging, SchemaPolicy::RequireProgram, program, floor)?;
        journal.shards_sha256 = verified.shards_sha256.clone();
        journal.phase = "staged".to_owned();
        journal.updated_at = current_time_ms();
        write_upgrade_journal(data_dir, &journal)?;
        status.touch("staged", 0, current_time_ms());
        write_upgrade_status(data_dir, &status)?;
        sync_status_heartbeat(&heartbeat_status, &status);
        Ok((copied, verified.shards_sha256))
    })();

    let _ = heartbeat_stop.send(());
    if let Some(handle) = heartbeat_handle {
        let _ = handle.join();
    }

    let (copied_bytes, shards_sha256) = match result {
        Ok(values) => values,
        Err(error) => {
            // switching 之前的失败：staging 丢弃，journal failed，旧 generation 不变。
            // switching 失败不在此路径（commit 由下方单独处理）。
            let phase = journal.phase.clone();
            fail_before_switch(data_dir, &mut journal, &mut status, &phase, &error, now_ms)?;
            return match error {
                // 空间不足保留专用错误（boot 映射 phase=copying/reason=insufficient_space）。
                StoreError::UpgradeSpaceInsufficient { .. } => Err(error),
                other => Err(StoreError::UpgradeFailed {
                    phase,
                    reason: other.to_string(),
                }),
            };
        }
    };

    // switching：先写 journal，再 rename/CURRENT；失败保留现场由下次启动恢复。
    journal.phase = "switching".to_owned();
    journal.updated_at = current_time_ms();
    write_upgrade_journal(data_dir, &journal)?;
    status.touch("switching", 0, current_time_ms());
    write_upgrade_status(data_dir, &status)?;
    match commit_and_finish(data_dir, &journal, now_ms, shards_sha256) {
        Ok(()) => {
            remove_upgrade_journal(data_dir)?;
            status.touch("done", 0, current_time_ms());
            status.last_error = None;
            write_upgrade_status(data_dir, &status)?;
            Ok(UpgradeReport {
                from_schema,
                to_schema: program,
                old_generation,
                new_generation,
                attempt,
                copied_bytes,
                duration_ms: u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
            })
        }
        Err(error) => {
            // 保留 journal=switching/staging/final；下次启动按 §4.6 恢复。
            status.touch("failed", 0, current_time_ms());
            status.last_error = Some(sanitize_status_error(data_dir, &error.to_string()));
            let _ = write_upgrade_status(data_dir, &status);
            Err(StoreError::UpgradeFailed {
                phase: "switching".to_owned(),
                reason: error.to_string(),
            })
        }
    }
}

fn ensure_journal_hash(
    journal: &UpgradeJournal,
    verified: &VerifiedGeneration,
) -> Result<(), StoreError> {
    if !journal.shards_sha256.is_empty() && journal.shards_sha256 != verified.shards_sha256 {
        return Err(StoreError::LayoutInvalid {
            reason: format!(
                "journal.shards_sha256={} 与 staging/final 实际 {} 不一致；拒绝提交",
                journal.shards_sha256, verified.shards_sha256
            ),
        });
    }
    Ok(())
}

fn commit_and_finish(
    data_dir: &Path,
    journal: &UpgradeJournal,
    now_ms: i64,
    shards_sha256: String,
) -> Result<(), StoreError> {
    let mut temp = temporary_journal(journal, shards_sha256);
    temp.old_generation = journal.old_generation.clone();
    temp.new_generation = journal.new_generation.clone();
    temp.requested_at = journal.requested_at;
    layout::commit_staged_generation(data_dir, "upgrade", &temp, now_ms)?;
    // 切换成功后 journal=switched；恢复路径会收尾 done。
    let mut switched = journal.clone();
    switched.phase = "switched".to_owned();
    switched.updated_at = now_ms;
    write_upgrade_journal(data_dir, &switched)?;
    finish_done(data_dir, &mut switched, now_ms)?;
    Ok(())
}

fn finish_done(
    data_dir: &Path,
    journal: &mut UpgradeJournal,
    now_ms: i64,
) -> Result<(), StoreError> {
    journal.phase = "done".to_owned();
    journal.updated_at = now_ms;
    write_upgrade_journal(data_dir, journal)?;
    let mut status = read_upgrade_status(data_dir).unwrap_or_else(|| {
        UpgradeStatus::new(
            journal.from_schema,
            journal.to_schema,
            journal.attempt,
            journal.old_generation.clone().unwrap_or_default(),
            journal.new_generation.clone(),
            journal.requested_at,
        )
    });
    status.touch("done", 0, now_ms);
    status.last_error = None;
    write_upgrade_status(data_dir, &status)?;
    remove_upgrade_journal(data_dir)
}

fn temporary_journal(journal: &UpgradeJournal, shards_sha256: String) -> GenerationJournal {
    GenerationJournal {
        v: layout::JOURNAL_VERSION,
        kind: "upgrade".to_owned(),
        old_generation: journal.old_generation.clone(),
        new_generation: journal.new_generation.clone(),
        shards_sha256,
        backup_manifest_sha256: None,
        phase: "switching".to_owned(),
        requested_at: journal.requested_at,
    }
}

fn fail_before_switch(
    data_dir: &Path,
    journal: &mut UpgradeJournal,
    status: &mut UpgradeStatus,
    phase: &str,
    error: &StoreError,
    now_ms: i64,
) -> Result<(), StoreError> {
    let staging = layout::staging_generation_dir(data_dir, "upgrade", &journal.new_generation);
    layout::remove_dir_if_exists(&staging);
    mark_journal_failed(data_dir, journal, phase, &error.to_string(), now_ms)?;
    status.touch("failed", 0, now_ms);
    status.last_error = Some(sanitize_status_error(data_dir, &error.to_string()));
    write_upgrade_status(data_dir, status)?;
    Ok(())
}

fn mark_journal_failed(
    data_dir: &Path,
    journal: &mut UpgradeJournal,
    phase: &str,
    reason: &str,
    now_ms: i64,
) -> Result<(), StoreError> {
    journal.phase = "failed".to_owned();
    journal.updated_at = now_ms;
    write_upgrade_journal(data_dir, journal)?;
    write_status_failed(data_dir, journal, phase, reason, now_ms)
}

fn write_status_failed(
    data_dir: &Path,
    journal: &UpgradeJournal,
    phase: &str,
    reason: &str,
    now_ms: i64,
) -> Result<(), StoreError> {
    let mut status = read_upgrade_status(data_dir).unwrap_or_else(|| {
        UpgradeStatus::new(
            journal.from_schema,
            journal.to_schema,
            journal.attempt,
            journal.old_generation.clone().unwrap_or_default(),
            journal.new_generation.clone(),
            journal.requested_at,
        )
    });
    status.touch("failed", 0, now_ms);
    status.attempts = journal.attempt;
    let reason_text = sanitize_status_error(data_dir, &format!("phase={phase}: {reason}"));
    status.last_error = Some(reason_text.clone());
    if journal.attempt > 0
        && !status
            .failures
            .iter()
            .any(|failure| failure.attempt == journal.attempt)
    {
        status.failures.push(UpgradeFailureRecord {
            attempt: journal.attempt,
            phase: phase.to_owned(),
            reason: reason_text,
            at: now_ms,
        });
    }
    write_upgrade_status(data_dir, &status)
}

fn reject_multiple_journals(data_dir: &Path) -> Result<(), StoreError> {
    let mut present = Vec::new();
    for (name, label) in [
        (layout::UPGRADE_JOURNAL_NAME, "upgrade"),
        (layout::RESTORE_JOURNAL_NAME, "restore"),
        (layout::RESTORE_JOURNAL_V2_NAME, "restore-v2"),
        (layout::IMPORT_JOURNAL_NAME, "import"),
    ] {
        if data_dir.join(name).exists() {
            present.push(label);
        }
    }
    if present.len() > 1 {
        return Err(StoreError::LayoutInvalid {
            reason: format!(
                "同时存在多个维护 journal（{}）：拒绝自动处理，保留现场等待支持",
                present.join("+")
            ),
        });
    }
    Ok(())
}

fn has_any_journal(data_dir: &Path) -> bool {
    [
        layout::UPGRADE_JOURNAL_NAME,
        layout::RESTORE_JOURNAL_NAME,
        layout::RESTORE_JOURNAL_V2_NAME,
        layout::IMPORT_JOURNAL_NAME,
    ]
    .iter()
    .any(|name| data_dir.join(name).exists())
}

fn has_runtime_artifacts(data_dir: &Path) -> bool {
    [
        layout::UPGRADE_JOURNAL_NAME,
        layout::UPGRADE_STATUS_NAME,
        layout::RESTORE_JOURNAL_NAME,
        layout::RESTORE_JOURNAL_V2_NAME,
        layout::IMPORT_JOURNAL_NAME,
        layout::UPGRADE_RECOVERY_NAME,
        layout::ROLLBACK_MARKER_NAME,
    ]
    .iter()
    .any(|name| data_dir.join(name).exists())
}

fn list_generation_dirs(generations_dir: &Path) -> Vec<PathBuf> {
    let Ok(entries) = fs::read_dir(generations_dir) else {
        return Vec::new();
    };
    let mut dirs: Vec<PathBuf> = entries
        .flatten()
        .filter(|entry| entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false))
        .map(|entry| entry.path())
        .collect();
    dirs.sort();
    dirs
}

fn is_valid_phase(phase: &str) -> bool {
    matches!(
        phase,
        "preparing"
            | "copying"
            | "migrating"
            | "verifying"
            | "staged"
            | "switching"
            | "switched"
            | "done"
            | "failed"
    )
}

pub(crate) fn staged_db_paths(staging: &Path) -> Result<Vec<PathBuf>, StoreError> {
    let mut paths = vec![staging.join(layout::MAIN_DB_NAME)];
    for index in 0..layout::SHARD_COUNT {
        let id = u8::try_from(index).unwrap_or(0);
        paths.push(staging.join(layout::shard_file_name(id)));
    }
    Ok(paths)
}

fn vacuum_into(source: &Path, target: &Path) -> Result<(), StoreError> {
    let target_text = target.to_str().ok_or_else(|| StoreError::NonUtf8Path {
        path: target.to_path_buf(),
    })?;
    let connection = Connection::open_with_flags(
        source,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|error| StoreError::Internal {
        reason: format!("打开源库失败（{}）：{error}", source.display()),
    })?;
    connection
        .execute("VACUUM INTO ?1", [target_text])
        .map_err(|error| StoreError::Internal {
            reason: format!(
                "VACUUM INTO 失败（{} → {}）：{error}",
                source.display(),
                target.display()
            ),
        })?;
    drop(connection);
    let file = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(target)
        .map_err(|error| StoreError::Internal {
            reason: format!("打开 VACUUM 产物失败（{}）：{error}", target.display()),
        })?;
    file.sync_all().map_err(|error| StoreError::Internal {
        reason: format!("同步 VACUUM 产物失败（{}）：{error}", target.display()),
    })?;
    Ok(())
}

pub(crate) fn rewrite_shards_manifest(
    staging: &Path,
    app_version: &str,
    program: i64,
    _now_ms: i64,
) -> Result<String, StoreError> {
    let manifest_path = staging
        .join(layout::EVENTS_DIR_NAME)
        .join(layout::SHARDS_MANIFEST_NAME);
    let bytes = fs::read(&manifest_path)?;
    let old: ShardsManifest =
        serde_json::from_slice(&bytes).map_err(|error| StoreError::LayoutInvalid {
            reason: format!("staging shards.json 非法：{error}"),
        })?;
    let manifest = ShardsManifest {
        shard_count: layout::SHARD_COUNT,
        shards: (0..layout::SHARD_COUNT)
            .map(|index| {
                let id = u8::try_from(index).unwrap_or(0);
                layout::ShardEntry {
                    id,
                    path: layout::shard_file_name(id),
                    schema_version: program,
                }
            })
            .collect(),
        schema_version: program,
        app_version: app_version.to_owned(),
        created_at: old.created_at,
    };
    let new_bytes = serde_json::to_vec_pretty(&manifest).map_err(|error| StoreError::Internal {
        reason: format!("shards.json 序列化失败：{error}"),
    })?;
    layout::write_file_atomic(&manifest_path, &new_bytes)?;
    Ok(layout::sha256_hex(&new_bytes))
}

fn current_time_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| i64::try_from(duration.as_millis()).unwrap_or(i64::MAX))
        .unwrap_or(0)
}

/// status 心跳线程（ADR-042 §4.7：copy/migrate/verify 至少每 30–60s 更新）。
fn spawn_status_heartbeat(
    data_dir: PathBuf,
    status: Arc<Mutex<UpgradeStatus>>,
) -> (mpsc::Sender<()>, Option<std::thread::JoinHandle<()>>) {
    let interval = Duration::from_millis(u64::try_from(STATUS_HEARTBEAT_MS).unwrap_or(30_000));
    spawn_status_heartbeat_with_interval(data_dir, status, interval)
}

fn spawn_status_heartbeat_with_interval(
    data_dir: PathBuf,
    status: Arc<Mutex<UpgradeStatus>>,
    interval: Duration,
) -> (mpsc::Sender<()>, Option<std::thread::JoinHandle<()>>) {
    let (stop, receiver) = mpsc::channel::<()>();
    let spawned = std::thread::Builder::new()
        .name("aether-upgrade-status".to_owned())
        .spawn(move || loop {
            match receiver.recv_timeout(interval) {
                Ok(()) | Err(mpsc::RecvTimeoutError::Disconnected) => break,
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    let snapshot = match status.lock() {
                        Ok(mut guard) => {
                            if matches!(guard.phase.as_str(), "copying" | "migrating" | "verifying")
                            {
                                guard.updated_at = current_time_ms();
                                Some(guard.clone())
                            } else {
                                None
                            }
                        }
                        Err(_) => None,
                    };
                    if let Some(snapshot) = snapshot {
                        if let Err(error) = write_upgrade_status(&data_dir, &snapshot) {
                            tracing::warn!(error = %error, "升级 status 心跳写入失败（继续升级）");
                        }
                    }
                }
            }
        });
    match spawned {
        Ok(handle) => (stop, Some(handle)),
        Err(error) => {
            tracing::warn!(error = %error, "升级 status 心跳线程启动失败（继续升级）");
            (stop, None)
        }
    }
}

fn sync_status_heartbeat(shared: &Arc<Mutex<UpgradeStatus>>, status: &UpgradeStatus) {
    if let Ok(mut guard) = shared.lock() {
        guard.clone_from(status);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn floor_and_policy_are_explicit() {
        assert_eq!(MIN_SUPPORTED_SCHEMA, 14);
        assert_eq!(program_schema(), 16);
        assert_eq!(SchemaPolicy::Any.as_str(), "any");
        assert_eq!(SchemaPolicy::RequireProgram.as_str(), "require_program");
    }

    #[test]
    fn space_formula_is_one_point_two_live_plus_64mib() {
        assert_eq!(upgrade_space_required(0), 128 * MIB);
        assert_eq!(
            upgrade_space_required(1_000 * MIB),
            1_000 * MIB + 100 * MIB + 100 * MIB
        );
        assert_eq!(
            upgrade_space_required(u64::MAX / 2),
            u64::MAX / 2 + upgrade_space_margin(u64::MAX / 2) * 2
        );
    }

    #[test]
    fn phase_set_is_frozen() {
        for phase in [
            "preparing",
            "copying",
            "migrating",
            "verifying",
            "staged",
            "switching",
            "switched",
            "done",
            "failed",
        ] {
            assert!(is_valid_phase(phase));
        }
        assert!(!is_valid_phase("committed"));
    }

    #[test]
    fn status_sanitizes_absolute_data_dir() {
        let dir = Path::new(r"C:\Aether");
        let sanitized = sanitize_status_error(dir, r"C:\Aether\staging\upgrade-x: boom");
        assert!(!sanitized.contains(r"C:\Aether"));
        assert!(sanitized.contains("<data_dir>"));
    }

    #[test]
    fn status_heartbeat_updates_active_phases_only() {
        let dir = tempfile::tempdir().expect("temp");
        let mut status = UpgradeStatus::new(14, 15, 1, "old".to_owned(), "new".to_owned(), 0);
        status.touch("copying", 3, 0);
        let shared = Arc::new(Mutex::new(status));
        let (stop, handle) = spawn_status_heartbeat_with_interval(
            dir.path().to_path_buf(),
            Arc::clone(&shared),
            Duration::from_millis(20),
        );
        std::thread::sleep(Duration::from_millis(200));
        let written = read_upgrade_status(dir.path()).expect("heartbeat status");
        assert_eq!(written.phase, "copying");
        assert_eq!(written.db_index, 3);
        assert!(written.updated_at > 0);
        let _ = stop.send(());
        if let Some(handle) = handle {
            let _ = handle.join();
        }

        let mut idle = UpgradeStatus::new(14, 15, 1, "old".to_owned(), "new".to_owned(), 0);
        idle.touch("done", 0, 0);
        let shared = Arc::new(Mutex::new(idle));
        let (stop, handle) = spawn_status_heartbeat_with_interval(
            dir.path().to_path_buf(),
            Arc::clone(&shared),
            Duration::from_millis(20),
        );
        std::thread::sleep(Duration::from_millis(60));
        let _ = stop.send(());
        if let Some(handle) = handle {
            let _ = handle.join();
        }
        assert_eq!(
            read_upgrade_status(dir.path()).map(|status| status.phase),
            Some("copying".to_owned()),
            "done 阶段心跳不得覆盖终态"
        );
    }
}
