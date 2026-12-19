//! ADR-048 包校验、安全解包与规范 hash。

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::{Cursor, Read};
use std::path::{Path, PathBuf};
use std::process::Command;

use flate2::read::DeflateDecoder;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

use aether_core::{
    EXTENSION_MANIFEST_MAX_BYTES, EXTENSION_MAX_ENTRIES, EXTENSION_MAX_UNPACKED_BYTES,
    EXTENSION_SKILL_FRONTMATTER_MAX_BYTES, McpTransport,
};

#[derive(Debug, Clone)]
pub struct SkillDraft {
    pub name: String,
    pub description: String,
    pub metadata_json: String,
    pub hash: String,
    /// 暂存根内的相对路径（standalone 为 "."；插件子 Skill 为 "skills/<name>"）。
    pub relative_path: String,
}

#[derive(Debug, Clone)]
pub struct DraftMcp {
    pub name: String,
    pub transport: String,
    /// 仅非敏感配置的 JSON。
    pub config_json: String,
    /// 敏感槽位（`env.KEY` / `headers.authorization` / `url.userinfo` / `url.query.x`）到明文，仅存于内存。
    pub secret_values: BTreeMap<String, String>,
}

#[derive(Debug, Clone)]
pub struct PluginDraft {
    pub name: String,
    pub version: String,
    pub description: Option<String>,
    pub manifest_json: String,
    pub hash: String,
    pub skills: Vec<SkillDraft>,
    pub mcp_servers: Vec<DraftMcp>,
}

#[derive(Debug, Clone)]
pub struct StagedPackage {
    pub staging_dir: PathBuf,
    pub source: String,
    pub source_ref: Option<String>,
    pub commit_hash: Option<String>,
}

#[derive(Debug, Clone)]
pub struct SkillDraftPackage {
    pub skill: SkillDraft,
    pub staging_dir: PathBuf,
}

/// 判断字段名是否为敏感凭据名称。
pub fn is_sensitive_key(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    const SENSITIVE: &[&str] = &[
        "token",
        "secret",
        "password",
        "passwd",
        "api_key",
        "apikey",
        "authorization",
        "cookie",
        "credential",
        "private_key",
        "access_key",
    ];
    SENSITIVE.iter().any(|needle| lower.contains(needle))
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

pub fn now_ulid() -> String {
    ulid::Ulid::new().to_string()
}

fn safe_relative_path(raw: &str) -> Result<String, String> {
    if raw.is_empty() {
        return Err("包内路径为空".to_owned());
    }
    if raw.starts_with('/') || raw.starts_with('\\') {
        return Err(format!("包内路径不得为绝对路径：{raw}"));
    }
    if raw.len() >= 2 && raw.as_bytes()[1] == b':' {
        return Err(format!("包内路径不得包含盘符：{raw}"));
    }
    let normalized = raw.replace('\\', "/");
    let mut parts = Vec::new();
    for part in normalized.split('/') {
        if part.is_empty() || part == "." {
            continue;
        }
        if part == ".." {
            return Err(format!("包内路径不得包含 ..：{raw}"));
        }
        if part.chars().any(|ch| ch.is_control() || ch == ':' || ch == '*' || ch == '?' || ch == '"' || ch == '<' || ch == '>' || ch == '|') {
            return Err(format!("包内路径包含非法字符：{raw}"));
        }
        let upper = part.to_ascii_uppercase();
        let stem = upper.split('.').next().unwrap_or("");
        if matches!(stem, "CON" | "PRN" | "AUX" | "NUL" | "COM1" | "COM2" | "COM3" | "COM4" | "COM5" | "COM6" | "COM7" | "COM8" | "COM9" | "LPT1" | "LPT2" | "LPT3" | "LPT4" | "LPT5" | "LPT6" | "LPT7" | "LPT8" | "LPT9") {
            return Err(format!("包内路径包含 Windows 保留名：{raw}"));
        }
        parts.push(part.to_owned());
    }
    if parts.is_empty() {
        return Err(format!("包内路径为空：{raw}"));
    }
    Ok(parts.join("/"))
}

fn ensure_no_case_collision(paths: &[String]) -> Result<(), String> {
    let mut seen = BTreeMap::new();
    for path in paths {
        let key = path.to_ascii_lowercase();
        if let Some(existing) = seen.insert(key, path.clone()) {
            if existing != *path {
                return Err(format!("包内存在大小写碰撞路径：{existing} / {path}"));
            }
        }
    }
    Ok(())
}

fn scan_tree_root(root: &Path) -> Result<Vec<(String, PathBuf, bool)>, String> {
    let mut entries = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    let mut count = 0usize;
    let mut total_bytes = 0u64;
    while let Some(dir) = stack.pop() {
        let read_dir = fs::read_dir(&dir).map_err(|error| format!("读取目录失败：{error}"))?;
        for entry in read_dir {
            let entry = entry.map_err(|error| format!("读取目录项失败：{error}"))?;
            let path = entry.path();
            let meta = fs::symlink_metadata(&path).map_err(|error| format!("读取元数据失败：{error}"))?;
            if meta.file_type().is_symlink() {
                return Err(format!("包内不允许符号链接：{}", path.display()));
            }
            let relative = path
                .strip_prefix(root)
                .map_err(|_| "路径前缀错误".to_owned())?;
            let name = relative
                .to_str()
                .ok_or_else(|| "包内存在非 UTF-8 路径".to_owned())?;
            let normalized = safe_relative_path(name)?;
            if normalized == ".git" || normalized.starts_with(".git/") {
                if meta.is_dir() {
                    continue;
                }
                continue;
            }
            count += 1;
            if count > EXTENSION_MAX_ENTRIES {
                return Err(format!("包内条目超过上限 {EXTENSION_MAX_ENTRIES}"));
            }
            if meta.is_dir() {
                entries.push((normalized, path.clone(), true));
                stack.push(path);
            } else if meta.is_file() {
                total_bytes = total_bytes.saturating_add(meta.len());
                if total_bytes > EXTENSION_MAX_UNPACKED_BYTES {
                    return Err(format!("解包体积超过上限 {EXTENSION_MAX_UNPACKED_BYTES} 字节"));
                }
                entries.push((normalized, path, false));
            } else {
                return Err(format!("包内包含不支持的条目类型：{}", path.display()));
            }
        }
    }
    Ok(entries)
}

/// 包树 hash：规范化相对路径排序，对路径和内容长度前缀编码后计算 SHA-256。
pub fn canonical_tree_hash(root: &Path) -> Result<String, String> {
    let mut entries = scan_tree_root(root)?;
    entries.sort_by(|left, right| left.0.as_bytes().cmp(right.0.as_bytes()));
    let mut paths: Vec<String> = entries.iter().map(|(path, _, _)| path.clone()).collect();
    paths.sort();
    paths.dedup();
    ensure_no_case_collision(&paths)?;

    let mut hasher = Sha256::new();
    for (relative, path, is_dir) in entries {
        if is_dir {
            continue;
        }
        let bytes = fs::read(&path).map_err(|error| format!("读取文件失败 {relative}: {error}"))?;
        hasher.update(b"F");
        hasher.update((relative.len() as u64).to_be_bytes());
        hasher.update(relative.as_bytes());
        hasher.update((bytes.len() as u64).to_be_bytes());
        hasher.update(&bytes);
    }
    Ok(hex::encode(hasher.finalize()))
}

fn parse_frontmatter(text: &str) -> Result<BTreeMap<String, String>, String> {
    let mut lines = text.lines();
    let Some(first) = lines.next() else {
        return Err("SKILL.md 为空".to_owned());
    };
    if first.trim() != "---" {
        return Err("SKILL.md 缺少 frontmatter 起始 ---".to_owned());
    }
    let mut fields = BTreeMap::new();
    let mut closed = false;
    for line in lines.by_ref() {
        if line.trim() == "---" {
            closed = true;
            break;
        }
        if line.trim().is_empty() || line.trim_start().starts_with('#') {
            continue;
        }
        let Some((key, value)) = line.split_once(':') else {
            return Err(format!("frontmatter 行格式错误：{line}"));
        };
        let key = key.trim();
        if key.is_empty()
            || !key
                .chars()
                .all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '-')
        {
            return Err(format!("frontmatter 键非法：{key}"));
        }
        let mut value = value.trim().to_owned();
        if value.len() >= 2
            && ((value.starts_with('"') && value.ends_with('"'))
                || (value.starts_with('\'') && value.ends_with('\'')))
        {
            value = value[1..value.len() - 1].to_owned();
        }
        fields.insert(key.to_owned(), value);
    }
    if !closed {
        return Err("SKILL.md 缺少 frontmatter 结束 ---".to_owned());
    }
    // 读取正文以确认文件非空且 UTF-8 合法。
    let rest: String = lines.collect::<Vec<_>>().join("\n");
    if rest.trim().is_empty() {
        return Err("SKILL.md 缺少正文内容".to_owned());
    }
    Ok(fields)
}

pub fn validate_skill_dir(dir: &Path, relative_path: &str) -> Result<SkillDraft, String> {
    let skill_file = dir.join("SKILL.md");
    let text = fs::read_to_string(&skill_file)
        .map_err(|error| format!("缺少或无法读取 SKILL.md：{error}"))?;
    if text.len() > EXTENSION_SKILL_FRONTMATTER_MAX_BYTES * 16 {
        return Err("SKILL.md 过大".to_owned());
    }
    let front = parse_frontmatter(&text)?;
    let name = front
        .get("name")
        .cloned()
        .filter(|value| !value.trim().is_empty())
        .ok_or_else(|| "SKILL.md frontmatter 缺少 name".to_owned())?;
    let description = front.get("description").cloned().unwrap_or_default();
    validate_asset_name(&name, "skill name")?;
    let hash = canonical_tree_hash(dir)?;
    let metadata = json!({
        "name": name,
        "description": description,
        "relative_path": relative_path,
    });
    Ok(SkillDraft {
        name,
        description,
        metadata_json: metadata.to_string(),
        hash,
        relative_path: relative_path.to_owned(),
    })
}

fn validate_asset_name(name: &str, label: &str) -> Result<(), String> {
    if name.is_empty() || name.chars().count() > 64 {
        return Err(format!("{label} 长度必须为 1..=64"));
    }
    if !name
        .chars()
        .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.'))
    {
        return Err(format!("{label} 只能包含字母数字和 - _ .：{name}"));
    }
    Ok(())
}

fn parse_secret_slot_value(
    raw_name: &str,
    value: &str,
    config_map: &mut serde_json::Map<String, Value>,
    secret_values: &mut BTreeMap<String, String>,
) {
    if is_sensitive_key(raw_name) {
        secret_values.insert(format!("env.{raw_name}"), value.to_owned());
    } else {
        config_map.insert(raw_name.to_owned(), Value::String(value.to_owned()));
    }
}

type HeaderMaps = (BTreeMap<String, String>, BTreeMap<String, String>);

fn parse_headers(raw: Option<&Value>) -> Result<HeaderMaps, String> {
    let mut public = BTreeMap::new();
    let mut secrets = BTreeMap::new();
    let Some(value) = raw else {
        return Ok((public, secrets));
    };
    let object = value
        .as_object()
        .ok_or_else(|| "headers 必须为对象".to_owned())?;
    for (name, val) in object {
        let text = val
            .as_str()
            .ok_or_else(|| "header 值必须为字符串".to_owned())?;
        let lower = name.to_ascii_lowercase();
        if is_sensitive_key(&lower) {
            secrets.insert(format!("headers.{lower}"), text.to_owned());
        } else {
            public.insert(lower, text.trim().to_owned());
        }
    }
    Ok((public, secrets))
}

fn split_url(raw: &str) -> Result<(String, BTreeMap<String, String>), String> {
    if !(raw.starts_with("http://") || raw.starts_with("https://")) {
        return Err("MCP URL 必须为 http/https".to_owned());
    }
    let mut secrets = BTreeMap::new();
    let (scheme, rest) = raw
        .split_once("://")
        .ok_or_else(|| "URL 缺少 scheme".to_owned())?;
    let (authority, path_query) = match rest.find('/') {
        Some(index) => (&rest[..index], Some(&rest[index..])),
        None => (rest, None),
    };
    let authority = if let Some((userinfo, host)) = authority.rsplit_once('@') {
        secrets.insert("url.userinfo".to_owned(), userinfo.to_owned());
        host
    } else {
        authority
    };
    let mut normalized_path = String::new();
    if let Some(path_query) = path_query {
        let (path, query) = match path_query.split_once('?') {
            Some((path, query)) => (path, Some(query)),
            None => (path_query, None),
        };
        normalized_path.push_str(path);
        if let Some(query) = query {
            let mut pairs: Vec<(String, String)> = Vec::new();
            for pair in query.split('&').filter(|part| !part.is_empty()) {
                let (key, value) = match pair.split_once('=') {
                    Some((key, value)) => (key.to_owned(), value.to_owned()),
                    None => (pair.to_owned(), String::new()),
                };
                if is_sensitive_key(&key) {
                    secrets.insert(format!("url.query.{key}"), value);
                } else {
                    pairs.push((key, value));
                }
            }
            pairs.sort_by(|left, right| left.0.cmp(&right.0));
            if !pairs.is_empty() {
                normalized_path.push('?');
                normalized_path.push_str(
                    &pairs
                        .iter()
                        .map(|(key, value)| format!("{key}={value}"))
                        .collect::<Vec<_>>()
                        .join("&"),
                );
            }
        }
    }
    let url = format!(
        "{}://{}{}",
        scheme.to_ascii_lowercase(),
        authority.to_ascii_lowercase(),
        normalized_path
    );
    Ok((url, secrets))
}

pub fn parse_mcp_definition(name: &str, definition: &Value) -> Result<DraftMcp, String> {
    validate_asset_name(name, "mcp name")?;
    let object = definition
        .as_object()
        .ok_or_else(|| format!("MCP {name} 定义必须为对象"))?;
    let transport_raw = object
        .get("transport")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .unwrap_or_else(|| {
            if object.contains_key("url") {
                "streamable_http".to_owned()
            } else {
                "stdio".to_owned()
            }
        });
    let transport = McpTransport::from_code(&transport_raw)
        .ok_or_else(|| format!("MCP {name} 传输类型非法：{transport_raw}"))?;
    let mut secret_values = BTreeMap::new();
    let mut config = Map::new();
    match transport {
        McpTransport::Stdio => {
            let command = object
                .get("command")
                .and_then(Value::as_str)
                .ok_or_else(|| format!("MCP {name} 缺少 command"))?;
            if command.trim().is_empty() {
                return Err(format!("MCP {name} command 为空"));
            }
            config.insert("command".to_owned(), Value::String(command.to_owned()));
            let args: Vec<String> = match object.get("args") {
                None => Vec::new(),
                Some(Value::Array(items)) => items
                    .iter()
                    .map(|item| {
                        item.as_str()
                            .map(str::to_owned)
                            .ok_or_else(|| "args 必须为字符串数组".to_owned())
                    })
                    .collect::<Result<Vec<_>, _>>()?,
                Some(_) => return Err("args 必须为字符串数组".to_owned()),
            };
            config.insert(
                "args".to_owned(),
                Value::Array(args.into_iter().map(Value::String).collect()),
            );
            if let Some(env) = object.get("env") {
                let env_obj = env.as_object().ok_or_else(|| "env 必须为对象".to_owned())?;
                let mut public_env = Map::new();
                for (key, value) in env_obj {
                    let text = value
                        .as_str()
                        .ok_or_else(|| "env 值必须为字符串".to_owned())?;
                    parse_secret_slot_value(key, text, &mut public_env, &mut secret_values);
                }
                config.insert("env".to_owned(), Value::Object(public_env));
            }
        }
        McpTransport::StreamableHttp => {
            let url = object
                .get("url")
                .and_then(Value::as_str)
                .ok_or_else(|| format!("MCP {name} 缺少 url"))?;
            let (redacted, url_secrets) = split_url(url)?;
            secret_values.extend(url_secrets);
            config.insert("url".to_owned(), Value::String(redacted));
            if let Some(headers) = object.get("headers") {
                let (public, secrets) = parse_headers(Some(headers))?;
                secret_values.extend(secrets);
                config.insert(
                    "headers".to_owned(),
                    serde_json::to_value(public).map_err(|error| error.to_string())?,
                );
            }
        }
    }
    if let Some(extra) = object.get("secret_refs") {
        if !extra.is_null() && !extra.is_object() {
            return Err("secret_refs 必须为对象".to_owned());
        }
    }
    let config_json = Value::Object(config).to_string();
    Ok(DraftMcp {
        name: name.to_owned(),
        transport: transport.as_str().to_owned(),
        config_json,
        secret_values,
    })
}

pub fn parse_mcp_json(raw: &str) -> Result<Vec<DraftMcp>, String> {
    let value: Value = serde_json::from_str(raw).map_err(|error| format!("mcp.json 解析失败：{error}"))?;
    let object = value
        .as_object()
        .ok_or_else(|| "mcp.json 顶层必须为对象".to_owned())?;
    let servers = object
        .get("mcpServers")
        .and_then(Value::as_object)
        .ok_or_else(|| "mcp.json 缺少 mcpServers 对象".to_owned())?;
    let mut result = Vec::new();
    for (name, value) in servers {
        result.push(parse_mcp_definition(name, value)?);
    }
    result.sort_by(|left, right| left.name.cmp(&right.name));
    Ok(result)
}

pub fn validate_plugin_dir(root: &Path) -> Result<PluginDraft, String> {
    let manifest_path = root.join("plugin.json");
    let manifest_meta = fs::symlink_metadata(&manifest_path)
        .map_err(|_| "插件缺少 plugin.json".to_owned())?;
    if !manifest_meta.is_file() || manifest_meta.len() as usize > EXTENSION_MANIFEST_MAX_BYTES {
        return Err("plugin.json 不存在或过大".to_owned());
    }
    let manifest_raw = fs::read_to_string(&manifest_path)
        .map_err(|error| format!("无法读取 plugin.json：{error}"))?;
    let manifest: Value =
        serde_json::from_str(&manifest_raw).map_err(|error| format!("plugin.json 解析失败：{error}"))?;
    let object = manifest
        .as_object()
        .ok_or_else(|| "plugin.json 顶层必须为对象".to_owned())?;
    for forbidden in ["hooks", "entry", "main", "browser", "code", "adapter"] {
        if object.contains_key(forbidden) {
            return Err(format!("不支持插件字段 {forbidden}"));
        }
    }
    let name = object
        .get("name")
        .and_then(Value::as_str)
        .ok_or_else(|| "plugin.json 缺少 name".to_owned())?;
    validate_asset_name(name, "plugin name")?;
    let version = object
        .get("version")
        .and_then(Value::as_str)
        .ok_or_else(|| "plugin.json 缺少 version".to_owned())?;
    if version.is_empty() || version.len() > 64 {
        return Err("plugin.json version 非法".to_owned());
    }
    let description = object
        .get("description")
        .and_then(Value::as_str)
        .map(str::to_owned);

    let mut skills = Vec::new();
    let skills_dir = root.join("skills");
    if skills_dir.exists() {
        if !skills_dir.is_dir() {
            return Err("skills 必须为目录".to_owned());
        }
        let mut seen = BTreeSet::new();
        let mut children = Vec::new();
        for entry in fs::read_dir(&skills_dir).map_err(|error| error.to_string())? {
            let entry = entry.map_err(|error| error.to_string())?;
            if entry.file_type().map_err(|error| error.to_string())?.is_dir() {
                let folder = entry
                    .file_name()
                    .into_string()
                    .map_err(|_| "skill 目录名非 UTF-8".to_owned())?;
                validate_asset_name(&folder, "skill folder")?;
                children.push((folder, entry.path()));
            }
        }
        children.sort_by(|left, right| left.0.cmp(&right.0));
        for (folder, path) in children {
            if !seen.insert(folder.to_ascii_lowercase()) {
                return Err(format!("skill 重名：{folder}"));
            }
            let draft = validate_skill_dir(&path, &format!("skills/{folder}"))?;
            skills.push(draft);
        }
    }

    let mut mcp_servers = Vec::new();
    let mcp_path = root.join("mcp.json");
    if mcp_path.exists() {
        if !mcp_path.is_file() || mcp_path.metadata().map_err(|error| error.to_string())?.len() as usize > EXTENSION_MANIFEST_MAX_BYTES {
            return Err("mcp.json 不存在或过大".to_owned());
        }
        let raw = fs::read_to_string(&mcp_path).map_err(|error| error.to_string())?;
        mcp_servers = parse_mcp_json(&raw)?;
    }

    let hash = canonical_tree_hash(root)?;
    let normalized_manifest = json!({
        "name": name,
        "version": version,
        "description": description,
    });
    Ok(PluginDraft {
        name: name.to_owned(),
        version: version.to_owned(),
        description,
        manifest_json: normalized_manifest.to_string(),
        hash,
        skills,
        mcp_servers,
    })
}

fn create_fresh_dir(path: &Path) -> Result<(), String> {
    if path.exists() {
        fs::remove_dir_all(path).map_err(|error| format!("清理目录失败：{error}"))?;
    }
    fs::create_dir_all(path).map_err(|error| format!("创建目录失败：{error}"))
}

pub fn stage_local_directory(source: &Path, staging: &Path) -> Result<(), String> {
    create_fresh_dir(staging)?;
    let root = if source.is_file() {
        return Err("本地来源必须为目录（ZIP 请使用 source=zip）".to_owned());
    } else {
        source.to_path_buf()
    };
    let entries = scan_tree_root(&root)?;
    for (relative, path, is_dir) in entries {
        let target = staging.join(&relative);
        if is_dir {
            fs::create_dir_all(&target).map_err(|error| error.to_string())?;
        } else {
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent).map_err(|error| error.to_string())?;
            }
            fs::copy(&path, &target).map_err(|error| format!("复制文件失败 {relative}: {error}"))?;
        }
    }
    Ok(())
}

fn read_u16(bytes: &[u8], offset: usize) -> Result<u16, String> {
    let slice = bytes
        .get(offset..offset + 2)
        .ok_or_else(|| "ZIP 数据截断".to_owned())?;
    Ok(u16::from_le_bytes([slice[0], slice[1]]))
}

fn read_u32(bytes: &[u8], offset: usize) -> Result<u32, String> {
    let slice = bytes
        .get(offset..offset + 4)
        .ok_or_else(|| "ZIP 数据截断".to_owned())?;
    Ok(u32::from_le_bytes([slice[0], slice[1], slice[2], slice[3]]))
}

pub fn extract_zip_to(source: &Path, staging: &Path) -> Result<(), String> {
    let bytes = fs::read(source).map_err(|error| format!("读取 ZIP 失败：{error}"))?;
    if bytes.len() as u64 > EXTENSION_MAX_UNPACKED_BYTES {
        return Err("ZIP 文件超过大小上限".to_owned());
    }
    let eocd_pos = (0..bytes.len().saturating_sub(4))
        .rev()
        .find(|index| bytes[*index..*index + 4] == [0x50, 0x4b, 0x05, 0x06])
        .ok_or_else(|| "ZIP 缺少结束记录".to_owned())?;
    let entry_count = read_u16(&bytes, eocd_pos + 10)? as usize;
    let central_offset = read_u32(&bytes, eocd_pos + 16)? as usize;
    if entry_count > EXTENSION_MAX_ENTRIES {
        return Err(format!("ZIP 条目超过上限 {EXTENSION_MAX_ENTRIES}"));
    }
    let mut cursor = central_offset;
    let mut entries = Vec::new();
    let mut total_unpacked = 0u64;
    for _ in 0..entry_count {
        if cursor + 46 > bytes.len() || read_u32(&bytes, cursor)? != 0x02014b50 {
            return Err("ZIP 中央目录损坏".to_owned());
        }
        let flags = read_u16(&bytes, cursor + 8)?;
        let method = read_u16(&bytes, cursor + 10)?;
        let compressed_size = read_u32(&bytes, cursor + 20)? as usize;
        let uncompressed_size = read_u32(&bytes, cursor + 24)? as usize;
        let name_len = read_u16(&bytes, cursor + 28)? as usize;
        let extra_len = read_u16(&bytes, cursor + 30)? as usize;
        let comment_len = read_u16(&bytes, cursor + 32)? as usize;
        let external_attrs = read_u32(&bytes, cursor + 38)?;
        let local_offset = read_u32(&bytes, cursor + 42)? as usize;
        let name_bytes = bytes
            .get(cursor + 46..cursor + 46 + name_len)
            .ok_or_else(|| "ZIP 文件名截断".to_owned())?;
        let name = std::str::from_utf8(name_bytes)
            .map_err(|_| "ZIP 内存在非 UTF-8 文件名".to_owned())?;
        if flags & 0x1 != 0 {
            return Err("不支持加密 ZIP".to_owned());
        }
        let unix_mode = (external_attrs >> 16) & 0o170000;
        if unix_mode == 0o120000 {
            return Err(format!("ZIP 内不允许符号链接：{name}"));
        }
        let normalized = safe_relative_path(name)?;
        total_unpacked = total_unpacked.saturating_add(uncompressed_size as u64);
        if total_unpacked > EXTENSION_MAX_UNPACKED_BYTES {
            return Err(format!("ZIP 解包体积超过上限 {EXTENSION_MAX_UNPACKED_BYTES} 字节"));
        }
        entries.push((
            normalized,
            method,
            compressed_size,
            uncompressed_size,
            local_offset,
        ));
        cursor = cursor + 46 + name_len + extra_len + comment_len;
    }
    let mut paths: Vec<String> = entries.iter().map(|(name, ..)| name.clone()).collect();
    paths.sort();
    ensure_no_case_collision(&paths)?;
    create_fresh_dir(staging)?;
    for (name, method, compressed_size, uncompressed_size, local_offset) in entries {
        if name.ends_with('/') {
            fs::create_dir_all(staging.join(name.trim_end_matches('/')))
                .map_err(|error| error.to_string())?;
            continue;
        }
        if local_offset + 30 > bytes.len() || read_u32(&bytes, local_offset)? != 0x04034b50 {
            return Err(format!("ZIP 本地头损坏：{name}"));
        }
        let lname_len = read_u16(&bytes, local_offset + 26)? as usize;
        let lextra_len = read_u16(&bytes, local_offset + 28)? as usize;
        let data_start = local_offset + 30 + lname_len + lextra_len;
        let data_end = data_start
            .checked_add(compressed_size)
            .ok_or_else(|| "ZIP 偏移溢出".to_owned())?;
        let compressed = bytes
            .get(data_start..data_end)
            .ok_or_else(|| format!("ZIP 数据截断：{name}"))?;
        let data = match method {
            0 => compressed.to_vec(),
            8 => {
                let mut decoder = DeflateDecoder::new(Cursor::new(compressed));
                let mut out = Vec::with_capacity(uncompressed_size);
                decoder
                    .read_to_end(&mut out)
                    .map_err(|error| format!("ZIP 解压失败 {name}: {error}"))?;
                out
            }
            other => return Err(format!("不支持的 ZIP 压缩方法 {other}：{name}")),
        };
        if data.len() != uncompressed_size {
            return Err(format!("ZIP 解压长度不符：{name}"));
        }
        let target = staging.join(&name);
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent).map_err(|error| error.to_string())?;
        }
        fs::write(&target, data).map_err(|error| format!("写入解包文件失败 {name}: {error}"))?;
    }
    Ok(())
}

pub fn stage_git_clone(
    url: &str,
    branch: Option<&str>,
    staging: &Path,
) -> Result<(String, String), String> {
    create_fresh_dir(staging)?;
    let mut command = Command::new("git");
    command.arg("clone").arg("--depth").arg("1");
    if let Some(branch) = branch.filter(|value| !value.trim().is_empty()) {
        command.arg("--branch").arg(branch);
    }
    command
        .arg("--")
        .arg(url)
        .arg(staging)
        .env("GIT_TERMINAL_PROMPT", "0");
    let output = command
        .output()
        .map_err(|error| format!("无法启动 git：{error}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("git clone 失败：{}", stderr.trim()));
    }
    let commit = Command::new("git")
        .arg("-C")
        .arg(staging)
        .arg("rev-parse")
        .arg("HEAD")
        .output()
        .map_err(|error| format!("无法读取 git commit：{error}"))?;
    if !commit.status.success() {
        return Err("无法读取 git commit".to_owned());
    }
    let commit_hash = String::from_utf8_lossy(&commit.stdout).trim().to_owned();
    let branch_ref = branch.unwrap_or("HEAD").to_owned();
    // 移除 .git 目录避免作为包内容参与校验与存储。
    let git_dir = staging.join(".git");
    if git_dir.exists() {
        let _ = fs::remove_dir_all(&git_dir);
    }
    Ok((branch_ref, commit_hash))
}

/// 解析 Git 仓库内的可选子目录（拒绝绝对路径、`..` 与符号链接逃逸）。
pub fn resolve_git_subdir(root: &Path, raw: &str) -> Result<PathBuf, String> {
    let normalized = safe_relative_path(raw.trim())?;
    let candidate = root.join(&normalized);
    let meta = fs::symlink_metadata(&candidate)
        .map_err(|_| format!("Git 仓库内不存在目录：{normalized}"))?;
    if !meta.is_dir() {
        return Err(format!("Git 仓库路径不是目录：{normalized}"));
    }
    let root_canon =
        fs::canonicalize(root).map_err(|error| format!("解析仓库目录失败：{error}"))?;
    let candidate_canon =
        fs::canonicalize(&candidate).map_err(|error| format!("解析子目录失败：{error}"))?;
    if !candidate_canon.starts_with(&root_canon) {
        return Err(format!("Git 仓库子目录越界：{normalized}"));
    }
    Ok(candidate)
}

const SKILL_DISCOVERY_MAX_DEPTH: usize = 6;

/// 递归发现包内所有 Skill 根目录（含 `.claude/skills` 等嵌套布局，跳过依赖/构建目录）。
pub fn discover_skill_dirs(root: &Path) -> Vec<PathBuf> {
    const IGNORED_DIRS: &[&str] = &[
        ".git",
        "node_modules",
        "target",
        "dist",
        "build",
        "__pycache__",
        ".venv",
        "venv",
    ];
    let mut found = Vec::new();
    let mut stack = vec![(root.to_path_buf(), 0usize)];
    while let Some((dir, depth)) = stack.pop() {
        if dir.join("SKILL.md").is_file() {
            found.push(dir);
            continue;
        }
        if depth >= SKILL_DISCOVERY_MAX_DEPTH {
            continue;
        }
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        let mut children = Vec::new();
        for entry in entries.flatten() {
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            if !kind.is_dir() || kind.is_symlink() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
            if IGNORED_DIRS.contains(&name.as_str()) {
                continue;
            }
            children.push(entry.path());
        }
        children.sort();
        for child in children.into_iter().rev() {
            stack.push((child, depth + 1));
        }
    }
    found.sort();
    found
}

/// 候选 MCP 的稳定摘要（用于子资产变更检测，不写入数据库）。
pub fn draft_mcp_hash(draft: &DraftMcp) -> Result<String, String> {
    let mut refs = Map::new();
    for slot in draft.secret_values.keys() {
        refs.insert(
            slot.clone(),
            Value::String(format!("keychain://aether/extensions/pending/{slot}")),
        );
    }
    canonical_mcp_hash(
        &draft.transport,
        &draft.config_json,
        &Value::Object(refs).to_string(),
    )
}

/// 规范 MCP 定义 hash（含非敏感值与环境值排序；敏感值只含引用 URI）。
pub fn canonical_mcp_hash(
    transport: &str,
    config_json: &str,
    secret_refs_json: &str,
) -> Result<String, String> {
    let config: Value =
        serde_json::from_str(config_json).map_err(|error| format!("config_json 非法：{error}"))?;
    let refs: Value = serde_json::from_str(secret_refs_json)
        .map_err(|error| format!("secret_refs_json 非法：{error}"))?;
    let mut secret_map: BTreeMap<String, String> = BTreeMap::new();
    if let Some(object) = refs.as_object() {
        for (key, value) in object {
            let Some(uri) = value.as_str() else {
                return Err("secret_refs_json 值必须为字符串".to_owned());
            };
            secret_map.insert(key.clone(), uri.to_owned());
        }
    }
    let object = config
        .as_object()
        .ok_or_else(|| "config_json 必须为对象".to_owned())?;
    let mut canonical = Map::new();
    canonical.insert("transport".to_owned(), Value::String(transport.to_owned()));
    match transport {
        "stdio" => {
            if let Some(command) = object.get("command") {
                canonical.insert("command".to_owned(), command.clone());
            }
            if let Some(args) = object.get("args") {
                canonical.insert("args".to_owned(), args.clone());
            }
            let env_keys: Vec<String> = object
                .get("env")
                .and_then(Value::as_object)
                .map(|map| map.keys().cloned().collect())
                .unwrap_or_default();
            let mut env = Vec::new();
            let mut all_keys = BTreeSet::new();
            for key in env_keys {
                all_keys.insert(key);
            }
            for key in secret_map.keys() {
                if let Some(name) = key.strip_prefix("env.") {
                    all_keys.insert(name.to_owned());
                }
            }
            for key in all_keys {
                let value = match object
                    .get("env")
                    .and_then(Value::as_object)
                    .and_then(|map| map.get(&key))
                {
                    Some(value) => value.clone(),
                    None => {
                        let uri = secret_map
                            .get(&format!("env.{key}"))
                            .cloned()
                            .unwrap_or_default();
                        json!({ "ref": uri })
                    }
                };
                env.push(json!([key, value]));
            }
            canonical.insert("env".to_owned(), Value::Array(env));
        }
        "streamable_http" => {
            if let Some(url) = object.get("url") {
                canonical.insert("url".to_owned(), url.clone());
            }
            let mut header_keys = BTreeSet::new();
            if let Some(headers) = object.get("headers").and_then(Value::as_object) {
                for key in headers.keys() {
                    header_keys.insert(key.to_ascii_lowercase());
                }
            }
            for key in secret_map.keys() {
                if let Some(name) = key.strip_prefix("headers.") {
                    header_keys.insert(name.to_ascii_lowercase());
                }
            }
            let mut headers = Vec::new();
            for key in header_keys {
                let value = match object
                    .get("headers")
                    .and_then(Value::as_object)
                    .and_then(|map| map.get(&key))
                {
                    Some(value) => value.clone(),
                    None => {
                        let uri = secret_map
                            .get(&format!("headers.{key}"))
                            .cloned()
                            .unwrap_or_default();
                        json!({ "ref": uri })
                    }
                };
                headers.push(json!([key, value]));
            }
            canonical.insert("headers".to_owned(), Value::Array(headers));
        }
        other => return Err(format!("未知传输类型：{other}")),
    }
    // URL 相关敏感槽位与其它 secret 引用一并纳入（排序保证稳定）。
    let mut url_refs = BTreeMap::new();
    for (key, value) in &secret_map {
        if key.starts_with("url.") || key.starts_with("headers.") || key.starts_with("env.") {
            url_refs.insert(key.clone(), value.clone());
        }
    }
    canonical.insert(
        "secret_slots".to_owned(),
        serde_json::to_value(url_refs).map_err(|error| error.to_string())?,
    );
    let text = serde_json::to_string(&Value::Object(canonical)).map_err(|error| error.to_string())?;
    Ok(sha256_hex(text.as_bytes()))
}

#[cfg(test)]
mod git_subdir_and_discovery_tests {
    #![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

    use super::*;

    #[test]
    fn resolve_git_subdir_accepts_nested_and_rejects_files_missing_and_escapes() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("repo");
        let nested = root.join("skills").join("demo");
        fs::create_dir_all(&nested).unwrap();
        fs::write(root.join("README.md"), "readme").unwrap();

        assert_eq!(
            resolve_git_subdir(&root, "skills/demo").unwrap(),
            nested
        );
        assert!(resolve_git_subdir(&root, "missing").is_err());
        assert!(resolve_git_subdir(&root, "README.md").is_err());
        assert!(resolve_git_subdir(&root, "../escape").is_err());
        assert!(resolve_git_subdir(&root, "/absolute").is_err());
        assert!(resolve_git_subdir(&root, "C:/absolute").is_err());
        assert!(resolve_git_subdir(&root, "bad:name").is_err());
        assert!(resolve_git_subdir(&root, "CON").is_err());
        assert!(resolve_git_subdir(&root, "   ").is_err());
        assert!(resolve_git_subdir(&root, "").is_err());
    }

    #[test]
    fn discover_skill_dirs_finds_nested_and_skips_ignored_and_too_deep_dirs() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("repo");
        let nested = root.join("packages").join("demo");
        fs::create_dir_all(&nested).unwrap();
        fs::write(nested.join("SKILL.md"), "nested").unwrap();
        let claude = root.join(".claude").join("skills").join("extra");
        fs::create_dir_all(&claude).unwrap();
        fs::write(claude.join("SKILL.md"), "claude").unwrap();
        let ignored = root.join("node_modules").join("ignored");
        fs::create_dir_all(&ignored).unwrap();
        fs::write(ignored.join("SKILL.md"), "ignored").unwrap();
        fs::write(root.join("README.md"), "file").unwrap();

        let mut deep = root.join("deep");
        for level in 0..7 {
            deep = deep.join(format!("d{level}"));
        }
        fs::create_dir_all(&deep).unwrap();
        fs::write(deep.join("SKILL.md"), "too deep").unwrap();

        let found = discover_skill_dirs(&root);
        assert!(found.contains(&nested));
        assert!(found.contains(&claude));
        assert!(!found.contains(&ignored));
        assert!(!found.contains(&deep));

        let standalone = dir.path().join("single");
        fs::create_dir_all(&standalone).unwrap();
        fs::write(standalone.join("SKILL.md"), "root").unwrap();
        assert_eq!(discover_skill_dirs(&standalone), vec![standalone]);
    }
}
