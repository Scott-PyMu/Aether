#!/usr/bin/env node
/**
 * ADR-044 I3d self-test for scripts/ci/coverage-delta.mjs.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import process from "node:process";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const script = path.join(root, "scripts", "ci", "coverage-delta.mjs");
const fixtures = path.join(root, "scripts", "test", "adr-044", "fixtures");
const report = path.join(fixtures, "coverage-report.json");
const baseline = path.join(fixtures, "coverage-baseline.json");
const temp = mkdtempSync(path.join(tmpdir(), "adr-044-coverage-"));

const cases = [
  ["no drop", ["crates/aether-core/src/lib.rs"], 0],
  ["drop beyond tolerance", ["crates/aether-app/src/lib.rs"], 1],
  ["no touched Rust crate", ["docs/readme.md"], 0],
  ["missing baseline crate", ["crates/aether-rpc/src/lib.rs"], 1],
];

const failures = [];
for (const [name, files, expected] of cases) {
  const result = spawnSync(
    process.execPath,
    [script, "--report", report, "--baseline", baseline, "--files", files.join(",")],
    { cwd: root, encoding: "utf8" },
  );
  const status = result.status ?? 1;
  if (status === expected) {
    console.log(`PASS  ${name}  exit=${status}`);
  } else {
    failures.push(`${name}: expected ${expected}, got ${status}`);
    console.error(`FAIL  ${name}  expected=${expected} got=${status}`);
    if (result.stdout) console.error(result.stdout.trim());
    if (result.stderr) console.error(result.stderr.trim());
  }
}

const toleranceResult = spawnSync(
  process.execPath,
  [
    script,
    "--report",
    report,
    "--baseline",
    baseline,
    "--files",
    "crates/aether-app/src/lib.rs",
    "--tolerance",
    "2",
  ],
  { cwd: root, encoding: "utf8" },
);
if ((toleranceResult.status ?? 1) === 0) {
  console.log("PASS  tolerance override  exit=0");
} else {
  failures.push(`tolerance override: expected 0, got ${toleranceResult.status}`);
  console.error("FAIL  tolerance override");
}

const updated = path.join(temp, "baseline.json");
const updateResult = spawnSync(
  process.execPath,
  [
    script,
    "--report",
    report,
    "--baseline",
    updated,
    "--update",
    "--source",
    "fixture-update",
  ],
  { cwd: root, encoding: "utf8" },
);
if ((updateResult.status ?? 1) === 0) {
  const output = JSON.parse(readFileSync(updated, "utf8"));
  const ok = output.crates["aether-core"]?.lines_percent === 80 && output.source === "fixture-update";
  if (ok) {
    console.log("PASS  update baseline");
  } else {
    failures.push("update baseline: unexpected values");
    console.error("FAIL  update baseline");
  }
} else {
  failures.push(`update baseline: exit ${updateResult.status}`);
  console.error("FAIL  update baseline");
}

const allowMissing = spawnSync(
  process.execPath,
  [
    script,
    "--report",
    report,
    "--baseline",
    path.join(temp, "does-not-exist.json"),
    "--files",
    "crates/aether-core/src/lib.rs",
    "--allow-missing-baseline",
  ],
  { cwd: root, encoding: "utf8" },
);
if ((allowMissing.status ?? 1) === 0) {
  console.log("PASS  allow missing baseline");
} else {
  failures.push(`allow missing baseline: exit ${allowMissing.status}`);
  console.error("FAIL  allow missing baseline");
}

rmSync(temp, { recursive: true, force: true });
if (failures.length > 0) {
  process.exitCode = 1;
} else {
  console.log(`\n[adr-044-coverage] PASS ${cases.length + 3}/${cases.length + 3}`);
}
