#!/usr/bin/env node
/**
 * ADR-044 I2: fail-closed tier classifier.
 *
 * Usage:
 *   node scripts/ci/tier-check.mjs --base main --head HEAD
 *   node scripts/ci/tier-check.mjs --files "crates/aether-core/src/event.rs,README.md"
 *   node scripts/ci/tier-check.mjs --files "scripts/test/x.mjs" --file-status "scripts/test/x.mjs=A"
 *   node scripts/ci/tier-check.mjs --files "..." --expect L2
 *
 * Rules: docs/ops/tier-rules.json; L0 allowlist: docs/ops/l0-allowlist.json.
 * Unknown paths are L2 (fail-closed). L0 auto-merge is off until I7.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const rules = readJson("docs/ops/tier-rules.json");
const allowlist = readJson(rules.defaults.l0Allowlist);
const tierRank = { L0: 0, L1: 1, L2: 2, L3: 3 };

const base = getArg("--base", "main");
const head = getArg("--head", "HEAD");
const expect = getArg("--expect", "");
const filesArg = getArg("--files", "");
const statusMap = readStatusArgs();

const changes = filesArg
  ? filesArg.split(",").map((item) => item.trim()).filter(Boolean).map((file) => ({
      path: file,
      status: statusMap.get(normalize(file)) ?? "M",
    }))
  : gitChanges(base, head);

const files = changes.map((change) => {
  const result = classify(change.path, change.status);
  return {
    path: change.path,
    status: change.status,
    tier: result.tier,
    reason: result.reason,
  };
});

const effectiveTier = files.reduce(
  (max, file) => (tierRank[file.tier] > tierRank[max] ? file.tier : max),
  "L0",
);
const counts = { L0: 0, L1: 0, L2: 0, L3: 0 };
for (const file of files) counts[file.tier] += 1;

const output = {
  schema: "aether.tier-check.v1",
  policy: rules.policy,
  rulesVersion: rules.version,
  base,
  head,
  effectiveTier,
  counts,
  files,
  note:
    "L0 auto-merge is off until I7. Unknown paths are L2. Modified test/gate files are L2; added test files are L1.",
};

process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
if (expect && effectiveTier !== expect) {
  process.stderr.write(`tier-check: expected ${expect}, got ${effectiveTier}\n`);
  process.exitCode = 1;
}

function readJson(rel) {
  return JSON.parse(readFileSync(path.join(root, rel), "utf8"));
}

function getArg(name, fallback) {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

function readStatusArgs() {
  const map = new Map();
  for (let index = 0; index < process.argv.length; index += 1) {
    if (process.argv[index] !== "--file-status") continue;
    const value = process.argv[index + 1] ?? "";
    const eq = value.lastIndexOf("=");
    if (eq <= 0) continue;
    map.set(normalize(value.slice(0, eq)), value.slice(eq + 1).toUpperCase());
  }
  return map;
}

function gitChanges(from, to) {
  const output = execFileSync(
    "git",
    ["diff", "--name-status", "--find-renames", "-z", `${from}...${to}`],
    { cwd: root, encoding: "buffer" },
  );
  const result = [];
  const values = output.toString("utf8").split("\0");
  for (let index = 0; index < values.length;) {
    const entryStatus = values[index++];
    if (!entryStatus) continue;
    const status = entryStatus[0].toUpperCase();
    if (status === "R" || status === "C") {
      const oldPath = values[index++];
      const newPath = values[index++];
      if (oldPath) result.push({ path: oldPath, status: "D" });
      if (newPath) result.push({ path: newPath, status: "M" });
      continue;
    }
    const filePath = values[index++];
    if (filePath) result.push({ path: filePath, status });
  }
  return result;
}

function classify(file, status) {
  const normalized = normalize(file);
  if (matchesAny(normalized, rules.l3_globs)) {
    return { tier: "L3", reason: "secret/security path" };
  }
  if (matchesAny(normalized, rules.governance_globs)) {
    return { tier: "L2", reason: "governance document" };
  }
  if (matchesAny(normalized, rules.l2_globs)) {
    return { tier: "L2", reason: "frozen surface or enforcement script" };
  }
  if (matchesAny(normalized, rules.test_globs)) {
    return status === "A"
      ? { tier: "L1", reason: "new test file" }
      : { tier: "L2", reason: "modified existing test/gate" };
  }
  if (status === "D") {
    return { tier: "L2", reason: "deletion" };
  }
  if (matchesAny(normalized, allowlist.paths)) {
    return { tier: "L0", reason: "explicit L0 allowlist" };
  }
  if (matchesAny(normalized, rules.l1_globs)) {
    return { tier: "L1", reason: "non-frozen product/docs" };
  }
  return { tier: "L2", reason: "unknown path (fail-closed)" };
}

function matchesAny(file, globs) {
  return (globs ?? []).some((glob) => globToRegExp(glob).test(file));
}

function normalize(value) {
  return value.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
}

function globToRegExp(glob) {
  const source = glob.replace(/\\/g, "/");
  let out = "^";
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (char === "*") {
      if (source[index + 1] === "*") {
        index += 1;
        if (source[index + 1] === "/") {
          index += 1;
          out += "(?:.*/)?";
        } else {
          out += ".*";
        }
      } else {
        out += "[^/]*";
      }
    } else if (char === "?") {
      out += "[^/]";
    } else if (char === "{") {
      const end = source.indexOf("}", index);
      if (end > index) {
        const alternatives = source
          .slice(index + 1, end)
          .split(",")
          .map((part) => escapeRegExp(part))
          .join("|");
        out += `(?:${alternatives})`;
        index = end;
      } else {
        out += "\\{";
      }
    } else {
      out += escapeRegExp(char);
    }
  }
  out += "$";
  return new RegExp(out, "i");
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
