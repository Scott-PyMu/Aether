//! ADR-047 Bot 模式后端集成回归（WBS T1-1/T1-3/T3-5）。
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::sync::Arc;

use aether_app::bot_control::{BotControl, BotRuntimeProbe};
use aether_app::ipc::dto::{
    BotDeleteRequest, BotDuplicateRequest, BotIdRequest, BotImportRequest, BotMemoryGetRequest,
    BotMemoryUpdateRequest, BotSaveRequest, BotsListRequest, RuntimeListToolsRequest,
};
use aether_app::ssh_control::StoredSshServer;
use aether_app::ipc::dto::SSH_SERVERS_KEY;
use aether_app::ipc::validate::CommandRequest;
use aether_core::WorkspaceSshAuthKind;
use aether_store::{StoreCommand, StoreRuntime, WriteQueueConfig};
use serde_json::json;
use tokio::runtime::Handle;

const BUILTIN: &str = "01J00000000000000000000P03";

struct OnlyClaude;

impl BotRuntimeProbe for OnlyClaude {
    fn runtime_installed(&self, runtime_id: &str) -> bool {
        runtime_id == "claude-code"
    }

    fn runtime_ready(&self, runtime_id: &str) -> bool {
        runtime_id == "claude-code"
    }

    fn model_available(&self, _runtime_id: &str, _model_id: &str) -> bool {
        true
    }
}

fn control(dir: &std::path::Path, runtime: &StoreRuntime) -> BotControl {
    BotControl::new(
        runtime.reads().clone(),
        runtime.queue().clone(),
        dir.join("data"),
        Handle::current(),
    )
}

async fn runtime(dir: &std::path::Path) -> StoreRuntime {
    StoreRuntime::open(
        dir.join("aether.db"),
        WriteQueueConfig::default(),
        &Handle::current(),
    )
    .unwrap()
}

fn save(name: &str) -> BotSaveRequest {
    BotSaveRequest {
        bot_id: None,
        name: name.to_owned(),
        description: Some("desc".to_owned()),
        avatar_ref: None,
        runtime_id: "claude-code".to_owned(),
        execution_target: None,
        execution_server_id: None,
        model_id: None,
        thinking_depth: None,
        model_fallback: None,
        system_prompt: Some("prompt".to_owned()),
        permission: None,
        tool_allowlist: Some(vec!["fs.read".to_owned()]),
        delegate_limit: None,
        accepts_from: None,
        memory_enabled: Some(true),
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn migration_seeds_builtin_bots_and_lifecycle_round_trips() {
    let dir = tempfile::tempdir().unwrap();
    let store = runtime(dir.path()).await;
    let bots = control(dir.path(), &store);

    let listed = bots.bots_list(&BotsListRequest::default()).unwrap();
    let items = listed["bots"].as_array().unwrap();
    assert_eq!(items.len(), 3, "迁移播种 3 个内置 Bot");
    assert!(items.iter().all(|item| item["is_builtin"] == json!(true)));
    let review = items
        .iter()
        .find(|item| item["id"] == json!(BUILTIN))
        .unwrap();
    assert_eq!(review["tool_allowlist"], json!(["fs.read"]));
    assert_eq!(
        review["accepts_from"],
        json!(["general_assistant", "workflow"])
    );

    // 创建
    let created = bots.bot_save(&save("临时 Bot")).unwrap();
    let id = created["id"].as_str().unwrap().to_owned();
    let list = bots.bots_list(&BotsListRequest::default()).unwrap();
    assert_eq!(list["bots"].as_array().unwrap().len(), 4);

    // 更新（内置可编辑）
    let mut update = save("临时 Bot v2");
    update.bot_id = Some(id.clone());
    update.tool_allowlist = Some(vec!["fs.read".to_owned(), "exec".to_owned()]);
    update.thinking_depth = Some(4);
    let updated = bots.bot_save(&update).unwrap();
    assert_eq!(updated["name"], json!("临时 Bot v2"));
    assert_eq!(updated["thinking_depth"], json!(4));
    // 保存后重新读取列表（thinking_depth 文本列兼容）不得丢失 Bot。
    let listed_after_save = bots.bots_list(&BotsListRequest::default()).unwrap();
    let saved_item = listed_after_save["bots"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["id"] == json!(id))
        .expect("saved bot must remain listed");
    assert_eq!(saved_item["thinking_depth"], json!(4));

    // 克隆（不复制记忆；内置标记清除）
    let copy = bots
        .bot_duplicate(&BotDuplicateRequest {
            bot_id: BUILTIN.to_owned(),
            new_name: None,
        })
        .unwrap();
    assert_eq!(copy["is_builtin"], json!(false));
    assert!(copy["name"].as_str().unwrap().contains("克隆"));

    // 归档 → 列表隐藏 → 恢复
    bots.bot_archive(&BotIdRequest { bot_id: id.clone() })
        .unwrap();
    let list = bots.bots_list(&BotsListRequest::default()).unwrap();
    assert_eq!(list["bots"].as_array().unwrap().len(), 4);
    let archived = bots
        .bots_list(&BotsListRequest {
            include_archived: Some(true),
        })
        .unwrap();
    assert!(archived["bots"]
        .as_array()
        .unwrap()
        .iter()
        .any(|item| item["id"] == json!(id) && !item["archived_at"].is_null()));
    bots.bot_restore(&BotIdRequest { bot_id: id.clone() })
        .unwrap();
    let list = bots.bots_list(&BotsListRequest::default()).unwrap();
    assert_eq!(list["bots"].as_array().unwrap().len(), 5);

    // 物理删除：名称确认 + 仅归档后 + 无活跃 Run。
    bots.bot_archive(&BotIdRequest { bot_id: id.clone() })
        .unwrap();
    let error = bots
        .bot_delete(&BotDeleteRequest {
            bot_id: id.clone(),
            confirm_name: "wrong".to_owned(),
        })
        .unwrap_err();
    assert_eq!(error.code.as_str(), "invalid_value");
    assert!(bots.mark_active(&id));
    let error = bots
        .bot_delete(&BotDeleteRequest {
            bot_id: id.clone(),
            confirm_name: "临时 Bot v2".to_owned(),
        })
        .unwrap_err();
    assert_eq!(error.code.as_str(), "runtime_busy");
    bots.mark_inactive(&id);
    bots.bot_delete(&BotDeleteRequest {
        bot_id: id,
        confirm_name: "临时 Bot v2".to_owned(),
    })
    .unwrap();

    // 内置禁止归档/删除。
    let error = bots
        .bot_archive(&BotIdRequest {
            bot_id: BUILTIN.to_owned(),
        })
        .unwrap_err();
    assert_eq!(error.code.as_str(), "builtin_preset_undeletable");

    store.shutdown().await.unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn memory_editor_enforces_capacity_hash_lock_and_undo() {
    let dir = tempfile::tempdir().unwrap();
    let store = runtime(dir.path()).await;
    let bots = control(dir.path(), &store);

    let created = bots.bot_save(&save("记忆 Bot")).unwrap();
    let id = created["id"].as_str().unwrap().to_owned();

    let initial = bots
        .bot_memory_get(&BotMemoryGetRequest { bot_id: id.clone() })
        .unwrap();
    assert_eq!(initial["bytes"], json!(0));
    assert_eq!(initial["limit_bytes"], json!(8192));

    let saved = bots
        .bot_memory_update(&BotMemoryUpdateRequest {
            bot_id: id.clone(),
            content: "## 偏好\n- 使用 thiserror".to_owned(),
            archive: Some(String::new()),
            expected_hash: Some(initial["hash"].as_str().unwrap().to_owned()),
        })
        .unwrap();
    assert_eq!(saved["bytes"], json!("## 偏好\n- 使用 thiserror".len()));

    // 旧哈希冲突
    let error = bots
        .bot_memory_update(&BotMemoryUpdateRequest {
            bot_id: id.clone(),
            content: "stale".to_owned(),
            archive: None,
            expected_hash: Some(initial["hash"].as_str().unwrap().to_owned()),
        })
        .unwrap_err();
    assert_eq!(error.code.as_str(), "invalid_value");
    assert!(error.message.contains("记忆文件已更新"));

    // 8 KiB 上限（DTO 先行拦截；命令层同样拒绝）
    let too_large = "x".repeat(8193);
    let request = BotMemoryUpdateRequest {
        bot_id: id.clone(),
        content: too_large,
        archive: None,
        expected_hash: Some(saved["hash"].as_str().unwrap().to_owned()),
    };
    assert!(request.validate().is_err());

    // 撤销合并前版本
    let undone = bots.bot_memory_undo(&aether_app::ipc::dto::BotMemoryUndoRequest { bot_id: id });
    assert!(undone.is_ok());

    store.shutdown().await.unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn export_import_preview_highlights_risk_and_allows_missing_runtime() {
    let dir = tempfile::tempdir().unwrap();
    let store = runtime(dir.path()).await;
    let bots = control(dir.path(), &store).with_runtime_probe(Arc::new(OnlyClaude));

    let mut create_request = save("导出 Bot");
    create_request.avatar_ref = Some("icon://robot/hexagon/2f6fbf".to_owned());
    let created = bots.bot_save(&create_request).unwrap();
    let id = created["id"].as_str().unwrap().to_owned();
    let exported = bots.bot_export(&BotIdRequest { bot_id: id }).unwrap();
    let file = exported["file_path"].as_str().unwrap().to_owned();
    let content = std::fs::read_to_string(&file).unwrap();
    assert!(content.contains("\"schema_version\": 1"));
    assert!(content.contains("\"avatar_ref\": \"icon://robot/hexagon/2f6fbf\""));
    assert!(!content.contains("memory.md"));
    assert!(!content.contains("api_key"));

    // 构造缺失运行时 + 高危工具的外部 .bot.json。
    let imported_path = dir.path().join("shared.bot.json");
    std::fs::write(
        &imported_path,
        serde_json::to_vec(&json!({
            "schema_version": 1,
            "name": "导出 Bot",
            "description": "shared",
            "avatar_ref": "icon://robot/flower/d97706",
            "runtime_id": "missing-runtime",
            "system_prompt": "hello",
            "tool_allowlist": ["exec", "fs.write"],
            "permission": {"full_access": true}
        }))
        .unwrap(),
    )
    .unwrap();
    let preview = bots
        .bot_import_preview(&BotImportRequest {
            file_path: imported_path.to_string_lossy().to_string(),
        })
        .unwrap();
    assert_eq!(preview["high_risk"]["full_access"], json!(true));
    assert_eq!(preview["high_risk"]["tools"], json!(["exec", "fs.write"]));
    assert_eq!(preview["dependencies"]["runtime_installed"], json!(false));
    assert_eq!(preview["suggested_name"], json!("导出 Bot (导入 1)"));

    let confirmed = bots
        .bot_import_confirm(&BotImportRequest {
            file_path: imported_path.to_string_lossy().to_string(),
        })
        .unwrap();
    assert_eq!(confirmed["renamed"], json!(true));
    let bot = &confirmed["bot"];
    assert_eq!(bot["name"], json!("导出 Bot (导入 1)"));
    assert_eq!(bot["avatar_ref"], json!("icon://robot/flower/d97706"));
    assert_eq!(bot["availability"]["available"], json!(false));
    assert_eq!(
        bot["availability"]["missing_dependencies"],
        json!(["缺失运行时: missing-runtime"])
    );

    // 运行时工具目录：隔离等级与规范化 ID 映射。
    let tools = bots
        .runtime_list_tools(&RuntimeListToolsRequest {
            runtime_id: "codex".to_owned(),
            force_refresh: None,
        })
        .unwrap();
    assert_eq!(tools["isolation_level"], json!("prompt_only"));
    assert!(tools["tools"]
        .as_array()
        .unwrap()
        .iter()
        .any(|tool| tool["canonical_id"] == json!("exec")
            && tool["native_name"] == json!("command_execution")));

    store.shutdown().await.unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn execution_target_round_trips_and_validates_server() {
    let dir = tempfile::tempdir().unwrap();
    let store = runtime(dir.path()).await;
    let bots = control(dir.path(), &store);
    let server_id = "01J0000000000000000000S901";
    let server = StoredSshServer {
        server_id: server_id.to_owned(),
        name: "remote".to_owned(),
        host: "10.0.0.1".to_owned(),
        port: 22,
        username: "dev".to_owned(),
        auth_kind: WorkspaceSshAuthKind::Password,
        credential_ref: None,
        key_path: None,
        host_key_policy: "tofu".to_owned(),
        host_key_fingerprint: None,
        remote_os: Some("linux".to_owned()),
        remote_arch: Some("x86_64".to_owned()),
        runtime_version: Some("0.1.1".to_owned()),
        last_status: Some("reachable".to_owned()),
        last_error: None,
        created_at: 1,
        updated_at: 1,
    };
    store
        .queue()
        .execute(StoreCommand::UpsertSetting {
            key: SSH_SERVERS_KEY.to_owned(),
            value: serde_json::to_string(&vec![server]).unwrap(),
            updated_at: 1,
        })
        .await
        .unwrap();

    let mut remote = save("服务器目标 Bot");
    remote.execution_target = Some("server".to_owned());
    remote.execution_server_id = Some(server_id.to_owned());
    let created = bots.bot_save(&remote).unwrap();
    assert_eq!(created["execution_target"], json!("server"));
    assert_eq!(created["execution_server_id"], json!(server_id));

    // 切回本机时服务器 id 清空；旧客户端不传 target 时保留既有值。
    let mut local = save("服务器目标 Bot");
    local.bot_id = Some(created["id"].as_str().unwrap().to_owned());
    local.execution_target = Some("local".to_owned());
    let updated = bots.bot_save(&local).unwrap();
    assert_eq!(updated["execution_target"], json!("local"));
    assert_eq!(updated["execution_server_id"], json!(null));

    // 旧客户端省略 execution_target 时保留既有目标。
    let mut legacy = save("服务器目标 Bot");
    legacy.bot_id = Some(created["id"].as_str().unwrap().to_owned());
    legacy.execution_target = None;
    let legacy_saved = bots.bot_save(&legacy).unwrap();
    assert_eq!(legacy_saved["execution_target"], json!("local"));

    // 再切回服务器用于导出/导入往返。
    let mut back = save("服务器目标 Bot");
    back.bot_id = Some(created["id"].as_str().unwrap().to_owned());
    back.execution_target = Some("server".to_owned());
    back.execution_server_id = Some(server_id.to_owned());
    let back_saved = bots.bot_save(&back).unwrap();
    assert_eq!(back_saved["execution_target"], json!("server"));

    let mut missing = save("缺失服务器 Bot");
    missing.execution_target = Some("server".to_owned());
    missing.execution_server_id = Some("01J0000000000000000000S999".to_owned());
    let error = bots.bot_save(&missing).unwrap_err();
    assert_eq!(error.code.as_str(), "invalid_value");
    assert!(error.message.contains("目标服务器不存在"));

    // 导出保留目标字段，导入确认后仍绑定同一服务器。
    let exported = bots
        .bot_export(&BotIdRequest {
            bot_id: created["id"].as_str().unwrap().to_owned(),
        })
        .unwrap();
    let content = std::fs::read_to_string(exported["file_path"].as_str().unwrap()).unwrap();
    assert!(content.contains("\"execution_target\": \"server\""));
    assert!(content.contains(server_id));
    let imported = bots
        .bot_import_confirm(&BotImportRequest {
            file_path: exported["file_path"].as_str().unwrap().to_owned(),
        })
        .unwrap();
    assert_eq!(imported["bot"]["execution_target"], json!("server"));
    assert_eq!(imported["bot"]["execution_server_id"], json!(server_id));

    store.shutdown().await.unwrap();
}

#[test]
fn bot_save_validation_rejects_invalid_runtime_and_capacity() {
    let mut request = save("x");
    request.runtime_id = "bad id".to_owned();
    assert!(request.validate().is_err());

    let mut request = save("x");
    request.delegate_limit = Some(101);
    assert!(request.validate().is_err());

    let mut request = save("x");
    request.accepts_from = Some(vec!["unknown".to_owned()]);
    assert!(request.validate().is_err());
}
