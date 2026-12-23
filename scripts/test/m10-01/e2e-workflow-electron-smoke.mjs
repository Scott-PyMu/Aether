#!/usr/bin/env node
/**
 * M10-01 / 设计 v1.1：真实 Electron 桌面产物打开/另存/PDF + 真实模型供应商规划冒烟。
 *
 * 运行前提：
 *   - `apps/desktop/dist/index.html` 与 `apps/desktop/electron/dist/main.cjs` 已构建；
 *   - `target/debug/aetherd(.exe)` 已构建；
 *   - 真实 OpenCode Go 密钥：`AETHER_OPENCODE_KEY` 或 `AETHER_OPENCODE_KEY_FILE`
 *     （默认 `%LOCALAPPDATA%\Temp\opencode\opencode-go.key`，不回显、不落盘到工作区）。
 *
 * 覆盖：
 *   1. 真实 Electron + 真实 aetherd 启动，临时数据目录内通过 RPC 播种 OpenCode Go 与模型；
 *   2. 确定性播种一次成功运行和受管 PDF 产物（真实 SQLite + 受管目录文件）；
 *   3. 运行视图“打开 PDF” → Electron `setWindowOpenHandler` 拦截自定义协议 →
 *      daemon `workflow_artifact_export` 导出临时文件 → `shell.openPath`（测试替身记录路径）；
 *   4. 运行视图“另存” → 原生另存为对话框（默认测试替身返回目标；
 *      `AETHER_WORKFLOW_SMOKE_REAL_SAVE_DIALOG=1` 时驱动真实系统另存对话框）→
 *      `ref_pick(save)` → `workflow_artifact_export` 写出目标文件并提示保存路径；
 *   5. 退出时清理桌面预览临时目录；
 *   6. 真实模型供应商规划：daemon `workflow_plan` RPC + Workflows Studio 一句话编排 UI，
 *      验证真实 OpenCode Go 模型返回的规划可落到画布并自动保存。
 *
 * 环境变量：
 *   AETHER_OPENCODE_KEY / AETHER_OPENCODE_KEY_FILE
 *   AETHER_WORKFLOW_SMOKE_MODEL  （默认 deepseek-v4.1-flash）
 *   AETHER_WORKFLOW_SMOKE_REAL_VIEWER=1 （不替换 shell.openPath，真实弹出系统默认 PDF 查看器）
 *   AETHER_WORKFLOW_SMOKE_REAL_SAVE_DIALOG=1 （不替换 dialog.showSaveDialog，驱动真实系统另存对话框）
 *   AETHER_WORKFLOW_SMOKE_KEEP=1 （保留工作目录供排查；默认成功/失败后清理）
 */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync as fsRealpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

import { resolveElectronExecutable } from "../../ci/electron-bin.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const appRoot = path.join(root, "apps", "desktop");
const daemonPath = path.join(
  root,
  "target",
  "debug",
  process.platform === "win32" ? "aetherd.exe" : "aetherd",
);
const requireFromDesktop = createRequire(path.join(appRoot, "package.json"));
const { _electron } = requireFromDesktop("playwright-core");
const APP_URL = "aether://app/index.html";
const model = process.env.AETHER_WORKFLOW_SMOKE_MODEL?.trim() || "deepseek-v4.1-flash";
const keepWorkspace = process.env.AETHER_WORKFLOW_SMOKE_KEEP === "1";
const realViewer = process.env.AETHER_WORKFLOW_SMOKE_REAL_VIEWER === "1";
const realSaveDialog = process.env.AETHER_WORKFLOW_SMOKE_REAL_SAVE_DIALOG === "1";
const PDF_NAME = "周报.pdf";
const MARKDOWN_NAME = "周报摘要.md";
const EXPECTED_WORKFLOW_NAME = "真实模型规划周报";

const results = [];
function record(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  ${detail}` : ""}`);
}
function assert(name, condition, detail = "") {
  if (!condition) throw new Error(detail || name);
}
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
async function waitFor(fn, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(150);
  }
  throw new Error(`等待超时：${label}${lastError ? `（${lastError.message}）` : ""}`);
}

function readKey() {
  const envKey = process.env.AETHER_OPENCODE_KEY?.trim();
  if (envKey) return { key: envKey, source: "env" };
  const file =
    process.env.AETHER_OPENCODE_KEY_FILE ??
    path.join(
      process.env.LOCALAPPDATA ?? process.env.TEMP ?? tmpdir(),
      "Temp",
      "opencode",
      "opencode-go.key",
    );
  try {
    const key = readFileSync(file, "utf8").replace(/^\uFEFF/, "").trim();
    if (key) return { key, source: "file" };
  } catch {
    // fall through
  }
  console.error(`[workflow-smoke] 缺少 OpenCode Go 密钥（AETHER_OPENCODE_KEY 或 ${file}）`);
  process.exit(2);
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

function makeWorkspace() {
  const base = path.join(root, "dist-out", "m10-01-real-e2e");
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(path.join(base, "run-"));
  const ws = {
    root: dir,
    dataDir: path.join(dir, "data"),
    userData: path.join(dir, "user"),
    registry: path.join(dir, "registry"),
    downloads: path.join(dir, "downloads"),
    out: path.join(dir, "out"),
    tmp: path.join(dir, "tmp"),
    product: path.join(dir, "workspace"),
  };
  for (const item of [ws.dataDir, ws.userData, ws.registry, ws.downloads, ws.out, ws.tmp, ws.product]) {
    mkdirSync(item, { recursive: true });
  }
  // Windows 原生另存对话框依赖用户配置目录下的标准已知文件夹；
  // 测试隔离 USERPROFILE 后必须补齐这些目录，否则对话框会弹出“位置不可用”。
  for (const item of [
    path.join(ws.root, "AppData", "Roaming"),
    path.join(ws.root, "AppData", "Local"),
    path.join(ws.root, "Documents"),
    path.join(ws.root, "Desktop"),
  ]) {
    mkdirSync(item, { recursive: true });
  }
  return ws;
}

function launchEnv(ws) {
  const env = { ...process.env };
  // 密钥只经 RPC 播种到供应商密钥库，不透传给 Electron/daemon 子进程。
  delete env.AETHER_OPENCODE_KEY;
  delete env.AETHER_OPENCODE_KEY_FILE;
  return {
    ...env,
    AETHER_E2E: "1",
    AETHER_USER_DATA_DIR: ws.userData,
    AETHER_DATA_DIR: ws.dataDir,
    AETHER_DATA_LOCATION_FILE: path.join(ws.root, "data-location.json"),
    AETHER_RUNTIME_REGISTRY_DIR: ws.registry,
    AETHER_E2E_DOWNLOADS_DIR: ws.downloads,
    AETHER_SKIP_KEYCHAIN_PREFLIGHT: "1",
    AETHER_SECRETS_PASSPHRASE: "m10-01-real-smoke-passphrase",
    AETHERD_BIN: daemonPath,
    USERPROFILE: ws.root,
    HOME: ws.root,
    TEMP: ws.tmp,
    TMP: ws.tmp,
  };
}

async function launch(ws, electronPath) {
  const env = launchEnv(ws);
  const args = [...(process.platform === "win32" ? ["--no-sandbox"] : []), root];
  return _electron.launch({
    executablePath: electronPath,
    args,
    cwd: root,
    env,
    timeout: 30_000,
  });
}

/** Windows 下偶发首启窗口延迟：超时关闭后重试一次，避免把环境抖动误判为失败。 */
async function launchReady(ws, electronPath) {
  let lastError = null;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    let app = null;
    try {
      app = await launch(ws, electronPath);
      const page = await waitReady(app);
      return { app, page };
    } catch (error) {
      lastError = error;
      if (app !== null) await closeApp(app);
      await sleep(1_000);
    }
  }
  throw lastError ?? new Error("Electron 启动失败");
}

async function waitReady(app) {
  const page = await waitFor(
    async () => {
      const pages = app.windows().filter((item) => !item.isClosed());
      return pages.find((item) => item.url() === APP_URL) ?? null;
    },
    30_000,
    "Electron 主窗口",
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
  await waitFor(async () => (await rpcRaw(page, "health", {}))?.ok === true, 30_000, "health");
  return page;
}

async function rpcRaw(page, method, params) {
  return page.evaluate(
    ([name, value]) => window.aether.rpc(name, value),
    [method, params],
  );
}

async function rpcOk(page, method, params) {
  const envelope = await rpcRaw(page, method, params);
  if (!envelope || envelope.ok !== true) {
    throw new Error(`RPC ${method} 失败：${JSON.stringify(envelope?.error ?? envelope)}`);
  }
  return envelope.result;
}

async function closeApp(app) {
  try {
    await Promise.race([app.close(), sleep(10_000)]);
  } catch {
    // 已退出/竞态。
  }
  await sleep(800);
}

async function patchDialogs(
  app,
  {
    savePath = null,
    openPath = null,
    useRealViewer = false,
    openError = "",
    useRealSaveDialog = false,
  } = {},
) {
  await app.evaluate(
    ({ dialog, shell }, payload) => {
      globalThis.__artifactOpenCalls = [];
      if (typeof payload.openError === "string" && payload.openError.length > 0) {
        shell.openPath = async (target) => {
          globalThis.__artifactOpenCalls.push({
            target,
            error: payload.openError,
            real: false,
          });
          return payload.openError;
        };
      } else if (payload.useRealViewer) {
        // 真实调用系统默认查看器；仍捕获路径与 shell.openPath 返回值。
        const originalOpenPath = shell.openPath.bind(shell);
        shell.openPath = async (target) => {
          const error = await originalOpenPath(target);
          globalThis.__artifactOpenCalls.push({ target, error, real: true });
          return error;
        };
      } else {
        shell.openPath = async (target) => {
          globalThis.__artifactOpenCalls.push({ target, error: "", real: false });
          return "";
        };
      }
      if (!payload.useRealSaveDialog) {
        dialog.showSaveDialog = async () => ({
          canceled: payload.savePath === null,
          filePath: payload.savePath ?? "",
        });
      }
      dialog.showOpenDialog = async () => ({
        canceled: payload.openPath === null,
        filePaths: payload.openPath === null ? [] : [payload.openPath],
      });
    },
    { savePath, openPath, useRealViewer, openError, useRealSaveDialog },
  );
}

function scheduleRealSaveDialogConfirm(ws) {
  const logPath = path.join(ws.root, "save-dialog-helper.log");
  const scriptPath = path.join(ws.tmp, "real-save-dialog.ps1");
  const script = `param([string]$Title, [string]$LogPath)
$ErrorActionPreference = 'Stop'
Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public class AetherSaveDialog {
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lParam);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder sb, int max);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder sb, int max);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);
  public static IntPtr FindDialog(string title) {
    IntPtr found = IntPtr.Zero;
    EnumWindows((h, l) => {
      var sb = new StringBuilder(256); GetWindowText(h, sb, 256);
      var cb = new StringBuilder(64); GetClassName(h, cb, 64);
      if (sb.ToString() == title && cb.ToString() == "#32770") { found = h; return false; }
      return true;
    }, IntPtr.Zero);
    return found;
  }
}
"@
for ($i = 0; $i -lt 200; $i++) {
  $handle = [AetherSaveDialog]::FindDialog($Title)
  if ($handle -ne [IntPtr]::Zero) {
    Add-Content -Path $LogPath -Value "found at $i"
    Start-Sleep -Milliseconds 800
    for ($attempt = 0; $attempt -lt 8; $attempt++) {
      $handle = [AetherSaveDialog]::FindDialog($Title)
      if ($handle -eq [IntPtr]::Zero) { break }
      [void][AetherSaveDialog]::PostMessage($handle, 0x0111, [IntPtr]1, [IntPtr]::Zero)
      Add-Content -Path $LogPath -Value "posted IDOK attempt $attempt"
      Start-Sleep -Milliseconds 400
    }
    exit 0
  }
  Start-Sleep -Milliseconds 100
}
Add-Content -Path $LogPath -Value "dialog not found"
exit 1
`;
  writeFileSync(scriptPath, `\uFEFF${script}`, "utf8");
  return spawn(
    "powershell.exe",
    [
      "-NoProfile",
      "-WindowStyle",
      "Hidden",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      scriptPath,
      "-Title",
      "另存产物",
      "-LogPath",
      logPath,
    ],
    { stdio: "ignore", windowsHide: true },
  );
}

function viewerWindowTitles(fileName) {
  if (process.platform !== "win32") return [];
  const script = [
    "$name = $env:AETHER_VIEWER_WINDOW_NAME",
    "Get-Process | Where-Object { $_.MainWindowTitle -and $_.MainWindowTitle.Contains($name) } | ForEach-Object { $_.MainWindowTitle }",
  ].join("; ");
  const result = spawnSync("powershell.exe", ["-NoProfile", "-Command", script], {
    encoding: "utf8",
    env: { ...process.env, AETHER_VIEWER_WINDOW_NAME: fileName },
    timeout: 15_000,
  });
  return (result.stdout ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function closeViewerWindows(fileName) {
  if (process.platform !== "win32") return;
  const script = [
    "$name = $env:AETHER_VIEWER_WINDOW_NAME",
    "$targets = @(Get-Process | Where-Object { $_.MainWindowTitle -and $_.MainWindowTitle.Contains($name) })",
    "$ids = @($targets | ForEach-Object { $_.Id })",
    "foreach ($target in $targets) { $target.CloseMainWindow() | Out-Null }",
    "$deadline = (Get-Date).AddSeconds(5)",
    "while ((Get-Date) -lt $deadline) {",
    "  $alive = @($ids | Where-Object { Get-Process -Id $_ -ErrorAction SilentlyContinue })",
    "  if ($alive.Count -eq 0) { break }",
    "  Start-Sleep -Milliseconds 200",
    "}",
    "foreach ($id in $ids) {",
    "  $process = Get-Process -Id $id -ErrorAction SilentlyContinue",
    "  if ($process) { Stop-Process -Id $id -Force -ErrorAction SilentlyContinue }",
    "}",
    "Start-Sleep -Milliseconds 500",
  ].join("\n");
  spawnSync("powershell.exe", ["-NoProfile", "-Command", script], {
    encoding: "utf8",
    env: { ...process.env, AETHER_VIEWER_WINDOW_NAME: fileName },
    timeout: 20_000,
  });
}

function workflowGraph() {
  return {
    schema_version: 2,
    name: "桌面冒烟流程",
    description: "真实 Electron 产物与模型规划冒烟",
    workspace_id: null,
    concurrency: "serial",
    enabled: false,
    nodes: [
      {
        id: "t1",
        type: "trigger",
        title: "定时入口",
        position: { x: 80, y: 160 },
        trigger: { kind: "schedule", expression: "0 9 * * 1" },
      },
      {
        id: "o1",
        type: "output",
        title: "交付周报",
        position: { x: 440, y: 160 },
        deliverables: [{ edge_id: "e1", name: PDF_NAME }],
      },
    ],
    edges: [
      {
        id: "e1",
        from_node: "t1",
        from_port: "out",
        to_node: "o1",
        to_port: "in",
        artifact: PDF_NAME,
      },
    ],
    layout: { version: 1, zoom: 1 },
  };
}

async function seedProviderAndWorkflow(page, key) {
  const value = await rpcOk(page, "providers_list", {});
  const providers = Array.isArray(value) ? value : (value?.providers ?? []);
  const provider =
    providers.find((item) => item.type === "opencode") ??
    providers.find((item) => item.provider_type === "opencode");
  assert("内置 OpenCode Go 供应商存在", provider && typeof provider.id === "string");
  await rpcOk(page, "provider_update", {
    id: provider.id,
    name: provider.name,
    api_key: key,
    enabled: true,
  });
  const added = await rpcRaw(page, "provider_model_add", {
    provider_id: provider.id,
    model_id: model,
    display_name: model,
  });
  if (!added.ok) {
    const after = await rpcOk(page, "providers_list", {});
    const list = Array.isArray(after) ? after : (after?.providers ?? []);
    const current = list.find((item) => item.id === provider.id);
    const exists = (current?.models ?? []).some(
      (item) => (item.model_id ?? item.id ?? item.model) === model,
    );
    assert("真实模型已登记", exists, JSON.stringify(added.error));
  }
  await rpcRaw(page, "provider_model_toggle", {
    provider_id: provider.id,
    model_id: model,
    enabled: true,
  });
  const graph = workflowGraph();
  const created = await rpcOk(page, "workflow_create", {
    name: graph.name,
    description: graph.description,
    definition: graph,
  });
  const workflowId = created?.workflow_id ?? created?.id;
  assert("工作流创建返回 workflow_id", typeof workflowId === "string");
  const detail = await rpcOk(page, "workflow_get", { workflow_id: workflowId });
  record(
    "真实 daemon：内置 OpenCode Go 播种密钥与模型，并创建工作流",
    typeof provider.id === "string" && typeof workflowId === "string",
    `provider=${provider.id} model=${model} workflow=${workflowId}`,
  );
  return { providerId: provider.id, workflowId, definition: detail.definition ?? graph };
}

function findMainDb(dataDir) {
  const currentPath = path.join(dataDir, "CURRENT");
  if (existsSync(currentPath)) {
    try {
      const pointer = JSON.parse(readFileSync(currentPath, "utf8"));
      if (typeof pointer.generation === "string") {
        const candidate = path.join(dataDir, "generations", pointer.generation, "aether.db");
        if (existsSync(candidate)) return { dbPath: candidate, generationDir: path.dirname(candidate) };
      }
    } catch {
      // fall through
    }
  }
  const generations = path.join(dataDir, "generations");
  if (!existsSync(generations)) throw new Error(`缺少 generations 目录：${generations}`);
  const candidates = readdirSync(generations, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(generations, entry.name, "aether.db"))
    .filter((candidate) => existsSync(candidate))
    .sort((left, right) => statSync(right).mtimeMs - statSync(left).mtimeMs);
  if (candidates.length === 0) throw new Error("未找到主库 aether.db");
  return { dbPath: candidates[0], generationDir: path.dirname(candidates[0]) };
}

function buildPdf(text) {
  const content = `BT\n/F1 14 Tf\n40 70 Td\n(${text.replace(/[()\\]/g, "\\$&")}) Tj\nET\n`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 320 140] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${Buffer.byteLength(content, "ascii")} >>\nstream\n${content}endstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let body = "%PDF-1.4\n";
  const offsets = [0];
  objects.forEach((object, index) => {
    offsets.push(Buffer.byteLength(body, "ascii"));
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xrefOffset = Buffer.byteLength(body, "ascii");
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let index = 1; index <= objects.length; index += 1) {
    body += `${String(offsets[index]).padStart(10, "0")} 00000 n \n`;
  }
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(body, "ascii");
}

function seedArtifactRows(ws, workflowId, snapshot, pdfBytes) {
  const { dbPath, generationDir } = findMainDb(ws.dataDir);
  const runId = ulid();
  const artifactId = ulid();
  const relativePath = `workflow-artifacts/${runId}/node-1/pdf-1/report.pdf`;
  const sourcePath = path.join(ws.dataDir, relativePath);
  mkdirSync(path.dirname(sourcePath), { recursive: true });
  writeFileSync(sourcePath, pdfBytes);
  const summaryId = ulid();
  const summaryText = "# 周报摘要\n\n真实桌面冒烟：非 PDF 受管产物打开路径。\n";
  const summaryBytes = Buffer.from(summaryText, "utf8");
  const summaryRelativePath = `workflow-artifacts/${runId}/node-1/md-1/summary.md`;
  const summarySourcePath = path.join(ws.dataDir, summaryRelativePath);
  mkdirSync(path.dirname(summarySourcePath), { recursive: true });
  writeFileSync(summarySourcePath, summaryBytes);
  const now = Date.now();
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA foreign_keys = ON");
    db.exec("BEGIN IMMEDIATE");
    db.prepare(
      `INSERT INTO workflow_runs_v2 (
        id, workflow_id, definition_version, snapshot_json, source_kind, source_id,
        source_key, entry_node_id, queue_seq, status, run_kind, concurrency_mode,
        session_id, workspace_id, workspace_root, task_id, task_enqueue_seq,
        input_json, error, result_json, created_at, started_at, finished_at,
        cancel_requested_at, base_branch, base_commit, run_branch, worktree_path,
        cleanup_state, changes_json
      ) VALUES (
        ?, ?, 1, ?, 'test', NULL, NULL, 't1', 1, 'succeeded', 'test', 'serial',
        NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, ?, ?, ?, NULL, NULL, NULL,
        NULL, NULL, 'none', NULL
      )`,
    ).run(runId, workflowId, JSON.stringify(snapshot), now - 1000, now - 900, now);
    db.prepare(
      `INSERT INTO workflow_artifacts_v2 (
        id, run_id, node_exec_id, name, kind, relative_path, size_bytes,
        is_final, meta_json, created_at
      ) VALUES (?, ?, NULL, ?, 'pdf', ?, ?, 1, ?, ?)`,
    ).run(artifactId, runId, PDF_NAME, relativePath, pdfBytes.length, JSON.stringify({}), now);
    db.prepare(
      `INSERT INTO workflow_artifacts_v2 (
        id, run_id, node_exec_id, name, kind, relative_path, size_bytes,
        is_final, meta_json, created_at
      ) VALUES (?, ?, NULL, ?, 'markdown', ?, ?, 1, ?, ?)`,
    ).run(
      summaryId,
      runId,
      MARKDOWN_NAME,
      summaryRelativePath,
      summaryBytes.length,
      JSON.stringify({ preview: summaryText }),
      now + 1,
    );
    db.exec("COMMIT");
  } finally {
    db.close();
  }
  // 直接写库后移除干净关闭指纹，启动走全量一致性检查，不依赖旧指纹。
  const sidecar = path.join(generationDir, "clean_shutdown.json");
  if (existsSync(sidecar)) rmSync(sidecar, { force: true });
  return {
    runId,
    artifactId,
    sourcePath,
    summaryId,
    summaryName: MARKDOWN_NAME,
    summarySourcePath,
    summaryBytes,
  };
}

async function openWorkflowsAndRun(page, workflowId) {
  await page.click("[data-testid='workflow-open']");
  await page.waitForSelector("[data-testid='workflow-page']", { timeout: 15_000 });
  const item = page.locator(
    `[data-testid='workflow-item'][data-workflow-id='${workflowId}']`,
  );
  await item.waitFor({ timeout: 15_000 });
  await item.locator("button.wf-list-card-main").click();
  await page.waitForSelector("[data-testid='wf-studio']", { timeout: 15_000 });
  await page.click("[data-testid='wf-open-runs']");
  await page.waitForSelector("[data-testid='workflow-run-view']", { timeout: 15_000 });
  await page.waitForSelector(`[data-testid='wf-artifact-preview-${PDF_NAME}']`, {
    timeout: 15_000,
  });
}

async function main() {
  if (!existsSync(path.join(appRoot, "dist", "index.html"))) {
    console.error("[workflow-smoke] 缺少 renderer 构建产物 apps/desktop/dist/index.html（先 pnpm build:desktop）");
    process.exit(2);
  }
  if (!existsSync(path.join(appRoot, "electron", "dist", "main.cjs"))) {
    console.error("[workflow-smoke] 缺少 Electron 构建产物 apps/desktop/electron/dist/main.cjs");
    process.exit(2);
  }
  if (!existsSync(daemonPath)) {
    console.error(`[workflow-smoke] 缺少 aetherd：${daemonPath}`);
    process.exit(2);
  }
  const keyInfo = readKey();
  const electronPath = resolveElectronExecutable({ repoRoot: root });
  const ws = makeWorkspace();
  console.log(`[workflow-smoke] Electron=${electronPath}`);
  console.log(`[workflow-smoke] aetherd=${daemonPath} model=${model} key=${keyInfo.source} viewer=${realViewer ? "real" : "mock"}`);
  console.log(`[workflow-smoke] workspace=${ws.root}`);

  let app = null;
  let page = null;
  try {
    // ---------- 阶段 1：真实初始化 + 播种真实供应商与工作流 ----------
    ({ app, page } = await launchReady(ws, electronPath));
    const seeded = await seedProviderAndWorkflow(page, keyInfo.key);
    await closeApp(app);
    app = null;

    // ---------- 阶段 2：确定性播种受管 PDF 运行/产物 ----------
    const pdfBytes = buildPdf("Aether Workflow Smoke PDF - desktop open and save");
    const artifact = seedArtifactRows(
      ws,
      seeded.workflowId,
      seeded.definition,
      pdfBytes,
    );
    record(
      "真实数据库与受管目录播种成功运行 + 最终 PDF 产物",
      existsSync(artifact.sourcePath),
      `run=${artifact.runId} artifact=${artifact.artifactId}`,
    );

    // ---------- 阶段 3：真实 Electron 打开/另存 PDF ----------
    ({ app, page } = await launchReady(ws, electronPath));
    const runGet = await rpcOk(page, "workflow_run_get", {
      workflow_run_id: artifact.runId,
      include_nodes: true,
    });
    assert(
      "真实 daemon 可读播种运行与产物",
      Array.isArray(runGet.artifacts) &&
        runGet.artifacts.some((entry) => entry.id === artifact.artifactId && entry.kind === "pdf") &&
        runGet.artifacts.some(
          (entry) => entry.id === artifact.summaryId && entry.kind === "markdown",
        ),
      JSON.stringify(runGet.artifacts),
    );
    record("真实 daemon：workflow_run_get 返回播种 PDF 与非 PDF（Markdown）产物", true);

    const savePath = realSaveDialog
      ? path.join(fsRealpathSync.native(ws.downloads), PDF_NAME)
      : path.join(ws.out, "另存-周报.pdf");
    await patchDialogs(app, {
      savePath,
      openPath: ws.out,
      useRealViewer: realViewer,
      useRealSaveDialog: realSaveDialog,
    });
    await openWorkflowsAndRun(page, seeded.workflowId);
    const previewDirs = new Set();

    const pdfPreview = page.locator(`[data-testid='wf-artifact-preview-${PDF_NAME}']`);
    await pdfPreview.click();
    const openCalls = await waitFor(
      async () => {
        const calls = await app.evaluate(() => globalThis.__artifactOpenCalls ?? []);
        return calls.length > 0 ? calls : null;
      },
      20_000,
      "Electron shell.openPath 被调用",
    );
    const opened = openCalls[0];
    const openedPath = opened.target;
    assert("shell.openPath 无错误返回", opened.error === "", String(opened.error));
    assert("打开临时文件存在", existsSync(openedPath), openedPath);
    assert(
      "打开的是真实导出的 PDF 字节",
      readFileSync(openedPath).equals(pdfBytes),
      `${openedPath} bytes=${statSync(openedPath).size}`,
    );
    assert(
      "打开路径位于桌面预览临时目录且非受管源路径",
      openedPath.includes("aether-artifact-preview") &&
        !path.resolve(openedPath).startsWith(path.resolve(ws.dataDir)),
      openedPath,
    );
    if (realViewer) {
      const titles = await waitFor(
        async () => {
          const found = viewerWindowTitles(path.basename(openedPath));
          return found.length > 0 ? found : null;
        },
        25_000,
        "系统默认 PDF 查看器窗口弹出",
      );
      record(
        "真实系统默认 PDF 查看器窗口已弹出",
        true,
        `${titles[0]}（${path.basename(openedPath)}）`,
      );
      closeViewerWindows(path.basename(openedPath));
      await sleep(800);
    }
    const previewDir = path.dirname(openedPath);
    previewDirs.add(previewDir);
    record(
      realViewer
        ? "桌面“打开 PDF”：自定义协议 → 导出临时文件 → 真实系统默认查看器"
        : "桌面“打开 PDF”：自定义协议 → 导出临时文件 → shell.openPath",
      true,
      openedPath,
    );

    const saveDialogHelper = realSaveDialog ? scheduleRealSaveDialogConfirm(ws) : null;
    await page.click(`[data-testid='wf-artifact-save-${PDF_NAME}']`);
    await waitFor(
      async () => existsSync(savePath) && readFileSync(savePath).equals(pdfBytes),
      20_000,
      realSaveDialog ? "原生另存目标 PDF 文件写入" : "另存目标 PDF 文件写入",
    );
    if (saveDialogHelper !== null) {
      saveDialogHelper.kill();
    }
    await page.waitForSelector("[data-testid='wf-toast']", { timeout: 10_000 });
    const toastText = await page.locator("[data-testid='wf-toast']").textContent();
    assert("另存成功提示包含保存路径", toastText?.includes(savePath) ?? false, toastText ?? "");
    record(
      realSaveDialog
        ? "桌面“另存 PDF”：真实原生另存对话框 → ref_pick(save) → workflow_artifact_export"
        : "桌面“另存 PDF”：原生另存对话框 → ref_pick(save) → workflow_artifact_export",
      true,
      savePath,
    );

    // 非 PDF（Markdown）产物：走同一自定义协议导出与查看器打开路径。
    await patchDialogs(app, {
      savePath,
      openPath: ws.out,
      useRealViewer: realViewer,
    });
    await page.click(`[data-testid='wf-artifact-open-${artifact.summaryName}']`);
    const markdownOpenCalls = await waitFor(
      async () => {
        const calls = await app.evaluate(() => globalThis.__artifactOpenCalls ?? []);
        return calls.length > 0 ? calls : null;
      },
      20_000,
      "非 PDF shell.openPath 被调用",
    );
    const markdownOpened = markdownOpenCalls[0];
    assert("非 PDF shell.openPath 无错误返回", markdownOpened.error === "", String(markdownOpened.error));
    assert("非 PDF 临时文件存在", existsSync(markdownOpened.target), markdownOpened.target);
    assert(
      "非 PDF 打开的是真实导出的 Markdown 字节",
      readFileSync(markdownOpened.target).equals(artifact.summaryBytes),
      `${markdownOpened.target} bytes=${statSync(markdownOpened.target).size}`,
    );
    assert(
      "非 PDF 打开路径位于桌面预览临时目录",
      markdownOpened.target.includes("aether-artifact-preview"),
      markdownOpened.target,
    );
    previewDirs.add(path.dirname(markdownOpened.target));
    record(
      "桌面“打开非 PDF 产物”：自定义协议 → 导出 Markdown → shell.openPath",
      true,
      markdownOpened.target,
    );

    // 查看器失败分支：shell.openPath 返回错误时记录 artifact.open.failed 且不崩溃。
    const viewerFailure = "Aether smoke viewer open failure";
    await patchDialogs(app, {
      savePath,
      openPath: ws.out,
      openError: viewerFailure,
    });
    await page.click(`[data-testid='wf-artifact-open-${PDF_NAME}']`);
    const failureCalls = await waitFor(
      async () => {
        const calls = await app.evaluate(() => globalThis.__artifactOpenCalls ?? []);
        return calls.length > 0 ? calls : null;
      },
      20_000,
      "查看器失败分支调用记录",
    );
    assert(
      "查看器失败分支返回约定错误",
      failureCalls[0]?.error === viewerFailure,
      JSON.stringify(failureCalls[0]),
    );
    const shellLogPath = path.join(ws.dataDir, "logs", "shell.log");
    await waitFor(
      async () => {
        if (!existsSync(shellLogPath)) return false;
        return readFileSync(shellLogPath, "utf8").includes("artifact.open.failed");
      },
      10_000,
      "查看器失败写入 shell.log",
    );
    record(
      "查看器失败分支：shell.openPath 返回错误 → 记录 artifact.open.failed 且应用保持可用",
      true,
      viewerFailure,
    );
    // 后续保存/规划仍需正常壳交互：恢复默认对话框替身。
    await patchDialogs(app, { savePath, openPath: ws.out });

    // ---------- 阶段 4：真实模型供应商规划（RPC + UI） ----------
    await page.click("[data-testid='wf-run-back']");
    await page.waitForSelector("[data-testid='wf-studio']", { timeout: 10_000 });
    await page.click("[data-testid='wf-tab-chat']");
    const currentDetail = await rpcOk(page, "workflow_get", {
      workflow_id: seeded.workflowId,
    });
    const currentGraph = currentDetail.definition;
    const goal = `把工作流名称改为「${EXPECTED_WORKFLOW_NAME}」，不要修改节点、边或其他字段，只返回 update_meta 操作。`;
    const planEnvelope = await rpcRaw(page, "workflow_plan", {
      input: {
        goal,
        current_graph: {
          name: currentGraph.name,
          description: currentGraph.description ?? "",
          nodes: currentGraph.nodes,
          edges: currentGraph.edges,
        },
        bot_catalog: [],
        permissions: "read_only_planning_no_tools_no_bot_creation_no_enable",
      },
    });
    assert(
      "daemon workflow_plan 调用真实模型成功",
      planEnvelope?.ok === true &&
        Array.isArray(planEnvelope.result?.proposal?.operations),
      JSON.stringify(planEnvelope?.error ?? planEnvelope?.result),
    );
    const proposal = planEnvelope.result.proposal;
    record(
      "真实模型规划 RPC：workflow_plan → OpenCode Go → 合法 proposal",
      true,
      `ops=${proposal.operations.length} summary=${JSON.stringify(proposal.summary ?? [])}`,
    );

    const chatInput = page.locator("#wf-chat-input");
    await chatInput.fill(goal);
    await page.click("[data-testid='wf-chat-send']");
    const uiState = await waitFor(
      async () => {
        if ((await page.locator("[data-testid='wf-plan-result']").count()) > 0) return "result";
        if ((await page.locator("[data-testid='wf-chat-error']").count()) > 0) return "error";
        if ((await page.locator("[data-testid='wf-chat-questions']").count()) > 0) return "questions";
        return null;
      },
      30_000,
      "编排面板追问或结果",
    );
    if (uiState === "questions") {
      await page.locator(".wf-chat-actions button").first().click();
      const afterDirect = await waitFor(
        async () => {
          if ((await page.locator("[data-testid='wf-plan-result']").count()) > 0) return "result";
          if ((await page.locator("[data-testid='wf-chat-error']").count()) > 0) return "error";
          return null;
        },
        180_000,
        "真实模型 UI 规划完成",
      );
      assert("真实模型 UI 规划成功", afterDirect === "result", await page.locator("[data-testid='wf-chat-error']").textContent().catch(() => ""));
    } else {
      assert(
        "真实模型 UI 规划成功",
        uiState === "result",
        await page.locator("[data-testid='wf-chat-error']").textContent().catch(() => uiState),
      );
    }
    const planText = await page.locator("[data-testid='wf-plan-result']").textContent();
    await waitFor(
      async () => {
        const value = await page.locator(".wf-name-input").inputValue();
        return value === EXPECTED_WORKFLOW_NAME;
      },
      15_000,
      "模型规划结果应用到画布名称",
    );
    await waitFor(
      async () => {
        const status = await page.locator("[data-testid='wf-save-status']").getAttribute("data-state");
        if (status !== "saved") return false;
        const latest = await rpcOk(page, "workflow_get", { workflow_id: seeded.workflowId });
        return latest.name === EXPECTED_WORKFLOW_NAME;
      },
      15_000,
      "模型规划结果自动保存到真实 daemon",
    );
    record(
      "真实模型 UI 编排：一句话规划 → 应用画布 → 自动保存",
      (planText ?? "").length > 0,
      `name=${EXPECTED_WORKFLOW_NAME}`,
    );

    // ---------- 阶段 4b：多供应商 / 多模型与错误路径 ----------
    const catalogBefore = await rpcOk(page, "providers_list", {});
    const providerListBefore = Array.isArray(catalogBefore)
      ? catalogBefore
      : (catalogBefore?.providers ?? []);
    // 非法规划输入：参数校验失败路径（不触发模型调用）。
    const invalidPlan = await rpcRaw(page, "workflow_plan", { input: {} });
    assert(
      "workflow_plan 非法输入返回结构化错误",
      invalidPlan?.ok === false &&
        typeof invalidPlan?.error?.message === "string" &&
        (typeof invalidPlan?.error?.code === "string" ||
          typeof invalidPlan?.error?.data?.aether_code === "string"),
      JSON.stringify(invalidPlan),
    );
    record(
      "真实 daemon 错误路径：workflow_plan 非法输入被校验拒绝",
      true,
      String(invalidPlan.error.data?.aether_code ?? invalidPlan.error.code),
    );

    // 多模型：在同一供应商下登记第二个模型并切换启用态。
    const altModel = `${model}-alt`;
    const altProviderList = await rpcOk(page, "providers_list", {});
    const altProviders = Array.isArray(altProviderList)
      ? altProviderList
      : (altProviderList?.providers ?? []);
    const opencodeProvider = altProviders.find(
      (item) => item.id === seeded.providerId || item.type === "opencode",
    );
    assert("可定位 OpenCode Go 供应商", Boolean(opencodeProvider?.id), JSON.stringify(altProviders));
    const altAdded = await rpcRaw(page, "provider_model_add", {
      provider_id: opencodeProvider.id,
      model_id: altModel,
      display_name: altModel,
    });
    if (!altAdded.ok) {
      const current = (
        (await rpcOk(page, "providers_list", {})).providers ?? []
      ).find((item) => item.id === opencodeProvider.id);
      assert(
        "第二个模型已存在或新增成功",
        (current?.models ?? []).some((item) => item.model_id === altModel),
        JSON.stringify(altAdded.error),
      );
    }
    await rpcOk(page, "provider_model_toggle", {
      provider_id: opencodeProvider.id,
      model_id: altModel,
      enabled: false,
    });
    const afterModels = (await rpcOk(page, "providers_list", {})).providers ?? [];
    const opencodeAfter = afterModels.find((item) => item.id === opencodeProvider.id);
    const modelsAfter = opencodeAfter?.models ?? [];
    assert(
      "多模型：同一供应商保留两个模型且启用态可切换",
      modelsAfter.some((item) => item.model_id === model && item.enabled) &&
        modelsAfter.some((item) => item.model_id === altModel && item.enabled === false),
      JSON.stringify(modelsAfter),
    );
    record(
      "多模型：provider_model_add/toggle 与 providers_list 回显",
      true,
      `${model}=enabled, ${altModel}=disabled`,
    );

    // 多供应商：创建第二个自定义供应商（默认停用），验证清单与 CRUD，再删除。
    const createdProvider = await rpcOk(page, "provider_create", {
      name: "Workflow Smoke Secondary Provider",
      type: "custom",
      base_url: "http://127.0.0.1:1",
      api_key: "smoke-secondary-key",
      enabled: false,
    });
    assert(
      "多供应商：provider_create 返回新供应商",
      typeof createdProvider?.id === "string",
      JSON.stringify(createdProvider),
    );
    const multiList = (await rpcOk(page, "providers_list", {})).providers ?? [];
    assert(
      "多供应商：providers_list 同时返回内置与自定义供应商",
      providerListBefore.some((item) => item.type === "opencode") &&
        multiList.some((item) => item.id === createdProvider.id && item.enabled === false),
      `count=${multiList.length}`,
    );
    await rpcOk(page, "provider_toggle", { id: createdProvider.id, enabled: true });
    await rpcOk(page, "provider_toggle", { id: createdProvider.id, enabled: false });
    await rpcOk(page, "provider_delete", { id: createdProvider.id });
    const afterDelete = (await rpcOk(page, "providers_list", {})).providers ?? [];
    assert(
      "多供应商：自定义供应商可删除",
      !afterDelete.some((item) => item.id === createdProvider.id),
      JSON.stringify(afterDelete.map((item) => item.id)),
    );
    record(
      "多供应商：provider_create/list/toggle/delete（不影响当前规划供应商）",
      true,
      `created=${createdProvider.id}`,
    );

    // 规划模型不可用错误路径：临时停用 OpenCode Go 后调用 workflow_plan。
    await rpcOk(page, "provider_toggle", { id: opencodeProvider.id, enabled: false });
    const unavailablePlan = await rpcRaw(page, "workflow_plan", {
      input: {
        goal: "改名",
        current_graph: {
          name: currentGraph.name,
          description: currentGraph.description ?? "",
          nodes: currentGraph.nodes,
          edges: currentGraph.edges,
        },
        bot_catalog: [],
        permissions: "read_only_planning_no_tools_no_bot_creation_no_enable",
      },
    });
    await rpcOk(page, "provider_toggle", { id: opencodeProvider.id, enabled: true });
    assert(
      "停用规划供应商后 workflow_plan 返回不可用错误",
      unavailablePlan?.ok === false &&
        String(unavailablePlan?.error?.message ?? "").includes("规划模型不可用"),
      JSON.stringify(unavailablePlan),
    );
    record(
      "真实 daemon 错误路径：无可用供应商时 workflow_plan 明确报错",
      true,
      unavailablePlan.error.code,
    );

    await closeApp(app);
    app = null;

    // ---------- 阶段 5：退出清理验证 ----------
    assert(
      "退出后桌面预览临时目录已清理",
      [...previewDirs].every((dir) => !existsSync(dir)),
      [...previewDirs].join(", "),
    );
    record("应用退出清理桌面预览临时目录", true, `${previewDirs.size} 个`);
  } finally {
    if (app !== null) await closeApp(app);
    if (!keepWorkspace) {
      try {
        rmSync(ws.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      } catch (error) {
        console.warn(`[workflow-smoke] 清理工作目录失败（忽略）：${error.message}`);
      }
    } else {
      console.log(`[workflow-smoke] 保留工作目录：${ws.root}`);
    }
  }

  const failed = results.filter((entry) => !entry.ok);
  console.log(`\n[workflow-smoke] 通过 ${results.length - failed.length}/${results.length}`);
  if (failed.length > 0) {
    console.error(`[workflow-smoke] FAIL：${failed.map((entry) => entry.name).join(", ")}`);
    process.exit(1);
  }
  console.log("AETHER_WORKFLOW_REAL_ELECTRON_SMOKE PASS");
  process.exit(0);
}

main().catch((error) => {
  console.error("[workflow-smoke] 致命失败：", error);
  process.exit(1);
});
