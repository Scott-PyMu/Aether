//! 模型与供应商配置命令后端（M3-11；ADR-010 决策 3/4；设计 D3/D7/D10）。
//!
//! 覆盖 D7 命令面供应商族：
//! - `providers_list`：供应商 + 模型清单（`api_key_ref` 引用呈现；**不含 `api_key` 本体**）；
//! - `provider_create` / `provider_update` / `provider_delete` / `provider_toggle`：
//!   供应商增改删与启停（内置不可删：`builtin_provider_undeletable`）；
//! - `provider_model_add` / `provider_model_toggle`：模型增改与启停（无删除命令）。
//!
//! 密钥写入路径（ADR-010 决策 3，D10）：表单 `api_key` 明文仅经本地 IPC 传输，核心经
//! [`aether_security::SecretStore`]（OS 凭据库；A3 降级走加密文件，M1-07 口径）写入
//! `keychain://aether/provider/<provider_id>`，命令响应只返回/落库 `api_key_ref`；
//! `api_key` 本体不落库、不进响应/日志/诊断包/导出（本模块不把明文写入任何 tracing 字段）。
//!
//! 单写者约束（AGENTS §2.4）：全部写路径经单写队列（[`WriteQueue::execute`]）。
//! 写命令的事务实现见 `aether_store::ops`（本层不复刻 SQL）。

use std::collections::BTreeMap;
use std::future::Future;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use aether_security::{KeychainRef, SecretStore, SecretValue};
use aether_store::{
    ProviderModelRecord, ProviderRecord, ReadPool, StoreCommand, StoreError, StoreOutcome,
    WriteQueue,
};
use serde_json::{json, Value};

use crate::ipc::dto::{
    ProviderCreateRequest, ProviderDeleteRequest, ProviderModelAddRequest,
    ProviderModelToggleRequest, ProviderModelsFetchRequest, ProviderTestRequest,
    ProviderToggleRequest, ProviderUpdateRequest, ProvidersListRequest,
};
use crate::ipc::error::IpcError;
use crate::provider_connectivity;

/// 供应商命令硬超时（本地存储写 + keyring 调用；无网络路径）。
pub const PROVIDER_COMMAND_TIMEOUT: Duration = Duration::from_secs(10);
/// 网络类供应商命令硬超时（M7-06：HTTP 总超时 10s + 前置读取/落库余量；
/// 超时值按常量级调参登记，AGENTS §3）。
pub const PROVIDER_NETWORK_COMMAND_TIMEOUT: Duration = Duration::from_secs(25);

/// 降级加密文件路径（A3；正常路径不创建：仅 keyring 不可用且提供口令时挂载）。
pub const SECRETS_FILE_NAME: &str = "secrets.enc";
/// 降级口令环境钩子（P0 无口令 UI；测试/演练专用，登记于 M3-11 证据）。
///
/// 未设置时：keyring 不可用 → 安全存储不挂载，密钥字段命令返回 `internal` 诊断
/// （ADR-010 §6-2：不得明文落库；配置页其余功能可用）。
pub const SECRETS_PASSPHRASE_ENV: &str = "AETHER_SECRETS_PASSPHRASE";

/// 供应商密钥引用命名空间：`keychain://aether/provider/<provider_id>`（ADR-010 决策 3）。
pub fn provider_key_ref(provider_id: &str) -> Result<KeychainRef, IpcError> {
    KeychainRef::new("provider", provider_id)
        .map_err(|error| IpcError::internal(format!("供应商密钥引用生成失败：{error}")))
}

/// 供应商密钥引用 URI（响应/落库用的 `api_key_ref` 形态）。
pub fn provider_key_ref_uri(provider_id: &str) -> Result<String, IpcError> {
    Ok(provider_key_ref(provider_id)?.to_uri())
}

/// 启动时选择密钥存储（D10/A3）：keyring 自检通过 → OS 凭据库；否则在提供降级口令
/// （[`SECRETS_PASSPHRASE_ENV`]）时挂载 A3 加密文件；两者皆不可用 → `None`
/// （密钥字段命令回诊断错误，明文不落库）。
pub fn boot_secret_store(data_dir: &Path) -> Option<Arc<dyn SecretStore>> {
    let keyring = aether_security::KeyringStore::new();
    if aether_security::self_check(&keyring).is_ok() {
        tracing::info!("安全存储已挂载：OS 凭据库（供应商密钥写入路径，D10）");
        return Some(Arc::new(keyring));
    }
    let passphrase = std::env::var(SECRETS_PASSPHRASE_ENV)
        .ok()
        .filter(|value| !value.is_empty())?;
    let file = aether_security::EncryptedFileStore::open_or_create(
        &data_dir.join(SECRETS_FILE_NAME),
        &SecretValue::new(passphrase),
        aether_security::FileCryptoParams::a3(),
    )
    .ok()?;
    if aether_security::self_check(&file).is_ok() {
        tracing::info!("安全存储已挂载：A3 降级加密文件（供应商密钥写入路径）");
        Some(Arc::new(file))
    } else {
        tracing::warn!("A3 降级加密文件自检失败：供应商密钥字段命令回诊断错误（不落库）");
        None
    }
}

/// 供应商命令执行体（由 [`crate::session_backend::SessionBackend`] 持有并转发）。
pub struct ProviderControl {
    reads: ReadPool,
    write: WriteQueue,
    /// 密钥存储（`None` = keyring 不可用且 A3 降级不可用：密钥字段命令回诊断错误）。
    secrets: Option<Arc<dyn SecretStore>>,
    handle: tokio::runtime::Handle,
    timeout: Duration,
    /// 连通性测试超时（连接/总；缺省 = ADR-024 A-5 常量；测试可注入短超时）。
    network_connect_timeout: Duration,
    network_total_timeout: Duration,
}

impl ProviderControl {
    pub fn new(
        reads: ReadPool,
        write: WriteQueue,
        secrets: Option<Arc<dyn SecretStore>>,
        handle: tokio::runtime::Handle,
    ) -> Self {
        Self {
            reads,
            write,
            secrets,
            handle,
            timeout: PROVIDER_COMMAND_TIMEOUT,
            network_connect_timeout: provider_connectivity::PROVIDER_HTTP_CONNECT_TIMEOUT,
            network_total_timeout: provider_connectivity::PROVIDER_HTTP_TOTAL_TIMEOUT,
        }
    }

    /// 覆盖命令超时（测试/故障注入）。
    #[must_use]
    pub fn with_timeout(mut self, timeout: Duration) -> Self {
        self.timeout = timeout;
        self
    }

    /// 覆盖连通性测试超时（测试/故障注入；生产常量见 ADR-024 A-5）。
    #[must_use]
    pub fn with_network_timeouts(mut self, connect: Duration, total: Duration) -> Self {
        self.network_connect_timeout = connect;
        self.network_total_timeout = total;
        self
    }

    /// 网络类命令的桥接超时（HTTP 总超时 + 前置读取/落库余量）。
    fn network_command_timeout(&self) -> Duration {
        self.network_total_timeout + Duration::from_secs(15)
    }

    /// 同步桥接：spawn 到核心运行时并等待（与 `SessionBackend::call` 同口径）。
    fn call<T, F>(&self, future: F) -> Result<T, IpcError>
    where
        T: Send + 'static,
        F: Future<Output = Result<T, IpcError>> + Send + 'static,
    {
        self.call_with_timeout(self.timeout, future)
    }

    /// 带显式超时的同步桥接（M7-06：网络命令用 [`PROVIDER_NETWORK_COMMAND_TIMEOUT`]）。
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
                "供应商命令超时（>{timeout:?}，核心未在预算内返回）"
            ))
        })?
    }

    /// `providers_list`：供应商 + 模型清单（按 `created_at` 升序）。
    pub fn providers_list(&self, _request: &ProvidersListRequest) -> Result<Value, IpcError> {
        let reads = self.reads.clone();
        self.call(async move {
            let providers = reads
                .providers()
                .await
                .map_err(|error| IpcError::internal(format!("供应商清单读取失败：{error}")))?;
            let models = reads
                .provider_models()
                .await
                .map_err(|error| IpcError::internal(format!("供应商模型读取失败：{error}")))?;
            let items: Vec<Value> = providers
                .iter()
                .map(|provider| {
                    let own: Vec<ProviderModelRecord> = models
                        .iter()
                        .filter(|model| model.provider_id == provider.id)
                        .cloned()
                        .collect();
                    provider_json(provider, &own)
                })
                .collect();
            Ok(json!({ "providers": items }))
        })
    }

    /// `provider_create`：新建供应商（`api_key` 非空 → 写密钥 → `api_key_ref`）。
    pub fn provider_create(&self, request: &ProviderCreateRequest) -> Result<Value, IpcError> {
        let write = self.write.clone();
        let secrets = self.secrets.clone();
        let id = ulid::Ulid::new().to_string();
        let name = request.name.clone();
        let provider_type = request.provider_type;
        let base_url = normalize_base_url(request.base_url.as_deref());
        // ADR-041：`opencode` 只接受根 URL，端点按类型模板派生并固化（忽略请求里的 endpoints）。
        let endpoints = {
            use crate::ipc::dto::ProviderType;
            match request.provider_type {
                ProviderType::Opencode => {
                    endpoints_json(Some(&opencode_endpoints_map(base_url.as_deref())))?
                }
                _ => endpoints_json(request.endpoints.as_ref())?,
            }
        };
        let api_key = request.api_key.clone();
        let enabled = request.enabled;
        self.call(async move {
            // 密钥先写（失败 → 命令整体失败、不落库，ADR-010 附录 B.1）。
            let api_key_ref = match api_key.as_deref() {
                Some(value) if !value.is_empty() => {
                    let store = secrets.as_ref().ok_or_else(secrets_unavailable)?;
                    let reference = provider_key_ref(&id)?;
                    store
                        .set(&reference, &SecretValue::new(value))
                        .map_err(|error| {
                            IpcError::internal(format!("供应商密钥写入失败：{error}"))
                        })?;
                    Some(reference.to_uri())
                }
                _ => None,
            };
            let now = now_ms();
            let provider = ProviderRecord {
                id: id.clone(),
                name,
                provider_type: provider_type_str(provider_type).to_owned(),
                base_url,
                endpoints,
                api_key_ref: api_key_ref.clone(),
                enabled,
                is_builtin: false,
                created_at: now,
                updated_at: now,
            };
            let outcome = write
                .execute(StoreCommand::InsertProvider {
                    provider: provider.clone(),
                })
                .await;
            match outcome {
                Ok(StoreOutcome::Applied { .. }) => Ok(provider_json(&provider, &[])),
                Ok(other) => {
                    // 落库未按预期成功：回滚已写密钥（尽力而为），不泄露明文。
                    rollback_secret(secrets.as_ref(), &id, api_key_ref.is_some());
                    Err(IpcError::internal(format!(
                        "供应商落库返回了非预期结果：{other:?}"
                    )))
                }
                Err(error) => {
                    rollback_secret(secrets.as_ref(), &id, api_key_ref.is_some());
                    Err(IpcError::internal(format!("供应商落库失败：{error}")))
                }
            }
        })
    }

    /// `provider_update`：整体更新（`type` 不可改；`api_key` 三态；`base_url`
    /// 缺省=不变、空串=清除）。
    pub fn provider_update(&self, request: &ProviderUpdateRequest) -> Result<Value, IpcError> {
        let reads = self.reads.clone();
        let write = self.write.clone();
        let secrets = self.secrets.clone();
        let id = request.id.clone();
        let name = request.name.clone();
        let base_url = request.base_url.clone();
        let endpoints = request.endpoints.clone();
        let api_key = request.api_key.clone();
        let enabled = request.enabled;
        self.call(async move {
            let existing = reads
                .provider(&id)
                .await
                .map_err(|error| IpcError::internal(format!("供应商读取失败：{error}")))?
                .ok_or_else(|| IpcError::provider_not_found(&id))?;

            // ADR-041 D-041-8：内置 `opencode` 行禁止改名（其余内置行行为不变）。
            // 校验放在写密钥之前，避免副作用。
            if builtin_name_locked(&existing, &name) {
                return Err(IpcError::invalid_value("内置供应商名称不可修改"));
            }

            // `api_key` 三态：缺省=不变、空串=清除（含 keychain 自身命名空间条目）、
            // 非空=覆盖（明文写 keyring/A3，响应只回引用）。
            let api_key_ref = match api_key.as_deref() {
                None => existing.api_key_ref.clone(),
                Some("") => {
                    delete_own_key(secrets.as_ref(), &id, existing.api_key_ref.as_deref());
                    None
                }
                Some(value) => {
                    let store = secrets.as_ref().ok_or_else(secrets_unavailable)?;
                    let reference = provider_key_ref(&id)?;
                    store
                        .set(&reference, &SecretValue::new(value))
                        .map_err(|error| {
                            IpcError::internal(format!("供应商密钥写入失败：{error}"))
                        })?;
                    Some(reference.to_uri())
                }
            };
            // `base_url`：缺省=不变、空串=清除、非空=设置（格式已在命令层校验）。
            let base_url = match base_url {
                None => existing.base_url.clone(),
                Some(value) if value.is_empty() => None,
                Some(value) => Some(value),
            };
            // ADR-028：`endpoints` 缺省=不变；`Some(map)` = 整体替换（`{}` 清除）。
            // ADR-041：`opencode` 类型端点恒由 `base_url` 派生（UI 不暴露端点编辑）。
            let endpoints = if existing.provider_type == "opencode" {
                endpoints_json(Some(&opencode_endpoints_map(base_url.as_deref())))?
            } else {
                match endpoints.as_ref() {
                    Some(map) => endpoints_json(Some(map))?,
                    None => existing.endpoints.clone(),
                }
            };
            let updated = ProviderRecord {
                id: id.clone(),
                name,
                provider_type: existing.provider_type.clone(),
                base_url,
                endpoints,
                api_key_ref,
                enabled,
                is_builtin: existing.is_builtin,
                created_at: existing.created_at,
                updated_at: now_ms(),
            };
            let outcome = write
                .execute(StoreCommand::UpdateProvider {
                    provider: updated.clone(),
                })
                .await
                .map_err(|error| IpcError::internal(format!("供应商更新落库失败：{error}")))?;
            if let StoreOutcome::Applied { affected } = outcome {
                if affected == 0 {
                    return Err(IpcError::internal("供应商更新未影响任何行（不变量破坏）"));
                }
            }
            let models = reads
                .provider_models()
                .await
                .map_err(|error| IpcError::internal(format!("供应商模型读取失败：{error}")))?
                .into_iter()
                .filter(|model| model.provider_id == id)
                .collect::<Vec<_>>();
            Ok(provider_json(&updated, &models))
        })
    }

    /// `provider_delete`：删除供应商（内置硬拒绝；级联模型；keychain 删除限自身命名空间）。
    pub fn provider_delete(&self, request: &ProviderDeleteRequest) -> Result<Value, IpcError> {
        let reads = self.reads.clone();
        let write = self.write.clone();
        let secrets = self.secrets.clone();
        let id = request.id.clone();
        self.call(async move {
            let existing = reads
                .provider(&id)
                .await
                .map_err(|error| IpcError::internal(format!("供应商读取失败：{error}")))?
                .ok_or_else(|| IpcError::provider_not_found(&id))?;
            if existing.is_builtin {
                return Err(IpcError::builtin_provider_undeletable(&id));
            }
            let outcome = write
                .execute(StoreCommand::DeleteProvider { id: id.clone() })
                .await
                .map_err(|error| IpcError::internal(format!("供应商删除落库失败：{error}")))?;
            let deleted = match outcome {
                StoreOutcome::Applied { affected } => affected > 0,
                other => {
                    return Err(IpcError::internal(format!(
                        "供应商删除返回了非预期结果：{other:?}"
                    )))
                }
            };
            // keychain 条目删除规则（ADR-010 决策 3）：仅当 `api_key_ref` 命中自身
            // 命名空间才删除；共享/自定义引用不删；不可用/不存在 → 忽略 + 诊断，不阻断。
            delete_own_key(secrets.as_ref(), &id, existing.api_key_ref.as_deref());
            Ok(json!({ "deleted": deleted }))
        })
    }

    /// `provider_toggle`：快速启用/停用（内置可停用）。
    pub fn provider_toggle(&self, request: &ProviderToggleRequest) -> Result<Value, IpcError> {
        let reads = self.reads.clone();
        let write = self.write.clone();
        let id = request.id.clone();
        let enabled = request.enabled;
        self.call(async move {
            let existing = reads
                .provider(&id)
                .await
                .map_err(|error| IpcError::internal(format!("供应商读取失败：{error}")))?
                .ok_or_else(|| IpcError::provider_not_found(&id))?;
            let outcome = write
                .execute(StoreCommand::SetProviderEnabled {
                    id: id.clone(),
                    enabled,
                    updated_at: now_ms(),
                })
                .await
                .map_err(|error| IpcError::internal(format!("供应商启停落库失败：{error}")))?;
            if let StoreOutcome::Applied { affected } = outcome {
                if affected == 0 {
                    return Err(IpcError::internal("供应商启停未影响任何行（不变量破坏）"));
                }
            }
            Ok(json!({ "id": existing.id, "enabled": enabled }))
        })
    }

    /// `provider_model_add`：新增模型（默认启用）；M7-06/ADR-024 §2.1-4 起**幂等
    /// upsert**——已存在 `(provider_id, model_id)` 仅刷新 `display_name`（不重复报错）。
    pub fn provider_model_add(&self, request: &ProviderModelAddRequest) -> Result<Value, IpcError> {
        let reads = self.reads.clone();
        let write = self.write.clone();
        let provider_id = request.provider_id.clone();
        let model_id = request.model_id.clone();
        let display_name = request.display_name.clone();
        self.call(async move {
            reads
                .provider(&provider_id)
                .await
                .map_err(|error| IpcError::internal(format!("供应商读取失败：{error}")))?
                .ok_or_else(|| IpcError::provider_not_found(&provider_id))?;
            // 幂等 upsert 已存在分支（ADR-024 DoD7「`provider_model_add` 幂等」）：
            // 仅刷新 display_name（enabled/created_at 不变）。
            if let Some(existing) = reads
                .provider_model(&provider_id, &model_id)
                .await
                .map_err(|error| IpcError::internal(format!("供应商模型读取失败：{error}")))?
            {
                if existing.display_name != display_name {
                    let outcome = write
                        .execute(StoreCommand::RefreshProviderModelDisplayName {
                            provider_id: provider_id.clone(),
                            model_id: model_id.clone(),
                            display_name: display_name.clone(),
                        })
                        .await
                        .map_err(|error| {
                            IpcError::internal(format!("模型刷新落库失败：{error}"))
                        })?;
                    if let StoreOutcome::Applied { affected } = outcome {
                        if affected == 0 {
                            return Err(IpcError::internal("模型刷新未影响任何行（不变量破坏）"));
                        }
                    }
                }
                return Ok(json!({
                    "id": existing.id,
                    "model_id": model_id,
                    "display_name": display_name,
                    "enabled": existing.enabled,
                    "refreshed": true,
                }));
            }
            let model = ProviderModelRecord {
                id: ulid::Ulid::new().to_string(),
                provider_id: provider_id.clone(),
                model_id: model_id.clone(),
                display_name,
                enabled: true,
                created_at: now_ms(),
                capabilities: Vec::new(),
            };
            let outcome = write
                .execute(StoreCommand::InsertProviderModel {
                    model: model.clone(),
                })
                .await;
            match outcome {
                Ok(StoreOutcome::Applied { affected }) if affected > 0 => Ok(json!({
                    "id": model.id,
                    "model_id": model.model_id,
                    "display_name": model.display_name,
                    "enabled": model.enabled,
                    "refreshed": false,
                })),
                Ok(other) => Err(IpcError::internal(format!(
                    "供应商模型落库返回了非预期结果：{other:?}"
                ))),
                // 并发竞争（读后写窗口）：独立写入者已插入 → 退化为刷新分支（幂等）。
                Err(StoreError::DuplicateProviderModel { .. }) => Ok(json!({
                    "model_id": model_id,
                    "display_name": model.display_name,
                    "refreshed": true,
                })),
                Err(error) => Err(IpcError::internal(format!("供应商模型落库失败：{error}"))),
            }
        })
    }

    /// `provider_model_toggle`：模型启用/停用（不存在 → `provider_model_not_found`）。
    pub fn provider_model_toggle(
        &self,
        request: &ProviderModelToggleRequest,
    ) -> Result<Value, IpcError> {
        let reads = self.reads.clone();
        let write = self.write.clone();
        let provider_id = request.provider_id.clone();
        let model_id = request.model_id.clone();
        let enabled = request.enabled;
        self.call(async move {
            reads
                .provider(&provider_id)
                .await
                .map_err(|error| IpcError::internal(format!("供应商读取失败：{error}")))?
                .ok_or_else(|| IpcError::provider_not_found(&provider_id))?;
            reads
                .provider_model(&provider_id, &model_id)
                .await
                .map_err(|error| IpcError::internal(format!("供应商模型读取失败：{error}")))?
                .ok_or_else(|| IpcError::provider_model_not_found(&provider_id, &model_id))?;
            let outcome = write
                .execute(StoreCommand::SetProviderModelEnabled {
                    provider_id: provider_id.clone(),
                    model_id: model_id.clone(),
                    enabled,
                })
                .await
                .map_err(|error| IpcError::internal(format!("模型启停落库失败：{error}")))?;
            if let StoreOutcome::Applied { affected } = outcome {
                if affected == 0 {
                    return Err(IpcError::internal("模型启停未影响任何行（不变量破坏）"));
                }
            }
            Ok(json!({
                "provider_id": provider_id,
                "model_id": model_id,
                "enabled": enabled,
            }))
        })
    }

    /// `provider_test`（M7-06/ADR-024 §2.1-3）：真实连通性测试。
    ///
    /// 前置：`api_key_ref` 存在且可读（缺失/不可读 → `invalid_value`，field=`api_key_ref`，
    /// **不发任何请求**）；请求经 [`crate::provider_connectivity`]（总超时 10s / 连接 5s）。
    pub fn provider_test(&self, request: &ProviderTestRequest) -> Result<Value, IpcError> {
        let reads = self.reads.clone();
        let secrets = self.secrets.clone();
        let provider_id = request.provider_id.clone();
        let draft_api_key = request.api_key.clone();
        let connect_timeout = self.network_connect_timeout;
        let total_timeout = self.network_total_timeout;
        self.call_with_timeout(self.network_command_timeout(), async move {
            let context =
                resolve_network_context(&reads, &secrets, &provider_id, draft_api_key.as_deref())
                    .await?;
            let outcome = run_connectivity(context, connect_timeout, total_timeout).await?;
            Ok(json!({
                "provider_id": provider_id,
                "ok": true,
                "status": outcome.status,
                "latency_ms": outcome.latency_ms,
                "models_count": outcome.models.len(),
            }))
        })
    }

    /// `provider_models_fetch`（M7-06/ADR-024 §2.1-4）：从供应商获取模型并幂等 upsert。
    ///
    /// 归一化：`trim` / 空串剔除 / 去重（保序）/ 长度 ≤128（超限与重复计入 `skipped`）；
    /// 已存在 `(provider_id, model_id)` 仅刷新 `display_name`（`enabled` 不变）。
    pub fn provider_models_fetch(
        &self,
        request: &ProviderModelsFetchRequest,
    ) -> Result<Value, IpcError> {
        let reads = self.reads.clone();
        let write = self.write.clone();
        let secrets = self.secrets.clone();
        let provider_id = request.provider_id.clone();
        let draft_api_key = request.api_key.clone();
        let connect_timeout = self.network_connect_timeout;
        let total_timeout = self.network_total_timeout;
        self.call_with_timeout(self.network_command_timeout(), async move {
            let context =
                resolve_network_context(&reads, &secrets, &provider_id, draft_api_key.as_deref())
                    .await?;
            let outcome = run_connectivity(context, connect_timeout, total_timeout).await?;
            let fetched = outcome.models;
            let existing: std::collections::HashMap<String, ProviderModelRecord> = reads
                .provider_models()
                .await
                .map_err(|error| IpcError::internal(format!("供应商模型读取失败：{error}")))?
                .into_iter()
                .filter(|model| model.provider_id == provider_id)
                .map(|model| (model.model_id.clone(), model))
                .collect();
            let mut added = 0usize;
            let mut refreshed = 0usize;
            for model_id in &fetched {
                if let Some(record) = existing.get(model_id) {
                    if record.display_name != *model_id {
                        let outcome = write
                            .execute(StoreCommand::RefreshProviderModelDisplayName {
                                provider_id: provider_id.clone(),
                                model_id: model_id.clone(),
                                display_name: model_id.clone(),
                            })
                            .await
                            .map_err(|error| {
                                IpcError::internal(format!("模型刷新落库失败：{error}"))
                            })?;
                        if let StoreOutcome::Applied { affected } = outcome {
                            if affected == 0 {
                                return Err(IpcError::internal(
                                    "模型刷新未影响任何行（不变量破坏）",
                                ));
                            }
                        }
                    }
                    refreshed += 1;
                    continue;
                }
                let model = ProviderModelRecord {
                    id: ulid::Ulid::new().to_string(),
                    provider_id: provider_id.clone(),
                    model_id: model_id.clone(),
                    display_name: model_id.clone(),
                    enabled: true,
                    created_at: now_ms(),
                    capabilities: Vec::new(),
                };
                match write
                    .execute(StoreCommand::InsertProviderModel { model })
                    .await
                {
                    Ok(StoreOutcome::Applied { affected }) if affected > 0 => added += 1,
                    Ok(other) => {
                        return Err(IpcError::internal(format!(
                            "模型落库返回了非预期结果：{other:?}"
                        )))
                    }
                    // 并发竞争：独立写入者已插入 → 计刷新（幂等）。
                    Err(StoreError::DuplicateProviderModel { .. }) => refreshed += 1,
                    Err(error) => return Err(IpcError::internal(format!("模型落库失败：{error}"))),
                }
            }
            Ok(json!({
                "provider_id": provider_id,
                "ok": true,
                "status": outcome.status,
                "latency_ms": outcome.latency_ms,
                "fetched": fetched.len(),
                "added": added,
                "refreshed": refreshed,
                "models": fetched,
            }))
        })
    }
}

/// 网络命令上下文（已解析密钥值；只驻留本次调用内存，不落盘/不日志）。
struct NetworkContext {
    provider_type: String,
    base_url: Option<String>,
    api_key: String,
}

/// 前置解析：供应商 → 密钥值（草稿密钥优先；否则 `api_key_ref` 存在且可读）。
///
/// 草稿密钥来自表单输入（尚未保存），仅驻留本次请求内存，不写 keychain / 落库。
/// 无草稿且引用缺失/不可读 → `invalid_value`（field=`api_key_ref`；**不发任何请求**，
/// ADR-024 §2.1-2）。
async fn resolve_network_context(
    reads: &ReadPool,
    secrets: &Option<Arc<dyn SecretStore>>,
    provider_id: &str,
    draft_api_key: Option<&str>,
) -> Result<NetworkContext, IpcError> {
    let provider = reads
        .provider(provider_id)
        .await
        .map_err(|error| IpcError::internal(format!("供应商读取失败：{error}")))?
        .ok_or_else(|| IpcError::provider_not_found(provider_id))?;
    // 表单草稿密钥优先：用户「输入即可测试/获取模型」，无需先保存。
    let api_key = match draft_api_key.filter(|value| !value.is_empty()) {
        Some(value) => value.to_owned(),
        None => {
            let api_key_ref = provider
                .api_key_ref
                .clone()
                .filter(|reference| !reference.is_empty())
                .ok_or_else(|| {
                    IpcError::at_field(
                        crate::ipc::error::IpcErrorCode::InvalidValue,
                        "api_key_ref",
                        format!(
                            "供应商 {provider_id} 未配置密钥；请先配置 API Key 后重试（不发任何请求）"
                        ),
                    )
                })?;
            let reference = KeychainRef::parse(&api_key_ref).map_err(|error| {
                IpcError::at_field(
                    crate::ipc::error::IpcErrorCode::InvalidValue,
                    "api_key_ref",
                    format!("密钥引用不可用（{error}）；请重新配置 API Key"),
                )
            })?;
            let store = secrets.clone().ok_or_else(|| {
                IpcError::at_field(
                    crate::ipc::error::IpcErrorCode::InvalidValue,
                    "api_key_ref",
                    secrets_unavailable().message,
                )
            })?;
            // 密钥读取为阻塞调用（OS 凭据库 / 加密文件）→ spawn_blocking；错误不回显引用细节。
            tokio::task::spawn_blocking(move || store.get(&reference))
                .await
                .map_err(|error| IpcError::internal(format!("密钥读取任务失败：{error}")))?
                .map_err(|_| {
                    IpcError::at_field(
                        crate::ipc::error::IpcErrorCode::InvalidValue,
                        "api_key_ref",
                        "密钥不可读（凭据库条目缺失或不可用）；请重新配置 API Key",
                    )
                })?
                .expose()
                .to_owned()
        }
    };
    Ok(NetworkContext {
        provider_type: provider.provider_type,
        base_url: provider.base_url,
        api_key,
    })
}

/// 发起连通性测试（HTTP 为阻塞调用 → `spawn_blocking`；密钥值只驻留本任务内存）。
async fn run_connectivity(
    context: NetworkContext,
    connect_timeout: Duration,
    total_timeout: Duration,
) -> Result<provider_connectivity::ConnectivityOutcome, IpcError> {
    tokio::task::spawn_blocking(move || {
        provider_connectivity::test_connection_with_timeouts(
            &context.provider_type,
            context.base_url.as_deref(),
            &context.api_key,
            connect_timeout,
            total_timeout,
        )
    })
    .await
    .map_err(|error| IpcError::internal(format!("连通性测试任务失败：{error}")))?
}

/// 供应商类型枚举 → 落库字符串（snake_case，与 ADR-010 附录 A 注释一致）。
fn provider_type_str(provider_type: crate::ipc::dto::ProviderType) -> &'static str {
    use crate::ipc::dto::ProviderType;
    match provider_type {
        ProviderType::Anthropic => "anthropic",
        ProviderType::Openai => "openai",
        ProviderType::Deepseek => "deepseek",
        ProviderType::Google => "google",
        ProviderType::Custom => "custom",
        ProviderType::Opencode => "opencode",
    }
}

/// `base_url` 缺省/空串统一为 `None`（创建路径；更新路径三态单独处理）。
fn normalize_base_url(value: Option<&str>) -> Option<String> {
    value.filter(|text| !text.is_empty()).map(str::to_owned)
}

/// 供应商清单元素形状（ADR-010 附录 B.1；**不含 `api_key` 本体**）。
fn provider_json(provider: &ProviderRecord, models: &[ProviderModelRecord]) -> Value {
    let endpoints: Value = match serde_json::from_str(&provider.endpoints) {
        Ok(value) => value,
        Err(error) => {
            tracing::warn!(
                provider_id = %provider.id,
                error = %error,
                "供应商端点 JSON 损坏：按空映射回显（不阻断清单）"
            );
            json!({})
        }
    };
    json!({
        "id": provider.id,
        "name": provider.name,
        "type": provider.provider_type,
        "base_url": provider.base_url,
        "endpoints": endpoints,
        "api_key_ref": provider.api_key_ref,
        "enabled": provider.enabled,
        "is_builtin": provider.is_builtin,
        "created_at": provider.created_at,
        "updated_at": provider.updated_at,
        "models": models.iter().map(model_json).collect::<Vec<_>>(),
    })
}

/// ADR-041：OpenCode Go 默认根 URL（`base_url` 缺省时使用）。
pub(crate) const OPENCODE_DEFAULT_BASE: &str = "https://opencode.ai/inference/go";

/// ADR-041：OpenCode 网关端点模板（根 URL → 三种协议 + `dsh` 传输别名）。
///
/// `dsh` 不是厂商协议，而是 DSH 适配器的传输绑定（`openai-completions`）；
/// 实现上显式登记为别名，避免解析器出现只对某类型生效的隐藏分支。
fn opencode_endpoints_map(base_url: Option<&str>) -> BTreeMap<String, String> {
    let base = opencode_root(base_url.unwrap_or(OPENCODE_DEFAULT_BASE));
    BTreeMap::from([
        ("anthropic".to_owned(), format!("{base}/anthropic")),
        ("openai".to_owned(), format!("{base}/openai/v1")),
        ("google".to_owned(), format!("{base}/google/v1beta")),
        ("dsh".to_owned(), format!("{base}/openai/v1")),
    ])
}

/// ADR-041 D-041-8：内置 `opencode` 行禁止改名（其余内置行行为不变）。
fn builtin_name_locked(existing: &ProviderRecord, new_name: &str) -> bool {
    existing.is_builtin && existing.provider_type == "opencode" && new_name != existing.name
}

/// ADR-041：OpenCode 根 URL 归一化（去尾部 `/`；容忍误填的 `/v1` 后缀）。
fn opencode_root(base_url: &str) -> &str {
    let trimmed = base_url.trim().trim_end_matches('/');
    trimmed.strip_suffix("/v1").unwrap_or(trimmed)
}

/// ADR-028：端点映射 → 持久化 JSON（`None`/空 = `{}`）。
fn endpoints_json(endpoints: Option<&BTreeMap<String, String>>) -> Result<String, IpcError> {
    match endpoints {
        Some(map) if !map.is_empty() => serde_json::to_string(map)
            .map_err(|error| IpcError::internal(format!("供应商端点序列化失败：{error}"))),
        _ => Ok("{}".to_owned()),
    }
}

/// 模型清单元素形状（ADR-010 附录 B.1）。
fn model_json(model: &ProviderModelRecord) -> Value {
    json!({
        "id": model.id,
        "model_id": model.model_id,
        "display_name": model.display_name,
        "enabled": model.enabled,
        "capabilities": model.capabilities,
    })
}

/// 密钥存储未挂载（keyring 不可用且 A3 降级不可用；ADR-010 §6-2：不得明文落库）。
fn secrets_unavailable() -> IpcError {
    IpcError::internal(
        "安全存储不可用（OS 凭据库自检失败且未配置 A3 降级口令）；密钥不可写入、不得明文落库（D10）",
    )
}

/// 删除自身命名空间的 keychain 条目（仅当既有引用等于 `keychain://aether/provider/<id>`）。
///
/// 不可用/条目不存在 → 忽略并记诊断，**不阻断**命令本体（ADR-010 决策 3）。
fn delete_own_key(
    store: Option<&Arc<dyn SecretStore>>,
    provider_id: &str,
    existing_ref: Option<&str>,
) {
    let Some(store) = store else {
        tracing::warn!(
            provider_id = %provider_id,
            "安全存储未挂载：跳过 keychain 条目清理（不阻断命令；D10 不落明文）"
        );
        return;
    };
    let Ok(own_reference) = provider_key_ref(provider_id) else {
        return;
    };
    if existing_ref != Some(own_reference.to_uri().as_str()) {
        // 自定义/共享引用不删（避免破坏其他消费者）。
        return;
    }
    match store.delete(&own_reference) {
        Ok(()) => {}
        Err(error) if error.is_not_found() => {}
        Err(error) => {
            tracing::warn!(
                provider_id = %provider_id,
                error = %error,
                "keychain 条目清理失败（忽略并继续；命令本体不受影响）"
            );
        }
    }
}

/// 创建路径回滚：落库失败后删除刚写入的密钥（尽力而为；只在确有写入时调用）。
fn rollback_secret(store: Option<&Arc<dyn SecretStore>>, provider_id: &str, wrote: bool) {
    if !wrote {
        return;
    }
    let Some(store) = store else {
        return;
    };
    if let Ok(reference) = provider_key_ref(provider_id) {
        let _ = store.delete(&reference);
    }
}

fn now_ms() -> i64 {
    match std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH) {
        Ok(duration) => i64::try_from(duration.as_millis()).unwrap_or(i64::MAX),
        Err(_) => 0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn provider(provider_type: &str, name: &str, is_builtin: bool) -> ProviderRecord {
        ProviderRecord {
            id: "01J00000000000000000000T01".to_owned(),
            name: name.to_owned(),
            provider_type: provider_type.to_owned(),
            base_url: Some(OPENCODE_DEFAULT_BASE.to_owned()),
            endpoints: "{}".to_owned(),
            api_key_ref: None,
            enabled: false,
            is_builtin,
            created_at: 0,
            updated_at: 0,
        }
    }

    #[test]
    fn opencode_endpoints_are_derived_from_root() {
        let map = opencode_endpoints_map(Some("https://opencode.ai/inference/go"));
        assert_eq!(
            map.get("anthropic").map(String::as_str),
            Some("https://opencode.ai/inference/go/anthropic")
        );
        assert_eq!(
            map.get("openai").map(String::as_str),
            Some("https://opencode.ai/inference/go/openai/v1")
        );
        assert_eq!(
            map.get("google").map(String::as_str),
            Some("https://opencode.ai/inference/go/google/v1beta")
        );
        // `dsh` 是 DSH 适配器的传输绑定（openai-completions），不是厂商协议。
        assert_eq!(
            map.get("dsh").map(String::as_str),
            Some("https://opencode.ai/inference/go/openai/v1")
        );
    }

    #[test]
    fn opencode_root_tolerates_trailing_slash_and_v1() {
        let trimmed = opencode_endpoints_map(Some("https://proxy.example.com/go/"));
        assert_eq!(
            trimmed.get("anthropic").map(String::as_str),
            Some("https://proxy.example.com/go/anthropic")
        );
        let with_v1 = opencode_endpoints_map(Some("https://proxy.example.com/go/v1"));
        assert_eq!(
            with_v1.get("openai").map(String::as_str),
            Some("https://proxy.example.com/go/openai/v1")
        );
        let defaulted = opencode_endpoints_map(None);
        assert_eq!(
            defaulted.get("openai").map(String::as_str),
            Some("https://opencode.ai/inference/go/openai/v1")
        );
    }

    #[test]
    fn builtin_opencode_name_is_locked_only_for_opencode() {
        let opencode = provider("opencode", "OpenCode Go", true);
        assert!(builtin_name_locked(&opencode, "Renamed"));
        assert!(!builtin_name_locked(&opencode, "OpenCode Go"));

        // 其余内置行保持 ADR-010 现有行为（允许改名）。
        let deepseek = provider("deepseek", "DeepSeek", true);
        assert!(!builtin_name_locked(&deepseek, "Renamed"));

        // 非内置的 opencode 供应商不锁名。
        let custom = provider("opencode", "My Gateway", false);
        assert!(!builtin_name_locked(&custom, "Renamed"));
    }
}
