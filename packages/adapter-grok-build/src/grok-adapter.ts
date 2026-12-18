/**
 * Grok Build 适配器（ADR-046）：Aether 线协议（D6）方法实现。
 *
 * 关键决策：
 * - ACP（`grok --no-auto-update agent stdio`）作为结构化通道；
 * - adapter-host 常驻，Grok 子进程按 run 启停：`session.create` 建/校验 native id，
 *   `session.send` 每次 `session/load` 后发一个 prompt；
 * - 只使用 CLI 已登录账户：ACP 仅选 `cached_token`，剥离 API key 环境变量；
 * - 权限 100% 回环；allow 只回 `allow-once`，deny 回 `reject-once`；不写 Grok 持久 allowlist；
 * - 模型/登录由 `models.list` / `auth.status` / `auth.login` 适配器方法提供（ADR-046 D6 10→13）。
 */

import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import {
  Adapter,
  createMemoryToolBridge,
  ERROR_CODES,
  MEMORY_MCP_SERVER_NAME,
  RpcError,
  composePromptWithReferences,
  parseReferences,
  parseSubagentContext,
  ulid,
  type AdapterRuntimeInfo,
  type EnvelopeContext,
  type MemoryToolBridge,
} from "@aether/adapter-sdk";

import { GrokAcpClient, type AcpUpdateParams } from "./grok-acp-client";
import { cleanupGrokHome, prepareGrokHome } from "./grok-tool-policy";
import {
  GrokProbeError,
  detectNoAutoUpdate,
  detectSystemPromptMode,
  listModels,
  probeAuth,
  probeVersion,
  startLoginProcess,
  type GrokAuthState,
  type GrokLoginProcess,
  type GrokModelEntry,
  type GrokSystemPromptMode,
} from "./grok-probe";

/** 运行时 id（与白名单/DDL 注释一致）。 */
export const RUNTIME_NAME = "grok-build";
/** 适配器版本（semver，hello 上报）。 */
export const ADAPTER_VERSION = "0.1.0";
/** 默认 run 硬超时（0 = 不设；核心 30min 空闲规则为唯一活性判据）。 */
export const DEFAULT_RUN_TIMEOUT_MS = 0;
/** 权限等待兜底（核心 300s 超时 deny 的适配器侧兜底）。 */
export const DEFAULT_PERMISSION_TIMEOUT_MS = 300_000;
/** ACP initialize 预算（冷启动/账号探测）。 */
export const ACP_INITIALIZE_TIMEOUT_MS = 30_000;
/** 会话创建/恢复预算。 */
export const SESSION_LOAD_TIMEOUT_MS = 30_000;
/** `session/prompt` 不设适配器侧超时（0 = 无限；核心活性规则裁决）。 */
export const PROMPT_TIMEOUT_MS = 0;

/** 能力清单：首版最小集 + Mode R。 */
export const RUNTIME_CAPABILITIES: readonly string[] = [
  "session.create",
  "session.send",
  "session.interrupt",
  "session.dispose",
  "tools.list",
  "permission.resolve",
  "pause_resume",
];

/** 稳定错误码（`run.failed` / `tool.call_failed` 使用）。 */
export const GROK_ERROR_CODES = {
  SPAWN_FAILED: "grok_spawn_failed",
  CLI_MISSING: "grok_cli_missing",
  AUTH_REQUIRED: "grok_auth_required",
  ACP_ERROR: "grok_acp_error",
  RUN_TIMEOUT: "grok_run_timeout",
  TOOL_FAILED: "grok_tool_failed",
} as const;

/** 内置工具目录（`tools.list` 静态部分）。 */
export const GROK_TOOL_CATALOG: ReadonlyArray<{ name: string; description: string }> = [
  { name: "Read", description: "读取工作区文件" },
  { name: "Write", description: "写入工作区文件" },
  { name: "Edit", description: "对工作区文件做替换编辑" },
  { name: "Delete", description: "删除工作区文件" },
  { name: "Shell", description: "在工作区执行 shell 命令" },
  { name: "Grep", description: "正则检索文件内容" },
  { name: "Glob", description: "按 glob 模式查找文件" },
  { name: "List", description: "列出目录内容" },
  { name: "WebFetch", description: "抓取网页并转文本" },
  { name: "WebSearch", description: "联网检索" },
  { name: "Task", description: "启动子代理执行多步任务" },
];

export interface ToolDefinition {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

/** 依据观察到的工具名构造定义（未观察 → 全量目录）。 */
export function toolDefinitions(observed?: ReadonlySet<string>): ToolDefinition[] {
  const catalog = new Map(GROK_TOOL_CATALOG.map((tool) => [tool.name.toLowerCase(), tool]));
  const names = [
    ...GROK_TOOL_CATALOG.map((tool) => tool.name),
    ...(observed ? [...observed] : []),
  ].filter((name, index, all) => all.indexOf(name) === index);
  return names.map((name) => ({
    name,
    description: catalog.get(name.toLowerCase())?.description ?? "Grok Build 工具",
    input_schema: { type: "object" },
  }));
}

/** 适配器 CLI 基础配置（`--grok-bin` / `--workspace` / `--model` 等）。 */
export interface GrokCliConfig {
  bin: string;
  workspace: string;
  /** 追加在 `agent stdio` 之前的全局参数（测试注入等）。 */
  extraArgs?: string[];
  /** 适配器级模型缺省。 */
  model?: string;
}

export interface GrokAdapterOptions {
  lines: AsyncIterable<string>;
  writeLine: (line: string) => Promise<void>;
  stderr?: (line: string) => void;
  exit?: (code: number) => void;
  cli: GrokCliConfig;
  runTimeoutMs?: number;
  permissionTimeoutMs?: number;
  runtimeVersion?: string;
  /** 别名 → ACP sessionId 持久化路径（缺省 `~/.aether/grok-build/sessions.json`）。 */
  sessionStorePath?: string;
  /** 测试注入：跳过真实 CLI 探测（仍按配置执行）。 */
  skipProbe?: boolean;
  /** 测试注入：探测函数。 */
  probe?: {
    version?: typeof probeVersion;
    auth?: typeof probeAuth;
    models?: typeof listModels;
    systemPromptMode?: typeof detectSystemPromptMode;
    detectNoAutoUpdate?: typeof detectNoAutoUpdate;
    login?: typeof startLoginProcess;
  };
}

type PermissionMode = "read_only" | "workspace_write" | "danger_full_access";

interface GrokSession {
  id: string;
  nativeId: string;
  /** ACP 真实 sessionId；新会话在首个 run 的 `session/new` 后写入。 */
  nativeRealId: string | null;
  /** true = 首个 run 需要 `session/new`（尚未持久化 ACP 会话）。 */
  needsCreate: boolean;
  resumed: boolean;
  model?: string;
  permissionMode?: PermissionMode;
  workspace?: string;
  mcpServers: unknown[];
  systemPrompt?: string;
  systemPromptFile?: string;
  systemPromptApplied: boolean;
  /** ADR-047 T0-1：会话级 Grok home（原生工具白名单）；`undefined` = 未下发白名单。 */
  grokHome?: string;
  /** ADR-047 T2-3：记忆工具 MCP 桥（会话级；dispose 关闭）。 */
  memoryBridge?: MemoryToolBridge;
  observedTools: Set<string>;
  clientMsgIds: Map<string, string>;
  runs: Map<string, GrokRunState>;
  disposed: boolean;
}

interface TrackedTool {
  name: string;
  args: unknown;
  startedAt: number;
  settled: boolean;
}

interface GrokRunState {
  runId: string;
  sessionId: string;
  /** ACP 真实 sessionId（事件过滤/请求参数）。 */
  acpSessionId: string;
  messageId: string;
  emitChain: Promise<void>;
  interrupted: boolean;
  finished: boolean;
  acceptingUpdates: boolean;
  text: string;
  openTools: Map<string, TrackedTool>;
  client: GrokAcpClient | null;
}

interface PendingPermission {
  resolve: (value: { decision: string; optionId?: string }) => void;
}

interface GrokProbeFns {
  version: typeof probeVersion;
  auth: typeof probeAuth;
  models: typeof listModels;
  systemPromptMode: typeof detectSystemPromptMode;
  detectNoAutoUpdate: typeof detectNoAutoUpdate;
  login: typeof startLoginProcess;
}

function parsePermissionMode(value: unknown): PermissionMode | undefined {
  return value === "read_only" || value === "workspace_write" || value === "danger_full_access"
    ? value
    : undefined;
}

function isUuidLike(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

/** ACP `session/new` 的模型列表 → Aether 模型条目（Auto 归一为 `auto`）。 */
export function normalizeAcpModels(result: unknown): GrokModelEntry[] {
  const record = asRecord(result);
  const entries: GrokModelEntry[] = [];
  const seen = new Set<string>();
  const push = (id: string, name: string, isDefault: boolean) => {
    const normalized = /^(?:default|auto)(?:\[\])?$/i.test(id) ? "auto" : id;
    if (normalized.length === 0 || seen.has(normalized)) return;
    seen.add(normalized);
    entries.push({
      id: normalized,
      display_name: normalized === "auto" ? "Auto" : name.length > 0 ? name : normalized,
      default: normalized === "auto" || isDefault,
    });
  };
  const models = asRecord(record["models"]);
  const current = typeof models["currentModelId"] === "string" ? models["currentModelId"] : "";
  const available = Array.isArray(models["availableModels"]) ? models["availableModels"] : [];
  for (const raw of available) {
    const item = asRecord(raw);
    const id = item["modelId"];
    if (typeof id !== "string" || id.length === 0) continue;
    const name = typeof item["name"] === "string" ? item["name"] : id;
    push(id, name, id === current);
  }
  // 新 Grok ACP 可能以 configOptions 形式返回 model。
  const configs = Array.isArray(record["configOptions"]) ? record["configOptions"] : [];
  for (const config of configs) {
    const item = asRecord(config);
    if (item["id"] !== "model") continue;
    const options = Array.isArray(item["options"]) ? item["options"] : [];
    for (const raw of options) {
      const option = asRecord(raw);
      const value = option["value"];
      const name = option["name"];
      if (typeof value === "string" && value.length > 0) {
        push(value, typeof name === "string" ? name : value, false);
      }
    }
  }
  const autoIndex = entries.findIndex((entry) => entry.id === "auto");
  if (autoIndex >= 0) {
    const [auto] = entries.splice(autoIndex, 1);
    if (auto !== undefined) {
      auto.default = true;
      entries.unshift(auto);
    }
  } else {
    entries.unshift({ id: "auto", display_name: "Auto", default: true });
  }
  return entries;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (content === null || content === undefined) return "";
  if (Array.isArray(content)) return content.map((entry) => contentText(entry)).join("");
  const record = asRecord(content);
  if (typeof record["text"] === "string") return record["text"];
  if (record["content"] !== undefined) return contentText(record["content"]);
  return "";
}

/** ACP tool kind → Aether 权限资源/动作/target。 */
export function permissionResourceFor(
  kind: unknown,
  toolName: unknown,
  rawInput: Record<string, unknown>,
): { resource: string; action: string; target: string | null } {
  const code = `${String(kind ?? "")} ${String(toolName ?? "")}`.toLowerCase();
  const target =
    typeof rawInput["path"] === "string"
      ? rawInput["path"]
      : typeof rawInput["command"] === "string"
        ? rawInput["command"]
        : typeof rawInput["url"] === "string"
          ? rawInput["url"]
          : null;
  if (/shell|command|exec|terminal/.test(code)) {
    return { resource: "exec", action: "exec", target };
  }
  if (/write|edit|delete|create|mkdir|move|rename/.test(code)) {
    return { resource: "fs.write", action: "write", target };
  }
  if (/read|grep|glob|list|search|find/.test(code)) {
    return { resource: "fs.read", action: "read", target };
  }
  if (/web|fetch|http|net|search_web/.test(code)) {
    return { resource: "net", action: "connect", target };
  }
  // 未知工具按“执行”处理：由核心矩阵/规则决定（fail-closed 语义在核心）。
  return { resource: "exec", action: "exec", target };
}

/** 在 ACP 权限选项中选 allow-once / reject-once；绝不选 allow-always。 */
export function selectPermissionOption(
  options: Array<{ optionId?: string; kind?: string; name?: string }>,
  decision: "allow" | "deny",
): string | undefined {
  const text = (option: { optionId?: string; kind?: string; name?: string }) =>
    `${option.optionId ?? ""} ${option.kind ?? ""} ${option.name ?? ""}`.toLowerCase();
  if (decision === "allow") {
    return (
      options.find((option) => /allow[-_ ]?once/.test(text(option)))?.optionId ??
      options.find((option) => /allow/.test(text(option)) && !/always/.test(text(option)))
        ?.optionId
    );
  }
  return (
    options.find((option) => /reject[-_ ]?once/.test(text(option)))?.optionId ??
    options.find((option) => /reject|deny|cancel/.test(text(option)))?.optionId
  );
}

function rpcAuthRequired(): RpcError {
  return new RpcError(
    ERROR_CODES.INTERNAL_ERROR,
    "Grok Build 未登录：请先执行 grok login --device-auth（或由 Aether 发起登录）",
    { aether_code: "invalid_value", business_code: "runtime_auth_required" },
  );
}

function rpcFromProbeError(error: unknown): RpcError {
  if (error instanceof GrokProbeError) {
    const business =
      error.businessCode === "runtime_auth_required"
        ? "runtime_auth_required"
        : error.businessCode === "runtime_cli_missing"
          ? "runtime_cli_missing"
          : undefined;
    return new RpcError(ERROR_CODES.INTERNAL_ERROR, error.message, {
      aether_code: business === "runtime_auth_required" ? "invalid_value" : "core_not_ready",
      ...(business !== undefined ? { business_code: business } : {}),
    });
  }
  return new RpcError(
    ERROR_CODES.INTERNAL_ERROR,
    error instanceof Error ? error.message : String(error),
  );
}

function isAuthError(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error);
  return /auth|login|logged in|session is not resumable/i.test(text);
}

export class GrokBuildAdapter {
  readonly adapter: Adapter;
  readonly runtime: Required<AdapterRuntimeInfo>;
  readonly runTimeoutMs: number;
  readonly permissionTimeoutMs: number;

  private readonly options: GrokAdapterOptions;
  private readonly sessions = new Map<string, GrokSession>();
  private readonly pendingPermissions = new Map<string, PendingPermission>();
  private readonly startedAt = Date.now();
  private readonly probe: GrokProbeFns;

  private cliVersion: string | null = null;
  private authState: GrokAuthState = "unknown";
  private authAccount: string | undefined;
  private systemPromptMode: GrokSystemPromptMode = "prefix";
  private noAutoUpdate = false;
  private authCache: { at: number; result: Record<string, unknown> } | null = null;
  private modelsCache: { at: number; result: Record<string, unknown> } | null = null;
  private modelsPending: Promise<Record<string, unknown>> | null = null;
  private login: GrokLoginProcess | null = null;
  private loginExpiresAt: number | null = null;
  private loginTimer: NodeJS.Timeout | null = null;
  private readonly sessionStorePath: string;
  /** 别名（Aether native_id）→ ACP sessionId。 */
  private readonly nativeMap = new Map<string, string>();

  constructor(options: GrokAdapterOptions) {
    this.options = options;
    this.sessionStorePath =
      options.sessionStorePath ?? join(homedir(), ".aether", "grok-build", "sessions.json");
    this.loadSessionMap();
    this.runTimeoutMs = options.runTimeoutMs ?? DEFAULT_RUN_TIMEOUT_MS;
    this.permissionTimeoutMs =
      options.permissionTimeoutMs ?? DEFAULT_PERMISSION_TIMEOUT_MS;
    this.probe = {
      version: options.probe?.version ?? probeVersion,
      auth: options.probe?.auth ?? probeAuth,
      models: options.probe?.models ?? listModels,
      systemPromptMode: options.probe?.systemPromptMode ?? detectSystemPromptMode,
      detectNoAutoUpdate: options.probe?.detectNoAutoUpdate ?? detectNoAutoUpdate,
      login: options.probe?.login ?? startLoginProcess,
    };
    this.runtime = {
      name: RUNTIME_NAME,
      version: options.runtimeVersion ?? ADAPTER_VERSION,
      capabilities: [...RUNTIME_CAPABILITIES],
    };
    this.adapter = new Adapter({
      runtime: this.runtime,
      lines: options.lines,
      writeLine: options.writeLine,
      stderr: options.stderr,
    });
    this.registerHandlers();
  }

  run(): Promise<void> {
    return this.adapter.run();
  }

  get sessionCount(): number {
    return this.sessions.size;
  }

  private loadSessionMap(): void {
    try {
      const parsed = JSON.parse(readFileSync(this.sessionStorePath, "utf8")) as unknown;
      if (typeof parsed !== "object" || parsed === null) return;
      for (const [alias, real] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof real === "string" && real.length > 0) this.nativeMap.set(alias, real);
      }
    } catch {
      // 文件不存在/损坏：按空映射处理（Mode R 会在 session/load 严格失败）。
    }
  }

  private persistSessionMap(): void {
    try {
      mkdirSync(join(this.sessionStorePath, ".."), { recursive: true });
      const tmp = `${this.sessionStorePath}.tmp-${process.pid}`;
      writeFileSync(tmp, `${JSON.stringify(Object.fromEntries(this.nativeMap), null, 2)}\n`, "utf8");
      try {
        renameSync(tmp, this.sessionStorePath);
      } catch {
        // Windows 目标已存在时 rename 可能失败：删除旧文件后重试一次。
        rmSync(this.sessionStorePath, { force: true });
        renameSync(tmp, this.sessionStorePath);
      }
    } catch (error) {
      this.options.stderr?.(
        `[grok-build] 会话别名映射写入失败（Mode R 跨适配器重启可能失败）：${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  private rememberNative(alias: string, real: string): void {
    this.nativeMap.set(alias, real);
    this.persistSessionMap();
  }

  private registerHandlers(): void {
    this.adapter
      .handle("initialize", () => this.onInitialize())
      .handle("session.create", (params) => this.onCreateSession(params))
      .handle("session.send", (params) => this.onSend(params))
      .handle("session.interrupt", (params) => this.onInterrupt(params))
      .handle("session.pause", (params) => this.onPause(params))
      .handle("session.dispose", (params) => this.onDispose(params))
      .handle("tools.list", (params) => this.onToolsList(params))
      .handle("permission.resolve", (params) => this.onPermissionResolve(params))
      .handle("tool.resolve", (params) => this.resolveMemoryTool(params))
      .handle("models.list", () => this.onModelsList())
      .handle("auth.status", () => this.onAuthStatus())
      .handle("auth.login", () => this.onAuthLogin())
      .handle("health.ping", () => ({
        status: "ok",
        uptime_ms: Date.now() - this.startedAt,
        pid: process.pid,
        auth_state: this.authState,
        ...(this.cliVersion !== null ? { cli_version: this.cliVersion } : {}),
      }))
      .handle("shutdown", () => this.onShutdown());
  }

  private async onInitialize(): Promise<Record<string, unknown>> {
    if (!this.options.skipProbe) {
      const [version, auth, mode, noAuto] = await Promise.all([
        this.probe.version(this.options.cli.bin, { timeoutMs: 3_000 }).catch(() => null),
        this.probe.auth(this.options.cli.bin, { timeoutMs: 3_000 }).catch(() => null),
        this.probe
          .systemPromptMode(this.options.cli.bin, { timeoutMs: 3_000 })
          .catch(() => "prefix" as GrokSystemPromptMode),
        this.probe
          .detectNoAutoUpdate(this.options.cli.bin, { timeoutMs: 3_000 })
          .catch(() => false),
      ]);
      this.cliVersion = version;
      this.authState = auth?.state ?? "unknown";
      this.authAccount = auth?.account;
      this.systemPromptMode = mode;
      this.noAutoUpdate = noAuto;
      if (version !== null && /^2026\./.test(version)) {
        this.options.stderr?.(
          "[grok-build] 检测到旧 Cursor CLI；建议执行 cursor-agent update --channel grok 升级到 Grok Build",
        );
      }
      if (version === null && (auth === null || auth.state === "cli_missing")) {
        throw new RpcError(
          ERROR_CODES.CAPABILITY_MISSING,
          "未找到可用的 Grok Build CLI（grok / cursor-agent）；请安装后重试（本轮不自动安装）",
          { aether_code: "core_not_ready", business_code: "runtime_cli_missing" },
        );
      }
    }
    // 连接建立（initialize）后即后台预热模型清单：首次在 Bot/会话入口选择
    // Grok Build 时直接命中缓存，不再等待 ACP 探测 CLI 的数秒耗时。
    this.prewarmModels();
    return {
      capabilities: this.runtime.capabilities,
      protocol: "1.0",
      acknowledged: true,
      ...(this.cliVersion !== null ? { cli_version: this.cliVersion } : {}),
      auth_state: this.authState,
    };
  }

  // ===== 会话 =====

  private async onCreateSession(params: unknown): Promise<Record<string, unknown>> {
    const input = asRecord(params);
    const requested = input["native_id"];
    if (requested !== undefined && (typeof requested !== "string" || requested.length === 0)) {
      throw new RpcError(ERROR_CODES.INVALID_PARAMS, "native_id 必须是非空字符串");
    }
    const requestedId = typeof requested === "string" ? requested : undefined;
    const model =
      typeof input["model"] === "string" && input["model"].length > 0
        ? input["model"]
        : this.options.cli.model;
    const permissionMode = parsePermissionMode(input["permission_mode"]);
    const workspace =
      typeof input["workspace"] === "string" && input["workspace"].length > 0
        ? input["workspace"]
        : undefined;
    const systemPrompt =
      typeof input["system_prompt"] === "string" && input["system_prompt"].length > 0
        ? input["system_prompt"]
        : undefined;
    const toolAllowlist = Array.isArray(input["tool_allowlist"])
      ? (input["tool_allowlist"] as unknown[]).filter(
          (item): item is string => typeof item === "string",
        )
      : undefined;
    const memoryTools = Array.isArray(input["memory_tools"])
      ? (input["memory_tools"] as unknown[]).filter(
          (item): item is string => typeof item === "string",
        )
      : [];
    const aetherSessionId =
      typeof input["aether_session_id"] === "string" && input["aether_session_id"].length > 0
        ? input["aether_session_id"]
        : undefined;

    // 新会话使用别名作为 Aether native_id；ACP 会话在首个 run 的 session/new
    // 才真正创建并持久化（旧 Cursor CLI 的 create-only session 不会被 session/load）。
    let alias: string;
    let nativeRealId: string | null = null;
    let needsCreate = true;
    let resumed = false;
    if (requestedId !== undefined) {
      alias = requestedId;
      const mapped = this.nativeMap.get(alias);
      if (mapped !== undefined) {
        nativeRealId = mapped;
        needsCreate = false;
        resumed = true;
      } else if (isUuidLike(alias)) {
        // 直接传入 ACP 原生 UUID（兼容旧数据/外部恢复）。
        nativeRealId = alias;
        needsCreate = false;
        resumed = true;
      }
      // 不在 session.create 里再做一次 session/load：旧 Cursor CLI 连续 load 后
      // 立即 prompt 会偶发 connection stalled；Mode R 的严格校验放到首个 send。
    } else {
      alias = ulid();
      if (!this.options.skipProbe) {
        try {
          const auth = await this.probe.auth(this.options.cli.bin);
          this.authState = auth.state;
          if (auth.state === "cli_missing") {
            throw new RpcError(
              ERROR_CODES.CAPABILITY_MISSING,
              "未找到可用的 Grok Build CLI（grok / cursor-agent）；请安装后重试（本轮不自动安装）",
              { aether_code: "core_not_ready", business_code: "runtime_cli_missing" },
            );
          }
          if (auth.state === "unauthenticated") throw rpcAuthRequired();
        } catch (error) {
          if (error instanceof RpcError) throw error;
          throw rpcFromProbeError(error);
        }
      }
    }

    const systemPromptFile =
      !resumed && systemPrompt !== undefined && this.systemPromptMode === "file"
        ? this.materializeSystemPrompt(systemPrompt)
        : undefined;
    // ADR-047 T0-1/T2-3：Bot 原生白名单 + 记忆 MCP（会话级 GROK_HOME）。
    let memoryBridge: MemoryToolBridge | undefined;
    if (memoryTools.length > 0) {
      try {
        memoryBridge = await createMemoryToolBridge({
          tools: memoryTools,
          sessionId: aetherSessionId ?? alias,
          emitToolRequest: (params) => this.adapter.emitToolRequest(params),
        });
      } catch (error) {
        throw new RpcError(
          ERROR_CODES.INTERNAL_ERROR,
          `记忆工具 MCP 桥启动失败：${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    let grokHome: string | undefined;
    if (toolAllowlist !== undefined || memoryBridge !== undefined) {
      try {
        // 以 Aether 会话 id 作为稳定 key：适配器重启后 Mode R 仍能 `session/load`
        // 到同一 GROK_HOME 下的 ACP 会话；`session.dispose` 才删除。
        const key = aetherSessionId ?? alias;
        const homeDir = join(this.sessionStorePath, "..", "bot-homes", key);
        grokHome = prepareGrokHome(
          toolAllowlist ?? [],
          undefined,
          homeDir,
          memoryBridge !== undefined,
        );
      } catch (error) {
        await memoryBridge?.close();
        throw new RpcError(
          ERROR_CODES.CAPABILITY_MISSING,
          error instanceof Error ? error.message : String(error),
          {
            aether_code: "core_not_ready",
            business_code: "bot_tool_policy_unavailable",
          },
        );
      }
    }
    const session: GrokSession = {
      id: alias,
      nativeId: alias,
      nativeRealId,
      needsCreate,
      resumed,
      ...(model !== undefined ? { model } : {}),
      ...(permissionMode !== undefined ? { permissionMode } : {}),
      ...(workspace !== undefined ? { workspace } : {}),
      mcpServers: mapAcpMcpServers(input["mcp_servers"]),
      ...(systemPrompt !== undefined ? { systemPrompt } : {}),
      ...(systemPromptFile !== undefined ? { systemPromptFile } : {}),
      ...(grokHome !== undefined ? { grokHome } : {}),
      ...(memoryBridge !== undefined ? { memoryBridge } : {}),
      // 恢复会话不重复应用；新会话在首个 send 应用。
      systemPromptApplied: resumed,
      observedTools: new Set(),
      clientMsgIds: new Map(),
      runs: new Map(),
      disposed: false,
    };
    this.sessions.set(alias, session);
    return {
      session_id: session.id,
      native_id: session.nativeId,
      resumed: session.resumed,
      model: model ?? null,
      has_system_prompt: systemPrompt !== undefined,
      created_at: Date.now(),
    };
  }

  private onToolsList(params: unknown): Record<string, unknown> {
    const input = asRecord(params);
    const sessionId = typeof input["session_id"] === "string" ? input["session_id"] : undefined;
    const session = sessionId ? this.sessions.get(sessionId) : undefined;
    if (sessionId && !session) {
      throw new RpcError(ERROR_CODES.SESSION_NOT_FOUND, `会话不存在: ${sessionId}`);
    }
    return { tools: toolDefinitions(session?.observedTools) };
  }

  private async onSend(params: unknown): Promise<Record<string, unknown>> {
    const input = asRecord(params);
    const sessionId = typeof input["session_id"] === "string" ? input["session_id"] : "";
    const session = this.sessions.get(sessionId);
    if (!session || session.disposed) {
      throw new RpcError(ERROR_CODES.SESSION_NOT_FOUND, `会话不存在: ${sessionId || "<missing>"}`);
    }
    const text = input["text"];
    if (typeof text !== "string") {
      throw new RpcError(ERROR_CODES.INVALID_PARAMS, "session.send 缺少 text");
    }
    const clientMsgId =
      typeof input["client_msg_id"] === "string" && input["client_msg_id"].length > 0
        ? input["client_msg_id"]
        : ulid();
    const existing = session.clientMsgIds.get(clientMsgId);
    if (existing !== undefined) {
      return { accepted: true, run_id: existing, duplicate: true };
    }
    let subagentContext;
    try {
      subagentContext = parseSubagentContext(input["subagent_context"]);
    } catch (error) {
      throw new RpcError(
        ERROR_CODES.INVALID_PARAMS,
        error instanceof Error ? error.message : String(error),
        { aether_code: "invalid_value", business_code: "subagent_context_rejected" },
      );
    }
    if (subagentContext && subagentContext.mode !== "message_append") {
      throw new RpcError(
        ERROR_CODES.INVALID_PARAMS,
        `Grok Build 适配器当前仅支持 message_append（请求 ${subagentContext.mode}）`,
        { aether_code: "invalid_value", business_code: "subagent_context_rejected" },
      );
    }
    const runId =
      typeof input["run_id"] === "string" && input["run_id"].length > 0
        ? input["run_id"]
        : ulid();
    const messageId = ulid();
    const run: GrokRunState = {
      runId,
      sessionId: session.id,
      acpSessionId: session.nativeRealId ?? "",
      messageId,
      emitChain: Promise.resolve(),
      interrupted: false,
      finished: false,
      acceptingUpdates: false,
      text: "",
      openTools: new Map(),
      client: null,
    };
    session.clientMsgIds.set(clientMsgId, runId);
    session.runs.set(runId, run);
    void this.enqueue(run, async () => {
      await this.emit(run, "run.started", { run_id: runId });
    });
    const prompt = composePromptWithReferences(text, parseReferences(input["references"]));
    const delivered = subagentContext ? `${subagentContext.block}\n\n${prompt}` : prompt;
    void this.driveRun(session, run, delivered);
    return {
      accepted: true,
      run_id: runId,
      ...(subagentContext
        ? {
            applied_context_version: subagentContext.version,
            applied_context_mode: subagentContext.mode,
          }
        : {}),
    };
  }

  private async driveRun(session: GrokSession, run: GrokRunState, prompt: string): Promise<void> {
    let client: GrokAcpClient | null = null;
    try {
      client = await this.openClient(session, run);
      run.client = client;
      const mcpServers = [
        ...(session.memoryBridge
          ? [
              {
                type: "http",
                name: MEMORY_MCP_SERVER_NAME,
                url: session.memoryBridge.url,
                headers: [],
              },
            ]
          : []),
        ...session.mcpServers,
      ];
      let acpSessionId = session.nativeRealId;
      if (session.needsCreate || acpSessionId === null) {
        // 旧 Cursor CLI 的 create-only session 不会持久化；首个 run 必须 session/new。
        const created = (await client.request(
          "session/new",
          {
            cwd: session.workspace ?? this.options.cli.workspace,
            mcpServers,
          },
          SESSION_LOAD_TIMEOUT_MS,
        )) as { sessionId?: unknown } | null;
        if (typeof created?.sessionId !== "string" || created.sessionId.length === 0) {
          throw new RpcError(ERROR_CODES.INTERNAL_ERROR, "session/new 未返回 sessionId");
        }
        acpSessionId = created.sessionId;
        session.nativeRealId = acpSessionId;
        session.needsCreate = false;
        this.rememberNative(session.nativeId, acpSessionId);
      } else {
        await client.request(
          "session/load",
          {
            sessionId: acpSessionId,
            cwd: session.workspace ?? this.options.cli.workspace,
            mcpServers,
          },
          SESSION_LOAD_TIMEOUT_MS,
        );
      }
      run.acpSessionId = acpSessionId;
      await this.applyModel(client, session, acpSessionId);
      if (session.permissionMode === "read_only") {
        try {
          await client.request(
            "session/set_mode",
            { sessionId: acpSessionId, modeId: "plan" },
            5_000,
          );
        } catch (error) {
          throw new RpcError(
            ERROR_CODES.INTERNAL_ERROR,
            `read_only 需要 ACP plan 模式，但设置失败：${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      } else if (
        session.permissionMode === "workspace_write" ||
        session.permissionMode === "danger_full_access"
      ) {
        // 显式 agent 模式：避免用户全局默认 plan/ask 时静默只读。
        try {
          await client.request(
            "session/set_mode",
            { sessionId: acpSessionId, modeId: "agent" },
            5_000,
          );
        } catch (error) {
          this.options.stderr?.(
            `[grok-build] 设置 agent 模式失败（继续，按 CLI 默认）：${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }
      const delivered =
        !session.systemPromptApplied && session.systemPrompt !== undefined
          ? this.applySystemPrompt(session, prompt)
          : prompt;
      run.acceptingUpdates = true;
      const promptResult = (await client.request(
        "session/prompt",
        { sessionId: acpSessionId, prompt: [{ type: "text", text: delivered }] },
        PROMPT_TIMEOUT_MS,
      )) as { stopReason?: unknown } | null;
      if (!session.systemPromptApplied && session.systemPrompt !== undefined) {
        session.systemPromptApplied = true;
      }
      await this.finalizeRun(run, promptResult?.stopReason);
    } catch (error) {
      if (run.finished) return;
      if (run.interrupted) {
        await this.finishCancelled(run);
      } else {
        await this.finishFailed(run, error);
      }
    } finally {
      run.client = null;
      if (client !== null) {
        await client.close(2_000).catch(() => undefined);
      }
      session.runs.delete(run.runId);
    }
  }

  private async openClient(session: GrokSession, run: GrokRunState): Promise<GrokAcpClient> {
    const systemPromptFile =
      !session.systemPromptApplied && this.systemPromptMode === "file"
        ? session.systemPromptFile
        : undefined;
    return this.openSessionClient(
      {
        workspace: session.workspace,
        model: session.model,
        systemPromptFile,
        systemPrompt:
          !session.systemPromptApplied && this.systemPromptMode === "append"
            ? session.systemPrompt
            : undefined,
        ...(session.grokHome !== undefined
          ? { env: { ...process.env, GROK_HOME: session.grokHome } }
          : {}),
      },
      (params) => this.onAcpUpdate(run, params),
      (params) => this.onPermissionRequest(session, run, params),
    );
  }

  private async openSessionClient(
    config: {
      workspace?: string;
      model?: string;
      systemPromptFile?: string;
      systemPrompt?: string;
      env?: NodeJS.ProcessEnv;
    },
    onUpdate: (params: AcpUpdateParams) => void,
    onPermissionRequest: (params: unknown, requestId: number | string) => Promise<unknown> | unknown,
  ): Promise<GrokAcpClient> {
    const client = new GrokAcpClient({
      bin: this.options.cli.bin,
      args: this.buildArgs(config),
      cwd: config.workspace ?? this.options.cli.workspace,
      ...(config.env !== undefined ? { env: config.env } : {}),
      onUpdate,
      onPermissionRequest,
      onStderr: (line) => this.options.stderr?.(line),
      onClose: (detail) => {
        this.options.stderr?.(`[grok-build] ${detail}`);
      },
    });
    try {
      const init = (await client.request(
        "initialize",
        {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: "aether-adapter-grok-build", version: ADAPTER_VERSION },
        },
        ACP_INITIALIZE_TIMEOUT_MS,
      )) as { authMethods?: unknown } | null;
      const method = this.chooseAuthMethod(init);
      // 无 authMethods 时 ACP 视为无需认证（已登录）；仅选择非 API-key 方法。
      if (method !== null) {
        try {
          await client.request(
            "authenticate",
            { methodId: method, _meta: { headless: true } },
            30_000,
          );
        } catch (error) {
          // 旧 Cursor CLI 的 cursor_login 偶发 Internal error；CLI status 已确认
          // 登录时继续尝试 session/new，失败再由调用方按 auth/ACP 错误收口。
          if (this.authState !== "authenticated") throw error;
          this.options.stderr?.(
            `[grok-build] authenticate 失败但 CLI 已登录，继续：${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }
      return client;
    } catch (error) {
      await client.close(1_000).catch(() => undefined);
      if (error instanceof RpcError) throw error;
      if (isAuthError(error)) throw rpcAuthRequired();
      throw error;
    }
  }

  private chooseAuthMethod(init: { authMethods?: unknown } | null): string | null {
    const raw = Array.isArray(init?.authMethods) ? init.authMethods : [];
    const ids = raw
      .map((entry) => asRecord(entry)["id"])
      .filter((id): id is string => typeof id === "string" && id.length > 0);
    // 优先 cached_token（Grok Build）；旧 Cursor CLI 只有 cursor_login：
    // 仅在探测到已登录时才使用它，绝不在 run 中触发交互式登录或 API key。
    const cached =
      ids.find((id) => id === "cached_token") ??
      ids.find((id) => /cached/i.test(id) && !/api[_-]?key|login/i.test(id));
    if (cached !== undefined) return cached;
    if (this.authState === "authenticated") {
      return (
        ids.find(
          (id) => /(?:cursor|grok)_login/i.test(id) && !/api[_-]?key/i.test(id),
        ) ?? null
      );
    }
    return null;
  }

  /** 用 ACP 会话级模型设置（旧 Cursor CLI 不接受 `--model auto`）。 */
  private async applyModel(
    client: GrokAcpClient,
    session: GrokSession,
    acpSessionId: string,
  ): Promise<void> {
    const model = session.model;
    if (model === undefined || model.length === 0 || /^auto$|^default/i.test(model)) return;
    try {
      await client.request(
        "session/set_model",
        { sessionId: acpSessionId, modelId: model },
        5_000,
      );
      return;
    } catch (error) {
      this.options.stderr?.(
        `[grok-build] session/set_model 失败，尝试 set_config_option：${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    try {
      await client.request(
        "session/set_config_option",
        { sessionId: acpSessionId, configId: "model", value: model },
        5_000,
      );
    } catch (error) {
      throw new RpcError(
        ERROR_CODES.INVALID_PARAMS,
        `模型 ${model} 设置失败（ACP set_model/set_config_option）：${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  private buildArgs(config: {
    workspace?: string;
    model?: string;
    systemPromptFile?: string;
    systemPrompt?: string;
  }): string[] {
    // `acp` 同时被新 Grok Build（兼容别名）与旧 Cursor CLI 支持；
    // 不使用 `--cwd` / `--no-auto-update`（旧 CLI 不识别），cwd 由进程 cwd +
    // ACP `session/new|load.cwd` 承载。
    const args: string[] = [];
    if (this.noAutoUpdate) args.push("--no-auto-update");
    if (config.systemPromptFile !== undefined) {
      args.push("--system-prompt-file", config.systemPromptFile);
    } else if (config.systemPrompt !== undefined) {
      args.push("--append-system-prompt", config.systemPrompt);
    }
    if (this.options.cli.extraArgs !== undefined) args.push(...this.options.cli.extraArgs);
    args.push("acp");
    return args;
  }

  private applySystemPrompt(session: GrokSession, prompt: string): string {
    if (this.systemPromptMode === "prefix" && session.systemPrompt !== undefined) {
      return `${session.systemPrompt}\n\n${prompt}`;
    }
    return prompt;
  }

  private materializeSystemPrompt(content: string): string {
    const dir = mkdtempSync(join(tmpdir(), "aether-grok-prompt-"));
    const file = join(dir, "system-prompt.md");
    writeFileSync(file, content, "utf8");
    return file;
  }

  private cleanupSystemPrompt(session: GrokSession): void {
    if (session.systemPromptFile === undefined) return;
    try {
      rmSync(session.systemPromptFile, { force: true });
      rmSync(join(session.systemPromptFile, ".."), { recursive: true, force: true });
    } catch {
      /* 临时目录由系统回收 */
    }
  }

  // ===== ACP 事件/权限 =====

  private onAcpUpdate(run: GrokRunState, params: AcpUpdateParams): void {
    if (run.finished || !run.acceptingUpdates) return;
    if (params.sessionId !== undefined && params.sessionId !== run.acpSessionId) return;
    const update = params.update;
    if (update === undefined) return;
    const kind = update.sessionUpdate;
    if (kind === "agent_message_chunk") {
      const text = update.content?.text ?? "";
      if (text.length === 0) return;
      run.text += text;
      void this.enqueue(run, async () => {
        await this.emit(run, "message.delta", { message_id: run.messageId, text });
      });
      return;
    }
    if (kind === "tool_call") {
      const toolCallId = update.toolCallId;
      if (toolCallId === undefined) return;
      const tracked = run.openTools.get(toolCallId);
      const name = update.title ?? update.kind ?? "tool";
      if (tracked === undefined) {
        run.openTools.set(toolCallId, {
          name,
          args: update.rawInput ?? {},
          startedAt: Date.now(),
          settled: false,
        });
        void this.enqueue(run, async () => {
          await this.emit(run, "tool.call_started", {
            tool_call_id: toolCallId,
            tool_name: name,
            args: update.rawInput ?? {},
          });
        });
      }
      if (update.status === "completed" || update.status === "failed") {
        void this.completeTool(run, toolCallId, update.status === "failed", update.content);
      }
      return;
    }
    if (kind === "tool_call_update") {
      const toolCallId = update.toolCallId;
      if (toolCallId === undefined) return;
      if (update.status === "completed" || update.status === "failed") {
        void this.completeTool(run, toolCallId, update.status === "failed", update.content);
      }
    }
  }

  private completeTool(
    run: GrokRunState,
    toolCallId: string,
    failed: boolean,
    content: unknown,
  ): Promise<void> {
    const tracked = run.openTools.get(toolCallId);
    if (!tracked || tracked.settled) return Promise.resolve();
    tracked.settled = true;
    const output = contentText(content);
    const durationMs = Math.max(0, Date.now() - tracked.startedAt);
    const outputFields =
      output.length > 0
        ? { output_preview: output.slice(-4 * 1024), output_bytes: Buffer.byteLength(output, "utf8") }
        : {};
    return this.enqueue(run, async () => {
      if (failed) {
        await this.emit(run, "tool.call_failed", {
          tool_call_id: toolCallId,
          tool_name: tracked.name,
          duration_ms: durationMs,
          error: {
            code: GROK_ERROR_CODES.TOOL_FAILED,
            message: output.slice(-400) || "Grok 工具执行失败",
            recoverable: true,
          },
          ...outputFields,
        });
      } else {
        await this.emit(run, "tool.call_completed", {
          tool_call_id: toolCallId,
          tool_name: tracked.name,
          duration_ms: durationMs,
          ...outputFields,
        });
      }
    });
  }

  private async onPermissionRequest(
    session: GrokSession,
    run: GrokRunState,
    params: unknown,
  ): Promise<unknown> {
    const input = asRecord(params);
    const toolCall = asRecord(input["toolCall"]);
    const toolCallId =
      typeof toolCall["toolCallId"] === "string" ? toolCall["toolCallId"] : undefined;
    const tracked = toolCallId !== undefined ? run.openTools.get(toolCallId) : undefined;
    const toolName =
      (typeof toolCall["title"] === "string" && toolCall["title"]) ||
      (typeof toolCall["kind"] === "string" && toolCall["kind"]) ||
      tracked?.name ||
      "unknown";
    const rawInput = asRecord(toolCall["rawInput"] ?? tracked?.args ?? {});
    const { resource, action, target } = permissionResourceFor(
      toolCall["kind"],
      toolName,
      rawInput,
    );
    const options = Array.isArray(input["options"])
      ? (input["options"] as Array<{ optionId?: string; kind?: string; name?: string }>)
      : [];
    // ADR-047 D-047-5：全权档意外 ACP 审批自动允许（不创建 Aether 待审批票据）。
    if (session.permissionMode === "danger_full_access") {
      const optionId =
        selectPermissionOption(options, "allow") ??
        options.find((option) =>
          /allow/.test(
            `${option.optionId ?? ""} ${option.kind ?? ""} ${option.name ?? ""}`.toLowerCase(),
          ),
        )?.optionId;
      return optionId !== undefined
        ? { outcome: { outcome: "selected", optionId } }
        : { outcome: { outcome: "cancelled" } };
    }
    const requestId = ulid();
    const decisionPromise = new Promise<{ decision: string; optionId?: string }>((resolve) => {
      this.pendingPermissions.set(requestId, { resolve });
    });
    await this.adapter.emitPermissionRequest({
      request_id: requestId,
      session_id: session.id,
      run_id: run.runId,
      resource,
      action,
      target,
      tool_call_id: toolCallId ?? null,
      tool_name: toolName,
      args: rawInput,
      options,
      requested_at: Date.now(),
    });
    const timeoutPromise = new Promise<{ decision: string }>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingPermissions.delete(requestId);
        resolve({ decision: "deny" });
      }, this.permissionTimeoutMs);
      if (typeof timer.unref === "function") timer.unref();
    });
    const resolved = await Promise.race([decisionPromise, timeoutPromise]);
    if (resolved.decision !== "allow") {
      const denyOption =
        ("optionId" in resolved ? resolved.optionId : undefined) ??
        selectPermissionOption(options, "deny");
      if (denyOption === undefined) {
        return { outcome: { outcome: "cancelled" } };
      }
      return { outcome: { outcome: "selected", optionId: denyOption } };
    }
    const optionId =
      ("optionId" in resolved ? resolved.optionId : undefined) ??
      selectPermissionOption(options, "allow");
    if (optionId === undefined) {
      // 找不到 allow-once 时宁可拒绝，也不回 allow-always（不写 Grok 持久 allowlist）。
      return { outcome: { outcome: "cancelled" } };
    }
    return { outcome: { outcome: "selected", optionId } };
  }

  private onPermissionResolve(params: unknown): Record<string, unknown> {
    const input = asRecord(params);
    const requestId = typeof input["request_id"] === "string" ? input["request_id"] : "";
    const decision = typeof input["decision"] === "string" ? input["decision"] : "deny";
    const pending = this.pendingPermissions.get(requestId);
    if (!pending) return { resolved: false, reason: "未知/已超时的 request_id" };
    this.pendingPermissions.delete(requestId);
    const allow = decision === "once" || decision === "session" || decision === "always";
    pending.resolve({ decision: allow ? "allow" : "deny" });
    return { resolved: true, decision: allow ? "allow" : "deny" };
  }

  // ===== 终止/清理 =====

  private onInterrupt(params: unknown): Record<string, unknown> {
    const input = asRecord(params);
    const sessionId = typeof input["session_id"] === "string" ? input["session_id"] : "";
    const session = this.sessions.get(sessionId);
    if (!session || session.disposed) {
      throw new RpcError(ERROR_CODES.SESSION_NOT_FOUND, `会话不存在: ${sessionId || "<missing>"}`);
    }
    const active = [...session.runs.values()].filter((run) => !run.finished);
    if (active.length === 0) return { interrupted: false };
    for (const run of active) {
      run.interrupted = true;
      this.options.stderr?.(
        `[grok-build] interrupt run=${run.runId} acp_session=${run.acpSessionId || "<empty>"} client=${run.client ? "yes" : "no"}`,
      );
      if (run.acpSessionId.length > 0) {
        run.client?.notify("session/cancel", { sessionId: run.acpSessionId });
      }
      const timer = setTimeout(() => {
        void run.client?.kill();
      }, 5_000);
      if (typeof timer.unref === "function") timer.unref();
    }
    return { interrupted: true, run_id: active[0]?.runId ?? null };
  }

  private onPause(params: unknown): Record<string, unknown> {
    const input = asRecord(params);
    const sessionId = typeof input["session_id"] === "string" ? input["session_id"] : "";
    const session = this.sessions.get(sessionId);
    if (!session || session.disposed) {
      throw new RpcError(ERROR_CODES.SESSION_NOT_FOUND, `会话不存在: ${sessionId || "<missing>"}`);
    }
    const cancelled: string[] = [];
    for (const run of session.runs.values()) {
      if (run.finished) continue;
      run.interrupted = true;
      if (run.acpSessionId.length > 0) {
        run.client?.notify("session/cancel", { sessionId: run.acpSessionId });
      }
      cancelled.push(run.runId);
    }
    return { paused: true, session_id: session.id, cancelled_runs: cancelled };
  }

  private resolveMemoryTool(params: unknown): Record<string, unknown> {
    const input = asRecord(params);
    const toolCallId = typeof input["tool_call_id"] === "string" ? input["tool_call_id"] : "";
    if (!toolCallId) return { resolved: false, reason: "缺少 tool_call_id" };
    for (const session of this.sessions.values()) {
      if (
        session.memoryBridge?.resolve(toolCallId, {
          ok: input["ok"] === true,
          result: input["result"],
          error: input["error"],
        })
      ) {
        return { resolved: true };
      }
    }
    return { resolved: false, reason: "未知/已关闭的 tool_call_id" };
  }

  private onDispose(params: unknown): Record<string, unknown> {
    const input = asRecord(params);
    const sessionId = typeof input["session_id"] === "string" ? input["session_id"] : "";
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new RpcError(ERROR_CODES.SESSION_NOT_FOUND, `会话不存在: ${sessionId || "<missing>"}`);
    }
    session.disposed = true;
    for (const run of session.runs.values()) {
      run.interrupted = true;
      void run.client?.kill();
    }
    this.cleanupSystemPrompt(session);
    cleanupGrokHome(session.grokHome);
    void session.memoryBridge?.close();
    this.sessions.delete(sessionId);
    return { disposed: true };
  }

  private async onShutdown(): Promise<Record<string, unknown>> {
    this.login?.stop();
    this.login = null;
    if (this.loginTimer !== null) clearInterval(this.loginTimer);
    for (const session of this.sessions.values()) {
      session.disposed = true;
      for (const run of session.runs.values()) {
        run.interrupted = true;
        void run.client?.kill();
      }
      this.cleanupSystemPrompt(session);
      void session.memoryBridge?.close();
    }
    this.sessions.clear();
    this.pendingPermissions.clear();
    this.adapter.stop();
    this.options.exit?.(0);
    return { ok: true };
  }

  // ===== 模型/登录（ADR-046 D6 扩展） =====

  private prewarmModels(): void {
    // skipProbe 仅测试夹具使用；其假 CLI 不支持 status/models 探测，避免后台拉起子进程。
    if (this.options.skipProbe) return;
    // 仅确定未登录/缺 CLI 时跳过；unknown（初始化探测超时）仍后台补探并预热，
    // 避免个别远端首次 status 命令较慢导致“连接已建立但没有预热”。
    if (this.authState === "unauthenticated" || this.authState === "cli_missing") {
      return;
    }
    if (this.modelsCache !== null && Date.now() - this.modelsCache.at < 300_000) {
      return;
    }
    void this.onModelsList().catch((error) => {
      this.options.stderr?.(
        `[grok-build] 模型列表预热失败：${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    });
  }

  private onModelsList(): Promise<Record<string, unknown>> {
    if (this.modelsCache !== null) {
      // 已有清单直接返回（含过期缓存），过期时后台刷新：Bot/会话配置选模型不再阻塞在
      // 远端 CLI 的 ACP 探测上；下次调用即可看到刷新后的结果。
      if (Date.now() - this.modelsCache.at >= 300_000) {
        this.refreshModelsInBackground();
      }
      return Promise.resolve(this.modelsCache.result);
    }
    return this.startModelsFetch();
  }

  private startModelsFetch(): Promise<Record<string, unknown>> {
    if (this.modelsPending !== null) {
      return this.modelsPending;
    }
    let pending: Promise<Record<string, unknown>>;
    pending = this.fetchModels().finally(() => {
      if (this.modelsPending === pending) {
        this.modelsPending = null;
      }
    });
    this.modelsPending = pending;
    return pending;
  }

  private refreshModelsInBackground(): void {
    if (this.modelsPending !== null) return;
    void this.startModelsFetch().catch((error) => {
      this.options.stderr?.(
        `[grok-build] 模型列表后台刷新失败：${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    });
  }

  private async fetchModels(): Promise<Record<string, unknown>> {
    try {
      let authState = this.authState;
      if (
        authState !== "authenticated" &&
        authState !== "unauthenticated" &&
        authState !== "cli_missing"
      ) {
        // 初始化阶段已探测；未知时用短预算补探，避免耗尽 D6 10s。
        const auth = await this.probe.auth(this.options.cli.bin, { timeoutMs: 3_000 });
        this.authState = auth.state;
        this.authAccount = auth.account;
        authState = auth.state;
      }
      if (authState === "unauthenticated") throw rpcAuthRequired();
      if (authState === "cli_missing") {
        throw new RpcError(
          ERROR_CODES.CAPABILITY_MISSING,
          "未找到可用的 Grok Build CLI（grok / cursor-agent）；请安装后重试（本轮不自动安装）",
          { aether_code: "core_not_ready", business_code: "runtime_cli_missing" },
        );
      }
      // ACP `session/new` 的模型 id 才是 set_model 可接受的权威 id（旧 Cursor
      // CLI 的 `models` 输出是打印模式 id，二者可能不同）；失败再回退命令输出。
      try {
        const models = await this.acpModels();
        if (models.length > 0) {
          const result = { models, source: "acp session/new", fetched_at: Date.now() };
          this.modelsCache = { at: Date.now(), result };
          return result;
        }
      } catch (error) {
        this.options.stderr?.(
          `[grok-build] ACP 模型探测失败，回退 grok models：${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
      const models = await this.probe.models(this.options.cli.bin);
      const result = { models, source: "grok models", fetched_at: Date.now() };
      this.modelsCache = { at: Date.now(), result };
      return result;
    } catch (error) {
      if (error instanceof RpcError) throw error;
      throw rpcFromProbeError(error);
    }
  }

  /** 通过 ACP `session/new` 读取账号模型（权威 id）。 */
  private async acpModels(): Promise<GrokModelEntry[]> {
    let client: GrokAcpClient | null = null;
    try {
      client = await this.openSessionClient(
        { workspace: this.options.cli.workspace },
        () => {},
        () => ({ outcome: { outcome: "cancelled" } }),
      );
      const created = (await client.request(
        "session/new",
        { cwd: this.options.cli.workspace, mcpServers: [] },
        SESSION_LOAD_TIMEOUT_MS,
      )) as { models?: unknown; configOptions?: unknown } | null;
      return normalizeAcpModels(created);
    } finally {
      if (client !== null) await client.close(1_000).catch(() => undefined);
    }
  }

  private async onAuthStatus(): Promise<Record<string, unknown>> {
    if (this.authCache !== null && Date.now() - this.authCache.at < 30_000) {
      return this.authCache.result;
    }
    // 初始化已完成一次探测：确定态直接复用，避免 `auth.status` 再次拉起 CLI 并
    // 撞上 D6 10s 预算（旧 Cursor CLI 的 `about` 在远端可能很慢）。
    if (
      this.authState === "authenticated" ||
      this.authState === "unauthenticated" ||
      this.authState === "cli_missing"
    ) {
      const result: Record<string, unknown> = {
        state: this.authState,
        ...(this.authAccount !== undefined ? { account: this.authAccount } : {}),
        ...(this.cliVersion !== null ? { cli_version: this.cliVersion } : {}),
      };
      this.authCache = { at: Date.now(), result };
      return result;
    }
    try {
      const auth = await this.probe.auth(this.options.cli.bin, { timeoutMs: 3_000 });
      this.authState = auth.state;
      this.authAccount = auth.account;
      const result: Record<string, unknown> = {
        state: auth.state,
        ...(auth.account !== undefined ? { account: auth.account } : {}),
        ...(this.cliVersion !== null ? { cli_version: this.cliVersion } : {}),
        ...(auth.detail !== undefined ? { detail: auth.detail } : {}),
      };
      this.authCache = { at: Date.now(), result };
      return result;
    } catch (error) {
      throw rpcFromProbeError(error);
    }
  }

  private async onAuthLogin(): Promise<Record<string, unknown>> {
    if (this.login !== null) {
      return this.loginResponse("pending");
    }
    const auth = await this.probe.auth(this.options.cli.bin);
    this.authState = auth.state;
    this.authAccount = auth.account;
    if (auth.state === "authenticated") {
      this.authCache = null;
      this.modelsCache = null;
      this.prewarmModels();
      return { state: "authenticated", ...(auth.account !== undefined ? { account: auth.account } : {}) };
    }
    try {
      const login = await this.probe.login(this.options.cli.bin, {
        waitMs: 15_000,
        cwd: this.options.cli.workspace,
      });
      this.login = login;
      this.loginExpiresAt = Date.now() + 10 * 60_000;
      this.loginTimer = setInterval(() => {
        void this.pollLogin();
      }, 2_000);
      if (typeof this.loginTimer.unref === "function") this.loginTimer.unref();
      return this.loginResponse("pending");
    } catch (error) {
      throw rpcFromProbeError(error);
    }
  }

  private loginResponse(state: string): Record<string, unknown> {
    const login = this.login;
    const missing = login !== null && login.info.loginUrl === undefined;
    return {
      state,
      ...(this.authAccount !== undefined ? { account: this.authAccount } : {}),
      ...(login?.info.loginUrl !== undefined ? { login_url: login.info.loginUrl } : {}),
      ...(login?.info.deviceCode !== undefined ? { device_code: login.info.deviceCode } : {}),
      ...(this.loginExpiresAt !== null ? { expires_at: this.loginExpiresAt } : {}),
      ...(missing
        ? {
            detail:
              "登录进程未输出 URL/设备码；请在目标机手动执行 grok login（远端可设 NO_OPEN_BROWSER=1）",
          }
        : {}),
    };
  }

  private async pollLogin(): Promise<void> {
    if (this.login === null) return;
    if (this.loginExpiresAt !== null && Date.now() > this.loginExpiresAt) {
      this.login.stop();
      this.login = null;
      if (this.loginTimer !== null) clearInterval(this.loginTimer);
      this.loginTimer = null;
      return;
    }
    const auth = await this.probe.auth(this.options.cli.bin).catch(() => null);
    if (auth?.state === "authenticated") {
      this.authState = "authenticated";
      this.authAccount = auth.account;
      this.authCache = null;
      this.modelsCache = null;
      this.prewarmModels();
      this.login.stop();
      this.login = null;
      this.loginExpiresAt = null;
      if (this.loginTimer !== null) clearInterval(this.loginTimer);
      this.loginTimer = null;
    }
  }

  // ===== 事件/收口 =====

  private async finalizeRun(run: GrokRunState, stopReason: unknown): Promise<void> {
    if (run.finished) return;
    run.finished = true;
    await this.failOpenTools(run, "run 结束前工具调用未收口");
    if (run.interrupted || stopReason === "cancelled") {
      await this.enqueue(run, async () => {
        await this.emit(run, "run.cancelled", { run_id: run.runId, reason: "interrupted" });
      });
      return;
    }
    await this.enqueue(run, async () => {
      await this.emit(run, "message.completed", {
        message: {
          id: run.messageId,
          session_id: run.sessionId,
          run_id: run.runId,
          role: "assistant",
          content: run.text,
          created_at: Date.now(),
        },
      });
      await this.emit(run, "run.completed", { run_id: run.runId });
    });
  }

  private async finishCancelled(run: GrokRunState): Promise<void> {
    if (run.finished) return;
    run.finished = true;
    await this.failOpenTools(run, "run 被中断");
    await this.enqueue(run, async () => {
      await this.emit(run, "run.cancelled", { run_id: run.runId, reason: "interrupted" });
    });
  }

  private async finishFailed(run: GrokRunState, error: unknown): Promise<void> {
    if (run.finished) return;
    run.finished = true;
    await this.failOpenTools(run, "run 失败前工具调用未收口");
    const message = error instanceof Error ? error.message : String(error);
    await this.enqueue(run, async () => {
      await this.emit(run, "run.failed", {
        run_id: run.runId,
        error: {
          code: GROK_ERROR_CODES.ACP_ERROR,
          message: message.slice(-1000),
          recoverable: true,
        },
      });
    });
  }

  private async failOpenTools(run: GrokRunState, message: string): Promise<void> {
    for (const [toolCallId, tracked] of run.openTools) {
      if (tracked.settled) continue;
      tracked.settled = true;
      await this.enqueue(run, async () => {
        await this.emit(run, "tool.call_failed", {
          tool_call_id: toolCallId,
          tool_name: tracked.name,
          duration_ms: Math.max(0, Date.now() - tracked.startedAt),
          error: { code: GROK_ERROR_CODES.TOOL_FAILED, message, recoverable: true },
        });
      });
    }
  }

  private enqueue(run: GrokRunState, task: () => Promise<void>): Promise<void> {
    const next = run.emitChain.then(task, task);
    run.emitChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private emit(
    run: GrokRunState,
    type: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    const context: EnvelopeContext = {
      runtimeId: this.runtime.name,
      sessionId: run.sessionId,
      runId: run.runId,
    };
    return this.adapter.emitEvent(context, type, payload);
  }

  /** 供测试/诊断：当前登录态。 */
  get currentAuthState(): GrokAuthState {
    return this.authState;
  }

  /** 供测试/诊断：当前系统提示词投递方式。 */
  get currentSystemPromptMode(): GrokSystemPromptMode {
    return this.systemPromptMode;
  }
}

function mapAcpMcpServers(value: unknown): unknown[] {
  if (!Array.isArray(value)) return [];
  const result: unknown[] = [];
  for (const raw of value) {
    if (raw === null || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    const name = typeof item.name === "string" ? item.name : "";
    if (name.length === 0) continue;
    if (item.transport === "streamable_http") {
      const headers = Object.entries((item.headers ?? {}) as Record<string, unknown>)
        .filter(([, entry]) => typeof entry === "string")
        .map(([key, entry]) => ({ name: key, value: String(entry) }));
      result.push({
        name,
        url: typeof item.url === "string" ? item.url : "",
        ...(headers.length > 0 ? { headers } : {}),
      });
    } else {
      const args = Array.isArray(item.args)
        ? item.args.filter((entry): entry is string => typeof entry === "string")
        : [];
      const env = Object.entries((item.env ?? {}) as Record<string, unknown>)
        .filter(([, entry]) => typeof entry === "string")
        .map(([key, entry]) => ({ name: key, value: String(entry) }));
      result.push({
        name,
        command: typeof item.command === "string" ? item.command : "",
        args,
        ...(env.length > 0 ? { env } : {}),
      });
    }
  }
  return result;
}
