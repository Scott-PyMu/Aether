//! 新版工作流图（`schema_version = 2`）结构校验。
//!
//! 与旧版 `definition.rs`（v1 DSL）并存：保存草稿允许语义未配置（如待配置触发器、
//! 缺少产出、BOT 未授权），但拒绝无法解析的结构错误：超限、重复标识、悬空端点、
//! 跨容器连线、重复连线、字段/条件形状错误等。完整语义在规划器与前端校验中回喂。

use std::collections::{BTreeMap, BTreeSet, HashSet};

use serde_json::{json, Value};
use sha2::{Digest, Sha256};

pub const GRAPH_SCHEMA_VERSION: i64 = 2;
pub const GRAPH_MAX_NODES: usize = 64;
pub const GRAPH_MAX_NAME_CHARS: usize = 128;
pub const GRAPH_MAX_DESCRIPTION_CHARS: usize = 1024;
/// 定义序列化后上限（256 KiB）。
pub const MAX_DEFINITION_BYTES: usize = 262_144;
/// 一份定义最多返回的结构化错误数。
pub const MAX_ISSUES: usize = 50;

/// 结构化定义错误项。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DefinitionIssue {
    /// JSON Pointer（例如 `/nodes/0/id`）。
    pub path: String,
    /// 人类可读原因。
    pub reason: String,
    /// 稳定短码（`schema_version` / `duplicate_node_id` / ...）。
    pub code: String,
}

/// 结构化定义错误（一次返回全部可发现项）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DefinitionError {
    pub issues: Vec<DefinitionIssue>,
    pub truncated: bool,
}

impl DefinitionError {
    pub fn message(&self) -> String {
        let first = self
            .issues
            .first()
            .map(|issue| format!("{}: {}", issue.path, issue.reason))
            .unwrap_or_else(|| "工作流定义非法".to_owned());
        if self.issues.len() > 1 {
            format!("工作流定义非法（{} 项）：{first}", self.issues.len())
        } else {
            format!("工作流定义非法：{first}")
        }
    }
}

/// 规范 JSON（递归按 key 排序；sha256 输入）。
fn canonical_json(value: &Value) -> String {
    fn write_canonical(value: &Value, output: &mut String) {
        match value {
            Value::Object(object) => {
                output.push('{');
                let sorted: BTreeMap<&String, &Value> = object.iter().collect();
                for (index, (key, value)) in sorted.into_iter().enumerate() {
                    if index > 0 {
                        output.push(',');
                    }
                    output.push_str(&serde_json::to_string(key).unwrap_or_default());
                    output.push(':');
                    write_canonical(value, output);
                }
                output.push('}');
            }
            Value::Array(items) => {
                output.push('[');
                for (index, item) in items.iter().enumerate() {
                    if index > 0 {
                        output.push(',');
                    }
                    write_canonical(item, output);
                }
                output.push(']');
            }
            other => {
                output.push_str(&serde_json::to_string(other).unwrap_or_default());
            }
        }
    }
    let mut output = String::new();
    write_canonical(value, &mut output);
    output
}

/// 定义快照哈希（sha256 canonical JSON，小写十六进制）。
pub fn definition_hash(value: &Value) -> String {
    hex::encode(Sha256::digest(canonical_json(value).as_bytes()))
}

/// 把 `DefinitionError` 映射为 IPC 错误（供控制层使用）。
pub fn definition_error(error: DefinitionError) -> crate::ipc::IpcError {
    let details: Vec<Value> = error
        .issues
        .iter()
        .map(|issue| {
            json!({
                "path": issue.path,
                "reason": issue.reason,
                "code": issue.code,
            })
        })
        .collect();
    crate::ipc::IpcError::invalid_value(error.message())
        .with_business_code(crate::ipc::BusinessCode::WorkflowInvalidDefinition)
        .with_details(json!({ "details": details, "truncated": error.truncated }))
}

const NODE_TYPES: [&str; 7] = [
    "bot",
    "trigger",
    "condition",
    "join",
    "loop",
    "approval",
    "output",
];
const FIELD_TYPES: [&str; 4] = ["text", "number", "boolean", "list"];
const EVENT_KINDS: [&str; 4] = [
    "session_user_message",
    "assistant_turn_end",
    "task_status_changed",
    "workflow_run_completed",
];

/// 新版图摘要（名称/描述供导入与列表使用）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GraphSummary {
    pub name: String,
    pub description: Option<String>,
    pub enabled: bool,
}

/// 判断一个 JSON 定义是否为新版图。
pub fn is_graph_definition(value: &Value) -> bool {
    value
        .as_object()
        .and_then(|object| object.get("schema_version"))
        .and_then(Value::as_i64)
        == Some(GRAPH_SCHEMA_VERSION)
}

struct Validator {
    issues: Vec<DefinitionIssue>,
    seen_node_ids: HashSet<String>,
    node_count: usize,
}

impl Validator {
    fn push(&mut self, path: impl Into<String>, code: &str, reason: impl Into<String>) {
        if self.issues.len() < MAX_ISSUES {
            self.issues.push(DefinitionIssue {
                path: path.into(),
                reason: reason.into(),
                code: code.to_owned(),
            });
        }
    }

    fn push_err(self, code: &str, reason: impl Into<String>) -> DefinitionError {
        let mut issues = self.issues;
        if issues.is_empty() {
            issues.push(DefinitionIssue {
                path: "/".to_owned(),
                reason: reason.into(),
                code: code.to_owned(),
            });
        }
        DefinitionError {
            issues,
            truncated: false,
        }
    }
}

/// 校验新版图结构；失败时返回全部可发现问题的结构化错误。
pub fn parse_and_validate_graph(value: &Value) -> Result<GraphSummary, DefinitionError> {
    let serialized = serde_json::to_vec(value).map_err(|error| DefinitionError {
        issues: vec![DefinitionIssue {
            path: "/".to_owned(),
            code: "serialization".to_owned(),
            reason: format!("定义无法序列化：{error}"),
        }],
        truncated: false,
    })?;
    if serialized.len() > MAX_DEFINITION_BYTES {
        return Err(DefinitionError {
            issues: vec![DefinitionIssue {
                path: "/".to_owned(),
                code: "limit_exceeded".to_owned(),
                reason: format!(
                    "定义大小 {} 字节超过上限 {MAX_DEFINITION_BYTES}",
                    serialized.len()
                ),
            }],
            truncated: false,
        });
    }
    let Some(object) = value.as_object() else {
        return Err(DefinitionError {
            issues: vec![DefinitionIssue {
                path: "/".to_owned(),
                code: "invalid_shape".to_owned(),
                reason: "工作流图必须是对象".to_owned(),
            }],
            truncated: false,
        });
    };
    let mut validator = Validator {
        issues: Vec::new(),
        seen_node_ids: HashSet::new(),
        node_count: 0,
    };
    if object.get("schema_version").and_then(Value::as_i64) != Some(GRAPH_SCHEMA_VERSION) {
        validator.push(
            "/schema_version",
            "schema_version",
            format!("schema_version 必须为 {GRAPH_SCHEMA_VERSION}"),
        );
    }
    let name = object.get("name").and_then(Value::as_str).unwrap_or("");
    if name.trim().is_empty() || name.chars().count() > GRAPH_MAX_NAME_CHARS {
        validator.push(
            "/name",
            "limit_exceeded",
            format!("name 长度必须在 1..={GRAPH_MAX_NAME_CHARS} 字符内"),
        );
    }
    let description = match object.get("description") {
        Some(Value::String(text)) => {
            if text.chars().count() > GRAPH_MAX_DESCRIPTION_CHARS {
                validator.push(
                    "/description",
                    "limit_exceeded",
                    format!("description 长度超过 {GRAPH_MAX_DESCRIPTION_CHARS} 字符"),
                );
            }
            Some(text.clone())
        }
        Some(Value::Null) | None => None,
        Some(_) => {
            validator.push("/description", "invalid_type", "description 必须是字符串");
            None
        }
    };
    if let Some(workspace) = object.get("workspace_id") {
        if !workspace.is_null() && !workspace.is_string() {
            validator.push(
                "/workspace_id",
                "invalid_type",
                "workspace_id 必须是字符串或 null",
            );
        }
    }
    if let Some(concurrency) = object.get("concurrency") {
        if !matches!(concurrency.as_str(), Some("serial" | "parallel")) {
            validator.push(
                "/concurrency",
                "invalid_enum",
                "concurrency 只能是 serial 或 parallel",
            );
        }
    }
    if let Some(enabled) = object.get("enabled") {
        if !enabled.is_boolean() {
            validator.push("/enabled", "invalid_type", "enabled 必须是布尔值");
        }
    }
    let nodes: &[Value] = match object.get("nodes") {
        Some(Value::Array(items)) => items.as_slice(),
        Some(_) => {
            validator.push("/nodes", "invalid_type", "nodes 必须是数组");
            &[]
        }
        None => {
            validator.push("/nodes", "missing_field", "缺少 nodes");
            &[]
        }
    };
    let edges: &[Value] = match object.get("edges") {
        Some(Value::Array(items)) => items.as_slice(),
        Some(_) => {
            validator.push("/edges", "invalid_type", "edges 必须是数组");
            &[]
        }
        None => {
            validator.push("/edges", "missing_field", "缺少 edges");
            &[]
        }
    };
    validate_container(&mut validator, "/", nodes, edges, false);
    if validator.issues.is_empty() {
        Ok(GraphSummary {
            name: name.to_owned(),
            description,
            enabled: object
                .get("enabled")
                .and_then(Value::as_bool)
                .unwrap_or(false),
        })
    } else {
        Err(validator.push_err("invalid_graph", "工作流图结构非法"))
    }
}

fn validate_container(
    validator: &mut Validator,
    base_path: &str,
    nodes: &[Value],
    edges: &[Value],
    inside_loop: bool,
) {
    let mut container_ids: HashSet<String> = HashSet::new();
    for (index, node) in nodes.iter().enumerate() {
        let path = join_path(base_path, &format!("nodes/{index}"));
        let Some(object) = node.as_object() else {
            validator.push(path, "invalid_shape", "节点必须是对象");
            continue;
        };
        let id = object.get("id").and_then(Value::as_str).unwrap_or("");
        if id.is_empty() || !valid_id(id) {
            validator.push(
                format!("{path}/id"),
                "invalid_node_id",
                "节点 id 必须为 1-64 位字母数字/_/-，且以字母开头",
            );
        } else if !validator.seen_node_ids.insert(id.to_owned()) {
            validator.push(
                format!("{path}/id"),
                "duplicate_node_id",
                format!("节点 id 重复：{id}"),
            );
        } else {
            container_ids.insert(id.to_owned());
        }
        validator.node_count += 1;
        if validator.node_count > GRAPH_MAX_NODES {
            validator.push(
                "/nodes",
                "limit_exceeded",
                format!("节点总数超过上限 {GRAPH_MAX_NODES}"),
            );
        }
        if object.get("title").and_then(Value::as_str).is_none() {
            validator.push(format!("{path}/title"), "missing_field", "节点缺少 title");
        }
        match object.get("position") {
            Some(Value::Object(position)) => {
                if !position.get("x").is_some_and(Value::is_number)
                    || !position.get("y").is_some_and(Value::is_number)
                {
                    validator.push(
                        format!("{path}/position"),
                        "invalid_type",
                        "position 需要数字 x 与 y",
                    );
                }
            }
            _ => validator.push(
                format!("{path}/position"),
                "missing_field",
                "节点缺少 position 坐标",
            ),
        }
        match object.get("type").and_then(Value::as_str) {
            Some(node_type) if NODE_TYPES.contains(&node_type) => {
                validate_node(validator, node_type, object, &path, inside_loop);
            }
            Some(other) => validator.push(
                format!("{path}/type"),
                "unknown_node_type",
                format!("未知节点类型：{other}"),
            ),
            None => validator.push(format!("{path}/type"), "missing_field", "节点缺少 type"),
        }
    }
    if nodes.len() > GRAPH_MAX_NODES {
        validator.push(
            base_path_issue(base_path, "nodes"),
            "limit_exceeded",
            format!("节点数超过上限 {GRAPH_MAX_NODES}"),
        );
    }
    let mut edge_ids: HashSet<String> = HashSet::new();
    let mut edge_keys: HashSet<String> = HashSet::new();
    let mut incoming_by_target: HashSet<String> = HashSet::new();
    for (index, edge) in edges.iter().enumerate() {
        let path = join_path(base_path, &format!("edges/{index}"));
        let Some(object) = edge.as_object() else {
            validator.push(path, "invalid_shape", "连线必须是对象");
            continue;
        };
        let id = object.get("id").and_then(Value::as_str).unwrap_or("");
        if id.is_empty() {
            validator.push(format!("{path}/id"), "missing_field", "连线缺少 id");
        } else if !edge_ids.insert(id.to_owned()) {
            validator.push(
                format!("{path}/id"),
                "duplicate_edge",
                format!("连线 id 重复：{id}"),
            );
        }
        let from = object
            .get("from_node")
            .and_then(Value::as_str)
            .unwrap_or("");
        let to = object.get("to_node").and_then(Value::as_str).unwrap_or("");
        if !container_ids.contains(from) {
            validator.push(
                format!("{path}/from_node"),
                "dangling_edge",
                format!("连线起点不存在或跨容器：{from}"),
            );
        }
        if !container_ids.contains(to) {
            validator.push(
                format!("{path}/to_node"),
                "dangling_edge",
                format!("连线终点不存在或跨容器：{to}"),
            );
        }
        if from == to && !from.is_empty() {
            validator.push(format!("{path}/to_node"), "cycle", "节点不能连接到自身");
        }
        let from_port = object
            .get("from_port")
            .and_then(Value::as_str)
            .unwrap_or("");
        let to_port = object.get("to_port").and_then(Value::as_str).unwrap_or("");
        if from_port.is_empty() || to_port.is_empty() {
            validator.push(path.clone(), "missing_field", "连线需要端口");
        }
        let artifact = object.get("artifact").and_then(Value::as_str).unwrap_or("");
        if artifact.trim().is_empty() {
            validator.push(
                format!("{path}/artifact"),
                "empty_artifact",
                "每条连线必须交接具名产物",
            );
        }
        for key in ["alias", "rule"] {
            if let Some(value) = object.get(key) {
                if !value.is_null() && !value.is_string() {
                    validator.push(
                        format!("{path}/{key}"),
                        "invalid_type",
                        format!("{key} 必须是字符串"),
                    );
                }
            }
        }
        let key = format!("{from}:{from_port}->{to}:{to_port}");
        if !edge_keys.insert(key) {
            validator.push(path.clone(), "duplicate_edge", "存在重复连线");
        }
        if !to.is_empty() {
            incoming_by_target.insert(format!("{to}::{id}"));
        }
    }
    // 产出节点的交付物必须指向本容器的入边。
    for (index, node) in nodes.iter().enumerate() {
        let Some(object) = node.as_object() else {
            continue;
        };
        if object.get("type").and_then(Value::as_str) != Some("output") {
            continue;
        }
        let node_id = object.get("id").and_then(Value::as_str).unwrap_or("");
        let path = join_path(base_path, &format!("nodes/{index}/deliverables"));
        let Some(deliverables) = object.get("deliverables") else {
            validator.push(path, "missing_field", "产出节点缺少 deliverables");
            continue;
        };
        let Some(items) = deliverables.as_array() else {
            validator.push(path, "invalid_type", "deliverables 必须是数组");
            continue;
        };
        for (item_index, item) in items.iter().enumerate() {
            let item_path = join_path(
                base_path,
                &format!("nodes/{index}/deliverables/{item_index}"),
            );
            let Some(item_object) = item.as_object() else {
                validator.push(item_path, "invalid_shape", "交付物必须是对象");
                continue;
            };
            let edge_id = item_object
                .get("edge_id")
                .and_then(Value::as_str)
                .unwrap_or("");
            if edge_id.is_empty() || !incoming_by_target.contains(&format!("{node_id}::{edge_id}"))
            {
                validator.push(
                    format!("{item_path}/edge_id"),
                    "dangling_deliverable",
                    "交付物引用的入边不存在",
                );
            }
            if item_object
                .get("name")
                .and_then(Value::as_str)
                .is_none_or(|value| value.trim().is_empty())
            {
                validator.push(
                    format!("{item_path}/name"),
                    "empty_deliverable_name",
                    "交付物需要展示名",
                );
            }
        }
    }
    let _ = base_path;
}

fn validate_node(
    validator: &mut Validator,
    node_type: &str,
    object: &serde_json::Map<String, Value>,
    path: &str,
    inside_loop: bool,
) {
    match node_type {
        "bot" => {
            match object.get("bot_id") {
                Some(Value::String(_)) | Some(Value::Null) | None => {}
                Some(_) => validator.push(
                    format!("{path}/bot_id"),
                    "invalid_type",
                    "bot_id 必须是字符串或 null",
                ),
            }
            if let Some(fields) = object.get("fields") {
                let Some(items) = fields.as_array() else {
                    validator.push(
                        format!("{path}/fields"),
                        "invalid_type",
                        "fields 必须是数组",
                    );
                    return;
                };
                let mut field_ids = BTreeSet::new();
                let mut field_names = BTreeSet::new();
                for (index, field) in items.iter().enumerate() {
                    let field_path = format!("{path}/fields/{index}");
                    let Some(field_object) = field.as_object() else {
                        validator.push(field_path, "invalid_shape", "字段必须是对象");
                        continue;
                    };
                    let id = field_object.get("id").and_then(Value::as_str).unwrap_or("");
                    if id.is_empty() || !field_ids.insert(id.to_owned()) {
                        validator.push(
                            format!("{field_path}/id"),
                            "duplicate_field_id",
                            "字段 id 缺失或重复",
                        );
                    }
                    let name = field_object
                        .get("name")
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    if name.trim().is_empty() || !field_names.insert(name.trim().to_lowercase()) {
                        validator.push(
                            format!("{field_path}/name"),
                            "duplicate_field_name",
                            "字段名缺失或重复",
                        );
                    }
                    match field_object.get("type").and_then(Value::as_str) {
                        Some(kind) if FIELD_TYPES.contains(&kind) => {}
                        _ => validator.push(
                            format!("{field_path}/type"),
                            "invalid_enum",
                            "字段类型只能是 text/number/boolean/list",
                        ),
                    }
                }
            }
            if let Some(retry) = object.get("retry") {
                if let Some(retry_object) = retry.as_object() {
                    if let Some(value) = retry_object.get("max_retries").and_then(Value::as_i64) {
                        if !(0..=10).contains(&value) {
                            validator.push(
                                format!("{path}/retry/max_retries"),
                                "out_of_range",
                                "重试次数必须是 0..=10 的整数",
                            );
                        }
                    }
                }
            }
        }
        "trigger" => {
            if inside_loop {
                validator.push(
                    format!("{path}/type"),
                    "trigger_in_loop",
                    "触发器不能放在循环体内",
                );
            }
            let Some(trigger) = object.get("trigger").and_then(Value::as_object) else {
                validator.push(
                    format!("{path}/trigger"),
                    "missing_field",
                    "触发器缺少 trigger 配置",
                );
                return;
            };
            match trigger.get("kind").and_then(Value::as_str) {
                Some("pending") => {}
                Some("schedule") => {
                    let expression = trigger
                        .get("expression")
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    if !valid_cron_shape(expression) {
                        validator.push(
                            format!("{path}/trigger/expression"),
                            "invalid_cron",
                            "定时规则需要 5 段合法取值",
                        );
                    }
                }
                Some("task") => {
                    if let Some(label) = trigger.get("entry_label") {
                        if !label.is_string() && !label.is_null() {
                            validator.push(
                                format!("{path}/trigger/entry_label"),
                                "invalid_type",
                                "entry_label 必须是字符串",
                            );
                        }
                    }
                }
                Some("event") => {
                    let kind = trigger.get("event_kind").and_then(Value::as_str);
                    if !kind.is_some_and(|value| EVENT_KINDS.contains(&value)) {
                        validator.push(
                            format!("{path}/trigger/event_kind"),
                            "invalid_enum",
                            "未知的事件类型",
                        );
                    }
                }
                Some(other) => validator.push(
                    format!("{path}/trigger/kind"),
                    "invalid_enum",
                    format!("未知触发方式：{other}"),
                ),
                None => validator.push(
                    format!("{path}/trigger/kind"),
                    "missing_field",
                    "触发配置缺少 kind",
                ),
            }
        }
        "condition" => {
            let Some(branches) = object.get("branches").and_then(Value::as_array) else {
                validator.push(
                    format!("{path}/branches"),
                    "missing_field",
                    "条件节点缺少 branches",
                );
                return;
            };
            let mut branch_ids = HashSet::new();
            for (index, branch) in branches.iter().enumerate() {
                let branch_path = format!("{path}/branches/{index}");
                let Some(branch_object) = branch.as_object() else {
                    validator.push(branch_path, "invalid_shape", "条件分支必须是对象");
                    continue;
                };
                let id = branch_object
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if id.is_empty() || !branch_ids.insert(id.to_owned()) {
                    validator.push(
                        format!("{branch_path}/id"),
                        "duplicate_branch",
                        "分支 id 缺失或重复",
                    );
                }
                if branch_object.get("label").and_then(Value::as_str).is_none() {
                    validator.push(
                        format!("{branch_path}/label"),
                        "missing_field",
                        "分支缺少 label",
                    );
                }
                validate_condition_group(
                    validator,
                    branch_object.get("condition"),
                    &format!("{branch_path}/condition"),
                    0,
                );
            }
        }
        "join" => match object.get("mode").and_then(Value::as_str) {
            // 设计 v1.1：汇聚必须等待全部激活分支成功，不接受提前放行配置。
            Some("all") => {
                if object.get("quorum").is_some_and(|value| !value.is_null()) {
                    validator.push(
                        format!("{path}/quorum"),
                        "join_early_release_unsupported",
                        "汇聚仅支持等待全部成功，不允许提前放行配置",
                    );
                }
            }
            Some("any" | "quorum") => validator.push(
                format!("{path}/mode"),
                "join_early_release_unsupported",
                "汇聚仅支持等待全部成功，不支持任一完成或法定人数提前放行",
            ),
            Some(other) => validator.push(
                format!("{path}/mode"),
                "invalid_enum",
                format!("未知汇聚模式：{other}"),
            ),
            None => validator.push(format!("{path}/mode"), "missing_field", "汇聚节点缺少 mode"),
        },
        "loop" => {
            if inside_loop {
                validator.push(format!("{path}/type"), "nested_loop", "暂不支持嵌套循环");
            }
            match object.get("max_iterations").and_then(Value::as_i64) {
                Some(value) if (1..=50).contains(&value) => {}
                _ => validator.push(
                    format!("{path}/max_iterations"),
                    "out_of_range",
                    "循环上限必须是 1..=50 的整数",
                ),
            }
            validate_condition_group(
                validator,
                object.get("exit_condition"),
                &format!("{path}/exit_condition"),
                0,
            );
            let Some(body) = object.get("body").and_then(Value::as_object) else {
                validator.push(format!("{path}/body"), "missing_field", "循环节点缺少 body");
                return;
            };
            let body_nodes = match body.get("nodes") {
                Some(Value::Array(items)) => items.as_slice(),
                _ => {
                    validator.push(
                        format!("{path}/body/nodes"),
                        "missing_field",
                        "循环体缺少 nodes 数组",
                    );
                    &[]
                }
            };
            let body_edges = match body.get("edges") {
                Some(Value::Array(items)) => items.as_slice(),
                _ => {
                    validator.push(
                        format!("{path}/body/edges"),
                        "missing_field",
                        "循环体缺少 edges 数组",
                    );
                    &[]
                }
            };
            validate_container(
                validator,
                &format!("{path}/body"),
                body_nodes,
                body_edges,
                true,
            );
        }
        "approval" => {
            if let Some(value) = object.get("max_rework").and_then(Value::as_i64) {
                if !(1..=20).contains(&value) {
                    validator.push(
                        format!("{path}/max_rework"),
                        "out_of_range",
                        "打回上限必须是 1..=20 的整数",
                    );
                }
            }
            if let Some(action) = object.get("timeout_action") {
                if !matches!(action.as_str(), Some("terminate" | "rework" | "fail")) {
                    validator.push(
                        format!("{path}/timeout_action"),
                        "invalid_enum",
                        "timeout_action 只能是 terminate/rework/fail",
                    );
                }
            }
            if let Some(timeout) = object.get("timeout_minutes") {
                if !timeout.is_null()
                    && timeout
                        .as_f64()
                        .is_none_or(|value| !value.is_finite() || value <= 0.0)
                {
                    validator.push(
                        format!("{path}/timeout_minutes"),
                        "out_of_range",
                        "timeout_minutes 必须为正数或 null",
                    );
                }
            }
        }
        "output" => {
            // deliverables 在容器级校验（依赖入边集合）。
        }
        _ => {}
    }
}

fn validate_condition_group(
    validator: &mut Validator,
    group: Option<&Value>,
    path: &str,
    depth: usize,
) {
    if depth > 16 {
        validator.push(path, "limit_exceeded", "条件嵌套超过 16 层");
        return;
    }
    let Some(object) = group.and_then(Value::as_object) else {
        validator.push(path, "missing_field", "缺少条件分组");
        return;
    };
    if let Some(kind) = object.get("kind").and_then(Value::as_str) {
        if kind != "group" {
            validator.push(
                format!("{path}/kind"),
                "invalid_enum",
                "条件分组 kind 必须为 group",
            );
        }
    }
    match object.get("combinator").and_then(Value::as_str) {
        Some("all" | "any") => {}
        _ => validator.push(
            format!("{path}/combinator"),
            "invalid_enum",
            "条件分组 combinator 只能是 all 或 any",
        ),
    }
    let Some(items) = object.get("items").and_then(Value::as_array) else {
        validator.push(format!("{path}/items"), "missing_field", "缺少条件项数组");
        return;
    };
    for (index, item) in items.iter().enumerate() {
        let item_path = format!("{path}/items/{index}");
        let Some(item_object) = item.as_object() else {
            validator.push(item_path, "invalid_shape", "条件项必须是对象");
            continue;
        };
        match item_object.get("kind").and_then(Value::as_str) {
            Some("group") => {
                validate_condition_group(validator, Some(item), &item_path, depth + 1);
            }
            Some("leaf") => {
                if let Some(field) = item_object.get("field") {
                    if !field.is_null() {
                        let Some(field_object) = field.as_object() else {
                            validator.push(
                                format!("{item_path}/field"),
                                "invalid_type",
                                "field 必须是对象或 null",
                            );
                            continue;
                        };
                        if field_object
                            .get("node_id")
                            .and_then(Value::as_str)
                            .is_none_or(str::is_empty)
                            || field_object
                                .get("field_id")
                                .and_then(Value::as_str)
                                .is_none_or(str::is_empty)
                        {
                            validator.push(
                                format!("{item_path}/field"),
                                "invalid_value",
                                "字段引用需要 node_id 与 field_id",
                            );
                        }
                    }
                }
                if !item_object
                    .get("operator")
                    .and_then(Value::as_str)
                    .is_some_and(|value| {
                        matches!(
                            value,
                            "eq" | "ne"
                                | "contains"
                                | "empty"
                                | "not_empty"
                                | "length_gt"
                                | "length_lt"
                                | "gt"
                                | "gte"
                                | "lt"
                                | "lte"
                                | "is_true"
                                | "is_false"
                        )
                    })
                {
                    validator.push(
                        format!("{item_path}/operator"),
                        "invalid_enum",
                        "未知条件运算符",
                    );
                }
            }
            _ => validator.push(
                format!("{item_path}/kind"),
                "invalid_enum",
                "条件项 kind 只能是 group 或 leaf",
            ),
        }
    }
}

fn valid_id(value: &str) -> bool {
    let mut chars = value.chars();
    match chars.next() {
        Some(first) if first.is_ascii_alphabetic() => {}
        _ => return false,
    }
    if value.len() > 64 {
        return false;
    }
    chars.all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '-')
}

fn valid_cron_shape(expression: &str) -> bool {
    let fields: Vec<&str> = expression.split_whitespace().collect();
    if fields.len() != 5 {
        return false;
    }
    let ranges = [(0i64, 59i64), (0, 23), (1, 31), (1, 12), (0, 7)];
    fields
        .iter()
        .zip(ranges)
        .all(|(field, (min, max))| valid_cron_field(field, min, max))
}

fn valid_cron_field(field: &str, min: i64, max: i64) -> bool {
    if field.is_empty() {
        return false;
    }
    for part in field.split(',') {
        if part.is_empty() {
            return false;
        }
        let pieces: Vec<&str> = part.split('/').collect();
        if pieces.len() > 2 {
            return false;
        }
        if let Some(step) = pieces.get(1).copied() {
            match step.parse::<i64>().ok() {
                Some(value) if value >= 1 && value <= max - min + 1 => {}
                _ => return false,
            }
        }
        let base = pieces[0];
        if base == "*" {
            continue;
        }
        if let Some((from, to)) = base.split_once('-') {
            let (Some(from), Some(to)) = (from.parse::<i64>().ok(), to.parse::<i64>().ok()) else {
                return false;
            };
            if from > to || from < min || to > max {
                return false;
            }
        } else {
            match base.parse::<i64>() {
                Ok(value) if (min..=max).contains(&value) => {}
                _ => return false,
            }
        }
    }
    true
}

fn join_path(base: &str, suffix: &str) -> String {
    if base == "/" {
        format!("/{suffix}")
    } else {
        format!("{base}/{suffix}")
    }
}

fn base_path_issue(base: &str, suffix: &str) -> String {
    join_path(base, suffix)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn node(id: &str, node_type: &str, position: bool) -> Value {
        let mut value = json!({
            "id": id,
            "type": node_type,
            "title": id,
            "position": {"x": 1, "y": 2},
        });
        if !position {
            value.as_object_mut().unwrap().remove("position");
        }
        value
    }

    fn minimal_graph() -> Value {
        let mut trigger = node("t1", "trigger", true);
        trigger["trigger"] = json!({"kind": "pending"});
        let mut bot = node("b1", "bot", true);
        bot["bot_id"] = json!(null);
        bot["fields"] =
            json!([{"id": "f1", "name": "材料齐全", "type": "boolean", "description": ""}]);
        let output = node("o1", "output", true);
        let edge = json!({
            "id": "e1", "from_node": "t1", "from_port": "out",
            "to_node": "b1", "to_port": "in", "artifact": "触发信息"
        });
        let edge2 = json!({
            "id": "e2", "from_node": "b1", "from_port": "out",
            "to_node": "o1", "to_port": "in", "artifact": "交付物"
        });
        let mut o = output;
        o["deliverables"] = json!([{"edge_id": "e2", "name": "交付物"}]);
        json!({
            "schema_version": 2,
            "name": "demo",
            "description": "",
            "concurrency": "serial",
            "enabled": false,
            "nodes": [trigger, bot, o],
            "edges": [edge, edge2],
        })
    }

    #[test]
    fn accepts_minimal_v2_draft() {
        let summary = parse_and_validate_graph(&minimal_graph()).unwrap();
        assert_eq!(summary.name, "demo");
        assert!(!summary.enabled);
        assert!(is_graph_definition(&minimal_graph()));
    }

    #[test]
    fn rejects_duplicate_ids_and_dangling_endpoints() {
        let mut graph = minimal_graph();
        graph["nodes"].as_array_mut().unwrap().push(json!({
            "id": "t1", "type": "trigger", "title": "dup",
            "position": {"x": 0, "y": 0}, "trigger": {"kind": "pending"}
        }));
        graph["edges"].as_array_mut().unwrap().push(json!({
            "id": "e3", "from_node": "missing", "from_port": "out",
            "to_node": "o1", "to_port": "in", "artifact": "x"
        }));
        let error = parse_and_validate_graph(&graph).expect_err("应拒绝结构错误");
        let codes: Vec<&str> = error
            .issues
            .iter()
            .map(|issue| issue.code.as_str())
            .collect();
        assert!(codes.contains(&"duplicate_node_id"));
        assert!(codes.contains(&"dangling_edge"));
    }

    #[test]
    fn validates_loop_body_and_deliverables() {
        let mut graph = minimal_graph();
        let mut loop_node = node("l1", "loop", true);
        loop_node["max_iterations"] = json!(2);
        loop_node["exit_condition"] = json!({
            "kind": "group", "id": "g1", "combinator": "all",
            "items": [{"kind": "leaf", "id": "leaf1",
                "field": {"node_id": "s1", "field_id": "f1"},
                "operator": "is_true", "value": ""}]
        });
        loop_node["body"] = json!({
            "nodes": [node("s1", "bot", true)],
            "edges": []
        });
        graph["nodes"].as_array_mut().unwrap().push(loop_node);
        parse_and_validate_graph(&graph).expect("合法循环体");
        graph["nodes"][3]["body"]["edges"] = json!([{
            "id": "inner", "from_node": "s1", "from_port": "out",
            "to_node": "missing", "to_port": "in", "artifact": "x"
        }]);
        let error = parse_and_validate_graph(&graph).expect_err("循环体悬空端点");
        assert!(error
            .issues
            .iter()
            .any(|issue| issue.code == "dangling_edge"));
        let mut broken = minimal_graph();
        broken["nodes"][2]["deliverables"] = json!([{"edge_id": "nope", "name": "x"}]);
        let error = parse_and_validate_graph(&broken).expect_err("悬空交付物");
        assert!(error
            .issues
            .iter()
            .any(|issue| issue.code == "dangling_deliverable"));
    }

    #[test]
    fn rejects_early_release_join_and_zero_rework_limit() {
        let mut graph = minimal_graph();
        let mut join = node("j1", "join", true);
        join["mode"] = json!("quorum");
        join["quorum"] = json!(2);
        graph["nodes"].as_array_mut().unwrap().push(join);
        let error = parse_and_validate_graph(&graph).expect_err("quorum 汇聚应被拒绝");
        assert!(error
            .issues
            .iter()
            .any(|issue| issue.code == "join_early_release_unsupported"));

        let mut graph = minimal_graph();
        let mut join = node("j2", "join", true);
        join["mode"] = json!("all");
        join["quorum"] = json!(2);
        graph["nodes"].as_array_mut().unwrap().push(join);
        let error = parse_and_validate_graph(&graph).expect_err("quorum 字段应被拒绝");
        assert!(error
            .issues
            .iter()
            .any(|issue| issue.code == "join_early_release_unsupported"));

        let mut graph = minimal_graph();
        let mut approval = node("a1", "approval", true);
        approval["max_rework"] = json!(0);
        graph["nodes"].as_array_mut().unwrap().push(approval);
        let error = parse_and_validate_graph(&graph).expect_err("打回上限 0 应被拒绝");
        assert!(error
            .issues
            .iter()
            .any(|issue| issue.code == "out_of_range"));
    }

    #[test]
    fn validates_trigger_and_condition_shapes() {
        let mut graph = minimal_graph();
        graph["nodes"][0]["trigger"] = json!({"kind": "schedule", "expression": "61 * * * *"});
        let error = parse_and_validate_graph(&graph).expect_err("非法 cron");
        assert!(error
            .issues
            .iter()
            .any(|issue| issue.code == "invalid_cron"));

        let mut graph = minimal_graph();
        let mut condition = node("c1", "condition", true);
        condition["branches"] = json!([{
            "id": "br1", "label": "成立",
            "condition": {"kind": "group", "id": "g1", "combinator": "all",
                "items": [{"kind": "group", "id": "g2", "combinator": "any", "items": []}]}
        }]);
        graph["nodes"].as_array_mut().unwrap().push(condition);
        parse_and_validate_graph(&graph).expect("嵌套条件分组");
    }
}
