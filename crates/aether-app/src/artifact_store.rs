//! ADR-043 v0.2：工具输出/思考 artifact 存储（M12-04）。
//!
//! 边界：
//! - 复用 `artifacts` 表元数据（`kind=tool_output|reasoning`；**无 DB 迁移**）；
//! - 文件存 `<data_dir>/artifacts/<session_id>/<artifact_id>.log`；
//! - adapter 写 staging（`staging:<token>`）→ 本模块读入 → **ingest 脱敏** → 原子提交；
//! - 单 artifact 64MB 环形（保留最后 64MB）；30 天 TTL；随会话删除 + 手动删除；
//! - 不进导出/备份/诊断（导出只经 DB 事件；备份/诊断不复制 artifacts 目录）。

use std::fs;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

use aether_security::Redactor;
use aether_store::{ArtifactRecord, ReadPool, StoreCommand, StoreOutcome, WriteQueue};

/// 单 artifact 环形上限（ADR-043 D-043-6：64MB）。
pub const ARTIFACT_MAX_BYTES: u64 = 64 * 1024 * 1024;
/// artifact 保留（ADR-043 D-043-7：30 天）。
pub const ARTIFACT_TTL_MS: i64 = 30 * 24 * 60 * 60 * 1000;
/// `output_preview` 建议上限（ADR-043：≤4KiB）。
pub const OUTPUT_PREVIEW_MAX_BYTES: usize = 4 * 1024;
/// artifact 引用前缀（事件 `output_ref` / `reasoning_ref`）。
pub const ARTIFACT_REF_PREFIX: &str = "artifact:";
/// staging 引用前缀（adapter → core；数据体不过线）。
pub const STAGING_REF_PREFIX: &str = "staging:";
/// artifact kind：工具输出。
pub const ARTIFACT_KIND_TOOL_OUTPUT: &str = "tool_output";
/// artifact kind：思考块。
pub const ARTIFACT_KIND_REASONING: &str = "reasoning";

/// 已提交 artifact 元数据（事件引用与 UI 使用）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IngestedArtifact {
    pub id: String,
    pub session_id: String,
    pub path: String,
    pub bytes: u64,
    /// 尾部预览（≤4KiB；已脱敏）。
    pub preview: String,
}

impl IngestedArtifact {
    /// 事件内 `output_ref` / `reasoning_ref` 引用值。
    pub fn reference(&self) -> String {
        format!("{ARTIFACT_REF_PREFIX}{}", self.id)
    }
}

/// artifact 存储（clone 共享；staging 目录由 supervisor 注入环境变量）。
#[derive(Clone)]
pub struct ArtifactStore {
    data_dir: PathBuf,
    reads: ReadPool,
    write: WriteQueue,
}

impl ArtifactStore {
    pub fn new(data_dir: &Path, reads: ReadPool, write: WriteQueue) -> Self {
        Self {
            data_dir: data_dir.to_path_buf(),
            reads,
            write,
        }
    }

    /// artifact 根目录（`<data_dir>/artifacts/`）。
    pub fn root(&self) -> PathBuf {
        self.data_dir.join("artifacts")
    }

    /// staging 目录（`<data_dir>/artifacts/staging/`；adapter 经 `AETHER_ARTIFACT_STAGING_DIR`
    /// 写入）。
    pub fn staging_root(&self) -> PathBuf {
        self.root().join("staging")
    }

    /// 创建 artifact/staging 目录（启动时调用；幂等）。
    pub fn prepare(&self) -> std::io::Result<()> {
        fs::create_dir_all(self.staging_root())
    }

    /// staging 引用 → 绝对路径（只接受 `staging:<安全 token>`；防路径穿越）。
    pub fn staging_path(&self, reference: &str) -> Option<PathBuf> {
        staging_path_for(&self.staging_root(), reference)
    }

    /// 提交 staging artifact：读入（64MB 环形）→ 脱敏 → 原子写 → 元数据落库。
    pub async fn ingest_staging(
        &self,
        session_id: &str,
        kind: &str,
        staging_ref: &str,
    ) -> Result<IngestedArtifact, String> {
        let source = self
            .staging_path(staging_ref)
            .ok_or_else(|| format!("staging 引用非法：{staging_ref}"))?;
        let redactor = Redactor::new().map_err(|error| format!("脱敏器初始化失败：{error}"))?;
        let id = ulid::Ulid::new().to_string();
        let session = session_id.to_owned();
        let root = self.root();
        let task_id = id.clone();
        let task_kind = kind.to_owned();
        let (content, preview) = tokio::task::spawn_blocking(move || {
            read_ring_redacted(&source, &redactor).and_then(|text| {
                write_artifact(&root, &session, &task_id, &task_kind, &text)
                    .map(|artifact| (artifact, preview_tail(&text)))
            })
        })
        .await
        .map_err(|error| format!("artifact 读取任务失败：{error}"))??;
        let record = ArtifactRecord {
            id: id.clone(),
            session_id: session_id.to_owned(),
            path: content.path.to_string_lossy().into_owned(),
            kind: kind.to_owned(),
            size_bytes: Some(i64::try_from(content.bytes).unwrap_or(i64::MAX)),
            created_at: content.created_at,
        };
        match self
            .write
            .execute(StoreCommand::InsertArtifact { artifact: record })
            .await
        {
            Ok(StoreOutcome::ArtifactRecorded { artifact, .. }) => {
                let _ = fs::remove_file(self.staging_path(staging_ref).unwrap_or_default());
                Ok(IngestedArtifact {
                    id: artifact.id,
                    session_id: artifact.session_id,
                    path: artifact.path,
                    bytes: content.bytes,
                    preview,
                })
            }
            Ok(other) => {
                let _ = fs::remove_file(&content.path);
                Err(format!("artifact 元数据落库返回非预期结果：{other:?}"))
            }
            Err(error) => {
                let _ = fs::remove_file(&content.path);
                Err(format!("artifact 元数据落库失败：{error}"))
            }
        }
    }

    /// 提交内存文本 artifact（durable 思考 >1MiB 等）。
    pub async fn ingest_text(
        &self,
        session_id: &str,
        kind: &str,
        text: &str,
    ) -> Result<IngestedArtifact, String> {
        let redactor = Redactor::new().map_err(|error| format!("脱敏器初始化失败：{error}"))?;
        let redacted = redactor.redact(text);
        let id = ulid::Ulid::new().to_string();
        let session = session_id.to_owned();
        let root = self.root();
        let task_id = id.clone();
        let task_kind = kind.to_owned();
        let (content, preview) = tokio::task::spawn_blocking(move || {
            write_artifact(&root, &session, &task_id, &task_kind, &redacted)
                .map(|artifact| (artifact, preview_tail(&redacted)))
        })
        .await
        .map_err(|error| format!("artifact 写入任务失败：{error}"))??;
        let record = ArtifactRecord {
            id: id.clone(),
            session_id: session_id.to_owned(),
            path: content.path.to_string_lossy().into_owned(),
            kind: kind.to_owned(),
            size_bytes: Some(i64::try_from(content.bytes).unwrap_or(i64::MAX)),
            created_at: content.created_at,
        };
        match self
            .write
            .execute(StoreCommand::InsertArtifact { artifact: record })
            .await
        {
            Ok(StoreOutcome::ArtifactRecorded { artifact, .. }) => Ok(IngestedArtifact {
                id: artifact.id,
                session_id: artifact.session_id,
                path: artifact.path,
                bytes: content.bytes,
                preview,
            }),
            Ok(other) => {
                let _ = fs::remove_file(&content.path);
                Err(format!("artifact 元数据落库返回非预期结果：{other:?}"))
            }
            Err(error) => {
                let _ = fs::remove_file(&content.path);
                Err(format!("artifact 元数据落库失败：{error}"))
            }
        }
    }

    /// 30 天 TTL 清理（owned kind 才删文件；用户文件引用不受影响）。
    pub async fn sweep_expired(&self, now_ms: i64) -> Result<usize, String> {
        let cutoff = now_ms.saturating_sub(ARTIFACT_TTL_MS);
        let records = self
            .reads
            .all_artifacts()
            .await
            .map_err(|error| format!("artifact 清单读取失败：{error}"))?;
        let mut removed = 0usize;
        for record in records {
            if !is_owned_kind(&record.kind) || record.created_at >= cutoff {
                continue;
            }
            let _ = fs::remove_file(Path::new(&record.path));
            let outcome = self
                .write
                .execute(StoreCommand::RemoveArtifact {
                    session_id: aether_core::SessionId::new(record.session_id.clone())
                        .map_err(|_| format!("artifact 会话 id 非法：{}", record.session_id))?,
                    artifact_id: record.id,
                })
                .await
                .map_err(|error| format!("artifact 元数据删除失败：{error}"))?;
            if matches!(outcome, StoreOutcome::Applied { affected } if affected > 0) {
                removed += 1;
            }
        }
        Ok(removed)
    }

    /// 会话删除后清理 owned artifact 文件（DB 行已由 FK 级联删除）。
    pub async fn remove_session_files(&self, session_id: &str) -> usize {
        let dir = self.root().join(sanitize_segment(session_id));
        if !dir.exists() {
            return 0;
        }
        let Ok(entries) = fs::read_dir(&dir) else {
            return 0;
        };
        let mut removed = 0usize;
        for entry in entries.flatten() {
            if entry
                .file_type()
                .map(|kind| kind.is_file())
                .unwrap_or(false)
                && fs::remove_file(entry.path()).is_ok()
            {
                removed += 1;
            }
        }
        let _ = fs::remove_dir(&dir);
        removed
    }

    /// 手动删除单个 owned artifact（文件 + 元数据；用户引用仅删元数据）。
    pub async fn remove_one(
        &self,
        session_id: &aether_core::SessionId,
        artifact_id: &str,
    ) -> Result<bool, String> {
        let records = self
            .reads
            .artifacts(session_id)
            .await
            .map_err(|error| format!("artifact 清单读取失败：{error}"))?;
        let owned = records
            .iter()
            .find(|record| record.id == artifact_id)
            .filter(|record| is_owned_kind(&record.kind))
            .map(|record| record.path.clone());
        let outcome = self
            .write
            .execute(StoreCommand::RemoveArtifact {
                session_id: session_id.clone(),
                artifact_id: artifact_id.to_owned(),
            })
            .await
            .map_err(|error| format!("artifact 元数据删除失败：{error}"))?;
        let removed = matches!(outcome, StoreOutcome::Applied { affected } if affected > 0);
        if removed {
            if let Some(path) = owned {
                let _ = fs::remove_file(path);
            }
        }
        Ok(removed)
    }
}

fn staging_path_for(root: &Path, reference: &str) -> Option<PathBuf> {
    let token = reference.strip_prefix(STAGING_REF_PREFIX)?;
    if token.is_empty()
        || !token
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
    {
        return None;
    }
    Some(root.join(token))
}

fn is_owned_kind(kind: &str) -> bool {
    matches!(kind, ARTIFACT_KIND_TOOL_OUTPUT | ARTIFACT_KIND_REASONING)
}

/// 读 staging（超过 64MB 时 seek 到最后 64MB；UTF-8 lossy）→ 脱敏。
fn read_ring_redacted(source: &Path, redactor: &Redactor) -> Result<String, String> {
    let mut file = fs::File::open(source)
        .map_err(|error| format!("staging 打开失败（{}）：{error}", source.display()))?;
    let len = file
        .metadata()
        .map_err(|error| format!("staging 元数据读取失败：{error}"))?
        .len();
    let start = len.saturating_sub(ARTIFACT_MAX_BYTES);
    if start > 0 {
        file.seek(SeekFrom::Start(start))
            .map_err(|error| format!("staging seek 失败：{error}"))?;
    }
    let mut buffer = Vec::with_capacity(usize::try_from(len - start).unwrap_or(0));
    file.read_to_end(&mut buffer)
        .map_err(|error| format!("staging 读取失败：{error}"))?;
    let text = String::from_utf8_lossy(&buffer);
    Ok(redactor.redact(&text))
}

struct WrittenArtifact {
    path: PathBuf,
    bytes: u64,
    created_at: i64,
}

/// 原子写 artifact 文件（同目录 temp + rename）。
fn write_artifact(
    root: &Path,
    session_id: &str,
    id: &str,
    kind: &str,
    text: &str,
) -> Result<WrittenArtifact, String> {
    let dir = root.join(sanitize_segment(session_id));
    fs::create_dir_all(&dir).map_err(|error| format!("artifact 目录创建失败：{error}"))?;
    let extension = if is_owned_kind(kind) { "log" } else { "txt" };
    let path = dir.join(format!("{}.{}", sanitize_segment(id), extension));
    let temp = dir.join(format!(".{}.tmp", sanitize_segment(id)));
    {
        let mut file = fs::File::create(&temp)
            .map_err(|error| format!("artifact 临时文件创建失败：{error}"))?;
        file.write_all(text.as_bytes())
            .map_err(|error| format!("artifact 写入失败：{error}"))?;
        file.sync_all()
            .map_err(|error| format!("artifact fsync 失败：{error}"))?;
    }
    fs::rename(&temp, &path).map_err(|error| format!("artifact 提交失败：{error}"))?;
    let created_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| i64::try_from(duration.as_millis()).unwrap_or(i64::MAX))
        .unwrap_or(0);
    Ok(WrittenArtifact {
        path,
        bytes: u64::try_from(text.len()).unwrap_or(u64::MAX),
        created_at,
    })
}

/// 文件名段白名单（ULID/`tool_output` 等；防路径穿越）。
fn sanitize_segment(value: &str) -> String {
    value
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
                ch
            } else {
                '_'
            }
        })
        .collect()
}

/// 工具结果预览（尾部 4KiB；UTF-8 边界安全；已脱敏输入）。
pub fn preview_tail(text: &str) -> String {
    if text.len() <= OUTPUT_PREVIEW_MAX_BYTES {
        return text.to_owned();
    }
    let mut start = text.len() - OUTPUT_PREVIEW_MAX_BYTES;
    while start < text.len() && !text.is_char_boundary(start) {
        start += 1;
    }
    text[start..].to_owned()
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

    use aether_store::{StoreRuntime, WriteQueueConfig};

    use super::*;

    fn test_store() -> (tempfile::TempDir, StoreRuntime, ArtifactStore) {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("aether.db");
        let storage = StoreRuntime::open(
            &db,
            WriteQueueConfig::default(),
            &tokio::runtime::Handle::current(),
        )
        .unwrap();
        let store =
            ArtifactStore::new(dir.path(), storage.reads().clone(), storage.queue().clone());
        store.prepare().unwrap();
        (dir, storage, store)
    }

    async fn ensure_session(storage: &StoreRuntime, id: &str) {
        storage
            .queue()
            .execute(StoreCommand::EnsureRuntime {
                runtime: aether_core::Runtime {
                    id: aether_core::RuntimeId::new("mock").unwrap(),
                    name: "Mock".to_owned(),
                    kind: "mock".to_owned(),
                    version: "0.1.0".to_owned(),
                    protocol: "1.0".to_owned(),
                    capabilities: Vec::new(),
                    endpoint: None,
                    config: serde_json::json!({}),
                    status: aether_core::RuntimeStatus::Ready,
                    status_reason: None,
                    last_seen_at: Some(1),
                    created_at: 1,
                    updated_at: 1,
                },
            })
            .await
            .unwrap();
        storage
            .queue()
            .execute(StoreCommand::InsertSession {
                session: aether_core::Session {
                    id: aether_core::SessionId::new(id).unwrap(),
                    runtime_id: aether_core::RuntimeId::new("mock").unwrap(),
                    workspace_id: None,
                    parent_session_id: None,
                    title: "artifact-test".to_owned(),
                    status: aether_core::SessionStatus::Idle,
                    model: None,
                    thinking_depth: 2,
                    permission_mode: aether_core::PermissionMode::WorkspaceWrite,
                    bot_id: None,
                    session_type: aether_core::SessionType::General,
                    bot_name_snapshot: None,
                    allowed_bots: Vec::new(),
                    bot_delegation_counts: std::collections::BTreeMap::new(),
                    system_prompt: None,
                    config: serde_json::json!({}),
                    token_usage: aether_core::TokenUsage::default(),
                    created_at: 1,
                    updated_at: 1,
                    closed_at: None,
                },
            })
            .await
            .unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn ingest_staging_redacts_and_records_metadata() {
        let (_dir, storage, store) = test_store();
        let session = "01J0000000000000000000000S";
        ensure_session(&storage, session).await;
        let staging = store.staging_root().join("tool_1");
        fs::write(
            &staging,
            "line1\nsecret sk-test-abcdefghijklmnopqrstuvwxyz\nlast",
        )
        .unwrap();
        let ingested = store
            .ingest_staging(session, ARTIFACT_KIND_TOOL_OUTPUT, "staging:tool_1")
            .await
            .expect("ingest");
        assert!(ingested.reference().starts_with(ARTIFACT_REF_PREFIX));
        assert_eq!(ingested.bytes, fs::metadata(&ingested.path).unwrap().len());
        let content = fs::read_to_string(&ingested.path).unwrap();
        assert!(
            !content.contains("sk-test-abcdefghijklmnopqrstuvwxyz"),
            "D10：密钥不得落 artifact"
        );
        assert!(
            content.contains("[REDACTED"),
            "必须替换为脱敏标记: {content}"
        );
        assert!(ingested.preview.contains("last"));
        assert!(!staging.exists(), "ingest 后 staging 必须清理");
        let records = storage
            .reads()
            .artifacts(&aether_core::SessionId::new(session).unwrap())
            .await
            .unwrap();
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].kind, ARTIFACT_KIND_TOOL_OUTPUT);
        storage.shutdown().await.unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn ingest_ring_keeps_last_64mb() {
        let (_dir, storage, store) = test_store();
        let session = "01J0000000000000000000000R";
        ensure_session(&storage, session).await;
        let staging = store.staging_root().join("big");
        let file = fs::File::create(&staging).unwrap();
        // 稀疏文件 64MB+4KB，尾部写入可识别文本。
        file.set_len(ARTIFACT_MAX_BYTES + 4096).unwrap();
        drop(file);
        let mut tail = fs::OpenOptions::new().append(true).open(&staging).unwrap();
        tail.write_all(b"TAIL-END").unwrap();
        drop(tail);
        let ingested = store
            .ingest_staging(session, ARTIFACT_KIND_TOOL_OUTPUT, "staging:big")
            .await
            .expect("ingest ring");
        assert_eq!(ingested.bytes, ARTIFACT_MAX_BYTES, "必须保留最后 64MB");
        let content = fs::read(&ingested.path).unwrap();
        assert!(content.ends_with(b"TAIL-END"));
        storage.shutdown().await.unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn ttl_and_session_delete_remove_owned_files_only() {
        let (_dir, storage, store) = test_store();
        let session = aether_core::SessionId::new("01J0000000000000000000000T").unwrap();
        ensure_session(&storage, session.as_str()).await;
        let owned = store
            .ingest_text(session.as_str(), ARTIFACT_KIND_REASONING, "think")
            .await
            .expect("ingest");
        // 用户文件引用（kind=file）不得被 TTL/会话删除触碰。
        let user_file = store.root().join("user-file.txt");
        fs::write(&user_file, b"user").unwrap();
        storage
            .queue()
            .execute(StoreCommand::InsertArtifact {
                artifact: ArtifactRecord {
                    id: "01J000000000000000000000A1".to_owned(),
                    session_id: session.as_str().to_owned(),
                    path: user_file.to_string_lossy().into_owned(),
                    kind: "file".to_owned(),
                    size_bytes: Some(4),
                    created_at: 0,
                },
            })
            .await
            .unwrap();
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|duration| i64::try_from(duration.as_millis()).unwrap_or(i64::MAX))
            .unwrap_or(0);
        let removed = store
            .sweep_expired(now + ARTIFACT_TTL_MS + 1)
            .await
            .unwrap();
        assert_eq!(removed, 1, "仅 owned kind 进入 TTL");
        assert!(!Path::new(&owned.path).exists());
        assert!(user_file.exists(), "用户文件引用不得被删除");
        // 会话删除清理 owned 文件。
        let owned2 = store
            .ingest_text(session.as_str(), ARTIFACT_KIND_TOOL_OUTPUT, "out")
            .await
            .expect("ingest2");
        let removed_files = store.remove_session_files(session.as_str()).await;
        assert!(removed_files >= 1);
        assert!(!Path::new(&owned2.path).exists());
        storage.shutdown().await.unwrap();
    }

    #[test]
    fn preview_tail_keeps_utf8_boundary() {
        let text = format!("{}尾", "x".repeat(OUTPUT_PREVIEW_MAX_BYTES));
        let preview = preview_tail(&text);
        assert!(preview.len() <= OUTPUT_PREVIEW_MAX_BYTES);
        assert!(preview.ends_with('尾'));
    }

    #[test]
    fn staging_path_rejects_traversal() {
        let root = PathBuf::from("data/artifacts/staging");
        assert!(staging_path_for(&root, "staging:../evil").is_none());
        assert!(staging_path_for(&root, "staging:ok-token_1").is_some());
        assert!(staging_path_for(&root, "artifact:x").is_none());
    }

    #[test]
    fn sanitize_segment_strips_separators() {
        assert_eq!(sanitize_segment("../a/b"), "___a_b");
    }
}
