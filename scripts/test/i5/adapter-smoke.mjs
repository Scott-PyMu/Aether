#!/usr/bin/env node
/**
 * ADR-044 I5: adapter PR smoke with real CLIs and a local fake upstream.
 *
 * For each touched adapter, build the adapter binary, start a local
 * Anthropic/OpenAI-compatible fake upstream, drive the adapter over JSON-RPC
 * with its real CLI, and assert one completed run with a streamed sentinel.
 * No provider secret is read or written; the upstream only sees dummy tokens.
 *
 * Usage:
 *   node scripts/test/i5/adapter-smoke.mjs --adapters claude,codex,dsh
 *   node scripts/test/i5/adapter-smoke.mjs --changed --base origin/main
 *
 * Evidence: dist-out/i5-adapter-smoke/evidence.json
 */
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const distRoot = path.join(root, "dist-out", "i5-adapter-smoke");
const workRoot = path.join(distRoot, "work");
const homeRoot = path.join(distRoot, "home");
rmSync(distRoot, { recursive: true, force: true });
mkdirSync(workRoot, { recursive: true });
mkdirSync(homeRoot, { recursive: true });

const ADAPTERS = {
  claude: {
    package: "adapter-claude-code",
    cli: "claude",
    envKey: "AETHER_CLAUDE_ADAPTER",
    route: "/messages",
  },
  codex: {
    package: "adapter-codex",
    cli: "codex",
    envKey: "AETHER_CODEX_ADAPTER",
    route: "/responses",
  },
  dsh: {
    package: "adapter-dsh",
    cli: "dsh",
    envKey: "AETHER_DSH_ADAPTER",
    route: "/chat/completions",
  },
};

const baseSha = getArg("--base", process.env.AETHER_I5_BASE_SHA ?? "origin/main");
const explicit = getArg("--adapters", "");
const changedMode = process.argv.includes("--changed") || explicit.length === 0;
const selected = explicit
  ? explicit.split(",").map((item) => item.trim()).filter(Boolean)
  : changedMode
    ? selectChangedAdapters(baseSha)
    : Object.keys(ADAPTERS);

for (const adapter of selected) {
  if (!ADAPTERS[adapter]) {
    console.error(`[i5] unknown adapter: ${adapter}`);
    process.exit(2);
  }
}
if (selected.length === 0) {
  console.log("[i5] SKIP no adapter changes");
  process.exit(0);
}

const evidence = {
  schema: "aether.i5.adapter-smoke.v1",
  started_at: new Date().toISOString(),
  base: baseSha,
  adapters: [],
  secret_free: true,
};
const failures = [];
let currentAdapter = null;
const requests = [];

const server = createServer((request, response) => {
  let raw = "";
  request.setEncoding("utf8");
  request.on("data", (chunk) => (raw += chunk));
  request.on("end", () => {
    let body = null;
    try {
      body = JSON.parse(raw);
    } catch {
      body = null;
    }
    const adapter = currentAdapter;
    const url = request.url ?? "";
    const hit = {
      adapter,
      method: request.method,
      url,
      path: routeOf(url),
      hasPrompt: typeof raw === "string" && raw.includes(`AETHER_I5_PROMPT_${String(adapter).toUpperCase()}`),
      stream: body?.stream === true,
    };
    requests.push(hit);
    if (url.includes("count_tokens")) {
      json(response, { input_tokens: 10 });
      return;
    }
    if (url.includes("/models")) {
      json(response, {
        object: "list",
        data: [{ id: "aether-i5-fake", object: "model", created: 0, owned_by: "aether-i5" }],
      });
      return;
    }
    const sentinel = `AETHER_I5_${String(adapter).toUpperCase()}_OK`;
    const parts = [sentinel.slice(0, sentinel.length - 3), sentinel.slice(-3)];
    if (url.endsWith("/responses")) {
      codexStream(response, parts, sentinel);
      return;
    }
    if (url.includes("/chat/completions")) {
      openAiResponse(response, body, parts, sentinel);
      return;
    }
    anthropicResponse(response, body, parts, sentinel);
  });
});

await new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", resolve);
});
const port = server.address().port;
const baseUrl = `http://127.0.0.1:${port}`;

try {
  for (const adapter of selected) {
    const result = await runAdapter(adapter);
    evidence.adapters.push(result);
    if (!result.pass) failures.push(`${adapter}: ${result.error ?? "failed"}`);
  }
} finally {
  await new Promise((resolve) => server.close(resolve));
}

evidence.finished_at = new Date().toISOString();
const evidenceText = JSON.stringify(evidence);
evidence.secret_free = !/(oc_sk_[A-Za-z0-9]|sk-ant-[A-Za-z0-9]|sk-[A-Za-z0-9]{20,})/.test(evidenceText);
if (!evidence.secret_free) failures.push("secret material found in evidence");
evidence.passed = failures.length === 0;
mkdirSync(distRoot, { recursive: true });
writeFileSync(path.join(distRoot, "evidence.json"), `${JSON.stringify(evidence, null, 2)}\n`, "utf8");
console.log(`[i5] evidence: ${path.relative(root, path.join(distRoot, "evidence.json"))}`);
console.log(evidence.passed ? "I5-ADAPTER-SMOKE: PASS" : `I5-ADAPTER-SMOKE: FAIL (${failures.join("; ")})`);
process.exit(evidence.passed ? 0 : 1);

// ---------------------------------------------------------------------------

function getArg(name, fallback) {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

function selectChangedAdapters(base) {
  // Two-dot diff includes the working tree, so local `--changed` runs work
  // before the branch is committed. CI checkouts are clean, so the result is
  // the PR/push change set.
  const diff = spawnSync("git", ["diff", "--name-only", base], {
    cwd: root,
    encoding: "utf8",
  });
  if (diff.status !== 0) {
    console.log(`[i5] cannot diff against ${base}; running all adapters`);
    return Object.keys(ADAPTERS);
  }
  const files = String(diff.stdout ?? "")
    .split(/\r?\n/)
    .filter(Boolean);
  // The CI job only runs when the adapter scope is true. An empty diff in that
  // state means the base ref is wrong, so run all rather than silently skip.
  if (files.length === 0) return Object.keys(ADAPTERS);
  const allTriggers = [
    "packages/adapter-sdk/",
    "packages/adapter-host/",
    "packages/protocol/",
    "crates/aether-adapters/",
    "package.json",
    "pnpm-lock.yaml",
    "scripts/test/i5/",
    ".github/workflows/ci.yml",
  ];
  if (files.some((file) => allTriggers.some((prefix) => file === prefix || file.startsWith(prefix)))) {
    return Object.keys(ADAPTERS);
  }
  const selected = [];
  for (const [adapter, spec] of Object.entries(ADAPTERS)) {
    if (files.some((file) => file.startsWith(`packages/${spec.package}/`))) selected.push(adapter);
  }
  return selected.length > 0 ? selected : Object.keys(ADAPTERS);
}

function routeOf(url) {
  if (url.includes("count_tokens")) return "count_tokens";
  if (url.includes("/models")) return "models";
  if (url.endsWith("/responses")) return "/responses";
  if (url.includes("/chat/completions")) return "/chat/completions";
  if (url.includes("/messages")) return "/messages";
  return url;
}

function json(response, value, status = 200) {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(value));
}

function anthropicResponse(response, body, parts, sentinel) {
  const model = body?.model ?? "aether-i5-fake";
  const message = {
    id: "msg_i5_smoke",
    type: "message",
    role: "assistant",
    model,
    content: [{ type: "text", text: sentinel }],
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 2 },
  };
  if (body?.stream !== true) {
    json(response, message);
    return;
  }
  response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  const send = (event, data) => response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  send("message_start", { type: "message_start", message: { ...message, content: [] } });
  send("content_block_start", {
    type: "content_block_start",
    index: 0,
    content_block: { type: "text", text: "" },
  });
  for (const part of parts) {
    send("content_block_delta", {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: part },
    });
  }
  send("content_block_stop", { type: "content_block_stop", index: 0 });
  send("message_delta", {
    type: "message_delta",
    delta: { stop_reason: "end_turn", stop_sequence: null },
    usage: { output_tokens: 2 },
  });
  send("message_stop", { type: "message_stop" });
  response.end();
}

function openAiResponse(response, body, parts, sentinel) {
  const model = body?.model ?? "aether-i5-fake";
  const id = "chatcmpl_i5_smoke";
  const created = Math.floor(Date.now() / 1000);
  if (body?.stream !== true) {
    json(response, {
      id,
      object: "chat.completion",
      created,
      model,
      choices: [
        { index: 0, message: { role: "assistant", content: sentinel }, finish_reason: "stop" },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
    });
    return;
  }
  response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  const send = (data) => response.write(`data: ${JSON.stringify(data)}\n\n`);
  send({
    id,
    object: "chat.completion.chunk",
    created,
    model,
    choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
  });
  for (const part of parts) {
    send({
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta: { content: part }, finish_reason: null }],
    });
  }
  send({
    id,
    object: "chat.completion.chunk",
    created,
    model,
    choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
  });
  response.write("data: [DONE]\n\n");
  response.end();
}

function codexStream(response, parts, sentinel) {
  response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  const send = (type, data) =>
    response.write(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: 1, ...data })}\n\n`);
  const resp = {
    id: "resp_i5_smoke",
    object: "response",
    created_at: Math.floor(Date.now() / 1000),
    status: "in_progress",
    model: "aether-i5-fake",
    output: [],
    parallel_tool_calls: false,
    tool_choice: "auto",
    tools: [],
  };
  send("response.created", { response: resp });
  send("response.in_progress", { response: resp });
  send("response.output_item.added", {
    output_index: 0,
    item: { id: "item_1", type: "message", role: "assistant", status: "in_progress", content: [] },
  });
  send("response.content_part.added", {
    item_id: "item_1",
    output_index: 0,
    content_index: 0,
    part: { type: "output_text", text: "", annotations: [] },
  });
  for (const part of parts) {
    send("response.output_text.delta", {
      item_id: "item_1",
      output_index: 0,
      content_index: 0,
      delta: part,
    });
  }
  send("response.output_text.done", {
    item_id: "item_1",
    output_index: 0,
    content_index: 0,
    text: sentinel,
  });
  send("response.content_part.done", {
    item_id: "item_1",
    output_index: 0,
    content_index: 0,
    part: { type: "output_text", text: sentinel, annotations: [] },
  });
  send("response.output_item.done", {
    output_index: 0,
    item: {
      id: "item_1",
      type: "message",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text: sentinel, annotations: [] }],
    },
  });
  send("response.completed", {
    response: {
      ...resp,
      status: "completed",
      output: [
        {
          id: "item_1",
          type: "message",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: sentinel, annotations: [] }],
        },
      ],
      usage: {
        input_tokens: 10,
        input_tokens_details: { cached_tokens: 0 },
        output_tokens: 2,
        output_tokens_details: { reasoning_tokens: 0 },
        total_tokens: 12,
      },
    },
  });
  response.end();
}

async function runAdapter(adapter) {
  const spec = ADAPTERS[adapter];
  const started = Date.now();
  const workDir = path.join(workRoot, adapter);
  const homeDir = path.join(homeRoot, adapter);
  mkdirSync(workDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });
  const sentinel = `AETHER_I5_${adapter.toUpperCase()}_OK`;
  const prompt = `Reply with exactly: ${sentinel}\nAETHER_I5_PROMPT_${adapter.toUpperCase()}`;
  const result = {
    adapter,
    cli: spec.cli,
    cli_version: null,
    adapter_bin: null,
    terminal: null,
    deltas: 0,
    sentinel_found: false,
    requests: 0,
    prompt_seen: false,
    attempts: 1,
    retries: 0,
    pass: false,
    category: null,
    error: null,
    stderr_tail: [],
  };
  let adapterBin = process.env[spec.envKey];
  try {
    if (!adapterBin) adapterBin = buildAdapter(adapter);
    result.adapter_bin = path.relative(root, adapterBin);
    const cli = resolveCli(adapter);
    result.cli_version = cli.version;
    const env = adapterEnv(adapter, baseUrl, homeDir);
    const args = adapterArgs(adapter, cli.path, cli.version, workDir, homeDir);
    const child = spawn(adapterBin, args, {
      cwd: workDir,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const frames = [];
    const pending = new Map();
    let nextId = 1;
    let buffer = "";
    let stderr = "";
    const request = (method, params, timeoutMs = 60_000) => {
      const id = nextId++;
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`${method} timeout`));
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer, method });
      });
    };
    const closeChild = async () => {
      try {
        child.stdin.end();
      } catch {
        /* ignore */
      }
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          killTree(child);
          resolve();
        }, 5_000);
        child.once("close", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    };
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      let index = buffer.indexOf("\n");
      while (index >= 0) {
        const line = buffer.slice(0, index).replace(/\r$/, "").trim();
        buffer = buffer.slice(index + 1);
        index = buffer.indexOf("\n");
        if (!line) continue;
        let frame;
        try {
          frame = JSON.parse(line);
        } catch {
          continue;
        }
        if (frame.id !== undefined && pending.has(frame.id)) {
          const waiter = pending.get(frame.id);
          pending.delete(frame.id);
          clearTimeout(waiter.timer);
          if (frame.error) waiter.reject(new Error(`${waiter.method} ${frame.error.code}: ${frame.error.message}`));
          else waiter.resolve(frame.result ?? {});
          continue;
        }
        if (frame.method === "event" && frame.params) frames.push(frame.params);
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr = `${stderr}${chunk}`.slice(-8_000);
    });
    child.on("error", (error) => {
      result.error = `spawn failed: ${error.message}`;
    });

    try {
      currentAdapter = adapter;
      await request("initialize", { config: {} }, 30_000);
      const created = await request(
        "session.create",
        {
          title: `i5-${adapter}`,
          model: "aether-i5-fake",
          workspace: workDir,
          permission_mode: "danger_full_access",
        },
        60_000,
      );
      const sessionId = String(created.session_id ?? "");
      if (!sessionId) throw new Error("session.create returned no session_id");
      const ack = await request(
        "session.send",
        {
          session_id: sessionId,
          client_msg_id: `i5-${adapter}-${Date.now()}`,
          text: prompt,
        },
        60_000,
      );
      const runId = String(ack.run_id ?? "");
      if (!runId) throw new Error("session.send returned no run_id");
      const terminal = await waitTerminal(frames, runId, 180_000);
      result.terminal = terminal.type;
      const runFrames = frames.filter((frame) => frame.run_id === runId);
      const deltas = runFrames
        .filter((frame) => frame.type === "message.delta")
        .map((frame) => String(frame.payload?.text ?? ""));
      result.deltas = deltas.length;
      const assembled = deltas.join("");
      const completed = runFrames.find((frame) => frame.type === "run.completed");
      const messageText = textOf(completed?.payload?.message);
      result.sentinel_found = assembled.includes(sentinel) || messageText.includes(sentinel);
      const hits = requests.filter((hit) => hit.adapter === adapter);
      result.requests = hits.length;
      result.prompt_seen = hits.some(
        (hit) => hit.path === spec.route && hit.hasPrompt,
      );
      if (terminal.type !== "run.completed") {
        const failed = runFrames.find((frame) => frame.type === "run.failed");
        throw new Error(
          `terminal=${terminal.type} error=${JSON.stringify(failed?.payload?.error ?? null)}`,
        );
      }
      if (!result.prompt_seen) throw new Error(`fake upstream did not see prompt on ${spec.route}`);
      if (!result.sentinel_found) throw new Error(`sentinel missing (deltas=${result.deltas})`);
      result.pass = true;
    } catch (error) {
      result.error = error instanceof Error ? error.message : String(error);
      result.category = result.requests === 0 ? "infra" : "adapter";
    } finally {
      result.stderr_tail = stderr
        .split(/\r?\n/)
        .filter((line) => line.trim().length > 0)
        .slice(-20);
      await closeChild();
    }
  } catch (error) {
    result.error = error instanceof Error ? error.message : String(error);
    result.category = "infra";
  }
  result.wall_ms = Date.now() - started;
  console.log(
    `${result.pass ? "PASS" : "FAIL"} i5 ${adapter} terminal=${result.terminal} deltas=${result.deltas} requests=${result.requests}${result.error ? ` error=${result.error}` : ""}`,
  );
  return result;
}

function buildAdapter(adapter) {
  const spec = ADAPTERS[adapter];
  const outBase = path.join(distRoot, "adapters", `aether-${adapter}-adapter`);
  mkdirSync(path.dirname(outBase), { recursive: true });
  const result = runSync(
    resolveBun(),
    ["build", `packages/${spec.package}/src/main.ts`, "--compile", "--outfile", outBase],
    {
      cwd: root,
      stdio: "inherit",
    },
  );
  if (result.status !== 0) throw new Error(`bun build failed for ${spec.package}`);
  const out = existsSync(outBase) ? outBase : `${outBase}.exe`;
  if (!existsSync(out)) throw new Error(`adapter binary missing: ${out}`);
  return out;
}

function resolveCli(adapter) {
  if (adapter === "dsh") {
    const bin = resolveDshBin();
    const version = commandOutput(process.execPath, [bin, "--version"]);
    return { path: bin, version: firstLine(version) || "unknown" };
  }
  const name = ADAPTERS[adapter].cli;
  const binPath = findCommand(name);
  if (!binPath) throw new Error(`${name} CLI not found on PATH`);
  const version = commandOutput(binPath, ["--version"]);
  return { path: binPath, version: firstLine(version) || "unknown" };
}

function resolveDshBin() {
  if (process.env.AETHER_DSH_BIN) return process.env.AETHER_DSH_BIN;
  const entry = path.join("@deepseek-ai", "dsh", "lib", "bin.js");
  const candidates = [];
  const npmRoot = commandOutput(
    process.platform === "win32" ? "npm.cmd" : "npm",
    ["root", "-g"],
  ).trim();
  if (npmRoot) candidates.push(path.join(npmRoot, entry));
  if (process.env.APPDATA) {
    candidates.push(path.join(process.env.APPDATA, "npm", "node_modules", entry));
  }
  candidates.push(path.join(homedir(), ".bun", "install", "global", "node_modules", entry));
  candidates.push(path.join("/usr/local/lib/node_modules", entry));
  candidates.push(path.join("/usr/lib/node_modules", entry));
  const found = candidates.find((candidate) => existsSync(candidate));
  if (found) return found;
  const shim = findCommand("dsh");
  if (shim && shim.endsWith("bin.js")) return shim;
  throw new Error("DSH bin not found (set AETHER_DSH_BIN)");
}

function resolveBun() {
  if (process.platform !== "win32") return "bun";
  const exe = path.join(process.env.APPDATA ?? "", "npm", "node_modules", "bun", "bin", "bun.exe");
  if (existsSync(exe)) return exe;
  const cmd = path.join(process.env.APPDATA ?? "", "npm", "bun.cmd");
  return existsSync(cmd) ? cmd : "bun";
}

function findCommand(name) {
  const finder = process.platform === "win32" ? "where" : "which";
  const result = spawnSync(finder, [name], {
    cwd: root,
    encoding: "utf8",
    shell: false,
    windowsHide: true,
  });
  if (result.status !== 0) return null;
  const lines = String(result.stdout ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (process.platform === "win32") {
    return lines.find((line) => /\.(cmd|exe|bat)$/i.test(line)) ?? lines[0] ?? null;
  }
  return lines[0] ?? null;
}

function commandOutput(command, args) {
  const result = runSync(command, args, {
    cwd: root,
    encoding: "utf8",
    windowsHide: true,
  });
  return `${result.stdout ?? ""}${result.stderr ?? ""}`;
}

function runSync(command, args, options) {
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(command)) {
    const line = [command, ...args].map(quoteWin).join(" ");
    return spawnSync(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", line], options);
  }
  return spawnSync(command, args, options);
}

function quoteWin(value) {
  const text = String(value);
  return /[\s"&|<>^]/.test(text) ? `"${text.replace(/"/g, '\\"')}"` : text;
}

function firstLine(text) {
  return String(text ?? "").split(/\r?\n/).find((line) => line.trim().length > 0)?.trim() ?? "";
}

function adapterEnv(adapter, baseUrl, homeDir) {
  const env = { ...process.env };
  for (const key of [
    "AETHER_OPENCODE_KEY",
    "AETHER_OPENCODE_KEY_FILE",
    "OPENCODE_GO_KEY",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_MODEL",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL",
    "ANTHROPIC_DEFAULT_SONNET_MODEL",
    "ANTHROPIC_DEFAULT_OPUS_MODEL",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "OPENAI_API_KEY",
    "OPENAI_BASE_URL",
    "DEEPSEEK_API_KEY",
    "DEEPSEEK_BASE_URL",
    "AETHER_CREDENTIAL_BROKER",
    "AETHER_PROVIDER_BASE_URL",
    "AETHER_PROVIDER_ID",
    "AETHER_PROVIDER_ENV_KEY",
    "AETHER_PROVIDER_MODELS",
    "AETHER_PROVIDER_MODEL",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
  ]) {
    delete env[key];
  }
  env.CI = "1";
  env.NO_COLOR = "1";
  env.NO_PROXY = "127.0.0.1,localhost";
  env.no_proxy = "127.0.0.1,localhost";
  env.DISABLE_TELEMETRY = "1";
  env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
  if (adapter === "claude") {
    env.ANTHROPIC_BASE_URL = baseUrl;
    env.ANTHROPIC_AUTH_TOKEN = "i5-dummy";
    env.ANTHROPIC_API_KEY = "i5-dummy";
    env.ANTHROPIC_MODEL = "aether-i5-fake";
    env.ANTHROPIC_DEFAULT_HAIKU_MODEL = "aether-i5-fake";
    env.ANTHROPIC_DEFAULT_SONNET_MODEL = "aether-i5-fake";
    env.ANTHROPIC_DEFAULT_OPUS_MODEL = "aether-i5-fake";
    return env;
  }
  env.AETHER_PROVIDER_BASE_URL = `${baseUrl}/v1`;
  env.AETHER_PROVIDER_ID = "i5-fake";
  env.AETHER_PROVIDER_MODELS = JSON.stringify([{ id: "aether-i5-fake", name: "Aether I5 Fake" }]);
  env.AETHER_PROVIDER_MODEL = "aether-i5-fake";
  if (adapter === "codex") {
    env.AETHER_PROVIDER_ENV_KEY = "OPENAI_API_KEY";
    env.OPENAI_API_KEY = "i5-dummy";
    env.CODEX_HOME = homeDir;
  } else {
    env.AETHER_PROVIDER_ENV_KEY = "DEEPSEEK_API_KEY";
    env.DEEPSEEK_API_KEY = "i5-dummy";
    env.DSH_HOME = homeDir;
  }
  return env;
}

function adapterArgs(adapter, cliPath, cliVersion, workDir, homeDir) {
  if (adapter === "claude") {
    const settings = path.join(homeDir, "claude-settings.json");
    writeFileSync(settings, "{}\n", "utf8");
    return [
      "--claude-bin",
      cliPath,
      "--settings-file",
      settings,
      "--workspace",
      workDir,
      "--model",
      "aether-i5-fake",
      "--tools",
      "none",
      "--permission-mode",
      "default",
      "--run-timeout-ms",
      "120000",
    ];
  }
  if (adapter === "codex") {
    return [
      "--codex-bin",
      cliPath,
      "--codex-home",
      homeDir,
      "--workspace",
      workDir,
      "--model",
      "aether-i5-fake",
      "--sandbox",
      "read-only",
      "--run-timeout-ms",
      "120000",
    ];
  }
  return [
    "--dsh-bin",
    cliPath,
    "--dsh-node",
    process.execPath,
    ...(/^\d/.test(cliVersion) ? ["--dsh-version", cliVersion] : []),
    "--dsh-home",
    homeDir,
    "--workspace",
    workDir,
    "--run-timeout-ms",
    "120000",
  ];
}

function textOf(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map((item) => textOf(item?.text ?? item)).join("");
  if (value && typeof value === "object") return textOf(value.text ?? value.content ?? "");
  return "";
}

function waitTerminal(frames, runId, timeoutMs) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const poll = () => {
      const terminal = frames.find(
        (frame) =>
          frame.run_id === runId &&
          (frame.type === "run.completed" || frame.type === "run.failed" || frame.type === "run.cancelled"),
      );
      if (terminal) {
        resolve(terminal);
        return;
      }
      if (Date.now() > deadline) {
        reject(new Error(`run ${runId} terminal timeout`));
        return;
      }
      setTimeout(poll, 20);
    };
    poll();
  });
}

function killTree(child) {
  if (process.platform === "win32") {
    spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
  } else {
    try {
      child.kill("SIGKILL");
    } catch {
      /* ignore */
    }
  }
}
