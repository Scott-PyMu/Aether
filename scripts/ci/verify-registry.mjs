#!/usr/bin/env node
/**
 * ADR-044 I3: verify:* registry generator/checker.
 *
 * Usage:
 *   node scripts/ci/verify-registry.mjs --write
 *   node scripts/ci/verify-registry.mjs --check
 *
 * Every package.json script starting with `verify:` must be registered in
 * docs/ops/verify-registry.json with a tier: gate | nightly | release | retire.
 * `retire` requires owner + reason. No script is deleted by this tool.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
const registryPath = path.join(root, "docs", "ops", "verify-registry.json");
const mode = process.argv.includes("--write") ? "write" : "check";
const scripts = Object.entries(pkg.scripts ?? {})
  .filter(([name]) => name.startsWith("verify:"))
  .map(([script, command]) => ({ script, command }))
  .sort((a, b) => a.script.localeCompare(b.script));

const existing = existsSync(registryPath)
  ? JSON.parse(readFileSync(registryPath, "utf8"))
  : { schema: "aether.verify-registry.v1", entries: [] };
const existingByScript = new Map(
  (existing.entries ?? []).map((entry) => [entry.script, entry]),
);

const entries = scripts.map(({ script, command }) => {
  const previous = existingByScript.get(script);
  const tier = previous?.tier ?? defaultTier(script);
  return {
    script,
    command,
    tier,
    owner: previous?.owner ?? "user",
    reason: previous?.reason ?? defaultReason(tier, script),
  };
});

if (mode === "write") {
  const output = {
    schema: "aether.verify-registry.v1",
    policy: "ADR-044 / docs/自动化开发流程.md",
    generated_at: "2026-11-28",
    counts: countByTier(entries),
    entries,
  };
  writeFileSync(registryPath, `${JSON.stringify(output, null, 2)}\n`, "utf8");
  console.log(
    `[adr-044-registry] wrote ${entries.length} entries (${JSON.stringify(output.counts)})`,
  );
  process.exit(0);
}

const failures = [];
const currentScripts = new Set(scripts.map((entry) => entry.script));
const registered = new Set(entries.map((entry) => entry.script));
for (const script of currentScripts) {
  if (!registered.has(script)) failures.push(`unregistered verify script: ${script}`);
}
for (const script of registered) {
  if (!currentScripts.has(script)) failures.push(`registered script no longer exists: ${script}`);
}
for (const entry of entries) {
  if (!["gate", "nightly", "release", "retire"].includes(entry.tier)) {
    failures.push(`${entry.script}: invalid tier ${entry.tier}`);
  }
  if (!entry.owner) failures.push(`${entry.script}: missing owner`);
  if (!entry.reason) failures.push(`${entry.script}: missing reason`);
  if (entry.tier === "retire" && (!entry.owner || !entry.reason)) {
    failures.push(`${entry.script}: retire requires owner + reason`);
  }
}
if (failures.length > 0) {
  console.error(`[adr-044-registry] ${failures.length} failure(s):`);
  for (const failure of failures) console.error(` - ${failure}`);
  process.exitCode = 1;
} else {
  console.log(`[adr-044-registry] PASS ${entries.length} entries (${JSON.stringify(countByTier(entries))})`);
}

function defaultTier(script) {
  if (/verify:adr-044/.test(script)) return "gate";
  if (/m9-11|m9-14|installer|signature|package|smoke/.test(script)) return "release";
  if (/error-codes|m9-01|m10-00|security|supply-chain|coverage|version|api-schema|m9-06|m9-07|m9-08|m9-10|m10-03|m10-07|protocol/.test(script)) {
    return "gate";
  }
  return "nightly";
}

function defaultReason(tier, script) {
  if (tier === "gate") return `PR gate candidate (${script}); not necessarily wired yet`;
  if (tier === "release") return "Release/canary or installer evidence; not a PR gate";
  if (tier === "nightly") return "Nightly/on-demand or historical task evidence; not a PR gate";
  return "retired; owner + reason required";
}

function countByTier(list) {
  return list.reduce(
    (counts, entry) => {
      counts[entry.tier] = (counts[entry.tier] ?? 0) + 1;
      return counts;
    },
    { gate: 0, nightly: 0, release: 0, retire: 0 },
  );
}
