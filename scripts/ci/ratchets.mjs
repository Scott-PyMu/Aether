#!/usr/bin/env node
/**
 * ADR-044 I3: static ratchets (ignore count, Rust/TS test declarations,
 * coverage floor). Runtime zero-test and per-crate coverage delta are I3b/I4.
 *
 * Usage:
 *   node scripts/ci/ratchets.mjs --check
 *   node scripts/ci/ratchets.mjs --update
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const pathOf = path.join(root, "docs", "ops", "ratchets.json");
const mode = process.argv.includes("--update") ? "update" : "check";

const zeroFiles = zeroTestFiles();
const current = {
  ignore_count: readJson("docs/qa/ignore-register.json")?.entries?.length ?? 0,
  rust_test_count: countRustTests(),
  ts_test_count: countTsTests(),
  zero_test_files: zeroFiles.length,
  coverage_min_lines: 70,
};
const baseline = existsSync(pathOf)
  ? JSON.parse(readFileSync(pathOf, "utf8"))
  : { schema: "aether.ratchets.v1", ...current };

if (mode === "update") {
  const output = {
    schema: "aether.ratchets.v1",
    policy: "ADR-044 / docs/自动化开发流程.md",
    updated_at: "2026-11-28",
    ...current,
  };
  writeFileSync(pathOf, `${JSON.stringify(output, null, 2)}\n`, "utf8");
  console.log(`[adr-044-ratchets] wrote ${JSON.stringify(current)}`);
  process.exit(0);
}

const failures = [];
if (current.ignore_count !== baseline.ignore_count) {
  failures.push(
    `ignore_count ${current.ignore_count} != baseline ${baseline.ignore_count}; new/removed ignores need review + --update`,
  );
}
if (current.rust_test_count < baseline.rust_test_count) {
  failures.push(
    `rust_test_count ${current.rust_test_count} < baseline ${baseline.rust_test_count}`,
  );
}
if (current.ts_test_count < baseline.ts_test_count) {
  failures.push(`ts_test_count ${current.ts_test_count} < baseline ${baseline.ts_test_count}`);
}
if (current.zero_test_files > 0) {
  failures.push(`zero-test files: ${zeroFiles.join(", ")}`);
}
const coverage = readCoverage();
if (coverage === null) {
  console.log("[adr-044-ratchets] NOTE coverage summary not found; coverage floor enforced by CI");
} else if (coverage < (baseline.coverage_min_lines ?? 70)) {
  failures.push(`coverage ${coverage}% < floor ${baseline.coverage_min_lines ?? 70}%`);
}

if (failures.length > 0) {
  console.error(`[adr-044-ratchets] ${failures.length} failure(s):`);
  for (const failure of failures) console.error(` - ${failure}`);
  process.exitCode = 1;
} else {
  console.log(
    `[adr-044-ratchets] PASS ignore=${current.ignore_count} rust=${current.rust_test_count} ts=${current.ts_test_count}`,
  );
}

function readJson(rel) {
  try {
    return JSON.parse(readFileSync(path.join(root, rel), "utf8"));
  } catch {
    return null;
  }
}

function countRustTests() {
  let count = 0;
  for (const file of walk(path.join(root, "crates"))) {
    if (!file.endsWith(".rs")) continue;
    const text = readFileSync(file, "utf8");
    count += (text.match(/^\s*#\[(?:tokio::)?test(?:\([^\]]*\))?\]/gm) ?? []).length;
  }
  return count;
}

function countTsTests() {
  let count = 0;
  const roots = [path.join(root, "apps"), path.join(root, "packages")];
  for (const base of roots) {
    for (const file of walk(base)) {
      if (!/\.(test|spec)\.(ts|tsx)$/.test(file)) continue;
      const text = readFileSync(file, "utf8");
      count += (text.match(/^\s*(?:it|test)(?:\.each)?\s*\(/gm) ?? []).length;
    }
  }
  return count;
}

function zeroTestFiles() {
  const result = [];
  for (const file of walk(path.join(root, "crates"))) {
    if (!/\/tests\/[^/]+\.rs$/.test(file.replace(/\\/g, "/"))) continue;
    const text = readFileSync(file, "utf8");
    const tests = (text.match(/^\s*#\[(?:tokio::)?test(?:\([^\]]*\))?\]/gm) ?? []).length;
    if (tests === 0) result.push(file.replace(/\\/g, "/").replace(`${root.replace(/\\/g, "/")}/`, ""));
  }
  return result;
}

function readCoverage() {
  const file = path.join(root, "coverage", "coverage-summary.json");
  if (!existsSync(file)) return null;
  try {
    const summary = JSON.parse(readFileSync(file, "utf8"));
    const pct = summary?.total?.lines?.pct;
    return typeof pct === "number" ? pct : null;
  } catch {
    return null;
  }
}

function walk(directory) {
  if (!existsSync(directory)) return [];
  const result = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) result.push(...walk(absolute));
    else result.push(absolute);
  }
  return result;
}
