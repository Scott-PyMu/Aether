//! ADR-048 扩展中心 IPC 请求 DTO 与严格校验。

use std::collections::BTreeMap;

use serde::Deserialize;

use super::error::IpcError;
use super::validate::{
    self, ensure_max_chars, ensure_not_empty, is_ulid, reject_control_chars, CommandRequest,
    MAX_LABEL_CHARS, MAX_PATH_CHARS,
};

const MAX_EXTENSION_SOURCE_CHARS: usize = 4096;
const MAX_EXTENSION_ENV_ITEMS: usize = 256;
const MAX_EXTENSION_HEADER_ITEMS: usize = 64;
const MAX_EXTENSION_ARGS: usize = 256;
const MAX_EXTENSION_ARG_CHARS: usize = 4096;
const MAX_EXTENSION_VALUE_CHARS: usize = 8192;

fn validate_asset_id(value: &str, field: &str) -> Result<(), IpcError> {
    if !is_ulid(value) {
        return Err(IpcError::invalid_format(field, "必须为 26 位 ULID"));
    }
    Ok(())
}

fn validate_bot_id(value: &str) -> Result<(), IpcError> {
    validate_asset_id(value, "bot_id")
}

fn validate_hash(value: &str, field: &str) -> Result<(), IpcError> {
    if value.len() != 64 || !value.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(IpcError::invalid_format(
            field,
            "必须为 64 位十六进制 SHA-256",
        ));
    }
    Ok(())
}

fn validate_runtime_id(value: &str) -> Result<(), IpcError> {
    validate::validate_identifier(value, "runtime_id")
}

fn validate_name(value: &str, field: &str) -> Result<(), IpcError> {
    ensure_not_empty(value, field)?;
    ensure_max_chars(value, field, MAX_LABEL_CHARS)?;
    reject_control_chars(value, field, false)
}

fn validate_text_field(value: &str, field: &str, max_chars: usize) -> Result<(), IpcError> {
    ensure_max_chars(value, field, max_chars)?;
    reject_control_chars(value, field, true)
}

fn validate_path_field(value: &str, field: &str) -> Result<(), IpcError> {
    ensure_not_empty(value, field)?;
    ensure_max_chars(value, field, MAX_PATH_CHARS)?;
    reject_control_chars(value, field, false)?;
    if value.len() > MAX_EXTENSION_SOURCE_CHARS {
        return Err(IpcError::too_large(field, "来源路径过长"));
    }
    Ok(())
}

fn validate_env_map(map: &BTreeMap<String, String>, field: &str) -> Result<(), IpcError> {
    if map.len() > MAX_EXTENSION_ENV_ITEMS {
        return Err(IpcError::out_of_range(
            field,
            format!("条目数不得超过 {MAX_EXTENSION_ENV_ITEMS}"),
        ));
    }
    for (key, value) in map {
        if key.is_empty()
            || key.len() > 128
            || !key
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
        {
            return Err(IpcError::invalid_format(field, format!("非法键名 {key:?}")));
        }
        validate_text_field(value, field, MAX_EXTENSION_VALUE_CHARS)?;
    }
    Ok(())
}

fn validate_headers_map(map: &BTreeMap<String, String>, field: &str) -> Result<(), IpcError> {
    if map.len() > MAX_EXTENSION_HEADER_ITEMS {
        return Err(IpcError::out_of_range(
            field,
            format!("条目数不得超过 {MAX_EXTENSION_HEADER_ITEMS}"),
        ));
    }
    for (key, value) in map {
        if key.is_empty()
            || key.len() > 128
            || !key
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
        {
            return Err(IpcError::invalid_format(field, format!("非法 header 名 {key:?}")));
        }
        validate_text_field(value, field, MAX_EXTENSION_VALUE_CHARS)?;
    }
    Ok(())
}

fn validate_args(args: &[String]) -> Result<(), IpcError> {
    if args.len() > MAX_EXTENSION_ARGS {
        return Err(IpcError::out_of_range(
            "args",
            format!("参数个数不得超过 {MAX_EXTENSION_ARGS}"),
        ));
    }
    for arg in args {
        validate_text_field(arg, "args", MAX_EXTENSION_ARG_CHARS)?;
    }
    Ok(())
}

fn validate_url(value: &str) -> Result<(), IpcError> {
    ensure_not_empty(value, "url")?;
    ensure_max_chars(value, "url", 2048)?;
    reject_control_chars(value, "url", false)?;
    if !(value.starts_with("http://") || value.starts_with("https://")) {
        return Err(IpcError::invalid_value("url 必须以 http:// 或 https:// 开头"));
    }
    Ok(())
}

#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct ExtensionsSnapshotRequest {
    /// 过滤到指定 Bot 的绑定（可选；扩展资产列表仍返回全部）。
    #[serde(default)]
    pub bot_id: Option<String>,
    /// 兼容旧客户端的 Agent 视图过滤（可选；非绑定维度）。
    #[serde(default)]
    pub runtime_id: Option<String>,
}

impl CommandRequest for ExtensionsSnapshotRequest {
    fn validate(&self) -> Result<(), IpcError> {
        if let Some(bot_id) = &self.bot_id {
            validate_bot_id(bot_id)?;
        }
        if let Some(runtime_id) = &self.runtime_id {
            validate_runtime_id(runtime_id)?;
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct PluginInstallRequest {
    /// local / zip / git / catalog
    pub source: String,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub git_url: Option<String>,
    #[serde(default)]
    pub branch: Option<String>,
    #[serde(default)]
    pub catalog_id: Option<String>,
}

impl CommandRequest for PluginInstallRequest {
    fn validate(&self) -> Result<(), IpcError> {
        match self.source.as_str() {
            "local" | "zip" => {
                let path = self.path.as_deref().ok_or_else(|| {
                    IpcError::missing_field("path")
                })?;
                validate_path_field(path, "path")?;
            }
            "git" => {
                let url = self.git_url.as_deref().ok_or_else(|| {
                    IpcError::missing_field("git_url")
                })?;
                ensure_not_empty(url, "git_url")?;
                ensure_max_chars(url, "git_url", 2048)?;
                reject_control_chars(url, "git_url", false)?;
                if let Some(branch) = &self.branch {
                    validate_text_field(branch, "branch", 128)?;
                }
                if let Some(path) = &self.path {
                    validate_path_field(path, "path")?;
                }
            }
            "catalog" => {
                let id = self.catalog_id.as_deref().ok_or_else(|| {
                    IpcError::missing_field("catalog_id")
                })?;
                validate_text_field(id, "catalog_id", 256)?;
            }
            other => {
                return Err(IpcError::invalid_enum(
                    "source",
                    format!("未知来源 {other:?}；允许 local / zip / git / catalog"),
                ));
            }
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct SkillImportRequest {
    pub source: String,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub git_url: Option<String>,
    #[serde(default)]
    pub branch: Option<String>,
    #[serde(default)]
    pub catalog_id: Option<String>,
}

impl CommandRequest for SkillImportRequest {
    fn validate(&self) -> Result<(), IpcError> {
        let install = PluginInstallRequest {
            source: self.source.clone(),
            path: self.path.clone(),
            git_url: self.git_url.clone(),
            branch: self.branch.clone(),
            catalog_id: self.catalog_id.clone(),
        };
        install.validate()
    }
}

#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct SkillUpdateRequest {
    pub skill_id: String,
    pub expected_hash: String,
    #[serde(default)]
    pub source: Option<String>,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub git_url: Option<String>,
    #[serde(default)]
    pub branch: Option<String>,
}

impl CommandRequest for SkillUpdateRequest {
    fn validate(&self) -> Result<(), IpcError> {
        validate_asset_id(&self.skill_id, "skill_id")?;
        validate_hash(&self.expected_hash, "expected_hash")?;
        let source = self.source.as_deref().unwrap_or(if self.git_url.is_some() {
            "git"
        } else {
            "local"
        });
        match source {
            "local" | "zip" => {
                let path = self
                    .path
                    .as_deref()
                    .ok_or_else(|| IpcError::missing_field("path"))?;
                validate_path_field(path, "path")?;
            }
            "git" => {
                let url = self
                    .git_url
                    .as_deref()
                    .ok_or_else(|| IpcError::missing_field("git_url"))?;
                ensure_not_empty(url, "git_url")?;
                ensure_max_chars(url, "git_url", 2048)?;
                if let Some(branch) = &self.branch {
                    validate_text_field(branch, "branch", 128)?;
                }
                if let Some(path) = &self.path {
                    validate_path_field(path, "path")?;
                }
            }
            other => {
                return Err(IpcError::invalid_enum(
                    "source",
                    format!("未知来源 {other:?}；允许 local / zip / git"),
                ));
            }
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct McpAddRequest {
    pub name: String,
    pub transport: String,
    #[serde(default)]
    pub command: Option<String>,
    #[serde(default)]
    pub args: Option<Vec<String>>,
    #[serde(default)]
    pub env: Option<BTreeMap<String, String>>,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub headers: Option<BTreeMap<String, String>>,
}

impl CommandRequest for McpAddRequest {
    fn validate(&self) -> Result<(), IpcError> {
        validate_name(&self.name, "name")?;
        match self.transport.as_str() {
            "stdio" => {
                let command = self
                    .command
                    .as_deref()
                    .ok_or_else(|| IpcError::missing_field("command"))?;
                validate_text_field(command, "command", 1024)?;
                ensure_not_empty(command, "command")?;
                if let Some(args) = &self.args {
                    validate_args(args)?;
                }
                if let Some(env) = &self.env {
                    validate_env_map(env, "env")?;
                }
                if self.url.is_some() {
                    return Err(IpcError::invalid_value("stdio 传输不能同时提供 url"));
                }
            }
            "streamable_http" => {
                let url = self
                    .url
                    .as_deref()
                    .ok_or_else(|| IpcError::missing_field("url"))?;
                validate_url(url)?;
                if let Some(headers) = &self.headers {
                    validate_headers_map(headers, "headers")?;
                }
                if self.command.is_some() || self.args.is_some() || self.env.is_some() {
                    return Err(IpcError::invalid_value(
                        "streamable_http 传输不能同时提供 command/args/env",
                    ));
                }
            }
            other => {
                return Err(IpcError::invalid_enum(
                    "transport",
                    format!("未知传输 {other:?}；允许 stdio / streamable_http"),
                ));
            }
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct McpUpdateRequest {
    pub server_id: String,
    pub expected_hash: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub transport: Option<String>,
    #[serde(default)]
    pub command: Option<String>,
    #[serde(default)]
    pub args: Option<Vec<String>>,
    #[serde(default)]
    pub env: Option<BTreeMap<String, String>>,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub headers: Option<BTreeMap<String, String>>,
    #[serde(default)]
    pub clear_secrets: Option<Vec<String>>,
}

impl CommandRequest for McpUpdateRequest {
    fn validate(&self) -> Result<(), IpcError> {
        validate_asset_id(&self.server_id, "server_id")?;
        validate_hash(&self.expected_hash, "expected_hash")?;
        if let Some(name) = &self.name {
            validate_name(name, "name")?;
        }
        if let Some(transport) = &self.transport {
            if transport != "stdio" && transport != "streamable_http" {
                return Err(IpcError::invalid_enum(
                    "transport",
                    format!("未知传输 {transport:?}；允许 stdio / streamable_http"),
                ));
            }
        }
        if let Some(command) = &self.command {
            validate_text_field(command, "command", 1024)?;
        }
        if let Some(args) = &self.args {
            validate_args(args)?;
        }
        if let Some(env) = &self.env {
            validate_env_map(env, "env")?;
        }
        if let Some(url) = &self.url {
            validate_url(url)?;
        }
        if let Some(headers) = &self.headers {
            validate_headers_map(headers, "headers")?;
        }
        if let Some(keys) = &self.clear_secrets {
            if keys.len() > MAX_EXTENSION_ENV_ITEMS + MAX_EXTENSION_HEADER_ITEMS {
                return Err(IpcError::out_of_range("clear_secrets", "清理键数量过多"));
            }
            for key in keys {
                if key.is_empty() || key.len() > 256 {
                    return Err(IpcError::invalid_format("clear_secrets", "非法凭据槽位名"));
                }
            }
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct PluginTrustRequest {
    pub plugin_id: String,
    pub expected_hash: String,
    pub expected_trust_epoch: i64,
}

impl CommandRequest for PluginTrustRequest {
    fn validate(&self) -> Result<(), IpcError> {
        validate_asset_id(&self.plugin_id, "plugin_id")?;
        validate_hash(&self.expected_hash, "expected_hash")?;
        if self.expected_trust_epoch < 0 {
            return Err(IpcError::out_of_range("expected_trust_epoch", "不得为负"));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct SkillTrustRequest {
    pub skill_id: String,
    pub expected_hash: String,
    pub expected_trust_epoch: i64,
}

impl CommandRequest for SkillTrustRequest {
    fn validate(&self) -> Result<(), IpcError> {
        validate_asset_id(&self.skill_id, "skill_id")?;
        validate_hash(&self.expected_hash, "expected_hash")?;
        if self.expected_trust_epoch < 0 {
            return Err(IpcError::out_of_range("expected_trust_epoch", "不得为负"));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct McpTrustRequest {
    pub server_id: String,
    pub expected_hash: String,
    pub expected_trust_epoch: i64,
}

impl CommandRequest for McpTrustRequest {
    fn validate(&self) -> Result<(), IpcError> {
        validate_asset_id(&self.server_id, "server_id")?;
        validate_hash(&self.expected_hash, "expected_hash")?;
        if self.expected_trust_epoch < 0 {
            return Err(IpcError::out_of_range("expected_trust_epoch", "不得为负"));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct PluginUntrustRequest {
    pub plugin_id: String,
    pub expected_trust_epoch: i64,
}

impl CommandRequest for PluginUntrustRequest {
    fn validate(&self) -> Result<(), IpcError> {
        validate_asset_id(&self.plugin_id, "plugin_id")?;
        if self.expected_trust_epoch < 0 {
            return Err(IpcError::out_of_range("expected_trust_epoch", "不得为负"));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct SkillUntrustRequest {
    pub skill_id: String,
    pub expected_trust_epoch: i64,
}

impl CommandRequest for SkillUntrustRequest {
    fn validate(&self) -> Result<(), IpcError> {
        validate_asset_id(&self.skill_id, "skill_id")?;
        if self.expected_trust_epoch < 0 {
            return Err(IpcError::out_of_range("expected_trust_epoch", "不得为负"));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct McpUntrustRequest {
    pub server_id: String,
    pub expected_trust_epoch: i64,
}

impl CommandRequest for McpUntrustRequest {
    fn validate(&self) -> Result<(), IpcError> {
        validate_asset_id(&self.server_id, "server_id")?;
        if self.expected_trust_epoch < 0 {
            return Err(IpcError::out_of_range("expected_trust_epoch", "不得为负"));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct PluginEnableRequest {
    pub plugin_id: String,
    pub bot_id: String,
    pub expected_trust_epoch: i64,
}

impl CommandRequest for PluginEnableRequest {
    fn validate(&self) -> Result<(), IpcError> {
        validate_asset_id(&self.plugin_id, "plugin_id")?;
        validate_bot_id(&self.bot_id)?;
        if self.expected_trust_epoch < 0 {
            return Err(IpcError::out_of_range("expected_trust_epoch", "不得为负"));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct SkillEnableRequest {
    pub skill_id: String,
    pub bot_id: String,
    pub expected_trust_epoch: i64,
}

impl CommandRequest for SkillEnableRequest {
    fn validate(&self) -> Result<(), IpcError> {
        validate_asset_id(&self.skill_id, "skill_id")?;
        validate_bot_id(&self.bot_id)?;
        if self.expected_trust_epoch < 0 {
            return Err(IpcError::out_of_range("expected_trust_epoch", "不得为负"));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct McpEnableRequest {
    pub server_id: String,
    pub bot_id: String,
    pub expected_trust_epoch: i64,
}

impl CommandRequest for McpEnableRequest {
    fn validate(&self) -> Result<(), IpcError> {
        validate_asset_id(&self.server_id, "server_id")?;
        validate_bot_id(&self.bot_id)?;
        if self.expected_trust_epoch < 0 {
            return Err(IpcError::out_of_range("expected_trust_epoch", "不得为负"));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct PluginDisableRequest {
    pub plugin_id: String,
    pub bot_id: String,
}

impl CommandRequest for PluginDisableRequest {
    fn validate(&self) -> Result<(), IpcError> {
        validate_asset_id(&self.plugin_id, "plugin_id")?;
        validate_bot_id(&self.bot_id)
    }
}

#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct SkillDisableRequest {
    pub skill_id: String,
    pub bot_id: String,
}

impl CommandRequest for SkillDisableRequest {
    fn validate(&self) -> Result<(), IpcError> {
        validate_asset_id(&self.skill_id, "skill_id")?;
        validate_bot_id(&self.bot_id)
    }
}

#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct McpDisableRequest {
    pub server_id: String,
    pub bot_id: String,
}

impl CommandRequest for McpDisableRequest {
    fn validate(&self) -> Result<(), IpcError> {
        validate_asset_id(&self.server_id, "server_id")?;
        validate_bot_id(&self.bot_id)
    }
}

#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct PluginRemoveRequest {
    pub plugin_id: String,
}

impl CommandRequest for PluginRemoveRequest {
    fn validate(&self) -> Result<(), IpcError> {
        validate_asset_id(&self.plugin_id, "plugin_id")
    }
}

#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct SkillRemoveRequest {
    pub skill_id: String,
}

impl CommandRequest for SkillRemoveRequest {
    fn validate(&self) -> Result<(), IpcError> {
        validate_asset_id(&self.skill_id, "skill_id")
    }
}

#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct McpRemoveRequest {
    pub server_id: String,
}

impl CommandRequest for McpRemoveRequest {
    fn validate(&self) -> Result<(), IpcError> {
        validate_asset_id(&self.server_id, "server_id")
    }
}

#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct PluginUpdatePrepareRequest {
    pub plugin_id: String,
}

impl CommandRequest for PluginUpdatePrepareRequest {
    fn validate(&self) -> Result<(), IpcError> {
        validate_asset_id(&self.plugin_id, "plugin_id")
    }
}

#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct PluginUpdateCommitRequest {
    pub plugin_id: String,
    pub expected_candidate_id: String,
    pub expected_hash: String,
}

impl CommandRequest for PluginUpdateCommitRequest {
    fn validate(&self) -> Result<(), IpcError> {
        validate_asset_id(&self.plugin_id, "plugin_id")?;
        validate_asset_id(&self.expected_candidate_id, "expected_candidate_id")?;
        validate_hash(&self.expected_hash, "expected_hash")
    }
}

#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct PluginUpdateDiscardRequest {
    pub plugin_id: String,
    pub expected_candidate_id: String,
    pub expected_hash: String,
}

impl CommandRequest for PluginUpdateDiscardRequest {
    fn validate(&self) -> Result<(), IpcError> {
        validate_asset_id(&self.plugin_id, "plugin_id")?;
        validate_asset_id(&self.expected_candidate_id, "expected_candidate_id")?;
        validate_hash(&self.expected_hash, "expected_hash")
    }
}

#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct McpTestRequest {
    pub server_id: String,
}

impl CommandRequest for McpTestRequest {
    fn validate(&self) -> Result<(), IpcError> {
        validate_asset_id(&self.server_id, "server_id")
    }
}

#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct McpToolsRequest {
    pub server_id: String,
}

impl CommandRequest for McpToolsRequest {
    fn validate(&self) -> Result<(), IpcError> {
        validate_asset_id(&self.server_id, "server_id")
    }
}

#[derive(Debug, Clone, Deserialize, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct CatalogRefreshRequest {}

impl CommandRequest for CatalogRefreshRequest {}
