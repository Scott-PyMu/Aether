//! 事件信封 v1 与附录 B 事件类型（设计 D4 / D12 / 附录 B）。
//!
//! - 信封固定字段：`v/id/session_id/run_id/runtime_id/seq/ts/type/payload`，与
//!   `events` 表列一一对应（D4 实现要点，评审修订 #2；增删必须同一次迁移/同版本完成）；
//! - `type` 清单严格来自附录 B：不自造、不遗漏、不重命名（D12：应用层校验，无 CHECK 枚举）；
//! - 反序列化走 serde 严格校验：信封与各 payload 均 `deny_unknown_fields`。

use std::fmt;
use std::str::FromStr;

use serde::de::{Deserializer, Error as DeError};
use serde::ser::{SerializeStruct, Serializer};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::domain::{
    LogLevel, MessageRole, PermissionDecision, PermissionScope, RuntimeStatus, SessionStatus,
};
use crate::error::{parse_variant, EnvelopeError, UnknownValue};
use crate::ids::{
    EventId, MessageId, PermissionRequestId, RunId, RuntimeId, SessionId, ToolCallId, WorkspaceId,
};

/// 事件模型版本（`events.v` / 信封 `v`，D4）。
pub const EVENT_ENVELOPE_VERSION: u32 = 1;

/// 信封固定字段清单（与 `events` 表列双向一一对应，顺序为信封序列化顺序）。
pub const ENVELOPE_FIELDS: [&str; 9] = [
    "v",
    "id",
    "session_id",
    "run_id",
    "runtime_id",
    "seq",
    "ts",
    "type",
    "payload",
];

/// 附录 B 事件类型清单（MVP 集 + 预留）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub enum EventType {
    #[serde(rename = "session.created")]
    SessionCreated,
    #[serde(rename = "session.updated")]
    SessionUpdated,
    #[serde(rename = "session.status_changed")]
    SessionStatusChanged,
    #[serde(rename = "session.closed")]
    SessionClosed,
    #[serde(rename = "run.started")]
    RunStarted,
    #[serde(rename = "run.completed")]
    RunCompleted,
    #[serde(rename = "run.failed")]
    RunFailed,
    #[serde(rename = "run.cancelled")]
    RunCancelled,
    #[serde(rename = "message.delta")]
    MessageDelta,
    #[serde(rename = "message.completed")]
    MessageCompleted,
    #[serde(rename = "tool.call_started")]
    ToolCallStarted,
    #[serde(rename = "tool.call_completed")]
    ToolCallCompleted,
    #[serde(rename = "tool.call_failed")]
    ToolCallFailed,
    #[serde(rename = "permission.requested")]
    PermissionRequested,
    #[serde(rename = "permission.resolved")]
    PermissionResolved,
    #[serde(rename = "runtime.status_changed")]
    RuntimeStatusChanged,
    #[serde(rename = "usage")]
    Usage,
    #[serde(rename = "log")]
    Log,
    #[serde(rename = "error")]
    Error,
    #[serde(rename = "message.reasoning_delta")]
    MessageReasoningDelta,
    /// ADR-043 v0.2：工具输出实时增量（MVP）。
    #[serde(rename = "tool.output_delta")]
    ToolOutputDelta,
    #[serde(rename = "subagent.spawned")]
    SubagentSpawned,
    #[serde(rename = "subagent.completed")]
    SubagentCompleted,
    /// ADR-031 D-031-5：`workflow.*` 精确子类型（附录 B 预留行于 M10-01 启用）。
    #[serde(rename = "workflow.started")]
    WorkflowStarted,
    #[serde(rename = "workflow.node_started")]
    WorkflowNodeStarted,
    #[serde(rename = "workflow.node_completed")]
    WorkflowNodeCompleted,
    #[serde(rename = "workflow.node_failed")]
    WorkflowNodeFailed,
    #[serde(rename = "workflow.node_cancelled")]
    WorkflowNodeCancelled,
    #[serde(rename = "workflow.node_skipped")]
    WorkflowNodeSkipped,
    #[serde(rename = "workflow.completed")]
    WorkflowCompleted,
    #[serde(rename = "workflow.failed")]
    WorkflowFailed,
    #[serde(rename = "workflow.cancelled")]
    WorkflowCancelled,
}

impl EventType {
    /// 附录 B「MVP 集」全部 21 种类型（ADR-043：启用 reasoning_delta、新增 tool.output_delta）。
    pub const MVP: [Self; 21] = [
        Self::SessionCreated,
        Self::SessionUpdated,
        Self::SessionStatusChanged,
        Self::SessionClosed,
        Self::RunStarted,
        Self::RunCompleted,
        Self::RunFailed,
        Self::RunCancelled,
        Self::MessageDelta,
        Self::MessageCompleted,
        Self::ToolCallStarted,
        Self::ToolCallCompleted,
        Self::ToolCallFailed,
        Self::PermissionRequested,
        Self::PermissionResolved,
        Self::RuntimeStatusChanged,
        Self::Usage,
        Self::Log,
        Self::Error,
        Self::MessageReasoningDelta,
        Self::ToolOutputDelta,
    ];

    /// 附录 B「预留」类型（subagent.* / workflow.* 精确子类型）。
    pub const RESERVED: [Self; 11] = [
        Self::SubagentSpawned,
        Self::SubagentCompleted,
        Self::WorkflowStarted,
        Self::WorkflowNodeStarted,
        Self::WorkflowNodeCompleted,
        Self::WorkflowNodeFailed,
        Self::WorkflowNodeCancelled,
        Self::WorkflowNodeSkipped,
        Self::WorkflowCompleted,
        Self::WorkflowFailed,
        Self::WorkflowCancelled,
    ];

    /// 全部类型（MVP + 预留）。
    pub const ALL: [Self; 32] = [
        Self::SessionCreated,
        Self::SessionUpdated,
        Self::SessionStatusChanged,
        Self::SessionClosed,
        Self::RunStarted,
        Self::RunCompleted,
        Self::RunFailed,
        Self::RunCancelled,
        Self::MessageDelta,
        Self::MessageCompleted,
        Self::ToolCallStarted,
        Self::ToolCallCompleted,
        Self::ToolCallFailed,
        Self::PermissionRequested,
        Self::PermissionResolved,
        Self::RuntimeStatusChanged,
        Self::Usage,
        Self::Log,
        Self::Error,
        Self::MessageReasoningDelta,
        Self::ToolOutputDelta,
        Self::SubagentSpawned,
        Self::SubagentCompleted,
        Self::WorkflowStarted,
        Self::WorkflowNodeStarted,
        Self::WorkflowNodeCompleted,
        Self::WorkflowNodeFailed,
        Self::WorkflowNodeCancelled,
        Self::WorkflowNodeSkipped,
        Self::WorkflowCompleted,
        Self::WorkflowFailed,
        Self::WorkflowCancelled,
    ];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::SessionCreated => "session.created",
            Self::SessionUpdated => "session.updated",
            Self::SessionStatusChanged => "session.status_changed",
            Self::SessionClosed => "session.closed",
            Self::RunStarted => "run.started",
            Self::RunCompleted => "run.completed",
            Self::RunFailed => "run.failed",
            Self::RunCancelled => "run.cancelled",
            Self::MessageDelta => "message.delta",
            Self::MessageCompleted => "message.completed",
            Self::ToolCallStarted => "tool.call_started",
            Self::ToolCallCompleted => "tool.call_completed",
            Self::ToolCallFailed => "tool.call_failed",
            Self::PermissionRequested => "permission.requested",
            Self::PermissionResolved => "permission.resolved",
            Self::RuntimeStatusChanged => "runtime.status_changed",
            Self::Usage => "usage",
            Self::Log => "log",
            Self::Error => "error",
            Self::MessageReasoningDelta => "message.reasoning_delta",
            Self::ToolOutputDelta => "tool.output_delta",
            Self::SubagentSpawned => "subagent.spawned",
            Self::SubagentCompleted => "subagent.completed",
            Self::WorkflowStarted => "workflow.started",
            Self::WorkflowNodeStarted => "workflow.node_started",
            Self::WorkflowNodeCompleted => "workflow.node_completed",
            Self::WorkflowNodeFailed => "workflow.node_failed",
            Self::WorkflowNodeCancelled => "workflow.node_cancelled",
            Self::WorkflowNodeSkipped => "workflow.node_skipped",
            Self::WorkflowCompleted => "workflow.completed",
            Self::WorkflowFailed => "workflow.failed",
            Self::WorkflowCancelled => "workflow.cancelled",
        }
    }

    pub const fn is_mvp(self) -> bool {
        !self.is_reserved()
    }

    pub const fn is_reserved(self) -> bool {
        matches!(
            self,
            Self::SubagentSpawned
                | Self::SubagentCompleted
                | Self::WorkflowStarted
                | Self::WorkflowNodeStarted
                | Self::WorkflowNodeCompleted
                | Self::WorkflowNodeFailed
                | Self::WorkflowNodeCancelled
                | Self::WorkflowNodeSkipped
                | Self::WorkflowCompleted
                | Self::WorkflowFailed
                | Self::WorkflowCancelled
        )
    }
}

impl fmt::Display for EventType {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for EventType {
    type Err = UnknownValue;

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        parse_variant("EventType", &Self::ALL, Self::as_str, value)
    }
}

/// 会话摘要（`session.created` payload）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SessionSummary {
    pub id: SessionId,
    pub runtime_id: RuntimeId,
    pub workspace_id: Option<WorkspaceId>,
    pub title: String,
    pub status: SessionStatus,
    pub model: Option<String>,
    /// 会话级思考深度（0–4；ADR-010 附录 B「允许新增可选字段」声明；旧消费方缺省 2）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thinking_depth: Option<u8>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// `session.created` payload（附录 B：摘要）。
///
/// `routed`（M7-02/ADR-022 §2.1 实现要点 2）：`session_create` 缺省路由成功时回显
/// `true`（可选字段；附录 B payload 允许扩展）；手动指定运行时省略。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SessionCreatedPayload {
    pub summary: SessionSummary,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub routed: Option<bool>,
}

/// `session.updated` payload（附录 B：变更字段）。
///
/// M7-07/ADR-025 附录 A-3：改名发射点启用；`changed_fields` 为既有契约字段
/// （ADR 文本的 `changed` 即此字段），`title` 为可选新值（允许新增可选字段）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SessionUpdatedPayload {
    pub session_id: SessionId,
    pub changed_fields: Vec<String>,
    /// 变更后的标题（仅 `changed_fields` 含 `title` 时出现）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
}

/// `session.status_changed` payload（附录 B：from/to）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SessionStatusChangedPayload {
    pub session_id: SessionId,
    pub from: SessionStatus,
    pub to: SessionStatus,
}

/// `session.closed` payload（附录 B：摘要/关闭时点）。
///
/// M7-07/ADR-025 附录 A-3：删除发射点启用；`reason="deleted"` 为可选字段。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SessionClosedPayload {
    pub session_id: SessionId,
    pub closed_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// `run.started` payload（附录 B：runId）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RunStartedPayload {
    pub run_id: RunId,
}

/// `run.completed` payload（附录 B：runId、usage）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RunCompletedPayload {
    pub run_id: RunId,
    pub usage: Option<crate::domain::TokenUsage>,
}

/// 错误信息（`run.failed` / `tool.call_failed` / `error` payload，附录 B：code、message、recoverable）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ErrorInfo {
    pub code: String,
    pub message: String,
    pub recoverable: bool,
}

/// `run.failed` payload（附录 B：runId、error）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RunFailedPayload {
    pub run_id: RunId,
    pub error: ErrorInfo,
}

/// `run.cancelled` payload（附录 B：runId）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RunCancelledPayload {
    pub run_id: RunId,
    pub reason: Option<String>,
}

/// `message.delta` payload（附录 B：text；持久化走 16ms/8KB 合并）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MessageDeltaPayload {
    pub message_id: MessageId,
    pub text: String,
}

/// 思考增量保真度（ADR-043 D-043-4/5：live delta 仅 raw/summary）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReasoningDeltaKind {
    /// 运行时原始增量/完整思考。
    Raw,
    /// 运行时只给摘要。
    Summary,
}

impl ReasoningDeltaKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Raw => "raw",
            Self::Summary => "summary",
        }
    }
}

/// durable 思考块保真度（`message.completed.reasoning_kind`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReasoningFidelity {
    Raw,
    Summary,
    /// 运行时未提供文本（只有 signature/占位）。
    Omitted,
}

impl ReasoningFidelity {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Raw => "raw",
            Self::Summary => "summary",
            Self::Omitted => "omitted",
        }
    }
}

/// 工具输出流（`tool.output_delta.stream`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ToolOutputStream {
    Stdout,
    Stderr,
    /// 结构化结果/工具返回值。
    Result,
}

/// `message.reasoning_delta` payload（ADR-043 v0.2：text + 可选 kind）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MessageReasoningDeltaPayload {
    pub message_id: MessageId,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<ReasoningDeltaKind>,
}

/// `tool.output_delta` payload（ADR-043 v0.2：实时输出增量）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ToolOutputDeltaPayload {
    pub tool_call_id: ToolCallId,
    pub tool_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stream: Option<ToolOutputStream>,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub offset: Option<u64>,
}

/// 消息摘要（`message.completed` payload）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MessageSummary {
    pub id: MessageId,
    pub session_id: SessionId,
    pub run_id: Option<RunId>,
    pub role: MessageRole,
    pub content: String,
    pub created_at: i64,
}

/// `message.completed` payload（附录 B：message 摘要、usage；保存终稿）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MessageCompletedPayload {
    pub message: MessageSummary,
    pub usage: Option<crate::domain::TokenUsage>,
    /// ADR-043 v0.2：完整思考块（inline 上限 1MiB；超出走 `reasoning_ref`）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning: Option<String>,
    /// ADR-043 v0.2：思考保真度（`raw|summary|omitted`）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_kind: Option<ReasoningFidelity>,
    /// ADR-043 v0.2：超过 1MiB 的思考块 artifact 引用（`kind=reasoning`）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_ref: Option<String>,
}

/// `tool.call_started` payload（附录 B：toolName、args（脱敏））。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ToolCallStartedPayload {
    pub tool_call_id: ToolCallId,
    pub tool_name: String,
    pub args: Value,
}

/// `tool.call_completed` payload（附录 B：toolName、durationMs）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ToolCallCompletedPayload {
    pub tool_call_id: ToolCallId,
    pub tool_name: String,
    pub duration_ms: u64,
    /// ADR-043 v0.2：完整输出 artifact 引用（`kind=tool_output`）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_ref: Option<String>,
    /// ADR-043 v0.2：小预览（建议 ≤4KiB）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_preview: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_bytes: Option<u64>,
}

/// `tool.call_failed` payload（附录 B：toolName、durationMs、error）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ToolCallFailedPayload {
    pub tool_call_id: ToolCallId,
    pub tool_name: String,
    pub duration_ms: u64,
    pub error: ErrorInfo,
    /// ADR-043 v0.2：失败输出 artifact 引用（存在部分输出时）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_ref: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_preview: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_bytes: Option<u64>,
}

/// `permission.requested` payload（附录 B：requestId、resource、action；D9 回环）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PermissionRequestedPayload {
    pub request_id: PermissionRequestId,
    pub resource: String,
    pub action: String,
    pub target: Option<String>,
}

/// `permission.resolved` payload（附录 B：requestId、decision）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PermissionResolvedPayload {
    pub request_id: PermissionRequestId,
    pub decision: PermissionDecision,
    pub scope: Option<PermissionScope>,
}

/// `runtime.status_changed` payload（附录 B：runtimeId、from/to；D5 状态机）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RuntimeStatusChangedPayload {
    pub runtime_id: RuntimeId,
    pub from: RuntimeStatus,
    pub to: RuntimeStatus,
    pub reason: Option<String>,
}

/// `usage` payload（附录 B：tokens；聚合后写）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct UsagePayload {
    pub tokens: crate::domain::TokenUsage,
}

/// `log` payload（附录 B：level、message；采样持久化）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LogPayload {
    pub level: LogLevel,
    pub message: String,
}

/// `subagent.spawned` payload（ADR-032 D-032-5：`session_id` = 父会话）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SubagentSpawnedPayload {
    pub child_session_id: SessionId,
    pub parent_session_id: SessionId,
    pub role: String,
    pub mode: String,
    pub depth: u32,
    pub context_refs_count: u32,
}

/// `subagent.completed` payload（ADR-032 D-032-5：`injected` 为完成时快照，必填）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SubagentCompletedPayload {
    pub child_session_id: SessionId,
    pub parent_session_id: SessionId,
    /// `succeeded|failed|cancelled|rejected`。
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verdict: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result_ref: Option<String>,
    pub batch_id: String,
    /// 完成时是否已注入（后台在 callback 追加前可为 false）。
    pub injected: bool,
}

/// `workflow.started` payload（ADR-031 D-031-5）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkflowStartedPayload {
    pub workflow_run_id: crate::ids::WorkflowRunId,
    pub workflow_id: String,
    pub session_id: SessionId,
    pub priority: i64,
    pub node_count: u32,
}

/// `workflow.node_started` payload。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkflowNodeStartedPayload {
    pub workflow_run_id: crate::ids::WorkflowRunId,
    pub workflow_id: String,
    pub node_id: String,
    pub node_type: String,
    pub attempt: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_session_id: Option<SessionId>,
}

/// `workflow.node_completed` payload。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkflowNodeCompletedPayload {
    pub workflow_run_id: crate::ids::WorkflowRunId,
    pub workflow_id: String,
    pub node_id: String,
    pub attempt: u32,
    pub status: String,
    pub duration_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result_ref: Option<String>,
}

/// `workflow.node_failed` payload。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkflowNodeFailedPayload {
    pub workflow_run_id: crate::ids::WorkflowRunId,
    pub workflow_id: String,
    pub node_id: String,
    pub attempt: u32,
    pub status: String,
    pub error: ErrorInfo,
    pub retryable: bool,
}

/// `workflow.node_cancelled` payload。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkflowNodeCancelledPayload {
    pub workflow_run_id: crate::ids::WorkflowRunId,
    pub workflow_id: String,
    pub node_id: String,
    pub attempt: u32,
    pub reason: String,
}

/// `workflow.node_skipped` payload。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkflowNodeSkippedPayload {
    pub workflow_run_id: crate::ids::WorkflowRunId,
    pub workflow_id: String,
    pub node_id: String,
    pub reason: String,
}

/// `workflow.completed` payload。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkflowCompletedPayload {
    pub workflow_run_id: crate::ids::WorkflowRunId,
    pub workflow_id: String,
    pub status: String,
    pub node_count: u32,
    pub duration_ms: u64,
}

/// `workflow.failed` payload。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkflowFailedPayload {
    pub workflow_run_id: crate::ids::WorkflowRunId,
    pub workflow_id: String,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failed_node_id: Option<String>,
    pub error: ErrorInfo,
    pub retryable: bool,
}

/// `workflow.cancelled` payload。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkflowCancelledPayload {
    pub workflow_run_id: crate::ids::WorkflowRunId,
    pub workflow_id: String,
    pub reason: String,
    pub remaining_nodes: u32,
}

/// 事件 payload（与 [`EventType`] 一一对应；序列化为 payload 本体对象）。
#[derive(Debug, Clone, PartialEq)]
pub enum EventPayload {
    SessionCreated(SessionCreatedPayload),
    SessionUpdated(SessionUpdatedPayload),
    SessionStatusChanged(SessionStatusChangedPayload),
    SessionClosed(SessionClosedPayload),
    RunStarted(RunStartedPayload),
    RunCompleted(RunCompletedPayload),
    RunFailed(RunFailedPayload),
    RunCancelled(RunCancelledPayload),
    MessageDelta(MessageDeltaPayload),
    MessageCompleted(MessageCompletedPayload),
    ToolCallStarted(ToolCallStartedPayload),
    ToolCallCompleted(ToolCallCompletedPayload),
    ToolCallFailed(ToolCallFailedPayload),
    PermissionRequested(PermissionRequestedPayload),
    PermissionResolved(PermissionResolvedPayload),
    RuntimeStatusChanged(RuntimeStatusChangedPayload),
    Usage(UsagePayload),
    Log(LogPayload),
    Error(ErrorInfo),
    MessageReasoningDelta(MessageReasoningDeltaPayload),
    ToolOutputDelta(ToolOutputDeltaPayload),
    SubagentSpawned(SubagentSpawnedPayload),
    SubagentCompleted(SubagentCompletedPayload),
    WorkflowStarted(WorkflowStartedPayload),
    WorkflowNodeStarted(WorkflowNodeStartedPayload),
    WorkflowNodeCompleted(WorkflowNodeCompletedPayload),
    WorkflowNodeFailed(WorkflowNodeFailedPayload),
    WorkflowNodeCancelled(WorkflowNodeCancelledPayload),
    WorkflowNodeSkipped(WorkflowNodeSkippedPayload),
    WorkflowCompleted(WorkflowCompletedPayload),
    WorkflowFailed(WorkflowFailedPayload),
    WorkflowCancelled(WorkflowCancelledPayload),
}

impl EventPayload {
    pub const fn event_type(&self) -> EventType {
        match self {
            Self::SessionCreated(_) => EventType::SessionCreated,
            Self::SessionUpdated(_) => EventType::SessionUpdated,
            Self::SessionStatusChanged(_) => EventType::SessionStatusChanged,
            Self::SessionClosed(_) => EventType::SessionClosed,
            Self::RunStarted(_) => EventType::RunStarted,
            Self::RunCompleted(_) => EventType::RunCompleted,
            Self::RunFailed(_) => EventType::RunFailed,
            Self::RunCancelled(_) => EventType::RunCancelled,
            Self::MessageDelta(_) => EventType::MessageDelta,
            Self::MessageCompleted(_) => EventType::MessageCompleted,
            Self::ToolCallStarted(_) => EventType::ToolCallStarted,
            Self::ToolCallCompleted(_) => EventType::ToolCallCompleted,
            Self::ToolCallFailed(_) => EventType::ToolCallFailed,
            Self::PermissionRequested(_) => EventType::PermissionRequested,
            Self::PermissionResolved(_) => EventType::PermissionResolved,
            Self::RuntimeStatusChanged(_) => EventType::RuntimeStatusChanged,
            Self::Usage(_) => EventType::Usage,
            Self::Log(_) => EventType::Log,
            Self::Error(_) => EventType::Error,
            Self::MessageReasoningDelta(_) => EventType::MessageReasoningDelta,
            Self::ToolOutputDelta(_) => EventType::ToolOutputDelta,
            Self::SubagentSpawned(_) => EventType::SubagentSpawned,
            Self::SubagentCompleted(_) => EventType::SubagentCompleted,
            Self::WorkflowStarted(_) => EventType::WorkflowStarted,
            Self::WorkflowNodeStarted(_) => EventType::WorkflowNodeStarted,
            Self::WorkflowNodeCompleted(_) => EventType::WorkflowNodeCompleted,
            Self::WorkflowNodeFailed(_) => EventType::WorkflowNodeFailed,
            Self::WorkflowNodeCancelled(_) => EventType::WorkflowNodeCancelled,
            Self::WorkflowNodeSkipped(_) => EventType::WorkflowNodeSkipped,
            Self::WorkflowCompleted(_) => EventType::WorkflowCompleted,
            Self::WorkflowFailed(_) => EventType::WorkflowFailed,
            Self::WorkflowCancelled(_) => EventType::WorkflowCancelled,
        }
    }

    /// 严格解析：payload 必须与 `type` 匹配，且 `deny_unknown_fields` 生效。
    pub fn parse(event_type: EventType, value: Value) -> Result<Self, EnvelopeError> {
        let name = event_type.as_str();
        let parsed = match event_type {
            EventType::SessionCreated => {
                Self::SessionCreated(decode::<SessionCreatedPayload>(name, value)?)
            }
            EventType::SessionUpdated => {
                Self::SessionUpdated(decode::<SessionUpdatedPayload>(name, value)?)
            }
            EventType::SessionStatusChanged => {
                Self::SessionStatusChanged(decode::<SessionStatusChangedPayload>(name, value)?)
            }
            EventType::SessionClosed => {
                Self::SessionClosed(decode::<SessionClosedPayload>(name, value)?)
            }
            EventType::RunStarted => Self::RunStarted(decode::<RunStartedPayload>(name, value)?),
            EventType::RunCompleted => {
                Self::RunCompleted(decode::<RunCompletedPayload>(name, value)?)
            }
            EventType::RunFailed => Self::RunFailed(decode::<RunFailedPayload>(name, value)?),
            EventType::RunCancelled => {
                Self::RunCancelled(decode::<RunCancelledPayload>(name, value)?)
            }
            EventType::MessageDelta => {
                Self::MessageDelta(decode::<MessageDeltaPayload>(name, value)?)
            }
            EventType::MessageCompleted => {
                Self::MessageCompleted(decode::<MessageCompletedPayload>(name, value)?)
            }
            EventType::ToolCallStarted => {
                Self::ToolCallStarted(decode::<ToolCallStartedPayload>(name, value)?)
            }
            EventType::ToolCallCompleted => {
                Self::ToolCallCompleted(decode::<ToolCallCompletedPayload>(name, value)?)
            }
            EventType::ToolCallFailed => {
                Self::ToolCallFailed(decode::<ToolCallFailedPayload>(name, value)?)
            }
            EventType::PermissionRequested => {
                Self::PermissionRequested(decode::<PermissionRequestedPayload>(name, value)?)
            }
            EventType::PermissionResolved => {
                Self::PermissionResolved(decode::<PermissionResolvedPayload>(name, value)?)
            }
            EventType::RuntimeStatusChanged => {
                Self::RuntimeStatusChanged(decode::<RuntimeStatusChangedPayload>(name, value)?)
            }
            EventType::Usage => Self::Usage(decode::<UsagePayload>(name, value)?),
            EventType::Log => Self::Log(decode::<LogPayload>(name, value)?),
            EventType::Error => Self::Error(decode::<ErrorInfo>(name, value)?),
            EventType::MessageReasoningDelta => {
                Self::MessageReasoningDelta(decode::<MessageReasoningDeltaPayload>(name, value)?)
            }
            EventType::ToolOutputDelta => {
                Self::ToolOutputDelta(decode::<ToolOutputDeltaPayload>(name, value)?)
            }
            EventType::SubagentSpawned => {
                Self::SubagentSpawned(decode::<SubagentSpawnedPayload>(name, value)?)
            }
            EventType::SubagentCompleted => {
                Self::SubagentCompleted(decode::<SubagentCompletedPayload>(name, value)?)
            }
            EventType::WorkflowStarted => {
                Self::WorkflowStarted(decode::<WorkflowStartedPayload>(name, value)?)
            }
            EventType::WorkflowNodeStarted => {
                Self::WorkflowNodeStarted(decode::<WorkflowNodeStartedPayload>(name, value)?)
            }
            EventType::WorkflowNodeCompleted => {
                Self::WorkflowNodeCompleted(decode::<WorkflowNodeCompletedPayload>(name, value)?)
            }
            EventType::WorkflowNodeFailed => {
                Self::WorkflowNodeFailed(decode::<WorkflowNodeFailedPayload>(name, value)?)
            }
            EventType::WorkflowNodeCancelled => {
                Self::WorkflowNodeCancelled(decode::<WorkflowNodeCancelledPayload>(name, value)?)
            }
            EventType::WorkflowNodeSkipped => {
                Self::WorkflowNodeSkipped(decode::<WorkflowNodeSkippedPayload>(name, value)?)
            }
            EventType::WorkflowCompleted => {
                Self::WorkflowCompleted(decode::<WorkflowCompletedPayload>(name, value)?)
            }
            EventType::WorkflowFailed => {
                Self::WorkflowFailed(decode::<WorkflowFailedPayload>(name, value)?)
            }
            EventType::WorkflowCancelled => {
                Self::WorkflowCancelled(decode::<WorkflowCancelledPayload>(name, value)?)
            }
        };
        Ok(parsed)
    }

    /// payload 本体 JSON（`events.payload` 列内容）。
    pub fn to_value(&self) -> Result<Value, serde_json::Error> {
        serde_json::to_value(self)
    }
}

fn decode<T>(event_type: &str, value: Value) -> Result<T, EnvelopeError>
where
    T: serde::de::DeserializeOwned,
{
    serde_json::from_value(value)
        .map_err(|error| EnvelopeError::invalid_payload(event_type, &error))
}

impl Serialize for EventPayload {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        match self {
            Self::SessionCreated(payload) => payload.serialize(serializer),
            Self::SessionUpdated(payload) => payload.serialize(serializer),
            Self::SessionStatusChanged(payload) => payload.serialize(serializer),
            Self::SessionClosed(payload) => payload.serialize(serializer),
            Self::RunStarted(payload) => payload.serialize(serializer),
            Self::RunCompleted(payload) => payload.serialize(serializer),
            Self::RunFailed(payload) => payload.serialize(serializer),
            Self::RunCancelled(payload) => payload.serialize(serializer),
            Self::MessageDelta(payload) => payload.serialize(serializer),
            Self::MessageCompleted(payload) => payload.serialize(serializer),
            Self::ToolCallStarted(payload) => payload.serialize(serializer),
            Self::ToolCallCompleted(payload) => payload.serialize(serializer),
            Self::ToolCallFailed(payload) => payload.serialize(serializer),
            Self::PermissionRequested(payload) => payload.serialize(serializer),
            Self::PermissionResolved(payload) => payload.serialize(serializer),
            Self::RuntimeStatusChanged(payload) => payload.serialize(serializer),
            Self::Usage(payload) => payload.serialize(serializer),
            Self::Log(payload) => payload.serialize(serializer),
            Self::Error(payload) => payload.serialize(serializer),
            Self::MessageReasoningDelta(payload) => payload.serialize(serializer),
            Self::ToolOutputDelta(payload) => payload.serialize(serializer),
            Self::SubagentSpawned(payload) => payload.serialize(serializer),
            Self::SubagentCompleted(payload) => payload.serialize(serializer),
            Self::WorkflowStarted(payload) => payload.serialize(serializer),
            Self::WorkflowNodeStarted(payload) => payload.serialize(serializer),
            Self::WorkflowNodeCompleted(payload) => payload.serialize(serializer),
            Self::WorkflowNodeFailed(payload) => payload.serialize(serializer),
            Self::WorkflowNodeCancelled(payload) => payload.serialize(serializer),
            Self::WorkflowNodeSkipped(payload) => payload.serialize(serializer),
            Self::WorkflowCompleted(payload) => payload.serialize(serializer),
            Self::WorkflowFailed(payload) => payload.serialize(serializer),
            Self::WorkflowCancelled(payload) => payload.serialize(serializer),
        }
    }
}

/// 事件信封 v1（D4 固定 9 字段，与 `events` 表列一一对应）。
#[derive(Debug, Clone, PartialEq)]
pub struct EventEnvelope {
    /// 事件模型版本（当前恒为 [`EVENT_ENVELOPE_VERSION`]）。
    pub v: u32,
    /// 事件唯一 ID（ULID，D4 幂等去重）。
    pub id: EventId,
    /// 会话 ID（`events.session_id`）。
    pub session_id: SessionId,
    /// 运行 ID（可空；`events.run_id`）。
    pub run_id: Option<RunId>,
    /// 运行时 ID（`events.runtime_id`，与 D4 信封一致）。
    pub runtime_id: RuntimeId,
    /// 会话内单调唯一序号（单一 sequencer 分配，D4）。
    pub seq: u64,
    /// 事件时间（Unix epoch 毫秒）。
    pub ts: i64,
    /// 事件 payload（携带 `type` 语义）。
    pub payload: EventPayload,
}

impl EventEnvelope {
    pub const fn event_type(&self) -> EventType {
        self.payload.event_type()
    }

    /// 语义校验（反序列化路径已内联执行；用于手工构造后的自检）。
    pub fn validate(&self) -> Result<(), EnvelopeError> {
        if self.v != EVENT_ENVELOPE_VERSION {
            return Err(EnvelopeError::UnsupportedVersion {
                found: self.v,
                supported: EVENT_ENVELOPE_VERSION,
            });
        }
        Ok(())
    }

    /// 严格反序列化入口（Normalizer/补读使用）。
    pub fn from_json_str(input: &str) -> Result<Self, EnvelopeError> {
        serde_json::from_str(input).map_err(|error| EnvelopeError::MalformedJson {
            reason: error.to_string(),
        })
    }

    pub fn to_json_string(&self) -> Result<String, serde_json::Error> {
        serde_json::to_string(self)
    }

    pub fn to_json_value(&self) -> Result<Value, serde_json::Error> {
        serde_json::to_value(self)
    }
}

/// 严格反序列化形状：信封全部字段 + `type` 字符串 + 原始 payload。
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawEnvelope {
    v: u32,
    id: EventId,
    session_id: SessionId,
    run_id: Option<RunId>,
    runtime_id: RuntimeId,
    seq: u64,
    ts: i64,
    #[serde(rename = "type")]
    event_type: String,
    payload: Value,
}

impl RawEnvelope {
    fn into_envelope(self) -> Result<EventEnvelope, EnvelopeError> {
        if self.v != EVENT_ENVELOPE_VERSION {
            return Err(EnvelopeError::UnsupportedVersion {
                found: self.v,
                supported: EVENT_ENVELOPE_VERSION,
            });
        }
        let event_type = match EventType::from_str(&self.event_type) {
            Ok(event_type) => event_type,
            Err(UnknownValue { .. }) => {
                return Err(EnvelopeError::UnknownEventType {
                    event_type: self.event_type,
                })
            }
        };
        let payload = EventPayload::parse(event_type, self.payload)?;
        Ok(EventEnvelope {
            v: self.v,
            id: self.id,
            session_id: self.session_id,
            run_id: self.run_id,
            runtime_id: self.runtime_id,
            seq: self.seq,
            ts: self.ts,
            payload,
        })
    }
}

impl Serialize for EventEnvelope {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        let mut state = serializer.serialize_struct("EventEnvelope", ENVELOPE_FIELDS.len())?;
        state.serialize_field(ENVELOPE_FIELDS[0], &self.v)?;
        state.serialize_field(ENVELOPE_FIELDS[1], &self.id)?;
        state.serialize_field(ENVELOPE_FIELDS[2], &self.session_id)?;
        state.serialize_field(ENVELOPE_FIELDS[3], &self.run_id)?;
        state.serialize_field(ENVELOPE_FIELDS[4], &self.runtime_id)?;
        state.serialize_field(ENVELOPE_FIELDS[5], &self.seq)?;
        state.serialize_field(ENVELOPE_FIELDS[6], &self.ts)?;
        state.serialize_field(ENVELOPE_FIELDS[7], self.payload.event_type().as_str())?;
        state.serialize_field(ENVELOPE_FIELDS[8], &self.payload)?;
        state.end()
    }
}

impl<'de> Deserialize<'de> for EventEnvelope {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        let raw = RawEnvelope::deserialize(deserializer)?;
        raw.into_envelope().map_err(D::Error::custom)
    }
}
