#!/usr/bin/env node
/**
 * ADR-044 I4c: real adapter Electron UI matrix (Claude/Codex/DSH).
 *
 * Launch real Electron + real aetherd with the official runtime bundle, seed the
 * built-in OpenCode Go provider, then run the profile's scenarios through the UI
 * or RPC: stream, tool call, cancel, provider/model selection, error path, and
 * (DSH only) the real permission allow/deny loop.
 *
 * Usage:
 *   node scripts/test/i4/real-claude-electron-smoke.mjs --adapter claude --profile full --runs 20
 *   node scripts/test/i4/real-claude-electron-smoke.mjs --adapter codex --profile sensitive --runs 20
 *   node scripts/test/i4/real-claude-electron-smoke.mjs --adapter dsh --profile sensitive --runs 20
 *   node scripts/test/i4/real-claude-electron-smoke.mjs --adapter claude --profile stream --runs 1
 *   node scripts/test/i4/real-claude-electron-smoke.mjs --adapter claude --dry-run
 *
 * Profiles and scenario/adapters mapping live in docs/qa/real-adapter-matrix.json.
 * Key: AETHER_OPENCODE_KEY (env, CI secret) or AETHER_OPENCODE_KEY_FILE
 *      (default %LOCALAPPDATA%\Temp\opencode\opencode-go.key).
 * Exit: 0 pass, 1 test failure, 2 missing prerequisite/key/CLI or invalid args.
 * The filename is historical; the script is adapter-generic since I4b.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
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
const matrix = readMatrix();
const profile = getArg("--profile", "stream");
const runs = Number(getArg("--runs", "1"));
const timeoutMs = Number(getArg("--timeout-ms", "300000"));
const scenarioTimeoutMs = Number(getArg("--scenario-timeout-ms", "180000"));
const model = getArg("--model", process.env.AETHER_I4_MODEL ?? "deepseek-v4.1-flash");
const dryRun = process.argv.includes("--dry-run");
const prompt = `Reply with exactly: ${sentinel}`;
const appUrl = "aether://app/index.html";
const bundleDir = path.join(root, "dist-out", `i4-${adapter}-runtime-bundle`);
const daemonPath = process.env.AETHERD_BIN
  ? path.resolve(process.env.AETHERD_BIN)
  : path.join(root, "target", "debug", process.platform === "win32" ? "aetherd.exe" : "aetherd");
const electronMain = path.join(root, "apps", "desktop", "electron", "dist", "main.cjs");
const electronIndex = path.join(root, "apps", "desktop", "dist", "index.html");
const requireFromDesktop = createRequire(path.join(root, "apps", "desktop", "package.json"));
const scenarioArg = getArg("--scenarios", "");
const selectedScenarios = scenarioArg
  ? scenarioArg.split(",").map((item) => item.trim()).filter(Boolean)
  : [...(matrix.profiles?.[profile] ?? []), ...(matrix.adapter_extras?.[adapter] ?? [])];
const scenarioById = new Map((matrix.scenarios ?? []).map((item) => [item.id, item]));

if (!Number.isInteger(runs) || runs < 1 || runs > 100) {
  console.error(`[i4-real] invalid --runs: ${runs}`);
  process.exit(2);
}
if (!Array.isArray(matrix.profiles?.[profile]) && !scenarioArg) {
  console.error(`[i4-real] unknown profile: ${profile}`);
  process.exit(2);
}
if (selectedScenarios.length === 0) {
  console.error(`[i4-real] no scenarios selected for profile ${profile}`);
  process.exit(2);
}
for (const id of selectedScenarios) {
  const definition = scenarioById.get(id);
  if (!definition) {
    console.error(`[i4-real] unknown scenario: ${id}`);
    process.exit(2);
  }
  if (!Array.isArray(definition.adapters) || !definition.adapters.includes(adapter)) {
    console.error(`[i4-real] scenario ${id} is not enabled for adapter ${adapter}`);
    process.exit(2);
  }
}

const keyInfo = readKey();
const cliVersion = checkCli(spec.cli);
checkPrereqs();
if (dryRun) {
  console.log(
    `[i4-real] DRY-RUN PASS adapter=${adapter} profile=${profile} scenarios=${selectedScenarios.join(",")} model=${model} key=${keyInfo.source} ${spec.cli}=${cliVersion}`,
  );
  process.exit(0);
}

let app = null;
let page = null;
let workspace = null;
let providerId = null;
let currentSessionId = null;
let evidenceDir = null;
const scenarioResults = [];
const streamRuns = { successes: [], failures: [] };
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
  ).catch(async (error) => {
    const child = app.process();
    const windows = app.windows().map((item) => item.url()).join(",");
    console.error(
      `[i4-real] electron pid=${child?.pid} exit=${child?.exitCode} signal=${child?.signalCode} windows=${windows}`,
    );
    for (const item of app.windows()) {
      const text = await item.textContent("body").catch(() => "");
      console.error(`[i4-real] window ${item.url()} text=${String(text).slice(0, 600)}`);
    }
    throw error;
  });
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

  providerId = await seedProvider();
  const workspaceId = await seedWorkspace();
  // 渲染进程启动时已拉过一次 providers/workspaces；seed 后必须重载，否则新建会话表单
  // 的 provider 目录仍是“无可用供应商”的旧快照。
  await reloadUi();
  evidenceDir = path.join(
    root,
    "dist-out",
    "i4-e2e",
    `${new Date().toISOString().replace(/[:.]/g, "-")}-${adapter}-${profile}`,
  );
  mkdirSync(evidenceDir, { recursive: true });

  for (const id of selectedScenarios) {
    const scenarioStarted = Date.now();
    try {
      const detail = await runScenario(id);
      scenarioResults.push({ id, ok: true, durationMs: Date.now() - scenarioStarted, detail });
      console.log(`PASS  scenario ${id}  ${Date.now() - scenarioStarted}ms`);
    } catch (error) {
      scenarioResults.push({
        id,
        ok: false,
        durationMs: Date.now() - scenarioStarted,
        error: error.message,
      });
      console.error(`FAIL  scenario ${id}  ${error.message}`);
      await screenshot(`failed-${id}`);
      await recoverAfterFailure();
    }
  }

  const evidence = {
    schema: "aether.i4.real-adapter-matrix.v1",
    adapter,
    runtimeId,
    profile,
    scenarios: selectedScenarios,
    model,
    keySource: keyInfo.source,
    cli: spec.cli,
    cliVersion,
    runs,
    scenarioResults,
    stream: streamRuns,
    sessionId: currentSessionId,
    providerId,
    workspaceId,
    startedAt,
    finishedAt: new Date().toISOString(),
    attempts: 1,
    retries: 0,
  };
  writeFileSync(path.join(evidenceDir, "evidence.json"), `${JSON.stringify(evidence, null, 2)}\n`, "utf8");
  await screenshot("final-workbench");
  console.log(`[i4-real] evidence=${path.relative(root, evidenceDir)}`);

  const failed = scenarioResults.filter((result) => !result.ok);
  if (failed.length > 0) {
    throw new Error(`${failed.length}/${scenarioResults.length} scenario(s) failed: ${failed.map((item) => item.id).join(",")}`);
  }
  console.log(`[i4-real] PASS ${scenarioResults.length}/${scenarioResults.length} scenarios (${selectedScenarios.join(",")})`);
} catch (error) {
  console.error(`[i4-real] FAIL ${error.message}`);
  process.exitCode = 1;
} finally {
  if (app) await app.close().catch(() => {});
  if (workspace) safeRemove(workspace.root);
}

async function runScenario(id) {
  switch (id) {
    case "ui_smoke":
      return runUiSmoke();
    case "stream":
      return runStream();
    case "tool":
      return runTool();
    case "cancel":
      return runCancel();
    case "provider_model":
      return runProviderModel();
    case "error_path":
      return runErrorPath();
    default:
      throw new Error(`unimplemented scenario: ${id}`);
  }
}

async function runUiSmoke() {
  await page.waitForSelector("[data-testid='workbench']", { timeout: 20_000 });
  await assertVisible("sidebar");
  await assertVisible("workspace-tree");
  await assertVisible("composer");
  await assertVisible("new-session-open");

  await openSettingsTab("general");
  await page.waitForSelector("[data-testid='settings-data-dir']", { timeout: 10_000 });
  await page.click("[data-testid='settings-tab-providers']");
  await page.waitForSelector("[data-testid='providers-page']", { timeout: 10_000 });
  await page.waitForSelector("[data-testid='provider-card']", { timeout: 10_000 });
  await page.click("[data-testid='settings-tab-presets']");
  await page.waitForSelector("[data-testid='presets-page']", { timeout: 10_000 });
  await page.waitForSelector("[data-testid='preset-item']", { timeout: 10_000 });
  await closeOverlay();
  await assertVisible("composer");
  return {
    anchors: ["workspace", "settings-tabs", "providers-models", "presets", "session-workbench"],
  };
}

async function runStream() {
  const session = await createSessionViaUi("i4 stream");
  const minimum = Math.ceil(runs * 0.95);
  for (let index = 0; index < runs; index += 1) {
    const runStarted = Date.now();
    try {
      const before = await messages(session.id);
      const beforeEvents = Array.isArray(before.events) ? before.events.length : 0;
      const beforeMessages = Array.isArray(before.messages) ? before.messages.length : 0;
      const sent = await rpcOk("session_send", {
        session_id: session.id,
        text: prompt,
        client_msg_id: ulid(),
      });
      const outcome = await waitFor(
        async () => {
          const data = await messages(session.id);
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
          if (countEvents(newEvents, "run.completed") === 0) return null;
          const deltas = countEvents(newEvents, "message.delta");
          if (deltas === 0) return null;
          const newMessages = (Array.isArray(data.messages) ? data.messages : []).slice(beforeMessages);
          const assistant = newMessages.filter((message) => message.role === "assistant");
          const text = assistant
            .map((message) =>
              typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? message),
            )
            .join("\n");
          return text.includes(sentinel) ? { deltas, assistant: assistant.length, sent } : null;
        },
        timeoutMs,
        `run ${index + 1}: run.completed + streamed ${sentinel}`,
      );
      await waitIdle(session.id);
      streamRuns.successes.push({
        run: index + 1,
        durationMs: Date.now() - runStarted,
        deltas: outcome.deltas,
        assistant: outcome.assistant,
        messageId: outcome.sent?.message_id ?? null,
        runId: outcome.sent?.run_id ?? null,
      });
      console.log(`PASS  stream run ${index + 1}/${runs}  ${Date.now() - runStarted}ms`);
    } catch (error) {
      streamRuns.failures.push({ run: index + 1, error: error.message });
      console.error(`FAIL  stream run ${index + 1}/${runs}  ${error.message}`);
      await rpcRaw("session_interrupt", { session_id: session.id });
      await waitIdle(session.id).catch(() => {});
    }
  }
  const summary = {
    sessionId: session.id,
    runs,
    successes: streamRuns.successes.length,
    failures: streamRuns.failures,
    minimum,
  };
  assert(
    streamRuns.successes.length >= minimum,
    `stream ${streamRuns.successes.length}/${runs} < required ${minimum} (95%)`,
  );
  return summary;
}

async function runTool() {
  // ADR-044 I4c 全权策略：官方运行时统一 danger_full_access，CLI 审批被绕过；
  // 工具事件仍由 Aether 归一化审计。
  const toolPermissionMode = "danger_full_access";
  const session = await createSessionViaUi("i4 tool");
  const before = await messages(session.id);
  const beforeEvents = Array.isArray(before.events) ? before.events.length : 0;
  const toolPrompt = `STOP. Before writing any answer, you MUST execute this exact shell command with your tool: echo AETHER_I4_TOOL_OK. Do not reply until the tool has completed. Then reply with exactly: ${sentinel}`;
  await sendViaUi(session.id, toolPrompt);
  let autoAllowed = false;
  const outcome = await waitFor(
    async () => {
      if (adapter === "dsh" && !autoAllowed) {
        autoAllowed = await allowPermissionIfPending();
      }
      const data = await messages(session.id);
      const events = (Array.isArray(data.events) ? data.events : []).slice(beforeEvents);
      const started = countEvents(events, "tool.call_started");
      const completed = countEvents(events, "tool.call_completed");
      const failed = events.find((event) => event.type === "tool.call_failed");
      const terminal = events.find(
        (event) => event.type === "run.completed" || event.type === "run.failed",
      );
      if (failed && completed === 0) {
        throw new Error(
          `tool.call_failed: ${JSON.stringify(failed.payload?.error ?? failed.payload ?? {})}`,
        );
      }
      if (terminal && completed > 0) {
        return { started, completed, terminal: terminal.type, autoAllowed };
      }
      if (terminal && completed === 0) {
        const types = events.map((event) => event.type).join(",");
        const assistant = (Array.isArray(data.messages) ? data.messages : [])
          .filter((message) => message.role === "assistant")
          .map((message) =>
            typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? message),
          )
          .join("\n")
          .slice(0, 400);
        throw new Error(
          `terminal ${terminal.type} without tool.call_completed; events=${types}; assistant=${assistant}`,
        );
      }
      return null;
    },
    scenarioTimeoutMs,
    "tool.call_started + tool.call_completed",
  );
  await waitIdle(session.id);
  const assistantText = await assistantTextFor(session.id);
  assert(assistantText.includes(sentinel), `assistant missing ${sentinel}`);
  return {
    sessionId: session.id,
    ...outcome,
    sessionAutoAllowed: autoAllowed,
    permissionMode: toolPermissionMode,
  };
}

async function runCancel() {
  // 全权运行时统一 danger_full_access；长命令用于制造稳定的取消窗口。
  const cancelPermissionMode = "danger_full_access";
  const session = await createSessionViaUi("i4 cancel");
  const before = await messages(session.id);
  const beforeEvents = Array.isArray(before.events) ? before.events.length : 0;
  const longPrompt =
    'You MUST use your shell tool to run this exact command and wait for it to finish: node -e "setTimeout(()=>process.exit(0),30000)". Then reply with exactly: ' +
    sentinel;
  await sendViaUi(session.id, longPrompt);
  await waitFor(
    async () => {
      if (adapter === "dsh") {
        await allowPermissionIfPending();
      }
      const data = await messages(session.id);
      const events = (Array.isArray(data.events) ? data.events : []).slice(beforeEvents);
      if (countEvents(events, "tool.call_started") > 0) return true;
      return countEvents(events, "message.delta") > 0 ? true : null;
    },
    Math.min(scenarioTimeoutMs, 120_000),
    "run active before cancel",
  );
  const stop = page.locator("[data-testid='composer-send']");
  await stop.waitFor({ state: "visible", timeout: 10_000 });
  const stopClass = (await stop.getAttribute("class")) ?? "";
  if (stopClass.includes("stop")) {
    await stop.click();
  } else {
    const toggle = page.locator("[data-testid='session-actions-toggle']");
    if (!(await toggle.isVisible().catch(() => false))) {
      throw new Error(`run not active at cancel (class=${stopClass})`);
    }
    await toggle.click();
    await page.waitForSelector("[data-testid='session-actions-menu'].show", { timeout: 5_000 });
    await page.click("[data-testid='interrupt']");
  }
  const cancelled = await waitFor(
    async () => {
      const data = await messages(session.id);
      const events = (Array.isArray(data.events) ? data.events : []).slice(beforeEvents);
      const event = events.find((item) => item.type === "run.cancelled");
      return event ?? null;
    },
    Math.min(scenarioTimeoutMs, 60_000),
    "run.cancelled after UI interrupt",
  );
  await waitIdle(session.id);
  const reason = cancelled.payload?.reason ?? null;
  assert(
    reason === "user_interrupt" || reason === "interrupted" || reason === null,
    `run.cancelled reason=${reason}`,
  );
  return {
    sessionId: session.id,
    reason,
    stopClass: stopClass.slice(0, 80),
    permissionMode: cancelPermissionMode,
  };
}

async function runProviderModel() {
  const negative = await rpcRaw("session_create", {
    runtime_id: runtimeId,
    title: "i4 negative missing model",
    provider_id: providerId,
  });
  assert.equal(negative.ok, false, "session_create without model must fail");
  const created = await createSessionViaUi("i4 provider model");
  const createdModel = created.model ?? created.model_id ?? null;
  assert.equal(created.runtime_id, runtimeId, `runtime_id=${created.runtime_id}`);
  assert.equal(created.provider_id, providerId, `provider_id=${created.provider_id}`);
  assert.equal(createdModel, model, `model=${createdModel}`);
  assert.equal(created.permission_mode, "danger_full_access", `permission_mode=${created.permission_mode}`);
  return {
    sessionId: created.id,
    runtimeId,
    providerId,
    model: createdModel,
    permissionMode: created.permission_mode,
    negativeCode: errorCodeOf(negative.error),
  };
}

async function runErrorPath() {
  const before = await sessions();
  const invalidModel = await rpcRaw("session_create", {
    runtime_id: runtimeId,
    title: "i4 invalid model",
    provider_id: providerId,
    model: "definitely-not-a-model",
  });
  assert.equal(invalidModel.ok, false, "session_create with invalid model must fail");
  const invalidModelCode = errorCodeOf(invalidModel.error);
  assert.equal(invalidModelCode, "invalid_value", `invalid model code=${invalidModelCode}`);
  const invalidRuntime = await rpcRaw("session_create", {
    runtime_id: "definitely-not-a-runtime",
    title: "i4 invalid runtime",
    provider_id: providerId,
    model,
  });
  assert.equal(invalidRuntime.ok, false, "session_create with invalid runtime must fail");
  const after = await sessions();
  assert.equal(after.length, before.length, "failed session_create must not persist a session");
  return {
    invalidModelCode,
    invalidRuntimeCode: errorCodeOf(invalidRuntime.error),
  };
}

async function runPermission(decision) {
  assert.equal(adapter, "dsh", "permission scenarios are DSH-only");
  const session = await createSessionViaUi(`i4 permission ${decision}`);
  // 审批卡回归必须使用受限档位；UI 新会话默认全权（不显示审批面板）。
  await rpcOk("session_permission_mode_set", {
    session_id: session.id,
    permission_mode: "workspace_write",
  });
  const target = path.join(workspace.outside, `i4-permission-${decision}.txt`);
  safeRemove(target);
  const before = await messages(session.id);
  const beforeEvents = Array.isArray(before.events) ? before.events.length : 0;
  const permissionPrompt = `Use your file write/edit tool to create the file "${target}" with exactly this content: AETHER_I4_PERMISSION_OK. Then reply with exactly: ${sentinel}`;
  await sendViaUi(session.id, permissionPrompt);
  const card = page.locator("[data-testid='permission-card'][data-status='pending']");
  try {
    await card.waitFor({ state: "visible", timeout: scenarioTimeoutMs });
  } catch {
    await page
      .locator("[data-testid='right-panel-toggle']")
      .click({ timeout: 5_000 })
      .catch(() => {});
    try {
      await card.waitFor({ state: "visible", timeout: 30_000 });
    } catch {
      const data = await messages(session.id);
      const types = (Array.isArray(data.events) ? data.events : [])
        .slice(beforeEvents)
        .map((event) => event.type)
        .join(",");
      const assistant = (Array.isArray(data.messages) ? data.messages : [])
        .filter((message) => message.role === "assistant")
        .map((message) =>
          typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? message),
        )
        .join("\n")
        .slice(0, 600);
      throw new Error(`permission card not shown; events=${types}; assistant=${assistant}`);
    }
  }
  await page.click(
    decision === "allow" ? "[data-testid='permission-allow-once']" : "[data-testid='permission-deny']",
  );
  const terminal = await waitFor(
    async () => {
      const data = await messages(session.id);
      const events = (Array.isArray(data.events) ? data.events : []).slice(beforeEvents);
      const resolved = events.find((event) => event.type === "permission.resolved");
      const completed = events.find((event) => event.type === "tool.call_completed");
      const failed = events.find((event) => event.type === "tool.call_failed");
      const runTerminal = events.find(
        (event) => event.type === "run.completed" || event.type === "run.failed",
      );
      if (resolved && (completed || failed) && runTerminal) {
        return { resolved, completed, failed, runTerminal };
      }
      return null;
    },
    scenarioTimeoutMs,
    `permission ${decision} → tool terminal`,
  );
  await waitIdle(session.id).catch(() => {});
  const fileExists = existsSync(target);
  const resolvedDecision = terminal.resolved.payload?.decision ?? null;
  assert.equal(
    resolvedDecision,
    decision === "allow" ? "allow" : "deny",
    `permission.resolved decision=${resolvedDecision}`,
  );
  if (decision === "allow") {
    assert(terminal.completed, "allow did not produce tool.call_completed");
    assert(fileExists, `allowed write did not create ${target}`);
    const content = readFileSync(target, "utf8").trim();
    assert(content.includes("AETHER_I4_PERMISSION_OK"), `unexpected file content: ${content}`);
  } else {
    assert(terminal.failed, "deny did not produce tool.call_failed");
    assert(!fileExists, `denied write created ${target}`);
  }
  return {
    sessionId: session.id,
    decision,
    target,
    runTerminal: terminal.runTerminal.type,
    fileExists,
    toolErrorCode: terminal.failed?.payload?.error?.code ?? null,
  };
}

async function createSessionViaUi(title) {
  const before = await sessions();
  const beforeIds = new Set(before.map((item) => item.id));
  const expanded = await page.getAttribute("[data-testid='new-session-open']", "aria-expanded");
  if (expanded === "true") {
    await page.click("[data-testid='new-session-open']");
  }
  await page.click("[data-testid='new-session-open']");
  await page.waitForSelector("[data-testid='session-create-form'][data-open='true']", {
    state: "attached",
    timeout: 10_000,
  });
  // ADR-047 D-047-5：省略权限档位默认 danger_full_access；新会话必须绑定工作区。
  await page.click("[data-testid='new-session-workspace-picker']");
  await page.waitForSelector("[data-testid='new-session-workspace-menu']", {
    state: "visible",
    timeout: 5_000,
  });
  const workspaceOption = page.locator(".new-session-workspace-option", { hasText: "i4-real" }).first();
  await workspaceOption.waitFor({ state: "visible", timeout: 15_000 });
  await workspaceOption.click();
  await page.waitForSelector("[data-testid='new-session-workspace-menu']", {
    state: "detached",
    timeout: 5_000,
  });
  await page.waitForFunction(
    (id) => {
      const select = document.querySelector("[data-testid='session-runtime-select']");
      return select instanceof HTMLSelectElement && Array.from(select.options).some((option) => option.value === id);
    },
    runtimeId,
    { timeout: 15_000 },
  );
  await setSelectValue("session-runtime-select", runtimeId);
  try {
    await page.waitForFunction(
      (id) => {
        const select = document.querySelector("[data-testid='session-provider-select']");
        return (
          select instanceof HTMLSelectElement &&
          Array.from(select.options).some((option) => option.value === id)
        );
      },
      providerId,
      { timeout: 20_000 },
    );
  } catch (error) {
    const form = await dumpCreateFormState().catch(() => null);
    throw new Error(`${error.message} form=${JSON.stringify(form)}`);
  }
  await setSelectValue("session-provider-select", providerId);
  await setInputValue("session-model-input", model);
  await page.waitForFunction(
    () => {
      const submit = document.querySelector("[data-testid='session-create-submit']");
      return submit instanceof HTMLButtonElement && !submit.disabled;
    },
    undefined,
    { timeout: 20_000 },
  );
  await page
    .locator("[data-testid='session-create-submit']")
    .evaluate((element) => element.click());
  const created = await waitFor(
    async () => {
      const list = await sessions();
      return list.find((item) => !beforeIds.has(item.id)) ?? null;
    },
    120_000,
    `session_create via UI (${title})`,
  );
  currentSessionId = created.id;
  const item = `[data-testid='workspace-session'][data-session-id='${created.id}']`;
  await page.waitForSelector(item, { timeout: 30_000 });
  await page.click(item);
  await page.waitForSelector(`${item}[data-active='true']`, { timeout: 15_000 });
  // status-bar 在会话操作下拉里（默认隐藏）；这里只确认锚点已挂载。
  await page.waitForSelector("[data-testid='status-bar']", { state: "attached", timeout: 15_000 });
  return created;
}

async function createSessionViaRpc(title, permissionMode) {
  const created = await rpcOk("session_create", {
    runtime_id: runtimeId,
    title,
    provider_id: providerId,
    model,
    permission_mode: permissionMode,
  });
  assert(typeof created?.id === "string", "session_create via RPC returned no id");
  currentSessionId = created.id;
  // RPC 创建不会推入渲染进程的 session 状态；重载后再从工作区树打开。
  await reloadUi();
  const item = `[data-testid='workspace-session'][data-session-id='${created.id}']`;
  await page.waitForSelector(item, { timeout: 30_000 });
  await page.click(item);
  await page.waitForSelector(`${item}[data-active='true']`, { timeout: 15_000 });
  return created;
}

async function sendViaUi(sessionId, text) {
  const input = page.locator("[data-testid='composer-input']");
  await input.waitFor({ state: "visible", timeout: 10_000 });
  await input.fill(text);
  const send = page.locator("[data-testid='composer-send']");
  await send.waitFor({ state: "visible", timeout: 10_000 });
  await page.waitForFunction(
    () => {
      const button = document.querySelector("[data-testid='composer-send']");
      return button instanceof HTMLButtonElement && !button.disabled;
    },
    undefined,
    { timeout: 10_000 },
  );
  await send.click();
  await waitFor(
    async () => {
      const data = await messages(sessionId);
      const messagesList = Array.isArray(data.messages) ? data.messages : [];
      return messagesList.some(
        (message) =>
          message.role === "user" &&
          String(typeof message.content === "string" ? message.content : JSON.stringify(message.content)).includes(
            text.slice(0, 24),
          ),
      );
    },
    30_000,
    "user message via UI",
  );
}

async function allowPermissionIfPending() {
  const card = page.locator("[data-testid='permission-card'][data-status='pending']");
  if ((await card.count()) === 0) return false;
  if (!(await card.first().isVisible().catch(() => false))) return false;
  const allow = page.locator("[data-testid='permission-allow-once']");
  if ((await allow.count()) === 0) return false;
  await allow.first().click();
  return true;
}

async function dumpCreateFormState() {
  return page.evaluate(() => {
    const get = (selector) => document.querySelector(selector);
    const runtime = get("[data-testid='session-runtime-select']");
    const provider = get("[data-testid='session-provider-select']");
    return {
      createOpen: get("[data-testid='session-create-form']")?.getAttribute("data-open") ?? null,
      runtime: runtime?.value ?? null,
      runtimeOptions: Array.from(runtime?.options ?? []).map((option) => option.value),
      providerExists: Boolean(provider),
      provider: provider?.value ?? null,
      providerOptions: Array.from(provider?.options ?? []).map((option) => ({
        value: option.value,
        text: option.textContent?.trim() ?? "",
      })),
      model: get("[data-testid='session-model-input']")?.value ?? null,
      submitDisabled: get("[data-testid='session-create-submit']")?.disabled ?? null,
    };
  });
}

async function setSelectValue(testid, value) {
  await page.locator(`[data-testid='${testid}']`).evaluate((select, next) => {
    const element = /** @type {HTMLSelectElement} */ (select);
    element.value = next;
    element.dispatchEvent(new Event("input", { bubbles: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
  }, value);
}

async function setInputValue(testid, value) {
  await page.locator(`[data-testid='${testid}']`).evaluate((input, next) => {
    const element = /** @type {HTMLInputElement} */ (input);
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(element, next);
    element.dispatchEvent(new Event("input", { bubbles: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
  }, value);
}

async function openSettingsTab(tab) {
  await page.click("[data-testid='user-menu-toggle']");
  await page.waitForSelector("[data-testid='user-menu'].show", { timeout: 5_000 });
  await page.click("[data-testid='settings-open']");
  await page.waitForSelector("[data-testid='settings-page']", { timeout: 10_000 });
  await page.click(`[data-testid='settings-tab-${tab}']`);
}

async function closeOverlay() {
  const back = page.locator("[data-testid='overlay-back']:visible").last();
  await back.click();
  await page
    .waitForSelector("[data-testid='settings-page']", { state: "detached", timeout: 5_000 })
    .catch(() => {});
}

async function assertVisible(testid) {
  await page.waitForSelector(`[data-testid='${testid}']`, { state: "visible", timeout: 10_000 });
}

async function recoverAfterFailure() {
  if (!page) return;
  await page
    .locator("[data-testid='overlay-back']:visible")
    .last()
    .click({ timeout: 2_000 })
    .catch(() => {});
  if (currentSessionId) {
    await rpcRaw("session_interrupt", { session_id: currentSessionId }).catch(() => {});
    await waitIdle(currentSessionId).catch(() => {});
  }
}

async function screenshot(name) {
  if (!page || !evidenceDir) return;
  try {
    await page.screenshot({ path: path.join(evidenceDir, `${name}.png`), fullPage: true });
  } catch {
    // best effort
  }
}

async function assistantTextFor(sessionId) {
  const data = await messages(sessionId);
  const list = Array.isArray(data.messages) ? data.messages : [];
  return list
    .filter((message) => message.role === "assistant")
    .map((message) =>
      typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? message),
    )
    .join("\n");
}

async function reloadUi() {
  await page.reload({ waitUntil: "domcontentloaded", timeout: 30_000 });
  await page.waitForSelector("[data-testid='workbench']", { timeout: 20_000 });
  await waitFor(
    async () => {
      const state = await app.evaluate(() => globalThis.__aetherShell?.snapshot?.() ?? null);
      return state?.ready ? state : null;
    },
    40_000,
    "reload daemon initialize",
  );
  await waitFor(async () => (await rpcRaw("health", {}))?.ok === true, 30_000, "reload health");
}

async function seedProvider() {
  const value = await rpcOk("providers_list", {});
  const providers = Array.isArray(value) ? value : (value?.providers ?? []);
  let provider = providers.find((item) => item.type === "opencode");
  let id;
  if (provider) {
    id = provider.id;
    const updated = await rpcRaw("provider_update", {
      id,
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
    id = created?.id ?? created?.provider_id;
    assert(typeof id === "string", "provider_create returned no id");
  }
  const added = await rpcRaw("provider_model_add", {
    provider_id: id,
    model_id: model,
    display_name: model,
  });
  if (!added.ok) {
    const after = await rpcOk("providers_list", {});
    const list = Array.isArray(after) ? after : (after?.providers ?? []);
    const current = list.find((item) => item.id === id);
    const exists = (current?.models ?? []).some(
      (item) => (item.model_id ?? item.id ?? item.model) === model,
    );
    assert(exists, `provider_model_add failed and model not present: ${JSON.stringify(added.error)}`);
  }
  await rpcRaw("provider_model_toggle", { provider_id: id, model_id: model, enabled: true });
  return id;
}

async function seedWorkspace() {
  // ADR-044 I4c Stage 1b：danger_full_access 需要工作区作为 sandbox 基座；
  // 先创建并绑定产品工作区，UI/RPC 新建会话无需再显式传 workspace_id。
  const created = await rpcOk("workspace_create", {
    name: "i4-real",
    root_path: workspace.product,
  });
  const workspaceId = created?.workspace_id ?? created?.id;
  assert(typeof workspaceId === "string", "workspace_create returned no workspace_id");
  await rpcOk("workspace_set", { workspace_id: workspaceId });
  return workspaceId;
}

async function sessions() {
  const value = await rpcOk("session_list", {});
  return Array.isArray(value) ? value : (value?.sessions ?? []);
}

async function messages(sessionId) {
  return rpcOk("messages_page", { session_id: sessionId, limit: 500 });
}

async function waitIdle(sessionId) {
  return waitFor(
    async () => {
      const list = await sessions();
      const session = list.find((item) => item.id === sessionId);
      if (!session) return null;
      if (session.status === "failed") throw new Error(`session ${sessionId} failed`);
      return session.status === "idle" ? session : null;
    },
    120_000,
    `session ${sessionId} idle`,
  );
}

function readMatrix() {
  const file = path.join(root, "docs", "qa", "real-adapter-matrix.json");
  return JSON.parse(readFileSync(file, "utf8"));
}

function makeWorkspace() {
  const base = process.env.AETHER_I4_WORK_BASE
    ? path.resolve(process.env.AETHER_I4_WORK_BASE)
    : path.join(root, "dist-out", "i4-e2e", "work");
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(path.join(base, "run-"));
  const dataDir = path.join(dir, "data");
  const userData = path.join(dir, "user");
  const downloads = path.join(dir, "downloads");
  const outside = path.join(dir, "outside");
  const product = path.join(dir, "workspace");
  const tmp = path.join(dir, "tmp");
  for (const item of [dataDir, userData, downloads, outside, product, tmp]) mkdirSync(item, { recursive: true });
  return { root: dir, dataDir, userData, downloads, outside, product, tmp };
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

function countEvents(events, type) {
  return (events ?? []).filter((event) => event.type === type).length;
}

/** RPC 错误：优先 business_code，其次 aether_code，最后 JSON-RPC code。 */
function errorCodeOf(error) {
  return error?.data?.business_code ?? error?.data?.aether_code ?? error?.code ?? null;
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

function safeRemove(target) {
  if (process.env.AETHER_I4_KEEP_WORKSPACE === "1") {
    console.warn(`[i4-real] keep workspace: ${target}`);
    return;
  }
  try {
    rmSync(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch (error) {
    console.warn(`[i4-real] cleanup failed (ignored): ${target} ${error.message}`);
  }
}

function getArg(name, fallback) {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}
