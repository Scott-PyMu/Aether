#!/usr/bin/env node
/**
 * ADR-044 I3b self-test for scripts/ci/change-scope.mjs.
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const script = path.join(root, "scripts", "ci", "change-scope.mjs");

const cases = [
  ["docs only", ["docs/a.md", "README.md"], { docs_only: true, code: false, desktop: false }],
  ["code change", ["apps/desktop/src/App.tsx"], { docs_only: false, code: true, desktop: true }],
  ["adapter change", ["packages/adapter-codex/src/index.ts"], { adapters: true, code: true }],
  ["installer change", ["apps/desktop/electron/main.ts"], { installer: true, desktop: true }],
  ["bigdata change", ["crates/aether-store/src/lib.rs"], { bigdata: true, code: true }],
  ["protocol change", ["packages/protocol/src/types.ts"], { protocol: true, adapters: true, code: true }],
  ["i5 harness change", ["scripts/test/i5/adapter-smoke.mjs"], { adapters: true, code: true }],
  ["workflow change", [".github/workflows/ci.yml"], { workflows: true, code: true }],
  ["mixed docs+code", ["docs/a.md", "apps/desktop/src/App.tsx"], { docs_only: false, code: true }],
  ["empty", [], { docs_only: false, code: false }],
];

const failures = [];
for (const [name, files, expected] of cases) {
  const result = spawnSync(process.execPath, [script, "--files", files.join(",")], {
    cwd: root,
    encoding: "utf8",
  });
  if (result.status !== 0) {
    failures.push(`${name}: exit ${result.status}`);
    console.error(`FAIL  ${name}  exit=${result.status}`);
    console.error(result.stderr?.trim());
    continue;
  }
  const output = JSON.parse(result.stdout);
  const bad = Object.entries(expected).filter(([key, value]) => output[key] !== value);
  if (bad.length === 0) {
    console.log(`PASS  ${name}`);
  } else {
    failures.push(`${name}: ${bad.map(([key, value]) => `${key}=${output[key]} expected ${value}`).join(", ")}`);
    console.error(`FAIL  ${name}  ${bad.map(([key, value]) => `${key}=${output[key]} expected ${value}`).join(", ")}`);
  }
}

regressionNonAsciiDocsPath();

function regressionNonAsciiDocsPath() {
  const temp = mkdtempSync(path.join(tmpdir(), "aether-change-scope-"));
  try {
    const scriptDir = path.join(temp, "scripts", "ci");
    mkdirSync(scriptDir, { recursive: true });
    copyFileSync(script, path.join(scriptDir, "change-scope.mjs"));
    const git = (args) => {
      const result = spawnSync("git", args, { cwd: temp, encoding: "utf8" });
      if (result.status !== 0) {
        throw new Error(`git ${args.join(" ")}: ${(result.stderr ?? "").trim()}`);
      }
      return (result.stdout ?? "").trim();
    };
    git(["init", "-q"]);
    git(["config", "user.email", "ci@example.invalid"]);
    git(["config", "user.name", "ci"]);
    // 模拟 CI 默认：core.quotepath=true 会把中文路径转义。
    git(["config", "core.quotepath", "true"]);
    mkdirSync(path.join(temp, "docs"), { recursive: true });
    const doc = path.join(temp, "docs", "中文-证据.md");
    writeFileSync(doc, "base\n", "utf8");
    git(["add", "."]);
    git(["commit", "-q", "-m", "base"]);
    const base = git(["rev-parse", "HEAD"]);
    writeFileSync(doc, "base\nchange\n", "utf8");
    git(["add", "."]);
    git(["commit", "-q", "-m", "docs change"]);
    const head = git(["rev-parse", "HEAD"]);
    const result = spawnSync(
      process.execPath,
      [path.join(scriptDir, "change-scope.mjs"), "--base", base, "--head", head],
      { cwd: temp, encoding: "utf8" },
    );
    if (result.status !== 0) {
      throw new Error(`exit ${result.status}: ${(result.stderr ?? "").trim()}`);
    }
    const output = JSON.parse(result.stdout);
    if (output.docs_only !== true || output.code !== false || output.files !== 1) {
      throw new Error(
        `docs_only=${output.docs_only} code=${output.code} files=${output.files} expected true/false/1`,
      );
    }
    console.log("PASS  non-ASCII docs path via git diff");
  } catch (error) {
    failures.push(`non-ASCII docs path via git diff: ${error.message}`);
    console.error(`FAIL  non-ASCII docs path via git diff  ${error.message}`);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

if (failures.length > 0) {
  process.exitCode = 1;
} else {
  const total = cases.length + 1;
  console.log(`\n[adr-044-scope] PASS ${total}/${total}`);
}
