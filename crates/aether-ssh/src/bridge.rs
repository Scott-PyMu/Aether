//! SSH stdio 桥（ADR-045 D-045-6）：本地 `aetherd ssh-exec` 用。
//!
//! 从本地 stdin 读字节写入远端进程，远端 stdout/stderr 回写本地；远端退出码作为
//! 桥进程退出码。配置文件由本地监督器生成（0600，读后删除），本模块只消费内存配置。

use std::collections::BTreeMap;
use std::io::Read;
use std::path::PathBuf;
use std::sync::Arc;

use serde::Deserialize;
use tokio::io::AsyncWriteExt;

use crate::client::{RemoteProcessEvent, SshSession};
use crate::config::{SshAuth, SshTarget};
use crate::error::SshError;
use crate::known_hosts::{FileKnownHosts, HostKeyPolicy};
use crate::os::{posix_command, shell_quote};

/// 桥配置（由本地 `aether-app` 写出，含一次性凭据；读后立即删除）。
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BridgeConfig {
    /// 主机名或 IP。
    pub host: String,
    /// 端口（缺省 22）。
    #[serde(default = "default_port")]
    pub port: u16,
    /// 登录用户名。
    pub username: String,
    /// 认证方式（密码/私钥/agent）。
    pub auth: BridgeAuth,
    /// 本地 known_hosts 路径。
    pub known_hosts: String,
    /// 主机密钥策略：`tofu` / `strict`。
    #[serde(default = "default_policy")]
    pub host_key_policy: String,
    /// 远端工作目录（POSIX 绝对路径）。
    pub cwd: String,
    /// 远端可执行文件（可为 `$HOME/...`，经 `sh -lc` 展开）。
    pub program: String,
    /// 远端参数。
    #[serde(default)]
    pub args: Vec<String>,
    /// 远端环境变量（白名单由调用方决定）。
    #[serde(default)]
    pub env: BTreeMap<String, String>,
}

/// 桥认证（与 [`SshAuth`] 同形；只存在于一次性配置）。
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum BridgeAuth {
    /// 密码。
    Password {
        /// 密码。
        password: String,
    },
    /// 私钥文件。
    PrivateKey {
        /// 私钥路径。
        key_path: String,
        /// 私钥口令（可空）。
        #[serde(default)]
        passphrase: Option<String>,
    },
    /// 系统 ssh-agent。
    Agent,
}

/// 从配置运行桥（读 stdin/stdout；返回远端退出码）。
pub async fn run_stdio_bridge_from_config(config: BridgeConfig) -> Result<u8, SshError> {
    let policy = match config.host_key_policy.as_str() {
        "strict" => HostKeyPolicy::Strict,
        _ => HostKeyPolicy::Tofu,
    };
    let target = SshTarget::new(
        config.host,
        config.port,
        config.username,
        match config.auth {
            BridgeAuth::Password { password } => SshAuth::Password(password),
            BridgeAuth::PrivateKey {
                key_path,
                passphrase,
            } => SshAuth::PrivateKey {
                path: PathBuf::from(key_path),
                passphrase,
            },
            BridgeAuth::Agent => SshAuth::Agent,
        },
    );
    run_stdio_bridge(
        target,
        config.known_hosts,
        policy,
        &config.cwd,
        &config.program,
        &config.args,
        &config.env,
    )
    .await
}

/// 运行 stdio 桥。
pub async fn run_stdio_bridge(
    target: SshTarget,
    known_hosts: impl Into<PathBuf>,
    policy: HostKeyPolicy,
    cwd: &str,
    program: &str,
    args: &[String],
    env: &BTreeMap<String, String>,
) -> Result<u8, SshError> {
    let known_hosts = Arc::new(FileKnownHosts::open(known_hosts, policy)?);
    let session = SshSession::connect(target, known_hosts).await?;
    session.require_supported_platform().await?;

    let mut forwarded = BTreeMap::new();
    for (key, value) in std::env::vars() {
        if forwardable_env(&key) {
            forwarded.insert(key, value);
        }
    }
    for (key, value) in env {
        forwarded.insert(key.clone(), value.clone());
    }
    let script = bridge_script(cwd, program, args, &forwarded)?;
    let command = posix_command(&script);
    let mut process = session.open_process(&command).await?;

    let (sender, mut receiver) = tokio::sync::mpsc::channel::<Option<Vec<u8>>>(8);
    std::thread::spawn(move || {
        let mut stdin = std::io::stdin();
        let mut buffer = vec![0u8; 16 * 1024];
        loop {
            match stdin.read(&mut buffer) {
                Ok(0) => {
                    let _ = sender.blocking_send(None);
                    break;
                }
                Ok(read) => {
                    if sender.blocking_send(Some(buffer[..read].to_vec())).is_err() {
                        break;
                    }
                }
                Err(_) => {
                    let _ = sender.blocking_send(None);
                    break;
                }
            }
        }
    });

    let mut stdout = tokio::io::stdout();
    let mut stderr = tokio::io::stderr();
    let mut stdin_open = true;
    let mut exit_code = None;
    loop {
        tokio::select! {
            chunk = receiver.recv(), if stdin_open => {
                match chunk {
                    Some(Some(data)) => process.write(&data).await?,
                    Some(None) | None => {
                        process.close_stdin().await?;
                        stdin_open = false;
                    }
                }
            }
            event = process.next() => {
                match event? {
                    None => break,
                    Some(RemoteProcessEvent::Stdout(data)) => {
                        stdout.write_all(&data).await?;
                        stdout.flush().await?;
                    }
                    Some(RemoteProcessEvent::Stderr(data)) => {
                        stderr.write_all(&data).await?;
                        stderr.flush().await?;
                    }
                    Some(RemoteProcessEvent::ExitStatus(code)) => exit_code = Some(code),
                }
            }
        }
    }
    let _ = session.close().await;
    Ok(exit_code.unwrap_or(1).min(255) as u8)
}

/// 生成远端命令体（`export` + `cd` + `exec`）；由 [`run_stdio_bridge`] 统一经
/// `sh -lc` 包装后交给 SSH exec。
pub fn bridge_script(
    cwd: &str,
    program: &str,
    args: &[String],
    env: &BTreeMap<String, String>,
) -> Result<String, SshError> {
    crate::client::validate_remote_path(cwd)?;
    let mut script = String::new();
    // 远端适配器 CLI 常见安装位置（npm 全局 / 用户 Node / 标准 PATH）；
    // 放在调用方 PATH 之前，保证 `claude`/`codex`/`dsh` 与新版 Node 可被发现。
    script.push_str(
        "export PATH=\"$HOME/.local/node22/bin:$HOME/.local/node20/bin:$HOME/.npm-global/bin:$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:$PATH\";\n",
    );
    for (key, value) in env {
        if !valid_env_key(key) {
            return Err(SshError::InvalidConfig(format!(
                "远端环境变量名非法：{key}"
            )));
        }
        script.push_str("export ");
        script.push_str(key);
        script.push('=');
        script.push_str(&shell_quote(value));
        script.push_str(";\n");
    }
    script.push_str("cd ");
    script.push_str(&shell_quote(cwd));
    script.push_str(" && exec ");
    script.push_str(&render_program(program));
    for arg in args {
        script.push(' ');
        script.push_str(&shell_quote(arg));
    }
    script.push('\n');
    Ok(script)
}

/// 远端程序路径：允许以 `$HOME/` 开头（保留变量展开），其余整体单引号转义。
fn render_program(program: &str) -> String {
    if program == "$HOME" {
        return "\"$HOME\"".to_owned();
    }
    if let Some(rest) = program.strip_prefix("$HOME/") {
        return format!("\"$HOME\"/{}", shell_quote(rest));
    }
    shell_quote(program)
}

fn valid_env_key(key: &str) -> bool {
    !key.is_empty()
        && !key.starts_with(|ch: char| ch.is_ascii_digit())
        && key
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '_')
}

/// 允许转发到远端的本地环境变量（模型密钥/适配器配置；排除本机路径与口令）。
fn forwardable_env(key: &str) -> bool {
    const DENY_PREFIXES: &[&str] = &[
        "AETHER_DATA_DIR",
        "AETHER_CREDENTIAL_BROKER",
        "AETHER_ARTIFACTS_DIR",
        "AETHER_ARTIFACT_STAGING_DIR",
        "AETHER_RUNTIME_BUNDLE_DIR",
        "AETHER_RUNTIME_REGISTRY_DIR",
        "AETHER_SECRETS_PASSPHRASE",
        "AETHERD_",
    ];
    if DENY_PREFIXES.iter().any(|prefix| key.starts_with(prefix)) {
        return false;
    }
    key.starts_with("AETHER_")
        || key.ends_with("_API_KEY")
        || [
            "ANTHROPIC_",
            "OPENAI_",
            "DEEPSEEK_",
            "GOOGLE_",
            "GEMINI_",
            "OPENCODE_",
            "MOONSHOT_",
            "QWEN_",
            "GLM_",
            "DASHSCOPE_",
        ]
        .iter()
        .any(|prefix| key.starts_with(prefix))
}

fn default_port() -> u16 {
    22
}

fn default_policy() -> String {
    "tofu".to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bridge_script_quotes_cwd_program_args_and_env() {
        let mut env = BTreeMap::new();
        env.insert("ANTHROPIC_API_KEY".to_owned(), "a'b".to_owned());
        let script = bridge_script(
            "/srv/app",
            "/home/u/.aether/ssh-runtime/0.1.1/aether-adapter-host",
            &["--adapter".to_owned(), "claude-code".to_owned()],
            &env,
        )
        .expect("应生成脚本");
        assert!(script.starts_with("export PATH=\"$HOME/.local/node22/bin"));
        assert!(script.contains("export ANTHROPIC_API_KEY='a'\\''b';"));
        assert!(script.contains("cd '/srv/app' && exec "));
        assert!(script.contains("'claude-code'"));
    }

    #[test]
    fn bridge_script_rejects_bad_env_key_and_relative_cwd() {
        let mut env = BTreeMap::new();
        env.insert("BAD-KEY".to_owned(), "v".to_owned());
        assert!(bridge_script("/srv", "x", &[], &env).is_err());
        assert!(bridge_script("relative", "x", &[], &BTreeMap::new()).is_err());
    }

    #[test]
    fn forwards_only_allowlisted_env() {
        assert!(forwardable_env("ANTHROPIC_API_KEY"));
        assert!(forwardable_env("AETHER_ADAPTER_DEBUG"));
        assert!(forwardable_env("OPENCODE_GO_API_KEY"));
        assert!(!forwardable_env("PATH"));
        assert!(!forwardable_env("AETHER_DATA_DIR"));
        assert!(!forwardable_env("AETHER_SECRETS_PASSPHRASE"));
        assert!(!forwardable_env("AETHER_ARTIFACTS_DIR"));
    }

    #[test]
    fn bridge_script_expands_home_program() {
        let script = bridge_script(
            "/srv/app",
            "$HOME/.aether/ssh-runtime/0.1.1/aether-adapter-host",
            &["--adapter".to_owned(), "claude-code".to_owned()],
            &BTreeMap::new(),
        )
        .expect("应生成脚本");
        assert!(script.contains("exec \"$HOME\"/'.aether/ssh-runtime/0.1.1/aether-adapter-host'"));
        assert!(!script.contains("exec '$HOME"));
        assert!(script.contains("--adapter"));
    }

    #[test]
    fn parses_bridge_config() {
        let config: BridgeConfig = serde_json::from_str(
            r#"{
                "host": "example.com",
                "username": "deploy",
                "auth": { "kind": "agent" },
                "known_hosts": "C:/data/ssh/known_hosts",
                "cwd": "/srv/app",
                "program": "$HOME/.aether/ssh-runtime/0.1.1/aether-adapter-host",
                "args": ["--adapter", "claude-code"],
                "env": { "ANTHROPIC_API_KEY": "sk" }
            }"#,
        )
        .expect("应解析");
        assert_eq!(config.port, 22);
        assert_eq!(config.host_key_policy, "tofu");
        assert_eq!(config.args.len(), 2);
    }
}
