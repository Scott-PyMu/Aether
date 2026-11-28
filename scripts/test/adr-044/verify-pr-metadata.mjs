#!/usr/bin/env node
/**
 * ADR-044 I3 self-test for scripts/ci/pr-metadata.mjs.
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const script = path.join(root, "scripts", "ci", "pr-metadata.mjs");
const body = [
  "Tier: L2",
  "Task: ADR-044-I3",
  "Verification: pnpm verify:adr-044",
  "Impact: CI only",
  "Rollback: revert commit",
  "No-skip: no new ignores",
  "Attestation: docs/evidence/ADR-044-I3/verifier-attestation.json",
].join("\n");

const cases = [
  [
    "valid PR",
    ["--title", "L2: ADR-044-I3 add gate", "--body", body, "--branch", "agent/adr-044-i3-gate"],
    0,
  ],
  [
    "invalid title",
    ["--title", "add gate", "--body", body, "--branch", "agent/adr-044-i3-gate"],
    1,
  ],
  [
    "missing sections",
    ["--title", "L2: ADR-044-I3 add gate", "--body", "Tier: L2", "--branch", "agent/adr-044-i3-gate"],
    1,
  ],
  [
    "invalid branch",
    ["--title", "L2: ADR-044-I3 add gate", "--body", body, "--branch", "main"],
    1,
  ],
  ["non-PR allow missing", ["--allow-missing"], 0],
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
  console.log(`\n[adr-044-pr] PASS ${cases.length}/${cases.length}`);
}
