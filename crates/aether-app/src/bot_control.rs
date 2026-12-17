//! Bot 命令后端（ADR-047 §5/§6；WBS T3-5）。
//!
//! 覆盖 Bot 生命周期、记忆编辑器、两阶段导入导出与运行时工具目录：
//! - `bots_list` / `bot_save` / `bot_duplicate`；
//! - `bot_archive` / `bot_restore` / `bot_delete`（内置保护 + 归档软删 + 名称确认）；
//! - `bot.memory.get` / `bot.memory.update` / `bot.memory.undo`（8 KiB + 乐观锁）；
//! - `bot.export` / `bot.import.preview` / `bot.import.confirm`；
//! - `runtime.list_tools`（静态目录 + 隔离分级；离线缓存由调用方 UI 保留）。
//!
//! 所有写路径经单写队列（[`WriteQueue::execute`]）；Bot 记忆文件写入经
//! [`BotMemoryStore`] 的按 Bot 串行队列。命令层已完成严格参数校验。

use std::collections::{BTreeMap, BTreeSet};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::str::FromStr;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use aether_adapters::supervisor::Supervisor;
use aether_core::{
    Bot, BotCallSource, BotExecutionTarget, BotId, BotModelFallback, BotPermission,
    PermissionDecision, RuntimeStatus, BOT_DELEGATE_LIMIT_DEFAULT, BOT_MEMORY_MAX_BYTES,
};
use aether_security::bot_gate;
use aether_store::{AuditLogRecord, ReadPool, StoreCommand, StoreOutcome, WriteQueue};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::bot_memory::{BotMemoryError, BotMemoryStore};
use crate::ipc::dto::{
    BotDeleteRequest, BotDuplicateRequest, BotIdRequest, BotImportRequest, BotMemoryGetRequest,
    BotMemoryUndoRequest, BotMemoryUpdateRequest, BotModelFallbackDto, BotPermissionDto,
    BotSaveRequest, BotsListRequest, RuntimeListToolsRequest, SSH_SERVERS_KEY,
};
use crate::ipc::error::IpcError;
use crate::ssh_control::StoredSshServer;

/// Bot 命令硬超时（本地存储/文件读写；无网络路径）。
pub const BOT_COMMAND_TIMEOUT: Duration = Duration::from_secs(10);

/// `.bot.json` 格式版本（ADR-047 §5-1）。
pub const BOT_EXPORT_SCHEMA_VERSION: i64 = 1;

/// 运行时可用性探针（启动装配注入；默认乐观=已安装）。
pub trait BotRuntimeProbe: Send + Sync {
    fn runtime_installed(&self, runtime_id: &str) -> bool;
    fn runtime_ready(&self, runtime_id: &str) -> bool;
    fn model_available(&self, runtime_id: &str, model_id: &str) -> bool;
}

#[derive(Debug, Default)]
struct AssumeInstalled;

/// 生产探针：Runtime 是否注册/可用直接读监督器快照（模型可用性由导入预览
/// 的 provider 目录决定，未接线时按可用处理）。
#[derive(Clone)]
pub struct SupervisorRuntimeProbe {
    supervisor: std::sync::Arc<Supervisor>,
}

impl SupervisorRuntimeProbe {
    pub fn new(supervisor: std::sync::Arc<Supervisor>) -> Self {
        Self { supervisor }
    }
}

impl BotRuntimeProbe for SupervisorRuntimeProbe {
    fn runtime_installed(&self, runtime_id: &str) -> bool {
        self.supervisor.get(runtime_id).is_some()
    }

    fn runtime_ready(&self, runtime_id: &str) -> bool {
        self.supervisor
            .get(runtime_id)
            .map(|runtime| runtime.summary_snapshot().0 == RuntimeStatus::Ready)
            .unwrap_or(false)
    }

    fn model_available(&self, _runtime_id: &str, _model_id: &str) -> bool {
        true
    }
}

impl BotRuntimeProbe for AssumeInstalled {
    fn runtime_installed(&self, runtime_id: &str) -> bool {
        !runtime_id.is_empty()
    }

    fn runtime_ready(&self, runtime_id: &str) -> bool {
        !runtime_id.is_empty()
    }

    fn model_available(&self, _runtime_id: &str, _model_id: &str) -> bool {
        true
    }
}

/// `.bot.json`（导出脱敏 / 导入解析）。
///
/// **严格剥离**：API 凭据、历史会话 ID、`memory.md` 内容均不在格式内。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BotExportFile {
    #[serde(default = "default_schema_version")]
    pub schema_version: i64,
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avatar_ref: Option<String>,
    pub runtime_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub execution_target: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub execution_server_id: Option<String>,
    /// 兼容旧 `.bot.json` 字段（只识别不导出；旧 workspace 目标已不再支持）。
    #[serde(default, skip_serializing)]
    pub execution_workspace_id: Option<String>,
    #[serde(default)]
    pub model_id: Option<String>,
    #[serde(default)]
    pub thinking_depth: Option<u8>,
    #[serde(default)]
    pub model_fallback: Vec<BotModelFallbackDto>,
    #[serde(default)]
    pub system_prompt: String,
    #[serde(default)]
    pub permission: BotPermissionDto,
    #[serde(default)]
    pub tool_allowlist: Vec<String>,
    #[serde(default = "default_delegate_limit")]
    pub delegate_limit: u32,
    #[serde(default = "default_accepts_from")]
    pub accepts_from: Vec<String>,
    #[serde(default = "default_memory_enabled")]
    pub memory_enabled: bool,
}

const fn default_schema_version() -> i64 {
    BOT_EXPORT_SCHEMA_VERSION
}

const fn default_delegate_limit() -> u32 {
    BOT_DELEGATE_LIMIT_DEFAULT
}

fn default_accepts_from() -> Vec<String> {
    vec![
        BotCallSource::GeneralAssistant.as_str().to_owned(),
        BotCallSource::Workflow.as_str().to_owned(),
    ]
}

const fn default_memory_enabled() -> bool {
    true
}

/// Bot 命令执行体（由 [`crate::session_backend::SessionBackend`] 持有并转发）。
#[derive(Clone)]
pub struct BotControl {
    reads: ReadPool,
    write: WriteQueue,
    memory: BotMemoryStore,
    data_dir: PathBuf,
    handle: tokio::runtime::Handle,
    timeout: Duration,
    probe: Arc<dyn BotRuntimeProbe>,
    /// 进程内活跃 Run（物理删除前校验；工作流/派遣内核登记）。
    active_runs: Arc<Mutex<BTreeSet<String>>>,
}

impl BotControl {
    pub fn new(
        reads: ReadPool,
        write: WriteQueue,
        data_dir: PathBuf,
        handle: tokio::runtime::Handle,
    ) -> Self {
        Self {
            reads,
            write,
            memory: BotMemoryStore::new(&data_dir),
            data_dir,
            handle,
            timeout: BOT_COMMAND_TIMEOUT,
            probe: Arc::new(AssumeInstalled),
            active_runs: Arc::new(Mutex::new(BTreeSet::new())),
        }
    }

    /// 注入运行时可用性探针（生产：监督器快照 + 供应商模型目录）。
    #[must_use]
    pub fn with_runtime_probe(mut self, probe: Arc<dyn BotRuntimeProbe>) -> Self {
        self.probe = probe;
        self
    }

    /// 覆盖命令超时（测试/故障注入）。
    #[must_use]
    pub fn with_timeout(mut self, timeout: Duration) -> Self {
        self.timeout = timeout;
        self
    }

    /// 登记活跃 Run（`bot_id`）；返回 false 表示已存在。
    pub fn mark_active(&self, bot_id: &str) -> bool {
        let mut active = self
            .active_runs
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        active.insert(bot_id.to_owned())
    }

    /// 注销活跃 Run。
    pub fn mark_inactive(&self, bot_id: &str) {
        let mut active = self
            .active_runs
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        active.remove(bot_id);
    }

    /// 当前是否有该 Bot 的活跃 Run。
    pub fn has_active_run(&self, bot_id: &str) -> bool {
        self.active_runs
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .contains(bot_id)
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
                "Bot 命令超时（>{:?}，核心未在预算内返回）",
                self.timeout
            ))
        })?
    }

    /// `bots_list`：Bot 清单（可选包含归档；含可用性/隔离等级）。
    pub fn bots_list(&self, request: &BotsListRequest) -> Result<Value, IpcError> {
        let reads = self.reads.clone();
        let probe = Arc::clone(&self.probe);
        let include_archived = request.include_archived.unwrap_or(false);
        self.call(async move {
            let bots = reads
                .bots(include_archived)
                .await
                .map_err(|error| IpcError::internal(format!("Bot 清单读取失败：{error}")))?;
            let items: Vec<Value> = bots
                .iter()
                .map(|bot| bot_json(bot, probe.as_ref()))
                .collect();
            Ok(json!({ "bots": items }))
        })
    }

    /// `bot_save`：创建或更新 Bot。
    pub fn bot_save(&self, request: &BotSaveRequest) -> Result<Value, IpcError> {
        let reads = self.reads.clone();
        let write = self.write.clone();
        let probe = Arc::clone(&self.probe);
        let request = request.clone();
        self.call(async move {
            let now = now_ms();
            let existing = match &request.bot_id {
                Some(bot_id) => {
                    let id = BotId::new(bot_id.clone())
                        .map_err(|error| IpcError::internal(format!("bot_id 非法：{error}")))?;
                    Some(
                        reads
                            .bot(&id)
                            .await
                            .map_err(|error| IpcError::internal(format!("Bot 读取失败：{error}")))?
                            .ok_or_else(|| IpcError::bot_not_found(bot_id))?,
                    )
                }
                None => None,
            };
            let bot = merge_bot(existing.as_ref(), &request, now)?;
            validate_bot_target_server(&reads, &bot).await?;
            let outcome = match existing {
                Some(_) => write
                    .execute(StoreCommand::UpdateBot { bot: bot.clone() })
                    .await
                    .map_err(|error| IpcError::internal(format!("Bot 更新失败：{error}")))?,
                None => write
                    .execute(StoreCommand::InsertBot { bot: bot.clone() })
                    .await
                    .map_err(|error| IpcError::internal(format!("Bot 落库失败：{error}")))?,
            };
            let action = if existing.is_some() {
                "bot.updated"
            } else {
                "bot.created"
            };
            ensure_applied(outcome, action)?;
            insert_bot_audit(
                &write,
                action,
                bot.id.as_str(),
                action.trim_start_matches("bot."),
                json!({
                    "name": bot.name,
                    "runtime_id": bot.runtime_id,
                    "is_builtin": bot.is_builtin,
                    "tool_allowlist": bot.tool_allowlist,
                }),
            )
            .await?;
            Ok(bot_json(&bot, probe.as_ref()))
        })
    }

    /// `bot_duplicate`：克隆配置（不复制记忆；内置标记清除）。
    pub fn bot_duplicate(&self, request: &BotDuplicateRequest) -> Result<Value, IpcError> {
        let reads = self.reads.clone();
        let write = self.write.clone();
        let probe = Arc::clone(&self.probe);
        let bot_id = request.bot_id.clone();
        let new_name = request.new_name.clone();
        self.call(async move {
            let id = BotId::new(bot_id.clone())
                .map_err(|error| IpcError::internal(format!("bot_id 非法：{error}")))?;
            let source = reads
                .bot(&id)
                .await
                .map_err(|error| IpcError::internal(format!("Bot 读取失败：{error}")))?
                .ok_or_else(|| IpcError::bot_not_found(&bot_id))?;
            let existing_names = bot_names(reads.clone()).await?;
            let requested = new_name.unwrap_or_else(|| format!("{} (克隆)", source.name));
            let name = unique_bot_name(&requested, &existing_names);
            let now = now_ms();
            let bot = Bot {
                id: BotId::new(ulid::Ulid::new().to_string())
                    .map_err(|error| IpcError::internal(format!("bot_id 生成失败：{error}")))?,
                name,
                description: source.description,
                avatar_ref: source.avatar_ref,
                runtime_id: source.runtime_id,
                execution_target: source.execution_target,
                execution_server_id: source.execution_server_id,
                model_id: source.model_id,
                thinking_depth: source.thinking_depth,
                model_fallback: source.model_fallback,
                permission: source.permission,
                tool_allowlist: source.tool_allowlist,
                delegate_limit: source.delegate_limit,
                accepts_from: source.accepts_from,
                can_delegate_to: Vec::new(),
                memory_enabled: source.memory_enabled,
                archived_at: None,
                system_prompt: source.system_prompt,
                is_builtin: false,
                created_at: now,
                updated_at: now,
            };
            let outcome = write
                .execute(StoreCommand::InsertBot { bot: bot.clone() })
                .await
                .map_err(|error| IpcError::internal(format!("Bot 克隆失败：{error}")))?;
            ensure_applied(outcome, "bot.duplicated")?;
            insert_bot_audit(
                &write,
                "bot.created",
                bot.id.as_str(),
                "duplicated",
                json!({"source_bot_id": source.id.as_str(), "name": bot.name}),
            )
            .await?;
            Ok(bot_json(&bot, probe.as_ref()))
        })
    }

    /// `bot_archive`：归档软删（内置禁止；记忆与会话保留）。
    pub fn bot_archive(&self, request: &BotIdRequest) -> Result<Value, IpcError> {
        self.set_archived(request, true)
    }

    /// `bot_restore`：恢复已归档 Bot。
    pub fn bot_restore(&self, request: &BotIdRequest) -> Result<Value, IpcError> {
        self.set_archived(request, false)
    }

    fn set_archived(&self, request: &BotIdRequest, archived: bool) -> Result<Value, IpcError> {
        let reads = self.reads.clone();
        let write = self.write.clone();
        let probe = Arc::clone(&self.probe);
        let bot_id = request.bot_id.clone();
        self.call(async move {
            let id = BotId::new(bot_id.clone())
                .map_err(|error| IpcError::internal(format!("bot_id 非法：{error}")))?;
            let bot = reads
                .bot(&id)
                .await
                .map_err(|error| IpcError::internal(format!("Bot 读取失败：{error}")))?
                .ok_or_else(|| IpcError::bot_not_found(&bot_id))?;
            if bot.is_builtin {
                return Err(IpcError::builtin_bot_protected(&bot_id));
            }
            let now = now_ms();
            let outcome = write
                .execute(StoreCommand::SetBotArchived {
                    id: id.clone(),
                    archived_at: if archived { Some(now) } else { None },
                    updated_at: now,
                })
                .await
                .map_err(|error| IpcError::internal(format!("Bot 归档状态更新失败：{error}")))?;
            ensure_applied(
                outcome,
                if archived {
                    "bot.archived"
                } else {
                    "bot.restored"
                },
            )?;
            insert_bot_audit(
                &write,
                if archived {
                    "bot.archived"
                } else {
                    "bot.restored"
                },
                id.as_str(),
                if archived { "archived" } else { "restored" },
                json!({"name": bot.name}),
            )
            .await?;
            let updated = Bot {
                archived_at: if archived { Some(now) } else { None },
                updated_at: now,
                ..bot
            };
            Ok(bot_json(&updated, probe.as_ref()))
        })
    }

    /// `bot_delete`：物理删除已归档 Bot（名称确认 + 无活跃 Run）。
    pub fn bot_delete(&self, request: &BotDeleteRequest) -> Result<Value, IpcError> {
        let reads = self.reads.clone();
        let write = self.write.clone();
        let memory = self.memory.clone();
        let active_runs = Arc::clone(&self.active_runs);
        let bot_id = request.bot_id.clone();
        let confirm_name = request.confirm_name.clone();
        self.call(async move {
            let id = BotId::new(bot_id.clone())
                .map_err(|error| IpcError::internal(format!("bot_id 非法：{error}")))?;
            let bot = reads
                .bot(&id)
                .await
                .map_err(|error| IpcError::internal(format!("Bot 读取失败：{error}")))?
                .ok_or_else(|| IpcError::bot_not_found(&bot_id))?;
            if bot.is_builtin {
                return Err(IpcError::builtin_bot_protected(&bot_id));
            }
            if bot.archived_at.is_none() {
                return Err(IpcError::invalid_value("仅已归档 Bot 可物理删除；请先归档"));
            }
            if bot.name != confirm_name {
                return Err(IpcError::invalid_value(format!(
                    "名称确认不一致（期望 {}）",
                    bot.name
                )));
            }
            let active_sessions = reads
                .bot_has_active_sessions(&bot_id)
                .await
                .map_err(|error| IpcError::internal(format!("Bot 活跃会话查询失败：{error}")))?;
            let active = active_runs
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .contains(&bot_id);
            if active_sessions || active {
                return Err(IpcError::bot_in_use(&bot_id));
            }
            let outcome = write
                .execute(StoreCommand::DeleteBot { id: id.clone() })
                .await
                .map_err(|error| IpcError::internal(format!("Bot 删除失败：{error}")))?;
            ensure_applied(outcome, "bot.deleted")?;
            let memory_bot_id = id.as_str().to_owned();
            let removed =
                tokio::task::spawn_blocking(move || memory.remove_bot_dir(&memory_bot_id))
                    .await
                    .map_err(|error| {
                        IpcError::internal(format!("Bot 记忆目录清理任务失败：{error}"))
                    })?;
            if let Err(error) = removed {
                tracing::warn!(bot_id = %id, error = %error, "Bot 记忆目录清理失败（记录已删除）");
            }
            insert_bot_audit(
                &write,
                "bot.deleted",
                id.as_str(),
                "deleted",
                json!({"name": bot.name}),
            )
            .await?;
            Ok(json!({"bot_id": id.as_str(), "deleted": true}))
        })
    }

    /// `bot_memory_get`：读取活跃/归档记忆、字节数与哈希。
    pub fn bot_memory_get(&self, request: &BotMemoryGetRequest) -> Result<Value, IpcError> {
        let reads = self.reads.clone();
        let memory = self.memory.clone();
        let request = request.clone();
        self.call(async move {
            ensure_bot_row(reads, &request.bot_id).await?;
            let memory_for_task = memory.clone();
            let bot_id = request.bot_id.clone();
            let snapshot = tokio::task::spawn_blocking(move || memory_for_task.read(&bot_id))
                .await
                .map_err(|error| IpcError::internal(format!("记忆读取任务失败：{error}")))?
                .map_err(map_memory_error)?;
            Ok(json!({
                "content": snapshot.content,
                "archive": snapshot.archive,
                "bytes": snapshot.bytes,
                "hash": snapshot.hash,
                "limit_bytes": BOT_MEMORY_MAX_BYTES,
            }))
        })
    }

    /// `bot_memory_update`：结构化编辑器保存（乐观锁 + 8 KiB 上限）。
    pub fn bot_memory_update(&self, request: &BotMemoryUpdateRequest) -> Result<Value, IpcError> {
        let reads = self.reads.clone();
        let write = self.write.clone();
        let memory = self.memory.clone();
        let request = request.clone();
        self.call(async move {
            ensure_bot_row(reads.clone(), &request.bot_id).await?;
            let memory_for_task = memory.clone();
            let bot_id = request.bot_id.clone();
            let content = request.content.clone();
            let archive = request.archive.clone().unwrap_or_default();
            let expected = request.expected_hash.clone();
            let saved = tokio::task::spawn_blocking(move || {
                memory_for_task.update(&bot_id, &content, &archive, expected.as_deref())
            })
            .await
            .map_err(|error| IpcError::internal(format!("记忆保存任务失败：{error}")))?
            .map_err(map_memory_error)?;
            insert_bot_audit(
                &write,
                "bot.memory.updated",
                &request.bot_id,
                "updated",
                json!({"bytes": saved.bytes, "hash": saved.hash}),
            )
            .await?;
            Ok(json!({
                "bytes": saved.bytes,
                "hash": saved.hash,
                "undo_available": saved.undo_available,
            }))
        })
    }

    /// `bot_memory_undo`：恢复合并前版本。
    pub fn bot_memory_undo(&self, request: &BotMemoryUndoRequest) -> Result<Value, IpcError> {
        let reads = self.reads.clone();
        let memory = self.memory.clone();
        let request = request.clone();
        self.call(async move {
            ensure_bot_row(reads, &request.bot_id).await?;
            let memory_for_task = memory.clone();
            let bot_id = request.bot_id.clone();
            let snapshot = tokio::task::spawn_blocking(move || memory_for_task.undo(&bot_id))
                .await
                .map_err(|error| IpcError::internal(format!("记忆撤销任务失败：{error}")))?
                .map_err(map_memory_error)?;
            Ok(json!({
                "content": snapshot.content,
                "archive": snapshot.archive,
                "bytes": snapshot.bytes,
                "hash": snapshot.hash,
            }))
        })
    }

    /// `bot_export`：导出脱敏 `.bot.json`（不含凭据/历史会话/记忆）。
    pub fn bot_export(&self, request: &BotIdRequest) -> Result<Value, IpcError> {
        let reads = self.reads.clone();
        let data_dir = self.data_dir.clone();
        let bot_id = request.bot_id.clone();
        self.call(async move {
            let id = BotId::new(bot_id.clone())
                .map_err(|error| IpcError::internal(format!("bot_id 非法：{error}")))?;
            let bot = reads
                .bot(&id)
                .await
                .map_err(|error| IpcError::internal(format!("Bot 读取失败：{error}")))?
                .ok_or_else(|| IpcError::bot_not_found(&bot_id))?;
            let export = export_file(&bot);
            let exports = data_dir.join("exports");
            std::fs::create_dir_all(&exports).map_err(|error| {
                IpcError::internal(format!("创建 {} 失败：{error}", exports.display()))
            })?;
            let file_name = format!("{}-{}.bot.json", sanitize_file_name(&bot.name), bot.id.as_str());
            let path = exports.join(file_name);
            let bytes = serde_json::to_vec_pretty(&export)
                .map_err(|error| IpcError::internal(format!("Bot 导出序列化失败：{error}")))?;
            std::fs::write(&path, bytes).map_err(|error| {
                IpcError::internal(format!("写入 {} 失败：{error}", path.display()))
            })?;
            Ok(json!({"file_path": path.to_string_lossy(), "schema_version": BOT_EXPORT_SCHEMA_VERSION}))
        })
    }

    /// `bot_import_preview`：解析 `.bot.json`，返回高危权限与依赖检查（不落库）。
    pub fn bot_import_preview(&self, request: &BotImportRequest) -> Result<Value, IpcError> {
        let probe = Arc::clone(&self.probe);
        let reads = self.reads.clone();
        let path = PathBuf::from(&request.file_path);
        self.call(async move {
            let export = read_export_file(&path)?;
            let names = bot_names(reads).await?;
            Ok(import_preview_json(&export, probe.as_ref(), &names))
        })
    }

    /// `bot_import_confirm`：用户确认后落库（重签 id + 重名加后缀；缺失依赖允许导入）。
    pub fn bot_import_confirm(&self, request: &BotImportRequest) -> Result<Value, IpcError> {
        let reads = self.reads.clone();
        let write = self.write.clone();
        let probe = Arc::clone(&self.probe);
        let path = PathBuf::from(&request.file_path);
        self.call(async move {
            let export = read_export_file(&path)?;
            let names = bot_names(reads.clone()).await?;
            let name = unique_bot_name(&export.name, &names);
            let now = now_ms();
            let (execution_target, execution_server_id) =
                resolve_import_target(&export)?;
            if execution_target == BotExecutionTarget::Server {
                let server_id = execution_server_id
                    .as_ref()
                    .ok_or_else(|| IpcError::invalid_value("execution_server_id 必填"))?;
                if !ssh_server_exists(&reads, server_id).await? {
                    return Err(IpcError::invalid_value(format!(
                        "目标服务器不存在：{server_id}"
                    )));
                }
            }
            let bot = Bot {
                id: BotId::new(ulid::Ulid::new().to_string())
                    .map_err(|error| IpcError::internal(format!("bot_id 生成失败：{error}")))?,
                name,
                description: export.description,
                avatar_ref: export.avatar_ref.clone(),
                runtime_id: export.runtime_id,
                execution_target,
                execution_server_id,
                model_id: export.model_id,
                thinking_depth: export.thinking_depth,
                model_fallback: export
                    .model_fallback
                    .iter()
                    .map(|item| BotModelFallback {
                        runtime_id: item.runtime_id.clone(),
                        model_id: item.model_id.clone(),
                    })
                    .collect(),
                permission: permission_from_dto(&export.permission)?,
                tool_allowlist: export.tool_allowlist,
                delegate_limit: export
                    .delegate_limit
                    .min(aether_core::BOT_DELEGATE_LIMIT_MAX),
                accepts_from: accepts_from_codes(&export.accepts_from)?,
                can_delegate_to: Vec::new(),
                memory_enabled: export.memory_enabled,
                archived_at: None,
                system_prompt: export.system_prompt,
                is_builtin: false,
                created_at: now,
                updated_at: now,
            };
            let outcome = write
                .execute(StoreCommand::InsertBot { bot: bot.clone() })
                .await
                .map_err(|error| IpcError::internal(format!("Bot 导入落库失败：{error}")))?;
            ensure_applied(outcome, "bot.imported")?;
            insert_bot_audit(
                &write,
                "bot.imported",
                bot.id.as_str(),
                "imported",
                json!({
                    "name": bot.name,
                    "source": path.to_string_lossy(),
                    "runtime_id": bot.runtime_id,
                }),
            )
            .await?;
            Ok(json!({
                "bot": bot_json(&bot, probe.as_ref()),
                "renamed": bot.name != export.name,
            }))
        })
    }

    /// `runtime_list_tools`：规范化工具目录 + 隔离等级。
    ///
    /// 运行时在线（installed && ready）时刷新本地缓存；离线时回退上次缓存，
    /// 并标记 `is_cached: true`（ADR-047 D-047-5 / WBS T2-4）。
    pub fn runtime_list_tools(&self, request: &RuntimeListToolsRequest) -> Result<Value, IpcError> {
        let catalog = bot_gate::runtime_catalog(&request.runtime_id);
        let installed = self.probe.runtime_installed(&request.runtime_id);
        let ready = self.probe.runtime_ready(&request.runtime_id);
        let mut tools: Vec<Value> = catalog
            .tools
            .iter()
            .map(|tool| {
                json!({
                    "canonical_id": tool.canonical_id,
                    "native_name": tool.native_name,
                    "display_name": native_display_name(tool.native_name),
                })
            })
            .collect();
        // 隔离等级/动态注入能力是代码内实测矩阵的静态事实，离线缓存只回退工具名，
        // 不覆盖 `isolation_level`（避免升级后旧缓存继续声称 prompt_only）。
        let isolation = catalog.isolation_level.as_str().to_owned();
        let supports_dynamic = catalog.supports_dynamic_tools;
        let mut is_cached = false;
        if installed && ready {
            self.write_tool_cache(&request.runtime_id, &tools, &isolation, supports_dynamic);
        } else if let Some(entry) = self.read_tool_cache(&request.runtime_id) {
            if let Some(items) = entry.get("tools").and_then(Value::as_array) {
                tools = items.clone();
            }
            is_cached = true;
        } else {
            is_cached = true;
        }
        Ok(json!({
            "runtime_id": request.runtime_id,
            "tools": tools,
            "isolation_level": isolation,
            "supports_dynamic_tools": supports_dynamic,
            "is_cached": is_cached,
            "installed": installed,
            "ready": ready,
        }))
    }

    fn tool_cache_path(&self) -> PathBuf {
        self.data_dir.join("runtime-tools-cache.json")
    }

    fn write_tool_cache(
        &self,
        runtime_id: &str,
        tools: &[Value],
        isolation: &str,
        supports_dynamic: bool,
    ) {
        let mut cache = self.read_tool_cache_all().unwrap_or_else(|| json!({}));
        if let Some(object) = cache.as_object_mut() {
            object.insert(
                runtime_id.to_owned(),
                json!({
                    "tools": tools,
                    "isolation_level": isolation,
                    "supports_dynamic_tools": supports_dynamic,
                    "cached_at": now_ms(),
                }),
            );
        }
        let path = self.tool_cache_path();
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        if let Ok(bytes) = serde_json::to_vec_pretty(&cache) {
            let _ = std::fs::write(path, bytes);
        }
    }

    fn read_tool_cache_all(&self) -> Option<Value> {
        let bytes = std::fs::read(self.tool_cache_path()).ok()?;
        serde_json::from_slice(&bytes).ok()
    }

    fn read_tool_cache(&self, runtime_id: &str) -> Option<Value> {
        self.read_tool_cache_all()?.get(runtime_id).cloned()
    }
}

/// Bot 详情 JSON（响应形状；列表/保存/导入共用）。
fn bot_json(bot: &Bot, probe: &dyn BotRuntimeProbe) -> Value {
    let missing = missing_dependencies(bot, probe);
    let isolation = if bot.runtime_id.is_empty() {
        "prompt_only"
    } else {
        bot_gate::runtime_catalog(&bot.runtime_id)
            .isolation_level
            .as_str()
    };
    json!({
        "id": bot.id.as_str(),
        "name": bot.name,
        "description": bot.description,
        "avatar_ref": bot.avatar_ref,
        "runtime_id": bot.runtime_id,
        "execution_target": bot.execution_target.as_str(),
        "execution_server_id": bot.execution_server_id,
        "model_id": bot.model_id,
        "thinking_depth": bot.thinking_depth,
        "model_fallback": bot.model_fallback,
        "system_prompt": bot.system_prompt,
        "permission": {
            "full_access": bot.permission.full_access,
            "rules": bot.permission.rules,
        },
        "tool_allowlist": bot.tool_allowlist,
        "delegate_limit": bot.delegate_limit,
        "accepts_from": bot.accepts_from,
        "can_delegate_to": bot.can_delegate_to,
        "memory_enabled": bot.memory_enabled,
        "archived_at": bot.archived_at,
        "is_builtin": bot.is_builtin,
        "created_at": bot.created_at,
        "updated_at": bot.updated_at,
        "availability": {
            "available": missing.is_empty(),
            "missing_dependencies": missing,
            "isolation_level": isolation,
        },
    })
}

fn missing_dependencies(bot: &Bot, probe: &dyn BotRuntimeProbe) -> Vec<String> {
    let mut missing = Vec::new();
    if bot.runtime_id.is_empty() || !probe.runtime_installed(&bot.runtime_id) {
        missing.push(format!(
            "缺失运行时: {}",
            if bot.runtime_id.is_empty() {
                "<未绑定>"
            } else {
                bot.runtime_id.as_str()
            }
        ));
        return missing;
    }
    if let Some(model_id) = &bot.model_id {
        if !probe.model_available(&bot.runtime_id, model_id) {
            missing.push(format!("缺失模型: {model_id}"));
        }
    }
    missing
}

async fn ssh_server_exists(reads: &ReadPool, server_id: &str) -> Result<bool, IpcError> {
    let raw = reads
        .setting(SSH_SERVERS_KEY)
        .await
        .map_err(|error| IpcError::internal(format!("读取 SSH 服务器列表失败：{error}")))?;
    let Some(text) = raw else {
        return Ok(false);
    };
    let servers: Vec<StoredSshServer> = serde_json::from_str(&text)
        .map_err(|error| IpcError::internal(format!("SSH 服务器列表损坏：{error}")))?;
    Ok(servers.iter().any(|server| server.server_id == server_id))
}

fn validate_server_id(raw: &str) -> Result<String, IpcError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(IpcError::invalid_value(
            "execution_target=server 时 execution_server_id 必填",
        ));
    }
    ulid::Ulid::from_str(trimmed).map_err(|error| {
        IpcError::invalid_format(
            "execution_server_id",
            format!("必须是 26 位 ULID：{error}"),
        )
    })?;
    Ok(trimmed.to_owned())
}

fn resolve_bot_target(
    existing: Option<&Bot>,
    request: &BotSaveRequest,
) -> Result<(BotExecutionTarget, Option<String>), IpcError> {
    let existing_target = existing
        .map(|bot| bot.execution_target)
        .unwrap_or_default();
    let existing_server = existing.and_then(|bot| bot.execution_server_id.clone());
    let target = match request.execution_target.as_deref() {
        Some(raw) => BotExecutionTarget::from_code(raw).ok_or_else(|| {
            IpcError::invalid_enum(
                "execution_target",
                format!("非法取值 {raw}；必须是 local / server"),
            )
        })?,
        None => existing_target,
    };
    let server_id = if target == BotExecutionTarget::Server {
        let raw = request
            .execution_server_id
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_owned)
            .or_else(|| {
                (existing_target == BotExecutionTarget::Server)
                    .then(|| existing_server.clone())
                    .flatten()
            })
            .ok_or_else(|| {
                IpcError::invalid_value("execution_target=server 时 execution_server_id 必填")
            })?;
        Some(validate_server_id(&raw)?)
    } else {
        None
    };
    Ok((target, server_id))
}

fn resolve_import_target(
    export: &BotExportFile,
) -> Result<(BotExecutionTarget, Option<String>), IpcError> {
    let raw = export
        .execution_target
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let target = match raw {
        None | Some("local") | Some("follow_session") => BotExecutionTarget::Local,
        Some("server") => BotExecutionTarget::Server,
        Some("workspace") => {
            return Err(IpcError::invalid_value(
                "旧版 workspace 运行位置已移除；请改用 server 并填写 execution_server_id",
            ));
        }
        Some(other) => {
            return Err(IpcError::invalid_enum(
                "execution_target",
                format!("非法取值 {other}；必须是 local / server"),
            ));
        }
    };
    let server_id = if target == BotExecutionTarget::Server {
        let raw = export
            .execution_server_id
            .as_deref()
            .ok_or_else(|| {
                IpcError::invalid_value("execution_target=server 时 execution_server_id 必填")
            })?;
        Some(validate_server_id(raw)?)
    } else {
        None
    };
    Ok((target, server_id))
}

async fn validate_bot_target_server(reads: &ReadPool, bot: &Bot) -> Result<(), IpcError> {
    if bot.execution_target != BotExecutionTarget::Server {
        return Ok(());
    }
    let server_id = bot
        .execution_server_id
        .as_deref()
        .ok_or_else(|| IpcError::invalid_value("execution_server_id 必填"))?;
    let server_id = validate_server_id(server_id)?;
    if !ssh_server_exists(reads, &server_id).await? {
        return Err(IpcError::invalid_value(format!(
            "目标服务器不存在：{server_id}"
        )));
    }
    Ok(())
}

fn merge_bot(existing: Option<&Bot>, request: &BotSaveRequest, now: i64) -> Result<Bot, IpcError> {
    if request.runtime_id.trim().is_empty() {
        return Err(IpcError::invalid_value(
            "runtime_id 必填（Bot 必须显式绑定运行时）",
        ));
    }
    let (execution_target, execution_server_id) = resolve_bot_target(existing, request)?;
    if let Some(existing) = existing {
        let permission = match &request.permission {
            Some(permission) => permission_from_dto(permission)?,
            None => existing.permission.clone(),
        };
        let accepts_from = match &request.accepts_from {
            Some(values) => accepts_from_codes(values)?,
            None => existing.accepts_from.clone(),
        };
        return Ok(Bot {
            id: existing.id.clone(),
            name: request.name.clone(),
            description: request
                .description
                .clone()
                .unwrap_or_else(|| existing.description.clone()),
            avatar_ref: request
                .avatar_ref
                .clone()
                .or_else(|| existing.avatar_ref.clone()),
            runtime_id: request.runtime_id.clone(),
            execution_target,
            execution_server_id,
            model_id: request
                .model_id
                .clone()
                .or_else(|| existing.model_id.clone()),
            thinking_depth: request
                .thinking_depth
                .map(|value| u8::try_from(value).unwrap_or(0))
                .or(existing.thinking_depth),
            model_fallback: match &request.model_fallback {
                Some(items) => fallback_from_dto(items),
                None => existing.model_fallback.clone(),
            },
            permission,
            tool_allowlist: request
                .tool_allowlist
                .clone()
                .unwrap_or_else(|| existing.tool_allowlist.clone()),
            delegate_limit: request.delegate_limit.unwrap_or(existing.delegate_limit),
            accepts_from,
            can_delegate_to: existing.can_delegate_to.clone(),
            memory_enabled: request.memory_enabled.unwrap_or(existing.memory_enabled),
            archived_at: existing.archived_at,
            system_prompt: request
                .system_prompt
                .clone()
                .unwrap_or_else(|| existing.system_prompt.clone()),
            is_builtin: existing.is_builtin,
            created_at: existing.created_at,
            updated_at: now,
        });
    }
    Ok(Bot {
        id: BotId::new(ulid::Ulid::new().to_string())
            .map_err(|error| IpcError::internal(format!("bot_id 生成失败：{error}")))?,
        name: request.name.clone(),
        description: request.description.clone().unwrap_or_default(),
        avatar_ref: request.avatar_ref.clone(),
        runtime_id: request.runtime_id.clone(),
        execution_target,
        execution_server_id,
        model_id: request.model_id.clone(),
        thinking_depth: request
            .thinking_depth
            .map(|value| u8::try_from(value).unwrap_or(aether_core::THINKING_DEPTH_DEFAULT)),
        model_fallback: request
            .model_fallback
            .as_deref()
            .map(fallback_from_dto)
            .unwrap_or_default(),
        permission: request
            .permission
            .as_ref()
            .map(permission_from_dto)
            .transpose()?
            .unwrap_or_default(),
        tool_allowlist: request.tool_allowlist.clone().unwrap_or_default(),
        delegate_limit: request.delegate_limit.unwrap_or(BOT_DELEGATE_LIMIT_DEFAULT),
        accepts_from: request
            .accepts_from
            .as_deref()
            .map(accepts_from_codes)
            .transpose()?
            .unwrap_or_else(|| vec![BotCallSource::GeneralAssistant, BotCallSource::Workflow]),
        can_delegate_to: Vec::new(),
        memory_enabled: request.memory_enabled.unwrap_or(true),
        archived_at: None,
        system_prompt: request.system_prompt.clone().unwrap_or_default(),
        is_builtin: false,
        created_at: now,
        updated_at: now,
    })
}

fn fallback_from_dto(items: &[BotModelFallbackDto]) -> Vec<BotModelFallback> {
    items
        .iter()
        .map(|item| BotModelFallback {
            runtime_id: item.runtime_id.clone(),
            model_id: item.model_id.clone(),
        })
        .collect()
}

fn permission_from_dto(dto: &BotPermissionDto) -> Result<BotPermission, IpcError> {
    let mut rules = BTreeMap::new();
    if let Some(values) = &dto.rules {
        for (resource, decision) in values {
            let decision = match decision.as_str() {
                "allow" => PermissionDecision::Allow,
                "ask" => PermissionDecision::Ask,
                "deny" => PermissionDecision::Deny,
                other => {
                    return Err(IpcError::invalid_enum(
                        "permission.rules",
                        format!("非法策略（{other}）；允许值：allow / ask / deny"),
                    ))
                }
            };
            rules.insert(resource.clone(), decision);
        }
    }
    Ok(BotPermission {
        full_access: dto.full_access.unwrap_or(false),
        rules,
    })
}

fn accepts_from_codes(values: &[String]) -> Result<Vec<BotCallSource>, IpcError> {
    values
        .iter()
        .map(|value| match value.as_str() {
            "general_assistant" => Ok(BotCallSource::GeneralAssistant),
            "workflow" => Ok(BotCallSource::Workflow),
            other => Err(IpcError::invalid_enum(
                "accepts_from",
                format!("非法来源（{other}）；允许值：general_assistant / workflow"),
            )),
        })
        .collect()
}

async fn bot_names(reads: ReadPool) -> Result<Vec<String>, IpcError> {
    let bots = reads
        .bots(true)
        .await
        .map_err(|error| IpcError::internal(format!("Bot 清单读取失败：{error}")))?;
    Ok(bots
        .into_iter()
        .filter(|bot| bot.archived_at.is_none())
        .map(|bot| bot.name)
        .collect())
}

/// 重名追加后缀（如 `代码审查 (导入 1)`；≤64 字符）。
pub fn unique_bot_name(requested: &str, existing: &[String]) -> String {
    if !existing.iter().any(|name| name == requested) {
        return requested.to_owned();
    }
    for index in 1..=9999 {
        let suffix = format!(" (导入 {index})");
        let budget = aether_core::BOT_NAME_MAX_CHARS.saturating_sub(suffix.chars().count());
        let base: String = requested.chars().take(budget).collect();
        let candidate = format!("{}{suffix}", base.trim_end());
        if !existing.iter().any(|name| name == &candidate) {
            return candidate;
        }
    }
    format!("{} (导入)", requested)
}

fn export_file(bot: &Bot) -> BotExportFile {
    BotExportFile {
        schema_version: BOT_EXPORT_SCHEMA_VERSION,
        name: bot.name.clone(),
        description: bot.description.clone(),
        avatar_ref: bot.avatar_ref.clone(),
        runtime_id: bot.runtime_id.clone(),
        execution_target: (bot.execution_target != BotExecutionTarget::Local)
            .then(|| bot.execution_target.as_str().to_owned()),
        execution_server_id: bot.execution_server_id.clone(),
        execution_workspace_id: None,
        model_id: bot.model_id.clone(),
        thinking_depth: bot.thinking_depth,
        model_fallback: bot
            .model_fallback
            .iter()
            .map(|item| BotModelFallbackDto {
                runtime_id: item.runtime_id.clone(),
                model_id: item.model_id.clone(),
            })
            .collect(),
        system_prompt: bot.system_prompt.clone(),
        permission: BotPermissionDto {
            full_access: Some(bot.permission.full_access),
            rules: Some(
                bot.permission
                    .rules
                    .iter()
                    .map(|(resource, decision)| (resource.clone(), decision.as_str().to_owned()))
                    .collect(),
            ),
        },
        tool_allowlist: bot.tool_allowlist.clone(),
        delegate_limit: bot.delegate_limit,
        accepts_from: bot
            .accepts_from
            .iter()
            .map(|source| source.as_str().to_owned())
            .collect(),
        memory_enabled: bot.memory_enabled,
    }
}

fn read_export_file(path: &Path) -> Result<BotExportFile, IpcError> {
    let canonical = std::fs::canonicalize(path).map_err(|error| {
        IpcError::path_rejected(format!("无法读取 {}：{error}", path.display()))
    })?;
    let metadata = std::fs::metadata(&canonical).map_err(|error| {
        IpcError::path_rejected(format!("无法读取 {}：{error}", canonical.display()))
    })?;
    if !metadata.is_file() {
        return Err(IpcError::path_rejected("导入路径必须是普通文件"));
    }
    if metadata.len() > 1024 * 1024 {
        return Err(IpcError::too_large(
            "file_path",
            "`.bot.json` 文件不得超过 1MiB",
        ));
    }
    let bytes = std::fs::read(&canonical).map_err(|error| {
        IpcError::internal(format!("读取 {} 失败：{error}", canonical.display()))
    })?;
    let export: BotExportFile = serde_json::from_slice(&bytes)
        .map_err(|error| IpcError::invalid_value(format!("`.bot.json` 解析失败：{error}")))?;
    if export.schema_version != BOT_EXPORT_SCHEMA_VERSION {
        return Err(IpcError::invalid_value(format!(
            "不支持的 schema_version {}（当前 {}）",
            export.schema_version, BOT_EXPORT_SCHEMA_VERSION
        )));
    }
    if export.name.trim().is_empty()
        || export.name.chars().count() > aether_core::BOT_NAME_MAX_CHARS
    {
        return Err(IpcError::invalid_value(
            "`.bot.json` name 非法（1..=64 字符）",
        ));
    }
    if export.runtime_id.trim().is_empty() {
        return Err(IpcError::invalid_value("`.bot.json` runtime_id 必填"));
    }
    resolve_import_target(&export)?;
    Ok(export)
}

fn import_preview_json(
    export: &BotExportFile,
    probe: &dyn BotRuntimeProbe,
    existing_names: &[String],
) -> Value {
    let mut missing = Vec::new();
    if !probe.runtime_installed(&export.runtime_id) {
        missing.push(format!("缺失运行时: {}", export.runtime_id));
    }
    if let Some(model_id) = &export.model_id {
        if !probe.model_available(&export.runtime_id, model_id) {
            missing.push(format!("缺失模型: {model_id}"));
        }
    }
    let high_risk_tools: Vec<&String> = export
        .tool_allowlist
        .iter()
        .filter(|tool| matches!(tool.as_str(), "exec" | "fs.write" | "net"))
        .collect();
    let full_access = export.permission.full_access.unwrap_or(false)
        || export
            .permission
            .rules
            .as_ref()
            .is_some_and(|rules| rules.values().any(|decision| decision == "allow"));
    let name_conflict = existing_names.iter().any(|name| name == &export.name);
    json!({
        "schema_version": export.schema_version,
        "bot": export,
        "high_risk": {
            "full_access": full_access,
            "tools": high_risk_tools,
            "has_warning": full_access || !high_risk_tools.is_empty(),
        },
        "dependencies": {
            "runtime_installed": probe.runtime_installed(&export.runtime_id),
            "runtime_ready": probe.runtime_ready(&export.runtime_id),
            "model_available": export
                .model_id
                .as_ref()
                .is_none_or(|model_id| probe.model_available(&export.runtime_id, model_id)),
            "missing": missing,
        },
        "name_conflict": name_conflict,
        "suggested_name": unique_bot_name(&export.name, existing_names),
    })
}

fn sanitize_file_name(name: &str) -> String {
    let sanitized: String = name
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
                ch
            } else if ch.is_whitespace() {
                '-'
            } else {
                '_'
            }
        })
        .collect();
    let trimmed = sanitized.trim_matches('_').trim_matches('-');
    if trimmed.is_empty() {
        "bot".to_owned()
    } else {
        trimmed.chars().take(48).collect()
    }
}

fn native_display_name(native: &str) -> &str {
    match native {
        "Read" | "read" | "fs.read" => "读取文件",
        "Write" | "Edit" | "edit" | "file_change" | "fs.write" => "写入文件",
        "Bash" | "Shell" | "execute" | "command_execution" | "exec" => "执行命令",
        "WebFetch" | "WebSearch" | "web_search" | "net" => "网络访问",
        "memory.read" => "读取 Bot 记忆",
        "memory.append" => "追加 Bot 记忆",
        "memory.write" => "写入 Bot 记忆",
        "submit_task_result" => "提交任务结果",
        other => other,
    }
}

fn map_memory_error(error: BotMemoryError) -> IpcError {
    match &error {
        BotMemoryError::CapacityExceeded {
            current,
            attempted,
            limit,
        } => IpcError::bot_memory_capacity(*current, *attempted, *limit),
        BotMemoryError::Conflict { expected, actual } => {
            IpcError::bot_memory_conflict(expected, actual)
        }
        BotMemoryError::NothingToUndo => {
            IpcError::invalid_value("没有可撤销的记忆版本（仅合并/覆盖后可撤销一次）")
        }
        BotMemoryError::Io(detail) => IpcError::internal(detail.clone()),
    }
}

async fn ensure_bot_row(reads: ReadPool, bot_id: &str) -> Result<(), IpcError> {
    let id = BotId::new(bot_id.to_owned())
        .map_err(|error| IpcError::internal(format!("bot_id 非法：{error}")))?;
    reads
        .bot(&id)
        .await
        .map_err(|error| IpcError::internal(format!("Bot 读取失败：{error}")))?
        .ok_or_else(|| IpcError::bot_not_found(bot_id))?;
    Ok(())
}

fn ensure_applied(outcome: StoreOutcome, action: &str) -> Result<(), IpcError> {
    match outcome {
        StoreOutcome::Applied { affected } if affected > 0 => Ok(()),
        StoreOutcome::Applied { affected } => Err(IpcError::internal(format!(
            "{action} 未影响任何行（affected={affected}，不变量破坏）"
        ))),
        other => Err(IpcError::internal(format!(
            "{action} 返回了非预期结果：{other:?}"
        ))),
    }
}

async fn insert_bot_audit(
    write: &WriteQueue,
    action: &str,
    bot_id: &str,
    result: &str,
    detail: Value,
) -> Result<(), IpcError> {
    write
        .execute(StoreCommand::InsertAudit {
            record: AuditLogRecord {
                id: ulid::Ulid::new().to_string(),
                session_id: None,
                runtime_id: None,
                actor: "user".to_owned(),
                action: action.to_owned(),
                resource: Some(format!("bot:{bot_id}")),
                detail: Some(detail.to_string()),
                result: Some(result.to_owned()),
                ts: now_ms(),
            },
        })
        .await
        .map_err(|error| IpcError::internal(format!("审计落库失败：{error}")))?;
    Ok(())
}

fn now_ms() -> i64 {
    match std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH) {
        Ok(duration) => i64::try_from(duration.as_millis()).unwrap_or(i64::MAX),
        Err(_) => 0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unique_bot_name_appends_suffix_and_respects_limit() {
        let existing = vec!["代码审查".to_owned(), "代码审查 (导入 1)".to_owned()];
        assert_eq!(unique_bot_name("代码审查", &existing), "代码审查 (导入 2)");
        let long = "x".repeat(aether_core::BOT_NAME_MAX_CHARS);
        let named = unique_bot_name(&long, std::slice::from_ref(&long));
        assert!(named.chars().count() <= aether_core::BOT_NAME_MAX_CHARS);
        assert!(named.ends_with("(导入 1)"));
    }

    #[test]
    fn export_strips_memory_and_credentials_and_round_trips() {
        let bot = Bot {
            id: BotId::new("01J00000000000000000000B01").unwrap(),
            name: "审查".to_owned(),
            description: "desc".to_owned(),
            avatar_ref: None,
            runtime_id: "claude-code".to_owned(),
            execution_target: BotExecutionTarget::Local,
            execution_server_id: None,
            model_id: Some("m".to_owned()),
            thinking_depth: Some(2),
            model_fallback: vec![BotModelFallback {
                runtime_id: "codex".to_owned(),
                model_id: None,
            }],
            permission: BotPermission {
                full_access: true,
                rules: BTreeMap::new(),
            },
            tool_allowlist: vec!["fs.read".to_owned()],
            delegate_limit: 5,
            accepts_from: vec![BotCallSource::GeneralAssistant],
            can_delegate_to: Vec::new(),
            memory_enabled: true,
            archived_at: None,
            system_prompt: "prompt".to_owned(),
            is_builtin: false,
            created_at: 1,
            updated_at: 2,
        };
        let file = export_file(&bot);
        let encoded = serde_json::to_string(&file).unwrap();
        assert!(!encoded.contains("memory.md"));
        assert!(!encoded.contains("api_key"));
        assert!(!encoded.contains("session_"));
        let decoded: BotExportFile = serde_json::from_str(&encoded).unwrap();
        assert_eq!(decoded, file);
    }
}
