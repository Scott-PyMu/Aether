//! ADR-048 Skill 共享视图、链接身份与冲突处理。

use std::fs;
use std::path::{Path, PathBuf};

use aether_core::{SKILL_VIEW_OLD_INFIX, SKILL_VIEW_TEMP_INFIX};
use aether_store::SkillViewEntryRecord;

pub fn view_root(data_dir: &Path, override_root: Option<&Path>, runtime_id: &str) -> PathBuf {
    if let Some(root) = override_root {
        return root.join(runtime_id).join("skills");
    }
    match runtime_id {
        "claude-code" => dirs::home_dir()
            .unwrap_or_else(|| data_dir.to_path_buf())
            .join(".claude")
            .join("skills"),
        _ => data_dir
            .join("extensions")
            .join("views")
            .join(runtime_id)
            .join("skills"),
    }
}

pub fn view_path(
    data_dir: &Path,
    override_root: Option<&Path>,
    runtime_id: &str,
    skill_name: &str,
) -> PathBuf {
    view_root(data_dir, override_root, runtime_id).join(skill_name)
}

/// 为单个 Bot 构建本机 Skill 视图根目录（仅包含该 Bot 绑定且校验通过的 Skill）。
///
/// 目录位于数据目录内部，按 `bot_id` 与 `runtime_id` 隔离；返回的根目录可直接作为
/// DSH `customSkillDirs` / 适配器 Skill 根目录。`skills` 为 `(skill 名称, 规范目录)`。
pub fn sync_bot_skill_root(
    data_dir: &Path,
    bot_id: &str,
    runtime_id: &str,
    skills: &[(String, String)],
) -> Result<PathBuf, String> {
    let root = data_dir
        .join("extensions")
        .join("views")
        .join("bots")
        .join(bot_id)
        .join(runtime_id)
        .join("skills");
    fs::create_dir_all(&root).map_err(|error| format!("创建 Bot Skill 视图目录失败：{error}"))?;
    let desired: std::collections::BTreeSet<&str> =
        skills.iter().map(|(name, _)| name.as_str()).collect();
    if let Ok(entries) = fs::read_dir(&root) {
        for entry in entries.flatten() {
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if !desired.contains(name.as_ref()) {
                let path = entry.path();
                let meta = fs::symlink_metadata(&path).ok();
                if let Some(meta) = meta {
                    if meta.file_type().is_symlink() || (meta.is_dir() && !meta.file_type().is_symlink()) {
                        // Windows junction 在 symlink_metadata 下可能显示为目录：remove_link 优先。
                        if remove_link(&path).is_err() && meta.is_dir() {
                            let _ = fs::remove_dir_all(&path);
                        }
                    } else {
                        let _ = fs::remove_file(&path);
                    }
                }
            }
        }
    }
    for (name, target) in skills {
        let link = root.join(name);
        if let Ok(meta) = fs::symlink_metadata(&link) {
            if meta.is_dir() || meta.file_type().is_symlink() {
                remove_link(&link)?;
            } else {
                fs::remove_file(&link)
                    .map_err(|error| format!("清理旧 Bot Skill 视图失败：{error}"))?;
            }
        }
        create_dir_link(Path::new(target), &link)?;
    }
    Ok(root)
}

pub fn temp_path_for(view_path: &Path, entry_id: &str) -> PathBuf {
    PathBuf::from(format!(
        "{}{}{}",
        view_path.to_string_lossy(),
        SKILL_VIEW_TEMP_INFIX,
        entry_id
    ))
}

pub fn old_temp_path_for(view_path: &Path, entry_id: &str) -> PathBuf {
    PathBuf::from(format!(
        "{}{}{}",
        view_path.to_string_lossy(),
        SKILL_VIEW_OLD_INFIX,
        entry_id
    ))
}

#[cfg(windows)]
fn os_path(path: &Path) -> Result<String, String> {
    path.to_str()
        .map(str::to_owned)
        .ok_or_else(|| format!("路径不是 UTF-8：{}", path.display()))
}

#[cfg(unix)]
pub fn file_identity(path: &Path) -> Result<Option<String>, String> {
    use std::os::unix::fs::MetadataExt;
    match fs::symlink_metadata(path) {
        Ok(meta) => Ok(Some(format!(
            "unix:{}:{}:{}",
            meta.dev(),
            meta.ino(),
            if meta.file_type().is_symlink() {
                "symlink"
            } else if meta.is_dir() {
                "dir"
            } else {
                "file"
            }
        ))),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(format!("读取链接身份失败：{error}")),
    }
}

#[cfg(windows)]
pub fn file_identity(path: &Path) -> Result<Option<String>, String> {
    use std::os::windows::fs::MetadataExt;
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            let target = fs::read_link(path)
                .map(|value| value.to_string_lossy().into_owned())
                .unwrap_or_default();
            Ok(Some(format!(
                "win:{}:{}:{}:{}",
                meta.creation_time(),
                meta.file_size(),
                meta.file_attributes(),
                target
            )))
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(format!("读取链接身份失败：{error}")),
    }
}

#[cfg(not(any(unix, windows)))]
pub fn file_identity(path: &Path) -> Result<Option<String>, String> {
    match fs::symlink_metadata(path) {
        Ok(meta) => Ok(Some(format!("other:{}:{}", meta.len(), path.display()))),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(format!("读取链接身份失败：{error}")),
    }
}

/// 创建目录链接（Unix symlink / Windows junction 优先，必要时 symbol link）。
pub fn create_dir_link(target: &Path, link: &Path) -> Result<(), String> {
    if let Some(parent) = link.parent() {
        fs::create_dir_all(parent).map_err(|error| format!("创建视图目录失败：{error}"))?;
    }
    let target = target
        .canonicalize()
        .map_err(|error| format!("目标目录不可用：{error}"))?;
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&target, link).map_err(|error| format!("创建符号链接失败：{error}"))
    }
    #[cfg(windows)]
    {
        if std::os::windows::fs::symlink_dir(&target, link).is_ok() {
            return Ok(());
        }
        let target_os = os_path(&target)?;
        let link_os = os_path(link)?;
        let status = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J", &link_os, &target_os])
            .status()
            .map_err(|error| format!("创建 junction 失败：{error}"))?;
        if status.success() && fs::symlink_metadata(link).is_ok() {
            Ok(())
        } else {
            Err("创建 junction 失败".to_owned())
        }
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = (target, link);
        Err("当前平台不支持目录链接".to_owned())
    }
}

/// 仅删除链接本身（不递归目标目录）。
pub fn remove_link(path: &Path) -> Result<(), String> {
    match fs::symlink_metadata(path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!("读取链接失败：{error}")),
        Ok(meta) => {
            let is_symlink = meta.file_type().is_symlink();
            #[cfg(windows)]
            let target_is_dir = fs::metadata(path).map(|target| target.is_dir()).unwrap_or(false);
            #[cfg(not(windows))]
            let target_is_dir = false;
            if meta.is_dir() || (is_symlink && target_is_dir) {
                // Windows 目录符号链接/junction 需用 remove_dir 删除链接本身。
                match fs::remove_dir(path) {
                    Ok(()) => Ok(()),
                    Err(error) => Err(format!("删除目录链接失败：{error}")),
                }
            } else {
                fs::remove_file(path).map_err(|error| format!("删除链接失败：{error}"))
            }
        }
    }
}

pub fn rename_link(source: &Path, target: &Path) -> Result<(), String> {
    if fs::symlink_metadata(target).is_ok() {
        return Err(format!("目标路径已存在：{}", target.display()));
    }
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent).map_err(|error| format!("创建视图目录失败：{error}"))?;
    }
    fs::rename(source, target).map_err(|error| format!("移动链接失败：{error}"))
}

pub fn link_target(path: &Path) -> Result<Option<PathBuf>, String> {
    match fs::read_link(path) {
        Ok(target) => Ok(Some(target)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(format!("读取链接目标失败：{error}")),
    }
}

pub fn ensure_entry_owned(entry: &SkillViewEntryRecord, observed: &str) -> bool {
    entry.link_managed
        && (entry.link_identity.as_deref() == Some(observed)
            || entry.pending_identity.as_deref() == Some(observed))
}

/// 当前条目在最终路径上的状态分类。
pub fn classify_final_entry(entry: &SkillViewEntryRecord) -> Result<FinalEntryState, String> {
    let final_path = Path::new(&entry.view_path);
    let observed = file_identity(final_path)?;
    let Some(identity) = observed else {
        return Ok(FinalEntryState::Missing);
    };
    if !entry.link_managed {
        return Ok(FinalEntryState::Conflict(identity));
    }
    if entry.link_identity.as_deref() == Some(identity.as_str()) {
        return Ok(FinalEntryState::OwnedVerified(identity));
    }
    if entry.pending_identity.as_deref() == Some(identity.as_str()) {
        return Ok(FinalEntryState::OwnedPendingPublish(identity));
    }
    Ok(FinalEntryState::Conflict(identity))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FinalEntryState {
    Missing,
    OwnedVerified(String),
    OwnedPendingPublish(String),
    Conflict(String),
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

    use super::*;

    #[test]
    fn sync_bot_skill_root_isolated_per_bot_and_cleans_stale_links() {
        let dir = tempfile::tempdir().unwrap();
        let data_dir = dir.path().join("data");
        let skill_a = dir.path().join("skill-a");
        let skill_b = dir.path().join("skill-b");
        std::fs::create_dir_all(&skill_a).unwrap();
        std::fs::create_dir_all(&skill_b).unwrap();
        std::fs::write(skill_a.join("SKILL.md"), "a").unwrap();
        std::fs::write(skill_b.join("SKILL.md"), "b").unwrap();

        let root = sync_bot_skill_root(
            &data_dir,
            "01J00000000000000000000B01",
            "deepseek-harness",
            &[("skill-a".to_owned(), skill_a.to_string_lossy().into_owned())],
        )
        .unwrap();
        assert!(root.join("skill-a").exists());
        assert!(!root.join("skill-b").exists());

        let _ = sync_bot_skill_root(
            &data_dir,
            "01J00000000000000000000B01",
            "deepseek-harness",
            &[("skill-b".to_owned(), skill_b.to_string_lossy().into_owned())],
        )
        .unwrap();
        assert!(!root.join("skill-a").exists());
        assert!(root.join("skill-b").exists());

        let other = sync_bot_skill_root(
            &data_dir,
            "01J00000000000000000000B02",
            "deepseek-harness",
            &[("skill-a".to_owned(), skill_a.to_string_lossy().into_owned())],
        )
        .unwrap();
        assert_ne!(root, other);
        assert!(other.join("skill-a").exists());
        assert!(!other.join("skill-b").exists());
    }
}
