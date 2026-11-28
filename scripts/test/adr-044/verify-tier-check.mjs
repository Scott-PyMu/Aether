#!/usr/bin/env node
/**
 * ADR-044 I2 self-test for scripts/ci/tier-check.mjs.
 * Run: node scripts/test/adr-044/verify-tier-check.mjs
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const script = path.join(root, "scripts", "ci", "tier-check.mjs");

function run(files, statuses = {}) {
  const args = [script, "--files", files.join(",")];
  for (const [file, status] of Object.entries(statuses)) {
    args.push("--file-status", `${file}=${status}`);
  }
  const text = execFileSync(process.execPath, args, {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return JSON.parse(text);
}

function tierOf(files, statuses = {}) {
  return run(files, statuses).effectiveTier;
}

const cases = [
  ["event.rs is frozen", ["crates/aether-core/src/event.rs"], "L2"],
  ["store src is frozen", ["crates/aether-store/src/lib.rs"], "L2"],
  ["per-crate Cargo.toml is frozen", ["crates/aether-store/Cargo.toml"], "L2"],
  ["adapter framing is frozen", ["packages/adapter-sdk/src/framing.ts"], "L2"],
  ["electron preload is frozen", ["apps/desktop/electron/preload.ts"], "L2"],
  ["permission loop is frozen", ["crates/aether-control/src/permission.rs"], "L2"],
  ["workflow config is frozen", [".github/workflows/ci.yml"], "L2"],
  ["policy doc is frozen", ["docs/自动化开发流程.md"], "L2"],
  ["ADR is governance", ["docs/adr/ADR-045-test.md"], "L2"],
  ["AGENTS is governance", ["AGENTS.md"], "L2"],
  ["unknown path fails closed", ["unknown/thing.txt"], "L2"],
  ["case-insensitive frozen path", ["CRATES/AETHER-CORE/SRC/EVENT.RS"], "L2"],
  ["non-frozen UI is L1", ["apps/desktop/src/App.tsx"], "L1"],
  ["manifest data is L1", ["docs/qa/ui-feature-manifest.json"], "L1"],
  ["allowlist file is L1", ["docs/ops/l0-allowlist.json"], "L1"],
  ["README is L1", ["README.md"], "L1"],
  ["explicit L0 allowlist wins", ["crates/aether-core/src/ids.rs"], "L0"],
  ["added test file is L1", ["scripts/test/adr-044/new-case.mjs"], "L1", { "scripts/test/adr-044/new-case.mjs": "A" }],
  ["modified test file is L2", ["scripts/test/adr-044/new-case.mjs"], "L2", { "scripts/test/adr-044/new-case.mjs": "M" }],
  ["added UI test is L1", ["apps/desktop/src/App.test.tsx"], "L1", { "apps/desktop/src/App.test.tsx": "A" }],
  ["modified UI test is L2", ["apps/desktop/src/App.test.tsx"], "L2", { "apps/desktop/src/App.test.tsx": "M" }],
  ["added crate test is L1", ["crates/aether-store/tests/m10_04_import.rs"], "L1", { "crates/aether-store/tests/m10_04_import.rs": "A" }],
  ["modified crate test is L2", ["crates/aether-store/tests/m10_04_import.rs"], "L2", { "crates/aether-store/tests/m10_04_import.rs": "M" }],
  ["command manifest generator is L2", ["scripts/ci/command-manifest.mjs"], "L2"],
  ["adapter sdk index is L1", ["packages/adapter-sdk/src/index.ts"], "L1"],
  ["deletion is L2", ["apps/desktop/src/old.ts"], "L2", { "apps/desktop/src/old.ts": "D" }],
  ["mixed L0 + L1 => L1", ["crates/aether-core/src/ids.rs", "README.md"], "L1"],
  ["mixed L0 + L2 => L2", ["crates/aether-core/src/ids.rs", "crates/aether-core/src/event.rs"], "L2"],
];

const failures = [];
for (const [name, files, expected, statuses] of cases) {
  try {
    const actual = tierOf(files, statuses ?? {});
    assert.equal(actual, expected);
    console.log(`PASS  ${name}  ${actual}`);
  } catch (error) {
    failures.push(`${name}: expected ${expected}, got ${error.message}`);
    console.error(`FAIL  ${name}  ${error.message}`);
  }
}

if (failures.length > 0) {
  console.error(`\n[adr-044-tier] ${failures.length} failure(s):`);
  for (const failure of failures) console.error(` - ${failure}`);
  process.exitCode = 1;
} else {
  console.log(`\n[adr-044-tier] PASS ${cases.length}/${cases.length}`);
}
