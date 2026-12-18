//! Aether 权限网关与密钥存储（设计 D9 / D10 / A3）。
//!
//! 依赖方向（AGENTS.md §2.1）：仅依赖 `aether-core`，禁止依赖其他内部 crate。
//! 本里程碑（M1-07）落地密钥侧：keyring 自检、`keychain://` 引用解析与注入、
//! 日志/诊断脱敏器、A3 降级加密文件；权限门自 M2-10 起落地。
//!
//! 安全边界（AGENTS.md §2.9）：
//! - 密钥值只经 [`SecretValue`] 传递（`Debug` 恒为 `[REDACTED]`、`Drop` 清零）；
//! - 引用 URI 可以进配置/日志（[`KeychainRef`]）；密钥值不可以；
//! - 适配器只按各自 [`AdapterSecretPlan`] 解析，互不可见。

#![cfg_attr(test, allow(clippy::unwrap_used, clippy::expect_used, clippy::panic))]

mod backup_crypto;
pub mod bot_gate;
mod encrypted_file;
mod error;
mod keyring_store;
mod manager;
pub mod permission;
mod redact;
mod reference;
mod store;

pub use backup_crypto::{
    backup_master_key_ref, backup_master_key_uri, decrypt_backup_file, derive_passphrase_key,
    derive_passphrase_key_with_salt, encrypt_backup_file, inspect_backup_artifact,
    is_encrypted_backup_artifact, load_or_create_master_key, master_key_available,
    BackupArtifactInfo, BackupArtifactKey, BackupArtifactMode, BackupCryptoParams, ARTIFACT_MAGIC,
    ARTIFACT_VERSION, BACKUP_MASTER_KEY_NAME, BACKUP_MASTER_KEY_SERVICE, FLAG_KEYCHAIN_MODE,
    FLAG_PASSPHRASE_MODE, KEY_LEN, NONCE_LEN, SALT_LEN, TAG_LEN,
};
pub use encrypted_file::{
    EncryptedFileStore, FileCryptoParams, A3_M_COST_KIB, A3_P_COST, A3_T_COST,
};
pub use error::SecretError;
pub use keyring_store::{KeyringStore, KEYRING_SERVICE_PREFIX};
pub use manager::{
    apply_base_env_allowlist, resolve_env, AdapterSecretPlan, SecretEnv, SecretEnvVar,
    SecurityConfig, SecurityManager, SecurityStatus, BASE_ENV_ALLOWLIST,
};
pub use permission::{
    canonicalize_free_path, case_insensitive_platform, evaluate_rules, expand_t7_sample,
    normalize_rule_target, ApprovalQueue, ApprovalTicket, PathGuard, PathGuardError, PathViolation,
    PermissionResource, PermissionRule, PolicyDecision, PolicyEngine, PolicyRequest, PolicyVerdict,
    ResolvedTarget, RuleDecision, RuleError, RuleHit, RuleOutcome, RuleTargetKind,
    APPROVAL_TIMEOUT_MS, MEMORY_FILE_MAX_BYTES, MEMORY_FILE_NAMES, RULE_COMMAND_MAX_LEN,
    RULE_HOST_MAX_LEN, T7_TEXTUAL_SAMPLES,
};
pub use redact::{RedactKind, Redactor};
pub use reference::{
    KeychainRef, KEYCHAIN_NAMESPACE, KEYCHAIN_SCHEME, KEYCHAIN_URI_PREFIX, MAX_SEGMENT_LEN,
};
pub use store::{
    self_check, self_check_reference, SecretStore, SecretValue, SecurityLevel, SELF_CHECK_KEY,
    SELF_CHECK_SERVICE,
};

#[cfg(test)]
mod tests {
    #[test]
    fn security_depends_on_core_with_single_version_source() {
        assert_eq!(aether_core::version(), env!("CARGO_PKG_VERSION"));
    }
}
