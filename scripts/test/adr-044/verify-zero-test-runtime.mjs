#!/usr/bin/env node
/**
 * ADR-044 I3c self-test for scripts/ci/zero-test-runtime.mjs.
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const script = path.join(root, "scripts", "ci", "zero-test-runtime.mjs");
const fixtures = path.join(root, "scripts", "test", "adr-044", "fixtures");
const emptyAllowlist = path.join(root, "docs", "ops", "zero-test-allowlist.json");
const okAllowlist = path.join(fixtures, "zero-test-allowlist-ok.json");
const expiredAllowlist = path.join(fixtures, "zero-test-allowlist-expired.json");
const zeroLog = path.join(fixtures, "zero-test-rust.log");
const cleanLog = path.join(fixtures, "zero-test-clean.log");
const doctestLog = path.join(fixtures, "zero-test-doctest-only.log");

const cases = [
  ["unexpected zero", ["--log", zeroLog, "--allowlist", emptyAllowlist], 1],
  ["allowlisted zero", ["--log", zeroLog, "--allowlist", okAllowlist], 0],
  ["clean", ["--log", cleanLog, "--allowlist", emptyAllowlist], 0],
  ["doctest only", ["--log", doctestLog, "--allowlist", emptyAllowlist], 0],
  ["expired allowlist", ["--log", zeroLog, "--allowlist", expiredAllowlist], 1],
  [
    "command mode catches zero",
    ["--command", `node ${path.join(fixtures, "zero-test-print.mjs")}`, "--allowlist", emptyAllowlist],
    1,
  ],
  [
    "command mode clean",
    ["--command", `node ${path.join(fixtures, "zero-test-print-clean.mjs")}`, "--allowlist", emptyAllowlist],
    0,
  ],
];

const failures = [];
for (const [name, args, expected] of cases) {
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: root,
    encoding: "utf8",
  });
  const status = result.status ?? 1;
  if (status === expected) {
    console.log(`PASS  ${name}  exit=${status}`);
  } else {
    failures.push(`${name}: expected exit ${expected}, got ${status}`);
    console.error(`FAIL  ${name}  expected=${expected} got=${status}`);
    if (result.stdout) console.error(result.stdout.trim());
    if (result.stderr) console.error(result.stderr.trim());
  }
}

if (failures.length > 0) {
  process.exitCode = 1;
} else {
  console.log(`\n[adr-044-zero] PASS ${cases.length}/${cases.length}`);
}
