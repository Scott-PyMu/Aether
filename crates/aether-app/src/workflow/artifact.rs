//! 工作流文件产物路径隔离校验与受管产物导出（新版 v2 共用）。
//!
//! 约定：产物路径必须是工作区相对路径；绝对路径、`..`、NUL、盘符/scheme 一律拒绝；
//! 实例隔离目录固定为 `.aether/artifacts/{workflow_run_id}/...`，禁止其它 `.aether/` 路径。

use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};

use crate::ipc::{path, IpcError};

/// 运行期替换的实例占位符。
pub const RUN_ID_PLACEHOLDER: &str = "{workflow_run_id}";
/// 产物路径字符上限。
pub const MAX_ARTIFACT_PATH_CHARS: usize = 1024;

/// 定义期与执行前校验产物路径（不访问文件系统）。
pub fn validate_artifact_path(path: &str) -> Result<String, String> {
    if path.is_empty() {
        return Err("产物路径不能为空".to_owned());
    }
    if path.trim() != path {
        return Err("产物路径不能包含首尾空白".to_owned());
    }
    if path.chars().count() > MAX_ARTIFACT_PATH_CHARS {
        return Err(format!("产物路径超过 {MAX_ARTIFACT_PATH_CHARS} 字符"));
    }
    if path.contains('\0') {
        return Err("产物路径包含 NUL 字符".to_owned());
    }
    let normalized = path.replace('\\', "/");
    if normalized.starts_with('/') || normalized.starts_with("//") {
        return Err("产物路径必须是工作区相对路径".to_owned());
    }
    if normalized.contains(':') {
        return Err("产物路径不能包含盘符或 URL scheme".to_owned());
    }
    if normalized.split('/').any(str::is_empty) {
        return Err("产物路径不能包含空路径段".to_owned());
    }
    for component in Path::new(&normalized).components() {
        match component {
            Component::Normal(_) => {}
            Component::CurDir => return Err("产物路径不能包含 `.` 段".to_owned()),
            Component::ParentDir => return Err("产物路径不能包含 `..` 段".to_owned()),
            Component::RootDir | Component::Prefix(_) => {
                return Err("产物路径必须是工作区相对路径".to_owned());
            }
        }
    }

    if let Some(rest) = normalized.strip_prefix(".aether/artifacts/") {
        let mut segments = rest.split('/');
        if segments.next() != Some(RUN_ID_PLACEHOLDER) {
            return Err(format!(
                "实例隔离产物必须使用 `.aether/artifacts/{RUN_ID_PLACEHOLDER}/...`"
            ));
        }
        let file = segments.collect::<Vec<_>>().join("/");
        if file.is_empty() {
            return Err("实例隔离产物必须指向具体文件".to_owned());
        }
        if file.contains(RUN_ID_PLACEHOLDER) {
            return Err("占位符只能在产物目录首段出现一次".to_owned());
        }
    } else if normalized == ".aether" || normalized.starts_with(".aether/") {
        return Err("`.aether/` 下只允许 `.aether/artifacts/{workflow_run_id}/...`".to_owned());
    } else if normalized.contains(RUN_ID_PLACEHOLDER) {
        return Err("占位符只能用于 `.aether/artifacts/` 路径".to_owned());
    }
    Ok(normalized)
}

/// 将受管产物复制到另存/预览目标路径（文件产物写目标文件；目录产物写目标目录）。
///
/// 安全边界：
/// - 源路径只来自 `workflow-artifacts/<run_id>/...` 且必须落在受管根目录内，拒绝符号链接；
/// - 目标路径由 [`path::validate_save_target_path`] 校验（绝对路径、父目录存在）；
/// - 目录产物递归复制时同样拒绝符号链接，失败清理半成品目录。
pub fn export_managed_artifact(
    data_dir: &Path,
    run_id: &str,
    relative_path: &str,
    target_path: &str,
) -> Result<(PathBuf, u64), IpcError> {
    let normalized = validate_artifact_path(relative_path)
        .map_err(|reason| IpcError::path_rejected(format!("受管产物相对路径非法：{reason}")))?;
    let expected_prefix = format!("workflow-artifacts/{run_id}/");
    if !normalized.starts_with(&expected_prefix) {
        return Err(IpcError::path_rejected("产物路径不属于该工作流运行"));
    }
    let artifacts_root = data_dir.join("workflow-artifacts");
    let canonical_root = crate::startup::detect::strip_verbatim(
        artifacts_root
            .canonicalize()
            .map_err(|error| IpcError::path_rejected(format!("受管产物根目录不可访问：{error}")))?,
    );
    let source = data_dir.join(&normalized);
    let source_meta = std::fs::symlink_metadata(&source)
        .map_err(|error| IpcError::invalid_value(format!("受管产物不存在：{error}")))?;
    if source_meta.file_type().is_symlink() {
        return Err(IpcError::path_rejected("受管产物不能是符号链接"));
    }
    let canonical_source = crate::startup::detect::strip_verbatim(
        source
            .canonicalize()
            .map_err(|error| IpcError::invalid_value(format!("受管产物不可访问：{error}")))?,
    );
    if !canonical_source.starts_with(&canonical_root) {
        return Err(IpcError::path_rejected("受管产物越出受管根目录"));
    }
    let target = path::validate_save_target_path(target_path)?;
    if target.starts_with(&canonical_root) {
        return Err(IpcError::path_rejected("另存目标不能位于受管产物目录内"));
    }
    if canonical_source.is_dir() {
        export_directory(&canonical_source, &target)
    } else if canonical_source.is_file() {
        export_file(&canonical_source, &target)
    } else {
        Err(IpcError::invalid_value("受管产物既不是文件也不是目录"))
    }
}

fn export_file(source: &Path, target: &Path) -> Result<(PathBuf, u64), IpcError> {
    if let Ok(metadata) = std::fs::symlink_metadata(target) {
        if metadata.file_type().is_symlink() {
            return Err(IpcError::path_rejected("另存目标不能是符号链接"));
        }
        if metadata.is_dir() {
            return Err(IpcError::path_rejected("文件产物不能另存为已存在的目录"));
        }
    }
    let mut input = std::fs::File::open(source)
        .map_err(|error| IpcError::invalid_value(format!("打开受管产物失败：{error}")))?;
    let mut output = std::fs::File::create(target)
        .map_err(|error| IpcError::path_rejected(format!("创建另存目标失败：{error}")))?;
    let mut buffer = [0u8; 64 * 1024];
    let mut total = 0u64;
    loop {
        let read = input
            .read(&mut buffer)
            .map_err(|error| IpcError::invalid_value(format!("读取受管产物失败：{error}")))?;
        if read == 0 {
            break;
        }
        output
            .write_all(&buffer[..read])
            .map_err(|error| IpcError::path_rejected(format!("写入另存目标失败：{error}")))?;
        total = total.saturating_add(u64::try_from(read).unwrap_or(0));
    }
    output
        .flush()
        .map_err(|error| IpcError::path_rejected(format!("刷新另存目标失败：{error}")))?;
    Ok((target.to_path_buf(), total))
}

fn export_directory(source: &Path, target: &Path) -> Result<(PathBuf, u64), IpcError> {
    if target.exists() {
        return Err(IpcError::invalid_value(
            "目标目录已存在，请更换名称后再另存目录产物",
        ));
    }
    let mut total = 0u64;
    if let Err(error) = copy_directory_tree(source, target, &mut total) {
        let _ = std::fs::remove_dir_all(target);
        return Err(error);
    }
    Ok((target.to_path_buf(), total))
}

fn copy_directory_tree(source: &Path, destination: &Path, total: &mut u64) -> Result<(), IpcError> {
    let metadata = std::fs::symlink_metadata(source)
        .map_err(|error| IpcError::invalid_value(format!("读取产物目录失败：{error}")))?;
    if metadata.file_type().is_symlink() {
        return Err(IpcError::path_rejected("目录产物内不支持符号链接"));
    }
    if metadata.is_dir() {
        std::fs::create_dir_all(destination).map_err(|error| {
            IpcError::path_rejected(format!("创建目标目录失败：{error}"))
        })?;
        let entries = std::fs::read_dir(source)
            .map_err(|error| IpcError::invalid_value(format!("读取产物目录失败：{error}")))?;
        for entry in entries {
            let entry = entry.map_err(|error| IpcError::invalid_value(format!("读取产物目录项失败：{error}")))?;
            copy_directory_tree(&entry.path(), &destination.join(entry.file_name()), total)?;
        }
        return Ok(());
    }
    if metadata.is_file() {
        if let Some(parent) = destination.parent() {
            std::fs::create_dir_all(parent).map_err(|error| {
                IpcError::path_rejected(format!("创建目标目录失败：{error}"))
            })?;
        }
        let mut input = std::fs::File::open(source)
            .map_err(|error| IpcError::invalid_value(format!("打开产物文件失败：{error}")))?;
        let mut output = std::fs::File::create(destination)
            .map_err(|error| IpcError::path_rejected(format!("创建目标文件失败：{error}")))?;
        let mut buffer = [0u8; 64 * 1024];
        loop {
            let read = input
                .read(&mut buffer)
                .map_err(|error| IpcError::invalid_value(format!("读取产物文件失败：{error}")))?;
            if read == 0 {
                break;
            }
            output.write_all(&buffer[..read]).map_err(|error| {
                IpcError::path_rejected(format!("写入目标文件失败：{error}"))
            })?;
            *total = total.saturating_add(u64::try_from(read).unwrap_or(0));
        }
        return Ok(());
    }
    Err(IpcError::invalid_value("产物目录包含不支持的文件类型"))
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

    use super::*;

    /// CI 的 `%TEMP%` 可能带 8.3 短名（`RUNNER~1`），导出目标校验按设计拒绝短名；
    /// 测试夹具统一展开为长路径后再派生目标。
    fn long_path(path: &Path) -> PathBuf {
        let canonical = std::fs::canonicalize(path).expect("canonicalize 夹具路径");
        let text = canonical.to_string_lossy().to_string();
        #[cfg(windows)]
        if let Some(stripped) = text.strip_prefix(r"\\?\") {
            return PathBuf::from(stripped);
        }
        PathBuf::from(text)
    }

    #[test]
    fn artifact_paths_are_relative_and_instance_isolated() {
        assert_eq!(
            validate_artifact_path(".aether/artifacts/{workflow_run_id}/review.md").unwrap(),
            ".aether/artifacts/{workflow_run_id}/review.md"
        );
        assert!(validate_artifact_path("reports/out.json").is_ok());
        for invalid in [
            "",
            " /tmp/a",
            "C:/tmp/a",
            "../a",
            "a/../b",
            ".aether/artifacts/run_1/a",
            ".aether/artifacts/{workflow_run_id}",
            ".aether/memory.md",
            "reports/{workflow_run_id}.json",
        ] {
            assert!(
                validate_artifact_path(invalid).is_err(),
                "{invalid} 必须被拒绝"
            );
        }
    }

    #[test]
    fn exports_managed_file_and_directory_artifacts_safely() {
        let temp = tempfile::tempdir().unwrap();
        let root = long_path(temp.path());
        let data_dir = root.join("data");
        let out_dir = root.join("out");
        std::fs::create_dir_all(&out_dir).unwrap();
        let file_rel = "workflow-artifacts/run-1/node-1/01ART-report.md";
        let file_source = data_dir.join(file_rel);
        std::fs::create_dir_all(file_source.parent().unwrap()).unwrap();
        std::fs::write(&file_source, "# 报告\n").unwrap();

        let file_target = out_dir.join("saved.md");
        let (saved, bytes) = export_managed_artifact(
            &data_dir,
            "run-1",
            file_rel,
            file_target.to_str().unwrap(),
        )
        .unwrap();
        assert_eq!(saved, file_target);
        assert_eq!(bytes, "# 报告\n".len() as u64);
        assert_eq!(std::fs::read_to_string(&file_target).unwrap(), "# 报告\n");

        let dir_rel = "workflow-artifacts/run-1/node-2/01ART-bundle";
        let dir_source = data_dir.join(dir_rel);
        std::fs::create_dir_all(dir_source.join("nested")).unwrap();
        std::fs::write(dir_source.join("a.txt"), "a").unwrap();
        std::fs::write(dir_source.join("nested/b.txt"), "bb").unwrap();
        let dir_target = out_dir.join("bundle-copy");
        let (saved_dir, dir_bytes) = export_managed_artifact(
            &data_dir,
            "run-1",
            dir_rel,
            dir_target.to_str().unwrap(),
        )
        .unwrap();
        assert_eq!(saved_dir, dir_target);
        assert_eq!(dir_bytes, 3);
        assert_eq!(
            std::fs::read_to_string(dir_target.join("nested/b.txt")).unwrap(),
            "bb"
        );
        assert!(export_managed_artifact(
            &data_dir,
            "run-1",
            dir_rel,
            dir_target.to_str().unwrap(),
        )
        .is_err());

        let wrong_run =
            export_managed_artifact(&data_dir, "run-2", file_rel, file_target.to_str().unwrap());
        assert!(wrong_run.is_err());
        let into_managed = data_dir.join("workflow-artifacts/run-1/escape.md");
        assert!(export_managed_artifact(
            &data_dir,
            "run-1",
            file_rel,
            into_managed.to_str().unwrap(),
        )
        .is_err());
    }
}
