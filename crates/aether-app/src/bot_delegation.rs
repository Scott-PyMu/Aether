//! ADR-047 Bot 工具门：`delegate_to_*` / `submit_task_result` / `memory.*`。
//!
//! 该门由 adapter `tool.request` 回环调用，负责：
//! - 自主派遣：双向授权、首次确认、配额、深度 1、子 Bot 会话执行与三段式信封；
//! - `submit_task_result`：收集被调起 Bot 主动提交的结构化结果；
//! - `memory.*`：把 Bot 记忆读写收口到 `bots/<bot_id>/memory.md`。
//!
//! 真实 Runtime 拉起由 [`SessionBackend`] 注入（boot 完成后安装，避免组合根循环依赖）。

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use aether_adapters::tool_loop::{ToolGate, ToolGateError, ToolGateFuture, ToolLoopRequest};
use aether_core::{Bot, Session, SessionId, SessionType, ENABLE_SESSION_BOT_DELEGATION_KEY};
use aether_store::{ReadPool, StoreCommand, WriteQueue};
use serde_json::{json, Value};

use crate::bot_kernel::{
    authorize_delegation, delegation_tools, envelope_json, extract_envelope, increment_delegation,
    DelegationCaller, DelegationConfig, DelegationError, EnvelopeStatus,
};
use crate::bot_memory::BotMemoryStore;
use crate::ipc::backend::IpcBackend;
use crate::ipc::dto::{SessionCreateRequest, SessionSendRequest};
use crate::session_backend::SessionBackend;

const DELEGATION_TIMEOUT_MS: i64 = 30 * 60 * 1000;

/// Bot 工具门。
pub struct BotDelegationGate {
    reads: ReadPool,
    write: WriteQueue,
    data_dir: PathBuf,
    backend: Arc<OnceLock<Arc<SessionBackend>>>,
    confirmations: Arc<Mutex<HashSet<(String, String)>>>,
    submitted: Arc<Mutex<HashMap<String, Value>>>,
}

impl BotDelegationGate {
    pub fn new(reads: ReadPool, write: WriteQueue, data_dir: impl Into<PathBuf>) -> Self {
        Self {
            reads,
            write,
            data_dir: data_dir.into(),
            backend: Arc::new(OnceLock::new()),
            confirmations: Arc::new(Mutex::new(HashSet::new())),
            submitted: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    /// boot 完成后安装真实会话后端（避免 SessionBackend ↔ AdapterExecutor 循环）。
    pub fn install_backend(&self, backend: Arc<SessionBackend>) {
        let _ = self.backend.set(backend);
    }

    /// 记录首次确认（UI/命令层调用；同一 `(会话, Bot)` 只确认一次）。
    pub fn confirm(&self, session_id: &str, bot_id: &str) {
        lock(&self.confirmations).insert((session_id.to_owned(), bot_id.to_owned()));
    }

    /// 撤销确认（测试/会话销毁）。
    pub fn revoke(&self, session_id: &str, bot_id: &str) {
        lock(&self.confirmations).remove(&(session_id.to_owned(), bot_id.to_owned()));
    }

    fn backend(&self) -> Result<Arc<SessionBackend>, ToolGateError> {
        self.backend.get().cloned().ok_or_else(|| {
            ToolGateError::new(
                "core_not_ready",
                "Bot 派遣宿主尚未接线（SessionBackend 未安装）",
            )
        })
    }

    async fn caller_session(&self, request: &ToolLoopRequest) -> Result<Session, ToolGateError> {
        let raw = request
            .session_id
            .as_deref()
            .ok_or_else(|| ToolGateError::new("invalid_request", "tool.request 缺少 session_id"))?;
        let session_id = SessionId::new(raw.to_owned())
            .map_err(|error| ToolGateError::new("invalid_request", error.to_string()))?;
        self.reads
            .session(&session_id)
            .await
            .map_err(|error| ToolGateError::new("internal", format!("会话读取失败：{error}")))?
            .ok_or_else(|| ToolGateError::new("session_not_found", format!("会话不存在：{raw}")))
    }

    async fn handle_submit(&self, request: &ToolLoopRequest) -> Result<Value, ToolGateError> {
        let session_id = request.session_id.clone().ok_or_else(|| {
            ToolGateError::new("invalid_request", "submit_task_result 缺少 session_id")
        })?;
        let envelope = request
            .arguments
            .get("envelope")
            .cloned()
            .unwrap_or_else(|| request.arguments.clone());
        lock(&self.submitted).insert(session_id.clone(), envelope);
        Ok(json!({"accepted": true, "session_id": session_id}))
    }

    async fn handle_memory(&self, request: &ToolLoopRequest) -> Result<Value, ToolGateError> {
        let session = self.caller_session(request).await?;
        let bot_id = session
            .bot_id
            .as_ref()
            .ok_or_else(|| ToolGateError::new("memory_unavailable", "普通助手会话没有 Bot 记忆"))?;
        let bot = self
            .reads
            .bot(bot_id)
            .await
            .map_err(|error| ToolGateError::new("internal", format!("Bot 读取失败：{error}")))?
            .ok_or_else(|| ToolGateError::new("bot_not_found", "Bot 不存在"))?;
        if !bot.memory_enabled {
            return Err(ToolGateError::new(
                "memory_disabled",
                "该 Bot 已关闭记忆（memory_enabled=false）",
            ));
        }
        let store = BotMemoryStore::new(self.data_dir.clone());
        let bot_id = bot_id.as_str().to_owned();
        let tool = request.tool_name.clone();
        let arguments = request.arguments.clone();
        tokio::task::spawn_blocking(move || match tool.as_str() {
            "memory.read" => {
                let snapshot = store.read(&bot_id).map_err(memory_error)?;
                Ok(json!({
                    "content": snapshot.content,
                    "archive": snapshot.archive,
                    "bytes": snapshot.bytes,
                    "hash": snapshot.hash,
                }))
            }
            "memory.write" => {
                let content = arguments
                    .get("content")
                    .and_then(Value::as_str)
                    .ok_or_else(|| {
                        ToolGateError::new("invalid_arguments", "memory.write 缺少 content")
                    })?;
                let expected = arguments.get("expected_hash").and_then(Value::as_str);
                let saved = store
                    .write_agent(&bot_id, content, expected)
                    .map_err(memory_error)?;
                Ok(json!({"bytes": saved.bytes, "hash": saved.hash}))
            }
            "memory.append" => {
                let text = arguments
                    .get("content")
                    .or_else(|| arguments.get("text"))
                    .and_then(Value::as_str)
                    .ok_or_else(|| {
                        ToolGateError::new("invalid_arguments", "memory.append 缺少 content")
                    })?;
                let saved = store
                    .mutate(&bot_id, |current| {
                        let mut next = current.to_owned();
                        if !next.is_empty() && !next.ends_with('\n') {
                            next.push('\n');
                        }
                        next.push_str(text);
                        next
                    })
                    .map_err(memory_error)?;
                Ok(json!({"bytes": saved.bytes, "hash": saved.hash}))
            }
            other => Err(ToolGateError::new(
                "unknown_tool",
                format!("未知记忆工具：{other}"),
            )),
        })
        .await
        .map_err(|error| ToolGateError::new("internal", format!("记忆任务失败：{error}")))?
    }

    async fn handle_delegate(&self, request: &ToolLoopRequest) -> Result<Value, ToolGateError> {
        let backend = self.backend()?;
        let caller = self.caller_session(request).await?;
        if caller.session_type == SessionType::SingleBot {
            return Err(delegation_error(DelegationError::SingleBotCannotDelegate));
        }
        let enabled = self
            .reads
            .setting(ENABLE_SESSION_BOT_DELEGATION_KEY)
            .await
            .ok()
            .flatten()
            .map(|value| value != "false")
            .unwrap_or(true);
        let config = DelegationConfig { enabled, depth: 0 };
        let bots = self.reads.bots(false).await.map_err(|error| {
            ToolGateError::new("internal", format!("Bot 名册读取失败：{error}"))
        })?;
        let tools = delegation_tools(&caller, &bots, config);
        let tool = tools
            .iter()
            .find(|tool| tool.name == request.tool_name)
            .ok_or_else(|| {
                ToolGateError::new(
                    "bot_delegation_tool_not_found",
                    "该 Bot 派遣工具当前不可用（名册/授权/限额/开关）",
                )
            })?;
        let bot = bots
            .iter()
            .find(|bot| bot.id == tool.bot_id)
            .cloned()
            .ok_or_else(|| ToolGateError::new("bot_not_found", "目标 Bot 不存在"))?;
        let confirmed = lock(&self.confirmations)
            .contains(&(caller.id.as_str().to_owned(), bot.id.as_str().to_owned()));
        authorize_delegation(
            &caller,
            &bot,
            DelegationCaller::GeneralAssistant,
            config,
            confirmed,
        )
        .map_err(delegation_error)?;

        let intent = request
            .arguments
            .get("intent")
            .and_then(Value::as_str)
            .unwrap_or("会话内自主派遣")
            .to_owned();
        let prompt = request
            .arguments
            .get("prompt")
            .and_then(Value::as_str)
            .ok_or_else(|| ToolGateError::new("invalid_arguments", "delegate 工具缺少 prompt"))?
            .to_owned();
        let references = request
            .arguments
            .get("context_refs")
            .cloned()
            .unwrap_or_else(|| json!([]));

        let child = self.create_child(&backend, &caller, &bot, &intent).await?;
        let run_id = self
            .send_to_child(&backend, &child, &prompt, references)
            .await?;
        // 仅在实际拉起 Runtime 后递增配额（拒批/校验失败不扣减）。
        let mut counts = caller.bot_delegation_counts.clone();
        increment_delegation(&mut counts, &bot.id);
        let _ = self
            .write
            .execute(StoreCommand::UpdateSessionBotDelegation {
                session_id: caller.id.clone(),
                counts,
                updated_at: now_ms(),
            })
            .await;
        let raw = self.wait_child(&run_id, &child).await;
        let submitted = lock(&self.submitted).remove(child.as_str());
        let status = if raw.is_ok() {
            EnvelopeStatus::Success
        } else {
            EnvelopeStatus::Failed
        };
        let raw_text = raw.unwrap_or_else(|error| error);
        let envelope = extract_envelope(
            caller.id.as_str(),
            &intent,
            status,
            submitted.as_ref(),
            &raw_text,
            None,
        )
        .await;
        Ok(envelope_json(&envelope))
    }

    async fn create_child(
        &self,
        backend: &Arc<SessionBackend>,
        caller: &Session,
        bot: &Bot,
        intent: &str,
    ) -> Result<String, ToolGateError> {
        let request = SessionCreateRequest {
            runtime_id: None,
            title: format!("delegate:{}:{}", bot.name, intent),
            workspace_id: caller
                .workspace_id
                .as_ref()
                .map(|id| id.as_str().to_owned()),
            model: None,
            provider_id: None,
            thinking_depth: Some(i64::from(caller.thinking_depth)),
            permission_mode: Some(caller.permission_mode.as_str().to_owned()),
            preset_id: None,
            bot_id: Some(bot.id.as_str().to_owned()),
            allowed_bots: None,
            auto_title: None,
        };
        let backend = Arc::clone(backend);
        let created = tokio::task::spawn_blocking(move || backend.session_create(&request))
            .await
            .map_err(|error| {
                ToolGateError::new("internal", format!("子 Bot 创建任务失败：{error}"))
            })?
            .map_err(|error| ToolGateError::new(error.code.as_str(), error.message))?;
        let child_id = created
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| ToolGateError::new("internal", "子 Bot 创建响应缺少 id"))?
            .to_owned();
        let child = SessionId::new(child_id.clone())
            .map_err(|error| ToolGateError::new("internal", error.to_string()))?;
        self.write
            .execute(StoreCommand::UpdateSessionParent {
                session_id: child,
                parent_session_id: caller.id.clone(),
                updated_at: now_ms(),
            })
            .await
            .map_err(|error| ToolGateError::new("internal", format!("父指针写入失败：{error}")))?;
        Ok(child_id)
    }

    async fn send_to_child(
        &self,
        backend: &Arc<SessionBackend>,
        child: &str,
        prompt: &str,
        references: Value,
    ) -> Result<String, ToolGateError> {
        let references: Vec<crate::ipc::dto::ReferenceEntry> =
            serde_json::from_value(references).unwrap_or_default();
        let request = SessionSendRequest {
            session_id: child.to_owned(),
            text: prompt.to_owned(),
            client_msg_id: ulid::Ulid::new().to_string(),
            thinking_depth: None,
            references,
            provider_id: None,
            model: None,
            subagent_context: None,
            attachments: None,
            priority: Some(0),
            timeout_ms: Some(DELEGATION_TIMEOUT_MS),
            max_attempts: None,
        };
        let backend = Arc::clone(backend);
        let response = tokio::task::spawn_blocking(move || backend.session_send(&request))
            .await
            .map_err(|error| {
                ToolGateError::new("internal", format!("子 Bot 发送任务失败：{error}"))
            })?
            .map_err(|error| ToolGateError::new(error.code.as_str(), error.message))?;
        response
            .get("run_id")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .ok_or_else(|| ToolGateError::new("internal", "子 Bot 发送响应缺少 run_id"))
    }

    async fn wait_child(&self, run_id: &str, child: &str) -> Result<String, String> {
        let run_id =
            aether_core::RunId::new(run_id.to_owned()).map_err(|error| error.to_string())?;
        let child = SessionId::new(child.to_owned()).map_err(|error| error.to_string())?;
        let deadline = tokio::time::Instant::now()
            + Duration::from_millis(u64::try_from(DELEGATION_TIMEOUT_MS).unwrap_or(u64::MAX));
        loop {
            if tokio::time::Instant::now() >= deadline {
                return Err("子 Bot 执行超时".to_owned());
            }
            let run = self
                .reads
                .run(&run_id)
                .await
                .map_err(|error| error.to_string())?
                .ok_or_else(|| "子 Bot run 不存在".to_owned())?;
            match run.status {
                aether_core::RunStatus::Succeeded => break,
                aether_core::RunStatus::Failed => {
                    return Err(run.error.unwrap_or_else(|| "子 Bot run 失败".to_owned()));
                }
                aether_core::RunStatus::Cancelled => return Err("子 Bot run 已取消".to_owned()),
                aether_core::RunStatus::Timeout => return Err("子 Bot run 超时".to_owned()),
                aether_core::RunStatus::Queued | aether_core::RunStatus::Running => {}
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        let messages = self
            .reads
            .messages_latest(&child, 10)
            .await
            .map_err(|error| error.to_string())?;
        Ok(messages
            .iter()
            .rev()
            .find(|message| matches!(message.role, aether_core::MessageRole::Assistant))
            .map(|message| message.content.clone())
            .unwrap_or_default())
    }
}

impl ToolGate for BotDelegationGate {
    fn execute(&self, request: ToolLoopRequest) -> ToolGateFuture<'_> {
        Box::pin(async move {
            match request.tool_name.as_str() {
                "submit_task_result" => self.handle_submit(&request).await,
                "memory.read" | "memory.write" | "memory.append" => {
                    self.handle_memory(&request).await
                }
                name if name.starts_with(crate::bot_kernel::DELEGATE_TOOL_PREFIX) => {
                    self.handle_delegate(&request).await
                }
                other => Err(ToolGateError::new(
                    "unknown_tool",
                    format!("未注册的注入工具：{other}"),
                )),
            }
        })
    }
}

fn delegation_error(error: DelegationError) -> ToolGateError {
    ToolGateError::new(error.code(), format!("Bot 派遣被拒绝：{error:?}"))
}

fn memory_error(error: crate::bot_memory::BotMemoryError) -> ToolGateError {
    ToolGateError::new(error.code(), error.to_string())
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| i64::try_from(duration.as_millis()).unwrap_or(i64::MAX))
        .unwrap_or(0)
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}
