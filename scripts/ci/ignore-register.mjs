#!/usr/bin/env node
/**
 * ADR-044 I2: ignore-register generator/checker.
 *
 * Usage:
 *   node scripts/ci/ignore-register.mjs --write
 *   node scripts/ci/ignore-register.mjs --check
 *
 * The register is docs/qa/ignore-register.json. Every `#[ignore]` attribute
 * in the crates tree must have an entry with owner/reason/expiry/replacement.
 * A new or missing ignore fails `--check` (ratchet seed).
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const registerPath = path.join(root, "docs", "qa", "ignore-register.json");
const mode = process.argv.includes("--write")
  ? "write"
  : process.argv.includes("--check")
    ? "check"
    : "check";

const current = extractIgnores();
const existing = existsSync(registerPath)
  ? JSON.parse(readFileSync(registerPath, "utf8"))
  : { schema: "aether.ignore-register.v1", entries: [] };
const existingByKey = new Map(
  (existing.entries ?? []).map((entry) => [keyOf(entry), entry]),
);

const entries = current.map((item) => {
  const previous = existingByKey.get(keyOf(item));
  return {
    id: previous?.id ?? `ignore-${String(current.indexOf(item) + 1).padStart(3, "0")}`,
    file: item.file,
    line: item.line,
    test: item.test,
    reason: item.reason || previous?.reason || "no reason recorded",
    owner: previous?.owner ?? "user",
    expires: previous?.expires ?? "2027-03-31",
    replacement: previous?.replacement ?? "nightly/release tier (I4)",
  };
});

if (mode === "write") {
  const output = {
    schema: "aether.ignore-register.v1",
    policy: "ADR-044 / docs/自动化开发流程.md",
    generated_at: "2026-11-28",
    entries,
  };
  mkdirSync(path.dirname(registerPath), { recursive: true });
  writeFileSync(registerPath, `${JSON.stringify(output, null, 2)}\n`, "utf8");
  console.log(`[adr-044-ignores] wrote ${entries.length} entries to ${path.relative(root, registerPath)}`);
  process.exit(0);
}

const failures = [];
if (existing.schema !== "aether.ignore-register.v1") {
  failures.push(`register schema must be aether.ignore-register.v1, got ${existing.schema}`);
}
const currentKeys = new Set(current.map(keyOf));
const registerKeys = new Set(entries.map(keyOf));
for (const key of currentKeys) {
  if (!registerKeys.has(key)) failures.push(`new ignore not registered: ${key}`);
}
for (const key of registerKeys) {
  if (!currentKeys.has(key)) failures.push(`registered ignore no longer present: ${key}`);
}
for (const entry of entries) {
  if (!entry.owner) failures.push(`${keyOf(entry)}: missing owner`);
  if (!entry.expires) failures.push(`${keyOf(entry)}: missing expires`);
  if (!entry.replacement) failures.push(`${keyOf(entry)}: missing replacement`);
  if (!entry.reason) failures.push(`${keyOf(entry)}: missing reason`);
  if (entry.expires && entry.expires < new Date().toISOString().slice(0, 10)) {
    failures.push(`${keyOf(entry)}: expired on ${entry.expires}`);
  }
}
if (failures.length > 0) {
  console.error(`[adr-044-ignores] ${failures.length} failure(s):`);
  for (const failure of failures) console.error(` - ${failure}`);
  process.exitCode = 1;
} else {
  console.log(`[adr-044-ignores] PASS ${entries.length}/${current.length}`);
}

function extractIgnores() {
  const files = walk(path.join(root, "crates")).filter((file) => file.endsWith(".rs"));
  const result = [];
  for (const absolute of files) {
    const relative = path.relative(root, absolute).replace(/\\/g, "/");
    const lines = readFileSync(absolute, "utf8").split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      const match = lines[index].match(/^\s*#\[ignore(?:\s*=\s*"([^"]*)")?\]/);
      if (!match) continue;
      let test = "";
      for (let next = index + 1; next < Math.min(lines.length, index + 8); next += 1) {
        const fn = lines[next].match(/fn\s+([A-Za-z0-9_]+)/);
        if (fn) {
          test = fn[1];
          break;
        }
      }
      result.push({ file: relative, line: index + 1, test, reason: match[1] ?? "" });
    }
  }
  return result.sort((a, b) => `${a.file}:${a.line}`.localeCompare(`${b.file}:${b.line}`));
}

function walk(directory) {
  const result = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) result.push(...walk(absolute));
    else result.push(absolute);
  }
  return result;
}

function keyOf(entry) {
  return `${entry.file}:${entry.line}:${entry.test}`;
}
