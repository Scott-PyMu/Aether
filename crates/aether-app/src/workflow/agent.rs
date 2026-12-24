//! 工作流节点 agent 执行契约（新版 v2 引擎共用）。
//!
//! 旧版 v1 执行引擎已移除；本模块只保留 v2 节点执行器所需的请求/结果/错误类型。

use std::sync::atomic::AtomicBool;
use std::sync::Arc;

use serde_json::Value;

/// 显式上下文引用（只传引用，不继承父消息全文）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContextRef {
    pub kind: String,
    pub path: String,
}

/// agent 节点执行请求（上下文隔离：只含显式输入）。
#[derive(Debug, Clone)]
pub struct AgentRequest {
    pub workflow_run_id: String,
    pub workflow_id: String,
    /// 工作流名称（审批中心展示；避免 UI 只看到内部 id）。
    pub workflow_name: String,
    pub session_id: String,
    pub node_id: String,
    /// 节点执行记录 id（等待审批时展示/关联）。
    pub node_run_id: String,
    pub attempt: u32,
    /// `Some` = Bot 节点（会话创建时锁定 Bot 配置）。
    pub bot_id: Option<String>,
    pub prompt: String,
    pub context_refs: Vec<ContextRef>,
    pub runtime_id: Option<String>,
    pub provider_id: Option<String>,
    pub model: Option<String>,
    pub permission_mode: Option<String>,
    pub timeout_ms: i64,
    pub priority: i64,
    pub input: Value,
    pub cancel: Arc<AtomicBool>,
}

/// agent 节点执行结果。
#[derive(Debug, Clone)]
pub struct AgentOutcome {
    pub output: Value,
    pub session_id: Option<String>,
}

/// agent 节点执行错误。
#[derive(Debug, Clone)]
pub struct AgentError {
    pub code: String,
    pub message: String,
    pub retryable: bool,
}

impl AgentError {
    pub fn new(code: impl Into<String>, message: impl Into<String>, retryable: bool) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            retryable,
        }
    }
}

impl From<crate::ipc::IpcError> for AgentError {
    fn from(error: crate::ipc::IpcError) -> Self {
        let retryable = matches!(
            error.code,
            crate::ipc::IpcErrorCode::CoreNotReady
                | crate::ipc::IpcErrorCode::Internal
                | crate::ipc::IpcErrorCode::ProviderUnreachable
        );
        Self {
            code: error.code.as_str().to_owned(),
            message: error.message,
            retryable,
        }
    }
}

/// agent 节点执行器（生产 = 会话后端；单测 = 注入替身）。
pub trait AgentExecutor: Send + Sync + 'static {
    fn execute(
        &self,
        request: AgentRequest,
    ) -> std::pin::Pin<
        Box<dyn std::future::Future<Output = Result<AgentOutcome, AgentError>> + Send + '_>,
    >;
}

/// 未接线执行器：agent 节点按可重试 `adapter_unavailable` 失败。
pub struct UnavailableAgentExecutor;

impl AgentExecutor for UnavailableAgentExecutor {
    fn execute(
        &self,
        _request: AgentRequest,
    ) -> std::pin::Pin<
        Box<dyn std::future::Future<Output = Result<AgentOutcome, AgentError>> + Send + '_>,
    > {
        Box::pin(async {
            Err(AgentError::new(
                "adapter_unavailable",
                "agent 节点执行器未接线（等待 M10-02/适配器）",
                true,
            ))
        })
    }
}
