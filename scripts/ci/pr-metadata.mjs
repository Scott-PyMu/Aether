#!/usr/bin/env node
/**
 * ADR-044 I3: PR metadata check.
 *
 * Usage:
 *   node scripts/ci/pr-metadata.mjs --title "L2: ADR-044-I3 ..." \
 *     --body-file .pr-body.md --branch agent/adr-044-i3-gate
 *   node scripts/ci/pr-metadata.mjs --allow-missing   # push/non-PR
 *
 * Required title: `<L0-L3>: <task_id> <summary>`.
 * Required body sections: Tier, Task, Verification/验证, Impact/影响,
 * Rollback/回滚, No-skip, Attestation.
 */
import { readFileSync } from "node:fs";
import process from "node:process";

const title = getArg("--title", "");
const bodyFile = getArg("--body-file", "");
const body = bodyFile ? readFileSync(bodyFile, "utf8") : getArg("--body", "");
const branch = getArg("--branch", "");
const allowMissing = process.argv.includes("--allow-missing");

if (!title && !body && allowMissing) {
  console.log("[adr-044-pr] PASS no PR context (push/non-PR)");
  process.exit(0);
}

const failures = [];
const titleMatch = title.match(/^(L0|L1|L2|L3):\s+([A-Za-z0-9._-]+)\s+(.+)$/);
if (!titleMatch) {
  failures.push("title must be `<L0-L3>: <task_id> <summary>`");
}
if (branch && !/^agent\/[a-z0-9][a-z0-9._-]*$/i.test(branch)) {
  failures.push("branch must be `agent/<task_id>-<slug>`");
}

const sections = [
  ["Tier", /(^|\n)\s*(?:[-*]\s*)?tier\b/i],
  ["Task", /(^|\n)\s*(?:[-*]\s*)?task\b/i],
  ["Verification/验证", /(^|\n)\s*(?:[-*]\s*)?(verification|验证)\b/i],
  ["Impact/影响", /(^|\n)\s*(?:[-*]\s*)?(impact|影响)\b/i],
  ["Rollback/回滚", /(^|\n)\s*(?:[-*]\s*)?(rollback|回滚)\b/i],
  ["No-skip", /(^|\n)\s*(?:[-*]\s*)?(no[-\s]?skip|no skip|未跳过)\b/i],
  ["Attestation", /(^|\n)\s*(?:[-*]\s*)?attestation\b/i],
];
for (const [name, pattern] of sections) {
  if (!pattern.test(body)) failures.push(`body missing section: ${name}`);
}

if (failures.length > 0) {
  console.error(`[adr-044-pr] ${failures.length} failure(s):`);
  for (const failure of failures) console.error(` - ${failure}`);
  process.exitCode = 1;
} else {
  console.log("[adr-044-pr] PASS PR metadata");
}

function getArg(name, fallback) {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}
