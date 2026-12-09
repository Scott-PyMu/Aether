//! 远端运行时安装与版本协商（Model A：在服务器上运行 aetherd）。
//!
//! 只负责把调用方提供的、与目标平台匹配的 `aetherd` 产物上传到
//! `~/.aether/ssh-runtime/<version>/aetherd`，设置可执行位，并用 `--version`
//! 校验版本。运行时如何分发/选择产物由 app 层决定。

use std::time::Duration;

use crate::client::{RemoteProcess, SshSession};
use crate::error::SshError;
use crate::os::{shell_quote, RemoteArch, RemoteOs, RemotePlatform};

/// 待安装的远端运行时产物。
pub struct RuntimeArtifact<'a> {
    /// 期望版本（例如 `0.1.1`）。
    pub version: &'a str,
    /// 产物目标 OS；必须与探测结果一致。
    pub os: RemoteOs,
    /// 产物目标架构；必须与探测结果一致。
    pub arch: RemoteArch,
    /// 二进制内容。
    pub bytes: &'a [u8],
}

/// 已安装的远端运行时。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RemoteRuntime {
    /// 远端绝对路径。
    pub path: String,
    /// `--version` 回报的版本。
    pub version: String,
    /// 安装目标平台。
    pub platform: RemotePlatform,
}

impl RemoteRuntime {
    /// 以 stdio 传输启动运行时的命令（JSON-RPC over JSONL）。
    pub fn stdio_command(&self) -> String {
        format!("{} --stdio", shell_quote(&self.path))
    }
}

impl SshSession {
    /// 安装（或覆盖）远端 aetherd，并校验版本。
    pub async fn install_runtime(
        &self,
        artifact: &RuntimeArtifact<'_>,
    ) -> Result<RemoteRuntime, SshError> {
        let platform = self.require_supported_platform().await?;
        if artifact.os != platform.os || artifact.arch != platform.arch {
            return Err(SshError::UnsupportedPlatform(format!(
                "产物平台（{} / {}）与目标（{} / {}）不一致",
                os_label(artifact.os),
                arch_label(artifact.arch),
                os_label(platform.os),
                arch_label(platform.arch)
            )));
        }
        validate_runtime_version(artifact.version)?;
        if artifact.bytes.is_empty() {
            return Err(SshError::RuntimeInstall("运行时二进制为空".to_owned()));
        }

        let home = self.home_dir().await?;
        let directory = format!(
            "{}/.aether/ssh-runtime/{}",
            home.trim_end_matches('/'),
            artifact.version
        );
        let path = format!("{directory}/aetherd");
        self.mkdir_all(&directory).await?;
        self.upload_file(&path, artifact.bytes).await?;
        self.chmod_executable(&path).await?;

        let command = format!("{} --version", shell_quote(&path));
        let output = self
            .exec_raw(&command, Duration::from_secs(15), 64 * 1024)
            .await?;
        if !output.success() {
            return Err(SshError::RuntimeInstall(format!(
                "--version 失败（退出码 {:?}）：{}",
                output.exit_code,
                output.stderr_text().trim()
            )));
        }
        let actual = parse_runtime_version(&output.stdout_text())
            .ok_or_else(|| SshError::RuntimeInstall("无法从 --version 输出解析版本".to_owned()))?;
        if actual != artifact.version {
            return Err(SshError::RuntimeVersionMismatch {
                expected: artifact.version.to_owned(),
                actual,
            });
        }

        Ok(RemoteRuntime {
            path,
            version: actual,
            platform,
        })
    }

    /// 以 stdio 传输打开已安装运行时（双向 JSONL 通道）。
    pub async fn open_stdio_process(
        &self,
        runtime: &RemoteRuntime,
    ) -> Result<RemoteProcess, SshError> {
        self.open_process(&runtime.stdio_command()).await
    }
}

/// 版本只允许安全字符，避免进入远端路径时注入。
pub fn validate_runtime_version(version: &str) -> Result<(), SshError> {
    if version.is_empty() || version.len() > 64 {
        return Err(SshError::RuntimeInstall(
            "版本号长度必须在 1..=64".to_owned(),
        ));
    }
    if version == "." || version == ".." {
        return Err(SshError::RuntimeInstall("版本号不能是 . 或 ..".to_owned()));
    }
    if !version
        .chars()
        .all(|character| character.is_ascii_alphanumeric() || matches!(character, '.' | '-' | '_'))
    {
        return Err(SshError::RuntimeInstall(
            "版本号只能包含字母、数字、. - _".to_owned(),
        ));
    }
    Ok(())
}

/// 从 `aetherd 0.1.1 (protocol ...; core ...)` 等输出中提取版本号。
pub fn parse_runtime_version(output: &str) -> Option<String> {
    output
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .flat_map(|line| line.split_whitespace())
        .map(|token| token.trim_matches(|ch: char| matches!(ch, '(' | ')' | ';' | ',')))
        .map(|token| token.strip_prefix('v').unwrap_or(token))
        .find(|token| looks_like_version(token))
        .map(str::to_owned)
}

fn looks_like_version(token: &str) -> bool {
    let mut parts = token.split('.');
    let Some(major) = parts.next() else {
        return false;
    };
    if major.is_empty() || !major.chars().all(|ch| ch.is_ascii_digit()) {
        return false;
    }
    let mut saw_minor = false;
    for part in parts {
        // 允许 `1.2` / `1.2.3` / `1.2.3-beta.1`。
        let numeric = part
            .split(|ch: char| !ch.is_ascii_digit())
            .next()
            .unwrap_or_default();
        if numeric.is_empty() {
            return false;
        }
        saw_minor = true;
    }
    saw_minor
}

fn os_label(os: RemoteOs) -> &'static str {
    match os {
        RemoteOs::Linux => "linux",
        RemoteOs::MacOs => "macos",
        RemoteOs::Windows => "windows",
        RemoteOs::Unknown => "unknown",
    }
}

fn arch_label(arch: RemoteArch) -> &'static str {
    match arch {
        RemoteArch::X86_64 => "x86_64",
        RemoteArch::Aarch64 => "aarch64",
        RemoteArch::Armv7 => "armv7",
        RemoteArch::Other => "other",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn runtime_version_validation_rejects_path_metacharacters() {
        assert!(validate_runtime_version("0.1.1").is_ok());
        assert!(validate_runtime_version("0.1.1-beta.2").is_ok());
        assert!(validate_runtime_version("../etc").is_err());
        assert!(validate_runtime_version("0.1/1").is_err());
        assert!(validate_runtime_version("").is_err());
        assert!(validate_runtime_version("..").is_err());
    }

    #[test]
    fn parses_aetherd_version_output() {
        assert_eq!(
            parse_runtime_version("aetherd 0.1.1 (protocol 2026-01-01; core 0.1.1)\n"),
            Some("0.1.1".to_owned())
        );
        assert_eq!(
            parse_runtime_version("aetherd v0.2.0\n"),
            Some("0.2.0".to_owned())
        );
        assert_eq!(
            parse_runtime_version("0.3.0-rc.1"),
            Some("0.3.0-rc.1".to_owned())
        );
        assert_eq!(parse_runtime_version("no version here"), None);
    }
}
