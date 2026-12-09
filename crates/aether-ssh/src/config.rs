//! 连接目标与认证方式。
//!
//! 安全约束（AGENTS §2.9）：密码/私钥口令只存在于内存，`Debug` 恒为
//! `[REDACTED]`，避免经日志/诊断泄露。

use std::fmt;
use std::path::PathBuf;

use crate::error::SshError;

/// SSH 认证方式（MVP：密码 / 私钥文件 / ssh-agent）。
#[derive(Clone, PartialEq, Eq)]
pub enum SshAuth {
    /// 密码认证。
    Password(String),
    /// 私钥文件认证（可带口令）。
    PrivateKey {
        /// 私钥路径（OpenSSH / PEM）。
        path: PathBuf,
        /// 私钥口令；`None` 表示未加密私钥。
        passphrase: Option<String>,
    },
    /// 系统 ssh-agent 认证。
    Agent,
}

impl SshAuth {
    /// 认证方式名称（用于诊断，不含敏感值）。
    pub fn kind(&self) -> &'static str {
        match self {
            Self::Password(_) => "password",
            Self::PrivateKey { .. } => "private_key",
            Self::Agent => "agent",
        }
    }
}

impl fmt::Debug for SshAuth {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Password(_) => formatter.write_str("Password([REDACTED])"),
            Self::PrivateKey { path, passphrase } => formatter
                .debug_struct("PrivateKey")
                .field("path", path)
                .field(
                    "passphrase",
                    &if passphrase.is_some() {
                        "[REDACTED]"
                    } else {
                        "none"
                    },
                )
                .finish(),
            Self::Agent => formatter.write_str("Agent"),
        }
    }
}

/// 一台 SSH 目标服务器。
#[derive(Clone, PartialEq, Eq)]
pub struct SshTarget {
    /// 主机名或 IP（IPv6 直接写 `::1`，不要带方括号）。
    pub host: String,
    /// 端口（默认 22，由调用方显式给出）。
    pub port: u16,
    /// 登录用户名。
    pub username: String,
    /// 认证方式。
    pub auth: SshAuth,
}

impl SshTarget {
    /// 构造目标（参数合法性由 [`SshTarget::validate`] 检查）。
    pub fn new(
        host: impl Into<String>,
        port: u16,
        username: impl Into<String>,
        auth: SshAuth,
    ) -> Self {
        Self {
            host: host.into(),
            port,
            username: username.into(),
            auth,
        }
    }

    /// 校验目标参数；失败时不发起网络连接。
    pub fn validate(&self) -> Result<(), SshError> {
        validate_token("host", &self.host)?;
        if self.port == 0 {
            return Err(SshError::InvalidConfig("端口必须为 1..=65535".to_owned()));
        }
        validate_token("username", &self.username)?;
        match &self.auth {
            SshAuth::Password(password) => {
                if password.is_empty() {
                    return Err(SshError::InvalidConfig("密码不能为空".to_owned()));
                }
            }
            SshAuth::PrivateKey { path, .. } => {
                if path.as_os_str().is_empty() {
                    return Err(SshError::InvalidConfig("私钥路径不能为空".to_owned()));
                }
            }
            SshAuth::Agent => {}
        }
        Ok(())
    }

    /// 诊断用端点（`user@host:port`；不含认证信息）。
    pub fn endpoint(&self) -> String {
        format!("{}@{}:{}", self.username, self.host, self.port)
    }
}

impl fmt::Debug for SshTarget {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("SshTarget")
            .field("host", &self.host)
            .field("port", &self.port)
            .field("username", &self.username)
            .field("auth", &self.auth)
            .finish()
    }
}

fn validate_token(field: &str, value: &str) -> Result<(), SshError> {
    if value.trim().is_empty() {
        return Err(SshError::InvalidConfig(format!("{field} 不能为空")));
    }
    if value
        .chars()
        .any(|ch| ch.is_whitespace() || ch.is_control())
    {
        return Err(SshError::InvalidConfig(format!(
            "{field} 不能包含空白或控制字符"
        )));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validate_rejects_empty_and_control_values() {
        let target = SshTarget::new("", 22, "user", SshAuth::Agent);
        assert!(target.validate().is_err());

        let target = SshTarget::new("host", 0, "user", SshAuth::Agent);
        assert!(target.validate().is_err());

        let target = SshTarget::new("host", 22, "", SshAuth::Agent);
        assert!(target.validate().is_err());

        let target = SshTarget::new("ho st", 22, "user", SshAuth::Agent);
        assert!(target.validate().is_err());

        let target = SshTarget::new("host", 22, "user", SshAuth::Password(String::new()));
        assert!(target.validate().is_err());

        let target = SshTarget::new(
            "host",
            22,
            "user",
            SshAuth::PrivateKey {
                path: PathBuf::new(),
                passphrase: None,
            },
        );
        assert!(target.validate().is_err());
    }

    #[test]
    fn validate_accepts_ipv6_and_common_values() {
        let target = SshTarget::new("::1", 2222, "deploy", SshAuth::Agent);
        assert!(target.validate().is_ok());
        assert_eq!(target.endpoint(), "deploy@::1:2222");
    }

    #[test]
    fn debug_redacts_credentials() {
        let target = SshTarget::new(
            "host",
            22,
            "user",
            SshAuth::PrivateKey {
                path: PathBuf::from("C:/keys/id_ed25519"),
                passphrase: Some("s3cret".to_owned()),
            },
        );
        let debug = format!("{target:?}");
        assert!(!debug.contains("s3cret"));
        assert!(debug.contains("[REDACTED]"));

        let password = SshTarget::new("host", 22, "user", SshAuth::Password("hunter2".to_owned()));
        let debug = format!("{password:?}");
        assert!(!debug.contains("hunter2"));
        assert_eq!(password.auth.kind(), "password");
    }
}
