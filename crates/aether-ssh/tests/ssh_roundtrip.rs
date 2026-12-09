#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

//! 端到端回环：进程内 russh server + 本 crate 客户端。
//!
//! 覆盖连接、密码认证、TOFU 主机密钥、平台探测、命令执行、列目录、读文件、
//! 上传、远端运行时安装与工作区门面；不依赖外部 SSH 服务。

use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use aether_ssh::{
    FileKnownHosts, HostKeyPolicy, RemoteArch, RemoteOs, RemoteProcessEvent, RuntimeArtifact,
    SshAuth, SshError, SshSession, SshTarget, SshWorkspace,
};
use russh::keys::{Algorithm, PrivateKey};
use russh::server::{Auth, Config, Handler, Msg, Server as _, Session};
use russh::ChannelId;
use tokio::net::TcpListener;

#[derive(Default)]
struct TestState {
    upload: Vec<u8>,
    uploading: bool,
    echoing: bool,
}

struct TestServer {
    state: Arc<Mutex<TestState>>,
}

struct TestHandler {
    state: Arc<Mutex<TestState>>,
}

impl russh::server::Server for TestServer {
    type Handler = TestHandler;

    fn new_client(&mut self, _peer: Option<SocketAddr>) -> Self::Handler {
        TestHandler {
            state: self.state.clone(),
        }
    }
}

impl Handler for TestHandler {
    type Error = russh::Error;

    async fn channel_open_session(
        &mut self,
        _channel: russh::Channel<Msg>,
        reply: russh::server::ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        reply.accept().await;
        Ok(())
    }

    async fn auth_password(&mut self, user: &str, password: &str) -> Result<Auth, Self::Error> {
        if user == "tester" && password == "secret" {
            Ok(Auth::Accept)
        } else {
            Ok(Auth::reject())
        }
    }

    async fn exec_request(
        &mut self,
        channel: ChannelId,
        data: &[u8],
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        session.channel_success(channel)?;
        let command = String::from_utf8_lossy(data);

        // `cat > file` 需要先接收 stdin，等 EOF 后再结束。
        if command.contains("cat >") {
            let mut state = self.state.lock().expect("测试状态锁");
            state.upload.clear();
            state.uploading = true;
            return Ok(());
        }
        // `cat` 回显 stdin，用于交互式 stdio 通道测试。
        if command.trim() == "cat" {
            self.state.lock().expect("测试状态锁").echoing = true;
            return Ok(());
        }

        let (stdout, exit_code) = if command.contains("uname -s") {
            ("Linux\nx86_64\n".to_owned(), 0)
        } else if command.contains("test -d") || command.contains("test -e") {
            let exists = !command.contains("/missing");
            (String::new(), if exists { 0 } else { 1 })
        } else if command.contains("printf '%s' \"$HOME\"") {
            ("/home/tester".to_owned(), 0)
        } else if command.contains("mkdir -p")
            || command.contains("chmod 755")
            || command.contains("rm -f")
        {
            (String::new(), 0)
        } else if command.contains("--version") {
            (
                "aetherd 0.1.1 (protocol 2026-12-09; core 0.1.1)\n".to_owned(),
                0,
            )
        } else if command.contains("ls -A1p") {
            ("src/\nREADME.md\n".to_owned(), 0)
        } else if command.contains("head -c") {
            ("file-body".to_owned(), 0)
        } else {
            (format!("prompt: {command}"), 0)
        };

        session.data(channel, stdout.into_bytes())?;
        session.exit_status_request(channel, exit_code)?;
        session.eof(channel)?;
        session.close(channel)?;
        Ok(())
    }

    async fn data(
        &mut self,
        channel: ChannelId,
        data: &[u8],
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        let (uploading, echoing) = {
            let state = self.state.lock().expect("测试状态锁");
            (state.uploading, state.echoing)
        };
        if uploading {
            self.state
                .lock()
                .expect("测试状态锁")
                .upload
                .extend_from_slice(data);
        }
        if echoing {
            session.data(channel, data.to_vec())?;
        }
        Ok(())
    }

    async fn channel_eof(
        &mut self,
        channel: ChannelId,
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        let (uploading, echoing) = {
            let state = self.state.lock().expect("测试状态锁");
            (state.uploading, state.echoing)
        };
        if !uploading && !echoing {
            return Ok(());
        }
        {
            let mut state = self.state.lock().expect("测试状态锁");
            state.uploading = false;
            state.echoing = false;
        }
        session.exit_status_request(channel, 0)?;
        session.eof(channel)?;
        session.close(channel)?;
        Ok(())
    }
}

async fn spawn_server(host_key: PrivateKey) -> (u16, Arc<Mutex<TestState>>) {
    let listener = TcpListener::bind(("127.0.0.1", 0))
        .await
        .expect("绑定本地端口");
    let port = listener.local_addr().expect("本地地址").port();
    let config = Arc::new(Config {
        keys: vec![host_key],
        auth_rejection_time: Duration::from_millis(0),
        auth_rejection_time_initial: Some(Duration::from_millis(0)),
        inactivity_timeout: Some(Duration::from_secs(30)),
        ..Default::default()
    });
    let state = Arc::new(Mutex::new(TestState::default()));
    let mut server = TestServer {
        state: state.clone(),
    };
    tokio::spawn(async move {
        let _ = server.run_on_socket(config, &listener).await;
    });
    (port, state)
}

fn host_key() -> PrivateKey {
    PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).expect("生成测试主机密钥")
}

fn target(port: u16, password: &str) -> SshTarget {
    SshTarget::new(
        "127.0.0.1",
        port,
        "tester",
        SshAuth::Password(password.to_owned()),
    )
}

async fn known_hosts() -> (tempfile::TempDir, Arc<FileKnownHosts>) {
    let directory = tempfile::tempdir().expect("临时目录");
    let store = FileKnownHosts::open(directory.path().join("known_hosts"), HostKeyPolicy::Tofu)
        .expect("主机密钥存储");
    (directory, Arc::new(store))
}

#[tokio::test]
async fn connects_probes_and_runs_commands() {
    let (port, _state) = spawn_server(host_key()).await;
    let (_directory, known_hosts) = known_hosts().await;

    let session = SshSession::connect(target(port, "secret"), known_hosts.clone())
        .await
        .expect("连接应成功");

    let platform = session.probe_platform().await.expect("探测平台");
    assert_eq!(platform.os, RemoteOs::Linux);
    assert_eq!(platform.arch, RemoteArch::X86_64);
    assert_eq!(known_hosts.len(), 1, "TOFU 应登记主机密钥");

    let output = session.exec_script("echo hi").await.expect("执行命令");
    assert!(output.success());
    assert_eq!(output.stdout_text(), "prompt: sh -lc 'echo hi'");

    let output = session
        .exec_in_dir("/srv/app", "pwd")
        .await
        .expect("在工作区目录执行");
    assert!(output.stdout_text().contains("/srv/app"));

    let entries = session.list_dir("/srv/app").await.expect("列目录");
    assert_eq!(entries.len(), 2);
    assert!(entries
        .iter()
        .any(|entry| entry.name == "src" && entry.is_dir));
    assert!(entries
        .iter()
        .any(|entry| entry.name == "README.md" && !entry.is_dir));

    let body = session
        .read_file("/srv/app/README.md", 1024)
        .await
        .expect("读取文件");
    assert_eq!(body, b"file-body");

    session.close().await.expect("关闭会话");
}

#[tokio::test]
async fn rejects_wrong_password() {
    let (port, _state) = spawn_server(host_key()).await;
    let (_directory, known_hosts) = known_hosts().await;

    let result = SshSession::connect(target(port, "wrong"), known_hosts).await;
    assert!(matches!(result, Err(SshError::AuthFailed)));
}

#[tokio::test]
async fn strict_policy_rejects_unknown_host() {
    let (port, _state) = spawn_server(host_key()).await;
    let directory = tempfile::tempdir().expect("临时目录");
    let known_hosts = Arc::new(
        FileKnownHosts::open(directory.path().join("known_hosts"), HostKeyPolicy::Strict)
            .expect("主机密钥存储"),
    );

    let result = SshSession::connect(target(port, "secret"), known_hosts).await;
    assert!(matches!(result, Err(SshError::HostKey(_))));
}

#[tokio::test]
async fn read_file_enforces_limit() {
    let (port, _state) = spawn_server(host_key()).await;
    let (_directory, known_hosts) = known_hosts().await;

    let session = SshSession::connect(target(port, "secret"), known_hosts)
        .await
        .expect("连接应成功");
    session.probe_platform().await.expect("探测平台");

    let result = session.read_file("/srv/app/README.md", 4).await;
    assert!(matches!(result, Err(SshError::OutputTooLarge { .. })));
}

#[tokio::test]
async fn workspace_lists_reads_and_runs_inside_root() {
    let (port, _state) = spawn_server(host_key()).await;
    let (_directory, known_hosts) = known_hosts().await;

    let workspace = SshWorkspace::open(target(port, "secret"), known_hosts, "/srv/app")
        .await
        .expect("打开工作区");
    assert_eq!(workspace.root(), "/srv/app");

    let entries = workspace.list("").await.expect("列根目录");
    assert!(entries.iter().any(|entry| entry.name == "README.md"));

    let body = workspace
        .read("README.md", 1024)
        .await
        .expect("读工作区文件");
    assert_eq!(body, b"file-body");

    let output = workspace.run("pwd").await.expect("工作区执行");
    assert!(output.stdout_text().contains("/srv/app"));

    assert!(workspace.list("../etc").await.is_err());
    assert!(workspace.read("/etc/passwd", 1024).await.is_err());

    workspace.close().await.expect("关闭工作区");
}

#[tokio::test]
async fn workspace_rejects_missing_root() {
    let (port, _state) = spawn_server(host_key()).await;
    let (_directory, known_hosts) = known_hosts().await;

    let result = SshWorkspace::open(target(port, "secret"), known_hosts, "/missing").await;
    assert!(matches!(result, Err(SshError::WorkspaceNotFound(_))));
}

#[tokio::test]
async fn interactive_process_round_trips_stdio() {
    let (port, _state) = spawn_server(host_key()).await;
    let (_directory, known_hosts) = known_hosts().await;

    let session = SshSession::connect(target(port, "secret"), known_hosts)
        .await
        .expect("连接应成功");

    let mut process = session.open_process("cat").await.expect("打开交互进程");
    process.write(b"hello ").await.expect("写 stdin");
    process.write(b"world").await.expect("写 stdin");
    process.close_stdin().await.expect("关闭 stdin");

    let mut stdout = Vec::new();
    let mut exit_code = None;
    while let Some(event) = process.next().await.expect("读取事件") {
        match event {
            RemoteProcessEvent::Stdout(data) => stdout.extend(data),
            RemoteProcessEvent::ExitStatus(code) => exit_code = Some(code),
            RemoteProcessEvent::Stderr(_) => {}
        }
    }
    assert_eq!(stdout, b"hello world");
    assert_eq!(exit_code, Some(0));
}

#[tokio::test]
async fn installs_remote_runtime_and_verifies_version() {
    let (port, state) = spawn_server(host_key()).await;
    let (_directory, known_hosts) = known_hosts().await;

    let session = SshSession::connect(target(port, "secret"), known_hosts)
        .await
        .expect("连接应成功");

    let runtime = session
        .install_runtime(&RuntimeArtifact {
            version: "0.1.1",
            os: RemoteOs::Linux,
            arch: RemoteArch::X86_64,
            bytes: b"fake-binary",
        })
        .await
        .expect("安装运行时");

    assert_eq!(
        runtime.path,
        "/home/tester/.aether/ssh-runtime/0.1.1/aetherd"
    );
    assert_eq!(runtime.version, "0.1.1");
    assert_eq!(
        runtime.stdio_command(),
        "'/home/tester/.aether/ssh-runtime/0.1.1/aetherd' --stdio"
    );
    assert_eq!(state.lock().expect("测试状态锁").upload, b"fake-binary");
}

#[tokio::test]
async fn rejects_runtime_version_mismatch() {
    let (port, _state) = spawn_server(host_key()).await;
    let (_directory, known_hosts) = known_hosts().await;

    let session = SshSession::connect(target(port, "secret"), known_hosts)
        .await
        .expect("连接应成功");

    let result = session
        .install_runtime(&RuntimeArtifact {
            version: "0.2.0",
            os: RemoteOs::Linux,
            arch: RemoteArch::X86_64,
            bytes: b"fake-binary",
        })
        .await;
    assert!(matches!(
        result,
        Err(SshError::RuntimeVersionMismatch { .. })
    ));
}
