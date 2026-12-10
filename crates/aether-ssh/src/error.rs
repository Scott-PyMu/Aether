//! SSH 传输错误（稳定文案；错误码/命令面由 app 层映射）。

use std::time::Duration;

use thiserror::Error;

/// SSH 连接、认证、通道与探测错误。
#[derive(Debug, Error)]
pub enum SshError {
    /// 目标参数不合法（空主机、端口 0、空用户名等）。
    #[error("SSH 配置无效：{0}")]
    InvalidConfig(String),

    /// 无法建立 TCP/SSH 连接。
    #[error("无法连接 SSH 服务器：{0}")]
    Connect(String),

    /// 主机密钥校验失败（未知主机或存储不可用）。
    #[error("SSH 主机密钥校验失败：{0}")]
    HostKey(String),

    /// 主机密钥与已登记值不一致（拒绝连接，防中间人）。
    #[error("SSH 主机密钥不匹配（{host}:{port}），已拒绝连接")]
    HostKeyMismatch { host: String, port: u16 },

    /// 认证未成功（密码/密钥被拒绝）。
    #[error("SSH 认证失败")]
    AuthFailed,

    /// ssh-agent 不可用或没有可用身份。
    #[error("SSH agent 不可用：{0}")]
    AgentUnavailable(String),

    /// 远端通道错误（打开通道/执行命令失败）。
    #[error("SSH 通道错误：{0}")]
    Channel(String),

    /// 远端命令在限定时间内未结束。
    #[error("远程命令超时（{} 秒）", .0.as_secs())]
    Timeout(Duration),

    /// 远端输出超过调用方上限（防内存放大）。
    #[error("远程输出超过上限（{limit} 字节）")]
    OutputTooLarge { limit: usize },

    /// 平台已探测但不属于本次支持范围（MVP：仅 Linux/macOS）。
    #[error("不支持的目标平台：{0}")]
    UnsupportedPlatform(String),

    /// 主机密钥存储读写失败。
    #[error("主机密钥存储错误：{0}")]
    HostKeyStore(String),

    /// 远程工作区根不存在或不是目录。
    #[error("远程工作区不可用：{0}")]
    WorkspaceNotFound(String),

    /// 远程运行时安装失败。
    #[error("远程运行时安装失败：{0}")]
    RuntimeInstall(String),

    /// 远程运行时版本与预期不一致。
    #[error("远程运行时版本不匹配（期望 {expected}，实际 {actual}）")]
    RuntimeVersionMismatch { expected: String, actual: String },

    /// 本地 I/O 错误。
    #[error("I/O 错误：{0}")]
    Io(#[from] std::io::Error),
}
