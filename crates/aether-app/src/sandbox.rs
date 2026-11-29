//! ADR-044 I4c Stage 1: full-access sandbox workspace primitives.
//!
//! The official CLIs run with their own approvals/sandbox bypassed. Stage 1
//! isolates a session in a disposable git worktree so destructive operations
//! cannot wipe the user's original workspace. See
//! `docs/ADR-044-I4c-Stage1-安全设计.md` for the staged security design.
//!
//! This module is transport-agnostic: session creation wires the clone and
//! session deletion wires cleanup; the diff/apply UI is a later increment.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{SystemTime, UNIX_EPOCH};

use aether_core::{Workspace, WorkspaceId};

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

/// Git workspaces are the only Stage 1 clone target. Non-git workspaces fall
/// back to the caller's policy (currently: do not use a sandbox clone).
pub fn is_git_workspace(root: &Path) -> bool {
    root.join(".git").exists()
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
    if sandbox_root.exists() {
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
    if sandbox_root.exists() {
        let output = Command::new("git")
            .arg("-C")
            .arg(base_root)
            .args(["worktree", "remove", "--force"])
            .arg(sandbox_root)
            .output()
            .map_err(|error| format!("sandbox: git worktree remove 启动失败：{error}"))?;
        if !output.status.success() {
            fs::remove_dir_all(sandbox_root).map_err(|error| {
                format!(
                    "sandbox: 删除 sandbox 目录失败（{}）：{error}",
                    sandbox_root.display()
                )
            })?;
        }
    }
    let _ = Command::new("git")
        .arg("-C")
        .arg(base_root)
        .args(["worktree", "prune"])
        .output();
    Ok(())
}

/// Resolve a conventional sandbox path under the Aether data directory.
pub fn default_sandbox_path(data_dir: &Path, session_id: &str) -> PathBuf {
    data_dir.join("sandboxes").join(session_id)
}

/// Whether `root` is a sandbox path managed by Aether for this data directory.
///
/// Cleanup must never act on an arbitrary user workspace that merely carries
/// the `[sandbox]` name prefix. Both sides are canonicalized when possible so
/// `..` segments and junctions cannot smuggle in a foreign path.
pub fn is_managed_sandbox_root(data_dir: &Path, root: &Path) -> bool {
    let sandboxes = data_dir.join("sandboxes");
    let normalize = |path: &Path| path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
    let root = normalize(root);
    let sandboxes = normalize(&sandboxes);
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
/// The returned [`Workspace`] row points at the git worktree; the caller is
/// responsible for persisting it and for removing it when the session ends.
pub fn prepare_workspace(
    base: &Workspace,
    data_dir: &Path,
    sandbox_id: WorkspaceId,
) -> Result<Workspace, String> {
    let base_root = PathBuf::from(&base.root_path);
    let sandbox_root = default_sandbox_path(data_dir, sandbox_id.as_str());
    prepare(&base_root, &sandbox_root)?;
    let now = now_ms();
    Ok(Workspace {
        id: sandbox_id,
        name: sandbox_workspace_name(&base.name),
        root_path: sandbox_root.to_string_lossy().to_string(),
        memory_files: Vec::new(),
        created_at: now,
        updated_at: now,
    })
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
            created_at: 0,
            updated_at: 0,
        };
        let sandbox_id = WorkspaceId::new("01J8ZQ5R0N7W9Y8X6V4T2S0K1B").expect("sandbox id");
        let sandbox =
            prepare_workspace(&base, temp.path(), sandbox_id.clone()).expect("prepare workspace");
        assert_eq!(sandbox.id, sandbox_id);
        assert!(is_sandbox_workspace_name(&sandbox.name));
        assert!(Path::new(&sandbox.root_path).join("notes.txt").is_file());

        remove(&base_dir, Path::new(&sandbox.root_path)).expect("remove");
        assert!(!Path::new(&sandbox.root_path).exists());
        assert!(base_dir.join("notes.txt").is_file());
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
