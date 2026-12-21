#!/usr/bin/env node
/**
 * `pnpm verify:m10-13` —— P2 收口 / G13 证据汇总门禁（M10-13 DoD-1～DoD-10）。
 *
 * 默认检查静态证据 + 已归档的 P0/P1 复跑结果；`--run-gates` 额外串行执行
 * `verify:m10-09/10/11/14`、`verify:m10-14:level1/:level2`。
 *
 * 用法：
 *   node scripts/test/m10-13/verify-m10-13.mjs [--run-gates]
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { pnpmCommand } from "../lib/exec.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const runGates = process.argv.includes("--run-gates");
const failures = [];
const checks = [];

function check(name, ok, detail = "") {
  checks.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `：${detail}` : ""}`);
  if (!ok) failures.push(name);
}

const read = (rel) => readFileSync(path.join(root, rel), "utf8");
const json = (rel) => JSON.parse(read(rel));
const exists = (rel) => existsSync(path.join(root, rel));
const pnpm = pnpmCommand();

/** 证据路径支持 `*` 通配（如 dist-out/m9-11-smoke-test-*.json）。 */
function evidenceExists(rel) {
  if (!rel.includes("*")) return exists(rel);
  const directory = path.dirname(rel);
  const pattern = path.basename(rel);
  const regex = new RegExp(
    `^${pattern
      .split("*")
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join(".*")}$`,
  );
  return (
    existsSync(path.join(root, directory)) &&
    readdirSync(path.join(root, directory)).some((name) => regex.test(name))
  );
}

function run(label, command, args, options = {}) {
  console.log(`\n$ ${[command, ...args].join(" ")}`);
  const result = spawnSync(command, args, {
    cwd: root,
    stdio: "inherit",
    shell: process.platform === "win32" && /\.(cmd|bat)$/i.test(command),
    env: {
      ...process.env,
      CARGO_BUILD_JOBS: process.env.CARGO_BUILD_JOBS ?? "1",
      CARGO_PROFILE_TEST_DEBUG: process.env.CARGO_PROFILE_TEST_DEBUG ?? "0",
      CARGO_PROFILE_TEST_CODEGEN_UNITS: process.env.CARGO_PROFILE_TEST_CODEGEN_UNITS ?? "1",
      CARGO_INCREMENTAL: process.env.CARGO_INCREMENTAL ?? "0",
      ...(options.env ?? {}),
    },
    timeout: options.timeout ?? 60 * 60 * 1000,
  });
  check(label, result.status === 0, result.status === null ? String(result.error?.message ?? "") : `exit=${result.status}`);
}

// 根据可执行入口核对 M10 任务覆盖。
const scripts = json("package.json").scripts;
const expectedTasks = [
  "M10-00",
  "M10-01",
  "M10-02",
  "M10-03",
  "M10-04",
  "M10-05",
  "M10-06",
  "M10-07",
  "M10-08",
  "M10-09",
  "M10-10",
  "M10-11",
  "M10-13",
  "M10-14",
];
for (const task of expectedTasks) {
  const name = task.toLowerCase();
  const file = `scripts/test/${name}/verify-${name}.mjs`;
  check(`${task} 验证入口`, scripts[`verify:${name}`] === `node ${file}` && exists(file));
}
check("M10-12 保留", !Object.hasOwn(scripts, "verify:m10-12"));
check("T15 补充证据存在", exists("docs/M10-10-补充证据.md"));
check("M10-10 补充分册 metrics", exists("docs/M10-10-补充-metrics.json"));
check("M10-08 报告归档 metrics", exists("docs/M10-08-metrics.json"));
check("M10-08 并行 quick_check 产物", exists("docs/M10-08-quick-check-parallel.json"));
check("M10-13 G13 报告存在", exists("docs/M10-Gate-G13-报告.md"));

// ADR 与运行时基线
check("ADR-039 存在", exists("docs/adr/ADR-039-m10-event-sharding-and-startup-optimization.md"));
check("ADR-040 存在", exists("docs/adr/ADR-040-selective-shard-startup-check.md"));

const baseline = json("docs/M9-01-baseline/manifest.json");
check("M9-01 基线 commands=139", baseline.counts?.commands === 139, String(baseline.counts?.commands));
check("M9-01 基线 daemon=135 / shell=4", baseline.counts?.daemon === 135 && baseline.counts?.shell === 4);
check("M9-01 基线业务码=50", baseline.counts?.business_codes === 50);
check("M9-01 基线设置键=14", baseline.counts?.settings_keys === 14);
check("M9-01 基线迁移=21", baseline.counts?.migrations === 21);
const manifest = json("packages/protocol/src/command-manifest.json");
check("命令面 139", (manifest.commands ?? manifest).length === 139);
const errorCodes = json("packages/protocol/src/error_codes.json");
check("IpcErrorCode 32", errorCodes.ipc?.length === 32);
check("业务码 50", errorCodes.business?.length === 50);
const migrations = readdirSync(path.join(root, "migrations")).filter((name) => /^\d{4}_.*\.sql$/.test(name));
check("迁移计数 21", migrations.length === 21, String(migrations.length));
check("0014 存在且 0015 不存在", migrations.includes("0014_session_shard.sql") && !migrations.includes("0015_session_shard.sql"));

// ── 3. M10-03 发布门（DoD-5） ──────────────────────────────────────────────
const releaseGate = read("docs/M10-13-发布门.md");
for (const marker of ["消费者清单", "升级计划", "旧 v1", "新 v2", "发布说明", "contract_version", "full_coverage"]) {
  check(`发布门含「${marker}」`, releaseGate.includes(marker));
}
check("发布门引用 health-contract-regression", releaseGate.includes("health-contract-regression.mjs"));
check("发布门引用 verify:m10-03", releaseGate.includes("verify:m10-03"));
check("发布门引用 verify:api-schema", releaseGate.includes("verify:api-schema"));

// ── 4. P0/P1 复跑证据（DoD-6） ─────────────────────────────────────────────
const p0p1 = json("docs/M10-13-p0-p1.json");
const entries = p0p1.entries ?? [];
const ids = new Set(entries.map((entry) => entry.id));
for (let index = 1; index <= 15; index += 1) {
  const id = `T${index}`;
  const covered = index === 5 ? ids.has("T5a") && ids.has("T5b") : ids.has(id);
  check(`P0 复跑覆盖 ${id}`, covered);
}
for (const id of ["P1-三运行时一致性", "P1-加密备份恢复", "P1-规则误配率", "M1-08", "M4-05"]) {
  check(`复跑覆盖 ${id}`, ids.has(id));
}
for (const entry of entries) {
  check(
    `${entry.id} 状态`,
    entry.status === "passed" || (entry.status === "ci-pass" && typeof entry.ci_run === "string"),
    `${entry.status ?? "缺失"}`,
  );
  const evidencePaths = String(entry.evidence ?? "")
    .split(";")
    .map((item) => item.trim().split("#")[0].split("\\").join("/"))
    .filter(Boolean);
  check(`${entry.id} 有证据`, evidencePaths.length > 0);
  for (const rel of evidencePaths) {
    check(`${entry.id} 证据存在 ${rel}`, evidenceExists(rel));
  }
}
const t15 = entries.find((entry) => entry.id === "T15");
check("T15 使用 CI Coverage gate", t15?.status === "ci-pass" && t15?.ci_run === "44332199127");

// 仅核对发布时采集的九份机器可读结果。
const metrics = read("scripts/test/m10-13/metrics.sha256").trim().split(/\r?\n/);
const seen = new Set();
for (const line of metrics) {
  const [expected, file] = line.split("  ");
  if (!file || !exists(file)) {
    check(`指标文件存在 ${file}`, false);
    continue;
  }
  seen.add(file);
  const actual = createHash("sha256").update(readFileSync(path.join(root, file))).digest("hex");
  check(`指标哈希 ${file}`, actual === expected);
}
check("发布指标覆盖 9 个文件", seen.size === 9 && metrics.length === 9);

// G13 设备与签核
const deviceProbePath = "docs/M10-14-device-probe.json";
check("M10-14 设备探针存在", exists(deviceProbePath));
if (exists(deviceProbePath)) {
  const probe = json(deviceProbePath);
  check("M10-14 设备探针 passed", probe.passed === true);
  check(
    "M10-14 记录 NVMe BusType",
    (probe.physical_disks ?? []).some(
      (disk) => String(disk.BusType ?? "").toLowerCase() === "nvme",
    ),
  );
  check(
    "M10-14 覆盖 nvme/8",
    probe.override?.device === "nvme" &&
      probe.override?.concurrency === 8 &&
      probe.override?.source === "env:device",
  );
}
check("M10-14 冷缓存证据存在", exists("docs/M10-14-cold-cache.json"));

const g13 = read("docs/M10-Gate-G13-报告.md");
check("G13 区分 startupCheckCompletedAt", g13.includes("startupCheckCompletedAt"));
check("G13 区分 fullCoverageCheckCompletedAt", g13.includes("fullCoverageCheckCompletedAt"));
check("G13 含 SATA SSD 边界", g13.includes("SATA SSD"));
check("G13 含 HDD 边界", g13.includes("HDD"));
check(
  "G13 签核状态（conditional_pass 或待签核）",
  (g13.includes("conditional_pass") && g13.includes("2026-11-19")) ||
    (g13.includes("独立签核") && (g13.includes("待") || g13.includes("未签核"))),
);

// 可执行门禁
run("verify:m10-00（契约/生成物/迁移）", pnpm.command, [...pnpm.prefix, "verify:m10-00"], { timeout: 20 * 60 * 1000 });
run("verify:m9-13（P0/P1 映射/回归/覆盖率/平台）", pnpm.command, [...pnpm.prefix, "verify:m9-13"], { timeout: 20 * 60 * 1000 });
run("verify:m9-14（M9 G8 保持）", pnpm.command, [...pnpm.prefix, "verify:m9-14"], { timeout: 20 * 60 * 1000 });
run("verify:m10-03（HTTP/WS/CLI 发布门）", pnpm.command, [...pnpm.prefix, "verify:m10-03"], { timeout: 30 * 60 * 1000 });
run("verify:api-schema（OpenAPI diff=0）", pnpm.command, [...pnpm.prefix, "verify:api-schema"], { timeout: 20 * 60 * 1000 });
run("外部消费者（Node fetch/WS）", process.execPath, ["scripts/test/m10-03/external-client.mjs"], { timeout: 10 * 60 * 1000 });
run("health v2 旧 v1/新 v2 回归", process.execPath, ["scripts/test/m10-13/health-contract-regression.mjs"], { timeout: 10 * 60 * 1000 });

if (runGates) {
  run("verify:m10-09", pnpm.command, [...pnpm.prefix, "verify:m10-09"], { timeout: 60 * 60 * 1000 });
  run("verify:m10-10（ADR-039 基线）", pnpm.command, [...pnpm.prefix, "verify:m10-10"], { timeout: 20 * 60 * 1000 });
  run("verify:m10-11", pnpm.command, [...pnpm.prefix, "verify:m10-11"], { timeout: 60 * 60 * 1000 });
  run("verify:m10-14", pnpm.command, [...pnpm.prefix, "verify:m10-14"], { timeout: 60 * 60 * 1000 });
  run("verify:m10-14:level1", pnpm.command, [...pnpm.prefix, "verify:m10-14:level1"], { timeout: 30 * 60 * 1000 });
  run("verify:m10-14:level2", pnpm.command, [...pnpm.prefix, "verify:m10-14:level2"], { timeout: 30 * 60 * 1000 });
} else {
  console.log("NOTE  未传 --run-gates：跳过 m10-09/10/11/14 门禁串行复跑（证据已单独归档）");
}

const passed = checks.filter((item) => item.ok).length;
console.log(`\n[m10-13] 检查=${checks.length} 通过=${passed} 失败=${failures.length}`);
if (failures.length > 0) {
  console.error("[m10-13] FAIL：");
  for (const name of failures) console.error(` - ${name}`);
  process.exit(1);
}
console.log("AETHER_M10_13 PASS");
