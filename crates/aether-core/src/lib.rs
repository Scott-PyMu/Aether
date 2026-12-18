//! Aether 核心模型层（设计 D2）。
//!
//! 硬约束（AGENTS.md §2.1 / §2.2）：
//! - 不依赖任何其他内部 crate，不依赖 Tauri 类型；
//! - 禁止 `unwrap()` / `expect()` / `panic!()`（经 workspace clippy lint 强制；
//!   测试代码在 crate 级显式豁免，见下方 `cfg_attr`）。

#![cfg_attr(test, allow(clippy::unwrap_used, clippy::expect_used, clippy::panic))]

pub mod attachments;
pub mod domain;
pub mod error;
pub mod event;
pub mod extensions;
pub mod ids;
pub mod session_state;
pub mod session_title;
pub mod subagent;

pub use attachments::{
    sanitize_attachment_name, sniff_image, AttachmentContentPart, AttachmentMime, ImageDimensions,
    MessageAttachment, OutboundAttachment, ATTACHMENT_FILENAME_MAX_CHARS, ATTACHMENT_MAX_BYTES,
    ATTACHMENT_MAX_EDGE, ATTACHMENT_MAX_PER_MESSAGE, ATTACHMENT_MAX_PER_SESSION,
    ATTACHMENT_MAX_PIXELS, ATTACHMENT_MAX_SESSION_BYTES, MULTIMODAL_CAPABILITY,
    MULTIMODAL_MODEL_UNVERIFIED, VISION_CAPABILITY,
};
pub use domain::{
    static_capabilities, supports_multi_provider, Bot, BotCallSource, BotExecutionTarget,
    BotModelFallback, BotPermission, LogLevel, Message, MessageReference, MessageRole,
    PermissionDecision,
    PermissionMode, PermissionScope, PermissionStatus, Preset, ReferenceKind, Run, RunStatus,
    Runtime, RuntimeStatus, Session, SessionStatus, SessionType, TokenUsage, Workspace,
    WorkspaceSsh, WorkspaceSshAuthKind, WorkspaceTransport, BOT_DELEGATE_LIMIT_DEFAULT,
    BOT_DELEGATE_LIMIT_MAX, BOT_DELEGATION_DEPTH_MAX, BOT_DESCRIPTION_MAX_CHARS,
    BOT_ENVELOPE_CONCLUSION_MAX_BYTES, BOT_MEMORY_MARKER_PREFIX, BOT_MEMORY_MARKER_SUFFIX,
    BOT_MEMORY_MAX_BYTES, BOT_NAME_MAX_CHARS, BOT_SYSTEM_PROMPT_MAX_BYTES,
    ENABLE_SESSION_BOT_DELEGATION_KEY, MULTI_PROVIDER_CAPABILITY, MULTI_PROVIDER_RUNTIMES,
    PAUSE_RESUME_CAPABILITY, PRESET_NAME_MAX_CHARS, PRESET_PROMPT_MARKER_PREFIX,
    PRESET_PROMPT_MARKER_SUFFIX, PRESET_SYSTEM_PROMPT_MAX_BYTES, SUBAGENT_CAPABILITY,
    SUBAGENT_CONTEXT_CAPABILITY, THINKING_DEPTH_CAPABILITY, THINKING_DEPTH_DEFAULT,
    THINKING_DEPTH_MAX, THINKING_DEPTH_MIN,
};
pub use error::{EnvelopeError, UnknownValue};
pub use extensions::{
    AssetTrustState, BindingSyncStatus, ExtensionAssetKind, McpTransport, PluginSource,
    SkillViewSyncStatus, SnapshotStaleReason, UpdateStage, EXTENSION_COMMAND_GROUP,
    EXTENSION_MANIFEST_MAX_BYTES, EXTENSION_MAX_ENTRIES, EXTENSION_MAX_UNPACKED_BYTES,
    EXTENSION_MCP_HANDSHAKE_TIMEOUT_MS, EXTENSION_MCP_QUERY_TIMEOUT_MS, EXTENSION_MCP_TOTAL_TIMEOUT_MS,
    EXTENSION_SKILL_FRONTMATTER_MAX_BYTES, SKILL_VIEW_OLD_INFIX, SKILL_VIEW_TEMP_INFIX,
};

pub use event::{
    ErrorInfo, EventEnvelope, EventPayload, EventType, LogPayload, MessageCompletedPayload,
    MessageDeltaPayload, MessageReasoningDeltaPayload, MessageSummary, PermissionRequestedPayload,
    PermissionResolvedPayload, ReasoningDeltaKind, ReasoningFidelity, RunCancelledPayload,
    RunCompletedPayload, RunFailedPayload, RunStartedPayload, RuntimeStatusChangedPayload,
    SessionClosedPayload, SessionCreatedPayload, SessionStatusChangedPayload, SessionSummary,
    SessionUpdatedPayload, SubagentCompletedPayload, SubagentSpawnedPayload,
    ToolCallCompletedPayload, ToolCallFailedPayload, ToolCallStartedPayload,
    ToolOutputDeltaPayload, ToolOutputStream, UsagePayload, WorkflowCancelledPayload,
    WorkflowCompletedPayload, WorkflowFailedPayload, WorkflowNodeCancelledPayload,
    WorkflowNodeCompletedPayload, WorkflowNodeFailedPayload, WorkflowNodeSkippedPayload,
    WorkflowNodeStartedPayload, WorkflowStartedPayload, ENVELOPE_FIELDS, EVENT_ENVELOPE_VERSION,
};
pub use ids::{
    BotId, EventId, MessageId, PermissionRequestId, PresetId, RunId, RuntimeId, SessionId,
    ToolCallId, WorkflowRunId, WorkspaceId,
};
pub use session_state::{
    session_status_is_terminal, session_transition_allowed, SessionFsm, SessionStatusChange,
    SessionTransitionError,
};
pub use session_title::{auto_session_title, SESSION_TITLE_AUTO_MAX_BYTES};
pub use subagent::{
    truncate_utf8, AppliedSubagentMode, SubagentContext, SubagentDeliveryMode, SubagentEvidenceRef,
    SubagentFinding, SubagentResult, SubagentSeverity, SubagentUsage, SubagentVerdict,
    SUBAGENT_CONCURRENCY_MAX, SUBAGENT_CONTEXT_MAX_BYTES, SUBAGENT_CONTEXT_REFS_MAX,
    SUBAGENT_CONTEXT_TEXT_MAX_BYTES, SUBAGENT_DEPTH_MAX, SUBAGENT_ENVELOPE_MAX_BYTES,
    SUBAGENT_EVIDENCE_MAX, SUBAGENT_FANOUT_MAX, SUBAGENT_FINDINGS_MAX, SUBAGENT_FOLD_KEEP,
    SUBAGENT_FOLD_SUMMARY_MAX_BYTES, SUBAGENT_RESULT_MAX_BYTES, SUBAGENT_SPAWN_COUNT_MAX,
    SUBAGENT_SUMMARY_MAX_BYTES, SUBAGENT_TIMEOUT_DEFAULT_MS,
};

/// 核心层版本号——取自单一版本来源（工作区 `Cargo.toml`）。
pub fn version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}

#[cfg(test)]
mod tests {
    use super::version;

    #[test]
    fn version_is_semver() {
        let v = version();
        let parts: Vec<&str> = v.split('.').collect();
        assert_eq!(parts.len(), 3, "版本号必须为三段式 semver: {v}");
        assert!(
            parts
                .iter()
                .all(|p| !p.is_empty() && p.chars().all(|c| c.is_ascii_digit())),
            "版本号各段必须为十进制数字: {v}"
        );
    }

    #[test]
    fn version_matches_crate_manifest() {
        assert_eq!(version(), env!("CARGO_PKG_VERSION"));
    }
}
