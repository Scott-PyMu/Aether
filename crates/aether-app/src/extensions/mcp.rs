//! ADR-047 MCP 连通性测试与工具发现（stdio / streamable_http）。

use std::collections::{BTreeMap, BTreeSet};
use std::io::{BufRead, BufReader, Write};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use aether_core::{
    EXTENSION_MCP_HANDSHAKE_TIMEOUT_MS, EXTENSION_MCP_QUERY_TIMEOUT_MS,
    EXTENSION_MCP_TOTAL_TIMEOUT_MS,
};

const MCP_PROTOCOL_VERSION: &str = "2025-06-18";
const MAX_TOOL_PAGES: usize = 50;

#[derive(Debug, Clone)]
pub struct DiscoveredTool {
    pub name: String,
    pub description: Option<String>,
    pub annotations_json: Option<String>,
}

#[derive(Debug, Clone)]
pub struct McpProbeResult {
    pub latency_ms: u64,
    pub tools: Vec<DiscoveredTool>,
}

fn remaining(deadline: Instant) -> Result<Duration, String> {
    let now = Instant::now();
    if now >= deadline {
        return Err("MCP 测试超时".to_owned());
    }
    Ok(deadline - now)
}

fn stdio_probe(config: &Value) -> Result<McpProbeResult, String> {
    let command = config
        .get("command")
        .and_then(Value::as_str)
        .ok_or_else(|| "缺少 command".to_owned())?;
    let args: Vec<String> = config
        .get("args")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item.as_str().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default();
    let env: BTreeMap<String, String> = config
        .get("env")
        .and_then(Value::as_object)
        .map(|map| {
            map.iter()
                .filter_map(|(key, value)| value.as_str().map(|text| (key.clone(), text.to_owned())))
                .collect()
        })
        .unwrap_or_default();

    let mut command_builder = Command::new(command);
    command_builder
        .args(&args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let inherited: Vec<(String, String)> = std::env::vars().collect();
    aether_security::apply_base_env_allowlist(&mut command_builder, inherited);
    for (key, value) in env {
        command_builder.env(key, value);
    }
    let started = Instant::now();
    let deadline = started + Duration::from_millis(EXTENSION_MCP_TOTAL_TIMEOUT_MS);
    let mut child = command_builder
        .spawn()
        .map_err(|error| format!("启动 MCP 子进程失败：{error}"))?;
    let stdin = child
        .stdin
        .as_mut()
        .ok_or_else(|| "无法打开 MCP stdin".to_owned())?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "无法打开 MCP stdout".to_owned())?;
    if let Some(stderr) = child.stderr.take() {
        std::thread::spawn(move || {
            let mut reader = BufReader::new(stderr);
            let mut line = String::new();
            while reader.read_line(&mut line).is_ok() {
                if line.is_empty() {
                    break;
                }
                line.clear();
            }
        });
    }
    let (tx, rx) = mpsc::channel::<Result<Value, String>>();
    std::thread::spawn(move || {
        let reader = BufReader::new(stdout);
        for line in reader.lines() {
            let line = match line {
                Ok(line) => line,
                Err(error) => {
                    let _ = tx.send(Err(format!("读取 MCP 输出失败：{error}")));
                    return;
                }
            };
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            match serde_json::from_str::<Value>(trimmed) {
                Ok(value) => {
                    if tx.send(Ok(value)).is_err() {
                        return;
                    }
                }
                Err(error) => {
                    let _ = tx.send(Err(format!("MCP 输出不是合法 JSON：{error}")));
                    return;
                }
            }
        }
        let _ = tx.send(Err("MCP 进程已关闭输出".to_owned()));
    });

    let mut send = |value: &Value| -> Result<(), String> {
        let line = format!("{}\n", value);
        stdin
            .write_all(line.as_bytes())
            .and_then(|_| stdin.flush())
            .map_err(|error| format!("写入 MCP stdin 失败：{error}"))
    };
    let read_response = |rx: &mpsc::Receiver<Result<Value, String>>,
                         expected_id: i64,
                         per_timeout: Duration|
     -> Result<Value, String> {
        loop {
            let wait = remaining(deadline)?.min(per_timeout);
            let value = rx
                .recv_timeout(wait)
                .map_err(|_| "MCP 响应超时".to_owned())??;
            if value.get("id").and_then(Value::as_i64) == Some(expected_id) {
                if let Some(error) = value.get("error") {
                    return Err(format!("MCP 返回错误：{error}"));
                }
                return Ok(value.get("result").cloned().unwrap_or(Value::Null));
            }
        }
    };

    let handshake_timeout = Duration::from_millis(EXTENSION_MCP_HANDSHAKE_TIMEOUT_MS);
    let query_timeout = Duration::from_millis(EXTENSION_MCP_QUERY_TIMEOUT_MS);
    let result = (|| -> Result<McpProbeResult, String> {
        send(&json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": MCP_PROTOCOL_VERSION,
                "capabilities": {},
                "clientInfo": { "name": "aether-extension-hub", "version": env!("CARGO_PKG_VERSION") }
            }
        }))?;
        read_response(&rx, 1, handshake_timeout)?;
        send(&json!({
            "jsonrpc": "2.0",
            "method": "notifications/initialized",
            "params": {}
        }))?;

        let mut tools = Vec::new();
        let mut seen_names = BTreeSet::new();
        let mut cursors = BTreeSet::new();
        let mut cursor: Option<String> = None;
        for page in 0..MAX_TOOL_PAGES {
            let next_id = 2i64 + i64::try_from(page).unwrap_or(i64::MAX - 2);
            let params = match &cursor {
                Some(cursor) => json!({ "cursor": cursor }),
                None => json!({}),
            };
            send(&json!({
                "jsonrpc": "2.0",
                "id": next_id,
                "method": "tools/list",
                "params": params,
            }))?;
            let response = read_response(&rx, next_id, query_timeout)?;
            let items = response
                .get("tools")
                .and_then(Value::as_array)
                .ok_or_else(|| "tools/list 缺少 tools 数组".to_owned())?;
            for item in items {
                let name = item
                    .get("name")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "tool 缺少 name".to_owned())?;
                if !seen_names.insert(name.to_owned()) {
                    return Err(format!("MCP 工具重复：{name}"));
                }
                tools.push(DiscoveredTool {
                    name: name.to_owned(),
                    description: item
                        .get("description")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                    annotations_json: item
                        .get("annotations")
                        .map(ToString::to_string),
                });
            }
            let next_cursor = response
                .get("nextCursor")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .map(str::to_owned);
            match next_cursor {
                None => break,
                Some(next) => {
                    if !cursors.insert(next.clone()) {
                        return Err("MCP 工具分页游标循环".to_owned());
                    }
                    cursor = Some(next);
                }
            }
        }
        if cursor.is_some() {
            return Err("MCP 工具分页超过上限".to_owned());
        }
        tools.sort_by(|left, right| left.name.cmp(&right.name));
        Ok(McpProbeResult {
            latency_ms: u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
            tools,
        })
    })();

    let _ = child.kill();
    let _ = child.wait();
    result
}

fn parse_http_response_body(body: &str) -> Result<Value, String> {
    if let Ok(value) = serde_json::from_str::<Value>(body) {
        return Ok(value);
    }
    for line in body.lines() {
        let trimmed = line.trim();
        let payload = trimmed.strip_prefix("data:").map(str::trim).unwrap_or(trimmed);
        if payload.is_empty() {
            continue;
        }
        if let Ok(value) = serde_json::from_str::<Value>(payload) {
            if value.get("jsonrpc").is_some() {
                return Ok(value);
            }
        }
    }
    Err("MCP HTTP 响应不是合法 JSON-RPC".to_owned())
}

fn http_probe(config: &Value) -> Result<McpProbeResult, String> {
    let url = config
        .get("url")
        .and_then(Value::as_str)
        .ok_or_else(|| "缺少 url".to_owned())?;
    let headers: BTreeMap<String, String> = config
        .get("headers")
        .and_then(Value::as_object)
        .map(|map| {
            map.iter()
                .filter_map(|(key, value)| value.as_str().map(|text| (key.clone(), text.to_owned())))
                .collect()
        })
        .unwrap_or_default();
    let tls = ureq::tls::TlsConfig::builder()
        .root_certs(ureq::tls::RootCerts::PlatformVerifier)
        .unversioned_rustls_crypto_provider(std::sync::Arc::new(
            rustls::crypto::ring::default_provider(),
        ))
        .build();
    let config = ureq::Agent::config_builder()
        .timeout_connect(Some(Duration::from_millis(EXTENSION_MCP_HANDSHAKE_TIMEOUT_MS)))
        .timeout_global(Some(Duration::from_millis(EXTENSION_MCP_TOTAL_TIMEOUT_MS)))
        .http_status_as_error(false)
        .tls_config(tls)
        .build();
    let agent = ureq::Agent::new_with_config(config);
    let started = Instant::now();
    let deadline = started + Duration::from_millis(EXTENSION_MCP_TOTAL_TIMEOUT_MS);
    let mut session_id: Option<String> = None;
    let mut next_id = 1i64;

    let mut call = |payload: Value, expect_response: bool| -> Result<Value, String> {
        let remaining_time = remaining(deadline)?;
        let _ = remaining_time;
        let mut request = agent.post(url).header("content-type", "application/json");
        request = request.header("accept", "application/json, text/event-stream");
        for (name, value) in &headers {
            request = request.header(name.as_str(), value.as_str());
        }
        if let Some(session) = &session_id {
            request = request.header("mcp-session-id", session.as_str());
        }
        let response = request
            .send(payload.to_string())
            .map_err(|error| format!("MCP HTTP 请求失败：{error}"))?;
        if let Some(value) = response
            .headers()
            .get("mcp-session-id")
            .and_then(|value| value.to_str().ok())
        {
            session_id = Some(value.to_owned());
        }
        let status = response.status().as_u16();
        let body = response
            .into_body()
            .read_to_string()
            .map_err(|error| format!("读取 MCP HTTP 响应失败：{error}"))?;
        if !(200..300).contains(&status) {
            return Err(format!("MCP HTTP 状态异常：{status}"));
        }
        if !expect_response {
            return Ok(Value::Null);
        }
        if body.trim().is_empty() {
            return Err("MCP HTTP 响应为空".to_owned());
        }
        parse_http_response_body(&body)
    };

    let init_id = next_id;
    next_id += 1;
    let init = call(
        json!({
            "jsonrpc": "2.0",
            "id": init_id,
            "method": "initialize",
            "params": {
                "protocolVersion": MCP_PROTOCOL_VERSION,
                "capabilities": {},
                "clientInfo": { "name": "aether-extension-hub", "version": env!("CARGO_PKG_VERSION") }
            }
        }),
        true,
    )?;
    if let Some(error) = init.get("error") {
        return Err(format!("MCP 初始化失败：{error}"));
    }
    call(
        json!({
            "jsonrpc": "2.0",
            "method": "notifications/initialized",
            "params": {}
        }),
        false,
    )?;

    let mut tools = Vec::new();
    let mut seen_names = BTreeSet::new();
    let mut cursors = BTreeSet::new();
    let mut cursor: Option<String> = None;
    for _ in 0..MAX_TOOL_PAGES {
        let id = next_id;
        next_id += 1;
        let params = match &cursor {
            Some(cursor) => json!({ "cursor": cursor }),
            None => json!({}),
        };
        let response = call(
            json!({
                "jsonrpc": "2.0",
                "id": id,
                "method": "tools/list",
                "params": params,
            }),
            true,
        )?;
        let result = if response.get("id").and_then(Value::as_i64) == Some(id) {
            response.get("result").cloned().unwrap_or(Value::Null)
        } else if response.get("error").is_some() {
            return Err(format!("MCP 工具查询失败：{}", response["error"]));
        } else {
            // 部分服务端在 POST 响应之后以 SSE 送出结果；只接受直接包含 result 的响应。
            return Err("MCP 工具查询响应缺少对应 id".to_owned());
        };
        if let Some(error) = response.get("error") {
            return Err(format!("MCP 工具查询失败：{error}"));
        }
        let items = result
            .get("tools")
            .and_then(Value::as_array)
            .ok_or_else(|| "tools/list 缺少 tools 数组".to_owned())?;
        for item in items {
            let name = item
                .get("name")
                .and_then(Value::as_str)
                .ok_or_else(|| "tool 缺少 name".to_owned())?;
            if !seen_names.insert(name.to_owned()) {
                return Err(format!("MCP 工具重复：{name}"));
            }
            tools.push(DiscoveredTool {
                name: name.to_owned(),
                description: item
                    .get("description")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                annotations_json: item.get("annotations").map(ToString::to_string),
            });
        }
        let next_cursor = result
            .get("nextCursor")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .map(str::to_owned);
        match next_cursor {
            None => break,
            Some(next) => {
                if !cursors.insert(next.clone()) {
                    return Err("MCP 工具分页游标循环".to_owned());
                }
                cursor = Some(next);
            }
        }
    }
    if cursor.is_some() {
        return Err("MCP 工具分页超过上限".to_owned());
    }
    tools.sort_by(|left, right| left.name.cmp(&right.name));
    Ok(McpProbeResult {
        latency_ms: u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
        tools,
    })
}

/// 运行一次 MCP 连通性测试并完整发现工具。`resolved` 含明文凭据，仅在内存使用。
pub fn probe(transport: &str, resolved: &Value) -> Result<McpProbeResult, String> {
    match transport {
        "stdio" => stdio_probe(resolved),
        "streamable_http" => http_probe(resolved),
        other => Err(format!("不支持的 MCP 传输：{other}")),
    }
}
