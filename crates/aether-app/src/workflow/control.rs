//! M10-01/ADR-031：编排 IPC 命令面（11 条）实现。
//!
//! 装饰器位于会话后端外层：命令严格解析在 `ipc::handlers` 完成；本层负责领域校验、
//! 持久化、事件与后台调度。`health` 增量附带 `workflows` 队列/健康指标。

use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use aether_control::Clock;
use aether_core::EventType;
use aether_store::{
    BoardTaskRecord, ReadPool, StoreCommand, StoreOutcome, WorkflowArtifactRecord, WorkflowCommand,
    WorkflowRecord, WorkflowRunV2Record, WorkflowV2Command, WriteQueue,
};
use serde_json::{json, Value};
use tokio::runtime::Handle;

use super::graph::{
    definition_error, definition_hash, is_graph_definition, parse_and_validate_graph,
    DefinitionError, GraphSummary, MAX_DEFINITION_BYTES,
};
use super::v2_runtime::WorkflowV2Runtime;
use crate::ipc::dto::*;
use crate::ipc::path::{self, ArtifactPath};
use crate::ipc::{BusinessCode, IpcBackend, IpcError, IpcErrorCode};

/// 单请求参数转发（M9 既有命令；外层装饰器不得改变语义）。
macro_rules! forward_request {
    ($($name:ident : $ty:ty),* $(,)?) => {
        $(
            fn $name(&self, request: &$ty) -> Result<Value, IpcError> {
                self.inner.$name(request)
            }
        )*
    };
}

/// 无参数/无参数可选返回转发。
macro_rules! forward_none {
    ($($name:ident),* $(,)?) => {
        $(
            fn $name(&self) -> Result<Value, IpcError> {
                self.inner.$name()
            }
        )*
    };
}

/// 编排命令超时（ADR-031 D-031-5：创建/更新/运行/重试 30s，其余 ≤15s）。
const WORKFLOW_COMMAND_TIMEOUT: Duration = Duration::from_secs(30);

/// 编排命令后端（装饰器）。
pub struct WorkflowControlBackend {
    inner: Arc<dyn IpcBackend>,
    reads: ReadPool,
    write: WriteQueue,
    clock: Arc<dyn Clock>,
    handle: Handle,
    /// ADR-047：取消运行时同步清理审批上下文。
    approvals: Option<Arc<crate::approval_center::ApprovalCenter>>,
    /// 设计 v1.1：新版显式图运行引擎与调度运行时（启动时由组合根注入）。
    v2: Option<Arc<WorkflowV2Runtime>>,
    /// 设计 v1.1：一句话编排真实模型凭据入口（与通用助手同源；未接线时规划不可用）。
    provider_env: Option<Arc<crate::provider_env::ProviderEnvHook>>,
}

impl WorkflowControlBackend {
    pub fn new(
        inner: Arc<dyn IpcBackend>,
        reads: ReadPool,
        write: WriteQueue,
        clock: Arc<dyn Clock>,
        handle: Handle,
    ) -> Self {
        Self {
            inner,
            reads,
            write,
            clock,
            handle,
            approvals: None,
            v2: None,
            provider_env: None,
        }
    }

    /// 注入新版运行引擎（组合根在启动阶段调用）。
    #[must_use]
    pub fn with_v2_engine(
        mut self,
        agent: Arc<dyn super::agent::AgentExecutor>,
        data_dir: PathBuf,
    ) -> Self {
        let engine = Arc::new(super::v2_engine::WorkflowV2Engine::new(
            self.reads.clone(),
            self.write.clone(),
            agent,
            Arc::clone(&self.clock),
            data_dir.clone(),
        ));
        self.v2 = Some(Arc::new(WorkflowV2Runtime::new(
            self.reads.clone(),
            self.write.clone(),
            engine,
            Arc::clone(&self.clock),
            data_dir,
            Arc::clone(&self.inner),
        )));
        self
    }

    pub fn v2_runtime(&self) -> Option<Arc<WorkflowV2Runtime>> {
        self.v2.clone()
    }

    fn require_v2(&self) -> Result<Arc<WorkflowV2Runtime>, IpcError> {
        self.v2
            .clone()
            .ok_or_else(|| IpcError::internal("新版工作流运行引擎未接线"))
    }

    /// 设计 v1.1：注入通用模型凭据入口（一句话编排真实模型规划）。
    #[must_use]
    pub fn with_provider_env(
        mut self,
        provider_env: Arc<crate::provider_env::ProviderEnvHook>,
    ) -> Self {
        self.provider_env = Some(provider_env);
        self
    }

    /// ADR-047：注入审批中心（取消运行时清理挂起上下文）。
    #[must_use]
    pub fn with_approvals(
        mut self,
        approvals: Arc<crate::approval_center::ApprovalCenter>,
    ) -> Self {
        self.approvals = Some(approvals);
        self
    }

    fn call<T, F>(&self, future: F) -> Result<T, IpcError>
    where
        T: Send + 'static,
        F: Future<Output = Result<T, IpcError>> + Send + 'static,
    {
        self.call_with_timeout(WORKFLOW_COMMAND_TIMEOUT, future)
    }

    fn call_with_timeout<T, F>(&self, timeout: Duration, future: F) -> Result<T, IpcError>
    where
        T: Send + 'static,
        F: Future<Output = Result<T, IpcError>> + Send + 'static,
    {
        let (sender, receiver) = std::sync::mpsc::channel();
        self.handle.spawn(async move {
            let _ = sender.send(future.await);
        });
        receiver.recv_timeout(timeout).map_err(|_| {
            IpcError::internal(format!(
                "编排命令超时（>{timeout:?}，核心未在预算内返回）"
            ))
        })?
    }
}

impl IpcBackend for WorkflowControlBackend {
    fn health(&self) -> Result<Value, IpcError> {
        self.inner.health()
    }

    forward_request!(
        session_list: SessionListRequest,
        session_search: SessionSearchRequest,
        session_rename: SessionRenameRequest,
        session_delete: SessionDeleteRequest,
        session_create: SessionCreateRequest,
        session_interrupt: SessionIdRequest,
        session_pause: SessionIdRequest,
        session_resume: SessionIdRequest,
        session_dispose: SessionIdRequest,
        messages_page: MessagesPageRequest,
        queue_list: QueueListRequest,
        permissions_pending: PermissionsPendingRequest,
        permission_resolve: PermissionResolveRequest,
        session_permission_mode_set: SessionPermissionModeSetRequest,
        rule_add: RuleAddRequest,
        rule_update: RuleUpdateRequest,
        rule_delete: RuleDeleteRequest,
        rule_toggle: RuleToggleRequest,
        settings_get: SettingsGetRequest,
        settings_set: SettingsSetRequest,
        app_restart: AppRestartRequest,
        run_retry: RunRetryRequest,
        runtime_retry: RuntimeRetryRequest,
        runtime_enable: RuntimeEnableRequest,
        runtime_disable: RuntimeDisableRequest,
        workspaces_list: WorkspacesListRequest,
        workspace_update: WorkspaceUpdateRequest,
        workspace_delete: WorkspaceDeleteRequest,
        session_workspace_assign: SessionWorkspaceAssignRequest,
        artifacts_list: ArtifactsListRequest,
        artifact_remove: ArtifactRemoveRequest,
        attachment_list: AttachmentListRequest,
        attachment_remove: AttachmentRemoveRequest,
        providers_list: ProvidersListRequest,
        provider_create: ProviderCreateRequest,
        provider_update: ProviderUpdateRequest,
        provider_delete: ProviderDeleteRequest,
        provider_toggle: ProviderToggleRequest,
        provider_model_add: ProviderModelAddRequest,
        provider_model_toggle: ProviderModelToggleRequest,
        presets_list: PresetsListRequest,
        preset_add: PresetAddRequest,
        preset_update: PresetUpdateRequest,
        preset_delete: PresetDeleteRequest,
        bots_list: BotsListRequest,
        bot_save: BotSaveRequest,
        bot_duplicate: BotDuplicateRequest,
        bot_export: BotIdRequest,
        bot_import_preview: BotImportRequest,
        bot_import_confirm: BotImportRequest,
        bot_memory_get: BotMemoryGetRequest,
        bot_memory_update: BotMemoryUpdateRequest,
        bot_memory_undo: BotMemoryUndoRequest,
        bot_memory_write_pending: BotMemoryWritePendingRequest,
        bot_memory_write_confirm: BotMemoryWriteConfirmRequest,
        bot_delegation_pending: BotDelegationPendingRequest,
        bot_delegation_confirm: BotDelegationConfirmRequest,
        runtime_list_tools: RuntimeListToolsRequest,
        approval_resolve: ApprovalResolveRequest,
        provider_test: ProviderTestRequest,
        provider_models_fetch: ProviderModelsFetchRequest,
        audit_query: AuditQueryRequest,
        runtimes_list: RuntimesListRequest,
        extensions_snapshot: ExtensionsSnapshotRequest,
        plugin_install: PluginInstallRequest,
        plugin_trust: PluginTrustRequest,
        plugin_untrust: PluginUntrustRequest,
        plugin_enable: PluginEnableRequest,
        plugin_disable: PluginDisableRequest,
        plugin_update_prepare: PluginUpdatePrepareRequest,
        plugin_update_commit: PluginUpdateCommitRequest,
        plugin_update_discard: PluginUpdateDiscardRequest,
        plugin_remove: PluginRemoveRequest,
        skill_import: SkillImportRequest,
        skill_trust: SkillTrustRequest,
        skill_untrust: SkillUntrustRequest,
        skill_update: SkillUpdateRequest,
        skill_enable: SkillEnableRequest,
        skill_disable: SkillDisableRequest,
        skill_remove: SkillRemoveRequest,
        mcp_add: McpAddRequest,
        mcp_trust: McpTrustRequest,
        mcp_untrust: McpUntrustRequest,
        mcp_update: McpUpdateRequest,
        mcp_test: McpTestRequest,
        mcp_tools: McpToolsRequest,
        mcp_enable: McpEnableRequest,
        mcp_disable: McpDisableRequest,
        mcp_remove: McpRemoveRequest,
        catalog_refresh: CatalogRefreshRequest,
    );

    forward_none!(rules_list, backup_list);

    fn runtime_auth_login(
        &self,
        request: &crate::ipc::dto::RuntimeAuthLoginRequest,
    ) -> Result<Value, IpcError> {
        self.inner.runtime_auth_login(request)
    }

    fn session_send(&self, request: &SessionSendRequest) -> Result<Value, IpcError> {
        let response = self.inner.session_send(request)?;
        if let Some(runtime) = &self.v2 {
            let runtime = Arc::clone(runtime);
            let session_id = request.session_id.clone();
            let text = request.text.clone();
            let run_id = response
                .get("run_id")
                .and_then(Value::as_str)
                .map(str::to_owned);
            self.handle.spawn(async move {
                runtime
                    .emit_session_user_message(&session_id, run_id.as_deref(), &text)
                    .await;
            });
        }
        Ok(response)
    }

    fn approval_list_pending(
        &self,
        request: &ApprovalListPendingRequest,
    ) -> Result<Value, IpcError> {
        let mut value = match self.inner.approval_list_pending(request) {
            Ok(value) => value,
            Err(error)
                if matches!(
                    error.code,
                    IpcErrorCode::NotImplemented | IpcErrorCode::CoreNotReady
                ) =>
            {
                json!({"tickets": [], "count": 0, "paused_runs": []})
            }
            Err(error) => return Err(error),
        };
        if let Some(runtime) = self.v2.clone() {
            let filter = request.workflow_run_id.clone();
            let business = self.call(async move {
                runtime
                    .pending_business_approvals(filter.as_deref())
                    .await
                    .map_err(IpcError::internal)
            })?;
            let business_count = business.len();
            let ticket_count = value
                .get("tickets")
                .and_then(Value::as_array)
                .map(Vec::len)
                .or_else(|| value.get("count").and_then(Value::as_u64).map(|n| n as usize))
                .unwrap_or(0);
            value["business_approvals"] = Value::Array(business);
            value["business_count"] = json!(business_count);
            value["count"] = json!(ticket_count + business_count);
        }
        Ok(value)
    }

    fn bot_delete(&self, request: &BotDeleteRequest) -> Result<Value, IpcError> {
        let mut result = self.inner.bot_delete(request)?;
        if let Some(runtime) = self.v2.clone() {
            let bot_id = request.bot_id.clone();
            let affected = self.call(async move {
                runtime
                    .handle_bot_deleted(&bot_id)
                    .await
                    .map_err(IpcError::invalid_value)
            })?;
            result["affected_workflows"] = Value::Array(affected);
        }
        Ok(result)
    }

    fn runtime_models_fetch(
        &self,
        request: &crate::ipc::dto::RuntimeModelsFetchRequest,
    ) -> Result<Value, IpcError> {
        self.inner.runtime_models_fetch(request)
    }


    fn attachment_add(
        &self,
        request: &AttachmentAddRequest,
        resolved: &std::path::Path,
    ) -> Result<Value, IpcError> {
        self.inner.attachment_add(request, resolved)
    }

    fn backup_auto_status(&self) -> Result<Option<Value>, IpcError> {
        self.inner.backup_auto_status()
    }

    fn retention_status(&self) -> Result<Option<Value>, IpcError> {
        self.inner.retention_status()
    }

    fn export_metrics_status(&self) -> Result<Option<Value>, IpcError> {
        self.inner.export_metrics_status()
    }

    fn backup_create(
        &self,
        request: &BackupCreateRequest,
        canonical_target_dir: Option<&Path>,
    ) -> Result<Value, IpcError> {
        self.inner.backup_create(request, canonical_target_dir)
    }

    fn backup_restore(
        &self,
        request: &BackupRestoreRequest,
        canonical_external_path: Option<&Path>,
    ) -> Result<Value, IpcError> {
        self.inner.backup_restore(request, canonical_external_path)
    }

    fn ssh_server_list(
        &self,
        request: &crate::ipc::dto::SshServerListRequest,
    ) -> Result<Value, IpcError> {
        self.inner.ssh_server_list(request)
    }

    fn ssh_server_save(
        &self,
        request: &crate::ipc::dto::SshServerSaveRequest,
    ) -> Result<Value, IpcError> {
        self.inner.ssh_server_save(request)
    }

    fn ssh_server_delete(
        &self,
        request: &crate::ipc::dto::SshServerIdRequest,
    ) -> Result<Value, IpcError> {
        self.inner.ssh_server_delete(request)
    }

    fn ssh_server_workspace_add(
        &self,
        request: &crate::ipc::dto::SshServerWorkspaceAddRequest,
    ) -> Result<Value, IpcError> {
        self.inner.ssh_server_workspace_add(request)
    }

    fn ssh_server_list_dir(
        &self,
        request: &crate::ipc::dto::SshServerListDirRequest,
    ) -> Result<Value, IpcError> {
        self.inner.ssh_server_list_dir(request)
    }

    fn workspace_set(
        &self,
        request: &WorkspaceSetRequest,
        canonical_root_path: Option<&Path>,
    ) -> Result<Value, IpcError> {
        self.inner.workspace_set(request, canonical_root_path)
    }

    fn workspace_create(
        &self,
        request: &WorkspaceCreateRequest,
        canonical_root_path: &Path,
    ) -> Result<Value, IpcError> {
        self.inner.workspace_create(request, canonical_root_path)
    }

    fn artifact_add(
        &self,
        request: &ArtifactAddRequest,
        resolved: &ArtifactPath,
    ) -> Result<Value, IpcError> {
        self.inner.artifact_add(request, resolved)
    }

    fn export_diagnostics(
        &self,
        request: &ExportDiagnosticsRequest,
        canonical_target_dir: &Path,
    ) -> Result<Value, IpcError> {
        self.inner.export_diagnostics(request, canonical_target_dir)
    }

    fn session_export(
        &self,
        request: &SessionExportRequest,
        canonical_target_dir: Option<&Path>,
    ) -> Result<Value, IpcError> {
        self.inner.session_export(request, canonical_target_dir)
    }

    fn archive_export(
        &self,
        request: &ArchiveExportRequest,
        canonical_target_dir: Option<&Path>,
    ) -> Result<Value, IpcError> {
        self.inner.archive_export(request, canonical_target_dir)
    }

    fn audit_export(
        &self,
        request: &AuditExportRequest,
        canonical_target_dir: Option<&Path>,
    ) -> Result<Value, IpcError> {
        self.inner.audit_export(request, canonical_target_dir)
    }

    fn workflow_create(&self, request: &WorkflowCreateRequest) -> Result<Value, IpcError> {
        let name = request.name.clone();
        let description = request.description.clone();
        let mut definition = request.definition.clone();
        validate_workflow_value(&definition)?;
        normalize_graph_draft(&mut definition);
        let is_template = request.is_template.unwrap_or(false);
        // 借用限制：把依赖克隆进 async 块（句柄均为 Arc/Clone）。
        let reads = self.reads.clone();
        let write = self.write.clone();
        let clock = Arc::clone(&self.clock);
        let v2 = self.v2.clone();
        let now = clock.now_ms();
        let definition_for_sync = definition.clone();
        self.call(async move {
            let helper = Helper {
                reads,
                write,
                clock,
            };
            let result = helper
                .create_workflow(name, description, definition, is_template)
                .await?;
            if let (Some(v2), Some(workflow_id)) = (v2, result["workflow_id"].as_str()) {
                v2.sync_triggers(workflow_id, &definition_for_sync, now)
                    .await
                    .map_err(IpcError::internal)?;
                v2.notify();
            }
            Ok(result)
        })
    }

    fn workflow_list(&self, request: &WorkflowListRequest) -> Result<Value, IpcError> {
        let reads = self.reads.clone();
        let limit = request.limit.unwrap_or(50);
        let offset = request.offset.unwrap_or(0);
        let include_templates = request.include_templates.unwrap_or(false);
        self.call(async move {
            let items = reads
                .workflows(include_templates, limit, offset)
                .await
                .map_err(|error| IpcError::internal(format!("工作流列表读取失败：{error}")))?;
            let total = reads
                .workflow_count(include_templates)
                .await
                .map_err(|error| IpcError::internal(format!("工作流计数失败：{error}")))?;
            Ok(json!({
                "items": items.iter().map(summary_json).collect::<Vec<_>>(),
                "total": total,
            }))
        })
    }

    fn workflow_get(&self, request: &WorkflowIdRequest) -> Result<Value, IpcError> {
        let reads = self.reads.clone();
        let workflow_id = request.workflow_id.clone();
        self.call(async move {
            let workflow = reads
                .workflow(&workflow_id, false)
                .await
                .map_err(|error| IpcError::internal(format!("工作流读取失败：{error}")))?
                .ok_or_else(|| workflow_not_found(&workflow_id))?;
            detail_json(&workflow)
        })
    }

    fn workflow_update(&self, request: &WorkflowUpdateRequest) -> Result<Value, IpcError> {
        let reads = self.reads.clone();
        let write = self.write.clone();
        let clock = Arc::clone(&self.clock);
        let workflow_id = request.workflow_id.clone();
        let expected_version = request.expected_version;
        let name = request.name.clone();
        let description = request.description.clone();
        let definition = request.definition.clone();
        let is_template = request.is_template;
        let v2 = self.v2.clone();
        let now = self.clock.now_ms();
        self.call(async move {
            let existing = reads
                .workflow(&workflow_id, false)
                .await
                .map_err(|error| IpcError::internal(format!("工作流读取失败：{error}")))?
                .ok_or_else(|| workflow_not_found(&workflow_id))?;
            if existing.version != expected_version {
                return Err(workflow_version_conflict());
            }
            let next_definition = match definition {
                Some(mut definition) => {
                    validate_workflow_value(&definition)?;
                    normalize_graph_draft(&mut definition);
                    serde_json::to_string(&definition)
                        .map_err(|error| IpcError::internal(format!("定义序列化失败：{error}")))?
                }
                None => existing.definition.clone(),
            };
            let updated = WorkflowRecord {
                id: existing.id.clone(),
                name: name.unwrap_or(existing.name),
                description: description.or(existing.description),
                version: existing.version.saturating_add(1),
                definition: next_definition,
                is_template: is_template.unwrap_or(existing.is_template),
                created_at: existing.created_at,
                updated_at: clock.now_ms(),
            };
            match write
                .execute(StoreCommand::Workflow {
                    command: WorkflowCommand::UpdateWorkflow {
                        workflow: updated.clone(),
                        expected_version,
                    },
                })
                .await
                .map_err(|error| IpcError::internal(format!("工作流更新失败：{error}")))?
            {
                StoreOutcome::WorkflowVersionConflict => Err(workflow_version_conflict()),
                _ => {
                    if let Some(v2) = v2 {
                        if let Ok(definition_value) =
                            serde_json::from_str::<Value>(&updated.definition)
                        {
                            v2.sync_triggers(&updated.id, &definition_value, now)
                                .await
                                .map_err(IpcError::internal)?;
                            v2.notify();
                        }
                    }
                    detail_json(&updated)
                }
            }
        })
    }

    fn workflow_delete(&self, request: &WorkflowDeleteRequest) -> Result<Value, IpcError> {
        let write = self.write.clone();
        let reads = self.reads.clone();
        let clock = Arc::clone(&self.clock);
        let workflow_id = request.workflow_id.clone();
        let force = request.force.unwrap_or(false);
        let v2 = self.v2.clone();
        self.call(async move {
            if force {
                if let Some(v2) = &v2 {
                    let active = reads
                        .active_workflow_runs_v2(Some(&workflow_id))
                        .await
                        .map_err(|error| {
                            IpcError::internal(format!("读取新版活动运行失败：{error}"))
                        })?;
                    for run in &active {
                        let _ = v2.cancel_run(&run.id, "workflow_deleted").await;
                    }
                    let remaining = reads
                        .active_workflow_runs_v2(Some(&workflow_id))
                        .await
                        .map_err(|error| {
                            IpcError::internal(format!("读取新版活动运行失败：{error}"))
                        })?;
                    if !remaining.is_empty() {
                        return Err(workflow_run_active(remaining.len() as u64));
                    }
                }
            }
            if let Some(v2) = &v2 {
                // 资源清理失败时保留工作流定义与本轮资源清单，允许修复后重试删除。
                v2.cleanup_workflow_worktrees(&workflow_id)
                    .await
                    .map_err(IpcError::invalid_value)?;
                v2.cleanup_workflow_artifacts(&workflow_id)
                    .await
                    .map_err(IpcError::invalid_value)?;
            }
            match write
                .execute(StoreCommand::Workflow {
                    command: WorkflowCommand::DeleteWorkflow {
                        id: workflow_id.clone(),
                        updated_at: clock.now_ms(),
                    },
                })
                .await
                .map_err(|error| IpcError::internal(format!("工作流删除失败：{error}")))?
            {
                StoreOutcome::WorkflowRunActive { runs } => Err(workflow_run_active(runs)),
                StoreOutcome::Applied { affected: 0 } => Err(workflow_not_found(&workflow_id)),
                _ => Ok(json!({"deleted": true})),
            }
        })
    }

    fn workflow_import(&self, request: &WorkflowImportRequest) -> Result<Value, IpcError> {
        let source = path::validate_external_file(&request.source_path, "json")?;
        let metadata = std::fs::metadata(&source)
            .map_err(|error| IpcError::path_rejected(format!("导入文件不可读：{error}")))?;
        if metadata.len() > MAX_DEFINITION_BYTES as u64 {
            return Err(IpcError::too_large(
                "source_path",
                format!(
                    "导入文件 {} 字节超过定义上限 {}",
                    metadata.len(),
                    MAX_DEFINITION_BYTES
                ),
            ));
        }
        let bytes = std::fs::read(&source)
            .map_err(|error| IpcError::path_rejected(format!("导入文件读取失败：{error}")))?;
        let mut definition: Value = serde_json::from_slice(&bytes)
            .map_err(|error| IpcError::invalid_value(format!("导入文件不是合法 JSON：{error}")))?;
        if !is_graph_definition(&definition) {
            return Err(definition_error(DefinitionError {
                issues: vec![super::graph::DefinitionIssue {
                    path: "/schema_version".to_owned(),
                    reason: "旧版工作流文件不再支持导入，新版文件需要 schema_version = 2".to_owned(),
                    code: "schema_version".to_owned(),
                }],
                truncated: false,
            }));
        }
        // 导入只能落为停用草稿，不继承文件里的启用状态。
        if let Some(object) = definition.as_object_mut() {
            object.insert("enabled".to_owned(), Value::Bool(false));
        }
        let parsed = parse_and_validate_graph(&definition).map_err(definition_error)?;
        let name = request.name_override.clone().unwrap_or(parsed.name);
        let created = self.workflow_create(&WorkflowCreateRequest {
            name,
            description: parsed.description,
            definition,
            is_template: Some(false),
        })?;
        let workflow_id = created["workflow_id"]
            .as_str()
            .ok_or_else(|| IpcError::internal("导入成功但响应缺少 workflow_id"))?
            .to_owned();
        self.workflow_get(&WorkflowIdRequest { workflow_id })
    }

    fn workflow_run(&self, request: &WorkflowRunRequest) -> Result<Value, IpcError> {
        let reads = self.reads.clone();
        let workflow_id = request.workflow_id.clone();
        self.call(async move {
            let _workflow = reads
                .workflow(&workflow_id, false)
                .await
                .map_err(|error| IpcError::internal(format!("工作流读取失败：{error}")))?
                .ok_or_else(|| workflow_not_found(&workflow_id))?;
            Err(IpcError::invalid_value(
                "新版工作流不支持手动正式运行，请使用定时、任务绑定或内部事件触发",
            )
            .with_business_code(BusinessCode::WorkflowInvalidDefinition))
        })
    }

    fn workflow_run_get(&self, request: &WorkflowRunGetRequest) -> Result<Value, IpcError> {
        let reads = self.reads.clone();
        let run_id = request.workflow_run_id.clone();
        let include_nodes = request.include_nodes.unwrap_or(false);
        self.call(async move {
            let run = reads
                .workflow_run_v2(&run_id)
                .await
                .map_err(|error| IpcError::internal(format!("读取新版运行失败：{error}")))?
                .ok_or_else(|| workflow_run_not_found(&run_id))?;
            v2_run_detail_json(&reads, &run, include_nodes).await
        })
    }

    fn workflow_run_list(&self, request: &WorkflowRunListRequest) -> Result<Value, IpcError> {
        let reads = self.reads.clone();
        let workflow_id = request.workflow_id.clone();
        let session_id = request.session_id.clone();
        let status = request.status.clone();
        let limit = request.limit.unwrap_or(50);
        let offset = request.offset.unwrap_or(0);
        self.call(async move {
            let statuses = status.into_iter().collect::<Vec<_>>();
            let v2_runs = reads
                .workflow_runs_v2(workflow_id.as_deref(), &statuses, 200, 0)
                .await
                .map_err(|error| IpcError::internal(format!("运行列表读取失败：{error}")))?;
            let mut items: Vec<(i64, Value)> = Vec::new();
            for run in &v2_runs {
                if let Some(filter_session) = session_id.as_deref() {
                    if run.session_id.as_deref() != Some(filter_session) {
                        continue;
                    }
                }
                items.push((
                    run.started_at.unwrap_or(run.created_at),
                    v2_run_summary_json(run),
                ));
            }
            items.sort_by(|left, right| right.0.cmp(&left.0));
            let total = items.len();
            let skip = usize::try_from(offset).unwrap_or(usize::MAX);
            let take = usize::try_from(limit).unwrap_or(usize::MAX);
            let items: Vec<Value> = items
                .into_iter()
                .skip(skip)
                .take(take)
                .map(|(_, value)| value)
                .collect();
            Ok(json!({
                "items": items,
                "total": total,
            }))
        })
    }

    fn workflow_run_cancel(&self, request: &WorkflowRunCancelRequest) -> Result<Value, IpcError> {
        let approvals = self.approvals.clone();
        let reads = self.reads.clone();
        let runtime = self.require_v2()?;
        let run_id = request.workflow_run_id.clone();
        let reason = request.reason.clone().unwrap_or_else(|| "user".to_owned());
        self.call(async move {
            let run = reads
                .workflow_run_v2(&run_id)
                .await
                .map_err(|error| IpcError::internal(format!("读取新版运行失败：{error}")))?
                .ok_or_else(|| workflow_run_not_found(&run_id))?;
            let _ = run;
            let result = runtime.cancel_run(&run_id, &reason).await.map_err(|error| {
                if error.contains("已结束") {
                    workflow_run_not_active(&run_id)
                } else {
                    IpcError::invalid_value(error)
                }
            })?;
            if let Some(approvals) = &approvals {
                approvals.clear_run(&run_id);
            }
            Ok(result)
        })
    }

    fn workflow_node_retry(
        &self,
        request: &WorkflowNodeRetryRequest,
    ) -> Result<Value, IpcError> {
        let run_id = request.workflow_run_id.clone();
        Err(IpcError::invalid_value(format!(
            "新版工作流不支持外部节点重试或恢复失败运行（{run_id}）；请修正后重新触发"
        ))
        .with_business_code(BusinessCode::WorkflowNodeNotRetryable))
    }

    fn workflow_run_delete(
        &self,
        request: &WorkflowRunDeleteRequest,
    ) -> Result<Value, IpcError> {
        let runtime = self.require_v2()?;
        let run_id = request.workflow_run_id.clone();
        self.call(async move {
            runtime.delete_run(&run_id).await.map_err(|error| {
                if error.contains("活动") {
                    workflow_run_active(1)
                } else if error.contains("不存在") {
                    workflow_run_not_found(&run_id)
                } else {
                    IpcError::invalid_value(error)
                }
            })
        })
    }

    fn workflow_test_run(&self, request: &WorkflowTestRunRequest) -> Result<Value, IpcError> {
        let runtime = self.require_v2()?;
        let reads = self.reads.clone();
        let workflow_id = request.workflow_id.clone();
        let expected_version = request.expected_version;
        let entry_node_id = request.entry_node_id.clone();
        let workspace_id = request.workspace_id.clone();
        let input = request.input.clone().unwrap_or_else(|| json!({}));
        self.call(async move {
            let workflow = reads
                .workflow(&workflow_id, false)
                .await
                .map_err(|error| IpcError::internal(format!("读取工作流失败：{error}")))?
                .ok_or_else(|| workflow_not_found(&workflow_id))?;
            if let Some(expected) = expected_version {
                if workflow.version != expected {
                    return Err(workflow_version_conflict());
                }
            }
            runtime
                .create_test_run(
                    &workflow_id,
                    entry_node_id.as_deref(),
                    workspace_id.as_deref(),
                    input,
                )
                .await
                .map_err(IpcError::invalid_value)
        })
    }

    fn workflow_approval_resolve(
        &self,
        request: &WorkflowApprovalResolveRequest,
    ) -> Result<Value, IpcError> {
        let runtime = self.require_v2()?;
        let approval_id = request.approval_id.clone();
        let expected_version = request.expected_version;
        let decision = request.decision.clone();
        let note = request.note.clone();
        let rework_target = request.rework_target.clone();
        self.call(async move {
            runtime
                .resolve_approval(
                    &approval_id,
                    expected_version,
                    &decision,
                    note.as_deref(),
                    rework_target.as_deref(),
                )
                .await
                .map_err(|error| {
                    if error.contains("版本") || error.contains("已处理") {
                        IpcError::invalid_value(error)
                            .with_business_code(BusinessCode::WorkflowVersionConflict)
                    } else {
                        IpcError::invalid_value(error)
                    }
                })
        })
    }

    fn workflow_run_changes(
        &self,
        request: &WorkflowRunChangesRequest,
    ) -> Result<Value, IpcError> {
        let runtime = self.require_v2()?;
        let run_id = request.workflow_run_id.clone();
        self.call(async move {
            runtime
                .worktree_action(&run_id, "diff", None)
                .await
                .map_err(IpcError::invalid_value)
        })
    }

    fn workflow_artifact_export(
        &self,
        request: &WorkflowArtifactExportRequest,
    ) -> Result<Value, IpcError> {
        let runtime = self.require_v2()?;
        let reads = self.reads.clone();
        let request = request.clone();
        self.call(async move {
            let artifacts = reads
                .artifacts_v2(&request.workflow_run_id)
                .await
                .map_err(|error| IpcError::internal(format!("读取产物失败：{error}")))?;
            let artifact = artifacts
                .into_iter()
                .find(|item| item.id == request.artifact_id)
                .ok_or_else(|| IpcError::invalid_value("产物不存在或不属于该运行"))?;
            let relative_path = artifact
                .relative_path
                .clone()
                .ok_or_else(|| IpcError::invalid_value("产物没有受管文件路径"))?;
            let data_dir = runtime.data_dir().to_path_buf();
            let (saved, bytes) = super::artifact::export_managed_artifact(
                &data_dir,
                &request.workflow_run_id,
                &relative_path,
                &request.target_path,
            )?;
            Ok(json!({
                "saved": true,
                "path": saved.to_string_lossy(),
                "name": artifact.name,
                "kind": artifact.kind,
                "size": bytes,
            }))
        })
    }

    fn workflow_plan(&self, request: &WorkflowPlanRequest) -> Result<Value, IpcError> {
        let reads = self.reads.clone();
        let provider_env = self
            .provider_env
            .clone()
            .ok_or_else(|| IpcError::core_not_ready("规划模型未接线（凭据 broker 不可用）"))?;
        let input = request.input.clone();
        self.call_with_timeout(Duration::from_secs(75), async move {
            super::planner::plan_workflow(&reads, provider_env, &input).await
        })
    }

    fn workflow_run_worktree(
        &self,
        request: &WorkflowRunWorktreeRequest,
    ) -> Result<Value, IpcError> {
        let runtime = self.require_v2()?;
        let run_id = request.workflow_run_id.clone();
        let action = request.action.clone();
        let note = request.note.clone();
        self.call(async move {
            runtime
                .worktree_action(&run_id, &action, note.as_deref())
                .await
                .map_err(IpcError::invalid_value)
        })
    }

    fn board_task_list(&self, request: &BoardTaskListRequest) -> Result<Value, IpcError> {
        let reads = self.reads.clone();
        let include_terminal = request.include_terminal.unwrap_or(true);
        self.call(async move {
            let tasks = reads
                .board_tasks()
                .await
                .map_err(|error| IpcError::internal(format!("读取看板任务失败：{error}")))?;
            let items: Vec<Value> = tasks
                .into_iter()
                .filter(|task| {
                    include_terminal || !matches!(task.status.as_str(), "done" | "failed")
                })
                .map(|task| board_task_json(&task))
                .collect();
            Ok(json!({ "items": items, "total": items.len() }))
        })
    }

    fn board_task_save(&self, request: &BoardTaskSaveRequest) -> Result<Value, IpcError> {
        let reads = self.reads.clone();
        let write = self.write.clone();
        let now = self.clock.now_ms();
        let runtime = self.v2.clone();
        let request = request.clone();
        self.call(async move {
            let binding = request.binding.as_ref();
            let binding_kind = binding.map(|item| item.kind.clone());
            let binding_id = binding.map(|item| item.id.clone());
            let binding_name = binding.map(|item| item.name.clone());
            let binding_entry = binding.and_then(|item| item.entry_node_id.clone());
            if binding_kind.as_deref() == Some("workflow") {
                let workflow_id = binding_id.as_deref().unwrap_or("");
                let exists = reads
                    .workflow(workflow_id, false)
                    .await
                    .map_err(|error| IpcError::internal(format!("读取绑定工作流失败：{error}")))?
                    .is_some();
                if !exists {
                    return Err(IpcError::invalid_value("绑定的工作流不存在，请重新选择"));
                }
            }
            if let Some(task_id) = request.task_id.clone() {
                let existing = reads
                    .board_task(&task_id)
                    .await
                    .map_err(|error| IpcError::internal(format!("读取看板任务失败：{error}")))?
                    .ok_or_else(|| IpcError::invalid_value("看板任务不存在"))?;
                let expected = request.expected_version.unwrap_or(1);
                if existing.version != expected {
                    return Err(IpcError::invalid_value("看板任务版本冲突，请刷新后重试")
                        .with_business_code(BusinessCode::WorkflowVersionConflict));
                }
                let mut updated = existing.clone();
                updated.title = request.title.clone();
                updated.content = request.content.clone();
                updated.project = request.project.clone();
                updated.start_at = request.start_at.clone();
                updated.end_at = request.end_at.clone();
                updated.binding_kind = binding_kind;
                updated.binding_id = binding_id;
                updated.binding_name = binding_name;
                updated.binding_entry_node_id = binding_entry;
                let requested_status = request.status.clone();
                let should_enqueue = requested_status
                    .as_deref()
                    .is_some_and(|status| matches!(status, "queued" | "in_progress"))
                    && updated.binding_kind.as_deref() == Some("workflow")
                    && requested_status.as_deref() != Some(existing.status.as_str());
                if let Some(status) = &requested_status {
                    updated.status = if should_enqueue {
                        "unscheduled".to_owned()
                    } else {
                        status.clone()
                    };
                }
                updated.version = existing.version.saturating_add(1);
                updated.updated_at = now;
                match write
                    .execute(StoreCommand::WorkflowV2 {
                        command: WorkflowV2Command::UpdateBoardTask {
                            task: updated.clone(),
                            expected_version: expected,
                        },
                    })
                    .await
                    .map_err(|error| IpcError::internal(format!("更新看板任务失败：{error}")))?
                {
                    StoreOutcome::WorkflowVersionConflict => {
                        return Err(IpcError::invalid_value("看板任务版本冲突，请刷新后重试")
                            .with_business_code(BusinessCode::WorkflowVersionConflict));
                    }
                    _ => {}
                }
                if should_enqueue {
                    let runtime = runtime.ok_or_else(|| {
                        IpcError::internal("新版工作流运行引擎未接线，无法启动绑定任务")
                    })?;
                    runtime.enqueue_task_bound(&updated).await;
                    let refreshed = reads
                        .board_task(&task_id)
                        .await
                        .map_err(|error| IpcError::internal(format!("读取看板任务失败：{error}")))?
                        .ok_or_else(|| IpcError::invalid_value("看板任务不存在"))?;
                    return Ok(board_task_json(&refreshed));
                }
                return Ok(board_task_json(&updated));
            }
            let requested_status = request
                .status
                .clone()
                .unwrap_or_else(|| "unscheduled".to_owned());
            let enqueue_after_create = matches!(requested_status.as_str(), "queued" | "in_progress")
                && binding_kind.as_deref() == Some("workflow");
            let task = BoardTaskRecord {
                id: ulid::Ulid::new().to_string(),
                title: request.title.clone(),
                content: request.content.clone(),
                project: request.project.clone(),
                start_at: request.start_at.clone(),
                end_at: request.end_at.clone(),
                binding_kind,
                binding_id,
                binding_name,
                binding_entry_node_id: binding_entry,
                status: if enqueue_after_create {
                    "unscheduled".to_owned()
                } else {
                    requested_status
                },
                version: 1,
                enqueue_seq: 0,
                current_run_id: None,
                last_run_id: None,
                last_result: None,
                failure_reason: None,
                source: "user".to_owned(),
                external_id: None,
                created_at: now,
                updated_at: now,
            };
            write
                .execute(StoreCommand::WorkflowV2 {
                    command: WorkflowV2Command::InsertBoardTask {
                        task: task.clone(),
                    },
                })
                .await
                .map_err(|error| IpcError::internal(format!("创建看板任务失败：{error}")))?;
            if enqueue_after_create {
                let runtime = runtime.ok_or_else(|| {
                    IpcError::internal("新版工作流运行引擎未接线，无法启动绑定任务")
                })?;
                runtime.enqueue_task_bound(&task).await;
                let refreshed = reads
                    .board_task(&task.id)
                    .await
                    .map_err(|error| IpcError::internal(format!("读取看板任务失败：{error}")))?
                    .ok_or_else(|| IpcError::invalid_value("看板任务不存在"))?;
                return Ok(board_task_json(&refreshed));
            }
            Ok(board_task_json(&task))
        })
    }

    fn board_task_move(&self, request: &BoardTaskMoveRequest) -> Result<Value, IpcError> {
        let reads = self.reads.clone();
        let write = self.write.clone();
        let clock = Arc::clone(&self.clock);
        let runtime = self.v2.clone();
        let task_id = request.task_id.clone();
        let expected_version = request.expected_version;
        let target = request.status.clone();
        self.call(async move {
            let task = reads
                .board_task(&task_id)
                .await
                .map_err(|error| IpcError::internal(format!("读取看板任务失败：{error}")))?
                .ok_or_else(|| IpcError::invalid_value("看板任务不存在"))?;
            if task.version != expected_version {
                return Err(IpcError::invalid_value("看板任务版本冲突，请刷新后重试")
                    .with_business_code(BusinessCode::WorkflowVersionConflict));
            }
            if task.status == target {
                return Ok(board_task_json(&task));
            }
            let workflow_binding = task.binding_kind.as_deref() == Some("workflow")
                && task.binding_id.is_some();
            let active_current_run = if let Some(current_run_id) = &task.current_run_id {
                if let Ok(Some(run)) = reads.workflow_run_v2(current_run_id).await {
                    matches!(
                        run.status.as_str(),
                        "queued" | "preparing" | "running" | "waiting_approval" | "cancelling"
                    )
                } else {
                    false
                }
            } else {
                false
            };
            if active_current_run && !matches!(target.as_str(), "queued" | "in_progress") {
                return Err(IpcError::invalid_value(
                    "任务仍有活动运行，请先取消并等待运行结束后再调整状态",
                ));
            }
            if workflow_binding && matches!(target.as_str(), "queued" | "in_progress") {
                if active_current_run {
                    return Ok(board_task_json(&task));
                }
                let runtime = runtime.ok_or_else(|| {
                    IpcError::internal("新版工作流运行引擎未接线，无法启动绑定任务")
                })?;
                runtime.enqueue_task_bound(&task).await;
                let refreshed = reads
                    .board_task(&task_id)
                    .await
                    .map_err(|error| IpcError::internal(format!("读取看板任务失败：{error}")))?
                    .ok_or_else(|| IpcError::invalid_value("看板任务不存在"))?;
                if refreshed.status == "failed" {
                    let reason = refreshed
                        .failure_reason
                        .clone()
                        .unwrap_or_else(|| "任务无法入队".to_owned());
                    return Err(IpcError::invalid_value(reason));
                }
                return Ok(board_task_json(&refreshed));
            }
            let mut updated = task.clone();
            updated.status = target.clone();
            updated.version = task.version.saturating_add(1);
            updated.updated_at = clock.now_ms();
            if matches!(target.as_str(), "done" | "failed") {
                updated.current_run_id = None;
            }
            match write
                .execute(StoreCommand::WorkflowV2 {
                    command: WorkflowV2Command::UpdateBoardTask {
                        task: updated.clone(),
                        expected_version,
                    },
                })
                .await
                .map_err(|error| IpcError::internal(format!("更新看板任务失败：{error}")))?
            {
                StoreOutcome::WorkflowVersionConflict => {
                    return Err(IpcError::invalid_value("看板任务版本冲突，请刷新后重试")
                        .with_business_code(BusinessCode::WorkflowVersionConflict));
                }
                _ => {}
            }
            if let Some(runtime) = runtime {
                runtime
                    .emit_task_status_changed(
                        &task_id,
                        &task.status,
                        &target,
                        task.binding_id.as_deref().unwrap_or(""),
                    )
                    .await;
            }
            Ok(board_task_json(&updated))
        })
    }

    fn board_task_delete(&self, request: &BoardTaskDeleteRequest) -> Result<Value, IpcError> {
        let write = self.write.clone();
        let task_id = request.task_id.clone();
        self.call(async move {
            let outcome = write
                .execute(StoreCommand::WorkflowV2 {
                    command: WorkflowV2Command::DeleteBoardTask {
                        id: task_id.clone(),
                    },
                })
                .await
                .map_err(|error| IpcError::internal(format!("删除看板任务失败：{error}")))?;
            let deleted = matches!(outcome, StoreOutcome::Applied { affected } if affected > 0);
            Ok(json!({ "deleted": deleted, "task_id": task_id }))
        })
    }

    fn board_task_migrate(&self, request: &BoardTaskMigrateRequest) -> Result<Value, IpcError> {
        let reads = self.reads.clone();
        let write = self.write.clone();
        let now = self.clock.now_ms();
        let tasks = request.tasks.clone();
        self.call(async move {
            let mut results = Vec::new();
            for item in tasks {
                let mut binding_kind = item.binding.as_ref().map(|b| b.kind.clone());
                let mut binding_id = item.binding.as_ref().map(|b| b.id.clone());
                let binding_name = item.binding.as_ref().map(|b| b.name.clone());
                let binding_entry = item
                    .binding
                    .as_ref()
                    .and_then(|b| b.entry_node_id.clone());
                let mut failure_reason = None;
                if binding_kind.as_deref() == Some("workflow") {
                    let exists = match binding_id.as_deref() {
                        Some(id) => reads.workflow(id, false).await.ok().flatten().is_some(),
                        None => false,
                    };
                    if !exists {
                        binding_id = None;
                        failure_reason = Some("原工作流绑定已清除，请重新选择绑定".to_owned());
                    }
                }
                let mut status = item.status.clone();
                if failure_reason.is_some() && matches!(status.as_str(), "queued" | "in_progress")
                {
                    status = "unscheduled".to_owned();
                }
                if binding_kind.as_deref() == Some("bot") && binding_id.is_none() {
                    binding_kind = None;
                }
                let task = BoardTaskRecord {
                    id: ulid::Ulid::new().to_string(),
                    title: item.title.clone(),
                    content: item.content.clone(),
                    project: item.project.clone(),
                    start_at: item.start_at.clone(),
                    end_at: item.end_at.clone(),
                    binding_kind,
                    binding_id,
                    binding_name,
                    binding_entry_node_id: binding_entry,
                    status,
                    version: 1,
                    enqueue_seq: 0,
                    current_run_id: None,
                    last_run_id: None,
                    last_result: None,
                    failure_reason,
                    source: "local_migration".to_owned(),
                    external_id: Some(item.local_id.clone()),
                    created_at: if item.created_at > 0 { item.created_at } else { now },
                    updated_at: if item.updated_at > 0 { item.updated_at } else { now },
                };
                match write
                    .execute(StoreCommand::WorkflowV2 {
                        command: WorkflowV2Command::InsertBoardTask {
                            task: task.clone(),
                        },
                    })
                    .await
                {
                    Ok(StoreOutcome::Applied { affected }) => {
                        results.push(json!({
                            "local_id": item.local_id,
                            "ok": true,
                            "task_id": task.id,
                            "skipped": affected == 0,
                        }));
                    }
                    Ok(_) => results.push(json!({
                        "local_id": item.local_id,
                        "ok": false,
                        "error": "迁移未生效",
                    })),
                    Err(error) => results.push(json!({
                        "local_id": item.local_id,
                        "ok": false,
                        "error": format!("写入失败：{error}"),
                    })),
                }
            }
            Ok(json!({ "results": results }))
        })
    }
}

/// 供 async 块复用的最小依赖集合（避免捕获 `&self`）。
struct Helper {
    reads: ReadPool,
    write: WriteQueue,
    clock: Arc<dyn Clock>,
}

impl Helper {
    async fn create_workflow(
        &self,
        name: String,
        description: Option<String>,
        definition: Value,
        is_template: bool,
    ) -> Result<Value, IpcError> {
        let parsed = validate_workflow_value(&definition)?;
        if !is_template {
            let existing = self
                .reads
                .workflows(true, 500, 0)
                .await
                .map_err(|error| IpcError::internal(format!("工作流列表读取失败：{error}")))?;
            if existing.iter().any(|workflow| workflow.name == name) {
                return Err(IpcError::invalid_value(format!(
                    "工作流名称已存在：{name}；请使用 workflow_update 或改名"
                )));
            }
        }
        let now = self.clock.now_ms();
        let id = ulid::Ulid::new().to_string();
        let record = WorkflowRecord {
            id,
            name,
            description,
            version: 1,
            definition: serde_json::to_string(&definition)
                .map_err(|error| IpcError::internal(format!("定义序列化失败：{error}")))?,
            is_template,
            created_at: now,
            updated_at: now,
        };
        self.write
            .execute(StoreCommand::Workflow {
                command: WorkflowCommand::InsertWorkflow {
                    workflow: record.clone(),
                },
            })
            .await
            .map_err(|error| IpcError::internal(format!("工作流落库失败：{error}")))?;
        let _ = parsed;
        Ok(summary_json(&record))
    }
}

/// 仅接受新版 v2 显式图；旧版 v1 DSL 已移除，结构错误整批拒绝，语义未完成允许保存草稿。
fn validate_workflow_value(value: &Value) -> Result<Option<GraphSummary>, IpcError> {
    if is_graph_definition(value) {
        parse_and_validate_graph(value)
            .map(Some)
            .map_err(definition_error)
    } else {
        Err(definition_error(DefinitionError {
            issues: vec![super::graph::DefinitionIssue {
                path: "/schema_version".to_owned(),
                reason: "旧版工作流定义已移除，仅支持 schema_version = 2 的新版工作流图".to_owned(),
                code: "schema_version".to_owned(),
            }],
            truncated: false,
        }))
    }
}

/// 已启用图若编辑后不满足启用门槛，按设计保存为停用草稿并暂停新触发。
fn normalize_graph_draft(definition: &mut Value) -> Vec<String> {
    if !is_graph_definition(definition) {
        return Vec::new();
    }
    let blockers = super::v2_graph::enable_issues(definition);
    let draft_blockers: Vec<&String> = blockers
        .iter()
        .filter(|message| {
            !message.contains("尚未配置") && !message.contains("尚未绑定 BOT")
        })
        .collect();
    if !draft_blockers.is_empty()
        && definition.get("enabled").and_then(Value::as_bool) == Some(true)
    {
        if let Some(object) = definition.as_object_mut() {
            object.insert("enabled".to_owned(), Value::Bool(false));
        }
    }
    blockers
}

fn artifact_preview(item: &WorkflowArtifactRecord) -> Option<String> {
    let meta = item.meta_json.as_deref()?;
    if item.relative_path.is_some() {
        if let Ok(value) = serde_json::from_str::<Value>(meta) {
            if let Some(preview) = value.get("preview").and_then(Value::as_str) {
                return Some(preview.to_owned());
            }
        }
        return None;
    }
    if item.kind == "text" || item.kind == "markdown" || item.kind == "pdf" {
        return Some(summarize_result(meta));
    }
    None
}

fn summarize_result(output: &str) -> String {
    if output.len() <= 512 {
        return output.to_owned();
    }
    let mut end = 512;
    while end > 0 && !output.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…", &output[..end])
}

fn summary_json(workflow: &WorkflowRecord) -> Value {
    let enabled = serde_json::from_str::<Value>(&workflow.definition)
        .ok()
        .and_then(|value| value.get("enabled").and_then(Value::as_bool))
        .unwrap_or(false);
    json!({
        "workflow_id": workflow.id,
        "name": workflow.name,
        "description": workflow.description,
        "version": workflow.version,
        "enabled": enabled,
        "is_template": workflow.is_template,
        "created_at": workflow.created_at,
        "updated_at": workflow.updated_at,
    })
}

fn board_task_json(task: &BoardTaskRecord) -> Value {
    json!({
        "task_id": task.id,
        "id": task.id,
        "title": task.title,
        "content": task.content,
        "project": task.project,
        "start_at": task.start_at,
        "end_at": task.end_at,
        "binding_kind": task.binding_kind,
        "binding_id": task.binding_id,
        "binding_name": task.binding_name,
        "binding_entry_node_id": task.binding_entry_node_id,
        "status": task.status,
        "version": task.version,
        "enqueue_seq": task.enqueue_seq,
        "current_run_id": task.current_run_id,
        "last_run_id": task.last_run_id,
        "last_result": task.last_result,
        "failure_reason": task.failure_reason,
        "source": task.source,
        "external_id": task.external_id,
        "created_at": task.created_at,
        "updated_at": task.updated_at,
    })
}

fn v2_run_summary_json(run: &WorkflowRunV2Record) -> Value {
    json!({
        "workflow_run_id": run.id,
        "workflow_id": run.workflow_id,
        "session_id": run.session_id,
        "status": run.status,
        "priority": 0,
        "started_at": run.started_at.unwrap_or(run.created_at),
        "finished_at": run.finished_at,
        "error": run.error,
        "definition_version": run.definition_version,
        "definition_hash": Value::Null,
        "source": run.source_kind,
        "test_mode": run.run_kind == "test",
        "run_kind": run.run_kind,
        "queue_seq": run.queue_seq,
        "workspace_id": run.workspace_id,
        "task_id": run.task_id,
        "created_at": run.created_at,
        "cleanup_state": run.cleanup_state,
        "changes": run
            .changes_json
            .as_deref()
            .and_then(|text| serde_json::from_str::<Value>(text).ok()),
    })
}

async fn v2_run_detail_json(
    reads: &ReadPool,
    run: &WorkflowRunV2Record,
    include_nodes: bool,
) -> Result<Value, IpcError> {
    let mut value = v2_run_summary_json(run);
    if !include_nodes {
        return Ok(value);
    }
    let snapshot: Value = serde_json::from_str(&run.snapshot_json).unwrap_or(Value::Null);
    let graph = super::v2_graph::parse_graph(&snapshot).ok();
    let node_title = |node_id: &str| -> String {
        graph
            .as_ref()
            .and_then(|graph| graph.node(node_id))
            .map(|node| node.title.clone())
            .filter(|title| !title.trim().is_empty())
            .unwrap_or_else(|| node_id.to_owned())
    };
    let node_type = |node_id: &str| -> String {
        graph
            .as_ref()
            .and_then(|graph| graph.node(node_id))
            .map(|node| node.kind.clone())
            .unwrap_or_else(|| "unknown".to_owned())
    };
    let nodes = reads
        .node_execs_v2(&run.id)
        .await
        .map_err(|error| IpcError::internal(format!("读取节点尝试失败：{error}")))?;
    let node_items: Vec<Value> = nodes
        .iter()
        .map(|node| {
            json!({
                "node_run_id": node.id,
                "node_id": node.node_id,
                "type": node_type(&node.node_id),
                "status": node.status,
                "attempt": node.attempt,
                "execution_key": node.execution_key,
                "session_id": node.session_id,
                "started_at": node.started_at,
                "finished_at": node.finished_at,
                "next_attempt_at": node.next_attempt_at,
                "error": node.error,
                "result_summary": node.output_json.as_deref().map(summarize_result),
            })
        })
        .collect();
    value["nodes"] = Value::Array(node_items);
    let approvals = reads
        .approvals_v2(&run.id)
        .await
        .map_err(|error| IpcError::internal(format!("读取人工确认失败：{error}")))?;
    value["approvals"] = Value::Array(
        approvals
            .iter()
            .map(|item| {
                json!({
                    "id": item.id,
                    "node_id": item.node_id,
                    "node_title": node_title(&item.node_id),
                    "status": item.status,
                    "version": item.version,
                    "requested_at": item.requested_at,
                    "decided_at": item.decided_at,
                    "decision": item.decision,
                    "note": item.note,
                    "rework_target": item.rework_target,
                })
            })
            .collect(),
    );
    let artifacts = reads
        .artifacts_v2(&run.id)
        .await
        .map_err(|error| IpcError::internal(format!("读取产物失败：{error}")))?;
    value["artifacts"] = Value::Array(
        artifacts
            .iter()
            .map(|item| {
                let preview = artifact_preview(item);
                json!({
                    "id": item.id,
                    "name": item.name,
                    "kind": item.kind,
                    "size": item.size_bytes,
                    "final": item.is_final,
                    "path": item.relative_path,
                    "preview": preview,
                })
            })
            .collect(),
    );
    let mut log_entries: Vec<(i64, Value)> = Vec::new();
    if let Ok(items) = reads.trigger_logs_v2(Some(&run.workflow_id), 200).await {
        for item in items
            .into_iter()
            .filter(|item| item.run_id.as_deref() == Some(run.id.as_str()))
        {
            let (message, level) = match item.status.as_str() {
                "missed" => (
                    item.reason
                        .clone()
                        .map(|reason| format!("错过触发：{reason}"))
                        .unwrap_or_else(|| "错过触发（未补跑）".to_owned()),
                    "warning",
                ),
                "blocked" => (
                    item.reason
                        .clone()
                        .map(|reason| format!("触发未启动：{reason}"))
                        .unwrap_or_else(|| "触发未启动".to_owned()),
                    "warning",
                ),
                "duplicate" => (
                    item.reason
                        .clone()
                        .unwrap_or_else(|| "重复触发已忽略".to_owned()),
                    "warning",
                ),
                _ => ("命中入口并入队".to_owned(), "info"),
            };
            log_entries.push((
                item.created_at,
                json!({ "at": item.created_at, "message": message, "level": level }),
            ));
        }
    }
    log_entries.push((
        run.created_at,
        json!({
            "at": run.created_at,
            "message": if run.run_kind == "test" { "创建测试运行并入队" } else { "创建正式运行并入队" },
            "level": "info",
        }),
    ));
    if let Some(started_at) = run.started_at {
        log_entries.push((
            started_at,
            json!({ "at": started_at, "message": "调度器领取运行并开始执行", "level": "info" }),
        ));
    }
    for node in &nodes {
        let title = node_title(&node.node_id);
        if let Some(started_at) = node.started_at {
            log_entries.push((
                started_at,
                json!({
                    "at": started_at,
                    "message": format!("节点「{title}」开始执行（第 {} 次尝试）", node.attempt),
                    "level": "info",
                }),
            ));
        }
        let (message, level) = match node.status.as_str() {
            "succeeded" => (format!("节点「{title}」执行成功"), "info"),
            "failed" => (
                format!(
                    "节点「{title}」执行失败：{}",
                    node.error.clone().unwrap_or_else(|| "未知原因".to_owned())
                ),
                "error",
            ),
            "retrying" => (
                format!(
                    "节点「{title}」失败，将在稍后重试：{}",
                    node.error.clone().unwrap_or_else(|| "未知原因".to_owned())
                ),
                "warning",
            ),
            "cancelled" => (format!("节点「{title}」已取消"), "warning"),
            "waiting_approval" => (format!("节点「{title}」等待人工确认"), "info"),
            "running" => (format!("节点「{title}」执行中"), "info"),
            other => (format!("节点「{title}」状态：{other}"), "info"),
        };
        if let Some(finished_at) = node.finished_at.or(node.started_at) {
            log_entries.push((
                finished_at,
                json!({ "at": finished_at, "message": message, "level": level }),
            ));
        }
    }
    for approval in &approvals {
        let title = node_title(&approval.node_id);
        log_entries.push((
            approval.requested_at,
            json!({
                "at": approval.requested_at,
                "message": format!("创建人工确认待办：{title}"),
                "level": "info",
            }),
        ));
        if let Some(decided_at) = approval.decided_at {
            let decision_label = match approval.status.as_str() {
                "approved" => "通过",
                "reworked" => "打回修改",
                "rejected" => "终止",
                "expired" => "超时关闭",
                other => other,
            };
            let note = approval
                .note
                .as_deref()
                .map(|text| format!("（{text}）"))
                .unwrap_or_default();
            log_entries.push((
                decided_at,
                json!({
                    "at": decided_at,
                    "message": format!("人工确认待办已{decision_label}{note}"),
                    "level": "info",
                }),
            ));
        }
    }
    if run.cleanup_state != "none" {
        let cleanup_at = run.finished_at.unwrap_or(run.created_at);
        let (message, level) = match run.cleanup_state.as_str() {
            "cleaned" => ("测试临时工作树已回收", "info"),
            "discarded" => ("受管工作树与运行分支已丢弃", "info"),
            "merged" => ("受管工作树已合并到基线", "info"),
            "failed" => ("受管工作树清理失败，可重试清理", "error"),
            "active" => ("并行运行工作树保留待合并或丢弃", "info"),
            other => (other, "info"),
        };
        log_entries.push((
            cleanup_at,
            json!({ "at": cleanup_at, "message": message, "level": level }),
        ));
    }
    if let Some(finished_at) = run.finished_at {
        let (message, level) = match run.status.as_str() {
            "succeeded" => ("运行成功完成".to_owned(), "info"),
            "rejected" => ("运行已否决并终止".to_owned(), "warning"),
            "cancelled" => ("运行已取消".to_owned(), "warning"),
            "failed" => (
                format!(
                    "运行失败：{}",
                    run.error.clone().unwrap_or_else(|| "未知原因".to_owned())
                ),
                "error",
            ),
            other => (format!("运行结束：{other}"), "info"),
        };
        log_entries.push((
            finished_at,
            json!({ "at": finished_at, "message": message, "level": level }),
        ));
    }
    log_entries.sort_by_key(|(at, _)| *at);
    let logs: Vec<Value> = log_entries.into_iter().map(|(_, value)| value).collect();
    value["logs"] = Value::Array(logs);
    Ok(value)
}

fn detail_json(workflow: &WorkflowRecord) -> Result<Value, IpcError> {
    let definition: Value = serde_json::from_str(&workflow.definition)
        .map_err(|error| IpcError::internal(format!("定义快照损坏：{error}")))?;
    let mut value = summary_json(workflow);
    value["definition"] = definition;
    value["definition_hash"] = Value::String(definition_hash(&value["definition"]));
    Ok(value)
}

fn workflow_not_found(workflow_id: &str) -> IpcError {
    IpcError::invalid_value(format!("工作流不存在（{workflow_id}）；已刷新工作流列表"))
        .with_business_code(BusinessCode::WorkflowNotFound)
}

fn workflow_version_conflict() -> IpcError {
    IpcError::invalid_value("工作流定义版本冲突（expected_version 不匹配）；请刷新后重试")
        .with_business_code(BusinessCode::WorkflowVersionConflict)
}

fn workflow_run_active(runs: u64) -> IpcError {
    IpcError::invalid_value(format!("工作流仍有 {runs} 个活动运行；请先取消或等待完成"))
        .with_business_code(BusinessCode::WorkflowRunActive)
}

fn workflow_run_not_found(run_id: &str) -> IpcError {
    IpcError::invalid_value(format!("工作流运行不存在（{run_id}）"))
        .with_business_code(BusinessCode::WorkflowRunNotFound)
}

fn workflow_run_not_active(run_id: &str) -> IpcError {
    IpcError::invalid_value(format!("工作流运行不在活动状态（{run_id}）"))
        .with_business_code(BusinessCode::WorkflowRunNotActive)
}

// 事件类型引用保持编译期覆盖（workflow.* 精确子类型由引擎发射）。
#[allow(dead_code)]
const _EVENT_TYPES: [EventType; 9] = [
    EventType::WorkflowStarted,
    EventType::WorkflowNodeStarted,
    EventType::WorkflowNodeCompleted,
    EventType::WorkflowNodeFailed,
    EventType::WorkflowNodeCancelled,
    EventType::WorkflowNodeSkipped,
    EventType::WorkflowCompleted,
    EventType::WorkflowFailed,
    EventType::WorkflowCancelled,
];

#[allow(dead_code)]
fn _definition_error_is_used(error: DefinitionError) -> IpcError {
    definition_error(error)
}
