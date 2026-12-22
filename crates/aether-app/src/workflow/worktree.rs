//! Git 工作树管理：并行正式运行与 Git 测试运行的独立 worktree 创建、差异预览、
//! 合并到基线与安全丢弃。非 Git 工作区不调用本模块。

use std::path::{Path, PathBuf};
use std::process::Command;

use serde_json::{json, Value};

#[derive(Debug, Clone, Default)]
pub struct WorktreeInfo {
    pub base_branch: String,
    pub base_commit: String,
    pub run_branch: String,
    pub worktree_path: String,
    pub is_temp: bool,
}

fn strip_verbatim(path: &Path) -> PathBuf {
    let text = path.to_string_lossy();
    if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
        PathBuf::from(format!(r"\\{rest}"))
    } else if let Some(rest) = text.strip_prefix(r"\\?\") {
        PathBuf::from(rest)
    } else {
        path.to_path_buf()
    }
}

fn git(args: &[&str], cwd: Option<&Path>) -> Result<String, String> {
    let mut command = Command::new("git");
    if let Some(cwd) = cwd {
        command.arg("-C").arg(strip_verbatim(cwd));
    }
    command.args(args);
    let output = command
        .output()
        .map_err(|error| format!("无法启动 git：{error}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_owned();
        let stdout = String::from_utf8_lossy(&output.stdout).trim().to_owned();
        return Err(if stderr.is_empty() { stdout } else { stderr });
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_owned())
}

pub fn is_git_repo(root: &Path) -> bool {
    if !root.is_dir() {
        return false;
    }
    git(&["rev-parse", "--is-inside-work-tree"], Some(root))
        .map(|value| value == "true")
        .unwrap_or(false)
}

pub fn current_branch(root: &Path) -> Result<String, String> {
    let branch = git(&["rev-parse", "--abbrev-ref", "HEAD"], Some(root))?;
    if branch == "HEAD" {
        git(&["rev-parse", "--short", "HEAD"], Some(root))
    } else {
        Ok(branch)
    }
}

pub fn current_commit(root: &Path) -> Result<String, String> {
    git(&["rev-parse", "HEAD"], Some(root))
}

fn safe_branch_segment(run_id: &str) -> String {
    let cleaned: String = run_id
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric() || *ch == '-' || *ch == '_')
        .collect();
    if cleaned.is_empty() {
        "run".to_owned()
    } else {
        cleaned
    }
}

fn managed_root_dir(managed_root: &Path) -> Result<PathBuf, String> {
    std::fs::create_dir_all(managed_root)
        .map_err(|error| format!("无法准备受管工作树目录：{error}"))?;
    managed_root
        .canonicalize()
        .map(|path| strip_verbatim(&path))
        .map_err(|error| format!("无法解析受管工作树目录：{error}"))
}

pub fn create_run_worktree(
    base_root: &Path,
    managed_root: &Path,
    run_id: &str,
) -> Result<WorktreeInfo, String> {
    if !is_git_repo(base_root) {
        return Err("工作区不是 Git 仓库，无法创建并行运行工作树".to_owned());
    }
    let base_branch = current_branch(base_root)?;
    let base_commit = current_commit(base_root)?;
    let run_branch = format!("aether/run-{}", safe_branch_segment(run_id));
    let managed = managed_root_dir(managed_root)?;
    let worktree_path = managed.join(format!("run-{}", safe_branch_segment(run_id)));
    if worktree_path.exists() {
        return Err(format!(
            "工作树路径已存在：{}",
            worktree_path.display()
        ));
    }
    let worktree_text = worktree_path
        .to_str()
        .ok_or_else(|| "工作树路径包含非法字符".to_owned())?
        .to_owned();
    git(
        &[
            "worktree",
            "add",
            "-b",
            &run_branch,
            &worktree_text,
            &base_commit,
        ],
        Some(base_root),
    )?;
    Ok(WorktreeInfo {
        base_branch,
        base_commit,
        run_branch,
        worktree_path: worktree_path.to_string_lossy().to_string(),
        is_temp: false,
    })
}

pub fn create_test_worktree(
    base_root: &Path,
    managed_root: &Path,
    run_id: &str,
) -> Result<WorktreeInfo, String> {
    let base_branch = current_branch(base_root)?;
    let base_commit = current_commit(base_root)?;
    let managed = managed_root_dir(managed_root)?;
    let worktree_path = managed.join(format!("test-{}", safe_branch_segment(run_id)));
    if worktree_path.exists() {
        return Err(format!(
            "临时测试工作树路径已存在：{}",
            worktree_path.display()
        ));
    }
    let worktree_text = worktree_path
        .to_str()
        .ok_or_else(|| "工作树路径包含非法字符".to_owned())?
        .to_owned();
    git(
        &["worktree", "add", "--detach", &worktree_text, &base_commit],
        Some(base_root),
    )?;
    Ok(WorktreeInfo {
        base_branch,
        base_commit,
        run_branch: String::new(),
        worktree_path: worktree_path.to_string_lossy().to_string(),
        is_temp: true,
    })
}

fn lines(text: &str) -> Vec<String> {
    text.lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(str::to_owned)
        .collect()
}

fn status_label(code: &str) -> String {
    match code.chars().next().unwrap_or('M') {
        '?' => "added".to_owned(),
        'A' => "added".to_owned(),
        'D' => "deleted".to_owned(),
        'R' => "renamed".to_owned(),
        _ => "modified".to_owned(),
    }
}

fn looks_binary(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    [
        ".png", ".jpg", ".jpeg", ".gif", ".webp", ".pdf", ".zip", ".gz", ".7z", ".exe",
        ".dll", ".so", ".dylib", ".a", ".lib", ".o", ".class", ".jar", ".wasm", ".mp4",
        ".mp3", ".ico", ".woff", ".woff2",
    ]
    .iter()
    .any(|extension| lower.ends_with(extension))
}

pub fn diff_worktree(
    base_root: &Path,
    worktree_path: &Path,
    base_branch: &str,
    base_commit: &str,
    run_branch: &str,
) -> Result<Value, String> {
    let baseline_dirty = git(&["status", "--porcelain"], Some(base_root))
        .map(|text| !text.trim().is_empty())
        .unwrap_or(false);
    let mut commits = Vec::new();
    if !base_commit.is_empty() {
        if let Ok(log) = git(
            &["log", "--oneline", &format!("{base_commit}..HEAD")],
            Some(worktree_path),
        ) {
            commits = lines(&log);
        }
    }
    let mut binary_paths = std::collections::HashSet::new();
    if let Ok(numstat) = git(&["diff", "--numstat"], Some(worktree_path)) {
        for line in lines(&numstat) {
            let mut parts = line.split('\t');
            let added = parts.next().unwrap_or("");
            let _removed = parts.next().unwrap_or("");
            let path = parts.next().unwrap_or("");
            if added == "-" && !path.is_empty() {
                binary_paths.insert(path.to_owned());
            }
        }
    }
    let mut files = Vec::new();
    if let Ok(status) = git(&["status", "--porcelain"], Some(worktree_path)) {
        for line in lines(&status) {
            if line.len() < 4 {
                continue;
            }
            let code = line[..2].trim().to_owned();
            let raw_path = line[3..].trim();
            let path = raw_path
                .split(" -> ")
                .last()
                .unwrap_or(raw_path)
                .trim_matches('"')
                .to_owned();
            let binary = binary_paths.contains(&path) || looks_binary(&path);
            files.push(json!({
                "path": path,
                "status": status_label(&code),
                "binary": binary,
            }));
        }
    }
    Ok(json!({
        "base_branch": base_branch,
        "branch": run_branch,
        "commits": commits,
        "files": files,
        "baseline_dirty": baseline_dirty,
    }))
}

pub fn merge_to_base(
    base_root: &Path,
    worktree_path: &Path,
    run_branch: &str,
    run_id: &str,
) -> Result<Value, String> {
    if run_branch.is_empty() {
        return Err("临时测试工作树不能合并到基线".to_owned());
    }
    let dirty_base = git(&["status", "--porcelain"], Some(base_root))?;
    if !dirty_base.trim().is_empty() {
        return Err("基线工作区存在未提交改动，请先清理后再合并".to_owned());
    }
    let changes = git(&["status", "--porcelain"], Some(worktree_path))?;
    let mut committed = false;
    if !changes.trim().is_empty() {
        git(&["add", "-A"], Some(worktree_path))?;
        git(
            &[
                "-c",
                "user.name=Aether",
                "-c",
                "user.email=aether@localhost",
                "commit",
                "-m",
                &format!("aether: run {run_id}"),
            ],
            Some(worktree_path),
        )?;
        committed = true;
    }
    let merge = Command::new("git")
        .arg("-C")
        .arg(strip_verbatim(base_root))
        .args([
            "-c",
            "user.name=Aether",
            "-c",
            "user.email=aether@localhost",
            "merge",
            "--no-ff",
            run_branch,
            "-m",
            &format!("Merge aether run {run_id}"),
        ])
        .output()
        .map_err(|error| format!("无法启动 git merge：{error}"))?;
    if !merge.status.success() {
        let conflicts = git(&["diff", "--name-only", "--diff-filter=U"], Some(base_root))
            .unwrap_or_default();
        let conflict_list: Vec<String> = lines(&conflicts);
        return Err(format!(
            "合并发生冲突，已保留现场与分支：{}",
            conflict_list.join("、")
        ));
    }
    let commit = git(&["rev-parse", "HEAD"], Some(base_root)).unwrap_or_default();
    Ok(json!({ "merged": true, "committed_local_changes": committed, "commit": commit }))
}

fn verify_managed_path(worktree_path: &Path, managed_root: &Path) -> Result<(), String> {
    let root = strip_verbatim(
        &managed_root
            .canonicalize()
            .map_err(|error| format!("无法解析受管工作树根目录：{error}"))?,
    );
    let target = worktree_path
        .canonicalize()
        .map(|path| strip_verbatim(&path))
        .unwrap_or_else(|_| strip_verbatim(worktree_path));
    if !target.starts_with(&root) {
        return Err("拒绝清理不在受管工作树目录内的路径".to_owned());
    }
    Ok(())
}

pub fn discard_worktree(
    base_root: &Path,
    managed_root: &Path,
    worktree_path: &Path,
    run_branch: &str,
    run_id: &str,
) -> Result<(), String> {
    verify_managed_path(worktree_path, managed_root)?;
    let worktree_text = worktree_path
        .to_str()
        .ok_or_else(|| "工作树路径包含非法字符".to_owned())?;
    let _ = git(
        &["worktree", "remove", "--force", worktree_text],
        Some(base_root),
    );
    if worktree_path.exists() {
        // 再次安全检查后兜底移除目录（仅受管根目录内）。
        verify_managed_path(worktree_path, managed_root)?;
        std::fs::remove_dir_all(worktree_path)
            .map_err(|error| format!("删除受管工作树目录失败：{error}"))?;
    }
    let _ = git(&["worktree", "prune"], Some(base_root));
    if !run_branch.is_empty() && run_branch.starts_with("aether/run-") && run_branch.contains(run_id) {
        let _ = git(&["branch", "-D", run_branch], Some(base_root));
    }
    Ok(())
}
