/**
 * Grok Build（原 Cursor CLI）探测与解析（ADR-046）。
 *
 * 只做纯解析 + 短命令执行；不持有会话状态。所有命令都剥离 API key 环境变量，
 * 强制使用 CLI 已登录账户（`cached_token`）。
 */

import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, posix, win32 } from "node:path";

/** 必须从 Grok 子进程环境剥离的变量（账号登录态是唯一允许的认证来源）。 */
export const GROK_ENV_STRIP: readonly string[] = [
  "XAI_API_KEY",
  "XAI_AUTH_TOKEN",
  "CURSOR_API_KEY",
  "CURSOR_AUTH_TOKEN",
  "AETHER_CREDENTIAL_BROKER",
];

/** 返回去除密钥/凭据 broker 后的新环境（不修改入参）。 */
export function sanitizeGrokEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...env };
  for (const key of GROK_ENV_STRIP) delete next[key];
  return next;
}

/** 平台命令归一化（Windows `.cmd`/`.bat` shim 需经 cmd.exe）。 */
export function normalizeCommand(
  bin: string,
  args: string[],
  platform: string = process.platform,
  comspec: string | undefined = process.env.ComSpec,
): { command: string; args: string[] } {
  if (platform === "win32" && /\.(cmd|bat)$/i.test(bin)) {
    return { command: comspec ?? "cmd.exe", args: ["/d", "/s", "/c", bin, ...args] };
  }
  return { command: bin, args };
}

function pathValue(env: NodeJS.ProcessEnv): string {
  return env.PATH ?? env.Path ?? "";
}

function windowsExtensions(env: NodeJS.ProcessEnv): string[] {
  const raw = env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD";
  return raw
    .split(";")
    .map((item) => item.trim().toLowerCase())
    .filter((item) => item.length > 0);
}

/** 在 PATH（及少量安装常见目录）中解析可执行文件。 */
export function resolveBinary(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
  exists: (path: string) => boolean = existsSync,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const extensions =
    platform === "win32"
      ? ["", ...windowsExtensions(env)]
      : [""];
  const pathJoin = platform === "win32" ? win32.join : posix.join;
  const pathDelimiter = platform === "win32" ? ";" : ":";
  const candidates: string[] = [];
  for (const dir of pathValue(env).split(pathDelimiter)) {
    if (dir.length === 0) continue;
    for (const extension of extensions) {
      candidates.push(pathJoin(dir, `${name}${extension}`));
    }
  }
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA ?? pathJoin(homedir(), "AppData", "Local");
    candidates.push(pathJoin(localAppData, "Programs", "grok", `${name}.exe`));
    candidates.push(pathJoin(localAppData, "Programs", "cursor-agent", `${name}.exe`));
  } else {
    candidates.push(pathJoin(homedir(), ".local", "bin", name));
    candidates.push(pathJoin(homedir(), ".grok", "bin", name));
  }
  for (const candidate of candidates) {
    if (exists(candidate)) return candidate;
  }
  return null;
}

/** Grok Build 二进制解析：显式 env → `grok` → `cursor-agent`（兼容别名）。 */
export function resolveGrokBinary(
  env: NodeJS.ProcessEnv = process.env,
  exists: (path: string) => boolean = existsSync,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const explicit = env.AETHER_GROK_BIN;
  if (typeof explicit === "string" && explicit.trim().length > 0) {
    return exists(explicit) || explicit === "grok" || explicit === "cursor-agent"
      ? explicit
      : null;
  }
  return (
    resolveBinary("grok", env, exists, platform) ??
    resolveBinary("cursor-agent", env, exists, platform)
  );
}

/** 短命令执行结果。 */
export interface CommandResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  spawnError: string | null;
}

export interface RunCaptureOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  maxOutputBytes?: number;
}

const DEFAULT_CAPTURE_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_OUTPUT_BYTES = 1_048_576;

function killProcessTree(pid: number | undefined): void {
  if (pid === undefined) return;
  if (process.platform === "win32") {
    spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
      windowsHide: true,
      stdio: "ignore",
    });
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* 已退出 */
    }
  }
}

/** 执行短命令并捕获输出（有界；超时整树回收）。 */
export function runCapture(
  bin: string,
  args: string[],
  options: RunCaptureOptions = {},
): Promise<CommandResult> {
  const normalized = normalizeCommand(bin, args);
  const maxBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const timeoutMs = options.timeoutMs ?? DEFAULT_CAPTURE_TIMEOUT_MS;
  return new Promise<CommandResult>((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    let spawnError: string | null = null;
    const finish = (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr, timedOut, spawnError });
    };
    let child;
    try {
      child = spawn(normalized.command, normalized.args, {
        cwd: options.cwd,
        env: sanitizeGrokEnv(options.env ?? process.env),
        windowsHide: true,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      spawnError = error instanceof Error ? error.message : String(error);
      resolve({
        code: null,
        signal: null,
        stdout,
        stderr,
        timedOut: false,
        spawnError,
      });
      return;
    }
    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child.pid);
    }, timeoutMs);
    if (typeof timer.unref === "function") timer.unref();
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (Buffer.byteLength(stdout, "utf8") < maxBytes) stdout += chunk;
    });
    child.stderr?.on("data", (chunk: string) => {
      if (Buffer.byteLength(stderr, "utf8") < maxBytes) stderr += chunk;
    });
    child.once("error", (error) => {
      spawnError = error.message;
      finish(null, null);
    });
    child.once("close", (code, signal) => finish(code, signal));
  });
}

const ANSI_PATTERN = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

/** 去除 ANSI 控制序列。 */
export function stripAnsi(input: string): string {
  return input.replace(ANSI_PATTERN, "");
}

/** 模型条目。 */
export interface GrokModelEntry {
  id: string;
  display_name: string;
  default: boolean;
}

const MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/[\]{},="+-]*$/;

/**
 * 解析 `grok models` 纯文本：
 *
 * ```
 * Available models
 *
 * auto - Auto
 * gpt-5 - GPT-5
 * ...
 * Tip: use --model <id> ...
 * ```
 *
 * 未知行忽略；`auto` 始终置顶并标记默认。
 */
export function parseModelsOutput(stdout: string): GrokModelEntry[] {
  const seen = new Set<string>();
  const entries: GrokModelEntry[] = [];
  for (const rawLine of stripAnsi(stdout).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    const lower = line.toLowerCase();
    if (
      lower.startsWith("available models") ||
      lower.startsWith("no models available") ||
      lower.startsWith("tip:") ||
      lower.startsWith("failed to load models")
    ) {
      continue;
    }
    const split = line.indexOf(" - ");
    if (split <= 0) continue;
    const id = line.slice(0, split).trim();
    let display = line.slice(split + 3).trim();
    if (!MODEL_ID_PATTERN.test(id) || seen.has(id)) continue;
    display = display.replace(/\s*\((?:current|default)[^)]*\)\s*$/i, "").trim();
    seen.add(id);
    entries.push({ id, display_name: display.length > 0 ? display : id, default: false });
  }
  const autoIndex = entries.findIndex((entry) => entry.id === "auto");
  if (autoIndex >= 0) {
    const [auto] = entries.splice(autoIndex, 1);
    if (auto !== undefined) {
      auto.display_name = auto.display_name.length > 0 ? auto.display_name : "Auto";
      auto.default = true;
      entries.unshift(auto);
    }
  } else {
    entries.unshift({ id: "auto", display_name: "Auto", default: true });
  }
  return entries;
}

/** CLI 版本输出归一化（首行非空；去前缀）。 */
export function parseVersionOutput(stdout: string): string | null {
  const line = stripAnsi(stdout)
    .split(/\r?\n/)
    .map((item) => item.trim())
    .find((item) => item.length > 0);
  if (line === undefined) return null;
  return line.replace(/^(?:grok|cursor-agent)\s+/i, "");
}

export type GrokAuthState = "authenticated" | "unauthenticated" | "cli_missing" | "unknown";

/** 账号/登录态探测结果。 */
export interface GrokAuthProbe {
  state: GrokAuthState;
  account?: string;
  version?: string;
  detail?: string;
}

function readBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

/** 解析 `grok about --format json` / `grok whoami --format json`。 */
export function parseAuthJson(raw: string): { authenticated?: boolean; account?: string } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.trim());
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const status =
    readString(record["status"]) ??
    readString(record["state"]) ??
    readString(record["loginStatus"]);
  const statusAuth = (() => {
    if (status === undefined) return undefined;
    const lower = status.toLowerCase();
    if (
      lower.includes("not logged") ||
      lower.includes("not_logged") ||
      lower.includes("not authenticated") ||
      lower.includes("not_authenticated") ||
      lower.includes("unauthenticated") ||
      lower.includes("logged_out") ||
      lower.includes("loggedout")
    ) {
      return false;
    }
    if (lower.includes("authenticated") || lower.includes("logged_in") || lower.includes("loggedin")) {
      return true;
    }
    return undefined;
  })();
  const authenticated =
    readBoolean(record["isAuthenticated"]) ??
    readBoolean(record["authenticated"]) ??
    readBoolean(record["loggedIn"]) ??
    statusAuth;
  const user = record["user"];
  const account =
    readString(record["account"]) ??
    readString(record["email"]) ??
    readString(record["userEmail"]) ??
    (typeof user === "object" && user !== null
      ? readString((user as Record<string, unknown>)["email"]) ??
        readString((user as Record<string, unknown>)["name"])
      : readString(user));
  // 旧 Cursor CLI 的 about 只给 userEmail；有账号即视为已登录。
  const inferred = authenticated ?? (account !== undefined ? true : undefined);
  return {
    ...(inferred !== undefined ? { authenticated: inferred } : {}),
    ...(account !== undefined ? { account } : {}),
  };
}

/** 从文本中判断登录态（tolerant）。 */
export function parseAuthText(raw: string): { authenticated?: boolean; account?: string } {
  const text = stripAnsi(raw).trim();
  const lower = text.toLowerCase();
  if (
    lower.includes("not logged in") ||
    lower.includes("not authenticated") ||
    lower.includes("authentication required") ||
    lower.includes("please log in") ||
    lower.includes("please run `grok login`") ||
    lower.includes("please run 'grok login'")
  ) {
    return { authenticated: false };
  }
  if (lower.includes("logged in") || lower.includes("authenticated")) {
    const email = text.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i)?.[0];
    return { authenticated: true, ...(email !== undefined ? { account: email } : {}) };
  }
  return {};
}

/**
 * 快速读取 CLI 本地登录缓存（`~/.grok/auth.json`），避免新 CLI 的
 * `grok about` 网络探测（实测 10–17s）阻塞 initialize / auth.status。
 *
 * 只读取 `email` / `expires_at` / token 是否存在；**不记录 token 值**。
 */
export function parseAuthFile(raw: string): GrokAuthProbe {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { state: "unknown" };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { state: "unknown" };
  }
  const root = parsed as Record<string, unknown>;
  const session =
    typeof root["cursor::session"] === "object" && root["cursor::session"] !== null
      ? (root["cursor::session"] as Record<string, unknown>)
      : root;
  const tokenKeys = ["key", "access_token", "accessToken", "refresh_token", "refreshToken"];
  const hasToken = tokenKeys.some((key) => {
    const value = session[key];
    return typeof value === "string" && value.trim().length > 0;
  });
  if (!hasToken) {
    return { state: "unknown" };
  }
  const expiresRaw = session["expires_at"] ?? session["expiresAt"];
  if (expiresRaw !== undefined && expiresRaw !== null) {
    const expires =
      typeof expiresRaw === "number"
        ? expiresRaw
        : typeof expiresRaw === "string"
          ? Date.parse(expiresRaw)
          : Number.NaN;
    if (Number.isFinite(expires) && expires <= Date.now()) {
      // 过期交由 CLI 刷新（whoami/about），不直接判未登录。
      return { state: "unknown", detail: "本地登录缓存已过期" };
    }
  }
  const account =
    readString(session["email"]) ??
    readString(session["userEmail"]) ??
    readString(session["account"]);
  return { state: "authenticated", ...(account !== undefined ? { account } : {}) };
}

/** 读取本地 auth.json；不存在/不可读返回 unknown（由 CLI 探测兜底）。 */
export function probeAuthFile(options: {
  env?: NodeJS.ProcessEnv;
  home?: string;
  readFile?: (path: string) => string;
} = {}): GrokAuthProbe {
  const env = options.env ?? process.env;
  const home = options.home ?? env.HOME ?? env.USERPROFILE ?? homedir();
  const explicit = env.AETHER_GROK_AUTH_FILE;
  const path =
    typeof explicit === "string" && explicit.trim().length > 0
      ? explicit
      : join(home, ".grok", "auth.json");
  try {
    const raw = (options.readFile ?? ((file: string) => readFileSync(file, "utf8")))(path);
    return parseAuthFile(raw);
  } catch {
    return { state: "unknown" };
  }
}

/** 探测登录态；本地 auth.json 优先，`status` / `about` / `whoami` 兜底。 */
export async function probeAuth(
  bin: string,
  options: RunCaptureOptions = {},
): Promise<GrokAuthProbe> {
  const local = probeAuthFile({ env: options.env });
  if (local.state === "authenticated") return local;

  // `status --format json` 在旧 Cursor CLI 上优先可用且不触发网络/交互；先探测它，
  // 避免 D6 `auth.status`/`models.list` 的 10s 预算被 `about` 命令耗尽。
  const status = await runCapture(bin, ["status", "--format", "json"], {
    timeoutMs: 10_000,
    ...options,
  });
  if (status.spawnError !== null) {
    return { state: "cli_missing", detail: status.spawnError };
  }
  const statusJson =
    status.stdout.trim().length > 0 ? parseAuthJson(status.stdout) : null;
  const statusText = parseAuthText(`${status.stdout}\n${status.stderr}`);
  const statusAuthenticated = statusJson?.authenticated ?? statusText.authenticated;
  const statusAccount = statusJson?.account ?? statusText.account;
  if (statusAuthenticated === true) {
    return {
      state: "authenticated",
      ...(statusAccount !== undefined ? { account: statusAccount } : {}),
    };
  }
  if (statusAuthenticated === false) {
    return {
      state: "unauthenticated",
      ...(statusAccount !== undefined ? { account: statusAccount } : {}),
    };
  }
  if (status.timedOut || status.code === 0) {
    return {
      state: "unknown",
      detail: (status.stderr || status.stdout).trim().slice(-400),
    };
  }
  const about = await runCapture(bin, ["about", "--format", "json"], {
    timeoutMs: 20_000,
    ...options,
  });
  if (about.spawnError !== null) {
    return { state: "cli_missing", detail: about.spawnError };
  }
  const json = about.stdout.trim().length > 0 ? parseAuthJson(about.stdout) : null;
  const text = parseAuthText(`${about.stdout}\n${about.stderr}`);
  const authenticated = json?.authenticated ?? text.authenticated;
  const account = json?.account ?? text.account;
  if (authenticated === true) {
    return { state: "authenticated", ...(account !== undefined ? { account } : {}) };
  }
  if (authenticated === false) {
    return { state: "unauthenticated", ...(account !== undefined ? { account } : {}) };
  }
  const whoami = await runCapture(bin, ["whoami", "--format", "json"], {
    timeoutMs: 20_000,
    ...options,
  });
  if (whoami.spawnError !== null) {
    return { state: "cli_missing", detail: whoami.spawnError };
  }
  const whoJson = whoami.stdout.trim().length > 0 ? parseAuthJson(whoami.stdout) : null;
  const whoText = parseAuthText(`${whoami.stdout}\n${whoami.stderr}`);
  const whoAuthenticated = whoJson?.authenticated ?? whoText.authenticated;
  const whoAccount = whoJson?.account ?? whoText.account;
  if (whoAuthenticated === true) {
    return { state: "authenticated", ...(whoAccount !== undefined ? { account: whoAccount } : {}) };
  }
  if (whoAuthenticated === false) {
    return {
      state: "unauthenticated",
      ...(whoAccount !== undefined ? { account: whoAccount } : {}),
    };
  }
  return {
    state: about.code === 0 || whoami.code === 0 ? "unknown" : "unauthenticated",
    detail: (about.stderr || whoami.stderr).trim().slice(-400),
  };
}

/** 探测版本（`--version` 优先；兼容旧 Cursor CLI，避免把 `version` 当 prompt）。 */
export async function probeVersion(
  bin: string,
  options: RunCaptureOptions = {},
): Promise<string | null> {
  const first = await runCapture(bin, ["--version"], { timeoutMs: 10_000, ...options });
  const parsed = parseVersionOutput(first.stdout);
  if (first.code === 0 && parsed !== null) return parsed;
  const second = await runCapture(bin, ["version"], { timeoutMs: 10_000, ...options });
  return second.code === 0 ? parseVersionOutput(second.stdout) : null;
}

/** 系统提示词投递方式（按 CLI 帮助能力探测）。 */
export type GrokSystemPromptMode = "file" | "append" | "prefix";

/** 探测系统提示词投递方式：`--system-prompt-file` → `--append-system-prompt`/`--rules` → 前缀。 */
export async function detectSystemPromptMode(
  bin: string,
  options: RunCaptureOptions = {},
): Promise<GrokSystemPromptMode> {
  const result = await runCapture(bin, ["--help"], { timeoutMs: 10_000, ...options });
  const help = `${result.stdout}\n${result.stderr}`;
  if (help.includes("--system-prompt-file")) return "file";
  if (help.includes("--append-system-prompt") || help.includes("--rules")) return "append";
  return "prefix";
}

/** 探测是否支持 `--no-auto-update`（新 Grok Build；旧 Cursor CLI 不支持）。 */
export async function detectNoAutoUpdate(
  bin: string,
  options: RunCaptureOptions = {},
): Promise<boolean> {
  const result = await runCapture(bin, ["--help"], { timeoutMs: 3_000, ...options });
  return `${result.stdout}\n${result.stderr}`.includes("--no-auto-update");
}

/** 业务错误（映射 `runtime_cli_missing` / `runtime_auth_required`）。 */
export class GrokProbeError extends Error {
  constructor(
    message: string,
    readonly businessCode: "runtime_cli_missing" | "runtime_auth_required" | "unknown",
  ) {
    super(message);
    this.name = "GrokProbeError";
  }
}

/** 获取账号模型；未登录抛 `runtime_auth_required`。 */
export async function listModels(
  bin: string,
  options: RunCaptureOptions = {},
): Promise<GrokModelEntry[]> {
  const result = await runCapture(bin, ["models"], { timeoutMs: 20_000, ...options });
  if (result.spawnError !== null) {
    throw new GrokProbeError(`无法启动 grok：${result.spawnError}`, "runtime_cli_missing");
  }
  const text = `${result.stdout}\n${result.stderr}`;
  if (result.code !== 0) {
    const auth = parseAuthText(text);
    if (auth.authenticated === false) {
      throw new GrokProbeError("Grok Build 未登录：请先执行 grok login --device-auth", "runtime_auth_required");
    }
    throw new GrokProbeError(
      `grok models 失败（exit=${result.code ?? "null"}）：${result.stderr.trim().slice(-400)}`,
      "unknown",
    );
  }
  return parseModelsOutput(result.stdout);
}

/** 设备码登录输出解析结果。 */
export interface GrokLoginOutput {
  loginUrl?: string;
  deviceCode?: string;
}

/** 从 `grok login --device-auth` 输出中解析 URL/设备码（tolerant）。 */
export function parseLoginOutput(raw: string): GrokLoginOutput {
  const text = stripAnsi(raw);
  const urlMatch = text.match(/https?:\/\/[^\s<>"']+/i);
  const loginUrl = urlMatch?.[0]?.replace(/[),.;]+$/, "");
  let deviceCode: string | undefined;
  for (const line of text.split(/\r?\n/)) {
    if (!line.toLowerCase().includes("code")) continue;
    const match = line.match(
      /code\s*[:=]?\s*([A-Za-z0-9]{4,12}(?:-[A-Za-z0-9]{4,12})?)/i,
    );
    if (match?.[1] !== undefined) {
      deviceCode = match[1];
      break;
    }
  }
  return {
    ...(loginUrl !== undefined ? { loginUrl } : {}),
    ...(deviceCode !== undefined ? { deviceCode } : {}),
  };
}

/** 登录子进程句柄（适配器 `auth.login` 使用；调用方负责 stop）。 */
export interface GrokLoginProcess {
  readonly pid: number | undefined;
  readonly output: string;
  readonly info: GrokLoginOutput;
  stop: () => void;
}

/**
 * 启动 `grok --no-auto-update login --device-auth`，等待输出中出现 URL/设备码。
 * 超时或进程退出时返回已有信息（不抛错；调用方按信息完整性判定）。
 */
export async function startLoginProcess(
  bin: string,
  options: RunCaptureOptions & { waitMs?: number } = {},
): Promise<GrokLoginProcess> {
  const waitMs = options.waitMs ?? 15_000;
  const help = await runCapture(bin, ["login", "--help"], { timeoutMs: 3_000, ...options });
  const loginArgs = `${help.stdout}\n${help.stderr}`.includes("--device-auth")
    ? ["login", "--device-auth"]
    : ["login"];
  return new Promise<GrokLoginProcess>((resolve) => {
    const normalized = normalizeCommand(bin, loginArgs);
    let output = "";
    let settled = false;
    let stopped = false;
    const child = spawn(normalized.command, normalized.args, {
      cwd: options.cwd,
      env: { ...sanitizeGrokEnv(options.env ?? process.env), NO_OPEN_BROWSER: "1" },
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stop = () => {
      if (stopped) return;
      stopped = true;
      killProcessTree(child.pid);
    };
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        pid: child.pid,
        output,
        info: parseLoginOutput(output),
        stop,
      });
    };
    const timer = setTimeout(finish, waitMs);
    if (typeof timer.unref === "function") timer.unref();
    const append = (chunk: string) => {
      if (output.length > 64 * 1024) return;
      output += chunk;
      const info = parseLoginOutput(output);
      if (info.loginUrl !== undefined && info.deviceCode !== undefined) finish();
    };
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    child.once("error", (error) => {
      output += `${error.message}\n`;
      finish();
    });
    child.once("close", () => finish());
  });
}
