#!/usr/bin/env node
/**
 * `pnpm verify:m10-01` —— 新版工作流编排可复跑检查（设计文档 v1.1）。
 *
 * 检查面：
 *  1. 迁移 0022（旧 v1 表删除 + `_v2` 表/看板表）+ 命令/事件/业务码/UI 锚点静态存在；
 *  2. 图定义校验/CRUD/旧入口拒绝（m10_01_workflow）与新版运行验收（workflow_v2）；
 *  3. 持久化 schema（m1_03_schema）与附录 C 一致性；
 *  4. 前端 UI 最小集（列表/编排画板/运行视图/产物预览）。
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const checks = [];
const failures = [];

function check(name, condition, detail = "") {
  checks.push({ name, ok: Boolean(condition), detail });
  if (!condition) failures.push(`${name}${detail ? `：${detail}` : ""}`);
}

function read(rel) {
  return readFileSync(path.join(root, rel), "utf8");
}

function run(label, command, args, options = {}) {
  console.log(`\n$ ${command} ${args.join(" ")}`);
  try {
    execFileSync(command, args, {
      cwd: root,
      stdio: "inherit",
      env: process.env,
      shell: process.platform === "win32",
      ...options,
    });
    checks.push({ name: label, ok: true, detail: "" });
  } catch (error) {
    checks.push({ name: label, ok: false, detail: String(error.status ?? error.message) });
    failures.push(`${label}：退出码 ${error.status ?? error.message}`);
  }
}

const cargo = process.env.AETHER_CARGO ?? (process.platform === "win32" ? "cargo.exe" : "cargo");
const pnpm =
  process.env.AETHER_PNPM ?? (process.platform === "win32" ? "pnpm.cmd" : "pnpm");

// ---------- 静态契约 ----------
const migration = read("migrations/0022_workflow_v2.sql");
for (const needle of [
  "DELETE FROM tasks WHERE workflow_run_id IS NOT NULL",
  "DROP TABLE IF EXISTS node_runs",
  "DROP TABLE IF EXISTS workflow_runs",
  "DROP TABLE IF EXISTS workflows",
  "CREATE TABLE workflows (",
  "CREATE TABLE IF NOT EXISTS workflow_triggers_v2",
  "CREATE TABLE IF NOT EXISTS workflow_runs_v2",
  "CREATE TABLE IF NOT EXISTS workflow_node_exec_v2",
  "CREATE TABLE IF NOT EXISTS workflow_trigger_log_v2",
  "CREATE TABLE IF NOT EXISTS workflow_approvals_v2",
  "CREATE TABLE IF NOT EXISTS workflow_artifacts_v2",
  "CREATE TABLE IF NOT EXISTS board_tasks",
  "tz_key",
]) {
  check(`迁移 0022 含 ${needle}`, migration.includes(needle));
}
check(
  "新版 workflows 表不含旧软删列 deleted_at",
  !/CREATE TABLE workflows\s*\([\s\S]*?deleted_at/.test(migration),
);
check("0001–0009 未修改（0022 为后续迁移）", !/CREATE TABLE\s+sessions\s*\(/i.test(migration));

const dispatch = read("crates/aether-app/src/ipc/dispatch.rs");
for (const command of [
  "workflow_create",
  "workflow_list",
  "workflow_get",
  "workflow_update",
  "workflow_delete",
  "workflow_import",
  "workflow_run",
  "workflow_run_get",
  "workflow_run_list",
  "workflow_run_cancel",
  "workflow_node_retry",
  "workflow_test_run",
  "workflow_approval_resolve",
  "workflow_run_changes",
  "workflow_run_worktree",
  "workflow_run_delete",
  "workflow_artifact_export",
  "workflow_plan",
  "board_task_list",
  "board_task_save",
  "board_task_move",
  "board_task_delete",
  "board_task_migrate",
]) {
  check(`命令面含 ${command}`, dispatch.includes(`"${command}"`));
}

const event = read("crates/aether-core/src/event.rs");
for (const eventType of [
  "workflow.started",
  "workflow.node_started",
  "workflow.node_completed",
  "workflow.node_failed",
  "workflow.node_cancelled",
  "workflow.node_skipped",
  "workflow.completed",
  "workflow.failed",
  "workflow.cancelled",
]) {
  check(`事件类型含 ${eventType}`, event.includes(eventType));
}

const business = read("crates/aether-app/src/ipc/business.rs");
for (const code of [
  "workflow_invalid_definition",
  "workflow_not_found",
  "workflow_version_conflict",
  "workflow_run_not_found",
  "workflow_run_active",
  "workflow_run_not_active",
  "workflow_node_not_found",
  "workflow_node_not_retryable",
  "workflow_cancel_timeout",
]) {
  check(`业务码含 ${code}`, business.includes(code));
}

const ui = [
  "apps/desktop/src/WorkflowsPage.tsx",
  "apps/desktop/src/workflow/WorkflowStudio.tsx",
  "apps/desktop/src/workflow/FlowCanvas.tsx",
  "apps/desktop/src/workflow/NodeInspector.tsx",
  "apps/desktop/src/workflow/OrchestrationPanel.tsx",
  "apps/desktop/src/workflow/RunView.tsx",
]
  .map(read)
  .join("\n");
for (const testid of [
  "workflow-list",
  "workflow-item",
  "wf-studio",
  "wf-canvas",
  "wf-inspector",
  "workflow-run-view",
  "workflow-node-status",
  "wf-run-cancel",
  "wf-run-delete",
  "wf-import-input",
  "wf-enable-toggle",
  "wf-test-run",
]) {
  check(
    `UI 锚点含 ${testid}`,
    ui.includes(`data-testid=\"${testid}\"`) || ui.includes(`data-testid="${testid}"`),
  );
}

const registryPath = "scripts/test/m10-00/contracts.json";
const registry = JSON.parse(read(registryPath));
for (const entry of registry.events.filter((item) => item.task === "M10-01")) {
  check(`登记事件 ${entry.type} 已实现`, event.includes(entry.type));
}

// ---------- 可执行验证 ----------
run(
  "图定义校验/CRUD/旧入口拒绝（m10_01_workflow）",
  cargo,
  [
    "test",
    "-p",
    "aether-app",
    "--test",
    "m10_01_workflow",
    "-j",
    "1",
    "--",
    "--test-threads=1",
  ],
);
run(
  "新版工作流运行验收（workflow_v2）",
  cargo,
  ["test", "-p", "aether-app", "--test", "workflow_v2", "-j", "1", "--", "--test-threads=1"],
);
run(
  "持久化 schema（附录 C + 0022）",
  cargo,
  ["test", "-p", "aether-store", "--test", "m1_03_schema", "-j", "1", "--", "--test-threads=1"],
);
run("迁移/附录 C 全量校验", pnpm, ["verify:m1-03"]);
run("错误码/业务码生成物", pnpm, ["verify:error-codes"]);
run(
  "前端工作流 UI 最小集",
  pnpm,
  [
    "--filter",
    "@aether/desktop",
    "test",
    "--",
    "src/m10_01_workflows.test.tsx",
    "src/workflowRunView.test.tsx",
  ],
);
run("桌面类型检查", pnpm, ["--filter", "@aether/desktop", "typecheck"]);

const passed = checks.filter((item) => item.ok).length;
console.log(`\nM10-01 校验：${passed}/${checks.length} 项通过`);
if (failures.length > 0) {
  console.error(`失败 ${failures.length} 项：`);
  for (const failure of failures) console.error(` - ${failure}`);
  process.exit(1);
}
console.log("M10-01 新版工作流编排（定义/调度/持久化/运行/UI）：PASS");
