//! SSH 工作区命令执行体（ADR-045 v0.2）。
//!
//! 负责：连接/认证、主机密钥 TOFU、远端 OS/架构探测、root 校验、远端
//! `aether-adapter-host` 的默认安装/校验、凭据写 keychain。数据库落行由
//! [`crate::session_backend::SessionBackend`] 负责。

use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use aether_core::{WorkspaceSsh, WorkspaceSshAuthKind};
use aether_security::{KeychainRef, SecretStore, SecretValue};
use aether_ssh::{
    shell_quote, FileKnownHosts, RemoteArch, RemoteOs, RemotePlatform, SshAuth, SshError,
    SshSession, SshTarget,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::ipc::business::BusinessCode;
use crate::ipc::dto::{WorkspaceSshAuthRequest, WorkspaceSshConfig, WorkspaceSshProbeRequest};
use crate::ipc::error::{IpcError, IpcErrorCode};

/// SSH 探测/安装命令超时（远端上传可能较大；ADR-045 默认安装）。
pub const SSH_COMMAND_TIMEOUT: Duration = Duration::from_secs(600);

/// 远端运行时二进制名（Bun 单文件宿主）。
pub const REMOTE_ADAPTER_HOST: &str = "aether-adapter-host";

/// 探测/安装结果。
#[derive(Debug, Clone)]
pub struct SshPrepared {
    /// 远端平台。
    pub platform: RemotePlatform,
    /// root 是否存在。
    pub root_exists: bool,
    /// 远端 adapter-host 路径。
    pub runtime_path: String,
    /// 远端运行时版本。
    pub runtime_version: String,
    /// 主机密钥指纹。
    pub host_key_fingerprint: Option<String>,
    /// 本次是否首次登记主机密钥。
    pub newly_trusted: bool,
    /// keychain 引用（密码/私钥口令；agent 或无私钥口令为 `None`）。
    pub credential_ref: Option<String>,
}

impl SshPrepared {
    /// 命令响应 JSON（不包含任何明文凭据）。
    pub fn to_json(&self) -> Value {
        json!({
            "os": os_label(self.platform.os),
            "arch": arch_label(self.platform.arch),
            "supported": self.platform.require_supported().is_ok(),
            "root_exists": self.root_exists,
            "runtime_path": self.runtime_path,
            "runtime_version": self.runtime_version,
            "host_key_fingerprint": self.host_key_fingerprint,
            "newly_trusted": self.newly_trusted,
            "credential_ref": self.credential_ref,
        })
    }
}

/// SSH 命令执行体。
/// Persisted SSH server metadata (stored in settings JSON; secrets stay in keychain).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StoredSshServer {
    pub server_id: String,
    pub name: String,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub auth_kind: WorkspaceSshAuthKind,
    #[serde(default)]
    pub credential_ref: Option<String>,
    #[serde(default)]
    pub key_path: Option<String>,
    #[serde(default)]
    pub host_key_policy: String,
    #[serde(default)]
    pub host_key_fingerprint: Option<String>,
    #[serde(default)]
    pub remote_os: Option<String>,
    #[serde(default)]
    pub remote_arch: Option<String>,
    #[serde(default)]
    pub runtime_version: Option<String>,
    #[serde(default)]
    pub last_status: Option<String>,
    #[serde(default)]
    pub last_error: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

impl StoredSshServer {
    /// Public summary returned to UI; never includes credential references or secrets.
    pub fn summary_json(&self) -> Value {
        json!({
            "server_id": self.server_id,
            "name": self.name,
            "host": self.host,
            "port": self.port,
            "username": self.username,
            "auth_kind": self.auth_kind.as_str(),
            "host_key_policy": self.host_key_policy,
            "host_key_fingerprint": self.host_key_fingerprint,
            "remote_os": self.remote_os,
            "remote_arch": self.remote_arch,
            "runtime_version": self.runtime_version,
            "last_status": self.last_status,
            "last_error": self.last_error,
            "created_at": self.created_at,
            "updated_at": self.updated_at,
        })
    }
}

/// Result of a server login probe (not a workspace path check).
#[derive(Debug, Clone)]
pub struct SshServerLogin {
    pub os: String,
    pub arch: String,
    pub runtime_version: String,
    pub host_key_fingerprint: Option<String>,
    pub newly_trusted: bool,
    pub credential_ref: Option<String>,
}

#[derive(Clone)]
pub struct SshControl {
    secrets: Option<Arc<dyn SecretStore>>,
    data_dir: PathBuf,
    /// 本地运行时注册目录（`runtime-bundle/`；同平台远端可直接上传）。
    registry_dir: Option<PathBuf>,
    /// 跨平台远端产物矩阵根（`runtime-bundle/remote-runtimes/`）。
    remote_bundles_dir: Option<PathBuf>,
    handle: tokio::runtime::Handle,
    timeout: Duration,
}

impl SshControl {
    /// 构造（由 boot 注入数据目录、运行时目录与密钥存储）。
    pub fn new(
        secrets: Option<Arc<dyn SecretStore>>,
        data_dir: impl Into<PathBuf>,
        registry_dir: Option<PathBuf>,
        remote_bundles_dir: Option<PathBuf>,
        handle: tokio::runtime::Handle,
    ) -> Self {
        Self {
            secrets,
            data_dir: data_dir.into(),
            registry_dir,
            remote_bundles_dir,
            handle,
            timeout: SSH_COMMAND_TIMEOUT,
        }
    }

    /// 覆盖命令超时（测试/故障注入）。
    #[must_use]
    pub fn with_timeout(mut self, timeout: Duration) -> Self {
        self.timeout = timeout;
        self
    }

    /// `workspace_ssh_probe`：不落库、不写 keychain。
    pub fn probe(&self, request: &WorkspaceSshProbeRequest) -> Result<Value, IpcError> {
        let control = self.clone();
        let request = request.clone();
        let prepared =
            self.call(async move { control.prepare_inner(request, CredentialTarget::None).await })?;
        Ok(prepared.to_json())
    }

    pub fn prepare_for_workspace(
        &self,
        request: &WorkspaceSshProbeRequest,
        workspace_id: &str,
    ) -> Result<SshPrepared, IpcError> {
        let control = self.clone();
        let request = request.clone();
        let workspace_id = workspace_id.to_owned();
        self.call(async move {
            control
                .prepare_inner(
                    request,
                    CredentialTarget::Persist {
                        service: "ssh",
                        key: workspace_id,
                    },
                )
                .await
        })
    }

    /// Create a workspace under an existing server and reuse its keychain credential reference.
    pub fn prepare_for_server_workspace(
        &self,
        request: &WorkspaceSshProbeRequest,
        credential_ref: Option<String>,
    ) -> Result<SshPrepared, IpcError> {
        let control = self.clone();
        let request = request.clone();
        self.call(async move {
            control
                .prepare_inner(request, CredentialTarget::Reuse(credential_ref))
                .await
        })
    }

    /// List remote directories under a saved server (used by the remote workspace picker).
    pub fn list_server_dir(
        &self,
        server: &StoredSshServer,
        path: Option<&str>,
    ) -> Result<Value, IpcError> {
        let control = self.clone();
        let server = server.clone();
        let requested = path.map(normalize_remote_path);
        self.call(async move {
            control
                .list_server_dir_inner(&server, requested.as_deref())
                .await
        })
    }

    async fn list_server_dir_inner(
        &self,
        server: &StoredSshServer,
        requested: Option<&str>,
    ) -> Result<Value, IpcError> {
        let auth = self.server_auth_request(
            server.auth_kind,
            server.key_path.as_deref(),
            server.credential_ref.as_deref(),
        )?;
        let config = WorkspaceSshConfig {
            host: server.host.clone(),
            port: server.port,
            username: server.username.clone(),
            auth,
            host_key_policy: server.host_key_policy.clone(),
        };
        let target = build_target_from_config(&config)?;
        let known_hosts_path = self.data_dir.join("ssh").join("known_hosts");
        let known_hosts = Arc::new(
            FileKnownHosts::open(&known_hosts_path, config.host_key_policy())
                .map_err(map_ssh_error)?,
        );
        let session = SshSession::connect(target, known_hosts)
            .await
            .map_err(map_ssh_error)?;
        let result = async {
            let platform = session.probe_platform().await.map_err(map_ssh_error)?;
            if platform.require_supported().is_err() {
                return Err(IpcError::invalid_value(format!(
                    "Unsupported remote platform: {} / {} (Linux/macOS only)",
                    os_label(platform.os),
                    arch_label(platform.arch)
                )));
            }
            let home = session.home_dir().await.map_err(map_ssh_error)?;
            let current = requested.unwrap_or(&home).to_owned();
            let exists = session
                .remote_directory_exists(&current)
                .await
                .map_err(map_ssh_error)?;
            if !exists {
                return Err(
                    IpcError::invalid_value(format!("远端目录不存在：{current}"))
                        .with_business_code(BusinessCode::WorkspaceSshRootMissing),
                );
            }
            let entries = session.list_dir(&current).await.map_err(map_ssh_error)?;
            let directories: Vec<Value> = entries
                .into_iter()
                .filter(|entry| entry.is_dir)
                .map(|entry| {
                    json!({
                        "name": entry.name,
                        "path": join_remote_path(&current, &entry.name),
                        "is_dir": true,
                    })
                })
                .collect();
            Ok(json!({
                "path": current,
                "home": home,
                "parent": parent_remote_path(&current),
                "entries": directories,
            }))
        }
        .await;
        let _ = session.close().await;
        result
    }

    /// Server login: authenticate, probe platform, record host-key fingerprint, persist credential.
    pub fn login_server(
        &self,
        config: &WorkspaceSshConfig,
        persist_server_id: Option<&str>,
    ) -> Result<SshServerLogin, IpcError> {
        let control = self.clone();
        let config = config.clone();
        let persist = persist_server_id.map(str::to_owned);
        self.call(async move { control.login_inner(&config, persist.as_deref()).await })
    }

    async fn login_inner(
        &self,
        config: &WorkspaceSshConfig,
        persist_server_id: Option<&str>,
    ) -> Result<SshServerLogin, IpcError> {
        let auth_kind = config.auth.auth_kind()?;
        let target = build_target_from_config(config)?;
        let known_hosts_path = self.data_dir.join("ssh").join("known_hosts");
        let known_hosts = Arc::new(
            FileKnownHosts::open(&known_hosts_path, config.host_key_policy())
                .map_err(map_ssh_error)?,
        );
        let before = known_hosts.len();

        let session = SshSession::connect(target, known_hosts.clone())
            .await
            .map_err(map_ssh_error)?;
        let platform = session.probe_platform().await.map_err(map_ssh_error)?;
        if platform.require_supported().is_err() {
            let _ = session.close().await;
            return Err(IpcError::invalid_value(format!(
                "Unsupported remote platform: {} / {} (Linux/macOS only)",
                os_label(platform.os),
                arch_label(platform.arch)
            )));
        }
        let runtime_version = match self.ensure_runtime(&session, &platform).await {
            Ok((_, version)) => version,
            Err(error) => {
                let _ = session.close().await;
                return Err(map_ssh_error(error));
            }
        };
        let host_key_fingerprint = known_hosts.fingerprint(&config.host, config.port);
        let newly_trusted = known_hosts.len() > before;
        let credential_ref = match persist_server_id {
            Some(server_id) => match self.persist_credential_with_service(
                "ssh-server",
                server_id,
                auth_kind,
                &config.auth,
            ) {
                Ok(value) => value,
                Err(error) => {
                    let _ = session.close().await;
                    return Err(error);
                }
            },
            None => None,
        };
        let _ = session.close().await;
        Ok(SshServerLogin {
            os: os_label(platform.os).to_owned(),
            arch: arch_label(platform.arch).to_owned(),
            runtime_version,
            host_key_fingerprint,
            newly_trusted,
            credential_ref,
        })
    }

    /// Build an auth request from stored server metadata + keychain secret.
    pub fn server_auth_request(
        &self,
        auth_kind: WorkspaceSshAuthKind,
        key_path: Option<&str>,
        credential_ref: Option<&str>,
    ) -> Result<WorkspaceSshAuthRequest, IpcError> {
        let secret = match credential_ref {
            Some(uri) => {
                let store = self
                    .secrets
                    .as_ref()
                    .ok_or_else(|| IpcError::internal("SSH credential store unavailable"))?;
                let reference = KeychainRef::parse(uri).map_err(|error| {
                    IpcError::internal(format!("Invalid SSH credential ref: {error}"))
                })?;
                let value = store.get(&reference).map_err(|error| {
                    IpcError::internal(format!("Read SSH credential failed: {error}"))
                })?;
                Some(value.expose().to_owned())
            }
            None => None,
        };
        match auth_kind {
            WorkspaceSshAuthKind::Password => {
                let password = secret.ok_or_else(|| {
                    IpcError::internal("Stored SSH password credential is missing")
                })?;
                Ok(WorkspaceSshAuthRequest {
                    kind: "password".to_owned(),
                    password: Some(password),
                    key_path: None,
                    passphrase: None,
                })
            }
            WorkspaceSshAuthKind::PrivateKey => {
                let key_path = key_path
                    .filter(|value| !value.trim().is_empty())
                    .ok_or_else(|| IpcError::internal("Stored SSH key path is missing"))?
                    .to_owned();
                Ok(WorkspaceSshAuthRequest {
                    kind: "private_key".to_owned(),
                    password: None,
                    key_path: Some(key_path),
                    passphrase: secret,
                })
            }
            WorkspaceSshAuthKind::Agent => Ok(WorkspaceSshAuthRequest {
                kind: "agent".to_owned(),
                password: None,
                key_path: None,
                passphrase: None,
            }),
        }
    }

    /// Remove a stored SSH credential reference (best-effort).
    pub fn delete_credential(&self, credential_ref: &str) {
        let Some(store) = &self.secrets else {
            return;
        };
        if let Ok(reference) = KeychainRef::parse(credential_ref) {
            let _ = store.delete(&reference);
        }
    }

    async fn prepare_inner(
        &self,
        request: WorkspaceSshProbeRequest,
        credential_target: CredentialTarget,
    ) -> Result<SshPrepared, IpcError> {
        let auth_kind = request.ssh.auth.auth_kind()?;
        let target = build_target(&request)?;
        let known_hosts_path = self.data_dir.join("ssh").join("known_hosts");
        let known_hosts = Arc::new(
            FileKnownHosts::open(&known_hosts_path, request.ssh.host_key_policy())
                .map_err(map_ssh_error)?,
        );
        let before = known_hosts.len();

        let session = SshSession::connect(target, known_hosts.clone())
            .await
            .map_err(map_ssh_error)?;
        let platform = session.probe_platform().await.map_err(map_ssh_error)?;
        if platform.require_supported().is_err() {
            let _ = session.close().await;
            return Err(IpcError::invalid_value(format!(
                "远端平台不受支持（{} / {}）；MVP 仅支持 Linux/macOS",
                os_label(platform.os),
                arch_label(platform.arch)
            )));
        }

        let root_exists = session
            .remote_directory_exists(&request.root_path)
            .await
            .map_err(map_ssh_error)?;
        if !root_exists {
            let _ = session.close().await;
            return Err(IpcError::invalid_value(format!(
                "远端工作区根不存在或不是目录：{}",
                request.root_path
            ))
            .with_business_code(BusinessCode::WorkspaceSshRootMissing));
        }

        let (runtime_path, runtime_version) = self
            .ensure_runtime(&session, &platform)
            .await
            .map_err(map_ssh_error)?;
        let host_key_fingerprint = known_hosts.fingerprint(&request.ssh.host, request.ssh.port);
        let newly_trusted = known_hosts.len() > before;

        let credential_ref = match credential_target {
            CredentialTarget::None => None,
            CredentialTarget::Persist { service, key } => {
                self.persist_credential_with_service(service, &key, auth_kind, &request.ssh.auth)?
            }
            CredentialTarget::Reuse(value) => value,
        };

        let _ = session.close().await;
        Ok(SshPrepared {
            platform,
            root_exists,
            runtime_path,
            runtime_version,
            host_key_fingerprint,
            newly_trusted,
            credential_ref,
        })
    }

    fn persist_credential_with_service(
        &self,
        service: &str,
        key: &str,
        auth_kind: WorkspaceSshAuthKind,
        auth: &WorkspaceSshAuthRequest,
    ) -> Result<Option<String>, IpcError> {
        let secret = match auth_kind {
            WorkspaceSshAuthKind::Password => auth.password.clone(),
            WorkspaceSshAuthKind::PrivateKey => auth.passphrase.clone(),
            WorkspaceSshAuthKind::Agent => None,
        };
        let Some(secret) = secret else {
            return Ok(None);
        };
        let store = self
            .secrets
            .as_ref()
            .ok_or_else(|| IpcError::internal("SSH credential store unavailable"))?;
        let reference = KeychainRef::new(service, key)
            .map_err(|error| IpcError::internal(format!("Invalid SSH credential ref: {error}")))?;
        store
            .set(&reference, &SecretValue::new(secret))
            .map_err(|error| IpcError::internal(format!("Write SSH credential failed: {error}")))?;
        Ok(Some(reference.to_uri()))
    }

    async fn ensure_runtime(
        &self,
        session: &SshSession,
        platform: &RemotePlatform,
    ) -> Result<(String, String), SshError> {
        let version = crate::version().to_owned();
        let home = session.home_dir().await?;
        let directory = format!(
            "{}/.aether/ssh-runtime/{version}",
            home.trim_end_matches('/')
        );
        let host_path = format!("{directory}/{REMOTE_ADAPTER_HOST}");
        let marker_path = format!("{directory}/VERSION");

        let host_exists = session.remote_file_exists(&host_path).await?;
        let executable = if host_exists {
            session
                .exec_raw(
                    &format!("test -x {}", shell_quote(&host_path)),
                    Duration::from_secs(10),
                    4096,
                )
                .await?
                .success()
        } else {
            false
        };
        let marker = if session.remote_file_exists(&marker_path).await? {
            let bytes = session.read_file(&marker_path, 256).await?;
            String::from_utf8_lossy(&bytes).trim().to_owned()
        } else {
            String::new()
        };
        let artifact = self.find_artifact(platform)?;

        if host_exists && executable && marker == version {
            if let Some(artifact) = &artifact {
                let actual = remote_sha256(session, &host_path).await?;
                if actual.eq_ignore_ascii_case(&artifact.sha256) {
                    return Ok((host_path, version));
                }
            } else {
                // 远端已安装且版本标记匹配，但本机无匹配产物可校验摘要：接受并记录。
                return Ok((host_path, version));
            }
        }

        let Some(artifact) = artifact else {
            return Err(SshError::RuntimeInstall(format!(
                "缺少远端平台产物（{} / {}）；请安装 remote-runtimes 矩阵或预置 aether-adapter-host",
                os_label(platform.os),
                arch_label(platform.arch)
            )));
        };

        session.mkdir_all(&directory).await?;
        session
            .upload_file_with_timeout(&host_path, &artifact.host_bytes, SSH_COMMAND_TIMEOUT)
            .await?;
        session
            .upload_file_with_timeout(
                &format!("{directory}/runtimes.json"),
                &artifact.runtimes_bytes,
                SSH_COMMAND_TIMEOUT,
            )
            .await?;
        session
            .upload_file_with_timeout(
                &format!("{directory}/digests.json"),
                &artifact.digests_bytes,
                SSH_COMMAND_TIMEOUT,
            )
            .await?;
        session
            .upload_file_with_timeout(&marker_path, version.as_bytes(), SSH_COMMAND_TIMEOUT)
            .await?;
        session.chmod_executable(&host_path).await?;

        let actual = remote_sha256(session, &host_path).await?;
        if !actual.eq_ignore_ascii_case(&artifact.sha256) {
            return Err(SshError::RuntimeInstall(format!(
                "远端运行时摘要不匹配（期望 {}，实际 {actual}）",
                artifact.sha256
            )));
        }
        Ok((host_path, version))
    }

    fn find_artifact(&self, platform: &RemotePlatform) -> Result<Option<RemoteArtifact>, SshError> {
        let os = os_label(platform.os);
        let arch = arch_label(platform.arch);
        let mut candidates = Vec::new();
        if let Some(root) = &self.remote_bundles_dir {
            candidates.push(root.join(format!("{os}-{arch}")));
            candidates.push(root.join(format!("{os}_{arch}")));
        }
        if let Some(registry) = &self.registry_dir {
            if local_target_matches(platform) {
                candidates.push(registry.clone());
            }
        }
        for directory in candidates {
            if let Some(artifact) = read_artifact(&directory)? {
                return Ok(Some(artifact));
            }
        }
        Ok(None)
    }

    fn call<T, F>(&self, future: F) -> Result<T, IpcError>
    where
        T: Send + 'static,
        F: Future<Output = Result<T, IpcError>> + Send + 'static,
    {
        let (sender, receiver) = std::sync::mpsc::channel();
        self.handle.spawn(async move {
            let _ = sender.send(future.await);
        });
        receiver.recv_timeout(self.timeout).map_err(|_| {
            IpcError::internal(format!(
                "SSH 命令超时（>{} 秒，核心未在预算内返回）",
                self.timeout.as_secs()
            ))
            .with_business_code(BusinessCode::WorkspaceSshUnreachable)
        })?
    }
}

enum CredentialTarget {
    None,
    Persist { service: &'static str, key: String },
    Reuse(Option<String>),
}

fn normalize_remote_path(path: &str) -> String {
    let trimmed = path.trim_end_matches('/');
    if trimmed.is_empty() {
        "/".to_owned()
    } else {
        trimmed.to_owned()
    }
}

fn join_remote_path(parent: &str, name: &str) -> String {
    let base = normalize_remote_path(parent);
    if base == "/" {
        format!("/{name}")
    } else {
        format!("{base}/{name}")
    }
}

fn parent_remote_path(path: &str) -> Option<String> {
    let normalized = normalize_remote_path(path);
    if normalized == "/" {
        return None;
    }
    match normalized.rfind('/') {
        Some(0) => Some("/".to_owned()),
        Some(index) => Some(normalized[..index].to_owned()),
        None => None,
    }
}

fn build_target_from_config(config: &WorkspaceSshConfig) -> Result<SshTarget, IpcError> {
    let auth = match config.auth.auth_kind()? {
        WorkspaceSshAuthKind::Password => {
            SshAuth::Password(config.auth.password.clone().unwrap_or_default())
        }
        WorkspaceSshAuthKind::PrivateKey => SshAuth::PrivateKey {
            path: PathBuf::from(config.auth.key_path.clone().unwrap_or_default()),
            passphrase: config.auth.passphrase.clone(),
        },
        WorkspaceSshAuthKind::Agent => SshAuth::Agent,
    };
    Ok(SshTarget::new(
        config.host.clone(),
        config.port,
        config.username.clone(),
        auth,
    ))
}

fn build_target(request: &WorkspaceSshProbeRequest) -> Result<SshTarget, IpcError> {
    let auth = match request.ssh.auth.auth_kind()? {
        WorkspaceSshAuthKind::Password => {
            SshAuth::Password(request.ssh.auth.password.clone().unwrap_or_default())
        }
        WorkspaceSshAuthKind::PrivateKey => SshAuth::PrivateKey {
            path: PathBuf::from(request.ssh.auth.key_path.clone().unwrap_or_default()),
            passphrase: request.ssh.auth.passphrase.clone(),
        },
        WorkspaceSshAuthKind::Agent => SshAuth::Agent,
    };
    Ok(SshTarget::new(
        request.ssh.host.clone(),
        request.ssh.port,
        request.ssh.username.clone(),
        auth,
    ))
}

/// 落库用 SSH 元数据（凭据只保留 keychain 引用）。
pub fn workspace_ssh_metadata(
    request: &WorkspaceSshProbeRequest,
    prepared: &SshPrepared,
) -> Result<WorkspaceSsh, IpcError> {
    Ok(WorkspaceSsh {
        host: request.ssh.host.clone(),
        port: request.ssh.port,
        username: request.ssh.username.clone(),
        auth_kind: request.ssh.auth.auth_kind()?,
        credential_ref: prepared.credential_ref.clone(),
        key_path: request.ssh.auth.key_path.clone(),
        host_key_fingerprint: prepared.host_key_fingerprint.clone(),
        remote_os: Some(os_label(prepared.platform.os).to_owned()),
        remote_arch: Some(arch_label(prepared.platform.arch).to_owned()),
        runtime_version: Some(prepared.runtime_version.clone()),
        last_status: Some("reachable".to_owned()),
        last_error: None,
    })
}

/// Build workspace SSH metadata from stored server metadata and a prepared probe.
pub fn workspace_ssh_for_server(server: &StoredSshServer, prepared: &SshPrepared) -> WorkspaceSsh {
    WorkspaceSsh {
        host: server.host.clone(),
        port: server.port,
        username: server.username.clone(),
        auth_kind: server.auth_kind,
        credential_ref: server.credential_ref.clone(),
        key_path: server.key_path.clone(),
        host_key_fingerprint: prepared
            .host_key_fingerprint
            .clone()
            .or_else(|| server.host_key_fingerprint.clone()),
        remote_os: Some(os_label(prepared.platform.os).to_owned()),
        remote_arch: Some(arch_label(prepared.platform.arch).to_owned()),
        runtime_version: Some(prepared.runtime_version.clone()),
        last_status: Some("reachable".to_owned()),
        last_error: None,
    }
}

struct RemoteArtifact {
    host_bytes: Vec<u8>,
    runtimes_bytes: Vec<u8>,
    digests_bytes: Vec<u8>,
    sha256: String,
}

fn read_artifact(directory: &Path) -> Result<Option<RemoteArtifact>, SshError> {
    let host = directory.join(REMOTE_ADAPTER_HOST);
    let host = if host.exists() {
        host
    } else {
        directory.join(format!("{REMOTE_ADAPTER_HOST}.exe"))
    };
    if !host.is_file() {
        return Ok(None);
    }
    let runtimes_path = directory.join("runtimes.json");
    let digests_path = directory.join("digests.json");
    if !runtimes_path.is_file() || !digests_path.is_file() {
        return Ok(None);
    }
    let host_bytes = std::fs::read(&host)?;
    let runtimes_bytes = std::fs::read(&runtimes_path)?;
    let digests_bytes = std::fs::read(&digests_path)?;
    let computed = sha256_hex(&host_bytes);
    let digests: Value = serde_json::from_slice(&digests_bytes)
        .map_err(|error| SshError::RuntimeInstall(format!("digests.json 无法解析：{error}")))?;
    let expected = digests
        .get("digests")
        .and_then(|value| value.get(host.file_name()?.to_str()?))
        .and_then(Value::as_str)
        .map(|value| value.strip_prefix("sha256:").unwrap_or(value).to_owned());
    let sha256 = match expected {
        Some(expected) => {
            if !expected.eq_ignore_ascii_case(&computed) {
                return Err(SshError::RuntimeInstall(format!(
                    "本地运行时摘要与 digests.json 不一致（期望 {expected}，实际 {computed}）"
                )));
            }
            expected
        }
        None => computed,
    };
    Ok(Some(RemoteArtifact {
        host_bytes,
        runtimes_bytes,
        digests_bytes,
        sha256,
    }))
}

fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

async fn remote_sha256(session: &SshSession, path: &str) -> Result<String, SshError> {
    for command in [
        format!("sha256sum {}", shell_quote(path)),
        format!("shasum -a 256 {}", shell_quote(path)),
    ] {
        let output = session
            .exec_raw(&command, Duration::from_secs(30), 4096)
            .await?;
        if output.success() {
            if let Some(token) = output.stdout_text().split_whitespace().next() {
                return Ok(token.to_owned());
            }
        }
    }
    Err(SshError::RuntimeInstall(
        "远端缺少 sha256sum/shasum，无法校验运行时摘要".to_owned(),
    ))
}

fn local_target_matches(platform: &RemotePlatform) -> bool {
    let local_os = std::env::consts::OS;
    let local_arch = std::env::consts::ARCH;
    os_label(platform.os) == local_os && arch_label(platform.arch) == local_arch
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

fn map_ssh_error(error: SshError) -> IpcError {
    match error {
        SshError::HostKeyMismatch { host, port } => {
            IpcError::invalid_value(format!("SSH 主机密钥不匹配（{host}:{port}），已拒绝连接"))
                .with_business_code(BusinessCode::WorkspaceSshHostKeyMismatch)
        }
        SshError::HostKey(message) => {
            IpcError::invalid_value(format!("SSH 主机密钥校验失败：{message}"))
                .with_business_code(BusinessCode::WorkspaceSshHostKeyMismatch)
        }
        SshError::AuthFailed => IpcError::invalid_value("SSH 认证失败：请检查密码/私钥/agent")
            .with_business_code(BusinessCode::WorkspaceSshAuthFailed),
        SshError::AgentUnavailable(message) => {
            IpcError::invalid_value(format!("SSH agent 不可用：{message}"))
                .with_business_code(BusinessCode::WorkspaceSshAuthFailed)
        }
        SshError::RuntimeInstall(message) => {
            IpcError::invalid_value(format!("远端运行时不可用：{message}"))
                .with_business_code(BusinessCode::WorkspaceSshRuntimeMissing)
        }
        SshError::RuntimeVersionMismatch { expected, actual } => IpcError::invalid_value(format!(
            "远端运行时版本不匹配（期望 {expected}，实际 {actual}）"
        ))
        .with_business_code(BusinessCode::WorkspaceSshRuntimeMissing),
        SshError::WorkspaceNotFound(path) => {
            IpcError::invalid_value(format!("远端工作区根不存在：{path}"))
                .with_business_code(BusinessCode::WorkspaceSshRootMissing)
        }
        SshError::InvalidConfig(message) => IpcError::invalid_value(message),
        SshError::UnsupportedPlatform(message) => {
            IpcError::invalid_value(format!("远端平台不受支持：{message}"))
        }
        SshError::Timeout(timeout) => IpcError::new(
            IpcErrorCode::Internal,
            format!("SSH 命令超时（{} 秒）", timeout.as_secs()),
        )
        .with_business_code(BusinessCode::WorkspaceSshUnreachable),
        SshError::OutputTooLarge { limit } => {
            IpcError::internal(format!("SSH 输出超过上限（{limit} 字节）"))
        }
        SshError::HostKeyStore(message) => {
            IpcError::internal(format!("SSH 主机密钥存储错误：{message}"))
        }
        SshError::Connect(message) | SshError::Channel(message) => IpcError::new(
            IpcErrorCode::Internal,
            format!("SSH 连接/通道错误：{message}"),
        )
        .with_business_code(BusinessCode::WorkspaceSshUnreachable),
        SshError::Io(error) => IpcError::internal(format!("SSH I/O 错误：{error}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ipc::dto::{WorkspaceSshAuthRequest, WorkspaceSshConfig, WorkspaceSshProbeRequest};
    use crate::ipc::BusinessCode;

    fn platform() -> RemotePlatform {
        RemotePlatform {
            os: RemoteOs::Linux,
            arch: RemoteArch::X86_64,
            raw_os: "Linux".to_owned(),
            raw_arch: "x86_64".to_owned(),
        }
    }

    fn request() -> WorkspaceSshProbeRequest {
        WorkspaceSshProbeRequest {
            root_path: "/srv/app".to_owned(),
            ssh: WorkspaceSshConfig {
                host: "example.com".to_owned(),
                port: 22,
                username: "deploy".to_owned(),
                auth: WorkspaceSshAuthRequest {
                    kind: "agent".to_owned(),
                    password: None,
                    key_path: None,
                    passphrase: None,
                },
                host_key_policy: "tofu".to_owned(),
            },
        }
    }

    fn write_artifact(directory: &Path, host: &[u8], digest: Option<&str>) {
        std::fs::create_dir_all(directory).expect("dir");
        std::fs::write(directory.join(REMOTE_ADAPTER_HOST), host).expect("host");
        std::fs::write(directory.join("runtimes.json"), b"{\"runtimes\":[]}").expect("runtimes");
        let sha = digest
            .map(str::to_owned)
            .unwrap_or_else(|| format!("sha256:{}", sha256_hex(host)));
        std::fs::write(
            directory.join("digests.json"),
            format!("{{\"digests\":{{\"{REMOTE_ADAPTER_HOST}\":\"{sha}\"}}}}"),
        )
        .expect("digests");
    }

    #[test]
    fn read_artifact_validates_digest_and_required_files() {
        let dir = tempfile::tempdir().expect("temp");
        let artifact_dir = dir.path().join("linux-x86_64");
        write_artifact(&artifact_dir, b"host-bytes", None);
        let artifact = read_artifact(&artifact_dir)
            .expect("read")
            .expect("artifact");
        assert_eq!(artifact.host_bytes, b"host-bytes");
        assert_eq!(artifact.sha256, sha256_hex(b"host-bytes"));

        let mismatch_dir = dir.path().join("mismatch");
        write_artifact(&mismatch_dir, b"host-bytes", Some("sha256:deadbeef"));
        assert!(read_artifact(&mismatch_dir).is_err());

        let missing_dir = dir.path().join("missing");
        std::fs::create_dir_all(&missing_dir).expect("dir");
        std::fs::write(missing_dir.join(REMOTE_ADAPTER_HOST), b"x").expect("host");
        assert!(read_artifact(&missing_dir).expect("read").is_none());
    }

    #[tokio::test]
    async fn find_artifact_uses_remote_matrix_and_platform() {
        let dir = tempfile::tempdir().expect("temp");
        let remote_root = dir.path().join("remote-runtimes");
        write_artifact(&remote_root.join("linux-x86_64"), b"linux-host", None);
        let control = SshControl::new(
            None,
            dir.path().to_path_buf(),
            None,
            Some(remote_root),
            tokio::runtime::Handle::current(),
        );
        let artifact = control
            .find_artifact(&platform())
            .expect("find")
            .expect("artifact");
        assert_eq!(artifact.host_bytes, b"linux-host");

        let windows = RemotePlatform {
            os: RemoteOs::Windows,
            arch: RemoteArch::X86_64,
            raw_os: "Windows".to_owned(),
            raw_arch: "x86_64".to_owned(),
        };
        assert!(control.find_artifact(&windows).expect("find").is_none());
    }

    #[test]
    fn metadata_keeps_only_keychain_reference() {
        let prepared = SshPrepared {
            platform: platform(),
            root_exists: true,
            runtime_path: "/home/deploy/.aether/ssh-runtime/1/aether-adapter-host".to_owned(),
            runtime_version: "1.0.0".to_owned(),
            host_key_fingerprint: Some("SHA256:abc".to_owned()),
            newly_trusted: true,
            credential_ref: Some("keychain://aether/ssh/ws".to_owned()),
        };
        let metadata = workspace_ssh_metadata(&request(), &prepared).expect("metadata");
        assert_eq!(metadata.host, "example.com");
        assert_eq!(metadata.port, 22);
        assert_eq!(metadata.auth_kind, WorkspaceSshAuthKind::Agent);
        assert_eq!(
            metadata.credential_ref.as_deref(),
            Some("keychain://aether/ssh/ws")
        );
        assert_eq!(metadata.remote_os.as_deref(), Some("linux"));
    }

    #[test]
    fn ssh_errors_map_to_stable_business_codes() {
        let cases = [
            (
                SshError::HostKeyMismatch {
                    host: "h".to_owned(),
                    port: 22,
                },
                BusinessCode::WorkspaceSshHostKeyMismatch,
            ),
            (
                SshError::HostKey("bad".to_owned()),
                BusinessCode::WorkspaceSshHostKeyMismatch,
            ),
            (SshError::AuthFailed, BusinessCode::WorkspaceSshAuthFailed),
            (
                SshError::AgentUnavailable("no agent".to_owned()),
                BusinessCode::WorkspaceSshAuthFailed,
            ),
            (
                SshError::RuntimeInstall("missing".to_owned()),
                BusinessCode::WorkspaceSshRuntimeMissing,
            ),
            (
                SshError::RuntimeVersionMismatch {
                    expected: "1".to_owned(),
                    actual: "2".to_owned(),
                },
                BusinessCode::WorkspaceSshRuntimeMissing,
            ),
            (
                SshError::WorkspaceNotFound("/missing".to_owned()),
                BusinessCode::WorkspaceSshRootMissing,
            ),
            (
                SshError::Connect("down".to_owned()),
                BusinessCode::WorkspaceSshUnreachable,
            ),
            (
                SshError::Channel("closed".to_owned()),
                BusinessCode::WorkspaceSshUnreachable,
            ),
            (
                SshError::Timeout(Duration::from_secs(1)),
                BusinessCode::WorkspaceSshUnreachable,
            ),
        ];
        for (error, expected) in cases {
            assert_eq!(
                map_ssh_error(error).business_code(),
                Some(expected),
                "业务码映射"
            );
        }
        assert!(map_ssh_error(SshError::InvalidConfig("bad".to_owned()))
            .business_code()
            .is_none());
        assert!(
            map_ssh_error(SshError::UnsupportedPlatform("windows".to_owned()))
                .business_code()
                .is_none()
        );
        assert!(map_ssh_error(SshError::OutputTooLarge { limit: 8 })
            .business_code()
            .is_none());
        assert!(map_ssh_error(SshError::HostKeyStore("store".to_owned()))
            .business_code()
            .is_none());
        assert!(map_ssh_error(SshError::Io(std::io::Error::other("io")))
            .business_code()
            .is_none());
    }

    #[derive(Default)]
    struct MemorySecrets {
        values: std::sync::Mutex<std::collections::HashMap<String, String>>,
    }

    impl SecretStore for MemorySecrets {
        fn level(&self) -> aether_security::SecurityLevel {
            aether_security::SecurityLevel::OsKeychain
        }
        fn get(
            &self,
            reference: &KeychainRef,
        ) -> Result<SecretValue, aether_security::SecretError> {
            self.values
                .lock()
                .map_err(|_| aether_security::SecretError::NotFound {
                    reference: reference.clone(),
                })?
                .get(&reference.to_uri())
                .map(|value| SecretValue::new(value.clone()))
                .ok_or_else(|| aether_security::SecretError::NotFound {
                    reference: reference.clone(),
                })
        }
        fn set(
            &self,
            reference: &KeychainRef,
            value: &SecretValue,
        ) -> Result<(), aether_security::SecretError> {
            self.values
                .lock()
                .map_err(|_| aether_security::SecretError::NotFound {
                    reference: reference.clone(),
                })?
                .insert(reference.to_uri(), value.expose().to_owned());
            Ok(())
        }
        fn delete(&self, reference: &KeychainRef) -> Result<(), aether_security::SecretError> {
            self.values
                .lock()
                .map_err(|_| aether_security::SecretError::NotFound {
                    reference: reference.clone(),
                })?
                .remove(&reference.to_uri())
                .map(|_| ())
                .ok_or_else(|| aether_security::SecretError::NotFound {
                    reference: reference.clone(),
                })
        }
    }

    fn stored_server() -> StoredSshServer {
        StoredSshServer {
            server_id: "01J0000000000000000000S01".to_owned(),
            name: "prod".to_owned(),
            host: "203.0.113.7".to_owned(),
            port: 2222,
            username: "deploy".to_owned(),
            auth_kind: WorkspaceSshAuthKind::PrivateKey,
            credential_ref: Some(
                "keychain://aether/ssh-server/01J0000000000000000000S01".to_owned(),
            ),
            key_path: Some("/home/deploy/.ssh/id_ed25519".to_owned()),
            host_key_policy: "tofu".to_owned(),
            host_key_fingerprint: Some("SHA256:stored".to_owned()),
            remote_os: Some("linux".to_owned()),
            remote_arch: Some("x86_64".to_owned()),
            runtime_version: Some("0.1.0".to_owned()),
            last_status: Some("reachable".to_owned()),
            last_error: None,
            created_at: 1,
            updated_at: 2,
        }
    }

    #[test]
    fn server_summary_omits_credential_reference() {
        let summary = stored_server().summary_json();
        assert_eq!(summary["server_id"], json!("01J0000000000000000000S01"));
        assert_eq!(summary["auth_kind"], json!("private_key"));
        assert!(summary.get("credential_ref").is_none());
        assert!(summary.get("key_path").is_none());
    }

    #[test]
    fn workspace_ssh_for_server_copies_identity_and_shared_credential() {
        let server = stored_server();
        let prepared = SshPrepared {
            platform: platform(),
            root_exists: true,
            runtime_path: "/home/deploy/.aether/ssh-runtime/1/aether-adapter-host".to_owned(),
            runtime_version: "1.0.0".to_owned(),
            host_key_fingerprint: None,
            newly_trusted: false,
            credential_ref: None,
        };
        let metadata = workspace_ssh_for_server(&server, &prepared);
        assert_eq!(metadata.host, server.host);
        assert_eq!(metadata.port, server.port);
        assert_eq!(metadata.username, server.username);
        assert_eq!(metadata.auth_kind, WorkspaceSshAuthKind::PrivateKey);
        assert_eq!(metadata.credential_ref, server.credential_ref);
        assert_eq!(metadata.key_path, server.key_path);
        assert_eq!(
            metadata.host_key_fingerprint.as_deref(),
            Some("SHA256:stored")
        );
        assert_eq!(metadata.remote_os.as_deref(), Some("linux"));
        assert_eq!(metadata.remote_arch.as_deref(), Some("x86_64"));
        assert_eq!(metadata.runtime_version.as_deref(), Some("1.0.0"));
        assert_eq!(metadata.last_status.as_deref(), Some("reachable"));
        assert_eq!(metadata.last_error, None);
    }

    #[tokio::test]
    async fn server_auth_request_reads_password_and_passphrase_from_keychain() {
        let dir = tempfile::tempdir().expect("temp");
        let secrets = Arc::new(MemorySecrets::default());
        let control = SshControl::new(
            Some(Arc::clone(&secrets) as Arc<dyn SecretStore>),
            dir.path().to_path_buf(),
            None,
            None,
            tokio::runtime::Handle::current(),
        );
        let password_ref = KeychainRef::new("ssh-server", "password-server").expect("ref");
        secrets
            .set(&password_ref, &SecretValue::new("pw".to_owned()))
            .expect("set password");
        let auth = control
            .server_auth_request(
                WorkspaceSshAuthKind::Password,
                None,
                Some(&password_ref.to_uri()),
            )
            .expect("password auth");
        assert_eq!(auth.kind, "password");
        assert_eq!(auth.password.as_deref(), Some("pw"));

        let key_ref = KeychainRef::new("ssh-server", "key-server").expect("ref");
        secrets
            .set(&key_ref, &SecretValue::new("passphrase".to_owned()))
            .expect("set passphrase");
        let auth = control
            .server_auth_request(
                WorkspaceSshAuthKind::PrivateKey,
                Some("/home/deploy/.ssh/id_ed25519"),
                Some(&key_ref.to_uri()),
            )
            .expect("key auth");
        assert_eq!(auth.kind, "private_key");
        assert_eq!(
            auth.key_path.as_deref(),
            Some("/home/deploy/.ssh/id_ed25519")
        );
        assert_eq!(auth.passphrase.as_deref(), Some("passphrase"));

        let agent = control
            .server_auth_request(WorkspaceSshAuthKind::Agent, None, None)
            .expect("agent auth");
        assert_eq!(agent.kind, "agent");

        let missing = control
            .server_auth_request(WorkspaceSshAuthKind::Password, None, None)
            .expect_err("missing password must error");
        assert_eq!(missing.code, IpcErrorCode::Internal);
        assert!(control
            .server_auth_request(WorkspaceSshAuthKind::PrivateKey, None, None)
            .is_err());
    }

    #[test]
    fn remote_directory_path_helpers_normalize_parent_and_join() {
        assert_eq!(normalize_remote_path("/home/deploy/"), "/home/deploy");
        assert_eq!(normalize_remote_path("///"), "/");
        assert_eq!(join_remote_path("/", "srv"), "/srv");
        assert_eq!(join_remote_path("/home/deploy/", "app"), "/home/deploy/app");
        assert_eq!(parent_remote_path("/"), None);
        assert_eq!(parent_remote_path("/home"), Some("/".to_owned()));
        assert_eq!(
            parent_remote_path("/home/deploy/"),
            Some("/home".to_owned())
        );
    }
}
