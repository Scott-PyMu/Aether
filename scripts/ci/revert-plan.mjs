#!/usr/bin/env node
/**
 * ADR-044 I7b: revert plan (dry-run only).
 *
 * Usage:
 *   node scripts/ci/revert-plan.mjs --pr 4 --task-id ADR-044-I4e
 *
 * Env: GITHUB_TOKEN/GH_TOKEN, GITHUB_REPOSITORY (or --repo owner/repo)
 *
 * L0 auto-merge is off, so this tool never executes a revert. It prints the
 * exact branch/commands a human should run after confirming the incident.
 */
import process from "node:process";

const args = parseArgs(process.argv.slice(2));
if (!args.pr || !args["task-id"]) {
  console.error("usage: revert-plan.mjs --pr <number> --task-id <id> [--repo owner/repo]");
  process.exit(2);
}
if (args.execute) {
  console.error("[revert-plan] --execute is disabled: L0 auto-merge is off; execute the plan manually after user approval");
  process.exit(2);
}
const repo = args.repo ?? process.env.GITHUB_REPOSITORY ?? "";
if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
  console.error("[revert-plan] missing/invalid repo; pass --repo owner/repo or GITHUB_REPOSITORY");
  process.exit(2);
}
const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN ?? "";
if (!token) {
  console.error("[revert-plan] GITHUB_TOKEN/GH_TOKEN is required (fail-closed; no silent skip)");
  process.exit(2);
}
const prNumber = Number(args.pr);
if (!Number.isInteger(prNumber) || prNumber <= 0) {
  console.error(`[revert-plan] invalid --pr: ${args.pr}`);
  process.exit(2);
}

const res = await fetch(`https://api.github.com/repos/${repo}/pulls/${prNumber}`, {
  headers: {
    Authorization: `Bearer ${token}`,
    "User-Agent": "aether-adr-044-agent",
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
  },
});
if (!res.ok) {
  console.error(`[revert-plan] GitHub API ${res.status}`);
  process.exit(1);
}
const pr = await res.json();
if (!pr.merged || !pr.merge_commit_sha) {
  console.error(`[revert-plan] PR #${prNumber} is not merged; no revert plan`);
  process.exit(1);
}
const short = pr.merge_commit_sha.slice(0, 12);
const branch = `revert/${args["task-id"]}-${short}`;
const plan = {
  schema: "aether.revert-plan.v1",
  task_id: args["task-id"],
  repo,
  pr: { number: prNumber, url: pr.html_url, merge_commit_sha: pr.merge_commit_sha },
  branch,
  execute: false,
  safety: "L0 auto-merge is off; this is a plan only. A human must confirm the incident and run the commands.",
  steps: [
    `git fetch origin main`,
    `git switch -c ${branch} origin/main`,
    `git revert -m 1 ${pr.merge_commit_sha} --no-edit`,
    `git push -u origin ${branch}`,
    `Create a PR from ${branch} to main with the revert reason and incident link.`,
  ],
};
console.log(JSON.stringify(plan, null, 2));

function parseArgs(argv) {
  const result = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--pr") result.pr = argv[++i];
    else if (arg === "--task-id") result["task-id"] = argv[++i];
    else if (arg === "--repo") result.repo = argv[++i];
    else if (arg === "--execute") result.execute = true;
    else {
      console.error(`[revert-plan] unknown argument: ${arg}`);
      process.exit(2);
    }
  }
  return result;
}
