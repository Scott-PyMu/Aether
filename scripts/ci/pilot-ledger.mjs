#!/usr/bin/env node
/**
 * ADR-044 I6a: 20-task pilot ledger check.
 *
 * Usage:
 *   node scripts/ci/pilot-ledger.mjs --check
 *
 * Validates schema, unique task ids, 20 records, and required fields. It does
 * NOT require the metrics baseline to be complete; metrics_status records the
 * gap explicitly.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const fileArg = process.argv.indexOf("--file") >= 0 ? process.argv[process.argv.indexOf("--file") + 1] : null;
const file = fileArg ? path.resolve(root, fileArg) : path.join(root, "docs", "ops", "pilot-ledger.json");
if (!process.argv.includes("--check")) {
  console.error("usage: pilot-ledger.mjs --check [--file path]");
  process.exit(2);
}
const ledger = JSON.parse(readFileSync(file, "utf8"));
const failures = [];
if (ledger.schema !== "aether.pilot-ledger.v1") failures.push("schema must be aether.pilot-ledger.v1");
if (!Number.isInteger(ledger.target_tasks) || ledger.target_tasks < 1) failures.push("target_tasks must be a positive integer");
const entries = Array.isArray(ledger.entries) ? ledger.entries : [];
if (entries.length < (ledger.target_tasks ?? 20)) {
  failures.push(`entries ${entries.length} < target_tasks ${ledger.target_tasks}`);
}
const ids = new Set();
for (const [index, entry] of entries.entries()) {
  const label = entry.task_id ?? `#${index}`;
  for (const field of ["task_id", "date", "tier", "merge_commit", "notes"]) {
    if (!entry[field] || typeof entry[field] !== "string") failures.push(`${label}: missing ${field}`);
  }
  if (!["L0", "L1", "L2", "L3"].includes(entry.tier)) failures.push(`${label}: invalid tier ${entry.tier}`);
  if (ids.has(entry.task_id)) failures.push(`${label}: duplicate task_id`);
  ids.add(entry.task_id);
}
if (!["incomplete", "complete"].includes(ledger.metrics_status)) {
  failures.push("metrics_status must be incomplete|complete");
}
if (ledger.metrics_status === "complete") {
  const samples = ledger.baseline?.human_minutes?.samples;
  if (!Number.isInteger(samples) || samples < (ledger.target_tasks ?? 20)) {
    failures.push("metrics_status=complete requires human_minutes.samples >= target_tasks");
  }
}
if (failures.length > 0) {
  console.error(`[pilot-ledger] FAIL ${failures.length}:`);
  for (const failure of failures) console.error(` - ${failure}`);
  process.exit(1);
}
console.log(`[pilot-ledger] PASS entries=${entries.length} metrics_status=${ledger.metrics_status}`);
