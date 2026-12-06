#!/usr/bin/env node
/**
 * ADR-044 I7b: server-side verifier attestation check.
 *
 * Usage:
 *   node scripts/ci/verify-attestation.mjs --pr 4 --task-id ADR-044-I4e
 *   node scripts/ci/verify-attestation.mjs --pr 4 --task-id ADR-044-I4e \
 *     --attestation-file docs/evidence/ADR-044-I4e/verifier-attestation.json
 *
 * Env: GITHUB_TOKEN/GH_TOKEN, GITHUB_REPOSITORY (or --repo owner/repo)
 *
 * Trust model: the attestation's self-written model/session/date fields are
 * recorded but NOT trusted. The script anchors task/spec/PR/commit/test commit
 * to GitHub API data. L0 remains ineligible until I7 is complete and the
 * trust thresholds are met.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";

const args = parseArgs(process.argv.slice(2));
if (!args.pr || !args["task-id"]) {
  console.error("usage: verify-attestation.mjs --pr <number> --task-id <id> [--repo owner/repo] [--attestation-file path] [--require-green-checks] [--json]");
  process.exit(2);
}
const repo = args.repo ?? process.env.GITHUB_REPOSITORY ?? "";
if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
  console.error("[attestation] missing/invalid repo; pass --repo owner/repo or GITHUB_REPOSITORY");
  process.exit(2);
}
const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN ?? "";
if (!token) {
  console.error("[attestation] GITHUB_TOKEN/GH_TOKEN is required (fail-closed; no silent skip)");
  process.exit(2);
}
const taskId = String(args["task-id"]);
const prNumber = Number(args.pr);
if (!Number.isInteger(prNumber) || prNumber <= 0) {
  console.error(`[attestation] invalid --pr: ${args.pr}`);
  process.exit(2);
}

const headers = {
  Authorization: `Bearer ${token}`,
  "User-Agent": "aether-adr-044-agent",
  Accept: "application/vnd.github+json",
  "X-GitHub-Api-Version": "2022-11-28",
};
const errors = [];
const pr = await api(`/repos/${repo}/pulls/${prNumber}`);
if (!pr) {
  console.error(`[attestation] cannot read PR #${prNumber}`);
  process.exit(1);
}
const headSha = pr.head?.sha;
if (!headSha) fail("PR head SHA missing");
const specPath = `docs/evidence/${taskId}/spec.md`;
const attestationPath = `docs/evidence/${taskId}/verifier-attestation.json`;

let attestation;
let attestationSource;
if (args["attestation-file"]) {
  attestation = JSON.parse(readFileSync(path.resolve(args["attestation-file"]), "utf8"));
  attestationSource = path.relative(process.cwd(), path.resolve(args["attestation-file"]));
} else {
  const content = await contents(attestationPath, headSha);
  if (!content) fail(`attestation file not found at PR head: ${attestationPath}`);
  attestation = JSON.parse(content.toString("utf8"));
  attestationSource = `github:${attestationPath}@${headSha}`;
}

check("schema", attestation.schema === "aether.verifier-attestation.v1", attestation.schema);
check("task_id", attestation.task_id === taskId, attestation.task_id);
check("pr_number", Number(attestation.pr_number) === prNumber, attestation.pr_number);
check("pr_url", attestation.pr_url === pr.html_url, attestation.pr_url);
check("pr_author", attestation.pr_author === pr.user?.login, attestation.pr_author);
check("head_commit", attestation.head_commit === headSha, attestation.head_commit);
check("spec_path", attestation.spec_path === specPath, attestation.spec_path);
check("spec_sha256 format", /^[0-9a-f]{64}$/.test(String(attestation.spec_sha256 ?? "")), attestation.spec_sha256);
check("test_commit format", /^[0-9a-f]{40}$/.test(String(attestation.test_commit ?? "")), attestation.test_commit);
check(
  "test_commit_url",
  typeof attestation.test_commit_url === "string" &&
    attestation.test_commit_url.includes(`/commit/${attestation.test_commit}`),
  attestation.test_commit_url,
);
check(
  "verifier object",
  attestation.verifier &&
    typeof attestation.verifier.session_id === "string" &&
    typeof attestation.verifier.model === "string" &&
    typeof attestation.verifier.provider === "string" &&
    typeof attestation.verifier.created_at === "string",
  JSON.stringify(attestation.verifier ?? null),
);

const specContent = await contents(specPath, headSha);
if (!specContent) {
  fail(`spec not found at PR head: ${specPath}`);
} else {
  const specSha = createHash("sha256").update(specContent).digest("hex");
  check("spec_sha256", specSha === attestation.spec_sha256, `expected ${specSha} actual ${attestation.spec_sha256}`);
}

let testCommit = null;
if (/^[0-9a-f]{40}$/.test(String(attestation.test_commit ?? ""))) {
  testCommit = await api(`/repos/${repo}/commits/${attestation.test_commit}`);
  check("test commit exists", Boolean(testCommit), attestation.test_commit);
  if (testCommit) {
    const compare = await api(`/repos/${repo}/compare/${attestation.test_commit}...${headSha}`);
    check(
      "test commit reachable from PR head",
      compare?.status === "ahead" || compare?.status === "identical",
      compare?.status ?? "no compare",
    );
  }
}

const checks = await api(`/repos/${repo}/commits/${headSha}/check-runs?per_page=100`);
const runs = checks?.check_runs ?? [];
const failedChecks = runs.filter(
  (run) => run.status === "completed" && run.conclusion !== "success" && run.conclusion !== "skipped",
);
const pendingChecks = runs.filter((run) => run.status !== "completed");
if (args["require-green-checks"]) {
  check("checks green", failedChecks.length === 0 && pendingChecks.length === 0, `failed=${failedChecks.length} pending=${pendingChecks.length}`);
}

const headCommit = await api(`/repos/${repo}/commits/${headSha}`);
const result = {
  schema: "aether.attestation-verification.v1",
  task_id: taskId,
  pr_number: prNumber,
  pr_url: pr.html_url,
  pr_author: pr.user?.login ?? null,
  head_commit: headSha,
  test_commit: attestation.test_commit ?? null,
  spec_path: specPath,
  spec_sha256: attestation.spec_sha256 ?? null,
  attestation_source: attestationSource,
  server_anchors: {
    pr_created_at: pr.created_at ?? null,
    pr_updated_at: pr.updated_at ?? null,
    pr_merged_at: pr.merged_at ?? null,
    head_commit_committer_date: headCommit?.commit?.committer?.date ?? null,
    test_commit_committer_date: testCommit?.commit?.committer?.date ?? null,
  },
  verifier: attestation.verifier ?? null,
  checks: {
    total: runs.length,
    failed: failedChecks.map((run) => run.name),
    pending: pendingChecks.map((run) => run.name),
  },
  l0_eligible: false,
  l0_reason: "L0 auto-merge is disabled until I7 completion + trust thresholds + server-side attestation review",
  ok: errors.length === 0,
  errors,
};

if (args.json) {
  console.log(JSON.stringify(result, null, 2));
} else if (result.ok) {
  console.log(
    `[attestation] PASS task=${taskId} pr=#${prNumber} author=${result.pr_author} head=${headSha.slice(0, 12)} checks=${runs.length} l0_eligible=false`,
  );
} else {
  console.error(`[attestation] FAIL task=${taskId} pr=#${prNumber} errors=${errors.length}`);
  for (const error of errors) console.error(` - ${error}`);
}
process.exit(result.ok ? 0 : 1);

async function api(endpoint) {
  const res = await fetch(`https://api.github.com${endpoint}`, { headers });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`GitHub API ${res.status} ${endpoint}: ${(await res.text()).slice(0, 300)}`);
  return res.json();
}

async function contents(filePath, ref) {
  const encodedPath = filePath.split("/").map(encodeURIComponent).join("/");
  const data = await api(`/repos/${repo}/contents/${encodedPath}?ref=${ref}`);
  if (!data?.content) return null;
  return Buffer.from(data.content, "base64");
}

function check(name, condition, detail) {
  if (!condition) fail(`${name}: ${detail ?? "false"}`);
}

function fail(message) {
  errors.push(message);
}

function parseArgs(argv) {
  const result = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--pr") result.pr = argv[++i];
    else if (arg === "--task-id") result["task-id"] = argv[++i];
    else if (arg === "--repo") result.repo = argv[++i];
    else if (arg === "--attestation-file") result["attestation-file"] = argv[++i];
    else if (arg === "--require-green-checks") result["require-green-checks"] = true;
    else if (arg === "--json") result.json = true;
    else {
      console.error(`[attestation] unknown argument: ${arg}`);
      process.exit(2);
    }
  }
  return result;
}
