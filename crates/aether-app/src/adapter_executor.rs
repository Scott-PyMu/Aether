//! 生产 run 执行器（M3-02）：核心生命周期 → 适配器会话客户端接线。
//!
//! 职责（`docs/M2-02-证据.md` §4 与 `docs/M2-10-证据.md` §4.3 的承接项）：
//! - 按 `RunRequest.runtime_id` 从监督器取得已就绪连接（未就绪时尝试启动一次）；
//! - 会话映射：核心 `SessionId` ↔ 适配器会话 id；`session.create` 使用
//!   `sessions.config.native_id` 恢复（ADR-005 Mode R），创建后把 `native_id`
//!   写回 `sessions.config`（生产侧持久化由本模块收口）；
//! - 事件转发：适配器 `event` 通知中**核心不拥有**的增量类型（`message.delta` /
//!   `tool.call_*`）经会话/run 归属重写后提交 `EventPipeline`（先日志后广播）；
//!   `run.*` / `session.*` / `message.completed` 由核心生命周期统一产出，不转发
//!   （避免重复事件）；
//! - 工具调用审计（M6-03/ADR-023 §2.1-1）：`tool.call_completed` / `tool.call_failed`
//!   **终态事件落库后**聚合为一条 `tool.call` 审计行（actor=`agent`，resource=工具名，
//!   result=success/failed；detail 脱敏）；经单写队列写入（[`ToolCallAuditSink`]），
//!   失败计数供诊断（不阻断事件转发）；
//! - 终态投影：`RunOutcome` → [`ExecutorOutcome`]（终态行与事件由生命周期落库）；
//!   中断（取消令牌命中）→ 通知适配器 `session.interrupt` 并返回 `Cancelled`。
//!
//! 边界：本模块不写 run/message 行（生命周期负责）、不直接广播（管线负责）。

use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use aether_adapters::connection::{ConnectionState, RequestError};
use aether_adapters::permission_loop::{
    PermissionGate, PermissionGateFuture, PermissionLoop, PermissionLoopProbe,
    PermissionLoopRequest, PermissionLoopSnapshot,
};
use aether_adapters::protocol::DisabledReason;
use aether_adapters::session_client::{
    AdapterSessionClient, RunOutcome, SessionClientError, SessionCreateParams, ToolDefinition,
    ADAPTER_DISCONNECTED_CODE,
};
use aether_adapters::supervisor::{RestartOutcome, RuntimeSupervisor, Supervisor};
use aether_adapters::tool_loop::ToolGate;
use aether_control::{
    session_baseline_from_config, EventPipeline, ExecutorFuture, ExecutorOutcome, RunExecutor,
    RunRequest, SubmitOutcome,
};
use aether_core::{
    Bot, ErrorInfo, EventEnvelope, EventPayload, EventType, RunId, RuntimeId, RuntimeStatus,
    Session, SessionId, TokenUsage, Workspace, WorkspaceSsh, WorkspaceSshAuthKind,
    WorkspaceTransport,
};
use aether_security::{KeychainRef, Redactor, SecretStore};
use aether_store::{AuditLogRecord, ReadPool, StoreCommand, WriteQueue};
use serde_json::{json, Value};
use tokio::runtime::Handle;
use tokio::sync::mpsc::{unbounded_channel, UnboundedReceiver};
use tokio::sync::Mutex as AsyncMutex;

use crate::permission_loop::PermissionServiceGate;

/// 适配器不可用（未注册 / 未就绪 / 无连接）。
pub const ADAPTER_UNAVAILABLE_CODE: &str = "adapter_unavailable";
/// 适配器请求失败（会话创建/发送/超时/断连）。
pub const ADAPTER_REQUEST_FAILED_CODE: &str = "adapter_request_failed";
/// 未映射 run 事件的本地缓冲上限（超过即丢弃并计数，缺口由核心补读恢复）。
pub const PENDING_EVENT_LIMIT: usize = 1024;
/// 工具调用审计动作（ADR-023 附录 A-1：`tool.call`；resource=工具名）。
pub const AUDIT_ACTION_TOOL_CALL: &str = "tool.call";

/// 工具调用终态审计出口（M6-03/ADR-023 §2.1-1）。
///
/// `tool.call_completed` / `tool.call_failed` 的**终态事件落库后**由执行器调用
/// [`ToolCallAuditSink::audit_terminal`]：构造 `tool.call` 审计行并经单写队列追加
/// （`execute` 在队列满时 await 容量——不丢行；队列关闭/写失败计入
/// [`ToolCallAuditSink::failures`] 诊断计数，不影响事件转发主路径）。
#[derive(Clone)]
pub struct ToolCallAuditSink {
    write: WriteQueue,
    handle: Handle,
    /// 脱敏器（构造失败 = `None`：detail 省略，行本体照写；D10 宁可少写内容）。
    redactor: Option<Arc<Redactor>>,
    records: Arc<AtomicU64>,
    failures: Arc<AtomicU64>,
}

impl ToolCallAuditSink {
    pub fn new(write: WriteQueue, handle: Handle) -> Self {
        let redactor = match Redactor::new() {
            Ok(redactor) => Some(Arc::new(redactor)),
            Err(error) => {
                tracing::warn!(error = %error, "工具调用审计脱敏器初始化失败（detail 将省略）");
                None
            }
        };
        Self {
            write,
            handle,
            redactor,
            records: Arc::new(AtomicU64::new(0)),
            failures: Arc::new(AtomicU64::new(0)),
        }
    }

    /// 已落库的工具调用审计行数（诊断/断言）。
    pub fn records(&self) -> u64 {
        self.records.load(Ordering::Relaxed)
    }

    /// 审计写入失败计数（诊断；ADR-023「失败计入诊断」）。
    pub fn failures(&self) -> u64 {
        self.failures.load(Ordering::Relaxed)
    }

    /// artifact 提交失败审计（ADR-043 D-043-6：保留 preview、不改变 tool 终态）。
    pub fn audit_artifact_failure(
        &self,
        session_id: &SessionId,
        run_id: &RunId,
        tool_call_id: &str,
        reason: &str,
    ) {
        let record = AuditLogRecord {
            id: ulid::Ulid::new().to_string(),
            session_id: Some(session_id.as_str().to_owned()),
            runtime_id: None,
            actor: "system".to_owned(),
            action: "artifact.commit_failed".to_owned(),
            resource: Some(format!("tool_call:{tool_call_id}")),
            detail: Some(
                json!({
                    "run_id": run_id.as_str(),
                    "reason": reason,
                })
                .to_string(),
            ),
            result: Some("failed".to_owned()),
            ts: now_ms(),
        };
        let write = self.write.clone();
        let failures = Arc::clone(&self.failures);
        self.handle.spawn(async move {
            if write
                .execute(StoreCommand::InsertAudit { record })
                .await
                .is_err()
            {
                failures.fetch_add(1, Ordering::Relaxed);
            }
        });
    }

    /// 终态工具事件 → `tool.call` 审计行（非终态类型为 no-op）。
    pub fn audit_terminal(&self, session_id: &SessionId, run_id: &RunId, envelope: &EventEnvelope) {
        let (tool_call_id, tool_name, duration_ms, error) = match &envelope.payload {
            EventPayload::ToolCallCompleted(payload) => (
                payload.tool_call_id.as_str().to_owned(),
                payload.tool_name.clone(),
                payload.duration_ms,
                None,
            ),
            EventPayload::ToolCallFailed(payload) => (
                payload.tool_call_id.as_str().to_owned(),
                payload.tool_name.clone(),
                payload.duration_ms,
                Some(payload.error.clone()),
            ),
            _ => return,
        };
        let result = if error.is_some() { "failed" } else { "success" };
        let mut detail = json!({
            "tool_call_id": tool_call_id,
            "run_id": run_id.as_str(),
            "duration_ms": duration_ms,
        });
        if let Some(error) = &error {
            if let Some(object) = detail.as_object_mut() {
                object.insert(
                    "error".to_owned(),
                    json!({
                        "code": error.code,
                        "message": error.message,
                        "recoverable": error.recoverable,
                    }),
                );
            }
        }
        let detail = self.redacted_detail(&detail);
        let record = AuditLogRecord {
            id: ulid::Ulid::new().to_string(),
            session_id: Some(session_id.as_str().to_owned()),
            runtime_id: Some(envelope.runtime_id.as_str().to_owned()),
            actor: "agent".to_owned(),
            action: AUDIT_ACTION_TOOL_CALL.to_owned(),
            resource: Some(tool_name),
            detail,
            result: Some(result.to_owned()),
            ts: envelope.ts,
        };
        self.enqueue(record);
    }

    /// detail 脱敏（D10）：脱敏后仍命中即省略 detail（行本体照写）。
    fn redacted_detail(&self, value: &Value) -> Option<String> {
        let redactor = self.redactor.as_ref()?;
        let redacted = redactor.redact_json(value);
        let line = serde_json::to_string(&redacted).ok()?;
        if redactor.is_clean(&line) {
            Some(line)
        } else {
            tracing::warn!("工具调用审计 detail 脱敏后仍命中密钥模式，已省略（D10）");
            None
        }
    }

    fn enqueue(&self, record: AuditLogRecord) {
        let write = self.write.clone();
        let records = Arc::clone(&self.records);
        let failures = Arc::clone(&self.failures);
        self.handle.spawn(async move {
            match write.execute(StoreCommand::InsertAudit { record }).await {
                Ok(_) => {
                    records.fetch_add(1, Ordering::Relaxed);
                }
                Err(error) => {
                    failures.fetch_add(1, Ordering::Relaxed);
                    tracing::warn!(error = %error, "工具调用审计写入失败（M6-03；计入诊断）");
                }
            }
        });
    }
}

/// 会话归属映射网关（M3-08 生产接线修正）：适配器 `permission.request.session_id`
/// 为**适配器会话 id**，须映射为核心 `sessions.id` 后进入权限服务——否则待审批行
/// 外键失败（`permissions.session_id` → `sessions.id`）且 UI 按核心会话过滤不可见。
///
/// 映射命中后替换 `session_id`；未命中（如提前上报）保持原样，由权限服务按
/// 非法会话处理（存储错误进 `gate_failures`，不静默直通）。
struct SessionMappingGate {
    inner: Arc<PermissionServiceGate>,
    forward: Arc<Mutex<ForwardState>>,
    /// 核心会话 → 在途 run 取消令牌（M9-06：权限等待可经 `session_interrupt` /
    /// `session_pause` / `dispose` 级联取消；设计 D8/M2-05）。
    cancel_tokens: Arc<Mutex<HashMap<SessionId, Arc<aether_control::RunCancelToken>>>>,
}

impl PermissionGate for SessionMappingGate {
    fn decide(&self, mut request: PermissionLoopRequest) -> PermissionGateFuture<'_> {
        let mapped = request
            .session_id
            .as_deref()
            .and_then(|adapter_session| lock(&self.forward).sessions.get(adapter_session).cloned());
        let cancel = mapped
            .as_ref()
            .and_then(|session| lock(&self.cancel_tokens).get(session).cloned());
        if let Some(core_session) = mapped {
            request.session_id = Some(core_session.as_str().to_owned());
        }
        self.inner.decide_with_cancel(request, cancel)
    }
}

/// 执行器权限回环聚合（零直通集成断言；M3-08 DoD7）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ExecutorPermissionStats {
    pub snapshot: PermissionLoopSnapshot,
    pub zero_passthrough: bool,
}

impl ExecutorPermissionStats {
    pub fn summary(&self) -> String {
        format!(
            "{} aggregate_zero_passthrough={}",
            self.snapshot.summary(),
            self.zero_passthrough
        )
    }
}

fn error_info(code: &str, message: impl Into<String>) -> ErrorInfo {
    ErrorInfo {
        code: code.to_owned(),
        message: message.into(),
        recoverable: true,
    }
}

/// 请求错误 → run 收口错误：连接在响应前断开（含进程被禁用/回收）按 D5 归为
/// `adapter_disconnected`（可重试），其余方法级错误保持 `adapter_request_failed`。
fn request_error_info(error: SessionClientError) -> ErrorInfo {
    match error {
        SessionClientError::Request(RequestError::Disconnected { detail })
        | SessionClientError::Request(RequestError::QueueClosed { detail }) => error_info(
            ADAPTER_DISCONNECTED_CODE,
            format!("适配器连接断开：{detail}"),
        ),
        other => error_info(ADAPTER_REQUEST_FAILED_CODE, other.to_string()),
    }
}

/// ADR-046：运行时级请求错误优先透传适配器 `business_code`（登录/CLI 缺失）。
fn runtime_call_error(error: SessionClientError) -> ErrorInfo {
    if let SessionClientError::Request(RequestError::Rpc(rpc)) = &error {
        if let Some(code) = rpc
            .data
            .as_ref()
            .and_then(|data| data.get("business_code"))
            .and_then(Value::as_str)
        {
            return error_info(code, rpc.message.clone());
        }
    }
    request_error_info(error)
}

/// 远端派生监督器即使已接入心跳监控，SSH 连接也可能在监控采样前掉线；
/// 调用方仍据此在请求前检测死连接并重建。
async fn runtime_connection_lost(runtime: &RuntimeSupervisor) -> bool {
    match runtime.connection().await {
        Some(connection) => matches!(connection.state(), ConnectionState::Disconnected(_)),
        None => true,
    }
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    match mutex.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    }
}

/// 会话工作区根（`session.create.workspace`）的配置快照解析。
///
/// M7-08/R15：权限基准在会话创建时固定并持久化到
/// `sessions.config.aether.workspace_baseline_root`；该基准同时作为适配器 CLI 的
/// 工作目录（Claude `cwd` / Codex `--cd` / DSH `session/new.cwd`），保证运行时自身
/// 的工作区边界与核心权限门一致。`None` = 未登记（旧会话），由调用方回退到当前
/// `workspace_id` 绑定。
fn workspace_root_from_config(config: &Value) -> Option<String> {
    match session_baseline_from_config(config) {
        Some(Some(root)) if !root.as_os_str().is_empty() => {
            Some(root.to_string_lossy().into_owned())
        }
        _ => None,
    }
}

/// 事件转发状态（会话/run 归属映射 + 未映射缓冲）。
#[derive(Default)]
struct ForwardState {
    /// 适配器会话 id → 核心会话 id。
    sessions: HashMap<String, SessionId>,
    /// 适配器 run id → (核心会话 id, 核心 run id)。
    runs: HashMap<String, (SessionId, RunId)>,
    /// 适配器 run id → 待映射事件（`session.send` ack 前到达的 delta）。
    pending: HashMap<String, Vec<EventEnvelope>>,
    /// 缓冲溢出丢弃计数（诊断）。
    dropped: u64,
}

impl ForwardState {
    fn register_session(&mut self, adapter_session: &str, core_session: &SessionId) {
        self.sessions
            .insert(adapter_session.to_owned(), core_session.clone());
    }

    /// 注册 run 映射并返回该 run 的缓冲事件（按到达顺序）。
    fn register_run(
        &mut self,
        adapter_run: &str,
        core_session: &SessionId,
        core_run: &RunId,
    ) -> Vec<EventEnvelope> {
        self.runs.insert(
            adapter_run.to_owned(),
            (core_session.clone(), core_run.clone()),
        );
        // 取出该 run 的缓冲事件（未命中即空集合——非错误路径）；取出即摘除表项
        // （M7-06 修复：`mem::take` 会残留空 Vec 表项，`pending` 永不收缩）。
        self.pending.remove(adapter_run).unwrap_or_default()
    }

    /// 处理一条适配器事件：可映射 → 返回 `(核心会话, 核心 run, 事件)`；否则入缓冲。
    fn handle(&mut self, envelope: EventEnvelope) -> Option<(SessionId, RunId, EventEnvelope)> {
        if !forwardable(envelope.event_type()) {
            return None;
        }
        if !self.sessions.contains_key(envelope.session_id.as_str()) {
            return None;
        }
        let adapter_run = envelope
            .run_id
            .as_ref()
            .map(|run| run.as_str().to_owned())?;
        match self.runs.get(&adapter_run).cloned() {
            Some((session, core_run)) => Some((session, core_run, envelope)),
            None => {
                let buffer = self.pending.entry(adapter_run).or_default();
                if buffer.len() < PENDING_EVENT_LIMIT {
                    buffer.push(envelope);
                } else {
                    self.dropped += 1;
                }
                None
            }
        }
    }

    /// 摘除会话相关映射（dispose / 客户端重建）。
    fn remove_session(&mut self, core_session: &SessionId) {
        self.sessions.retain(|_, session| session != core_session);
        self.runs.retain(|_, (session, _)| session != core_session);
    }
}

/// 转发类型白名单：核心生命周期不产出的增量/工具事件。
fn forwardable(event_type: EventType) -> bool {
    matches!(
        event_type,
        EventType::MessageDelta
            | EventType::MessageReasoningDelta
            | EventType::ToolOutputDelta
            | EventType::ToolCallStarted
            | EventType::ToolCallCompleted
            | EventType::ToolCallFailed
    )
}

/// 运行时是否声明 `thinking_depth` 能力（ADR-010：hello/initialize 字符串项，
/// 存在即支持）。连接非 Ready/Degraded 视为未声明（能力门判定时机 = ready 后）。
fn connection_supports_thinking_depth(client: &AdapterSessionClient) -> bool {
    match client.connection().state() {
        ConnectionState::Ready(hello) | ConnectionState::Degraded { hello, .. } => hello
            .runtime
            .capabilities
            .iter()
            .any(|item| item == aether_core::THINKING_DEPTH_CAPABILITY),
        ConnectionState::Connecting | ConnectionState::Disconnected(_) => false,
    }
}

/// 在途 run 取消令牌登记守卫（M9-06）：run 结束时摘除（仅当仍是本次 run 的令牌）。
///
/// `run_retry`/暂停恢复可能在旧执行器 future 收尾前注册新令牌；`Arc::ptr_eq` 保证
/// 旧守卫不会误删新 run 的取消树。
struct CancelTokenGuard {
    map: Arc<Mutex<HashMap<SessionId, Arc<aether_control::RunCancelToken>>>>,
    session: SessionId,
    token: Arc<aether_control::RunCancelToken>,
}

impl Drop for CancelTokenGuard {
    fn drop(&mut self) {
        let mut map = lock(&self.map);
        let current = map.get(&self.session).map(Arc::clone);
        if let Some(current) = current {
            if Arc::ptr_eq(&current, &self.token) {
                map.remove(&self.session);
            }
        }
    }
}

/// 生产 run 执行器（克隆共享同一实例）。
#[derive(Clone)]
pub struct AdapterRunExecutor {
    supervisor: Arc<Supervisor>,
    pipeline: EventPipeline,
    reads: ReadPool,
    write: WriteQueue,
    handle: Handle,
    permission_gate: Option<Arc<PermissionServiceGate>>,
    /// ADR-047：注入工具门（缺省 = 未接线；tool.request 只记录不执行）。
    tool_gate: Option<Arc<dyn ToolGate>>,
    /// M3-08 DoD7：执行器回环探针集合（每个客户端一个；零直通集成断言来源）。
    permission_probes: Arc<Mutex<Vec<Arc<PermissionLoopProbe>>>>,
    /// runtime_id → 会话客户端（连接断开后重建）。
    clients: Arc<AsyncMutex<HashMap<String, Arc<AdapterSessionClient>>>>,
    /// 核心会话 → (runtime_id, 适配器会话 id)。
    adapter_sessions: Arc<Mutex<HashMap<SessionId, (String, String)>>>,
    /// 核心会话 → 当前在途 run 的取消令牌（M9-06：权限等待可经取消树级联取消；
    /// 设计 D8/M2-05 口径）。run 结束即摘除；同一会话内串行。
    cancel_tokens: Arc<Mutex<HashMap<SessionId, Arc<aether_control::RunCancelToken>>>>,
    /// 事件转发状态（与转发任务共享）。
    forward: Arc<Mutex<ForwardState>>,
    /// 工具调用终态审计出口（M6-03/ADR-023）。
    tool_audit: ToolCallAuditSink,
    /// ADR-043 v0.2：artifact store（未接线时 output_ref 丢弃、保留 preview）。
    artifacts: Option<crate::artifact_store::ArtifactStore>,
    /// ADR-043 v0.2：ingest 脱敏器（args/reasoning/tool output/preview）。
    redactor: Option<Arc<Redactor>>,
    /// ADR-045：SSH 凭据库（`None` = 不可用；密码/口令型 SSH 工作区无法远端执行）。
    secrets: Option<Arc<dyn SecretStore>>,
    /// ADR-045：数据目录（known_hosts / 一次性 bridge 配置）。
    data_dir: Option<std::path::PathBuf>,
    /// ADR-045：`ssh:<workspace_id>` → 远端运行时监督器（同工作区共享，按服务器探测）。
    remote_supervisors: Arc<AsyncMutex<HashMap<String, Arc<Supervisor>>>>,
}

#[derive(Default)]
struct BotToolPlan {
    native: Option<Vec<String>>,
    memory: Option<Vec<String>>,
}

impl AdapterRunExecutor {
    pub fn new(
        supervisor: Arc<Supervisor>,
        pipeline: EventPipeline,
        reads: ReadPool,
        write: WriteQueue,
        handle: Handle,
        permission_gate: Option<Arc<PermissionServiceGate>>,
    ) -> Self {
        let tool_audit = ToolCallAuditSink::new(write.clone(), handle.clone());
        let redactor = match Redactor::new() {
            Ok(redactor) => Some(Arc::new(redactor)),
            Err(error) => {
                tracing::warn!(error = %error, "事件 ingest 脱敏器初始化失败（增强内容将不提交）");
                None
            }
        };
        Self {
            supervisor,
            pipeline,
            reads,
            write,
            handle,
            permission_gate,
            tool_gate: None,
            permission_probes: Arc::new(Mutex::new(Vec::new())),
            clients: Arc::new(AsyncMutex::new(HashMap::new())),
            adapter_sessions: Arc::new(Mutex::new(HashMap::new())),
            cancel_tokens: Arc::new(Mutex::new(HashMap::new())),
            forward: Arc::new(Mutex::new(ForwardState::default())),
            tool_audit,
            artifacts: None,
            redactor,
            secrets: None,
            data_dir: None,
            remote_supervisors: Arc::new(AsyncMutex::new(HashMap::new())),
        }
    }

    /// ADR-047：注入 Bot 工具门（`delegate_to_*` / `memory.*` /
    /// `submit_task_result`）。未接线时适配器 `tool.request` 只记录诊断。
    #[must_use]
    pub fn with_tool_gate(mut self, gate: Arc<dyn ToolGate>) -> Self {
        self.tool_gate = Some(gate);
        self
    }

    /// ADR-045：注入 SSH 凭据库与数据目录（启用 SSH 工作区远端执行）。
    #[must_use]
    pub fn with_ssh_context(
        mut self,
        secrets: Option<Arc<dyn SecretStore>>,
        data_dir: impl Into<std::path::PathBuf>,
    ) -> Self {
        self.secrets = secrets;
        self.data_dir = Some(data_dir.into());
        self
    }

    /// 接线 artifact store（ADR-043 v0.2：staging → 脱敏 → 提交）。
    pub fn with_artifact_store(mut self, artifacts: crate::artifact_store::ArtifactStore) -> Self {
        self.artifacts = Some(artifacts);
        self
    }

    /// 工具调用审计出口（统计/断言；M6-03）。
    pub fn tool_audit(&self) -> &ToolCallAuditSink {
        &self.tool_audit
    }

    /// 事件缓冲溢出计数（诊断/测试）。
    pub fn dropped_events(&self) -> u64 {
        lock(&self.forward).dropped
    }

    /// 执行器权限回环探针聚合（M3-08 DoD7 零直通集成证据）。
    ///
    /// 多客户端（断连重建）时逐字段求和；`zero_passthrough` 需全部客户端满足。
    pub fn permission_loop_stats(&self) -> ExecutorPermissionStats {
        let probes = lock(&self.permission_probes);
        let mut snapshot = PermissionLoopSnapshot {
            requests_received: 0,
            requests_invalid: 0,
            decisions: 0,
            resolutions_sent: 0,
            resolution_failures: 0,
            gate_failures: 0,
        };
        let mut zero_passthrough = true;
        for probe in probes.iter() {
            let item = probe.snapshot();
            snapshot.requests_received += item.requests_received;
            snapshot.requests_invalid += item.requests_invalid;
            snapshot.decisions += item.decisions;
            snapshot.resolutions_sent += item.resolutions_sent;
            snapshot.resolution_failures += item.resolution_failures;
            snapshot.gate_failures += item.gate_failures;
            zero_passthrough &= item.zero_passthrough();
        }
        ExecutorPermissionStats {
            snapshot,
            zero_passthrough,
        }
    }

    /// 关闭适配器会话（`session.dispose` 后由命令层调用；幂等）。
    pub async fn dispose_session(&self, session_id: &SessionId) {
        let target = lock(&self.adapter_sessions).remove(session_id);
        let Some((runtime_id, adapter_session)) = target else {
            return;
        };
        lock(&self.forward).remove_session(session_id);
        let client = self.clients.lock().await.get(&runtime_id).cloned();
        if let Some(client) = client {
            let _ = client.dispose(&adapter_session).await;
        }
    }

    /// `session.pause` 下发（M7-03/ADR-017：核心侧受控中断收口后由 `SessionManager`
    /// 经 [`aether_control::PauseNotifier`] 调用；best-effort）。
    ///
    /// 语义：通知适配器取消残余工作、释放运行时侧会话资源；**保留**核心→适配器会话
    /// 映射与 `sessions.config.native_id`（Mode R 重放依赖）。无适配器会话（尚无 run
    /// 或连接重建后未再执行）→ no-op（无残余工作）；失败上抛由调用方记审计/诊断。
    pub async fn pause_session(&self, session_id: &SessionId) -> Result<(), ErrorInfo> {
        let target = lock(&self.adapter_sessions).get(session_id).cloned();
        let Some((runtime_id, adapter_session)) = target else {
            return Ok(());
        };
        let client = self.clients.lock().await.get(&runtime_id).cloned();
        let Some(client) = client else {
            return Ok(());
        };
        client
            .pause(&adapter_session)
            .await
            .map(|_| ())
            .map_err(request_error_info)
    }

    /// 取得/重建 runtime 的会话客户端（确保适配器已就绪）。
    ///
    /// ADR-045：`workspace.transport=ssh` 时从按工作区派生的远端监督器取连接；
    /// 客户端缓存键为 `ssh:<workspace_id>:<runtime_id>`，避免与本地同名运行时混用。
    async fn client_for(
        &self,
        runtime_id: &RuntimeId,
        workspace: Option<&Workspace>,
    ) -> Result<Arc<AdapterSessionClient>, ErrorInfo> {
        let (supervisor, key) = match workspace {
            Some(workspace) if workspace.transport == WorkspaceTransport::Ssh => {
                let supervisor = self.remote_supervisor(workspace).await?;
                (
                    supervisor,
                    format!("ssh:{}:{}", workspace.id.as_str(), runtime_id.as_str()),
                )
            }
            _ => (Arc::clone(&self.supervisor), runtime_id.as_str().to_owned()),
        };
        let mut clients = self.clients.lock().await;
        if let Some(client) = clients.get(&key) {
            if !matches!(
                client.connection().state(),
                ConnectionState::Disconnected(_)
            ) {
                return Ok(Arc::clone(client));
            }
            // 连接断开：丢弃旧客户端及其适配器会话映射（重建时按 Mode R 以
            // `sessions.config.native_id` 恢复；新客户端不识别旧会话 id）。
            clients.remove(&key);
            let stale: Vec<SessionId> = lock(&self.adapter_sessions)
                .iter()
                .filter(|(_, (runtime, _))| runtime == &key)
                .map(|(session_id, _)| session_id.clone())
                .collect();
            for session_id in stale {
                lock(&self.adapter_sessions).remove(&session_id);
                lock(&self.forward).remove_session(&session_id);
            }
        }
        let runtime = supervisor.get(runtime_id.as_str()).ok_or_else(|| {
            error_info(
                ADAPTER_UNAVAILABLE_CODE,
                format!("runtime {} 未注册（监督器白名单）", runtime_id.as_str()),
            )
        })?;
        if runtime.status().await == aether_core::RuntimeStatus::Ready {
            // 远端派生监督器也可能在心跳采样窗口内遇到 SSH bridge 退出：状态仍为
            // ready 但连接已断开。这里检测死连接并重建，避免后续请求直接失败。
            if runtime_connection_lost(&runtime).await {
                let outcome = runtime
                    .restart(
                        DisabledReason::Crashed,
                        "运行时连接已断开，正在重新建立",
                    )
                    .await;
                if !matches!(outcome, RestartOutcome::Ready) {
                    return Err(error_info(
                        ADAPTER_UNAVAILABLE_CODE,
                        format!("runtime {} 重连失败：{outcome:?}", runtime_id.as_str()),
                    ));
                }
            }
        } else {
            let outcome = runtime.start().await;
            if !outcome.is_ready() {
                return Err(error_info(
                    ADAPTER_UNAVAILABLE_CODE,
                    format!("runtime {} 未就绪：{outcome:?}", runtime_id.as_str()),
                ));
            }
        }
        let connection = runtime.connection().await.ok_or_else(|| {
            error_info(
                ADAPTER_UNAVAILABLE_CODE,
                format!("runtime {} 无活动连接", runtime_id.as_str()),
            )
        })?;
        let (sink, receiver) = unbounded_channel();
        let permission_loop = self.permission_gate.clone().map(|gate| {
            // M3-08：适配器会话 id → 核心会话 id 映射（待审批行外键与 UI 过滤一致）。
            let mapping: Arc<dyn PermissionGate> = Arc::new(SessionMappingGate {
                inner: gate,
                forward: Arc::clone(&self.forward),
                cancel_tokens: Arc::clone(&self.cancel_tokens),
            });
            let loop_ = PermissionLoop::new(mapping);
            lock(&self.permission_probes).push(loop_.probe());
            loop_
        });
        let client = Arc::new(AdapterSessionClient::with_channels(
            Arc::clone(&connection),
            permission_loop,
            Some(sink),
        ));
        if let Some(gate) = &self.tool_gate {
            let tool_loop = aether_adapters::tool_loop::ToolLoop::new(
                Arc::clone(&connection),
                Arc::clone(gate),
            );
            client.attach_tool_loop(Some(Arc::new(tool_loop))).await;
        }
        self.spawn_forwarder(receiver);
        clients.insert(key, Arc::clone(&client));
        Ok(client)
    }

    /// ADR-046：运行时级模型清单（本地/远端由 `workspace.transport` 决定）。
    pub async fn runtime_models(
        &self,
        runtime_id: &RuntimeId,
        workspace: Option<&Workspace>,
    ) -> Result<Value, ErrorInfo> {
        let client = self.client_for(runtime_id, workspace).await?;
        client.models_list().await.map_err(runtime_call_error)
    }

    /// ADR-046：运行时登录态（本地/远端由 `workspace.transport` 决定）。
    pub async fn runtime_auth_status(
        &self,
        runtime_id: &RuntimeId,
        workspace: Option<&Workspace>,
    ) -> Result<Value, ErrorInfo> {
        let client = self.client_for(runtime_id, workspace).await?;
        client.auth_status().await.map_err(runtime_call_error)
    }

    /// ADR-046：启动设备码登录（本地/远端由 `workspace.transport` 决定）。
    pub async fn runtime_auth_login(
        &self,
        runtime_id: &RuntimeId,
        workspace: Option<&Workspace>,
    ) -> Result<Value, ErrorInfo> {
        let client = self.client_for(runtime_id, workspace).await?;
        client.auth_login().await.map_err(runtime_call_error)
    }

    /// ADR-045/ADR-046：按 SSH 工作区准备远端运行时（`runtimes_list` / `session_create`
    /// 的服务器探测入口）。本地工作区直接返回本机监督器。
    ///
    /// 启动 `cold` 运行时；`ready` 但底层连接已断开（SSH 空闲掉线）时重建；
    /// 已 `disabled` 保持原因等待用户处理，避免 UI 重取列表时反复拉起远端适配器。
    pub async fn prepare_workspace_runtimes(
        &self,
        workspace: &Workspace,
        preferences: &BTreeMap<String, bool>,
    ) -> Result<Arc<Supervisor>, ErrorInfo> {
        if workspace.transport != WorkspaceTransport::Ssh {
            return Ok(Arc::clone(&self.supervisor));
        }
        let supervisor = self.remote_supervisor(workspace).await?;
        let mut tasks = tokio::task::JoinSet::new();
        for id in supervisor.runtime_ids() {
            let Some(runtime) = supervisor.get(&id) else {
                continue;
            };
            let enabled = preferences
                .get(&id)
                .copied()
                .unwrap_or(runtime.manifest().enabled);
            let status = runtime.status().await;
            if !enabled {
                if status == RuntimeStatus::Cold {
                    runtime
                        .apply_startup_disabled(format!(
                            "启动期偏好为已禁用（runtimes.enabled=0）；不拉起远端运行时 {id}"
                        ))
                        .await;
                }
                continue;
            }
            if status == RuntimeStatus::Cold {
                tasks.spawn(async move {
                    let _ = runtime.start().await;
                });
            } else if status == RuntimeStatus::Ready && runtime_connection_lost(&runtime).await {
                // SSH 连接可能在空闲后断开：重取列表时主动重建，避免继续暴露陈旧 ready。
                tasks.spawn(async move {
                    let _ = runtime
                        .restart(
                            DisabledReason::Crashed,
                            "远端适配器连接已断开，正在重新连接",
                        )
                        .await;
                });
            }
        }
        while tasks.join_next().await.is_some() {}
        Ok(supervisor)
    }

    /// ADR-045：取得/创建 SSH 工作区的远端监督器（本地 bridge 子进程 + 远端 adapter-host）。
    ///
    /// 同一工作区的全部运行时共用一个派生监督器；每个运行时各自持有 bridge 配置与
    /// 独立 SSH 连接，客户端缓存键仍按 `ssh:<workspace_id>:<runtime_id>` 区分。
    async fn remote_supervisor(&self, workspace: &Workspace) -> Result<Arc<Supervisor>, ErrorInfo> {
        let key = format!("ssh:{}", workspace.id.as_str());
        let mut supervisors = self.remote_supervisors.lock().await;
        if let Some(supervisor) = supervisors.get(&key) {
            return Ok(Arc::clone(supervisor));
        }
        let ssh = workspace.ssh.as_ref().ok_or_else(|| {
            error_info(
                ADAPTER_UNAVAILABLE_CODE,
                "SSH 工作区缺少 ssh 元数据".to_owned(),
            )
        })?;
        let daemon = std::env::current_exe().map_err(|error| {
            error_info(
                ADAPTER_UNAVAILABLE_CODE,
                format!("无法解析 aetherd 路径：{error}"),
            )
        })?;
        let mut specs = Vec::new();
        for id in self.supervisor.runtime_ids() {
            let Some(base) = self.supervisor.get(&id) else {
                continue;
            };
            let runtime_id = RuntimeId::new(id.clone()).map_err(|error| {
                error_info(
                    ADAPTER_UNAVAILABLE_CODE,
                    format!("runtime_id 非法（{id}）：{error}"),
                )
            })?;
            let mut spec = base.spec().clone();
            let remote_args = spec.manifest.args.clone();
            let config_path =
                self.write_bridge_config(workspace, ssh, &runtime_id, &remote_args)?;
            spec.manifest.program = daemon.clone();
            spec.manifest.args = vec![
                "ssh-exec".to_owned(),
                "--config".to_owned(),
                config_path.to_string_lossy().into_owned(),
            ];
            spec.manifest.name = format!("{} (SSH {})", spec.manifest.name, ssh.host);
            spec.manifest.version = ssh
                .runtime_version
                .clone()
                .unwrap_or_else(|| spec.manifest.version.clone());
            spec.launch_token = aether_adapters::supervisor::new_launch_token();
            specs.push(spec);
        }
        if specs.is_empty() {
            return Err(error_info(
                ADAPTER_UNAVAILABLE_CODE,
                "SSH 远端监督器缺少已注册运行时".to_owned(),
            ));
        }
        let supervisor = Arc::new(self.supervisor.derive(specs).map_err(|error| {
            error_info(
                ADAPTER_UNAVAILABLE_CODE,
                format!("SSH 远端监督器创建失败：{error}"),
            )
        })?);
        // `derive` 只复制注册表，不继承主监督器启动时挂接的监控任务。为派生运行时
        // 接入同样的心跳/资源监控（D5 10s `health.ping` + 进程存活检查）：
        // SSH 连接保持活跃；bridge 空闲退出或远端不可达时自动重启，并经共享观察者
        // 广播 `runtime.status_changed`，让对应 Agent 立即显示不可用/恢复。
        // 句柄丢弃即后台 detached 运行，随 daemon 生命周期回收（与启动预热任务同口径）。
        let _ = supervisor.spawn_monitors();
        supervisors.insert(key, Arc::clone(&supervisor));
        Ok(supervisor)
    }

    /// ADR-045：写一次性 bridge 配置（含凭据；bridge 读后删除）。
    fn write_bridge_config(
        &self,
        workspace: &Workspace,
        ssh: &WorkspaceSsh,
        runtime_id: &RuntimeId,
        remote_args: &[String],
    ) -> Result<std::path::PathBuf, ErrorInfo> {
        let secret = self.ssh_secret(ssh)?;
        let auth = match ssh.auth_kind {
            WorkspaceSshAuthKind::Password => json!({
                "kind": "password",
                "password": secret.unwrap_or_default(),
            }),
            WorkspaceSshAuthKind::PrivateKey => json!({
                "kind": "private_key",
                "key_path": ssh.key_path.clone().unwrap_or_default(),
                "passphrase": secret,
            }),
            WorkspaceSshAuthKind::Agent => json!({ "kind": "agent" }),
        };
        let version = ssh.runtime_version.clone().unwrap_or_default();
        let config = json!({
            "host": ssh.host.clone(),
            "port": ssh.port,
            "username": ssh.username.clone(),
            "auth": auth,
            "known_hosts": self.data_dir.as_ref().map(|dir| {
                dir.join("ssh")
                    .join("known_hosts")
                    .to_string_lossy()
                    .into_owned()
            }),
            "host_key_policy": if ssh.host_key_fingerprint.is_some() { "strict" } else { "tofu" },
            "cwd": workspace.root_path.clone(),
            "program": format!("$HOME/.aether/ssh-runtime/{version}/aether-adapter-host"),
            "args": remote_args,
            "env": {},
        });
        let dir = self
            .data_dir
            .as_ref()
            .ok_or_else(|| error_info(ADAPTER_UNAVAILABLE_CODE, "SSH 数据目录未接线"))?
            .join("ssh");
        std::fs::create_dir_all(&dir).map_err(|error| {
            error_info(
                ADAPTER_UNAVAILABLE_CODE,
                format!("SSH 配置目录创建失败：{error}"),
            )
        })?;
        let path = dir.join(format!(
            "bridge-{}-{}.json",
            workspace.id.as_str(),
            runtime_id.as_str()
        ));
        std::fs::write(&path, config.to_string()).map_err(|error| {
            error_info(
                ADAPTER_UNAVAILABLE_CODE,
                format!("SSH bridge 配置写入失败：{error}"),
            )
        })?;
        // 配置含一次性凭据：Unix 收紧到 0600（Windows 依赖数据目录 ACL）。
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
        }
        Ok(path)
    }

    fn ssh_secret(&self, ssh: &WorkspaceSsh) -> Result<Option<String>, ErrorInfo> {
        let Some(reference) = ssh.credential_ref.as_deref() else {
            return Ok(None);
        };
        let store = self.secrets.as_ref().ok_or_else(|| {
            error_info(
                ADAPTER_UNAVAILABLE_CODE,
                "SSH 凭据库不可用（密码/口令型工作区无法远端执行）",
            )
        })?;
        let reference = KeychainRef::parse(reference).map_err(|error| {
            error_info(
                ADAPTER_UNAVAILABLE_CODE,
                format!("SSH 凭据引用非法：{error}"),
            )
        })?;
        let value = store.get(&reference).map_err(|error| {
            error_info(
                ADAPTER_UNAVAILABLE_CODE,
                format!("SSH 凭据读取失败：{error}"),
            )
        })?;
        Ok(Some(value.expose().to_owned()))
    }

    /// 启动事件转发任务（每个客户端一个；通道关闭即退出）。
    fn spawn_forwarder(&self, receiver: UnboundedReceiver<EventEnvelope>) {
        let forward = Arc::clone(&self.forward);
        let pipeline = self.pipeline.clone();
        let tool_audit = self.tool_audit.clone();
        let artifacts = self.artifacts.clone();
        let redactor = self.redactor.clone();
        self.handle.spawn(async move {
            forward_loop(forward, pipeline, tool_audit, artifacts, redactor, receiver).await;
        });
    }

    /// 解析会话运行目录（`session.create.workspace`）。
    ///
    /// 优先使用创建时固定的权限基准快照（M7-08/R15：改派不重算，运行时自身工作区
    /// 边界与核心权限门一致）；旧会话（无快照）回退当前 `sessions.workspace_id`
    /// 对应工作区根。未绑定工作区 → `None`（适配器保持自身缺省 cwd，兼容既有行为）。
    /// ADR-045：会话绑定的工作区记录（判断是否 SSH 传输）。
    async fn session_workspace_record(
        &self,
        session: &Session,
    ) -> Result<Option<Workspace>, ErrorInfo> {
        let Some(workspace_id) = session.workspace_id.as_ref() else {
            return Ok(None);
        };
        self.reads.workspace(workspace_id).await.map_err(|error| {
            error_info(
                ADAPTER_UNAVAILABLE_CODE,
                format!("会话工作区读取失败：{error}"),
            )
        })
    }

    async fn session_workspace(&self, session: &Session) -> Option<String> {
        if let Some(root) = workspace_root_from_config(&session.config) {
            return Some(root);
        }
        let workspace_id = session.workspace_id.as_ref()?;
        match self.reads.workspace(workspace_id).await {
            Ok(Some(workspace)) if !workspace.root_path.is_empty() => Some(workspace.root_path),
            Ok(_) => None,
            Err(error) => {
                tracing::warn!(
                    session_id = %session.id,
                    error = %error,
                    "会话工作区读取失败（workspace 不透传，适配器使用自身 cwd）"
                );
                None
            }
        }
    }

    /// ADR-047 T0-1/T2-3：单 Bot 会话的运行时原生工具计划。
    ///
    /// - `native`：原生工具白名单（仅 `enforced` 运行时；`prompt_only` 为 `None`）；
    /// - `memory`：通过运行时原生 MCP 暴露的记忆工具（所有运行时；空白名单不暴露）。
    ///
    /// Bot 记录缺失/读取失败时降级为空计划，权限门仍按会话基准收口。
    async fn bot_tool_plan(&self, session: &Session) -> BotToolPlan {
        if session.session_type != aether_core::SessionType::SingleBot {
            return BotToolPlan::default();
        }
        let Some(bot_id) = session.bot_id.as_ref() else {
            return BotToolPlan::default();
        };
        match self.reads.bot(bot_id).await {
            Ok(Some(bot)) => {
                let native = aether_security::bot_gate::native_tool_allowlist(
                    session.runtime_id.as_str(),
                    &bot.tool_allowlist,
                    bot.memory_enabled,
                );
                let memory = aether_security::bot_gate::memory_tool_allowlist(
                    &bot.tool_allowlist,
                    bot.memory_enabled,
                    &bot.permission,
                );
                BotToolPlan {
                    native,
                    memory: (!memory.is_empty()).then_some(memory),
                }
            }
            Ok(None) => {
                tracing::warn!(
                    session_id = %session.id,
                    bot_id = %bot_id,
                    "Bot 记录缺失：不下发原生工具白名单/记忆工具"
                );
                BotToolPlan::default()
            }
            Err(error) => {
                tracing::warn!(
                    session_id = %session.id,
                    bot_id = %bot_id,
                    error = %error,
                    "Bot 读取失败：不下发原生工具白名单/记忆工具"
                );
                BotToolPlan::default()
            }
        }
    }

    /// ADR-047 T3-2：普通助手会话的 `delegate_to_*` 工具注入目录。
    ///
    /// 只对普通助手会话计算；单 Bot/子 Bot 会话为空（深度 1）。运行期熔断开关
    /// `enable_session_bot_delegation=false` 时为空。
    /// ADR-047 T3-2：派遣达上限后，通知支持的适配器动态移除 `delegate_to_*`。
    ///
    /// 仅 `supports_dynamic_tools=true` 的运行时（当前为 mock）会真正更新工具目录；
    /// 官方运行时不会收到调用，工具门仍按配额硬拒绝。
    pub async fn refresh_delegation_tools(&self, session: &Session) -> Result<bool, ErrorInfo> {
        if session.session_type == aether_core::SessionType::SingleBot {
            return Ok(false);
        }
        let catalog = aether_security::bot_gate::runtime_catalog(session.runtime_id.as_str());
        if !catalog.supports_dynamic_tools {
            return Ok(false);
        }
        let tools = self.delegation_tool_definitions(session).await;
        let workspace = self.session_workspace_record(session).await?;
        let client = self
            .client_for(&session.runtime_id, workspace.as_ref())
            .await?;
        client
            .update_tools(session.id.as_str(), &tools)
            .await
            .map_err(request_error_info)?;
        Ok(true)
    }

    async fn delegation_tool_definitions(&self, session: &Session) -> Vec<ToolDefinition> {
        if session.session_type == aether_core::SessionType::SingleBot {
            return Vec::new();
        }
        let enabled = match self
            .reads
            .setting(aether_core::ENABLE_SESSION_BOT_DELEGATION_KEY)
            .await
        {
            Ok(Some(value)) => value != "false",
            Ok(None) => true,
            Err(error) => {
                tracing::warn!(error = %error, "Bot 派遣开关读取失败（按默认开启）");
                true
            }
        };
        if !enabled {
            return Vec::new();
        }
        let bots = match self.reads.bots(false).await {
            Ok(bots) => bots,
            Err(error) => {
                tracing::warn!(error = %error, "Bot 名册读取失败（不注入派遣工具）");
                return Vec::new();
            }
        };
        crate::bot_kernel::delegation_tools(
            session,
            &bots,
            crate::bot_kernel::DelegationConfig { enabled, depth: 0 },
        )
        .into_iter()
        .map(|tool| ToolDefinition {
            name: tool.name,
            description: Some(tool.description),
            input_schema: json!({
                "type": "object",
                "required": ["intent", "prompt"],
                "properties": {
                    "intent": {"type": "string", "description": "一句话调用意图"},
                    "prompt": {"type": "string", "description": "交给目标 Bot 的完整任务"},
                    "context_refs": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "required": ["kind", "path"],
                            "properties": {
                                "kind": {"type": "string"},
                                "path": {"type": "string"}
                            }
                        }
                    }
                }
            }),
        })
        .collect()
    }

    /// 确保核心会话在适配器侧存在（Mode R：携带 `native_id` 恢复）。
    ///
    /// `thinking_depth` 为已过能力门的会话级生效值（`None` = 运行时未声明该能力，
    /// 不透传；ADR-010）。
    ///
    /// ADR-028 v0.9：`selection` 为旧会话补选目标（provider + 可选 model）；
    /// `force_create=true` 时即使已有适配器会话映射也重新下发 `session.create`
    /// （携带同一 `native_id`，由适配器复制/采用原生状态；不静默重建）。
    /// ADR-048：核验会话 MCP 快照并解析凭据（凭据仅在内存解析；失败条目先过滤重写）。
    async fn session_mcp_servers(
        &self,
        session: &Session,
    ) -> Result<serde_json::Value, ErrorInfo> {
        let servers = crate::extensions::snapshot::prepare_session_mcp(
            &self.reads,
            &self.write,
            self.secrets.as_ref(),
            session.id.as_str(),
            session.runtime_id.as_str(),
        )
        .await
        .map_err(|error| match error {
            crate::extensions::snapshot::SnapshotError::Storage(detail) => {
                error_info("storage_error", detail)
            }
            crate::extensions::snapshot::SnapshotError::SecretUnavailable(detail) => {
                error_info("credential_store_unavailable", detail)
            }
        })?;
        Ok(serde_json::Value::Array(servers))
    }

    /// 读取会话所属 Bot，用于按 Bot 实际执行 Agent 投递扩展。
    async fn session_bot(&self, session: &Session) -> Option<Bot> {
        let bot_id = session.bot_id.as_ref()?;
        match self.reads.bot(bot_id).await {
            Ok(Some(bot)) => Some(bot),
            Ok(None) => {
                tracing::warn!(session_id = %session.id, bot_id = %bot_id, "会话绑定的 Bot 不存在，跳过扩展投递");
                None
            }
            Err(error) => {
                tracing::warn!(session_id = %session.id, bot_id = %bot_id, error = %error, "Bot 读取失败，跳过扩展投递");
                None
            }
        }
    }

    /// ADR-048：按 Bot 绑定与该会话实际执行的 Agent 计算本机会话 Skill 视图目录。
    async fn session_skill_dirs(
        &self,
        session: &Session,
    ) -> Result<Option<serde_json::Value>, ErrorInfo> {
        if session.session_type != aether_core::SessionType::SingleBot {
            return Ok(None);
        }
        let Some(bot) = self.session_bot(session).await else {
            return Ok(None);
        };
        if bot.execution_target != aether_core::BotExecutionTarget::Local {
            return Ok(None);
        }
        let assets = crate::extensions::service::enabled_bot_skills(
            &self.reads,
            bot.id.as_str(),
            session.runtime_id.as_str(),
        )
        .await
        .map_err(|error| error_info("extension_skill_delivery_failed", error))?;
        if assets.is_empty() {
            return Ok(None);
        }
        let runtime = session.runtime_id.as_str();
        if !matches!(runtime, "deepseek-harness" | "codex" | "claude-code") {
            return Ok(None);
        }
        let data_dir = self.data_dir.as_deref().ok_or_else(|| {
            error_info("storage_error", "缺少数据目录，无法构建 Bot Skill 视图")
        })?;
        let entries: Vec<(String, String)> = assets
            .iter()
            .map(|asset| (asset.name.clone(), asset.path.clone()))
            .collect();
        let root = crate::extensions::views::sync_bot_skill_root(
            data_dir,
            bot.id.as_str(),
            runtime,
            &entries,
        )
        .map_err(|error| error_info("extension_skill_delivery_failed", error))?;
        if runtime == "deepseek-harness" {
            Ok(Some(json!([root.to_string_lossy().to_string()])))
        } else {
            let dirs: Vec<String> = assets
                .iter()
                .map(|asset| root.join(&asset.name).to_string_lossy().into_owned())
                .collect();
            Ok(Some(json!(dirs)))
        }
    }

    async fn ensure_adapter_session(
        &self,
        client: &AdapterSessionClient,
        session: &Session,
        thinking_depth: Option<u8>,
        selection: Option<(&str, Option<&str>)>,
        force_create: bool,
    ) -> Result<String, ErrorInfo> {
        if !force_create {
            if let Some((_, adapter_session)) =
                lock(&self.adapter_sessions).get(&session.id).cloned()
            {
                return Ok(adapter_session);
            }
        }
        let native_id = session
            .config
            .get("native_id")
            .and_then(Value::as_str)
            .map(str::to_owned);
        // M3-08/D14：工作区记忆注入随 `session.create` 下发（`sessions.system_prompt`
        // 由会话创建路径写入；旧适配器忽略未知字段，ADR-003 兼容）。
        // M3-10/ADR-010：`thinking_depth` 仅在运行时声明能力时透传。
        // M7-06/ADR-024：`permission_mode` 档位随 `session.create` 下发（适配器投影为
        // 运行时启动参数；仅新会话生效——在途会话判定参数不受后续档位变更影响）。
        // ADR-028：`provider_id` 从 `sessions.config.aether.provider_id` 读取，供
        // 适配器向 broker 按需取凭据；缺省 = 旧单供应商 env 路径。
        let provider_id = match selection {
            Some((provider_id, _)) => Some(provider_id.to_owned()),
            None => session
                .config
                .get("aether")
                .and_then(|value| value.get("provider_id"))
                .and_then(Value::as_str)
                .map(str::to_owned),
        };
        let model = match selection {
            Some((_, Some(model))) => Some(model.to_owned()),
            _ => session.model.clone(),
        };
        // 会话工作区根随 `session.create` 下发：适配器投影为 CLI 工作目录
        // （Claude `cwd` / Codex `--cd` / DSH `session/new.cwd`），否则 CLI 继承
        // 适配器进程 cwd（aetherd 启动目录，通常是安装目录——不是用户配置的工作区）。
        let workspace_record = self.session_workspace_record(session).await?;
        let workspace = self.session_workspace(session).await;
        if let Some(root) = workspace.as_deref() {
            tracing::debug!(
                session_id = %session.id,
                workspace = root,
                "session.create 下发会话工作区（适配器 CLI 工作目录）"
            );
        }
        let session_bot = self.session_bot(session).await;
        let remote_skill_delivery = match (workspace_record.as_ref(), session_bot.as_ref()) {
            (Some(record), Some(bot))
                if record.transport == WorkspaceTransport::Ssh
                    && session.session_type == aether_core::SessionType::SingleBot =>
            {
                Some(
                    crate::extensions::remote::sync_remote_session_skills(
                        &self.reads,
                        self.data_dir.as_deref(),
                        self.secrets.as_ref(),
                        record,
                        bot.id.as_str(),
                        session.runtime_id.as_str(),
                    )
                    .await
                    .map_err(|error| {
                        error_info("extension_remote_skill_delivery_failed", error)
                    })?,
                )
            }
            _ => None,
        };
        let session_mcp_servers = self.session_mcp_servers(session).await?;
        let session_skill_dirs = if let Some(delivery) = &remote_skill_delivery {
            if session.runtime_id.as_str() == "deepseek-harness" {
                Some(json!([delivery.remote_root.clone()]))
            } else if delivery.skill_dirs.is_empty() {
                None
            } else {
                Some(json!(delivery.skill_dirs))
            }
        } else {
            self.session_skill_dirs(session).await?
        };
        let injected_tools = self.delegation_tool_definitions(session).await;
        if !injected_tools.is_empty() {
            tracing::debug!(
                session_id = %session.id,
                tools = injected_tools.len(),
                "session.create 下发 Bot 派遣工具"
            );
        }
        // ADR-047 T0-1/T2-3：单 Bot 会话把规范化白名单投影为运行时原生工具策略；
        // 记忆工具通过运行时原生 MCP 暴露（不依赖动态注入能力）。
        let tool_plan = self.bot_tool_plan(session).await;
        if let Some(allowlist) = tool_plan.native.as_deref() {
            tracing::debug!(
                session_id = %session.id,
                runtime = %session.runtime_id,
                tools = allowlist.len(),
                "session.create 下发 Bot 原生工具白名单"
            );
        }
        if let Some(memory) = tool_plan.memory.as_deref() {
            tracing::debug!(
                session_id = %session.id,
                runtime = %session.runtime_id,
                tools = memory.len(),
                "session.create 下发 Bot 记忆工具（MCP）"
            );
        }
        let created = client
            .create_session_with_all_options(SessionCreateParams {
                title: Some(&session.title),
                native_id: native_id.as_deref(),
                model: model.as_deref(),
                system_prompt: session.system_prompt.as_deref(),
                thinking_depth,
                permission_mode: Some(session.permission_mode.as_str()),
                provider_id: provider_id.as_deref(),
                workspace: workspace.as_deref(),
                mcp_servers: Some(&session_mcp_servers),
                skill_dirs: session_skill_dirs.as_ref(),
                tools: (!injected_tools.is_empty()).then_some(injected_tools.as_slice()),
                aether_session_id: Some(session.id.as_str()),
                tool_allowlist: tool_plan.native.as_deref(),
                memory_tools: tool_plan.memory.as_deref(),
            })
            .await
            .map_err(request_error_info)?;
        if let Some(native_id) = &created.native_id {
            let mut config = session.config.clone();
            match config.as_object_mut() {
                Some(object) => {
                    object.insert("native_id".to_owned(), Value::String(native_id.clone()));
                }
                None => config = json!({ "native_id": native_id }),
            }
            if let Err(error) = self
                .write
                .execute(StoreCommand::UpdateSessionConfig {
                    session_id: session.id.clone(),
                    config,
                    updated_at: now_ms(),
                })
                .await
            {
                tracing::warn!(
                    session_id = %session.id,
                    error = %error,
                    "native_id 写回 sessions.config 失败（Mode R 恢复将退化为新会话）"
                );
            }
        }
        lock(&self.forward).register_session(&created.session_id, &session.id);
        lock(&self.adapter_sessions).insert(
            session.id.clone(),
            (
                session.runtime_id.as_str().to_owned(),
                created.session_id.clone(),
            ),
        );
        Ok(created.session_id)
    }

    /// ADR-028 v0.9：旧会话补选的适配器准备（配置物化 + 原生状态采用 + ack）。
    ///
    /// 核心必须在**准备成功后**才持久化 provider/model；失败返回错误、不重建原生会话，
    /// 由命令层保持只读且不写入 `sessions`。仅在会话空闲/无在途 run 时调用。
    pub async fn prepare_session_selection(
        &self,
        session_id: &SessionId,
        provider_id: &str,
        model: Option<&str>,
    ) -> Result<(), ErrorInfo> {
        let session = self
            .reads
            .session(session_id)
            .await
            .map_err(|error| error_info("storage_error", error.to_string()))?
            .ok_or_else(|| {
                error_info(
                    "session_not_found",
                    format!("会话不存在：{}", session_id.as_str()),
                )
            })?;
        let workspace = self.session_workspace_record(&session).await?;
        let client = self
            .client_for(&session.runtime_id, workspace.as_ref())
            .await?;
        let supported = connection_supports_thinking_depth(&client);
        let depth = if supported {
            Some(session.thinking_depth)
        } else {
            None
        };
        self.ensure_adapter_session(&client, &session, depth, Some((provider_id, model)), true)
            .await
            .map(|_| ())
    }

    async fn execute_inner(&self, request: &RunRequest) -> Result<ExecutorOutcome, ErrorInfo> {
        // M9-06：登记本次 run 的取消令牌——适配器 `permission.request` 映射到核心会话后，
        // 权限等待绑定同一取消树（`session_interrupt`/`session_pause`/`dispose` 级联取消，
        // 审计 `permission.cancelled`；设计 D8/M2-05）。
        let _cancel_guard = {
            let token = Arc::new(request.cancel.clone());
            lock(&self.cancel_tokens).insert(request.session_id.clone(), Arc::clone(&token));
            CancelTokenGuard {
                map: Arc::clone(&self.cancel_tokens),
                session: request.session_id.clone(),
                token,
            }
        };
        let session = self
            .reads
            .session(&request.session_id)
            .await
            .map_err(|error| error_info("storage_error", error.to_string()))?
            .ok_or_else(|| {
                error_info(
                    "session_not_found",
                    format!("会话不存在：{}", request.session_id.as_str()),
                )
            })?;
        let workspace = self.session_workspace_record(&session).await?;
        let client = self
            .client_for(&request.runtime_id, workspace.as_ref())
            .await?;
        // M3-10/ADR-010 能力门（判定时机 = runtime ready 后）：运行时在
        // `hello.runtime.capabilities` / `initialize` 响应中以字符串项
        // `thinking_depth` 声明支持。未声明 → 会话级改写为缺省 2、run 落缺省 2、
        // 字段不透传（非阻断；延迟判定路径不产生响应警告）。
        let supported = connection_supports_thinking_depth(&client);
        // 支持：会话级值透传 `session.create`；显式覆盖透传 `session.send`（仅本次 run）。
        // 未支持：字段一律不透传（`sessions`/`runs` 已按缺省 2 落库/改写）。
        let (session_depth, send_override) = if supported {
            (
                Some(session.thinking_depth),
                if request.thinking_override {
                    Some(request.thinking_depth)
                } else {
                    None
                },
            )
        } else {
            (None, None)
        };
        if !supported {
            // 延迟能力门落库（ADR-010：sessions 改写缺省 2、runs 落缺省 2）；
            // 落库失败仅诊断，不阻断 run（能力门非阻断语义）。
            if session.thinking_depth != aether_core::THINKING_DEPTH_DEFAULT {
                let outcome = self
                    .write
                    .execute(StoreCommand::UpdateSessionThinkingDepth {
                        session_id: session.id.clone(),
                        thinking_depth: aether_core::THINKING_DEPTH_DEFAULT,
                        updated_at: now_ms(),
                    })
                    .await;
                if let Err(error) = outcome {
                    tracing::warn!(
                        session_id = %session.id,
                        error = %error,
                        "思考深度能力门：sessions.thinking_depth 改写缺省 2 失败（仅诊断）"
                    );
                }
            }
            if request.thinking_depth != aether_core::THINKING_DEPTH_DEFAULT {
                let outcome = self
                    .write
                    .execute(StoreCommand::UpdateRunThinkingDepth {
                        run_id: request.run_id.clone(),
                        thinking_depth: aether_core::THINKING_DEPTH_DEFAULT,
                    })
                    .await;
                if let Err(error) = outcome {
                    tracing::warn!(
                        run_id = %request.run_id,
                        error = %error,
                        "思考深度能力门：runs.thinking_depth 改写缺省 2 失败（仅诊断）"
                    );
                }
            }
        }
        let adapter_session = self
            .ensure_adapter_session(&client, &session, session_depth, None, false)
            .await?;
        // 适配器侧幂等键（ADR-005「适配器侧对 client_msg_id 同样去重」）取**核心 run id**：
        // 每次派发（含 M3-06 `run_retry` 重放）都是一个新 run，必须产生新的适配器 run；
        // 核心侧的重复 `session.send` 已由存储层 `UNIQUE(session_id, client_msg_id)`
        // 在到达适配器之前去重（ADR-005 持久化支撑），因此以 run id 为键不丢失去重语义，
        // 且避免重放复用输入消息 id 时被适配器幂等命中而返回旧 run。
        let wire_attachments: Vec<aether_core::MessageAttachment> = request
            .attachments
            .iter()
            .map(aether_core::OutboundAttachment::wire)
            .collect();
        let ack = client
            .send_with_attachments(
                &adapter_session,
                request.run_id.as_str(),
                &request.text,
                send_override,
                &request.references,
                &wire_attachments,
                request.subagent_context.as_ref(),
            )
            .await
            .map_err(request_error_info)?;
        let buffered = {
            let mut forward = lock(&self.forward);
            forward.register_run(&ack.run_id, &request.session_id, &request.run_id)
        };
        for envelope in buffered {
            submit_mapped(
                &self.pipeline,
                &self.tool_audit,
                self.artifacts.as_ref(),
                self.redactor.as_deref(),
                &request.session_id,
                &request.run_id,
                envelope,
            )
            .await;
        }

        let cancelled = tokio::select! {
            outcome = client.wait_run_outcome_forever(&ack.run_id) => {
                outcome.ok_or_else(|| {
                    error_info(
                        aether_adapters::session_client::ADAPTER_DISCONNECTED_CODE,
                        "适配器连接断开：未返回 run 终态",
                    )
                })?
            }
            _ = request.cancel.cancelled() => {
                // ADR-043：先 fire-and-forget 通知中断，再等待适配器真正停住的终态
                // （session 保持 busy；停不住时任务不退出，由用户 cancel/重启适配器）。
                let _ = client.interrupt(&adapter_session).await;
                client.wait_run_outcome_forever(&ack.run_id).await.ok_or_else(|| {
                    error_info(
                        aether_adapters::session_client::ADAPTER_DISCONNECTED_CODE,
                        "适配器连接断开：中断后未返回 run 终态",
                    )
                })?
            }
        };
        let outcome = cancelled;
        let projected = match outcome {
            RunOutcome::Completed {
                assistant_text,
                usage,
                reasoning,
                reasoning_kind,
                reasoning_ref,
            } => {
                let (reasoning, reasoning_ref) = prepare_reasoning(
                    &request.session_id,
                    self.artifacts.as_ref(),
                    self.redactor.as_deref(),
                    reasoning,
                    reasoning_ref,
                )
                .await;
                ExecutorOutcome::Completed {
                    assistant_text,
                    usage: usage.and_then(|value| serde_json::from_value::<TokenUsage>(value).ok()),
                    reasoning,
                    reasoning_kind,
                    reasoning_ref,
                }
            }
            RunOutcome::Failed { error } => ExecutorOutcome::Failed { error },
            RunOutcome::Cancelled { reason } => ExecutorOutcome::Cancelled { reason },
            RunOutcome::Disconnected { detail } => {
                return Err(error_info(
                    aether_adapters::session_client::ADAPTER_DISCONNECTED_CODE,
                    format!("适配器连接断开：{detail}"),
                ))
            }
        };
        Ok(projected)
    }
}

/// durable 思考块：脱敏；>1MiB 且有 artifact store 时转存 `kind=reasoning` 并返回引用。
async fn prepare_reasoning(
    session_id: &SessionId,
    artifacts: Option<&crate::artifact_store::ArtifactStore>,
    redactor: Option<&Redactor>,
    reasoning: Option<String>,
    reference: Option<String>,
) -> (Option<String>, Option<String>) {
    // adapter staging（>1MiB 思考块）：core ingest 脱敏后提交 artifact。
    if let Some(reference) = reference.as_deref() {
        if reference.starts_with(crate::artifact_store::STAGING_REF_PREFIX) {
            let Some(store) = artifacts else {
                return (None, None);
            };
            return match store
                .ingest_staging(
                    session_id.as_str(),
                    crate::artifact_store::ARTIFACT_KIND_REASONING,
                    reference,
                )
                .await
            {
                Ok(artifact) => (None, Some(artifact.reference())),
                Err(error) => {
                    tracing::warn!(session_id = %session_id, error = %error, "思考 artifact 提交失败");
                    (None, None)
                }
            };
        }
    }
    let Some(text) = reasoning else {
        return (None, reference);
    };
    let text = match redactor {
        Some(redactor) => redactor.redact(&text),
        None => return (None, reference),
    };
    if text.len() <= aether_control::REASONING_INLINE_MAX_BYTES {
        return (Some(text), reference);
    }
    if reference.is_some() {
        return (None, reference);
    }
    let Some(store) = artifacts else {
        return (None, None);
    };
    match store
        .ingest_text(
            session_id.as_str(),
            crate::artifact_store::ARTIFACT_KIND_REASONING,
            &text,
        )
        .await
    {
        Ok(artifact) => (None, Some(artifact.reference())),
        Err(error) => {
            tracing::warn!(session_id = %session_id, error = %error, "思考 artifact 提交失败");
            (None, None)
        }
    }
}

impl RunExecutor for AdapterRunExecutor {
    fn execute(&self, request: RunRequest) -> ExecutorFuture<'_> {
        Box::pin(async move {
            match self.execute_inner(&request).await {
                Ok(outcome) => outcome,
                Err(error) => ExecutorOutcome::Failed { error },
            }
        })
    }
}

/// M7-03/ADR-017：`session.pause` 下发钩子（核心 `SessionManager` → 适配器客户端；
/// best-effort——失败只记审计/诊断，不阻塞核心侧暂停收口）。
impl aether_control::PauseNotifier for AdapterRunExecutor {
    fn notify_pause(
        &self,
        session_id: SessionId,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), String>> + Send + '_>> {
        Box::pin(async move {
            self.pause_session(&session_id)
                .await
                .map_err(|error| error.message)
        })
    }
}

/// 未接线执行器（监督器不可用时的兜底；run 一律 `failed(adapter_unavailable)`）。
pub struct UnavailableExecutor;

impl RunExecutor for UnavailableExecutor {
    fn execute(&self, _request: RunRequest) -> ExecutorFuture<'_> {
        Box::pin(async {
            ExecutorOutcome::Failed {
                error: error_info(
                    ADAPTER_UNAVAILABLE_CODE,
                    "适配器未接线（监督器不可用：启动失败或台账初始化失败）",
                ),
            }
        })
    }
}

/// 转发任务主循环：事件到达即映射提交（未映射事件在 `register_run` 时由执行器冲刷）。
async fn forward_loop(
    forward: Arc<Mutex<ForwardState>>,
    pipeline: EventPipeline,
    tool_audit: ToolCallAuditSink,
    artifacts: Option<crate::artifact_store::ArtifactStore>,
    redactor: Option<Arc<Redactor>>,
    mut receiver: UnboundedReceiver<EventEnvelope>,
) {
    while let Some(envelope) = receiver.recv().await {
        let mapped = {
            let mut state = lock(&forward);
            state.handle(envelope)
        };
        if let Some((session_id, run_id, envelope)) = mapped {
            submit_mapped(
                &pipeline,
                &tool_audit,
                artifacts.as_ref(),
                redactor.as_deref(),
                &session_id,
                &run_id,
                envelope,
            )
            .await;
        }
    }
}

/// ingest 脱敏 + staging artifact 提交（ADR-043 D-043-6/8）。
///
/// 返回 `false` 表示该事件含无法安全落库的增强内容（脱敏器不可用）→ 丢弃。
async fn prepare_envelope(
    envelope: &mut EventEnvelope,
    artifacts: Option<&crate::artifact_store::ArtifactStore>,
    redactor: Option<&Redactor>,
    tool_audit: Option<&ToolCallAuditSink>,
    session_id: &SessionId,
    run_id: &RunId,
) -> bool {
    match &mut envelope.payload {
        EventPayload::MessageReasoningDelta(payload) => match redactor {
            Some(redactor) => payload.text = redactor.redact(&payload.text),
            None => return false,
        },
        EventPayload::ToolOutputDelta(payload) => match redactor {
            Some(redactor) => payload.text = redactor.redact(&payload.text),
            None => return false,
        },
        EventPayload::ToolCallStarted(payload) => match redactor {
            Some(redactor) => payload.args = redactor.redact_json(&payload.args),
            None => payload.args = Value::Null,
        },
        EventPayload::ToolCallCompleted(payload) => {
            if let (Some(redactor), Some(preview)) = (redactor, payload.output_preview.as_mut()) {
                *preview = redactor.redact(preview);
            }
            let (reference, preview, bytes) = finalize_artifact_ref(
                payload.output_ref.take(),
                payload.output_preview.take(),
                payload.output_bytes,
                artifacts,
                redactor,
                tool_audit,
                session_id,
                run_id,
                &payload.tool_call_id,
            )
            .await;
            payload.output_ref = reference;
            payload.output_preview = preview;
            payload.output_bytes = bytes;
        }
        EventPayload::ToolCallFailed(payload) => {
            if let Some(redactor) = redactor {
                payload.error.message = redactor.redact(&payload.error.message);
                if let Some(preview) = payload.output_preview.as_mut() {
                    *preview = redactor.redact(preview);
                }
            }
            let (reference, preview, bytes) = finalize_artifact_ref(
                payload.output_ref.take(),
                payload.output_preview.take(),
                payload.output_bytes,
                artifacts,
                redactor,
                tool_audit,
                session_id,
                run_id,
                &payload.tool_call_id,
            )
            .await;
            payload.output_ref = reference;
            payload.output_preview = preview;
            payload.output_bytes = bytes;
        }
        _ => {}
    }
    true
}

#[allow(clippy::too_many_arguments)]
async fn finalize_artifact_ref(
    reference: Option<String>,
    preview: Option<String>,
    bytes: Option<u64>,
    artifacts: Option<&crate::artifact_store::ArtifactStore>,
    redactor: Option<&Redactor>,
    tool_audit: Option<&ToolCallAuditSink>,
    session_id: &SessionId,
    run_id: &RunId,
    tool_call_id: &aether_core::ToolCallId,
) -> (Option<String>, Option<String>, Option<u64>) {
    let Some(reference) = reference else {
        return (None, preview, bytes);
    };
    if !reference.starts_with(crate::artifact_store::STAGING_REF_PREFIX) {
        return (Some(reference), preview, bytes);
    }
    let Some(store) = artifacts else {
        if let Some(tool_audit) = tool_audit {
            tool_audit.audit_artifact_failure(
                session_id,
                run_id,
                tool_call_id.as_str(),
                "store_unwired",
            );
        }
        return (None, preview, bytes);
    };
    match store
        .ingest_staging(
            session_id.as_str(),
            crate::artifact_store::ARTIFACT_KIND_TOOL_OUTPUT,
            &reference,
        )
        .await
    {
        Ok(artifact) => (
            Some(artifact.reference()),
            Some(preview.unwrap_or(artifact.preview)),
            Some(artifact.bytes),
        ),
        Err(error) => {
            tracing::warn!(run_id = %run_id, error = %error, "artifact 提交失败（保留 preview）");
            if let Some(tool_audit) = tool_audit {
                tool_audit.audit_artifact_failure(
                    session_id,
                    run_id,
                    tool_call_id.as_str(),
                    "commit_failed",
                );
            }
            let preview = preview.map(|value| match redactor {
                Some(redactor) => redactor.redact(&value),
                None => value,
            });
            (None, preview, bytes)
        }
    }
}

/// 归属重写后提交管线（先日志后广播；归一化失败按管线死信计数，不阻断）。
///
/// M6-03/ADR-023：工具调用终态（`tool.call_completed` / `tool.call_failed`）在
/// **落盘成功后**聚合为 `tool.call` 审计行（幂等命中/未落盘不写）。
async fn submit_mapped(
    pipeline: &EventPipeline,
    tool_audit: &ToolCallAuditSink,
    artifacts: Option<&crate::artifact_store::ArtifactStore>,
    redactor: Option<&Redactor>,
    session_id: &SessionId,
    run_id: &RunId,
    mut envelope: EventEnvelope,
) {
    // ADR-043 D-043-8：ingest 脱敏 + artifact staging 提交（数据体不过线）。
    if !prepare_envelope(
        &mut envelope,
        artifacts,
        redactor,
        Some(tool_audit),
        session_id,
        run_id,
    )
    .await
    {
        return;
    }
    let mut value = match serde_json::to_value(&envelope) {
        Ok(value) => value,
        Err(error) => {
            tracing::warn!(error = %error, "适配器事件序列化失败（丢弃）");
            return;
        }
    };
    let Some(object) = value.as_object_mut() else {
        return;
    };
    object.insert(
        "session_id".to_owned(),
        Value::String(session_id.as_str().to_owned()),
    );
    object.insert(
        "run_id".to_owned(),
        Value::String(run_id.as_str().to_owned()),
    );
    match pipeline.submit(value).await {
        Ok(SubmitOutcome::Persisted { .. }) => {
            tool_audit.audit_terminal(session_id, run_id, &envelope);
        }
        Ok(_) => {}
        Err(error) => {
            tracing::warn!(
                session_id = %session_id,
                run_id = %run_id,
                error = %error,
                "适配器增量事件提交管线失败（缺口由补读恢复）"
            );
        }
    }
}

fn now_ms() -> i64 {
    match std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH) {
        Ok(duration) => i64::try_from(duration.as_millis()).unwrap_or(i64::MAX),
        Err(_) => 0,
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

    use aether_core::{EventId, EventPayload, RuntimeId};

    use super::*;

    fn envelope(session: &str, run: Option<&str>, event_type: EventType) -> EventEnvelope {
        EventEnvelope {
            v: 1,
            id: EventId::new("01J00000000000000000000E01").unwrap(),
            session_id: SessionId::new(session).unwrap(),
            run_id: run.map(|run| RunId::new(run).unwrap()),
            runtime_id: RuntimeId::new("mock").unwrap(),
            seq: 1,
            ts: 1,
            payload: match event_type {
                EventType::MessageDelta => {
                    EventPayload::MessageDelta(aether_core::MessageDeltaPayload {
                        message_id: aether_core::MessageId::new("01J00000000000000000000M01")
                            .unwrap(),
                        text: "hi".to_owned(),
                    })
                }
                _ => EventPayload::Log(aether_core::LogPayload {
                    level: aether_core::LogLevel::Info,
                    message: "x".to_owned(),
                }),
            },
        }
    }

    #[tokio::test]
    async fn prepare_envelope_redacts_args_reasoning_and_tool_output() {
        let session = SessionId::new("01J0000000000000000000000S").unwrap();
        let run = RunId::new("01J0000000000000000000000R").unwrap();
        let redactor = Redactor::new().unwrap();
        let secret = "sk-test-abcdefghijklmnopqrstuvwxyz";
        let mut started = envelope(
            session.as_str(),
            Some(run.as_str()),
            EventType::ToolCallStarted,
        );
        started.payload = EventPayload::ToolCallStarted(aether_core::ToolCallStartedPayload {
            tool_call_id: aether_core::ToolCallId::new("01J000000000000000000000T1").unwrap(),
            tool_name: "shell".to_owned(),
            args: json!({"command": format!("echo {secret}")}),
        });
        assert!(prepare_envelope(&mut started, None, Some(&redactor), None, &session, &run).await);
        let EventPayload::ToolCallStarted(payload) = &started.payload else {
            panic!("类型不符");
        };
        let args = payload.args.to_string();
        assert!(!args.contains(secret), "args 必须 ingest 脱敏：{args}");
        assert!(args.contains("[REDACTED"), "必须替换为脱敏标记");

        let mut reasoning = envelope(
            session.as_str(),
            Some(run.as_str()),
            EventType::MessageReasoningDelta,
        );
        reasoning.payload =
            EventPayload::MessageReasoningDelta(aether_core::MessageReasoningDeltaPayload {
                message_id: aether_core::MessageId::new("01J000000000000000000000M1").unwrap(),
                text: format!("think {secret}"),
                kind: Some(aether_core::ReasoningDeltaKind::Raw),
            });
        assert!(
            prepare_envelope(&mut reasoning, None, Some(&redactor), None, &session, &run).await
        );
        let EventPayload::MessageReasoningDelta(payload) = &reasoning.payload else {
            panic!("类型不符");
        };
        assert!(!payload.text.contains(secret));

        let mut output = envelope(
            session.as_str(),
            Some(run.as_str()),
            EventType::ToolOutputDelta,
        );
        output.payload = EventPayload::ToolOutputDelta(aether_core::ToolOutputDeltaPayload {
            tool_call_id: aether_core::ToolCallId::new("01J000000000000000000000T1").unwrap(),
            tool_name: "shell".to_owned(),
            stream: Some(aether_core::ToolOutputStream::Stdout),
            text: format!("out {secret}"),
            offset: Some(0),
        });
        assert!(prepare_envelope(&mut output, None, Some(&redactor), None, &session, &run).await);
        let EventPayload::ToolOutputDelta(payload) = &output.payload else {
            panic!("类型不符");
        };
        assert!(!payload.text.contains(secret));

        // 脱敏器不可用 → 增强事件丢弃（不落原文）。
        assert!(!prepare_envelope(&mut reasoning, None, None, None, &session, &run).await);
    }

    #[test]
    fn workspace_root_from_config_uses_baseline_snapshot() {
        // 未登记（键缺失）→ None（回退 workspace_id 绑定）。
        assert_eq!(workspace_root_from_config(&json!({})), None);
        // 数据目录基准（null）→ None（不透传，适配器缺省 cwd）。
        assert_eq!(
            workspace_root_from_config(&json!({"aether": {"workspace_baseline_root": null}})),
            None
        );
        // 创建时工作区根 → 原样透传（适配器 CLI 工作目录）。
        assert_eq!(
            workspace_root_from_config(
                &json!({"aether": {"workspace_baseline_root": "C:/ws/demo"}})
            ),
            Some("C:/ws/demo".to_owned())
        );
    }

    #[test]
    fn forward_state_buffers_until_run_mapping_and_filters_core_owned_types() {
        let core_session = SessionId::new("01J0000000000000000000000S").unwrap();
        let core_run = RunId::new("01J0000000000000000000000R").unwrap();
        let mut state = ForwardState::default();
        state.register_session("adapter-session", &core_session);

        // run 映射未登记：delta 入缓冲。
        let delta = envelope(
            "adapter-session",
            Some("adapter-run"),
            EventType::MessageDelta,
        );
        assert!(state.handle(delta).is_none());
        assert_eq!(state.pending.get("adapter-run").map(Vec::len), Some(1));

        // 核心自有类型（run.started / log）不转发。
        let log = envelope("adapter-session", Some("adapter-run"), EventType::Log);
        assert!(state.handle(log).is_none());

        // 映射登记：返回缓冲事件。
        let buffered = state.register_run("adapter-run", &core_session, &core_run);
        assert_eq!(buffered.len(), 1);
        assert!(state.pending.is_empty());

        // 映射后事件直接可映射。
        let delta = envelope(
            "adapter-session",
            Some("adapter-run"),
            EventType::MessageDelta,
        );
        let mapped = state.handle(delta).expect("映射后事件应可转发");
        assert_eq!(mapped.0, core_session);
        assert_eq!(mapped.1, core_run);

        // 未知会话：丢弃。
        let foreign = envelope("other", Some("adapter-run"), EventType::MessageDelta);
        assert!(state.handle(foreign).is_none());
    }
}
