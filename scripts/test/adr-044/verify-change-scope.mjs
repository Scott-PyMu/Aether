#!/usr/bin/env node
/**
 * ADR-044 I3b self-test for scripts/ci/change-scope.mjs.
 */
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { captureCommand } from "../../ci/capture-command.mjs";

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
  let output;
  try {
    output = JSON.parse(captureCommand(process.execPath, [script, "--files", files.join(",")], root));
  } catch (error) {
    failures.push(`${name}: ${error.message}`);
    console.error(`FAIL  ${name}  ${error.message}`);
    continue;
  }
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
    const fixtureScript = path.join(scriptDir, "change-scope.mjs");
    copyFileSync(script, fixtureScript);
    copyFileSync(
      path.join(path.dirname(script), "capture-command.mjs"),
      path.join(scriptDir, "capture-command.mjs"),
    );
    const git = (args) => captureCommand("git", args, temp).trim();
    git(["init", "-q"]);
    git(["config", "user.email", "ci@example.invalid"]);
    git(["config", "user.name", "ci"]);
    // 模拟 CI 默认：core.quotepath=true 会把中文路径转义。
    git(["config", "core.quotepath", "true"]);
    git(["config", "diff.renames", "true"]);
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
    const args = [fixtureScript, "--base", base, "--head", head];
    const output = JSON.parse(captureCommand(process.execPath, args, temp));
    if (output.docs_only !== true || output.code !== false || output.files !== 1) {
      throw new Error(
        `docs_only=${output.docs_only} code=${output.code} files=${output.files} expected true/false/1`,
      );
    }
    git(["config", "core.quotepath", "false"]);
    assert.deepEqual(JSON.parse(captureCommand(process.execPath, args, temp)), output);
    git(["config", "core.quotepath", "true"]);
    git(["mv", "--", path.relative(temp, doc), "docs/space, !+#(evidence)-ß-记录.md"]);
    git(["commit", "-q", "-m", "rename docs path"]);
    const renameArgs = [fixtureScript, "--base", head, "--head", "HEAD"];
    const renamed = JSON.parse(captureCommand(process.execPath, renameArgs, temp));
    assert.deepEqual(
      { docs_only: renamed.docs_only, code: renamed.code, files: renamed.files },
      { docs_only: true, code: false, files: 1 },
    );
    writeFileSync(path.join(temp, "example.rs"), "fn main() {}\n", "utf8");
    git(["add", "--", "example.rs"]);
    git(["commit", "-q", "-m", "add source file"]);
    const mixed = JSON.parse(captureCommand(process.execPath, [fixtureScript, "--base", head], temp));
    assert.deepEqual(
      { docs_only: mixed.docs_only, code: mixed.code, files: mixed.files },
      { docs_only: false, code: true, files: 2 },
    );
    console.log("PASS  non-ASCII docs path via git diff");
  } catch (error) {
    failures.push(`non-ASCII docs path via git diff: ${error.message}`);
    console.error(`FAIL  non-ASCII docs path via git diff  ${error.message}`);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

try {
  const exitWithDiagnostic = ["-e", "console.error('capture sentinel'); process.exitCode = 7"];
  assert.throws(
    () => captureCommand(process.execPath, exitWithDiagnostic, root),
    /exit 7\ncapture sentinel/,
  );
  console.log("PASS  child process exit and stderr");
} catch (error) {
  failures.push(`child process exit and stderr: ${error.message}`);
  console.error(`FAIL  child process exit and stderr  ${error.message}`);
}

if (failures.length > 0) {
  process.exitCode = 1;
} else {
  const total = cases.length + 2;
  console.log(`\n[adr-044-scope] PASS ${total}/${total}`);
}
