#!/usr/bin/env node
/**
 * ADR-044 I4a/I4b: real adapter Electron smoke (Claude/Codex/DSH).
 *
 * Launch real Electron + real aetherd with the official runtime bundle, seed the
 * built-in OpenCode Go provider, create an adapter session, send a sentinel
 * prompt N times, and assert run.completed + assistant sentinel.
 *
 * Usage:
 *   node scripts/test/i4/real-claude-electron-smoke.mjs --adapter claude --runs 1
 *   node scripts/test/i4/real-claude-electron-smoke.mjs --adapter codex --runs 1
 *   node scripts/test/i4/real-claude-electron-smoke.mjs --adapter dsh --runs 1
 *   node scripts/test/i4/real-claude-electron-smoke.mjs --adapter claude --dry-run
 *
 * Key: AETHER_OPENCODE_KEY (env, CI secret) or AETHER_OPENCODE_KEY_FILE
 *      (default %LOCALAPPDATA%\Temp\opencode\opencode-go.key).
 * Exit: 0 pass, 1 test failure, 2 missing prerequisite/key/CLI.
 * The filename is historical; the script is adapter-generic since I4b.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { resolveElectronExecutable } from "../../ci/electron-bin.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const ADAPTERS = {
  claude: { runtimeId: "claude-code", sentinel: "AETHER_I4_CLAUDE_OK", cli: "claude" },
  codex: { runtimeId: "codex", sentinel: "AETHER_I4_CODEX_OK", cli: "codex" },
  dsh: { runtimeId: "deepseek-harness", sentinel: "AETHER_I4_DSH_OK", cli: "dsh" },
};
const adapter = getArg("--adapter", "claude");
const spec = ADAPTERS[adapter];
if (!spec) {
  console.error(`[i4-real] unsupported adapter: ${adapter} (allowed: ${Object.keys(ADAPTERS).join("/")})`);
  process.exit(2);
}
const runtimeId = spec.runtimeId;
const sentinel = spec.sentinel;
const runs = Number(getArg("--runs", "1"));
const timeoutMs = Number(getArg("--timeout-ms", "300000"));
const model = getArg("--model", process.env.AETHER_I4_MODEL ?? "deepseek-v4.1-flash");
const dryRun = process.argv.includes("--dry-run");
const prompt = `Reply with exactly: ${sentinel}`;
const appUrl = "aether://app/index.html";
const bundleDir = path.join(root, "dist-out", `i4-${adapter}-runtime-bundle`);
const daemonPath = path.join(root, "target", "debug", process.platform === "win32" ? "aetherd.exe" : "aetherd");
const electronMain = path.join(root, "apps", "desktop", "electron", "dist", "main.cjs");
const electronIndex = path.join(root, "apps", "desktop", "dist", "index.html");
const requireFromDesktop = createRequire(path.join(root, "apps", "desktop", "package.json"));

if (!Number.isInteger(runs) || runs < 1 || runs > 100) {
  console.error(`[i4-real] invalid --runs: ${runs}`);
  process.exit(2);
}

const keyInfo = readKey();
const cliVersion = checkCli(spec.cli);
checkPrereqs();
if (dryRun) {
  console.log(
    `[i4-real] DRY-RUN PASS adapter=${adapter} model=${model} key=${keyInfo.source} ${spec.cli}=${cliVersion}`,
  );
  process.exit(0);
}

let app = null;
let page = null;
let workspace = null;
const failures = [];
const successes = [];
const startedAt = new Date().toISOString();

try {
  workspace = makeWorkspace();
  const { _electron } = requireFromDesktop("playwright-core");
  app = await _electron.launch({
    executablePath: resolveElectronExecutable({ repoRoot: root }),
    args: [...(process.platform === "win32" ? ["--no-sandbox"] : []), root],
    cwd: root,
    env: launchEnv(workspace),
    timeout: 30_000,
  });
  page = await waitFor(
    async () => {
      const pages = app.windows().filter((item) => !item.isClosed());
      return pages.find((item) => item.url() === appUrl) ?? null;
    },
    30_000,
    "Electron window",
  );
  await page.waitForSelector("[data-testid='workbench']", { timeout: 20_000 });
  await waitFor(
    async () => {
      const state = await app.evaluate(() => globalThis.__aetherShell?.snapshot?.() ?? null);
      return state?.ready ? state : null;
    },
    40_000,
    "daemon initialize",
  );
  await waitFor(async () => (await rpcRaw("health", {}))?.ok === true, 30_000, "health");

  const runtimes = await rpcOk("runtimes_list", {});
  assert(
    Array.isArray(runtimes) && runtimes.some((runtime) => runtime.id === runtimeId),
    `runtime ${runtimeId} not found; rebuild bundle/daemon with pnpm prepare:i4:${adapter}`,
  );

  const providerId = await seedProvider();
  const negative = await rpcRaw("session_create", {
    runtime_id: runtimeId,
    title: "i4 negative missing model",
    provider_id: providerId,
  });
  assert.equal(negative.ok, false, "session_create without model must fail");

  const created = await rpcOk("session_create", {
    runtime_id: runtimeId,
    title: `I4 ${adapter} ${new Date().toISOString()}`,
    provider_id: providerId,
    model,
  });
  const sessionId = created?.id ?? created?.session_id ?? created?.session?.id;
  assert(typeof sessionId === "string" && sessionId.length === 26, "session_create returned no ULID");

  for (let index = 0; index < runs; index += 1) {
    const runStarted = Date.now();
    try {
      const before = await messages(sessionId);
      const beforeEvents = Array.isArray(before.events) ? before.events.length : 0;
      const beforeMessages = Array.isArray(before.messages) ? before.messages.length : 0;
      const sent = await rpcOk("session_send", {
        session_id: sessionId,
        text: prompt,
        client_msg_id: ulid(),
      });
      const outcome = await waitFor(
        async () => {
          const data = await messages(sessionId);
          const events = Array.isArray(data.events) ? data.events : [];
          const newEvents = events.slice(beforeEvents);
          const failed = newEvents.find(
            (event) => event.type === "run.failed" || event.type === "run.cancelled",
          );
          if (failed) {
            throw new Error(
              `terminal ${failed.type}: ${JSON.stringify(failed.payload?.error ?? failed.payload ?? {})}`,
            );
          }
          const completed = countEvents(newEvents, "run.completed");
          if (completed === 0) return null;
          const deltas = countEvents(newEvents, "message.delta");
          if (deltas === 0) return null;
          const newMessages = (Array.isArray(data.messages) ? data.messages : []).slice(beforeMessages);
          const assistant = newMessages.filter((message) => message.role === "assistant");
          const text = assistant
            .map((message) =>
              typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? message),
            )
            .join("\n");
          return text.includes(sentinel)
            ? { completed, deltas, assistant: assistant.length, sent }
            : null;
        },
        timeoutMs,
        `run ${index + 1}: run.completed + streamed ${sentinel}`,
      );
      await waitIdle(sessionId);
      successes.push({
        run: index + 1,
        durationMs: Date.now() - runStarted,
        assistant: outcome.assistant,
        deltas: outcome.deltas,
        messageId: outcome.sent?.message_id ?? null,
        runId: outcome.sent?.run_id ?? null,
      });
      console.log(`PASS  run ${index + 1}/${runs}  ${Date.now() - runStarted}ms`);
    } catch (error) {
      failures.push({ run: index + 1, error: error.message });
      console.error(`FAIL  run ${index + 1}/${runs}  ${error.message}`);
      await rpcRaw("session_interrupt", { session_id: sessionId });
      await waitIdle(sessionId).catch(() => {});
    }
  }

  const evidenceDir = path.join(root, "dist-out", "i4-e2e", new Date().toISOString().replace(/[:.]/g, "-"));
  mkdirSync(evidenceDir, { recursive: true });
  const evidence = {
    schema: "aether.i4.real-adapter-evidence.v1",
    adapter,
    runtimeId,
    model,
    keySource: keyInfo.source,
    cli: spec.cli,
    cliVersion,
    runs,
    successes: successes.length,
    failures,
    sessionId,
    providerId,
    startedAt,
    finishedAt: new Date().toISOString(),
    attempts: 1,
    retries: 0,
  };
  writeFileSync(path.join(evidenceDir, "evidence.json"), `${JSON.stringify(evidence, null, 2)}\n`, "utf8");
  if (page) {
    await page
      .screenshot({ path: path.join(evidenceDir, "workbench.png"), fullPage: true })
      .catch(() => {});
  }
  console.log(`[i4-real] evidence=${path.relative(root, evidenceDir)}`);

  const minimum = Math.ceil(runs * 0.95);
  if (successes.length < minimum) {
    throw new Error(`success ${successes.length}/${runs} < required ${minimum} (95%)`);
  }
  console.log(`[i4-real] PASS ${successes.length}/${runs}`);
} catch (error) {
  console.error(`[i4-real] FAIL ${error.message}`);
  process.exitCode = 1;
} finally {
  if (app) await app.close().catch(() => {});
  if (workspace) safeRemove(workspace.root);
}

async function seedProvider() {
  const value = await rpcOk("providers_list", {});
  const providers = Array.isArray(value) ? value : (value?.providers ?? []);
  let provider = providers.find((item) => item.type === "opencode");
  let providerId;
  if (provider) {
    providerId = provider.id;
    const updated = await rpcRaw("provider_update", {
      id: providerId,
      name: provider.name,
      api_key: keyInfo.key,
      enabled: true,
    });
    assert(updated.ok, `provider_update failed: ${JSON.stringify(updated.error)}`);
  } else {
    const created = await rpcOk("provider_create", {
      name: "OpenCode Go",
      type: "opencode",
      base_url: "https://opencode.ai/inference/go",
      api_key: keyInfo.key,
      enabled: true,
    });
    providerId = created?.id ?? created?.provider_id;
    assert(typeof providerId === "string", "provider_create returned no id");
  }
  const added = await rpcRaw("provider_model_add", {
    provider_id: providerId,
    model_id: model,
    display_name: model,
  });
  if (!added.ok) {
    const after = await rpcOk("providers_list", {});
    const list = Array.isArray(after) ? after : (after?.providers ?? []);
    const current = list.find((item) => item.id === providerId);
    const exists = (current?.models ?? []).some(
      (item) => (item.model_id ?? item.id ?? item.model) === model,
    );
    assert(exists, `provider_model_add failed and model not present: ${JSON.stringify(added.error)}`);
  }
  return providerId;
}

async function waitIdle(sessionId) {
  return waitFor(
    async () => {
      const list = await rpcOk("session_list", {});
      const session = (Array.isArray(list) ? list : []).find((item) => item.id === sessionId);
      if (!session) return null;
      if (session.status === "failed") throw new Error(`session ${sessionId} failed`);
      return session.status === "idle" ? session : null;
    },
    30_000,
    `session ${sessionId} idle`,
  );
}

function makeWorkspace() {
  const base = path.join(root, "dist-out", "i4-e2e", "work");
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(path.join(base, "run-"));
  const dataDir = path.join(dir, "data");
  const userData = path.join(dir, "user");
  const downloads = path.join(dir, "downloads");
  const tmp = path.join(dir, "tmp");
  for (const item of [dataDir, userData, downloads, tmp]) mkdirSync(item, { recursive: true });
  return { root: dir, dataDir, userData, downloads, tmp };
}

function launchEnv(workspace) {
  const env = { ...process.env };
  // The key is seeded through provider_update; never pass it to the app/CLI env.
  delete env.AETHER_OPENCODE_KEY;
  delete env.AETHER_OPENCODE_KEY_FILE;
  return {
    ...env,
    AETHER_E2E: "1",
    AETHER_E2E_DOWNLOADS_DIR: workspace.downloads,
    AETHER_USER_DATA_DIR: workspace.userData,
    AETHER_DATA_DIR: workspace.dataDir,
    AETHER_DATA_LOCATION_FILE: path.join(workspace.root, "data-location.json"),
    AETHER_RUNTIME_REGISTRY_DIR: bundleDir,
    AETHER_RUNTIME_BUNDLE_DIR: bundleDir,
    AETHER_SKIP_KEYCHAIN_PREFLIGHT: "1",
    AETHER_SECRETS_PASSPHRASE: process.env.AETHER_SECRETS_PASSPHRASE ?? "i4-e2e-passphrase",
    AETHERD_BIN: daemonPath,
    USERPROFILE: workspace.root,
    HOME: workspace.root,
    TEMP: workspace.tmp,
    TMP: workspace.tmp,
  };
}

async function rpcRaw(method, params) {
  return page.evaluate(
    ([name, value]) => window.aether.rpc(name, value),
    [method, params],
  );
}

async function rpcOk(method, params) {
  const envelope = await rpcRaw(method, params);
  assert(envelope?.ok === true, `RPC ${method} failed: ${JSON.stringify(envelope?.error ?? envelope)}`);
  return envelope.result;
}

async function messages(sessionId) {
  return rpcOk("messages_page", { session_id: sessionId, limit: 200 });
}

function countEvents(events, type) {
  return (events ?? []).filter((event) => event.type === type).length;
}

async function waitFor(fn, timeout, label) {
  const deadline = Date.now() + timeout;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(500);
  }
  throw new Error(`timeout: ${label}${lastError ? ` (${lastError.message})` : ""}`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function ulid() {
  const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  let timestamp = Date.now();
  let time = "";
  for (let index = 0; index < 10; index += 1) {
    time = alphabet[timestamp % 32] + time;
    timestamp = Math.floor(timestamp / 32);
  }
  const bytes = randomBytes(16);
  let random = "";
  for (const byte of bytes) random += alphabet[byte % 32];
  return time + random;
}

function readKey() {
  const envKey = process.env.AETHER_OPENCODE_KEY?.trim();
  if (envKey) return { key: envKey, source: "env" };
  const file =
    process.env.AETHER_OPENCODE_KEY_FILE ??
    path.join(process.env.LOCALAPPDATA ?? process.env.TEMP ?? tmpdir(), "Temp", "opencode", "opencode-go.key");
  try {
    const key = readFileSync(file, "utf8").replace(/^\uFEFF/, "").trim();
    if (key) return { key, source: "file" };
  } catch {
    // fall through
  }
  console.error(`[i4-real] missing OpenCode Go key (AETHER_OPENCODE_KEY or ${file})`);
  process.exit(2);
}

function checkCli(name) {
  const result = spawnSync(`${name} --version`, {
    cwd: root,
    encoding: "utf8",
    shell: true,
    timeout: 30_000,
  });
  if (result.status !== 0) {
    console.error(`[i4-real] missing ${name} CLI on PATH`);
    process.exit(2);
  }
  return `${result.stdout ?? ""}${result.stderr ?? ""}`.trim().split(/\r?\n/)[0] ?? "";
}

function checkPrereqs() {
  const missing = [];
  if (!existsSync(path.join(bundleDir, "runtimes.json"))) missing.push(path.relative(root, bundleDir));
  if (!existsSync(daemonPath)) missing.push(path.relative(root, daemonPath));
  if (!existsSync(electronMain)) missing.push(path.relative(root, electronMain));
  if (!existsSync(electronIndex)) missing.push(path.relative(root, electronIndex));
  if (missing.length > 0) {
    console.error(`[i4-real] missing prerequisites: ${missing.join(", ")}`);
    console.error(`[i4-real] run: pnpm prepare:i4:${adapter}`);
    process.exit(2);
  }
}

function safeRemove(dir) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch (error) {
    console.warn(`[i4-real] cleanup failed (ignored): ${dir} ${error.message}`);
  }
}

function getArg(name, fallback) {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}
