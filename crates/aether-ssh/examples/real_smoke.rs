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

    if let Ok(command) = std::env::var("AETHER_SSH_SMOKE_COMMAND") {
        let output = session
            .exec_raw(&command, Duration::from_secs(600), 1024 * 1024)
            .await?;
        println!(
            "COMMAND exit={:?}\n{}\n[stderr]\n{}",
            output.exit_code,
            output.stdout_text(),
            output.stderr_text()
        );
        session.close().await?;
        let _ = std::fs::remove_dir_all(&dir);
        return Ok(());
    }

    for command in [
        "uname -a",
        "id",
        "bash -lc 'echo PATH=$PATH; command -v claude || true; command -v codex || true; command -v dsh || true; command -v bun || true'",
        "bash -lc 'claude --version 2>&1 || true; codex --version 2>&1 || true; dsh --version 2>&1 || true'",
        "npm root -g",
        "bash -lc 'ls -la ~/.local/bin /usr/local/bin 2>/dev/null | grep -E \"claude|codex|dsh\" || true'",
        "ls -la /data2/pymu/.npm-global/lib/node_modules /data2/pymu/.npm-global/bin 2>/dev/null || true",
        "find /data2/pymu -maxdepth 6 \\( -name claude -o -name codex -o -name dsh \\) 2>/dev/null | head -30",
        "find /usr/local /opt -maxdepth 5 \\( -name claude -o -name codex -o -name dsh \\) 2>/dev/null | head -30",
        "ls -la /data2/pymu/.nxm_codeformat/bin 2>/dev/null || true",
        "bash -lc 'export PATH=$HOME/.npm-global/bin:$PATH; command -v claude codex dsh; claude --version 2>&1 | head -3; codex --version 2>&1 | head -3; dsh --version 2>&1 | head -3'",
        "file /data2/pymu/.npm-global/lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe 2>/dev/null || true",
        "ls -la /data2/pymu/.npm-global/lib/node_modules/@anthropic-ai/claude-code/bin/ 2>/dev/null || true",
        "bash -lc 'export PATH=$HOME/.npm-global/bin:$PATH; ls -la $(command -v claude) $(command -v codex) $(command -v dsh)'",
        "bash -lc 'command -v curl || true; command -v wget || true; curl -I -m 10 https://nodejs.org/dist/v20.18.1/ 2>&1 | head -5 || true'",
        "node --version",
        "head -40 /data2/pymu/.npm-global/lib/node_modules/@openai/codex/package.json",
        "head -40 /data2/pymu/.npm-global/lib/node_modules/@deepseek-ai/dsh/package.json",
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
        let size_output = session
            .exec_raw(
                &format!("wc -c < {} 2>/dev/null || true", shell_quote(&remote)),
                Duration::from_secs(20),
                4096,
            )
            .await?;
        let remote_size = size_output
            .stdout_text()
            .trim()
            .parse::<usize>()
            .unwrap_or(0);
        if remote_size == bytes.len() {
            println!("REUSED {remote} bytes={remote_size}");
        } else {
            session
                .upload_file_with_timeout(&remote, &bytes, Duration::from_secs(600))
                .await?;
        }
        session.chmod_executable(&remote).await?;
        let digest = session
            .exec_raw(
                &format!("sha256sum {}", shell_quote(&remote)),
                Duration::from_secs(30),
                4096,
            )
            .await?;
        println!("UPLOADED {remote}\n{}", digest.stdout_text().trim_end());

        let adapter =
            std::env::var("AETHER_SSH_SMOKE_ADAPTER").unwrap_or_else(|_| "mock".to_owned());
        let command = posix_command(&format!(
            "cd /tmp && export PATH=\"$HOME/.local/node20/bin:$HOME/.local/node22/bin:$HOME/.npm-global/bin:$PATH\" && export AETHER_DSH_NODE=\"$HOME/.local/node22/bin/node\" && exec {} --adapter {}",
            shell_quote(&remote),
            shell_quote(&adapter)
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

        if adapter != "mock" {
            let mut create_stdout = Vec::new();
            process
                .write(b"{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"session.create\",\"params\":{\"title\":\"smoke\",\"workspace\":\"/tmp\"}}\n")
                .await?;
            let mut create_exit = None;
            loop {
                match tokio::time::timeout(Duration::from_secs(180), process.next()).await {
                    Ok(Ok(Some(RemoteProcessEvent::Stdout(data)))) => {
                        create_stdout.extend_from_slice(&data);
                        if String::from_utf8_lossy(&create_stdout).contains("\"id\":2") {
                            break;
                        }
                    }
                    Ok(Ok(Some(RemoteProcessEvent::Stderr(data)))) => {
                        eprintln!("[session.create stderr] {}", String::from_utf8_lossy(&data));
                    }
                    Ok(Ok(Some(RemoteProcessEvent::ExitStatus(code)))) => {
                        create_exit = Some(code);
                        break;
                    }
                    Ok(Ok(None)) => break,
                    Ok(Err(error)) => return Err(error.into()),
                    Err(_) => {
                        println!("SESSION_CREATE_TIMEOUT");
                        break;
                    }
                }
            }
            println!(
                "SESSION_CREATE exit={create_exit:?}\n{}",
                String::from_utf8_lossy(&create_stdout)
            );
        }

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
