//! ADR-048 会话 MCP 快照核验、过滤重写与通知。
//!
//! 执行器在首次创建适配器会话、强制重建和恢复前调用 `prepare_session_mcp`：
//! - 旧会话无快照时按当前有效绑定生成一次 `legacy_baseline=true`；
//! - 逐条核验资产存在/hash/信任代次与凭据引用，移除失败条目；
//! - 按旧 `snapshot_hash` CAS 写回剩余集合，同事务写审计通知；
//! - 凭据服务暂不可用返回可重试错误，不误判为删除；
//! - 仅将已核验且已解析凭据的配置交给适配器（明文只在内存）。

use std::collections::BTreeMap;
use std::sync::Arc;

use aether_security::SecretStore;
use aether_store::{
    AuditLogRecord, ExtensionsCommand, McpServerRecord, PluginRecord, ReadPool,
    SessionMcpSnapshotRecord, StoreCommand, StoreOutcome, WriteQueue,
};
use serde_json::{json, Value};

use super::packages::{now_ulid, sha256_hex};
use super::secrets::{self, SecretCheck};
use super::service::canonical_json;

const MAX_REWRITE_ATTEMPTS: usize = 4;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SnapshotError {
    Storage(String),
    SecretUnavailable(String),
}

impl SnapshotError {
    pub fn message(&self) -> &str {
        match self {
            Self::Storage(message) | Self::SecretUnavailable(message) => message,
        }
    }
}

#[derive(Debug, Clone)]
struct RemovedEntry {
    server_id: String,
    name: String,
    reason: &'static str,
}

/// 核验会话 MCP 快照并返回本会话需要注入适配器的已解析配置。
pub async fn prepare_session_mcp(
    reads: &ReadPool,
    write: &WriteQueue,
    secrets: Option<&Arc<dyn SecretStore>>,
    session_id: &str,
    runtime_id: &str,
) -> Result<Vec<Value>, SnapshotError> {
    for _ in 0..MAX_REWRITE_ATTEMPTS {
        let snapshot = reads
            .session_mcp_snapshot(session_id)
            .await
            .map_err(|error| SnapshotError::Storage(error.to_string()))?;
        let snapshot = match snapshot {
            Some(snapshot) => snapshot,
            None => {
                let bot_id = super::service::session_bot_id(reads, session_id)
                    .await
                    .map_err(|error| SnapshotError::Storage(error.message))?;
                let plan = super::build_session_plan(
                    reads,
                    session_id,
                    runtime_id,
                    bot_id.as_deref(),
                    true,
                )
                .await
                .map_err(|error| SnapshotError::Storage(error.message))?;
                let record = SessionMcpSnapshotRecord {
                    session_id: session_id.to_owned(),
                    runtime_id: runtime_id.to_owned(),
                    servers_json: plan.servers_json,
                    snapshot_hash: plan.snapshot_hash,
                    created_at: now_ms(),
                };
                write
                    .execute(StoreCommand::Extensions {
                        command: ExtensionsCommand::InsertSessionSnapshotIfMissing {
                            snapshot: record,
                        },
                    })
                    .await
                    .map_err(|error| SnapshotError::Storage(error.to_string()))?;
                // 并发恢复仅接受首次插入结果：无论是否插入成功都重新读取已落库快照。
                continue;
            }
        };

        let root: Value = serde_json::from_str(&snapshot.servers_json).map_err(|error| {
            SnapshotError::Storage(format!("会话 MCP 快照 JSON 非法：{error}"))
        })?;
        let legacy_baseline = root
            .get("legacy_baseline")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let entries: Vec<Value> = root
            .get("servers")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();

        let plugins = reads
            .extension_plugins()
            .await
            .map_err(|error| SnapshotError::Storage(error.to_string()))?;
        let servers = reads
            .extension_mcp_servers()
            .await
            .map_err(|error| SnapshotError::Storage(error.to_string()))?;
        let plugin_map: BTreeMap<&str, &PluginRecord> =
            plugins.iter().map(|plugin| (plugin.id.as_str(), plugin)).collect();
        let server_map: BTreeMap<&str, &McpServerRecord> = servers
            .iter()
            .map(|server| (server.id.as_str(), server))
            .collect();

        let mut kept = Vec::new();
        let mut resolved = Vec::new();
        let mut removed = Vec::new();
        for entry in entries {
            let server_id = entry
                .get("server_id")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            let name = entry
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            let mut reason = validate_entry(&entry, &plugin_map, &server_map);
            if reason.is_none() {
                let refs_json = entry
                    .get("secret_refs_json")
                    .map(ToString::to_string)
                    .unwrap_or_else(|| "{}".to_owned());
                match secrets::check_refs(secrets, &refs_json) {
                    SecretCheck::Ok => {}
                    SecretCheck::Missing(_) => reason = Some("secret_missing"),
                    SecretCheck::Unavailable(detail) => {
                        return Err(SnapshotError::SecretUnavailable(detail));
                    }
                }
            }
            if let Some(reason) = reason {
                removed.push(RemovedEntry {
                    server_id,
                    name,
                    reason,
                });
                continue;
            }
            let resolved_entry = resolve_entry(secrets, &entry)?;
            kept.push(entry);
            resolved.push(resolved_entry);
        }
        if removed.is_empty() {
            return Ok(resolved);
        }

        let new_root = json!({
            "legacy_baseline": legacy_baseline,
            "servers": kept,
        });
        let new_hash = sha256_hex(canonical_json(&new_root).as_bytes());
        let mut reasons: Vec<&'static str> = Vec::new();
        for item in &removed {
            if !reasons.contains(&item.reason) {
                reasons.push(item.reason);
            }
        }
        let detail = json!({
            "session_id": session_id,
            "runtime_id": runtime_id,
            "reasons": reasons,
            "removed": removed
                .iter()
                .map(|item| json!({
                    "server_id": item.server_id,
                    "name": item.name,
                    "reason": item.reason,
                }))
                .collect::<Vec<_>>(),
            "old_hash": snapshot.snapshot_hash,
            "new_hash": new_hash,
        });
        let audit = AuditLogRecord {
            id: now_ulid(),
            session_id: Some(session_id.to_owned()),
            runtime_id: Some(runtime_id.to_owned()),
            actor: "system".to_owned(),
            action: "extensions.snapshot_stale".to_owned(),
            resource: Some(format!("session:{session_id}")),
            detail: Some(detail.to_string()),
            result: Some("filtered".to_owned()),
            ts: now_ms(),
        };
        let outcome = write
            .execute(StoreCommand::Extensions {
                command: ExtensionsCommand::RewriteSessionSnapshot {
                    session_id: session_id.to_owned(),
                    expected_snapshot_hash: snapshot.snapshot_hash.clone(),
                    servers_json: new_root.to_string(),
                    snapshot_hash: new_hash.clone(),
                    audit: Some(audit),
                },
            })
            .await
            .map_err(|error| SnapshotError::Storage(error.to_string()))?;
        if !matches!(outcome, StoreOutcome::Applied { affected: 1 }) {
            // 并发恢复已先改写；重读后重新核验，避免旧结果复活已移除条目。
            continue;
        }
        return Ok(resolved);
    }
    Err(SnapshotError::Storage(
        "会话 MCP 快照并发重写冲突，重试耗尽".to_owned(),
    ))
}

fn validate_entry(
    entry: &Value,
    plugins: &BTreeMap<&str, &PluginRecord>,
    servers: &BTreeMap<&str, &McpServerRecord>,
) -> Option<&'static str> {
    let server_id = entry.get("server_id").and_then(Value::as_str)?;
    let source = entry
        .get("source")
        .and_then(Value::as_str)
        .unwrap_or("");
    let server_hash = entry
        .get("server_hash")
        .and_then(Value::as_str)
        .unwrap_or("");
    let trust_epoch = entry.get("trust_epoch").and_then(Value::as_i64);
    match source {
        "standalone" => {
            let Some(server) = servers.get(server_id) else {
                return Some("asset_removed");
            };
            if server.source != "standalone" {
                return Some("asset_removed");
            }
            if server.hash != server_hash {
                return Some("asset_changed");
            }
            if !server.trust_state().is_trusted() {
                return Some("trust_stale");
            }
            if trust_epoch != Some(server.trust_epoch) {
                return Some("trust_epoch_changed");
            }
        }
        "plugin" => {
            let Some(plugin_id) = entry.get("plugin_id").and_then(Value::as_str) else {
                return Some("asset_removed");
            };
            let Some(plugin) = plugins.get(plugin_id) else {
                return Some("asset_removed");
            };
            if plugin.hash
                != entry
                    .get("asset_hash")
                    .and_then(Value::as_str)
                    .unwrap_or("")
            {
                return Some("plugin_changed");
            }
            if !plugin.trust_state().is_trusted() {
                return Some("trust_stale");
            }
            if trust_epoch != Some(plugin.trust_epoch) {
                return Some("trust_epoch_changed");
            }
            let Some(server) = servers.get(server_id) else {
                return Some("asset_removed");
            };
            if server.plugin_id.as_deref() != Some(plugin_id) {
                return Some("asset_removed");
            }
            if server.hash != server_hash {
                return Some("asset_changed");
            }
        }
        _ => return Some("asset_removed"),
    }
    None
}

fn resolve_entry(
    secrets_store: Option<&Arc<dyn SecretStore>>,
    entry: &Value,
) -> Result<Value, SnapshotError> {
    let Some(name) = entry.get("name").and_then(Value::as_str) else {
        return Err(SnapshotError::Storage("快照条目缺少 name".to_owned()));
    };
    let Some(transport) = entry.get("transport").and_then(Value::as_str) else {
        return Err(SnapshotError::Storage(
            "快照条目缺少 transport".to_owned(),
        ));
    };
    let config_json = entry
        .get("config_json")
        .map(ToString::to_string)
        .unwrap_or_else(|| "{}".to_owned());
    let refs_json = entry
        .get("secret_refs_json")
        .map(ToString::to_string)
        .unwrap_or_else(|| "{}".to_owned());
    let config = secrets::resolve_config(secrets_store, transport, &config_json, &refs_json)
        .map_err(|error| {
            if error == "secret_missing" {
                SnapshotError::SecretUnavailable("secret_missing".to_owned())
            } else if error.starts_with("credential_store_unavailable") {
                SnapshotError::SecretUnavailable(error)
            } else {
                SnapshotError::Storage(error)
            }
        })?;
    let mut output = serde_json::Map::new();
    output.insert("name".to_owned(), json!(name));
    output.insert("transport".to_owned(), json!(transport));
    if let Some(object) = config.as_object() {
        for (key, value) in object {
            output.insert(key.clone(), value.clone());
        }
    }
    Ok(Value::Object(output))
}

fn now_ms() -> i64 {
    match std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH) {
        Ok(duration) => i64::try_from(duration.as_millis()).unwrap_or(i64::MAX),
        Err(_) => 0,
    }
}
