#!/usr/bin/env node
/**
 * M11-01 / ADR-041：OpenCode Go 真实冒烟（三运行时 × 两模型）。
 *
 * 分层：
 *   L1 端点/协议：`GET /v1/models` + OpenAI Chat / Anthropic Messages / OpenAI Responses 直连探针；
 *   L2 真实 CLI：Claude Code / Codex / DeepSeek Harness（与 Aether 注入的 env/config 同形）。
 *
 * 密钥只从文件读取并放入子进程 env；不回显、不写结果文件。
 * 运行：
 *   node scripts/test/m11-01/opencode-go-smoke.mjs
 * 可选环境变量：
 *   AETHER_OPENCODE_KEY_FILE  密钥文件（默认 %LOCALAPPDATA%\Temp\opencode\opencode-go.key）
 *   AETHER_SMOKE_MODELS       逗号分隔模型（默认 glm-5.3-flash,deepseek-v4.1-flash）
 *   AETHER_SMOKE_SKIP=cli     只跑 L1
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const ROOT = "https://opencode.ai/inference/go";
const PROMPT = "Reply with exactly: AETHER_OK";
const TIMEOUT_MS = Number(process.env.AETHER_SMOKE_TIMEOUT_MS ?? 180_000);

function keyFile() {
  if (process.env.AETHER_OPENCODE_KEY_FILE) return process.env.AETHER_OPENCODE_KEY_FILE;
  return path.join(
    process.env.LOCALAPPDATA ?? process.env.TEMP ?? tmpdir(),
    "Temp",
    "opencode",
    "opencode-go.key",
  );
}

let key;
try {
  key = readFileSync(keyFile(), "utf8").replace(/^\uFEFF/, "").trim();
} catch {
  console.error(`缺少密钥文件：${keyFile()}`);
  process.exit(2);
}
if (!key) {
  console.error("密钥文件为空");
  process.exit(2);
}

const models = (process.env.AETHER_SMOKE_MODELS ?? "glm-5.3-flash,deepseek-v4.1-flash")
  .split(",")
  .map((value) => value.trim())
  .filter(Boolean);

const results = [];
function record(layer, name, ok, detail = "") {
  results.push({ layer, name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} [${layer}] ${name}${detail ? ` :: ${detail}` : ""}`);
}

async function post(url, headers, body) {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      // go 的硬性要求：缺会话头直接 400 MissingSessionID（不是优化项）。
      "x-opencode-session": `aether-smoke-${Date.now()}`,
      ...headers,
    },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, text };
}

function containsOk(text) {
  return /AETHER_OK/i.test(text);
}

// ---------------- L1：端点与协议 ----------------

async function probeModels() {
  const response = await fetch(`${ROOT}/v1/models`, {
    headers: { authorization: `Bearer ${key}`, accept: "application/json" },
  });
  const text = await response.text();
  if (response.status !== 200) {
    record("L1", "models", false, `HTTP ${response.status}`);
    return;
  }
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    record("L1", "models", false, "响应不是 JSON");
    return;
  }
  const ids = new Set((payload.data ?? []).map((item) => item.id));
  record("L1", "models", ids.size > 0, `count=${ids.size}`);
  for (const model of models) {
    record("L1", `catalog:${model}`, ids.has(model), ids.has(model) ? "" : "不在清单中");
  }
}

async function probeAuthFailure() {
  const response = await fetch(`${ROOT}/openai/v1/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer invalid-key",
      "x-opencode-session": `aether-smoke-auth-${Date.now()}`,
    },
    body: JSON.stringify({
      model: models[0],
      messages: [{ role: "user", content: PROMPT }],
      max_tokens: 8,
    }),
  });
  record("L1", "auth-401", response.status === 401, `HTTP ${response.status}`);
}

async function probeProtocols(model) {
  const chat = await post(
    `${ROOT}/openai/v1/chat/completions`,
    { authorization: `Bearer ${key}` },
    { model, messages: [{ role: "user", content: PROMPT }], max_tokens: 32, stream: false },
  );
  record("L1", `openai-chat:${model}`, chat.status === 200 && containsOk(chat.text), `HTTP ${chat.status}`);

  const messages = await post(
    `${ROOT}/anthropic/v1/messages`,
    { "x-api-key": key, "anthropic-version": "2023-06-01" },
    { model, max_tokens: 32, messages: [{ role: "user", content: PROMPT }] },
  );
  record(
    "L1",
    `anthropic:${model}`,
    messages.status === 200 && containsOk(messages.text),
    `HTTP ${messages.status}`,
  );

  const responses = await post(
    `${ROOT}/openai/v1/responses`,
    { authorization: `Bearer ${key}` },
    { model, input: PROMPT, max_output_tokens: 32 },
  );
  record(
    "L1",
    `responses:${model}`,
    responses.status === 200 && containsOk(responses.text),
    `HTTP ${responses.status}`,
  );
}

// ---------------- L2：真实 CLI ----------------

function quoteCmdArg(value) {
  const text = String(value);
  if (!/[\s"&|<>^]/.test(text)) return text;
  return `"${text.replace(/"/g, '\\"')}"`;
}

function runCli(label, command, args, env, cwd) {
  // Windows 下 .cmd shim 需要 shell；args 必须自行加引号，否则含空格的 prompt 会被拆开。
  const commandLine = [command, ...args].map(quoteCmdArg).join(" ");
  const result = spawnSync(commandLine, {
    env: { ...process.env, ...env },
    cwd,
    timeout: TIMEOUT_MS,
    encoding: "utf8",
    shell: true,
  });
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  const ok = result.status === 0 && containsOk(output);
  const detail =
    result.error !== undefined
      ? `error=${result.error.message}`
      : `exit=${result.status}${ok ? "" : ` tail=${output.trim().split(/\r?\n/).slice(-2).join(" | ").slice(0, 200)}`}`;
  record("L2", label, ok, detail);
}

function smokeClaude(model) {
  runCli(
    `claude:${model}`,
    "claude",
    ["-p", PROMPT, "--model", model],
    { ANTHROPIC_BASE_URL: `${ROOT}/anthropic`, ANTHROPIC_API_KEY: key },
    tmpdir(),
  );
}

function smokeCodex(model) {
  const home = mkdtempSync(path.join(tmpdir(), "aether-codex-smoke-"));
  writeFileSync(
    path.join(home, "config.toml"),
    [
      `model = "${model}"`,
      'model_provider = "opencode-go"',
      "",
      "[model_providers.opencode-go]",
      'name = "opencode-go"',
      `base_url = "${ROOT}/openai/v1"`,
      'env_key = "OPENAI_API_KEY"',
      "",
    ].join("\n"),
    "utf8",
  );
  try {
    runCli(
      `codex:${model}`,
      "codex",
      ["exec", "--skip-git-repo-check", "-m", model, PROMPT],
      { CODEX_HOME: home, OPENAI_API_KEY: key },
      home,
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

function smokeDsh(model) {
  const home = mkdtempSync(path.join(tmpdir(), "aether-dsh-smoke-"));
  const patchPath = path.join(home, "opencode-go.patch.yml");
  writeFileSync(
    patchPath,
    [
      "- insert:",
      "    - id: llm-pi-ai",
      "      name: '@deepseek-ai/dsh-llm-pi-ai'",
      "      config:",
      "        providers:",
      "          opencode-go:",
      "            apiKeyEnv: OPENCODE_API_KEY",
      "            api: openai-completions",
      `            baseURL: ${ROOT}/openai/v1`,
      "            headers:",
      "              x-opencode-session: aether-m11-smoke",
      "            models:",
      `              - id: ${model}`,
      `                name: ${model}`,
      "- id: agent-default-model",
      "  config:",
      "    provider: opencode-go",
      `    model: ${model}`,
      "",
    ].join("\n"),
    "utf8",
  );
  try {
    runCli(
      `dsh:${model}`,
      "dsh",
      ["--profile", "headless", "--patch", patchPath, "--", PROMPT],
      { DSH_HOME: home, OPENCODE_API_KEY: key },
      home,
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

// ---------------- main ----------------

await probeModels();
await probeAuthFailure();
for (const model of models) {
  await probeProtocols(model);
}
if (process.env.AETHER_SMOKE_SKIP !== "cli") {
  for (const model of models) {
    smokeClaude(model);
    smokeCodex(model);
    smokeDsh(model);
  }
}

const failed = results.filter((entry) => !entry.ok);
console.log(`\n汇总：${results.length - failed.length}/${results.length} 通过`);
if (failed.length > 0) {
  console.log(`失败项：${failed.map((entry) => entry.name).join(", ")}`);
  process.exit(1);
}
