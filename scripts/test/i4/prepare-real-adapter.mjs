#!/usr/bin/env node
/**
 * ADR-044 I4a/I4b: prepare the official runtime bundle + aetherd + desktop build
 * for the real-adapter Electron smoke.
 *
 * Usage:
 *   node scripts/test/i4/prepare-real-adapter.mjs --adapter claude
 *   node scripts/test/i4/prepare-real-adapter.mjs --adapter codex
 *   node scripts/test/i4/prepare-real-adapter.mjs --adapter dsh
 *
 * Requires: Bun (bundle build), Rust, pnpm, and the adapter CLI on PATH.
 * Does not read or log provider keys.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const CLIS = { claude: "claude", codex: "codex", dsh: "dsh" };
const adapter = getArg("--adapter", "claude");
if (!CLIS[adapter]) {
  console.error(`[i4-prepare] unsupported adapter: ${adapter} (allowed: ${Object.keys(CLIS).join("/")})`);
  process.exit(2);
}
const cliName = CLIS[adapter];
const bundleDir = path.join(root, "dist-out", `i4-${adapter}-runtime-bundle`);
const desktopMain = path.join(root, "apps", "desktop", "electron", "dist", "main.cjs");
const desktopIndex = path.join(root, "apps", "desktop", "dist", "index.html");

console.log(`[i4-prepare] adapter=${adapter} bundle=${path.relative(root, bundleDir)}`);

run("node", ["scripts/ci/build-runtime-bundles.mjs", "--out", path.relative(root, bundleDir)], {
  ...process.env,
  AETHER_BUNDLE_MOCK: "",
});

run("cargo", ["build", "-p", "aether-daemon", "--features", "test-hooks"], {
  ...process.env,
  AETHER_RUNTIME_BUNDLE_DIR: bundleDir,
  CARGO_BUILD_JOBS: process.env.CARGO_BUILD_JOBS ?? "1",
});

if (!existsSync(desktopMain) || !existsSync(desktopIndex)) {
  run("pnpm", ["build:desktop"], process.env);
} else {
  console.log("[i4-prepare] desktop build already present");
}

const cli = checkCli(cliName);
const evidenceDir = path.join(root, "dist-out", `i4-${adapter}`);
mkdirSync(evidenceDir, { recursive: true });
writeFileSync(
  path.join(evidenceDir, "prepare.json"),
  `${JSON.stringify(
    {
      schema: "aether.i4.prepare.v1",
      adapter,
      bundleDir: path.relative(root, bundleDir),
      daemon: path.relative(root, daemonPath()),
      electronMain: path.relative(root, desktopMain),
      electronIndex: path.relative(root, desktopIndex),
      cli: { name: cliName, version: cli },
      preparedAt: new Date().toISOString(),
    },
    null,
    2,
  )}\n`,
  "utf8",
);
console.log("[i4-prepare] PASS");

function run(command, args, env) {
  console.log(`[i4-prepare] $ ${command} ${args.join(" ")}`);
  const result = spawnSync(command, args, {
    cwd: root,
    env,
    stdio: "inherit",
    shell: process.platform === "win32",
  });
  if (result.status !== 0) {
    console.error(`[i4-prepare] command failed: ${command} (exit ${result.status})`);
    process.exit(result.status ?? 1);
  }
}

function checkCli(name) {
  const result = spawnSync(`${name} --version`, {
    cwd: root,
    encoding: "utf8",
    shell: true,
    timeout: 30_000,
  });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
  if (result.status !== 0) {
    console.error(`[i4-prepare] 缺少 ${name} CLI（exit ${result.status}）；请先安装并加入 PATH`);
    process.exit(2);
  }
  console.log(`[i4-prepare] ${name}: ${output.split(/\r?\n/)[0]}`);
  return output.split(/\r?\n/)[0] ?? "";
}

function daemonPath() {
  return path.join(root, "target", "debug", process.platform === "win32" ? "aetherd.exe" : "aetherd");
}

function getArg(name, fallback) {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}
