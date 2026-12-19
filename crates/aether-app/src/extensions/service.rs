//! ADR-048 扩展中心服务：命令编排、文件生命周期与恢复。

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Map, Value};

use aether_core::{
    AssetTrustState, Bot, BotExecutionTarget, BotId, ExtensionAssetKind, SessionId,
    SkillViewSyncStatus, EXTENSION_MCP_TOTAL_TIMEOUT_MS,
};
use aether_security::SecretStore;
use aether_store::{
    AuditLogRecord, ExtensionsCommand, McpServerRecord, McpToolCacheGuard, McpToolRecord,
    PluginRecord, PluginUpdateCommit, PluginUpdateJournalRecord, ReadPool, SkillRecord,
    SkillViewEntryRecord, StoreCommand, StoreOutcome, WriteQueue,
};

use super::mcp;
use super::packages::{
    self, canonical_mcp_hash, now_ulid, sha256_hex, DraftMcp, PluginDraft,
};
use super::secrets;
use super::views;
use crate::ipc::business::BusinessCode;
use crate::ipc::dto::{
    CatalogRefreshRequest, ExtensionsSnapshotRequest, McpAddRequest, McpDisableRequest,
    McpEnableRequest, McpRemoveRequest, McpTestRequest, McpToolsRequest, McpTrustRequest,
    McpUntrustRequest, McpUpdateRequest, PluginDisableRequest, PluginEnableRequest,
    PluginInstallRequest, PluginRemoveRequest, PluginTrustRequest, PluginUntrustRequest,
    PluginUpdateCommitRequest, PluginUpdateDiscardRequest, PluginUpdatePrepareRequest,
    SkillDisableRequest, SkillEnableRequest, SkillImportRequest, SkillRemoveRequest,
    SkillTrustRequest, SkillUntrustRequest, SkillUpdateRequest,
};
use crate::ipc::error::IpcError;

pub const EXTENSION_COMMAND_TIMEOUT: Duration = Duration::from_secs(120);
pub const EXTENSION_NOTICE_LIMIT: usize = 100;

pub const KNOWN_RUNTIMES: [&str; 4] = ["claude-code", "codex", "deepseek-harness", "grok-build"];

#[derive(Clone)]
pub struct ExtensionsService {
    reads: ReadPool,
    write: WriteQueue,
    data_dir: PathBuf,
    secrets: Option<Arc<dyn SecretStore>>,
    handle: tokio::runtime::Handle,
    timeout: Duration,
    mutation_lock: Arc<tokio::sync::Mutex<()>>,
    view_root_override: Option<PathBuf>,
}

impl ExtensionsService {
    pub fn new(
        reads: ReadPool,
        write: WriteQueue,
        data_dir: PathBuf,
        secrets: Option<Arc<dyn SecretStore>>,
        handle: tokio::runtime::Handle,
    ) -> Self {
        Self {
            reads,
            write,
            data_dir,
            secrets,
            handle,
            timeout: EXTENSION_COMMAND_TIMEOUT,
            mutation_lock: Arc::new(tokio::sync::Mutex::new(())),
            view_root_override: None,
        }
    }

    #[must_use]
    pub fn with_timeout(mut self, timeout: Duration) -> Self {
        self.timeout = timeout;
        self
    }

    #[must_use]
    pub fn with_view_root_override(mut self, root: impl Into<PathBuf>) -> Self {
        self.view_root_override = Some(root.into());
        self
    }

    pub fn with_secrets(mut self, secrets: Option<Arc<dyn SecretStore>>) -> Self {
        self.secrets = secrets;
        self
    }

    fn call<T, F>(&self, future: F) -> Result<T, IpcError>
    where
        T: Send + 'static,
        F: Future<Output = Result<T, IpcError>> + Send + 'static,
    {
        let (sender, receiver) = std::sync::mpsc::channel();
        self.handle.spawn(async move {
            let _ = sender.send(future.await);
        });
        receiver
            .recv_timeout(self.timeout)
            .map_err(|_| IpcError::internal(format!("扩展中心命令超时（>{:?}）", self.timeout)))?
    }

    fn extensions_root(&self) -> PathBuf {
        self.data_dir.join("extensions")
    }

    fn plugin_root(&self, plugin_id: &str) -> PathBuf {
        self.extensions_root().join("plugins").join(plugin_id)
    }

    fn skill_root(&self, skill_id: &str) -> PathBuf {
        self.extensions_root().join("skills").join(skill_id)
    }

    fn view_path(&self, runtime_id: &str, skill_name: &str) -> PathBuf {
        views::view_path(
            &self.data_dir,
            self.view_root_override.as_deref(),
            runtime_id,
            skill_name,
        )
    }

    fn catalog_cache_path(&self) -> PathBuf {
        self.extensions_root().join("catalog").join("cache.json")
    }

    async fn binding_bot(&self, bot_id: &str) -> Result<Bot, IpcError> {
        let id = BotId::new(bot_id.to_owned())
            .map_err(|error| IpcError::invalid_format("bot_id", error.to_string()))?;
        self.reads
            .bot(&id)
            .await
            .map_err(|error| IpcError::internal(format!("读取 Bot 失败：{error}")))?
            .ok_or_else(|| IpcError::invalid_value(format!("bot_id 不存在：{bot_id}")))
    }

    async fn other_bot_binding_keeps_runtime(
        &self,
        kind: ExtensionAssetKind,
        id: &str,
        except_bot_id: &str,
        runtime_id: &str,
    ) -> Result<bool, IpcError> {
        let bots = self
            .reads
            .bots(true)
            .await
            .map_err(|error| IpcError::internal(error.to_string()))?;
        let runtime_by_bot: BTreeMap<&str, &str> = bots
            .iter()
            .filter(|bot| bot.execution_target == BotExecutionTarget::Local)
            .map(|bot| (bot.id.as_str(), bot.runtime_id.as_str()))
            .collect();
        let candidates: Vec<(String, bool)> = match kind {
            ExtensionAssetKind::Plugin => self
                .reads
                .extension_plugin_bindings()
                .await
                .map_err(|error| IpcError::internal(error.to_string()))?
                .into_iter()
                .filter(|binding| binding.plugin_id == id)
                .map(|binding| (binding.bot_id, binding.enabled))
                .collect(),
            ExtensionAssetKind::Skill => self
                .reads
                .extension_skill_bindings()
                .await
                .map_err(|error| IpcError::internal(error.to_string()))?
                .into_iter()
                .filter(|binding| binding.skill_id == id)
                .map(|binding| (binding.bot_id, binding.enabled))
                .collect(),
            ExtensionAssetKind::Mcp => self
                .reads
                .extension_mcp_bindings()
                .await
                .map_err(|error| IpcError::internal(error.to_string()))?
                .into_iter()
                .filter(|binding| binding.server_id == id)
                .map(|binding| (binding.bot_id, binding.enabled))
                .collect(),
        };
        Ok(candidates.into_iter().any(|(bot_id, enabled)| {
            enabled
                && bot_id != except_bot_id
                && runtime_by_bot.get(bot_id.as_str()).copied() == Some(runtime_id)
        }))
    }

    // ------------------------------------------------------------------
    // Commands
    // ------------------------------------------------------------------

    pub fn extensions_snapshot(
        &self,
        request: &ExtensionsSnapshotRequest,
    ) -> Result<Value, IpcError> {
        let service = self.clone();
        let request = request.clone();
        self.call(async move {
            let _guard = service.mutation_lock.lock().await;
            service.reconcile_local_views().await?;
            snapshot_json(
                &service.reads,
                &service.write,
                &service.data_dir,
                service.view_root_override.as_deref(),
                request.bot_id.as_deref(),
                request.runtime_id.as_deref(),
            )
            .await
        })
    }

    /// Bot 运行位置/绑定 Agent 变更后，同步本机受管 Skill 视图（供命令层调用）。
    pub fn reconcile_bot_bindings(&self) -> Result<Value, IpcError> {
        let service = self.clone();
        self.call(async move {
            let _guard = service.mutation_lock.lock().await;
            service.reconcile_local_views().await?;
            Ok(json!({"ok": true}))
        })
    }

    pub fn plugin_install(&self, request: &PluginInstallRequest) -> Result<Value, IpcError> {
        let service = self.clone();
        let request = request.clone();
        self.call(async move {
            let _guard = service.mutation_lock.lock().await;
            service.plugin_install_inner(request).await
        })
    }

    pub fn skill_import(&self, request: &SkillImportRequest) -> Result<Value, IpcError> {
        let service = self.clone();
        let request = request.clone();
        self.call(async move {
            let _guard = service.mutation_lock.lock().await;
            service.skill_import_inner(request).await
        })
    }

    pub fn skill_update(&self, request: &SkillUpdateRequest) -> Result<Value, IpcError> {
        let service = self.clone();
        let request = request.clone();
        self.call(async move {
            let _guard = service.mutation_lock.lock().await;
            service.skill_update_inner(request).await
        })
    }

    pub fn mcp_add(&self, request: &McpAddRequest) -> Result<Value, IpcError> {
        let service = self.clone();
        let request = request.clone();
        self.call(async move {
            let _guard = service.mutation_lock.lock().await;
            service.mcp_add_inner(request).await
        })
    }

    pub fn mcp_update(&self, request: &McpUpdateRequest) -> Result<Value, IpcError> {
        let service = self.clone();
        let request = request.clone();
        self.call(async move {
            let _guard = service.mutation_lock.lock().await;
            service.mcp_update_inner(request).await
        })
    }

    pub fn plugin_trust(&self, request: &PluginTrustRequest) -> Result<Value, IpcError> {
        let service = self.clone();
        let request = request.clone();
        self.call(async move {
            let _guard = service.mutation_lock.lock().await;
            service
                .trust_asset(
                    ExtensionAssetKind::Plugin,
                    &request.plugin_id,
                    &request.expected_hash,
                    request.expected_trust_epoch,
                )
                .await
        })
    }

    pub fn skill_trust(&self, request: &SkillTrustRequest) -> Result<Value, IpcError> {
        let service = self.clone();
        let request = request.clone();
        self.call(async move {
            let _guard = service.mutation_lock.lock().await;
            service
                .trust_asset(
                    ExtensionAssetKind::Skill,
                    &request.skill_id,
                    &request.expected_hash,
                    request.expected_trust_epoch,
                )
                .await
        })
    }

    pub fn mcp_trust(&self, request: &McpTrustRequest) -> Result<Value, IpcError> {
        let service = self.clone();
        let request = request.clone();
        self.call(async move {
            let _guard = service.mutation_lock.lock().await;
            service
                .trust_asset(
                    ExtensionAssetKind::Mcp,
                    &request.server_id,
                    &request.expected_hash,
                    request.expected_trust_epoch,
                )
                .await
        })
    }

    pub fn plugin_untrust(&self, request: &PluginUntrustRequest) -> Result<Value, IpcError> {
        let service = self.clone();
        let request = request.clone();
        self.call(async move {
            let _guard = service.mutation_lock.lock().await;
            service
                .untrust_asset(
                    ExtensionAssetKind::Plugin,
                    &request.plugin_id,
                    request.expected_trust_epoch,
                )
                .await
        })
    }

    pub fn skill_untrust(&self, request: &SkillUntrustRequest) -> Result<Value, IpcError> {
        let service = self.clone();
        let request = request.clone();
        self.call(async move {
            let _guard = service.mutation_lock.lock().await;
            service
                .untrust_asset(
                    ExtensionAssetKind::Skill,
                    &request.skill_id,
                    request.expected_trust_epoch,
                )
                .await
        })
    }

    pub fn mcp_untrust(&self, request: &McpUntrustRequest) -> Result<Value, IpcError> {
        let service = self.clone();
        let request = request.clone();
        self.call(async move {
            let _guard = service.mutation_lock.lock().await;
            service
                .untrust_asset(
                    ExtensionAssetKind::Mcp,
                    &request.server_id,
                    request.expected_trust_epoch,
                )
                .await
        })
    }

    pub fn plugin_enable(&self, request: &PluginEnableRequest) -> Result<Value, IpcError> {
        let service = self.clone();
        let request = request.clone();
        self.call(async move {
            let _guard = service.mutation_lock.lock().await;
            service
                .enable_plugin(&request.plugin_id, &request.bot_id, request.expected_trust_epoch)
                .await
        })
    }

    pub fn skill_enable(&self, request: &SkillEnableRequest) -> Result<Value, IpcError> {
        let service = self.clone();
        let request = request.clone();
        self.call(async move {
            let _guard = service.mutation_lock.lock().await;
            service
                .enable_skill(&request.skill_id, &request.bot_id, request.expected_trust_epoch)
                .await
        })
    }

    pub fn mcp_enable(&self, request: &McpEnableRequest) -> Result<Value, IpcError> {
        let service = self.clone();
        let request = request.clone();
        self.call(async move {
            let _guard = service.mutation_lock.lock().await;
            service
                .enable_mcp(&request.server_id, &request.bot_id, request.expected_trust_epoch)
                .await
        })
    }

    pub fn plugin_disable(&self, request: &PluginDisableRequest) -> Result<Value, IpcError> {
        let service = self.clone();
        let request = request.clone();
        self.call(async move {
            let _guard = service.mutation_lock.lock().await;
            service.disable_plugin(&request.plugin_id, &request.bot_id).await
        })
    }

    pub fn skill_disable(&self, request: &SkillDisableRequest) -> Result<Value, IpcError> {
        let service = self.clone();
        let request = request.clone();
        self.call(async move {
            let _guard = service.mutation_lock.lock().await;
            service.disable_skill(&request.skill_id, &request.bot_id).await
        })
    }

    pub fn mcp_disable(&self, request: &McpDisableRequest) -> Result<Value, IpcError> {
        let service = self.clone();
        let request = request.clone();
        self.call(async move {
            let _guard = service.mutation_lock.lock().await;
            service.disable_mcp(&request.server_id, &request.bot_id).await
        })
    }

    pub fn plugin_remove(&self, request: &PluginRemoveRequest) -> Result<Value, IpcError> {
        let service = self.clone();
        let request = request.clone();
        self.call(async move {
            let _guard = service.mutation_lock.lock().await;
            service.remove_plugin(&request.plugin_id).await
        })
    }

    pub fn skill_remove(&self, request: &SkillRemoveRequest) -> Result<Value, IpcError> {
        let service = self.clone();
        let request = request.clone();
        self.call(async move {
            let _guard = service.mutation_lock.lock().await;
            service.remove_skill(&request.skill_id).await
        })
    }

    pub fn mcp_remove(&self, request: &McpRemoveRequest) -> Result<Value, IpcError> {
        let service = self.clone();
        let request = request.clone();
        self.call(async move {
            let _guard = service.mutation_lock.lock().await;
            service.remove_mcp(&request.server_id).await
        })
    }

    pub fn plugin_update_prepare(
        &self,
        request: &PluginUpdatePrepareRequest,
    ) -> Result<Value, IpcError> {
        let service = self.clone();
        let request = request.clone();
        self.call(async move {
            let _guard = service.mutation_lock.lock().await;
            service.prepare_plugin_update(&request.plugin_id).await
        })
    }

    pub fn plugin_update_commit(
        &self,
        request: &PluginUpdateCommitRequest,
    ) -> Result<Value, IpcError> {
        let service = self.clone();
        let request = request.clone();
        self.call(async move {
            let _guard = service.mutation_lock.lock().await;
            service
                .commit_plugin_update(
                    &request.plugin_id,
                    &request.expected_candidate_id,
                    &request.expected_hash,
                )
                .await
        })
    }

    pub fn plugin_update_discard(
        &self,
        request: &PluginUpdateDiscardRequest,
    ) -> Result<Value, IpcError> {
        let service = self.clone();
        let request = request.clone();
        self.call(async move {
            let _guard = service.mutation_lock.lock().await;
            service
                .discard_plugin_update(
                    &request.plugin_id,
                    &request.expected_candidate_id,
                    &request.expected_hash,
                )
                .await
        })
    }

    pub fn mcp_test(&self, request: &McpTestRequest) -> Result<Value, IpcError> {
        let service = self.clone();
        let request = request.clone();
        self.call(async move {
            let _guard = service.mutation_lock.lock().await;
            service.probe_mcp(&request.server_id, true).await
        })
    }

    pub fn mcp_tools(&self, request: &McpToolsRequest) -> Result<Value, IpcError> {
        let service = self.clone();
        let request = request.clone();
        self.call(async move {
            let _guard = service.mutation_lock.lock().await;
            service.probe_mcp(&request.server_id, false).await
        })
    }

    pub fn catalog_refresh(&self, _request: &CatalogRefreshRequest) -> Result<Value, IpcError> {
        let service = self.clone();
        self.call(async move {
            let _guard = service.mutation_lock.lock().await;
            service.catalog_refresh_inner().await
        })
    }

    // ------------------------------------------------------------------
    // Installation
    // ------------------------------------------------------------------

    async fn plugin_install_inner(&self, request: PluginInstallRequest) -> Result<Value, IpcError> {
        let plugin_id = now_ulid();
        let candidate_id = now_ulid();
        let root = self.plugin_root(&plugin_id);
        let staging = root.join("staging").join(&candidate_id);
        let now = now_ms();
        let stage_result = self.stage_plugin_source(&request, &staging).await;
        let (source, source_ref, commit_hash) = match stage_result {
            Ok(value) => value,
            Err(error) => {
                cleanup_dir(&staging);
                return Err(error);
            }
        };
        let draft = match packages::validate_plugin_dir(&staging) {
            Ok(draft) => draft,
            Err(error) => {
                cleanup_dir(&staging);
                return Err(IpcError::invalid_value(format!("插件包校验失败：{error}")));
            }
        };
        let active = root.join("active");
        if let Some(parent) = active.parent() {
            if let Err(error) = fs::create_dir_all(parent) {
                cleanup_dir(&staging);
                return Err(IpcError::internal(format!("创建插件目录失败：{error}")));
            }
        }
        if active.exists() {
            cleanup_dir(&staging);
            return Err(IpcError::internal("插件活动目录已存在"));
        }
        if let Err(error) = fs::rename(&staging, &active) {
            cleanup_dir(&staging);
            return Err(IpcError::internal(format!("移动插件包失败：{error}")));
        }
        let mut records = match build_plugin_records(
            &plugin_id,
            &active,
            &draft,
            &source,
            source_ref.clone(),
            commit_hash.clone(),
            now,
            self.secrets.as_ref(),
            None,
        ) {
            Ok(records) => records,
            Err(error) => {
                cleanup_dir(&active);
                return Err(error);
            }
        };
        let plugin = records.0.clone();
        let skills = std::mem::take(&mut records.1);
        let mcps = std::mem::take(&mut records.2);
        if let Err(error) = self
            .write
            .execute(StoreCommand::Extensions {
                command: ExtensionsCommand::InsertPluginBundle {
                    plugin: plugin.clone(),
                    skills,
                    mcp_servers: mcps,
                },
            })
            .await
        {
            cleanup_dir(&active);
            cleanup_secret_writes(self.secrets.as_ref(), &records.3);
            return Err(IpcError::internal(format!("保存插件记录失败：{error}")));
        }
        self.audit(
            "extensions.installed",
            &format!("plugin:{}", plugin.id),
            "success",
            json!({
                "kind": "plugin",
                "asset_id": plugin.id,
                "name": plugin.name,
                "source": plugin.source,
                "hash": plugin.hash,
            }),
            None,
            None,
        )
        .await?;
        Ok(json!({
            "plugin_id": plugin.id,
            "name": plugin.name,
            "version": plugin.version,
            "source": plugin.source,
            "hash": plugin.hash,
            "trust_state": "untrusted",
            "enabled": false,
            "review": {
                "manifest": safe_json(&plugin.manifest_json),
                "install_path": plugin.install_path,
                "skills": records.4,
                "mcp_servers": records.5,
            }
        }))
    }

    async fn stage_plugin_source(
        &self,
        request: &PluginInstallRequest,
        staging: &Path,
    ) -> Result<(String, Option<String>, Option<String>), IpcError> {
        match request.source.as_str() {
            "local" => {
                let raw = request.path.as_deref().unwrap_or("");
                let path = self.resolve_source_path(raw)?;
                packages::stage_local_directory(&path, staging)
                    .map_err(IpcError::invalid_value)?;
                Ok(("local".to_owned(), Some(path.to_string_lossy().to_string()), None))
            }
            "zip" => {
                let raw = request.path.as_deref().unwrap_or("");
                let path = self.resolve_source_path(raw)?;
                packages::extract_zip_to(&path, staging)
                    .map_err(IpcError::invalid_value)?;
                Ok(("zip".to_owned(), Some(path.to_string_lossy().to_string()), None))
            }
            "git" => {
                let url = request.git_url.as_deref().unwrap_or("");
                let branch = request.branch.as_deref();
                let (branch_ref, commit) = packages::stage_git_clone(url, branch, staging)
                    .map_err(IpcError::invalid_value)?;
                let source_ref = format!("{url}#{branch_ref}");
                Ok(("git".to_owned(), Some(source_ref), Some(commit)))
            }
            "catalog" => {
                let id = request.catalog_id.as_deref().unwrap_or("");
                let (source_ref, commit) = self.download_catalog_package(id, "plugin", staging).await?;
                Ok(("catalog".to_owned(), Some(source_ref), commit))
            }
            other => Err(IpcError::invalid_enum(
                "source",
                format!("未知来源 {other:?}"),
            )),
        }
    }

    fn resolve_source_path(&self, raw: &str) -> Result<PathBuf, IpcError> {
        let path = PathBuf::from(raw);
        path.canonicalize()
            .map_err(|error| IpcError::invalid_value(format!("来源路径不可用：{error}")))
    }

    async fn skill_import_inner(&self, request: SkillImportRequest) -> Result<Value, IpcError> {
        let skill_id = now_ulid();
        let candidate_id = now_ulid();
        let root = self.skill_root(&skill_id);
        let staging = root.join("staging").join(&candidate_id);
        let now = now_ms();
        let install = PluginInstallRequest {
            source: request.source.clone(),
            path: request.path.clone(),
            git_url: request.git_url.clone(),
            branch: request.branch.clone(),
            catalog_id: request.catalog_id.clone(),
        };
        let (source, source_ref, commit_hash) = match self.stage_skill_source(&install, &staging).await {
            Ok(value) => value,
            Err(error) => {
                cleanup_dir(&staging);
                return Err(error);
            }
        };
        let skill_root = match resolve_skill_root(
            &staging,
            &install.source,
            install.git_url.as_deref(),
            install.path.as_deref(),
        ) {
            Ok(path) => path,
            Err(error) => {
                cleanup_dir(&staging);
                return Err(IpcError::invalid_value(error));
            }
        };
        let draft = match packages::validate_skill_dir(&skill_root, ".") {
            Ok(draft) => draft,
            Err(error) => {
                cleanup_dir(&staging);
                return Err(IpcError::invalid_value(format!("Skill 校验失败：{error}")));
            }
        };
        let active = root.join("active");
        if let Some(parent) = active.parent() {
            if let Err(error) = fs::create_dir_all(parent) {
                cleanup_dir(&staging);
                return Err(IpcError::internal(format!("创建 Skill 目录失败：{error}")));
            }
        }
        let move_source = if skill_root == staging {
            staging.clone()
        } else {
            skill_root.clone()
        };
        if let Err(error) = fs::rename(&move_source, &active) {
            cleanup_dir(&staging);
            return Err(IpcError::internal(format!("移动 Skill 包失败：{error}")));
        }
        cleanup_dir(&staging);
        let metadata = skill_metadata_with_source(
            &draft.metadata_json,
            &source,
            source_ref.as_deref(),
            commit_hash.as_deref(),
        );
        let record = SkillRecord {
            id: skill_id.clone(),
            name: draft.name.clone(),
            source: "standalone".to_owned(),
            plugin_id: None,
            path: active.to_string_lossy().to_string(),
            hash: draft.hash.clone(),
            metadata_json: Some(metadata),
            trusted_at: None,
            trust_hash: None,
            trust_epoch: 0,
            status: "active".to_owned(),
            created_at: now,
            updated_at: now,
        };
        if let Err(error) = self
            .write
            .execute(StoreCommand::Extensions {
                command: ExtensionsCommand::InsertSkillAsset {
                    skill: record.clone(),
                },
            })
            .await
        {
            cleanup_dir(&active);
            return Err(IpcError::internal(format!("保存 Skill 记录失败：{error}")));
        }
        self.audit(
            "extensions.imported",
            &format!("skill:{}", record.id),
            "success",
            json!({
                "kind": "skill",
                "asset_id": record.id,
                "name": record.name,
                "source": source,
                "hash": record.hash,
            }),
            None,
            None,
        )
        .await?;
        Ok(json!({
            "skill_id": record.id,
            "name": record.name,
            "source": source,
            "hash": record.hash,
            "trust_state": "untrusted",
            "enabled": false,
            "review": {
                "description": draft.description,
                "metadata": safe_json(&record.metadata_json.clone().unwrap_or_default()),
            }
        }))
    }

    async fn stage_skill_source(
        &self,
        request: &PluginInstallRequest,
        staging: &Path,
    ) -> Result<(String, Option<String>, Option<String>), IpcError> {
        match request.source.as_str() {
            "local" => {
                let raw = request.path.as_deref().unwrap_or("");
                let path = self.resolve_source_path(raw)?;
                packages::stage_local_directory(&path, staging)
                    .map_err(IpcError::invalid_value)?;
                Ok(("local".to_owned(), Some(path.to_string_lossy().to_string()), None))
            }
            "zip" => {
                let raw = request.path.as_deref().unwrap_or("");
                let path = self.resolve_source_path(raw)?;
                packages::extract_zip_to(&path, staging)
                    .map_err(IpcError::invalid_value)?;
                Ok(("zip".to_owned(), Some(path.to_string_lossy().to_string()), None))
            }
            "git" => {
                let url = request.git_url.as_deref().unwrap_or("");
                let branch = request.branch.as_deref();
                let (branch_ref, commit) = packages::stage_git_clone(url, branch, staging)
                    .map_err(IpcError::invalid_value)?;
                Ok((
                    "git".to_owned(),
                    Some(format!("{url}#{branch_ref}")),
                    Some(commit),
                ))
            }
            "catalog" => {
                let id = request.catalog_id.as_deref().unwrap_or("");
                let (source_ref, commit) = self.download_catalog_package(id, "skill", staging).await?;
                Ok(("catalog".to_owned(), Some(source_ref), commit))
            }
            other => Err(IpcError::invalid_enum(
                "source",
                format!("未知来源 {other:?}"),
            )),
        }
    }

    async fn skill_update_inner(&self, request: SkillUpdateRequest) -> Result<Value, IpcError> {
        let existing = self
            .reads
            .extension_skill(&request.skill_id)
            .await
            .map_err(|error| IpcError::internal(format!("读取 Skill 失败：{error}")))?
            .ok_or_else(|| IpcError::invalid_value(format!("skill_id 不存在：{}", request.skill_id)))?;
        if existing.source != "standalone" {
            return Err(business_error(
                BusinessCode::NotUserControllable,
                "插件子 Skill 只能通过插件更新修改",
            ));
        }
        if existing.hash != request.expected_hash {
            return Err(business_error(
                BusinessCode::TrustStale,
                "Skill 内容已变化，请刷新后重试",
            ));
        }
        let candidate_id = now_ulid();
        let root = self.skill_root(&existing.id);
        let staging = root.join("staging").join(&candidate_id);
        let install = PluginInstallRequest {
            source: request
                .source
                .clone()
                .unwrap_or_else(|| if request.git_url.is_some() { "git".to_owned() } else { "local".to_owned() }),
            path: request.path.clone(),
            git_url: request.git_url.clone(),
            branch: request.branch.clone(),
            catalog_id: None,
        };
        let (source, source_ref, commit_hash) = match self.stage_skill_source(&install, &staging).await {
            Ok(value) => value,
            Err(error) => {
                cleanup_dir(&staging);
                return Err(error);
            }
        };
        let skill_root = match resolve_skill_root(
            &staging,
            &install.source,
            install.git_url.as_deref(),
            install.path.as_deref(),
        ) {
            Ok(path) => path,
            Err(error) => {
                cleanup_dir(&staging);
                return Err(IpcError::invalid_value(error));
            }
        };
        let draft = match packages::validate_skill_dir(&skill_root, ".") {
            Ok(draft) => draft,
            Err(error) => {
                cleanup_dir(&staging);
                return Err(IpcError::invalid_value(format!("Skill 校验失败：{error}")));
            }
        };
        let now = now_ms();
        let active = PathBuf::from(&existing.path);
        let old_path = root.join("old").join(&candidate_id);
        if let Some(parent) = old_path.parent() {
            fs::create_dir_all(parent).map_err(|error| IpcError::internal(error.to_string()))?;
        }
        let move_source = if skill_root == staging {
            staging.clone()
        } else {
            skill_root.clone()
        };
        if active.exists() {
            fs::rename(&active, &old_path)
                .map_err(|error| IpcError::internal(format!("备份旧 Skill 失败：{error}")))?;
        }
        if let Err(error) = fs::rename(&move_source, &active) {
            let _ = fs::rename(&old_path, &active);
            cleanup_dir(&staging);
            return Err(IpcError::internal(format!("切换新 Skill 失败：{error}")));
        }
        cleanup_dir(&staging);
        let metadata = skill_metadata_with_source(
            &draft.metadata_json,
            &source,
            source_ref.as_deref(),
            commit_hash.as_deref(),
        );
        let updated = SkillRecord {
            name: draft.name.clone(),
            path: active.to_string_lossy().to_string(),
            hash: draft.hash.clone(),
            metadata_json: Some(metadata),
            updated_at: now,
            ..existing
        };
        if let Err(error) = self
            .write
            .execute(StoreCommand::Extensions {
                command: ExtensionsCommand::UpdateSkillContent {
                    skill: updated.clone(),
                },
            })
            .await
        {
            let _ = fs::rename(&active, &move_source);
            let _ = fs::rename(&old_path, &active);
            return Err(IpcError::internal(format!("更新 Skill 失败：{error}")));
        }
        cleanup_dir(&old_path);
        self.sync_all_entries().await?;
        self.audit(
            "extensions.updated",
            &format!("skill:{}", updated.id),
            "success",
            json!({
                "kind": "skill",
                "asset_id": updated.id,
                "source": source,
                "hash": updated.hash,
            }),
            None,
            None,
        )
        .await?;
        Ok(json!({
            "skill_id": updated.id,
            "name": updated.name,
            "hash": updated.hash,
            "trust_state": "changed",
            "enabled": false,
        }))
    }

    // ------------------------------------------------------------------
    // MCP definitions
    // ------------------------------------------------------------------

    async fn mcp_add_inner(&self, request: McpAddRequest) -> Result<Value, IpcError> {
        let server_id = now_ulid();
        let definition = mcp_definition_from_request(&request)?;
        let draft = packages::parse_mcp_definition(&request.name, &definition)
            .map_err(IpcError::invalid_value)?;
        let (config_json, refs_json, writes) = secrets::materialize_draft_mcp(&server_id, &draft)
            .map_err(|error| IpcError::internal(format!("生成凭据引用失败：{error}")))?;
        secrets::write_secrets(self.secrets.as_ref(), &writes)
            .map_err(|error| IpcError::internal(format!("写入凭据失败：{error}")))?;
        let hash = canonical_mcp_hash(&request.transport, &config_json, &refs_json)
            .map_err(IpcError::invalid_value)?;
        let now = now_ms();
        let record = McpServerRecord {
            id: server_id.clone(),
            name: request.name.clone(),
            source: "standalone".to_owned(),
            plugin_id: None,
            transport: request.transport.clone(),
            config_json,
            secret_refs_json: refs_json,
            hash: hash.clone(),
            trusted_at: None,
            trust_hash: None,
            trust_epoch: 0,
            status: "configured".to_owned(),
            created_at: now,
            updated_at: now,
        };
        if let Err(error) = self
            .write
            .execute(StoreCommand::Extensions {
                command: ExtensionsCommand::InsertMcpAsset {
                    server: record.clone(),
                },
            })
            .await
        {
            cleanup_secret_writes(self.secrets.as_ref(), &writes);
            return Err(IpcError::internal(format!("保存 MCP 失败：{error}")));
        }
        self.audit(
            "extensions.mcp_added",
            &format!("mcp:{}", record.id),
            "success",
            json!({
                "kind": "mcp",
                "asset_id": record.id,
                "name": record.name,
                "transport": record.transport,
                "hash": record.hash,
            }),
            None,
            None,
        )
        .await?;
        Ok(mcp_asset_json(&record, None, None))
    }

    async fn mcp_update_inner(&self, request: McpUpdateRequest) -> Result<Value, IpcError> {
        let existing = self
            .reads
            .extension_mcp_server(&request.server_id)
            .await
            .map_err(|error| IpcError::internal(format!("读取 MCP 失败：{error}")))?
            .ok_or_else(|| IpcError::invalid_value(format!("server_id 不存在：{}", request.server_id)))?;
        if existing.source != "standalone" {
            return Err(business_error(
                BusinessCode::NotUserControllable,
                "插件子 MCP 只能通过插件更新修改",
            ));
        }
        if existing.hash != request.expected_hash {
            return Err(business_error(
                BusinessCode::TrustStale,
                "MCP 定义已变化，请刷新后重试",
            ));
        }
        let mut config: Value = serde_json::from_str(&existing.config_json)
            .map_err(|error| IpcError::internal(error.to_string()))?;
        let object = config
            .as_object_mut()
            .ok_or_else(|| IpcError::internal("config_json 不是对象"))?;
        let mut refs: Map<String, Value> = serde_json::from_str::<Value>(&existing.secret_refs_json)
            .ok()
            .and_then(|value| value.as_object().cloned())
            .unwrap_or_default();
        let transport = request
            .transport
            .clone()
            .unwrap_or_else(|| existing.transport.clone());
        if transport != existing.transport {
            return Err(IpcError::invalid_value("不支持修改 MCP 传输类型"));
        }
        let mut new_secret_writes = Vec::new();
        let mut obsolete_refs: Vec<String> = Vec::new();
        if let Some(keys) = &request.clear_secrets {
            for key in keys {
                if let Some(uri) = refs.remove(key).and_then(|value| value.as_str().map(str::to_owned)) {
                    obsolete_refs.push(uri);
                }
            }
        }
        match transport.as_str() {
            "stdio" => {
                if let Some(command) = &request.command {
                    object.insert("command".to_owned(), Value::String(command.clone()));
                }
                if let Some(args) = &request.args {
                    object.insert(
                        "args".to_owned(),
                        Value::Array(args.iter().cloned().map(Value::String).collect()),
                    );
                }
                if let Some(env) = &request.env {
                    let mut public = Map::new();
                    for (key, value) in env {
                        if packages::is_sensitive_key(key) {
                            let slot = format!("env.{key}");
                            if let Some(old_uri) = refs
                                .remove(&slot)
                                .and_then(|value| value.as_str().map(str::to_owned))
                            {
                                obsolete_refs.push(old_uri);
                            }
                            let reference = secrets::slot_reference(&existing.id, &slot)
                                .map_err(IpcError::internal)?;
                            refs.insert(slot, Value::String(reference.to_uri()));
                            new_secret_writes.push((reference.to_uri(), value.clone()));
                        } else {
                            public.insert(key.clone(), Value::String(value.clone()));
                        }
                    }
                    object.insert("env".to_owned(), Value::Object(public));
                }
            }
            "streamable_http" => {
                if let Some(url) = &request.url {
                    let draft = packages::parse_mcp_definition(
                        &existing.name,
                        &json!({"transport":"streamable_http","url": url, "headers": request.headers.clone().unwrap_or_default()}),
                    )
                    .map_err(IpcError::invalid_value)?;
                    let parsed: Value = serde_json::from_str(&draft.config_json)
                        .map_err(|error| IpcError::internal(error.to_string()))?;
                    object.insert(
                        "url".to_owned(),
                        parsed.get("url").cloned().unwrap_or(Value::Null),
                    );
                    if let Some(headers) = parsed.get("headers") {
                        object.insert("headers".to_owned(), headers.clone());
                    }
                    for slot in draft.secret_values.keys() {
                        if let Some(old) = refs
                            .remove(slot)
                            .and_then(|value| value.as_str().map(str::to_owned))
                        {
                            obsolete_refs.push(old);
                        }
                        let reference = secrets::slot_reference(&existing.id, slot)
                            .map_err(IpcError::internal)?;
                        refs.insert(slot.clone(), Value::String(reference.to_uri()));
                        if let Some(value) = draft.secret_values.get(slot) {
                            new_secret_writes.push((reference.to_uri(), value.clone()));
                        }
                    }
                } else if let Some(headers) = &request.headers {
                    for (name, value) in headers {
                        let lower = name.to_ascii_lowercase();
                        if packages::is_sensitive_key(&lower) {
                            let slot = format!("headers.{lower}");
                            if let Some(old) = refs
                                .remove(&slot)
                                .and_then(|value| value.as_str().map(str::to_owned))
                            {
                                obsolete_refs.push(old);
                            }
                            let reference = secrets::slot_reference(&existing.id, &slot)
                                .map_err(IpcError::internal)?;
                            refs.insert(slot, Value::String(reference.to_uri()));
                            new_secret_writes.push((reference.to_uri(), value.clone()));
                        } else if let Some(map) = object.get_mut("headers").and_then(Value::as_object_mut) {
                            map.insert(lower, Value::String(value.trim().to_owned()));
                        }
                    }
                }
            }
            _ => {}
        }
        if let Some(name) = &request.name {
            validate_new_name(name)?;
        }
        secrets::write_secrets(self.secrets.as_ref(), &new_secret_writes)
            .map_err(|error| IpcError::internal(format!("写入凭据失败：{error}")))?;
        let config_json = config.to_string();
        let refs_json = Value::Object(refs).to_string();
        let hash = canonical_mcp_hash(&transport, &config_json, &refs_json)
            .map_err(IpcError::invalid_value)?;
        let now = now_ms();
        let updated = McpServerRecord {
            name: request.name.clone().unwrap_or(existing.name),
            config_json,
            secret_refs_json: refs_json,
            hash: hash.clone(),
            updated_at: now,
            ..existing
        };
        if let Err(error) = self
            .write
            .execute(StoreCommand::Extensions {
                command: ExtensionsCommand::UpdateMcpContent {
                    server: updated.clone(),
                },
            })
            .await
        {
            cleanup_secret_writes(self.secrets.as_ref(), &new_secret_writes);
            return Err(IpcError::internal(format!("更新 MCP 失败：{error}")));
        }
        if let Some(store) = self.secrets.as_ref() {
            for uri in obsolete_refs {
                if let Ok(reference) = aether_security::KeychainRef::parse(&uri) {
                    let _ = store.delete(&reference);
                }
            }
        }
        self.audit(
            "extensions.mcp_updated",
            &format!("mcp:{}", updated.id),
            "success",
            json!({
                "kind": "mcp",
                "asset_id": updated.id,
                "hash": updated.hash,
            }),
            None,
            None,
        )
        .await?;
        Ok(json!({
            "server_id": updated.id,
            "name": updated.name,
            "hash": updated.hash,
            "trust_state": "changed",
            "enabled": false,
        }))
    }

    async fn download_catalog_package(
        &self,
        catalog_id: &str,
        expected_kind: &str,
        staging: &Path,
    ) -> Result<(String, Option<String>), IpcError> {
        let cache = read_catalog_cache(&self.catalog_cache_path())?;
        let entries = cache
            .get("entries")
            .and_then(Value::as_array)
            .ok_or_else(|| IpcError::invalid_value("目录缓存为空"))?;
        let entry = entries
            .iter()
            .find(|entry| entry.get("id").and_then(Value::as_str) == Some(catalog_id))
            .ok_or_else(|| IpcError::invalid_value(format!("目录条目不存在：{catalog_id}")))?;
        let kind = entry
            .get("kind")
            .and_then(Value::as_str)
            .unwrap_or("plugin");
        if kind != expected_kind {
            return Err(IpcError::invalid_value("目录条目类型不匹配"));
        }
        let url = entry
            .get("url")
            .and_then(Value::as_str)
            .ok_or_else(|| IpcError::invalid_value("目录条目缺少 url"))?;
        if !url.starts_with("https://") {
            return Err(IpcError::invalid_value("目录包 URL 必须为 HTTPS"));
        }
        let download = staging.with_extension("download");
        if let Some(parent) = download.parent() {
            fs::create_dir_all(parent).map_err(|error| IpcError::internal(error.to_string()))?;
        }
        download_url_to_file(url, &download)?;
        if let Some(expected_sha) = entry.get("sha256").and_then(Value::as_str) {
            let bytes = fs::read(&download).map_err(|error| IpcError::internal(error.to_string()))?;
            if sha256_hex(&bytes) != expected_sha.to_ascii_lowercase() {
                let _ = fs::remove_file(&download);
                return Err(IpcError::invalid_value("目录包摘要校验失败"));
            }
        }
        let extract = packages::extract_zip_to(&download, staging);
        let _ = fs::remove_file(&download);
        extract.map_err(IpcError::invalid_value)?;
        let commit = sha256_hex(catalog_id.as_bytes());
        Ok((catalog_id.to_owned(), Some(commit)))
    }

    async fn catalog_refresh_inner(&self) -> Result<Value, IpcError> {
        let raw = self
            .reads
            .setting("extensions.catalog_url")
            .await
            .map_err(|error| IpcError::internal(format!("读取目录设置失败：{error}")))?
            .ok_or_else(|| IpcError::invalid_value("extensions.catalog_url 未配置"))?;
        let url = serde_json::from_str::<Value>(&raw)
            .ok()
            .and_then(|value| value.as_str().map(str::to_owned))
            .unwrap_or_else(|| raw.trim_matches('"').to_owned());
        if !url.starts_with("https://") {
            return Err(IpcError::invalid_value("extensions.catalog_url 必须为 HTTPS"));
        }
        let cache_path = self.catalog_cache_path();
        let existing = read_catalog_cache(&cache_path).ok();
        let fetched = fetch_catalog(&url);
        match fetched {
            Ok(entries) => {
                let now = now_ms();
                let cache = json!({
                    "source_url": url,
                    "fetched_at": now,
                    "entries": entries,
                });
                if let Some(parent) = cache_path.parent() {
                    fs::create_dir_all(parent).map_err(|error| IpcError::internal(error.to_string()))?;
                }
                let temp = cache_path.with_extension("tmp");
                fs::write(&temp, cache.to_string())
                    .map_err(|error| IpcError::internal(format!("写入目录缓存失败：{error}")))?;
                fs::rename(&temp, &cache_path)
                    .map_err(|error| IpcError::internal(format!("替换目录缓存失败：{error}")))?;
                Ok(json!({
                    "source_url": url,
                    "updated_at": now,
                    "entries": cache.get("entries").and_then(Value::as_array).map(Vec::len).unwrap_or(0),
                    "cached": false,
                    "error": null,
                }))
            }
            Err(error) => {
                let same_source = existing
                    .as_ref()
                    .and_then(|cache| cache.get("source_url").and_then(Value::as_str))
                    == Some(url.as_str());
                if same_source {
                    let cache = existing.unwrap_or(Value::Null);
                    Ok(json!({
                        "source_url": url,
                        "updated_at": cache.get("fetched_at").cloned().unwrap_or(Value::Null),
                        "entries": cache.get("entries").and_then(Value::as_array).map(Vec::len).unwrap_or(0),
                        "cached": true,
                        "error": error,
                    }))
                } else {
                    Err(IpcError::invalid_value(format!("目录刷新失败：{error}")))
                }
            }
        }
    }

    // ------------------------------------------------------------------
    // Trust / bindings / removal
    // ------------------------------------------------------------------

    async fn trust_asset(
        &self,
        kind: ExtensionAssetKind,
        id: &str,
        expected_hash: &str,
        expected_trust_epoch: i64,
    ) -> Result<Value, IpcError> {
        let (exists, source, hash, epoch) = self.asset_identity(kind, id).await?;
        if !exists {
            return Err(IpcError::invalid_value(format!("资产不存在：{id}")));
        }
        if kind != ExtensionAssetKind::Plugin && source.as_deref() == Some("plugin") {
            return Err(business_error(
                BusinessCode::NotUserControllable,
                "插件子资产不能独立信任，请信任父插件",
            ));
        }
        if hash != expected_hash || epoch != expected_trust_epoch {
            return Err(business_error(
                BusinessCode::TrustStale,
                "资产内容或信任代次已变化，请刷新后重试",
            ));
        }
        let now = now_ms();
        let outcome = self
            .write
            .execute(StoreCommand::Extensions {
                command: ExtensionsCommand::SetTrust {
                    kind,
                    id: id.to_owned(),
                    expected_hash: expected_hash.to_owned(),
                    expected_trust_epoch,
                    now,
                },
            })
            .await
            .map_err(|error| IpcError::internal(format!("写入信任失败：{error}")))?;
        match outcome {
            StoreOutcome::Applied { affected } if affected > 0 => {}
            _ => {
                return Err(business_error(
                    BusinessCode::TrustStale,
                    "资产内容或信任代次已变化，请刷新后重试",
                ));
            }
        }
        self.audit(
            "extensions.trusted",
            &format!("{}:{}", kind.as_str(), id),
            "success",
            json!({
                "asset_id": id,
                "hash": expected_hash,
                "trust_epoch": expected_trust_epoch + 1,
                "kind": kind.as_str(),
            }),
            None,
            None,
        )
        .await?;
        Ok(json!({
            "id": id,
            "kind": kind.as_str(),
            "trust_state": "trusted",
            "trust_hash": expected_hash,
            "trust_epoch": expected_trust_epoch + 1,
        }))
    }

    async fn untrust_asset(
        &self,
        kind: ExtensionAssetKind,
        id: &str,
        expected_trust_epoch: i64,
    ) -> Result<Value, IpcError> {
        let (exists, source, _hash, epoch) = self.asset_identity(kind, id).await?;
        if !exists {
            return Err(IpcError::invalid_value(format!("资产不存在：{id}")));
        }
        if kind != ExtensionAssetKind::Plugin && source.as_deref() == Some("plugin") {
            return Err(business_error(
                BusinessCode::NotUserControllable,
                "插件子资产不能独立撤销信任，请操作父插件",
            ));
        }
        if epoch != expected_trust_epoch {
            return Err(business_error(
                BusinessCode::TrustStale,
                "信任代次已变化，请刷新后重试",
            ));
        }
        let now = now_ms();
        let outcome = self
            .write
            .execute(StoreCommand::Extensions {
                command: ExtensionsCommand::UntrustAsset {
                    kind,
                    id: id.to_owned(),
                    expected_trust_epoch,
                    now,
                },
            })
            .await
            .map_err(|error| IpcError::internal(format!("撤销信任失败：{error}")))?;
        match outcome {
            StoreOutcome::Applied { affected } if affected > 0 => {}
            _ => {
                return Err(business_error(
                    BusinessCode::TrustStale,
                    "信任代次已变化，请刷新后重试",
                ));
            }
        }
        self.sync_all_entries().await?;
        self.audit(
            "extensions.untrusted",
            &format!("{}:{}", kind.as_str(), id),
            "success",
            json!({
                "asset_id": id,
                "kind": kind.as_str(),
                "trust_epoch": expected_trust_epoch + 1,
            }),
            None,
            None,
        )
        .await?;
        Ok(json!({
            "id": id,
            "kind": kind.as_str(),
            "trust_state": "untrusted",
            "trust_epoch": expected_trust_epoch + 1,
            "bindings_disabled": true,
        }))
    }

    async fn enable_plugin(
        &self,
        plugin_id: &str,
        bot_id: &str,
        expected_trust_epoch: i64,
    ) -> Result<Value, IpcError> {
        let bot = self.binding_bot(bot_id).await?;
        if bot.archived_at.is_some() {
            return Err(IpcError::invalid_value(format!("Bot 已归档：{bot_id}")));
        }
        let runtime_id = bot.runtime_id.as_str();
        ensure_runtime_supported(runtime_id, ExtensionAssetKind::Plugin)?;
        let plugin = self
            .reads
            .extension_plugin(plugin_id)
            .await
            .map_err(|error| IpcError::internal(error.to_string()))?
            .ok_or_else(|| IpcError::invalid_value(format!("plugin_id 不存在：{plugin_id}")))?;
        check_trust(
            &plugin.hash,
            plugin.trust_hash.as_deref(),
            plugin.trusted_at,
            plugin.trust_epoch,
            expected_trust_epoch,
        )?;
        let now = now_ms();
        if bot.execution_target == BotExecutionTarget::Server {
            self.upsert_binding(
                ExtensionAssetKind::Plugin,
                plugin_id,
                bot_id,
                true,
                "synced",
                None,
                now,
            )
            .await?;
            return Ok(binding_json(
                ExtensionAssetKind::Plugin,
                plugin_id,
                bot_id,
                runtime_id,
                true,
                ("synced", None),
                Some("next_session"),
            ));
        }
        self.upsert_binding(
            ExtensionAssetKind::Plugin,
            plugin_id,
            bot_id,
            true,
            "pending",
            None,
            now,
        )
        .await?;
        // 为已启用的插件子 Skill 创建待同步视图条目。
        let skills = self
            .reads
            .extension_skills_for_plugin(plugin_id)
            .await
            .map_err(|error| IpcError::internal(error.to_string()))?;
        let entries = self
            .reads
            .extension_view_entries()
            .await
            .map_err(|error| IpcError::internal(error.to_string()))?;
        for skill in &skills {
            let view = self.view_path(runtime_id, &skill.name);
            let view_str = view.to_string_lossy().to_string();
            if let Some(other) = entries
                .iter()
                .find(|entry| entry.runtime_id == runtime_id && entry.view_path == view_str)
            {
                if other.skill_id.as_deref() != Some(skill.id.as_str())
                    || other.plugin_id.as_deref() != Some(plugin_id)
                {
                    self.set_binding_sync(
                        ExtensionAssetKind::Plugin,
                        plugin_id,
                        bot_id,
                        "conflict",
                        Some(format!("view_path_conflict:{view_str}")),
                        now,
                    )
                    .await?;
                    return Ok(binding_json(
                        ExtensionAssetKind::Plugin,
                        plugin_id,
                        bot_id,
                        runtime_id,
                        true,
                        ("conflict", Some("view_path_conflict")),
                        None,
                    ));
                }
                continue;
            }
            let entry_id = now_ulid();
            let entry = SkillViewEntryRecord {
                id: entry_id.clone(),
                skill_id: Some(skill.id.clone()),
                plugin_id: Some(plugin_id.to_owned()),
                source: "plugin".to_owned(),
                runtime_id: runtime_id.to_owned(),
                view_path: view_str.clone(),
                link_target: skill.path.clone(),
                verified_target: None,
                link_identity: None,
                pending_identity: None,
                temp_path: Some(
                    views::temp_path_for(&view, &entry_id)
                        .to_string_lossy()
                        .to_string(),
                ),
                link_managed: true,
                sync_status: "pending".to_owned(),
                sync_error: None,
                created_at: now,
                updated_at: now,
            };
            self.upsert_view_entry(entry).await?;
        }
        self.sync_all_entries().await?;
        let status = self
            .binding_status(ExtensionAssetKind::Plugin, plugin_id, runtime_id)
            .await?;
        Ok(binding_json(
            ExtensionAssetKind::Plugin,
            plugin_id,
            bot_id,
            runtime_id,
            true,
            (&status.0, status.1.as_deref()),
            Some("next_session"),
        ))
    }

    async fn enable_skill(
        &self,
        skill_id: &str,
        bot_id: &str,
        expected_trust_epoch: i64,
    ) -> Result<Value, IpcError> {
        let bot = self.binding_bot(bot_id).await?;
        if bot.archived_at.is_some() {
            return Err(IpcError::invalid_value(format!("Bot 已归档：{bot_id}")));
        }
        let runtime_id = bot.runtime_id.as_str();
        ensure_runtime_supported(runtime_id, ExtensionAssetKind::Skill)?;
        let skill = self
            .reads
            .extension_skill(skill_id)
            .await
            .map_err(|error| IpcError::internal(error.to_string()))?
            .ok_or_else(|| IpcError::invalid_value(format!("skill_id 不存在：{skill_id}")))?;
        if skill.source != "standalone" {
            return Err(business_error(
                BusinessCode::NotUserControllable,
                "插件子 Skill 不能独立启用",
            ));
        }
        check_trust(
            &skill.hash,
            skill.trust_hash.as_deref(),
            skill.trusted_at,
            skill.trust_epoch,
            expected_trust_epoch,
        )?;
        let now = now_ms();
        if bot.execution_target == BotExecutionTarget::Server {
            self.upsert_binding(
                ExtensionAssetKind::Skill,
                skill_id,
                bot_id,
                true,
                "synced",
                None,
                now,
            )
            .await?;
            return Ok(binding_json(
                ExtensionAssetKind::Skill,
                skill_id,
                bot_id,
                runtime_id,
                true,
                ("synced", None),
                Some("next_session"),
            ));
        }
        self.upsert_binding(
            ExtensionAssetKind::Skill,
            skill_id,
            bot_id,
            true,
            "pending",
            None,
            now,
        )
        .await?;
        let view = self.view_path(runtime_id, &skill.name);
        let view_str = view.to_string_lossy().to_string();
        let entries = self
            .reads
            .extension_view_entries()
            .await
            .map_err(|error| IpcError::internal(error.to_string()))?;
        let existing = entries
            .iter()
            .find(|entry| entry.runtime_id == runtime_id && entry.view_path == view_str)
            .cloned();
        match existing {
            Some(entry)
                if entry.skill_id.as_deref() == Some(skill_id)
                    && entry.source == "standalone" =>
            {
                if entry.sync_status == "conflict" || !entry.link_managed {
                    // 用户占用路径：给出冲突但不覆盖。
                    self.audit(
                        "extensions.link_conflict",
                        &format!("skill:{}", skill_id),
                        "conflict",
                        json!({
                            "kind": "link_conflict",
                            "asset_id": skill_id,
                            "bot_id": bot_id,
                            "runtime_id": runtime_id,
                            "reasons": ["path_conflict"],
                            "path": view_str,
                        }),
                        None,
                        Some(runtime_id),
                    )
                    .await?;
                    self.set_binding_sync(
                        ExtensionAssetKind::Skill,
                        skill_id,
                        bot_id,
                        "conflict",
                        Some("link_conflict".to_owned()),
                        now,
                    )
                    .await?;
                    return Ok(binding_json(
                        ExtensionAssetKind::Skill,
                        skill_id,
                        bot_id,
                        runtime_id,
                        true,
                        ("conflict", Some("link_conflict")),
                        None,
                    ));
                }
            }
            Some(_) => {
                self.set_binding_sync(
                    ExtensionAssetKind::Skill,
                    skill_id,
                    bot_id,
                    "conflict",
                    Some(format!("view_path_conflict:{view_str}")),
                    now,
                )
                .await?;
                return Ok(binding_json(
                    ExtensionAssetKind::Skill,
                    skill_id,
                    bot_id,
                    runtime_id,
                    true,
                    ("conflict", Some("view_path_conflict")),
                    None,
                ));
            }
            None => {
                let entry_id = now_ulid();
                let entry = SkillViewEntryRecord {
                    id: entry_id.clone(),
                    skill_id: Some(skill_id.to_owned()),
                    plugin_id: None,
                    source: "standalone".to_owned(),
                    runtime_id: runtime_id.to_owned(),
                    view_path: view_str.clone(),
                    link_target: skill.path.clone(),
                    verified_target: None,
                    link_identity: None,
                    pending_identity: None,
                    temp_path: Some(
                        views::temp_path_for(&view, &entry_id)
                            .to_string_lossy()
                            .to_string(),
                    ),
                    link_managed: true,
                    sync_status: "pending".to_owned(),
                    sync_error: None,
                    created_at: now,
                    updated_at: now,
                };
                self.upsert_view_entry(entry).await?;
            }
        }
        self.sync_all_entries().await?;
        let status = self
            .binding_status(ExtensionAssetKind::Skill, skill_id, runtime_id)
            .await?;
        Ok(binding_json(
            ExtensionAssetKind::Skill,
            skill_id,
            bot_id,
            runtime_id,
            true,
            (&status.0, status.1.as_deref()),
            Some("next_session"),
        ))
    }

    async fn enable_mcp(
        &self,
        server_id: &str,
        bot_id: &str,
        expected_trust_epoch: i64,
    ) -> Result<Value, IpcError> {
        let bot = self.binding_bot(bot_id).await?;
        if bot.archived_at.is_some() {
            return Err(IpcError::invalid_value(format!("Bot 已归档：{bot_id}")));
        }
        let runtime_id = bot.runtime_id.as_str();
        let server = self
            .reads
            .extension_mcp_server(server_id)
            .await
            .map_err(|error| IpcError::internal(error.to_string()))?
            .ok_or_else(|| IpcError::invalid_value(format!("server_id 不存在：{server_id}")))?;
        if server.source != "standalone" {
            return Err(business_error(
                BusinessCode::NotUserControllable,
                "插件子 MCP 不能独立启用",
            ));
        }
        ensure_runtime_supported(runtime_id, ExtensionAssetKind::Mcp)?;
        check_trust(
            &server.hash,
            server.trust_hash.as_deref(),
            server.trusted_at,
            server.trust_epoch,
            expected_trust_epoch,
        )?;
        let now = now_ms();
        self.upsert_binding(
            ExtensionAssetKind::Mcp,
            server_id,
            bot_id,
            true,
            "synced",
            None,
            now,
        )
        .await?;
        self.audit(
            "extensions.binding_changed",
            &format!("mcp:{}", server_id),
            "success",
            json!({
                "asset_id": server_id,
                "bot_id": bot_id,
                "runtime_id": runtime_id,
                "enabled": true,
                "sync_status": "synced",
            }),
            None,
            Some(runtime_id),
        )
        .await?;
        Ok(binding_json(
            ExtensionAssetKind::Mcp,
            server_id,
            bot_id,
            runtime_id,
            true,
            ("synced", None),
            Some("next_session"),
        ))
    }

    async fn disable_plugin(&self, plugin_id: &str, bot_id: &str) -> Result<Value, IpcError> {
        let exists = self
            .reads
            .extension_plugin(plugin_id)
            .await
            .map_err(|error| IpcError::internal(error.to_string()))?
            .is_some();
        if !exists {
            return Err(IpcError::invalid_value(format!("plugin_id 不存在：{plugin_id}")));
        }
        let bot = self.binding_bot(bot_id).await?;
        let runtime_id = bot.runtime_id.as_str();
        let now = now_ms();
        if bot.execution_target == BotExecutionTarget::Server {
            self.upsert_binding(
                ExtensionAssetKind::Plugin,
                plugin_id,
                bot_id,
                false,
                "synced",
                None,
                now,
            )
            .await?;
            return Ok(binding_json(
                ExtensionAssetKind::Plugin,
                plugin_id,
                bot_id,
                runtime_id,
                false,
                ("synced", None),
                None,
            ));
        }
        self.upsert_binding(
            ExtensionAssetKind::Plugin,
            plugin_id,
            bot_id,
            false,
            "pending",
            None,
            now,
        )
        .await?;
        let keep_views = self
            .other_bot_binding_keeps_runtime(
                ExtensionAssetKind::Plugin,
                plugin_id,
                bot_id,
                runtime_id,
            )
            .await?;
        if !keep_views {
            self.write
                .execute(StoreCommand::Extensions {
                    command: ExtensionsCommand::MarkViewEntriesPendingRemove {
                        kind: ExtensionAssetKind::Plugin,
                        id: plugin_id.to_owned(),
                        runtime_id: Some(runtime_id.to_owned()),
                        now,
                    },
                })
                .await
                .map_err(|error| IpcError::internal(error.to_string()))?;
            self.sync_all_entries().await?;
        }
        let entries = self
            .reads
            .extension_view_entries()
            .await
            .map_err(|error| IpcError::internal(error.to_string()))?;
        let has_conflict = entries.iter().any(|entry| {
            entry.runtime_id == runtime_id
                && entry.plugin_id.as_deref() == Some(plugin_id)
                && entry.sync_status == "conflict"
        });
        let status = if has_conflict {
            "conflict".to_owned()
        } else if keep_views {
            self.binding_status(ExtensionAssetKind::Plugin, plugin_id, runtime_id)
                .await?
                .0
        } else {
            "synced".to_owned()
        };
        let sync_error = has_conflict.then(|| "link_conflict".to_owned());
        self.set_binding_sync(
            ExtensionAssetKind::Plugin,
            plugin_id,
            bot_id,
            &status,
            sync_error.clone(),
            now,
        )
        .await?;
        Ok(binding_json(
            ExtensionAssetKind::Plugin,
            plugin_id,
            bot_id,
            runtime_id,
            false,
            (&status, sync_error.as_deref()),
            None,
        ))
    }

    async fn disable_skill(&self, skill_id: &str, bot_id: &str) -> Result<Value, IpcError> {
        let skill = self
            .reads
            .extension_skill(skill_id)
            .await
            .map_err(|error| IpcError::internal(error.to_string()))?
            .ok_or_else(|| IpcError::invalid_value(format!("skill_id 不存在：{skill_id}")))?;
        if skill.source != "standalone" {
            return Err(business_error(
                BusinessCode::NotUserControllable,
                "插件子 Skill 不能独立禁用",
            ));
        }
        let bot = self.binding_bot(bot_id).await?;
        let runtime_id = bot.runtime_id.as_str();
        let now = now_ms();
        if bot.execution_target == BotExecutionTarget::Server {
            self.upsert_binding(
                ExtensionAssetKind::Skill,
                skill_id,
                bot_id,
                false,
                "synced",
                None,
                now,
            )
            .await?;
            return Ok(binding_json(
                ExtensionAssetKind::Skill,
                skill_id,
                bot_id,
                runtime_id,
                false,
                ("synced", None),
                None,
            ));
        }
        self.upsert_binding(
            ExtensionAssetKind::Skill,
            skill_id,
            bot_id,
            false,
            "pending",
            None,
            now,
        )
        .await?;
        let keep_views = self
            .other_bot_binding_keeps_runtime(
                ExtensionAssetKind::Skill,
                skill_id,
                bot_id,
                runtime_id,
            )
            .await?;
        if !keep_views {
            self.write
                .execute(StoreCommand::Extensions {
                    command: ExtensionsCommand::MarkViewEntriesPendingRemove {
                        kind: ExtensionAssetKind::Skill,
                        id: skill_id.to_owned(),
                        runtime_id: Some(runtime_id.to_owned()),
                        now,
                    },
                })
                .await
                .map_err(|error| IpcError::internal(error.to_string()))?;
            self.sync_all_entries().await?;
        }
        let entries = self
            .reads
            .extension_view_entries()
            .await
            .map_err(|error| IpcError::internal(error.to_string()))?;
        let has_conflict = entries.iter().any(|entry| {
            entry.runtime_id == runtime_id
                && entry.skill_id.as_deref() == Some(skill_id)
                && entry.sync_status == "conflict"
        });
        let status = if has_conflict {
            "conflict".to_owned()
        } else if keep_views {
            self.binding_status(ExtensionAssetKind::Skill, skill_id, runtime_id)
                .await?
                .0
        } else {
            "synced".to_owned()
        };
        let sync_error = has_conflict.then(|| "link_conflict".to_owned());
        self.set_binding_sync(
            ExtensionAssetKind::Skill,
            skill_id,
            bot_id,
            &status,
            sync_error.clone(),
            now,
        )
        .await?;
        Ok(binding_json(
            ExtensionAssetKind::Skill,
            skill_id,
            bot_id,
            runtime_id,
            false,
            (&status, sync_error.as_deref()),
            None,
        ))
    }

    async fn disable_mcp(&self, server_id: &str, bot_id: &str) -> Result<Value, IpcError> {
        let existing = self
            .reads
            .extension_mcp_server(server_id)
            .await
            .map_err(|error| IpcError::internal(error.to_string()))?
            .ok_or_else(|| IpcError::invalid_value(format!("server_id 不存在：{server_id}")))?;
        if existing.source != "standalone" {
            return Err(business_error(
                BusinessCode::NotUserControllable,
                "插件子 MCP 不能独立禁用",
            ));
        }
        let bot = self.binding_bot(bot_id).await?;
        let runtime_id = bot.runtime_id.as_str();
        let now = now_ms();
        self.upsert_binding(
            ExtensionAssetKind::Mcp,
            server_id,
            bot_id,
            false,
            "synced",
            None,
            now,
        )
        .await?;
        self.audit(
            "extensions.binding_changed",
            &format!("mcp:{}", server_id),
            "success",
            json!({
                "asset_id": server_id,
                "bot_id": bot_id,
                "runtime_id": runtime_id,
                "enabled": false,
                "sync_status": "synced",
            }),
            None,
            Some(runtime_id),
        )
        .await?;
        Ok(binding_json(
            ExtensionAssetKind::Mcp,
            server_id,
            bot_id,
            runtime_id,
            false,
            ("synced", None),
            None,
        ))
    }

    async fn remove_plugin(&self, plugin_id: &str) -> Result<Value, IpcError> {
        let plugin = self
            .reads
            .extension_plugin(plugin_id)
            .await
            .map_err(|error| IpcError::internal(error.to_string()))?
            .ok_or_else(|| IpcError::invalid_value(format!("plugin_id 不存在：{plugin_id}")))?;
        if let Some(journal) = self
            .reads
            .extension_journal(plugin_id)
            .await
            .map_err(|error| IpcError::internal(error.to_string()))?
        {
            return Err(update_in_progress(&journal.stage));
        }
        let child_servers = self
            .reads
            .extension_mcp_servers_for_plugin(plugin_id)
            .await
            .map_err(|error| IpcError::internal(error.to_string()))?;
        let now = now_ms();
        self.write
            .execute(StoreCommand::Extensions {
                command: ExtensionsCommand::MarkViewEntriesPendingRemove {
                    kind: ExtensionAssetKind::Plugin,
                    id: plugin_id.to_owned(),
                    runtime_id: None,
                    now,
                },
            })
            .await
            .map_err(|error| IpcError::internal(error.to_string()))?;
        self.sync_all_entries().await?;
        let entries = self
            .reads
            .extension_view_entries()
            .await
            .map_err(|error| IpcError::internal(error.to_string()))?;
        let conflicts: Vec<Value> = entries
            .iter()
            .filter(|entry| {
                entry.plugin_id.as_deref() == Some(plugin_id) && entry.sync_status == "conflict"
            })
            .map(|entry| json!({"id": entry.id, "view_path": entry.view_path, "sync_error": entry.sync_error}))
            .collect();
        self.write
            .execute(StoreCommand::Extensions {
                command: ExtensionsCommand::RemoveAsset {
                    kind: ExtensionAssetKind::Plugin,
                    id: plugin_id.to_owned(),
                },
            })
            .await
            .map_err(|error| IpcError::internal(format!("卸载插件失败：{error}")))?;
        for server in child_servers {
            secrets::delete_secrets(self.secrets.as_ref(), &server.secret_refs_json);
        }
        cleanup_dir(&self.plugin_root(plugin_id));
        self.audit(
            "extensions.removed",
            &format!("plugin:{}", plugin_id),
            "success",
            json!({
                "kind": "plugin",
                "asset_id": plugin_id,
                "name": plugin.name,
                "conflicts": conflicts.len(),
            }),
            None,
            None,
        )
        .await?;
        Ok(json!({
            "plugin_id": plugin_id,
            "removed": true,
            "conflicts": conflicts,
        }))
    }

    async fn remove_skill(&self, skill_id: &str) -> Result<Value, IpcError> {
        let skill = self
            .reads
            .extension_skill(skill_id)
            .await
            .map_err(|error| IpcError::internal(error.to_string()))?
            .ok_or_else(|| IpcError::invalid_value(format!("skill_id 不存在：{skill_id}")))?;
        if skill.source != "standalone" {
            return Err(business_error(
                BusinessCode::NotUserControllable,
                "插件子 Skill 随父插件卸载",
            ));
        }
        let now = now_ms();
        self.write
            .execute(StoreCommand::Extensions {
                command: ExtensionsCommand::MarkViewEntriesPendingRemove {
                    kind: ExtensionAssetKind::Skill,
                    id: skill_id.to_owned(),
                    runtime_id: None,
                    now,
                },
            })
            .await
            .map_err(|error| IpcError::internal(error.to_string()))?;
        self.sync_all_entries().await?;
        let entries = self
            .reads
            .extension_view_entries()
            .await
            .map_err(|error| IpcError::internal(error.to_string()))?;
        let conflicts: Vec<Value> = entries
            .iter()
            .filter(|entry| {
                entry.skill_id.as_deref() == Some(skill_id) && entry.sync_status == "conflict"
            })
            .map(|entry| json!({"id": entry.id, "view_path": entry.view_path, "sync_error": entry.sync_error}))
            .collect();
        self.write
            .execute(StoreCommand::Extensions {
                command: ExtensionsCommand::RemoveAsset {
                    kind: ExtensionAssetKind::Skill,
                    id: skill_id.to_owned(),
                },
            })
            .await
            .map_err(|error| IpcError::internal(format!("卸载 Skill 失败：{error}")))?;
        cleanup_dir(&PathBuf::from(&skill.path));
        if let Some(parent) = PathBuf::from(&skill.path).parent() {
            if parent.ends_with("active") {
                if let Some(id_dir) = parent.parent() {
                    cleanup_dir(id_dir);
                }
            }
        }
        self.audit(
            "extensions.removed",
            &format!("skill:{}", skill_id),
            "success",
            json!({
                "kind": "skill",
                "asset_id": skill_id,
                "name": skill.name,
                "conflicts": conflicts.len(),
            }),
            None,
            None,
        )
        .await?;
        Ok(json!({
            "skill_id": skill_id,
            "removed": true,
            "conflicts": conflicts,
        }))
    }

    async fn remove_mcp(&self, server_id: &str) -> Result<Value, IpcError> {
        let server = self
            .reads
            .extension_mcp_server(server_id)
            .await
            .map_err(|error| IpcError::internal(error.to_string()))?
            .ok_or_else(|| IpcError::invalid_value(format!("server_id 不存在：{server_id}")))?;
        if server.source != "standalone" {
            return Err(business_error(
                BusinessCode::NotUserControllable,
                "插件子 MCP 随父插件卸载",
            ));
        }
        self.write
            .execute(StoreCommand::Extensions {
                command: ExtensionsCommand::RemoveAsset {
                    kind: ExtensionAssetKind::Mcp,
                    id: server_id.to_owned(),
                },
            })
            .await
            .map_err(|error| IpcError::internal(format!("卸载 MCP 失败：{error}")))?;
        secrets::delete_secrets(self.secrets.as_ref(), &server.secret_refs_json);
        self.audit(
            "extensions.removed",
            &format!("mcp:{}", server_id),
            "success",
            json!({
                "kind": "mcp",
                "asset_id": server_id,
                "name": server.name,
            }),
            None,
            None,
        )
        .await?;
        Ok(json!({ "server_id": server_id, "removed": true, "conflicts": [] }))
    }

    // ------------------------------------------------------------------
    // Plugin update transaction
    // ------------------------------------------------------------------

    async fn prepare_plugin_update(&self, plugin_id: &str) -> Result<Value, IpcError> {
        let plugin = self
            .reads
            .extension_plugin(plugin_id)
            .await
            .map_err(|error| IpcError::internal(error.to_string()))?
            .ok_or_else(|| IpcError::invalid_value(format!("plugin_id 不存在：{plugin_id}")))?;
        if let Some(journal) = self
            .reads
            .extension_journal(plugin_id)
            .await
            .map_err(|error| IpcError::internal(error.to_string()))?
        {
            return Err(update_in_progress(&journal.stage));
        }
        let candidate_id = now_ulid();
        let root = self.plugin_root(plugin_id);
        let staging = root.join("staging").join(&candidate_id);
        let resolve = resolve_plugin_source_ref(&plugin, &self.data_dir);
        let request = match resolve {
            PluginUpdateSource::Local { path } => PluginInstallRequest {
                source: plugin.source.clone(),
                path: Some(path),
                git_url: None,
                branch: None,
                catalog_id: None,
            },
            PluginUpdateSource::Git { url, branch } => PluginInstallRequest {
                source: "git".to_owned(),
                path: None,
                git_url: Some(url),
                branch: Some(branch),
                catalog_id: None,
            },
            PluginUpdateSource::Catalog { id } => PluginInstallRequest {
                source: "catalog".to_owned(),
                path: None,
                git_url: None,
                branch: None,
                catalog_id: Some(id),
            },
            PluginUpdateSource::Unsupported(reason) => {
                return Err(IpcError::invalid_value(reason));
            }
        };
        let (source, source_ref, commit_hash) = match self.stage_plugin_source(&request, &staging).await {
            Ok(value) => value,
            Err(error) => {
                cleanup_dir(&staging);
                return Err(error);
            }
        };
        let draft = match packages::validate_plugin_dir(&staging) {
            Ok(draft) => draft,
            Err(error) => {
                cleanup_dir(&staging);
                return Err(IpcError::invalid_value(format!("更新候选校验失败：{error}")));
            }
        };
        let old_skills = self
            .reads
            .extension_skills_for_plugin(plugin_id)
            .await
            .map_err(|error| IpcError::internal(error.to_string()))?;
        let old_mcps = self
            .reads
            .extension_mcp_servers_for_plugin(plugin_id)
            .await
            .map_err(|error| IpcError::internal(error.to_string()))?;
        let old_children_hash = children_hash(
            old_skills.iter().map(|skill| (skill.name.clone(), skill.hash.clone())),
            old_mcps.iter().map(|server| (server.name.clone(), server.hash.clone())),
        );
        let mut new_mcp_hashes = Vec::new();
        for mcp in &draft.mcp_servers {
            let hash = packages::draft_mcp_hash(mcp).map_err(IpcError::invalid_value)?;
            new_mcp_hashes.push((mcp.name.clone(), hash));
        }
        let new_children_hash = children_hash(
            draft.skills.iter().map(|skill| (skill.name.clone(), skill.hash.clone())),
            new_mcp_hashes.into_iter(),
        );
        let now = now_ms();
        let meta = json!({
            "source": source,
            "source_ref": source_ref,
            "commit_hash": commit_hash,
            "version": draft.version,
            "name": draft.name,
        });
        let meta_path = sidecar_meta_path(&staging);
        fs::write(&meta_path, meta.to_string())
            .map_err(|error| IpcError::internal(format!("写入候选元数据失败：{error}")))?;
        let journal = PluginUpdateJournalRecord {
            plugin_id: plugin_id.to_owned(),
            candidate_id: candidate_id.clone(),
            old_hash: Some(plugin.hash.clone()),
            new_hash: draft.hash.clone(),
            old_children_hash: Some(old_children_hash),
            new_children_hash,
            old_path: Some(PathBuf::from(&plugin.install_path).to_string_lossy().to_string()),
            new_path: staging.to_string_lossy().to_string(),
            stage: "staged".to_owned(),
            created_at: now,
            updated_at: now,
        };
        match self
            .write
            .execute(StoreCommand::Extensions {
                command: ExtensionsCommand::PreparePluginUpdate {
                    journal: journal.clone(),
                },
            })
            .await
        {
            Ok(StoreOutcome::Applied { .. }) => {}
            Ok(StoreOutcome::ExtensionInProgress { stage }) => {
                cleanup_dir(&staging);
                let _ = fs::remove_file(&meta_path);
                return Err(update_in_progress(&stage));
            }
            Ok(other) => {
                cleanup_dir(&staging);
                let _ = fs::remove_file(&meta_path);
                return Err(IpcError::internal(format!("创建更新候选失败：{other:?}")));
            }
            Err(error) => {
                cleanup_dir(&staging);
                let _ = fs::remove_file(&meta_path);
                return Err(IpcError::internal(format!("创建更新候选失败：{error}")));
            }
        }
        let old_skills_map: BTreeMap<String, String> = old_skills
            .iter()
            .map(|skill| (skill.name.clone(), skill.hash.clone()))
            .collect();
        let old_mcps_map: BTreeMap<String, String> = old_mcps
            .iter()
            .map(|server| (server.name.clone(), server.hash.clone()))
            .collect();
        let mut added = Vec::new();
        let mut changed = Vec::new();
        for skill in &draft.skills {
            match old_skills_map.get(&skill.name) {
                None => added.push(skill.name.clone()),
                Some(old) if old != &skill.hash => changed.push(skill.name.clone()),
                _ => {}
            }
        }
        let mut removed = Vec::new();
        for name in old_skills_map.keys() {
            if !draft.skills.iter().any(|skill| &skill.name == name) {
                removed.push(name.clone());
            }
        }
        for mcp in &draft.mcp_servers {
            let new_hash = packages::draft_mcp_hash(mcp).map_err(IpcError::invalid_value)?;
            match old_mcps_map.get(&mcp.name) {
                None => added.push(mcp.name.clone()),
                Some(old) => {
                    if old != &new_hash && old != &mcp.config_json {
                        changed.push(mcp.name.clone());
                    }
                }
            }
        }
        for name in old_mcps_map.keys() {
            if !draft.mcp_servers.iter().any(|mcp| &mcp.name == name) {
                removed.push(name.clone());
            }
        }
        let files = list_package_files(&staging).unwrap_or_default();
        self.audit(
            "extensions.update_prepared",
            &format!("plugin:{}", plugin_id),
            "prepared",
            json!({
                "plugin_id": plugin_id,
                "candidate_id": candidate_id,
                "old_hash": plugin.hash,
                "new_hash": journal.new_hash,
            }),
            None,
            None,
        )
        .await?;
        Ok(json!({
            "plugin_id": plugin_id,
            "candidate_id": candidate_id,
            "new_hash": journal.new_hash,
            "old_hash": plugin.hash,
            "version": draft.version,
            "commit": commit_hash,
            "files": files,
            "child_changes": {
                "added": added,
                "removed": removed,
                "changed": changed,
            }
        }))
    }

    async fn commit_plugin_update(
        &self,
        plugin_id: &str,
        candidate_id: &str,
        expected_hash: &str,
    ) -> Result<Value, IpcError> {
        let plugin = self
            .reads
            .extension_plugin(plugin_id)
            .await
            .map_err(|error| IpcError::internal(error.to_string()))?
            .ok_or_else(|| IpcError::invalid_value(format!("plugin_id 不存在：{plugin_id}")))?;
        let journal = self
            .reads
            .extension_journal(plugin_id)
            .await
            .map_err(|error| IpcError::internal(error.to_string()))?
            .ok_or_else(|| business_error(BusinessCode::UpdateConflict, "没有待确认的更新候选"))?;
        if journal.candidate_id != candidate_id || journal.new_hash != expected_hash {
            return Err(business_error(
                BusinessCode::UpdateConflict,
                "更新候选已过期或与请求不匹配",
            ));
        }
        match journal.stage.as_str() {
            "staged" => {}
            "discarding" => {
                return Err(business_error(
                    BusinessCode::UpdateConflict,
                    "候选已开始放弃，不可提交",
                ));
            }
            _ => return Err(update_in_progress(&journal.stage)),
        }
        let staging = PathBuf::from(&journal.new_path);
        let computed = packages::canonical_tree_hash(&staging)
            .map_err(|error| IpcError::invalid_value(format!("复算候选 hash 失败：{error}")))?;
        if computed != journal.new_hash {
            return Err(business_error(
                BusinessCode::UpdateConflict,
                "候选内容与暂存 hash 不一致",
            ));
        }
        let draft = packages::validate_plugin_dir(&staging)
            .map_err(|error| IpcError::invalid_value(format!("候选包校验失败：{error}")))?;
        let meta = read_meta(&sidecar_meta_path(&staging));
        let now = now_ms();
        let outcome = self
            .write
            .execute(StoreCommand::Extensions {
                command: ExtensionsCommand::TransitionPluginJournal {
                    plugin_id: plugin_id.to_owned(),
                    candidate_id: candidate_id.to_owned(),
                    expected_stage: "staged".to_owned(),
                    new_stage: "switching".to_owned(),
                    now,
                },
            })
            .await
            .map_err(|error| IpcError::internal(format!("取得更新提交权失败：{error}")))?;
        match outcome {
            StoreOutcome::Applied { affected } if affected > 0 => {}
            _ => {
                return Err(business_error(
                    BusinessCode::UpdateConflict,
                    "更新候选已过期或正在被其他操作处理",
                ));
            }
        }
        let active = PathBuf::from(&plugin.install_path);
        let old_path = root_old_path(&self.plugin_root(plugin_id), candidate_id);
        if let Some(parent) = old_path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        if let Err(error) = fs::rename(&active, &old_path) {
            let _ = self.delete_journal(plugin_id, candidate_id, "switching").await;
            return Err(IpcError::internal(format!("移动活动包失败：{error}")));
        }
        if let Err(error) = fs::rename(&staging, &active) {
            let _ = fs::rename(&old_path, &active);
            let _ = self.delete_journal(plugin_id, candidate_id, "switching").await;
            return Err(business_error(
                BusinessCode::UpdateRolledBack,
                format!("切换活动包失败，已回滚：{error}"),
            ));
        }
        let old_skills = self
            .reads
            .extension_skills_for_plugin(plugin_id)
            .await
            .map_err(|error| IpcError::internal(error.to_string()))?;
        let old_mcps = self
            .reads
            .extension_mcp_servers_for_plugin(plugin_id)
            .await
            .map_err(|error| IpcError::internal(error.to_string()))?;
        let old_skill_by_name: BTreeMap<String, SkillRecord> = old_skills
            .into_iter()
            .map(|skill| (skill.name.clone(), skill))
            .collect();
        let mut upsert_skills = Vec::new();
        for skill in &draft.skills {
            let (id, created_at) = match old_skill_by_name.get(&skill.name) {
                Some(old) => (old.id.clone(), old.created_at),
                None => (now_ulid(), now),
            };
            upsert_skills.push(SkillRecord {
                id,
                name: skill.name.clone(),
                source: "plugin".to_owned(),
                plugin_id: Some(plugin_id.to_owned()),
                path: active.join(&skill.relative_path).to_string_lossy().to_string(),
                hash: skill.hash.clone(),
                metadata_json: Some(skill.metadata_json.clone()),
                trusted_at: None,
                trust_hash: None,
                trust_epoch: 0,
                status: "active".to_owned(),
                created_at,
                updated_at: now,
            });
        }
        let removed_skills: Vec<String> = old_skill_by_name
            .keys()
            .filter(|name| !draft.skills.iter().any(|skill| &&skill.name == name))
            .filter_map(|name| old_skill_by_name.get(name).map(|skill| skill.id.clone()))
            .collect();
        let old_mcp_by_name: BTreeMap<String, McpServerRecord> = old_mcps
            .into_iter()
            .map(|server| (server.name.clone(), server))
            .collect();
        let mut upsert_mcps = Vec::new();
        let mut new_secret_writes = Vec::new();
        for mcp in &draft.mcp_servers {
            let (id, created_at) = match old_mcp_by_name.get(&mcp.name) {
                Some(old) => (old.id.clone(), old.created_at),
                None => (now_ulid(), now),
            };
            let (config_json, refs_json, writes) =
                secrets::materialize_draft_mcp(&id, mcp).map_err(IpcError::internal)?;
            secrets::write_secrets(self.secrets.as_ref(), &writes)
                .map_err(|error| IpcError::internal(format!("写入凭据失败：{error}")))?;
            new_secret_writes.extend(writes);
            let hash = canonical_mcp_hash(&mcp.transport, &config_json, &refs_json)
                .map_err(IpcError::invalid_value)?;
            upsert_mcps.push(McpServerRecord {
                id,
                name: mcp.name.clone(),
                source: "plugin".to_owned(),
                plugin_id: Some(plugin_id.to_owned()),
                transport: mcp.transport.clone(),
                config_json,
                secret_refs_json: refs_json,
                hash,
                trusted_at: None,
                trust_hash: None,
                trust_epoch: 0,
                status: "configured".to_owned(),
                created_at,
                updated_at: now,
            });
        }
        let removed_mcps: Vec<String> = old_mcp_by_name
            .keys()
            .filter(|name| !draft.mcp_servers.iter().any(|mcp| &&mcp.name == name))
            .filter_map(|name| old_mcp_by_name.get(name).map(|server| server.id.clone()))
            .collect();
        let new_plugin = PluginRecord {
            name: draft.name.clone(),
            version: draft.version.clone(),
            source: meta
                .get("source")
                .and_then(Value::as_str)
                .unwrap_or(&plugin.source)
                .to_owned(),
            source_ref: meta
                .get("source_ref")
                .and_then(Value::as_str)
                .map(str::to_owned),
            commit_hash: meta
                .get("commit_hash")
                .and_then(Value::as_str)
                .map(str::to_owned),
            manifest_json: draft.manifest_json.clone(),
            hash: draft.hash.clone(),
            install_path: active.to_string_lossy().to_string(),
            trusted_at: Some(now),
            trust_hash: Some(draft.hash.clone()),
            trust_epoch: plugin.trust_epoch + 1,
            updated_at: now,
            ..plugin.clone()
        };
        let bindings = self
            .reads
            .extension_plugin_bindings()
            .await
            .map_err(|error| IpcError::internal(error.to_string()))?;
        let bots = self
            .reads
            .bots(true)
            .await
            .map_err(|error| IpcError::internal(error.to_string()))?;
        let runtime_by_bot: BTreeMap<&str, &str> = bots
            .iter()
            .filter(|bot| bot.execution_target == BotExecutionTarget::Local)
            .map(|bot| (bot.id.as_str(), bot.runtime_id.as_str()))
            .collect();
        let existing_entries = self
            .reads
            .extension_view_entries()
            .await
            .map_err(|error| IpcError::internal(error.to_string()))?;
        let mut new_entries = Vec::new();
        let mut covered_runtimes = BTreeSet::new();
        for binding in bindings
            .iter()
            .filter(|binding| binding.plugin_id == plugin_id && binding.enabled)
        {
            let Some(runtime_id) = runtime_by_bot.get(binding.bot_id.as_str()).copied() else {
                continue;
            };
            if !covered_runtimes.insert(runtime_id.to_owned()) {
                continue;
            }
            for skill in &upsert_skills {
                let view = self.view_path(runtime_id, &skill.name);
                let view_str = view.to_string_lossy().to_string();
                if existing_entries.iter().any(|entry| {
                    entry.runtime_id == runtime_id && entry.view_path == view_str
                }) {
                    continue;
                }
                let entry_id = now_ulid();
                new_entries.push(SkillViewEntryRecord {
                    id: entry_id.clone(),
                    skill_id: Some(skill.id.clone()),
                    plugin_id: Some(plugin_id.to_owned()),
                    source: "plugin".to_owned(),
                    runtime_id: runtime_id.to_owned(),
                    view_path: view_str,
                    link_target: skill.path.clone(),
                    verified_target: None,
                    link_identity: None,
                    pending_identity: None,
                    temp_path: Some(
                        views::temp_path_for(&view, &entry_id)
                            .to_string_lossy()
                            .to_string(),
                    ),
                    link_managed: true,
                    sync_status: "pending".to_owned(),
                    sync_error: None,
                    created_at: now,
                    updated_at: now,
                });
            }
        }
        let commit = PluginUpdateCommit {
            candidate_id: candidate_id.to_owned(),
            plugin: new_plugin.clone(),
            old_hash: plugin.hash.clone(),
            upsert_skills,
            removed_skills,
            upsert_mcps,
            removed_mcps,
            new_entries,
            now,
        };
        match self
            .write
            .execute(StoreCommand::Extensions {
                command: ExtensionsCommand::CommitPluginUpdate { commit },
            })
            .await
        {
            Ok(StoreOutcome::Applied { .. }) => {}
            Ok(other) => {
                let _ = fs::rename(&active, &staging);
                let _ = fs::rename(&old_path, &active);
                let _ = self.delete_journal(plugin_id, candidate_id, "switching").await;
                cleanup_secret_writes(self.secrets.as_ref(), &new_secret_writes);
                return Err(match other {
                    StoreOutcome::ExtensionConflict => business_error(
                        BusinessCode::UpdateRolledBack,
                        "提交失败已回滚到旧版本",
                    ),
                    _ => IpcError::internal(format!("提交更新失败：{other:?}")),
                });
            }
            Err(error) => {
                let _ = fs::rename(&active, &staging);
                let _ = fs::rename(&old_path, &active);
                let _ = self.delete_journal(plugin_id, candidate_id, "switching").await;
                cleanup_secret_writes(self.secrets.as_ref(), &new_secret_writes);
                return Err(business_error(
                    BusinessCode::UpdateRolledBack,
                    format!("提交失败已回滚到旧版本：{error}"),
                ));
            }
        }
        // 清理不再使用的旧凭据（保留仍存在 child server 引用的）。
        let new_ref_uris: BTreeSet<String> = new_plugin_refs(&self.reads, plugin_id)
            .await
            .unwrap_or_default();
        for old in old_mcp_by_name.values() {
            if let Ok(Value::Object(map)) =
                serde_json::from_str::<Value>(&old.secret_refs_json)
            {
                for uri in map.values().filter_map(Value::as_str) {
                    if !new_ref_uris.contains(uri) {
                        if let Some(store) = self.secrets.as_ref() {
                            if let Ok(reference) = aether_security::KeychainRef::parse(uri) {
                                let _ = store.delete(&reference);
                            }
                        }
                    }
                }
            }
        }
        self.sync_all_entries().await?;
        // 远端 Bot 没有本地视图条目，提交更新后恢复其绑定状态为已同步（下次会话按新版本投递）。
        for binding in bindings
            .iter()
            .filter(|binding| binding.plugin_id == plugin_id && binding.enabled)
        {
            let remote_bot = bots
                .iter()
                .find(|bot| bot.id.as_str() == binding.bot_id)
                .is_some_and(|bot| bot.execution_target == BotExecutionTarget::Server);
            if remote_bot {
                let _ = self
                    .set_binding_sync(
                        ExtensionAssetKind::Plugin,
                        plugin_id,
                        &binding.bot_id,
                        "synced",
                        None,
                        now_ms(),
                    )
                    .await;
            }
        }
        cleanup_dir(&old_path);
        let _ = fs::remove_file(sidecar_meta_path(&PathBuf::from(&journal.new_path)));
        if let Err(error) = self.delete_journal(plugin_id, candidate_id, "committed").await {
            tracing::warn!(error = %error, "清理已提交更新日志失败（将由启动恢复处理）");
        }
        self.audit(
            "extensions.update_committed",
            &format!("plugin:{}", plugin_id),
            "success",
            json!({
                "plugin_id": plugin_id,
                "candidate_id": candidate_id,
                "old_hash": plugin.hash,
                "new_hash": new_plugin.hash,
                "version": new_plugin.version,
            }),
            None,
            None,
        )
        .await?;
        Ok(json!({
            "plugin_id": plugin_id,
            "name": new_plugin.name,
            "version": new_plugin.version,
            "hash": new_plugin.hash,
            "trust_state": "trusted",
            "trust_epoch": new_plugin.trust_epoch,
            "updated": true,
        }))
    }

    async fn discard_plugin_update(
        &self,
        plugin_id: &str,
        candidate_id: &str,
        expected_hash: &str,
    ) -> Result<Value, IpcError> {
        let journal = self
            .reads
            .extension_journal(plugin_id)
            .await
            .map_err(|error| IpcError::internal(error.to_string()))?
            .ok_or_else(|| business_error(BusinessCode::UpdateConflict, "没有待放弃的更新候选"))?;
        if journal.candidate_id != candidate_id || journal.new_hash != expected_hash {
            return Err(business_error(
                BusinessCode::UpdateConflict,
                "更新候选已过期或与请求不匹配",
            ));
        }
        let now = now_ms();
        match journal.stage.as_str() {
            "staged" => {
                let outcome = self
                    .write
                    .execute(StoreCommand::Extensions {
                        command: ExtensionsCommand::TransitionPluginJournal {
                            plugin_id: plugin_id.to_owned(),
                            candidate_id: candidate_id.to_owned(),
                            expected_stage: "staged".to_owned(),
                            new_stage: "discarding".to_owned(),
                            now,
                        },
                    })
                    .await
                    .map_err(|error| IpcError::internal(format!("取得放弃权失败：{error}")))?;
                match outcome {
                    StoreOutcome::Applied { affected } if affected > 0 => {}
                    _ => {
                        return Err(business_error(
                            BusinessCode::UpdateConflict,
                            "更新候选阶段已变化，请刷新后重试",
                        ));
                    }
                }
            }
            "discarding" => {}
            _ => return Err(update_in_progress(&journal.stage)),
        }
        let staging = PathBuf::from(&journal.new_path);
        if staging.exists() {
            if let Err(error) = fs::remove_dir_all(&staging) {
                return Err(IpcError::internal(format!("清理候选目录失败：{error}")));
            }
        }
        let _ = fs::remove_file(sidecar_meta_path(&staging));
        let _ = self.delete_journal(plugin_id, candidate_id, "discarding").await;
        self.audit(
            "extensions.update_discarded",
            &format!("plugin:{}", plugin_id),
            "discarded",
            json!({
                "plugin_id": plugin_id,
                "candidate_id": candidate_id,
                "new_hash": journal.new_hash,
            }),
            None,
            None,
        )
        .await?;
        Ok(json!({
            "plugin_id": plugin_id,
            "candidate_id": candidate_id,
            "discarded": true,
        }))
    }

    async fn delete_journal(
        &self,
        plugin_id: &str,
        candidate_id: &str,
        expected_stage: &str,
    ) -> Result<(), IpcError> {
        self.write
            .execute(StoreCommand::Extensions {
                command: ExtensionsCommand::DeletePluginJournal {
                    plugin_id: plugin_id.to_owned(),
                    candidate_id: candidate_id.to_owned(),
                    expected_stage: expected_stage.to_owned(),
                },
            })
            .await
            .map_err(|error| IpcError::internal(format!("删除更新日志失败：{error}")))?;
        Ok(())
    }

    // ------------------------------------------------------------------
    // MCP probe
    // ------------------------------------------------------------------

    async fn probe_mcp(&self, server_id: &str, force_probe: bool) -> Result<Value, IpcError> {
        let server = self
            .reads
            .extension_mcp_server(server_id)
            .await
            .map_err(|error| IpcError::internal(error.to_string()))?
            .ok_or_else(|| IpcError::invalid_value(format!("server_id 不存在：{server_id}")))?;
        let (trust_state, effective_plugin) = self.effective_trust_for_mcp(&server).await?;
        if trust_state != AssetTrustState::Trusted {
            return Err(match trust_state {
                AssetTrustState::Untrusted => business_error(
                    BusinessCode::TrustRequired,
                    "MCP 尚未信任，不能测试或发现工具",
                ),
                _ => business_error(
                    BusinessCode::TrustStale,
                    "MCP 定义或信任状态已变化，请重新信任",
                ),
            });
        }
        if !force_probe {
            let cached = self
                .reads
                .extension_mcp_tools(server_id)
                .await
                .map_err(|error| IpcError::internal(error.to_string()))?;
            if !cached.is_empty() {
                return Ok(mcp_tools_json(server_id, &cached, None));
            }
        }
        let resolved = secrets::resolve_config(
            self.secrets.as_ref(),
            &server.transport,
            &server.config_json,
            &server.secret_refs_json,
        )
        .map_err(|error| {
            if error == "secret_missing" {
                IpcError::invalid_value("凭据缺失：snapshot 引用的 secret 不存在")
            } else {
                IpcError::internal(format!("解析 MCP 凭据失败：{error}"))
            }
        })?;
        let transport = server.transport.clone();
        let _timeout = Duration::from_millis(EXTENSION_MCP_TOTAL_TIMEOUT_MS + 5_000);
        let probe = {
            let transport = transport.clone();
            let resolved = resolved.clone();
            self.handle
                .spawn_blocking(move || {
                    mcp::probe(&transport, &resolved)
                        .map_err(IpcError::invalid_value)
                })
                .await
                .map_err(|error| IpcError::internal(format!("MCP 测试任务失败：{error}")))??
        };
        let fetched_at = now_ms();
        let tools: Vec<McpToolRecord> = probe
            .tools
            .iter()
            .map(|tool| McpToolRecord {
                server_id: server_id.to_owned(),
                tool_name: tool.name.clone(),
                description: tool.description.clone(),
                annotations_json: tool.annotations_json.clone(),
                fetched_at,
            })
            .collect();
        let guard = McpToolCacheGuard {
            server_id: server.id.clone(),
            expected_hash: server.hash.clone(),
            expected_trust_epoch: server.trust_epoch,
            expected_plugin_id: effective_plugin
                .as_ref()
                .map(|(plugin, _)| plugin.id.clone()),
            expected_plugin_hash: effective_plugin
                .as_ref()
                .map(|(plugin, _)| plugin.hash.clone()),
            expected_plugin_epoch: effective_plugin.as_ref().map(|(plugin, _)| plugin.trust_epoch),
        };
        if !tools.is_empty() || force_probe {
            match self
                .write
                .execute(StoreCommand::Extensions {
                    command: ExtensionsCommand::ReplaceMcpTools {
                        guard,
                        tools: tools.clone(),
                    },
                })
                .await
                .map_err(|error| IpcError::internal(format!("提交工具缓存失败：{error}")))?
            {
                StoreOutcome::Applied { .. } => {}
                StoreOutcome::ExtensionStale { reason } => {
                    return Err(business_error(
                        BusinessCode::UpdateConflict,
                        format!("测试期间授权状态已变化（{reason}），迟到结果已丢弃"),
                    ));
                }
                other => {
                    return Err(IpcError::internal(format!("提交工具缓存失败：{other:?}")));
                }
            }
        }
        self.audit(
            "extensions.mcp_tested",
            &format!("mcp:{}", server_id),
            "success",
            json!({
                "asset_id": server_id,
                "runtime_id": null,
                "tools": tools.len(),
                "latency_ms": probe.latency_ms,
            }),
            None,
            None,
        )
        .await?;
        Ok(mcp_tools_json(server_id, &tools, Some(probe.latency_ms)))
    }

    async fn effective_trust_for_mcp(
        &self,
        server: &McpServerRecord,
    ) -> Result<(AssetTrustState, Option<(PluginRecord, AssetTrustState)>), IpcError> {
        if server.source == "plugin" {
            if let Some(plugin_id) = &server.plugin_id {
                let plugin = self
                    .reads
                    .extension_plugin(plugin_id)
                    .await
                    .map_err(|error| IpcError::internal(error.to_string()))?
                    .ok_or_else(|| business_error(BusinessCode::TrustStale, "父插件不存在"))?;
                let state = plugin.trust_state();
                return Ok((state, Some((plugin, state))));
            }
            return Ok((AssetTrustState::Untrusted, None));
        }
        Ok((server.trust_state(), None))
    }

    // ------------------------------------------------------------------
    // View sync and helpers
    // ------------------------------------------------------------------

    #[allow(clippy::too_many_arguments)]
    async fn upsert_binding(
        &self,
        kind: ExtensionAssetKind,
        id: &str,
        bot_id: &str,
        enabled: bool,
        sync_status: &str,
        sync_error: Option<String>,
        now: i64,
    ) -> Result<(), IpcError> {
        match self
            .write
            .execute(StoreCommand::Extensions {
                command: ExtensionsCommand::UpsertBinding {
                    kind,
                    id: id.to_owned(),
                    bot_id: bot_id.to_owned(),
                    enabled,
                    sync_status: sync_status.to_owned(),
                    sync_error,
                    config_path: None,
                    now,
                },
            })
            .await
            .map_err(|error| IpcError::internal(format!("保存绑定失败：{error}")))?
        {
            StoreOutcome::Applied { .. } => Ok(()),
            StoreOutcome::ExtensionRejected { reason } => Err(match reason.as_str() {
                "not_user_controllable" => business_error(
                    BusinessCode::NotUserControllable,
                    "子资产不接受独立绑定",
                ),
                "bot_not_found" => IpcError::invalid_value("绑定失败：Bot 不存在"),
                _ => IpcError::invalid_value(format!("绑定失败：{reason}")),
            }),
            other => Err(IpcError::internal(format!("保存绑定失败：{other:?}"))),
        }
    }

    async fn set_binding_sync(
        &self,
        kind: ExtensionAssetKind,
        id: &str,
        bot_id: &str,
        sync_status: &str,
        sync_error: Option<String>,
        now: i64,
    ) -> Result<(), IpcError> {
        self.write
            .execute(StoreCommand::Extensions {
                command: ExtensionsCommand::SetBindingSync {
                    kind,
                    id: id.to_owned(),
                    bot_id: bot_id.to_owned(),
                    sync_status: sync_status.to_owned(),
                    sync_error,
                    config_path: None,
                    now,
                },
            })
            .await
            .map_err(|error| IpcError::internal(format!("更新绑定状态失败：{error}")))?;
        Ok(())
    }

    async fn binding_status(
        &self,
        kind: ExtensionAssetKind,
        id: &str,
        runtime_id: &str,
    ) -> Result<(String, Option<String>), IpcError> {
        let entries = self
            .reads
            .extension_view_entries()
            .await
            .map_err(|error| IpcError::internal(error.to_string()))?;
        let filtered: Vec<&SkillViewEntryRecord> = entries
            .iter()
            .filter(|entry| entry.runtime_id == runtime_id)
            .filter(|entry| match kind {
                ExtensionAssetKind::Plugin => {
                    entry.plugin_id.as_deref() == Some(id)
                }
                ExtensionAssetKind::Skill => entry.skill_id.as_deref() == Some(id),
                ExtensionAssetKind::Mcp => false,
            })
            .collect();
        if let Some(entry) = filtered
            .iter()
            .find(|entry| entry.sync_status == SkillViewSyncStatus::Conflict.as_str())
        {
            return Ok(("conflict".to_owned(), entry.sync_error.clone()));
        }
        if let Some(entry) = filtered
            .iter()
            .find(|entry| entry.sync_status == SkillViewSyncStatus::Error.as_str())
        {
            return Ok(("error".to_owned(), entry.sync_error.clone()));
        }
        if filtered
            .iter()
            .any(|entry| entry.sync_status == SkillViewSyncStatus::Pending.as_str())
        {
            return Ok(("pending".to_owned(), None));
        }
        // 启用绑定应确保当前所有子技能都有已同步条目。
        match kind {
            ExtensionAssetKind::Plugin => {
                let skills = self
                    .reads
                    .extension_skills_for_plugin(id)
                    .await
                    .map_err(|error| IpcError::internal(error.to_string()))?;
                for skill in &skills {
                    let path = self
                        .view_path(runtime_id, &skill.name)
                        .to_string_lossy()
                        .to_string();
                    let matched = entries.iter().any(|entry| {
                        entry.runtime_id == runtime_id
                            && entry.view_path == path
                            && entry.skill_id.as_deref() == Some(skill.id.as_str())
                            && entry.sync_status == SkillViewSyncStatus::Synced.as_str()
                    });
                    if !matched {
                        return Ok(("pending".to_owned(), None));
                    }
                }
            }
            ExtensionAssetKind::Skill => {
                if filtered.is_empty() {
                    return Ok(("pending".to_owned(), None));
                }
            }
            ExtensionAssetKind::Mcp => {}
        }
        Ok(("synced".to_owned(), None))
    }

    async fn upsert_view_entry(&self, entry: SkillViewEntryRecord) -> Result<(), IpcError> {
        self.write
            .execute(StoreCommand::Extensions {
                command: ExtensionsCommand::UpsertViewEntry { entry },
            })
            .await
            .map_err(|error| IpcError::internal(format!("保存视图条目失败：{error}")))?;
        Ok(())
    }

    async fn reconcile_local_views(&self) -> Result<(), IpcError> {
        let bots = self
            .reads
            .bots(true)
            .await
            .map_err(|error| IpcError::internal(error.to_string()))?;
        let skills = self
            .reads
            .extension_skills()
            .await
            .map_err(|error| IpcError::internal(error.to_string()))?;
        let skill_bindings = self
            .reads
            .extension_skill_bindings()
            .await
            .map_err(|error| IpcError::internal(error.to_string()))?;
        let plugin_bindings = self
            .reads
            .extension_plugin_bindings()
            .await
            .map_err(|error| IpcError::internal(error.to_string()))?;
        let skill_by_id: BTreeMap<&str, &SkillRecord> = skills
            .iter()
            .map(|skill| (skill.id.as_str(), skill))
            .collect();
        let active_local_bots: BTreeMap<&str, &str> = bots
            .iter()
            .filter(|bot| {
                bot.archived_at.is_none()
                    && bot.execution_target == BotExecutionTarget::Local
                    && !bot.runtime_id.is_empty()
            })
            .map(|bot| (bot.id.as_str(), bot.runtime_id.as_str()))
            .collect();
        // (runtime_id, skill_id) -> (skill 名称, 父插件 id, canonical 路径)
        let mut desired: BTreeMap<(String, String), (String, Option<String>, String)> =
            BTreeMap::new();
        for binding in skill_bindings.iter().filter(|binding| binding.enabled) {
            let Some(runtime_id) = active_local_bots.get(binding.bot_id.as_str()).copied() else {
                continue;
            };
            let Some(skill) = skill_by_id.get(binding.skill_id.as_str()).copied() else {
                continue;
            };
            if skill.source != "standalone" || skill.status != "active" {
                continue;
            }
            desired.insert(
                (runtime_id.to_owned(), skill.id.clone()),
                (skill.name.clone(), None, skill.path.clone()),
            );
        }
        for binding in plugin_bindings.iter().filter(|binding| binding.enabled) {
            let Some(runtime_id) = active_local_bots.get(binding.bot_id.as_str()).copied() else {
                continue;
            };
            for skill in skills.iter().filter(|skill| {
                skill.plugin_id.as_deref() == Some(binding.plugin_id.as_str())
                    && skill.status == "active"
            }) {
                desired.insert(
                    (runtime_id.to_owned(), skill.id.clone()),
                    (
                        skill.name.clone(),
                        Some(binding.plugin_id.clone()),
                        skill.path.clone(),
                    ),
                );
            }
        }
        let now = now_ms();
        let entries = self
            .reads
            .extension_view_entries()
            .await
            .map_err(|error| IpcError::internal(error.to_string()))?;
        for mut entry in entries {
            let key = entry
                .skill_id
                .as_ref()
                .map(|skill_id| (entry.runtime_id.clone(), skill_id.clone()));
            let matches = key
                .as_ref()
                .and_then(|key| desired.get(key))
                .is_some_and(|(name, plugin_id, _)| {
                    plugin_id.as_deref() == entry.plugin_id.as_deref()
                        && self
                            .view_path(&entry.runtime_id, name)
                            .to_string_lossy()
                            == entry.view_path
                });
            if matches {
                if entry.sync_status == "pending_remove" {
                    entry.sync_status = "pending".to_owned();
                    entry.sync_error = None;
                    entry.updated_at = now;
                    self.upsert_view_entry(entry).await?;
                }
            } else if entry.sync_status != "pending_remove" {
                entry.sync_status = "pending_remove".to_owned();
                entry.sync_error = None;
                entry.updated_at = now;
                self.upsert_view_entry(entry).await?;
            }
        }
        let existing = self
            .reads
            .extension_view_entries()
            .await
            .map_err(|error| IpcError::internal(error.to_string()))?;
        for ((runtime_id, skill_id), (name, plugin_id, path)) in desired {
            let view = self.view_path(&runtime_id, &name);
            let view_str = view.to_string_lossy().to_string();
            let existing_here = existing.iter().find(|entry| {
                entry.runtime_id == runtime_id && entry.view_path == view_str
            });
            if let Some(entry) = existing_here {
                if entry.skill_id.as_deref() == Some(skill_id.as_str())
                    && entry.plugin_id == plugin_id
                {
                    continue;
                }
                continue;
            }
            let entry_id = now_ulid();
            let entry = SkillViewEntryRecord {
                id: entry_id.clone(),
                skill_id: Some(skill_id),
                plugin_id: plugin_id.clone(),
                source: if plugin_id.is_some() {
                    "plugin".to_owned()
                } else {
                    "standalone".to_owned()
                },
                runtime_id,
                view_path: view_str,
                link_target: path,
                verified_target: None,
                link_identity: None,
                pending_identity: None,
                temp_path: Some(
                    views::temp_path_for(&view, &entry_id)
                        .to_string_lossy()
                        .to_string(),
                ),
                link_managed: true,
                sync_status: "pending".to_owned(),
                sync_error: None,
                created_at: now,
                updated_at: now,
            };
            self.upsert_view_entry(entry).await?;
        }
        self.sync_all_entries().await
    }

    async fn sync_all_entries(&self) -> Result<(), IpcError> {
        let bots = self
            .reads
            .bots(true)
            .await
            .map_err(|error| IpcError::internal(error.to_string()))?;
        let runtime_by_bot: BTreeMap<String, String> = bots
            .into_iter()
            .filter(|bot| bot.execution_target == BotExecutionTarget::Local)
            .map(|bot| (bot.id.as_str().to_owned(), bot.runtime_id))
            .collect();
        let entries = self
            .reads
            .extension_view_entries()
            .await
            .map_err(|error| IpcError::internal(error.to_string()))?;
        for entry in entries {
            let runtime_id = entry.runtime_id.clone();
            let plugin_id = entry.plugin_id.clone();
            let skill_id = entry.skill_id.clone();
            let updated = self.reconcile_entry(entry).await?;
            // 更新绑定汇总状态（同一运行时的多个 Bot 共享视图，状态同步到各自绑定）。
            let now = now_ms();
            if let Some(plugin_id) = plugin_id {
                let bound_bots: Vec<String> = self
                    .reads
                    .extension_plugin_bindings()
                    .await
                    .map_err(|error| IpcError::internal(error.to_string()))?
                    .into_iter()
                    .filter(|binding| {
                        binding.plugin_id == plugin_id
                            && binding.enabled
                            && runtime_by_bot
                                .get(binding.bot_id.as_str())
                                .is_some_and(|runtime| runtime == &runtime_id)
                    })
                    .map(|binding| binding.bot_id)
                    .collect();
                if !bound_bots.is_empty() {
                    let status = self
                        .binding_status(ExtensionAssetKind::Plugin, &plugin_id, &runtime_id)
                        .await?;
                    for bot_id in bound_bots {
                        let _ = self
                            .set_binding_sync(
                                ExtensionAssetKind::Plugin,
                                &plugin_id,
                                &bot_id,
                                &status.0,
                                status.1.clone(),
                                now,
                            )
                            .await;
                    }
                }
            }
            if let Some(skill_id) = skill_id {
                let bound_bots: Vec<String> = self
                    .reads
                    .extension_skill_bindings()
                    .await
                    .map_err(|error| IpcError::internal(error.to_string()))?
                    .into_iter()
                    .filter(|binding| {
                        binding.skill_id == skill_id
                            && binding.enabled
                            && runtime_by_bot
                                .get(binding.bot_id.as_str())
                                .is_some_and(|runtime| runtime == &runtime_id)
                    })
                    .map(|binding| binding.bot_id)
                    .collect();
                if !bound_bots.is_empty() {
                    let status = self
                        .binding_status(ExtensionAssetKind::Skill, &skill_id, &runtime_id)
                        .await?;
                    for bot_id in bound_bots {
                        let _ = self
                            .set_binding_sync(
                                ExtensionAssetKind::Skill,
                                &skill_id,
                                &bot_id,
                                &status.0,
                                status.1.clone(),
                                now,
                            )
                            .await;
                    }
                }
            }
            let _ = updated;
        }
        Ok(())
    }

    async fn reconcile_entry(
        &self,
        entry: SkillViewEntryRecord,
    ) -> Result<SkillViewEntryRecord, IpcError> {
        match entry.sync_status.as_str() {
            "pending" => self.sync_pending_entry(entry).await,
            "pending_remove" => self.cleanup_entry(entry).await,
            _ => Ok(entry),
        }
    }

    async fn sync_pending_entry(
        &self,
        mut entry: SkillViewEntryRecord,
    ) -> Result<SkillViewEntryRecord, IpcError> {
        let final_path = PathBuf::from(&entry.view_path);
        let now = now_ms();
        if !Path::new(&entry.link_target).exists() {
            entry.sync_status = "error".to_owned();
            entry.sync_error = Some("link_target_missing".to_owned());
            entry.updated_at = now;
            self.upsert_view_entry(entry.clone()).await?;
            return Ok(entry);
        }
        let state = views::classify_final_entry(&entry).map_err(IpcError::internal)?;
        match state {
            views::FinalEntryState::Missing => {
                let temp_path = entry
                    .temp_path
                    .clone()
                    .map(PathBuf::from)
                    .unwrap_or_else(|| views::temp_path_for(&final_path, &entry.id));
                let temp_str = temp_path.to_string_lossy().to_string();
                let pending_identity = match &entry.pending_identity {
                    Some(identity) => {
                        let observed = views::file_identity(&temp_path).map_err(IpcError::internal)?;
                        if observed.as_deref() != Some(identity.as_str()) {
                            views::create_dir_link(Path::new(&entry.link_target), &temp_path)
                                .map_err(IpcError::invalid_value)?;
                            let new_identity = views::file_identity(&temp_path)
                                .map_err(IpcError::internal)?
                                .ok_or_else(|| IpcError::internal("无法捕获临时链接身份"))?;
                            entry.pending_identity = Some(new_identity.clone());
                            entry.temp_path = Some(temp_str.clone());
                            entry.updated_at = now;
                            self.upsert_view_entry(entry.clone()).await?;
                            new_identity
                        } else {
                            identity.clone()
                        }
                    }
                    None => {
                        views::create_dir_link(Path::new(&entry.link_target), &temp_path)
                            .map_err(IpcError::invalid_value)?;
                        let identity = views::file_identity(&temp_path)
                            .map_err(IpcError::internal)?
                            .ok_or_else(|| IpcError::internal("无法捕获临时链接身份"))?;
                        entry.pending_identity = Some(identity.clone());
                        entry.temp_path = Some(temp_str.clone());
                        entry.updated_at = now;
                        self.upsert_view_entry(entry.clone()).await?;
                        identity
                    }
                };
                if let Err(error) = views::rename_link(&temp_path, &final_path) {
                    entry.sync_status = "error".to_owned();
                    entry.sync_error = Some(format!("publish_failed:{error}"));
                    entry.updated_at = now;
                    self.upsert_view_entry(entry.clone()).await?;
                    return Ok(entry);
                }
                let final_identity = views::file_identity(&final_path)
                    .map_err(IpcError::internal)?
                    .ok_or_else(|| IpcError::internal("发布后无法读取最终链接身份"))?;
                if final_identity != pending_identity {
                    entry.sync_error = Some("link_identity_mismatch".to_owned());
                    entry.sync_status = "conflict".to_owned();
                    entry.link_managed = false;
                    entry.updated_at = now;
                    self.upsert_view_entry(entry.clone()).await?;
                    return Ok(entry);
                }
                entry.temp_path = None;
                if entry.link_identity.is_some()
                    && entry.link_identity.as_deref() != Some(final_identity.as_str())
                {
                    // A→B 切换中：保持 pending，继续清理旧临时链接。
                    entry.sync_status = "pending".to_owned();
                    entry.updated_at = now;
                    self.upsert_view_entry(entry.clone()).await?;
                    return self.finish_switch(entry).await;
                }
                entry.link_identity = Some(final_identity);
                entry.pending_identity = None;
                entry.verified_target = Some(entry.link_target.clone());
                entry.sync_status = "synced".to_owned();
                entry.sync_error = None;
                entry.link_managed = true;
                entry.updated_at = now;
                self.upsert_view_entry(entry.clone()).await?;
                Ok(entry)
            }
            views::FinalEntryState::OwnedPendingPublish(identity) => {
                if entry.link_identity.is_some() && entry.link_identity.as_deref() != Some(identity.as_str()) {
                    entry.sync_status = "pending".to_owned();
                    entry.temp_path = None;
                    entry.updated_at = now;
                    self.upsert_view_entry(entry.clone()).await?;
                    return self.finish_switch(entry).await;
                }
                entry.link_identity = Some(identity);
                entry.pending_identity = None;
                entry.temp_path = None;
                entry.verified_target = Some(entry.link_target.clone());
                entry.sync_status = "synced".to_owned();
                entry.sync_error = None;
                entry.link_managed = true;
                entry.updated_at = now;
                self.upsert_view_entry(entry.clone()).await?;
                Ok(entry)
            }
            views::FinalEntryState::OwnedVerified(identity) => {
                if entry.verified_target.as_deref() == Some(entry.link_target.as_str())
                    && entry.pending_identity.is_none()
                {
                    entry.verified_target = Some(entry.link_target.clone());
                    entry.link_identity = Some(identity);
                    entry.sync_status = "synced".to_owned();
                    entry.sync_error = None;
                    entry.updated_at = now;
                    self.upsert_view_entry(entry.clone()).await?;
                    return Ok(entry);
                }
                // A→B 切换：确保临时 B 链接并持久化身份后移动旧链接。
                let temp_path = entry
                    .temp_path
                    .clone()
                    .map(PathBuf::from)
                    .unwrap_or_else(|| views::temp_path_for(&final_path, &entry.id));
                let temp_str = temp_path.to_string_lossy().to_string();
                let pending_identity = match &entry.pending_identity {
                    Some(identity) => {
                        let observed = views::file_identity(&temp_path).map_err(IpcError::internal)?;
                        if observed.as_deref() != Some(identity.as_str()) {
                            if observed.is_some() {
                                let _ = views::remove_link(&temp_path);
                            }
                            views::create_dir_link(Path::new(&entry.link_target), &temp_path)
                                .map_err(IpcError::invalid_value)?;
                            let new_identity = views::file_identity(&temp_path)
                                .map_err(IpcError::internal)?
                                .ok_or_else(|| IpcError::internal("无法捕获临时链接身份"))?;
                            entry.pending_identity = Some(new_identity.clone());
                            entry.temp_path = Some(temp_str.clone());
                            entry.updated_at = now;
                            self.upsert_view_entry(entry.clone()).await?;
                            new_identity
                        } else {
                            identity.clone()
                        }
                    }
                    None => {
                        if temp_path.exists() {
                            let _ = views::remove_link(&temp_path);
                        }
                        views::create_dir_link(Path::new(&entry.link_target), &temp_path)
                            .map_err(IpcError::invalid_value)?;
                        let identity = views::file_identity(&temp_path)
                            .map_err(IpcError::internal)?
                            .ok_or_else(|| IpcError::internal("无法捕获临时链接身份"))?;
                        entry.pending_identity = Some(identity.clone());
                        entry.temp_path = Some(temp_str.clone());
                        entry.updated_at = now;
                        self.upsert_view_entry(entry.clone()).await?;
                        identity
                    }
                };
                let old_temp = views::old_temp_path_for(&final_path, &entry.id);
                if old_temp.exists() {
                    // 上一次切换可能中断：若旧临时链接身份属于旧 A，先清理；否则保留并继续。
                    let old_identity = views::file_identity(&old_temp).map_err(IpcError::internal)?;
                    if old_identity.as_deref() == Some(identity.as_str()) {
                        let _ = views::remove_link(&old_temp);
                    } else if old_identity.is_some() {
                        // 用户内容占用旧临时路径：保留并记录冲突后再继续。
                        entry.sync_error = Some(format!("old_temp_conflict:{}", old_temp.display()));
                    }
                }
                if let Err(error) = views::rename_link(&final_path, &old_temp) {
                    entry.sync_status = "error".to_owned();
                    entry.sync_error = Some(format!("move_old_failed:{error}"));
                    entry.updated_at = now;
                    self.upsert_view_entry(entry.clone()).await?;
                    return Ok(entry);
                }
                if let Err(error) = views::rename_link(&temp_path, &final_path) {
                    let _ = views::rename_link(&old_temp, &final_path);
                    entry.sync_status = "error".to_owned();
                    entry.sync_error = Some(format!("publish_new_failed:{error}"));
                    entry.updated_at = now;
                    self.upsert_view_entry(entry.clone()).await?;
                    return Ok(entry);
                }
                let observed = views::file_identity(&final_path)
                    .map_err(IpcError::internal)?
                    .ok_or_else(|| IpcError::internal("切换后无法读取最终链接"))?;
                if observed != pending_identity {
                    entry.sync_status = "conflict".to_owned();
                    entry.link_managed = false;
                    entry.sync_error = Some("link_identity_mismatch".to_owned());
                    entry.updated_at = now;
                    self.upsert_view_entry(entry.clone()).await?;
                    return Ok(entry);
                }
                entry.sync_status = "pending".to_owned();
                entry.temp_path = None;
                entry.updated_at = now;
                self.upsert_view_entry(entry.clone()).await?;
                self.finish_switch(entry).await
            }
            views::FinalEntryState::Conflict(_) => {
                entry.link_managed = false;
                entry.sync_status = "conflict".to_owned();
                entry.sync_error = Some(format!("link_conflict:{}", final_path.display()));
                entry.updated_at = now;
                self.upsert_view_entry(entry.clone()).await?;
                self.audit(
                    "extensions.link_conflict",
                    &format!("skill_view:{}", entry.id),
                    "conflict",
                    json!({
                        "kind": "link_conflict",
                        "asset_id": entry.skill_id,
                        "plugin_id": entry.plugin_id,
                        "runtime_id": entry.runtime_id,
                        "reasons": ["path_conflict"],
                        "path": entry.view_path,
                    }),
                    None,
                    Some(&entry.runtime_id),
                )
                .await?;
                Ok(entry)
            }
        }
    }

    async fn finish_switch(
        &self,
        mut entry: SkillViewEntryRecord,
    ) -> Result<SkillViewEntryRecord, IpcError> {
        let final_path = PathBuf::from(&entry.view_path);
        let now = now_ms();
        let final_identity = views::file_identity(&final_path).map_err(IpcError::internal)?;
        let Some(final_identity) = final_identity else {
            entry.sync_status = "pending".to_owned();
            entry.sync_error = Some("final_missing".to_owned());
            entry.updated_at = now;
            self.upsert_view_entry(entry.clone()).await?;
            return Ok(entry);
        };
        let Some(pending_identity) = entry.pending_identity.clone() else {
            entry.sync_status = "conflict".to_owned();
            entry.sync_error = Some("missing_pending_identity".to_owned());
            entry.updated_at = now;
            self.upsert_view_entry(entry.clone()).await?;
            return Ok(entry);
        };
        if final_identity != pending_identity {
            entry.sync_status = "pending".to_owned();
            entry.sync_error = Some("final_not_candidate".to_owned());
            entry.updated_at = now;
            self.upsert_view_entry(entry.clone()).await?;
            return Ok(entry);
        }
        let old_temp = views::old_temp_path_for(&final_path, &entry.id);
        let old_identity = match views::file_identity(&old_temp) {
            Ok(value) => value,
            Err(error) => {
                entry.sync_status = "pending".to_owned();
                entry.sync_error = Some(format!("old_temp_read_error:{error}"));
                entry.updated_at = now;
                self.upsert_view_entry(entry.clone()).await?;
                return Ok(entry);
            }
        };
        let mut replacement_conflict = entry.sync_error.clone().filter(|error| error.starts_with("old_temp_conflict"));
        if let Some(identity) = old_identity {
            if Some(identity.as_str()) == entry.link_identity.as_deref() {
                if let Err(error) = views::remove_link(&old_temp) {
                    entry.sync_status = "pending".to_owned();
                    entry.sync_error = Some(format!("old_temp_cleanup_failed:{error}"));
                    entry.updated_at = now;
                    self.upsert_view_entry(entry.clone()).await?;
                    return Ok(entry);
                }
            } else {
                // 旧临时路径被用户替换：保留用户内容并记录冲突，但最终 B 已确认归属。
                replacement_conflict = Some(format!("old_temp_conflict:{}", old_temp.display()));
                self.audit(
                    "extensions.link_conflict",
                    &format!("skill_view:{}", entry.id),
                    "conflict",
                    json!({
                        "kind": "link_conflict",
                        "asset_id": entry.skill_id,
                        "plugin_id": entry.plugin_id,
                        "runtime_id": entry.runtime_id,
                        "reasons": ["old_temp_replaced"],
                        "path": old_temp.to_string_lossy(),
                    }),
                    None,
                    Some(&entry.runtime_id),
                )
                .await?;
            }
        }
        entry.link_identity = Some(pending_identity);
        entry.pending_identity = None;
        entry.temp_path = None;
        entry.verified_target = Some(entry.link_target.clone());
        entry.sync_status = "synced".to_owned();
        entry.sync_error = replacement_conflict;
        entry.updated_at = now;
        self.upsert_view_entry(entry.clone()).await?;
        Ok(entry)
    }

    async fn cleanup_entry(
        &self,
        mut entry: SkillViewEntryRecord,
    ) -> Result<SkillViewEntryRecord, IpcError> {
        let final_path = PathBuf::from(&entry.view_path);
        let now = now_ms();
        let observed = match views::file_identity(&final_path) {
            Ok(value) => value,
            Err(error) => {
                entry.sync_status = "pending_remove".to_owned();
                entry.sync_error = Some(format!("identity_read_error:{error}"));
                entry.updated_at = now;
                self.upsert_view_entry(entry.clone()).await?;
                return Ok(entry);
            }
        };
        let owned = match &observed {
            None => true,
            Some(identity) => {
                entry.link_managed
                    && (entry.link_identity.as_deref() == Some(identity.as_str())
                        || entry.pending_identity.as_deref() == Some(identity.as_str()))
            }
        };
        if !owned {
            // 用户内容/同目标用户链接：保留，仅清理身份匹配的保留临时链接。
            cleanup_reserved_links(&entry);
            entry.link_managed = false;
            entry.sync_status = "conflict".to_owned();
            entry.sync_error = Some(format!("link_conflict:{}", final_path.display()));
            entry.updated_at = now;
            self.upsert_view_entry(entry.clone()).await?;
            self.audit(
                "extensions.link_conflict",
                &format!("skill_view:{}", entry.id),
                "conflict",
                json!({
                    "kind": "link_conflict",
                    "asset_id": entry.skill_id,
                    "plugin_id": entry.plugin_id,
                    "runtime_id": entry.runtime_id,
                    "reasons": ["path_conflict"],
                    "path": entry.view_path,
                }),
                None,
                Some(&entry.runtime_id),
            )
            .await?;
            return Ok(entry);
        }
        if observed.is_some() {
            if let Err(error) = views::remove_link(&final_path) {
                entry.sync_status = "pending_remove".to_owned();
                entry.sync_error = Some(format!("remove_failed:{error}"));
                entry.updated_at = now;
                self.upsert_view_entry(entry.clone()).await?;
                return Ok(entry);
            }
        }
        cleanup_reserved_links(&entry);
        self.write
            .execute(StoreCommand::Extensions {
                command: ExtensionsCommand::DeleteViewEntry {
                    id: entry.id.clone(),
                },
            })
            .await
            .map_err(|error| IpcError::internal(format!("删除视图条目失败：{error}")))?;
        entry.sync_status = "synced".to_owned();
        Ok(entry)
    }

    async fn asset_identity(
        &self,
        kind: ExtensionAssetKind,
        id: &str,
    ) -> Result<(bool, Option<String>, String, i64), IpcError> {
        match kind {
            ExtensionAssetKind::Plugin => {
                let asset = self
                    .reads
                    .extension_plugin(id)
                    .await
                    .map_err(|error| IpcError::internal(error.to_string()))?;
                Ok(match asset {
                    Some(item) => (
                        true,
                        Some(item.source.clone()),
                        item.hash,
                        item.trust_epoch,
                    ),
                    None => (false, None, String::new(), 0),
                })
            }
            ExtensionAssetKind::Skill => {
                let asset = self
                    .reads
                    .extension_skill(id)
                    .await
                    .map_err(|error| IpcError::internal(error.to_string()))?;
                Ok(match asset {
                    Some(item) => (
                        true,
                        Some(item.source.clone()),
                        item.hash,
                        item.trust_epoch,
                    ),
                    None => (false, None, String::new(), 0),
                })
            }
            ExtensionAssetKind::Mcp => {
                let asset = self
                    .reads
                    .extension_mcp_server(id)
                    .await
                    .map_err(|error| IpcError::internal(error.to_string()))?;
                Ok(match asset {
                    Some(item) => (
                        true,
                        Some(item.source.clone()),
                        item.hash,
                        item.trust_epoch,
                    ),
                    None => (false, None, String::new(), 0),
                })
            }
        }
    }

    async fn audit(
        &self,
        action: &str,
        resource: &str,
        result: &str,
        detail: Value,
        session_id: Option<&str>,
        runtime_id: Option<&str>,
    ) -> Result<(), IpcError> {
        write_audit(
            &self.write,
            action,
            resource,
            result,
            detail,
            session_id,
            runtime_id,
        )
        .await
    }

    // ------------------------------------------------------------------
    // Startup recovery
    // ------------------------------------------------------------------

    pub async fn recover_on_startup(&self) -> Result<(), IpcError> {
        let _guard = self.mutation_lock.lock().await;
        let journals = self
            .reads
            .extension_journals()
            .await
            .map_err(|error| IpcError::internal(error.to_string()))?;
        for journal in journals {
            self.recover_journal(&journal).await?;
        }
        self.sync_all_entries().await?;
        Ok(())
    }

    async fn recover_journal(&self, journal: &PluginUpdateJournalRecord) -> Result<(), IpcError> {
        let now = now_ms();
        let staging = PathBuf::from(&journal.new_path);
        match journal.stage.as_str() {
            "staged" => {
                let outcome = self
                    .write
                    .execute(StoreCommand::Extensions {
                        command: ExtensionsCommand::TransitionPluginJournal {
                            plugin_id: journal.plugin_id.clone(),
                            candidate_id: journal.candidate_id.clone(),
                            expected_stage: "staged".to_owned(),
                            new_stage: "discarding".to_owned(),
                            now,
                        },
                    })
                    .await
                    .map_err(|error| IpcError::internal(error.to_string()))?;
                let _ = outcome;
                cleanup_dir(&staging);
                let _ = fs::remove_file(sidecar_meta_path(&staging));
                let _ = self
                    .delete_journal(&journal.plugin_id, &journal.candidate_id, "discarding")
                    .await;
            }
            "discarding" => {
                cleanup_dir(&staging);
                let _ = fs::remove_file(sidecar_meta_path(&staging));
                let _ = self
                    .delete_journal(&journal.plugin_id, &journal.candidate_id, "discarding")
                    .await;
            }
            "switching" => {
                let plugin = self
                    .reads
                    .extension_plugin(&journal.plugin_id)
                    .await
                    .map_err(|error| IpcError::internal(error.to_string()))?;
                let Some(plugin) = plugin else {
                    return Ok(());
                };
                let active = PathBuf::from(&plugin.install_path);
                let old_path = journal
                    .old_path
                    .as_ref()
                    .map(PathBuf::from)
                    .unwrap_or_else(|| root_old_path(&self.plugin_root(&journal.plugin_id), &journal.candidate_id));
                if plugin.hash == journal.new_hash {
                    // 前滚：确保 active 为新包并清理旧路径。
                    if active != staging && staging.exists() && !active.exists() {
                        let _ = fs::rename(&staging, &active);
                    }
                    cleanup_dir(&old_path);
                    let _ = self
                        .delete_journal(&journal.plugin_id, &journal.candidate_id, "switching")
                        .await;
                } else {
                    // 回滚：恢复旧目录。
                    if old_path.exists() {
                        if active.exists() {
                            let _ = fs::remove_dir_all(&active);
                        }
                        let _ = fs::rename(&old_path, &active);
                    }
                    cleanup_dir(&staging);
                    let _ = self
                        .delete_journal(&journal.plugin_id, &journal.candidate_id, "switching")
                        .await;
                }
            }
            "committed" => {
                let old_path = journal
                    .old_path
                    .as_ref()
                    .map(PathBuf::from)
                    .unwrap_or_else(|| root_old_path(&self.plugin_root(&journal.plugin_id), &journal.candidate_id));
                cleanup_dir(&old_path);
                cleanup_dir(&staging);
                let _ = self
                    .delete_journal(&journal.plugin_id, &journal.candidate_id, "committed")
                    .await;
            }
            _ => {}
        }
        Ok(())
    }

    /// 为指定会话构建 MCP 快照（供 SessionBackend/Executor 使用）。
    pub async fn session_mcp_plan(
        &self,
        session_id: &str,
        runtime_id: &str,
    ) -> Result<SessionMcpPlan, IpcError> {
        let bot_id = session_bot_id(&self.reads, session_id).await?;
        build_session_plan(
            &self.reads,
            session_id,
            runtime_id,
            bot_id.as_deref(),
            false,
        )
        .await
    }

    /// 为指定 Bot 构建会话 MCP 快照（会话创建时 Bot 已解析，无需先落库会话行）。
    pub async fn session_mcp_plan_for_bot(
        &self,
        session_id: &str,
        runtime_id: &str,
        bot_id: Option<&str>,
    ) -> Result<SessionMcpPlan, IpcError> {
        build_session_plan(&self.reads, session_id, runtime_id, bot_id, false).await
    }
}

pub(crate) async fn session_bot_id(
    reads: &ReadPool,
    session_id: &str,
) -> Result<Option<String>, IpcError> {
    if session_id.is_empty() {
        return Ok(None);
    }
    let Ok(id) = SessionId::new(session_id.to_owned()) else {
        return Ok(None);
    };
    let session = reads
        .session(&id)
        .await
        .map_err(|error| IpcError::internal(error.to_string()))?;
    Ok(session
        .and_then(|session| session.bot_id)
        .map(|bot_id| bot_id.as_str().to_owned()))
}

/// 按当前有效 Bot 绑定生成会话 MCP 快照计划（legacy_baseline 用于上线前旧会话首次恢复）。
pub async fn build_session_plan(
    reads: &ReadPool,
    session_id: &str,
    runtime_id: &str,
    bot_id: Option<&str>,
    legacy_baseline: bool,
) -> Result<SessionMcpPlan, IpcError> {
    let plugins = reads
        .extension_plugins()
        .await
        .map_err(|error| IpcError::internal(error.to_string()))?;
    let servers = reads
        .extension_mcp_servers()
        .await
        .map_err(|error| IpcError::internal(error.to_string()))?;
    let plugin_bindings = reads
        .extension_plugin_bindings()
        .await
        .map_err(|error| IpcError::internal(error.to_string()))?;
    let mcp_bindings = reads
        .extension_mcp_bindings()
        .await
        .map_err(|error| IpcError::internal(error.to_string()))?;
    let mut selected = Vec::new();
    if let Some(bot_id) = bot_id {
        let runtime_supported_mcp = check_runtime_support(runtime_id, ExtensionAssetKind::Mcp, None).is_ok();
        let runtime_supported_plugin =
            check_runtime_support(runtime_id, ExtensionAssetKind::Plugin, None).is_ok();
        for server in &servers {
            if server.source == "standalone" {
                if !runtime_supported_mcp {
                    continue;
                }
                let enabled = mcp_bindings.iter().any(|binding| {
                    binding.server_id == server.id
                        && binding.bot_id == bot_id
                        && binding.enabled
                });
                if !enabled || !server.trust_state().is_trusted() {
                    continue;
                }
                selected.push(snapshot_server_json(server, None)?);
            } else if let Some(plugin_id) = &server.plugin_id {
                if !runtime_supported_plugin || !runtime_supported_mcp {
                    continue;
                }
                let plugin = plugins.iter().find(|plugin| &plugin.id == plugin_id);
                let Some(plugin) = plugin else { continue };
                let enabled = plugin_bindings.iter().any(|binding| {
                    binding.plugin_id == *plugin_id
                        && binding.bot_id == bot_id
                        && binding.enabled
                });
                if !enabled || !plugin.trust_state().is_trusted() {
                    continue;
                }
                selected.push(snapshot_server_json(server, Some(plugin))?);
            }
        }
    }
    selected.sort_by(|left, right| {
        left.get("server_id")
            .and_then(Value::as_str)
            .cmp(&right.get("server_id").and_then(Value::as_str))
    });
    let servers_json = json!({
        "legacy_baseline": legacy_baseline,
        "servers": selected,
    });
    let hash = sha256_hex(canonical_json(&servers_json).as_bytes());
    let mut enabled_plugin_ids: Vec<(String, String)> = Vec::new();
    if let Some(bot_id) = bot_id {
        if check_runtime_support(runtime_id, ExtensionAssetKind::Plugin, None).is_ok() {
            for binding in plugin_bindings
                .iter()
                .filter(|binding| binding.bot_id == bot_id && binding.enabled)
            {
                if let Some(plugin) = plugins
                    .iter()
                    .find(|plugin| plugin.id == binding.plugin_id && plugin.trust_state().is_trusted())
                {
                    enabled_plugin_ids.push((plugin.id.clone(), plugin.hash.clone()));
                }
            }
        }
    }
    Ok(SessionMcpPlan {
        session_id: session_id.to_owned(),
        runtime_id: runtime_id.to_owned(),
        servers_json: servers_json.to_string(),
        snapshot_hash: hash,
        enabled_plugins: enabled_plugin_ids,
        enabled_standalone_servers: selected
            .iter()
            .filter_map(|item| item.get("server_id").and_then(Value::as_str).map(str::to_owned))
            .collect(),
    })
}

/// Bot 绑定且已通过信任/完整性校验的 Skill 列表（按实际执行的 Agent 过滤支持矩阵）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BotSkillAsset {
    pub skill_id: String,
    pub plugin_id: Option<String>,
    pub name: String,
    pub path: String,
}

pub(crate) async fn enabled_bot_skills(
    reads: &ReadPool,
    bot_id: &str,
    runtime_id: &str,
) -> Result<Vec<BotSkillAsset>, String> {
    let skills = reads
        .extension_skills()
        .await
        .map_err(|error| format!("读取 Skill 记录失败：{error}"))?;
    let plugins = reads
        .extension_plugins()
        .await
        .map_err(|error| format!("读取插件记录失败：{error}"))?;
    let skill_bindings = reads
        .extension_skill_bindings()
        .await
        .map_err(|error| format!("读取 Skill 绑定失败：{error}"))?;
    let plugin_bindings = reads
        .extension_plugin_bindings()
        .await
        .map_err(|error| format!("读取插件绑定失败：{error}"))?;
    let plugin_map: BTreeMap<&str, &PluginRecord> = plugins
        .iter()
        .map(|plugin| (plugin.id.as_str(), plugin))
        .collect();
    let skill_supported = check_runtime_support(runtime_id, ExtensionAssetKind::Skill, None).is_ok();
    let plugin_supported =
        check_runtime_support(runtime_id, ExtensionAssetKind::Plugin, None).is_ok();
    if !skill_supported {
        return Ok(Vec::new());
    }
    let mut selected = Vec::new();
    for skill in &skills {
        if skill.status != "active" {
            continue;
        }
        if skill.source == "standalone" {
            let enabled = skill_bindings.iter().any(|binding| {
                binding.skill_id == skill.id && binding.bot_id == bot_id && binding.enabled
            });
            if !enabled {
                continue;
            }
            if skill.trust_state() != AssetTrustState::Trusted
                || skill.trust_hash.as_deref() != Some(skill.hash.as_str())
            {
                return Err(format!(
                    "Skill {} 未通过信任校验，不能投递（请重新信任）",
                    skill.name
                ));
            }
        } else if let Some(plugin_id) = skill.plugin_id.as_deref() {
            if !plugin_supported {
                continue;
            }
            let enabled = plugin_bindings.iter().any(|binding| {
                binding.plugin_id == plugin_id
                    && binding.bot_id == bot_id
                    && binding.enabled
            });
            if !enabled {
                continue;
            }
            let Some(plugin) = plugin_map.get(plugin_id).copied() else {
                continue;
            };
            if plugin.trust_state() != AssetTrustState::Trusted
                || plugin.trust_hash.as_deref() != Some(plugin.hash.as_str())
            {
                return Err(format!(
                    "父插件 {} 未通过信任校验，不能投递其 Skill",
                    plugin.name
                ));
            }
        } else {
            continue;
        }
        let source = Path::new(&skill.path);
        if !source.join("SKILL.md").is_file() {
            return Err(format!("Skill {} 缺少 SKILL.md", skill.name));
        }
        let actual_hash = packages::canonical_tree_hash(source)?;
        if actual_hash != skill.hash {
            return Err(format!(
                "Skill {} 本地内容 hash 与信任记录不一致（可能被篡改）",
                skill.name
            ));
        }
        selected.push(BotSkillAsset {
            skill_id: skill.id.clone(),
            plugin_id: skill.plugin_id.clone(),
            name: skill.name.clone(),
            path: skill.path.clone(),
        });
    }
    selected.sort_by(|left, right| left.name.cmp(&right.name));
    for pair in selected.windows(2) {
        if pair[0].name == pair[1].name {
            return Err(format!("投递结果中存在同名 Skill：{}", pair[0].name));
        }
    }
    Ok(selected)
}

#[derive(Debug, Clone)]
pub struct SessionMcpPlan {
    pub session_id: String,
    pub runtime_id: String,
    pub servers_json: String,
    pub snapshot_hash: String,
    pub enabled_plugins: Vec<(String, String)>,
    pub enabled_standalone_servers: Vec<String>,
}

fn snapshot_server_json(server: &McpServerRecord, plugin: Option<&PluginRecord>) -> Result<Value, IpcError> {
    let config: Value = serde_json::from_str(&server.config_json)
        .map_err(|error| IpcError::internal(error.to_string()))?;
    let refs: Value = serde_json::from_str(&server.secret_refs_json)
        .map_err(|error| IpcError::internal(error.to_string()))?;
    let (source, plugin_id, asset_hash, trust_epoch) = match plugin {
        Some(plugin) => (
            "plugin",
            Some(plugin.id.clone()),
            plugin.hash.clone(),
            plugin.trust_epoch,
        ),
        None => (
            "standalone",
            None,
            server.hash.clone(),
            server.trust_epoch,
        ),
    };
    Ok(json!({
        "server_id": server.id,
        "name": server.name,
        "source": source,
        "plugin_id": plugin_id,
        "asset_hash": asset_hash,
        "server_hash": server.hash,
        "trust_epoch": trust_epoch,
        "transport": server.transport,
        "config_json": config,
        "secret_refs_json": refs,
    }))
}

pub(crate) fn canonical_json(value: &Value) -> String {
    match value {
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let body = keys
                .into_iter()
                .map(|key| format!("{}:{}", serde_json::to_string(key).unwrap_or_default(), canonical_json(&map[key])))
                .collect::<Vec<_>>()
                .join(",");
            format!("{{{body}}}")
        }
        Value::Array(items) => format!(
            "[{}]",
            items.iter().map(canonical_json).collect::<Vec<_>>().join(",")
        ),
        other => serde_json::to_string(other).unwrap_or_default(),
    }
}

async fn snapshot_json(
    reads: &ReadPool,
    _write: &WriteQueue,
    data_dir: &Path,
    view_override: Option<&Path>,
    bot_filter: Option<&str>,
    runtime_filter: Option<&str>,
) -> Result<Value, IpcError> {
    let plugins = reads
        .extension_plugins()
        .await
        .map_err(|error| IpcError::internal(error.to_string()))?;
    let bots = reads
        .bots(true)
        .await
        .map_err(|error| IpcError::internal(error.to_string()))?;
    let bot_map: BTreeMap<&str, &Bot> = bots
        .iter()
        .map(|bot| (bot.id.as_str(), bot))
        .collect();
    let filter_bot = bot_filter.and_then(|id| bot_map.get(id).copied());
    if bot_filter.is_some() && filter_bot.is_none() {
        return Err(IpcError::invalid_value(format!(
            "bot_id 不存在：{}",
            bot_filter.unwrap_or_default()
        )));
    }
    let effective_runtime_filter = match (runtime_filter, filter_bot) {
        (Some(runtime), Some(bot)) if bot.runtime_id != runtime => {
            // 同时按 Bot 与 Agent 过滤且不匹配：返回空集合（保持严格交集）。
            return Ok(json!({
                "assets": [],
                "bindings": [],
                "view_entries": [],
                "candidates": [],
                "catalog": {"source_url": null, "updated_at": null, "entries": 0, "cached": false},
                "notices": [],
                "bots": bots.iter().filter(|bot| bot.archived_at.is_none()).map(bot_snapshot_json).collect::<Vec<_>>(),
                "bot_id": bot_filter,
                "runtime_id": runtime_filter,
                "generated_at": now_ms(),
            }));
        }
        (Some(runtime), _) => Some(runtime),
        (None, Some(bot)) => Some(bot.runtime_id.as_str()),
        (None, None) => None,
    };
    let skills = reads
        .extension_skills()
        .await
        .map_err(|error| IpcError::internal(error.to_string()))?;
    let servers = reads
        .extension_mcp_servers()
        .await
        .map_err(|error| IpcError::internal(error.to_string()))?;
    let plugin_bindings = reads
        .extension_plugin_bindings()
        .await
        .map_err(|error| IpcError::internal(error.to_string()))?;
    let skill_bindings = reads
        .extension_skill_bindings()
        .await
        .map_err(|error| IpcError::internal(error.to_string()))?;
    let mcp_bindings = reads
        .extension_mcp_bindings()
        .await
        .map_err(|error| IpcError::internal(error.to_string()))?;
    let view_entries = reads
        .extension_view_entries()
        .await
        .map_err(|error| IpcError::internal(error.to_string()))?;
    let journals = reads
        .extension_journals()
        .await
        .map_err(|error| IpcError::internal(error.to_string()))?;
    let notices = reads
        .extension_notices(EXTENSION_NOTICE_LIMIT)
        .await
        .map_err(|error| IpcError::internal(error.to_string()))?;

    let plugin_map: BTreeMap<String, &PluginRecord> =
        plugins.iter().map(|plugin| (plugin.id.clone(), plugin)).collect();
    let mut assets = Vec::new();
    for plugin in &plugins {
        assets.push(plugin_asset_json(plugin, &skills, &servers, runtime_filter));
    }
    for skill in &skills {
        let parent = skill
            .plugin_id
            .as_ref()
            .and_then(|id| plugin_map.get(id).copied());
        assets.push(skill_asset_json(skill, parent, &skills, runtime_filter));
    }
    for server in &servers {
        let parent = server
            .plugin_id
            .as_ref()
            .and_then(|id| plugin_map.get(id).copied());
        assets.push(mcp_asset_json(server, parent, runtime_filter));
    }
    let bindings = {
        let mut list = Vec::new();
        let binding_matches = |bot_id: &str| {
            if bot_filter.is_some_and(|filter| filter != bot_id) {
                return false;
            }
            let Some(bot) = bot_map.get(bot_id).copied() else {
                return false;
            };
            runtime_filter.is_none_or(|filter| bot.runtime_id == filter)
        };
        for binding in &plugin_bindings {
            if !binding_matches(&binding.bot_id) {
                continue;
            }
            let runtime_id = bot_map
                .get(binding.bot_id.as_str())
                .map(|bot| bot.runtime_id.as_str())
                .unwrap_or_default();
            list.push(json!({
                "kind": "plugin",
                "asset_id": binding.plugin_id,
                "bot_id": binding.bot_id,
                "runtime_id": runtime_id,
                "enabled": binding.enabled,
                "sync_status": binding.sync_status,
                "sync_error": binding.sync_error,
            }));
        }
        for binding in &skill_bindings {
            if !binding_matches(&binding.bot_id) {
                continue;
            }
            let runtime_id = bot_map
                .get(binding.bot_id.as_str())
                .map(|bot| bot.runtime_id.as_str())
                .unwrap_or_default();
            list.push(json!({
                "kind": "skill",
                "asset_id": binding.skill_id,
                "bot_id": binding.bot_id,
                "runtime_id": runtime_id,
                "enabled": binding.enabled,
                "sync_status": binding.sync_status,
                "sync_error": binding.sync_error,
            }));
        }
        for binding in &mcp_bindings {
            if !binding_matches(&binding.bot_id) {
                continue;
            }
            let runtime_id = bot_map
                .get(binding.bot_id.as_str())
                .map(|bot| bot.runtime_id.as_str())
                .unwrap_or_default();
            list.push(json!({
                "kind": "mcp",
                "asset_id": binding.server_id,
                "bot_id": binding.bot_id,
                "runtime_id": runtime_id,
                "enabled": binding.enabled,
                "sync_status": binding.sync_status,
                "sync_error": binding.sync_error,
                "config_path": binding.config_path,
            }));
        }
        list
    };
    let view_entries_json: Vec<Value> = view_entries
        .iter()
        .filter(|entry| {
            effective_runtime_filter.is_none_or(|filter| entry.runtime_id == filter)
        })
        .map(|entry| {
            json!({
                "id": entry.id,
                "skill_id": entry.skill_id,
                "plugin_id": entry.plugin_id,
                "source": entry.source,
                "runtime_id": entry.runtime_id,
                "view_path": entry.view_path,
                "link_target": entry.link_target,
                "verified_target": entry.verified_target,
                "link_managed": entry.link_managed,
                "sync_status": entry.sync_status,
                "sync_error": entry.sync_error,
            })
        })
        .collect();
    let candidates: Vec<Value> = journals
        .iter()
        .map(|journal| {
            let staging = PathBuf::from(&journal.new_path);
            let meta = read_meta(&sidecar_meta_path(&staging));
            let plugin = plugin_map.get(&journal.plugin_id);
            json!({
                "plugin_id": journal.plugin_id,
                "plugin_name": plugin.map(|item| item.name.clone()),
                "candidate_id": journal.candidate_id,
                "old_hash": journal.old_hash,
                "new_hash": journal.new_hash,
                "stage": journal.stage,
                "version": meta.get("version").cloned().unwrap_or(Value::Null),
                "commit": meta.get("commit_hash").cloned().unwrap_or(Value::Null),
                "files": list_package_files(&staging).unwrap_or_default(),
                "created_at": journal.created_at,
                "updated_at": journal.updated_at,
            })
        })
        .collect();
    let catalog = read_catalog_cache(&data_dir.join("extensions").join("catalog").join("cache.json"))
        .map(|cache| {
            json!({
                "source_url": cache.get("source_url").cloned().unwrap_or(Value::Null),
                "updated_at": cache.get("fetched_at").cloned().unwrap_or(Value::Null),
                "entries": cache.get("entries").and_then(Value::as_array).map(Vec::len).unwrap_or(0),
                "cached": true,
            })
        })
        .unwrap_or_else(|_| {
            json!({
                "source_url": null,
                "updated_at": null,
                "entries": 0,
                "cached": false,
            })
        });
    let notices_json: Vec<Value> = notices
        .iter()
        .map(notice_json)
        .collect();
    let _ = view_override;
    let bots_json: Vec<Value> = bots
        .iter()
        .filter(|bot| bot.archived_at.is_none())
        .map(bot_snapshot_json)
        .collect();
    Ok(json!({
        "assets": assets,
        "bindings": bindings,
        "view_entries": view_entries_json,
        "candidates": candidates,
        "catalog": catalog,
        "notices": notices_json,
        "bots": bots_json,
        "bot_id": bot_filter,
        "runtime_id": runtime_filter,
        "generated_at": now_ms(),
    }))
}

fn bot_snapshot_json(bot: &Bot) -> Value {
    json!({
        "id": bot.id.as_str(),
        "name": bot.name,
        "description": bot.description,
        "avatar_ref": bot.avatar_ref,
        "runtime_id": bot.runtime_id,
        "execution_target": bot.execution_target.as_str(),
        "execution_server_id": bot.execution_server_id,
    })
}

pub(crate) fn check_runtime_support(
    runtime_id: &str,
    kind: ExtensionAssetKind,
    _transport: Option<&str>,
) -> Result<(), &'static str> {
    match runtime_id {
        "claude-code" | "codex" => Ok(()),
        "deepseek-harness" => match kind {
            ExtensionAssetKind::Skill => Ok(()),
            ExtensionAssetKind::Plugin | ExtensionAssetKind::Mcp => Err("unverified_runtime"),
        },
        "grok-build" => Err("unverified_runtime"),
        _ => Err("unsupported_runtime"),
    }
}

fn ensure_runtime_supported(
    runtime_id: &str,
    kind: ExtensionAssetKind,
) -> Result<(), IpcError> {
    check_runtime_support(runtime_id, kind, None).map_err(|reason| {
        business_error(
            BusinessCode::ExtensionUnsupported,
            format!("runtime {runtime_id} 不支持该扩展组合（{reason}）"),
        )
    })
}

fn plugin_asset_json(
    plugin: &PluginRecord,
    skills: &[SkillRecord],
    servers: &[McpServerRecord],
    runtime_filter: Option<&str>,
) -> Value {
    let mut support = Vec::new();
    for runtime_id in KNOWN_RUNTIMES {
        if runtime_filter.is_some_and(|filter| filter != runtime_id) {
            continue;
        }
        let supported = check_runtime_support(runtime_id, ExtensionAssetKind::Plugin, None).is_ok()
            && skills
                .iter()
                .filter(|skill| skill.plugin_id.as_deref() == Some(plugin.id.as_str()))
                .all(|_| check_runtime_support(runtime_id, ExtensionAssetKind::Skill, None).is_ok())
            && servers
                .iter()
                .filter(|server| server.plugin_id.as_deref() == Some(plugin.id.as_str()))
                .all(|server| {
                    check_runtime_support(runtime_id, ExtensionAssetKind::Mcp, Some(&server.transport))
                        .is_ok()
                });
        support.push(json!({
            "runtime_id": runtime_id,
            "supported": supported,
            "reason": if supported { Value::Null } else { Value::String("unverified_runtime".to_owned()) },
        }));
    }
    let source = normalized_source_label(Some(&plugin.source), plugin.source_ref.as_deref());
    json!({
        "kind": "plugin",
        "id": plugin.id,
        "name": plugin.name,
        "version": plugin.version,
        "source": source,
        "source_ref": plugin.source_ref,
        "commit_hash": plugin.commit_hash,
        "hash": plugin.hash,
        "trust_state": plugin.trust_state().as_str(),
        "trusted_at": plugin.trusted_at,
        "trust_epoch": plugin.trust_epoch,
        "status": plugin.status,
        "owner_plugin_id": null,
        "description": serde_json::from_str::<Value>(&plugin.manifest_json)
            .ok()
            .and_then(|value| value.get("description").and_then(Value::as_str).map(str::to_owned)),
        "manifest": safe_json(&plugin.manifest_json),
        "support": support,
        "child_counts": {
            "skills": skills.iter().filter(|skill| skill.plugin_id.as_deref() == Some(plugin.id.as_str())).count(),
            "mcp_servers": servers.iter().filter(|server| server.plugin_id.as_deref() == Some(plugin.id.as_str())).count(),
        },
        "created_at": plugin.created_at,
        "updated_at": plugin.updated_at,
    })
}

fn skill_asset_json(
    skill: &SkillRecord,
    parent: Option<&PluginRecord>,
    all_skills: &[SkillRecord],
    runtime_filter: Option<&str>,
) -> Value {
    let trust_state = parent
        .map(|plugin| plugin.trust_state())
        .unwrap_or_else(|| skill.trust_state());
    let mut support = Vec::new();
    for runtime_id in KNOWN_RUNTIMES {
        if runtime_filter.is_some_and(|filter| filter != runtime_id) {
            continue;
        }
        let supported = check_runtime_support(runtime_id, ExtensionAssetKind::Skill, None).is_ok();
        support.push(json!({
            "runtime_id": runtime_id,
            "supported": supported,
            "reason": if supported { Value::Null } else { Value::String("unverified_runtime".to_owned()) },
        }));
    }
    let _ = all_skills;
    let metadata = serde_json::from_str::<Value>(skill.metadata_json.as_deref().unwrap_or("{}"))
        .unwrap_or(Value::Null);
    let (source, source_ref, commit_hash) = match parent {
        Some(plugin) => (
            normalized_source_label(Some(&plugin.source), plugin.source_ref.as_deref()),
            plugin.source_ref.clone(),
            plugin.commit_hash.clone(),
        ),
        None => {
            let source_ref = metadata
                .get("source_ref")
                .and_then(Value::as_str)
                .map(str::to_owned);
            let source = normalized_source_label(
                metadata.get("source_kind").and_then(Value::as_str),
                source_ref.as_deref(),
            );
            let commit_hash = metadata
                .get("commit_hash")
                .and_then(Value::as_str)
                .map(str::to_owned);
            (source, source_ref, commit_hash)
        }
    };
    json!({
        "kind": "skill",
        "id": skill.id,
        "name": skill.name,
        "source": source,
        "source_ref": source_ref,
        "commit_hash": commit_hash,
        "owner_plugin_id": skill.plugin_id,
        "inherited_trust": parent.is_some(),
        "hash": skill.hash,
        "trust_state": trust_state.as_str(),
        "trusted_at": parent.and_then(|plugin| plugin.trusted_at).or(skill.trusted_at),
        "trust_epoch": parent.map(|plugin| plugin.trust_epoch).unwrap_or(skill.trust_epoch),
        "status": skill.status,
        "description": metadata
            .get("description")
            .and_then(Value::as_str)
            .map(str::to_owned),
        "support": support,
        "created_at": skill.created_at,
        "updated_at": skill.updated_at,
    })
}

fn mcp_asset_json(
    server: &McpServerRecord,
    parent: Option<&PluginRecord>,
    runtime_filter: Option<&str>,
) -> Value {
    let trust_state = parent
        .map(|plugin| plugin.trust_state())
        .unwrap_or_else(|| server.trust_state());
    let mut support = Vec::new();
    for runtime_id in KNOWN_RUNTIMES {
        if runtime_filter.is_some_and(|filter| filter != runtime_id) {
            continue;
        }
        let supported =
            check_runtime_support(runtime_id, ExtensionAssetKind::Mcp, Some(&server.transport))
                .is_ok();
        support.push(json!({
            "runtime_id": runtime_id,
            "supported": supported,
            "reason": if supported { Value::Null } else { Value::String("unverified_runtime".to_owned()) },
        }));
    }
    let config = safe_json(&server.config_json);
    let secret_states = secret_states_json(&server.secret_refs_json);
    json!({
        "kind": "mcp",
        "id": server.id,
        "name": server.name,
        "source": server.source,
        "owner_plugin_id": server.plugin_id,
        "inherited_trust": parent.is_some(),
        "transport": server.transport,
        "hash": server.hash,
        "trust_state": trust_state.as_str(),
        "trusted_at": parent.and_then(|plugin| plugin.trusted_at).or(server.trusted_at),
        "trust_epoch": parent.map(|plugin| plugin.trust_epoch).unwrap_or(server.trust_epoch),
        "status": server.status,
        "config": config,
        "secret_states": secret_states,
        "support": support,
        "created_at": server.created_at,
        "updated_at": server.updated_at,
    })
}

fn secret_states_json(refs_json: &str) -> Value {
    let mut result = Map::new();
    if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(refs_json) {
        for key in map.keys() {
            result.insert(key.clone(), Value::String("set".to_owned()));
        }
    }
    Value::Object(result)
}

fn binding_json(
    kind: ExtensionAssetKind,
    id: &str,
    bot_id: &str,
    runtime_id: &str,
    enabled: bool,
    (sync_status, sync_error): (&str, Option<&str>),
    effective_at: Option<&str>,
) -> Value {
    json!({
        "kind": kind.as_str(),
        "asset_id": id,
        "bot_id": bot_id,
        "runtime_id": runtime_id,
        "enabled": enabled,
        "sync_status": sync_status,
        "sync_error": sync_error,
        "effective_at": effective_at,
    })
}

fn mcp_tools_json(server_id: &str, tools: &[McpToolRecord], latency_ms: Option<u64>) -> Value {
    let fetched_at = tools.first().map(|tool| tool.fetched_at).unwrap_or(now_ms());
    json!({
        "server_id": server_id,
        "latency_ms": latency_ms,
        "fetched_at": fetched_at,
        "tools": tools.iter().map(|tool| json!({
            "name": tool.tool_name,
            "description": tool.description,
            "annotations": tool.annotations_json.as_deref().and_then(|text| serde_json::from_str::<Value>(text).ok()),
        })).collect::<Vec<_>>(),
    })
}

fn notice_json(record: &AuditLogRecord) -> Value {
    let detail = record
        .detail
        .as_deref()
        .and_then(|text| serde_json::from_str::<Value>(text).ok())
        .unwrap_or_else(|| json!({}));
    let kind = if record.action == "extensions.snapshot_stale" {
        "snapshot_stale"
    } else {
        "link_conflict"
    };
    json!({
        "id": record.id,
        "kind": kind,
        "session_id": record.session_id,
        "runtime_id": record.runtime_id,
        "asset_id": detail.get("asset_id").cloned().unwrap_or(Value::Null),
        "plugin_id": detail.get("plugin_id").cloned().unwrap_or(Value::Null),
        "reasons": detail.get("reasons").cloned().unwrap_or_else(|| json!([])),
        "created_at": record.ts,
        "detail": detail,
    })
}

fn mcp_definition_from_request(request: &McpAddRequest) -> Result<Value, IpcError> {
    match request.transport.as_str() {
        "stdio" => Ok(json!({
            "transport": "stdio",
            "command": request.command,
            "args": request.args.clone().unwrap_or_default(),
            "env": request.env.clone().unwrap_or_default(),
        })),
        "streamable_http" => Ok(json!({
            "transport": "streamable_http",
            "url": request.url,
            "headers": request.headers.clone().unwrap_or_default(),
        })),
        other => Err(IpcError::invalid_enum(
            "transport",
            format!("未知传输：{other}"),
        )),
    }
}

type PluginRecordsBuild = (
    PluginRecord,
    Vec<SkillRecord>,
    Vec<McpServerRecord>,
    Vec<(String, String)>,
    Vec<Value>,
    Vec<Value>,
);

#[allow(clippy::too_many_arguments)]
fn build_plugin_records(
    plugin_id: &str,
    active: &Path,
    draft: &PluginDraft,
    source: &str,
    source_ref: Option<String>,
    commit_hash: Option<String>,
    now: i64,
    secrets: Option<&Arc<dyn SecretStore>>,
    _existing: Option<&PluginRecord>,
) -> Result<PluginRecordsBuild, IpcError> {
    let mut skills = Vec::new();
    let mut skill_review = Vec::new();
    for skill in &draft.skills {
        let id = now_ulid();
        let path = active.join(&skill.relative_path);
        skills.push(SkillRecord {
            id: id.clone(),
            name: skill.name.clone(),
            source: "plugin".to_owned(),
            plugin_id: Some(plugin_id.to_owned()),
            path: path.to_string_lossy().to_string(),
            hash: skill.hash.clone(),
            metadata_json: Some(skill.metadata_json.clone()),
            trusted_at: None,
            trust_hash: None,
            trust_epoch: 0,
            status: "active".to_owned(),
            created_at: now,
            updated_at: now,
        });
        skill_review.push(json!({
            "id": id,
            "name": skill.name,
            "description": skill.description,
            "hash": skill.hash,
        }));
    }
    let mut mcps = Vec::new();
    let mut mcp_review = Vec::new();
    let mut secret_writes = Vec::new();
    for draft_mcp in &draft.mcp_servers {
        let id = now_ulid();
        let (config_json, refs_json, writes) = materialize_plugin_mcp(&id, draft_mcp)?;
        secret_writes.extend(writes);
        let hash = canonical_mcp_hash(&draft_mcp.transport, &config_json, &refs_json)
            .map_err(IpcError::invalid_value)?;
        mcps.push(McpServerRecord {
            id: id.clone(),
            name: draft_mcp.name.clone(),
            source: "plugin".to_owned(),
            plugin_id: Some(plugin_id.to_owned()),
            transport: draft_mcp.transport.clone(),
            config_json,
            secret_refs_json: refs_json,
            hash: hash.clone(),
            trusted_at: None,
            trust_hash: None,
            trust_epoch: 0,
            status: "configured".to_owned(),
            created_at: now,
            updated_at: now,
        });
        mcp_review.push(json!({
            "id": id,
            "name": draft_mcp.name,
            "transport": draft_mcp.transport,
            "hash": hash,
        }));
    }
    secrets::write_secrets(secrets, &secret_writes)
        .map_err(|error| IpcError::internal(format!("写入凭据失败：{error}")))?;
    let plugin = PluginRecord {
        id: plugin_id.to_owned(),
        name: draft.name.clone(),
        version: draft.version.clone(),
        source: source.to_owned(),
        source_ref,
        commit_hash,
        manifest_json: draft.manifest_json.clone(),
        hash: draft.hash.clone(),
        install_path: active.to_string_lossy().to_string(),
        trusted_at: None,
        trust_hash: None,
        trust_epoch: 0,
        status: "active".to_owned(),
        created_at: now,
        updated_at: now,
    };
    Ok((plugin, skills, mcps, secret_writes, skill_review, mcp_review))
}

fn materialize_plugin_mcp(id: &str, draft: &DraftMcp) -> Result<secrets::MaterializedMcp, IpcError> {
    secrets::materialize_draft_mcp(id, draft).map_err(IpcError::internal)
}

fn skill_metadata_with_source(
    metadata_json: &str,
    source_kind: &str,
    source_ref: Option<&str>,
    commit_hash: Option<&str>,
) -> String {
    let mut value: Value = serde_json::from_str(metadata_json).unwrap_or_else(|_| json!({}));
    if let Some(object) = value.as_object_mut() {
        object.insert(
            "source_kind".to_owned(),
            Value::String(source_kind.to_owned()),
        );
        object.insert(
            "source_ref".to_owned(),
            source_ref.map(|value| Value::String(value.to_owned())).unwrap_or(Value::Null),
        );
        object.insert(
            "commit_hash".to_owned(),
            commit_hash.map(|value| Value::String(value.to_owned())).unwrap_or(Value::Null),
        );
    }
    value.to_string()
}

/// 将安装来源规整为详情界面展示用的来源标签：GitHub/GitLab 等托管平台优先，
/// 其次回落到 local / zip / git / catalog；不再把内部 `standalone` 关系暴露给用户。
fn normalized_source_label(source_kind: Option<&str>, source_ref: Option<&str>) -> String {
    if let Some(reference) = source_ref {
        let lower = reference.to_ascii_lowercase();
        if lower.contains("github.com") {
            return "github".to_owned();
        }
        if lower.contains("gitlab.com") {
            return "gitlab".to_owned();
        }
        if lower.contains("gitee.com") {
            return "gitee".to_owned();
        }
        if lower.contains("bitbucket.org") {
            return "bitbucket".to_owned();
        }
    }
    match source_kind.unwrap_or_default() {
        "local" => "local".to_owned(),
        "zip" => "zip".to_owned(),
        "git" => "git".to_owned(),
        "catalog" => "catalog".to_owned(),
        "plugin" => "plugin".to_owned(),
        _ if source_ref.is_some() => "local".to_owned(),
        _ => "standalone".to_owned(),
    }
}

fn skill_source_name_hint(
    source: &str,
    git_url: Option<&str>,
    path: Option<&str>,
) -> Option<String> {
    let raw = match source {
        "git" => git_url?,
        "local" | "zip" => path?,
        _ => return None,
    };
    let trimmed = raw.trim().trim_end_matches(['/', '\\']);
    let segment = trimmed.rsplit(['/', '\\']).next()?.trim();
    if segment.is_empty() {
        return None;
    }
    let stem = if source == "git" {
        segment.strip_suffix(".git").unwrap_or(segment)
    } else if source == "zip" {
        segment.rsplit_once('.').map(|(stem, _)| stem).unwrap_or(segment)
    } else {
        segment
    };
    Some(stem.to_ascii_lowercase())
}

fn skill_hint_matches(folder: &str, hint: &str) -> bool {
    let folder = folder.to_ascii_lowercase();
    if folder == hint {
        return true;
    }
    for suffix in ["-skill", "_skill", "-skills", "_skills"] {
        if let Some(base) = hint.strip_suffix(suffix) {
            if folder == base {
                return true;
            }
        }
    }
    false
}

fn find_skill_root(
    staging: &Path,
    subdir: Option<&str>,
    name_hint: Option<&str>,
) -> Result<PathBuf, String> {
    if let Some(raw) = subdir.map(str::trim).filter(|value| !value.is_empty()) {
        let dir = packages::resolve_git_subdir(staging, raw)?;
        if dir.join("SKILL.md").is_file() {
            return Ok(dir);
        }
        let nested = packages::discover_skill_dirs(&dir);
        return match nested.as_slice() {
            [only] => Ok(only.clone()),
            [] => Err(format!("指定子目录缺少 SKILL.md：{raw}")),
            _ => Err(format!(
                "指定子目录包含多个 Skill（{} 个），请指向具体 Skill 目录",
                nested.len()
            )),
        };
    }
    let candidates = packages::discover_skill_dirs(staging);
    match candidates.as_slice() {
        [] => return Err("Skill 包缺少 SKILL.md".to_owned()),
        [only] => return Ok(only.clone()),
        _ => {}
    }
    if let Some(hint) = name_hint {
        let matched: Vec<&PathBuf> = candidates
            .iter()
            .filter(|dir| {
                dir.file_name()
                    .and_then(|name| name.to_str())
                    .map(|folder| skill_hint_matches(folder, hint))
                    .unwrap_or(false)
            })
            .collect();
        if let [only] = matched.as_slice() {
            return Ok((*only).clone());
        }
    }
    let preview = candidates
        .iter()
        .take(8)
        .map(|path| {
            path.strip_prefix(staging)
                .unwrap_or(path)
                .to_string_lossy()
                .replace('\\', "/")
        })
        .collect::<Vec<_>>()
        .join(", ");
    Err(format!(
        "包内包含多个 Skill（{} 个）：{}；请通过子目录指定要导入的 Skill",
        candidates.len(),
        preview
    ))
}

fn resolve_skill_root(
    staging: &Path,
    source: &str,
    git_url: Option<&str>,
    path: Option<&str>,
) -> Result<PathBuf, String> {
    let subdir = if source == "git" { path } else { None };
    let hint = skill_source_name_hint(source, git_url, path);
    find_skill_root(staging, subdir, hint.as_deref())
}

fn validate_new_name(name: &str) -> Result<(), IpcError> {
    if name.is_empty() || name.chars().count() > 128 {
        return Err(IpcError::out_of_range("name", "名称长度必须为 1..=128"));
    }
    if !name
        .chars()
        .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.'))
    {
        return Err(IpcError::invalid_format("name", "名称只能包含字母数字和 - _ ."));
    }
    Ok(())
}

enum PluginUpdateSource {
    Local { path: String },
    Git { url: String, branch: String },
    Catalog { id: String },
    Unsupported(String),
}

fn resolve_plugin_source_ref(plugin: &PluginRecord, data_dir: &Path) -> PluginUpdateSource {
    let source_ref = plugin.source_ref.clone().unwrap_or_default();
    match plugin.source.as_str() {
        "local" | "zip" => {
            if source_ref.is_empty() {
                PluginUpdateSource::Unsupported("缺少原始来源路径".to_owned())
            } else {
                PluginUpdateSource::Local { path: source_ref }
            }
        }
        "git" => {
            if let Some((url, branch)) = source_ref.split_once('#') {
                PluginUpdateSource::Git {
                    url: url.to_owned(),
                    branch: branch.to_owned(),
                }
            } else {
                PluginUpdateSource::Unsupported("缺少 Git 来源".to_owned())
            }
        }
        "catalog" => {
            if source_ref.is_empty() {
                PluginUpdateSource::Unsupported("缺少目录条目 ID".to_owned())
            } else {
                let _ = data_dir;
                PluginUpdateSource::Catalog { id: source_ref }
            }
        }
        other => PluginUpdateSource::Unsupported(format!("不支持更新来源：{other}")),
    }
}

fn sidecar_meta_path(staging: &Path) -> PathBuf {
    let mut name = staging
        .file_name()
        .map(|value| value.to_os_string())
        .unwrap_or_default();
    name.push(".meta.json");
    staging
        .parent()
        .map(|parent| parent.join(name))
        .unwrap_or_else(|| staging.with_extension("meta.json"))
}

fn read_meta(path: &Path) -> Value {
    fs::read_to_string(path)
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .unwrap_or_else(|| json!({}))
}

fn root_old_path(root: &Path, candidate_id: &str) -> PathBuf {
    root.join("old").join(candidate_id)
}

fn children_hash(
    skills: impl Iterator<Item = (String, String)>,
    mcps: impl Iterator<Item = (String, String)>,
) -> String {
    let mut items: Vec<Value> = Vec::new();
    let mut skill_items: Vec<(String, String)> = skills.collect();
    skill_items.sort();
    for (name, hash) in skill_items {
        items.push(json!(["skill", name, hash]));
    }
    let mut mcp_items: Vec<(String, String)> = mcps.collect();
    mcp_items.sort();
    for (name, hash) in mcp_items {
        items.push(json!(["mcp", name, hash]));
    }
    sha256_hex(Value::Array(items).to_string().as_bytes())
}

fn list_package_files(root: &Path) -> Result<Vec<Value>, String> {
    if !root.exists() {
        return Ok(Vec::new());
    }
    let entries = packages::canonical_tree_hash(root)?;
    let _ = entries;
    let mut files = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let read_dir = fs::read_dir(&dir).map_err(|error| error.to_string())?;
        for entry in read_dir {
            let entry = entry.map_err(|error| error.to_string())?;
            let path = entry.path();
            let meta = entry.metadata().map_err(|error| error.to_string())?;
            let relative = path
                .strip_prefix(root)
                .map_err(|_| "路径前缀错误".to_owned())?
                .to_string_lossy()
                .replace('\\', "/");
            if meta.is_dir() {
                stack.push(path);
            } else if meta.is_file() {
                let bytes = fs::read(&path).map_err(|error| error.to_string())?;
                files.push(json!({
                    "path": relative,
                    "size": bytes.len(),
                    "sha256": sha256_hex(&bytes),
                }));
            }
        }
    }
    files.sort_by(|left, right| {
        left.get("path")
            .and_then(Value::as_str)
            .cmp(&right.get("path").and_then(Value::as_str))
    });
    Ok(files)
}

fn read_catalog_cache(path: &Path) -> Result<Value, IpcError> {
    let text = fs::read_to_string(path).map_err(|error| IpcError::internal(error.to_string()))?;
    serde_json::from_str(&text).map_err(|error| IpcError::invalid_value(format!("目录缓存非法：{error}")))
}

fn fetch_catalog(url: &str) -> Result<Vec<Value>, String> {
    let tls = ureq::tls::TlsConfig::builder()
        .root_certs(ureq::tls::RootCerts::PlatformVerifier)
        .unversioned_rustls_crypto_provider(std::sync::Arc::new(
            rustls::crypto::ring::default_provider(),
        ))
        .build();
    let config = ureq::Agent::config_builder()
        .timeout_connect(Some(Duration::from_secs(5)))
        .timeout_global(Some(Duration::from_secs(15)))
        .http_status_as_error(false)
        .tls_config(tls)
        .build();
    let agent = ureq::Agent::new_with_config(config);
    let response = agent
        .get(url)
        .call()
        .map_err(|error| format!("获取目录失败：{error}"))?;
    let status = response.status().as_u16();
    if !(200..300).contains(&status) {
        return Err(format!("目录返回 HTTP {status}"));
    }
    let body = response
        .into_body()
        .read_to_string()
        .map_err(|error| format!("读取目录响应失败：{error}"))?;
    if body.len() > 2 * 1024 * 1024 {
        return Err("目录响应过大".to_owned());
    }
    let value: Value =
        serde_json::from_str(&body).map_err(|error| format!("目录 JSON 非法：{error}"))?;
    let entries = match &value {
        Value::Array(items) => items.clone(),
        Value::Object(object) => object
            .get("entries")
            .and_then(Value::as_array)
            .cloned()
            .ok_or_else(|| "目录缺少 entries 数组".to_owned())?,
        _ => return Err("目录格式非法".to_owned()),
    };
    if entries.len() > 500 {
        return Err("目录条目过多".to_owned());
    }
    let mut validated = Vec::new();
    for entry in entries {
        let object = entry
            .as_object()
            .ok_or_else(|| "目录条目必须为对象".to_owned())?;
        for field in ["id", "name", "kind"] {
            let value = object
                .get(field)
                .and_then(Value::as_str)
                .ok_or_else(|| format!("目录条目缺少 {field}"))?;
            if value.is_empty() || value.len() > 256 {
                return Err(format!("目录条目 {field} 非法"));
            }
        }
        let kind = object.get("kind").and_then(Value::as_str).unwrap_or("");
        if !matches!(kind, "plugin" | "skill") {
            return Err(format!("目录条目 kind 非法：{kind}"));
        }
        if let Some(url) = object.get("url").and_then(Value::as_str) {
            if !url.starts_with("https://") {
                return Err("目录条目 url 必须为 HTTPS".to_owned());
            }
        }
        validated.push(entry);
    }
    Ok(validated)
}

fn download_url_to_file(url: &str, target: &Path) -> Result<(), IpcError> {
    let tls = ureq::tls::TlsConfig::builder()
        .root_certs(ureq::tls::RootCerts::PlatformVerifier)
        .unversioned_rustls_crypto_provider(std::sync::Arc::new(
            rustls::crypto::ring::default_provider(),
        ))
        .build();
    let config = ureq::Agent::config_builder()
        .timeout_connect(Some(Duration::from_secs(5)))
        .timeout_global(Some(Duration::from_secs(60)))
        .http_status_as_error(false)
        .tls_config(tls)
        .build();
    let agent = ureq::Agent::new_with_config(config);
    let response = agent
        .get(url)
        .call()
        .map_err(|error| IpcError::invalid_value(format!("下载目录包失败：{error}")))?;
    let status = response.status().as_u16();
    if !(200..300).contains(&status) {
        return Err(IpcError::invalid_value(format!("下载目录包失败：HTTP {status}")));
    }
    let mut reader = response.into_body().into_reader();
    let mut file = fs::File::create(target)
        .map_err(|error| IpcError::internal(format!("创建下载临时文件失败：{error}")))?;
    let mut total = 0u64;
    let mut buffer = [0u8; 64 * 1024];
    loop {
        let read = std::io::Read::read(&mut reader, &mut buffer)
            .map_err(|error| IpcError::internal(format!("读取下载流失败：{error}")))?;
        if read == 0 {
            break;
        }
        total = total.saturating_add(read as u64);
        if total > aether_core::EXTENSION_MAX_UNPACKED_BYTES {
            return Err(IpcError::invalid_value("目录包超过大小上限"));
        }
        std::io::Write::write_all(&mut file, &buffer[..read])
            .map_err(|error| IpcError::internal(format!("写入下载文件失败：{error}")))?;
    }
    Ok(())
}

fn check_trust(
    hash: &str,
    trust_hash: Option<&str>,
    trusted_at: Option<i64>,
    trust_epoch: i64,
    expected_trust_epoch: i64,
) -> Result<(), IpcError> {
    match AssetTrustState::derive(hash, trust_hash, trusted_at) {
        AssetTrustState::Untrusted => Err(business_error(
            BusinessCode::TrustRequired,
            "资产尚未信任，请先完成信任确认",
        )),
        AssetTrustState::Changed => Err(business_error(
            BusinessCode::TrustStale,
            "资产内容已变化，请重新信任",
        )),
        AssetTrustState::Trusted => {
            if trust_epoch != expected_trust_epoch {
                Err(business_error(
                    BusinessCode::TrustStale,
                    "信任代次已变化，请刷新后重试",
                ))
            } else {
                Ok(())
            }
        }
    }
}

fn cleanup_reserved_links(entry: &SkillViewEntryRecord) {
    let final_path = PathBuf::from(&entry.view_path);
    let temp_path = entry
        .temp_path
        .clone()
        .map(PathBuf::from)
        .unwrap_or_else(|| views::temp_path_for(&final_path, &entry.id));
    if let Some(identity) = entry.pending_identity.as_deref() {
        if let Ok(Some(observed)) = views::file_identity(&temp_path) {
            if observed == identity {
                let _ = views::remove_link(&temp_path);
            }
        }
    } else if !temp_path.exists() {
        // no-op
    }
    let old_temp = views::old_temp_path_for(&final_path, &entry.id);
    if let Some(identity) = entry.link_identity.as_deref() {
        if let Ok(Some(observed)) = views::file_identity(&old_temp) {
            if observed == identity {
                let _ = views::remove_link(&old_temp);
            }
        }
    }
}

fn business_error(code: BusinessCode, message: impl Into<String>) -> IpcError {
    IpcError::invalid_value(message).with_business_code(code)
}

fn update_in_progress(stage: &str) -> IpcError {
    business_error(
        BusinessCode::UpdateInProgress,
        format!("更新事务正在进行（阶段 {stage}），请稍后重试"),
    )
}

async fn write_audit(
    write: &WriteQueue,
    action: &str,
    resource: &str,
    result: &str,
    detail: Value,
    session_id: Option<&str>,
    runtime_id: Option<&str>,
) -> Result<(), IpcError> {
    write
        .execute(StoreCommand::Extensions {
            command: ExtensionsCommand::InsertAuditInline {
                record: AuditLogRecord {
                    id: now_ulid(),
                    session_id: session_id.map(str::to_owned),
                    runtime_id: runtime_id.map(str::to_owned),
                    actor: "user".to_owned(),
                    action: action.to_owned(),
                    resource: Some(resource.to_owned()),
                    detail: Some(detail.to_string()),
                    result: Some(result.to_owned()),
                    ts: now_ms(),
                },
            },
        })
        .await
        .map_err(|error| IpcError::internal(format!("写入审计失败：{error}")))?;
    Ok(())
}

fn cleanup_dir(path: &Path) {
    if path.exists() {
        let _ = fs::remove_dir_all(path);
    }
}

fn cleanup_secret_writes(store: Option<&Arc<dyn SecretStore>>, writes: &[(String, String)]) {
    let Some(store) = store else {
        return;
    };
    for (uri, _) in writes {
        if let Ok(reference) = aether_security::KeychainRef::parse(uri) {
            let _ = store.delete(&reference);
        }
    }
}

async fn new_plugin_refs(
    reads: &ReadPool,
    plugin_id: &str,
) -> Result<BTreeSet<String>, IpcError> {
    let servers = reads
        .extension_mcp_servers_for_plugin(plugin_id)
        .await
        .map_err(|error| IpcError::internal(error.to_string()))?;
    let mut refs = BTreeSet::new();
    for server in servers {
        if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(&server.secret_refs_json) {
            for uri in map.values().filter_map(Value::as_str) {
                refs.insert(uri.to_owned());
            }
        }
    }
    Ok(refs)
}

fn safe_json(raw: &str) -> Value {
    serde_json::from_str(raw).unwrap_or_else(|_| Value::String(raw.to_owned()))
}

fn now_ms() -> i64 {
    match std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH) {
        Ok(duration) => i64::try_from(duration.as_millis()).unwrap_or(i64::MAX),
        Err(_) => 0,
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

    use super::*;

    fn plugin_record(source: &str, source_ref: Option<&str>) -> PluginRecord {
        PluginRecord {
            id: "01J00000000000000000000P01".to_owned(),
            name: "demo".to_owned(),
            version: "1.0.0".to_owned(),
            source: source.to_owned(),
            source_ref: source_ref.map(str::to_owned),
            commit_hash: None,
            manifest_json: "{}".to_owned(),
            hash: "a".repeat(64),
            install_path: "install".to_owned(),
            trusted_at: None,
            trust_hash: None,
            trust_epoch: 0,
            status: "active".to_owned(),
            created_at: 1,
            updated_at: 1,
        }
    }

    fn write_skill_md(dir: &Path) -> Result<(), String> {
        std::fs::create_dir_all(dir).map_err(|error| error.to_string())?;
        std::fs::write(dir.join("SKILL.md"), "demo").map_err(|error| error.to_string())
    }

    #[test]
    fn source_labels_prefer_git_host_and_hide_internal_standalone() {
        assert_eq!(
            normalized_source_label(None, Some("https://github.com/example/skills.git#HEAD")),
            "github"
        );
        assert_eq!(
            normalized_source_label(Some("git"), Some("https://gitlab.com/a/b.git#main")),
            "gitlab"
        );
        assert_eq!(
            normalized_source_label(None, Some("https://gitee.com/a/b.git")),
            "gitee"
        );
        assert_eq!(
            normalized_source_label(None, Some("https://bitbucket.org/a/b.git")),
            "bitbucket"
        );
        assert_eq!(normalized_source_label(Some("local"), Some("C:/skills/demo")), "local");
        assert_eq!(normalized_source_label(Some("zip"), Some("C:/pkg.zip")), "zip");
        assert_eq!(normalized_source_label(Some("git"), Some("C:/repo")), "git");
        assert_eq!(
            normalized_source_label(Some("catalog"), Some("https://example.test/catalog")),
            "catalog"
        );
        assert_eq!(normalized_source_label(Some("plugin"), None), "plugin");
        assert_eq!(normalized_source_label(None, Some("C:/legacy/skill")), "local");
        assert_eq!(normalized_source_label(Some("unknown"), None), "standalone");
        assert_eq!(normalized_source_label(None, None), "standalone");
    }

    #[test]
    fn skill_source_hints_cover_git_local_zip_and_invalid_inputs() {
        assert_eq!(
            skill_source_name_hint(
                "git",
                Some("https://github.com/example/My-Skill.git/"),
                None
            ),
            Some("my-skill".to_owned())
        );
        assert_eq!(
            skill_source_name_hint("local", None, Some("C:\\skills\\Local-Skill\\")),
            Some("local-skill".to_owned())
        );
        assert_eq!(
            skill_source_name_hint("zip", None, Some("C:/skills/My.Skill.zip")),
            Some("my.skill".to_owned())
        );
        assert_eq!(skill_source_name_hint("catalog", None, None), None);
        assert_eq!(skill_source_name_hint("git", None, None), None);
        assert_eq!(skill_source_name_hint("local", None, Some("/")), None);

        assert!(skill_hint_matches("demo", "demo"));
        assert!(skill_hint_matches("demo", "demo-skill"));
        assert!(skill_hint_matches("demo", "demo_skill"));
        assert!(skill_hint_matches("demo", "demo-skills"));
        assert!(skill_hint_matches("demo", "demo_skills"));
        assert!(!skill_hint_matches("other", "demo-skill"));
        assert!(!skill_hint_matches("demo", "demo-other"));
    }

    #[test]
    fn find_skill_root_handles_single_skill_hint_matching_and_ambiguity() {
        let dir = tempfile::tempdir().unwrap();
        let empty = dir.path().join("empty");
        std::fs::create_dir_all(&empty).unwrap();
        assert!(find_skill_root(&empty, None, None).is_err());

        let single = dir.path().join("single").join("nested");
        write_skill_md(&single).unwrap();
        assert_eq!(
            find_skill_root(&dir.path().join("single"), None, None).unwrap(),
            single
        );

        let multiple = dir.path().join("multiple");
        let demo = multiple.join("packages").join("demo");
        let other = multiple.join("packages").join("other");
        write_skill_md(&demo).unwrap();
        write_skill_md(&other).unwrap();
        assert!(find_skill_root(&multiple, None, None).is_err());
        assert_eq!(
            find_skill_root(&multiple, None, Some("demo-skill")).unwrap(),
            demo
        );
        assert!(find_skill_root(&multiple, None, Some("missing")).is_err());

        assert_eq!(
            find_skill_root(&multiple, Some("packages/demo"), None).unwrap(),
            demo
        );
        assert!(!find_skill_root(&multiple, Some("packages"), None).unwrap_err().is_empty());
        assert!(!find_skill_root(&empty, Some("missing"), None).unwrap_err().is_empty());
    }

    #[test]
    fn resolve_skill_root_handles_git_subdir_missing_and_multiple_nested() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("repo");
        let skill = root.join("skills").join("demo");
        write_skill_md(&skill).unwrap();
        std::fs::create_dir_all(root.join("empty")).unwrap();
        let nested = root.join("group");
        write_skill_md(&nested.join("one")).unwrap();
        write_skill_md(&nested.join("two")).unwrap();
        std::fs::write(root.join("file.txt"), "x").unwrap();

        assert_eq!(
            resolve_skill_root(
                &root,
                "git",
                Some("https://github.com/example/repo.git"),
                Some("skills")
            )
            .unwrap(),
            skill
        );
        assert!(resolve_skill_root(
            &root,
            "git",
            Some("https://github.com/example/repo.git"),
            Some("empty")
        )
        .is_err());
        assert!(resolve_skill_root(
            &root,
            "git",
            Some("https://github.com/example/repo.git"),
            Some("group")
        )
        .is_err());
        assert!(resolve_skill_root(
            &root,
            "git",
            Some("https://github.com/example/repo.git"),
            Some("file.txt")
        )
        .is_err());
        assert_eq!(
            resolve_skill_root(
                &root,
                "git",
                Some("https://github.com/example/repo.git"),
                Some("skills/demo")
            )
            .unwrap(),
            skill
        );
        assert!(resolve_skill_root(
            &root,
            "git",
            Some("https://github.com/example/repo.git"),
            None
        )
        .is_err());
    }

    #[test]
    fn plugin_update_source_ref_resolves_local_git_catalog_and_unsupported() {
        let data_dir = Path::new("C:/data");
        match resolve_plugin_source_ref(&plugin_record("local", Some("C:/pkg")), data_dir) {
            PluginUpdateSource::Local { path } => assert_eq!(path, "C:/pkg"),
            _ => panic!("expected local source"),
        }
        assert!(matches!(
            resolve_plugin_source_ref(&plugin_record("zip", None), data_dir),
            PluginUpdateSource::Unsupported(_)
        ));
        match resolve_plugin_source_ref(
            &plugin_record("git", Some("https://example.test/repo.git#main")),
            data_dir,
        ) {
            PluginUpdateSource::Git { url, branch } => {
                assert_eq!(url, "https://example.test/repo.git");
                assert_eq!(branch, "main");
            }
            _ => panic!("expected git source"),
        }
        assert!(matches!(
            resolve_plugin_source_ref(&plugin_record("git", Some("no-branch")), data_dir),
            PluginUpdateSource::Unsupported(_)
        ));
        match resolve_plugin_source_ref(&plugin_record("catalog", Some("cat-1")), data_dir) {
            PluginUpdateSource::Catalog { id } => assert_eq!(id, "cat-1"),
            _ => panic!("expected catalog source"),
        }
        assert!(matches!(
            resolve_plugin_source_ref(&plugin_record("catalog", None), data_dir),
            PluginUpdateSource::Unsupported(_)
        ));
        assert!(matches!(
            resolve_plugin_source_ref(&plugin_record("weird", None), data_dir),
            PluginUpdateSource::Unsupported(_)
        ));
    }
}
