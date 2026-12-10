//! SSH 会话：连接、认证、主机密钥校验、系统探测与远程命令执行。
//!
//! 依赖边界：本模块只处理传输与探测；工作区根、权限基准、任务编排由 app 层组合。

use std::borrow::Cow;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use russh::client::{self, Handle};
use russh::keys::agent::client::{AgentClient, AgentStream};
use russh::keys::{HashAlg, PrivateKeyWithHashAlg, PublicKeyOrCertificate};
use russh::{ChannelMsg, Disconnect};
use thiserror::Error;

use crate::config::{SshAuth, SshTarget};
use crate::error::SshError;
use crate::known_hosts::{HostKeyDecision, HostKeyStore};
use crate::os::{
    parse_uname, parse_windows_ver, shell_quote, RemotePlatform, PROBE_POSIX, PROBE_WINDOWS,
};

/// 默认命令超时。
pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(60);
/// 默认单流输出上限（8 MiB）。
pub const DEFAULT_MAX_OUTPUT: usize = 8 * 1024 * 1024;

/// 远程命令输出。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RemoteCommandOutput {
    /// 标准输出。
    pub stdout: Vec<u8>,
    /// 标准错误。
    pub stderr: Vec<u8>,
    /// 退出码；远端未上报时为 `None`。
    pub exit_code: Option<u32>,
}

impl RemoteCommandOutput {
    /// 退出码是否为 0。
    pub fn success(&self) -> bool {
        self.exit_code == Some(0)
    }

    /// 标准输出（有损 UTF-8）。
    pub fn stdout_text(&self) -> Cow<'_, str> {
        String::from_utf8_lossy(&self.stdout)
    }

    /// 标准错误（有损 UTF-8）。
    pub fn stderr_text(&self) -> Cow<'_, str> {
        String::from_utf8_lossy(&self.stderr)
    }
}

/// 远程目录项（`ls -A1p` 语义）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RemoteDirEntry {
    /// 文件名（不含父目录）。
    pub name: String,
    /// 是否为目录。
    pub is_dir: bool,
}

/// 交互式远端进程事件。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RemoteProcessEvent {
    /// 标准输出分片。
    Stdout(Vec<u8>),
    /// 标准错误分片。
    Stderr(Vec<u8>),
    /// 退出码。
    ExitStatus(u32),
}

/// 已打开的交互式远端命令（stdin/stdout 可读写）。
///
/// 用于后续把 aetherd 的 JSON-RPC over JSONL stdio 经 SSH 通道转发。
pub struct RemoteProcess {
    channel: russh::Channel<russh::client::Msg>,
}

struct ClientHandler {
    host: String,
    port: u16,
    known_hosts: Arc<dyn HostKeyStore>,
}

#[derive(Debug, Error)]
enum HandlerError {
    #[error(transparent)]
    Ssh(#[from] russh::Error),
    #[error(transparent)]
    HostKey(#[from] SshError),
}

impl From<HandlerError> for SshError {
    fn from(error: HandlerError) -> Self {
        match error {
            HandlerError::Ssh(error) => SshError::Connect(error.to_string()),
            HandlerError::HostKey(error) => error,
        }
    }
}

impl client::Handler for ClientHandler {
    type Error = HandlerError;

    async fn check_server_key(
        &mut self,
        server_public_key: &PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        let decision =
            self.known_hosts
                .verify(&self.host, self.port, &server_public_key.public_key())?;
        match decision {
            HostKeyDecision::Trusted | HostKeyDecision::NewlyTrusted => Ok(true),
            HostKeyDecision::Rejected => Err(HandlerError::HostKey(SshError::HostKey(
                "未知主机公钥（strict 策略拒绝）".to_owned(),
            ))),
        }
    }
}

/// 已认证的 SSH 会话。
pub struct SshSession {
    handle: Handle<ClientHandler>,
    endpoint: String,
    platform: Mutex<Option<RemotePlatform>>,
}

impl SshSession {
    /// 建立连接并完成认证（主机密钥由 `known_hosts` 校验）。
    pub async fn connect(
        target: SshTarget,
        known_hosts: Arc<dyn HostKeyStore>,
    ) -> Result<Self, SshError> {
        target.validate()?;
        let endpoint = target.endpoint();
        let handler = ClientHandler {
            host: target.host.clone(),
            port: target.port,
            known_hosts,
        };
        let config = Arc::new(client::Config {
            inactivity_timeout: Some(Duration::from_secs(60)),
            ..Default::default()
        });
        let mut handle = client::connect(config, (target.host.as_str(), target.port), handler)
            .await
            .map_err(SshError::from)?;

        match &target.auth {
            SshAuth::Password(password) => {
                let result = handle
                    .authenticate_password(target.username.as_str(), password.as_str())
                    .await
                    .map_err(|error| SshError::Connect(error.to_string()))?;
                if !result.success() {
                    return Err(SshError::AuthFailed);
                }
            }
            SshAuth::PrivateKey { path, passphrase } => {
                let key = russh::keys::load_secret_key(path, passphrase.as_deref())
                    .map_err(|error| SshError::InvalidConfig(format!("无法读取私钥：{error}")))?;
                let hash_alg = best_rsa_hash(&handle).await?;
                let result = handle
                    .authenticate_publickey(
                        target.username.as_str(),
                        PrivateKeyWithHashAlg::new(Arc::new(key), hash_alg),
                    )
                    .await
                    .map_err(|error| SshError::Connect(error.to_string()))?;
                if !result.success() {
                    return Err(SshError::AuthFailed);
                }
            }
            SshAuth::Agent => {
                let hash_alg = best_rsa_hash(&handle).await?;
                authenticate_agent(&mut handle, target.username.as_str(), hash_alg).await?;
            }
        }

        Ok(Self {
            handle,
            endpoint,
            platform: Mutex::new(None),
        })
    }

    /// 诊断用端点（`user@host:port`）。
    pub fn endpoint(&self) -> &str {
        &self.endpoint
    }

    /// 连接是否已关闭。
    pub fn is_closed(&self) -> bool {
        self.handle.is_closed()
    }

    /// 主动断开连接。
    pub async fn close(self) -> Result<(), SshError> {
        self.handle
            .disconnect(Disconnect::ByApplication, "", "en")
            .await
            .map_err(|error| SshError::Channel(error.to_string()))
    }

    /// 探测目标系统（POSIX `uname`，回退 Windows `ver`）。
    pub async fn probe_platform(&self) -> Result<RemotePlatform, SshError> {
        let mut last_error: Option<SshError> = None;

        match self
            .exec_raw(PROBE_POSIX, Duration::from_secs(15), 64 * 1024)
            .await
        {
            Ok(output) if output.success() => {
                if let Some(platform) = parse_uname(&output.stdout_text()) {
                    self.store_platform(platform.clone());
                    return Ok(platform);
                }
            }
            Ok(_) => {}
            Err(error) => last_error = Some(error),
        }

        match self
            .exec_raw(PROBE_WINDOWS, Duration::from_secs(15), 16 * 1024)
            .await
        {
            Ok(output) => {
                if let Some(platform) = parse_windows_ver(&output.stdout_text()) {
                    self.store_platform(platform.clone());
                    return Ok(platform);
                }
            }
            Err(error) => {
                return Err(match last_error {
                    Some(previous) => SshError::Channel(format!(
                        "POSIX 探测失败（{previous}）；Windows 探测失败（{error}）"
                    )),
                    None => error,
                });
            }
        }

        Err(SshError::UnsupportedPlatform(
            "无法识别远端系统（uname / ver 均未返回可识别结果）".to_owned(),
        ))
    }

    /// 已探测的平台（未探测时为 `None`）。
    pub fn platform(&self) -> Option<RemotePlatform> {
        self.platform
            .lock()
            .ok()
            .and_then(|platform| platform.clone())
    }

    /// 探测并拒绝 MVP 不支持的平台（仅允许 Linux/macOS）。
    pub async fn require_supported_platform(&self) -> Result<RemotePlatform, SshError> {
        let platform = self.probe_platform().await?;
        platform.require_supported()?;
        Ok(platform)
    }

    /// 在指定远端目录执行脚本（`cwd` 必须是 POSIX 绝对路径）。
    ///
    /// 等价于 `cd <cwd> && <script>`，整体经平台 shell 包装；用于把服务器目录
    /// 作为工作区运行任务。
    pub async fn exec_in_dir(
        &self,
        cwd: &str,
        script: &str,
    ) -> Result<RemoteCommandOutput, SshError> {
        self.exec_in_dir_with_timeout(cwd, script, DEFAULT_TIMEOUT, DEFAULT_MAX_OUTPUT)
            .await
    }

    /// 在指定远端目录执行脚本（自定义超时/输出上限）。
    pub async fn exec_in_dir_with_timeout(
        &self,
        cwd: &str,
        script: &str,
        timeout: Duration,
        max_output: usize,
    ) -> Result<RemoteCommandOutput, SshError> {
        validate_remote_path(cwd)?;
        let platform = self.require_platform()?;
        let combined = format!("cd {} && {}", shell_quote(cwd), script);
        let command = platform.command(&combined)?;
        self.exec_raw(&command, timeout, max_output).await
    }

    /// 按已探测平台生成命令并执行（Linux/macOS 走 `sh -lc`）。
    pub async fn exec_script(&self, script: &str) -> Result<RemoteCommandOutput, SshError> {
        self.exec_script_with_timeout(script, DEFAULT_TIMEOUT, DEFAULT_MAX_OUTPUT)
            .await
    }

    /// 按已探测平台生成命令并执行（自定义超时/输出上限）。
    pub async fn exec_script_with_timeout(
        &self,
        script: &str,
        timeout: Duration,
        max_output: usize,
    ) -> Result<RemoteCommandOutput, SshError> {
        let platform = self.require_platform()?;
        let command = platform.command(script)?;
        self.exec_raw(&command, timeout, max_output).await
    }

    /// 直接执行命令串（不经过平台包装；探测阶段使用）。
    ///
    /// `max_output` 分别限制 stdout / stderr，超出即返回
    /// [`SshError::OutputTooLarge`]。
    pub async fn exec_raw(
        &self,
        command: &str,
        timeout: Duration,
        max_output: usize,
    ) -> Result<RemoteCommandOutput, SshError> {
        let mut channel = self
            .handle
            .channel_open_session()
            .await
            .map_err(|error| SshError::Channel(error.to_string()))?;
        channel
            .exec(true, command)
            .await
            .map_err(|error| SshError::Channel(error.to_string()))?;

        let exchange = async {
            let mut stdout = Vec::new();
            let mut stderr = Vec::new();
            let mut exit_code = None;
            while let Some(message) = channel.wait().await {
                match message {
                    ChannelMsg::Data { data } => push_output(&mut stdout, &data, max_output)?,
                    ChannelMsg::ExtendedData { data, .. } => {
                        push_output(&mut stderr, &data, max_output)?
                    }
                    ChannelMsg::ExitStatus { exit_status } => exit_code = Some(exit_status),
                    _ => {}
                }
            }
            Ok(RemoteCommandOutput {
                stdout,
                stderr,
                exit_code,
            })
        };

        match tokio::time::timeout(timeout, exchange).await {
            Ok(result) => result,
            Err(_) => Err(SshError::Timeout(timeout)),
        }
    }

    /// 执行命令并把 `input` 写入远端 stdin（适合 `cat > file` 等 sink 型命令）。
    ///
    /// 先写完 stdin 再读取输出；需要双向交互时使用后续的流式通道 API。
    pub async fn exec_with_stdin(
        &self,
        command: &str,
        input: &[u8],
        timeout: Duration,
        max_output: usize,
    ) -> Result<RemoteCommandOutput, SshError> {
        let mut channel = self
            .handle
            .channel_open_session()
            .await
            .map_err(|error| SshError::Channel(error.to_string()))?;
        channel
            .exec(true, command)
            .await
            .map_err(|error| SshError::Channel(error.to_string()))?;

        let exchange = async {
            for chunk in input.chunks(32 * 1024) {
                channel
                    .data_bytes(chunk.to_vec())
                    .await
                    .map_err(|error| SshError::Channel(error.to_string()))?;
            }
            channel
                .eof()
                .await
                .map_err(|error| SshError::Channel(error.to_string()))?;

            let mut stdout = Vec::new();
            let mut stderr = Vec::new();
            let mut exit_code = None;
            while let Some(message) = channel.wait().await {
                match message {
                    ChannelMsg::Data { data } => push_output(&mut stdout, &data, max_output)?,
                    ChannelMsg::ExtendedData { data, .. } => {
                        push_output(&mut stderr, &data, max_output)?
                    }
                    ChannelMsg::ExitStatus { exit_status } => exit_code = Some(exit_status),
                    _ => {}
                }
            }
            Ok(RemoteCommandOutput {
                stdout,
                stderr,
                exit_code,
            })
        };

        match tokio::time::timeout(timeout, exchange).await {
            Ok(result) => result,
            Err(_) => Err(SshError::Timeout(timeout)),
        }
    }

    /// 远端用户主目录（POSIX 绝对路径）。
    pub async fn home_dir(&self) -> Result<String, SshError> {
        self.require_platform()?;
        let output = self
            .exec_raw("printf '%s' \"$HOME\"", Duration::from_secs(10), 4096)
            .await?;
        if !output.success() {
            return Err(SshError::Channel(format!(
                "读取远端 HOME 失败（退出码 {:?}）",
                output.exit_code
            )));
        }
        let home = output.stdout_text().trim().to_owned();
        validate_remote_path(&home)?;
        Ok(home)
    }

    /// 创建远端目录（等价 `mkdir -p`）。
    pub async fn mkdir_all(&self, path: &str) -> Result<(), SshError> {
        validate_remote_path(path)?;
        self.require_platform()?;
        let command = format!("LC_ALL=C mkdir -p {}", shell_quote(path));
        self.run_checked(&command, "创建目录").await
    }

    /// 上传文件（`mkdir -p` 父目录 + `cat >`），覆盖同名文件。
    pub async fn upload_file(&self, path: &str, data: &[u8]) -> Result<(), SshError> {
        self.upload_file_with_timeout(path, data, DEFAULT_TIMEOUT)
            .await
    }

    /// 上传文件（自定义超时；大产物如 adapter-host 需要数分钟）。
    pub async fn upload_file_with_timeout(
        &self,
        path: &str,
        data: &[u8],
        timeout: Duration,
    ) -> Result<(), SshError> {
        validate_remote_path(path)?;
        self.require_platform()?;
        let parent = path
            .rsplit_once('/')
            .map(|(parent, _)| if parent.is_empty() { "/" } else { parent })
            .unwrap_or("/");
        let script = format!(
            "mkdir -p {} && cat > {}",
            shell_quote(parent),
            shell_quote(path)
        );
        let command = crate::os::posix_command(&script);
        let output = self
            .exec_with_stdin(&command, data, timeout, 64 * 1024)
            .await?;
        if !output.success() {
            return Err(SshError::Channel(format!(
                "上传文件失败（退出码 {:?}）：{}",
                output.exit_code,
                output.stderr_text().trim()
            )));
        }
        Ok(())
    }

    /// 给远端文件加可执行位（`chmod 755`）。
    pub async fn chmod_executable(&self, path: &str) -> Result<(), SshError> {
        validate_remote_path(path)?;
        self.require_platform()?;
        let command = format!("chmod 755 {}", shell_quote(path));
        self.run_checked(&command, "设置可执行权限").await
    }

    /// 远端路径是否存在（文件、目录或符号链接）。
    pub async fn remote_file_exists(&self, path: &str) -> Result<bool, SshError> {
        validate_remote_path(path)?;
        self.require_platform()?;
        let command = format!("test -e {}", shell_quote(path));
        let output = self
            .exec_raw(&command, Duration::from_secs(10), 4096)
            .await?;
        Ok(output.success())
    }

    /// 远端路径是否为目录。
    pub async fn remote_directory_exists(&self, path: &str) -> Result<bool, SshError> {
        validate_remote_path(path)?;
        self.require_platform()?;
        let command = format!("test -d {}", shell_quote(path));
        let output = self
            .exec_raw(&command, Duration::from_secs(10), 4096)
            .await?;
        Ok(output.success())
    }

    /// 删除远端文件或符号链接（不递归删目录）。
    pub async fn remove_file(&self, path: &str) -> Result<(), SshError> {
        validate_remote_path(path)?;
        self.require_platform()?;
        let command = format!("rm -f {}", shell_quote(path));
        self.run_checked(&command, "删除文件").await
    }

    async fn run_checked(&self, command: &str, action: &str) -> Result<(), SshError> {
        let output = self.exec_raw(command, DEFAULT_TIMEOUT, 64 * 1024).await?;
        if !output.success() {
            return Err(SshError::Channel(format!(
                "{action}失败（退出码 {:?}）：{}",
                output.exit_code,
                output.stderr_text().trim()
            )));
        }
        Ok(())
    }

    /// 列出远端目录（仅 Linux/macOS；需要先探测平台）。
    pub async fn list_dir(&self, path: &str) -> Result<Vec<RemoteDirEntry>, SshError> {
        validate_remote_path(path)?;
        self.require_platform()?;
        let command = format!("LC_ALL=C ls -A1p {}", shell_quote(path));
        let output = self
            .exec_raw(&command, DEFAULT_TIMEOUT, DEFAULT_MAX_OUTPUT)
            .await?;
        if !output.success() {
            return Err(SshError::Channel(format!(
                "列目录失败（退出码 {:?}）：{}",
                output.exit_code,
                output.stderr_text().trim()
            )));
        }
        Ok(parse_ls_output(&output.stdout_text()))
    }

    /// 读取远端文件（仅 Linux/macOS；`max_bytes` 为硬上限）。
    pub async fn read_file(&self, path: &str, max_bytes: usize) -> Result<Vec<u8>, SshError> {
        validate_remote_path(path)?;
        self.require_platform()?;
        let probe_limit = max_bytes.saturating_add(1);
        let command = format!("LC_ALL=C head -c {} {}", probe_limit, shell_quote(path));
        let output = self
            .exec_raw(&command, DEFAULT_TIMEOUT, probe_limit)
            .await?;
        if !output.success() {
            return Err(SshError::Channel(format!(
                "读取文件失败（退出码 {:?}）：{}",
                output.exit_code,
                output.stderr_text().trim()
            )));
        }
        if output.stdout.len() > max_bytes {
            return Err(SshError::OutputTooLarge { limit: max_bytes });
        }
        Ok(output.stdout)
    }

    /// 打开交互式远端命令（exec 通道；stdin/stdout 均可用）。
    pub async fn open_process(&self, command: &str) -> Result<RemoteProcess, SshError> {
        let channel = self
            .handle
            .channel_open_session()
            .await
            .map_err(|error| SshError::Channel(error.to_string()))?;
        channel
            .exec(true, command)
            .await
            .map_err(|error| SshError::Channel(error.to_string()))?;
        Ok(RemoteProcess { channel })
    }

    fn require_platform(&self) -> Result<RemotePlatform, SshError> {
        self.platform().ok_or_else(|| {
            SshError::UnsupportedPlatform(
                "尚未探测目标系统；请先调用 probe_platform / require_supported_platform".to_owned(),
            )
        })
    }

    fn store_platform(&self, platform: RemotePlatform) {
        if let Ok(mut slot) = self.platform.lock() {
            *slot = Some(platform);
        }
    }
}

impl RemoteProcess {
    /// 向远端进程 stdin 写入数据。
    pub async fn write(&mut self, data: &[u8]) -> Result<(), SshError> {
        self.channel
            .data_bytes(data.to_vec())
            .await
            .map_err(|error| SshError::Channel(error.to_string()))
    }

    /// 关闭远端进程 stdin（发送 EOF）。
    pub async fn close_stdin(&mut self) -> Result<(), SshError> {
        self.channel
            .eof()
            .await
            .map_err(|error| SshError::Channel(error.to_string()))
    }

    /// 读取下一个事件；通道结束返回 `None`。
    pub async fn next(&mut self) -> Result<Option<RemoteProcessEvent>, SshError> {
        loop {
            match self.channel.wait().await {
                None => return Ok(None),
                Some(ChannelMsg::Data { data }) => {
                    return Ok(Some(RemoteProcessEvent::Stdout(data.to_vec())))
                }
                Some(ChannelMsg::ExtendedData { data, .. }) => {
                    return Ok(Some(RemoteProcessEvent::Stderr(data.to_vec())))
                }
                Some(ChannelMsg::ExitStatus { exit_status }) => {
                    return Ok(Some(RemoteProcessEvent::ExitStatus(exit_status)))
                }
                Some(_) => continue,
            }
        }
    }

    /// 丢弃 stdout/stderr，等待退出码。
    pub async fn wait(&mut self) -> Result<Option<u32>, SshError> {
        let mut exit_code = None;
        while let Some(event) = self.next().await? {
            if let RemoteProcessEvent::ExitStatus(code) = event {
                exit_code = Some(code);
            }
        }
        Ok(exit_code)
    }
}

async fn best_rsa_hash(handle: &Handle<ClientHandler>) -> Result<Option<HashAlg>, SshError> {
    handle
        .best_supported_rsa_hash()
        .await
        .map(|hash| hash.flatten())
        .map_err(|error| SshError::Connect(error.to_string()))
}

async fn authenticate_agent(
    handle: &mut Handle<ClientHandler>,
    username: &str,
    hash_alg: Option<HashAlg>,
) -> Result<(), SshError> {
    #[cfg(unix)]
    {
        let mut agent = AgentClient::connect_env()
            .await
            .map_err(|error| SshError::AgentUnavailable(error.to_string()))?;
        agent_attempt(handle, username, hash_alg, &mut agent).await
    }
    #[cfg(windows)]
    {
        const OPENSSH_AGENT_PIPE: &str = r"\\.\pipe\openssh-ssh-agent";
        match AgentClient::connect_named_pipe(OPENSSH_AGENT_PIPE).await {
            Ok(mut agent) => agent_attempt(handle, username, hash_alg, &mut agent).await,
            Err(pipe_error) => {
                let mut agent = AgentClient::connect_pageant()
                    .await
                    .map_err(|pageant_error| {
                        SshError::AgentUnavailable(format!(
                            "OpenSSH agent 管道不可用（{pipe_error}）；Pageant 不可用（{pageant_error}）"
                        ))
                    })?;
                agent_attempt(handle, username, hash_alg, &mut agent).await
            }
        }
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = (handle, username, hash_alg);
        Err(SshError::AgentUnavailable(
            "当前平台不支持 ssh-agent".to_owned(),
        ))
    }
}

async fn agent_attempt<S>(
    handle: &mut Handle<ClientHandler>,
    username: &str,
    hash_alg: Option<HashAlg>,
    agent: &mut AgentClient<S>,
) -> Result<(), SshError>
where
    S: AgentStream + Unpin + Send,
{
    let identities = agent
        .request_identities()
        .await
        .map_err(|error| SshError::AgentUnavailable(error.to_string()))?;
    if identities.is_empty() {
        return Err(SshError::AgentUnavailable(
            "agent 中没有可用身份".to_owned(),
        ));
    }

    let mut last_error = None;
    for identity in identities {
        let public = identity.public_key().into_owned();
        match handle
            .authenticate_publickey_with(username, public, hash_alg, agent)
            .await
        {
            Ok(result) if result.success() => return Ok(()),
            Ok(_) => {}
            Err(error) => last_error = Some(error.to_string()),
        }
    }

    Err(match last_error {
        Some(error) => SshError::AgentUnavailable(error),
        None => SshError::AuthFailed,
    })
}

fn push_output(buffer: &mut Vec<u8>, data: &[u8], limit: usize) -> Result<(), SshError> {
    if buffer.len().saturating_add(data.len()) > limit {
        return Err(SshError::OutputTooLarge { limit });
    }
    buffer.extend_from_slice(data);
    Ok(())
}

pub fn validate_remote_path(path: &str) -> Result<(), SshError> {
    if !path.starts_with('/') {
        return Err(SshError::InvalidConfig(
            "远程路径必须是 POSIX 绝对路径（以 / 开头）".to_owned(),
        ));
    }
    if path
        .chars()
        .any(|character| character == '\0' || character == '\n' || character == '\r')
    {
        return Err(SshError::InvalidConfig(
            "远程路径不能包含 NUL 或换行".to_owned(),
        ));
    }
    if path.split('/').any(|component| component == "..") {
        return Err(SshError::InvalidConfig(
            "远程路径不能包含 .. 组件（请先规范化）".to_owned(),
        ));
    }
    if path.len() > 4096 {
        return Err(SshError::InvalidConfig(
            "远程路径过长（上限 4096 字节）".to_owned(),
        ));
    }
    Ok(())
}

fn parse_ls_output(output: &str) -> Vec<RemoteDirEntry> {
    let mut entries: Vec<RemoteDirEntry> = output
        .lines()
        .filter(|line| !line.is_empty())
        .filter_map(|line| {
            let is_dir = line.ends_with('/');
            let name = line.strip_suffix('/').unwrap_or(line);
            if name.is_empty() {
                None
            } else {
                Some(RemoteDirEntry {
                    name: name.to_owned(),
                    is_dir,
                })
            }
        })
        .collect();
    entries.sort_by(|left, right| left.name.cmp(&right.name));
    entries
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn output_limit_is_enforced() {
        let mut buffer = Vec::new();
        push_output(&mut buffer, b"abcd", 4).expect("未超限");
        let error = push_output(&mut buffer, b"e", 4).expect_err("应超限");
        assert!(matches!(error, SshError::OutputTooLarge { limit: 4 }));
    }

    #[test]
    fn remote_path_must_be_absolute_posix() {
        assert!(validate_remote_path("/home/user/project").is_ok());
        assert!(validate_remote_path("relative/path").is_err());
        assert!(validate_remote_path("C:/Users/demo").is_err());
        assert!(validate_remote_path("/tmp/a\nb").is_err());
        assert!(validate_remote_path("/tmp/a\0b").is_err());
        assert!(validate_remote_path("/tmp/../etc").is_err());
        assert!(validate_remote_path("/tmp/a..b").is_ok());
    }

    #[test]
    fn ls_output_is_parsed_and_sorted() {
        let entries = parse_ls_output("src/\nREADME.md\n.git/\n\n");
        assert_eq!(
            entries,
            vec![
                RemoteDirEntry {
                    name: ".git".to_owned(),
                    is_dir: true
                },
                RemoteDirEntry {
                    name: "README.md".to_owned(),
                    is_dir: false
                },
                RemoteDirEntry {
                    name: "src".to_owned(),
                    is_dir: true
                },
            ]
        );
    }

    #[test]
    fn remote_output_accessors_are_lossy() {
        let output = RemoteCommandOutput {
            stdout: vec![0x66, 0x6f, 0x80],
            stderr: Vec::new(),
            exit_code: Some(0),
        };
        assert!(output.success());
        assert!(output.stdout_text().contains('\u{fffd}'));
    }
}
