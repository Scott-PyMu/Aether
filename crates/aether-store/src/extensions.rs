//! ADR-048 扩展中心存储层：资产、信任、绑定、视图条目、更新日志与会话 MCP 快照。

use rusqlite::{params, Connection, OptionalExtension, Row};
use serde_json::Value;
use sha2::{Digest, Sha256};

use aether_core::{
    AssetTrustState, ExtensionAssetKind, PluginSource, Session, UpdateStage,
};

use crate::error::StoreError;
use crate::ops::{txn_failed, StoreOutcome};
use crate::write_queue::ReadPool;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PluginRecord {
    pub id: String,
    pub name: String,
    pub version: String,
    pub source: String,
    pub source_ref: Option<String>,
    pub commit_hash: Option<String>,
    pub manifest_json: String,
    pub hash: String,
    pub install_path: String,
    pub trusted_at: Option<i64>,
    pub trust_hash: Option<String>,
    pub trust_epoch: i64,
    pub status: String,
    pub created_at: i64,
    pub updated_at: i64,
}

impl PluginRecord {
    pub fn trust_state(&self) -> AssetTrustState {
        AssetTrustState::derive(&self.hash, self.trust_hash.as_deref(), self.trusted_at)
    }

    pub fn source_enum(&self) -> Option<PluginSource> {
        PluginSource::from_code(&self.source)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SkillRecord {
    pub id: String,
    pub name: String,
    pub source: String,
    pub plugin_id: Option<String>,
    pub path: String,
    pub hash: String,
    pub metadata_json: Option<String>,
    pub trusted_at: Option<i64>,
    pub trust_hash: Option<String>,
    pub trust_epoch: i64,
    pub status: String,
    pub created_at: i64,
    pub updated_at: i64,
}

impl SkillRecord {
    pub fn trust_state(&self) -> AssetTrustState {
        AssetTrustState::derive(&self.hash, self.trust_hash.as_deref(), self.trusted_at)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct McpServerRecord {
    pub id: String,
    pub name: String,
    pub source: String,
    pub plugin_id: Option<String>,
    pub transport: String,
    pub config_json: String,
    pub secret_refs_json: String,
    pub hash: String,
    pub trusted_at: Option<i64>,
    pub trust_hash: Option<String>,
    pub trust_epoch: i64,
    pub status: String,
    pub created_at: i64,
    pub updated_at: i64,
}

impl McpServerRecord {
    pub fn trust_state(&self) -> AssetTrustState {
        AssetTrustState::derive(&self.hash, self.trust_hash.as_deref(), self.trusted_at)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PluginBindingRecord {
    pub plugin_id: String,
    pub bot_id: String,
    pub enabled: bool,
    pub sync_status: String,
    pub sync_error: Option<String>,
    pub updated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SkillBindingRecord {
    pub skill_id: String,
    pub bot_id: String,
    pub enabled: bool,
    pub sync_status: String,
    pub sync_error: Option<String>,
    pub updated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct McpBindingRecord {
    pub server_id: String,
    pub bot_id: String,
    pub enabled: bool,
    pub sync_status: String,
    pub config_path: Option<String>,
    pub sync_error: Option<String>,
    pub updated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SkillViewEntryRecord {
    pub id: String,
    pub skill_id: Option<String>,
    pub plugin_id: Option<String>,
    pub source: String,
    pub runtime_id: String,
    pub view_path: String,
    pub link_target: String,
    pub verified_target: Option<String>,
    pub link_identity: Option<String>,
    pub pending_identity: Option<String>,
    pub temp_path: Option<String>,
    pub link_managed: bool,
    pub sync_status: String,
    pub sync_error: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct McpToolRecord {
    pub server_id: String,
    pub tool_name: String,
    pub description: Option<String>,
    pub annotations_json: Option<String>,
    pub fetched_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PluginUpdateJournalRecord {
    pub plugin_id: String,
    pub candidate_id: String,
    pub old_hash: Option<String>,
    pub new_hash: String,
    pub old_children_hash: Option<String>,
    pub new_children_hash: String,
    pub old_path: Option<String>,
    pub new_path: String,
    pub stage: String,
    pub created_at: i64,
    pub updated_at: i64,
}

impl PluginUpdateJournalRecord {
    pub fn stage_enum(&self) -> Option<UpdateStage> {
        UpdateStage::from_code(&self.stage)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionMcpSnapshotRecord {
    pub session_id: String,
    pub runtime_id: String,
    pub servers_json: String,
    pub snapshot_hash: String,
    pub created_at: i64,
}

/// 空会话 MCP 快照（`legacy_baseline=false`，无服务端条目）。
pub const EMPTY_MCP_SERVERS_JSON: &str = r#"{"legacy_baseline":false,"servers":[]}"#;

/// 规范 JSON 序列化（对象键排序，数组保持顺序），与扩展服务哈希口径一致。
pub fn canonical_json_text(value: &Value) -> String {
    match value {
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let body = keys
                .into_iter()
                .map(|key| {
                    format!(
                        "{}:{}",
                        serde_json::to_string(key).unwrap_or_default(),
                        canonical_json_text(&map[key])
                    )
                })
                .collect::<Vec<_>>()
                .join(",");
            format!("{{{body}}}")
        }
        Value::Array(items) => format!(
            "[{}]",
            items.iter().map(canonical_json_text).collect::<Vec<_>>().join(",")
        ),
        other => serde_json::to_string(other).unwrap_or_default(),
    }
}

/// 对 `servers_json` 求 ADR-048 规定的 `snapshot_hash`。
pub fn session_snapshot_hash(servers_json: &str) -> Result<String, StoreError> {
    let value: Value = serde_json::from_str(servers_json).map_err(|error| {
        StoreError::WriteTransactionFailed {
            code: None,
            message: format!("会话 MCP 快照 JSON 非法：{error}"),
        }
    })?;
    let canonical = canonical_json_text(&value);
    Ok(hex::encode(Sha256::digest(canonical.as_bytes())))
}

impl SessionMcpSnapshotRecord {
    /// 生成空快照记录（存储序列化一致；`snapshot_hash` 由规范 JSON 求得）。
    pub fn empty(
        session_id: impl Into<String>,
        runtime_id: impl Into<String>,
        created_at: i64,
    ) -> Result<Self, StoreError> {
        Ok(Self {
            session_id: session_id.into(),
            runtime_id: runtime_id.into(),
            servers_json: EMPTY_MCP_SERVERS_JSON.to_owned(),
            snapshot_hash: session_snapshot_hash(EMPTY_MCP_SERVERS_JSON)?,
            created_at,
        })
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum ExtensionsCommand {
    InsertPluginBundle {
        plugin: PluginRecord,
        skills: Vec<SkillRecord>,
        mcp_servers: Vec<McpServerRecord>,
    },
    InsertSkillAsset {
        skill: SkillRecord,
    },
    UpdateSkillContent {
        skill: SkillRecord,
    },
    InsertMcpAsset {
        server: McpServerRecord,
    },
    UpdateMcpContent {
        server: McpServerRecord,
    },
    SetTrust {
        kind: ExtensionAssetKind,
        id: String,
        expected_hash: String,
        expected_trust_epoch: i64,
        now: i64,
    },
    UntrustAsset {
        kind: ExtensionAssetKind,
        id: String,
        expected_trust_epoch: i64,
        now: i64,
    },
    UpsertBinding {
        kind: ExtensionAssetKind,
        id: String,
        bot_id: String,
        enabled: bool,
        sync_status: String,
        sync_error: Option<String>,
        config_path: Option<String>,
        now: i64,
    },
    SetBindingSync {
        kind: ExtensionAssetKind,
        id: String,
        bot_id: String,
        sync_status: String,
        sync_error: Option<String>,
        config_path: Option<String>,
        now: i64,
    },
    UpsertViewEntry {
        entry: SkillViewEntryRecord,
    },
    DeleteViewEntry {
        id: String,
    },
    MarkViewEntriesPendingRemove {
        kind: ExtensionAssetKind,
        id: String,
        runtime_id: Option<String>,
        now: i64,
    },
    ReplaceMcpTools {
        guard: McpToolCacheGuard,
        tools: Vec<McpToolRecord>,
    },
    InvalidateMcpTools {
        server_id: String,
    },
    PreparePluginUpdate {
        journal: PluginUpdateJournalRecord,
    },
    TransitionPluginJournal {
        plugin_id: String,
        candidate_id: String,
        expected_stage: String,
        new_stage: String,
        now: i64,
    },
    DeletePluginJournal {
        plugin_id: String,
        candidate_id: String,
        expected_stage: String,
    },
    CommitPluginUpdate {
        commit: PluginUpdateCommit,
    },
    RemoveAsset {
        kind: ExtensionAssetKind,
        id: String,
    },
    InsertSessionWithMcpSnapshot {
        session: Session,
        snapshot: SessionMcpSnapshotRecord,
    },
    InsertSessionSnapshotIfMissing {
        snapshot: SessionMcpSnapshotRecord,
    },
    RewriteSessionSnapshot {
        session_id: String,
        expected_snapshot_hash: String,
        servers_json: String,
        snapshot_hash: String,
        /// 过滤记录：仅 CAS 更新成功时在同一事务内写入 audit_log。
        audit: Option<crate::ops::AuditLogRecord>,
    },
    InsertAuditInline {
        record: crate::ops::AuditLogRecord,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct McpToolCacheGuard {
    pub server_id: String,
    pub expected_hash: String,
    pub expected_trust_epoch: i64,
    pub expected_plugin_id: Option<String>,
    pub expected_plugin_hash: Option<String>,
    pub expected_plugin_epoch: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PluginUpdateCommit {
    pub candidate_id: String,
    pub plugin: PluginRecord,
    pub old_hash: String,
    pub upsert_skills: Vec<SkillRecord>,
    pub removed_skills: Vec<String>,
    pub upsert_mcps: Vec<McpServerRecord>,
    pub removed_mcps: Vec<String>,
    pub new_entries: Vec<SkillViewEntryRecord>,
    pub now: i64,
}

pub(crate) fn apply_command(
    connection: &mut Connection,
    command: &ExtensionsCommand,
) -> Result<StoreOutcome, StoreError> {
    match command {
        ExtensionsCommand::InsertPluginBundle {
            plugin,
            skills,
            mcp_servers,
        } => {
            let transaction = connection.transaction().map_err(txn_failed)?;
            let affected = transaction
                .execute(
                    "INSERT INTO plugins (id, name, version, source, source_ref, commit_hash, manifest_json, \
                     hash, install_path, trusted_at, trust_hash, trust_epoch, status, created_at, updated_at) \
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)",
                    params![
                        plugin.id,
                        plugin.name,
                        plugin.version,
                        plugin.source,
                        plugin.source_ref,
                        plugin.commit_hash,
                        plugin.manifest_json,
                        plugin.hash,
                        plugin.install_path,
                        plugin.trusted_at,
                        plugin.trust_hash,
                        plugin.trust_epoch,
                        plugin.status,
                        plugin.created_at,
                        plugin.updated_at,
                    ],
                )
                .map_err(txn_failed)?;
            for skill in skills {
                insert_skill(&transaction, skill)?;
            }
            for server in mcp_servers {
                insert_mcp(&transaction, server)?;
            }
            transaction.commit().map_err(txn_failed)?;
            Ok(StoreOutcome::Applied { affected })
        }
        ExtensionsCommand::InsertSkillAsset { skill } => {
            let transaction = connection.transaction().map_err(txn_failed)?;
            let affected = insert_skill(&transaction, skill)?;
            transaction.commit().map_err(txn_failed)?;
            Ok(StoreOutcome::Applied { affected })
        }
        ExtensionsCommand::UpdateSkillContent { skill } => {
            let transaction = connection.transaction().map_err(txn_failed)?;
            let existing_plugin: Option<String> = transaction
                .query_row(
                    "SELECT plugin_id FROM skills WHERE id = ?1",
                    [skill.id.as_str()],
                    |row| row.get(0),
                )
                .optional()
                .map_err(txn_failed)?
                .flatten();
            if existing_plugin.is_some() {
                return Err(StoreError::Internal {
                    reason: "插件子 Skill 只能通过插件更新修改".to_owned(),
                });
            }
            let affected = transaction
                .execute(
                    "UPDATE skills SET name = ?2, path = ?3, hash = ?4, metadata_json = ?5, \
                     status = 'active', updated_at = ?6 WHERE id = ?1 AND source = 'standalone'",
                    params![
                        skill.id,
                        skill.name,
                        skill.path,
                        skill.hash,
                        skill.metadata_json,
                        skill.updated_at,
                    ],
                )
                .map_err(txn_failed)?;
            if affected > 0 {
                transaction
                    .execute(
                        "UPDATE skill_bindings SET enabled = 0, sync_status = 'pending', updated_at = ?2 \
                         WHERE skill_id = ?1",
                        params![skill.id, skill.updated_at],
                    )
                    .map_err(txn_failed)?;
                transaction
                    .execute(
                        "UPDATE skill_view_entries SET sync_status = 'pending_remove', sync_error = NULL, \
                         updated_at = ?2 WHERE skill_id = ?1",
                        params![skill.id, skill.updated_at],
                    )
                    .map_err(txn_failed)?;
            }
            transaction.commit().map_err(txn_failed)?;
            Ok(StoreOutcome::Applied { affected })
        }
        ExtensionsCommand::InsertMcpAsset { server } => {
            let transaction = connection.transaction().map_err(txn_failed)?;
            let affected = insert_mcp(&transaction, server)?;
            transaction.commit().map_err(txn_failed)?;
            Ok(StoreOutcome::Applied { affected })
        }
        ExtensionsCommand::UpdateMcpContent { server } => {
            let transaction = connection.transaction().map_err(txn_failed)?;
            let existing_plugin: Option<String> = transaction
                .query_row(
                    "SELECT plugin_id FROM mcp_servers WHERE id = ?1",
                    [server.id.as_str()],
                    |row| row.get(0),
                )
                .optional()
                .map_err(txn_failed)?
                .flatten();
            if existing_plugin.is_some() {
                return Err(StoreError::Internal {
                    reason: "插件子 MCP 只能通过插件更新修改".to_owned(),
                });
            }
            let affected = transaction
                .execute(
                    "UPDATE mcp_servers SET name = ?2, transport = ?3, config_json = ?4, \
                     secret_refs_json = ?5, hash = ?6, status = 'configured', updated_at = ?7 \
                     WHERE id = ?1 AND source = 'standalone'",
                    params![
                        server.id,
                        server.name,
                        server.transport,
                        server.config_json,
                        server.secret_refs_json,
                        server.hash,
                        server.updated_at,
                    ],
                )
                .map_err(txn_failed)?;
            if affected > 0 {
                transaction
                    .execute(
                        "UPDATE mcp_bindings SET enabled = 0, sync_status = 'pending', updated_at = ?2 \
                         WHERE server_id = ?1",
                        params![server.id, server.updated_at],
                    )
                    .map_err(txn_failed)?;
                transaction
                    .execute(
                        "DELETE FROM mcp_tool_cache WHERE server_id = ?1",
                        [server.id.as_str()],
                    )
                    .map_err(txn_failed)?;
            }
            transaction.commit().map_err(txn_failed)?;
            Ok(StoreOutcome::Applied { affected })
        }
        ExtensionsCommand::SetTrust {
            kind,
            id,
            expected_hash,
            expected_trust_epoch,
            now,
        } => {
            let transaction = connection.transaction().map_err(txn_failed)?;
            let table = asset_table(*kind);
            let sql = format!(
                "UPDATE {table} SET trusted_at = ?2, trust_hash = hash, \
                 trust_epoch = trust_epoch + 1, updated_at = ?3 \
                 WHERE id = ?1 AND hash = ?4 AND trust_epoch = ?5"
            );
            let affected = transaction
                .execute(
                    &sql,
                    params![id, now, now, expected_hash, expected_trust_epoch],
                )
                .map_err(txn_failed)?;
            transaction.commit().map_err(txn_failed)?;
            Ok(StoreOutcome::Applied { affected })
        }
        ExtensionsCommand::UntrustAsset {
            kind,
            id,
            expected_trust_epoch,
            now,
        } => {
            let transaction = connection.transaction().map_err(txn_failed)?;
            let table = asset_table(*kind);
            let sql = format!(
                "UPDATE {table} SET trusted_at = NULL, trust_hash = NULL, \
                 trust_epoch = trust_epoch + 1, updated_at = ?2 \
                 WHERE id = ?1 AND trust_epoch = ?3"
            );
            let affected = transaction
                .execute(&sql, params![id, now, expected_trust_epoch])
                .map_err(txn_failed)?;
            if affected > 0 {
                match kind {
                    ExtensionAssetKind::Plugin => {
                        transaction
                            .execute(
                                "UPDATE plugin_bindings SET enabled = 0, sync_status = 'pending', \
                                 updated_at = ?2 WHERE plugin_id = ?1",
                                params![id, now],
                            )
                            .map_err(txn_failed)?;
                        transaction
                            .execute(
                                "UPDATE skill_view_entries SET sync_status = 'pending_remove', \
                                 sync_error = NULL, updated_at = ?2 \
                                 WHERE plugin_id = ?1 OR skill_id IN (SELECT id FROM skills WHERE plugin_id = ?1)",
                                params![id, now],
                            )
                            .map_err(txn_failed)?;
                        transaction
                            .execute(
                                "DELETE FROM mcp_tool_cache WHERE server_id IN \
                                 (SELECT id FROM mcp_servers WHERE plugin_id = ?1)",
                                [id.as_str()],
                            )
                            .map_err(txn_failed)?;
                    }
                    ExtensionAssetKind::Skill => {
                        transaction
                            .execute(
                                "UPDATE skill_bindings SET enabled = 0, sync_status = 'pending', \
                                 updated_at = ?2 WHERE skill_id = ?1",
                                params![id, now],
                            )
                            .map_err(txn_failed)?;
                        transaction
                            .execute(
                                "UPDATE skill_view_entries SET sync_status = 'pending_remove', \
                                 sync_error = NULL, updated_at = ?2 WHERE skill_id = ?1",
                                params![id, now],
                            )
                            .map_err(txn_failed)?;
                    }
                    ExtensionAssetKind::Mcp => {
                        transaction
                            .execute(
                                "UPDATE mcp_bindings SET enabled = 0, sync_status = 'pending', \
                                 updated_at = ?2 WHERE server_id = ?1",
                                params![id, now],
                            )
                            .map_err(txn_failed)?;
                        transaction
                            .execute(
                                "DELETE FROM mcp_tool_cache WHERE server_id = ?1",
                                [id.as_str()],
                            )
                            .map_err(txn_failed)?;
                    }
                }
            }
            transaction.commit().map_err(txn_failed)?;
            Ok(StoreOutcome::Applied { affected })
        }
        ExtensionsCommand::UpsertBinding {
            kind,
            id,
            bot_id,
            enabled,
            sync_status,
            sync_error,
            config_path,
            now,
        } => {
            let transaction = connection.transaction().map_err(txn_failed)?;
            let bot_exists: Option<String> = transaction
                .query_row("SELECT id FROM bots WHERE id = ?1", [bot_id.as_str()], |row| {
                    row.get(0)
                })
                .optional()
                .map_err(txn_failed)?;
            if bot_exists.is_none() {
                return Ok(StoreOutcome::ExtensionRejected {
                    reason: "bot_not_found".to_owned(),
                });
            }
            match kind {
                ExtensionAssetKind::Plugin => {
                    let exists: Option<String> = transaction
                        .query_row("SELECT id FROM plugins WHERE id = ?1", [id.as_str()], |row| {
                            row.get(0)
                        })
                        .optional()
                        .map_err(txn_failed)?;
                    if exists.is_none() {
                        return Ok(StoreOutcome::ExtensionRejected {
                            reason: "plugin_not_found".to_owned(),
                        });
                    }
                    let affected = transaction
                        .execute(
                            "INSERT INTO plugin_bindings (plugin_id, bot_id, enabled, sync_status, \
                             sync_error, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6) \
                             ON CONFLICT(plugin_id, bot_id) DO UPDATE SET \
                             enabled = excluded.enabled, sync_status = excluded.sync_status, \
                             sync_error = excluded.sync_error, updated_at = excluded.updated_at",
                            params![
                                id,
                                bot_id,
                                i64::from(*enabled),
                                sync_status,
                                sync_error,
                                now
                            ],
                        )
                        .map_err(txn_failed)?;
                    transaction.commit().map_err(txn_failed)?;
                    Ok(StoreOutcome::Applied { affected })
                }
                ExtensionAssetKind::Skill => {
                    let source: Option<String> = transaction
                        .query_row(
                            "SELECT source FROM skills WHERE id = ?1",
                            [id.as_str()],
                            |row| row.get(0),
                        )
                        .optional()
                        .map_err(txn_failed)?;
                    match source.as_deref() {
                        None => Ok(StoreOutcome::ExtensionRejected {
                            reason: "skill_not_found".to_owned(),
                        }),
                        Some("plugin") => Ok(StoreOutcome::ExtensionRejected {
                            reason: "not_user_controllable".to_owned(),
                        }),
                        Some(_) => {
                            let affected = transaction
                                .execute(
                                    "INSERT INTO skill_bindings (skill_id, bot_id, enabled, sync_status, \
                                     sync_error, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6) \
                                     ON CONFLICT(skill_id, bot_id) DO UPDATE SET \
                                     enabled = excluded.enabled, sync_status = excluded.sync_status, \
                                     sync_error = excluded.sync_error, updated_at = excluded.updated_at",
                                    params![
                                        id,
                                        bot_id,
                                        i64::from(*enabled),
                                        sync_status,
                                        sync_error,
                                        now
                                    ],
                                )
                                .map_err(txn_failed)?;
                            transaction.commit().map_err(txn_failed)?;
                            Ok(StoreOutcome::Applied { affected })
                        }
                    }
                }
                ExtensionAssetKind::Mcp => {
                    let source: Option<String> = transaction
                        .query_row(
                            "SELECT source FROM mcp_servers WHERE id = ?1",
                            [id.as_str()],
                            |row| row.get(0),
                        )
                        .optional()
                        .map_err(txn_failed)?;
                    match source.as_deref() {
                        None => Ok(StoreOutcome::ExtensionRejected {
                            reason: "mcp_not_found".to_owned(),
                        }),
                        Some("plugin") => Ok(StoreOutcome::ExtensionRejected {
                            reason: "not_user_controllable".to_owned(),
                        }),
                        Some(_) => {
                            let affected = transaction
                                .execute(
                                    "INSERT INTO mcp_bindings (server_id, bot_id, enabled, sync_status, \
                                     config_path, sync_error, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7) \
                                     ON CONFLICT(server_id, bot_id) DO UPDATE SET \
                                     enabled = excluded.enabled, sync_status = excluded.sync_status, \
                                     config_path = COALESCE(excluded.config_path, mcp_bindings.config_path), \
                                     sync_error = excluded.sync_error, updated_at = excluded.updated_at",
                                    params![
                                        id,
                                        bot_id,
                                        i64::from(*enabled),
                                        sync_status,
                                        config_path,
                                        sync_error,
                                        now
                                    ],
                                )
                                .map_err(txn_failed)?;
                            transaction.commit().map_err(txn_failed)?;
                            Ok(StoreOutcome::Applied { affected })
                        }
                    }
                }
            }
        }
        ExtensionsCommand::SetBindingSync {
            kind,
            id,
            bot_id,
            sync_status,
            sync_error,
            config_path,
            now,
        } => {
            let transaction = connection.transaction().map_err(txn_failed)?;
            let affected = match kind {
                ExtensionAssetKind::Plugin => transaction
                    .execute(
                        "UPDATE plugin_bindings SET sync_status = ?3, sync_error = ?4, updated_at = ?5 \
                         WHERE plugin_id = ?1 AND bot_id = ?2",
                        params![id, bot_id, sync_status, sync_error, now],
                    )
                    .map_err(txn_failed)?,
                ExtensionAssetKind::Skill => transaction
                    .execute(
                        "UPDATE skill_bindings SET sync_status = ?3, sync_error = ?4, updated_at = ?5 \
                         WHERE skill_id = ?1 AND bot_id = ?2",
                        params![id, bot_id, sync_status, sync_error, now],
                    )
                    .map_err(txn_failed)?,
                ExtensionAssetKind::Mcp => transaction
                    .execute(
                        "UPDATE mcp_bindings SET sync_status = ?3, \
                         config_path = COALESCE(?6, config_path), sync_error = ?4, updated_at = ?5 \
                         WHERE server_id = ?1 AND bot_id = ?2",
                        params![id, bot_id, sync_status, sync_error, now, config_path],
                    )
                    .map_err(txn_failed)?,
            };
            transaction.commit().map_err(txn_failed)?;
            Ok(StoreOutcome::Applied { affected })
        }
        ExtensionsCommand::UpsertViewEntry { entry } => {
            let transaction = connection.transaction().map_err(txn_failed)?;
            let affected = upsert_view_entry(&transaction, entry)?;
            transaction.commit().map_err(txn_failed)?;
            Ok(StoreOutcome::Applied { affected })
        }
        ExtensionsCommand::DeleteViewEntry { id } => {
            let transaction = connection.transaction().map_err(txn_failed)?;
            let affected = transaction
                .execute("DELETE FROM skill_view_entries WHERE id = ?1", [id.as_str()])
                .map_err(txn_failed)?;
            transaction.commit().map_err(txn_failed)?;
            Ok(StoreOutcome::Applied { affected })
        }
        ExtensionsCommand::MarkViewEntriesPendingRemove {
            kind,
            id,
            runtime_id,
            now,
        } => {
            let transaction = connection.transaction().map_err(txn_failed)?;
            let affected = match kind {
                ExtensionAssetKind::Plugin => transaction
                    .execute(
                        "UPDATE skill_view_entries SET sync_status = 'pending_remove', sync_error = NULL, \
                         updated_at = ?2 WHERE (?3 IS NULL OR runtime_id = ?3) AND \
                         (plugin_id = ?1 OR skill_id IN (SELECT id FROM skills WHERE plugin_id = ?1))",
                        params![id, now, runtime_id],
                    )
                    .map_err(txn_failed)?,
                ExtensionAssetKind::Skill => transaction
                    .execute(
                        "UPDATE skill_view_entries SET sync_status = 'pending_remove', sync_error = NULL, \
                         updated_at = ?2 WHERE (?3 IS NULL OR runtime_id = ?3) AND skill_id = ?1",
                        params![id, now, runtime_id],
                    )
                    .map_err(txn_failed)?,
                ExtensionAssetKind::Mcp => 0,
            };
            transaction.commit().map_err(txn_failed)?;
            Ok(StoreOutcome::Applied { affected })
        }
        ExtensionsCommand::ReplaceMcpTools { guard, tools } => {
            let transaction = connection.transaction().map_err(txn_failed)?;
            let current: Option<(String, Option<i64>, i64, String)> = transaction
                .query_row(
                    "SELECT m.hash, m.trusted_at, m.trust_epoch, COALESCE(m.source, '') \
                     FROM mcp_servers m WHERE m.id = ?1",
                    [guard.server_id.as_str()],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
                )
                .optional()
                .map_err(txn_failed)?;
            let Some((hash, trusted_at, trust_epoch, _source)) = current else {
                return Ok(StoreOutcome::ExtensionStale {
                    reason: "asset_removed".to_owned(),
                });
            };
            if hash != guard.expected_hash
                || trust_epoch != guard.expected_trust_epoch
                || trusted_at.is_none()
            {
                return Ok(StoreOutcome::ExtensionStale {
                    reason: "trust_stale".to_owned(),
                });
            }
            if let (Some(plugin_id), Some(expected_plugin_hash), Some(expected_plugin_epoch)) = (
                guard.expected_plugin_id.as_deref(),
                guard.expected_plugin_hash.as_deref(),
                guard.expected_plugin_epoch,
            ) {
                let plugin: Option<(String, Option<i64>, i64)> = transaction
                    .query_row(
                        "SELECT hash, trusted_at, trust_epoch FROM plugins WHERE id = ?1",
                        [plugin_id],
                        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                    )
                    .optional()
                    .map_err(txn_failed)?;
                match plugin {
                    Some((phash, ptrusted, pepoch))
                        if phash == expected_plugin_hash
                            && ptrusted.is_some()
                            && pepoch == expected_plugin_epoch => {}
                    _ => {
                        return Ok(StoreOutcome::ExtensionStale {
                            reason: "plugin_changed".to_owned(),
                        });
                    }
                }
            }
            transaction
                .execute(
                    "DELETE FROM mcp_tool_cache WHERE server_id = ?1",
                    [guard.server_id.as_str()],
                )
                .map_err(txn_failed)?;
            for tool in tools {
                transaction
                    .execute(
                        "INSERT INTO mcp_tool_cache (server_id, tool_name, description, annotations_json, fetched_at) \
                         VALUES (?1, ?2, ?3, ?4, ?5)",
                        params![
                            tool.server_id,
                            tool.tool_name,
                            tool.description,
                            tool.annotations_json,
                            tool.fetched_at
                        ],
                    )
                    .map_err(txn_failed)?;
            }
            transaction.commit().map_err(txn_failed)?;
            Ok(StoreOutcome::Applied { affected: 1 })
        }
        ExtensionsCommand::InvalidateMcpTools { server_id } => {
            let transaction = connection.transaction().map_err(txn_failed)?;
            let affected = transaction
                .execute(
                    "DELETE FROM mcp_tool_cache WHERE server_id = ?1",
                    [server_id.as_str()],
                )
                .map_err(txn_failed)?;
            transaction.commit().map_err(txn_failed)?;
            Ok(StoreOutcome::Applied { affected })
        }
        ExtensionsCommand::PreparePluginUpdate { journal } => {
            let transaction = connection.transaction().map_err(txn_failed)?;
            let existing: Option<String> = transaction
                .query_row(
                    "SELECT stage FROM plugin_update_journal WHERE plugin_id = ?1",
                    [journal.plugin_id.as_str()],
                    |row| row.get(0),
                )
                .optional()
                .map_err(txn_failed)?;
            if let Some(stage) = existing {
                transaction.commit().map_err(txn_failed)?;
                return Ok(StoreOutcome::ExtensionInProgress { stage });
            }
            let affected = transaction
                .execute(
                    "INSERT INTO plugin_update_journal (plugin_id, candidate_id, old_hash, new_hash, \
                     old_children_hash, new_children_hash, old_path, new_path, stage, created_at, updated_at) \
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
                    params![
                        journal.plugin_id,
                        journal.candidate_id,
                        journal.old_hash,
                        journal.new_hash,
                        journal.old_children_hash,
                        journal.new_children_hash,
                        journal.old_path,
                        journal.new_path,
                        journal.stage,
                        journal.created_at,
                        journal.updated_at,
                    ],
                )
                .map_err(txn_failed)?;
            transaction.commit().map_err(txn_failed)?;
            Ok(StoreOutcome::Applied { affected })
        }
        ExtensionsCommand::TransitionPluginJournal {
            plugin_id,
            candidate_id,
            expected_stage,
            new_stage,
            now,
        } => {
            let transaction = connection.transaction().map_err(txn_failed)?;
            let affected = transaction
                .execute(
                    "UPDATE plugin_update_journal SET stage = ?4, updated_at = ?5 \
                     WHERE plugin_id = ?1 AND candidate_id = ?2 AND stage = ?3",
                    params![plugin_id, candidate_id, expected_stage, new_stage, now],
                )
                .map_err(txn_failed)?;
            transaction.commit().map_err(txn_failed)?;
            Ok(StoreOutcome::Applied { affected })
        }
        ExtensionsCommand::DeletePluginJournal {
            plugin_id,
            candidate_id,
            expected_stage,
        } => {
            let transaction = connection.transaction().map_err(txn_failed)?;
            let affected = transaction
                .execute(
                    "DELETE FROM plugin_update_journal \
                     WHERE plugin_id = ?1 AND candidate_id = ?2 AND stage = ?3",
                    params![plugin_id, candidate_id, expected_stage],
                )
                .map_err(txn_failed)?;
            transaction.commit().map_err(txn_failed)?;
            Ok(StoreOutcome::Applied { affected })
        }
        ExtensionsCommand::CommitPluginUpdate { commit } => {
            apply_commit_plugin_update(connection, commit)
        }
        ExtensionsCommand::RemoveAsset { kind, id } => {
            let transaction = connection.transaction().map_err(txn_failed)?;
            let affected = match kind {
                ExtensionAssetKind::Plugin => {
                    transaction
                        .execute(
                            "DELETE FROM plugin_update_journal WHERE plugin_id = ?1",
                            [id.as_str()],
                        )
                        .map_err(txn_failed)?;
                    transaction
                        .execute("DELETE FROM plugins WHERE id = ?1", [id.as_str()])
                        .map_err(txn_failed)?
                }
                ExtensionAssetKind::Skill => transaction
                    .execute(
                        "DELETE FROM skills WHERE id = ?1 AND source = 'standalone'",
                        [id.as_str()],
                    )
                    .map_err(txn_failed)?,
                ExtensionAssetKind::Mcp => transaction
                    .execute(
                        "DELETE FROM mcp_servers WHERE id = ?1 AND source = 'standalone'",
                        [id.as_str()],
                    )
                    .map_err(txn_failed)?,
            };
            transaction.commit().map_err(txn_failed)?;
            Ok(StoreOutcome::Applied { affected })
        }
        ExtensionsCommand::InsertSessionWithMcpSnapshot { session, snapshot } => {
            let transaction = connection.transaction().map_err(txn_failed)?;
            insert_session_row(&transaction, session)?;
            transaction
                .execute(
                    "INSERT INTO session_mcp_snapshots (session_id, runtime_id, servers_json, \
                     snapshot_hash, created_at) VALUES (?1, ?2, ?3, ?4, ?5)",
                    params![
                        snapshot.session_id,
                        snapshot.runtime_id,
                        snapshot.servers_json,
                        snapshot.snapshot_hash,
                        snapshot.created_at,
                    ],
                )
                .map_err(txn_failed)?;
            transaction.commit().map_err(txn_failed)?;
            Ok(StoreOutcome::Applied { affected: 1 })
        }
        ExtensionsCommand::InsertSessionSnapshotIfMissing { snapshot } => {
            let transaction = connection.transaction().map_err(txn_failed)?;
            let affected = transaction
                .execute(
                    "INSERT INTO session_mcp_snapshots (session_id, runtime_id, servers_json, \
                     snapshot_hash, created_at) VALUES (?1, ?2, ?3, ?4, ?5) \
                     ON CONFLICT(session_id) DO NOTHING",
                    params![
                        snapshot.session_id,
                        snapshot.runtime_id,
                        snapshot.servers_json,
                        snapshot.snapshot_hash,
                        snapshot.created_at,
                    ],
                )
                .map_err(txn_failed)?;
            transaction.commit().map_err(txn_failed)?;
            Ok(StoreOutcome::Applied { affected })
        }
        ExtensionsCommand::RewriteSessionSnapshot {
            session_id,
            expected_snapshot_hash,
            servers_json,
            snapshot_hash,
            audit,
        } => {
            let transaction = connection.transaction().map_err(txn_failed)?;
            let affected = transaction
                .execute(
                    "UPDATE session_mcp_snapshots SET servers_json = ?3, snapshot_hash = ?4 \
                     WHERE session_id = ?1 AND snapshot_hash = ?2",
                    params![session_id, expected_snapshot_hash, servers_json, snapshot_hash],
                )
                .map_err(txn_failed)?;
            if affected == 1 {
                if let Some(record) = audit {
                    transaction
                        .execute(
                            "INSERT INTO audit_log (id, session_id, runtime_id, actor, action, resource, detail, result, ts) \
                             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                            params![
                                record.id,
                                record.session_id,
                                record.runtime_id,
                                record.actor,
                                record.action,
                                record.resource,
                                record.detail,
                                record.result,
                                record.ts,
                            ],
                        )
                        .map_err(txn_failed)?;
                }
            }
            transaction.commit().map_err(txn_failed)?;
            Ok(StoreOutcome::Applied { affected })
        }
        ExtensionsCommand::InsertAuditInline { record } => {
            let transaction = connection.transaction().map_err(txn_failed)?;
            let affected = transaction
                .execute(
                    "INSERT INTO audit_log (id, session_id, runtime_id, actor, action, resource, detail, result, ts) \
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                    params![
                        record.id,
                        record.session_id,
                        record.runtime_id,
                        record.actor,
                        record.action,
                        record.resource,
                        record.detail,
                        record.result,
                        record.ts,
                    ],
                )
                .map_err(txn_failed)?;
            transaction.commit().map_err(txn_failed)?;
            Ok(StoreOutcome::Applied { affected })
        }
    }
}

fn apply_commit_plugin_update(
    connection: &mut Connection,
    commit: &PluginUpdateCommit,
) -> Result<StoreOutcome, StoreError> {
    let transaction = connection.transaction().map_err(txn_failed)?;
    let journal_ok: Option<String> = transaction
        .query_row(
            "SELECT candidate_id FROM plugin_update_journal \
             WHERE plugin_id = ?1 AND candidate_id = ?2 AND stage = 'switching'",
            params![commit.plugin.id, commit.candidate_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(txn_failed)?;
    if journal_ok.is_none() {
        transaction.commit().map_err(txn_failed)?;
        return Ok(StoreOutcome::ExtensionConflict);
    }
    let current_hash: Option<String> = transaction
        .query_row(
            "SELECT hash FROM plugins WHERE id = ?1",
            [commit.plugin.id.as_str()],
            |row| row.get(0),
        )
        .optional()
        .map_err(txn_failed)?;
    if current_hash.as_deref() != Some(commit.old_hash.as_str()) {
        transaction.commit().map_err(txn_failed)?;
        return Ok(StoreOutcome::ExtensionConflict);
    }
    let affected = transaction
        .execute(
            "UPDATE plugins SET name = ?2, version = ?3, source = ?4, source_ref = ?5, \
             commit_hash = ?6, manifest_json = ?7, hash = ?8, install_path = ?9, \
             trusted_at = ?10, trust_hash = ?11, trust_epoch = ?12, status = ?13, updated_at = ?14 \
             WHERE id = ?1",
            params![
                commit.plugin.id,
                commit.plugin.name,
                commit.plugin.version,
                commit.plugin.source,
                commit.plugin.source_ref,
                commit.plugin.commit_hash,
                commit.plugin.manifest_json,
                commit.plugin.hash,
                commit.plugin.install_path,
                commit.plugin.trusted_at,
                commit.plugin.trust_hash,
                commit.plugin.trust_epoch,
                commit.plugin.status,
                commit.plugin.updated_at,
            ],
        )
        .map_err(txn_failed)?;
    for skill_id in &commit.removed_skills {
        transaction
            .execute(
                "UPDATE skill_view_entries SET sync_status = 'pending_remove', sync_error = NULL, \
                 updated_at = ?2 WHERE skill_id = ?1",
                params![skill_id, commit.now],
            )
            .map_err(txn_failed)?;
        transaction
            .execute(
                "DELETE FROM skills WHERE id = ?1 AND plugin_id = ?2",
                params![skill_id, commit.plugin.id],
            )
            .map_err(txn_failed)?;
    }
    for server_id in &commit.removed_mcps {
        transaction
            .execute(
                "DELETE FROM mcp_tool_cache WHERE server_id = ?1",
                [server_id.as_str()],
            )
            .map_err(txn_failed)?;
        transaction
            .execute(
                "DELETE FROM mcp_servers WHERE id = ?1 AND plugin_id = ?2",
                params![server_id, commit.plugin.id],
            )
            .map_err(txn_failed)?;
    }
    for skill in &commit.upsert_skills {
        let exists: Option<String> = transaction
            .query_row("SELECT id FROM skills WHERE id = ?1", [skill.id.as_str()], |row| {
                row.get(0)
            })
            .optional()
            .map_err(txn_failed)?;
        if exists.is_some() {
            transaction
                .execute(
                    "UPDATE skills SET name = ?2, path = ?3, hash = ?4, metadata_json = ?5, \
                     status = ?6, updated_at = ?7 WHERE id = ?1",
                    params![
                        skill.id,
                        skill.name,
                        skill.path,
                        skill.hash,
                        skill.metadata_json,
                        skill.status,
                        skill.updated_at
                    ],
                )
                .map_err(txn_failed)?;
            transaction
                .execute(
                    "UPDATE skill_view_entries SET link_target = ?2, sync_status = 'pending', \
                     sync_error = NULL, updated_at = ?3 WHERE skill_id = ?1",
                    params![skill.id, skill.path, commit.now],
                )
                .map_err(txn_failed)?;
        } else {
            insert_skill(&transaction, skill)?;
        }
    }
    for server in &commit.upsert_mcps {
        let exists: Option<String> = transaction
            .query_row(
                "SELECT id FROM mcp_servers WHERE id = ?1",
                [server.id.as_str()],
                |row| row.get(0),
            )
            .optional()
            .map_err(txn_failed)?;
        if exists.is_some() {
            transaction
                .execute(
                    "UPDATE mcp_servers SET name = ?2, transport = ?3, config_json = ?4, \
                     secret_refs_json = ?5, hash = ?6, status = ?7, updated_at = ?8 WHERE id = ?1",
                    params![
                        server.id,
                        server.name,
                        server.transport,
                        server.config_json,
                        server.secret_refs_json,
                        server.hash,
                        server.status,
                        server.updated_at
                    ],
                )
                .map_err(txn_failed)?;
        } else {
            insert_mcp(&transaction, server)?;
        }
    }
    transaction
        .execute(
            "DELETE FROM mcp_tool_cache WHERE server_id IN \
             (SELECT id FROM mcp_servers WHERE plugin_id = ?1)",
            [commit.plugin.id.as_str()],
        )
        .map_err(txn_failed)?;
    for entry in &commit.new_entries {
        upsert_view_entry(&transaction, entry)?;
    }
    transaction
        .execute(
            "UPDATE plugin_bindings SET sync_status = 'pending', sync_error = NULL, updated_at = ?2 \
             WHERE plugin_id = ?1",
            params![commit.plugin.id, commit.now],
        )
        .map_err(txn_failed)?;
    transaction
        .execute(
            "UPDATE plugin_update_journal SET stage = 'committed', updated_at = ?2 \
             WHERE plugin_id = ?1 AND candidate_id = ?3 AND stage = 'switching'",
            params![commit.plugin.id, commit.now, commit.candidate_id],
        )
        .map_err(txn_failed)?;
    transaction.commit().map_err(txn_failed)?;
    Ok(StoreOutcome::Applied { affected })
}

fn asset_table(kind: ExtensionAssetKind) -> &'static str {
    match kind {
        ExtensionAssetKind::Plugin => "plugins",
        ExtensionAssetKind::Skill => "skills",
        ExtensionAssetKind::Mcp => "mcp_servers",
    }
}

fn insert_skill(connection: &Connection, skill: &SkillRecord) -> Result<usize, StoreError> {
    connection
        .execute(
            "INSERT INTO skills (id, name, source, plugin_id, path, hash, metadata_json, \
             trusted_at, trust_hash, trust_epoch, status, created_at, updated_at) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
            params![
                skill.id,
                skill.name,
                skill.source,
                skill.plugin_id,
                skill.path,
                skill.hash,
                skill.metadata_json,
                skill.trusted_at,
                skill.trust_hash,
                skill.trust_epoch,
                skill.status,
                skill.created_at,
                skill.updated_at,
            ],
        )
        .map_err(StoreError::from)
}

fn insert_mcp(connection: &Connection, server: &McpServerRecord) -> Result<usize, StoreError> {
    connection
        .execute(
            "INSERT INTO mcp_servers (id, name, source, plugin_id, transport, config_json, \
             secret_refs_json, hash, trusted_at, trust_hash, trust_epoch, status, created_at, updated_at) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)",
            params![
                server.id,
                server.name,
                server.source,
                server.plugin_id,
                server.transport,
                server.config_json,
                server.secret_refs_json,
                server.hash,
                server.trusted_at,
                server.trust_hash,
                server.trust_epoch,
                server.status,
                server.created_at,
                server.updated_at,
            ],
        )
        .map_err(StoreError::from)
}

fn upsert_view_entry(
    connection: &Connection,
    entry: &SkillViewEntryRecord,
) -> Result<usize, StoreError> {
    connection
        .execute(
            "INSERT INTO skill_view_entries (id, skill_id, plugin_id, source, runtime_id, view_path, \
             link_target, verified_target, link_identity, pending_identity, temp_path, link_managed, \
             sync_status, sync_error, created_at, updated_at) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16) \
             ON CONFLICT(runtime_id, view_path) DO UPDATE SET \
             skill_id = excluded.skill_id, plugin_id = excluded.plugin_id, source = excluded.source, \
             link_target = excluded.link_target, verified_target = excluded.verified_target, \
             link_identity = excluded.link_identity, pending_identity = excluded.pending_identity, \
             temp_path = excluded.temp_path, link_managed = excluded.link_managed, \
             sync_status = excluded.sync_status, sync_error = excluded.sync_error, \
             updated_at = excluded.updated_at",
            params![
                entry.id,
                entry.skill_id,
                entry.plugin_id,
                entry.source,
                entry.runtime_id,
                entry.view_path,
                entry.link_target,
                entry.verified_target,
                entry.link_identity,
                entry.pending_identity,
                entry.temp_path,
                i64::from(entry.link_managed),
                entry.sync_status,
                entry.sync_error,
                entry.created_at,
                entry.updated_at,
            ],
        )
        .map_err(StoreError::from)
}

fn insert_session_row(connection: &Connection, session: &Session) -> Result<usize, StoreError> {
    let config = serde_json::to_string(&session.config).map_err(|error| StoreError::Internal {
        reason: format!("sessions.config 序列化失败：{error}"),
    })?;
    let token_usage =
        serde_json::to_string(&session.token_usage).map_err(|error| StoreError::Internal {
            reason: format!("sessions.token_usage 序列化失败：{error}"),
        })?;
    let shard_id = i64::from(crate::layout::shard_for(session.id.as_str()));
    let allowed_bots = serde_json::to_string(&session.allowed_bots).map_err(|error| StoreError::Internal {
        reason: format!("sessions.allowed_bots_json 序列化失败：{error}"),
    })?;
    let delegation_counts = serde_json::to_string(&session.bot_delegation_counts).map_err(|error| {
        StoreError::Internal {
            reason: format!("sessions.bot_delegation_counts_json 序列化失败：{error}"),
        }
    })?;
    connection
        .execute(
            "INSERT INTO sessions (id, runtime_id, workspace_id, parent_session_id, title, status, \
             model, thinking_depth, permission_mode, system_prompt, config, token_usage, created_at, updated_at, closed_at, bot_id, session_type, bot_name_snapshot, allowed_bots_json, bot_delegation_counts_json, shard_id, deletion_pending) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, 0)",
            params![
                session.id.as_str(),
                session.runtime_id.as_str(),
                session.workspace_id.as_ref().map(|value| value.as_str()),
                session.parent_session_id.as_ref().map(|value| value.as_str()),
                session.title,
                session.status.as_str(),
                session.model,
                session.thinking_depth,
                session.permission_mode.as_str(),
                session.system_prompt,
                config,
                token_usage,
                session.created_at,
                session.updated_at,
                session.closed_at,
                session.bot_id.as_ref().map(|value| value.as_str()),
                session.session_type.as_str(),
                session.bot_name_snapshot,
                allowed_bots,
                delegation_counts,
                shard_id,
            ],
        )
        .map_err(StoreError::from)
}

// ---------------------------------------------------------------------------
// Read helpers (ReadPool)
// ---------------------------------------------------------------------------

const PLUGIN_COLUMNS: &str = "id, name, version, source, source_ref, commit_hash, manifest_json, \
    hash, install_path, trusted_at, trust_hash, trust_epoch, status, created_at, updated_at";
const SKILL_COLUMNS: &str = "id, name, source, plugin_id, path, hash, metadata_json, trusted_at, \
    trust_hash, trust_epoch, status, created_at, updated_at";
const MCP_COLUMNS: &str = "id, name, source, plugin_id, transport, config_json, secret_refs_json, \
    hash, trusted_at, trust_hash, trust_epoch, status, created_at, updated_at";
const PLUGIN_BINDING_COLUMNS: &str = "plugin_id, bot_id, enabled, sync_status, sync_error, updated_at";
const SKILL_BINDING_COLUMNS: &str = "skill_id, bot_id, enabled, sync_status, sync_error, updated_at";
const MCP_BINDING_COLUMNS: &str =
    "server_id, bot_id, enabled, sync_status, config_path, sync_error, updated_at";
const VIEW_ENTRY_COLUMNS: &str = "id, skill_id, plugin_id, source, runtime_id, view_path, link_target, \
    verified_target, link_identity, pending_identity, temp_path, link_managed, sync_status, sync_error, \
    created_at, updated_at";
const JOURNAL_COLUMNS: &str = "plugin_id, candidate_id, old_hash, new_hash, old_children_hash, \
    new_children_hash, old_path, new_path, stage, created_at, updated_at";
const SNAPSHOT_COLUMNS: &str = "session_id, runtime_id, servers_json, snapshot_hash, created_at";

fn read_plugin(row: &Row<'_>) -> rusqlite::Result<PluginRecord> {
    Ok(PluginRecord {
        id: row.get(0)?,
        name: row.get(1)?,
        version: row.get(2)?,
        source: row.get(3)?,
        source_ref: row.get(4)?,
        commit_hash: row.get(5)?,
        manifest_json: row.get(6)?,
        hash: row.get(7)?,
        install_path: row.get(8)?,
        trusted_at: row.get(9)?,
        trust_hash: row.get(10)?,
        trust_epoch: row.get(11)?,
        status: row.get(12)?,
        created_at: row.get(13)?,
        updated_at: row.get(14)?,
    })
}

fn read_skill(row: &Row<'_>) -> rusqlite::Result<SkillRecord> {
    Ok(SkillRecord {
        id: row.get(0)?,
        name: row.get(1)?,
        source: row.get(2)?,
        plugin_id: row.get(3)?,
        path: row.get(4)?,
        hash: row.get(5)?,
        metadata_json: row.get(6)?,
        trusted_at: row.get(7)?,
        trust_hash: row.get(8)?,
        trust_epoch: row.get(9)?,
        status: row.get(10)?,
        created_at: row.get(11)?,
        updated_at: row.get(12)?,
    })
}

fn read_mcp(row: &Row<'_>) -> rusqlite::Result<McpServerRecord> {
    Ok(McpServerRecord {
        id: row.get(0)?,
        name: row.get(1)?,
        source: row.get(2)?,
        plugin_id: row.get(3)?,
        transport: row.get(4)?,
        config_json: row.get(5)?,
        secret_refs_json: row.get(6)?,
        hash: row.get(7)?,
        trusted_at: row.get(8)?,
        trust_hash: row.get(9)?,
        trust_epoch: row.get(10)?,
        status: row.get(11)?,
        created_at: row.get(12)?,
        updated_at: row.get(13)?,
    })
}

fn read_plugin_binding(row: &Row<'_>) -> rusqlite::Result<PluginBindingRecord> {
    Ok(PluginBindingRecord {
        plugin_id: row.get(0)?,
        bot_id: row.get(1)?,
        enabled: row.get::<_, i64>(2)? != 0,
        sync_status: row.get(3)?,
        sync_error: row.get(4)?,
        updated_at: row.get(5)?,
    })
}

fn read_skill_binding(row: &Row<'_>) -> rusqlite::Result<SkillBindingRecord> {
    Ok(SkillBindingRecord {
        skill_id: row.get(0)?,
        bot_id: row.get(1)?,
        enabled: row.get::<_, i64>(2)? != 0,
        sync_status: row.get(3)?,
        sync_error: row.get(4)?,
        updated_at: row.get(5)?,
    })
}

fn read_mcp_binding(row: &Row<'_>) -> rusqlite::Result<McpBindingRecord> {
    Ok(McpBindingRecord {
        server_id: row.get(0)?,
        bot_id: row.get(1)?,
        enabled: row.get::<_, i64>(2)? != 0,
        sync_status: row.get(3)?,
        config_path: row.get(4)?,
        sync_error: row.get(5)?,
        updated_at: row.get(6)?,
    })
}

fn read_view_entry(row: &Row<'_>) -> rusqlite::Result<SkillViewEntryRecord> {
    Ok(SkillViewEntryRecord {
        id: row.get(0)?,
        skill_id: row.get(1)?,
        plugin_id: row.get(2)?,
        source: row.get(3)?,
        runtime_id: row.get(4)?,
        view_path: row.get(5)?,
        link_target: row.get(6)?,
        verified_target: row.get(7)?,
        link_identity: row.get(8)?,
        pending_identity: row.get(9)?,
        temp_path: row.get(10)?,
        link_managed: row.get::<_, i64>(11)? != 0,
        sync_status: row.get(12)?,
        sync_error: row.get(13)?,
        created_at: row.get(14)?,
        updated_at: row.get(15)?,
    })
}

fn read_journal(row: &Row<'_>) -> rusqlite::Result<PluginUpdateJournalRecord> {
    Ok(PluginUpdateJournalRecord {
        plugin_id: row.get(0)?,
        candidate_id: row.get(1)?,
        old_hash: row.get(2)?,
        new_hash: row.get(3)?,
        old_children_hash: row.get(4)?,
        new_children_hash: row.get(5)?,
        old_path: row.get(6)?,
        new_path: row.get(7)?,
        stage: row.get(8)?,
        created_at: row.get(9)?,
        updated_at: row.get(10)?,
    })
}

fn read_snapshot(row: &Row<'_>) -> rusqlite::Result<SessionMcpSnapshotRecord> {
    Ok(SessionMcpSnapshotRecord {
        session_id: row.get(0)?,
        runtime_id: row.get(1)?,
        servers_json: row.get(2)?,
        snapshot_hash: row.get(3)?,
        created_at: row.get(4)?,
    })
}

impl ReadPool {
    pub async fn extension_plugins(&self) -> Result<Vec<PluginRecord>, StoreError> {
        self.with_connection(|connection| {
            let mut statement =
                connection.prepare(&format!("SELECT {PLUGIN_COLUMNS} FROM plugins ORDER BY name ASC, id ASC"))?;
            let rows = statement.query_map([], read_plugin)?;
            let mut items = Vec::new();
            for row in rows {
                items.push(row?);
            }
            Ok(items)
        })
        .await
    }

    pub async fn extension_plugin(&self, id: &str) -> Result<Option<PluginRecord>, StoreError> {
        let id = id.to_owned();
        self.with_connection(move |connection| {
            connection
                .query_row(
                    &format!("SELECT {PLUGIN_COLUMNS} FROM plugins WHERE id = ?1"),
                    [id.as_str()],
                    read_plugin,
                )
                .optional()
                .map_err(StoreError::from)
        })
        .await
    }

    pub async fn extension_skills(&self) -> Result<Vec<SkillRecord>, StoreError> {
        self.with_connection(|connection| {
            let mut statement = connection.prepare(&format!(
                "SELECT {SKILL_COLUMNS} FROM skills ORDER BY source ASC, name ASC, id ASC"
            ))?;
            let rows = statement.query_map([], read_skill)?;
            let mut items = Vec::new();
            for row in rows {
                items.push(row?);
            }
            Ok(items)
        })
        .await
    }

    pub async fn extension_skill(&self, id: &str) -> Result<Option<SkillRecord>, StoreError> {
        let id = id.to_owned();
        self.with_connection(move |connection| {
            connection
                .query_row(
                    &format!("SELECT {SKILL_COLUMNS} FROM skills WHERE id = ?1"),
                    [id.as_str()],
                    read_skill,
                )
                .optional()
                .map_err(StoreError::from)
        })
        .await
    }

    pub async fn extension_skills_for_plugin(
        &self,
        plugin_id: &str,
    ) -> Result<Vec<SkillRecord>, StoreError> {
        let plugin_id = plugin_id.to_owned();
        self.with_connection(move |connection| {
            let mut statement = connection.prepare(&format!(
                "SELECT {SKILL_COLUMNS} FROM skills WHERE plugin_id = ?1 ORDER BY name ASC, id ASC"
            ))?;
            let rows = statement.query_map([plugin_id.as_str()], read_skill)?;
            let mut items = Vec::new();
            for row in rows {
                items.push(row?);
            }
            Ok(items)
        })
        .await
    }

    pub async fn extension_mcp_servers(&self) -> Result<Vec<McpServerRecord>, StoreError> {
        self.with_connection(|connection| {
            let mut statement = connection.prepare(&format!(
                "SELECT {MCP_COLUMNS} FROM mcp_servers ORDER BY source ASC, name ASC, id ASC"
            ))?;
            let rows = statement.query_map([], read_mcp)?;
            let mut items = Vec::new();
            for row in rows {
                items.push(row?);
            }
            Ok(items)
        })
        .await
    }

    pub async fn extension_mcp_server(
        &self,
        id: &str,
    ) -> Result<Option<McpServerRecord>, StoreError> {
        let id = id.to_owned();
        self.with_connection(move |connection| {
            connection
                .query_row(
                    &format!("SELECT {MCP_COLUMNS} FROM mcp_servers WHERE id = ?1"),
                    [id.as_str()],
                    read_mcp,
                )
                .optional()
                .map_err(StoreError::from)
        })
        .await
    }

    pub async fn extension_mcp_servers_for_plugin(
        &self,
        plugin_id: &str,
    ) -> Result<Vec<McpServerRecord>, StoreError> {
        let plugin_id = plugin_id.to_owned();
        self.with_connection(move |connection| {
            let mut statement = connection.prepare(&format!(
                "SELECT {MCP_COLUMNS} FROM mcp_servers WHERE plugin_id = ?1 ORDER BY name ASC, id ASC"
            ))?;
            let rows = statement.query_map([plugin_id.as_str()], read_mcp)?;
            let mut items = Vec::new();
            for row in rows {
                items.push(row?);
            }
            Ok(items)
        })
        .await
    }

    pub async fn extension_plugin_bindings(
        &self,
    ) -> Result<Vec<PluginBindingRecord>, StoreError> {
        self.with_connection(|connection| {
            let mut statement = connection.prepare(&format!(
                "SELECT {PLUGIN_BINDING_COLUMNS} FROM plugin_bindings ORDER BY plugin_id ASC, bot_id ASC"
            ))?;
            let rows = statement.query_map([], read_plugin_binding)?;
            let mut items = Vec::new();
            for row in rows {
                items.push(row?);
            }
            Ok(items)
        })
        .await
    }

    pub async fn extension_skill_bindings(&self) -> Result<Vec<SkillBindingRecord>, StoreError> {
        self.with_connection(|connection| {
            let mut statement = connection.prepare(&format!(
                "SELECT {SKILL_BINDING_COLUMNS} FROM skill_bindings ORDER BY skill_id ASC, bot_id ASC"
            ))?;
            let rows = statement.query_map([], read_skill_binding)?;
            let mut items = Vec::new();
            for row in rows {
                items.push(row?);
            }
            Ok(items)
        })
        .await
    }

    pub async fn extension_mcp_bindings(&self) -> Result<Vec<McpBindingRecord>, StoreError> {
        self.with_connection(|connection| {
            let mut statement = connection.prepare(&format!(
                "SELECT {MCP_BINDING_COLUMNS} FROM mcp_bindings ORDER BY server_id ASC, bot_id ASC"
            ))?;
            let rows = statement.query_map([], read_mcp_binding)?;
            let mut items = Vec::new();
            for row in rows {
                items.push(row?);
            }
            Ok(items)
        })
        .await
    }

    pub async fn extension_view_entries(&self) -> Result<Vec<SkillViewEntryRecord>, StoreError> {
        self.with_connection(|connection| {
            let mut statement = connection.prepare(&format!(
                "SELECT {VIEW_ENTRY_COLUMNS} FROM skill_view_entries ORDER BY runtime_id ASC, view_path ASC"
            ))?;
            let rows = statement.query_map([], read_view_entry)?;
            let mut items = Vec::new();
            for row in rows {
                items.push(row?);
            }
            Ok(items)
        })
        .await
    }

    pub async fn extension_view_entry(
        &self,
        id: &str,
    ) -> Result<Option<SkillViewEntryRecord>, StoreError> {
        let id = id.to_owned();
        self.with_connection(move |connection| {
            connection
                .query_row(
                    &format!("SELECT {VIEW_ENTRY_COLUMNS} FROM skill_view_entries WHERE id = ?1"),
                    [id.as_str()],
                    read_view_entry,
                )
                .optional()
                .map_err(StoreError::from)
        })
        .await
    }

    pub async fn extension_journal(
        &self,
        plugin_id: &str,
    ) -> Result<Option<PluginUpdateJournalRecord>, StoreError> {
        let plugin_id = plugin_id.to_owned();
        self.with_connection(move |connection| {
            connection
                .query_row(
                    &format!("SELECT {JOURNAL_COLUMNS} FROM plugin_update_journal WHERE plugin_id = ?1"),
                    [plugin_id.as_str()],
                    read_journal,
                )
                .optional()
                .map_err(StoreError::from)
        })
        .await
    }

    pub async fn extension_journals(
        &self,
    ) -> Result<Vec<PluginUpdateJournalRecord>, StoreError> {
        self.with_connection(|connection| {
            let mut statement = connection.prepare(&format!(
                "SELECT {JOURNAL_COLUMNS} FROM plugin_update_journal ORDER BY created_at ASC, plugin_id ASC"
            ))?;
            let rows = statement.query_map([], read_journal)?;
            let mut items = Vec::new();
            for row in rows {
                items.push(row?);
            }
            Ok(items)
        })
        .await
    }

    pub async fn extension_mcp_tools(
        &self,
        server_id: &str,
    ) -> Result<Vec<McpToolRecord>, StoreError> {
        let server_id = server_id.to_owned();
        self.with_connection(move |connection| {
            let mut statement = connection.prepare(
                "SELECT server_id, tool_name, description, annotations_json, fetched_at \
                 FROM mcp_tool_cache WHERE server_id = ?1 ORDER BY tool_name ASC",
            )?;
            let rows = statement.query_map([server_id.as_str()], |row| {
                Ok(McpToolRecord {
                    server_id: row.get(0)?,
                    tool_name: row.get(1)?,
                    description: row.get(2)?,
                    annotations_json: row.get(3)?,
                    fetched_at: row.get(4)?,
                })
            })?;
            let mut items = Vec::new();
            for row in rows {
                items.push(row?);
            }
            Ok(items)
        })
        .await
    }

    pub async fn session_mcp_snapshot(
        &self,
        session_id: &str,
    ) -> Result<Option<SessionMcpSnapshotRecord>, StoreError> {
        let session_id = session_id.to_owned();
        self.with_connection(move |connection| {
            connection
                .query_row(
                    &format!("SELECT {SNAPSHOT_COLUMNS} FROM session_mcp_snapshots WHERE session_id = ?1"),
                    [session_id.as_str()],
                    read_snapshot,
                )
                .optional()
                .map_err(StoreError::from)
        })
        .await
    }

    pub async fn extension_notices(&self, limit: usize) -> Result<Vec<crate::ops::AuditLogRecord>, StoreError> {
        let limit = i64::try_from(limit).unwrap_or(100);
        self.with_connection(move |connection| {
            let mut statement = connection.prepare(
                "SELECT id, session_id, runtime_id, actor, action, resource, detail, result, ts \
                 FROM audit_log WHERE action IN ('extensions.snapshot_stale', 'extensions.link_conflict') \
                 ORDER BY ts DESC, id DESC LIMIT ?1",
            )?;
            let rows = statement.query_map([limit], crate::ops::read_audit_row)?;
            let mut items = Vec::new();
            for row in rows {
                items.push(row?);
            }
            Ok(items)
        })
        .await
    }

    pub async fn extension_all_journal_plugins(&self) -> Result<Vec<String>, StoreError> {
        self.with_connection(|connection| {
            let mut statement =
                connection.prepare("SELECT plugin_id FROM plugin_update_journal ORDER BY plugin_id ASC")?;
            let rows = statement.query_map([], |row| row.get::<_, String>(0))?;
            let mut items = Vec::new();
            for row in rows {
                items.push(row?);
            }
            Ok(items)
        })
        .await
    }

    pub async fn session_permission_mode(&self, session_id: &str) -> Result<Option<Option<String>>, StoreError> {
        let session_id = session_id.to_owned();
        self.with_connection(move |connection| {
            connection
                .query_row(
                    "SELECT permission_mode FROM sessions WHERE id = ?1",
                    [session_id.as_str()],
                    |row| row.get::<_, Option<String>>(0),
                )
                .optional()
                .map_err(StoreError::from)
        })
        .await
    }
}

/// 将 JSON 字符串解析为值；供 service 层复用。
pub fn parse_json_or_null(raw: &str) -> Value {
    serde_json::from_str(raw).unwrap_or(Value::Null)
}

/// 状态派生辅助：`trust_hash` / 信任代次检查。
pub fn trust_is_valid(hash: &str, trust_hash: Option<&str>, trusted_at: Option<i64>) -> bool {
    matches!(
        AssetTrustState::derive(hash, trust_hash, trusted_at),
        AssetTrustState::Trusted
    )
}
