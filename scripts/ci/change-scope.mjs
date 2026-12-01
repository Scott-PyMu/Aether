#!/usr/bin/env node
/**
 * ADR-044 I3b: compute change scope for CI path filters.
 *
 * Usage:
 *   node scripts/ci/change-scope.mjs --base <sha> --head <sha> --github-output
 *   node scripts/ci/change-scope.mjs --files "docs/a.md,apps/desktop/src/App.tsx"
 *
 * Outputs: docs_only, code, desktop, adapters, installer, bigdata, protocol, workflows.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const filesArg = getArg("--files", "");
const hasFilesArg = process.argv.includes("--files");
const base = getArg("--base", "");
const head = getArg("--head", "HEAD");
const writeGithubOutput = process.argv.includes("--github-output");

const files = hasFilesArg
  ? filesArg.split(",").map((item) => item.trim()).filter(Boolean)
  : gitFiles(base, head);

const normalized = files.map((file) => file.replace(/\\/g, "/").replace(/^\.\//, ""));
const flags = {
  docs_only: normalized.length > 0 && normalized.every(isDoc),
  code: normalized.some((file) => !isDoc(file)),
  desktop: normalized.some((file) => file.startsWith("apps/desktop/")),
  adapters: normalized.some(
    (file) =>
      file.startsWith("packages/adapter-") ||
      file.startsWith("crates/aether-adapters/") ||
      file.startsWith("packages/protocol/") ||
      file.startsWith("scripts/test/i5/"),
  ),
  installer: normalized.some(
    (file) =>
      file.startsWith("apps/desktop/electron/") ||
      file === "apps/desktop/electron-builder.config.mjs" ||
      file === "scripts/ci/package-desktop.mjs" ||
      file.startsWith(".github/workflows/release-"),
  ),
  bigdata: normalized.some(
    (file) =>
      file.startsWith("crates/aether-store/") ||
      file.startsWith("migrations/") ||
      file.startsWith("crates/aether-app/tests/m10_") ||
      file.startsWith("crates/aether-store/tests/m10_"),
  ),
  protocol: normalized.some(
    (file) =>
      file.startsWith("crates/aether-rpc/") ||
      file.startsWith("packages/protocol/") ||
      file === "packages/adapter-sdk/src/framing.ts" ||
      file === "packages/adapter-sdk/src/protocol.ts" ||
      file.startsWith("crates/aether-app/src/ipc/") ||
      file === "crates/aether-core/src/event.rs",
  ),
  workflows: normalized.some((file) => file.startsWith(".github/workflows/")),
};

const output = {
  schema: "aether.change-scope.v1",
  base: base || null,
  head,
  files: normalized.length,
  ...flags,
};
process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);

if (writeGithubOutput) {
  const target = process.env.GITHUB_OUTPUT;
  if (!target) {
    console.error("GITHUB_OUTPUT is not set");
    process.exitCode = 1;
  } else {
    for (const [key, value] of Object.entries(flags)) {
      appendFileSync(target, `${key}=${value}\n`, "utf8");
    }
  }
}

function getArg(name, fallback) {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

function gitFiles(from, to) {
  const zero = /^0+$/.test(from ?? "");
  const range = from && !zero ? `${from}...${to}` : `${to}^..${to}`;
  try {
    // `-z` 输出 NUL 分隔且不做路径引用；CI 的 core.quotepath=true 会把
    // 中文文档路径转义成 "\350\257..."，导致 docs_only 误判为 false。
    const text = execFileSync("git", ["diff", "--name-only", "-z", range], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return text.split("\0").filter(Boolean);
  } catch {
    return [];
  }
}

function isDoc(file) {
  return file === "README.md" || file.startsWith("docs/") || file.endsWith(".md");
}
