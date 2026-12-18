//! 适配器会话客户端（M2-02）：核心侧对 D6 会话方法的封装。
//!
//! 封装 `createSession` / `sendMessage`（流式观察）/ `tools.list` / `permission.resolve` /
//! `interrupt` / `dispose` / `shutdown`，并把适配器上报的事件信封按 run 汇总为
//! [`RunOutcome`]。连接以 `Arc<AdapterConnection>` 共享（监督器 `connection()` 提供），
//! 通知由后台 pump 消费。
//!
//! 失败语义（D5「运行中崩溃」）：
//! - 连接断开时，所有在途（已 `run.started`、未收终态）run 标记
//!   [`RunOutcome::Disconnected`]（错误码 [`ADAPTER_DISCONNECTED_CODE`]）；核心据此落
//!   `run.failed` 行与事件（M2-01 生命周期/M3-06 `run_retry` 接线）；
//! - 单方法请求超时/错误按 D6 超时表返回 [`RequestError`]（不改变连接状态）。
//!
//! 注意：本模块不写存储、不发事件；只做「线协议 → 内存投影」。

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use aether_core::{ErrorInfo, EventEnvelope, EventPayload, EventType};
use serde_json::{json, Value};
use tokio::sync::mpsc::UnboundedSender;
use tokio::sync::{Mutex, Notify};
use tokio::task::JoinHandle;

use crate::connection::{AdapterConnection, AdapterNotification, ConnectionState, RequestError};
use crate::permission_loop::PermissionLoop;
use crate::protocol::Method;
use crate::tool_loop::{ToolLoop, ToolLoopRequest};

/// 连接在 run 在途时断开的错误码（核心据此将 run 标 failed）。
pub const ADAPTER_DISCONNECTED_CODE: &str = "adapter_disconnected";

/// 客户端事件缓冲上限（有界，防诊断无限增长；溢出计 `dropped_events`）。
pub const CLIENT_EVENT_LIMIT: usize = 4096;

/// run 终态（客户端投影）。
#[derive(Debug, Clone, PartialEq)]
pub enum RunOutcome {
    /// 收到 `run.completed`。
    Completed {
        /// 终稿正文（`message.completed.payload.message.content`）。
        assistant_text: Option<String>,
        /// usage（原样 JSON；形状见附录 B）。
        usage: Option<Value>,
        /// ADR-043 v0.2：durable 思考块（`message.completed.reasoning`）。
        reasoning: Option<String>,
        /// ADR-043 v0.2：思考保真度（`raw|summary|omitted`）。
        reasoning_kind: Option<aether_core::ReasoningFidelity>,
        /// ADR-043 v0.2：>1MiB 思考块 artifact 引用。
        reasoning_ref: Option<String>,
    },
    /// 收到 `run.failed`。
    Failed {
        /// 错误信息（`run.failed.payload.error`）。
        error: ErrorInfo,
    },
    /// 收到 `run.cancelled`。
    Cancelled {
        /// 原因（`run.cancelled.payload.reason`）。
        reason: Option<String>,
    },
    /// 连接在 run 在途时断开（D5：核心据此标 failed）。
    Disconnected {
        /// 断开细节。
        detail: String,
    },
}

impl RunOutcome {
    /// 错误码（Failed/Disconnected 时有值；诊断与核心落库用）。
    pub fn error_code(&self) -> Option<&str> {
        match self {
            Self::Failed { error } => Some(error.code.as_str()),
            Self::Disconnected { .. } => Some(ADAPTER_DISCONNECTED_CODE),
            Self::Completed { .. } | Self::Cancelled { .. } => None,
        }
    }
}

/// 会话创建结果（`session.create` 响应 + Mode R 语义）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CreatedSession {
    /// 适配器侧会话 id（本适配器 = 原生会话 id）。
    pub session_id: String,
    /// 原生会话 id（ADR-005：`sessions.config.native_id` 的来源）。
    pub native_id: Option<String>,
    /// 是否由 `native_id` 恢复（Mode R 重放路径）。
    pub resumed: bool,
}

/// `session.send` ack。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SendAck {
    /// run id。
    pub run_id: String,
    /// 是否幂等命中（相同 `client_msg_id`）。
    pub duplicate: bool,
    /// M10-02/ADR-032：适配器回显的已应用上下文版本（未声明 = `None`）。
    pub applied_context_version: Option<u64>,
    /// M10-02/ADR-032：适配器回显的已应用交付模式。
    pub applied_context_mode: Option<String>,
}

/// 工具定义（`tools.list` 条目）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToolDefinition {
    /// 工具名。
    pub name: String,
    /// 描述（可空）。
    pub description: Option<String>,
    /// 入参 schema（形状由适配器声明）。
    pub input_schema: Value,
}

/// 事件出口（M3-02）：每条 `event` 通知的信封原样转发（生产 = 核心事件管线；
/// 调用方负责会话/run 归属重写与归一化提交）。
pub type EventSink = UnboundedSender<EventEnvelope>;

/// 会话客户端错误。
#[derive(Debug, Clone, PartialEq, thiserror::Error)]
pub enum SessionClientError {
    /// 请求失败（超时/断连/适配器错误）。
    #[error("适配器请求失败：{0}")]
    Request(#[from] RequestError),
    /// 响应形状不符（契约违约）。
    #[error("适配器响应形状不符：{0}")]
    Protocol(String),
}

/// durable 思考块投影（`reasoning` / `reasoning_kind` / `reasoning_ref`）。
type ReasoningProjection = (
    Option<String>,
    Option<aether_core::ReasoningFidelity>,
    Option<String>,
);

#[derive(Debug, Default)]
struct ClientState {
    /// 已收终态的 run。
    outcomes: HashMap<String, RunOutcome>,
    /// 在途 run（`run.started` 后未收终态）。
    active: HashSet<String>,
    /// 各 run 的 `message.completed` 终稿正文（`run.completed` 到达前已入库）。
    message_texts: HashMap<String, String>,
    /// 各 run 的 durable 思考块（`reasoning` / `reasoning_kind` / `reasoning_ref`）。
    message_reasonings: HashMap<String, ReasoningProjection>,
    /// 全部事件（有界）。
    events: Vec<EventEnvelope>,
    /// 溢出丢弃计数。
    dropped_events: u64,
    /// `permission.request` 通知。
    permission_requests: Vec<Value>,
    /// M2-10 权限回环（接线后每条通知经网关决议并下发 `permission.resolve`）。
    permission_loop: Option<Arc<PermissionLoop>>,
    /// ADR-047 注入工具回环（`tool.request` → 核心工具门 → `tool.resolve`）。
    tool_loop: Option<Arc<ToolLoop>>,
    /// M3-02 事件出口（接线后每条 `event` 通知原样转发；未接线仅本地缓冲）。
    event_sink: Option<EventSink>,
    /// `log` 通知。
    logs: Vec<Value>,
    /// 断连细节（`None` = 连接仍存活/未观察到断开）。
    disconnected: Option<String>,
}

/// 适配器会话客户端（`Arc<AdapterConnection>` 的投影包装）。
pub struct AdapterSessionClient {
    connection: Arc<AdapterConnection>,
    state: Arc<Mutex<ClientState>>,
    notify: Arc<Notify>,
    pump: JoinHandle<()>,
}

/// ADR-028：`session.create` 可选参数集合（避免参数列表过长；全部可缺省）。
#[derive(Debug, Clone, Copy, Default)]
pub struct SessionCreateParams<'a> {
    pub title: Option<&'a str>,
    pub native_id: Option<&'a str>,
    pub model: Option<&'a str>,
    pub system_prompt: Option<&'a str>,
    pub thinking_depth: Option<u8>,
    pub permission_mode: Option<&'a str>,
    pub provider_id: Option<&'a str>,
    /// 会话工作区根（绝对路径；适配器投影为 CLI 工作目录——Claude `cwd` /
    /// Codex `--cd` / DSH ACP `session/new.cwd`）。缺省 = 适配器自身 cwd。
    pub workspace: Option<&'a str>,
    /// ADR-047：会话 MCP 快照解析后的配置数组（缺省 = 不传，保持既有行为）。
    pub mcp_servers: Option<&'a serde_json::Value>,
    /// ADR-047：当前会话已同步的 Skill 视图目录列表（缺省 = 不传，保持既有行为）。
    pub skill_dirs: Option<&'a serde_json::Value>,
    /// ADR-047：核心注入的工具目录（`delegate_to_*` / `memory.*` /
    /// `submit_task_result`）。仅对声明 `supports_dynamic_tools` 的适配器下发；
    /// 旧适配器忽略未知字段。
    pub tools: Option<&'a [ToolDefinition]>,
    /// ADR-047：核心会话 id（工具回环时原样回传，避免适配器/核心 id 双映射）。
    pub aether_session_id: Option<&'a str>,
    /// ADR-047 T0-1：Bot 原生工具白名单（canonical id；`Some(空)` = 移除全部）。
    /// 仅对 `isolation_level=enforced` 的运行时下发；`None` = 不做硬过滤。
    pub tool_allowlist: Option<&'a [String]>,
    /// ADR-047 T2-3：Bot 记忆工具（canonical `memory.*`；通过运行时原生 MCP 暴露）。
    /// `None` = 本会话不暴露记忆工具。
    pub memory_tools: Option<&'a [String]>,
}

impl AdapterSessionClient {
    /// 建立客户端并启动通知 pump（连接须已握手完成）。
    pub fn new(connection: Arc<AdapterConnection>) -> Self {
        Self::with_permission_loop(connection, None)
    }

    /// 建立客户端并接线权限回环（M2-10）：`permission.request` 通知经网关决议后
    /// 以 `permission.resolve` 下发；未接线时仅收集通知（M1-09/M2-02 既有语义）。
    pub fn with_permission_loop(
        connection: Arc<AdapterConnection>,
        permission_loop: Option<Arc<PermissionLoop>>,
    ) -> Self {
        Self::with_channels(connection, permission_loop, None)
    }

    /// 建立客户端并接线权限回环 + 事件出口（M3-02 生产接线）：
    /// 每条 `event` 通知在本地投影后原样发送到 `event_sink`（有界性由调用方保证，
    /// 出口为无界通道；核心侧转发任务负责丢弃/缓冲策略）。
    pub fn with_channels(
        connection: Arc<AdapterConnection>,
        permission_loop: Option<Arc<PermissionLoop>>,
        event_sink: Option<EventSink>,
    ) -> Self {
        let state = Arc::new(Mutex::new(ClientState {
            permission_loop,
            event_sink,
            ..ClientState::default()
        }));
        let notify = Arc::new(Notify::new());
        let pump = tokio::spawn(pump_notifications(
            Arc::clone(&connection),
            Arc::clone(&state),
            Arc::clone(&notify),
        ));
        Self {
            connection,
            state,
            notify,
            pump,
        }
    }

    /// 运行期接线/替换权限回环（`None` 解除接线）。
    pub async fn attach_permission_loop(&self, permission_loop: Option<Arc<PermissionLoop>>) {
        self.state.lock().await.permission_loop = permission_loop;
    }

    /// 当前权限回环（诊断/关闭序列用）。
    pub async fn permission_loop(&self) -> Option<Arc<PermissionLoop>> {
        self.state.lock().await.permission_loop.clone()
    }

    /// 运行期接线/替换注入工具回环（`None` 解除接线）。
    pub async fn attach_tool_loop(&self, tool_loop: Option<Arc<ToolLoop>>) {
        self.state.lock().await.tool_loop = tool_loop;
    }

    /// 当前工具回环（诊断用）。
    pub async fn tool_loop(&self) -> Option<Arc<ToolLoop>> {
        self.state.lock().await.tool_loop.clone()
    }

    /// 底层连接（诊断/高级用法）。
    pub fn connection(&self) -> &Arc<AdapterConnection> {
        &self.connection
    }

    /// `initialize`（D6 10s 超时）。
    pub async fn initialize(&self, config: Value) -> Result<Value, SessionClientError> {
        Ok(self
            .connection
            .request(Method::Initialize, json!({ "config": config }))
            .await?)
    }

    /// `session.create`（可选 `native_id` = Mode R 恢复）。
    pub async fn create_session(
        &self,
        title: Option<&str>,
        native_id: Option<&str>,
        model: Option<&str>,
    ) -> Result<CreatedSession, SessionClientError> {
        self.create_session_with_prompt(title, native_id, model, None, None)
            .await
    }

    /// `session.create` + 可选 `system_prompt`（M3-08/D14：工作区记忆注入文本）
    /// + 可选 `thinking_depth`（M3-10/ADR-010：会话级思考深度，0–4；`None` = 不透传）。
    ///
    /// 协议口径（ADR-003：新增字段只增不改语义；未知字段由旧适配器忽略）：
    /// `system_prompt` 为可选字符串成员，内容由核心按优先级与 32KB 上限组合；
    /// `thinking_depth` 仅在运行时声明 `thinking_depth` 能力时透传（能力门在核心）。
    pub async fn create_session_with_prompt(
        &self,
        title: Option<&str>,
        native_id: Option<&str>,
        model: Option<&str>,
        system_prompt: Option<&str>,
        thinking_depth: Option<u8>,
    ) -> Result<CreatedSession, SessionClientError> {
        self.create_session_with_options(
            title,
            native_id,
            model,
            system_prompt,
            thinking_depth,
            None,
        )
        .await
    }

    /// `session.create` 全量可选参数（M7-06/ADR-024：`permission_mode` 档位投影由
    /// 适配器映射为运行时启动参数；`None` = 不透传，适配器按各自缺省）。
    pub async fn create_session_with_options(
        &self,
        title: Option<&str>,
        native_id: Option<&str>,
        model: Option<&str>,
        system_prompt: Option<&str>,
        thinking_depth: Option<u8>,
        permission_mode: Option<&str>,
    ) -> Result<CreatedSession, SessionClientError> {
        self.create_session_with_all_options(SessionCreateParams {
            title,
            native_id,
            model,
            system_prompt,
            thinking_depth,
            permission_mode,
            provider_id: None,
            workspace: None,
            mcp_servers: None,
            skill_dirs: None,
            tools: None,
            aether_session_id: None,
            tool_allowlist: None,
            memory_tools: None,
        })
        .await
    }

    /// ADR-028：`session.create` 全量参数 + 可选 `provider_id`（多供应商凭据 broker 路由）。
    pub async fn create_session_with_all_options(
        &self,
        options: SessionCreateParams<'_>,
    ) -> Result<CreatedSession, SessionClientError> {
        let SessionCreateParams {
            title,
            native_id,
            model,
            system_prompt,
            thinking_depth,
            permission_mode,
            provider_id,
            workspace,
            mcp_servers,
            skill_dirs,
            tools,
            aether_session_id,
            tool_allowlist,
            memory_tools,
        } = options;
        let mut params = json!({});
        if let Some(title) = title {
            params["title"] = Value::String(title.to_owned());
        }
        if let Some(native_id) = native_id {
            params["native_id"] = Value::String(native_id.to_owned());
        }
        if let Some(model) = model {
            params["model"] = Value::String(model.to_owned());
        }
        if let Some(system_prompt) = system_prompt {
            params["system_prompt"] = Value::String(system_prompt.to_owned());
        }
        if let Some(thinking_depth) = thinking_depth {
            params["thinking_depth"] = json!(thinking_depth);
        }
        if let Some(permission_mode) = permission_mode {
            params["permission_mode"] = Value::String(permission_mode.to_owned());
        }
        if let Some(provider_id) = provider_id {
            params["provider_id"] = Value::String(provider_id.to_owned());
        }
        if let Some(workspace) = workspace {
            params["workspace"] = Value::String(workspace.to_owned());
        }
        if let Some(mcp_servers) = mcp_servers {
            params["mcp_servers"] = mcp_servers.clone();
        }
        if let Some(skill_dirs) = skill_dirs {
            params["skill_dirs"] = skill_dirs.clone();
        }
        if let Some(aether_session_id) = aether_session_id {
            params["aether_session_id"] = Value::String(aether_session_id.to_owned());
        }
        if let Some(tool_allowlist) = tool_allowlist {
            params["tool_allowlist"] = Value::Array(
                tool_allowlist
                    .iter()
                    .map(|id| Value::String(id.clone()))
                    .collect(),
            );
        }
        if let Some(memory_tools) = memory_tools {
            params["memory_tools"] = Value::Array(
                memory_tools
                    .iter()
                    .map(|id| Value::String(id.clone()))
                    .collect(),
            );
        }
        if let Some(tools) = tools {
            params["tools"] = Value::Array(
                tools
                    .iter()
                    .map(|tool| {
                        json!({
                            "name": tool.name,
                            "description": tool.description,
                            "input_schema": tool.input_schema,
                        })
                    })
                    .collect(),
            );
        }
        let response = self
            .connection
            .request(Method::SessionCreate, params)
            .await?;
        let session_id = response["session_id"]
            .as_str()
            .ok_or_else(|| {
                SessionClientError::Protocol("session.create 缺少 session_id".to_owned())
            })?
            .to_owned();
        Ok(CreatedSession {
            session_id,
            native_id: response["native_id"].as_str().map(str::to_owned),
            resumed: response["resumed"].as_bool().unwrap_or(false),
        })
    }

    /// `session.send` ack（快路径：适配器提交后立即返回，不等模型）。
    pub async fn send(
        &self,
        session_id: &str,
        client_msg_id: &str,
        text: &str,
    ) -> Result<SendAck, SessionClientError> {
        self.send_with_thinking_depth(session_id, client_msg_id, text, None)
            .await
    }

    /// `session.send` + 可选 `thinking_depth` 覆盖（M3-10/ADR-010：仅本次 run；
    /// `None` = 不带字段，适配器使用 `session.create` 时的会话级缺省）。
    pub async fn send_with_thinking_depth(
        &self,
        session_id: &str,
        client_msg_id: &str,
        text: &str,
        thinking_depth: Option<u8>,
    ) -> Result<SendAck, SessionClientError> {
        self.send_with_references(session_id, client_msg_id, text, thinking_depth, &[], None)
            .await
    }

    /// `session.send` + 可选 `references`（M7-06/ADR-024：文件引用上下文注入；
    /// `[{ path, kind }]`，≤32 条由命令层校验；空集 = 不带字段）。
    ///
    /// M10-02/ADR-032：`subagent_context` 为版本化结果回注载荷（仅内部交付路径）。
    pub async fn send_with_references(
        &self,
        session_id: &str,
        client_msg_id: &str,
        text: &str,
        thinking_depth: Option<u8>,
        references: &[aether_core::MessageReference],
        subagent_context: Option<&aether_core::SubagentContext>,
    ) -> Result<SendAck, SessionClientError> {
        self.send_with_attachments(
            session_id,
            client_msg_id,
            text,
            thinking_depth,
            references,
            &[],
            subagent_context,
        )
        .await
    }

    /// `session.send` + 图像附件引用（M10-05/ADR-035：`[{kind,path,mime,size_bytes,
    /// sha256,artifact_ref}]`；数据体不进线协议，引用帧 <1MiB）。
    #[allow(clippy::too_many_arguments)]
    pub async fn send_with_attachments(
        &self,
        session_id: &str,
        client_msg_id: &str,
        text: &str,
        thinking_depth: Option<u8>,
        references: &[aether_core::MessageReference],
        attachments: &[aether_core::MessageAttachment],
        subagent_context: Option<&aether_core::SubagentContext>,
    ) -> Result<SendAck, SessionClientError> {
        let mut params = json!({
            "session_id": session_id,
            "client_msg_id": client_msg_id,
            "text": text,
        });
        if let Some(thinking_depth) = thinking_depth {
            params["thinking_depth"] = json!(thinking_depth);
        }
        if !references.is_empty() {
            params["references"] = serde_json::to_value(references).map_err(|error| {
                SessionClientError::Protocol(format!("references 序列化失败：{error}"))
            })?;
        }
        if !attachments.is_empty() {
            params["attachments"] = serde_json::to_value(attachments).map_err(|error| {
                SessionClientError::Protocol(format!("attachments 序列化失败：{error}"))
            })?;
        }
        if let Some(context) = subagent_context {
            params["subagent_context"] = serde_json::to_value(context).map_err(|error| {
                SessionClientError::Protocol(format!("subagent_context 序列化失败：{error}"))
            })?;
        }
        let response = self.connection.request(Method::SessionSend, params).await?;
        let run_id = response["run_id"]
            .as_str()
            .ok_or_else(|| SessionClientError::Protocol("session.send 缺少 run_id".to_owned()))?
            .to_owned();
        Ok(SendAck {
            run_id,
            duplicate: response["duplicate"].as_bool().unwrap_or(false),
            applied_context_version: response["applied_context_version"].as_u64(),
            applied_context_mode: response["applied_context_mode"].as_str().map(str::to_owned),
        })
    }

    /// `session.interrupt`（D6 5s 超时）。
    pub async fn interrupt(&self, session_id: &str) -> Result<Value, SessionClientError> {
        Ok(self
            .connection
            .request(
                Method::SessionInterrupt,
                json!({ "session_id": session_id }),
            )
            .await?)
    }

    /// `session.pause`（D6 10s 超时；M7-03/ADR-017：核心侧受控中断收口后调用，
    /// 通知适配器取消残余工作、释放运行时侧会话资源；`native_id` 恢复能力保留；
    /// best-effort——失败不影响核心侧暂停收口）。
    pub async fn pause(&self, session_id: &str) -> Result<Value, SessionClientError> {
        Ok(self
            .connection
            .request(Method::SessionPause, json!({ "session_id": session_id }))
            .await?)
    }

    /// `session.update_tools`（ADR-047 T3-2，D6 10s 超时）：会话内动态更新注入
    /// 工具目录。仅支持动态工具的适配器会真正更新；其它适配器可回 `-32601`。
    pub async fn update_tools(
        &self,
        session_id: &str,
        tools: &[ToolDefinition],
    ) -> Result<Value, SessionClientError> {
        let tools = tools
            .iter()
            .map(|tool| {
                json!({
                    "name": tool.name,
                    "description": tool.description,
                    "input_schema": tool.input_schema,
                })
            })
            .collect::<Vec<_>>();
        Ok(self
            .connection
            .request(
                Method::SessionUpdateTools,
                json!({ "session_id": session_id, "tools": tools }),
            )
            .await?)
    }

    /// `session.dispose`（D6 15s 超时）。
    pub async fn dispose(&self, session_id: &str) -> Result<Value, SessionClientError> {
        Ok(self
            .connection
            .request(Method::SessionDispose, json!({ "session_id": session_id }))
            .await?)
    }

    /// `tools.list`（D6 10s 超时）。
    pub async fn tools_list(
        &self,
        session_id: Option<&str>,
    ) -> Result<Vec<ToolDefinition>, SessionClientError> {
        let params = match session_id {
            Some(session_id) => json!({ "session_id": session_id }),
            None => json!({}),
        };
        let response = self.connection.request(Method::ToolsList, params).await?;
        let tools = response["tools"]
            .as_array()
            .ok_or_else(|| SessionClientError::Protocol("tools.list 缺少 tools 数组".to_owned()))?;
        let mut definitions = Vec::with_capacity(tools.len());
        for tool in tools {
            let name = tool["name"]
                .as_str()
                .ok_or_else(|| SessionClientError::Protocol("工具定义缺少 name".to_owned()))?;
            definitions.push(ToolDefinition {
                name: name.to_owned(),
                description: tool["description"].as_str().map(str::to_owned),
                input_schema: tool["input_schema"].clone(),
            });
        }
        Ok(definitions)
    }

    /// `permission.resolve`（D6 5s 超时；D9 回环的决议下发入口）。
    pub async fn resolve_permission(
        &self,
        request_id: &str,
        decision: &str,
        scope: Option<&str>,
    ) -> Result<Value, SessionClientError> {
        let mut params = json!({ "request_id": request_id, "decision": decision });
        if let Some(scope) = scope {
            params["scope"] = Value::String(scope.to_owned());
        }
        Ok(self
            .connection
            .request(Method::PermissionResolve, params)
            .await?)
    }

    /// `tool.resolve`（ADR-047：核心执行注入工具后的成功回传）。
    pub async fn resolve_tool(
        &self,
        tool_call_id: &str,
        result: Value,
    ) -> Result<Value, SessionClientError> {
        Ok(self
            .connection
            .request(
                Method::ToolResolve,
                json!({
                    "tool_call_id": tool_call_id,
                    "ok": true,
                    "result": result,
                }),
            )
            .await?)
    }

    /// `tool.resolve` 失败回传（核心拒绝/执行异常）。
    pub async fn fail_tool(
        &self,
        tool_call_id: &str,
        code: &str,
        message: &str,
    ) -> Result<Value, SessionClientError> {
        Ok(self
            .connection
            .request(
                Method::ToolResolve,
                json!({
                    "tool_call_id": tool_call_id,
                    "ok": false,
                    "error": { "code": code, "message": message },
                }),
            )
            .await?)
    }

    /// `models.list`（ADR-046：10s 超时；运行时级模型清单）。
    pub async fn models_list(&self) -> Result<Value, SessionClientError> {
        Ok(self
            .connection
            .request(Method::ModelsList, json!({}))
            .await?)
    }

    /// `auth.status`（ADR-046：10s 超时；登录态探测）。
    pub async fn auth_status(&self) -> Result<Value, SessionClientError> {
        Ok(self
            .connection
            .request(Method::AuthStatus, json!({}))
            .await?)
    }

    /// `auth.login`（ADR-046：30s 超时；启动设备码登录并返回 URL/设备码）。
    pub async fn auth_login(&self) -> Result<Value, SessionClientError> {
        Ok(self
            .connection
            .request(Method::AuthLogin, json!({}))
            .await?)
    }

    /// `health.ping`（D6 5s 超时）。
    pub async fn health_ping(&self) -> Result<Value, SessionClientError> {
        Ok(self
            .connection
            .request(Method::HealthPing, json!({}))
            .await?)
    }

    /// `shutdown`（D6 5s 超时）。
    pub async fn shutdown(&self) -> Result<Value, SessionClientError> {
        Ok(self.connection.request(Method::Shutdown, json!({})).await?)
    }

    /// 等待 run 终态（无超时；ADR-043：核心不再使用墙钟/30min wait）。
    ///
    /// 仅在连接断开（pump 写入 `Disconnected`）或 run 终态到达时返回。
    pub async fn wait_run_outcome_forever(&self, run_id: &str) -> Option<RunOutcome> {
        loop {
            if let Some(outcome) = self.run_outcome(run_id).await {
                return Some(outcome);
            }
            let notified = self.notify.notified();
            if let Some(outcome) = self.run_outcome(run_id).await {
                return Some(outcome);
            }
            notified.await;
        }
    }

    /// 等待 run 终态（超时返回 `None`；测试/诊断用）。
    pub async fn wait_run_outcome(&self, run_id: &str, timeout: Duration) -> Option<RunOutcome> {
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            if let Some(outcome) = self.run_outcome(run_id).await {
                return Some(outcome);
            }
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                return None;
            }
            let notified = self.notify.notified();
            // 注册等待前重查，避免丢失唤醒。
            if let Some(outcome) = self.run_outcome(run_id).await {
                return Some(outcome);
            }
            if tokio::time::timeout(remaining, notified).await.is_err() {
                return None;
            }
        }
    }

    /// 读取 run 终态（不等待）。
    pub async fn run_outcome(&self, run_id: &str) -> Option<RunOutcome> {
        self.state.lock().await.outcomes.get(run_id).cloned()
    }

    /// 等待 run 出现指定事件（含已收到的历史；超时 false）。
    pub async fn wait_for_event(
        &self,
        run_id: &str,
        event_type: EventType,
        timeout: Duration,
    ) -> bool {
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            if self.has_event(run_id, event_type).await {
                return true;
            }
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                return false;
            }
            let notified = self.notify.notified();
            if self.has_event(run_id, event_type).await {
                return true;
            }
            if tokio::time::timeout(remaining, notified).await.is_err() {
                return false;
            }
        }
    }

    async fn has_event(&self, run_id: &str, event_type: EventType) -> bool {
        let state = self.state.lock().await;
        state.events.iter().any(|event| {
            event.run_id.as_ref().map(|id| id.as_str()) == Some(run_id)
                && event.event_type() == event_type
        })
    }

    /// run 的事件类型序列（到达顺序）。
    pub async fn run_event_types(&self, run_id: &str) -> Vec<String> {
        let state = self.state.lock().await;
        state
            .events
            .iter()
            .filter(|event| event.run_id.as_ref().map(|id| id.as_str()) == Some(run_id))
            .map(|event| event.event_type().as_str().to_owned())
            .collect()
    }

    /// 全部事件快照（有界缓冲）。
    pub async fn events(&self) -> Vec<EventEnvelope> {
        self.state.lock().await.events.clone()
    }

    /// `permission.request` 通知快照（D9 回环证据）。
    pub async fn permission_requests(&self) -> Vec<Value> {
        self.state.lock().await.permission_requests.clone()
    }

    /// `log` 通知快照。
    pub async fn logs(&self) -> Vec<Value> {
        self.state.lock().await.logs.clone()
    }

    /// 事件缓冲溢出计数。
    pub async fn dropped_events(&self) -> u64 {
        self.state.lock().await.dropped_events
    }

    /// 等待观察到连接断开（超时 `None`）。
    pub async fn wait_disconnect(&self, timeout: Duration) -> Option<String> {
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            if let Some(detail) = self.disconnect_detail().await {
                return Some(detail);
            }
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                return None;
            }
            let notified = self.notify.notified();
            if let Some(detail) = self.disconnect_detail().await {
                return Some(detail);
            }
            if tokio::time::timeout(remaining, notified).await.is_err() {
                return None;
            }
        }
    }

    /// 当前断连细节（未断开为 `None`）。
    pub async fn disconnect_detail(&self) -> Option<String> {
        self.state.lock().await.disconnected.clone()
    }
}

impl Drop for AdapterSessionClient {
    fn drop(&mut self) {
        self.pump.abort();
    }
}

/// 通知 pump：事件路由 → 状态投影；断连（状态通道 `Disconnected` 或通知通道关闭）时
/// 收口在途 run。
///
/// 说明：进程被强杀时 stdout EOF，但连接的通知发送端由写任务持有，通知通道可能不立即
/// 关闭（M2-02 T5a 实测）；因此同时订阅连接状态，`Disconnected` 即触发收口。
async fn pump_notifications(
    connection: Arc<AdapterConnection>,
    state: Arc<Mutex<ClientState>>,
    notify: Arc<Notify>,
) {
    let mut state_rx = connection.subscribe_state();
    loop {
        tokio::select! {
            notification = connection.next_notification() => {
                let Some(notification) = notification else {
                    break;
                };
                let mut forwarded: Option<(EventSink, EventEnvelope)> = None;
                {
                    let mut guard = state.lock().await;
                    match notification {
                        AdapterNotification::Event(envelope) => {
                            let envelope = *envelope;
                            if let Some(sink) = guard.event_sink.clone() {
                                forwarded = Some((sink, envelope.clone()));
                            }
                            let run_id = envelope.run_id.as_ref().map(|id| id.as_str().to_owned());
                            let event_type = envelope.event_type();
                            if let Some(run_id) = run_id.as_deref() {
                                match event_type {
                                    EventType::RunStarted => {
                                        guard.active.insert(run_id.to_owned());
                                    }
                                    EventType::MessageCompleted => {
                                        if let EventPayload::MessageCompleted(payload) = &envelope.payload {
                                            guard
                                                .message_texts
                                                .insert(run_id.to_owned(), payload.message.content.clone());
                                            guard.message_reasonings.insert(
                                                run_id.to_owned(),
                                                (
                                                    payload.reasoning.clone(),
                                                    payload.reasoning_kind,
                                                    payload.reasoning_ref.clone(),
                                                ),
                                            );
                                        }
                                    }
                                    EventType::RunCompleted => {
                                        let assistant_text = guard.message_texts.get(run_id).cloned();
                                        let (reasoning, reasoning_kind, reasoning_ref) = guard
                                            .message_reasonings
                                            .get(run_id)
                                            .cloned()
                                            .unwrap_or((None, None, None));
                                        let usage = match &envelope.payload {
                                            EventPayload::RunCompleted(payload) => payload
                                                .usage
                                                .as_ref()
                                                .and_then(|usage| serde_json::to_value(usage).ok()),
                                            _ => None,
                                        };
                                        guard.active.remove(run_id);
                                        guard.outcomes.insert(
                                            run_id.to_owned(),
                                            RunOutcome::Completed {
                                                assistant_text,
                                                usage,
                                                reasoning,
                                                reasoning_kind,
                                                reasoning_ref,
                                            },
                                        );
                                    }
                                    EventType::RunFailed => {
                                        let error = match &envelope.payload {
                                            EventPayload::RunFailed(payload) => payload.error.clone(),
                                            _ => ErrorInfo {
                                                code: "run_failed".to_owned(),
                                                message: "run.failed payload 形状异常".to_owned(),
                                                recoverable: true,
                                            },
                                        };
                                        guard.active.remove(run_id);
                                        guard
                                            .outcomes
                                            .insert(run_id.to_owned(), RunOutcome::Failed { error });
                                    }
                                    EventType::RunCancelled => {
                                        let reason = match &envelope.payload {
                                            EventPayload::RunCancelled(payload) => payload.reason.clone(),
                                            _ => None,
                                        };
                                        guard.active.remove(run_id);
                                        guard
                                            .outcomes
                                            .insert(run_id.to_owned(), RunOutcome::Cancelled { reason });
                                    }
                                    _ => {}
                                }
                            }
                            if guard.events.len() >= CLIENT_EVENT_LIMIT {
                                guard.events.remove(0);
                                guard.dropped_events += 1;
                            }
                            guard.events.push(envelope);
                        }
                        AdapterNotification::PermissionRequest(params) => {
                            guard.permission_requests.push(params.clone());
                            // M2-10 权限回环：接线时经网关决议并下发 permission.resolve
                            // （决议在后台任务执行，不阻塞通知 pump）。
                            if let Some(permission_loop) = guard.permission_loop.clone() {
                                let runtime_id = match connection.state() {
                                    ConnectionState::Ready(hello)
                                    | ConnectionState::Degraded { hello, .. } => {
                                        Some(hello.runtime.name)
                                    }
                                    ConnectionState::Connecting
                                    | ConnectionState::Disconnected(_) => None,
                                };
                                permission_loop.dispatch(
                                    Arc::clone(&connection),
                                    params,
                                    runtime_id,
                                );
                            }
                        }
                        AdapterNotification::ToolRequest(request) => {
                            if let Some(tool_loop) = guard.tool_loop.clone() {
                                let runtime_id = match connection.state() {
                                    ConnectionState::Ready(hello)
                                    | ConnectionState::Degraded { hello, .. } => {
                                        Some(hello.runtime.name)
                                    }
                                    ConnectionState::Connecting
                                    | ConnectionState::Disconnected(_) => None,
                                };
                                tool_loop.dispatch(ToolLoopRequest::from_params(
                                    request.as_ref(),
                                    runtime_id,
                                ));
                            } else {
                                guard.logs.push(serde_json::json!({
                                    "event": "tool.request.unwired",
                                    "tool_call_id": request.tool_call_id,
                                    "tool_name": request.tool_name,
                                }));
                            }
                        }
                        AdapterNotification::Log(params) => guard.logs.push(params),
                        AdapterNotification::ArtifactRef(_) => {
                            // M2-09：引用帧不产生事件类型（附录 B 无附件事件）；数据体
                            // 不落库。MVP 消费侧仅校验路径（ArtifactValidator），此处忽略。
                        }
                        AdapterNotification::Other { .. } => {}
                    }
                }
                if let Some((sink, envelope)) = forwarded {
                    // 无界通道发送非阻塞；接收端已关闭（核心退出）时静默丢弃。
                    let _ = sink.send(envelope);
                }
                notify.notify_waiters();
            }
            changed = state_rx.changed() => {
                match changed {
                    Ok(()) => {
                        if matches!(*state_rx.borrow_and_update(), ConnectionState::Disconnected(_)) {
                            break;
                        }
                    }
                    // 状态通道关闭（reader/writer 任务释放）→ 连接终止。
                    Err(_) => break,
                }
            }
        }
    }

    let detail = format!("连接断开：{:?}", connection.state());
    let mut guard = state.lock().await;
    guard.disconnected = Some(detail.clone());
    let active: Vec<String> = guard.active.drain().collect();
    for run_id in active {
        guard.outcomes.insert(
            run_id,
            RunOutcome::Disconnected {
                detail: detail.clone(),
            },
        );
    }
    drop(guard);
    notify.notify_waiters();
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

    use super::*;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, DuplexStream, ReadHalf, WriteHalf};

    /// 适配器侧对等端（测试桩）：发送通知 / 读取请求 / 回响应。
    struct Peer {
        reader: BufReader<ReadHalf<DuplexStream>>,
        writer: WriteHalf<DuplexStream>,
    }

    impl Peer {
        async fn send_value(&mut self, value: Value) {
            let line = serde_json::to_string(&value).expect("json");
            self.writer.write_all(line.as_bytes()).await.expect("write");
            self.writer.write_all(b"\n").await.expect("write lf");
            self.writer.flush().await.expect("flush");
        }

        async fn next_line(&mut self) -> Option<Value> {
            let mut line = String::new();
            let read = self.reader.read_line(&mut line).await.expect("read");
            if read == 0 {
                return None;
            }
            serde_json::from_str(line.trim()).ok()
        }

        async fn respond(&mut self, id: u64, result: Value) {
            self.send_value(json!({"jsonrpc": "2.0", "id": id, "result": result}))
                .await;
        }

        async fn respond_error(&mut self, id: u64, code: i64, message: &str) {
            self.send_value(json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": {"code": code, "message": message},
            }))
            .await;
        }

        /// 发送一条 `event` 通知（run_id 为 None 时不做 run 归属）。
        async fn notify_event(
            &mut self,
            seq: u64,
            run_id: Option<&str>,
            kind: &str,
            payload: Value,
        ) {
            self.send_value(json!({
                "jsonrpc": "2.0",
                "method": "event",
                "params": {
                    "v": 1,
                    "id": format!("01J{:023}", seq),
                    "session_id": "sess-1",
                    "run_id": run_id,
                    "runtime_id": "claude-code",
                    "seq": seq,
                    "ts": 1,
                    "type": kind,
                    "payload": payload,
                },
            }))
            .await;
        }

        /// 首帧 `hello`（D6：读侧要求首帧为 hello，否则协议违例断连）。
        async fn hello(&mut self) {
            self.send_value(json!({
                "jsonrpc": "2.0",
                "method": "hello",
                "params": {
                    "protocol": "1.0",
                    "runtime": {"name": "claude-code", "version": "0.1.0", "capabilities": []},
                },
            }))
            .await;
        }
    }

    fn setup() -> (AdapterSessionClient, Peer) {
        let (core_side, adapter_side) = tokio::io::duplex(1024 * 1024);
        let (adapter_read, adapter_write) = tokio::io::split(adapter_side);
        let (core_read, core_write) = tokio::io::split(core_side);
        let connection = AdapterConnection::spawn(core_read, core_write);
        let client = AdapterSessionClient::new(Arc::new(connection));
        (
            client,
            Peer {
                reader: BufReader::new(adapter_read),
                writer: adapter_write,
            },
        )
    }

    fn usage_json() -> Value {
        json!({"input_tokens": 3, "output_tokens": 5, "total_tokens": 8})
    }

    #[tokio::test]
    async fn completed_run_projects_text_usage_and_event_log() {
        let (client, mut peer) = setup();
        peer.hello().await;
        peer.notify_event(1, Some("run-1"), "run.started", json!({"run_id": "run-1"}))
            .await;
        peer.notify_event(
            2,
            Some("run-1"),
            "message.delta",
            json!({"message_id": "m-1", "text": "hi"}),
        )
        .await;
        peer.notify_event(
            3,
            Some("run-1"),
            "message.completed",
            json!({
                "message": {
                    "id": "m-1", "session_id": "sess-1", "run_id": "run-1",
                    "role": "assistant", "content": "hi", "created_at": 1,
                },
                "usage": usage_json(),
            }),
        )
        .await;
        peer.notify_event(
            4,
            Some("run-1"),
            "run.completed",
            json!({"run_id": "run-1", "usage": usage_json()}),
        )
        .await;

        let outcome = client
            .wait_run_outcome("run-1", Duration::from_secs(2))
            .await
            .expect("终态");
        match outcome {
            RunOutcome::Completed {
                assistant_text,
                usage,
                reasoning,
                reasoning_kind,
                reasoning_ref,
            } => {
                assert_eq!(assistant_text.as_deref(), Some("hi"));
                assert_eq!(usage, Some(usage_json()));
                assert!(reasoning.is_none());
                assert!(reasoning_kind.is_none());
                assert!(reasoning_ref.is_none());
            }
            other => panic!("期望 Completed，实际 {other:?}"),
        }
        assert!(
            client
                .wait_for_event("run-1", EventType::MessageDelta, Duration::from_secs(1))
                .await
        );
        assert!(
            !client
                .wait_for_event("run-2", EventType::MessageDelta, Duration::from_millis(50))
                .await
        );
        assert_eq!(
            client.run_event_types("run-1").await,
            vec![
                "run.started",
                "message.delta",
                "message.completed",
                "run.completed"
            ]
        );
        assert!(matches!(
            client.connection().state(),
            crate::connection::ConnectionState::Ready(_)
        ));
    }

    #[tokio::test]
    async fn failed_and_cancelled_outcomes_carry_error_code() {
        let (client, mut peer) = setup();
        peer.hello().await;
        peer.notify_event(1, Some("run-f"), "run.started", json!({"run_id": "run-f"}))
            .await;
        peer.notify_event(
            2,
            Some("run-f"),
            "run.failed",
            json!({
                "run_id": "run-f",
                "error": {"code": "api_error", "message": "503", "recoverable": true},
            }),
        )
        .await;
        let failed = client
            .wait_run_outcome("run-f", Duration::from_secs(2))
            .await
            .expect("failed 终态");
        assert_eq!(failed.error_code(), Some("api_error"));

        peer.notify_event(3, Some("run-c"), "run.started", json!({"run_id": "run-c"}))
            .await;
        peer.notify_event(
            4,
            Some("run-c"),
            "run.cancelled",
            json!({"run_id": "run-c", "reason": "interrupted"}),
        )
        .await;
        let cancelled = client
            .wait_run_outcome("run-c", Duration::from_secs(2))
            .await
            .expect("cancelled 终态");
        match &cancelled {
            RunOutcome::Cancelled { reason } => assert_eq!(reason.as_deref(), Some("interrupted")),
            other => panic!("期望 Cancelled，实际 {other:?}"),
        }
        assert_eq!(cancelled.error_code(), None);
        // 未知 run：等待超时返回 None。
        assert!(client
            .wait_run_outcome("run-missing", Duration::from_millis(50))
            .await
            .is_none());
    }

    #[tokio::test]
    async fn disconnect_marks_active_runs_failed_and_collects_side_channels() {
        let (client, mut peer) = setup();
        peer.hello().await;
        peer.notify_event(1, Some("run-a"), "run.started", json!({"run_id": "run-a"}))
            .await;
        peer.notify_event(
            2,
            Some("run-a"),
            "permission.requested",
            json!({
                "request_id": "01J0000000000000000000001",
                "resource": "fs.write",
                "action": "write",
                "target": "a.txt",
            }),
        )
        .await;
        peer.send_value(json!({
            "jsonrpc": "2.0",
            "method": "permission.request",
            "params": {"request_id": "01J0000000000000000000002", "resource": "fs.read"},
        }))
        .await;
        peer.send_value(json!({
            "jsonrpc": "2.0",
            "method": "log",
            "params": {"level": "info", "message": "hi"},
        }))
        .await;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while client.logs().await.is_empty() && tokio::time::Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert!(!client.logs().await.is_empty(), "log 通知必须入库");
        assert_eq!(client.permission_requests().await.len(), 1);
        assert_eq!(client.dropped_events().await, 0);

        // 断开：关闭适配器侧写端 → reader EOF → 状态 Disconnected。
        drop(peer);
        let outcome = client
            .wait_run_outcome("run-a", Duration::from_secs(2))
            .await
            .expect("断连收口");
        assert!(matches!(outcome, RunOutcome::Disconnected { .. }));
        assert_eq!(outcome.error_code(), Some(ADAPTER_DISCONNECTED_CODE));
        assert!(client
            .wait_disconnect(Duration::from_secs(2))
            .await
            .is_some());
        assert!(client.disconnect_detail().await.is_some());
    }

    /// M2-10：接线权限回环后，`permission.request` 通知经网关决议并下发
    /// `permission.resolve`；探针「收到 = 决议 = 下发」。
    #[tokio::test]
    async fn permission_loop_dispatches_notification_and_resolves() {
        use crate::permission_loop::{
            PermissionGate, PermissionGateFuture, PermissionLoop, PermissionLoopDecision,
            PermissionLoopProbe, PermissionLoopRequest,
        };

        #[derive(Default)]
        struct StubGate {
            requests: std::sync::Mutex<Vec<PermissionLoopRequest>>,
        }

        impl PermissionGate for StubGate {
            fn decide(&self, request: PermissionLoopRequest) -> PermissionGateFuture<'_> {
                self.requests.lock().unwrap().push(request);
                Box::pin(async move {
                    Ok(PermissionLoopDecision::allow(Some(
                        aether_core::PermissionScope::Once,
                    )))
                })
            }
        }

        let (core_side, adapter_side) = tokio::io::duplex(1024 * 1024);
        let (adapter_read, adapter_write) = tokio::io::split(adapter_side);
        let (core_read, core_write) = tokio::io::split(core_side);
        let connection = Arc::new(AdapterConnection::spawn(core_read, core_write));
        let gate = Arc::new(StubGate::default());
        let probe = Arc::new(PermissionLoopProbe::new());
        let permission_loop = PermissionLoop::with_probe(gate.clone(), Arc::clone(&probe));
        let client = AdapterSessionClient::with_permission_loop(
            Arc::clone(&connection),
            Some(permission_loop),
        );
        let mut peer = Peer {
            reader: BufReader::new(adapter_read),
            writer: adapter_write,
        };
        peer.hello().await;

        peer.send_value(json!({
            "jsonrpc": "2.0",
            "method": "permission.request",
            "params": {
                "request_id": "01J00000000000000000000PR",
                "session_id": "sess-1",
                "resource": "fs.write",
                "action": "write",
                "target": "notes.md",
            },
        }))
        .await;

        let request = peer.next_line().await.expect("permission.resolve 请求");
        assert_eq!(request["method"], "permission.resolve");
        assert_eq!(request["params"]["request_id"], "01J00000000000000000000PR");
        assert_eq!(request["params"]["decision"], "allow");
        assert_eq!(request["params"]["scope"], "once");
        peer.respond(request["id"].as_u64().unwrap(), json!({"resolved": true}))
            .await;

        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while probe.snapshot().resolutions_sent == 0 && tokio::time::Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        let snapshot = probe.snapshot();
        assert!(snapshot.zero_passthrough(), "{snapshot:?}");
        assert_eq!(snapshot.requests_received, 1);
        assert_eq!(snapshot.decisions, 1);
        assert_eq!(snapshot.resolutions_sent, 1);
        assert_eq!(gate.requests.lock().unwrap().len(), 1);
        assert_eq!(
            gate.requests.lock().unwrap()[0].runtime_id.as_deref(),
            Some("claude-code"),
            "runtime_id 由 hello 上下文注入"
        );
        assert_eq!(client.permission_requests().await.len(), 1);

        // 未接线（attach None）后不再经回环：仅收集通知。
        client.attach_permission_loop(None).await;
        peer.send_value(json!({
            "jsonrpc": "2.0",
            "method": "permission.request",
            "params": {
                "request_id": "01J00000000000000000000PX",
                "resource": "fs.read",
                "action": "read",
                "target": "a.txt",
            },
        }))
        .await;
        let deadline = tokio::time::Instant::now() + Duration::from_millis(200);
        while client.permission_requests().await.len() < 2 && tokio::time::Instant::now() < deadline
        {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert_eq!(client.permission_requests().await.len(), 2);
        assert_eq!(
            probe.snapshot().requests_received,
            1,
            "解除接线后不再进回环"
        );
    }

    #[tokio::test]
    async fn request_methods_map_responses_and_errors() {
        let (client, mut peer) = setup();
        let client = Arc::new(client);

        // initialize
        let task = tokio::spawn({
            let client = Arc::clone(&client);
            async move { client.initialize(json!({"k": 1})).await }
        });
        let request = peer.next_line().await.expect("initialize 请求");
        assert_eq!(request["method"], "initialize");
        peer.respond(
            request["id"].as_u64().unwrap(),
            json!({"acknowledged": true}),
        )
        .await;
        assert_eq!(task.await.unwrap().unwrap()["acknowledged"], true);

        // session.create（native_id 为空 → resumed=false；缺 session_id → Protocol 错误）
        let task = tokio::spawn({
            let client = Arc::clone(&client);
            async move { client.create_session(Some("t"), None, None).await }
        });
        let request = peer.next_line().await.expect("session.create");
        assert_eq!(request["params"]["title"], "t");
        peer.respond(
            request["id"].as_u64().unwrap(),
            json!({"session_id": "s-1", "native_id": "n-1", "resumed": false}),
        )
        .await;
        let created = task.await.unwrap().unwrap();
        assert_eq!(created.session_id, "s-1");
        assert_eq!(created.native_id.as_deref(), Some("n-1"));
        assert!(!created.resumed);

        let task = tokio::spawn({
            let client = Arc::clone(&client);
            async move { client.create_session(None, Some("n-1"), None).await }
        });
        let request = peer.next_line().await.expect("session.create resume");
        assert_eq!(request["params"]["native_id"], "n-1");
        peer.respond(request["id"].as_u64().unwrap(), json!({"resumed": true}))
            .await;
        assert!(matches!(
            task.await.unwrap(),
            Err(SessionClientError::Protocol(_))
        ));

        // session.send：正常 ack 与重复标记
        let task = tokio::spawn({
            let client = Arc::clone(&client);
            async move { client.send("s-1", "c-1", "hi").await }
        });
        let request = peer.next_line().await.expect("session.send");
        peer.respond(
            request["id"].as_u64().unwrap(),
            json!({"accepted": true, "run_id": "run-1", "duplicate": true}),
        )
        .await;
        let ack = task.await.unwrap().unwrap();
        assert!(ack.duplicate);
        assert_eq!(ack.run_id, "run-1");

        // session.send 缺 run_id → Protocol 错误
        let task = tokio::spawn({
            let client = Arc::clone(&client);
            async move { client.send("s-1", "c-2", "hi").await }
        });
        let request = peer.next_line().await.expect("session.send 2");
        peer.respond(request["id"].as_u64().unwrap(), json!({"accepted": true}))
            .await;
        assert!(matches!(
            task.await.unwrap(),
            Err(SessionClientError::Protocol(_))
        ));

        // tools.list：解析定义；缺数组 → Protocol 错误
        let task = tokio::spawn({
            let client = Arc::clone(&client);
            async move { client.tools_list(Some("s-1")).await }
        });
        let request = peer.next_line().await.expect("tools.list");
        assert_eq!(request["params"]["session_id"], "s-1");
        peer.respond(
            request["id"].as_u64().unwrap(),
            json!({"tools": [
                {"name": "Bash", "description": "shell", "input_schema": {"type": "object"}},
                {"name": "Read"},
            ]}),
        )
        .await;
        let tools = task.await.unwrap().unwrap();
        assert_eq!(tools.len(), 2);
        assert_eq!(tools[0].name, "Bash");
        assert_eq!(tools[1].description, None);

        let task = tokio::spawn({
            let client = Arc::clone(&client);
            async move { client.tools_list(None).await }
        });
        let request = peer.next_line().await.expect("tools.list 2");
        peer.respond(request["id"].as_u64().unwrap(), json!({}))
            .await;
        assert!(matches!(
            task.await.unwrap(),
            Err(SessionClientError::Protocol(_))
        ));

        // 其余方法透传 + RPC 错误码映射
        let task = tokio::spawn({
            let client = Arc::clone(&client);
            async move { client.interrupt("s-1").await }
        });
        let request = peer.next_line().await.expect("session.interrupt");
        peer.respond(
            request["id"].as_u64().unwrap(),
            json!({"interrupted": true}),
        )
        .await;
        assert_eq!(task.await.unwrap().unwrap()["interrupted"], true);

        let task = tokio::spawn({
            let client = Arc::clone(&client);
            async move { client.pause("s-1").await }
        });
        let request = peer.next_line().await.expect("session.pause");
        assert_eq!(request["method"], "session.pause");
        assert_eq!(request["params"]["session_id"], "s-1");
        peer.respond(request["id"].as_u64().unwrap(), json!({"paused": true}))
            .await;
        assert_eq!(task.await.unwrap().unwrap()["paused"], true);

        let task = tokio::spawn({
            let client = Arc::clone(&client);
            async move { client.dispose("s-1").await }
        });
        let request = peer.next_line().await.expect("session.dispose");
        peer.respond(request["id"].as_u64().unwrap(), json!({"disposed": true}))
            .await;
        assert_eq!(task.await.unwrap().unwrap()["disposed"], true);

        let task = tokio::spawn({
            let client = Arc::clone(&client);
            async move { client.resolve_permission("r-1", "deny", Some("once")).await }
        });
        let request = peer.next_line().await.expect("permission.resolve");
        assert_eq!(request["params"]["scope"], "once");
        peer.respond_error(request["id"].as_u64().unwrap(), 1005, "会话不存在")
            .await;
        match task.await.unwrap() {
            Err(SessionClientError::Request(RequestError::Rpc(error))) => {
                assert_eq!(error.code, 1005)
            }
            other => panic!("错误类型不符: {other:?}"),
        }

        let task = tokio::spawn({
            let client = Arc::clone(&client);
            async move { client.health_ping().await }
        });
        let request = peer.next_line().await.expect("health.ping");
        peer.respond(request["id"].as_u64().unwrap(), json!({"status": "ok"}))
            .await;
        assert_eq!(task.await.unwrap().unwrap()["status"], "ok");

        let task = tokio::spawn({
            let client = Arc::clone(&client);
            async move { client.shutdown().await }
        });
        let request = peer.next_line().await.expect("shutdown");
        peer.respond(request["id"].as_u64().unwrap(), json!({"ok": true}))
            .await;
        assert_eq!(task.await.unwrap().unwrap()["ok"], true);
    }

    #[tokio::test]
    async fn update_tools_serializes_tool_definitions() {
        let (client, mut peer) = setup();
        let client = Arc::new(client);
        let tools = vec![ToolDefinition {
            name: "delegate_to_01J00000".to_owned(),
            description: Some("【目标角色：审查】".to_owned()),
            input_schema: json!({"type": "object"}),
        }];
        let task = tokio::spawn({
            let client = Arc::clone(&client);
            async move { client.update_tools("s-1", &tools).await }
        });
        let request = peer.next_line().await.expect("session.update_tools");
        assert_eq!(request["method"], "session.update_tools");
        assert_eq!(request["params"]["session_id"], "s-1");
        assert_eq!(
            request["params"]["tools"][0]["name"],
            "delegate_to_01J00000"
        );
        peer.respond(request["id"].as_u64().unwrap(), json!({"updated": true}))
            .await;
        assert_eq!(task.await.unwrap().unwrap()["updated"], true);
    }

    #[tokio::test]
    async fn create_session_includes_workspace_only_when_provided() {
        let (client, mut peer) = setup();
        let client = Arc::new(client);

        let task = tokio::spawn({
            let client = Arc::clone(&client);
            async move {
                client
                    .create_session_with_all_options(SessionCreateParams {
                        title: Some("t"),
                        workspace: Some("C:/ws/demo"),
                        ..SessionCreateParams::default()
                    })
                    .await
            }
        });
        let request = peer
            .next_line()
            .await
            .expect("session.create with workspace");
        assert_eq!(request["method"], "session.create");
        assert_eq!(request["params"]["workspace"], "C:/ws/demo");
        peer.respond(
            request["id"].as_u64().unwrap(),
            json!({"session_id": "s-ws"}),
        )
        .await;
        assert_eq!(task.await.unwrap().unwrap().session_id, "s-ws");

        let task = tokio::spawn({
            let client = Arc::clone(&client);
            async move { client.create_session(Some("t"), None, None).await }
        });
        let request = peer
            .next_line()
            .await
            .expect("session.create without workspace");
        assert!(
            request["params"].get("workspace").is_none(),
            "未提供 workspace 时不得下发该字段（旧适配器兼容）"
        );
        peer.respond(
            request["id"].as_u64().unwrap(),
            json!({"session_id": "s-no-ws"}),
        )
        .await;
        assert_eq!(task.await.unwrap().unwrap().session_id, "s-no-ws");
    }

    #[tokio::test]
    async fn create_session_includes_tool_allowlist_only_when_provided() {
        let (client, mut peer) = setup();
        let client = Arc::new(client);
        let allowlist = vec!["fs.read".to_owned(), "exec".to_owned()];
        let task = tokio::spawn({
            let client = Arc::clone(&client);
            async move {
                client
                    .create_session_with_all_options(SessionCreateParams {
                        title: Some("bot"),
                        tool_allowlist: Some(&allowlist),
                        ..SessionCreateParams::default()
                    })
                    .await
            }
        });
        let request = peer
            .next_line()
            .await
            .expect("session.create with tool_allowlist");
        assert_eq!(
            request["params"]["tool_allowlist"],
            json!(["fs.read", "exec"])
        );
        peer.respond(
            request["id"].as_u64().unwrap(),
            json!({"session_id": "s-bot"}),
        )
        .await;
        assert_eq!(task.await.unwrap().unwrap().session_id, "s-bot");

        // 空白名单必须下发空数组（= 移除全部工具），不能省略。
        let empty: Vec<String> = Vec::new();
        let task = tokio::spawn({
            let client = Arc::clone(&client);
            async move {
                client
                    .create_session_with_all_options(SessionCreateParams {
                        title: Some("bot"),
                        tool_allowlist: Some(&empty),
                        ..SessionCreateParams::default()
                    })
                    .await
            }
        });
        let request = peer
            .next_line()
            .await
            .expect("session.create with empty tool_allowlist");
        assert_eq!(request["params"]["tool_allowlist"], json!([]));
        peer.respond(
            request["id"].as_u64().unwrap(),
            json!({"session_id": "s-bot-empty"}),
        )
        .await;
        assert_eq!(task.await.unwrap().unwrap().session_id, "s-bot-empty");
    }

    #[tokio::test]
    async fn create_session_includes_memory_tools_only_when_provided() {
        let (client, mut peer) = setup();
        let client = Arc::new(client);
        let memory_tools = vec!["memory.read".to_owned(), "memory.append".to_owned()];
        let task = tokio::spawn({
            let client = Arc::clone(&client);
            async move {
                client
                    .create_session_with_all_options(SessionCreateParams {
                        title: Some("bot"),
                        memory_tools: Some(&memory_tools),
                        ..SessionCreateParams::default()
                    })
                    .await
            }
        });
        let request = peer
            .next_line()
            .await
            .expect("session.create with memory_tools");
        assert_eq!(
            request["params"]["memory_tools"],
            json!(["memory.read", "memory.append"])
        );
        peer.respond(
            request["id"].as_u64().unwrap(),
            json!({"session_id": "s-memory"}),
        )
        .await;
        assert_eq!(task.await.unwrap().unwrap().session_id, "s-memory");
    }
}
