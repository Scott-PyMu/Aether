//! 注入工具回环（ADR-047 T3-1/T3-2/T3-3）：适配器 `tool.request` 通知 → 核心
//! 工具门执行 → `tool.resolve` 请求下发。
//!
//! 与权限回环（`permission_loop`）同构，但执行的是 Aether 注入的工具：
//! `delegate_to_*`、`memory.*`、`submit_task_result`。核心门实现由组合根注入；
//! 本模块只做「通知 → 执行 → 下发」的搬运与计数。

use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use tokio::task::JoinHandle;

use crate::connection::{AdapterConnection, ToolRequestParams};
use crate::protocol::Method;

/// `tool.resolve` 下发超时（D6 方法表 5s）。
pub const TOOL_RESOLVE_TIMEOUT: Duration = Duration::from_secs(5);

/// 注入工具请求（适配器通知 + 运行期上下文）。
#[derive(Debug, Clone, PartialEq)]
pub struct ToolLoopRequest {
    pub tool_call_id: String,
    pub tool_name: String,
    pub arguments: Value,
    pub session_id: Option<String>,
    /// 适配器 `hello` 上报的 runtime 名（由回环 pump 注入，不采信通知字段）。
    pub runtime_id: Option<String>,
}

impl ToolLoopRequest {
    pub fn from_params(params: &ToolRequestParams, runtime_id: Option<String>) -> Self {
        Self {
            tool_call_id: params.tool_call_id.clone(),
            tool_name: params.tool_name.clone(),
            arguments: params.arguments.clone(),
            session_id: params.session_id.clone(),
            runtime_id,
        }
    }
}

/// 工具门执行失败（结构化回传适配器）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToolGateError {
    pub code: String,
    pub message: String,
}

impl ToolGateError {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }
}

/// 工具门执行 future。
pub type ToolGateFuture<'a> =
    Pin<Box<dyn Future<Output = Result<Value, ToolGateError>> + Send + 'a>>;

/// 核心工具门（组合根实现；例如 Bot 派遣内核）。
pub trait ToolGate: Send + Sync + 'static {
    fn execute(&self, request: ToolLoopRequest) -> ToolGateFuture<'_>;
}

/// 回环计数（诊断/证据）。
#[derive(Debug, Default)]
pub struct ToolLoopProbe {
    requests_received: AtomicU64,
    executions: AtomicU64,
    resolutions_sent: AtomicU64,
    failures: AtomicU64,
}

impl ToolLoopProbe {
    pub fn snapshot(&self) -> ToolLoopSnapshot {
        ToolLoopSnapshot {
            requests_received: self.requests_received.load(Ordering::Relaxed),
            executions: self.executions.load(Ordering::Relaxed),
            resolutions_sent: self.resolutions_sent.load(Ordering::Relaxed),
            failures: self.failures.load(Ordering::Relaxed),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ToolLoopSnapshot {
    pub requests_received: u64,
    pub executions: u64,
    pub resolutions_sent: u64,
    pub failures: u64,
}

/// 工具回环（可克隆共享）。
#[derive(Clone)]
pub struct ToolLoop {
    connection: Arc<AdapterConnection>,
    gate: Arc<dyn ToolGate>,
    probe: Arc<ToolLoopProbe>,
}

impl std::fmt::Debug for ToolLoop {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("ToolLoop")
            .field("probe", &self.probe)
            .finish_non_exhaustive()
    }
}

impl ToolLoop {
    pub fn new(connection: Arc<AdapterConnection>, gate: Arc<dyn ToolGate>) -> Self {
        Self {
            connection,
            gate,
            probe: Arc::new(ToolLoopProbe::default()),
        }
    }

    pub fn probe(&self) -> Arc<ToolLoopProbe> {
        Arc::clone(&self.probe)
    }

    /// 后台执行工具并下发 `tool.resolve`（不阻塞通知 pump）。
    pub fn dispatch(&self, request: ToolLoopRequest) -> JoinHandle<()> {
        let connection = Arc::clone(&self.connection);
        let gate = Arc::clone(&self.gate);
        let probe = Arc::clone(&self.probe);
        tokio::spawn(async move {
            probe.requests_received.fetch_add(1, Ordering::Relaxed);
            probe.executions.fetch_add(1, Ordering::Relaxed);
            let result = gate.execute(request.clone()).await;
            let params = match result {
                Ok(value) => json!({
                    "tool_call_id": request.tool_call_id,
                    "ok": true,
                    "result": value,
                }),
                Err(error) => json!({
                    "tool_call_id": request.tool_call_id,
                    "ok": false,
                    "error": {"code": error.code, "message": error.message},
                }),
            };
            match tokio::time::timeout(
                TOOL_RESOLVE_TIMEOUT,
                connection.request(Method::ToolResolve, params),
            )
            .await
            {
                Ok(Ok(_)) => {
                    probe.resolutions_sent.fetch_add(1, Ordering::Relaxed);
                }
                Ok(Err(_)) | Err(_) => {
                    probe.failures.fetch_add(1, Ordering::Relaxed);
                }
            }
        })
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

    use super::*;

    #[test]
    fn request_mapping_keeps_runtime_identity_from_connection() {
        let request = ToolLoopRequest::from_params(
            &ToolRequestParams {
                tool_call_id: "call-1".to_owned(),
                tool_name: "delegate_to_01J00000".to_owned(),
                arguments: json!({"intent": "review"}),
                session_id: Some("s-1".to_owned()),
            },
            Some("mock".to_owned()),
        );
        assert_eq!(request.tool_call_id, "call-1");
        assert_eq!(request.arguments["intent"], json!("review"));
        assert_eq!(request.runtime_id.as_deref(), Some("mock"));
    }
}
