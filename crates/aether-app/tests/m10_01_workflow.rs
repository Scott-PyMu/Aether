//! M10-01 新版编排回归（设计 v1.1）：v2 图结构校验、CRUD/版本冲突、旧版入口移除。
//! 旧版 v1 执行引擎、运行表与手动运行路径已删除；完整执行语义见 workflow_v2 系列回归。
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::sync::Arc;

use aether_app::ipc::backend::NotImplementedBackend;
use aether_app::ipc::dto::*;
use aether_app::ipc::{BusinessCode, IpcBackend};
use aether_app::workflow::graph::parse_and_validate_graph;
use aether_app::workflow::v2_graph::enable_issues;
use aether_app::workflow::WorkflowControlBackend;
use aether_control::SystemClock;
use aether_store::{ReadPool, StoreRuntime, WriteQueue, WriteQueueConfig};
use serde_json::{json, Value};
use tempfile::TempDir;

struct Harness {
    _dir: TempDir,
    _slot: StoreRuntime,
    reads: ReadPool,
    write: WriteQueue,
}

async fn harness() -> Harness {
    let dir = tempfile::Builder::new()
        .prefix("aether-m10-01-v2-")
        .tempdir()
        .unwrap();
    let slot = StoreRuntime::open(
        dir.path().join("aether.db"),
        WriteQueueConfig::default(),
        &tokio::runtime::Handle::current(),
    )
    .unwrap();
    let reads = slot.reads().clone();
    let write = slot.queue().clone();
    Harness {
        _dir: dir,
        _slot: slot,
        reads,
        write,
    }
}

fn pos() -> Value {
    json!({"x": 0, "y": 0})
}

fn valid_v2_definition() -> Value {
    json!({
        "schema_version": 2,
        "name": "weekly-v2",
        "description": "draft",
        "workspace_id": null,
        "concurrency": "serial",
        "enabled": false,
        "nodes": [
            {
                "id": "t1", "type": "trigger", "title": "每周一",
                "position": pos(),
                "trigger": {"kind": "schedule", "expression": "0 9 * * 1"}
            },
            {
                "id": "b1", "type": "bot", "title": "写作 BOT",
                "position": pos(),
                "bot_id": "01J0000000000000000000000B",
                "bot_name": "写作 BOT",
                "placeholder": false,
                "allow_workflow": true,
                "fields": [{"id": "f1", "name": "材料齐全", "type": "boolean", "description": ""}]
            },
            {
                "id": "o1", "type": "output", "title": "交付",
                "position": pos(),
                "deliverables": [{"edge_id": "e2", "name": "周报 PDF"}]
            }
        ],
        "edges": [
            {"id": "e1", "from_node": "t1", "from_port": "out", "to_node": "b1", "to_port": "in", "artifact": "触发信息"},
            {"id": "e2", "from_node": "b1", "from_port": "out", "to_node": "o1", "to_port": "in", "artifact": "周报 PDF"}
        ],
        "layout": {"version": 1}
    })
}

#[test]
fn definition_validation_rejects_and_accepts() {
    let valid = valid_v2_definition();
    let parsed = parse_and_validate_graph(&valid).expect("合法 v2 图");
    assert_eq!(parsed.name, "weekly-v2");
    assert!(enable_issues(&valid).is_empty());

    // 旧版 schema_version=1 不再被识别/接受。
    let legacy = json!({
        "schema_version": 1,
        "name": "legacy",
        "nodes": [{"id": "t1", "type": "task", "title": "旧节点"}],
        "edges": []
    });
    let error = parse_and_validate_graph(&legacy).expect_err("旧版定义必须拒绝");
    assert!(error.issues.iter().any(|issue| issue.code == "schema_version"));

    // 重复节点 id / 悬空端点 / 未知节点类型整批拒绝并定位。
    let mut duplicate = valid.clone();
    duplicate["nodes"][1]["id"] = json!("t1");
    let error = parse_and_validate_graph(&duplicate).expect_err("重复节点");
    assert!(error
        .issues
        .iter()
        .any(|issue| issue.code == "duplicate_node_id" && issue.path.contains("/id")));

    let mut dangling = valid.clone();
    dangling["edges"][1]["to_node"] = json!("missing");
    let error = parse_and_validate_graph(&dangling).expect_err("悬空端点");
    assert!(error
        .issues
        .iter()
        .any(|issue| issue.code == "dangling_edge" && issue.path.contains("to_node")));

    let mut early_release = valid.clone();
    early_release["nodes"].as_array_mut().unwrap().push(json!({
        "id": "j1", "type": "join", "title": "汇聚", "position": pos(), "mode": "any"
    }));
    let error = parse_and_validate_graph(&early_release).expect_err("提前放行配置拒绝");
    assert!(error
        .issues
        .iter()
        .any(|issue| issue.code == "join_early_release_unsupported"));

    // 外层非法环结构可作草稿保存，但执行/启用门槛必须拦截并给出原因。
    let mut cyclic = valid.clone();
    let mut extra_bot = valid["nodes"][1].clone();
    extra_bot["id"] = json!("b2");
    extra_bot["title"] = json!("第二 BOT");
    cyclic["nodes"].as_array_mut().unwrap().push(extra_bot);
    cyclic["edges"] = json!([
        {"id": "e1", "from_node": "t1", "from_port": "out", "to_node": "b1", "to_port": "in", "artifact": "触发信息"},
        {"id": "e2", "from_node": "b2", "from_port": "out", "to_node": "o1", "to_port": "in", "artifact": "周报 PDF"},
        {"id": "e3", "from_node": "b1", "from_port": "out", "to_node": "b2", "to_port": "in", "artifact": "初稿"},
        {"id": "e4", "from_node": "b2", "from_port": "out", "to_node": "b1", "to_port": "in", "artifact": "回退"}
    ]);
    parse_and_validate_graph(&cyclic).expect("结构可保存草稿");
    assert!(enable_issues(&cyclic).iter().any(|issue| issue.contains("环")));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn workflow_v2_graph_roundtrip_and_manual_run_guard() {
    let harness = harness().await;
    let backend = WorkflowControlBackend::new(
        Arc::new(NotImplementedBackend),
        harness.reads.clone(),
        harness.write.clone(),
        Arc::new(SystemClock),
        tokio::runtime::Handle::current(),
    );

    // 旧版 v1 定义拒绝创建/更新。
    let legacy = json!({
        "schema_version": 1,
        "name": "legacy",
        "nodes": [{"id": "t1", "type": "task", "title": "旧节点"}],
        "edges": []
    });
    let error = backend
        .workflow_create(&WorkflowCreateRequest {
            name: "旧流程".to_owned(),
            description: None,
            definition: legacy,
            is_template: Some(false),
        })
        .expect_err("旧版定义必须拒绝");
    assert_eq!(error.business_code(), Some(BusinessCode::WorkflowInvalidDefinition));

    let v2_definition = valid_v2_definition();
    let created = backend
        .workflow_create(&WorkflowCreateRequest {
            name: "weekly-v2".to_owned(),
            description: Some("draft".to_owned()),
            definition: v2_definition.clone(),
            is_template: Some(false),
        })
        .unwrap();
    let workflow_id = created["workflow_id"].as_str().unwrap().to_owned();
    let got = backend
        .workflow_get(&WorkflowIdRequest {
            workflow_id: workflow_id.clone(),
        })
        .unwrap();
    assert_eq!(got["definition"]["schema_version"], json!(2));
    assert_eq!(got["definition"]["enabled"], json!(false));

    let mut next_definition = v2_definition.clone();
    next_definition["enabled"] = json!(false);
    let updated = backend
        .workflow_update(&WorkflowUpdateRequest {
            workflow_id: workflow_id.clone(),
            expected_version: 1,
            name: None,
            description: None,
            definition: Some(next_definition.clone()),
            is_template: None,
        })
        .unwrap();
    assert_eq!(updated["version"], json!(2));
    let stale = backend
        .workflow_update(&WorkflowUpdateRequest {
            workflow_id: workflow_id.clone(),
            expected_version: 1,
            name: Some("stale".to_owned()),
            description: None,
            definition: None,
            is_template: None,
        })
        .expect_err("过期版本保存应冲突");
    assert_eq!(
        stale.business_code(),
        Some(BusinessCode::WorkflowVersionConflict)
    );

    // 旧手动运行入口与旧节点重试入口对新版图一律拒绝。
    let manual = backend
        .workflow_run(&WorkflowRunRequest {
            workflow_id: workflow_id.clone(),
            session_id: "01J0000000000000000000000I".to_owned(),
            input: None,
            priority: None,
        })
        .expect_err("手动正式运行入口必须拒绝");
    assert!(manual.message.contains("不支持手动正式运行"));
    let retry = backend
        .workflow_node_retry(&WorkflowNodeRetryRequest {
            workflow_run_id: "01J0000000000000000000000R".to_owned(),
            node_id: "b1".to_owned(),
            reset_downstream: None,
        })
        .expect_err("节点重试入口必须拒绝");
    assert_eq!(
        retry.business_code(),
        Some(BusinessCode::WorkflowNodeNotRetryable)
    );

    // 硬删除后定义与派生数据均不存在（无软删除）。
    let deleted = backend
        .workflow_delete(&WorkflowDeleteRequest {
            workflow_id: workflow_id.clone(),
            force: Some(false),
        })
        .unwrap();
    assert_eq!(deleted["deleted"], json!(true));
    assert!(backend
        .workflow_get(&WorkflowIdRequest {
            workflow_id: workflow_id.clone(),
        })
        .is_err());
    let listed = backend
        .workflow_list(&WorkflowListRequest {
            limit: None,
            offset: None,
            include_templates: None,
        })
        .unwrap();
    assert_eq!(listed["total"], json!(0));
}
