//! ADR-044 I4c Stage 1: full-access sandbox workspace primitives.
//!
//! The official CLIs run with their own approvals/sandbox bypassed. Stage 1
//! isolates a session in a disposable git worktree (or a plain directory copy
//! for non-git workspaces) so destructive operations cannot wipe the user's
//! original workspace. See `docs/ADR-044-I4c-Stage1-安全设计.md` for the
//! staged security design.
//!
//! This module is transport-agnostic: session creation wires the clone and
//! session deletion wires cleanup; the diff/apply UI is a later increment.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{SystemTime, UNIX_EPOCH};

use aether_core::{Workspace, WorkspaceId, WorkspaceTransport};
use serde::{Deserialize, Serialize};

/// Sandbox workspace names are prefixed so cleanup/UI can identify them.
pub const SANDBOX_NAME_PREFIX: &str = "[sandbox] ";

/// Build a user-visible workspace name for a sandbox clone.
pub fn sandbox_workspace_name(base_name: &str) -> String {
    format!("{SANDBOX_NAME_PREFIX}{base_name}")
}

/// Whether a workspace name belongs to an Aether sandbox clone.
pub fn is_sandbox_workspace_name(name: &str) -> bool {
    name.starts_with(SANDBOX_NAME_PREFIX)
}

/// Whether a workspace uses git (worktree clone) or a plain directory copy.
pub fn is_git_workspace(root: &Path) -> bool {
    root.join(".git").exists()
}

/// How a sandbox workspace was materialized.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SandboxKind {
    /// Detached git worktree sharing the base repository's object store.
    Worktree,
    /// Full directory copy for non-git workspaces.
    Copy,
}

/// Sidecar metadata kept next to the sandbox directory.
///
/// Storing the base root outside the sandbox keeps cleanup independent of
/// git metadata that the agent can rewrite from inside the sandbox.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SandboxMeta {
    pub version: u32,
    pub kind: SandboxKind,
    pub base_root: String,
    pub created_at: i64,
}

/// File/byte limits for a plain directory copy. They stop a mistaken
/// whole-drive workspace from filling the data volume before the copy finishes.
#[derive(Debug, Clone, Copy)]
pub struct CopyLimits {
    pub max_files: u64,
    pub max_bytes: u64,
}

impl Default for CopyLimits {
    fn default() -> Self {
        Self {
            max_files: 1_000_000,
            max_bytes: 20 * 1024 * 1024 * 1024,
        }
    }
}

/// What a plain directory copy actually copied.
#[derive(Debug, Clone, Copy, Default)]
pub struct CopyStats {
    pub files: u64,
    pub bytes: u64,
    pub dirs: u64,
    pub skipped_links: u64,
}

/// Create a detached git worktree at `sandbox_root` from `base_root` HEAD.
///
/// The caller owns the sandbox path and must remove it with [`remove`].
pub fn prepare(base_root: &Path, sandbox_root: &Path) -> Result<(), String> {
    if !base_root.is_dir() {
        return Err(format!(
            "sandbox: 基础工作区不存在：{}",
            base_root.display()
        ));
    }
    if !is_git_workspace(base_root) {
        return Err(format!(
            "sandbox: 仅支持 git 工作区（{} 缺少 .git）",
            base_root.display()
        ));
    }
    if path_present(sandbox_root) {
        return Err(format!(
            "sandbox: 目标已存在，拒绝覆盖：{}",
            sandbox_root.display()
        ));
    }
    if let Some(parent) = sandbox_root.parent() {
        fs::create_dir_all(parent)
            .map_err(|error| format!("sandbox: 创建父目录失败（{}）：{error}", parent.display()))?;
    }
    let output = Command::new("git")
        .arg("-C")
        .arg(base_root)
        .args(["worktree", "add", "--detach"])
        .arg(sandbox_root)
        .arg("HEAD")
        .output()
        .map_err(|error| format!("sandbox: git worktree add 启动失败：{error}"))?;
    if !output.status.success() {
        return Err(format!(
            "sandbox: git worktree add 失败：{}",
            stderr_of(&output)
        ));
    }
    Ok(())
}

/// Human-readable change summary for the sandbox (status + diffstat).
pub fn diff_summary(sandbox_root: &Path) -> Result<String, String> {
    let status = run_git(sandbox_root, &["status", "--porcelain"])?;
    let stat = run_git(sandbox_root, &["diff", "--stat", "HEAD"])?;
    Ok(format!("status:\n{status}\ndiff:\n{stat}"))
}

/// Binary-safe patch for tracked changes in the sandbox.
///
/// Untracked files are reported by [`diff_summary`] but are not included in
/// this patch; Stage 1a requires manual handling for new files.
pub fn diff_patch(sandbox_root: &Path) -> Result<String, String> {
    run_git(sandbox_root, &["diff", "--binary", "HEAD"])
}

/// Apply a sandbox patch to the original workspace with 3-way merge.
pub fn apply_patch(base_root: &Path, patch: &str) -> Result<(), String> {
    if patch.trim().is_empty() {
        return Ok(());
    }
    let mut child = Command::new("git")
        .arg("-C")
        .arg(base_root)
        .args(["apply", "--3way", "--whitespace=nowarn", "-"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| format!("sandbox: git apply 启动失败：{error}"))?;
    if let Some(stdin) = child.stdin.as_mut() {
        stdin
            .write_all(patch.as_bytes())
            .map_err(|error| format!("sandbox: 写入 patch 失败：{error}"))?;
    }
    let output = child
        .wait_with_output()
        .map_err(|error| format!("sandbox: git apply 等待失败：{error}"))?;
    if !output.status.success() {
        return Err(format!("sandbox: git apply 失败：{}", stderr_of(&output)));
    }
    Ok(())
}

/// Remove a sandbox worktree; falls back to directory removal if git refuses.
pub fn remove(base_root: &Path, sandbox_root: &Path) -> Result<(), String> {
    if path_present(sandbox_root) {
        // A sandbox root replaced by a symlink/junction must be unlinked, never
        // traversed: `remove_dir_all` would otherwise reach foreign content.
        if is_reparse_point(sandbox_root)? {
            return remove_dir_or_link(sandbox_root);
        }
        let output = Command::new("git")
            .arg("-C")
            .arg(base_root)
            .args(["worktree", "remove", "--force"])
            .arg(sandbox_root)
            .output()
            .map_err(|error| format!("sandbox: git worktree remove 启动失败：{error}"))?;
        if !output.status.success() {
            remove_dir_or_link(sandbox_root)?;
        }
    }
    let _ = Command::new("git")
        .arg("-C")
        .arg(base_root)
        .args(["worktree", "prune"])
        .output();
    Ok(())
}

/// Remove a plain directory copy. Refuses to touch arbitrary user directories.
pub fn remove_copy(sandbox_root: &Path) -> Result<(), String> {
    if !path_present(sandbox_root) {
        return Ok(());
    }
    let parent_is_sandboxes = sandbox_root
        .parent()
        .and_then(Path::file_name)
        .and_then(|name| name.to_str())
        == Some("sandboxes");
    if !parent_is_sandboxes {
        return Err(format!(
            "sandbox: 拒绝删除非 sandboxes 目录：{}",
            sandbox_root.display()
        ));
    }
    remove_dir_or_link(sandbox_root)
}

fn remove_dir_or_link(path: &Path) -> Result<(), String> {
    if is_reparse_point(path)? {
        #[cfg(windows)]
        let result = fs::remove_dir(path);
        #[cfg(not(windows))]
        let result = fs::remove_file(path);
        result.map_err(|error| {
            format!(
                "sandbox: 删除 sandbox 链接失败（{}）：{error}",
                path.display()
            )
        })
    } else {
        fs::remove_dir_all(path).map_err(|error| {
            format!(
                "sandbox: 删除 sandbox 目录失败（{}）：{error}",
                path.display()
            )
        })
    }
}

fn path_present(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok()
}

/// Canonicalize the deepest existing ancestor and re-append missing segments.
///
/// Used for containment checks where the destination does not exist yet. It
/// also strips Windows verbatim prefixes consistently on both sides.
fn canonicalish(path: &Path) -> PathBuf {
    let mut suffix = Vec::new();
    let mut current = path;
    loop {
        if let Ok(mut resolved) = current.canonicalize() {
            for part in suffix.iter().rev() {
                resolved.push(part);
            }
            return resolved;
        }
        match (current.parent(), current.file_name()) {
            (Some(parent), Some(name)) => {
                suffix.push(name.to_os_string());
                current = parent;
            }
            _ => return path.to_path_buf(),
        }
    }
}

fn is_reparse_point(path: &Path) -> Result<bool, String> {
    let meta = fs::symlink_metadata(path)
        .map_err(|error| format!("sandbox: 读取路径属性失败（{}）：{error}", path.display()))?;
    Ok(is_reparse_meta(&meta))
}

fn is_reparse_meta(meta: &fs::Metadata) -> bool {
    // Rust reports symlinks, junctions, and mount points as symlinks on
    // Windows, so this is the safe "do not traverse" test. Other reparse-point
    // files (e.g. cloud placeholders) are copied normally.
    if meta.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        // Unknown directory reparse points are not traversed.
        if meta.is_dir() && meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return true;
        }
    }
    false
}

/// Resolve a conventional sandbox path under the Aether data directory.
pub fn default_sandbox_path(data_dir: &Path, sandbox_id: &str) -> PathBuf {
    data_dir.join("sandboxes").join(sandbox_id)
}

/// Sidecar path holding [`SandboxMeta`] for a sandbox.
pub fn default_sandbox_meta_path(data_dir: &Path, sandbox_id: &str) -> PathBuf {
    data_dir
        .join("sandboxes")
        .join(format!("{sandbox_id}.json"))
}

/// Read sidecar metadata; missing or malformed metadata returns `None`.
pub fn read_sandbox_meta(data_dir: &Path, sandbox_id: &str) -> Option<SandboxMeta> {
    let path = default_sandbox_meta_path(data_dir, sandbox_id);
    let text = fs::read_to_string(&path).ok()?;
    match serde_json::from_str(&text) {
        Ok(meta) => Some(meta),
        Err(error) => {
            tracing::warn!(
                path = %path.display(),
                error = %error,
                "sandbox 元数据解析失败（按目录内容回退）"
            );
            None
        }
    }
}

fn write_sandbox_meta(data_dir: &Path, sandbox_id: &str, meta: &SandboxMeta) -> Result<(), String> {
    let path = default_sandbox_meta_path(data_dir, sandbox_id);
    let text = serde_json::to_string(meta)
        .map_err(|error| format!("sandbox: 元数据序列化失败：{error}"))?;
    fs::write(&path, text)
        .map_err(|error| format!("sandbox: 元数据写入失败（{}）：{error}", path.display()))
}

/// Remove sidecar metadata after the sandbox directory is gone.
pub fn remove_sandbox_meta(data_dir: &Path, sandbox_id: &str) {
    let path = default_sandbox_meta_path(data_dir, sandbox_id);
    let _ = fs::remove_file(path);
}

/// Copy a non-git workspace into `sandbox_root` with production limits.
pub fn prepare_copy(base_root: &Path, sandbox_root: &Path) -> Result<CopyStats, String> {
    copy_tree(base_root, sandbox_root, copy_limits_from_env())
}

/// Default copy limits, with an escape hatch for large workspaces.
///
/// `AETHER_SANDBOX_MAX_FILES` / `AETHER_SANDBOX_MAX_BYTES` accept positive
/// integers; invalid values keep the default.
pub fn copy_limits_from_env() -> CopyLimits {
    let mut limits = CopyLimits::default();
    if let Ok(value) = std::env::var("AETHER_SANDBOX_MAX_FILES") {
        if let Ok(parsed) = value.parse::<u64>() {
            limits.max_files = parsed;
        }
    }
    if let Ok(value) = std::env::var("AETHER_SANDBOX_MAX_BYTES") {
        if let Ok(parsed) = value.parse::<u64>() {
            limits.max_bytes = parsed;
        }
    }
    limits
}

/// Recursively copy `base_root` into `sandbox_root`.
///
/// Symlinks/junctions are skipped (never followed), so a link inside the
/// workspace cannot pull external files into the sandbox or escape the copy.
/// The partial destination is removed if the copy fails or exceeds `limits`.
pub fn copy_tree(
    base_root: &Path,
    sandbox_root: &Path,
    limits: CopyLimits,
) -> Result<CopyStats, String> {
    if !base_root.is_dir() {
        return Err(format!(
            "sandbox: 基础工作区不存在：{}",
            base_root.display()
        ));
    }
    if path_present(sandbox_root) {
        return Err(format!(
            "sandbox: 目标已存在，拒绝覆盖：{}",
            sandbox_root.display()
        ));
    }
    let source = base_root.canonicalize().map_err(|error| {
        format!(
            "sandbox: 解析工作区路径失败（{}）：{error}",
            base_root.display()
        )
    })?;
    let destination = canonicalish(sandbox_root);
    if destination.starts_with(&source) {
        return Err(format!(
            "sandbox: 副本目标位于工作区内（{}），拒绝递归复制",
            sandbox_root.display()
        ));
    }
    fs::create_dir_all(sandbox_root).map_err(|error| {
        format!(
            "sandbox: 创建副本目录失败（{}）：{error}",
            sandbox_root.display()
        )
    })?;
    let mut stats = CopyStats::default();
    if let Err(error) = copy_dir_contents(base_root, sandbox_root, limits, &mut stats, 0) {
        let _ = remove_dir_or_link(sandbox_root);
        return Err(error);
    }
    Ok(stats)
}

const MAX_COPY_DEPTH: u32 = 128;

fn copy_dir_contents(
    src: &Path,
    dst: &Path,
    limits: CopyLimits,
    stats: &mut CopyStats,
    depth: u32,
) -> Result<(), String> {
    if depth > MAX_COPY_DEPTH {
        return Err(format!(
            "sandbox: 目录层级超过 sandbox 复制上限（{MAX_COPY_DEPTH}）；请缩小工作区或改用 git 工作区"
        ));
    }
    let entries = fs::read_dir(src)
        .map_err(|error| format!("sandbox: 读取目录失败（{}）：{error}", src.display()))?;
    for entry in entries {
        let entry = entry
            .map_err(|error| format!("sandbox: 读取目录项失败（{}）：{error}", src.display()))?;
        let path = entry.path();
        // `DirEntry::metadata` does not traverse symlinks; on Windows the
        // reparse-point check also covers junctions.
        let meta = entry.metadata().map_err(|error| {
            format!("sandbox: 读取目录项属性失败（{}）：{error}", path.display())
        })?;
        if is_reparse_meta(&meta) {
            stats.skipped_links = stats.skipped_links.saturating_add(1);
            continue;
        }
        let target = dst.join(entry.file_name());
        if meta.is_dir() {
            fs::create_dir(&target).map_err(|error| {
                format!(
                    "sandbox: 创建副本子目录失败（{}）：{error}",
                    target.display()
                )
            })?;
            stats.dirs = stats.dirs.saturating_add(1);
            copy_dir_contents(&path, &target, limits, stats, depth + 1)?;
        } else if meta.is_file() {
            stats.files = stats.files.saturating_add(1);
            stats.bytes = stats.bytes.saturating_add(meta.len());
            if stats.files > limits.max_files {
                return Err(format!(
                    "sandbox: 工作区文件数超过 sandbox 复制上限（{}）；请改用 git 工作区或缩小工作区",
                    limits.max_files
                ));
            }
            if stats.bytes > limits.max_bytes {
                return Err(format!(
                    "sandbox: 工作区大小超过 sandbox 复制上限（{} GiB）；请改用 git 工作区或缩小工作区",
                    limits.max_bytes / (1024 * 1024 * 1024)
                ));
            }
            fs::copy(&path, &target).map_err(|error| {
                format!(
                    "sandbox: 复制文件失败（{} → {}）：{error}",
                    path.display(),
                    target.display()
                )
            })?;
        } else {
            stats.skipped_links = stats.skipped_links.saturating_add(1);
        }
    }
    Ok(())
}

/// Whether `root` is a sandbox path managed by Aether for this data directory.
///
/// Cleanup must never act on an arbitrary user workspace that merely carries
/// the `[sandbox]` name prefix. Both sides are canonicalized when possible so
/// `..` segments and junctions cannot smuggle in a foreign path.
pub fn is_managed_sandbox_root(data_dir: &Path, root: &Path) -> bool {
    let sandboxes = canonicalish(&data_dir.join("sandboxes"));
    let root = canonicalish(root);
    root != sandboxes && root.starts_with(&sandboxes)
}

/// Resolve the original repository root of a sandbox worktree.
///
/// Used for cleanup when the sandbox `Workspace` row no longer records the
/// base path. Returns `None` for non-worktrees or unreadable git metadata.
pub fn base_root_of(sandbox_root: &Path) -> Option<PathBuf> {
    let output = Command::new("git")
        .arg("-C")
        .arg(sandbox_root)
        .args(["rev-parse", "--git-common-dir"])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let common = PathBuf::from(text.trim());
    let common = if common.is_absolute() {
        common
    } else {
        sandbox_root.join(common)
    };
    common.parent().map(Path::to_path_buf)
}

/// Create a disposable sandbox workspace for `base` under `data_dir`.
///
/// Git workspaces use a detached worktree; all other directories are copied.
/// The returned [`Workspace`] row points at the sandbox; the caller is
/// responsible for persisting it and for removing it when the session ends.
pub fn prepare_workspace(
    base: &Workspace,
    data_dir: &Path,
    sandbox_id: WorkspaceId,
) -> Result<Workspace, String> {
    let base_root = PathBuf::from(&base.root_path);
    let sandbox_root = default_sandbox_path(data_dir, sandbox_id.as_str());
    // 数据目录若位于工作区内，复制会递归进入 sandbox 自身；git worktree 也会
    // 把管理目录塞进工作区。这里统一拒绝，要求用户把数据目录移出工作区。
    let base_canonical = base_root.canonicalize().map_err(|error| {
        format!(
            "sandbox: 解析工作区路径失败（{}）：{error}",
            base_root.display()
        )
    })?;
    fs::create_dir_all(data_dir).map_err(|error| {
        format!(
            "sandbox: 创建数据目录失败（{}）：{error}",
            data_dir.display()
        )
    })?;
    let data_canonical = data_dir.canonicalize().map_err(|error| {
        format!(
            "sandbox: 解析数据目录失败（{}）：{error}",
            data_dir.display()
        )
    })?;
    if default_sandbox_path(&data_canonical, sandbox_id.as_str()).starts_with(&base_canonical) {
        return Err(format!(
            "sandbox: 数据目录位于工作区内（{}），无法创建 sandbox；请把数据目录移出工作区",
            data_dir.display()
        ));
    }
    let now = now_ms();
    let kind = if is_git_workspace(&base_root) {
        prepare(&base_root, &sandbox_root)?;
        SandboxKind::Worktree
    } else {
        let stats = prepare_copy(&base_root, &sandbox_root)?;
        tracing::info!(
            base = %base.id,
            sandbox = %sandbox_id,
            files = stats.files,
            bytes = stats.bytes,
            dirs = stats.dirs,
            skipped_links = stats.skipped_links,
            "sandbox 目录副本已创建"
        );
        SandboxKind::Copy
    };
    let meta = SandboxMeta {
        version: 1,
        kind,
        base_root: base.root_path.clone(),
        created_at: now,
    };
    if let Err(error) = write_sandbox_meta(data_dir, sandbox_id.as_str(), &meta) {
        let _ = match kind {
            SandboxKind::Worktree => remove(&base_root, &sandbox_root),
            SandboxKind::Copy => remove_copy(&sandbox_root),
        };
        return Err(error);
    }
    Ok(Workspace {
        id: sandbox_id,
        name: sandbox_workspace_name(&base.name),
        root_path: sandbox_root.to_string_lossy().to_string(),
        memory_files: Vec::new(),
        transport: WorkspaceTransport::Local,
        ssh: None,
        created_at: now,
        updated_at: now,
    })
}

/// Remove a prepared sandbox and its sidecar; never touches the DB row.
///
/// Used when session creation fails after the sandbox was materialized.
pub fn discard_workspace(data_dir: &Path, workspace: &Workspace) -> bool {
    let sandbox_root = PathBuf::from(&workspace.root_path);
    if !is_managed_sandbox_root(data_dir, &sandbox_root) {
        tracing::warn!(
            workspace = %workspace.id,
            root = %workspace.root_path,
            "拒绝清理不在受管目录的 sandbox"
        );
        return false;
    }
    if !path_present(&sandbox_root) {
        remove_sandbox_meta(data_dir, workspace.id.as_str());
        return true;
    }
    let meta = read_sandbox_meta(data_dir, workspace.id.as_str());
    let kind = meta.as_ref().map(|meta| meta.kind).unwrap_or_else(|| {
        if sandbox_root.join(".git").exists() {
            SandboxKind::Worktree
        } else {
            SandboxKind::Copy
        }
    });
    let result = match kind {
        SandboxKind::Worktree => {
            let base = meta
                .as_ref()
                .map(|meta| PathBuf::from(&meta.base_root))
                .or_else(|| base_root_of(&sandbox_root));
            match base {
                Some(base) => remove(&base, &sandbox_root),
                None => Err("sandbox: worktree 基路径不可解析".to_owned()),
            }
        }
        SandboxKind::Copy => remove_copy(&sandbox_root),
    };
    match result {
        Ok(()) => {
            remove_sandbox_meta(data_dir, workspace.id.as_str());
            true
        }
        Err(error) => {
            tracing::warn!(
                workspace = %workspace.id,
                root = %workspace.root_path,
                error = %error,
                "sandbox 回收失败（保留目录供后续清理）"
            );
            false
        }
    }
}

fn now_ms() -> i64 {
    match SystemTime::now().duration_since(UNIX_EPOCH) {
        Ok(duration) => i64::try_from(duration.as_millis()).unwrap_or(i64::MAX),
        Err(_) => 0,
    }
}

fn run_git(cwd: &Path, args: &[&str]) -> Result<String, String> {
    let output = Command::new("git")
        .arg("-C")
        .arg(cwd)
        .args(args)
        .output()
        .map_err(|error| format!("sandbox: git 启动失败：{error}"))?;
    if !output.status.success() {
        return Err(format!(
            "sandbox: git 失败（{}）：{}",
            args.join(" "),
            stderr_of(&output)
        ));
    }
    Ok(String::from_utf8_lossy(&output.stdout).to_string())
}

fn stderr_of(output: &std::process::Output) -> String {
    String::from_utf8_lossy(&output.stderr).trim().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn git(cwd: &Path, args: &[&str]) {
        let status = Command::new("git")
            .arg("-C")
            .arg(cwd)
            .args(args)
            .status()
            .expect("git spawn");
        assert!(status.success(), "git {:?} failed", args);
    }

    fn init_repo(root: &Path) {
        git(root, &["init"]);
        git(root, &["config", "user.email", "sandbox@example.invalid"]);
        git(root, &["config", "user.name", "Aether Sandbox Test"]);
        fs::write(root.join("notes.txt"), "original\n").expect("write notes");
        git(root, &["add", "notes.txt"]);
        git(root, &["commit", "-m", "initial"]);
    }

    #[test]
    fn sandbox_name_prefix_round_trip() {
        let name = sandbox_workspace_name("demo");
        assert!(is_sandbox_workspace_name(&name));
        assert!(!is_sandbox_workspace_name("demo"));
    }

    #[test]
    fn prepare_diff_apply_remove_round_trip() {
        let temp = tempfile::tempdir().expect("tempdir");
        let base = temp.path().join("base");
        let sandbox = temp.path().join("sandbox");
        fs::create_dir_all(&base).expect("base");
        init_repo(&base);

        prepare(&base, &sandbox).expect("prepare");
        assert!(sandbox.join("notes.txt").is_file());
        assert_eq!(
            base_root_of(&sandbox)
                .expect("base root")
                .canonicalize()
                .expect("canonical"),
            base.canonicalize().expect("canonical base")
        );

        fs::write(sandbox.join("notes.txt"), "changed in sandbox\n").expect("write sandbox");
        let summary = diff_summary(&sandbox).expect("summary");
        assert!(summary.contains("notes.txt"));
        let patch = diff_patch(&sandbox).expect("patch");
        assert!(patch.contains("changed in sandbox"));

        apply_patch(&base, &patch).expect("apply");
        let applied = fs::read_to_string(base.join("notes.txt")).expect("read base");
        assert!(applied.contains("changed in sandbox"));

        remove(&base, &sandbox).expect("remove");
        assert!(!sandbox.exists());
        assert!(base.join("notes.txt").is_file());
    }

    #[test]
    fn deleting_everything_in_sandbox_keeps_base() {
        let temp = tempfile::tempdir().expect("tempdir");
        let base = temp.path().join("base");
        let sandbox = temp.path().join("sandbox");
        fs::create_dir_all(&base).expect("base");
        init_repo(&base);

        prepare(&base, &sandbox).expect("prepare");
        fs::remove_file(sandbox.join("notes.txt")).expect("delete in sandbox");
        assert!(!sandbox.join("notes.txt").exists());
        assert!(base.join("notes.txt").is_file());

        remove(&base, &sandbox).expect("remove");
        assert!(base.join("notes.txt").is_file());
    }

    #[test]
    fn prepare_workspace_builds_named_sandbox_row() {
        let temp = tempfile::tempdir().expect("tempdir");
        let base_dir = temp.path().join("base");
        fs::create_dir_all(&base_dir).expect("base");
        init_repo(&base_dir);

        let base = Workspace {
            id: WorkspaceId::new("01J8ZQ5R0N7W9Y8X6V4T2S0K1A").expect("base id"),
            name: "Demo".to_owned(),
            root_path: base_dir.to_string_lossy().to_string(),
            memory_files: Vec::new(),
            transport: WorkspaceTransport::Local,
            ssh: None,
            created_at: 0,
            updated_at: 0,
        };
        let sandbox_id = WorkspaceId::new("01J8ZQ5R0N7W9Y8X6V4T2S0K1B").expect("sandbox id");
        let sandbox =
            prepare_workspace(&base, temp.path(), sandbox_id.clone()).expect("prepare workspace");
        assert_eq!(sandbox.id, sandbox_id);
        assert!(is_sandbox_workspace_name(&sandbox.name));
        assert!(Path::new(&sandbox.root_path).join("notes.txt").is_file());
        let meta = read_sandbox_meta(temp.path(), sandbox.id.as_str()).expect("meta");
        assert_eq!(meta.kind, SandboxKind::Worktree);
        assert_eq!(meta.base_root, base.root_path);

        remove(&base_dir, Path::new(&sandbox.root_path)).expect("remove");
        assert!(!Path::new(&sandbox.root_path).exists());
        assert!(base_dir.join("notes.txt").is_file());
    }

    #[test]
    fn prepare_workspace_copies_non_git_tree() {
        let temp = tempfile::tempdir().expect("tempdir");
        let data_dir = temp.path().join("data");
        let base_dir = temp.path().join("plain");
        fs::create_dir_all(base_dir.join("src")).expect("base");
        fs::write(base_dir.join("notes.txt"), "original\n").expect("notes");
        fs::write(base_dir.join("src").join("main.rs"), "fn main() {}\n").expect("main");

        let base = Workspace {
            id: WorkspaceId::new("01J8ZQ5R0N7W9Y8X6V4T2S0K1A").expect("base id"),
            name: "Plain".to_owned(),
            root_path: base_dir.to_string_lossy().to_string(),
            memory_files: Vec::new(),
            transport: WorkspaceTransport::Local,
            ssh: None,
            created_at: 0,
            updated_at: 0,
        };
        let sandbox_id = WorkspaceId::new("01J8ZQ5R0N7W9Y8X6V4T2S0K1B").expect("sandbox id");
        let sandbox =
            prepare_workspace(&base, &data_dir, sandbox_id.clone()).expect("prepare workspace");
        let sandbox_root = Path::new(&sandbox.root_path);
        assert!(is_sandbox_workspace_name(&sandbox.name));
        assert!(sandbox_root.join("notes.txt").is_file());
        assert!(sandbox_root.join("src").join("main.rs").is_file());
        let meta = read_sandbox_meta(&data_dir, sandbox.id.as_str()).expect("meta");
        assert_eq!(meta.kind, SandboxKind::Copy);
        assert_eq!(meta.base_root, base.root_path);

        fs::write(sandbox_root.join("notes.txt"), "changed\n").expect("write sandbox");
        assert_eq!(
            fs::read_to_string(base_dir.join("notes.txt")).expect("base notes"),
            "original\n"
        );

        discard_workspace(&data_dir, &sandbox);
        assert!(!sandbox_root.exists());
        assert!(base_dir.join("notes.txt").is_file());
        assert!(read_sandbox_meta(&data_dir, sandbox.id.as_str()).is_none());
    }

    #[test]
    fn prepare_workspace_rejects_data_dir_inside_base() {
        let temp = tempfile::tempdir().expect("tempdir");
        let base_dir = temp.path().join("project");
        fs::create_dir_all(&base_dir).expect("base");
        fs::write(base_dir.join("notes.txt"), "base\n").expect("notes");
        let data_dir = base_dir.join("data");
        fs::create_dir_all(&data_dir).expect("data");

        let base = Workspace {
            id: WorkspaceId::new("01J8ZQ5R0N7W9Y8X6V4T2S0K1A").expect("base id"),
            name: "Project".to_owned(),
            root_path: base_dir.to_string_lossy().to_string(),
            memory_files: Vec::new(),
            transport: WorkspaceTransport::Local,
            ssh: None,
            created_at: 0,
            updated_at: 0,
        };
        let sandbox_id = WorkspaceId::new("01J8ZQ5R0N7W9Y8X6V4T2S0K1B").expect("sandbox id");
        let error = prepare_workspace(&base, &data_dir, sandbox_id)
            .expect_err("data dir inside base must be rejected");
        assert!(error.contains("数据目录位于工作区内"), "{error}");
        assert!(!data_dir.join("sandboxes").exists());
    }

    #[test]
    fn copy_limits_abort_and_remove_partial_tree() {
        let temp = tempfile::tempdir().expect("tempdir");
        let base = temp.path().join("base");
        fs::create_dir_all(&base).expect("base");
        fs::write(base.join("a.txt"), "a\n").expect("a");
        fs::write(base.join("b.txt"), "b\n").expect("b");

        let sandbox = temp
            .path()
            .join("sandboxes")
            .join("01J8ZQ5R0N7W9Y8X6V4T2S0K1B");
        let error = copy_tree(
            &base,
            &sandbox,
            CopyLimits {
                max_files: 1,
                max_bytes: u64::MAX,
            },
        )
        .expect_err("file limit");
        assert!(error.contains("文件数"), "{error}");
        assert!(!sandbox.exists());

        let sandbox = temp
            .path()
            .join("sandboxes")
            .join("01J8ZQ5R0N7W9Y8X6V4T2S0K1C");
        let error = copy_tree(
            &base,
            &sandbox,
            CopyLimits {
                max_files: u64::MAX,
                max_bytes: 1,
            },
        )
        .expect_err("byte limit");
        assert!(error.contains("大小"), "{error}");
        assert!(!sandbox.exists());
        assert!(base.join("a.txt").is_file());
    }

    #[test]
    fn copy_rejects_destination_inside_source() {
        let temp = tempfile::tempdir().expect("tempdir");
        let base = temp.path().join("base");
        fs::create_dir_all(&base).expect("base");
        fs::write(base.join("notes.txt"), "base\n").expect("notes");
        let error = copy_tree(&base, &base.join("child"), CopyLimits::default())
            .expect_err("nested destination must be rejected");
        assert!(error.contains("副本目标位于工作区内"), "{error}");
        assert!(!base.join("child").exists());
    }

    #[test]
    fn remove_copy_refuses_non_sandbox_directory() {
        let temp = tempfile::tempdir().expect("tempdir");
        let user_dir = temp.path().join("user-repo");
        fs::create_dir_all(&user_dir).expect("user dir");
        fs::write(user_dir.join("notes.txt"), "user\n").expect("notes");
        let error = remove_copy(&user_dir).expect_err("must refuse");
        assert!(error.contains("拒绝删除非 sandboxes 目录"), "{error}");
        assert!(user_dir.join("notes.txt").is_file());
    }

    #[test]
    fn remove_copy_unlinks_root_without_traversing() {
        let temp = tempfile::tempdir().expect("tempdir");
        let user_dir = temp.path().join("user-repo");
        fs::create_dir_all(&user_dir).expect("user dir");
        fs::write(user_dir.join("notes.txt"), "user\n").expect("notes");
        let sandboxes = temp.path().join("data").join("sandboxes");
        fs::create_dir_all(&sandboxes).expect("sandboxes");
        let link = sandboxes.join("01J8ZQ5R0N7W9Y8X6V4T2S0K1E");
        if !create_dir_link(&user_dir, &link) {
            return;
        }
        remove_copy(&link).expect("remove link");
        assert!(!link.exists());
        assert!(user_dir.join("notes.txt").is_file());
    }

    #[test]
    fn copy_does_not_follow_links() {
        let temp = tempfile::tempdir().expect("tempdir");
        let base = temp.path().join("base");
        let outside = temp.path().join("outside");
        fs::create_dir_all(&base).expect("base");
        fs::create_dir_all(&outside).expect("outside");
        fs::write(base.join("notes.txt"), "base\n").expect("notes");
        fs::write(outside.join("secret.txt"), "secret\n").expect("secret");

        let link = base.join("linked");
        if !create_dir_link(&outside, &link) {
            return;
        }
        let sandbox = temp
            .path()
            .join("sandboxes")
            .join("01J8ZQ5R0N7W9Y8X6V4T2S0K1D");
        let stats = prepare_copy(&base, &sandbox).expect("copy");
        assert!(!sandbox.join("linked").exists());
        assert!(!sandbox.join("secret.txt").exists());
        assert!(sandbox.join("notes.txt").is_file());
        assert_eq!(stats.skipped_links, 1);
        remove_dir_link(&link);
    }

    #[cfg(windows)]
    fn create_dir_link(target: &Path, link: &Path) -> bool {
        Command::new("cmd")
            .arg("/C")
            .arg("mklink")
            .arg("/J")
            .arg(link)
            .arg(target)
            .output()
            .map(|output| output.status.success())
            .unwrap_or(false)
    }

    #[cfg(windows)]
    fn remove_dir_link(link: &Path) {
        let _ = fs::remove_dir(link);
    }

    #[cfg(unix)]
    fn create_dir_link(target: &Path, link: &Path) -> bool {
        std::os::unix::fs::symlink(target, link).is_ok()
    }

    #[cfg(unix)]
    fn remove_dir_link(link: &Path) {
        let _ = fs::remove_file(link);
    }

    #[test]
    fn managed_sandbox_root_requires_data_dir_containment() {
        let temp = tempfile::tempdir().expect("tempdir");
        let data_dir = temp.path().join("data");
        let managed = default_sandbox_path(&data_dir, "01J8ZQ5R0N7W9Y8X6V4T2S0K1B");
        assert!(is_managed_sandbox_root(&data_dir, &managed));
        assert!(!is_managed_sandbox_root(
            &data_dir,
            &temp.path().join("user-repo")
        ));
        assert!(!is_managed_sandbox_root(
            &data_dir,
            &data_dir
                .join("sandboxes-evil")
                .join("01J8ZQ5R0N7W9Y8X6V4T2S0K1B")
        ));
        assert!(!is_managed_sandbox_root(
            &data_dir,
            &data_dir.join("sandboxes")
        ));
    }

    #[test]
    fn non_git_workspace_is_rejected() {
        let temp = tempfile::tempdir().expect("tempdir");
        let base = temp.path().join("plain");
        fs::create_dir_all(&base).expect("base");
        let error = prepare(&base, &temp.path().join("sandbox")).expect_err("must reject");
        assert!(error.contains("仅支持 git 工作区"));
    }
}
