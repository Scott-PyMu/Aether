//! Aether 远程 SSH 传输叶子 crate。
//!
//! 职责边界（AGENTS §2.1）：只提供
//! - 连接与认证（密码 / 私钥文件 / ssh-agent）；
//! - 主机密钥校验（TOFU / strict，文件登记）；
//! - 目标系统探测（POSIX `uname`，回退 Windows `ver`）；
//! - 按探测结果生成并执行命令、列目录、读取文件。
//!
//! 不包含工作区根、权限基准、任务编排与 UI；这些由 `aether-app` 组合。
//! MVP 执行面仅支持 Linux/macOS 远端（对齐 opencode Desktop）；探测到 Windows
//! 会返回明确的不支持错误，不会静默回退本地。

#![cfg_attr(test, allow(clippy::unwrap_used, clippy::expect_used, clippy::panic))]

mod bridge;
mod client;
mod config;
mod error;
mod known_hosts;
mod os;
mod runtime;
mod workspace;

pub use bridge::{
    bridge_script, run_stdio_bridge, run_stdio_bridge_from_config, BridgeAuth, BridgeConfig,
};
pub use client::{
    validate_remote_path, RemoteCommandOutput, RemoteDirEntry, RemoteProcess, RemoteProcessEvent,
    SshSession, DEFAULT_MAX_OUTPUT, DEFAULT_TIMEOUT,
};
pub use config::{SshAuth, SshTarget};
pub use error::SshError;
pub use known_hosts::{FileKnownHosts, HostKeyDecision, HostKeyPolicy, HostKeyStore};
pub use os::{
    parse_uname, parse_windows_ver, posix_command, shell_quote, RemoteArch, RemoteOs,
    RemotePlatform, Shell, PROBE_POSIX, PROBE_WINDOWS,
};
pub use runtime::{
    parse_runtime_version, validate_runtime_version, RemoteRuntime, RuntimeArtifact,
};
pub use workspace::{resolve_relative, SshWorkspace};
