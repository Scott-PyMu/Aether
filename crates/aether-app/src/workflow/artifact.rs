//! 工作流边载荷产物：路径隔离与 JSON Schema 子集校验（ADR-047 T3-4）。
//!
//! 约定：
//! - 产物路径必须是工作区相对路径；绝对路径、`..`、NUL 一律拒绝。
//! - 实例隔离产物必须写成 `.aether/artifacts/{workflow_run_id}/...`，运行期用真实
//!   run id 替换占位符；`.aether/` 下其它路径不允许（避免误以为已隔离）。
//! - Schema 使用固定子集：`type` / `required` / `properties` / `items` / `enum` /
//!   `const` / `additionalProperties` / `minimum` / `maximum` / `minLength` /
//!   `maxLength` / `minItems` / `maxItems`。未知关键字直接拒绝，避免“看起来校验了
//!   但实际被忽略”。

use std::path::{Component, Path, PathBuf};

use serde_json::Value;

/// 实例隔离产物目录（相对工作区根）。
pub const ARTIFACT_DIR: &str = ".aether/artifacts";
/// 运行期替换的实例占位符。
pub const RUN_ID_PLACEHOLDER: &str = "{workflow_run_id}";
/// 需要 Schema 校验的产物大小上限。
pub const MAX_ARTIFACT_BYTES: u64 = 1024 * 1024;
/// 产物路径字符上限。
pub const MAX_ARTIFACT_PATH_CHARS: usize = 1024;

const SUPPORTED_TYPES: [&str; 7] = [
    "null", "boolean", "object", "array", "number", "integer", "string",
];

/// 定义期校验产物路径（不访问文件系统）。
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

/// 把定义中的产物路径解析为工作区内的真实文件，并复核目录边界。
pub fn resolve_artifact_path(root: &Path, run_id: &str, raw: &str) -> Result<PathBuf, String> {
    let normalized = validate_artifact_path(raw)?;
    let root = root
        .canonicalize()
        .map_err(|error| format!("工作区根不可访问：{error}"))?;
    let replaced = normalized.replace(RUN_ID_PLACEHOLDER, run_id);
    let candidate = root.join(&replaced);
    let canonical = candidate
        .canonicalize()
        .map_err(|error| format!("产物不存在或不可访问：{error}"))?;
    let allowed = if normalized.starts_with(".aether/artifacts/") {
        let dir = root.join(ARTIFACT_DIR).join(run_id);
        dir.canonicalize()
            .map_err(|error| format!("产物目录不存在或不可访问：{error}"))?
    } else {
        root
    };
    if !canonical.starts_with(&allowed) {
        return Err("产物路径越出允许目录".to_owned());
    }
    let metadata =
        std::fs::metadata(&canonical).map_err(|error| format!("产物不可访问：{error}"))?;
    if !metadata.is_file() {
        return Err("产物必须是文件".to_owned());
    }
    Ok(canonical)
}

/// 定义期校验 Schema 子集；未知关键字/非法结构直接拒绝。
pub fn validate_schema_definition(schema: &Value) -> Result<(), String> {
    validate_schema_node(schema, "schema")
}

fn validate_schema_node(schema: &Value, path: &str) -> Result<(), String> {
    let object = schema
        .as_object()
        .ok_or_else(|| format!("{path} 必须是 JSON 对象"))?;
    for (key, value) in object {
        let child = format!("{path}.{key}");
        match key.as_str() {
            "$schema" | "title" | "description" => {}
            "type" => validate_type_spec(value, &child)?,
            "required" => {
                let items = value
                    .as_array()
                    .ok_or_else(|| format!("{child} 必须是数组"))?;
                let mut seen = std::collections::BTreeSet::new();
                for item in items {
                    let name = item
                        .as_str()
                        .ok_or_else(|| format!("{child} 的每项必须是字符串"))?;
                    if name.is_empty() {
                        return Err(format!("{child} 不能包含空字段名"));
                    }
                    if !seen.insert(name) {
                        return Err(format!("{child} 不能包含重复字段：{name}"));
                    }
                }
            }
            "properties" => {
                let properties = value
                    .as_object()
                    .ok_or_else(|| format!("{child} 必须是对象"))?;
                for (name, subschema) in properties {
                    if name.is_empty() {
                        return Err(format!("{child} 不能包含空字段名"));
                    }
                    validate_schema_node(subschema, &format!("{child}.{name}"))?;
                }
            }
            "items" => validate_schema_node(value, &child)?,
            "enum" => {
                let items = value
                    .as_array()
                    .ok_or_else(|| format!("{child} 必须是数组"))?;
                if items.is_empty() {
                    return Err(format!("{child} 不能为空"));
                }
            }
            "const" => {}
            "additionalProperties" => {
                if !value.is_boolean() {
                    return Err(format!("{child} 必须是布尔值"));
                }
            }
            "minimum" | "maximum" => {
                if !value.is_number() {
                    return Err(format!("{child} 必须是数字"));
                }
            }
            "minLength" | "maxLength" | "minItems" | "maxItems" => {
                if value.as_u64().is_none() {
                    return Err(format!("{child} 必须是非负整数"));
                }
            }
            other => {
                return Err(format!(
                    "{child} 使用了不支持的 JSON Schema 关键字：{other}"
                ));
            }
        }
    }
    Ok(())
}

fn validate_type_spec(value: &Value, path: &str) -> Result<(), String> {
    let values: Vec<&Value> = match value {
        Value::String(_) => vec![value],
        Value::Array(items) if !items.is_empty() => items.iter().collect(),
        Value::Array(_) => return Err(format!("{path} 不能为空数组")),
        _ => return Err(format!("{path} 必须是字符串或字符串数组")),
    };
    let mut seen = std::collections::BTreeSet::new();
    for item in values {
        let name = item
            .as_str()
            .ok_or_else(|| format!("{path} 的每项必须是字符串"))?;
        if !SUPPORTED_TYPES.contains(&name) {
            return Err(format!("{path} 含不支持的类型：{name}"));
        }
        if !seen.insert(name) {
            return Err(format!("{path} 含重复类型：{name}"));
        }
    }
    Ok(())
}

/// 运行期按定义期校验过的 Schema 子集校验 JSON 产物。
pub fn validate_value(value: &Value, schema: &Value) -> Result<(), String> {
    validate_value_node(value, schema, "$")
}

fn validate_value_node(value: &Value, schema: &Value, path: &str) -> Result<(), String> {
    let Some(object) = schema.as_object() else {
        return Err(format!("{path}: schema 不是对象"));
    };
    if let Some(constant) = object.get("const") {
        if value != constant {
            return Err(format!("{path}: 必须等于 const 指定的值"));
        }
    }
    if let Some(items) = object.get("enum").and_then(Value::as_array) {
        if !items.iter().any(|candidate| candidate == value) {
            return Err(format!("{path}: 不在 enum 允许值内"));
        }
    }
    if let Some(type_spec) = object.get("type") {
        if !matches_type(value, type_spec) {
            return Err(format!("{path}: 类型不符合 schema"));
        }
    }
    if let Some(number) = value.as_f64() {
        if let Some(minimum) = object.get("minimum").and_then(Value::as_f64) {
            if number < minimum {
                return Err(format!("{path}: 小于 minimum（{minimum}）"));
            }
        }
        if let Some(maximum) = object.get("maximum").and_then(Value::as_f64) {
            if number > maximum {
                return Err(format!("{path}: 大于 maximum（{maximum}）"));
            }
        }
    }
    if let Some(text) = value.as_str() {
        let length = text.chars().count() as u64;
        if let Some(min) = object.get("minLength").and_then(Value::as_u64) {
            if length < min {
                return Err(format!("{path}: 字符串长度小于 minLength（{min}）"));
            }
        }
        if let Some(max) = object.get("maxLength").and_then(Value::as_u64) {
            if length > max {
                return Err(format!("{path}: 字符串长度大于 maxLength（{max}）"));
            }
        }
    }
    if let Some(items) = value.as_array() {
        if let Some(min) = object.get("minItems").and_then(Value::as_u64) {
            if (items.len() as u64) < min {
                return Err(format!("{path}: 数组元素少于 minItems（{min}）"));
            }
        }
        if let Some(max) = object.get("maxItems").and_then(Value::as_u64) {
            if (items.len() as u64) > max {
                return Err(format!("{path}: 数组元素多于 maxItems（{max}）"));
            }
        }
        if let Some(item_schema) = object.get("items") {
            for (index, item) in items.iter().enumerate() {
                validate_value_node(item, item_schema, &format!("{path}[{index}]"))?;
            }
        }
    }
    if let Some(required) = object.get("required").and_then(Value::as_array) {
        if let Some(map) = value.as_object() {
            for name in required.iter().filter_map(Value::as_str) {
                if !map.contains_key(name) {
                    return Err(format!("{path}: 缺少必填字段 `{name}`"));
                }
            }
        }
    }
    if let Some(properties) = object.get("properties").and_then(Value::as_object) {
        if let Some(map) = value.as_object() {
            for (name, subschema) in properties {
                if let Some(child) = map.get(name) {
                    validate_value_node(child, subschema, &format!("{path}.{name}"))?;
                }
            }
        }
    }
    if object.get("additionalProperties").and_then(Value::as_bool) == Some(false) {
        if let Some(map) = value.as_object() {
            let allowed = object
                .get("properties")
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            for key in map.keys() {
                if !allowed.contains_key(key) {
                    return Err(format!("{path}: 不允许额外字段 `{key}`"));
                }
            }
        }
    }
    Ok(())
}

fn matches_type(value: &Value, type_spec: &Value) -> bool {
    let matches = |name: &str| match name {
        "null" => value.is_null(),
        "boolean" => value.is_boolean(),
        "object" => value.is_object(),
        "array" => value.is_array(),
        "number" => value.is_number(),
        "integer" => value
            .as_f64()
            .is_some_and(|number| number.is_finite() && number.fract() == 0.0),
        "string" => value.is_string(),
        _ => false,
    };
    match type_spec {
        Value::String(name) => matches(name),
        Value::Array(items) => items.iter().filter_map(Value::as_str).any(matches),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

    use super::*;
    use serde_json::json;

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
    fn schema_definition_supports_documented_subset_and_rejects_unknown() {
        let schema = json!({
            "type": "object",
            "required": ["status"],
            "additionalProperties": false,
            "properties": {
                "status": {"type": "string", "enum": ["success", "failed"]},
                "count": {"type": "integer", "minimum": 0, "maximum": 10}
            }
        });
        validate_schema_definition(&schema).unwrap();
        assert!(validate_schema_definition(&json!({"type": "object", "$ref": "#/x"})).is_err());
        assert!(validate_schema_definition(&json!({"type": "object", "required": [1]})).is_err());
    }

    #[test]
    fn runtime_value_validation_reports_paths() {
        let schema = json!({
            "type": "object",
            "required": ["status"],
            "additionalProperties": false,
            "properties": {
                "status": {"type": "string", "enum": ["success", "failed"]},
                "items": {
                    "type": "array",
                    "minItems": 1,
                    "items": {"type": "integer", "minimum": 1}
                }
            }
        });
        validate_value(&json!({"status": "success", "items": [1, 2]}), &schema).unwrap();
        let error = validate_value(&json!({"status": "maybe"}), &schema).unwrap_err();
        assert!(error.contains("$.status"), "{error}");
        let error =
            validate_value(&json!({"status": "success", "items": [0]}), &schema).unwrap_err();
        assert!(error.contains("$.items[0]"), "{error}");
        let error = validate_value(&json!({"status": "success", "extra": 1}), &schema).unwrap_err();
        assert!(error.contains("extra"), "{error}");
    }

    #[test]
    fn resolve_keeps_artifacts_inside_run_directory() {
        let root = tempfile::tempdir().unwrap();
        let run_id = "01J00000000000000000000R01";
        let dir = root.path().join(ARTIFACT_DIR).join(run_id);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("report.json"), br#"{"status":"success"}"#).unwrap();
        let resolved = resolve_artifact_path(
            root.path(),
            run_id,
            ".aether/artifacts/{workflow_run_id}/report.json",
        )
        .unwrap();
        assert!(resolved.starts_with(dir.canonicalize().unwrap()));

        std::fs::write(root.path().join("outside.json"), br#"{}"#).unwrap();
        assert!(resolve_artifact_path(root.path(), run_id, "../outside.json").is_err());
    }

    #[test]
    fn concurrent_run_ids_never_share_artifact_paths() {
        let root = tempfile::tempdir().unwrap();
        for (run_id, content) in [
            ("01J00000000000000000000R01", br#"{"run":1}"#.as_slice()),
            ("01J00000000000000000000R02", br#"{"run":2}"#.as_slice()),
        ] {
            let dir = root.path().join(ARTIFACT_DIR).join(run_id);
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join("report.json"), content).unwrap();
            let resolved = resolve_artifact_path(
                root.path(),
                run_id,
                ".aether/artifacts/{workflow_run_id}/report.json",
            )
            .unwrap();
            assert!(resolved.starts_with(dir.canonicalize().unwrap()));
        }
        let first = resolve_artifact_path(
            root.path(),
            "01J00000000000000000000R01",
            ".aether/artifacts/{workflow_run_id}/report.json",
        )
        .unwrap();
        let second = resolve_artifact_path(
            root.path(),
            "01J00000000000000000000R02",
            ".aether/artifacts/{workflow_run_id}/report.json",
        )
        .unwrap();
        assert_ne!(first, second);
    }
}
