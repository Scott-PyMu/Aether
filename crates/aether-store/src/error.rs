//! 存储层错误（AGENTS.md §2.2：不使用 `unwrap()` / `expect()` / `panic!()`，全部路径返回 `Result`）。

use std::fmt;
use std::path::PathBuf;

/// 存储层错误。
#[derive(Debug)]
pub enum StoreError {
    /// SQLite 层错误（打开、执行、完整性检查等）。
    Sqlite(rusqlite::Error),
    /// 文件系统错误（目录创建、导出落盘、备份产物读取）。
    Io(std::io::Error),
    /// 已应用迁移与当前程序内嵌文件的 sha256 不一致（D3：拒绝启动，防历史被改）。
    MigrationChecksumMismatch {
        version: i64,
        name: &'static str,
        /// 数据库中记录的 checksum。
        recorded: String,
        /// 当前内嵌迁移文件重新计算的 sha256。
        recomputed: String,
    },
    /// 数据库记录的迁移版本高于程序内嵌清单（拒绝启动，避免降级破坏数据）。
    SchemaNewerThanProgram {
        /// 数据库中出现的版本。
        database: i64,
        /// 当前程序内嵌清单的最大版本。
        program: i64,
    },
    /// 数据库 schema 低于生产支持 floor（ADR-042 §5.1：拒绝启动，保留现场）。
    SchemaTooOld {
        /// 数据库中出现的最高版本。
        database: i64,
        /// `MIN_SUPPORTED_SCHEMA`。
        floor: i64,
    },
    /// 9 库 schema 不一致或迁移链不连续（ADR-042 §4.2：fail-closed，不部分升级）。
    SchemaMixed { reason: String },
    /// 旧扁平单库布局（无 CURRENT；ADR-042 §5.1：v13 及更早非目标）。
    UnsupportedFlatLayout { path: PathBuf },
    /// 热 WAL 恢复失败（ADR-042 §4.1 第 4 步：detect 前拒绝）。
    HotWalRecoveryFailed { path: PathBuf, reason: String },
    /// 迁移文件不是合法 UTF-8，无法作为 SQL 执行。
    InvalidMigrationEncoding { name: &'static str },
    /// 迁移清单非法（空、版本重复或非升序）。
    InvalidMigrationSet { reason: String },
    /// 安全模式（只读）下拒绝写入。
    SafeModeWriteRefused { reason: String },
    /// 库损坏且只读连接也无法建立（安全模式不可用；只能从备份恢复）。
    SafeModeUnavailable { path: PathBuf, reason: String },
    /// 备份目标已存在（`VACUUM INTO` 不允许覆盖已有文件）。
    BackupTargetExists { path: PathBuf },
    /// 备份台账中不存在该 id（M3-04 `backup_restore` 内部来源）。
    BackupNotFound { id: String },
    /// 恢复候选校验失败（不是库 / quick_check 失败 / 缺 `schema_migrations`；D13 七步第 2 步）。
    BackupCandidateInvalid { path: PathBuf, reason: String },
    /// 备份/恢复目标可用空间不足（ADR-003 决策 19：可用空间 < `db+wal` ×1.2）。
    BackupSpaceInsufficient { required: u64, available: u64 },
    /// 恢复现场日志（journal）不可读/非法（M3-04 中断恢复路径）。
    RestoreJournalInvalid { path: PathBuf, reason: String },
    /// 路径无法转换为 UTF-8（SQLite 文件名接口要求）。
    NonUtf8Path { path: PathBuf },
    /// 写队列深度超过 L2 阈值：拒绝新工作准入（D8；错误码 `storage_backpressure`）。
    StorageBackpressure {
        /// 触发时的待提交条目数（队列深度）。
        depth: usize,
        /// 当前 L2 阈值。
        threshold: usize,
    },
    /// 写事务失败（批次内每个提交独立构造；`code` 为 SQLite 扩展错误码，供持久化降级判定）。
    WriteTransactionFailed {
        /// SQLite 扩展错误码（非 SQLite 错误为 `None`，如 payload 序列化失败）。
        code: Option<i32>,
        message: String,
    },
    /// 写队列已关闭（关停或写任务退出后提交被拒绝）。
    WriteQueueClosed,
    /// 空写批次（调用方错误，不产生事务）。
    EmptyWriteBatch,
    /// 写队列配置非法（容量/批量/间隔/读连接数）。
    InvalidWriteQueueConfig { reason: String },
    /// 供应商模型重复（M3-11 `provider_model_add`：`UNIQUE(provider_id, model_id)`
    /// 命中；命令层映射 `invalid_value`，ADR-010 附录 B.1）。
    DuplicateProviderModel {
        provider_id: String,
        model_id: String,
    },
    /// WAL checkpoint 退避配置非法（尝试次数/退避时长；M2-06）。
    InvalidCheckpointConfig { reason: String },
    /// 关闭序列配置非法（drain/读连接关闭超时为 0；M2-06）。
    InvalidShutdownConfig { reason: String },
    /// 库中事件行无法重建信封（损坏或与当前模型不兼容）。
    InvalidStoredEvent { id: String, reason: String },
    /// 数据目录 generation 布局无效（`CURRENT` 缺失/损坏、路径越界、`shards.json` 非法等；
    /// ADR-039 D-039-6：拒绝启动，映射 `db_open_failed`）。
    LayoutInvalid { reason: String },
    /// 存在 `generations/` 但没有 `CURRENT` 且无 journal：半成品 generation
    /// （ADR-039 D-039-6/P2-4：拒绝启动并标记 `incomplete_generation`，不自动切换/删除）。
    IncompleteGeneration { generations: Vec<PathBuf> },
    /// generation 维护 journal 不可读/非法（恢复/导入整套切换中断）。
    GenerationJournalInvalid { path: PathBuf, reason: String },
    /// 跨库不变量被破坏（主库 `events` 非空、`sessions.shard_id` 越界、会话跨片等）。
    ShardInvariant { reason: String },
    /// rollback marker 存在：启动进入维护/回退态，不自动升级（ADR-042 §5.5）。
    RollbackActive {
        phase: String,
        generation: String,
        message: String,
    },
    /// 升级/恢复/导入执行失败（ADR-042 §5.3：映射 `migration_failed`/exit 23）。
    UpgradeFailed {
        /// `preparing/copying/migrating/verifying/switching/switched/done/failed`。
        phase: String,
        /// 可执行提示/失败原因（已脱敏）。
        reason: String,
    },
    /// 连续失败达到上限（ADR-042 §5.3 attempt gate）。
    UpgradeAttemptsExhausted { attempt: u32 },
    /// 升级空间不足（ADR-042 §5.2）。
    UpgradeSpaceInsufficient { required: u64, available: u64 },
    /// 内部不变量被破坏（互斥锁中毒、后台任务异常退出等）。
    Internal { reason: String },
}

impl StoreError {
    /// 写事务失败是否命中 `events.id` 主键冲突（D4：`evt.id` 幂等去重，非持久化故障）。
    ///
    /// M1-05 管线用：命中时按「重复事件丢弃 + 计数」处理，**不**走持久化降级路径。
    pub fn is_duplicate_event_id(&self) -> bool {
        matches!(
            self,
            Self::WriteTransactionFailed {
                code: Some(code),
                ..
            } if *code == rusqlite::ffi::SQLITE_CONSTRAINT_PRIMARYKEY
        )
    }

    /// 写事务失败是否命中 `events UNIQUE(session_id, seq)` 兜底（D4：重复 seq 视为管线 bug）。
    ///
    /// M1-05 管线用：命中时计入诊断 **并按持久化失败路径处理**（D4 失败场景表）。
    pub fn is_duplicate_seq(&self) -> bool {
        matches!(
            self,
            Self::WriteTransactionFailed {
                code: Some(code),
                ..
            } if *code == rusqlite::ffi::SQLITE_CONSTRAINT_UNIQUE
        )
    }

    /// 稳定错误码（命令层 / 审计 / 诊断使用；`storage_backpressure` 为 D8 约定错误码）。
    pub const fn code(&self) -> &'static str {
        match self {
            Self::Sqlite(_) => "sqlite",
            Self::Io(_) => "io",
            Self::MigrationChecksumMismatch { .. } => "migration_checksum_mismatch",
            Self::SchemaNewerThanProgram { .. } => "schema_newer_than_program",
            Self::SchemaTooOld { .. } => "schema_too_old",
            Self::SchemaMixed { .. } => "schema_mixed",
            Self::UnsupportedFlatLayout { .. } => "unsupported_flat_layout",
            Self::HotWalRecoveryFailed { .. } => "hot_wal_recovery_failed",
            Self::InvalidMigrationEncoding { .. } => "invalid_migration_encoding",
            Self::InvalidMigrationSet { .. } => "invalid_migration_set",
            Self::SafeModeWriteRefused { .. } => "safe_mode_write_refused",
            Self::SafeModeUnavailable { .. } => "safe_mode_unavailable",
            Self::BackupTargetExists { .. } => "backup_target_exists",
            Self::BackupNotFound { .. } => "backup_not_found",
            Self::BackupCandidateInvalid { .. } => "backup_candidate_invalid",
            Self::BackupSpaceInsufficient { .. } => "backup_space_insufficient",
            Self::RestoreJournalInvalid { .. } => "restore_journal_invalid",
            Self::NonUtf8Path { .. } => "non_utf8_path",
            Self::StorageBackpressure { .. } => "storage_backpressure",
            Self::WriteTransactionFailed { .. } => "write_transaction_failed",
            Self::WriteQueueClosed => "write_queue_closed",
            Self::EmptyWriteBatch => "empty_write_batch",
            Self::InvalidWriteQueueConfig { .. } => "invalid_write_queue_config",
            Self::DuplicateProviderModel { .. } => "duplicate_provider_model",
            Self::InvalidCheckpointConfig { .. } => "invalid_checkpoint_config",
            Self::InvalidShutdownConfig { .. } => "invalid_shutdown_config",
            Self::InvalidStoredEvent { .. } => "invalid_stored_event",
            Self::LayoutInvalid { .. } => "layout_invalid",
            Self::IncompleteGeneration { .. } => "incomplete_generation",
            Self::GenerationJournalInvalid { .. } => "generation_journal_invalid",
            Self::ShardInvariant { .. } => "shard_invariant",
            Self::RollbackActive { .. } => "rollback_active",
            Self::UpgradeFailed { .. } => "upgrade_failed",
            Self::UpgradeAttemptsExhausted { .. } => "upgrade_attempts_exhausted",
            Self::UpgradeSpaceInsufficient { .. } => "upgrade_space_insufficient",
            Self::Internal { .. } => "internal",
        }
    }
}

impl fmt::Display for StoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Sqlite(error) => write!(f, "SQLite 错误: {error}"),
            Self::Io(error) => write!(f, "文件系统错误: {error}"),
            Self::MigrationChecksumMismatch {
                version,
                name,
                recorded,
                recomputed,
            } => write!(
                f,
                "迁移文件校验失败，拒绝启动：{name}（v{version}）记录 sha256={recorded}，\
                 当前文件 sha256={recomputed}（D3：已应用迁移的历史不得被修改）"
            ),
            Self::SchemaNewerThanProgram { database, program } => write!(
                f,
                "数据库 schema 版本 v{database} 高于当前程序支持的 v{program}，拒绝启动（请升级程序）"
            ),
            Self::SchemaTooOld { database, floor } => write!(
                f,
                "数据库 schema 版本 v{database} 低于当前程序支持的最低版本 v{floor}（ADR-042：请用旧版本导出/恢复或安装对应版本）"
            ),
            Self::SchemaMixed { reason } => write!(
                f,
                "9 库 schema 不一致或迁移链不连续（db_open_failed）：{reason}；拒绝部分升级/启动"
            ),
            Self::UnsupportedFlatLayout { path } => write!(
                f,
                "旧扁平单库布局（{}）不在 ADR-042 升级范围内（v13 及更早非目标）；请用旧版本导出/恢复",
                path.display()
            ),
            Self::HotWalRecoveryFailed { path, reason } => write!(
                f,
                "热 WAL 恢复失败（{}）：{reason}；拒绝在未恢复的库上执行升级/启动",
                path.display()
            ),
            Self::InvalidMigrationEncoding { name } => {
                write!(f, "迁移文件不是合法 UTF-8：{name}")
            }
            Self::InvalidMigrationSet { reason } => write!(f, "迁移清单非法: {reason}"),
            Self::SafeModeWriteRefused { reason } => write!(
                f,
                "安全模式（只读）拒绝写入：{reason}（请先备份/导出并从备份恢复）"
            ),
            Self::SafeModeUnavailable { path, reason } => write!(
                f,
                "数据库损坏且无法进入安全模式（{}）: {reason}；请从备份恢复",
                path.display()
            ),
            Self::BackupTargetExists { path } => {
                write!(f, "备份目标已存在，拒绝覆盖：{}", path.display())
            }
            Self::BackupNotFound { id } => write!(f, "备份台账中不存在 id：{id}"),
            Self::BackupCandidateInvalid { path, reason } => write!(
                f,
                "恢复候选校验失败（{}）：{reason}（D13 恢复七步第 2 步）",
                path.display()
            ),
            Self::BackupSpaceInsufficient {
                required,
                available,
            } => write!(
                f,
                "目标可用空间不足：可用 {available} 字节 < 需求 {required} 字节（当前 db+wal ×1.2，ADR-003 决策 19）"
            ),
            Self::RestoreJournalInvalid { path, reason } => write!(
                f,
                "恢复现场日志不可用（{}）：{reason}",
                path.display()
            ),
            Self::NonUtf8Path { path } => {
                write!(f, "路径不是合法 UTF-8，无法传给 SQLite：{}", path.display())
            }
            Self::StorageBackpressure { depth, threshold } => write!(
                f,
                "存储写队列背压（storage_backpressure）：待提交 {depth} 条 > 阈值 {threshold}，拒绝新工作准入（D8 L2）"
            ),
            Self::WriteTransactionFailed { code, message } => {
                let code = match code {
                    Some(value) => format!("SQLite 扩展码 {value}"),
                    None => "非 SQLite 错误".to_owned(),
                };
                write!(f, "写事务失败（{code}）：{message}")
            }
            Self::WriteQueueClosed => {
                write!(f, "写队列已关闭：写任务已退出，提交被拒绝")
            }
            Self::EmptyWriteBatch => write!(f, "空写批次：至少需要 1 条事件"),
            Self::InvalidWriteQueueConfig { reason } => {
                write!(f, "写队列配置非法: {reason}")
            }
            Self::DuplicateProviderModel {
                provider_id,
                model_id,
            } => write!(
                f,
                "供应商模型重复（provider_id={provider_id}, model_id={model_id}）：UNIQUE(provider_id, model_id) 约束"
            ),
            Self::InvalidCheckpointConfig { reason } => {
                write!(f, "checkpoint 配置非法: {reason}")
            }
            Self::InvalidShutdownConfig { reason } => {
                write!(f, "关闭序列配置非法: {reason}")
            }
            Self::InvalidStoredEvent { id, reason } => {
                write!(f, "事件行无法重建信封（id={id}）: {reason}")
            }
            Self::LayoutInvalid { reason } => {
                write!(f, "数据目录 generation 布局无效（db_open_failed）：{reason}")
            }
            Self::IncompleteGeneration { generations } => {
                write!(
                    f,
                    "半成品 generation（incomplete_generation）：缺少 CURRENT 且无 journal；\
                     现有 generation {}；请删除半成品 generation 或重建数据目录",
                    generations
                        .iter()
                        .map(|path| path.display().to_string())
                        .collect::<Vec<_>>()
                        .join(", ")
                )
            }
            Self::GenerationJournalInvalid { path, reason } => write!(
                f,
                "generation 维护 journal 不可用（{}）：{reason}",
                path.display()
            ),
            Self::ShardInvariant { reason } => {
                write!(f, "跨库不变量被破坏（db_open_failed）：{reason}")
            }
            Self::RollbackActive {
                phase, generation, ..
            } => write!(
                f,
                "rollback marker 存在（phase={phase}, generation={generation}）；启动保持在回退态，需 --release-rollback 后恢复自动升级"
            ),
            Self::UpgradeFailed { phase, reason } => write!(
                f,
                "升级执行失败（migration_failed，phase={phase}）：{reason}"
            ),
            Self::UpgradeAttemptsExhausted { attempt } => write!(
                f,
                "升级连续失败 {attempt} 次，已停止自动升级（migration_failed）；请重试/查看日志/回退旧版本"
            ),
            Self::UpgradeSpaceInsufficient {
                required,
                available,
            } => write!(
                f,
                "升级可用空间不足：可用 {available} 字节 < 需求 {required} 字节（target+temp+growth，ADR-042 §5.2）"
            ),
            Self::Internal { reason } => write!(f, "存储内部错误: {reason}"),
        }
    }
}

impl std::error::Error for StoreError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Sqlite(error) => Some(error),
            Self::Io(error) => Some(error),
            _ => None,
        }
    }
}

impl From<rusqlite::Error> for StoreError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Sqlite(error)
    }
}

impl From<std::io::Error> for StoreError {
    fn from(error: std::io::Error) -> Self {
        Self::Io(error)
    }
}

#[cfg(test)]
mod tests {
    use std::error::Error;
    use std::io;
    use std::path::PathBuf;

    use super::StoreError;

    fn all_variants() -> Vec<(StoreError, &'static str)> {
        vec![
            (
                StoreError::from(rusqlite::Error::InvalidQuery),
                "SQLite 错误",
            ),
            (
                StoreError::from(io::Error::new(io::ErrorKind::NotFound, "missing")),
                "文件系统错误",
            ),
            (
                StoreError::MigrationChecksumMismatch {
                    version: 1,
                    name: "0001_init.sql",
                    recorded: "aa".to_owned(),
                    recomputed: "bb".to_owned(),
                },
                "拒绝启动",
            ),
            (
                StoreError::SchemaNewerThanProgram {
                    database: 2,
                    program: 1,
                },
                "高于当前程序",
            ),
            (
                StoreError::InvalidMigrationEncoding { name: "0002_x.sql" },
                "UTF-8",
            ),
            (
                StoreError::InvalidMigrationSet {
                    reason: "空".to_owned(),
                },
                "迁移清单非法",
            ),
            (
                StoreError::SafeModeWriteRefused {
                    reason: "quick_check 失败".to_owned(),
                },
                "拒绝写入",
            ),
            (
                StoreError::SafeModeUnavailable {
                    path: PathBuf::from("aether.db"),
                    reason: "file is not a database".to_owned(),
                },
                "安全模式",
            ),
            (
                StoreError::BackupTargetExists {
                    path: PathBuf::from("backup.db"),
                },
                "拒绝覆盖",
            ),
            (
                StoreError::BackupNotFound {
                    id: "01J000000000000000000000B1".to_owned(),
                },
                "备份台账中不存在",
            ),
            (
                StoreError::BackupCandidateInvalid {
                    path: PathBuf::from("candidate.db"),
                    reason: "quick_check 失败".to_owned(),
                },
                "候选校验失败",
            ),
            (
                StoreError::BackupSpaceInsufficient {
                    required: 120,
                    available: 100,
                },
                "可用空间不足",
            ),
            (
                StoreError::RestoreJournalInvalid {
                    path: PathBuf::from("aether.db.restore-journal.json"),
                    reason: "JSON 解析失败".to_owned(),
                },
                "恢复现场日志",
            ),
            (
                StoreError::NonUtf8Path {
                    path: PathBuf::from("bad.db"),
                },
                "UTF-8",
            ),
            (
                StoreError::StorageBackpressure {
                    depth: 4_097,
                    threshold: 4_096,
                },
                "storage_backpressure",
            ),
            (
                StoreError::WriteTransactionFailed {
                    code: Some(7_787),
                    message: "database or disk is full".to_owned(),
                },
                "写事务失败",
            ),
            (StoreError::WriteQueueClosed, "已关闭"),
            (StoreError::EmptyWriteBatch, "空写批次"),
            (
                StoreError::InvalidWriteQueueConfig {
                    reason: "容量必须 >0".to_owned(),
                },
                "配置非法",
            ),
            (
                StoreError::DuplicateProviderModel {
                    provider_id: "01J00000000000000000000P01".to_owned(),
                    model_id: "model-x".to_owned(),
                },
                "供应商模型重复",
            ),
            (
                StoreError::InvalidCheckpointConfig {
                    reason: "max_attempts 必须 ≥1".to_owned(),
                },
                "checkpoint 配置非法",
            ),
            (
                StoreError::InvalidShutdownConfig {
                    reason: "drain_timeout 必须 >0".to_owned(),
                },
                "关闭序列配置非法",
            ),
            (
                StoreError::InvalidStoredEvent {
                    id: "evt-1".to_owned(),
                    reason: "payload 非法 JSON".to_owned(),
                },
                "无法重建信封",
            ),
            (
                StoreError::Internal {
                    reason: "锁中毒".to_owned(),
                },
                "内部错误",
            ),
        ]
    }

    fn error_codes() -> Vec<(StoreError, &'static str)> {
        let mut expected: Vec<&'static str> = vec![
            "sqlite",
            "io",
            "migration_checksum_mismatch",
            "schema_newer_than_program",
            "invalid_migration_encoding",
            "invalid_migration_set",
            "safe_mode_write_refused",
            "safe_mode_unavailable",
            "backup_target_exists",
            "backup_not_found",
            "backup_candidate_invalid",
            "backup_space_insufficient",
            "restore_journal_invalid",
            "non_utf8_path",
            "storage_backpressure",
            "write_transaction_failed",
            "write_queue_closed",
            "empty_write_batch",
            "invalid_write_queue_config",
            "duplicate_provider_model",
            "invalid_checkpoint_config",
            "invalid_shutdown_config",
            "invalid_stored_event",
            "internal",
        ];
        let mut variants = all_variants();
        assert_eq!(
            variants.len(),
            expected.len(),
            "新增错误变体必须同步 code()"
        );
        variants
            .drain(..)
            .zip(expected.drain(..))
            .map(|((variant, _), code)| (variant, code))
            .collect()
    }

    #[test]
    fn code_is_stable_and_unique() {
        let pairs = error_codes();
        let mut codes: Vec<&str> = pairs.iter().map(|(_, code)| *code).collect();
        codes.sort_unstable();
        let count = codes.len();
        codes.dedup();
        assert_eq!(codes.len(), count, "错误码必须唯一");
        for (variant, expected) in pairs {
            let actual = variant.code();
            assert_eq!(actual, expected, "{variant:?} 错误码不一致");
            assert!(
                actual
                    .chars()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_'),
                "错误码必须为 snake_case: {actual}"
            );
        }
    }

    #[test]
    fn display_covers_every_variant() {
        for (error, expected) in all_variants() {
            let rendered = error.to_string();
            assert!(
                rendered.contains(expected),
                "「{rendered}」应包含「{expected}」"
            );
        }
    }

    #[test]
    fn source_exposes_wrapped_errors_only() {
        let sqlite = StoreError::from(rusqlite::Error::InvalidQuery);
        assert!(sqlite.source().is_some());
        let io = StoreError::from(io::Error::other("boom"));
        assert!(io.source().is_some());
        let logic = StoreError::InvalidMigrationSet {
            reason: "x".to_owned(),
        };
        assert!(logic.source().is_none());
    }

    #[test]
    fn write_failure_classification_distinguishes_id_and_seq() {
        let duplicate_id = StoreError::WriteTransactionFailed {
            code: Some(rusqlite::ffi::SQLITE_CONSTRAINT_PRIMARYKEY),
            message: "UNIQUE constraint failed: events.id".to_owned(),
        };
        assert!(
            duplicate_id.is_duplicate_event_id(),
            "主键冲突 = evt.id 去重"
        );
        assert!(!duplicate_id.is_duplicate_seq());

        let duplicate_seq = StoreError::WriteTransactionFailed {
            code: Some(rusqlite::ffi::SQLITE_CONSTRAINT_UNIQUE),
            message: "UNIQUE constraint failed: events.session_id, events.seq".to_owned(),
        };
        assert!(duplicate_seq.is_duplicate_seq(), "UNIQUE 冲突 = seq 兜底");
        assert!(!duplicate_seq.is_duplicate_event_id());

        let disk_full = StoreError::WriteTransactionFailed {
            code: Some(rusqlite::ffi::SQLITE_FULL),
            message: "database or disk is full".to_owned(),
        };
        assert!(!disk_full.is_duplicate_event_id());
        assert!(!disk_full.is_duplicate_seq());

        let non_sqlite = StoreError::WriteTransactionFailed {
            code: None,
            message: "payload 序列化失败".to_owned(),
        };
        assert!(!non_sqlite.is_duplicate_event_id());
        assert!(!non_sqlite.is_duplicate_seq());

        assert!(!StoreError::WriteQueueClosed.is_duplicate_event_id());
        assert!(!StoreError::WriteQueueClosed.is_duplicate_seq());
    }
}
