//! 诊断导出与容量巡检命令后端（M3-05；设计 D11/D13、ADR-007 增量、ADR-003 决策 19）。
//!
//! 覆盖：
//! - `export_diagnostics`：诊断包导出（脱敏配置 + 版本 + 健康快照 + 库摘要 + 容量 +
//!   **运行期日志汇聚产物**（含写失败 `attempt=n/3` 与 `persist_degraded` 诊断）+
//!   任务 dump（M2-05 缓冲））；整包经 [`aether_security::Redactor`] 递归脱敏，
//!   写出前后各校验一次「密钥模式 0 命中」（D10；`sk-`/`eyJ`/PEM 家族）；
//! - `backup_list` 增强：附加 `reminder` 段（D13「7 天未备份提醒（可关闭）」，
//!   时钟可注入；开关持久化于 `settings` 表）与 M5-02 的 `auto` 段（内层备份后端）；
//! - 诊断包（M5-02/ADR-020 A-3）：附加 `backup_auto` 段（自动备份最近结果/连续失败数/
//!   下次排期/补备标记/耗时与体积指标）；
//! - `settings_get`/`settings_set`：已登记设置键（当前：`backup.reminder`）经
//!   单写队列持久化（AGENTS §2.4）。
//!
//! 容量阈值（2GB/5GB，D13）经 [`CapacityConfig`] 参数化注入（M3-05 DoD2 模拟）；
//! 本模块不新增命令、不新增事件、不新增迁移。

use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use aether_control::{SharedClock, SystemClock};
use aether_security::Redactor;
use aether_store::backup::required_space_bytes;
use aether_store::{ReadPool, StoreCommand, StoreSummary, WriteQueue};
use serde_json::{json, Value};

use crate::backup_control::{file_len, CapacityConfig, SpaceProbe, BACKUP_COMMAND_TIMEOUT};
use crate::core_health::HealthProvider;
use crate::ipc::backend::IpcBackend;
use crate::ipc::dto::{
    AppRestartRequest, ArchiveExportRequest, AuditExportRequest, AuditQueryRequest,
    BackupCreateRequest, BackupRestoreRequest, ExportDiagnosticsRequest, MessagesPageRequest,
    PermissionResolveRequest, PermissionsPendingRequest, QueueListRequest, RunRetryRequest,
    RuntimeEnableRequest, RuntimeRetryRequest, RuntimesListRequest, SessionCreateRequest,
    SessionExportRequest, SessionIdRequest, SessionListRequest, SessionSendRequest,
    SettingsGetRequest, SettingsSetRequest, WorkspaceSetRequest,
};
use crate::ipc::error::{IpcError, IpcErrorCode};
use crate::logging::LogSink;

/// 设置键：备份提醒开关（M3-05 登记；UI-UX Q9/Q10：全局开关，缺省开启）。
pub const BACKUP_REMINDER_KEY: &str = "backup.reminder";
/// 设置键：自动备份总开关（M5-01 批次登记；ADR-020 / M5-02；布尔，缺省开启）。
pub const BACKUP_AUTO_ENABLED_KEY: &str = "backup.auto.enabled";
/// 设置键：自动备份频率（M5-01 批次登记；ADR-020 / M5-02；`daily`/`weekly`，缺省 `daily`）。
pub const BACKUP_AUTO_FREQUENCY_KEY: &str = "backup.auto.frequency";
/// 设置键：自动备份保留份数（M5-01 批次登记；ADR-020 / M5-02；1–100，缺省 10）。
pub const BACKUP_AUTO_RETENTION_KEY: &str = "backup.auto.retention";
/// 设置键：加密备份开关（M5-01 批次登记；ADR-020 / M5-03；布尔，缺省开启）。
pub const BACKUP_ENCRYPTION_ENABLED_KEY: &str = "backup.encryption.enabled";
/// 设置键：事件保留策略开关（M5-01 批次登记；ADR-021 / M5-04；布尔，缺省关闭）。
pub const EVENTS_RETENTION_ENABLED_KEY: &str = "events.retention.enabled";
/// 设置键：事件保留窗口（M5-01 批次登记；ADR-021 / M5-04；7–365 天，缺省 30）。
pub const EVENTS_RETENTION_DAYS_KEY: &str = "events.retention.days";
/// 设置键：工作台布局持久化（M5-01 批次登记；M7-04 DoD3 落点；JSON 对象字符串，缺省 `{}`）。
pub const UI_LAYOUT_KEY: &str = "ui.layout";
/// `ui.layout` 的最大字节数（登记口径 ≤64KiB）。
pub const UI_LAYOUT_MAX_BYTES: usize = 64 * 1024;
/// 设置键：全局供应商选择记忆（ADR-028 v0.9；JSON 对象字符串，缺省 `{}`）。
pub const UI_PROVIDER_SELECTION_KEY: &str = "ui.provider_selection";
/// `ui.provider_selection` 的最大字节数（登记口径 ≤64KiB）。
pub const UI_PROVIDER_SELECTION_MAX_BYTES: usize = 64 * 1024;
/// 设置键：界面语言（M10-06 / ADR-036；`system`/`zh-CN`/`en-US`，缺省 `system`）。
pub const UI_LOCALE_KEY: &str = "ui.locale";
/// 设置键：界面主题（M10-06 / ADR-036；`system`/`light`/`dark`，缺省 `system`）。
pub const UI_THEME_KEY: &str = "ui.theme";
/// 枚举字符串设置键的最大字节数（ADR-036：≤32 字节）。
pub const UI_ENUM_SETTING_MAX_BYTES: usize = 32;
/// 未备份提醒阈值（D13：7 天）。
pub const BACKUP_REMINDER_THRESHOLD_MS: i64 = 7 * 24 * 60 * 60 * 1000;
/// 诊断包文件名前缀（`aether-diagnostics-<ts>.json`）。
pub const DIAGNOSTICS_FILE_PREFIX: &str = "aether-diagnostics";
/// 诊断包 stdout 冒烟 CLI 参数（M1-01 `--aether-diagnostics` 不受影响）。
pub const DIAGNOSTICS_BUNDLE_VERSION: u32 = 1;

/// 任务 dump 来源（M2-05 诊断缓冲；生产为 [`aether_control::SessionManager`]）。
pub trait TaskDumpSource: Send + Sync + 'static {
    /// 序列化后的 dump 列表（最旧在前）。
    fn task_dumps(&self) -> Vec<Value>;
}

impl TaskDumpSource for aether_control::SessionManager {
    fn task_dumps(&self) -> Vec<Value> {
        let dumps = aether_control::SessionManager::task_dumps(self);
        dumps
            .into_iter()
            .filter_map(|dump| serde_json::to_value(&dump).ok())
            .collect()
    }
}

/// 诊断后端依赖（组合根构造；降级启动时读/写/任务源为 `None`）。
pub struct DiagnosticsDeps {
    pub data_dir: PathBuf,
    pub reads: Option<ReadPool>,
    pub write: Option<WriteQueue>,
    pub handle: tokio::runtime::Handle,
    pub health: HealthProvider,
    pub logs: Option<Arc<LogSink>>,
    pub task_dumps: Option<Arc<dyn TaskDumpSource>>,
    /// M7-03/ADR-017：会话管理器（诊断包 `session_pause` 段——暂停统计）。
    pub session_manager: Option<aether_control::SessionManager>,
    /// 安全级别探针（`None` = 生产原生探针；测试注入固定值避免真实凭据库调用）。
    pub security: Option<Arc<dyn crate::security_level::SecurityProbe>>,
}

/// 诊断/容量后端（装饰器：其余命令透传内层）。
pub struct DiagnosticsControlBackend {
    inner: Arc<dyn IpcBackend>,
    data_dir: PathBuf,
    reads: Option<ReadPool>,
    write: Option<WriteQueue>,
    handle: tokio::runtime::Handle,
    timeout: Duration,
    clock: SharedClock,
    capacity: CapacityConfig,
    space: Arc<dyn SpaceProbe>,
    logs: Option<Arc<LogSink>>,
    task_dumps: Option<Arc<dyn TaskDumpSource>>,
    session_manager: Option<aether_control::SessionManager>,
    health: HealthProvider,
    security: Arc<dyn crate::security_level::SecurityProbe>,
}

impl DiagnosticsControlBackend {
    pub fn new(inner: Arc<dyn IpcBackend>, deps: DiagnosticsDeps) -> Self {
        Self {
            inner,
            data_dir: deps.data_dir,
            reads: deps.reads,
            write: deps.write,
            handle: deps.handle,
            timeout: BACKUP_COMMAND_TIMEOUT,
            clock: Arc::new(SystemClock),
            capacity: CapacityConfig::from_env(),
            space: Arc::new(crate::backup_control::NativeSpaceProbe),
            logs: deps.logs,
            task_dumps: deps.task_dumps,
            session_manager: deps.session_manager,
            health: deps.health,
            security: deps
                .security
                .unwrap_or_else(|| Arc::new(crate::security_level::NativeSecurityProbe)),
        }
    }

    /// 注入时钟（M3-05 DoD3：7 天提醒/可控时钟；测试与演练）。
    #[must_use]
    pub fn with_clock(mut self, clock: SharedClock) -> Self {
        self.clock = clock;
        self
    }

    /// 注入容量阈值（M3-05 DoD2：参数化模拟警告/强提示）。
    #[must_use]
    pub fn with_capacity_config(mut self, capacity: CapacityConfig) -> Self {
        self.capacity = capacity;
        self
    }

    /// 注入空间探针（ADR-003 决策 19：导出外部路径的空间护栏可测试）。
    #[must_use]
    pub fn with_space_probe(mut self, space: Arc<dyn SpaceProbe>) -> Self {
        self.space = space;
        self
    }

    fn db_path(&self) -> PathBuf {
        aether_store::read_layout(&self.data_dir)
            .map(|layout| layout.main_db().to_path_buf())
            .unwrap_or_else(|_| self.data_dir.join("aether.db"))
    }

    fn layout(&self) -> Option<aether_store::StorageLayout> {
        aether_store::read_layout(&self.data_dir).ok()
    }

    fn wal_path(&self) -> PathBuf {
        PathBuf::from(format!("{}-wal", self.db_path().display()))
    }

    /// M10-10 DoD-9：把当前 generation 主库 + 8 分片 + `shards.json` + `CURRENT`
    /// 复制到诊断包旁路目录（JSON 中记录 relative path/size/manifest）。
    fn copy_generation_files(
        &self,
        target_dir: &Path,
        bundle_file_name: &str,
    ) -> Result<Option<Value>, IpcError> {
        let Some(layout) = self.layout() else {
            return Ok(None);
        };
        let files_dir = target_dir.join(format!("{bundle_file_name}.files"));
        std::fs::create_dir_all(&files_dir).map_err(|error| {
            IpcError::invalid_value(format!(
                "诊断包 generation 目录创建失败：{}：{error}",
                files_dir.display()
            ))
        })?;
        let mut files: Vec<Value> = Vec::new();
        let mut copy_one = |source: &Path, relative: &Path| -> Result<(), IpcError> {
            let destination = files_dir.join(relative);
            if let Some(parent) = destination.parent() {
                std::fs::create_dir_all(parent).map_err(|error| {
                    IpcError::invalid_value(format!(
                        "诊断包目录创建失败：{}：{error}",
                        parent.display()
                    ))
                })?;
            }
            std::fs::copy(source, &destination).map_err(|error| {
                IpcError::invalid_value(format!(
                    "诊断包库文件复制失败：{}：{error}",
                    source.display()
                ))
            })?;
            files.push(json!({
                "path": relative.to_string_lossy().replace('\\', "/"),
                "bytes": std::fs::metadata(&destination).map(|m| m.len()).unwrap_or(0),
            }));
            Ok(())
        };
        copy_one(layout.main_db(), Path::new("generation/aether.db"))?;
        let main_wal = aether_store::sqlite_sidecar(layout.main_db(), "-wal");
        if main_wal.is_file() {
            copy_one(&main_wal, Path::new("generation/aether.db-wal"))?;
        }
        for (shard_id, path) in layout.shard_paths().iter().enumerate() {
            copy_one(
                path,
                &PathBuf::from(format!("generation/events/events-{shard_id}.db")),
            )?;
            let wal = aether_store::sqlite_sidecar(path, "-wal");
            if wal.is_file() {
                copy_one(
                    &wal,
                    &PathBuf::from(format!("generation/events/events-{shard_id}.db-wal")),
                )?;
            }
        }
        copy_one(
            layout.shards_json(),
            Path::new("generation/events/shards.json"),
        )?;
        copy_one(layout.current_path(), Path::new("CURRENT"))?;
        if layout.sidecar_path().is_file() {
            copy_one(
                layout.sidecar_path(),
                Path::new("generation/clean_shutdown.json"),
            )?;
        }
        let manifest = json!({
            "generation": layout.generation(),
            "shard_count": layout.shard_paths().len(),
            "files": files,
            "attachments_notice": aether_store::RESTORE_ATTACHMENTS_NOTICE,
        });
        let manifest_path = files_dir.join("manifest.json");
        std::fs::write(
            &manifest_path,
            serde_json::to_vec_pretty(&manifest).map_err(|error| {
                IpcError::internal(format!("诊断包 manifest 序列化失败：{error}"))
            })?,
        )
        .map_err(|error| {
            IpcError::invalid_value(format!(
                "诊断包 manifest 写出失败：{}：{error}",
                manifest_path.display()
            ))
        })?;
        Ok(Some(json!({
            "dir": files_dir.to_string_lossy(),
            "manifest": manifest_path.to_string_lossy(),
            "files": manifest["files"].clone(),
        })))
    }

    fn reads_required(&self) -> Result<ReadPool, IpcError> {
        self.reads.clone().ok_or_else(|| {
            IpcError::core_not_ready("诊断后端未接线：read 连接池不可用（启动失败或未完成）")
        })
    }

    fn write_required(&self) -> Result<WriteQueue, IpcError> {
        self.write.clone().ok_or_else(|| {
            IpcError::core_not_ready("设置写入不可用：写队列未接线（启动失败或未完成）")
        })
    }

    fn call<T, F>(&self, future: F) -> Result<T, IpcError>
    where
        T: Send + 'static,
        F: Future<Output = Result<T, IpcError>> + Send + 'static,
    {
        let (sender, receiver) = std::sync::mpsc::channel();
        self.handle.spawn(async move {
            let _ = sender.send(future.await);
        });
        receiver.recv_timeout(self.timeout).map_err(|_| {
            IpcError::internal(format!(
                "诊断命令超时（>{:?}，核心未在预算内返回）",
                self.timeout
            ))
        })?
    }

    /// 设置键登记校验（后端侧兜底；DTO 层已先行拒绝未登记键）。
    fn ensure_registered_key(key: &str) -> Result<(), IpcError> {
        if crate::ipc::dto::SETTINGS_KEY_ALLOWLIST.contains(&key) {
            return Ok(());
        }
        Err(IpcError::invalid_enum(
            "key",
            format!(
                "未登记的设置键（当前白名单：{:?}）",
                crate::ipc::dto::SETTINGS_KEY_ALLOWLIST
            ),
        ))
    }

    /// 键值语义校验（M5-01/ADR-018 附录 A-6：按登记类型校验；失败返回既有结构化码）。
    fn validate_setting_value(key: &str, value: &Value) -> Result<(), IpcError> {
        match key {
            BACKUP_REMINDER_KEY
            | BACKUP_AUTO_ENABLED_KEY
            | BACKUP_ENCRYPTION_ENABLED_KEY
            | EVENTS_RETENTION_ENABLED_KEY
            | aether_core::ENABLE_SESSION_BOT_DELEGATION_KEY => {
                if !value.is_boolean() {
                    return Err(IpcError::new(
                        IpcErrorCode::InvalidType,
                        format!("设置键 {key} 的值必须为布尔（true/false）"),
                    ));
                }
            }
            BACKUP_AUTO_FREQUENCY_KEY => {
                let valid = value
                    .as_str()
                    .is_some_and(|frequency| matches!(frequency, "daily" | "weekly"));
                if !valid {
                    return Err(IpcError::at_field(
                        IpcErrorCode::InvalidEnum,
                        "value",
                        format!("设置键 {key} 的值必须是 \"daily\" 或 \"weekly\""),
                    ));
                }
            }
            BACKUP_AUTO_RETENTION_KEY => validate_setting_int_range(key, value, 1, 100)?,
            EVENTS_RETENTION_DAYS_KEY => validate_setting_int_range(key, value, 7, 365)?,
            UI_LAYOUT_KEY => {
                validate_json_object_setting(key, value, UI_LAYOUT_MAX_BYTES)?;
            }
            UI_PROVIDER_SELECTION_KEY => {
                validate_json_object_setting(key, value, UI_PROVIDER_SELECTION_MAX_BYTES)?;
            }
            UI_LOCALE_KEY => {
                validate_enum_setting(key, value, &["system", "zh-CN", "en-US"])?;
            }
            UI_THEME_KEY => {
                validate_enum_setting(key, value, &["system", "light", "dark"])?;
            }
            "extensions.catalog_url" => {
                let valid = value.is_null()
                    || value.as_str().is_some_and(|url| {
                        url.is_empty() || url.starts_with("https://")
                    });
                if !valid {
                    return Err(IpcError::at_field(
                        IpcErrorCode::InvalidValue,
                        "value",
                        "extensions.catalog_url 必须为 HTTPS URL 或空值",
                    ));
                }
            }
            crate::ipc::dto::SSH_SERVERS_KEY => {
                validate_json_array_setting(key, value, crate::ipc::dto::SSH_SERVERS_MAX_BYTES)?;
            }
            _ => {}
        }
        Ok(())
    }

    /// 读取设置值（缺省语义：`backup.reminder` 缺省为 `true`）。
    fn setting_value(&self, key: &str) -> Result<Value, IpcError> {
        let reads = self.reads_required()?;
        let lookup = key.to_owned();
        let raw = self.call(async move {
            reads
                .setting(&lookup)
                .await
                .map_err(|error| IpcError::internal(format!("设置读取失败：{error}")))
        })?;
        Ok(match raw {
            Some(text) => match serde_json::from_str::<Value>(&text) {
                Ok(value) => value,
                Err(error) => {
                    // 仅可能来自外部改库（写入路径恒为 JSON）；按缺省语义处理并留诊断。
                    tracing::warn!(key = %key, error = %error, "设置值不是合法 JSON：按缺省语义处理");
                    default_setting_value(key)
                }
            },
            None => default_setting_value(key),
        })
    }

    /// `backup_list` 的 `reminder` 段（D13；时钟注入 + 开关可关闭）。
    fn reminder(&self) -> Result<Value, IpcError> {
        let enabled = match self.setting_value(BACKUP_REMINDER_KEY)? {
            Value::Bool(enabled) => enabled,
            other => {
                tracing::warn!(
                    value = %other,
                    "设置 {} 不是布尔值：按缺省语义（开启）处理",
                    BACKUP_REMINDER_KEY
                );
                true
            }
        };
        let last_backup_at = match &self.reads {
            Some(reads) => {
                let reads = reads.clone();
                let backups = self.call(async move {
                    reads
                        .backups()
                        .await
                        .map_err(|error| IpcError::internal(format!("备份清单读取失败：{error}")))
                })?;
                backups.first().map(|record| record.created_at)
            }
            None => None,
        };
        let since_ms = last_backup_at.map(|ts| self.clock.now_ms().saturating_sub(ts));
        let due = enabled
            && since_ms
                .map(|since| since >= BACKUP_REMINDER_THRESHOLD_MS)
                .unwrap_or(true);
        let reason = if !enabled {
            None
        } else if last_backup_at.is_none() {
            Some("never")
        } else if due {
            Some("stale")
        } else {
            None
        };
        Ok(json!({
            "enabled": enabled,
            "due": due,
            "last_backup_at": last_backup_at,
            "since_ms": since_ms,
            "threshold_ms": BACKUP_REMINDER_THRESHOLD_MS,
            "reason": reason,
        }))
    }

    /// 组装诊断包（未脱敏；调用方负责 [`Redactor::redact_json`]）。
    fn collect_bundle(&self, generated_at: i64) -> Result<(Value, Vec<String>), IpcError> {
        let mut notes: Vec<String> = Vec::new();
        let db_bytes = file_len(&self.db_path());
        let wal_bytes = file_len(&self.wal_path());

        let store: Option<StoreSummary> = match &self.reads {
            Some(reads) => {
                let reads = reads.clone();
                Some(self.call(async move {
                    reads
                        .store_summary()
                        .await
                        .map_err(|error| IpcError::internal(format!("库摘要读取失败：{error}")))
                })?)
            }
            None => {
                notes.push("读连接池不可用：库摘要与配置段省略（降级/启动失败态）".to_owned());
                None
            }
        };

        let settings = match &self.reads {
            Some(reads) => {
                let reads = reads.clone();
                let rows = self.call(async move {
                    reads
                        .settings()
                        .await
                        .map_err(|error| IpcError::internal(format!("设置读取失败：{error}")))
                })?;
                let mut map = serde_json::Map::new();
                for (key, value) in rows {
                    let parsed =
                        serde_json::from_str::<Value>(&value).unwrap_or(Value::String(value));
                    map.insert(key, parsed);
                }
                Value::Object(map)
            }
            None => Value::Null,
        };

        let logs = match &self.logs {
            Some(sink) => json!({
                "line_count": sink.line_count(),
                "capacity": crate::logging::DEFAULT_RING_CAPACITY,
                "file": sink.file_path().map(|path| path.to_string_lossy().to_string()),
                "text": sink.export_text(),
            }),
            None => {
                notes.push("日志汇聚端不可用：日志段省略".to_owned());
                Value::Null
            }
        };

        let task_dumps = match &self.task_dumps {
            Some(source) => Value::Array(source.task_dumps()),
            None => {
                notes.push("任务 dump 源不可用：dump 段省略".to_owned());
                Value::Array(Vec::new())
            }
        };

        // M7-03/ADR-017 附录 A-3：暂停统计（暂停次数/恢复次数/当前暂停会话数；
        // `paused_sessions` 以 `sessions.status='paused'` 为事实源——重启后可读）。
        let session_pause = match self.session_manager.clone() {
            Some(manager) => match self.call(async move {
                manager.pause_stats().await.map_err(|error| {
                    IpcError::internal(format!("暂停统计读取失败（pause_stats）：{error}"))
                })
            }) {
                Ok(stats) => json!({
                    "total_pauses": stats.total_pauses,
                    "total_resumes": stats.total_resumes,
                    "paused_sessions": stats.paused_sessions,
                }),
                Err(error) => {
                    notes.push(format!("暂停统计不可用：{error}"));
                    Value::Null
                }
            },
            None => {
                notes.push("会话管理器未接线：session_pause 段省略".to_owned());
                Value::Null
            }
        };

        // M5-02/ADR-020 A-3：自动备份运行状态（最近结果/连续失败数/下次排期/补备标记/
        // 耗时与体积指标），经内层备份后端的内部状态投影。
        let backup_auto = match self.inner.backup_auto_status() {
            Ok(Some(status)) => status,
            Ok(None) => {
                notes.push("自动备份调度器未接线：backup_auto 段省略".to_owned());
                Value::Null
            }
            Err(error) => {
                notes.push(format!("自动备份状态不可用：{error}"));
                Value::Null
            }
        };

        // M5-04/ADR-021 A-3：保留策略状态（清理条数/释放空间/归档失败计数/自动启停）。
        let retention = match self.inner.retention_status() {
            Ok(Some(status)) => status,
            Ok(None) => {
                notes.push("保留策略任务未接线：retention 段省略".to_owned());
                Value::Null
            }
            Err(error) => {
                notes.push(format!("保留策略状态不可用：{error}"));
                Value::Null
            }
        };

        // M5-05/ADR-021 A-3：最近一次导出指标（rows/bytes/sha256_ok）。
        let export = match self.inner.export_metrics_status() {
            Ok(Some(status)) => status,
            Ok(None) => {
                notes.push("尚无导出记录：export 段为空".to_owned());
                Value::Null
            }
            Err(error) => {
                notes.push(format!("导出指标不可用：{error}"));
                Value::Null
            }
        };

        let security = self.security.status();
        let storage_layout = match self.layout() {
            Some(layout) => {
                let mut quick_checks = Vec::new();
                for path in layout.all_db_paths() {
                    let summary = match aether_store::quick_check_path(&path) {
                        Ok(report) => json!({
                            "path": path.to_string_lossy(),
                            "ok": report.ok,
                            "summary": report.summary(),
                        }),
                        Err(error) => json!({
                            "path": path.to_string_lossy(),
                            "ok": false,
                            "summary": format!("打开失败：{error}"),
                        }),
                    };
                    quick_checks.push(summary);
                }
                json!({
                    "generation": layout.generation(),
                    "generation_dir": layout.generation_dir().to_string_lossy(),
                    "shard_count": layout.shard_paths().len(),
                    "live_bytes": aether_store::generation_live_bytes(&layout),
                    "total_bytes": aether_store::generations_total_bytes(&layout),
                    "generations": aether_store::generation_diagnostics(&self.data_dir),
                    "quick_check": quick_checks,
                    "clean_shutdown": aether_store::read_clean_shutdown(&layout).map(|sidecar| json!({
                        "generation": sidecar.generation,
                        "closed_at": sidecar.closed_at,
                        "clean_start_count": sidecar.clean_start_count,
                    })),
                    "attachments_notice": aether_store::RESTORE_ATTACHMENTS_NOTICE,
                })
            }
            None => Value::Null,
        };
        let bundle = json!({
            "bundle_version": DIAGNOSTICS_BUNDLE_VERSION,
            "generated_at": generated_at,
            "app": {
                "name": crate::APP_NAME,
                "version": crate::version(),
                "core_version": crate::core_version(),
                "protocol_version": aether_adapters::protocol::PROTOCOL_VERSION,
            },
            "host": {
                "os": std::env::consts::OS,
                "arch": std::env::consts::ARCH,
                "data_dir": self.data_dir.to_string_lossy(),
            },
            "health": self.health.report(),
            "security": {
                "level": security.level,
                "detail": security.detail,
            },
            "capacity": self.capacity.to_json(db_bytes, wal_bytes),
            "storage_layout": storage_layout,
            "store": store,
            "backup_auto": backup_auto,
            "retention": retention,
            "export": export,
            "config": { "settings": settings },
            "logs": logs,
            "task_dumps": task_dumps,
            "session_pause": session_pause,
            "notes": notes,
        });
        Ok((bundle, notes))
    }

    /// 诊断包文件名（同毫秒冲突时追加 ULID 尾缀）。
    fn bundle_file_name(target_dir: &Path, generated_at: i64) -> String {
        let base = format!("{DIAGNOSTICS_FILE_PREFIX}-{generated_at}.json");
        if !target_dir.join(&base).exists() {
            return base;
        }
        format!(
            "{DIAGNOSTICS_FILE_PREFIX}-{generated_at}-{}.json",
            ulid::Ulid::new()
        )
    }
}

/// 设置键缺省值（登记口径见 ADR-018 附录 A-6；M5-01 落点）。
///
/// `pub(crate)`：自动备份调度器（M5-02）与设置命令共用同一缺省语义。
pub(crate) fn default_setting_value(key: &str) -> Value {
    match key {
        BACKUP_REMINDER_KEY
        | BACKUP_AUTO_ENABLED_KEY
        | BACKUP_ENCRYPTION_ENABLED_KEY
        | aether_core::ENABLE_SESSION_BOT_DELEGATION_KEY => Value::Bool(true),
        EVENTS_RETENTION_ENABLED_KEY => Value::Bool(false),
        BACKUP_AUTO_FREQUENCY_KEY => Value::String("daily".to_owned()),
        BACKUP_AUTO_RETENTION_KEY => Value::from(10),
        EVENTS_RETENTION_DAYS_KEY => Value::from(30),
        UI_LAYOUT_KEY | UI_PROVIDER_SELECTION_KEY => Value::String("{}".to_owned()),
        crate::ipc::dto::SSH_SERVERS_KEY => Value::String("[]".to_owned()),
        UI_LOCALE_KEY | UI_THEME_KEY => Value::String("system".to_owned()),
        "extensions.catalog_url" => Value::String(String::new()),
        _ => Value::Null,
    }
}

/// JSON 对象字符串键校验（`ui.layout` / `ui.provider_selection`；≤上限字节且为对象）。
fn validate_json_object_setting(
    key: &str,
    value: &Value,
    max_bytes: usize,
) -> Result<(), IpcError> {
    let valid = value.as_str().is_some_and(|text| {
        text.len() <= max_bytes
            && serde_json::from_str::<Value>(text).is_ok_and(|parsed| parsed.is_object())
    });
    if !valid {
        return Err(IpcError::at_field(
            IpcErrorCode::InvalidValue,
            "value",
            format!("设置键 {key} 的值必须是 ≤{max_bytes} 字节的 JSON 对象字符串"),
        ));
    }
    Ok(())
}

/// 校验 JSON 数组字符串设置（≤max_bytes；用于 `ssh.servers`）。
fn validate_json_array_setting(key: &str, value: &Value, max_bytes: usize) -> Result<(), IpcError> {
    let valid = value.as_str().is_some_and(|text| {
        text.len() <= max_bytes
            && serde_json::from_str::<Value>(text).is_ok_and(|parsed| parsed.is_array())
    });
    if !valid {
        return Err(IpcError::at_field(
            IpcErrorCode::InvalidValue,
            "value",
            format!("设置项 {key} 必须是 ≤{max_bytes} 字节的 JSON 数组字符串"),
        ));
    }
    Ok(())
}

/// 整数区间校验（M5-01/ADR-018 附录 A-6：类型错 → `invalid_type`；越界 → `out_of_range`）。
fn validate_setting_int_range(
    key: &str,
    value: &Value,
    min: i64,
    max: i64,
) -> Result<(), IpcError> {
    let Some(number) = value.as_i64() else {
        return Err(IpcError::new(
            IpcErrorCode::InvalidType,
            format!("设置键 {key} 的值必须为整数"),
        ));
    };
    if number < min || number > max {
        return Err(IpcError::at_field(
            IpcErrorCode::OutOfRange,
            "value",
            format!("设置键 {key} 的值必须在 {min}–{max} 之间"),
        ));
    }
    Ok(())
}

/// 枚举字符串校验（M10-06/ADR-036：`ui.locale`/`ui.theme`；≤32 字节 + 白名单）。
fn validate_enum_setting(key: &str, value: &Value, allowed: &[&str]) -> Result<(), IpcError> {
    let valid = value
        .as_str()
        .is_some_and(|text| text.len() <= UI_ENUM_SETTING_MAX_BYTES && allowed.contains(&text));
    if !valid {
        return Err(IpcError::at_field(
            IpcErrorCode::InvalidEnum,
            "value",
            format!(
                "设置键 {key} 的值必须是 {:?} 之一（≤{UI_ENUM_SETTING_MAX_BYTES} 字节）",
                allowed
            ),
        ));
    }
    Ok(())
}

impl IpcBackend for DiagnosticsControlBackend {
    fn bots_list(&self, request: &crate::ipc::dto::BotsListRequest) -> Result<Value, IpcError> {
        self.inner.bots_list(request)
    }

    fn bot_save(&self, request: &crate::ipc::dto::BotSaveRequest) -> Result<Value, IpcError> {
        self.inner.bot_save(request)
    }

    fn bot_duplicate(
        &self,
        request: &crate::ipc::dto::BotDuplicateRequest,
    ) -> Result<Value, IpcError> {
        self.inner.bot_duplicate(request)
    }

    fn bot_archive(&self, request: &crate::ipc::dto::BotIdRequest) -> Result<Value, IpcError> {
        self.inner.bot_archive(request)
    }

    fn bot_restore(&self, request: &crate::ipc::dto::BotIdRequest) -> Result<Value, IpcError> {
        self.inner.bot_restore(request)
    }

    fn bot_delete(&self, request: &crate::ipc::dto::BotDeleteRequest) -> Result<Value, IpcError> {
        self.inner.bot_delete(request)
    }

    fn bot_export(&self, request: &crate::ipc::dto::BotIdRequest) -> Result<Value, IpcError> {
        self.inner.bot_export(request)
    }

    fn bot_import_preview(
        &self,
        request: &crate::ipc::dto::BotImportRequest,
    ) -> Result<Value, IpcError> {
        self.inner.bot_import_preview(request)
    }

    fn bot_import_confirm(
        &self,
        request: &crate::ipc::dto::BotImportRequest,
    ) -> Result<Value, IpcError> {
        self.inner.bot_import_confirm(request)
    }

    fn bot_memory_get(
        &self,
        request: &crate::ipc::dto::BotMemoryGetRequest,
    ) -> Result<Value, IpcError> {
        self.inner.bot_memory_get(request)
    }

    fn bot_memory_update(
        &self,
        request: &crate::ipc::dto::BotMemoryUpdateRequest,
    ) -> Result<Value, IpcError> {
        self.inner.bot_memory_update(request)
    }

    fn bot_memory_undo(
        &self,
        request: &crate::ipc::dto::BotMemoryUndoRequest,
    ) -> Result<Value, IpcError> {
        self.inner.bot_memory_undo(request)
    }

    fn runtime_list_tools(
        &self,
        request: &crate::ipc::dto::RuntimeListToolsRequest,
    ) -> Result<Value, IpcError> {
        self.inner.runtime_list_tools(request)
    }

    fn approval_list_pending(
        &self,
        request: &crate::ipc::dto::ApprovalListPendingRequest,
    ) -> Result<Value, IpcError> {
        self.inner.approval_list_pending(request)
    }

    fn approval_resolve(
        &self,
        request: &crate::ipc::dto::ApprovalResolveRequest,
    ) -> Result<Value, IpcError> {
        self.inner.approval_resolve(request)
    }

    /// M3-05/D11：诊断包导出（脱敏 + 0 命中守门；日志/库摘要/健康/容量/任务 dump 整合）。
    fn export_diagnostics(
        &self,
        _request: &ExportDiagnosticsRequest,
        canonical_target_dir: &Path,
    ) -> Result<Value, IpcError> {
        // 空间护栏（ADR-003 决策 19，与备份同口径）：可写 + 可用空间 ≥ db+wal×1.2。
        self.space
            .ensure_writable(canonical_target_dir)
            .map_err(|message| {
                IpcError::invalid_value(format!("{message}（diagnostics_target_not_writable）"))
            })?;
        let required = required_space_bytes(
            aether_store::read_layout(&self.data_dir)
                .map(|layout| aether_store::generation_live_bytes(&layout))
                .unwrap_or_else(|_| {
                    file_len(&self.db_path()).saturating_add(file_len(&self.wal_path()))
                }),
            0,
        );
        let available = self
            .space
            .available_bytes(canonical_target_dir)
            .map_err(|message| {
                IpcError::invalid_value(format!(
                    "目标空间探测失败（diagnostics_space_unknown）：{message}"
                ))
            })?;
        if available < required {
            return Err(IpcError::invalid_value(format!(
                "目标可用空间不足（diagnostics_space_insufficient）：可用 {available} 字节 < 需求 {required} 字节（当前 db+wal 的 1.2 倍）"
            )));
        }

        let generated_at = self.clock.now_ms();
        let file_name = Self::bundle_file_name(canonical_target_dir, generated_at);
        let (mut bundle, _notes) = self.collect_bundle(generated_at)?;
        if let Some(files) = self.copy_generation_files(canonical_target_dir, &file_name)? {
            if let Some(layout) = bundle
                .get_mut("storage_layout")
                .and_then(serde_json::Value::as_object_mut)
            {
                layout.insert("files".to_owned(), files);
            }
        }
        let redactor = Redactor::new()
            .map_err(|error| IpcError::internal(format!("脱敏器初始化失败：{error}")))?;
        let redacted = redactor.redact_json(&bundle);
        let mut text = serde_json::to_string_pretty(&redacted)
            .map_err(|error| IpcError::internal(format!("诊断包序列化失败：{error}")))?;
        text.push('\n');
        // 写出前守门：脱敏后再扫描，任何命中都拒绝写出（D10 可判定口径）。
        if !redactor.is_clean(&text) {
            return Err(IpcError::internal(
                "诊断包脱敏后仍命中密钥模式，已拒绝写出（D10）",
            ));
        }

        let dest = canonical_target_dir.join(&file_name);
        std::fs::write(&dest, text.as_bytes()).map_err(|error| {
            IpcError::invalid_value(format!(
                "诊断包写出失败（diagnostics_write_failed）：{}：{error}",
                dest.display()
            ))
        })?;

        let sections: Vec<&str> = [
            "app",
            "host",
            "health",
            "security",
            "capacity",
            "storage_layout",
            "store",
            "backup_auto",
            "retention",
            "export",
            "config",
            "logs",
            "task_dumps",
            "session_pause",
        ]
        .into_iter()
        .filter(|section| redacted.get(*section).is_some_and(|value| !value.is_null()))
        .collect();
        Ok(json!({
            "path": dest.to_string_lossy(),
            "file_name": file_name,
            "bytes": text.len(),
            "generated_at": generated_at,
            "sections": sections,
            "scanned_clean": true,
            "log_lines": self.logs.as_ref().map(|sink| sink.line_count()).unwrap_or(0),
            "task_dumps": self.task_dumps.as_ref().map(|source| source.task_dumps().len()).unwrap_or(0),
        }))
    }

    /// M3-05/D13：备份清单 + 未备份提醒（`reminder` 段；时钟注入 + 开关）。
    ///
    /// 容量段按本后端注入的 [`CapacityConfig`] 重算（与诊断包同一实例；阈值参数化）。
    fn backup_list(&self) -> Result<Value, IpcError> {
        let mut value = self.inner.backup_list()?;
        let reminder = self.reminder()?;
        let capacity = self
            .capacity
            .to_json(file_len(&self.db_path()), file_len(&self.wal_path()));
        if let Some(object) = value.as_object_mut() {
            object.insert("reminder".to_owned(), reminder);
            object.insert("capacity".to_owned(), capacity);
        }
        Ok(value)
    }

    /// M3-05：设置读取（已登记键白名单；缺省语义按键定义）。
    fn settings_get(&self, request: &SettingsGetRequest) -> Result<Value, IpcError> {
        Self::ensure_registered_key(&request.key)?;
        let value = self.setting_value(&request.key)?;
        Ok(json!({ "key": request.key, "value": value }))
    }

    /// M3-05：设置写入（经单写队列；值语义按键校验）。
    fn settings_set(&self, request: &SettingsSetRequest) -> Result<Value, IpcError> {
        Self::ensure_registered_key(&request.key)?;
        Self::validate_setting_value(&request.key, &request.value.0)?;
        let write = self.write_required()?;
        let key = request.key.clone();
        let value = request.value.0.clone();
        let text = serde_json::to_string(&value)
            .map_err(|error| IpcError::internal(format!("设置序列化失败：{error}")))?;
        let updated_at = self.clock.now_ms();
        self.call(async move {
            write
                .execute(StoreCommand::UpsertSetting {
                    key,
                    value: text,
                    updated_at,
                })
                .await
                .map(|_| ())
                .map_err(|error| IpcError::internal(format!("设置写入失败：{error}")))
        })?;
        Ok(json!({ "key": request.key, "value": value }))
    }

    // ===== 装饰器透传（未覆写的方法必须显式委派给内层，否则命中 trait 默认
    // `not_implemented`，令内层已实现命令在真实链路上不可达）。=====

    fn runtimes_list(&self, request: &RuntimesListRequest) -> Result<Value, IpcError> {
        self.inner.runtimes_list(request)
    }

    fn runtime_auth_login(
        &self,
        request: &crate::ipc::dto::RuntimeAuthLoginRequest,
    ) -> Result<Value, IpcError> {
        self.inner.runtime_auth_login(request)
    }

    fn runtime_models_fetch(
        &self,
        request: &crate::ipc::dto::RuntimeModelsFetchRequest,
    ) -> Result<Value, IpcError> {
        self.inner.runtime_models_fetch(request)
    }

    fn health(&self) -> Result<Value, IpcError> {
        self.inner.health()
    }

    fn queue_list(&self, request: &QueueListRequest) -> Result<Value, IpcError> {
        self.inner.queue_list(request)
    }

    fn session_list(&self, request: &SessionListRequest) -> Result<Value, IpcError> {
        self.inner.session_list(request)
    }

    fn session_create(&self, request: &SessionCreateRequest) -> Result<Value, IpcError> {
        self.inner.session_create(request)
    }

    fn session_send(&self, request: &SessionSendRequest) -> Result<Value, IpcError> {
        self.inner.session_send(request)
    }

    fn session_interrupt(&self, request: &SessionIdRequest) -> Result<Value, IpcError> {
        self.inner.session_interrupt(request)
    }

    fn session_dispose(&self, request: &SessionIdRequest) -> Result<Value, IpcError> {
        self.inner.session_dispose(request)
    }

    fn messages_page(&self, request: &MessagesPageRequest) -> Result<Value, IpcError> {
        self.inner.messages_page(request)
    }

    fn permissions_pending(&self, request: &PermissionsPendingRequest) -> Result<Value, IpcError> {
        self.inner.permissions_pending(request)
    }

    fn permission_resolve(&self, request: &PermissionResolveRequest) -> Result<Value, IpcError> {
        self.inner.permission_resolve(request)
    }

    fn backup_create(
        &self,
        request: &BackupCreateRequest,
        canonical_target_dir: Option<&Path>,
    ) -> Result<Value, IpcError> {
        self.inner.backup_create(request, canonical_target_dir)
    }

    fn backup_restore(
        &self,
        request: &BackupRestoreRequest,
        canonical_external_path: Option<&Path>,
    ) -> Result<Value, IpcError> {
        self.inner.backup_restore(request, canonical_external_path)
    }

    fn app_restart(&self, request: &AppRestartRequest) -> Result<Value, IpcError> {
        self.inner.app_restart(request)
    }

    fn run_retry(&self, request: &RunRetryRequest) -> Result<Value, IpcError> {
        self.inner.run_retry(request)
    }

    fn runtime_retry(&self, request: &RuntimeRetryRequest) -> Result<Value, IpcError> {
        self.inner.runtime_retry(request)
    }

    fn runtime_enable(&self, request: &RuntimeEnableRequest) -> Result<Value, IpcError> {
        self.inner.runtime_enable(request)
    }

    fn workspace_set(
        &self,
        request: &WorkspaceSetRequest,
        canonical_root_path: Option<&Path>,
    ) -> Result<Value, IpcError> {
        self.inner.workspace_set(request, canonical_root_path)
    }

    /// M5-05：单会话导出（透传内层归档后端）。
    fn session_export(
        &self,
        request: &SessionExportRequest,
        canonical_target_dir: Option<&Path>,
    ) -> Result<Value, IpcError> {
        self.inner.session_export(request, canonical_target_dir)
    }

    /// M5-05：全库归档导出（透传内层归档后端）。
    fn archive_export(
        &self,
        request: &ArchiveExportRequest,
        canonical_target_dir: Option<&Path>,
    ) -> Result<Value, IpcError> {
        self.inner.archive_export(request, canonical_target_dir)
    }

    /// M9-12：审计查询/导出由内层 `ArchiveControlBackend` 实现，诊断装饰器必须
    /// 显式透传（与 `session_export`/`archive_export` 同口径）。
    fn audit_query(&self, request: &AuditQueryRequest) -> Result<Value, IpcError> {
        self.inner.audit_query(request)
    }

    fn audit_export(
        &self,
        request: &AuditExportRequest,
        canonical_target_dir: Option<&Path>,
    ) -> Result<Value, IpcError> {
        self.inner.audit_export(request, canonical_target_dir)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn validate(key: &str, value: &Value) -> Result<(), IpcError> {
        DiagnosticsControlBackend::validate_setting_value(key, value)
    }

    #[test]
    fn p1_settings_keys_are_registered_with_defaults() {
        // ADR-018 附录 A-6 + ADR-028 v0.9 + ADR-036：11 个登记键均有非 Null 缺省值，
        // 且类型与登记一致。
        for key in crate::ipc::dto::SETTINGS_KEY_ALLOWLIST {
            let default = default_setting_value(key);
            assert!(!default.is_null(), "登记键 {key} 缺少缺省值");
            assert!(
                validate(key, &default).is_ok(),
                "登记键 {key} 的缺省值必须通过类型校验"
            );
        }
        assert_eq!(
            crate::ipc::dto::SETTINGS_KEY_ALLOWLIST.len(),
            14,
            "ADR-048 后设置键共 14 个（新增 `enable_session_bot_delegation`、`ssh.servers`、`extensions.catalog_url`）"
        );
    }

    #[test]
    fn p1_settings_value_types_are_enforced() {
        // 布尔键：非布尔 → invalid_type。
        let error = validate(BACKUP_AUTO_ENABLED_KEY, &json!("true")).expect_err("字符串不是布尔");
        assert_eq!(error.code, IpcErrorCode::InvalidType);

        // 频率枚举：非法值 → invalid_enum。
        let error = validate(BACKUP_AUTO_FREQUENCY_KEY, &json!("monthly")).expect_err("非法频率");
        assert_eq!(error.code, IpcErrorCode::InvalidEnum);
        assert!(validate(BACKUP_AUTO_FREQUENCY_KEY, &json!("weekly")).is_ok());

        // 整数区间：越界 → out_of_range；浮点 → invalid_type。
        let error = validate(BACKUP_AUTO_RETENTION_KEY, &json!(0)).expect_err("保留份数下限 1");
        assert_eq!(error.code, IpcErrorCode::OutOfRange);
        let error = validate(EVENTS_RETENTION_DAYS_KEY, &json!(400)).expect_err("保留窗口上限 365");
        assert_eq!(error.code, IpcErrorCode::OutOfRange);
        let error = validate(EVENTS_RETENTION_DAYS_KEY, &json!(30.5)).expect_err("非整数");
        assert_eq!(error.code, IpcErrorCode::InvalidType);

        // 布局 JSON：非对象/非法 JSON → invalid_value。
        assert!(validate(UI_LAYOUT_KEY, &json!("{}")).is_ok());
        assert!(validate(UI_LAYOUT_KEY, &json!(r#"{"left":240}"#)).is_ok());
        let error = validate(UI_LAYOUT_KEY, &json!("[]")).expect_err("必须为对象");
        assert_eq!(error.code, IpcErrorCode::InvalidValue);
        let error = validate(UI_LAYOUT_KEY, &json!("{")).expect_err("非法 JSON");
        assert_eq!(error.code, IpcErrorCode::InvalidValue);

        // ADR-028 v0.9：全局供应商记忆（对象字符串；损坏/非对象拒绝）。
        assert!(validate(
            UI_PROVIDER_SELECTION_KEY,
            &json!(r#"{"claude-code":"01J0000000000000000000P01"}"#)
        )
        .is_ok());
        let error = validate(UI_PROVIDER_SELECTION_KEY, &json!("[]")).expect_err("必须为对象");
        assert_eq!(error.code, IpcErrorCode::InvalidValue);
        let error = validate(UI_PROVIDER_SELECTION_KEY, &json!("{")).expect_err("非法 JSON");
        assert_eq!(error.code, IpcErrorCode::InvalidValue);

        // M10-06/ADR-036：语言/主题枚举（缺省 system；未知值/超长 → invalid_enum）。
        assert_eq!(default_setting_value(UI_LOCALE_KEY), json!("system"));
        assert_eq!(default_setting_value(UI_THEME_KEY), json!("system"));
        for locale in ["system", "zh-CN", "en-US"] {
            assert!(validate(UI_LOCALE_KEY, &json!(locale)).is_ok());
        }
        let error = validate(UI_LOCALE_KEY, &json!("fr-FR")).expect_err("未知语言");
        assert_eq!(error.code, IpcErrorCode::InvalidEnum);
        let error = validate(UI_LOCALE_KEY, &json!(42)).expect_err("非字符串");
        assert_eq!(error.code, IpcErrorCode::InvalidEnum);
        let error = validate(UI_LOCALE_KEY, &json!("zh-CN-extra-long-locale-tag"))
            .expect_err("超过 32 字节");
        assert_eq!(error.code, IpcErrorCode::InvalidEnum);
        for theme in ["system", "light", "dark"] {
            assert!(validate(UI_THEME_KEY, &json!(theme)).is_ok());
        }
        let error = validate(UI_THEME_KEY, &json!("sepia")).expect_err("未知主题");
        assert_eq!(error.code, IpcErrorCode::InvalidEnum);
    }
}
