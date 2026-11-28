#!/usr/bin/env node
/**
 * ADR-044 I3b: keep gate.needs in sync with all ci.yml jobs.
 * Exit 1 if any job (except gate itself) is missing from gate.needs or if
 * gate.needs names a job that does not exist.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const lines = readFileSync(path.join(root, ".github", "workflows", "ci.yml"), "utf8").split(
  /\r?\n/,
);
const jobsIndex = lines.findIndex((line) => /^jobs:\s*$/.test(line));
if (jobsIndex < 0) {
  console.error("[adr-044-gate-needs] cannot find jobs section");
  process.exit(1);
}
const jobs = lines
  .slice(jobsIndex + 1)
  .map((line) => line.match(/^  ([A-Za-z0-9_-]+):\s*$/))
  .filter(Boolean)
  .map((match) => match[1]);
const gateIndex = lines.findIndex((line) => /^  gate:\s*$/.test(line));
if (gateIndex < 0) {
  console.error("[adr-044-gate-needs] cannot find gate job");
  process.exit(1);
}
const needsLine = lines.slice(gateIndex, gateIndex + 30).find((line) => /^    needs:/.test(line));
if (!needsLine) {
  console.error("[adr-044-gate-needs] cannot find gate.needs");
  process.exit(1);
}
const needs = [...needsLine.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
const expected = jobs.filter((job) => job !== "gate");
const missing = expected.filter((job) => !needs.includes(job));
const extra = needs.filter((job) => !expected.includes(job));

if (missing.length || extra.length) {
  console.error("[adr-044-gate-needs] FAIL");
  for (const job of missing) console.error(` - missing from gate.needs: ${job}`);
  for (const job of extra) console.error(` - unknown in gate.needs: ${job}`);
  process.exitCode = 1;
} else {
  console.log(`[adr-044-gate-needs] PASS ${needs.length} needs = ${expected.length} jobs`);
}
