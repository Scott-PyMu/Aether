//! ADR-048 扩展中心（Skill / MCP / Plugin）。

pub mod mcp;
pub mod packages;
pub mod remote;
pub mod secrets;
pub mod service;
pub mod snapshot;
pub mod views;

pub use service::{
    build_session_plan, ExtensionsService, SessionMcpPlan, EXTENSION_COMMAND_TIMEOUT,
};
