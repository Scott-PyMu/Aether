//! 新版显式工作流图编排：定义校验、v2 执行引擎、调度运行时、产物与工作树。

pub(crate) mod artifact;
pub mod agent;
pub mod control;
pub mod graph;
pub mod local_time;
pub(crate) mod planner;
pub mod session_executor;
pub(crate) mod session_target;
pub mod v2_engine;
pub mod v2_graph;
pub mod v2_runtime;
pub mod worktree;

pub use agent::{
    AgentError, AgentExecutor, AgentOutcome, AgentRequest, ContextRef, UnavailableAgentExecutor,
};
pub use control::WorkflowControlBackend;
pub use graph::{definition_error, definition_hash, DefinitionError, DefinitionIssue};
pub use session_executor::SessionAgentExecutor;
pub use v2_engine::{V2ExecutionOutcome, V2RunOutcome, WorkflowV2Engine};
pub use v2_runtime::WorkflowV2Runtime;
