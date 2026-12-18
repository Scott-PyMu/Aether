//! ADR-047 凭据引用、存储与按会话解析。

use std::collections::BTreeMap;
use std::sync::Arc;

use aether_security::{KeychainRef, SecretError, SecretStore, SecretValue};
use serde_json::{Map, Value};

use super::packages::{sha256_hex, DraftMcp};

pub const EXTENSION_SECRET_SERVICE: &str = "extensions";

pub fn slot_reference(asset_id: &str, slot: &str) -> Result<KeychainRef, String> {
    let suffix = &sha256_hex(slot.as_bytes())[..16];
    let key = format!("{asset_id}-{suffix}");
    KeychainRef::new(EXTENSION_SECRET_SERVICE, key).map_err(|error| error.to_string())
}

pub type MaterializedMcp = (String, String, Vec<(String, String)>);

pub fn materialize_draft_mcp(asset_id: &str, draft: &DraftMcp) -> Result<MaterializedMcp, String> {
    let mut refs = Map::new();
    let mut writes = Vec::new();
    for (slot, value) in &draft.secret_values {
        let reference = slot_reference(asset_id, slot)?;
        let uri = reference.to_uri();
        refs.insert(slot.clone(), Value::String(uri.clone()));
        writes.push((uri, value.clone()));
    }
    let refs_json = Value::Object(refs).to_string();
    Ok((draft.config_json.clone(), refs_json, writes))
}

pub fn write_secrets(
    store: Option<&Arc<dyn SecretStore>>,
    writes: &[(String, String)],
) -> Result<(), String> {
    if writes.is_empty() {
        return Ok(());
    }
    let store = store.ok_or_else(|| "credential_store_unavailable".to_owned())?;
    for (uri, value) in writes {
        let reference = KeychainRef::parse(uri).map_err(|error| error.to_string())?;
        store
            .set(&reference, &SecretValue::new(value.clone()))
            .map_err(|error| error.to_string())?;
    }
    Ok(())
}

pub fn delete_secrets(store: Option<&Arc<dyn SecretStore>>, refs_json: &str) {
    let Some(store) = store else {
        return;
    };
    let Ok(value) = serde_json::from_str::<Value>(refs_json) else {
        return;
    };
    let Some(map) = value.as_object() else {
        return;
    };
    for uri in map.values().filter_map(Value::as_str) {
        if let Ok(reference) = KeychainRef::parse(uri) {
            let _ = store.delete(&reference);
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SecretCheck {
    Ok,
    Missing(String),
    Unavailable(String),
}

pub fn check_refs(store: Option<&Arc<dyn SecretStore>>, refs_json: &str) -> SecretCheck {
    let Ok(value) = serde_json::from_str::<Value>(refs_json) else {
        return SecretCheck::Ok;
    };
    let Some(map) = value.as_object() else {
        return SecretCheck::Ok;
    };
    if map.is_empty() {
        return SecretCheck::Ok;
    }
    let Some(store) = store else {
        return SecretCheck::Unavailable("credential_store_unavailable".to_owned());
    };
    for (slot, value) in map {
        let Some(uri) = value.as_str() else {
            return SecretCheck::Missing(slot.clone());
        };
        let Ok(reference) = KeychainRef::parse(uri) else {
            return SecretCheck::Missing(slot.clone());
        };
        match store.get(&reference) {
            Ok(_) => {}
            Err(SecretError::NotFound { .. }) => return SecretCheck::Missing(slot.clone()),
            Err(error) => return SecretCheck::Unavailable(error.to_string()),
        }
    }
    SecretCheck::Ok
}

pub fn resolve_config(
    store: Option<&Arc<dyn SecretStore>>,
    transport: &str,
    config_json: &str,
    refs_json: &str,
) -> Result<Value, String> {
    let mut config: Value =
        serde_json::from_str(config_json).map_err(|error| format!("config_json 非法：{error}"))?;
    let refs: BTreeMap<String, String> = serde_json::from_str::<Value>(refs_json)
        .ok()
        .and_then(|value| {
            value.as_object().map(|map| {
                map.iter()
                    .filter_map(|(key, value)| value.as_str().map(|text| (key.clone(), text.to_owned())))
                    .collect()
            })
        })
        .unwrap_or_default();
    if refs.is_empty() {
        return Ok(config);
    }
    let store = store.ok_or_else(|| "credential_store_unavailable".to_owned())?;
    let object = config
        .as_object_mut()
        .ok_or_else(|| "config_json 必须为对象".to_owned())?;
    let mut resolved = BTreeMap::new();
    for (slot, uri) in &refs {
        let reference = KeychainRef::parse(uri).map_err(|error| error.to_string())?;
        let value = store
            .get(&reference)
            .map_err(|error| match error {
                SecretError::NotFound { .. } => "secret_missing".to_owned(),
                other => format!("credential_store_unavailable: {other}"),
            })?;
        resolved.insert(slot.clone(), value.expose().to_owned());
    }
    match transport {
        "stdio" => {
            let env = object
                .entry("env".to_owned())
                .or_insert_with(|| Value::Object(Map::new()));
            if let Some(env_map) = env.as_object_mut() {
                for (slot, value) in &resolved {
                    if let Some(name) = slot.strip_prefix("env.") {
                        env_map.insert(name.to_owned(), Value::String(value.clone()));
                    }
                }
            }
        }
        "streamable_http" => {
            if let Some(headers) = object
                .entry("headers".to_owned())
                .or_insert_with(|| Value::Object(Map::new()))
                .as_object_mut()
            {
                for (slot, value) in &resolved {
                    if let Some(name) = slot.strip_prefix("headers.") {
                        headers.insert(name.to_owned(), Value::String(value.clone()));
                    }
                }
            }
            let mut url = object
                .get("url")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            if let Some(userinfo) = resolved.get("url.userinfo") {
                if let Some((scheme, rest)) = url.split_once("://") {
                    url = format!("{scheme}://{userinfo}@{rest}");
                }
            }
            let mut query_pairs: Vec<String> = Vec::new();
            for (slot, value) in &resolved {
                if let Some(name) = slot.strip_prefix("url.query.") {
                    query_pairs.push(format!("{name}={value}"));
                }
            }
            if !query_pairs.is_empty() {
                let sep = if url.contains('?') { '&' } else { '?' };
                url.push(sep);
                url.push_str(&query_pairs.join("&"));
            }
            if !url.is_empty() {
                object.insert("url".to_owned(), Value::String(url));
            }
        }
        _ => {}
    }
    Ok(config)
}
