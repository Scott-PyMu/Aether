#!/usr/bin/env node
/**
 * ADR-044 v1.1: release blockers / single-maintainer risk acceptance check.
 *
 * Usage:
 *   node scripts/ci/verify-release-blockers.mjs --check
 *   node scripts/ci/verify-release-blockers.mjs --require-clear --require-signed
 *
 * --check: validate schemas and print status; blocked=true is allowed.
 * --require-clear: fail unless stable_publish.blocked === false.
 * --require-signed: fail unless the single-maintainer risk acceptance is approved
 *   and the adversarial review verdict is not fail/pending.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const blockersPath = path.join(root, "docs", "ops", "release-blockers.json");
const riskPath = path.join(root, "docs", "evidence", "ADR-044", "single-maintainer-stable-release.json");
const supportPath = path.join(root, "docs", "ops", "release-support.json");
const requireClear = process.argv.includes("--require-clear");
const requireSigned = process.argv.includes("--require-signed");
if (!process.argv.includes("--check")) {
  console.error("usage: verify-release-blockers.mjs --check [--require-clear] [--require-signed]");
  process.exit(2);
}
const failures = [];
const blockers = readJson(blockersPath, "release-blockers");
const risk = readJson(riskPath, "single-maintainer risk acceptance");
const support = readJson(supportPath, "release-support");

if (blockers) {
  if (blockers.schema !== "aether.release-blockers.v1") failures.push("release-blockers schema invalid");
  const stable = blockers.stable_publish ?? {};
  if (typeof stable.blocked !== "boolean") failures.push("release-blockers stable_publish.blocked must be boolean");
  if (!Array.isArray(stable.reasons)) failures.push("release-blockers stable_publish.reasons must be array");
  if (!stable.owner) failures.push("release-blockers stable_publish.owner missing");
  if (!stable.updated_at) failures.push("release-blockers stable_publish.updated_at missing");
  if (requireClear && stable.blocked !== false) failures.push("stable publish blocked: " + (stable.reasons ?? []).join("; "));
}

if (risk) {
  if (risk.schema !== "aether.single-maintainer-stable-release.v1") failures.push("risk acceptance schema invalid");
  for (const field of ["scope", "decision", "supersedes"]) {
    if (typeof risk[field] !== "string" || !risk[field]) failures.push(`risk acceptance missing ${field}`);
  }
  if (!Array.isArray(risk.risks) || risk.risks.length === 0) failures.push("risk acceptance risks missing");
  if (!Array.isArray(risk.compensating_controls) || risk.compensating_controls.length === 0) {
    failures.push("risk acceptance compensating_controls missing");
  }
  if (!risk.review || typeof risk.review.verdict !== "string") failures.push("risk acceptance review.verdict missing");
  if (requireSigned) {
    if (risk.status !== "approved") failures.push(`risk acceptance status=${risk.status}; --require-signed needs approved`);
    if (!risk.approved_by) failures.push("risk acceptance approved_by missing");
    if (!risk.approved_at) failures.push("risk acceptance approved_at missing");
    if (!["approve", "conditional"].includes(risk.review?.verdict)) {
      failures.push(`risk acceptance review.verdict=${risk.review?.verdict}; must be approve|conditional`);
    }
  }
}

if (support) {
  if (support.schema !== "aether.release-support.v1") failures.push("release-support schema invalid");
  for (const platform of ["windows", "linux", "macos"]) {
    if (typeof support.stable?.[platform]?.supported !== "boolean") {
      failures.push(`release-support stable.${platform}.supported must be boolean`);
    }
  }
}

if (failures.length > 0) {
  console.error(`[release-blockers] FAIL ${failures.length}:`);
  for (const failure of failures) console.error(` - ${failure}`);
  process.exit(1);
}
console.log(
  `[release-blockers] PASS blocked=${blockers?.stable_publish?.blocked} risk=${risk?.status} review=${risk?.review?.verdict} macos_supported=${support?.stable?.macos?.supported}`,
);

function readJson(file, label) {
  if (!existsSync(file)) {
    failures.push(`${label} missing: ${path.relative(root, file)}`);
    return null;
  }
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    failures.push(`${label} JSON invalid: ${error.message}`);
    return null;
  }
}
