//! 路径类 IPC 参数校验（设计 D9 评审 #10 + D7 安全基线）。
//!
//! 固定流程：**先拒绝 Windows 特殊路径形态 → canonicalize（解析软链接 / Junction /
//! 重解析点）→ 与允许根目录做前缀比较（Windows 大小写不敏感）**。
//!
//! TOCTOU 限制声明（设计 D9）：canonicalize 与后续文件操作之间存在检查-使用窗口，
//! MVP 信任级模型下接受该限制（防误操作，不防蓄意攻击）；P3 沙箱以句柄级校验消除。

use std::path::{Component, Path, PathBuf};

use super::error::IpcError;
use super::validate::MAX_PATH_CHARS;

/// 校验用户提供的路径：必须为绝对路径、存在、且位于允许根目录内。
///
/// `allowed_roots` 为空表示「尚未配置允许目录」——一律拒绝（默认拒绝原则）。
pub fn validate_user_path(raw: &str, allowed_roots: &[PathBuf]) -> Result<PathBuf, IpcError> {
    let canonical = canonicalize_checked(raw)?;

    if allowed_roots.is_empty() {
        return Err(IpcError::path_rejected(
            "未配置允许根目录；按默认拒绝策略拒绝该路径",
        ));
    }

    let within = allowed_roots.iter().any(|root| {
        let canonical_root = std::fs::canonicalize(root)
            .map(crate::startup::detect::strip_verbatim)
            .unwrap_or_else(|_| root.clone());
        is_within(&canonical, &canonical_root)
    });
    if !within {
        return Err(IpcError::path_rejected(
            "路径不在允许根目录内（canonicalize 后前缀校验失败）",
        ));
    }

    Ok(canonical)
}

/// 校验外部候选文件（D13 `backup_restore` 的外部 `.db`）：绝对路径、存在、必须为文件、
/// 后缀匹配（大小写不敏感）。外部选择器路径不受允许根目录限制（D13：不做默认目录信任）。
pub fn validate_external_file(raw: &str, extension: &str) -> Result<PathBuf, IpcError> {
    let canonical = canonicalize_checked(raw)?;
    let metadata = std::fs::metadata(&canonical)
        .map_err(|error| IpcError::path_rejected(format!("路径不可读：{error}")))?;
    if !metadata.is_file() {
        return Err(IpcError::path_rejected("候选必须是文件（不能是目录）"));
    }
    let suffix_ok = canonical
        .extension()
        .and_then(|value| value.to_str())
        .is_some_and(|value| value.eq_ignore_ascii_case(extension));
    if !suffix_ok {
        return Err(IpcError::path_rejected(format!(
            "候选文件必须以 .{extension} 结尾"
        )));
    }
    Ok(canonical)
}

/// 校验外部恢复候选（M5-03：`backup_restore`）：接受 `.db`（P0 明文产物）或
/// `.aebk`（`AEBK1` 加密产物，ADR-020 附录 A-2）后缀；内容形态由后端按 magic 判定。
pub fn validate_external_backup_candidate(raw: &str) -> Result<PathBuf, IpcError> {
    let canonical = canonicalize_checked(raw)?;
    let metadata = std::fs::metadata(&canonical)
        .map_err(|error| IpcError::path_rejected(format!("路径不可读：{error}")))?;
    if !metadata.is_file() {
        return Err(IpcError::path_rejected("候选必须是文件（不能是目录）"));
    }
    let suffix_ok = canonical
        .extension()
        .and_then(|value| value.to_str())
        .is_some_and(|value| {
            value.eq_ignore_ascii_case("db") || value.eq_ignore_ascii_case("aebk")
        });
    if !suffix_ok {
        return Err(IpcError::path_rejected(
            "候选文件必须以 .db（明文）或 .aebk（加密）结尾",
        ));
    }
    Ok(canonical)
}

/// 校验外部备份集路径（ADR-039 D-039-5 §4）：必须是含 `manifest.json` 的目录，
/// 或文件名恰为 `manifest.json` 的文件；旧 `.db`/`.aebk` 单文件显式拒绝。
pub fn validate_external_backup_set(raw: &str) -> Result<PathBuf, IpcError> {
    let canonical = canonicalize_checked(raw)?;
    if canonical.is_dir() {
        if canonical.join("manifest.json").is_file() {
            return Ok(canonical);
        }
        return Err(IpcError::invalid_value(format!(
            "恢复候选校验失败（backup_candidate_invalid）：目录不含 manifest.json（{}）；旧单文件 .db/.aebk 不再接受，请使用整套备份或重建",
            canonical.display()
        )));
    }
    if canonical.is_file()
        && canonical
            .file_name()
            .is_some_and(|name| name == "manifest.json")
    {
        return Ok(canonical);
    }
    Err(IpcError::invalid_value(format!(
        "恢复候选校验失败（backup_candidate_invalid）：外部备份必须是含 manifest.json 的目录或 manifest.json 文件（{}）；旧单文件 .db/.aebk 不再接受",
        canonical.display()
    )))
}

/// 校验另存/导出目标最终路径：绝对路径、父目录存在且为目录、文件名合法。
///
/// 目标文件/目录本身可以不存在（另存为新文件/新目录）；既有目标的覆盖/冲突策略由
/// 调用方按产物类型决定。Windows 特殊路径形态与 NUL/控制字符在这里统一拒绝。
pub fn validate_save_target_path(raw: &str) -> Result<PathBuf, IpcError> {
    if raw.is_empty() {
        return Err(IpcError::path_rejected("路径为空"));
    }
    if raw.chars().count() > MAX_PATH_CHARS {
        return Err(IpcError::path_rejected(format!(
            "路径字符数超过上限 {MAX_PATH_CHARS}"
        )));
    }
    if raw.contains('\0') {
        return Err(IpcError::path_rejected("路径包含 NUL 字符"));
    }
    let candidate = PathBuf::from(raw);
    if !candidate.is_absolute() {
        return Err(IpcError::path_rejected("必须是绝对路径"));
    }
    reject_windows_special_forms(raw)?;
    let Some(file_name) = candidate
        .file_name()
        .and_then(|value| value.to_str())
        .filter(|value| !value.is_empty() && *value != "." && *value != "..")
    else {
        return Err(IpcError::path_rejected("目标路径缺少合法文件名"));
    };
    if file_name.chars().any(char::is_control) {
        return Err(IpcError::path_rejected("目标文件名包含控制字符"));
    }
    let Some(parent) = candidate.parent() else {
        return Err(IpcError::path_rejected("目标路径缺少父目录"));
    };
    let parent_text = parent
        .to_str()
        .ok_or_else(|| IpcError::path_rejected("目标父目录不是合法 UTF-8 路径"))?;
    let canonical_parent = canonicalize_checked(parent_text)
        .map_err(|error| IpcError::path_rejected(format!("目标父目录不可用：{}", error.message)))?;
    if !canonical_parent.is_dir() {
        return Err(IpcError::path_rejected("目标父路径必须是已存在的目录"));
    }
    Ok(canonical_parent.join(file_name))
}

/// 校验备份/导出外部目标目录（D13 `backup_create.target_dir`）：绝对路径、存在且为目录。
///
/// 与迁移目标不同，备份产物可位于同步盘（备份到云端目录是合理用法）；本校验只做
/// canonicalize 与形态检查，可写性与空间护栏在命令后端执行（ADR-003 决策 19）。
pub fn validate_backup_target_dir(raw: &str) -> Result<PathBuf, IpcError> {
    let canonical = canonicalize_checked(raw)?;
    if !canonical.is_dir() {
        return Err(IpcError::path_rejected(
            "备份目标必须是已存在的目录（不能是文件）",
        ));
    }
    Ok(canonical)
}

/// 校验工作区根目录（D7 `workspace_set`）：绝对路径、存在且为目录、同步盘预检拒绝。
///
/// P0 仅对新会话生效（D14）；已有会话不迁移。
pub fn validate_workspace_root(raw: &str) -> Result<PathBuf, IpcError> {
    let canonical = canonicalize_checked(raw)?;
    if !canonical.is_dir() {
        return Err(IpcError::path_rejected("工作区根路径必须是已存在的目录"));
    }
    reject_cloud_sync_path(&canonical)?;
    Ok(canonical)
}

/// 会话引用路径校验结果（M3-09 `artifact_add`；ADR-010 决策 1）。
///
/// `kind` 为 `file` / `directory`；`size_bytes` 仅文件有值（目录为 `None`，不递归）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ArtifactPath {
    pub canonical: PathBuf,
    pub kind: &'static str,
    pub size_bytes: Option<i64>,
}

/// 校验会话引用路径（M3-09 `artifact_add`）：绝对路径、canonicalize（解析软链接 /
/// Junction / 8.3 短名）、`stat` 可访问性与 kind 探测。
///
/// 2026-09-24 评审裁定（ADR-010 决策 1）：
/// - **不复用 A4 同步盘检测**（引用仅存路径字符串、无落库数据体，不存在同步盘损坏风险）；
/// - **不做工作区前缀比较**（引用不预授权，D9 权限门不变）；
/// - 同样不套用启动迁移的 Windows 特殊形态拒绝清单——引用路径可指向任意本地文件，
///   canonicalize 已解析软链接/短名，过宽拒绝会误杀合法路径（DoD2：合法路径不误拒）。
///
/// 失败一律 `artifact_path_rejected`（canonicalize 失败 / stat 探测失败 / 非文件目录）。
pub fn validate_artifact_path(raw: &str) -> Result<ArtifactPath, IpcError> {
    if raw.is_empty() {
        return Err(IpcError::artifact_path_rejected("路径为空"));
    }
    if raw.chars().count() > MAX_PATH_CHARS {
        return Err(IpcError::artifact_path_rejected(format!(
            "路径字符数超过上限 {MAX_PATH_CHARS}"
        )));
    }
    if raw.contains('\0') {
        return Err(IpcError::artifact_path_rejected("路径包含 NUL 字符"));
    }

    let candidate = PathBuf::from(raw);
    if !candidate.is_absolute() {
        return Err(IpcError::artifact_path_rejected("必须是绝对路径"));
    }

    let canonical = std::fs::canonicalize(&candidate)
        .map(crate::startup::detect::strip_verbatim)
        .map_err(|error| {
            IpcError::artifact_path_rejected(format!("路径不可解析（canonicalize 失败）：{error}"))
        })?;
    let metadata = std::fs::metadata(&canonical).map_err(|error| {
        IpcError::artifact_path_rejected(format!("路径不可访问（stat 探测失败）：{error}"))
    })?;
    if metadata.is_file() {
        let size_bytes = i64::try_from(metadata.len()).map_err(|_| {
            IpcError::artifact_path_rejected("文件字节数超出可记录范围（SQLite INTEGER）")
        })?;
        return Ok(ArtifactPath {
            canonical,
            kind: "file",
            size_bytes: Some(size_bytes),
        });
    }
    if metadata.is_dir() {
        return Ok(ArtifactPath {
            canonical,
            kind: "directory",
            size_bytes: None,
        });
    }
    Err(IpcError::artifact_path_rejected(
        "路径既不是文件也不是目录（引用仅支持 file/directory）",
    ))
}

/// 校验附件源路径（M10-05 `attachment_add`；ADR-035 D-035-3）：
/// 绝对路径、canonicalize、必须为普通文件；外部选择器/拖拽路径不受允许根限制
/// （与 `artifact_add` 同口径：本地用户选择即信任输入，数据体仍由核心校验）。
///
/// 失败一律 `path_rejected`（注册错误码：`path_rejected`）；类型/大小校验在
/// 命令后端按魔数/字节数执行并返回附件业务码。
pub fn validate_attachment_source(raw: &str) -> Result<PathBuf, IpcError> {
    let canonical = canonicalize_checked(raw)?;
    let metadata = std::fs::metadata(&canonical)
        .map_err(|error| IpcError::path_rejected(format!("附件源不可访问：{error}")))?;
    if !metadata.is_file() {
        return Err(IpcError::path_rejected(
            "附件源必须是普通文件（不能是目录）",
        ));
    }
    Ok(canonical)
}

/// 校验迁移目标目录（M1-06 `startup_migrate`）：绝对路径、存在且为目录。
///
/// 同步盘 / 源目录关系校验在 [`crate::startup::StartupGate::migrate`] 内用同一
/// A4 检测上下文复核（目标自身也不得位于同步盘）。
pub fn validate_migration_target(raw: &str) -> Result<PathBuf, IpcError> {
    let canonical = canonicalize_checked(raw)?;
    if !canonical.is_dir() {
        return Err(IpcError::path_rejected("迁移目标必须是已存在的目录"));
    }
    Ok(canonical)
}

/// A4 同步盘预检：M1-08 路径段最小集 + M1-06 实现级检测（环境变量前缀、父目录
/// 重解析点、注册表 `UserFolder`、macOS File Provider / iCloud、网络盘粗筛），
/// 供 `workspace_set` 等路径入口复用。
///
/// 命中即拒绝（A4：默认拒绝，不提供覆盖开关）。
pub fn reject_cloud_sync_path(canonical: &Path) -> Result<(), IpcError> {
    if let Some(marker) = cloud_sync_marker(canonical) {
        return Err(IpcError::path_rejected(format!(
            "命中同步盘/云目录拒绝清单（{marker}）；数据目录必须位于本地磁盘（A4）"
        )));
    }
    let report = crate::startup::detect::detect_data_dir(
        canonical,
        &crate::startup::detect::DetectionContext::native(),
    );
    if report.is_reject() {
        return Err(IpcError::path_rejected(format!(
            "命中 A4 实现级同步盘检测（M1-06）：{}",
            report.reasons.join("；")
        )));
    }
    Ok(())
}

/// 同步盘标记识别（Windows 环境变量前缀 + 路径段；macOS File Provider/iCloud）。
fn cloud_sync_marker(canonical: &Path) -> Option<&'static str> {
    for variable in ["OneDrive", "OneDriveConsumer", "OneDriveCommercial"] {
        let Some(value) = std::env::var_os(variable) else {
            continue;
        };
        if value.is_empty() {
            continue;
        }
        let Ok(root) = std::fs::canonicalize(PathBuf::from(value)) else {
            continue;
        };
        if is_within(canonical, &root) {
            return Some("OneDrive 环境变量前缀祖先");
        }
    }

    let parts: Vec<String> = canonical
        .components()
        .filter_map(|component| match component {
            Component::Prefix(prefix) => {
                Some(prefix.as_os_str().to_string_lossy().to_ascii_lowercase())
            }
            Component::Normal(part) => Some(part.to_string_lossy().to_ascii_lowercase()),
            _ => None,
        })
        .collect();
    for (index, part) in parts.iter().enumerate() {
        if part == "onedrive" {
            return Some("路径段 OneDrive");
        }
        if part == "cloudstorage"
            && index > 0
            && parts.get(index - 1).is_some_and(|value| value == "library")
        {
            return Some("~/Library/CloudStorage（File Provider）");
        }
        if part == "mobile documents" {
            return Some("iCloud Documents");
        }
    }
    None
}

/// 公共路径检查：空/长度/NUL → 绝对路径 → Windows 特殊形态 → canonicalize（解析软链接/Junction）。
fn canonicalize_checked(raw: &str) -> Result<PathBuf, IpcError> {
    if raw.is_empty() {
        return Err(IpcError::path_rejected("路径为空"));
    }
    if raw.chars().count() > MAX_PATH_CHARS {
        return Err(IpcError::path_rejected(format!(
            "路径字符数超过上限 {MAX_PATH_CHARS}"
        )));
    }
    if raw.contains('\0') {
        return Err(IpcError::path_rejected("路径包含 NUL 字符"));
    }

    let candidate = PathBuf::from(raw);
    if !candidate.is_absolute() {
        return Err(IpcError::path_rejected("必须是绝对路径"));
    }

    reject_windows_special_forms(raw)?;

    // Windows canonicalize 会带 `\\?\` verbatim 前缀（本地路径）；统一剥离为常规形式，
    // 保证返回值可回传给路径类命令（外部候选/备份目标/工作区）——与启动检测同口径
    // （UNC 输入已在 `reject_windows_special_forms` 拒绝，剥离不会引入歧义）。
    std::fs::canonicalize(&candidate)
        .map(crate::startup::detect::strip_verbatim)
        .map_err(|error| {
            IpcError::path_rejected(format!("路径不可解析（canonicalize 失败）：{error}"))
        })
}

/// `path` 是否位于 `root` 之下或等于 `root`（按组件比较；Windows 大小写不敏感）。
pub fn is_within(path: &Path, root: &Path) -> bool {
    let path_components = components(path);
    let root_components = components(root);
    if path_components.len() < root_components.len() {
        return false;
    }
    path_components
        .iter()
        .zip(root_components.iter())
        .all(|(left, right)| left == right)
}

fn components(path: &Path) -> Vec<String> {
    path.components()
        .filter_map(|component| match component {
            Component::Prefix(prefix) => Some(prefix.as_os_str().to_string_lossy().to_string()),
            Component::RootDir | Component::CurDir => None,
            Component::ParentDir => Some("..".to_string()),
            Component::Normal(part) => Some(part.to_string_lossy().to_string()),
        })
        .map(|part| normalize(&part))
        .collect()
}

#[cfg(windows)]
fn normalize(part: &str) -> String {
    part.to_lowercase()
}

#[cfg(not(windows))]
fn normalize(part: &str) -> String {
    part.to_string()
}

/// Windows 特殊路径拒绝清单（设计 D9 评审 #10）：
/// UNC 与扩展前缀（`\\server\share`、`\\?\`、`\\.\`）、8.3 短名（`PROGRA~1`）、
/// ADS（`file.txt:stream`）、尾随点/空格（`foo.`、`foo `）、保留设备名
/// （`CON/NUL/AUX/PRN/COM1-9/LPT1-9`，含带扩展名变体）。
#[cfg(windows)]
pub fn reject_windows_special_forms(raw: &str) -> Result<(), IpcError> {
    if raw.starts_with(r"\\") || raw.starts_with("//") {
        return Err(IpcError::path_rejected(
            "拒绝 UNC / 扩展长度前缀路径（\\\\server\\share、\\\\?\\、\\\\.\\）",
        ));
    }

    let bytes = raw.as_bytes();
    let rest = if bytes.len() >= 2 && bytes[1] == b':' {
        &raw[2..]
    } else {
        raw
    };

    if rest.contains(':') {
        return Err(IpcError::path_rejected("拒绝包含备用数据流（ADS）的路径"));
    }

    for segment in rest.split(['\\', '/']) {
        if segment.is_empty() {
            continue;
        }
        if looks_like_short_name(segment) {
            return Err(IpcError::path_rejected("拒绝 8.3 短名路径（如 PROGRA~1）"));
        }
        if segment.ends_with('.') || segment.ends_with(' ') {
            return Err(IpcError::path_rejected(
                "拒绝以点或空格结尾的路径段（Windows 会截断）",
            ));
        }
        if is_reserved_device_name(segment) {
            return Err(IpcError::path_rejected(
                "拒绝 Windows 保留设备名（CON/NUL/AUX/PRN/COM1-9/LPT1-9）",
            ));
        }
    }
    Ok(())
}

#[cfg(not(windows))]
pub fn reject_windows_special_forms(_raw: &str) -> Result<(), IpcError> {
    Ok(())
}

#[cfg(windows)]
fn looks_like_short_name(segment: &str) -> bool {
    match segment.find('~') {
        Some(index) => {
            let tail = &segment[index + 1..];
            let digits = tail.split('.').next().unwrap_or("");
            !digits.is_empty() && digits.chars().all(|c| c.is_ascii_digit())
        }
        None => false,
    }
}

#[cfg(windows)]
fn is_reserved_device_name(segment: &str) -> bool {
    const RESERVED: &[&str] = &[
        "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
        "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
    ];
    let base = segment.split('.').next().unwrap_or(segment).trim();
    RESERVED
        .iter()
        .any(|reserved| base.eq_ignore_ascii_case(reserved))
}
