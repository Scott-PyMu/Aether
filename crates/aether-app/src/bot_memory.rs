//! Bot 自有记忆存储（ADR-047 D-047-7；WBS T1-3）。
//!
//! 真相源是本地 Markdown 单文件：
//! - `<data_dir>/bots/<bot_id>/memory.md`（活跃记忆，硬上限 8 KiB）；
//! - `<data_dir>/bots/<bot_id>/archive.md`（用户手动停用的条目归档区）。
//!
//! 并发模型：所有写路径（Agent 工具调用 / UI 编辑 / 物理删除）都路由到按
//! `bot_id` 分区的**串行单写队列**（进程内 `Mutex`），并带内容哈希乐观锁：
//! 调用方携带读取时的 `expected_hash`，期间文件被其它写者改变 → 返回冲突，
//! 不覆盖。合并操作保留上一版内存快照，支持一次性撤销。
//!
//! 硬约束：禁止 `unwrap()` / `expect()` / `panic!()`（工作区 lint）。

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};

use sha2::{Digest, Sha256};

/// 活跃记忆上限（ADR-047 D-047-7：8192 字节）。
pub const BOT_MEMORY_LIMIT_BYTES: usize = 8192;
/// 活跃记忆文件名。
pub const BOT_MEMORY_FILE: &str = "memory.md";
/// 归档记忆文件名。
pub const BOT_ARCHIVE_FILE: &str = "archive.md";

/// 记忆操作错误（结构化；命令层映射为 IPC 错误）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BotMemoryError {
    /// 写入后超过 8 KiB（拒绝写入，不静默淘汰）。
    CapacityExceeded {
        current: usize,
        attempted: usize,
        limit: usize,
    },
    /// 乐观锁冲突（期间文件已被其它写者改变）。
    Conflict { expected: String, actual: String },
    /// 没有可撤销的快照。
    NothingToUndo,
    /// 文件系统错误。
    Io(String),
}

impl std::fmt::Display for BotMemoryError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::CapacityExceeded {
                current,
                attempted,
                limit,
            } => write!(
                formatter,
                "MEMORY_CAPACITY_EXCEEDED (Current: {current} bytes, Attempted: {attempted} bytes, Limit: {limit} bytes)"
            ),
            Self::Conflict { expected, actual } => write!(
                formatter,
                "记忆文件已更新（expected={expected}, actual={actual}），请重新确认"
            ),
            Self::NothingToUndo => formatter.write_str("没有可撤销的记忆版本"),
            Self::Io(detail) => write!(formatter, "记忆文件操作失败：{detail}"),
        }
    }
}

impl std::error::Error for BotMemoryError {}

impl BotMemoryError {
    /// 稳定错误码（IPC `aether_code` 复用 `invalid_value` / `conflict`）。
    pub fn code(&self) -> &'static str {
        match self {
            Self::CapacityExceeded { .. } => "too_large",
            Self::Conflict { .. } => "version_conflict",
            Self::NothingToUndo => "invalid_value",
            Self::Io(_) => "internal",
        }
    }
}

/// 读取结果（`bot.memory.get` 响应）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BotMemorySnapshot {
    pub content: String,
    pub archive: String,
    pub bytes: usize,
    pub hash: String,
}

/// 保存结果（`bot.memory.update` 响应）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BotMemorySaved {
    pub bytes: usize,
    pub hash: String,
    /// 是否保留了可撤销快照。
    pub undo_available: bool,
}

/// 单写队列 + 乐观锁 + 撤销快照。
#[derive(Debug, Clone)]
pub struct BotMemoryStore {
    root: PathBuf,
    queues: Arc<Mutex<HashMap<String, Arc<Mutex<()>>>>>,
    undo: Arc<Mutex<HashMap<String, String>>>,
}

impl BotMemoryStore {
    pub fn new(data_dir: impl Into<PathBuf>) -> Self {
        Self {
            root: data_dir.into().join("bots"),
            queues: Arc::new(Mutex::new(HashMap::new())),
            undo: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    /// 数据目录根（诊断/测试）。
    pub fn root(&self) -> &Path {
        &self.root
    }

    /// Bot 记忆目录（`<data_dir>/bots/<bot_id>/`）。
    pub fn bot_dir(&self, bot_id: &str) -> PathBuf {
        self.root.join(bot_id)
    }

    /// 活跃记忆路径。
    pub fn memory_path(&self, bot_id: &str) -> PathBuf {
        self.bot_dir(bot_id).join(BOT_MEMORY_FILE)
    }

    /// 归档记忆路径。
    pub fn archive_path(&self, bot_id: &str) -> PathBuf {
        self.bot_dir(bot_id).join(BOT_ARCHIVE_FILE)
    }

    fn queue_for(&self, bot_id: &str) -> Arc<Mutex<()>> {
        let mut queues = lock(&self.queues);
        queues
            .entry(bot_id.to_owned())
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone()
    }

    /// 在单写队列内执行（同 Bot 的写路径严格串行）。
    fn with_queue<T>(
        &self,
        bot_id: &str,
        action: impl FnOnce() -> Result<T, BotMemoryError>,
    ) -> Result<T, BotMemoryError> {
        let queue = self.queue_for(bot_id);
        let guard = queue
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let result = action();
        drop(guard);
        result
    }

    /// 读取活跃/归档记忆。
    pub fn read(&self, bot_id: &str) -> Result<BotMemorySnapshot, BotMemoryError> {
        self.with_queue(bot_id, || {
            let content = read_optional(&self.memory_path(bot_id))?;
            let archive = read_optional(&self.archive_path(bot_id))?;
            Ok(BotMemorySnapshot {
                bytes: content.len(),
                hash: content_hash(&content),
                content,
                archive,
            })
        })
    }

    /// UI/Agent 保存（乐观锁 + 8 KiB 上限 + 撤销快照）。
    ///
    /// `expected_hash` 为读取时 [`BotMemorySnapshot::hash`]；`None` 表示首次写入/覆盖。
    pub fn update(
        &self,
        bot_id: &str,
        content: &str,
        archive: &str,
        expected_hash: Option<&str>,
    ) -> Result<BotMemorySaved, BotMemoryError> {
        self.with_queue(bot_id, || {
            let current = read_optional(&self.memory_path(bot_id))?;
            if let Some(expected) = expected_hash {
                let actual = content_hash(&current);
                if expected != actual {
                    return Err(BotMemoryError::Conflict {
                        expected: expected.to_owned(),
                        actual,
                    });
                }
            }
            let attempted = content.len();
            if attempted > BOT_MEMORY_LIMIT_BYTES {
                return Err(BotMemoryError::CapacityExceeded {
                    current: current.len(),
                    attempted,
                    limit: BOT_MEMORY_LIMIT_BYTES,
                });
            }
            let memory_path = self.memory_path(bot_id);
            let archive_path = self.archive_path(bot_id);
            write_atomic(&memory_path, content.as_bytes())?;
            write_atomic(&archive_path, archive.as_bytes())?;
            let mut undo = lock(&self.undo);
            undo.insert(bot_id.to_owned(), current);
            Ok(BotMemorySaved {
                bytes: attempted,
                hash: content_hash(content),
                undo_available: true,
            })
        })
    }

    /// Agent 写入路径：强制检查容量与哈希（与 UI 同一单写队列）。
    pub fn write_agent(
        &self,
        bot_id: &str,
        content: &str,
        base_hash: Option<&str>,
    ) -> Result<BotMemorySaved, BotMemoryError> {
        let archive = self.read(bot_id)?.archive;
        self.update(bot_id, content, &archive, base_hash)
    }

    /// 原子读改写（Agent `memory.append` 语义）：在同一单写队列内读取当前内容、
    /// 应用变换并校验容量，避免外部读-改-写竞争。
    pub fn mutate(
        &self,
        bot_id: &str,
        transform: impl FnOnce(&str) -> String,
    ) -> Result<BotMemorySaved, BotMemoryError> {
        self.with_queue(bot_id, || {
            let current = read_optional(&self.memory_path(bot_id))?;
            let next = transform(&current);
            let attempted = next.len();
            if attempted > BOT_MEMORY_LIMIT_BYTES {
                return Err(BotMemoryError::CapacityExceeded {
                    current: current.len(),
                    attempted,
                    limit: BOT_MEMORY_LIMIT_BYTES,
                });
            }
            write_atomic(&self.memory_path(bot_id), next.as_bytes())?;
            let archive = read_optional(&self.archive_path(bot_id))?;
            write_atomic(&self.archive_path(bot_id), archive.as_bytes())?;
            let mut undo = lock(&self.undo);
            undo.insert(bot_id.to_owned(), current);
            Ok(BotMemorySaved {
                bytes: attempted,
                hash: content_hash(&next),
                undo_available: true,
            })
        })
    }

    /// 合并前快照撤销（一次性；恢复后清除快照）。
    pub fn undo(&self, bot_id: &str) -> Result<BotMemorySnapshot, BotMemoryError> {
        let previous = {
            let mut undo = lock(&self.undo);
            undo.remove(bot_id).ok_or(BotMemoryError::NothingToUndo)?
        };
        self.with_queue(bot_id, || {
            let archive = read_optional(&self.archive_path(bot_id))?;
            write_atomic(&self.memory_path(bot_id), previous.as_bytes())?;
            let content = previous;
            Ok(BotMemorySnapshot {
                bytes: content.len(),
                hash: content_hash(&content),
                content,
                archive,
            })
        })
    }

    /// 物理删除 Bot 时同步清除目录与队列/快照。
    pub fn remove_bot_dir(&self, bot_id: &str) -> Result<(), BotMemoryError> {
        self.with_queue(bot_id, || {
            let dir = self.bot_dir(bot_id);
            if dir.exists() {
                fs::remove_dir_all(&dir).map_err(|error| {
                    BotMemoryError::Io(format!("删除 {} 失败：{error}", dir.display()))
                })?;
            }
            Ok(())
        })?;
        let mut queues = lock(&self.queues);
        queues.remove(bot_id);
        let mut undo = lock(&self.undo);
        undo.remove(bot_id);
        Ok(())
    }
}

fn read_optional(path: &Path) -> Result<String, BotMemoryError> {
    match fs::read(path) {
        Ok(bytes) => Ok(String::from_utf8_lossy(&bytes).into_owned()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(String::new()),
        Err(error) => Err(BotMemoryError::Io(format!(
            "读取 {} 失败：{error}",
            path.display()
        ))),
    }
}

/// 原子写：同目录临时文件 + rename（崩溃时保留旧版本）。
fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), BotMemoryError> {
    let Some(parent) = path.parent() else {
        return Err(BotMemoryError::Io(format!(
            "路径无父目录：{}",
            path.display()
        )));
    };
    fs::create_dir_all(parent)
        .map_err(|error| BotMemoryError::Io(format!("创建 {} 失败：{error}", parent.display())))?;
    let temp = parent.join(format!(
        ".{}.tmp",
        path.file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("memory")
    ));
    fs::write(&temp, bytes)
        .map_err(|error| BotMemoryError::Io(format!("写入 {} 失败：{error}", temp.display())))?;
    fs::rename(&temp, path).map_err(|error| {
        let _ = fs::remove_file(&temp);
        BotMemoryError::Io(format!("替换 {} 失败：{error}", path.display()))
    })
}

/// 内容哈希（sha256 小写十六进制；空内容也有稳定哈希）。
pub fn content_hash(content: &str) -> String {
    hex::encode(Sha256::digest(content.as_bytes()))
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn store(label: &str) -> (tempfile::TempDir, BotMemoryStore) {
        let dir = tempfile::tempdir().expect("tempdir");
        let store = BotMemoryStore::new(dir.path().join(label));
        (dir, store)
    }

    #[test]
    fn write_read_round_trip_and_capacity_limit() {
        let (_dir, store) = store("roundtrip");
        let saved = store
            .write_agent("01BOT", "## 偏好\n- 使用 thiserror", None)
            .expect("write");
        assert_eq!(saved.bytes, "## 偏好\n- 使用 thiserror".len());
        let snapshot = store.read("01BOT").expect("read");
        assert_eq!(snapshot.content, "## 偏好\n- 使用 thiserror");
        assert_eq!(snapshot.hash, content_hash(&snapshot.content));

        let too_large = "x".repeat(BOT_MEMORY_LIMIT_BYTES + 1);
        let error = store.write_agent("01BOT", &too_large, None).unwrap_err();
        assert!(matches!(error, BotMemoryError::CapacityExceeded { .. }));
        assert_eq!(store.read("01BOT").unwrap().content, snapshot.content);
    }

    #[test]
    fn optimistic_lock_rejects_stale_writer_and_undo_restores() {
        let (_dir, store) = store("optimistic");
        store.write_agent("01BOT", "v1", None).expect("v1");
        let hash = store.read("01BOT").unwrap().hash;
        store.write_agent("01BOT", "v2", Some(&hash)).expect("v2");

        let error = store.write_agent("01BOT", "v3", Some(&hash)).unwrap_err();
        assert!(matches!(error, BotMemoryError::Conflict { .. }));

        let restored = store.undo("01BOT").expect("undo");
        assert_eq!(restored.content, "v1");
        assert!(matches!(
            store.undo("01BOT").unwrap_err(),
            BotMemoryError::NothingToUndo
        ));
    }

    #[test]
    fn concurrent_writers_are_serialized_and_never_lose_updates() {
        let (_dir, store) = store("concurrent");
        let store = Arc::new(store);
        let mut handles = Vec::new();
        for index in 0..16 {
            let store = Arc::clone(&store);
            handles.push(std::thread::spawn(move || {
                store
                    .mutate("01BOT", |current| format!("{current}{index},"))
                    .expect("write");
            }));
        }
        for handle in handles {
            handle.join().expect("join");
        }
        let content = store.read("01BOT").unwrap().content;
        assert_eq!(
            content.matches(',').count(),
            16,
            "16 次写入全部保留：{content}"
        );
    }

    #[test]
    fn removable_bot_dir_clears_memory() {
        let (_dir, store) = store("remove");
        store.write_agent("01BOT", "memory", None).unwrap();
        assert!(store.memory_path("01BOT").exists());
        store.remove_bot_dir("01BOT").unwrap();
        assert!(!store.bot_dir("01BOT").exists());
        assert_eq!(store.read("01BOT").unwrap().content, "");
    }
}
