//! Server-first SSH workspace flow regression tests.
//!
//! Covers the storage/registry side without a real network connection:
//! public listing (no credential refs), delete guards against linked workspaces,
//! duplicate/identity-edit guards on save, and missing-server errors.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::sync::Arc;

use aether_app::ipc::backend::{IpcBackend, NotImplementedBackend};
use aether_app::ipc::dto::{
    SshServerIdRequest, SshServerListDirRequest, SshServerListRequest, SshServerSaveRequest,
    SshServerWorkspaceAddRequest, WorkspaceDeleteRequest, WorkspaceSshAuthRequest,
};
use aether_app::ipc::error::IpcErrorCode;
use aether_app::session_backend::SessionBackend;
use aether_app::ssh_control::{SshControl, StoredSshServer};
use aether_core::{Workspace, WorkspaceId, WorkspaceSsh, WorkspaceSshAuthKind, WorkspaceTransport};
use aether_security::{KeychainRef, SecretError, SecretStore, SecretValue, SecurityLevel};
use aether_store::{ReadPool, StoreCommand, StoreRuntime, WriteQueue, WriteQueueConfig};
use serde_json::json;
use tempfile::TempDir;

#[derive(Default)]
struct MemorySecrets {
    values: std::sync::Mutex<std::collections::HashMap<String, String>>,
}

impl SecretStore for MemorySecrets {
    fn level(&self) -> SecurityLevel {
        SecurityLevel::OsKeychain
    }
    fn get(&self, reference: &KeychainRef) -> Result<SecretValue, SecretError> {
        self.values
            .lock()
            .map_err(|_| SecretError::NotFound {
                reference: reference.clone(),
            })?
            .get(&reference.to_uri())
            .map(|value| SecretValue::new(value.clone()))
            .ok_or_else(|| SecretError::NotFound {
                reference: reference.clone(),
            })
    }
    fn set(&self, reference: &KeychainRef, value: &SecretValue) -> Result<(), SecretError> {
        self.values
            .lock()
            .map_err(|_| SecretError::NotFound {
                reference: reference.clone(),
            })?
            .insert(reference.to_uri(), value.expose().to_owned());
        Ok(())
    }
    fn delete(&self, reference: &KeychainRef) -> Result<(), SecretError> {
        self.values
            .lock()
            .map_err(|_| SecretError::NotFound {
                reference: reference.clone(),
            })?
            .remove(&reference.to_uri())
            .map(|_| ())
            .ok_or_else(|| SecretError::NotFound {
                reference: reference.clone(),
            })
    }
}

struct Harness {
    #[allow(dead_code)]
    dir: TempDir,
    #[allow(dead_code)]
    storage: StoreRuntime,
    runtime: tokio::runtime::Runtime,
    reads: ReadPool,
    write: WriteQueue,
    secrets: Arc<MemorySecrets>,
    backend: Arc<dyn IpcBackend>,
}

fn harness() -> Harness {
    let dir = TempDir::new().expect("temp dir");
    let runtime = tokio::runtime::Runtime::new().expect("tokio runtime");
    let storage = StoreRuntime::open(
        dir.path().join("aether.db"),
        WriteQueueConfig::default(),
        runtime.handle(),
    )
    .expect("store runtime");
    let reads = storage.reads().clone();
    let write = storage.queue().clone();
    let secrets = Arc::new(MemorySecrets::default());
    let ssh = SshControl::new(
        Some(Arc::clone(&secrets) as Arc<dyn SecretStore>),
        dir.path(),
        None,
        None,
        runtime.handle().clone(),
    );
    let backend: Arc<dyn IpcBackend> = Arc::new(
        SessionBackend::new(
            Arc::new(NotImplementedBackend),
            None,
            None,
            Some(reads.clone()),
            None,
            runtime.handle().clone(),
        )
        .with_workspace_store(write.clone())
        .with_ssh(ssh),
    );
    Harness {
        dir,
        storage,
        runtime,
        reads,
        write,
        secrets,
        backend,
    }
}

fn server(id: &str) -> StoredSshServer {
    StoredSshServer {
        server_id: id.to_owned(),
        name: "prod".to_owned(),
        host: "203.0.113.7".to_owned(),
        port: 2222,
        username: "deploy".to_owned(),
        auth_kind: WorkspaceSshAuthKind::Password,
        credential_ref: Some(format!("keychain://aether/ssh-server/{id}")),
        key_path: None,
        host_key_policy: "tofu".to_owned(),
        host_key_fingerprint: Some("SHA256:abc".to_owned()),
        remote_os: Some("linux".to_owned()),
        remote_arch: Some("x86_64".to_owned()),
        runtime_version: Some("0.1.1".to_owned()),
        last_status: Some("reachable".to_owned()),
        last_error: None,
        created_at: 10,
        updated_at: 20,
    }
}

fn seed_servers(harness: &Harness, servers: &[StoredSshServer]) {
    harness
        .runtime
        .block_on(harness.write.execute(StoreCommand::UpsertSetting {
            key: aether_app::ipc::dto::SSH_SERVERS_KEY.to_owned(),
            value: serde_json::to_string(servers).expect("serialize servers"),
            updated_at: 1,
        }))
        .expect("seed servers");
}

fn raw_servers(harness: &Harness) -> String {
    harness
        .runtime
        .block_on(harness.reads.setting(aether_app::ipc::dto::SSH_SERVERS_KEY))
        .expect("read setting")
        .unwrap_or_default()
}

fn linked_workspace(
    server: &StoredSshServer,
    name: &str,
    username: &str,
    root_path: &str,
) -> Workspace {
    Workspace {
        id: WorkspaceId::new(ulid::Ulid::new().to_string()).expect("workspace id"),
        name: name.to_owned(),
        root_path: root_path.to_owned(),
        memory_files: Vec::new(),
        transport: WorkspaceTransport::Ssh,
        ssh: Some(WorkspaceSsh {
            host: server.host.clone(),
            port: server.port,
            username: username.to_owned(),
            auth_kind: server.auth_kind,
            credential_ref: server.credential_ref.clone(),
            key_path: None,
            host_key_fingerprint: server.host_key_fingerprint.clone(),
            remote_os: server.remote_os.clone(),
            remote_arch: server.remote_arch.clone(),
            runtime_version: server.runtime_version.clone(),
            last_status: Some("reachable".to_owned()),
            last_error: None,
        }),
        created_at: 1,
        updated_at: 1,
    }
}

fn seed_workspace(harness: &Harness, workspace: &Workspace) {
    harness
        .runtime
        .block_on(harness.write.execute(StoreCommand::UpsertWorkspace {
            workspace: workspace.clone(),
        }))
        .expect("seed workspace");
}

#[test]
fn ssh_server_list_hides_credentials_and_delete_blocks_while_workspace_references_exist() {
    let h = harness();
    let id = ulid::Ulid::new().to_string();
    let stored = server(&id);
    seed_servers(&h, std::slice::from_ref(&stored));
    let credential_ref = stored.credential_ref.as_deref().unwrap();
    h.secrets
        .set(
            &KeychainRef::parse(credential_ref).unwrap(),
            &SecretValue::new("secret".to_owned()),
        )
        .unwrap();

    let listed = h
        .backend
        .ssh_server_list(&SshServerListRequest {})
        .expect("list servers");
    assert_eq!(listed["servers"].as_array().unwrap().len(), 1);
    let summary = &listed["servers"][0];
    assert_eq!(summary["server_id"], json!(id));
    assert_eq!(summary["name"], json!("prod"));
    assert_eq!(summary["host"], json!("203.0.113.7"));
    assert_eq!(summary["port"], json!(2222));
    assert_eq!(summary["username"], json!("deploy"));
    assert_eq!(summary["auth_kind"], json!("password"));
    assert_eq!(summary["last_status"], json!("reachable"));
    assert!(
        summary.get("credential_ref").is_none(),
        "server summaries must not expose keychain references"
    );

    let linked = linked_workspace(&stored, "app", "deploy", "/srv/app");
    seed_workspace(&h, &linked);

    let blocked = h
        .backend
        .ssh_server_delete(&SshServerIdRequest {
            server_id: id.clone(),
        })
        .expect_err("delete must be blocked while linked workspace exists");
    assert_eq!(blocked.code, IpcErrorCode::InvalidValue);
    assert!(blocked.message.contains("关联"));
    assert_eq!(
        serde_json::from_str::<Vec<StoredSshServer>>(&raw_servers(&h))
            .unwrap()
            .len(),
        1,
        "blocked delete must not mutate settings"
    );
    assert!(h
        .secrets
        .get(&KeychainRef::parse(credential_ref).unwrap())
        .is_ok());

    h.backend
        .workspace_delete(&WorkspaceDeleteRequest {
            workspace_id: linked.id.as_str().to_owned(),
        })
        .expect("delete linked workspace");

    let deleted = h
        .backend
        .ssh_server_delete(&SshServerIdRequest {
            server_id: id.clone(),
        })
        .expect("delete unreferenced server");
    assert_eq!(deleted["server_id"], json!(id));
    assert_eq!(deleted["deleted"], json!(true));
    assert_eq!(raw_servers(&h), "[]");
    assert!(
        h.secrets
            .get(&KeychainRef::parse(credential_ref).unwrap())
            .is_err(),
        "server delete must remove its keychain credential"
    );
}

#[test]
fn ssh_server_delete_matches_workspace_association_by_host_port_and_username() {
    let h = harness();
    let id = ulid::Ulid::new().to_string();
    let stored = server(&id);
    seed_servers(&h, std::slice::from_ref(&stored));
    let other_user = linked_workspace(&stored, "other", "another-user", "/srv/other");
    seed_workspace(&h, &other_user);

    let deleted = h
        .backend
        .ssh_server_delete(&SshServerIdRequest {
            server_id: id.clone(),
        })
        .expect("workspace under another username must not block deletion");
    assert_eq!(deleted["deleted"], json!(true));
    assert_eq!(raw_servers(&h), "[]");
}

#[test]
fn ssh_server_save_rejects_duplicate_identity_and_identity_change_with_linked_workspace() {
    let h = harness();
    let id = ulid::Ulid::new().to_string();
    let stored = server(&id);
    seed_servers(&h, std::slice::from_ref(&stored));
    let linked = linked_workspace(&stored, "app", "deploy", "/srv/app");
    seed_workspace(&h, &linked);
    let before = raw_servers(&h);

    let duplicate = h
        .backend
        .ssh_server_save(&SshServerSaveRequest {
            server_id: None,
            name: "duplicate".to_owned(),
            host: stored.host.clone(),
            port: stored.port,
            username: stored.username.clone(),
            auth: WorkspaceSshAuthRequest {
                kind: "agent".to_owned(),
                password: None,
                key_path: None,
                passphrase: None,
            },
            host_key_policy: "tofu".to_owned(),
        })
        .expect_err("duplicate host/port/username must be rejected");
    assert_eq!(duplicate.code, IpcErrorCode::InvalidValue);
    assert!(duplicate.message.contains("已存在"));

    let identity_edit = h
        .backend
        .ssh_server_save(&SshServerSaveRequest {
            server_id: Some(id.clone()),
            name: stored.name.clone(),
            host: "198.51.100.9".to_owned(),
            port: stored.port,
            username: stored.username.clone(),
            auth: WorkspaceSshAuthRequest {
                kind: "password".to_owned(),
                password: Some("secret".to_owned()),
                key_path: None,
                passphrase: None,
            },
            host_key_policy: "tofu".to_owned(),
        })
        .expect_err("identity change must be blocked while workspace references server");
    assert_eq!(identity_edit.code, IpcErrorCode::InvalidValue);
    assert!(identity_edit.message.contains("关联"));

    let missing_id = ulid::Ulid::new().to_string();
    let missing = h
        .backend
        .ssh_server_save(&SshServerSaveRequest {
            server_id: Some(missing_id),
            name: "missing".to_owned(),
            host: "198.51.100.10".to_owned(),
            port: 22,
            username: "deploy".to_owned(),
            auth: WorkspaceSshAuthRequest {
                kind: "agent".to_owned(),
                password: None,
                key_path: None,
                passphrase: None,
            },
            host_key_policy: "tofu".to_owned(),
        })
        .expect_err("updating a missing server must be rejected");
    assert_eq!(missing.code, IpcErrorCode::InvalidValue);
    assert!(missing.message.contains("不存在"));

    assert_eq!(
        raw_servers(&h),
        before,
        "rejected saves must not mutate registry"
    );
}

#[test]
fn ssh_server_list_dir_rejects_unknown_server() {
    let h = harness();
    let missing = h
        .backend
        .ssh_server_list_dir(&SshServerListDirRequest {
            server_id: ulid::Ulid::new().to_string(),
            path: None,
        })
        .expect_err("unknown server must be rejected before connecting");
    assert_eq!(missing.code, IpcErrorCode::InvalidValue);
    assert!(missing.message.contains("不存在"));
}

#[test]
fn ssh_server_workspace_add_rejects_duplicate_before_connecting() {
    let h = harness();
    let id = ulid::Ulid::new().to_string();
    let stored = server(&id);
    seed_servers(&h, std::slice::from_ref(&stored));
    let linked = linked_workspace(&stored, "app", "deploy", "/srv/app");
    seed_workspace(&h, &linked);

    let duplicate = h
        .backend
        .ssh_server_workspace_add(&SshServerWorkspaceAddRequest {
            server_id: id,
            name: "app-copy".to_owned(),
            root_path: "/srv/app".to_owned(),
        })
        .expect_err("duplicate remote path under the same server must be rejected");
    assert_eq!(duplicate.code, IpcErrorCode::InvalidValue);
    assert!(duplicate.message.contains("已存在工作区"));
}

#[test]
fn ssh_server_workspace_add_rejects_unknown_server() {
    let h = harness();
    let missing = h
        .backend
        .ssh_server_workspace_add(&SshServerWorkspaceAddRequest {
            server_id: ulid::Ulid::new().to_string(),
            name: "app".to_owned(),
            root_path: "/srv/app".to_owned(),
        })
        .expect_err("unknown server must be rejected");
    assert_eq!(missing.code, IpcErrorCode::InvalidValue);
    assert!(missing.message.contains("不存在"));
}
