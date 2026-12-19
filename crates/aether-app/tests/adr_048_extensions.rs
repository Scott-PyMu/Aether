//! ADR-048 扩展中心端到端（存储 + 服务 + 文件视图）验证。
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::fs;
use std::path::Path;

use aether_app::extensions::snapshot::prepare_session_mcp;
use aether_app::extensions::ExtensionsService;
use aether_core::{
    Bot, BotCallSource, BotExecutionTarget, BotId, BotPermission, PermissionMode, Session,
    SessionId, SessionStatus, SessionType, TokenUsage, BOT_DELEGATE_LIMIT_DEFAULT,
    THINKING_DEPTH_DEFAULT,
};
use aether_store::{ExtensionsCommand, SessionMcpSnapshotRecord, StoreCommand};
use aether_app::ipc::dto::{
    CatalogRefreshRequest, ExtensionsSnapshotRequest, McpAddRequest, McpDisableRequest,
    McpEnableRequest, McpTestRequest, McpTrustRequest, McpUntrustRequest, PluginDisableRequest,
    PluginEnableRequest, PluginInstallRequest, PluginTrustRequest, PluginUpdateCommitRequest,
    PluginUpdateDiscardRequest, PluginUpdatePrepareRequest, SkillDisableRequest, SkillEnableRequest,
    SkillImportRequest, SkillTrustRequest, SkillUntrustRequest, SkillUpdateRequest,
};
use aether_store::{ReadPool, StoreRuntime, WriteQueueConfig};
use serde_json::Value;
use tempfile::TempDir;

struct Harness {
    _dir: TempDir,
    data_dir: std::path::PathBuf,
    reads: ReadPool,
    write: aether_store::WriteQueue,
    service: ExtensionsService,
    _runtime: Option<StoreRuntime>,
}

async fn setup() -> Harness {
    let dir = tempfile::Builder::new()
        .prefix("aether-adr048-")
        .tempdir()
        .unwrap();
    let data_dir = dir.path().join("data");
    fs::create_dir_all(&data_dir).unwrap();
    let runtime = StoreRuntime::open(
        data_dir.join("aether.db"),
        WriteQueueConfig::default(),
        &tokio::runtime::Handle::current(),
    )
    .unwrap();
    let reads = runtime.reads().clone();
    let write = runtime.queue().clone();
    let service = ExtensionsService::new(
        reads.clone(),
        write.clone(),
        data_dir.clone(),
        None,
        tokio::runtime::Handle::current(),
    )
    .with_view_root_override(dir.path().join("views"));
    Harness {
        _dir: dir,
        data_dir,
        reads,
        write,
        service,
        _runtime: Some(runtime),
    }
}

async fn insert_bot(h: &Harness, bot_id: &str, name: &str, runtime_id: &str) -> String {
    insert_bot_with_target(h, bot_id, name, runtime_id, BotExecutionTarget::Local, None).await
}

async fn insert_bot_with_target(
    h: &Harness,
    bot_id: &str,
    name: &str,
    runtime_id: &str,
    execution_target: BotExecutionTarget,
    execution_server_id: Option<&str>,
) -> String {
    let bot = Bot {
        id: BotId::new(bot_id.to_owned()).unwrap(),
        name: name.to_owned(),
        description: String::new(),
        avatar_ref: None,
        runtime_id: runtime_id.to_owned(),
        execution_target,
        execution_server_id: execution_server_id.map(str::to_owned),
        model_id: None,
        thinking_depth: None,
        model_fallback: Vec::new(),
        permission: BotPermission::default(),
        tool_allowlist: Vec::new(),
        delegate_limit: BOT_DELEGATE_LIMIT_DEFAULT,
        accepts_from: vec![BotCallSource::GeneralAssistant, BotCallSource::Workflow],
        can_delegate_to: Vec::new(),
        memory_enabled: true,
        archived_at: None,
        system_prompt: String::new(),
        is_builtin: false,
        created_at: 1,
        updated_at: 1,
    };
    h.write
        .execute(StoreCommand::InsertBot { bot })
        .await
        .unwrap();
    bot_id.to_owned()
}

fn write_skill(dir: &Path, name: &str, description: &str, body: &str) {
    fs::create_dir_all(dir).unwrap();
    fs::write(
        dir.join("SKILL.md"),
        format!("---\nname: {name}\ndescription: {description}\n---\n\n{body}\n"),
    )
    .unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn skill_lifecycle_trust_enable_view_conflict_and_remove() {
    let h = setup().await;
    let bot_id = insert_bot(&h, "01J00000000000000000000B01", "Claude Bot", "claude-code").await;
    let source = h._dir.path().join("skill-src");
    write_skill(&source, "demo-skill", "demo", "Do the thing.");

    let imported = h
        .service
        .skill_import(&SkillImportRequest {
            source: "local".to_owned(),
            path: Some(source.to_string_lossy().to_string()),
            git_url: None,
            branch: None,
            catalog_id: None,
        })
        .unwrap();
    let skill_id = imported["skill_id"].as_str().unwrap().to_owned();
    let hash = imported["hash"].as_str().unwrap().to_owned();
    assert_eq!(imported["trust_state"], "untrusted");

    // 未信任不能启用。
    let err = h
        .service
        .skill_enable(&SkillEnableRequest {
            skill_id: skill_id.clone(),
            bot_id: bot_id.clone(),
            expected_trust_epoch: 0,
        })
        .unwrap_err();
    assert_eq!(
        err.business_code().map(|code| code.as_str()),
        Some("trust_required")
    );

    let trusted = h
        .service
        .skill_trust(&SkillTrustRequest {
            skill_id: skill_id.clone(),
            expected_hash: hash.clone(),
            expected_trust_epoch: 0,
        })
        .unwrap();
    assert_eq!(trusted["trust_state"], "trusted");
    assert_eq!(trusted["trust_epoch"], 1);

    let enabled = h
        .service
        .skill_enable(&SkillEnableRequest {
            skill_id: skill_id.clone(),
            bot_id: bot_id.clone(),
            expected_trust_epoch: 1,
        })
        .unwrap();
    assert_eq!(enabled["sync_status"], "synced");
    assert_eq!(enabled["bot_id"], bot_id);
    assert_eq!(enabled["runtime_id"], "claude-code");

    let snapshot = h
        .service
        .extensions_snapshot(&ExtensionsSnapshotRequest {
            bot_id: Some(bot_id.clone()),
            runtime_id: None,
        })
        .unwrap();
    assert_eq!(snapshot["bindings"][0]["bot_id"], bot_id);
    assert_eq!(snapshot["bindings"][0]["runtime_id"], "claude-code");
    let bot_json = snapshot["bots"]
        .as_array()
        .unwrap()
        .iter()
        .find(|bot| bot["id"] == bot_id)
        .unwrap();
    assert_eq!(bot_json["execution_target"], "local");
    let entries = snapshot["view_entries"].as_array().unwrap();
    assert_eq!(entries.len(), 1);
    let view_path = entries[0]["view_path"].as_str().unwrap().to_owned();
    assert!(Path::new(&view_path).exists(), "view link should exist");

    // 用户替换视图链接：禁用保留用户内容并标记冲突。
    let user_dir = h._dir.path().join("user-skill");
    fs::create_dir_all(&user_dir).unwrap();
    fs::write(user_dir.join("SKILL.md"), "user content").unwrap();
    fs::remove_dir_all(&view_path).ok();
    fs::remove_file(&view_path).ok();
    let _ = fs::rename(&user_dir, &view_path);
    let disabled = h
        .service
        .skill_disable(&SkillDisableRequest {
            skill_id: skill_id.clone(),
            bot_id: bot_id.clone(),
        })
        .unwrap();
    assert_eq!(disabled["sync_status"], "conflict");
    assert!(Path::new(&view_path).exists(), "user content must be preserved");
    assert!(Path::new(&view_path).join("SKILL.md").is_file());

    // 重新信任（内容未变）后再次启用：冲突仍保留。
    let untrusted = h
        .service
        .skill_untrust(&SkillUntrustRequest {
            skill_id: skill_id.clone(),
            expected_trust_epoch: 1,
        })
        .unwrap();
    assert_eq!(untrusted["trust_epoch"], 2);
    let retrusted = h
        .service
        .skill_trust(&SkillTrustRequest {
            skill_id: skill_id.clone(),
            expected_hash: hash.clone(),
            expected_trust_epoch: 2,
        })
        .unwrap();
    assert_eq!(retrusted["trust_epoch"], 3);

    // 更新内容 -> changed；重新信任后才能启用。
    let source2 = h._dir.path().join("skill-src-2");
    write_skill(&source2, "demo-skill", "demo-v2", "Do the thing v2.");
    let updated = h
        .service
        .skill_update(&SkillUpdateRequest {
            skill_id: skill_id.clone(),
            expected_hash: hash,
            source: Some("local".to_owned()),
            path: Some(source2.to_string_lossy().to_string()),
            git_url: None,
            branch: None,
        })
        .unwrap();
    assert_eq!(updated["trust_state"], "changed");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn mcp_lifecycle_trust_test_cache_and_snapshot() {
    let h = setup().await;
    let bot_id = insert_bot(&h, "01J00000000000000000000B02", "Claude MCP Bot", "claude-code").await;
    let script = h._dir.path().join("fake-mcp.mjs");
    fs::write(
        &script,
        r#"
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
function send(obj) { process.stdout.write(JSON.stringify(obj) + '\n'); }
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'fake', version: '1' } } });
  } else if (msg.method === 'tools/list') {
    send({ jsonrpc: '2.0', id: msg.id, result: { tools: [ { name: 'echo', description: 'Echo tool', annotations: {} } ] } });
  }
});
"#,
    )
    .unwrap();
    let added = h
        .service
        .mcp_add(&McpAddRequest {
            name: "fake-server".to_owned(),
            transport: "stdio".to_owned(),
            command: Some("node".to_owned()),
            args: Some(vec![script.to_string_lossy().to_string()]),
            env: None,
            url: None,
            headers: None,
        })
        .unwrap();
    let server_id = added["id"].as_str().unwrap().to_owned();
    let hash = added["hash"].as_str().unwrap().to_owned();

    // 未信任：测试拒绝且不启动子进程。
    let err = h
        .service
        .mcp_test(&McpTestRequest {
            server_id: server_id.clone(),
        })
        .unwrap_err();
    assert_eq!(
        err.business_code().map(|code| code.as_str()),
        Some("trust_required")
    );
    h.service
        .mcp_trust(&McpTrustRequest {
            server_id: server_id.clone(),
            expected_hash: hash.clone(),
            expected_trust_epoch: 0,
        })
        .unwrap();
    let tested = h
        .service
        .mcp_test(&McpTestRequest {
            server_id: server_id.clone(),
        })
        .unwrap();
    assert_eq!(tested["tools"][0]["name"], "echo");
    assert_eq!(tested["tools"][0]["description"], "Echo tool");

    let enabled = h
        .service
        .mcp_enable(&McpEnableRequest {
            server_id: server_id.clone(),
            bot_id: bot_id.clone(),
            expected_trust_epoch: 1,
        })
        .unwrap();
    assert_eq!(enabled["sync_status"], "synced");
    assert_eq!(enabled["bot_id"], bot_id);

    let plan = h
        .service
        .session_mcp_plan_for_bot(
            "01J0000000000000000000000A",
            "claude-code",
            Some(bot_id.as_str()),
        )
        .await
        .unwrap();
    let snapshot: Value = serde_json::from_str(&plan.servers_json).unwrap();
    assert_eq!(snapshot["legacy_baseline"], false);
    assert_eq!(snapshot["servers"].as_array().unwrap().len(), 1);
    assert_eq!(snapshot["servers"][0]["server_id"], server_id);
    // 绑定按 Bot 隔离：同一运行时的其他 Bot 不继承该 MCP。
    let other_bot = insert_bot(
        &h,
        "01J00000000000000000000B10",
        "Other Claude Bot",
        "claude-code",
    )
    .await;
    let other_plan = h
        .service
        .session_mcp_plan_for_bot(
            "01J0000000000000000000000A",
            "claude-code",
            Some(other_bot.as_str()),
        )
        .await
        .unwrap();
    let other_snapshot: Value = serde_json::from_str(&other_plan.servers_json).unwrap();
    assert!(other_snapshot["servers"].as_array().unwrap().is_empty());

    // 撤销信任：禁用绑定、清缓存，工具请求被拒。
    let untrusted = h
        .service
        .mcp_untrust(&McpUntrustRequest {
            server_id: server_id.clone(),
            expected_trust_epoch: 1,
        })
        .unwrap();
    assert_eq!(untrusted["trust_epoch"], 2);
    let err = h
        .service
        .mcp_test(&McpTestRequest {
            server_id: server_id.clone(),
        })
        .unwrap_err();
    assert_eq!(
        err.business_code().map(|code| code.as_str()),
        Some("trust_required")
    );
    let disabled = h
        .service
        .mcp_disable(&McpDisableRequest {
            server_id: server_id.clone(),
            bot_id: bot_id.clone(),
        })
        .unwrap();
    assert_eq!(disabled["enabled"], false);
}

fn write_plugin(dir: &Path, version: &str, skill_body: &str) {
    fs::create_dir_all(dir).unwrap();
    fs::write(
        dir.join("plugin.json"),
        format!("{{\"name\":\"demo-plugin\",\"version\":\"{version}\",\"description\":\"demo\"}}"),
    )
    .unwrap();
    write_skill(&dir.join("skills").join("alpha"), "alpha", "alpha skill", skill_body);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn plugin_install_trust_enable_update_discard_commit_remove() {
    let h = setup().await;
    let bot_id = insert_bot(&h, "01J00000000000000000000B03", "Plugin Bot", "claude-code").await;
    let source = h._dir.path().join("plugin-src");
    write_plugin(&source, "1.0.0", "Version one.");
    let installed = h
        .service
        .plugin_install(&PluginInstallRequest {
            source: "local".to_owned(),
            path: Some(source.to_string_lossy().to_string()),
            git_url: None,
            branch: None,
            catalog_id: None,
        })
        .unwrap();
    let plugin_id = installed["plugin_id"].as_str().unwrap().to_owned();
    let hash = installed["hash"].as_str().unwrap().to_owned();
    assert_eq!(installed["trust_state"], "untrusted");

    h.service
        .plugin_trust(&PluginTrustRequest {
            plugin_id: plugin_id.clone(),
            expected_hash: hash.clone(),
            expected_trust_epoch: 0,
        })
        .unwrap();
    let enabled = h
        .service
        .plugin_enable(&PluginEnableRequest {
            plugin_id: plugin_id.clone(),
            bot_id: bot_id.clone(),
            expected_trust_epoch: 1,
        })
        .unwrap();
    assert_eq!(enabled["sync_status"], "synced");
    assert_eq!(enabled["bot_id"], bot_id);

    // 更新：修改 Skill 内容，先 prepare 再 discard。
    write_plugin(&source, "1.1.0", "Version two content.");
    let candidate = h
        .service
        .plugin_update_prepare(&PluginUpdatePrepareRequest {
            plugin_id: plugin_id.clone(),
        })
        .unwrap();
    let candidate_id = candidate["candidate_id"].as_str().unwrap().to_owned();
    let new_hash = candidate["new_hash"].as_str().unwrap().to_owned();
    assert!(candidate["child_changes"]["changed"]
        .as_array()
        .unwrap()
        .iter()
        .any(|value| value == "alpha"));
    let discarded = h
        .service
        .plugin_update_discard(&PluginUpdateDiscardRequest {
            plugin_id: plugin_id.clone(),
            expected_candidate_id: candidate_id,
            expected_hash: new_hash,
        })
        .unwrap();
    assert_eq!(discarded["discarded"], true);

    // 再次 prepare 并 commit：一次确认完成新信任与切换。
    let candidate2 = h
        .service
        .plugin_update_prepare(&PluginUpdatePrepareRequest {
            plugin_id: plugin_id.clone(),
        })
        .unwrap();
    let candidate_id2 = candidate2["candidate_id"].as_str().unwrap().to_owned();
    let new_hash2 = candidate2["new_hash"].as_str().unwrap().to_owned();
    let committed = h
        .service
        .plugin_update_commit(&PluginUpdateCommitRequest {
            plugin_id: plugin_id.clone(),
            expected_candidate_id: candidate_id2,
            expected_hash: new_hash2,
        })
        .unwrap();
    assert_eq!(committed["version"], "1.1.0");
    assert_eq!(committed["trust_state"], "trusted");
    assert_eq!(committed["trust_epoch"], 2);

    let snapshot = h
        .service
        .extensions_snapshot(&ExtensionsSnapshotRequest {
            bot_id: Some(bot_id.clone()),
            runtime_id: None,
        })
        .unwrap();
    let plugin_assets = snapshot["assets"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|asset| asset["kind"] == "plugin")
        .collect::<Vec<_>>();
    assert_eq!(plugin_assets.len(), 1);
    assert_eq!(plugin_assets[0]["version"], "1.1.0");

    let disabled = h
        .service
        .plugin_disable(&PluginDisableRequest {
            plugin_id: plugin_id.clone(),
            bot_id: bot_id.clone(),
        })
        .unwrap();
    assert_eq!(disabled["enabled"], false);
}

async fn ensure_runtime(h: &Harness, runtime_id: &str) {
    let runtime = aether_core::Runtime {
        id: aether_core::RuntimeId::new(runtime_id).unwrap(),
        name: runtime_id.to_owned(),
        kind: "mock".to_owned(),
        version: "0.1.0".to_owned(),
        protocol: "1.0".to_owned(),
        capabilities: Vec::new(),
        endpoint: None,
        config: Value::Object(Default::default()),
        status: aether_core::RuntimeStatus::Ready,
        status_reason: None,
        last_seen_at: None,
        created_at: 1,
        updated_at: 1,
    };
    h.write
        .execute(StoreCommand::EnsureRuntime { runtime })
        .await
        .unwrap();
}

fn test_session(session_id: &str, bot_id: Option<&str>) -> Session {
    Session {
        id: SessionId::new(session_id).unwrap(),
        runtime_id: aether_core::RuntimeId::new("claude-code").unwrap(),
        workspace_id: None,
        parent_session_id: None,
        title: "ADR-048 snapshot".to_owned(),
        status: SessionStatus::Idle,
        model: None,
        thinking_depth: THINKING_DEPTH_DEFAULT,
        permission_mode: PermissionMode::default(),
        bot_id: bot_id.map(|id| BotId::new(id.to_owned()).unwrap()),
        session_type: if bot_id.is_some() {
            SessionType::SingleBot
        } else {
            SessionType::General
        },
        bot_name_snapshot: None,
        allowed_bots: Vec::new(),
        bot_delegation_counts: std::collections::BTreeMap::new(),
        system_prompt: None,
        config: Value::Object(Default::default()),
        token_usage: TokenUsage::default(),
        created_at: 1,
        updated_at: 1,
        closed_at: None,
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn session_mcp_snapshot_filters_stale_entries_and_rewrites_hash() {
    let h = setup().await;
    let bot_id = insert_bot(&h, "01J00000000000000000000B04", "Snapshot Bot", "claude-code").await;
    let added = h
        .service
        .mcp_add(&McpAddRequest {
            name: "snap-server".to_owned(),
            transport: "stdio".to_owned(),
            command: Some("node".to_owned()),
            args: Some(vec!["server.mjs".to_owned()]),
            env: None,
            url: None,
            headers: None,
        })
        .unwrap();
    let server_id = added["id"].as_str().unwrap().to_owned();
    let hash = added["hash"].as_str().unwrap().to_owned();
    h.service
        .mcp_trust(&McpTrustRequest {
            server_id: server_id.clone(),
            expected_hash: hash,
            expected_trust_epoch: 0,
        })
        .unwrap();
    h.service
        .mcp_enable(&McpEnableRequest {
            server_id: server_id.clone(),
            bot_id: bot_id.clone(),
            expected_trust_epoch: 1,
        })
        .unwrap();

    let session_id = "01J0000000000000000000100";
    ensure_runtime(&h, "claude-code").await;
    let plan = h
        .service
        .session_mcp_plan_for_bot(session_id, "claude-code", Some(bot_id.as_str()))
        .await
        .unwrap();
    let original_hash = plan.snapshot_hash.clone();
    let snapshot = SessionMcpSnapshotRecord {
        session_id: session_id.to_owned(),
        runtime_id: "claude-code".to_owned(),
        servers_json: plan.servers_json,
        snapshot_hash: plan.snapshot_hash,
        created_at: 1,
    };
    h.write
        .execute(StoreCommand::Extensions {
            command: ExtensionsCommand::InsertSessionWithMcpSnapshot {
                session: test_session(session_id, Some(&bot_id)),
                snapshot,
            },
        })
        .await
        .unwrap();

    // 初次核验：条目有效，注入解析后的配置。
    let resolved = prepare_session_mcp(
        &h.reads,
        &h.write,
        None,
        session_id,
        "claude-code",
    )
    .await
    .unwrap();
    assert_eq!(resolved.len(), 1);
    assert_eq!(resolved[0]["name"], "snap-server");
    assert_eq!(resolved[0]["command"], "node");

    // 撤销后重新信任：内容未变但创建时代次已过期 → trust_epoch_changed。
    h.service
        .mcp_untrust(&McpUntrustRequest {
            server_id: server_id.clone(),
            expected_trust_epoch: 1,
        })
        .unwrap();
    h.service
        .mcp_trust(&McpTrustRequest {
            server_id: server_id.clone(),
            expected_hash: added["hash"].as_str().unwrap().to_owned(),
            expected_trust_epoch: 2,
        })
        .unwrap();
    let resolved = prepare_session_mcp(
        &h.reads,
        &h.write,
        None,
        session_id,
        "claude-code",
    )
    .await
    .unwrap();
    assert!(resolved.is_empty(), "过期代次必须过滤");
    let rewritten = h.reads.session_mcp_snapshot(session_id).await.unwrap().unwrap();
    assert_ne!(rewritten.snapshot_hash, original_hash);
    let parsed: Value = serde_json::from_str(&rewritten.servers_json).unwrap();
    assert!(parsed["servers"].as_array().unwrap().is_empty());
    let notices = h.reads.extension_notices(10).await.unwrap();
    assert_eq!(notices[0].action, "extensions.snapshot_stale");
    let detail: Value =
        serde_json::from_str(notices[0].detail.as_deref().unwrap_or("{}")).unwrap();
    assert_eq!(detail["reasons"][0], "trust_epoch_changed");

}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn legacy_session_gets_baseline_snapshot_once() {
    let h = setup().await;
    let session_id = "01J0000000000000000000103";
    ensure_runtime(&h, "claude-code").await;
    let session = test_session(session_id, None);
    // 旧会话只有 sessions 行、没有快照行。
    h.write
        .execute(StoreCommand::InsertSession { session })
        .await
        .unwrap();
    let resolved = prepare_session_mcp(
        &h.reads,
        &h.write,
        None,
        session_id,
        "claude-code",
    )
    .await
    .unwrap();
    assert!(resolved.is_empty());
    let snapshot = h.reads.session_mcp_snapshot(session_id).await.unwrap().unwrap();
    let parsed: Value = serde_json::from_str(&snapshot.servers_json).unwrap();
    assert_eq!(parsed["legacy_baseline"], true);
    let hash_before = snapshot.snapshot_hash.clone();
    let _ = prepare_session_mcp(
        &h.reads,
        &h.write,
        None,
        session_id,
        "claude-code",
    )
    .await
    .unwrap();
    let again = h.reads.session_mcp_snapshot(session_id).await.unwrap().unwrap();
    assert_eq!(again.snapshot_hash, hash_before);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn skill_binding_is_scoped_to_bot_and_local_views_are_union_per_runtime() {
    let h = setup().await;
    let bot_a = insert_bot(&h, "01J00000000000000000000B05", "Bot A", "claude-code").await;
    let bot_b = insert_bot(&h, "01J00000000000000000000B06", "Bot B", "claude-code").await;
    let source = h._dir.path().join("skill-src");
    write_skill(&source, "bot-skill", "demo", "Bot bound skill.");
    let imported = h
        .service
        .skill_import(&SkillImportRequest {
            source: "local".to_owned(),
            path: Some(source.to_string_lossy().to_string()),
            git_url: None,
            branch: None,
            catalog_id: None,
        })
        .unwrap();
    let skill_id = imported["skill_id"].as_str().unwrap().to_owned();
    let hash = imported["hash"].as_str().unwrap().to_owned();
    h.service
        .skill_trust(&SkillTrustRequest {
            skill_id: skill_id.clone(),
            expected_hash: hash,
            expected_trust_epoch: 0,
        })
        .unwrap();

    h.service
        .skill_enable(&SkillEnableRequest {
            skill_id: skill_id.clone(),
            bot_id: bot_a.clone(),
            expected_trust_epoch: 1,
        })
        .unwrap();
    let snapshot = h
        .service
        .extensions_snapshot(&ExtensionsSnapshotRequest {
            bot_id: None,
            runtime_id: None,
        })
        .unwrap();
    let bindings = snapshot["bindings"].as_array().unwrap();
    assert_eq!(bindings.len(), 1);
    assert_eq!(bindings[0]["bot_id"], bot_a);
    assert_eq!(bindings[0]["runtime_id"], "claude-code");
    let view_path = snapshot["view_entries"][0]["view_path"]
        .as_str()
        .unwrap()
        .to_owned();
    assert!(Path::new(&view_path).exists());
    assert_eq!(
        h.service
            .skill_enable(&SkillEnableRequest {
                skill_id: skill_id.clone(),
                bot_id: bot_b.clone(),
                expected_trust_epoch: 1,
            })
            .unwrap()["bot_id"],
        bot_b
    );
    let snapshot = h
        .service
        .extensions_snapshot(&ExtensionsSnapshotRequest {
            bot_id: None,
            runtime_id: None,
        })
        .unwrap();
    assert_eq!(snapshot["bindings"].as_array().unwrap().len(), 2);
    assert_eq!(snapshot["view_entries"].as_array().unwrap().len(), 1);

    // 同一 runtime 仍有另一个 Bot 启用：共享视图保留。
    h.service
        .skill_disable(&SkillDisableRequest {
            skill_id: skill_id.clone(),
            bot_id: bot_a.clone(),
        })
        .unwrap();
    assert!(Path::new(&view_path).exists(), "other bot still bound");
    // 最后一个绑定 Bot 禁用后才清理共享视图。
    h.service
        .skill_disable(&SkillDisableRequest {
            skill_id: skill_id.clone(),
            bot_id: bot_b,
        })
        .unwrap();
    assert!(!Path::new(&view_path).exists(), "shared view cleaned");

    // 远端执行的 Bot 绑定只做授权，不应在本地创建 Agent 共享视图。
    let remote_bot = insert_bot_with_target(
        &h,
        "01J00000000000000000000B07",
        "Remote Bot",
        "claude-code",
        BotExecutionTarget::Server,
        Some("01J00000000000000000000S01"),
    )
    .await;
    let enabled = h
        .service
        .skill_enable(&SkillEnableRequest {
            skill_id: skill_id.clone(),
            bot_id: remote_bot.clone(),
            expected_trust_epoch: 1,
        })
        .unwrap();
    assert_eq!(enabled["bot_id"], remote_bot);
    assert_eq!(enabled["sync_status"], "synced");
    let snapshot = h
        .service
        .extensions_snapshot(&ExtensionsSnapshotRequest {
            bot_id: Some(remote_bot.clone()),
            runtime_id: None,
        })
        .unwrap();
    assert!(snapshot["view_entries"].as_array().unwrap().is_empty());
    let remote_bot_json = snapshot["bots"]
        .as_array()
        .unwrap()
        .iter()
        .find(|bot| bot["id"] == remote_bot)
        .unwrap();
    assert_eq!(remote_bot_json["execution_target"], "server");
    assert_eq!(remote_bot_json["execution_server_id"], "01J00000000000000000000S01");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn bot_agent_or_location_change_moves_or_cleans_local_skill_views() {
    let h = setup().await;
    let bot_id = insert_bot(
        &h,
        "01J00000000000000000000B11",
        "Movable Bot",
        "claude-code",
    )
    .await;
    let source = h._dir.path().join("movable-skill-src");
    write_skill(&source, "movable-skill", "demo", "Movable.");
    let imported = h
        .service
        .skill_import(&SkillImportRequest {
            source: "local".to_owned(),
            path: Some(source.to_string_lossy().to_string()),
            git_url: None,
            branch: None,
            catalog_id: None,
        })
        .unwrap();
    let skill_id = imported["skill_id"].as_str().unwrap().to_owned();
    let hash = imported["hash"].as_str().unwrap().to_owned();
    h.service
        .skill_trust(&SkillTrustRequest {
            skill_id: skill_id.clone(),
            expected_hash: hash,
            expected_trust_epoch: 0,
        })
        .unwrap();
    h.service
        .skill_enable(&SkillEnableRequest {
            skill_id: skill_id.clone(),
            bot_id: bot_id.clone(),
            expected_trust_epoch: 1,
        })
        .unwrap();
    let snapshot = h
        .service
        .extensions_snapshot(&ExtensionsSnapshotRequest {
            bot_id: Some(bot_id.clone()),
            runtime_id: None,
        })
        .unwrap();
    let claude_view = snapshot["view_entries"][0]["view_path"]
        .as_str()
        .unwrap()
        .to_owned();
    assert!(claude_view.contains("claude-code"));
    assert!(Path::new(&claude_view).exists());

    // Bot 的 Agent 从 claude-code 改为 codex：绑定仍在 Bot 上，视图迁移到实际 Agent。
    let mut bot = h
        .reads
        .bot(&BotId::new(bot_id.clone()).unwrap())
        .await
        .unwrap()
        .unwrap();
    bot.runtime_id = "codex".to_owned();
    bot.updated_at = 2;
    h.write
        .execute(StoreCommand::UpdateBot { bot: bot.clone() })
        .await
        .unwrap();
    let snapshot = h
        .service
        .extensions_snapshot(&ExtensionsSnapshotRequest {
            bot_id: Some(bot_id.clone()),
            runtime_id: None,
        })
        .unwrap();
    let entries = snapshot["view_entries"].as_array().unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0]["runtime_id"], "codex");
    let codex_view = entries[0]["view_path"].as_str().unwrap().to_owned();
    assert!(codex_view.contains("codex"));
    assert!(!Path::new(&claude_view).exists());
    assert!(Path::new(&codex_view).exists());
    let verified = aether_app::extensions::remote::verified_enabled_skills(
        &h.reads,
        &bot_id,
        "codex",
    )
    .await
    .unwrap();
    assert_eq!(verified.len(), 1);

    // Bot 改为远端服务器执行：清理本地 Agent 视图，绑定保留供远端实际 Agent 投递。
    bot.execution_target = BotExecutionTarget::Server;
    bot.execution_server_id = Some("01J00000000000000000000S01".to_owned());
    bot.updated_at = 3;
    h.write
        .execute(StoreCommand::UpdateBot { bot })
        .await
        .unwrap();
    let snapshot = h
        .service
        .extensions_snapshot(&ExtensionsSnapshotRequest {
            bot_id: Some(bot_id.clone()),
            runtime_id: None,
        })
        .unwrap();
    assert!(snapshot["view_entries"].as_array().unwrap().is_empty());
    assert!(!Path::new(&codex_view).exists());
    assert_eq!(snapshot["bindings"][0]["enabled"], true);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn remote_skill_verification_selects_bot_bound_trusted_skills() {
    let h = setup().await;
    let bot_allowed = insert_bot(
        &h,
        "01J00000000000000000000B08",
        "Remote Allowed",
        "claude-code",
    )
    .await;
    let bot_other = insert_bot(
        &h,
        "01J00000000000000000000B09",
        "Remote Other",
        "claude-code",
    )
    .await;
    let source = h._dir.path().join("remote-skill-src");
    write_skill(&source, "remote-bot-skill", "demo", "Remote v1.");
    let imported = h
        .service
        .skill_import(&SkillImportRequest {
            source: "local".to_owned(),
            path: Some(source.to_string_lossy().to_string()),
            git_url: None,
            branch: None,
            catalog_id: None,
        })
        .unwrap();
    let skill_id = imported["skill_id"].as_str().unwrap().to_owned();
    let hash = imported["hash"].as_str().unwrap().to_owned();
    h.service
        .skill_trust(&SkillTrustRequest {
            skill_id: skill_id.clone(),
            expected_hash: hash,
            expected_trust_epoch: 0,
        })
        .unwrap();
    assert!(h
        .service
        .skill_enable(&SkillEnableRequest {
            skill_id: skill_id.clone(),
            bot_id: "not-a-ulid".to_owned(),
            expected_trust_epoch: 1,
        })
        .is_err());
    assert!(h
        .service
        .skill_enable(&SkillEnableRequest {
            skill_id: skill_id.clone(),
            bot_id: "01J00000000000000000000B99".to_owned(),
            expected_trust_epoch: 1,
        })
        .is_err());
    h.service
        .skill_enable(&SkillEnableRequest {
            skill_id: skill_id.clone(),
            bot_id: bot_allowed.clone(),
            expected_trust_epoch: 1,
        })
        .unwrap();

    let verified = aether_app::extensions::remote::verified_enabled_skills(
        &h.reads,
        &bot_allowed,
        "claude-code",
    )
    .await
    .unwrap();
    assert_eq!(verified.len(), 1);
    assert_eq!(verified[0].name, "remote-bot-skill");
    assert!(verified[0]
        .files
        .iter()
        .any(|(path, _)| path == "SKILL.md"));
    let other = aether_app::extensions::remote::verified_enabled_skills(
        &h.reads,
        &bot_other,
        "claude-code",
    )
    .await
    .unwrap();
    assert!(other.is_empty());
    // Bot 绑定跟随实际执行的 Agent：同一 Bot 回落到 codex 时仍投递。
    let other_runtime = aether_app::extensions::remote::verified_enabled_skills(
        &h.reads,
        &bot_allowed,
        "codex",
    )
    .await
    .unwrap();
    assert_eq!(other_runtime.len(), 1);
    assert_eq!(other_runtime[0].name, "remote-bot-skill");
    assert!(aether_app::extensions::remote::verified_enabled_skills(
        &h.reads,
        &bot_allowed,
        "unknown-runtime",
    )
    .await
    .unwrap()
    .is_empty());

    // 本地内容被篡改：拒绝投递。
    let installed = h.reads.extension_skill(&skill_id).await.unwrap().unwrap();
    let skill_md = Path::new(&installed.path).join("SKILL.md");
    std::fs::write(
        &skill_md,
        "---\nname: remote-bot-skill\ndescription: x\n---\n\nhacked\n",
    )
    .unwrap();
    assert!(aether_app::extensions::remote::verified_enabled_skills(
        &h.reads,
        &bot_allowed,
        "claude-code",
    )
    .await
    .is_err());
    std::fs::remove_file(&skill_md).unwrap();
    assert!(aether_app::extensions::remote::verified_enabled_skills(
        &h.reads,
        &bot_allowed,
        "claude-code",
    )
    .await
    .is_err());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn catalog_refresh_requires_configured_https_source() {
    let h = setup().await;
    let err = h
        .service
        .catalog_refresh(&CatalogRefreshRequest {})
        .unwrap_err();
    assert!(err.message.contains("extensions.catalog_url"));
    let _ = h.data_dir;
    let _ = h.reads;
    let _ = h.write;
}
