/**
 * M13 / ADR-042 v0.7 验证脚本（M13-01；M13-02/03 在本脚本后续扩展）。
 *
 * 用法：
 *   node scripts/test/m13/verify-m13.mjs 01          # 静态 + 任务测试
 *   node scripts/test/m13/verify-m13.mjs 01 --static # 仅静态断言
 *   node scripts/test/m13/verify-m13.mjs all         # 当前支持 01
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const root = process.cwd();
const task = (process.argv[2] ?? "01").padStart(2, "0");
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
  process.stdout.write(`\n[m13] $ ${command} ${args.join(" ")}\n`);
  try {
    execFileSync(executable, launchArgs, { cwd: root, stdio: "inherit" });
  } catch {
    failures.push(`命令失败（${label}）：${command} ${args.join(" ")}`);
  }
}

function contracts() {
  const manifest = JSON.parse(read("packages/protocol/src/command-manifest.json"));
  const codes = JSON.parse(read("packages/protocol/src/error_codes.json"));
  check(manifest.counts.total === 87, `命令面必须 87（实际 ${manifest.counts.total}）`);
  check(codes.ipc.length === 32, `IPC 错误码必须 32（实际 ${codes.ipc.length}）`);
  check(codes.business.length === 35, `业务码必须 35（实际 ${codes.business.length}）`);
  for (const version of [1, 14, 15]) {
    check(
      read("crates/aether-store/src/migration.rs").includes(`version: ${version},`),
      `迁移 ${version} 必须存在`,
    );
  }
  check(
    !read("crates/aether-store/src/migration.rs").includes("version: 16,"),
    "M13-01 不得新增迁移 0016",
  );
}

function task01() {
  const upgrade = "crates/aether-store/src/upgrade.rs";
  includes(upgrade, "pub const MIN_SUPPORTED_SCHEMA: i64 = 14");
  includes(upgrade, "pub const MAX_UPGRADE_ATTEMPTS: u32 = 3");
  includes(upgrade, "pub enum SchemaPolicy");
  includes(upgrade, "pub fn detect_upgrade_state");
  includes(upgrade, "pub fn verify_generation_dir");
  includes(upgrade, "pub fn boot_prepare");
  includes(upgrade, "pub fn recover_upgrade_journal");
  includes(upgrade, "pub fn run_upgrade");
  includes(upgrade, "UPGRADE_JOURNAL_FILE");
  includes(upgrade, "UPGRADE_STATUS_FILE");
  includes(upgrade, "VACUUM INTO");
  includes(upgrade, "open_deferred_check");
  includes(upgrade, "foreign_key_check");
  includes("crates/aether-store/src/layout.rs", "UPGRADE_JOURNAL_NAME");
  includes("crates/aether-store/src/layout.rs", "upgrade-journal.json");
  includes("crates/aether-store/src/layout.rs", "upgrade-status.json");
  includes("crates/aether-store/src/layout.rs", "PRE_UPGRADE_PREFIX");
  includes("crates/aether-daemon/src/bootstrap.rs", "MigrationFailed");
  includes("crates/aether-daemon/src/bootstrap.rs", "retry_upgrade");
  includes("crates/aether-daemon/src/lib.rs", "--retry-upgrade");
  includes("crates/aether-app/src/upgrade_control.rs", '"system.upgrade"');
  includes("apps/desktop/electron/startup.ts", '"upgrade_failed"');
  includes("apps/desktop/electron/startup.ts", '"schema_too_old"');
  includes("apps/desktop/electron/startup.ts", '"schema_too_new"');
  excludes("crates/aether-store/src/upgrade.rs", "TEST_FLOOR_SCHEMA", "release 不得含测试 floor");
  excludes("crates/aether-daemon/src/bootstrap.rs", "TEST_FLOOR_SCHEMA");

  run(
    "cargo",
    [
      "test",
      "-p",
      "aether-store",
      "--test",
      "m13_01_upgrade",
      "-j",
      "1",
      "--",
      "--test-threads=1",
    ],
    "M13-01 store upgrade",
  );
  run(
    "cargo",
    ["test", "-p", "aether-store", "--lib", "upgrade", "-j", "1", "--", "--test-threads=1"],
    "M13-01 store upgrade unit",
  );
  run(
    "cargo",
    [
      "test",
      "-p",
      "aether-daemon",
      "--test",
      "m13_01_bootstrap",
      "-j",
      "1",
      "--",
      "--test-threads=1",
    ],
    "M13-01 daemon bootstrap",
  );
  run(
    "cargo",
    ["test", "-p", "aether-app", "--lib", "upgrade_control", "-j", "1", "--", "--test-threads=1"],
    "M13-01 upgrade audit",
  );
  run(
    "cargo",
    [
      "test",
      "-p",
      "aether-app",
      "--test",
      "m13_01_upgrade_audit",
      "-j",
      "1",
      "--",
      "--test-threads=1",
    ],
    "M13-01 upgrade audit integration",
  );
  run("pnpm", ["--filter", "@aether/desktop", "test", "--", "startup.test.ts"], "M13-01 startup mapping");
  run("node", ["scripts/test/verify-error-codes.mjs", "--business-set"], "M13-01 error codes");
  run("pnpm", ["--filter", "@aether/protocol", "check"], "M13-01 protocol check");
}

if (task === "01" || task === "all") {
  contracts();
  task01();
} else {
  failures.push(`M13-${task} 验证尚未实现（M13-02/03 待办）`);
}

if (failures.length > 0) {
  console.error("\n[m13] FAIL：");
  for (const failure of failures) console.error(`- ${failure}`);
  process.exit(1);
}
console.log(`\n[m13] PASS（task=${task}${staticOnly ? "，static" : ""}）`);
