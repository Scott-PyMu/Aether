#!/usr/bin/env node
// 核对 M10 增量契约与桌面组件、后端和协议生成物。
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { WORKFLOW_V2_COMMANDS } from "../../ci/command-manifest.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const failures = [];
const checks = [];

function fail(message) {
  failures.push(message);
}

function check(name, condition, detail = "") {
  checks.push({ name, ok: Boolean(condition), detail });
  if (!condition) fail(`${name}${detail ? `：${detail}` : ""}`);
}

function read(rel) {
  return readFileSync(path.join(root, rel), "utf8");
}

function mustExist(rel) {
  check(`存在 ${rel}`, existsSync(path.join(root, rel)));
}

function gitChanged(paths) {
  return execFileSync("git", ["-C", root, "status", "--porcelain", "--", ...paths], {
    encoding: "utf8",
  }).trim();
}

const registryPath = "scripts/test/m10-00/contracts.json";
mustExist(registryPath);
let registry = null;
try {
  registry = JSON.parse(read(registryPath));
} catch (error) {
  fail(`登记表 JSON 解析失败：${error.message}`);
}

if (registry) {
  const commands = registry.commands ?? [];
  const events = registry.events ?? [];
  const settings = registry.settings ?? [];
  const business = registry.business_codes ?? [];
  const migrations = registry.migrations ?? [];
  const anchors = registry.uiux_anchors ?? [];
  const adrs = registry.adrs ?? [];

  check("登记 ADR 数 = 8", adrs.length === 8, `实际 ${adrs.length}`);
  check("登记新命令数 = 24", commands.length === 24, `实际 ${commands.length}`);
  check("登记业务码数 = 26", business.length === 26, `实际 ${business.length}`);
  const errorCodes = JSON.parse(read("packages/protocol/src/error_codes.json"));
  const codesByName = new Map(errorCodes.business.map((entry) => [entry.code, entry.first_adr]));
  check("M10 业务码唯一", new Set(business.map((entry) => entry.code)).size === 26);
  for (const { code, adr } of business) {
    check(`业务码 ${code} 来源 ${adr}`, codesByName.get(code) === adr);
  }
  check("登记设置键数 = 2", settings.length === 2, `实际 ${settings.length}`);
  check("登记事件数 = 11", events.length === 11, `实际 ${events.length}`);
  check("登记迁移规划位 = 22", migrations.length === 22, `实际 ${migrations.length}`);
  check("登记锚点组 = 7", anchors.length === 7, `实际 ${anchors.length}`);
  const testids = anchors.flatMap((group) => group.testids ?? []);
  check("登记锚点 testid = 18", testids.length === 18, `实际 ${testids.length}`);
  check("M10 锚点唯一", new Set(testids).size === 18);
  for (const [index, { id, file }] of adrs.entries()) {
    check(`决策编号 ${id}`, id === `ADR-0${31 + index}` && file.startsWith(`docs/adr/${id}-`));
    mustExist(file);
  }
  check("登记含 subagent_result_get", commands.some((x) => x.name === "subagent_result_get"));
  check("登记含 session_has_children", business.some((x) => x.code === "session_has_children"));

  const byTask = new Map();
  for (const command of commands) {
    byTask.set(command.task, (byTask.get(command.task) ?? 0) + 1);
    check(`命令名 ${command.name} 唯一`, commands.filter((x) => x.name === command.name).length === 1);
    check(`命令 ${command.name} 有超时`, Number.isInteger(command.timeout_ms) && command.timeout_ms > 0);
    check(`命令 ${command.name} 有 ADR`, /^ADR-03[1-8]$/.test(command.adr));
  }
  check("M10-01 命令 +11", byTask.get("M10-01") === 11, `实际 ${byTask.get("M10-01")}`);
  check("M10-02 命令 +5", byTask.get("M10-02") === 5, `实际 ${byTask.get("M10-02")}`);
  check("M10-03 命令 +0", !byTask.has("M10-03"), `实际 ${byTask.get("M10-03") ?? 0}`);
  check("M10-04 命令 +4", byTask.get("M10-04") === 4, `实际 ${byTask.get("M10-04")}`);
  check("M10-05 命令 +3", byTask.get("M10-05") === 3, `实际 ${byTask.get("M10-05")}`);

  const eventSource = read("crates/aether-core/src/event.rs");
  for (const event of events) {
    check(`事件 ${event.type} 的序列化名称`, eventSource.includes(`#[serde(rename = "${event.type}")]`));
    check(
      `事件 ${event.type} 使用预留行`,
      event.type.startsWith("workflow.") || event.type.startsWith("subagent."),
    );
  }
  const settingsSource = read("apps/desktop/src/settings.ts");
  const dto = read("crates/aether-app/src/ipc/dto.rs");
  for (const setting of settings) {
    check(`前后端设置键 ${setting.key}`, settingsSource.includes(`"${setting.key}"`) && dto.includes(`"${setting.key}"`));
    check(`设置键 ${setting.key} 为 ui.*`, setting.key.startsWith("ui."));
    check(`设置键 ${setting.key} 有缺省`, typeof setting.default === "string" && setting.default.length > 0);
  }
}

const subagent = read("crates/aether-core/src/subagent.rs");
check("子会话摘要上限 512 字节", subagent.includes("SUBAGENT_SUMMARY_MAX_BYTES: usize = 512;"));
for (const mode of ["message_append", "origin_fork", "system_replace"]) {
  check(`子会话交付模式 ${mode}`, subagent.includes(`=> "${mode}"`));
}
const subagentMigration = read("migrations/0011_subagent_results.sql");
check("子会话结果表无冗余索引", !/ON\s+subagent_results\s*\(parent_session_id,\s*created_at\)/i.test(subagentMigration));
const daemonApi = read("crates/aether-daemon/src/api/mod.rs");
check("服务发现 token 格式回归", daemonApi.includes("token_is_64_hex_and_constant_time_compare_rejects_mismatch"));
check("Windows 信号处理", read("crates/aether-daemon/src/serve.rs").includes("tokio::signal::windows"));
mustExist("scripts/test/m9-11/smoke-macos.mjs");
const cargoToml = read("Cargo.toml");
check("Cargo rust-version = 1.89", /rust-version\s*=\s*"1\.89"/.test(cargoToml));

// 以组件和 Electron 页面为准，测试文件中的字符串不能满足锚点检查。
const ui = JSON.parse(read("docs/qa/ui-feature-manifest.json"));
function listTsxSources(relDir) {
  const absolute = path.join(root, relDir);
  const entries = readdirSync(absolute, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const rel = `${relDir}/${entry.name}`;
    if (entry.isDirectory()) {
      files.push(...listTsxSources(rel));
    } else if (entry.name.endsWith(".tsx") && !entry.name.endsWith(".test.tsx")) {
      files.push(rel);
    }
  }
  return files;
}
const components = listTsxSources("apps/desktop/src");
const pages = ["startup", "fatal", "keychain"].map((page) => `apps/desktop/electron/${page}/${page}.html`);
const implementedIds = new Set();
for (const file of [...components, ...pages]) {
  for (const match of read(file).matchAll(/\bdata-testid=["']([^"']+)["']/g)) {
    implementedIds.add(match[1]);
  }
}
check("界面锚点组 = 29", ui.anchor_groups.length === 29);
for (const group of ui.anchor_groups) {
  for (const id of group.testids) {
    check(`组件锚点 ${id}`, implementedIds.has(id));
  }
}
for (const feature of ui.features) {
  for (const id of feature.extra_testids ?? []) {
    check(`${feature.id} 补充锚点 ${id}`, implementedIds.has(id));
  }
}
for (const { task, testids } of registry?.uiux_anchors ?? []) {
  const group = ui.anchor_groups.find((entry) => entry.testids.includes(testids[0]));
  check(`${task} 组件组 ${testids[0]}`, group?.owner_task === task && testids.every((id) => group.testids.includes(id)));
}

// 数据契约（0001）
const migration = read("migrations/0001_init.sql");
check("数据契约 sessions.parent_session_id", /parent_session_id\s+TEXT\s+REFERENCES\s+sessions\(id\)/.test(migration));
for (const table of ["tasks", "workflows", "workflow_runs", "node_runs"]) {
  check(`数据契约表 ${table}`, new RegExp(`CREATE TABLE ${table}\\s*\\(`).test(migration));
}
check("数据契约 workflow_runs.workflow_id", migration.includes("workflow_id TEXT NOT NULL REFERENCES workflows(id)"));
check("数据契约 node_runs.attempt", migration.includes("attempt         INTEGER NOT NULL DEFAULT 1"));
check("数据契约 messages.content_parts", migration.includes("content_parts     TEXT"));

// 已发布迁移及协议生成物。
const frozenMigrations = [
  "migrations/0001_init.sql",
  "migrations/0002_unique_keys.sql",
  "migrations/0003_p0_ui_extensions.sql",
  "migrations/0004_permission_mode_and_rules.sql",
  "migrations/0005_audit_indexes.sql",
  "migrations/0006_runtime_enabled.sql",
  "migrations/0007_presets.sql",
  "migrations/0008_session_search_fts.sql",
  "migrations/0009_provider_endpoints.sql",
];
const changedMigrations = gitChanged(frozenMigrations);
check("0001–0009 迁移未被修改", changedMigrations === "", changedMigrations);

function runNodeCheck(label, script, mode) {
  try {
    execFileSync(process.execPath, [script, mode], {
      cwd: root,
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
      env: process.env,
    });
    check(label, true);
  } catch (error) {
    const stderr = String(error.stderr ?? "").trim().split(/\r?\n/).slice(0, 3).join(" ");
    check(label, false, stderr || String(error.message));
  }
}

runNodeCheck("command-manifest 生成物与生成器一致", "scripts/ci/command-manifest.mjs", "check");
runNodeCheck("error_codes 生成物与生成器一致", "scripts/ci/error-codes.mjs", "check");

const generatedManifest = JSON.parse(read("packages/protocol/src/command-manifest.json"));
const generatedCommands = (generatedManifest.commands ?? []).map((entry) => entry.name);
const dispatchSource = read("crates/aether-app/src/ipc/dispatch.rs");
const dispatchBlock = dispatchSource.match(/pub const COMMANDS: &\[&str\] = &\[([\s\S]*?)\n\];/);
if (!dispatchBlock) {
  check("解析 aether-app COMMANDS", false);
} else {
  const sourceCommands = [...dispatchBlock[1].matchAll(/"([^"]+)"/g)].map((match) => match[1]);
  check(
    "命令生成物顺序与 COMMANDS 一致",
    JSON.stringify(generatedCommands) === JSON.stringify(sourceCommands),
    `${generatedCommands.length} vs ${sourceCommands.length}`,
  );
}

const m9Manifest = JSON.parse(read("docs/M9-01-baseline/manifest.json"));
const m9BaselineCommands = (m9Manifest.commands ?? []).slice(0, 63);
check(
  "M9 前 63 条命令顺序/名称不变",
  JSON.stringify(generatedCommands.slice(0, 63)) === JSON.stringify(m9BaselineCommands),
  `实际 ${generatedCommands.length} 条`,
);
const registeredCommands = new Set((registry?.commands ?? []).map((entry) => entry.name));
check(
  "M10 的 24 条命令在第 64 至 87 位按顺序实现",
  JSON.stringify(generatedCommands.slice(63, 87)) === JSON.stringify([...registeredCommands]),
);
// ADR-045 至 ADR-048 追加的命令。
const ADR_045_COMMANDS = new Set([
  "workspace_ssh_probe",
  "ssh_server_list",
  "ssh_server_save",
  "ssh_server_delete",
  "ssh_server_workspace_add",
  "ssh_server_list_dir",
]);
const ADR_046_COMMANDS = new Set(["runtime_auth_login", "runtime_models_fetch"]);
const ADR_048_EXTENSION_COMMANDS = new Set([
  "extensions_snapshot",
  "plugin_install",
  "plugin_trust",
  "plugin_untrust",
  "plugin_enable",
  "plugin_disable",
  "plugin_update_prepare",
  "plugin_update_commit",
  "plugin_update_discard",
  "plugin_remove",
  "skill_import",
  "skill_trust",
  "skill_untrust",
  "skill_update",
  "skill_enable",
  "skill_disable",
  "skill_remove",
  "mcp_add",
  "mcp_trust",
  "mcp_untrust",
  "mcp_update",
  "mcp_test",
  "mcp_tools",
  "mcp_enable",
  "mcp_disable",
  "mcp_remove",
  "catalog_refresh",
]);
const ADR_047_COMMANDS = new Set([
  "bots_list",
  "bot_save",
  "bot_duplicate",
  "bot_delete",
  "bot_export",
  "bot_import_preview",
  "bot_import_confirm",
  "bot_memory_get",
  "bot_memory_update",
  "bot_memory_undo",
  "runtime_list_tools",
  "approval_list_pending",
  "approval_resolve",
  "bot_delegation_pending",
  "bot_delegation_confirm",
  "bot_memory_write_pending",
  "bot_memory_write_confirm",
]);
const WORKFLOW_V2_COMMAND_SET = new Set(WORKFLOW_V2_COMMANDS);
for (const command of generatedCommands.slice(63)) {
  if (
    ADR_045_COMMANDS.has(command) ||
    ADR_046_COMMANDS.has(command) ||
    ADR_047_COMMANDS.has(command) ||
    ADR_048_EXTENSION_COMMANDS.has(command) ||
    WORKFLOW_V2_COMMAND_SET.has(command)
  ) {
    continue;
  }
  check(`增量命令 ${command} 已在 M10-00 登记`, registeredCommands.has(command));
}

const typesSource = read("packages/protocol/src/types.ts");
for (const entry of generatedManifest.commands ?? []) {
  const dto = entry.params?.dto;
  if (typeof dto === "string") {
    check(`types.ts 覆盖 ${dto}`, typesSource.includes(`export type ${dto} =`));
  }
}

const clientSource = read("packages/protocol/src/client.ts");
const clientMethods = [...clientSource.matchAll(/async [a-zA-Z0-9]+<T = unknown>/g)].length;
check(
  "client.ts 命名方法数 = 命令数",
  clientMethods === generatedCommands.length,
  `${clientMethods} ≠ ${generatedCommands.length}`,
);
for (const entry of generatedManifest.commands ?? []) {
  const method = entry.name.replace(/_([a-z0-9])/g, (_, char) => char.toUpperCase());
  check(`client.ts 覆盖 ${method}`, clientSource.includes(`async ${method}<T = unknown>`));
}

// ---------- 输出 ----------
const passed = checks.filter((item) => item.ok).length;
console.log(`M10-00 校验：${passed}/${checks.length} 项通过`);
if (failures.length > 0) {
  console.error(`\n失败 ${failures.length} 项：`);
  for (const message of failures) console.error(` - ${message}`);
  process.exit(1);
}
console.log("M10-00 契约/迁移/锚点/生成物一致性：PASS");
