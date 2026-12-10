//! 把远端目录作为工作区的门面。
//!
//! 所有相对路径都限制在 `root` 之下（拒绝绝对路径与 `..`），命令在 `root`
//! 内执行；文件读写使用远端 POSIX 工具完成。

use crate::client::validate_remote_path;
use crate::client::{RemoteCommandOutput, RemoteDirEntry, SshSession, DEFAULT_MAX_OUTPUT};
use crate::config::SshTarget;
use crate::error::SshError;
use crate::known_hosts::HostKeyStore;
use crate::os::RemotePlatform;
use std::sync::Arc;

/// 已打开的远端工作区。
pub struct SshWorkspace {
    session: SshSession,
    root: String,
}

impl SshWorkspace {
    /// 连接服务器、探测平台并确认 `root` 是存在的目录。
    pub async fn open(
        target: SshTarget,
        known_hosts: Arc<dyn HostKeyStore>,
        root: impl Into<String>,
    ) -> Result<Self, SshError> {
        let root = root.into();
        validate_remote_path(&root)?;
        let session = SshSession::connect(target, known_hosts).await?;
        session.require_supported_platform().await?;
        if !session.remote_directory_exists(&root).await? {
            return Err(SshError::WorkspaceNotFound(root));
        }
        Ok(Self { session, root })
    }

    /// 工作区根（远端绝对路径）。
    pub fn root(&self) -> &str {
        &self.root
    }

    /// 已探测的平台。
    pub fn platform(&self) -> Option<RemotePlatform> {
        self.session.platform()
    }

    /// 底层会话（高级用法：安装运行时、原生命令等）。
    pub fn session(&self) -> &SshSession {
        &self.session
    }

    /// 列出工作区内的目录（`relative` 为空表示根）。
    pub async fn list(&self, relative: &str) -> Result<Vec<RemoteDirEntry>, SshError> {
        let path = self.resolve(relative)?;
        self.session.list_dir(&path).await
    }

    /// 读取工作区内的文件。
    pub async fn read(&self, relative: &str, max_bytes: usize) -> Result<Vec<u8>, SshError> {
        let path = self.resolve(relative)?;
        self.session.read_file(&path, max_bytes).await
    }

    /// 在工作区根目录执行脚本（Windows 远端会被拒绝）。
    pub async fn run(&self, script: &str) -> Result<RemoteCommandOutput, SshError> {
        self.session.exec_in_dir(&self.root, script).await
    }

    /// 读取上限（默认）。
    pub fn default_max_bytes(&self) -> usize {
        DEFAULT_MAX_OUTPUT
    }

    /// 主动关闭会话。
    pub async fn close(self) -> Result<(), SshError> {
        self.session.close().await
    }

    fn resolve(&self, relative: &str) -> Result<String, SshError> {
        resolve_relative(&self.root, relative)
    }
}

/// 把工作区相对路径解析为远端绝对路径，并做越界校验。
pub fn resolve_relative(root: &str, relative: &str) -> Result<String, SshError> {
    if relative.starts_with('/') {
        return Err(SshError::InvalidConfig(
            "工作区相对路径不能以 / 开头".to_owned(),
        ));
    }
    let relative = relative.trim();
    if relative.is_empty() {
        return Ok(root.to_owned());
    }
    if relative.split('/').any(|component| component == "..") {
        return Err(SshError::InvalidConfig(
            "工作区路径不能包含 .. 组件".to_owned(),
        ));
    }
    let root = root.trim_end_matches('/');
    let joined = if root.is_empty() {
        format!("/{relative}")
    } else {
        format!("{root}/{relative}")
    };
    validate_remote_path(&joined)?;
    Ok(joined)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_relative_paths_below_root() {
        assert_eq!(
            resolve_relative("/srv/app", "src/main.rs").expect("应解析"),
            "/srv/app/src/main.rs"
        );
        assert_eq!(
            resolve_relative("/srv/app/", "README.md").expect("应解析"),
            "/srv/app/README.md"
        );
        assert_eq!(
            resolve_relative("/srv/app", "").expect("应解析"),
            "/srv/app"
        );
    }

    #[test]
    fn rejects_traversal_and_absolute_paths() {
        assert!(resolve_relative("/srv/app", "../etc/passwd").is_err());
        assert!(resolve_relative("/srv/app", "src/../../etc").is_err());
        assert!(resolve_relative("/srv/app", "/etc/passwd").is_err());
        assert!(resolve_relative("/srv/app", "a\nb").is_err());
    }

    #[test]
    fn root_slash_still_joins() {
        assert_eq!(resolve_relative("/", "tmp/x").expect("应解析"), "/tmp/x");
    }
}
