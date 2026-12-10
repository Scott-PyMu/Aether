//! 目标系统探测与按 OS 生成命令。
//!
//! 探测优先使用 POSIX `uname`；失败后回退 Windows `ver`。MVP 仅允许在 Linux/macOS
//! 上执行任务；探测到 Windows 时给出明确的不支持错误，绝不静默回退本地执行。

use crate::error::SshError;

/// 远端操作系统。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RemoteOs {
    /// Linux。
    Linux,
    /// macOS。
    MacOs,
    /// Windows（可探测，但 MVP 不支持执行）。
    Windows,
    /// 其它或无法识别。
    Unknown,
}

/// 远端 CPU 架构。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RemoteArch {
    /// x86_64 / amd64。
    X86_64,
    /// arm64 / aarch64。
    Aarch64,
    /// armv7 / armhf。
    Armv7,
    /// 其它。
    Other,
}

/// 远端平台快照（原始探测值保留用于诊断）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RemotePlatform {
    /// 归一化 OS。
    pub os: RemoteOs,
    /// 归一化架构。
    pub arch: RemoteArch,
    /// `uname -s` 等原始输出（诊断用）。
    pub raw_os: String,
    /// `uname -m` 等原始输出（诊断用）。
    pub raw_arch: String,
}

impl RemotePlatform {
    /// 生成在该平台上执行脚本的命令串。
    pub fn command(&self, script: &str) -> Result<String, SshError> {
        match self.shell()? {
            Shell::Posix => Ok(posix_command(script)),
        }
    }

    /// 本平台可用的 shell（MVP 只有 POSIX）。
    pub fn shell(&self) -> Result<Shell, SshError> {
        match self.os {
            RemoteOs::Linux | RemoteOs::MacOs => Ok(Shell::Posix),
            RemoteOs::Windows => Err(SshError::UnsupportedPlatform(
                "Windows 远端（MVP 暂不支持）".to_owned(),
            )),
            RemoteOs::Unknown => Err(SshError::UnsupportedPlatform(format!(
                "无法识别的系统：{}",
                self.raw_os
            ))),
        }
    }

    /// 断言平台在 MVP 支持范围内（Linux/macOS）。
    pub fn require_supported(&self) -> Result<(), SshError> {
        self.shell().map(|_| ())
    }
}

/// 可用的远端 shell 类型。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Shell {
    /// POSIX `sh -lc`。
    Posix,
}

/// POSIX 探测脚本：输出两行（系统、架构）。
pub const PROBE_POSIX: &str = "uname -s; uname -m";

/// Windows 探测脚本（仅用于识别并明确拒绝）。
pub const PROBE_WINDOWS: &str = "ver";

/// 解析 POSIX 探测输出（`uname -s` + `uname -m`）。
pub fn parse_uname(output: &str) -> Option<RemotePlatform> {
    let mut lines = output
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty());
    let raw_os = lines.next()?;
    let raw_arch = lines.next().unwrap_or_default();
    Some(RemotePlatform {
        os: classify_os(raw_os),
        arch: classify_arch(raw_arch),
        raw_os: raw_os.to_owned(),
        raw_arch: raw_arch.to_owned(),
    })
}

/// 解析 Windows `ver` 输出；含 `Windows` 才视为 Windows。
pub fn parse_windows_ver(output: &str) -> Option<RemotePlatform> {
    if output.to_ascii_lowercase().contains("windows") {
        Some(RemotePlatform {
            os: RemoteOs::Windows,
            arch: RemoteArch::Other,
            raw_os: output.trim().to_owned(),
            raw_arch: String::new(),
        })
    } else {
        None
    }
}

/// 生成 POSIX 命令（固定走 `sh -lc`，避免依赖用户默认 shell）。
pub fn posix_command(script: &str) -> String {
    format!("sh -lc {}", shell_quote(script))
}

/// POSIX 单引号转义：`'` → `'\''`，保证脚本作为一个字面量参数传入。
pub fn shell_quote(value: &str) -> String {
    let mut quoted = String::with_capacity(value.len() + 2);
    quoted.push('\'');
    for character in value.chars() {
        if character == '\'' {
            quoted.push_str("'\\''");
        } else {
            quoted.push(character);
        }
    }
    quoted.push('\'');
    quoted
}

fn classify_os(raw: &str) -> RemoteOs {
    if raw.eq_ignore_ascii_case("linux") {
        RemoteOs::Linux
    } else if raw.eq_ignore_ascii_case("darwin") {
        RemoteOs::MacOs
    } else if raw.to_ascii_lowercase().contains("windows")
        || raw.starts_with("MINGW")
        || raw.starts_with("MSYS")
        || raw.starts_with("CYGWIN")
    {
        RemoteOs::Windows
    } else {
        RemoteOs::Unknown
    }
}

fn classify_arch(raw: &str) -> RemoteArch {
    match raw.to_ascii_lowercase().as_str() {
        "x86_64" | "amd64" => RemoteArch::X86_64,
        "arm64" | "aarch64" => RemoteArch::Aarch64,
        "armv7" | "armv7l" | "armhf" => RemoteArch::Armv7,
        _ => RemoteArch::Other,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_linux_x86_64() {
        let platform = parse_uname("Linux\nx86_64\n").expect("应识别");
        assert_eq!(platform.os, RemoteOs::Linux);
        assert_eq!(platform.arch, RemoteArch::X86_64);
        assert!(platform.require_supported().is_ok());
    }

    #[test]
    fn parses_macos_aarch64_with_extra_blank_lines() {
        let platform = parse_uname("\nDarwin\n\narm64\n").expect("应识别");
        assert_eq!(platform.os, RemoteOs::MacOs);
        assert_eq!(platform.arch, RemoteArch::Aarch64);
    }

    #[test]
    fn recognizes_git_bash_as_windows() {
        let platform = parse_uname("MINGW64_NT-10.0\nx86_64\n").expect("应识别");
        assert_eq!(platform.os, RemoteOs::Windows);
        assert!(matches!(
            platform.require_supported(),
            Err(SshError::UnsupportedPlatform(_))
        ));
    }

    #[test]
    fn parses_windows_ver_and_rejects_execution() {
        let platform = parse_windows_ver("Microsoft Windows [Version 10.0.19045.3803]")
            .expect("应识别 Windows");
        assert_eq!(platform.os, RemoteOs::Windows);
        assert!(matches!(
            platform.command("echo hi"),
            Err(SshError::UnsupportedPlatform(_))
        ));
    }

    #[test]
    fn unknown_system_is_rejected() {
        let platform = parse_uname("FreeBSD\namd64\n").expect("应识别");
        assert_eq!(platform.os, RemoteOs::Unknown);
        assert!(platform.require_supported().is_err());
    }

    #[test]
    fn posix_command_quotes_injection_safely() {
        let platform = parse_uname("Linux\nx86_64\n").expect("应识别");
        let command = platform
            .command("printf '%s' \"a'; rm -rf /; echo '\"")
            .expect("应生成");
        assert!(command.starts_with("sh -lc '"));
        assert!(command.contains("'\\''"));
        assert!(!command.contains("\n"));
        // 整段脚本被单引号包裹，内部单引号被转义，不会被外层 shell 解释。
        assert_eq!(shell_quote("a'b"), "'a'\\''b'");
    }

    #[test]
    fn uname_without_arch_still_parses() {
        let platform = parse_uname("Linux").expect("应识别");
        assert_eq!(platform.arch, RemoteArch::Other);
    }
}
