/**
 * M12 / ADR-043 v0.2 验证脚本（按任务可单独执行）。
 *
 * 用法：
 *   node scripts/test/m12/verify-m12.mjs 01          # 静态 + 任务测试
 *   node scripts/test/m12/verify-m12.mjs 01 --static # 仅静态断言
 *   node scripts/test/m12/verify-m12.mjs all         # 全量 M12（静态 + 任务测试）
 *
 * 说明：所有断言均对应 M12-01～M12-07 DoD；测试命令使用仓库约定低内存参数。
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";

const root = process.cwd();
const task = (process.argv[2] ?? "all").padStart(2, "0");
const staticOnly = process.argv.includes("--static");
const failures = [];

function read(path) {
  return readFileSync(`${root}/${path}`, "utf8");
}

function check(condition, message) {
  if (!condition) failures.push(message);
}

function includes(path, needle, label) {
  check(read(path).includes(needle), `${label ?? path} 缺少：${needle}`);
}

function excludes(path, needle, label) {
  check(!read(path).includes(needle), `${label ?? path} 不应包含：${needle}`);
}

function run(command, args, label) {
  if (staticOnly) return;
  const isWindows = process.platform === "win32";
  const executable = isWindows && command === "pnpm" ? (process.env.ComSpec ?? "cmd.exe") : command;
  const launchArgs =
    isWindows && command === "pnpm"
      ? ["/d", "/s", "/c", ["pnpm", ...args].join(" ")]
      : args;
  process.stdout.write(`\n[m12] $ ${command} ${args.join(" ")}\n`);
  try {
    execFileSync(executable, launchArgs, { cwd: root, stdio: "inherit" });
  } catch {
    failures.push(`命令失败（${label}）：${command} ${args.join(" ")}`);
  }
}

function task01() {
  const lifecycle = "crates/aether-control/src/lifecycle.rs";
  includes(lifecycle, "pub const IDLE_CAP_MS: i64 = 30 * 60 * 1000");
  includes(lifecycle, 'pub const RUN_NO_PROGRESS_CODE: &str = "run_no_progress"');
  includes(lifecycle, "open_tool_calls");
  includes(lifecycle, "draining");
  includes(lifecycle, "run.no_progress_timeout");
  excludes(lifecycle, "pub const RUN_STREAM_TIMEOUT_MS", "120s 常量必须删除");
  const executor = "crates/aether-app/src/adapter_executor.rs";
  excludes(executor, "RUN_EXECUTOR_TIMEOUT", "core executor 30min wait 必须删除");
  includes(executor, "wait_run_outcome_forever");
  const dto = "crates/aether-app/src/ipc/dto.rs";
  includes(dto, "#[specta(skip)]", "session.send.timeout_ms 不得进入生成物");
  const types = "packages/protocol/src/types.ts";
  const sendBlock = read(types).match(/export type SessionSendRequest = \{[\s\S]*?\n\};/)?.[0] ?? "";
  check(!sendBlock.includes("timeout_ms"), "SessionSendRequest 不得含 timeout_ms");
  run("cargo", ["test", "-p", "aether-control", "--test", "m2_01_lifecycle", "-j", "1", "--", "--test-threads=1"], "M12-01 liveness");
  run("cargo", ["test", "-p", "aether-control", "--test", "m10_07_scheduler", "-j", "1", "--", "--test-threads=1"], "M12-01 scheduler");
}

function task02() {
  const event = "crates/aether-core/src/event.rs";
  includes(event, "ToolOutputDelta");
  includes(event, "pub const MVP: [Self; 21]");
  includes(event, "pub const RESERVED: [Self; 11]");
  includes(event, "ReasoningFidelity");
  includes(event, "reasoning_ref");
  includes(event, "output_preview");
  const control = "crates/aether-control/src/normalizer.rs";
  includes(control, "tool.output_delta");
  const baseline = "docs/M9-01-baseline/contract/event_payloads.json";
  const payloads = JSON.parse(read(baseline));
  check(payloads.types.length === 32, `M9-01 baseline event payload 必须 32（实际 ${payloads.types.length}）`);
  check(payloads.types.filter((item) => item.mvp).length === 21, "M9-01 baseline MVP 必须 21");
  run("cargo", ["test", "-p", "aether-core", "--test", "m1_02_contract", "-j", "1", "--", "--test-threads=1"], "M12-02 core contract");
  run("cargo", ["test", "-p", "aether-control", "--lib", "-j", "1", "--", "--test-threads=1"], "M12-02 normalizer/pipeline");
  run("node", ["scripts/test/verify-m9-01-baseline.mjs"], "M12-02 M9-01 baseline");
}

function task03() {
  const adapters = [
    "packages/adapter-claude-code/src/claude-adapter.ts",
    "packages/adapter-codex/src/codex-adapter.ts",
    "packages/adapter-dsh/src/dsh-adapter.ts",
  ];
  for (const path of adapters) {
    includes(path, "DEFAULT_RUN_TIMEOUT_MS = 0", `${path} runTimeoutMs=0`);
    includes(path, "reasoning_delta", `${path} reasoning 能力`);
    includes(path, "tool_output_delta", `${path} tool output 能力`);
    includes(path, "answer_complete", `${path} answer-complete 能力`);
  }
  includes("packages/adapter-sdk/src/artifacts.ts", "ARTIFACT_MAX_BYTES");
  includes("packages/adapter-sdk/src/artifacts.ts", "STAGING_REF_PREFIX");
  run("pnpm", ["--filter", "@aether/adapter-sdk", "test"], "M12-03 sdk");
  run("pnpm", ["--filter", "@aether/adapter-claude-code", "test"], "M12-03 claude");
  run("pnpm", ["--filter", "@aether/adapter-codex", "test"], "M12-03 codex");
  run("pnpm", ["--filter", "@aether/adapter-dsh", "test"], "M12-03 dsh");
}

function task04() {
  const store = "crates/aether-app/src/artifact_store.rs";
  includes(store, "ARTIFACT_MAX_BYTES: u64 = 64 * 1024 * 1024");
  includes(store, "ARTIFACT_TTL_MS: i64 = 30 * 24 * 60 * 60 * 1000");
  includes(store, "redact");
  includes(store, "remove_session_files");
  includes("crates/aether-store/src/archive.rs", "message.reasoning_delta");
  includes("crates/aether-store/src/archive.rs", "tool.output_delta");
  const retention = read("crates/aether-store/src/archive.rs").match(/RETENTION_EVENT_TYPES: \[&str; 5\]/);
  check(Boolean(retention), "retention 白名单必须 5 类（reasoning/tool output）");
  const backup = read("crates/aether-app/src/backup_control.rs");
  check(!backup.includes("artifacts"), "备份不得包含 artifacts 目录");
  const diagnostics = read("crates/aether-app/src/diagnostics_control.rs");
  check(!diagnostics.includes("artifacts/"), "诊断包不得包含 artifacts 目录");
  run("cargo", ["test", "-p", "aether-app", "--lib", "artifact_store", "-j", "1", "--", "--test-threads=1"], "M12-04 artifact store");
  run("cargo", ["test", "-p", "aether-app", "--lib", "adapter_executor", "-j", "1", "--", "--test-threads=1"], "M12-04 ingest redaction");
}

function task05() {
  for (const path of [
    "apps/desktop/src/ReasoningBlock.tsx",
    "apps/desktop/src/ToolCallCard.tsx",
    "apps/desktop/src/m12_05_liveness.test.tsx",
  ]) {
    check(existsSync(`${root}/${path}`), `缺少 UI 文件：${path}`);
  }
  includes("apps/desktop/src/sessionProjection.ts", "message.reasoning_delta");
  includes("apps/desktop/src/sessionProjection.ts", "tool.output_delta");
  includes("apps/desktop/src/TopBar.tsx", "data-idle-state");
  includes("apps/desktop/src/TopBar.tsx", "data-answer-complete");
  includes("apps/desktop/src/i18n/locales/zh-CN.json", "session.idle.warn");
  includes("apps/desktop/src/i18n/locales/en-US.json", "session.idle.warn");
  run("pnpm", ["--filter", "@aether/desktop", "test", "--", "src/m12_05_liveness.test.tsx", "src/sessionProjection.test.ts"], "M12-05 UI");
}

function task06() {
  const core = read("crates/aether-core/src/subagent.rs");
  check(!core.includes("SUBAGENT_TIMEOUT_MAX_MS"), "必须删除 SUBAGENT_TIMEOUT_MAX_MS");
  check(core.includes("SUBAGENT_TIMEOUT_DEFAULT_MS: i64 = 0"), "子 Agent 默认超时必须为 0");
  const sdk = read("packages/adapter-sdk/src/subagent.ts");
  check(!sdk.includes("7_200_000"), "SDK 子 Agent 2h 上限必须删除");
  includes("crates/aether-control/src/lifecycle.rs", "subagent_active");
  includes("crates/aether-control/tests/m2_01_lifecycle.rs", "parent_run_pauses_idle_timer_while_subagent_active");
  run("cargo", ["test", "-p", "aether-control", "--test", "m2_01_lifecycle", "parent_run_pauses", "-j", "1", "--", "--test-threads=1"], "M12-06 parent pause");
  run("cargo", ["test", "-p", "aether-app", "--test", "m10_02_subagent", "-j", "1", "--", "--test-threads=1"], "M12-06 subagent");
}

function task07() {
  const manifest = JSON.parse(read("packages/protocol/src/command-manifest.json"));
  check(manifest.commands?.length === 141 || manifest.entries?.length === 141, "命令面必须 141");
  const errors = JSON.parse(read("packages/protocol/src/error_codes.json"));
  check(errors.ipc?.length === 32 || errors.codes?.filter((item) => item.kind === "ipc").length === 32, "IPC 错误码必须 32");
  const business = errors.business ?? errors.business_codes ?? [];
  check(business.length === 50, "business_code 必须 50");
  const migrations = readdirSync(`${root}/migrations`).filter((name) => name.endsWith(".sql"));
  check(migrations.length === 21, `迁移必须 0001–0021（实际 ${migrations.length}）`);
  run("cargo", ["test", "--workspace", "-j", "1", "--", "--test-threads=1"], "M12-07 cargo test");
  run("cargo", ["clippy", "--workspace", "--all-targets", "--", "-D", "warnings"], "M12-07 clippy");
  run("pnpm", ["verify:error-codes"], "M12-07 error codes");
  run("node", ["scripts/test/verify-m9-01-baseline.mjs"], "M12-07 baseline");
}

const tasks = { "01": task01, "02": task02, "03": task03, "04": task04, "05": task05, "06": task06, "07": task07 };
const selected = task === "all" ? Object.keys(tasks) : [task];
for (const key of selected) {
  const runner = tasks[key];
  if (!runner) {
    failures.push(`未知任务：${key}`);
    continue;
  }
  console.log(`\n[m12] ===== M12-${key} =====`);
  runner();
}

if (failures.length > 0) {
  console.error(`\n[m12] FAIL（${failures.length}）：`);
  for (const failure of failures) console.error(`- ${failure}`);
  process.exit(1);
}
console.log(`\n[m12] PASS（task=${task}${staticOnly ? " / static" : ""}）`);
