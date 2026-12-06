#!/usr/bin/env node
/**
 * ADR-044 I7b: audit chain query.
 *
 * Usage:
 *   node scripts/ci/audit-query.mjs --pr 4 --task-id ADR-044-I4e
 *   node scripts/ci/audit-query.mjs --pr 4 --task-id ADR-044-I4e --out audit.json
 *
 * Env: GITHUB_TOKEN/GH_TOKEN, GITHUB_REPOSITORY (or --repo owner/repo)
 *
 * Read-only: prints the task -> spec -> PR -> checks -> merge chain and hashes
 * local evidence files. It does not merge, revert, or modify GitHub state.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const args = parseArgs(process.argv.slice(2));
if (!args.pr || !args["task-id"]) {
  console.error("usage: audit-query.mjs --pr <number> --task-id <id> [--repo owner/repo] [--out path] [--json]");
  process.exit(2);
}
const repo = args.repo ?? process.env.GITHUB_REPOSITORY ?? "";
if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
  console.error("[audit] missing/invalid repo; pass --repo owner/repo or GITHUB_REPOSITORY");
  process.exit(2);
}
const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN ?? "";
if (!token) {
  console.error("[audit] GITHUB_TOKEN/GH_TOKEN is required (fail-closed; no silent skip)");
  process.exit(2);
}
const taskId = String(args["task-id"]);
const prNumber = Number(args.pr);
if (!Number.isInteger(prNumber) || prNumber <= 0) {
  console.error(`[audit] invalid --pr: ${args.pr}`);
  process.exit(2);
}

const headers = {
  Authorization: `Bearer ${token}`,
  "User-Agent": "aether-adr-044-agent",
  Accept: "application/vnd.github+json",
  "X-GitHub-Api-Version": "2022-11-28",
};
const errors = [];
const warnings = [];
const pr = await api(`/repos/${repo}/pulls/${prNumber}`);
if (!pr) {
  console.error(`[audit] cannot read PR #${prNumber}`);
  process.exit(1);
}
const headSha = pr.head?.sha;
const checks = headSha ? await api(`/repos/${repo}/commits/${headSha}/check-runs?per_page=100`) : null;
const runs = checks?.check_runs ?? [];
const failed = runs.filter(
  (run) => run.status === "completed" && run.conclusion !== "success" && run.conclusion !== "skipped",
);
const pending = runs.filter((run) => run.status !== "completed");
const evidenceDir = path.join(root, "docs", "evidence", taskId);
const evidence = existsSync(evidenceDir) ? hashDir(evidenceDir) : [];
const spec = evidence.find((item) => item.path.endsWith("/spec.md"));
if (!spec) errors.push(`spec.md not found in docs/evidence/${taskId}/`);
if (!pr.merged) errors.push("PR is not merged (audit chain is incomplete)");
const reverts = await searchReverts(taskId);

const result = {
  schema: "aether.audit-query.v1",
  task_id: taskId,
  pr: {
    number: prNumber,
    url: pr.html_url,
    author: pr.user?.login ?? null,
    state: pr.state,
    merged: Boolean(pr.merged),
    merged_at: pr.merged_at ?? null,
    merge_commit_sha: pr.merge_commit_sha ?? null,
    head_commit: headSha ?? null,
    base_commit: pr.base?.sha ?? null,
    created_at: pr.created_at ?? null,
    updated_at: pr.updated_at ?? null,
  },
  spec: spec ? { path: spec.path, sha256: spec.sha256 } : null,
  evidence,
  checks: {
    total: runs.length,
    failed: failed.map((run) => run.name),
    pending: pending.map((run) => run.name),
  },
  reverts,
  warnings,
  audit_chain: [
    { step: "task", task_id: taskId },
    { step: "spec", path: spec?.path ?? null, sha256: spec?.sha256 ?? null },
    {
      step: "pr",
      number: prNumber,
      url: pr.html_url,
      author: pr.user?.login ?? null,
      head_commit: headSha ?? null,
    },
    { step: "checks", total: runs.length, failed: failed.length, pending: pending.length },
    {
      step: "merge",
      merged: Boolean(pr.merged),
      merged_at: pr.merged_at ?? null,
      merge_commit_sha: pr.merge_commit_sha ?? null,
    },
    { step: "reverts", count: reverts.length },
  ],
  ok: errors.length === 0,
  errors,
};

const text = `${JSON.stringify(result, null, 2)}\n`;
if (args.out) {
  const outPath = path.resolve(root, args.out);
  writeFileSync(outPath, text, "utf8");
  console.log(`[audit] wrote ${path.relative(root, outPath)} ok=${result.ok}`);
} else {
  process.stdout.write(text);
}
if (!result.ok) {
  for (const error of errors) console.error(`[audit] ${error}`);
  process.exit(1);
}

async function api(endpoint) {
  const res = await fetch(`https://api.github.com${endpoint}`, { headers });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`GitHub API ${res.status} ${endpoint}: ${(await res.text()).slice(0, 300)}`);
  return res.json();
}

function hashDir(dir) {
  const files = [];
  for (const name of readdirSync(dir).sort()) {
    const absolute = path.join(dir, name);
    const stat = statSync(absolute);
    if (!stat.isFile()) continue;
    const relative = path.relative(root, absolute).split(path.sep).join("/");
    files.push({
      path: relative,
      bytes: stat.size,
      sha256: createHash("sha256").update(readFileSync(absolute)).digest("hex"),
    });
  }
  return files;
}

async function searchReverts(taskId) {
  try {
    const query = encodeURIComponent(`repo:${repo} ${taskId} revert`);
    const data = await api(`/search/commits?q=${query}&per_page=20`);
    return (data?.items ?? []).map((item) => ({
      sha: item.sha,
      url: item.html_url,
      message: item.commit?.message?.split("\n")[0] ?? "",
      date: item.commit?.committer?.date ?? null,
    }));
  } catch (error) {
    warnings.push(`revert search failed: ${error.message}`);
    return [];
  }
}

function parseArgs(argv) {
  const result = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--pr") result.pr = argv[++i];
    else if (arg === "--task-id") result["task-id"] = argv[++i];
    else if (arg === "--repo") result.repo = argv[++i];
    else if (arg === "--out") result.out = argv[++i];
    else if (arg === "--json") result.json = true;
    else {
      console.error(`[audit] unknown argument: ${arg}`);
      process.exit(2);
    }
  }
  return result;
}
