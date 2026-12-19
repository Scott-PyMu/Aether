//! ADR-047 Bot 运行位置（本机 / 服务器）：`session_create` 服务器工作区选择/校验回归。
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::sync::Arc;

use aether_app::bot_control::BotControl;
use aether_app::core_health::{boot_core_full, CoreBoot, StaticRuntimeSummaries};
use aether_app::ipc::backend::{IpcBackend, NotImplementedBackend};
use aether_app::ipc::dto::{BotSaveRequest, SessionCreateRequest, SSH_SERVERS_KEY};
use aether_app::runtime_control::{boot_supervisor, mock_spec};
use aether_app::session_backend::SessionBackend;
use aether_app::ssh_control::StoredSshServer;
use aether_control::{
    ExecutorFuture, ExecutorOutcome, LifecycleConfig, RunExecutor, RunRequest, SessionManager,
    SystemClock,
};
use aether_core::{Workspace, WorkspaceId, WorkspaceSsh, WorkspaceSshAuthKind, WorkspaceTransport};
use aether_store::{ReadPool, StoreCommand, WriteQueue};
use serde_json::{json, Value};
use tempfile::TempDir;

struct StubExecutor;

impl RunExecutor for StubExecutor {
    fn execute(&self, request: RunRequest) -> ExecutorFuture<'_> {
        Box::pin(async move {
            request.cancel.cancelled().await;
            ExecutorOutcome::Cancelled {
                reason: Some("stub".to_owned()),
            }
        })
    }
}

struct Harness {
    #[allow(dead_code)]
    dir: TempDir,
    runtime: tokio::runtime::Runtime,
    #[allow(dead_code)]
    slot: Arc<aether_app::shutdown::StorageSlot>,
    reads: ReadPool,
    write: WriteQueue,
    backend: Arc<dyn IpcBackend>,
}

fn harness() -> Harness {
    let dir = TempDir::new().expect("temp dir");
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");
    let handle = runtime.handle().clone();
    let CoreBoot {
        storage: slot,
        reads,
        write,
        pipeline,
        ..
    } = boot_core_full(
        dir.path(),
        &handle,
        Arc::new(StaticRuntimeSummaries::unwired()),
    )
    .expect("boot core");
    let supervisor = Arc::new(
        boot_supervisor(
            vec![mock_spec("mock", "definitely-missing-adapter-binary")],
            Some(&dir.path().join("adapters.json")),
        )
        .expect("supervisor"),
    );
    let manager = SessionManager::new(
        LifecycleConfig::default(),
        Arc::new(SystemClock),
        write.clone(),
        reads.clone(),
        pipeline,
        Arc::new(StubExecutor),
    );
    let bots = BotControl::new(
        reads.clone(),
        write.clone(),
        dir.path().join("data"),
        handle.clone(),
    );
    let backend: Arc<dyn IpcBackend> = Arc::new(
        SessionBackend::new(
            Arc::new(NotImplementedBackend),
            Some(manager),
            None,
            Some(reads.clone()),
            Some(supervisor),
            handle,
        )
        .with_data_dir(dir.path())
        .with_workspace_store(write.clone())
        .with_bots(bots),
    );
    Harness {
        dir,
        runtime,
        slot,
        reads,
        write,
        backend,
    }
}

fn server(
    server_id: &str,
    name: &str,
    host: &str,
    port: u16,
    username: &str,
) -> StoredSshServer {
    StoredSshServer {
        server_id: server_id.to_owned(),
        name: name.to_owned(),
        host: host.to_owned(),
        port,
        username: username.to_owned(),
        auth_kind: WorkspaceSshAuthKind::PrivateKey,
        credential_ref: None,
        key_path: Some("~/.ssh/id_ed25519".to_owned()),
        host_key_policy: "tofu".to_owned(),
        host_key_fingerprint: None,
        remote_os: Some("linux".to_owned()),
        remote_arch: Some("x86_64".to_owned()),
        runtime_version: Some("0.1.1".to_owned()),
        last_status: Some("reachable".to_owned()),
        last_error: None,
        created_at: 1,
        updated_at: 1,
    }
}

fn local_workspace(id: &str, name: &str) -> Workspace {
    Workspace::local(WorkspaceId::new(id).unwrap(), name, "C:/work", 1, 1)
}

fn ssh_workspace(
    id: &str,
    name: &str,
    root_path: &str,
    host: &str,
    port: u16,
    username: &str,
) -> Workspace {
    Workspace {
        id: WorkspaceId::new(id).unwrap(),
        name: name.to_owned(),
        root_path: root_path.to_owned(),
        memory_files: Vec::new(),
        transport: WorkspaceTransport::Ssh,
        ssh: Some(WorkspaceSsh {
            host: host.to_owned(),
            port,
            username: username.to_owned(),
            auth_kind: WorkspaceSshAuthKind::PrivateKey,
            credential_ref: None,
            key_path: Some("~/.ssh/id_ed25519".to_owned()),
            host_key_fingerprint: None,
            remote_os: Some("linux".to_owned()),
            remote_arch: Some("x86_64".to_owned()),
            runtime_version: None,
            last_status: Some("reachable".to_owned()),
            last_error: None,
        }),
        created_at: 1,
        updated_at: 1,
    }
}

fn seed_servers(h: &Harness, servers: &[StoredSshServer]) {
    h.runtime
        .block_on(h.write.execute(StoreCommand::UpsertSetting {
            key: SSH_SERVERS_KEY.to_owned(),
            value: serde_json::to_string(servers).unwrap(),
            updated_at: 1,
        }))
        .unwrap();
}

fn seed_workspace(h: &Harness, workspace: Workspace) {
    h.runtime
        .block_on(h.write.execute(StoreCommand::UpsertWorkspace { workspace }))
        .unwrap();
}

fn save_bot(h: &Harness, name: &str, target: &str, server_id: Option<&str>) -> String {
    h.backend
        .bot_save(&BotSaveRequest {
            bot_id: None,
            name: name.to_owned(),
            description: Some("desc".to_owned()),
            avatar_ref: None,
            runtime_id: "mock".to_owned(),
            execution_target: Some(target.to_owned()),
            execution_server_id: server_id.map(str::to_owned),
            model_id: None,
            thinking_depth: None,
            model_fallback: None,
            system_prompt: Some("prompt".to_owned()),
            permission: None,
            tool_allowlist: Some(vec!["fs.read".to_owned()]),
            delegate_limit: None,
            accepts_from: None,
            memory_enabled: Some(true),
        })
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned()
}

fn create_session(
    h: &Harness,
    bot_id: &str,
    workspace_id: Option<&str>,
) -> Result<Value, aether_app::ipc::error::IpcError> {
    h.backend.session_create(&SessionCreateRequest {
        runtime_id: None,
        title: "bot session".to_owned(),
        workspace_id: workspace_id.map(str::to_owned),
        model: None,
        provider_id: None,
        thinking_depth: None,
        // ADR-048 扩展中心 D-048-5：省略档位默认全权并要求绑定工作区；本用例验证 Bot 目标选择，显式使用受限档位。
        permission_mode: Some("workspace_write".to_owned()),
        preset_id: None,
        bot_id: Some(bot_id.to_owned()),
        allowed_bots: None,
        auto_title: Some(false),
    })
}

#[test]
fn server_target_selects_server_workspace_and_rejects_mismatch_or_missing() {
    let h = harness();
    let server_id = "01J0000000000000000000S901";
    let other_server_id = "01J0000000000000000000S902";
    let empty_server_id = "01J0000000000000000000S903";
    let local_id = "01J0000000000000000000W901";
    let remote_id = "01J0000000000000000000W902";
    let other_remote_id = "01J0000000000000000000W903";
    seed_servers(
        &h,
        &[
            server(server_id, "remote", "10.0.0.1", 22, "dev"),
            server(other_server_id, "other", "10.0.0.2", 2222, "ops"),
            server(empty_server_id, "empty", "10.0.0.3", 22, "dev"),
        ],
    );
    seed_workspace(&h, local_workspace(local_id, "local"));
    seed_workspace(
        &h,
        ssh_workspace(remote_id, "remote", "/srv/code", "10.0.0.1", 22, "dev"),
    );
    seed_workspace(
        &h,
        ssh_workspace(
            other_remote_id,
            "other",
            "/srv/ops",
            "10.0.0.2",
            2222,
            "ops",
        ),
    );

    let bot_id = save_bot(&h, "固定服务器 Bot", "server", Some(server_id));

    // 显式传入本机或其他服务器的工作区：拒绝。
    for requested in [local_id, other_remote_id] {
        let error = create_session(&h, &bot_id, Some(requested)).unwrap_err();
        assert_eq!(error.code.as_str(), "invalid_value");
        assert!(error.message.contains("绑定服务器"), "{}", error.message);
    }

    // 显式传入该服务器下的工作区：通过目标校验（未配置 executor → 只到远端准备阶段）。
    let error = create_session(&h, &bot_id, Some(remote_id)).unwrap_err();
    assert_eq!(error.code.as_str(), "core_not_ready");
    assert!(error.message.contains("执行器未接线"), "{}", error.message);

    // 未传 workspace_id：自动选该服务器下工作区（同样到达远端准备阶段）。
    let error = create_session(&h, &bot_id, None).unwrap_err();
    assert_eq!(error.code.as_str(), "core_not_ready");
    assert!(error.message.contains("执行器未接线"), "{}", error.message);

    // 服务器下没有工作区：明确报错。
    let empty_bot = save_bot(&h, "空服务器 Bot", "server", Some(empty_server_id));
    let error = create_session(&h, &empty_bot, None).unwrap_err();
    assert_eq!(error.code.as_str(), "invalid_value");
    assert!(error.message.contains("没有可用工作区"), "{}", error.message);

    // 服务器在 Bot 保存后被删除（直接写库模拟悬空引用）：明确报错。
    let bot_id_typed = aether_core::BotId::new(bot_id.clone()).unwrap();
    let mut stale_bot = h
        .runtime
        .block_on(h.reads.bot(&bot_id_typed))
        .unwrap()
        .expect("saved bot");
    stale_bot.execution_server_id = Some("01J0000000000000000000S999".to_owned());
    h.runtime
        .block_on(h.write.execute(StoreCommand::UpdateBot { bot: stale_bot }))
        .unwrap();
    let error = create_session(&h, &bot_id, None).unwrap_err();
    assert_eq!(error.code.as_str(), "invalid_value");
    assert!(
        error.message.contains("绑定的服务器不存在"),
        "{}",
        error.message
    );
}

#[test]
fn local_target_rejects_ssh_workspace_but_allows_local() {
    let h = harness();
    let server_id = "01J0000000000000000000S911";
    let ssh_id = "01J0000000000000000000W911";
    let local_id = "01J0000000000000000000W912";
    seed_servers(&h, &[server(server_id, "remote", "10.0.0.1", 22, "dev")]);
    seed_workspace(
        &h,
        ssh_workspace(ssh_id, "remote", "/srv/code", "10.0.0.1", 22, "dev"),
    );
    seed_workspace(&h, local_workspace(local_id, "local"));

    let local_bot = save_bot(&h, "本机 Bot", "local", None);
    let created = create_session(&h, &local_bot, None).expect("local session");
    assert!(created.get("workspace_id").is_none_or(Value::is_null));
    let local_created = create_session(&h, &local_bot, Some(local_id)).expect("local workspace");
    assert_eq!(local_created["workspace_id"], json!(local_id));
    let error = create_session(&h, &local_bot, Some(ssh_id)).unwrap_err();
    assert_eq!(error.code.as_str(), "invalid_value");
    assert!(error.message.contains("固定在本机"), "{}", error.message);
}
