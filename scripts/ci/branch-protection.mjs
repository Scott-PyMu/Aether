#!/usr/bin/env node
/**
 * ADR-044 I7b: GitHub branch protection snapshot/check.
 *
 * Usage:
 *   node scripts/ci/branch-protection.mjs --write
 *   node scripts/ci/branch-protection.mjs --check
 *
 * Env:
 *   GITHUB_TOKEN or GH_TOKEN   token with administration:read (or repo admin)
 *   GITHUB_REPOSITORY          owner/repo (default when --repo is omitted)
 *
 * The snapshot is intentionally factual: a 404 means "not protected" and is
 * recorded as protected=false. This tool never enables or changes protection.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const args = parseArgs(process.argv.slice(2));
const mode = args.write ? "write" : args.check ? "check" : "";
if (!mode) {
  console.error("usage: branch-protection.mjs --write|--check [--repo owner/repo] [--branch main] [--out path]");
  process.exit(2);
}
const repo = args.repo ?? process.env.GITHUB_REPOSITORY ?? "";
if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
  console.error("[branch-protection] missing/invalid repo; pass --repo owner/repo or GITHUB_REPOSITORY");
  process.exit(2);
}
const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN ?? "";
if (!token) {
  console.error("[branch-protection] GITHUB_TOKEN/GH_TOKEN is required (fail-closed; no silent skip)");
  process.exit(2);
}
const branch = args.branch ?? "main";
const outPath = path.resolve(root, args.out ?? "docs/ops/branch-protection.json");

const snapshot = await fetchSnapshot();
if (mode === "write") {
  writeFileSync(outPath, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
  console.log(
    `[branch-protection] wrote ${path.relative(root, outPath)} protected=${snapshot.protected} status=${snapshot.status}`,
  );
  process.exit(0);
}

if (!existsSync(outPath)) {
  console.error(`[branch-protection] snapshot missing: ${path.relative(root, outPath)}`);
  process.exit(1);
}
const expected = JSON.parse(readFileSync(outPath, "utf8"));
const drift = compareSnapshots(expected, snapshot);
if (drift.length > 0) {
  console.error(`[branch-protection] FAIL drift (${drift.length}):`);
  for (const item of drift) console.error(` - ${item}`);
  process.exit(1);
}
console.log(
  `[branch-protection] PASS protected=${snapshot.protected} status=${snapshot.status} repo=${repo} branch=${branch}`,
);

async function fetchSnapshot() {
  const url = `https://api.github.com/repos/${repo}/branches/${encodeURIComponent(branch)}/protection`;
  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      "User-Agent": "aether-adr-044-agent",
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    },
  });
  if (res.status === 404) {
    return normalize(null, 404);
  }
  if (res.status === 403) {
    throw new Error("GitHub API 403: token lacks administration:read / repo admin permission");
  }
  if (!res.ok) {
    throw new Error(`GitHub API ${res.status}: ${(await res.text()).slice(0, 300)}`);
  }
  return normalize(await res.json(), 200);
}

function normalize(data, status) {
  const checks = data?.required_status_checks?.checks ?? [];
  return {
    schema: "aether.branch-protection.v1",
    repo,
    branch,
    captured_at: new Date().toISOString(),
    source: `GitHub REST /repos/${repo}/branches/${branch}/protection`,
    protected: Boolean(data),
    status,
    required_status_checks: {
      strict: Boolean(data?.required_status_checks?.strict),
      contexts: [...(data?.required_status_checks?.contexts ?? [])].sort(),
      checks: checks
        .map((item) => ({ context: item.context, app_id: item.app_id ?? null }))
        .sort((a, b) => String(a.context).localeCompare(String(b.context))),
    },
    required_pull_request_reviews: data?.required_pull_request_reviews
      ? {
          dismiss_stale_reviews: Boolean(data.required_pull_request_reviews.dismiss_stale_reviews),
          require_code_owner_reviews: Boolean(
            data.required_pull_request_reviews.require_code_owner_reviews,
          ),
          required_approving_review_count: Number(
            data.required_pull_request_reviews.required_approving_review_count ?? 0,
          ),
          require_last_push_approval: Boolean(
            data.required_pull_request_reviews.require_last_push_approval,
          ),
          dismissal_restrictions: mapRestrictions(
            data.required_pull_request_reviews.dismissal_restrictions,
          ),
          bypass_pull_request_allowances: mapRestrictions(
            data.required_pull_request_reviews.bypass_pull_request_allowances,
          ),
        }
      : null,
    enforce_admins: Boolean(data?.enforce_admins?.enabled),
    restrictions: mapRestrictions(data?.restrictions),
    required_linear_history: Boolean(data?.required_linear_history?.enabled),
    allow_force_pushes: Boolean(data?.allow_force_pushes?.enabled),
    allow_deletions: Boolean(data?.allow_deletions?.enabled),
    block_creations: Boolean(data?.block_creations?.enabled),
    required_conversation_resolution: Boolean(data?.required_conversation_resolution?.enabled),
    lock_branch: Boolean(data?.lock_branch?.enabled),
    allow_fork_syncing: Boolean(data?.allow_fork_syncing?.enabled),
    required_signatures: Boolean(data?.required_signatures?.enabled),
  };
}

function mapRestrictions(value) {
  if (!value) return null;
  return {
    users: (value.users ?? []).map((item) => item.login).sort(),
    teams: (value.teams ?? []).map((item) => item.slug).sort(),
    apps: (value.apps ?? []).map((item) => item.slug).sort(),
  };
}

function compareSnapshots(expected, actual) {
  const keys = [
    "schema",
    "repo",
    "branch",
    "protected",
    "status",
    "required_status_checks",
    "required_pull_request_reviews",
    "enforce_admins",
    "restrictions",
    "required_linear_history",
    "allow_force_pushes",
    "allow_deletions",
    "block_creations",
    "required_conversation_resolution",
    "lock_branch",
    "allow_fork_syncing",
    "required_signatures",
  ];
  const drift = [];
  for (const key of keys) {
    if (JSON.stringify(expected[key]) !== JSON.stringify(actual[key])) {
      drift.push(`${key}: expected=${JSON.stringify(expected[key])} actual=${JSON.stringify(actual[key])}`);
    }
  }
  return drift;
}

function parseArgs(argv) {
  const result = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--write") result.write = true;
    else if (arg === "--check") result.check = true;
    else if (arg === "--repo") result.repo = argv[++i];
    else if (arg === "--branch") result.branch = argv[++i];
    else if (arg === "--out") result.out = argv[++i];
    else {
      console.error(`[branch-protection] unknown argument: ${arg}`);
      process.exit(2);
    }
  }
  return result;
}
