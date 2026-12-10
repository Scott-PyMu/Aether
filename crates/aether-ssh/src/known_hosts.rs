//! 主机密钥校验与 TOFU（Trust On First Use）登记。
//!
//! 策略：
//! - [`HostKeyPolicy::Tofu`]：首次连接记录服务器公钥；之后必须完全一致，否则拒绝。
//! - [`HostKeyPolicy::Strict`]：只接受已登记公钥；未知主机直接拒绝。
//!
//! 存储格式（每行 `host:port <openssh 公钥>`，`#` 开头为注释）便于人工审计；
//! 写入走「临时文件 + rename」，避免中途失败留下半截文件。

use std::collections::BTreeMap;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use russh::keys::{HashAlg, PublicKey};

use crate::error::SshError;

/// 未知主机时的处理策略。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HostKeyPolicy {
    /// 首次信任并登记。
    Tofu,
    /// 仅信任已登记主机。
    Strict,
}

/// 单次校验结果。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HostKeyDecision {
    /// 与已登记公钥一致。
    Trusted,
    /// 首次见到并已登记（TOFU）。
    NewlyTrusted,
    /// 明确拒绝。
    Rejected,
}

/// 主机密钥校验器（注入 [`crate::SshSession`]）。
pub trait HostKeyStore: Send + Sync {
    /// 校验 `host:port` 的服务器公钥。
    fn verify(&self, host: &str, port: u16, key: &PublicKey) -> Result<HostKeyDecision, SshError>;
}

/// 文件后端的主机密钥存储。
#[derive(Debug)]
pub struct FileKnownHosts {
    path: PathBuf,
    policy: HostKeyPolicy,
    entries: Mutex<BTreeMap<String, String>>,
}

impl FileKnownHosts {
    /// 打开（或初始化）主机密钥文件，并按行加载已有登记。
    pub fn open(path: impl Into<PathBuf>, policy: HostKeyPolicy) -> Result<Self, SshError> {
        let path = path.into();
        let entries = load_entries(&path)?;
        Ok(Self {
            path,
            policy,
            entries: Mutex::new(entries),
        })
    }

    /// 存储文件路径。
    pub fn path(&self) -> &Path {
        &self.path
    }

    /// 当前策略。
    pub fn policy(&self) -> HostKeyPolicy {
        self.policy
    }

    /// 已登记主机数量。
    pub fn len(&self) -> usize {
        self.entries
            .lock()
            .map(|entries| entries.len())
            .unwrap_or_default()
    }

    /// 是否没有任何登记。
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// 已登记主机的 SHA256 指纹（不存在/损坏返回 `None`）。
    pub fn fingerprint(&self, host: &str, port: u16) -> Option<String> {
        let entries = self.entries.lock().ok()?;
        let encoded = entries.get(&host_id(host, port))?;
        let key = PublicKey::from_openssh(encoded).ok()?;
        Some(key.fingerprint(HashAlg::Sha256).to_string())
    }

    fn persist(&self, entries: &BTreeMap<String, String>) -> Result<(), SshError> {
        let content = serialize_entries(entries);
        if let Some(parent) = self.path.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent)?;
            }
        }
        let temporary = self.path.with_extension("tmp");
        fs::write(&temporary, content)?;
        // Windows 的 rename 不能覆盖已存在文件；先移除旧文件（失败即中止，避免静默丢登记）。
        #[cfg(windows)]
        match fs::remove_file(&self.path) {
            Ok(()) => {}
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(error) => return Err(SshError::HostKeyStore(error.to_string())),
        }
        fs::rename(&temporary, &self.path)
            .map_err(|error| SshError::HostKeyStore(error.to_string()))
    }
}

impl HostKeyStore for FileKnownHosts {
    fn verify(&self, host: &str, port: u16, key: &PublicKey) -> Result<HostKeyDecision, SshError> {
        let encoded = key
            .to_openssh()
            .map_err(|error| SshError::HostKey(format!("无法编码服务器公钥：{error}")))?;
        let id = host_id(host, port);
        if host.is_empty()
            || host
                .chars()
                .any(|character| character.is_whitespace() || character.is_control())
        {
            return Err(SshError::HostKeyStore(
                "主机名不能为空或包含空白/控制字符".to_owned(),
            ));
        }
        let mut entries = self
            .entries
            .lock()
            .map_err(|_| SshError::HostKeyStore("主机密钥存储锁已损坏".to_owned()))?;

        match entries.get(&id) {
            Some(existing) if existing == &encoded => Ok(HostKeyDecision::Trusted),
            Some(_) => Err(SshError::HostKeyMismatch {
                host: host.to_owned(),
                port,
            }),
            None => match self.policy {
                HostKeyPolicy::Strict => Ok(HostKeyDecision::Rejected),
                HostKeyPolicy::Tofu => {
                    entries.insert(id.clone(), encoded);
                    // 持有锁完成写入，避免并发首连互相覆盖登记。
                    if let Err(error) = self.persist(&entries) {
                        // 写入失败必须回滚，否则内存会「信任」一个未落盘的密钥。
                        entries.remove(&id);
                        return Err(error);
                    }
                    Ok(HostKeyDecision::NewlyTrusted)
                }
            },
        }
    }
}

fn host_id(host: &str, port: u16) -> String {
    format!("{host}:{port}")
}

fn serialize_entries(entries: &BTreeMap<String, String>) -> String {
    let mut content = String::from("# Aether known_hosts v1 (host:port openssh-public-key)\n");
    for (id, key) in entries {
        content.push_str(id);
        content.push(' ');
        content.push_str(key);
        content.push('\n');
    }
    content
}

fn load_entries(path: &Path) -> Result<BTreeMap<String, String>, SshError> {
    let content = match fs::read_to_string(path) {
        Ok(content) => content,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(BTreeMap::new()),
        Err(error) => return Err(SshError::HostKeyStore(error.to_string())),
    };

    let mut entries = BTreeMap::new();
    for (index, line) in content.lines().enumerate() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let Some((id, key)) = trimmed.split_once(char::is_whitespace) else {
            return Err(SshError::HostKeyStore(format!(
                "第 {} 行格式无效（缺少分隔符）",
                index + 1
            )));
        };
        let key = key.trim();
        if id.is_empty() || key.is_empty() {
            return Err(SshError::HostKeyStore(format!(
                "第 {} 行格式无效（主机或公钥为空）",
                index + 1
            )));
        }
        entries.insert(id.to_owned(), key.to_owned());
    }
    Ok(entries)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn public_key(_seed: u8) -> PublicKey {
        // 固定 OpenSSH 公钥（ssh-key 官方示例），仅用于比较。
        let base =
            "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl";
        PublicKey::from_openssh(base).expect("测试公钥应可解析")
    }

    fn other_public_key() -> PublicKey {
        // 与上面仅最后一字节不同，模拟「同一主机换钥匙」。
        let base =
            "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJk";
        PublicKey::from_openssh(base).expect("测试公钥应可解析")
    }

    #[test]
    fn tofu_registers_then_trusts_same_key() {
        let directory = tempfile::tempdir().expect("临时目录");
        let path = directory.path().join("known_hosts");
        let store = FileKnownHosts::open(&path, HostKeyPolicy::Tofu).expect("打开存储");

        assert!(matches!(
            store.verify("example.com", 22, &public_key(0)),
            Ok(HostKeyDecision::NewlyTrusted)
        ));
        assert!(matches!(
            store.verify("example.com", 22, &public_key(0)),
            Ok(HostKeyDecision::Trusted)
        ));
        assert_eq!(store.len(), 1);
        assert!(path.exists());
    }

    #[test]
    fn tofu_rejects_changed_key() {
        let directory = tempfile::tempdir().expect("临时目录");
        let path = directory.path().join("known_hosts");
        let store = FileKnownHosts::open(&path, HostKeyPolicy::Tofu).expect("打开存储");

        store
            .verify("example.com", 22, &public_key(0))
            .expect("首次登记");
        let error = store
            .verify("example.com", 22, &other_public_key())
            .expect_err("变更公钥必须拒绝");
        assert!(matches!(error, SshError::HostKeyMismatch { .. }));
    }

    #[test]
    fn strict_rejects_unknown_host_without_writing() {
        let directory = tempfile::tempdir().expect("临时目录");
        let path = directory.path().join("known_hosts");
        let store = FileKnownHosts::open(&path, HostKeyPolicy::Strict).expect("打开存储");

        assert!(matches!(
            store.verify("example.com", 22, &public_key(0)),
            Ok(HostKeyDecision::Rejected)
        ));
        assert!(store.is_empty());
        assert!(!path.exists());
    }

    #[test]
    fn entries_survive_reopen() {
        let directory = tempfile::tempdir().expect("临时目录");
        let path = directory.path().join("nested").join("known_hosts");
        let store = FileKnownHosts::open(&path, HostKeyPolicy::Tofu).expect("打开存储");
        store
            .verify("203.0.113.7", 2222, &public_key(0))
            .expect("首次登记");
        drop(store);

        let reopened = FileKnownHosts::open(&path, HostKeyPolicy::Strict).expect("重新打开");
        assert!(matches!(
            reopened.verify("203.0.113.7", 2222, &public_key(0)),
            Ok(HostKeyDecision::Trusted)
        ));
    }

    #[test]
    fn malformed_line_is_reported() {
        let directory = tempfile::tempdir().expect("临时目录");
        let path = directory.path().join("known_hosts");
        fs::write(&path, "no-separator\n").expect("写入");
        let error = FileKnownHosts::open(&path, HostKeyPolicy::Tofu).expect_err("应报格式错误");
        assert!(matches!(error, SshError::HostKeyStore(_)));
    }
}
