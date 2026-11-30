#!/usr/bin/env node
/**
 * ADR-044 I3b self-test for scripts/ci/change-scope.mjs.
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const script = path.join(root, "scripts", "ci", "change-scope.mjs");

const cases = [
  ["docs only", ["docs/a.md", "README.md"], { docs_only: true, code: false, desktop: false }],
  ["code change", ["apps/desktop/src/App.tsx"], { docs_only: false, code: true, desktop: true }],
  ["adapter change", ["packages/adapter-codex/src/index.ts"], { adapters: true, code: true }],
  ["installer change", ["apps/desktop/electron/main.ts"], { installer: true, desktop: true }],
  ["bigdata change", ["crates/aether-store/src/lib.rs"], { bigdata: true, code: true }],
  ["protocol change", ["packages/protocol/src/types.ts"], { protocol: true, adapters: true, code: true }],
  ["i5 harness change", ["scripts/test/i5/adapter-smoke.mjs"], { adapters: true, code: true }],
  ["workflow change", [".github/workflows/ci.yml"], { workflows: true, code: true }],
  ["mixed docs+code", ["docs/a.md", "apps/desktop/src/App.tsx"], { docs_only: false, code: true }],
  ["empty", [], { docs_only: false, code: false }],
];

const failures = [];
for (const [name, files, expected] of cases) {
  const result = spawnSync(process.execPath, [script, "--files", files.join(",")], {
    cwd: root,
    encoding: "utf8",
  });
  if (result.status !== 0) {
    failures.push(`${name}: exit ${result.status}`);
    console.error(`FAIL  ${name}  exit=${result.status}`);
    console.error(result.stderr?.trim());
    continue;
  }
  const output = JSON.parse(result.stdout);
  const bad = Object.entries(expected).filter(([key, value]) => output[key] !== value);
  if (bad.length === 0) {
    console.log(`PASS  ${name}`);
  } else {
    failures.push(`${name}: ${bad.map(([key, value]) => `${key}=${output[key]} expected ${value}`).join(", ")}`);
    console.error(`FAIL  ${name}  ${bad.map(([key, value]) => `${key}=${output[key]} expected ${value}`).join(", ")}`);
  }
}

if (failures.length > 0) {
  process.exitCode = 1;
} else {
  console.log(`\n[adr-044-scope] PASS ${cases.length}/${cases.length}`);
}
