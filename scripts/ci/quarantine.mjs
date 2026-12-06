#!/usr/bin/env node
/**
 * ADR-044 I8a: quarantine registry check.
 *
 * Usage:
 *   node scripts/ci/quarantine.mjs --check
 *
 * Every entry needs id/owner/expiry/reason. Expired entries fail. Empty is valid.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const fileArg = process.argv.indexOf("--file") >= 0 ? process.argv[process.argv.indexOf("--file") + 1] : null;
const file = fileArg ? path.resolve(root, fileArg) : path.join(root, "docs", "ops", "quarantine.json");
const mode = process.argv.includes("--check") ? "check" : "";
if (mode !== "check") {
  console.error("usage: quarantine.mjs --check [--file path]");
  process.exit(2);
}
if (!existsSync(file)) {
  console.error("[quarantine] missing docs/ops/quarantine.json");
  process.exit(1);
}
const registry = JSON.parse(readFileSync(file, "utf8"));
const failures = [];
if (registry.schema !== "aether.quarantine.v1") failures.push("schema must be aether.quarantine.v1");
if (!Array.isArray(registry.entries)) failures.push("entries must be an array");
const today = new Date().toISOString().slice(0, 10);
const ids = new Set();
for (const [index, entry] of (registry.entries ?? []).entries()) {
  const label = entry.id ?? `#${index}`;
  if (!entry.id || typeof entry.id !== "string") failures.push(`${label}: missing id`);
  else if (ids.has(entry.id)) failures.push(`${label}: duplicate id`);
  else ids.add(entry.id);
  if (!entry.owner || typeof entry.owner !== "string") failures.push(`${label}: missing owner`);
  if (!entry.reason || typeof entry.reason !== "string") failures.push(`${label}: missing reason`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(entry.expiry ?? ""))) {
    failures.push(`${label}: expiry must be YYYY-MM-DD`);
  } else if (entry.expiry < today) {
    failures.push(`${label}: expired (${entry.expiry})`);
  }
}
if (failures.length > 0) {
  console.error(`[quarantine] FAIL ${failures.length}:`);
  for (const failure of failures) console.error(` - ${failure}`);
  process.exit(1);
}
console.log(`[quarantine] PASS entries=${(registry.entries ?? []).length}`);
