//! 归档导出与保留清理命令后端（M5-05 / M5-04 / M6-03；设计 D13、ADR-021/ADR-023、
//! ADR-018 命令登记）。
//!
//! 覆盖：
//! - `session_export`：单会话 JSONL（`sessions` 行 + `messages` 终稿 + 该会话 `events`
//!   按 `seq` 升序）+ manifest；外部目标目录（系统选择器 canonicalize）或默认
//!   `archives/`；空间护栏与 M3-04 同口径；脱敏 0 命中；原子写（临时文件 + rename）；
//! - `archive_export`：全库归档（`sessions`/`messages`/`events` 全量 + `runs` 摘要）
//!   + manifest；= 容量「一键归档」（UI-UX §8#16，锚点 `archive`）；
//! - `audit_query` / `audit_export`（M6-03/ADR-023）：审计过滤查询（分页、稳定排序）
//!   与 JSONL 导出（kind=`audit`；外部路径 + 空间检查 + 脱敏 + 原子写）；
//! - 保留策略任务（[`RetentionTask`]）接线：`backup_list.retention` 段、诊断包
//!   `retention`/`export` 段（ADR-021 附录 A-3 指标）、后台调度器启动/停止；
//! - 审计（ADR-023 附录 A-1）：`session.exported` / `archive.exported`（actor=user）；
//!   审计导出自身不写入新审计动作（动作台账唯一，ADR-023 A-1 未登记该动作）。
//!
//! 桥接口径与 `backup_control` 一致：async 存储操作 spawn 到核心运行时 +
//! `std::sync::mpsc` 同步等待（不阻塞运行时线程）。

use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use aether_control::SharedClock;
use aether_security::Redactor;
use aether_store::archive::{
    export_audit_archive, export_full_archive_generation, export_session_archive_generation,
    ArchiveReport,
};
use aether_store::backup::required_space_bytes;
use aether_store::{AuditLogRecord, ReadPool, StoreCommand, StoreError, WriteQueue};
use serde_json::{json, Value};

use crate::backup_control::{file_len, wal_path, NativeSpaceProbe, SpaceProbe};
use crate::ipc::backend::IpcBackend;
use crate::ipc::cursor;
use crate::ipc::dto::{
    AppRestartRequest, ArchiveExportRequest, ArtifactAddRequest, ArtifactRemoveRequest,
    ArtifactsListRequest, AuditExportRequest, AuditQueryRequest, BackupCreateRequest,
    BackupRestoreRequest, ExportDiagnosticsRequest, MessagesPageRequest, PermissionResolveRequest,
    PermissionsPendingRequest, ProviderCreateRequest, ProviderDeleteRequest,
    ProviderModelAddRequest, ProviderModelToggleRequest, ProviderModelsFetchRequest,
    ProviderTestRequest, ProviderToggleRequest, ProviderUpdateRequest, ProvidersListRequest,
    QueueListRequest, RunRetryRequest, RuntimeEnableRequest, RuntimeRetryRequest,
    RuntimesListRequest, SessionCreateRequest, SessionExportRequest, SessionIdRequest,
    SessionListRequest, SessionSendRequest, SettingsGetRequest, SettingsSetRequest,
    WorkspaceSetRequest,
};
use crate::ipc::error::{IpcError, IpcErrorCode};
use crate::ipc::path::ArtifactPath;
use crate::retention::{RetentionDeps, RetentionTask, RetentionThresholds};

/// 归档导出命令硬超时（大库流式写出预算）。
pub const ARCHIVE_COMMAND_TIMEOUT: Duration = Duration::from_secs(300);
/// 审计动作：全库归档导出（ADR-023 附录 A-1）。
pub const AUDIT_ACTION_ARCHIVE_EXPORTED: &str = "archive.exported";
/// 审计动作：单会话导出（ADR-023 附录 A-1）。
pub const AUDIT_ACTION_SESSION_EXPORTED: &str = "session.exported";

/// 最近一次导出指标（ADR-021 附录 A-3：`export.rows`/`export.bytes`/`export.sha256_ok`）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExportMetrics {
    pub at_ms: i64,
    pub source: String,
    pub rows: u64,
    pub bytes: u64,
    pub sha256_ok: bool,
    pub path: PathBuf,
}

/// 归档/保留命令后端（装饰器：其余命令透传内层）。
pub struct ArchiveControlBackend {
    inner: Arc<dyn IpcBackend>,
    data_dir: PathBuf,
    reads: Option<ReadPool>,
    write: Option<WriteQueue>,
    handle: tokio::runtime::Handle,
    timeout: Duration,
    space: Arc<dyn SpaceProbe>,
    clock: SharedClock,
    retention: Option<Arc<RetentionTask>>,
    export_metrics: Arc<Mutex<Option<ExportMetrics>>>,
}

impl ArchiveControlBackend {
    /// 组装（`reads` + `write` 均就绪时接线保留任务；降级启动为 `None`）。
    pub fn new(
        inner: Arc<dyn IpcBackend>,
        data_dir: PathBuf,
        reads: Option<ReadPool>,
        write: Option<WriteQueue>,
        handle: tokio::runtime::Handle,
        clock: SharedClock,
        maintenance: Option<Arc<crate::ipc::MaintenanceCell>>,
    ) -> Self {
        let retention = match (reads.clone(), write.clone()) {
            (Some(reads), Some(write)) => Some(Arc::new(RetentionTask::new(RetentionDeps {
                data_dir: data_dir.clone(),
                reads,
                write,
                clock: clock.clone(),
                thresholds: RetentionThresholds::from_env(),
                maintenance,
                space: Arc::new(crate::backup_control::NativeSpaceProbe),
            }))),
            _ => None,
        };
        Self {
            inner,
            data_dir,
            reads,
            write,
            handle,
            timeout: ARCHIVE_COMMAND_TIMEOUT,
            space: Arc::new(NativeSpaceProbe),
            clock,
            retention,
            export_metrics: Arc::new(Mutex::new(None)),
        }
    }

    /// 注入空间探针（测试/故障注入：覆盖「空间不足/不可写」分支）。
    #[must_use]
    pub fn with_space_probe(mut self, space: Arc<dyn SpaceProbe>) -> Self {
        self.space = space;
        self
    }

    /// 注入保留阈值（测试/演练参数化；容量两档 + 增长档）。
    #[must_use]
    pub fn with_retention_thresholds(self, thresholds: RetentionThresholds) -> Self {
        if let Some(retention) = &self.retention {
            retention.set_thresholds(thresholds);
        }
        self
    }

    /// 保留任务句柄（测试驱动 `tick`/`run_once`；生产由组合根启动）。
    pub fn retention_task(&self) -> Option<Arc<RetentionTask>> {
        self.retention.clone()
    }

    /// 启动保留下后台调度器（不阻塞主流程；`None` = 未接线）。
    pub fn spawn_retention(
        self: &Arc<Self>,
        handle: &tokio::runtime::Handle,
    ) -> Option<tokio::task::JoinHandle<()>> {
        self.retention
            .as_ref()
            .map(|retention| retention.spawn(handle))
    }

    /// 默认归档目录（数据目录 `archives/`；ADR-021 实现要点 3）。
    pub fn default_archive_dir(&self) -> PathBuf {
        self.data_dir.join("archives")
    }

    fn db_path(&self) -> PathBuf {
        aether_store::read_layout(&self.data_dir)
            .map(|layout| layout.main_db().to_path_buf())
            .unwrap_or_else(|_| self.data_dir.join("aether.db"))
    }

    fn live_bytes(&self) -> u64 {
        aether_store::read_layout(&self.data_dir)
            .map(|layout| aether_store::generation_live_bytes(&layout))
            .unwrap_or_else(|_| {
                file_len(&self.db_path()).saturating_add(file_len(&wal_path(&self.db_path())))
            })
    }

    fn reads_required(&self) -> Result<ReadPool, IpcError> {
        self.reads.clone().ok_or_else(|| {
            IpcError::core_not_ready("归档后端未接线：read 连接池不可用（启动失败或未完成）")
        })
    }

    fn lock_export_metrics(&self) -> MutexGuard<'_, Option<ExportMetrics>> {
        match self.export_metrics.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        }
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
                "归档命令超时（>{:?}，核心未在预算内返回）",
                self.timeout
            ))
        })?
    }

    /// 目标目录解析：外部（选择器 canonicalize）或默认 `archives/`；空间护栏
    /// （可写 + 可用 ≥ 当前 `db+wal` ×1.2，M3-04 同口径）。
    fn prepare_target(&self, canonical_target_dir: Option<&Path>) -> Result<PathBuf, IpcError> {
        let target = match canonical_target_dir {
            Some(dir) => dir.to_path_buf(),
            None => {
                let dir = self.default_archive_dir();
                std::fs::create_dir_all(&dir).map_err(|error| {
                    IpcError::internal(format!(
                        "创建默认归档目录失败（{}）：{error}",
                        dir.display()
                    ))
                })?;
                dir
            }
        };
        self.space.ensure_writable(&target).map_err(|message| {
            IpcError::invalid_value(format!("{message}（archive_target_not_writable）"))
        })?;
        let db = self.db_path();
        let _ = db;
        let required = required_space_bytes(self.live_bytes(), 0);
        let available = self.space.available_bytes(&target).map_err(|message| {
            IpcError::invalid_value(format!(
                "目标空间探测失败（archive_space_unknown）：{message}"
            ))
        })?;
        if available < required {
            return Err(IpcError::invalid_value(format!(
                "目标可用空间不足（archive_space_insufficient）：可用 {available} 字节 < 需求 {required} 字节（当前 db+wal 的 1.2 倍）；请选择空间充足的目录"
            )));
        }
        Ok(target)
    }

    /// 审计（写队列不可用（降级）时跳过；导出主路径不受影响）。
    fn write_audit(&self, action: &str, result: &str, resource: Option<&Path>, detail: &str) {
        let Some(write) = self.write.clone() else {
            return;
        };
        let record = AuditLogRecord {
            id: ulid::Ulid::new().to_string(),
            session_id: None,
            runtime_id: None,
            actor: "user".to_owned(),
            action: action.to_owned(),
            resource: resource.map(|path| path.to_string_lossy().to_string()),
            detail: Some(detail.to_owned()),
            result: Some(result.to_owned()),
            ts: self.clock.now_ms(),
        };
        if let Err(error) = self.call(async move {
            write
                .execute(StoreCommand::InsertAudit { record })
                .await
                .map(|_| ())
                .map_err(|error| IpcError::internal(format!("导出审计写入失败：{error}")))
        }) {
            tracing::warn!(error = %error, "导出审计写入失败（不阻断导出结果）");
        }
    }

    /// 记录最近导出指标（诊断包 `export` 段；ADR-021 附录 A-3）。
    fn record_export_metrics(&self, report: &ArchiveReport) {
        let mut slot = self.lock_export_metrics();
        *slot = Some(ExportMetrics {
            at_ms: self.clock.now_ms(),
            source: report.source.clone(),
            rows: report.rows,
            bytes: report.bytes,
            sha256_ok: true,
            path: report.path.clone(),
        });
    }

    /// 导出响应（`{ "export": ArchiveReport }`）。
    fn export_response(report: &ArchiveReport) -> Value {
        json!({ "export": report })
    }
}

impl IpcBackend for ArchiveControlBackend {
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

    /// M5-05 `session_export`：单会话 JSONL + manifest（ADR-018 附录 A-1）。
    fn session_export(
        &self,
        request: &SessionExportRequest,
        canonical_target_dir: Option<&Path>,
    ) -> Result<Value, IpcError> {
        let target = match self.prepare_target(canonical_target_dir) {
            Ok(target) => target,
            Err(error) => {
                self.write_audit(
                    AUDIT_ACTION_SESSION_EXPORTED,
                    "failed",
                    None,
                    &error.to_string(),
                );
                return Err(error);
            }
        };
        let session_id = request.session_id.clone();
        let created_at = self.clock.now_ms();
        let target_for_task = target.clone();
        let data_dir = self.data_dir.clone();
        let result: Option<ArchiveReport> = self.call(async move {
            let joined = tokio::task::spawn_blocking(move || {
                let layout =
                    aether_store::read_layout(&data_dir).map_err(|error| StoreError::Internal {
                        reason: format!("generation 布局无效：{error}"),
                    })?;
                let redactor = Redactor::new().map_err(|error| StoreError::Internal {
                    reason: format!("脱敏器初始化失败：{error}"),
                })?;
                let sanitize = |value: &Value| -> Result<String, StoreError> {
                    sanitize_archive_line(&redactor, value)
                };
                export_session_archive_generation(
                    &layout,
                    &target_for_task,
                    &session_id,
                    created_at,
                    &sanitize,
                )
            })
            .await
            .map_err(|error| {
                IpcError::internal(format!("会话导出任务失败（session_export）：{error}"))
            })?;
            joined.map_err(|error| {
                IpcError::internal(format!("会话导出失败（session_export）：{error}"))
            })
        })?;
        match result {
            None => {
                let message = format!("会话不存在（session_not_found）：{}", request.session_id);
                self.write_audit(AUDIT_ACTION_SESSION_EXPORTED, "failed", None, &message);
                Err(IpcError::invalid_value(message))
            }
            Some(report) => {
                self.record_export_metrics(&report);
                self.write_audit(
                    AUDIT_ACTION_SESSION_EXPORTED,
                    "success",
                    Some(&report.path),
                    &format!(
                        "rows={}; bytes={}; sha256={}; session_id={}",
                        report.rows, report.bytes, report.sha256, request.session_id
                    ),
                );
                Ok(Self::export_response(&report))
            }
        }
    }

    /// M5-05 `archive_export`：全库归档（容量「一键归档」，UI-UX §8#16）。
    fn archive_export(
        &self,
        _request: &ArchiveExportRequest,
        canonical_target_dir: Option<&Path>,
    ) -> Result<Value, IpcError> {
        let target = match self.prepare_target(canonical_target_dir) {
            Ok(target) => target,
            Err(error) => {
                self.write_audit(
                    AUDIT_ACTION_ARCHIVE_EXPORTED,
                    "failed",
                    None,
                    &error.to_string(),
                );
                return Err(error);
            }
        };
        let created_at = self.clock.now_ms();
        let target_for_task = target.clone();
        let data_dir = self.data_dir.clone();
        let result = self.call(async move {
            let joined = tokio::task::spawn_blocking(move || {
                let layout =
                    aether_store::read_layout(&data_dir).map_err(|error| StoreError::Internal {
                        reason: format!("generation 布局无效：{error}"),
                    })?;
                let redactor = Redactor::new().map_err(|error| StoreError::Internal {
                    reason: format!("脱敏器初始化失败：{error}"),
                })?;
                let sanitize = |value: &Value| -> Result<String, StoreError> {
                    sanitize_archive_line(&redactor, value)
                };
                export_full_archive_generation(&layout, &target_for_task, created_at, &sanitize)
            })
            .await
            .map_err(|error| {
                IpcError::internal(format!("全库归档任务失败（archive_export）：{error}"))
            })?;
            joined.map_err(|error| {
                IpcError::internal(format!("全库归档失败（archive_export）：{error}"))
            })
        });
        match result {
            Ok(report) => {
                self.record_export_metrics(&report);
                self.write_audit(
                    AUDIT_ACTION_ARCHIVE_EXPORTED,
                    "success",
                    Some(&report.path),
                    &format!(
                        "rows={}; bytes={}; sha256={}",
                        report.rows, report.bytes, report.sha256
                    ),
                );
                Ok(Self::export_response(&report))
            }
            Err(error) => {
                self.write_audit(
                    AUDIT_ACTION_ARCHIVE_EXPORTED,
                    "failed",
                    None,
                    &error.to_string(),
                );
                Err(error)
            }
        }
    }

    /// M6-03/ADR-023：审计查询（过滤 + 分页；`ts DESC, id DESC` 稳定排序）。
    ///
    /// 响应 `{ rows, limit, offset, has_more }`（v0.3 分页设计修订：不提供命中共计数，
    /// 以「多取一行」探测 `has_more`；1e6 行下已过滤分页查询 P95 ≤300ms）。
    fn audit_query(&self, request: &AuditQueryRequest) -> Result<Value, IpcError> {
        let reads = self.reads_required()?;
        // 预算/游标（ADR-018 A-1；ADR-029 §4.1）：`max_bytes` 只影响响应裁剪，
        // `next_cursor` 与 `offset` 互斥（DTO 校验已拒绝同时出现）。
        let max_bytes = cursor::validate_max_bytes(request.max_bytes, "max_bytes")? as usize;
        let filter_hash = request.filter_fingerprint();
        let offset = match &request.next_cursor {
            Some(token) => {
                let (pos, hash) = cursor::decode_cursor(token, cursor::STREAM_AUDIT)?;
                if hash != filter_hash {
                    return Err(IpcError::at_field(
                        IpcErrorCode::InvalidValue,
                        "next_cursor",
                        "游标与当前过滤条件不匹配（过滤字段/limit 已变化），请从首页重新查询",
                    ));
                }
                usize::try_from(pos).map_err(|_| {
                    IpcError::out_of_range("next_cursor", "游标偏移超出本机分页寻址范围")
                })?
            }
            None => usize::try_from(request.offset.unwrap_or(0))
                .map_err(|_| IpcError::out_of_range("offset", "超出本机分页寻址范围"))?,
        };
        let query = request.to_store_query_at(offset)?;
        let result = self.call(async move {
            reads.audit_query(query).await.map_err(|error| {
                IpcError::internal(format!("审计查询失败（audit_query）：{error}"))
            })
        })?;
        let rows: Vec<Value> = result.rows.iter().map(audit_row_value).collect();
        let (rows, truncated) = cursor::fit_budget(rows, max_bytes)?;
        let has_more = result.has_more || truncated;
        let next_cursor = if has_more && !rows.is_empty() {
            let pos = offset.saturating_add(rows.len()) as u64;
            Some(cursor::encode_cursor(
                cursor::STREAM_AUDIT,
                pos,
                &filter_hash,
            ))
        } else {
            None
        };
        let mut response = json!({
            "rows": rows,
            "limit": result.limit,
            "offset": offset,
            "has_more": has_more,
        });
        if let Some(next_cursor) = next_cursor {
            if let Some(object) = response.as_object_mut() {
                object.insert("next_cursor".to_owned(), Value::from(next_cursor));
            }
        }
        Ok(response)
    }

    /// M6-03/ADR-023：审计导出（JSONL + manifest；kind=`audit`）。
    ///
    /// 外部路径 + 空间护栏复用 `prepare_target`（与 `session_export` 同口径）；
    /// 脱敏与 0 命中守门复用 [`sanitize_archive_line`]；原子写（中断不留半成品）。
    fn audit_export(
        &self,
        request: &AuditExportRequest,
        canonical_target_dir: Option<&Path>,
    ) -> Result<Value, IpcError> {
        let reads = self.reads_required()?;
        let target = self.prepare_target(canonical_target_dir)?;
        let query = request.to_store_query();
        let created_at = self.clock.now_ms();
        let target_for_task = target.clone();
        let report = self.call(async move {
            reads
                .with_connection(move |connection| {
                    let redactor = Redactor::new().map_err(|error| StoreError::Internal {
                        reason: format!("脱敏器初始化失败：{error}"),
                    })?;
                    let sanitize = |value: &Value| -> Result<String, StoreError> {
                        sanitize_archive_line(&redactor, value)
                    };
                    export_audit_archive(
                        connection,
                        &target_for_task,
                        &query,
                        created_at,
                        &sanitize,
                    )
                })
                .await
                .map_err(|error| {
                    IpcError::internal(format!("审计导出失败（audit_export）：{error}"))
                })
        })?;
        self.record_export_metrics(&report);
        Ok(Self::export_response(&report))
    }

    /// 保留任务状态（内部接线，非 IPC 命令；诊断包 `retention` 段）。
    fn retention_status(&self) -> Result<Option<Value>, IpcError> {
        match &self.retention {
            Some(retention) => {
                let retention = Arc::clone(retention);
                self.call(async move { retention.status().await }).map(Some)
            }
            None => Ok(None),
        }
    }

    /// `backup_list` 增量：保留策略段（`retention`；UI 状态与阈值联动展示）。
    fn backup_list(&self) -> Result<Value, IpcError> {
        let mut value = self.inner.backup_list()?;
        if let Some(retention) = self.retention_status()? {
            if let Some(object) = value.as_object_mut() {
                object.insert("retention".to_owned(), retention);
            }
        }
        Ok(value)
    }

    /// 诊断包 `export` 段投影（ADR-021 附录 A-3 指标；内部接线）。
    fn export_metrics_status(&self) -> Result<Option<Value>, IpcError> {
        let slot = self.lock_export_metrics();
        Ok(slot.as_ref().map(|metrics| {
            json!({
                "at": metrics.at_ms,
                "source": metrics.source,
                "rows": metrics.rows,
                "bytes": metrics.bytes,
                "sha256_ok": metrics.sha256_ok,
                "path": metrics.path.to_string_lossy(),
            })
        }))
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

    fn settings_get(&self, request: &SettingsGetRequest) -> Result<Value, IpcError> {
        self.inner.settings_get(request)
    }

    fn settings_set(&self, request: &SettingsSetRequest) -> Result<Value, IpcError> {
        self.inner.settings_set(request)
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

    fn backup_auto_status(&self) -> Result<Option<Value>, IpcError> {
        self.inner.backup_auto_status()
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

    fn artifacts_list(&self, request: &ArtifactsListRequest) -> Result<Value, IpcError> {
        self.inner.artifacts_list(request)
    }

    fn artifact_add(
        &self,
        request: &ArtifactAddRequest,
        resolved: &ArtifactPath,
    ) -> Result<Value, IpcError> {
        self.inner.artifact_add(request, resolved)
    }

    fn artifact_remove(&self, request: &ArtifactRemoveRequest) -> Result<Value, IpcError> {
        self.inner.artifact_remove(request)
    }

    fn providers_list(&self, request: &ProvidersListRequest) -> Result<Value, IpcError> {
        self.inner.providers_list(request)
    }

    fn provider_create(&self, request: &ProviderCreateRequest) -> Result<Value, IpcError> {
        self.inner.provider_create(request)
    }

    fn provider_update(&self, request: &ProviderUpdateRequest) -> Result<Value, IpcError> {
        self.inner.provider_update(request)
    }

    fn provider_delete(&self, request: &ProviderDeleteRequest) -> Result<Value, IpcError> {
        self.inner.provider_delete(request)
    }

    fn provider_toggle(&self, request: &ProviderToggleRequest) -> Result<Value, IpcError> {
        self.inner.provider_toggle(request)
    }

    fn provider_model_add(&self, request: &ProviderModelAddRequest) -> Result<Value, IpcError> {
        self.inner.provider_model_add(request)
    }

    fn provider_model_toggle(
        &self,
        request: &ProviderModelToggleRequest,
    ) -> Result<Value, IpcError> {
        self.inner.provider_model_toggle(request)
    }

    fn provider_test(&self, request: &ProviderTestRequest) -> Result<Value, IpcError> {
        self.inner.provider_test(request)
    }

    fn provider_models_fetch(
        &self,
        request: &ProviderModelsFetchRequest,
    ) -> Result<Value, IpcError> {
        self.inner.provider_models_fetch(request)
    }

    fn export_diagnostics(
        &self,
        request: &ExportDiagnosticsRequest,
        canonical_target_dir: &Path,
    ) -> Result<Value, IpcError> {
        self.inner.export_diagnostics(request, canonical_target_dir)
    }
}

/// 审计行 → `audit_query` 响应 JSON（`detail` 为库内文本，原样返回；
/// 契约与 `audit_log` 表列一一对应）。
fn audit_row_value(record: &AuditLogRecord) -> Value {
    json!({
        "id": record.id,
        "session_id": record.session_id,
        "runtime_id": record.runtime_id,
        "actor": record.actor,
        "action": record.action,
        "resource": record.resource,
        "detail": record.detail,
        "result": record.result,
        "ts": record.ts,
    })
}

/// 归档行脱敏 + 0 命中守门（D10；与诊断包同一实现）。
fn sanitize_archive_line(redactor: &Redactor, value: &Value) -> Result<String, StoreError> {
    let redacted = redactor.redact_json(value);
    let line = serde_json::to_string(&redacted).map_err(|error| StoreError::Internal {
        reason: format!("归档行序列化失败：{error}"),
    })?;
    if !redactor.is_clean(&line) {
        return Err(StoreError::Internal {
            reason: "归档行脱敏后仍命中密钥模式，已拒绝写出（D10）".to_owned(),
        });
    }
    Ok(line)
}
