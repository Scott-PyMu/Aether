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
const matrixOnly = process.argv.includes("--matrix");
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
  check(manifest.counts.total === 141, `命令面必须 141（实际 ${manifest.counts.total}）`);
  check(codes.ipc.length === 32, `IPC 错误码必须 32（实际 ${codes.ipc.length}）`);
  check(codes.business.length === 50, `业务码必须 50（实际 ${codes.business.length}）`);
  for (const version of [1, 14, 15, 16]) {
    check(
      read("crates/aether-store/src/migration.rs").includes(`version: ${version},`),
      `迁移 ${version} 必须存在`,
    );
  }
  check(
    read("crates/aether-store/src/migration.rs").includes("version: 16,"),
    "M13-01/ADR-045 迁移 0016 已登记",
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

function task02() {
  includes("crates/aether-store/src/layout.rs", "RESTORE_JOURNAL_V2_NAME");
  includes("crates/aether-store/src/layout.rs", "restore-journal.v2.json");
  includes("crates/aether-store/src/restore_v2.rs", "pub struct RestoreJournalV2");
  includes("crates/aether-store/src/restore_v2.rs", "pub fn apply_pending_restore");
  includes("crates/aether-store/src/restore_v2.rs", "min_reader_app_version");
  includes("crates/aether-store/src/rollback.rs", "pub struct RollbackMarker");
  includes("crates/aether-store/src/rollback.rs", "pub fn rollback_generation");
  includes("crates/aether-store/src/rollback.rs", "pub fn release_rollback");
  includes("crates/aether-store/src/layout.rs", "UPGRADE_RECOVERY_NAME");
  includes("crates/aether-store/src/preflight.rs", "preflight_generation_no_recover");
  includes("crates/aether-store/src/import.rs", "post_preflight_import");
  includes("crates/aether-store/src/import.rs", "rollback_import_commit");
  includes("crates/aether-daemon/src/lib.rs", "--rollback-generation");
  includes("crates/aether-daemon/src/lib.rs", "--release-rollback");
  includes("crates/aether-daemon/src/maintenance.rs", "run_rollback_generation");
  includes("apps/desktop/electron/startup.ts", '"restore_failed"');
  includes("apps/desktop/electron/startup.ts", '"import_failed"');
  includes("apps/desktop/electron/startup.ts", '"rollback_active"');
  includes("apps/desktop/electron/fatal/fatal.js", "rollback_active");

  run(
    "cargo",
    [
      "test",
      "-p",
      "aether-store",
      "--test",
      "m13_02_restore_import",
      "-j",
      "1",
      "--",
      "--test-threads=1",
    ],
    "M13-02 restore v2",
  );
  run(
    "cargo",
    [
      "test",
      "-p",
      "aether-store",
      "--test",
      "m13_02_rollback",
      "-j",
      "1",
      "--",
      "--test-threads=1",
    ],
    "M13-02 rollback",
  );
  if (!matrixOnly) {
    run(
      "cargo",
      [
        "test",
        "-p",
        "aether-app",
        "--test",
        "m5_03_encrypted_backup",
        "-j",
        "1",
        "--",
        "--test-threads=1",
      ],
      "M13-02 encrypted backup restore",
    );
    run(
      "cargo",
      [
        "test",
        "-p",
        "aether-daemon",
        "--test",
        "m9_13_safe_mode_restore",
        "-j",
        "1",
        "--",
        "--test-threads=1",
      ],
      "M13-02 safe-mode restore",
    );
    run(
      "cargo",
      [
        "test",
        "-p",
        "aether-daemon",
        "--test",
        "m10_04_import",
        "-j",
        "1",
        "--",
        "--test-threads=1",
      ],
      "M13-02 import",
    );
  }
}

function task03() {
  includes("apps/desktop/electron/maintenance.ts", "readMaintenanceState");
  includes("apps/desktop/electron/maintenance.ts", "STATUS_STALE_MS");
  includes("apps/desktop/electron/maintenance.ts", "MAINTENANCE_HARD_TIMEOUT_MS");
  includes("apps/desktop/electron/startup.ts", "initializeWithMaintenanceBudget");
  includes("apps/desktop/electron/app.ts", "startMaintenancePolling");
  includes("apps/desktop/electron/fatal/fatal.js", "dataset.reason");
  includes("apps/desktop/electron/fatal/fatal.js", "rollback_active");
  includes(".github/workflows/ci.yml", "m13-upgrade-matrix");
  includes("docs/M13-02-证据.md", "M13-02");
  includes("docs/M13-03-证据.md", "M13-03");
  includes("docs/M13-03-发布清单.md", "ADR-042");

  run(
    "cargo",
    [
      "test",
      "-p",
      "aether-store",
      "--test",
      "m13_03_acceptance",
      "-j",
      "1",
      "--",
      "--test-threads=1",
    ],
    "M13-03 acceptance",
  );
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
    "M13-03 upgrade regression",
  );
  run(
    "cargo",
    [
      "test",
      "-p",
      "aether-store",
      "--test",
      "m13_02_restore_import",
      "-j",
      "1",
      "--",
      "--test-threads=1",
    ],
    "M13-03 restore regression",
  );
  run(
    "cargo",
    [
      "test",
      "-p",
      "aether-store",
      "--test",
      "m13_02_rollback",
      "-j",
      "1",
      "--",
      "--test-threads=1",
    ],
    "M13-03 rollback drill",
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
    "M13-03 daemon bootstrap",
  );
  if (!matrixOnly) {
    run(
      "pnpm",
      ["--filter", "@aether/desktop", "test", "--", "startup.test.ts", "maintenance.test.ts"],
      "M13-03 Electron maintenance/status",
    );
    run("node", ["scripts/test/verify-error-codes.mjs", "--business-set"], "M13-03 error codes");
    run("pnpm", ["--filter", "@aether/protocol", "check"], "M13-03 protocol check");
  }
}

if (task === "01" || task === "all") {
  contracts();
  task01();
}
if (task === "02" || task === "all") {
  contracts();
  task02();
}
if (task === "03" || task === "all") {
  contracts();
  task03();
}
if (!["01", "02", "03", "all"].includes(task)) {
  failures.push(`未知 M13 任务：${task}`);
}

if (failures.length > 0) {
  console.error("\n[m13] FAIL：");
  for (const failure of failures) console.error(`- ${failure}`);
  process.exit(1);
}
console.log(`\n[m13] PASS（task=${task}${staticOnly ? "，static" : ""}）`);
