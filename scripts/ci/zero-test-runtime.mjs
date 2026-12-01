#!/usr/bin/env node
/**
 * ADR-044 I3c: runtime zero-test detector for cargo test output.
 *
 * Usage:
 *   node scripts/ci/zero-test-runtime.mjs --command "cargo test --workspace -j 1"
 *   node scripts/ci/zero-test-runtime.mjs --log path/to/test.log
 *   node scripts/ci/zero-test-runtime.mjs --log fixture.log --allowlist fixture.json
 *
 * Any target that reports "running 0 tests" fails unless it is a Doc-tests
 * target or explicitly allowlisted in docs/ops/zero-test-allowlist.json with
 * owner/reason/expiry. This is fail-closed: an unparsed output also fails.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const logPath = getArg("--log", "");
const command = getArg("--command", "");
const allowlistPath = getArg("--allowlist", "docs/ops/zero-test-allowlist.json");
const allowlist = readAllowlist(allowlistPath);
const today = new Date().toISOString().slice(0, 10);

let text = "";
let commandStatus = 0;
if (logPath) {
  text = readFileSync(path.resolve(root, logPath), "utf8");
} else if (command) {
  const mergedCommand = /2>&1/.test(command) ? command : `${command} 2>&1`;
  const result = spawnSync(mergedCommand, {
    cwd: root,
    shell: true,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  commandStatus = result.status ?? 1;
  text = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  process.stdout.write(result.stdout ?? "");
  process.stderr.write(result.stderr ?? "");
} else {
  console.error("[adr-044-zero] either --command or --log is required");
  process.exit(1);
}

const targets = parseTargets(text);
const failures = [];
if (commandStatus !== 0) failures.push(`test command exited ${commandStatus}`);
if (targets.length === 0) failures.push("no test targets parsed (fail-closed)");

const allowedByTarget = new Map(
  (allowlist.entries ?? []).map((entry) => [entry.target, entry]),
);
const used = new Set();
const zeroTargets = [];
for (const target of targets) {
  if (target.count !== 0) continue;
  zeroTargets.push(target.name);
  if (target.name.startsWith("Doc-tests ")) continue;
  const entry = allowedByTarget.get(target.name);
  if (!entry) {
    failures.push(`unexpected zero-test target: ${target.name}`);
    continue;
  }
  used.add(target.name);
  if (!entry.owner || !entry.reason || !entry.expires) {
    failures.push(`allowlist ${target.name}: missing owner/reason/expires`);
  }
  if (entry.expires < today) {
    failures.push(`allowlist ${target.name}: expired on ${entry.expires}`);
  }
}
for (const entry of allowlist.entries ?? []) {
  if (!used.has(entry.target)) {
    console.warn(`[adr-044-zero] WARN unused allowlist entry: ${entry.target}`);
  }
}

console.log(
  `[adr-044-zero] targets=${targets.length} zero=${zeroTargets.length} allowlisted=${used.size}`,
);
if (zeroTargets.length > 0) {
  console.log(`[adr-044-zero] zero targets: ${zeroTargets.join(", ")}`);
}
if (failures.length > 0) {
  console.error(`[adr-044-zero] ${failures.length} failure(s):`);
  for (const failure of failures) console.error(` - ${failure}`);
  process.exitCode = 1;
} else {
  console.log("[adr-044-zero] PASS");
}

function getArg(name, fallback) {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

function readAllowlist(rel) {
  const absolute = path.isAbsolute(rel) ? rel : path.join(root, rel);
  if (!existsSync(absolute)) return { schema: "aether.zero-test-allowlist.v1", entries: [] };
  return JSON.parse(readFileSync(absolute, "utf8"));
}

function parseTargets(output) {
  // CARGO_TERM_COLOR=always on Linux CI wraps "Running ..." in ANSI escapes.
  const plain = String(output).replace(/\x1b\[[0-9;]*m/g, "");
  const lines = plain.split(/\r?\n/);
  const result = [];
  let lastTarget = "<unknown>";
  for (const line of lines) {
    const running = line.match(/^\s*Running\s+(.+?)\s+\(/);
    if (running) {
      lastTarget = running[1].trim();
      continue;
    }
    const doc = line.match(/^\s*Doc-tests\s+(.+?)\s*$/);
    if (doc) {
      lastTarget = `Doc-tests ${doc[1].trim()}`;
      continue;
    }
    const count = line.match(/^\s*running\s+(\d+)\s+tests?/);
    if (count) {
      result.push({
        name: lastTarget.replace(/\\/g, "/"),
        count: Number(count[1]),
      });
    }
  }
  return result;
}
