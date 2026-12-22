//! 新版工作流图（schema_version = 2）执行侧解析、条件求值与五段 cron 调度计算。

use std::collections::{HashMap, HashSet, VecDeque};

use serde::Deserialize;
use serde_json::Value;

use super::local_time::{
    current_epoch_ms, local_offset_at, local_parts_with_offset, local_to_epoch_ms,
};

#[derive(Debug, Clone, Deserialize)]
pub struct V2Graph {
    #[serde(default)]
    pub schema_version: i64,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub workspace_id: Option<String>,
    #[serde(default = "default_concurrency")]
    pub concurrency: String,
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub nodes: Vec<V2Node>,
    #[serde(default)]
    pub edges: Vec<V2Edge>,
}

fn default_concurrency() -> String {
    "serial".to_owned()
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct V2Node {
    pub id: String,
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub bot_id: Option<String>,
    #[serde(default)]
    pub bot_name: Option<String>,
    #[serde(default)]
    pub placeholder: bool,
    #[serde(default)]
    pub allow_workflow: bool,
    #[serde(default)]
    pub overrides: V2Overrides,
    #[serde(default)]
    pub retry: V2Retry,
    #[serde(default)]
    pub fields: Vec<V2Field>,
    #[serde(default)]
    pub files: Vec<String>,
    #[serde(default)]
    pub trigger: Option<V2Trigger>,
    #[serde(default)]
    pub branches: Vec<V2Branch>,
    #[serde(default)]
    pub mode: Option<String>,
    #[serde(default)]
    pub quorum: Option<i64>,
    #[serde(default)]
    pub max_iterations: Option<i64>,
    #[serde(default)]
    pub exit_condition: Option<V2ConditionGroup>,
    #[serde(default)]
    pub body: Option<V2Body>,
    #[serde(default)]
    pub max_rework: Option<i64>,
    #[serde(default)]
    pub timeout_minutes: Option<f64>,
    #[serde(default)]
    pub timeout_action: Option<String>,
    #[serde(default)]
    pub timeout_note: Option<String>,
    #[serde(default)]
    pub timeout_target_node_id: Option<String>,
    #[serde(default)]
    pub deliverables: Vec<V2Deliverable>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct V2Overrides {
    #[serde(default)]
    pub prompt: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub timeout_ms: Option<i64>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct V2Retry {
    #[serde(default = "default_retry_interval")]
    pub interval_ms: i64,
    #[serde(default)]
    pub max_retries: i64,
}

fn default_retry_interval() -> i64 {
    5000
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct V2Field {
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(rename = "type", default = "default_field_type")]
    pub field_type: String,
    #[serde(default)]
    pub description: String,
}

fn default_field_type() -> String {
    "text".to_owned()
}

#[derive(Debug, Clone, Default, Deserialize, serde::Serialize)]
pub struct V2Trigger {
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub expression: String,
    #[serde(default)]
    pub entry_label: String,
    #[serde(default)]
    pub event_kind: String,
    #[serde(default)]
    pub source_id: Option<String>,
    #[serde(default)]
    pub filter: Option<Value>,
    #[serde(default)]
    pub follow_source_workspace: bool,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct V2Branch {
    pub id: String,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub condition: V2ConditionGroup,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct V2ConditionGroup {
    #[serde(rename = "kind", default)]
    pub kind: String,
    #[serde(default)]
    pub combinator: String,
    #[serde(default)]
    pub items: Vec<V2ConditionItem>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct V2ConditionItem {
    #[serde(rename = "kind", default)]
    pub kind: String,
    #[serde(default)]
    pub combinator: String,
    #[serde(default)]
    pub items: Vec<V2ConditionItem>,
    #[serde(default)]
    pub field: Option<V2FieldRef>,
    #[serde(default)]
    pub operator: String,
    #[serde(default)]
    pub value: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct V2FieldRef {
    pub node_id: String,
    pub field_id: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct V2Body {
    #[serde(default)]
    pub nodes: Vec<V2Node>,
    #[serde(default)]
    pub edges: Vec<V2Edge>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct V2Deliverable {
    #[serde(default)]
    pub edge_id: String,
    #[serde(default)]
    pub name: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct V2Edge {
    pub id: String,
    pub from_node: String,
    #[serde(default = "default_port")]
    pub from_port: String,
    pub to_node: String,
    #[serde(default = "default_in_port")]
    pub to_port: String,
    #[serde(default)]
    pub artifact: String,
    #[serde(default)]
    pub alias: Option<String>,
}

fn default_port() -> String {
    "out".to_owned()
}

fn default_in_port() -> String {
    "in".to_owned()
}

pub fn parse_graph(value: &Value) -> Result<V2Graph, String> {
    let graph: V2Graph = serde_json::from_value(value.clone())
        .map_err(|error| format!("新版工作流图解析失败：{error}"))?;
    if graph.schema_version != 2 {
        return Err("工作流图 schema_version 必须为 2".to_owned());
    }
    Ok(graph)
}

impl V2Graph {
    pub fn node(&self, id: &str) -> Option<&V2Node> {
        self.nodes.iter().find(|node| node.id == id)
    }

    pub fn incoming<'a>(&'a self, node_id: &str) -> Vec<&'a V2Edge> {
        self.edges.iter().filter(|edge| edge.to_node == node_id).collect()
    }

    pub fn outgoing<'a>(&'a self, node_id: &str) -> Vec<&'a V2Edge> {
        self.edges.iter().filter(|edge| edge.from_node == node_id).collect()
    }

    pub fn field_map(&self) -> HashMap<String, (String, String)> {
        let mut map = HashMap::new();
        collect_field_map(&self.nodes, &mut map);
        map
    }

    pub fn trigger_nodes(&self) -> Vec<&V2Node> {
        self.nodes
            .iter()
            .filter(|node| node.kind == "trigger")
            .collect()
    }

    pub fn task_trigger_nodes(&self) -> Vec<&V2Node> {
        self.nodes
            .iter()
            .filter(|node| {
                node.kind == "trigger"
                    && node
                        .trigger
                        .as_ref()
                        .is_some_and(|trigger| trigger.kind == "task")
            })
            .collect()
    }
}

fn collect_field_map(nodes: &[V2Node], map: &mut HashMap<String, (String, String)>) {
    for node in nodes {
        if node.kind == "bot" {
            for field in &node.fields {
                map.insert(
                    format!("{}::{}", node.id, field.id),
                    (field.name.clone(), field.field_type.clone()),
                );
            }
        }
        if let Some(body) = &node.body {
            collect_field_map(&body.nodes, map);
        }
    }
}

/// 启用/正式命中/测试运行前的语义复核（结构校验之外的执行门槛）。
///
/// 保存草稿允许未完成配置，但启用前必须至少有有效入口、可执行路径、合法条件与
/// 汇聚/循环/确认配置；返回人话问题供接口直接展示。
pub fn enable_issues(value: &Value) -> Vec<String> {
    const EVENT_KINDS: [&str; 4] = [
        "session_user_message",
        "assistant_turn_end",
        "task_status_changed",
        "workflow_run_completed",
    ];
    let graph = match parse_graph(value) {
        Ok(graph) => graph,
        Err(error) => return vec![error],
    };
    let mut issues = Vec::new();
    let mut inner_ids: HashSet<String> = HashSet::new();
    for node in &graph.nodes {
        if let Some(body) = &node.body {
            for inner in &body.nodes {
                inner_ids.insert(inner.id.clone());
            }
        }
    }
    let field_map = graph.field_map();
    let mut triggers = Vec::new();
    let mut outputs = HashSet::new();
    for node in &graph.nodes {
        if node.kind == "trigger" {
            triggers.push(node);
        } else if node.kind == "output" {
            outputs.insert(node.id.clone());
        }
    }
    if triggers.is_empty() {
        issues.push("工作流还没有入口触发器".to_owned());
    }
    if outputs.is_empty() {
        issues.push("工作流还没有产出节点，无法登记最终交付物".to_owned());
    }
    for trigger in &triggers {
        let Some(config) = trigger.trigger.as_ref() else {
            issues.push(format!("触发器「{}」缺少触发配置", trigger.title));
            continue;
        };
        match config.kind.as_str() {
            "pending" | "" => issues.push(format!(
                "触发器「{}」尚未配置，启用前请选择触发方式",
                trigger.title
            )),
            "schedule" => match parse_cron(&config.expression) {
                Ok(_) => {
                    if next_cron_after(&config.expression, current_epoch_ms()).is_none() {
                        issues.push(format!(
                            "触发器「{}」的定时规则未来一年内没有可达触发时间",
                            trigger.title
                        ));
                    }
                }
                Err(error) => issues.push(format!(
                    "触发器「{}」的定时规则无效：{error}",
                    trigger.title
                )),
            },
            "task" => {}
            "event" => {
                if !EVENT_KINDS.contains(&config.event_kind.as_str()) {
                    issues.push(format!("触发器「{}」的事件类型不合法", trigger.title));
                }
            }
            other => issues.push(format!(
                "触发器「{}」的触发方式不受支持：{other}",
                trigger.title
            )),
        }
    }
    if has_directed_cycle(
        graph.nodes.iter().map(|node| node.id.as_str()).collect(),
        &graph.edges,
    ) {
        issues.push("工作流外层连线存在环，请改用有界循环节点".to_owned());
    }
    for node in &graph.nodes {
        let label = if node.title.trim().is_empty() {
            node.id.as_str()
        } else {
            node.title.as_str()
        };
        match node.kind.as_str() {
            "bot" => {
                if node.placeholder
                    || node
                        .bot_id
                        .as_deref()
                        .is_none_or(|value| value.trim().is_empty())
                {
                    issues.push(format!("「{label}」尚未绑定 BOT"));
                }
                for declaration in &node.files {
                    let trimmed = declaration.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    if let Err(reason) = super::artifact::validate_artifact_path(trimmed) {
                        issues.push(format!(
                            "「{label}」声明的文件产物「{trimmed}」路径非法：{reason}"
                        ));
                    }
                }
            }
            "condition" => {
                if node.branches.is_empty() {
                    issues.push(format!("条件节点「{label}」至少需要一个条件分支"));
                }
                for branch in &node.branches {
                    if branch.label.trim().is_empty() {
                        issues.push(format!("条件节点「{label}」存在未命名分支"));
                    }
                    validate_condition_group_for_enable(
                        &branch.condition,
                        &node.id,
                        &field_map,
                        &graph.edges,
                        &inner_ids,
                        false,
                        &mut issues,
                    );
                    if !graph
                        .edges
                        .iter()
                        .any(|edge| edge.from_node == node.id && edge.from_port == branch.id)
                    {
                        issues.push(format!(
                            "条件分支「{}」还没有连接出口",
                            if branch.label.trim().is_empty() {
                                branch.id.as_str()
                            } else {
                                branch.label.as_str()
                            }
                        ));
                    }
                }
                if !graph
                    .edges
                    .iter()
                    .any(|edge| edge.from_node == node.id && edge.from_port == "else")
                {
                    issues.push(format!("条件节点「{label}」缺少「其他情况」出口"));
                }
            }
            "join" => {
                if graph.incoming(&node.id).is_empty() {
                    issues.push(format!("汇聚节点「{label}」还没有入边"));
                }
                if node.mode.as_deref().is_some_and(|mode| mode != "all")
                    || node.quorum.is_some_and(|value| value != 0)
                {
                    issues.push(format!(
                        "汇聚节点「{label}」包含不受支持的提前放行配置，必须等待全部激活分支成功"
                    ));
                }
            }
            "loop" => {
                if node
                    .max_iterations
                    .is_none_or(|value| !(1..=50).contains(&value))
                {
                    issues.push(format!("循环「{label}」上限需为 1-50 的整数"));
                }
                validate_condition_group_for_enable(
                    node.exit_condition
                        .as_ref()
                        .unwrap_or(&V2ConditionGroup::default()),
                    &node.id,
                    &field_map,
                    &[],
                    &inner_ids,
                    true,
                    &mut issues,
                );
                if let Some(body) = &node.body {
                    if has_directed_cycle(
                        body.nodes.iter().map(|inner| inner.id.as_str()).collect(),
                        &body.edges,
                    ) {
                        issues.push(format!("循环「{label}」内部连线存在环"));
                    }
                }
            }
            "approval" => {
                if node
                    .max_rework
                    .is_some_and(|value| !(1..=20).contains(&value))
                {
                    issues.push(format!("「{label}」的打回上限需为 1-20 的整数"));
                }
                if node
                    .timeout_minutes
                    .is_some_and(|value| !value.is_finite() || value <= 0.0)
                {
                    issues.push(format!(
                        "「{label}」的确认超时需为正数分钟，或留空表示无限等待"
                    ));
                }
                if node.timeout_action.as_deref().is_some_and(|action| {
                    !matches!(action, "terminate" | "rework" | "fail")
                }) {
                    issues.push(format!("「{label}」的确认超时动作不合法"));
                }
            }
            "output" => {
                if graph.incoming(&node.id).is_empty() {
                    issues.push(format!("产出节点「{label}」还没有接入交付物"));
                }
            }
            _ => {}
        }
    }
    for trigger in &triggers {
        if outputs.is_empty() {
            continue;
        }
        let reached = reachable_from(&graph.edges, &trigger.id);
        if !reached.iter().any(|id| outputs.contains(id)) {
            let label = if trigger.title.trim().is_empty() {
                trigger.id.as_str()
            } else {
                trigger.title.as_str()
            };
            issues.push(format!("触发器「{label}」无法到达任何产出"));
        }
    }
    issues
}

fn has_directed_cycle(node_ids: Vec<&str>, edges: &[V2Edge]) -> bool {
    fn visit(
        id: &str,
        edges: &[V2Edge],
        colors: &mut HashMap<String, u8>,
    ) -> bool {
        colors.insert(id.to_owned(), 1);
        for edge in edges.iter().filter(|edge| edge.from_node == id) {
            match colors.get(&edge.to_node).copied().unwrap_or(0) {
                1 => return true,
                0 => {
                    if visit(&edge.to_node, edges, colors) {
                        return true;
                    }
                }
                _ => {}
            }
        }
        colors.insert(id.to_owned(), 2);
        false
    }
    let mut colors = HashMap::new();
    for id in node_ids {
        if colors.get(id).copied().unwrap_or(0) == 0 && visit(id, edges, &mut colors) {
            return true;
        }
    }
    false
}

fn reachable_from(edges: &[V2Edge], start: &str) -> HashSet<String> {
    let mut visited = HashSet::new();
    let mut queue = VecDeque::new();
    queue.push_back(start.to_owned());
    while let Some(current) = queue.pop_front() {
        for edge in edges.iter().filter(|edge| edge.from_node == current) {
            if visited.insert(edge.to_node.clone()) {
                queue.push_back(edge.to_node.clone());
            }
        }
    }
    visited
}

fn is_upstream(edges: &[V2Edge], from: &str, to: &str) -> bool {
    if from == to {
        return false;
    }
    reachable_from(edges, from).contains(to)
}

#[allow(clippy::too_many_arguments)]
fn validate_condition_group_for_enable(
    group: &V2ConditionGroup,
    owner_node_id: &str,
    field_map: &HashMap<String, (String, String)>,
    edges: &[V2Edge],
    inner_ids: &HashSet<String>,
    skip_upstream: bool,
    issues: &mut Vec<String>,
) {
    if group.items.is_empty() {
        issues.push("条件分支尚未添加任何判断项".to_owned());
        return;
    }
    for item in &group.items {
        if item.kind == "group" || !item.items.is_empty() {
            let nested = V2ConditionGroup {
                kind: item.kind.clone(),
                combinator: if item.combinator.is_empty() {
                    "all".to_owned()
                } else {
                    item.combinator.clone()
                },
                items: item.items.clone(),
            };
            validate_condition_group_for_enable(
                &nested,
                owner_node_id,
                field_map,
                edges,
                inner_ids,
                skip_upstream,
                issues,
            );
            continue;
        }
        let Some(field) = &item.field else {
            issues.push("条件项尚未选择上游字段".to_owned());
            continue;
        };
        let key = format!("{}::{}", field.node_id, field.field_id);
        let Some((field_name, field_type)) = field_map.get(&key) else {
            issues.push(format!("条件引用的字段不存在：{key}"));
            continue;
        };
        let allowed: &[&str] = match field_type.as_str() {
            "text" => &[
                "eq",
                "ne",
                "contains",
                "empty",
                "not_empty",
                "length_gt",
                "length_lt",
            ],
            "number" => &["eq", "ne", "gt", "gte", "lt", "lte"],
            "boolean" => &["is_true", "is_false", "eq", "ne"],
            "list" => &["contains", "empty", "not_empty", "length_gt", "length_lt"],
            _ => &[],
        };
        if !allowed.contains(&item.operator.as_str()) {
            issues.push(format!("字段「{field_name}」不支持该判断方式"));
        }
        if matches!(item.operator.as_str(), "length_gt" | "length_lt")
            && item.value.trim().parse::<usize>().is_err()
        {
            issues.push(format!("字段「{field_name}」的长度比较值必须是数字"));
        }
        if field_type == "number"
            && matches!(
                item.operator.as_str(),
                "eq" | "ne" | "gt" | "gte" | "lt" | "lte"
            )
            && item.value.trim().parse::<f64>().is_err()
        {
            issues.push(format!("字段「{field_name}」的比较值必须是数字"));
        }
        if field_type == "boolean"
            && matches!(item.operator.as_str(), "eq" | "ne")
            && !matches!(
                item.value.trim().to_ascii_lowercase().as_str(),
                "true" | "false" | "是" | "否" | "1" | "0"
            )
        {
            issues.push(format!("字段「{field_name}」只能判断为“是”或“否”"));
        }
        if !skip_upstream
            && !inner_ids.contains(owner_node_id)
            && !inner_ids.contains(&field.node_id)
            && !is_upstream(edges, &field.node_id, owner_node_id)
        {
            issues.push(format!("字段「{field_name}」来自未连接到本节点的 BOT"));
        }
    }
}

/* ------------------------------------------------------------------ */
/* 五段 cron                                                           */
/* ------------------------------------------------------------------ */

#[derive(Debug, Clone)]
pub struct CronSpec {
    minutes: Vec<u32>,
    hours: Vec<u32>,
    doms: Vec<u32>,
    months: Vec<u32>,
    dows: Vec<u32>,
    dom_wildcard: bool,
    dow_wildcard: bool,
}

fn parse_cron_field(raw: &str, min: i64, max: i64) -> Result<Vec<u32>, String> {
    let mut values = Vec::new();
    for part in raw.split(',') {
        if part.is_empty() {
            return Err("列表中存在空项".to_owned());
        }
        let pieces: Vec<&str> = part.split('/').collect();
        if pieces.len() > 2 {
            return Err("步长写法只能出现一个 /".to_owned());
        }
        let base = pieces.first().copied().unwrap_or("");
        let mut step: i64 = 1;
        if let Some(step_text) = pieces.get(1).copied() {
            step = step_text
                .parse::<i64>()
                .map_err(|_| format!("步长 {step_text} 不是正整数"))?;
            if step < 1 || step > max - min + 1 {
                return Err(format!("步长 {step_text} 超出范围"));
            }
        }
        let (start, end) = if base == "*" {
            (min, max)
        } else if let Some((from, to)) = base.split_once('-') {
            let from: i64 = from.parse().map_err(|_| format!("范围 {base} 格式不正确"))?;
            let to: i64 = to.parse().map_err(|_| format!("范围 {base} 格式不正确"))?;
            if from > to {
                return Err(format!("范围 {base} 起点大于终点"));
            }
            (from, to)
        } else {
            let value: i64 = base.parse().map_err(|_| format!("取值 {base} 不是数字"))?;
            if pieces.len() > 1 {
                (value, max)
            } else {
                (value, value)
            }
        };
        if start < min || end > max {
            return Err(format!("取值 {base} 超出 {min}-{max}"));
        }
        let mut value = start;
        while value <= end {
            values.push(u32::try_from(value).unwrap_or(0));
            value += step;
        }
    }
    values.sort_unstable();
    values.dedup();
    Ok(values)
}

pub fn parse_cron(expression: &str) -> Result<CronSpec, String> {
    let fields: Vec<&str> = expression.split_whitespace().collect();
    if fields.len() != 5 {
        return Err("定时规则需要五段：分 时 日 月 周".to_owned());
    }
    let minutes = parse_cron_field(fields[0], 0, 59)?;
    let hours = parse_cron_field(fields[1], 0, 23)?;
    let doms = parse_cron_field(fields[2], 1, 31)?;
    let months = parse_cron_field(fields[3], 1, 12)?;
    let dow_raw = parse_cron_field(fields[4], 0, 7)?;
    let mut dows: Vec<u32> = dow_raw
        .into_iter()
        .map(|day| if day == 7 { 0 } else { day })
        .collect();
    dows.sort_unstable();
    dows.dedup();
    Ok(CronSpec {
        minutes,
        hours,
        doms,
        months,
        dows,
        dom_wildcard: fields[2] == "*",
        dow_wildcard: fields[4] == "*",
    })
}

impl CronSpec {
    fn matches_local(&self, parts: super::local_time::LocalParts) -> bool {
        if !self.months.contains(&parts.month)
            || !self.hours.contains(&parts.hour)
            || !self.minutes.contains(&parts.minute)
        {
            return false;
        }
        let dom_match = self.doms.contains(&parts.day);
        let dow_match = self.dows.contains(&weekday(parts.year, parts.month, parts.day));
        if self.dom_wildcard && self.dow_wildcard {
            true
        } else if self.dom_wildcard {
            dow_match
        } else if self.dow_wildcard {
            dom_match
        } else {
            dom_match || dow_match
        }
    }
}

/// 0 = 周日 .. 6 = 周六（Sakamoto 算法）。
fn weekday(year: i32, month: u32, day: u32) -> u32 {
    const T: [u32; 12] = [0, 3, 2, 5, 0, 3, 5, 1, 4, 6, 2, 4];
    let mut y = year;
    if month < 3 {
        y -= 1;
    }
    let m = month as usize;
    let day = day as i32;
    let index = T[(m - 1).min(11)];
    let value = y + y / 4 - y / 100 + y / 400 + index as i32 + day;
    (value.rem_euclid(7)) as u32
}

/// 返回严格晚于 `after_ms` 的下一个本地触发时刻（毫秒）。
pub fn next_cron_after(expression: &str, after_ms: i64) -> Option<i64> {
    next_cron_after_with(expression, after_ms, local_offset_at)
}

fn next_cron_after_with(
    expression: &str,
    after_ms: i64,
    offset_at: impl Fn(i64) -> i32,
) -> Option<i64> {
    let spec = parse_cron(expression).ok()?;
    let mut cursor = after_ms.div_euclid(60_000) * 60_000 + 60_000;
    let limit = 60 * 24 * 366;
    for _ in 0..limit {
        let parts = local_parts_with_offset(cursor, offset_at(cursor));
        if spec.matches_local(parts) {
            return Some(cursor);
        }
        cursor = cursor.saturating_add(60_000);
    }
    None
}

pub fn validate_cron(expression: &str) -> Result<(), String> {
    parse_cron(expression)?;
    if next_cron_after(expression, current_epoch_ms()).is_none() {
        return Err("当前时间之后的一年内没有可达的触发时间".to_owned());
    }
    Ok(())
}

/// 把本地 `YYYY-MM-DDTHH:MM` 文本转换为 epoch 毫秒，供触发样例时间解析。
pub fn parse_local_datetime(text: &str) -> Option<i64> {
    let trimmed = text.trim();
    let (date, time) = trimmed.split_once('T').or_else(|| trimmed.split_once(' '))?;
    let mut date_parts = date.split('-');
    let year: i32 = date_parts.next()?.parse().ok()?;
    let month: u32 = date_parts.next()?.parse().ok()?;
    let day: u32 = date_parts.next()?.parse().ok()?;
    let mut time_parts = time.split(':');
    let hour: u32 = time_parts.next()?.parse().ok()?;
    let minute: u32 = time_parts.next()?.parse().ok()?;
    local_to_epoch_ms(
        super::local_time::LocalParts {
            year,
            month,
            day,
            hour,
            minute,
        },
        None,
    )
}

/* ------------------------------------------------------------------ */
/* 条件求值                                                            */
/* ------------------------------------------------------------------ */

pub fn evaluate_condition_group(
    item: &V2ConditionGroup,
    field_values: &HashMap<String, Value>,
    field_map: &HashMap<String, (String, String)>,
) -> Result<bool, String> {
    if item.items.is_empty() {
        return Err("条件分支尚未配置判断项".to_owned());
    }
    let mut results = Vec::with_capacity(item.items.len());
    for child in &item.items {
        results.push(evaluate_condition_item(child, field_values, field_map)?);
    }
    if item.combinator == "any" {
        Ok(results.into_iter().any(|value| value))
    } else {
        Ok(results.into_iter().all(|value| value))
    }
}

fn evaluate_condition_item(
    item: &V2ConditionItem,
    field_values: &HashMap<String, Value>,
    field_map: &HashMap<String, (String, String)>,
) -> Result<bool, String> {
    if item.kind == "group" || !item.items.is_empty() {
        let nested = V2ConditionGroup {
            kind: item.kind.clone(),
            combinator: if item.combinator.is_empty() {
                "all".to_owned()
            } else {
                item.combinator.clone()
            },
            items: item.items.clone(),
        };
        return evaluate_condition_group(&nested, field_values, field_map);
    }
    let Some(field) = &item.field else {
        return Err("条件项尚未选择字段".to_owned());
    };
    let key = format!("{}::{}", field.node_id, field.field_id);
    let Some((field_name, field_type)) = field_map.get(&key) else {
        return Err(format!("条件引用的字段不存在：{key}"));
    };
    let Some(raw) = field_values.get(&key) else {
        return Err(format!(
            "上游节点 {0} 没有交付「{1}」字段，请检查输出设置",
            field.node_id, field_name
        ));
    };
    let raw_text = value_as_text(raw);
    let left_bool = raw
        .as_bool()
        .or_else(|| {
            raw_text
                .as_deref()
                .map(|text| matches!(text.trim(), "true" | "是" | "1"))
        });
    match item.operator.as_str() {
        "empty" => Ok(raw.is_null()
            || raw_text.as_deref().is_some_and(|text| text.is_empty())
            || raw.as_array().is_some_and(Vec::is_empty)),
        "not_empty" => Ok(!(raw.is_null()
            || raw_text.as_deref().is_some_and(|text| text.is_empty())
            || raw.as_array().is_some_and(Vec::is_empty))),
        "is_true" => Ok(left_bool.unwrap_or(false)),
        "is_false" => Ok(!left_bool.unwrap_or(true)),
        "contains" => match raw {
            Value::Array(items) => Ok(items
                .iter()
                .any(|entry| value_as_text(entry).as_deref() == Some(item.value.as_str()))),
            _ => Ok(raw_text.unwrap_or_default().contains(&item.value)),
        },
        "length_gt" | "length_lt" => {
            let target: usize = item
                .value
                .trim()
                .parse()
                .map_err(|_| "长度比较值必须是数字".to_owned())?;
            let length = match raw {
                Value::Array(items) => items.len(),
                _ => raw_text.unwrap_or_default().chars().count(),
            };
            Ok(if item.operator == "length_gt" {
                length > target
            } else {
                length < target
            })
        }
        "gt" | "gte" | "lt" | "lte" => {
            if *field_type == "number" {
                let left: f64 = raw
                    .as_f64()
                    .or_else(|| raw_text.as_deref().and_then(|text| text.parse().ok()))
                    .ok_or_else(|| format!("字段「{field_name}」不是数字"))?;
                let right: f64 = item
                    .value
                    .trim()
                    .parse()
                    .map_err(|_| format!("字段「{field_name}」的比较值不是数字"))?;
                Ok(match item.operator.as_str() {
                    "gt" => left > right,
                    "gte" => left >= right,
                    "lt" => left < right,
                    _ => left <= right,
                })
            } else {
                Err(format!("字段「{field_name}」不支持大小比较"))
            }
        }
        "eq" | "ne" => {
            let equal = if *field_type == "number" {
                let left: Option<f64> = raw
                    .as_f64()
                    .or_else(|| raw_text.as_deref().and_then(|text| text.parse().ok()));
                let right: Option<f64> = item.value.trim().parse().ok();
                left.is_some() && left == right
            } else if *field_type == "boolean" {
                let right = matches!(item.value.trim(), "true" | "是" | "1");
                left_bool.unwrap_or(false) == right
            } else {
                raw_text.unwrap_or_default() == item.value
            };
            Ok(if item.operator == "eq" { equal } else { !equal })
        }
        other => Err(format!("不支持的条件运算符：{other}")),
    }
}

fn value_as_text(value: &Value) -> Option<String> {
    match value {
        Value::String(text) => Some(text.clone()),
        Value::Number(number) => Some(number.to_string()),
        Value::Bool(flag) => Some(if *flag { "true" } else { "false" }.to_owned()),
        Value::Null => None,
        other => serde_json::to_string(other).ok(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::workflow::local_time::local_parts;

    #[test]
    fn cron_matches_weekday_and_range() {
        validate_cron("0 9 * * 1").expect("weekly cron");
        validate_cron("*/15 * * * *").expect("step cron");
        expect_invalid("61 * * * *");
        expect_invalid("0 9 * *");
        let next = next_cron_after("0 9 * * 1", 1_800_000_000_000).expect("next");
        let parts = local_parts(next).expect("parts");
        assert_eq!(parts.hour, 9);
        assert_eq!(parts.minute, 0);
        assert_eq!(weekday(parts.year, parts.month, parts.day), 1);
    }

    #[test]
    fn dst_spring_skips_nonexistent_minute_and_fall_repeats_local_minute() {
        fn utc_ms(year: i32, month: u32, day: u32, hour: u32, minute: u32) -> i64 {
            let days = super::super::local_time::days_from_civil_for_test(year, month, day);
            days * 86_400_000
                + i64::from(hour) * 3_600_000
                + i64::from(minute) * 60_000
        }
        let spring = utc_ms(2026, 3, 8, 7, 0);
        let fall = utc_ms(2026, 11, 1, 6, 0);
        let eastern = |epoch_ms: i64| {
            if epoch_ms >= spring && epoch_ms < fall {
                -240
            } else {
                -300
            }
        };
        // 春季 02:30 不存在：从 2026-03-08 00:00 EST 起，下一次应为 03-09 02:30 EDT。
        let start_spring = utc_ms(2026, 3, 8, 5, 0);
        let next = next_cron_after_with("30 2 * * *", start_spring, eastern).expect("next");
        let parts = local_parts_with_offset(next, eastern(next));
        assert_eq!((parts.day, parts.hour, parts.minute), (9, 2, 30));

        // 秋季 01:30 出现两次；严格晚于第一次时仍可得到第二次（运行时按本地分钟键去重）。
        let first = utc_ms(2026, 11, 1, 5, 30);
        let second = next_cron_after_with("30 1 * * *", first, eastern).expect("repeat");
        assert_eq!(second, utc_ms(2026, 11, 1, 6, 30));
        assert_eq!(
            local_parts_with_offset(first, eastern(first)),
            local_parts_with_offset(second, eastern(second))
        );
        let after_fall = next_cron_after_with("30 1 * * *", second, eastern).expect("next day");
        let parts = local_parts_with_offset(after_fall, eastern(after_fall));
        assert_eq!((parts.day, parts.hour, parts.minute), (2, 1, 30));
    }

    fn expect_invalid(expression: &str) {
        assert!(validate_cron(expression).is_err());
    }
}
