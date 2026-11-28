#!/usr/bin/env node
/**
 * ADR-044 I2 manifest validator.
 * Run: node scripts/test/adr-044/verify-manifests.mjs
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const manifest = readJson("docs/qa/ui-feature-manifest.json");
const ignoreRegister = readJson("docs/qa/ignore-register.json");
const tierRules = readJson("docs/ops/tier-rules.json");
const l0Allowlist = readJson("docs/ops/l0-allowlist.json");
const expectedFlows = [
  "session_create",
  "session_send",
  "session_interrupt",
  "permission_allow",
  "permission_deny",
  "permission_timeout",
  "backup",
  "export",
  "audit",
  "pause_resume",
  "settings",
  "providers",
  "presets",
];

const failures = [];
function check(name, condition, detail = "") {
  if (condition) {
    console.log(`PASS  ${name}`);
  } else {
    failures.push(`${name}${detail ? `: ${detail}` : ""}`);
    console.error(`FAIL  ${name}${detail ? `: ${detail}` : ""}`);
  }
}

check("manifest schema", manifest.schema === "aether.ui-feature-manifest.v1");
check("anchor groups = 29", Array.isArray(manifest.anchor_groups) && manifest.anchor_groups.length === 29, `实际 ${manifest.anchor_groups?.length}`);
check("coverage anchor count", manifest.coverage?.anchor_group_count === 29);
check("coverage flow count", manifest.coverage?.e2e_flow_count === 13);
check("tier rules schema", tierRules.schema === "aether.tier-rules.v1");
check("l0 allowlist schema", l0Allowlist.schema === "aether.l0-allowlist.v1");
check("ignore register schema", ignoreRegister.schema === "aether.ignore-register.v1");
check("ignore register entries = 19", Array.isArray(ignoreRegister.entries) && ignoreRegister.entries.length === 19, `实际 ${ignoreRegister.entries?.length}`);

const anchorIds = new Set();
for (const anchor of manifest.anchor_groups ?? []) {
  check(`anchor ${anchor.id} unique`, !anchorIds.has(anchor.id));
  anchorIds.add(anchor.id);
  check(`anchor ${anchor.id} has testids`, Array.isArray(anchor.testids) && anchor.testids.length > 0);
  check(`anchor ${anchor.id} has owner_task`, typeof anchor.owner_task === "string" && anchor.owner_task.length > 0);
  check(`anchor ${anchor.id} has status`, ["implemented", "planned"].includes(anchor.status));
}

const featureIds = new Set();
const referencedAnchors = new Set();
const referencedFlows = new Set();
for (const feature of manifest.features ?? []) {
  check(`feature ${feature.id} unique`, !featureIds.has(feature.id));
  featureIds.add(feature.id);
  check(`feature ${feature.id} has anchors`, Array.isArray(feature.anchor_groups) && feature.anchor_groups.length > 0);
  check(`feature ${feature.id} has tests`, Array.isArray(feature.tests) && feature.tests.length > 0);
  for (const anchor of feature.anchor_groups ?? []) {
    check(`feature ${feature.id} references known anchor ${anchor}`, anchorIds.has(anchor));
    referencedAnchors.add(anchor);
  }
  for (const flow of feature.flows ?? []) {
    check(`feature ${feature.id} flow ${flow} known`, expectedFlows.includes(flow));
    referencedFlows.add(flow);
  }
  for (const testPath of feature.tests ?? []) {
    check(`feature ${feature.id} test exists ${testPath}`, existsSync(path.join(root, testPath)));
  }
}

for (const anchor of anchorIds) {
  check(`anchor ${anchor} referenced by a feature`, referencedAnchors.has(anchor));
}
for (const flow of expectedFlows) {
  check(`M9-12 flow ${flow} referenced`, referencedFlows.has(flow));
}

for (const entry of ignoreRegister.entries ?? []) {
  check(`ignore ${entry.id} has file`, typeof entry.file === "string" && entry.file.length > 0);
  check(`ignore ${entry.id} has line`, Number.isInteger(entry.line) && entry.line > 0);
  check(`ignore ${entry.id} has test`, typeof entry.test === "string" && entry.test.length > 0);
  check(`ignore ${entry.id} has owner`, typeof entry.owner === "string" && entry.owner.length > 0);
  check(`ignore ${entry.id} has expiry`, typeof entry.expires === "string" && entry.expires.length > 0);
  check(`ignore ${entry.id} has replacement`, typeof entry.replacement === "string" && entry.replacement.length > 0);
}

if (failures.length > 0) {
  console.error(`\n[adr-044-manifests] ${failures.length} failure(s):`);
  for (const failure of failures) console.error(` - ${failure}`);
  process.exitCode = 1;
} else {
  console.log(`\n[adr-044-manifests] PASS anchors=${anchorIds.size} features=${featureIds.size} ignores=${ignoreRegister.entries.length}`);
}

function readJson(rel) {
  return JSON.parse(readFileSync(path.join(root, rel), "utf8"));
}
