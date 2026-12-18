//! ADR-047 扩展中心领域类型与常量。
//!
//! 仅包含跨 crate 共享的枚举、状态派生与限制常量；文件、网络和数据库操作分别位于
//! `aether-app::extensions` 与 `aether-store::extensions`。

use serde::{Deserialize, Serialize};

/// 包解包后允许的最大字节数（设计稿 5.1）。
pub const EXTENSION_MAX_UNPACKED_BYTES: u64 = 256 * 1024 * 1024;
/// 包内允许的最大条目数（设计稿 5.1）。
pub const EXTENSION_MAX_ENTRIES: usize = 10_000;
/// MCP 握手单项超时。
pub const EXTENSION_MCP_HANDSHAKE_TIMEOUT_MS: u64 = 10_000;
/// MCP 工具查询单项超时。
pub const EXTENSION_MCP_QUERY_TIMEOUT_MS: u64 = 10_000;
/// MCP 测试全程超时。
pub const EXTENSION_MCP_TOTAL_TIMEOUT_MS: u64 = 30_000;
/// 插件 manifest 最大字节数。
pub const EXTENSION_MANIFEST_MAX_BYTES: usize = 2 * 1024 * 1024;
/// Skill frontmatter 最大字节数。
pub const EXTENSION_SKILL_FRONTMATTER_MAX_BYTES: usize = 64 * 1024;
/// `skill_view_entries.view_path` 临时路径后缀标记。
pub const SKILL_VIEW_TEMP_INFIX: &str = ".aether-tmp-";
/// `skill_view_entries` 旧临时路径后缀标记。
pub const SKILL_VIEW_OLD_INFIX: &str = ".aether-old-";
/// 扩展命令建议组名。
pub const EXTENSION_COMMAND_GROUP: &str = "extensions";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExtensionAssetKind {
    Plugin,
    Skill,
    Mcp,
}

impl ExtensionAssetKind {
    pub const ALL: [Self; 3] = [Self::Plugin, Self::Skill, Self::Mcp];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Plugin => "plugin",
            Self::Skill => "skill",
            Self::Mcp => "mcp",
        }
    }

    pub fn from_code(code: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|kind| kind.as_str() == code)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AssetTrustState {
    Untrusted,
    Trusted,
    Changed,
}

impl AssetTrustState {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Untrusted => "untrusted",
            Self::Trusted => "trusted",
            Self::Changed => "changed",
        }
    }

    /// 由 `hash`、`trust_hash`、`trusted_at` 派生信任状态（ADR-047 D-047-10）。
    pub fn derive(hash: &str, trust_hash: Option<&str>, trusted_at: Option<i64>) -> Self {
        match (trust_hash, trusted_at) {
            (None, _) => Self::Untrusted,
            (Some(trusted), Some(_)) if trusted == hash => Self::Trusted,
            (Some(_), Some(_)) => Self::Changed,
            // 残缺记录阻止使用并报告数据错误，这里按 changed 处理，调用方另外记录错误。
            (Some(_), None) => Self::Changed,
        }
    }

    pub const fn is_trusted(self) -> bool {
        matches!(self, Self::Trusted)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PluginSource {
    Local,
    Zip,
    Git,
    Catalog,
}

impl PluginSource {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Local => "local",
            Self::Zip => "zip",
            Self::Git => "git",
            Self::Catalog => "catalog",
        }
    }

    pub fn from_code(code: &str) -> Option<Self> {
        Some(match code {
            "local" => Self::Local,
            "zip" => Self::Zip,
            "git" => Self::Git,
            "catalog" => Self::Catalog,
            _ => return None,
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum McpTransport {
    Stdio,
    StreamableHttp,
}

impl McpTransport {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Stdio => "stdio",
            Self::StreamableHttp => "streamable_http",
        }
    }

    pub fn from_code(code: &str) -> Option<Self> {
        Some(match code {
            "stdio" => Self::Stdio,
            "streamable_http" => Self::StreamableHttp,
            _ => return None,
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SkillViewSyncStatus {
    Pending,
    Synced,
    PendingRemove,
    Error,
    Conflict,
    Unsupported,
}

impl SkillViewSyncStatus {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Synced => "synced",
            Self::PendingRemove => "pending_remove",
            Self::Error => "error",
            Self::Conflict => "conflict",
            Self::Unsupported => "unsupported",
        }
    }

    pub fn from_code(code: &str) -> Option<Self> {
        Some(match code {
            "pending" => Self::Pending,
            "synced" => Self::Synced,
            "pending_remove" => Self::PendingRemove,
            "error" => Self::Error,
            "conflict" => Self::Conflict,
            "unsupported" => Self::Unsupported,
            _ => return None,
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BindingSyncStatus {
    Pending,
    Synced,
    Error,
    Unsupported,
    Conflict,
}

impl BindingSyncStatus {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Synced => "synced",
            Self::Error => "error",
            Self::Unsupported => "unsupported",
            Self::Conflict => "conflict",
        }
    }

    pub fn from_code(code: &str) -> Option<Self> {
        Some(match code {
            "pending" => Self::Pending,
            "synced" => Self::Synced,
            "error" => Self::Error,
            "unsupported" => Self::Unsupported,
            "conflict" => Self::Conflict,
            _ => return None,
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UpdateStage {
    Staged,
    Discarding,
    Switching,
    Committed,
}

impl UpdateStage {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Staged => "staged",
            Self::Discarding => "discarding",
            Self::Switching => "switching",
            Self::Committed => "committed",
        }
    }

    pub fn from_code(code: &str) -> Option<Self> {
        Some(match code {
            "staged" => Self::Staged,
            "discarding" => Self::Discarding,
            "switching" => Self::Switching,
            "committed" => Self::Committed,
            _ => return None,
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SnapshotStaleReason {
    AssetRemoved,
    AssetChanged,
    PluginChanged,
    TrustStale,
    TrustEpochChanged,
    SecretMissing,
}

impl SnapshotStaleReason {
    pub const ALL: [Self; 6] = [
        Self::AssetRemoved,
        Self::AssetChanged,
        Self::PluginChanged,
        Self::TrustStale,
        Self::TrustEpochChanged,
        Self::SecretMissing,
    ];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::AssetRemoved => "asset_removed",
            Self::AssetChanged => "asset_changed",
            Self::PluginChanged => "plugin_changed",
            Self::TrustStale => "trust_stale",
            Self::TrustEpochChanged => "trust_epoch_changed",
            Self::SecretMissing => "secret_missing",
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn trust_state_derivation_matches_adr() {
        assert_eq!(AssetTrustState::derive("h", None, None), AssetTrustState::Untrusted);
        assert_eq!(
            AssetTrustState::derive("h", Some("h"), Some(1)),
            AssetTrustState::Trusted
        );
        assert_eq!(
            AssetTrustState::derive("h2", Some("h"), Some(1)),
            AssetTrustState::Changed
        );
        assert_eq!(AssetTrustState::derive("h", Some("h"), None), AssetTrustState::Changed);
    }

    #[test]
    fn enum_codes_roundtrip() {
        for kind in ExtensionAssetKind::ALL {
            assert_eq!(ExtensionAssetKind::from_code(kind.as_str()), Some(kind));
        }
        for status in [
            SkillViewSyncStatus::Pending,
            SkillViewSyncStatus::Synced,
            SkillViewSyncStatus::PendingRemove,
            SkillViewSyncStatus::Error,
            SkillViewSyncStatus::Conflict,
            SkillViewSyncStatus::Unsupported,
        ] {
            assert_eq!(SkillViewSyncStatus::from_code(status.as_str()), Some(status));
        }
        for stage in [
            UpdateStage::Staged,
            UpdateStage::Discarding,
            UpdateStage::Switching,
            UpdateStage::Committed,
        ] {
            assert_eq!(UpdateStage::from_code(stage.as_str()), Some(stage));
        }
    }
}
