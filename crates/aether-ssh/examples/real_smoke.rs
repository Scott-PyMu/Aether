//! 真实 SSH 冒烟（临时示例；凭据只从环境变量读取，不落盘、不打印）。
//!
//! 用法：
//!   AETHER_SSH_HOST=... AETHER_SSH_USER=... AETHER_SSH_PASSWORD=... \
//!   cargo run -p aether-ssh --example real_smoke

use std::sync::Arc;
use std::time::Duration;

use aether_ssh::{
    posix_command, shell_quote, FileKnownHosts, HostKeyPolicy, RemoteProcessEvent, SshAuth,
    SshSession, SshTarget,
};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let host = required("AETHER_SSH_HOST")?;
    let user = required("AETHER_SSH_USER")?;
    let password = required("AETHER_SSH_PASSWORD")?;
    let port: u16 = std::env::var("AETHER_SSH_PORT")
        .ok()
        .and_then(|value| value.parse().ok())
        .unwrap_or(22);
    let root = std::env::var("AETHER_SSH_ROOT").unwrap_or_else(|_| "/tmp".to_owned());

    let dir = std::env::temp_dir().join(format!("aether-real-smoke-{}", std::process::id()));
    std::fs::create_dir_all(&dir)?;
    let known_hosts = Arc::new(FileKnownHosts::open(
        dir.join("known_hosts"),
        HostKeyPolicy::Tofu,
    )?);

    let target = SshTarget::new(
        host.clone(),
        port,
        user.clone(),
        SshAuth::Password(password),
    );
    let session = SshSession::connect(target, known_hosts.clone()).await?;
    let platform = session.probe_platform().await?;
    println!(
        "PLATFORM os={:?} arch={:?} raw_os={} raw_arch={}",
        platform.os, platform.arch, platform.raw_os, platform.raw_arch
    );
    println!("FINGERPRINT {:?}", known_hosts.fingerprint(&host, port));
    println!("HOME {}", session.home_dir().await?);
    let exists = session.remote_directory_exists(&root).await?;
    println!("ROOT {root} exists={exists}");

    for command in [
        "uname -a",
        "id",
        "command -v claude || true",
        "command -v codex || true",
        "command -v dsh || true",
        "command -v bun || true",
        "command -v node || true",
        "command -v npm || true",
        "command -v aether-adapter-host || true",
        "command -v sha256sum || command -v shasum || true",
    ] {
        let output = session
            .exec_raw(command, Duration::from_secs(20), 256 * 1024)
            .await?;
        println!("$ {command}\n{}", output.stdout_text().trim_end());
        let stderr = output.stderr_text();
        if !stderr.trim().is_empty() {
            println!("[stderr] {}", stderr.trim_end());
        }
    }

    let runtime = session
        .exec_raw(
            "ls -la ~/.aether/ssh-runtime 2>/dev/null || true",
            Duration::from_secs(20),
            256 * 1024,
        )
        .await?;
    println!("RUNTIME_DIR\n{}", runtime.stdout_text().trim_end());

    if let Ok(local_host) = std::env::var("AETHER_SSH_SMOKE_HOST") {
        let bytes = std::fs::read(&local_host)?;
        let home = session.home_dir().await?;
        let directory = format!("{}/.aether/ssh-runtime/smoke", home.trim_end_matches('/'));
        let remote = format!("{directory}/aether-adapter-host");
        session.mkdir_all(&directory).await?;
        session.upload_file(&remote, &bytes).await?;
        session.chmod_executable(&remote).await?;
        let digest = session
            .exec_raw(
                &format!("sha256sum {}", shell_quote(&remote)),
                Duration::from_secs(30),
                4096,
            )
            .await?;
        println!("UPLOADED {remote}\n{}", digest.stdout_text().trim_end());

        let command = posix_command(&format!(
            "cd /tmp && exec {} --adapter mock",
            shell_quote(&remote)
        ));
        let mut process = session.open_process(&command).await?;
        process
            .write(b"{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"initialize\",\"params\":{}}\n")
            .await?;
        let mut stdout = Vec::new();
        let mut exit_code = None;
        loop {
            match tokio::time::timeout(Duration::from_secs(30), process.next()).await {
                Ok(Ok(Some(RemoteProcessEvent::Stdout(data)))) => {
                    stdout.extend_from_slice(&data);
                    if String::from_utf8_lossy(&stdout).contains("\"id\":1") {
                        break;
                    }
                }
                Ok(Ok(Some(RemoteProcessEvent::Stderr(data)))) => {
                    eprintln!("[adapter stderr] {}", String::from_utf8_lossy(&data));
                }
                Ok(Ok(Some(RemoteProcessEvent::ExitStatus(code)))) => {
                    exit_code = Some(code);
                    break;
                }
                Ok(Ok(None)) => break,
                Ok(Err(error)) => return Err(error.into()),
                Err(_) => {
                    println!("ADAPTER_TIMEOUT");
                    break;
                }
            }
        }
        println!(
            "ADAPTER_RESPONSE exit={exit_code:?}\n{}",
            String::from_utf8_lossy(&stdout)
        );
        let _ = process.close_stdin().await;
        let _ = process.wait().await;
    }

    session.close().await?;
    let _ = std::fs::remove_dir_all(&dir);
    Ok(())
}

fn required(name: &str) -> Result<String, Box<dyn std::error::Error>> {
    std::env::var(name).map_err(|_| format!("缺少环境变量 {name}").into())
}
