//! 工作流文件产物路径隔离校验（新版 v2 共用）。
//!
//! 约定：产物路径必须是工作区相对路径；绝对路径、`..`、NUL、盘符/scheme 一律拒绝；
//! 实例隔离目录固定为 `.aether/artifacts/{workflow_run_id}/...`，禁止其它 `.aether/` 路径。

use std::path::{Component, Path};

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

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

    use super::*;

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
}
