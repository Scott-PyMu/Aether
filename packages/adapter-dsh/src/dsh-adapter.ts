/**
 * DeepSeek Harness 适配器（M2-11 / ADR-002 / ADR-008）：Aether 线协议（D6）方法实现。
 *
 * - 主通道：DSH 官方 ACP（`--profile acp`，JSON-RPC over stdio）负责 session/工具/终态，
 *   权威终态取 `session/prompt` settle（`stopReason`）；
 * - 带外通道：`--patch` 注入自研插件（版本门闩 + 插件落盘），插件经 sidecar JSONL 送
 *   token 级 delta；适配器按前缀去重消费（committed 为准，通道故障按 final 重建）；
 * - `session.create`：ACP `session/new` / `session/resume`（Mode R）；
 * - `session.interrupt`：协议级 `session/cancel`，5s 未 settle 则整树回收兜底；
 * - 权限：`session/request_permission` 100% 经 `permission.request` 回环（D9 边界：
 *   适配器不直通、不落审计），核心以 `permission.resolve` 决议。
 */

import {
  Adapter,
  CredentialClient,
  createMemoryToolBridge,
  ERROR_CODES,
  MEMORY_MCP_SERVER_NAME,
  RpcError,
  composePromptWithReferences,
  parseReferences,
  parseSubagentContext,
  SUBAGENT_SPAWN_TOOL,
  ulid,
  writeStagedArtifact,
  type AdapterRuntimeInfo,
  type BrokerCredential,
  type EnvelopeContext,
  type JsonRpcPeer,
  type MemoryToolBridge,
  type ProviderCatalog,
  type ProviderCatalogClient,
} from "@aether/adapter-sdk";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  copyFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

import { DshAcpClient, AcpError, type AcpUpdateParams } from "./dsh-acp-client";
import { DeltaChannel, DeltaReconciler, type DeltaFrame } from "./dsh-delta";
import {
  DSH_MODEL_CONFIG_ID,
  MODEL_SET_TIMEOUT_MS,
  dshProviderKey,
  modelOptionEntriesFrom,
  providerFromEnv,
  resolveModelOption,
  type DshModelOptionEntry,
} from "./dsh-model";
import {
  checkVersionLatch,
  clearPromptDir,
  type DshPermissionMode,
  materializePlugin,
  materializePromptPlugin,
  PLUGIN_CONTRACT,
  promptFilePath,
  PROMPT_DIR_ENV,
  resolveDshVersion,
  writePatchFile,
} from "./dsh-plugin";

/** ACP tool content（字符串 / `{text}` / 数组）→ 文本。 */
function acpContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (content === null || content === undefined) return "";
  if (Array.isArray(content)) {
    return content.map((entry) => acpContentText(entry)).join("");
  }
  if (typeof content === "object") {
    const record = content as Record<string, unknown>;
    if (typeof record.text === "string") return record.text;
    if (record.content !== undefined) return acpContentText(record.content);
  }
  return "";
}

/** 运行时 id（DDL 注释/官方白名单）。 */
export const RUNTIME_NAME = "deepseek-harness";
/** 适配器版本（semver，hello 上报）。 */
export const ADAPTER_VERSION = "0.1.0";
/**
 * DSH ACP `initialize` 预算。
 *
 * M7-03 证据记录：全新隔离 `DSH_HOME` 首轮需物化 profile 包树，实测 8.6s 且偶发
 * 超过旧 10s 预算；per-session provider profile 同样走冷启动。ADR-043「尽量少做
 * 时间限制」下放宽到 30s（仅握手传输层兜底，不参与 run 活性判定）。
 */
export const ACP_INITIALIZE_TIMEOUT_MS = 30_000;
/** `AETHER_DSH_INIT_TIMEOUT_MS`：冷启动预算覆盖（毫秒；上限 5min）。 */
export const ENV_DSH_INIT_TIMEOUT_MS = "AETHER_DSH_INIT_TIMEOUT_MS";

/** 读取 initialize 预算（未设置/非法 → 30s；上限 300s）。 */
export function dshInitializeTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env[ENV_DSH_INIT_TIMEOUT_MS]);
  if (!Number.isFinite(raw) || raw <= 0) return ACP_INITIALIZE_TIMEOUT_MS;
  return Math.min(Math.trunc(raw), 300_000);
}

/** 适配器能力清单（hello/initialize 上报；M3-10 增 `thinking_depth`；
 * M7-03/ADR-017 增 `pause_resume`——依据 M2-11 真实运行 Mode R 实测证据登记）。 */
export const RUNTIME_CAPABILITIES: readonly string[] = [
  "session.create",
  "session.send",
  "session.interrupt",
  "session.dispose",
  "tools.list",
  "permission.resolve",
  // M3-10/ADR-010：档位 0–4 → ACP `session/set_config_option`（`reasoning_effort`，
  // category=thought_level；DSH 0.2.1-rc.2 实测支持，映射表见 M3-10 证据）。
  "thinking_depth",
  // M7-03/ADR-017：受控中断 + Mode R 原生恢复（ACP `session/resume`；
  // M2-11 真实证据：`real-dsh-*` Mode R PASS）。
  "pause_resume",
  // ADR-043 v0.2：思考/工具输出/artifact/answer-complete 能力。
  "reasoning_delta:raw",
  "tool_output_delta",
  "tool_result_artifact",
  "answer_complete",
  // ADR-028 v0.9：会话级多供应商（per-session DSH_HOME/profile + 按 run 取凭据）。
  "multi_provider",
  "multimodal",
  // M10-02/ADR-032：子 Agent 派生与版本化结果交付。
  "subagent",
  "subagent_context",
];

/** DSH ACP 思考/推理配置项 id（`category=thought_level`；0.2.1-rc.2 实测）。 */
export const DSH_REASONING_CONFIG_ID = "reasoning_effort";
/** `session/set_config_option` 请求超时（适配器内部调用，非 D6 方法表）。 */
export const REASONING_SET_TIMEOUT_MS = 5_000;

/** M3-10：解析思考深度参数（整数 0–4；未知形态忽略，保持适配器宽容）。 */
function parseThinkingDepth(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isInteger(value)) return undefined;
  if (value < 0 || value > 4) return undefined;
  return value;
}

/** Aether 权限模式（未知值忽略，保持 DSH profile 默认）。 */
function parsePermissionMode(value: unknown): DshPermissionMode | undefined {
  if (value === "read_only" || value === "workspace_write" || value === "danger_full_access") {
    return value;
  }
  return undefined;
}

/** ADR-048：归一化 Aether 下发的 Skill 视图根目录列表（去重、去空）。 */
function parseSkillDirs(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const roots = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (trimmed.length > 0) roots.add(trimmed);
  }
  return [...roots];
}

/**
 * 从 `session/new|resume` 响应的 `configOptions` 提取 `reasoning_effort` 可用值
 * （具体 effort id；过滤 `""` = provider 默认项）。兼容标准 select 与分组形态。
 */
export function dshReasoningValuesFrom(configOptions: unknown): string[] {
  if (!Array.isArray(configOptions)) return [];
  const option = configOptions.find(
    (item) =>
      item !== null &&
      typeof item === "object" &&
      (item as Record<string, unknown>)["id"] === DSH_REASONING_CONFIG_ID,
  ) as Record<string, unknown> | undefined;
  const rawOptions = option?.["options"];
  if (!Array.isArray(rawOptions)) return [];
  const values: string[] = [];
  const push = (value: unknown) => {
    if (typeof value === "string" && value.length > 0) values.push(value);
  };
  for (const entry of rawOptions) {
    if (entry === null || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    if (Array.isArray(record["options"])) {
      for (const nested of record["options"] as unknown[]) {
        if (nested !== null && typeof nested === "object") {
          push((nested as Record<string, unknown>)["value"]);
        }
      }
    } else {
      push(record["value"]);
    }
  }
  return values;
}

/**
 * 档位 0–4 → DSH `reasoning_effort` 值（按模型实际广告的具体 effort 列表定位映射：
 * 0 → 最低档、4 → 最高档、中间按比例取整；越界/空列表 → `undefined` 不设值）。
 */
export function dshReasoningValueForDepth(
  depth: unknown,
  values: readonly string[],
): string | undefined {
  const concrete = values.filter((value) => value.length > 0);
  if (concrete.length === 0) return undefined;
  if (typeof depth !== "number" || !Number.isInteger(depth)) return undefined;
  const clamped = Math.min(4, Math.max(0, depth));
  const index = Math.round((clamped / 4) * (concrete.length - 1));
  return concrete[index];
}

/** 默认 run 硬超时（常量级；核心 120s 断流看门狗优先）。 */
/// ADR-043：0 = 不设适配器侧 run 超时（核心 30min 空闲规则为唯一活性判据）。
export const DEFAULT_RUN_TIMEOUT_MS = 0;
/** 权限决议等待上限（D9 300s 超时 deny；适配器侧同口径兜底）。 */
export const DEFAULT_PERMISSION_TIMEOUT_MS = 300_000;
/** 中断后等待 `session/prompt` settle 的上限（D6 `session.interrupt` 5s）。 */
export const INTERRUPT_SETTLE_TIMEOUT_MS = 5_000;
/**
 * 会话创建时等待 settings provider 路由注册的兜底预算（防御纵深）。
 *
 * 官方路径已由 `llm-pi-ai` composition base 同步注册消除竞态；本预算仅覆盖
 * 极端情况（如核心未传 `providerConfig`，纯依赖 settings 异步注入）。
 */
export const SESSION_PROVIDER_WAIT_MS = 5_000;
export const SESSION_PROVIDER_WAIT_INTERVAL_MS = 250;
/** 插件 hello 契约帧等待上限（版本门闩第二条件）。 */
export const DEFAULT_PLUGIN_HELLO_TIMEOUT_MS = 5_000;

/** 适配器侧稳定错误码。 */
export const DSH_ERROR_CODES = {
  /** DSH 进程/ACP 连接异常退出。 */
  SERVER_EXITED: "dsh_server_exited",
  /** `session/prompt` 返回错误。 */
  PROMPT_ERROR: "dsh_prompt_error",
  /** 适配器侧 run 超时（兜底；核心 120s 断流看门狗优先）。 */
  RUN_TIMEOUT: "run_timeout",
  /** 工具调用被中断（与 Mock ③/Claude 口径一致：message 含 abort）。 */
  TOOL_TIMEOUT: "timeout",
  /** ACP `tool_call_update.status=failed`。 */
  TOOL_EXECUTION_FAILED: "tool_execution_failed",
  /** 通道异常但 run 正常完成（仅诊断，不改变终态）。 */
  DELTA_FALLBACK: "delta_channel_fallback",
} as const;

/** DSH 工具目录（`tools.list` 静态部分；ACP 的 `tool_call.kind` 口径）。 */
export const DSH_TOOL_CATALOG: ReadonlyArray<{ name: string; description: string }> = [
  { name: "read", description: "读取文件" },
  { name: "edit", description: "编辑/写入文件" },
  { name: "execute", description: "执行命令" },
  { name: "search", description: "检索文件/内容" },
  { name: "think", description: "推理（内部）" },
];

export interface ToolDefinition {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

/**
 * ACP `tool_call`（kind/title）→ 权限回环 `resource`/`action`（M2-10 冻结形状：
 * `{request_id, session_id?, run_id?, resource, action, target?}`）。
 */
export function permissionResourceFor(
  kind: string | undefined,
  title: string | undefined,
): { resource: string; action: string } {
  const key = `${kind ?? ""} ${title ?? ""}`.toLowerCase();
  if (/read|view|glob|grep|search|list/.test(key)) {
    return { resource: "fs.read", action: "read" };
  }
  if (/edit|write|create|delete|move|rename|patch/.test(key)) {
    return { resource: "fs.write", action: "write" };
  }
  if (/execute|command|shell|bash|terminal|run/.test(key)) {
    return { resource: "exec", action: "execute" };
  }
  if (/net|fetch|http|web|download/.test(key)) {
    return { resource: "net", action: "fetch" };
  }
  return { resource: "tool", action: (kind ?? "call").toLowerCase() };
}

/** 依据观察到的工具名构造定义（未观察 → 全量目录）。 */
export function toolDefinitions(observed?: ReadonlySet<string>): ToolDefinition[] {
  const catalog = new Map(DSH_TOOL_CATALOG.map((tool) => [tool.name, tool]));
  const names =
    observed && observed.size > 0 ? [...observed] : DSH_TOOL_CATALOG.map((tool) => tool.name);
  const definitions = names.map((name) => ({
    name,
    description: catalog.get(name)?.description ?? "DSH 工具",
    input_schema: { type: "object" },
  }));
  definitions.push({
    name: SUBAGENT_SPAWN_TOOL.name,
    description: SUBAGENT_SPAWN_TOOL.description,
    input_schema: { type: "object" },
  });
  return definitions;
}

/** 删除侧信道提示词文件（M7-09/ADR-027；尽力而为，不存在时忽略）。 */
function removePromptFile(file: string | undefined): void {
  if (!file) return;
  try {
    rmSync(file, { force: true });
  } catch {
    /* 临时文件清理失败不影响功能（OS 临时目录由系统回收）。 */
  }
}

export interface DshCliConfig {
  /** `@deepseek-ai/dsh/lib/bin.js`（生产由核心物化路径）。 */
  bin: string;
  /** Node 可执行文件（默认当前进程）。 */
  nodeBin?: string;
  /** 隔离 `DSH_HOME`。 */
  home: string;
  /** profile（默认 `acp`）。 */
  profile: string;
  /** overlay 覆写 provider（可选）。 */
  provider?: string;
  /** overlay 覆写 model（可选）。 */
  model?: string;
  /** 追加参数（测试注入等）。 */
  extraArgs: string[];
  /** 工作目录（ACP `session/new` 的 cwd）。 */
  workspace: string;
  /** 版本门闩 pin（默认 `0.2.1-rc.2`）。 */
  versionPin: string;
  /** 显式 DSH 版本（测试/无包路径场景；缺省从 `bin` 向上解析 package.json）。 */
  dshVersion?: string;
  /**
   * `llm-pi-ai` composition base（`{providers:{...}}`；由核心从同一份 provider 物化
   * 结果传入，见 `dsh-plugin.ts` 的 `PatchOptions.providerConfig`）。
   * 声明后 provider 路由在插件 apply 时同步注册，消除 settings 异步注入竞态。
   */
  providerConfig?: Record<string, unknown>;
  /** overlay 文件路径（缺省生成到 DSH_HOME 下）。 */
  patchPath?: string;
  /** 带外通道目录（默认 `<DSH_HOME>/aether-bridge`）。 */
  deltaDir?: string;
  /** 插件 hello 等待上限。 */
  helloTimeoutMs?: number;
}

export interface DshAdapterOptions {
  lines: AsyncIterable<string>;
  writeLine: (line: string) => Promise<void>;
  stderr?: (line: string) => void;
  exit?: (code: number) => void;
  cli: DshCliConfig;
  runTimeoutMs?: number;
  permissionTimeoutMs?: number;
  runtimeVersion?: string;
  /** ADR-028 v0.9：凭据客户端（缺省 = 从 `AETHER_CREDENTIAL_BROKER` 构造）。 */
  credentialClient?: Pick<CredentialClient, "get"> | null;
  /** ADR-028 v0.9：per-session DSH_HOME 根目录（缺省 = legacy home 的同级目录）。 */
  sessionHomesDir?: string;
  /** ADR-028 v0.9：`provider.catalog.get` 客户端工厂（生产 main 注入）。 */
  catalogClientFactory?: (peer: JsonRpcPeer) => ProviderCatalogClient;
}

interface DshRunState {
  runId: string;
  sessionId: string;
  messageId: string;
  reconciler: DeltaReconciler;
  attemptIds: Set<string>;
  emitChain: Promise<void>;
  interrupted: boolean;
  finished: boolean;
  stopReason: string | null;
  promptError: string | null;
  usage: Record<string, number> | null;
  openTools: Map<string, { name: string; args: unknown; startedAt: number; settled: boolean }>;
  /** ADR-043：DSH `agent_thought_chunk` 整段思考（raw）。 */
  reasoningParts: string[];
  /** 工具输出文本（tool_call_update.content；完成时 staging + preview）。 */
  toolOutputs: Map<string, string>;
  settleWaiters: Array<() => void>;
}

interface DshSession {
  id: string;
  nativeId: string;
  resumed: boolean;
  model?: string;
  /**
   * M7-09/ADR-027：`session.create.system_prompt`（预设块 + 工作区约定块合成结果）。
   * 经侧信道文件 `<promptDir>/<encodeURIComponent(sessionId)>.md` 注入 DSH 插件
   * （`aether-dsh-prompt`）。
   */
  systemPrompt?: string;
  /** 侧信道提示词文件路径（`undefined` = 未携带系统提示词）。 */
  systemPromptFile?: string;
  /** M3-10/ADR-010：会话级思考深度（0–4；override 优先，仅本次 run）。 */
  thinkingDepth?: number;
  /** `session/new|resume` 广告的 `reasoning_effort` 具体值（模型级；空 = 不支持）。 */
  reasoningValues?: string[];
  /** ACP 侧当前已生效的 `reasoning_effort`（同值跳过；未设置过为 undefined）。 */
  appliedReasoningValue?: string;
  /** ADR-048：会话权限档位（全权时意外 ACP 审批自动允许，不打断 run）。 */
  permissionMode?: DshPermissionMode;
  /** M7-06/ADR-024 DoD4：`session/new|resume` 广告的模型选项（provider×model）。 */
  modelOptionEntries?: DshModelOptionEntry[];
  /** ACP 侧当前已生效的模型选项 value（同值跳过；未设置过为 undefined）。 */
  appliedModelValue?: string;
  /** ADR-028 v0.9：会话级供应商 id 与 per-session profile（隔离 DSH_HOME）。 */
  providerId?: string;
  providerHome?: string;
  providerPromptDir?: string;
  /**
   * 会话工作区根（核心 `session.create.workspace`）：作为 ACP `session/new|resume`
   * 的 `cwd`，决定 DSH agent 的工作区边界。`undefined` = 适配器 CLI `--workspace`。
   */
  workspace?: string;
  /** ADR-047 T2-3：记忆工具 MCP 桥（会话级；dispose 关闭）。 */
  memoryBridge?: MemoryToolBridge;
  clientMsgIds: Map<string, string>;
  runs: Map<string, DshRunState>;
  observedTools: Set<string>;
  disposed: boolean;
}

interface PendingPermission {
  resolve: (decision: { decision: string; optionId?: string }) => void;
}

interface PluginHello {
  contract: string;
  dshVersion: string | null;
}

/** ADR-028 v0.9：每 provider 会话独立的 DSH ACP 进程/profile（禁止并发共享）。 */
interface ProviderServer {
  home: string;
  profile: string;
  promptDir: string;
  deltaFile: string;
  server: DshAcpClient;
  channel: DeltaChannel;
}

export class DshAdapter {
  readonly adapter: Adapter;
  readonly runtime: Required<AdapterRuntimeInfo>;
  readonly runTimeoutMs: number;
  readonly permissionTimeoutMs: number;

  private readonly options: DshAdapterOptions;
  private readonly sessions = new Map<string, DshSession>();
  private readonly attempts = new Map<string, string>();
  private readonly pendingPermissions = new Map<string, PendingPermission>();
  private readonly startedAt = Date.now();

  private server: DshAcpClient | null = null;
  private channel: DeltaChannel | null = null;
  private pluginHello: PluginHello | null = null;
  /** ADR-028 v0.9：provider 会话 → 独立 ACP 进程/profile（按会话隔离）。 */
  private readonly providerServers = new Map<string, ProviderServer>();
  /** home key → provider server（Mode R：native id 经索引解析到原 home key）。 */
  private readonly providerByHome = new Map<string, ProviderServer>();
  private readonly credentialClient: Pick<CredentialClient, "get"> | null;
  private readonly catalogClient: ProviderCatalogClient | null;
  /**
   * M7-09/ADR-027：系统提示词侧信道目录（`<deltaDir>/prompts`；初始化时确定，
   * 经 `AETHER_DSH_PROMPT_DIR` 传给注入插件）。
   */
  private promptDir: string | null = null;
  private initializeInfo: Record<string, unknown> | null = null;
  private initializePromise: Promise<Record<string, unknown>> | null = null;
  private defaultSkillDirsKey: string | null = null;
  private shuttingDown = false;

  constructor(options: DshAdapterOptions) {
    this.options = options;
    this.runTimeoutMs = options.runTimeoutMs ?? DEFAULT_RUN_TIMEOUT_MS;
    this.permissionTimeoutMs = options.permissionTimeoutMs ?? DEFAULT_PERMISSION_TIMEOUT_MS;
    this.credentialClient =
      options.credentialClient === undefined
        ? CredentialClient.fromEnv()
        : options.credentialClient;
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
    this.catalogClient = options.catalogClientFactory?.(this.adapter.peer) ?? null;
    this.registerHandlers();
  }

  run(): Promise<void> {
    return this.adapter.run();
  }

  /** 残留通道数（DoD6 探针：`session.dispose` 后必须为 0）。 */
  residualChannels(): number {
    return this.attempts.size;
  }

  get sessionCount(): number {
    return this.sessions.size;
  }

  get pluginContract(): string | null {
    return (
      this.pluginHello?.contract ??
      (this.credentialClient !== null ? PLUGIN_CONTRACT : null)
    );
  }

  private registerHandlers(): void {
    this.adapter
      .handle("initialize", () => this.onInitialize())
      .handle("session.create", (params) => this.onCreateSession(params))
      .handle("session.send", (params) => this.onSend(params))
      .handle("session.interrupt", (params) => this.onInterrupt(params))
      .handle("session.pause", (params) => this.onPause(params))
      .handle("session.dispose", (params) => this.onDispose(params))
      .handle("tools.list", (params) => {
        const input = params as { session_id?: string } | null;
        const session = input?.session_id ? this.sessions.get(input.session_id) : undefined;
        if (input?.session_id && !session) {
          throw new RpcError(ERROR_CODES.SESSION_NOT_FOUND, `会话不存在: ${input.session_id}`);
        }
        return { tools: toolDefinitions(session?.observedTools) };
      })
      .handle("permission.resolve", (params) => {
        const input = (params ?? {}) as {
          request_id?: unknown;
          decision?: unknown;
          option_id?: unknown;
        };
        const requestId = typeof input.request_id === "string" ? input.request_id : "";
        const pending = this.pendingPermissions.get(requestId);
        if (!pending) return { resolved: false, reason: "未知/已超时的 request_id" };
        const decision = input.decision === "allow" ? "allow" : "deny";
        const optionId = typeof input.option_id === "string" ? input.option_id : undefined;
        this.pendingPermissions.delete(requestId);
        pending.resolve(optionId !== undefined ? { decision, optionId } : { decision });
        return { resolved: true, decision };
      })
      .handle("tool.resolve", (params) => this.resolveMemoryTool(params))
      .handle("health.ping", () => ({
        status: this.server && !this.server.isClosed ? "ok" : "degraded",
        uptime_ms: Date.now() - this.startedAt,
        pid: process.pid,
        dsh_pid: this.server?.pid ?? null,
        plugin_contract: this.pluginContract,
        channels: this.attempts.size,
        sessions: this.sessions.size,
      }))
      .handle("shutdown", () => {
        void this.onShutdown();
        return { ok: true };
      });
  }

  // ===== 初始化 / 版本门闩 / 插件注入 =====

  private onInitialize(): Promise<Record<string, unknown>> | Record<string, unknown> {
    if (this.initializeInfo !== null) return this.initializeInfo;
    // 多供应商/官方路径（凭据 broker 已接线）：握手**不启动 DSH**，只返回静态版本与契约，
    // 真正的进程启动推迟到 `session.create`。避免 DSH 冷启动超过 D6 `initialize` 10s 预算
    // （与 hermes-studio「启动路径不碰 DSH」同口径）。
    if (this.credentialClient !== null) {
      const cli = this.options.cli;
      const version = cli.dshVersion ?? resolveDshVersion(cli.bin);
      const latch = checkVersionLatch(version, cli.versionPin);
      if (!latch.ok) {
        throw new RpcError(ERROR_CODES.VERSION_MISMATCH, latch.detail);
      }
      this.initializeInfo = {
        capabilities: this.runtime.capabilities,
        protocol: "1.0",
        acknowledged: true,
        dsh_version: version,
        plugin_contract: PLUGIN_CONTRACT,
        acp: {},
      };
      return this.initializeInfo;
    }
    // 旧路径（无 broker，单供应商 env）：保留原有的默认 profile 探测行为。
    if (this.initializePromise === null) {
      this.initializePromise = this.performInitialize();
    }
    return this.initializePromise;
  }

  /** 旧路径（无 provider_id）按需启动默认 profile；按需注入 Skill 视图根目录。 */
  private async ensureDefaultServer(skillDirs?: readonly string[]): Promise<DshAcpClient> {
    const desired = skillDirs !== undefined ? [...skillDirs] : [];
    const desiredKey = JSON.stringify(desired);
    if (this.server !== null && !this.server.isClosed) {
      if (desiredKey === this.defaultSkillDirsKey || this.sessions.size > 0) {
        return this.server;
      }
      // 尚未创建任何会话时（如 initialize 预启动后首次 session.create），按新配置重启默认 profile。
      await this.cleanupServer();
    }
    await this.performInitialize(desired);
    if (this.server === null) {
      throw new RpcError(ERROR_CODES.INTERNAL_ERROR, "DSH ACP 未连接");
    }
    return this.server;
  }

  private async performInitialize(skillDirs: readonly string[] = []): Promise<Record<string, unknown>> {
    const cli = this.options.cli;
    const profileDir = join(cli.home, "profiles", cli.profile);
    const deltaDir = cli.deltaDir ?? join(cli.home, "aether-bridge");
    mkdirSync(deltaDir, { recursive: true });
    const deltaFile = join(deltaDir, `delta-${process.pid}-${Date.now()}.jsonl`);

    // M7-06/ADR-024 §2.1-1：供应商消费映射——核心注入 `AETHER_PROVIDER_BASE_URL` 等
    // env 时，物化为 profile 分层配置（llm-pi-ai composition base + acp 行 provider）；
    // 注入优先于 CLI 标志（`--dsh-provider*` 仅用于测试/调试）。密钥值不落盘
    // （provider 条目只写 `apiKeyEnv` 名，DSH 从进程环境读取）。
    const envProvider = providerFromEnv(process.env as Record<string, string | undefined>);
    if (envProvider !== null) {
      this.options.stderr?.(
        `[dsh] 供应商消费映射（env）：provider=${envProvider.provider}（apiKeyEnv 由环境提供，不含密钥值）`,
      );
    }
    const effectiveProvider = envProvider?.provider ?? cli.provider;
    const effectiveProviderConfig = envProvider?.providerConfig ?? cli.providerConfig;
    // 实测（M7-06 证据）：acp 行缺省模型缺失时 DSH 不注册该 provider 的模型选项；
    // 消费映射下以 `AETHER_PROVIDER_MODEL`（enabled 模型首个）作为缺省。
    const effectiveModel = envProvider?.defaultModel ?? cli.model;

    // DoD2：插件落盘（独立包名 + 无 BOM 字节断言）与 overlay 生成。
    // M7-09/ADR-027：同时落盘系统提示词注入插件（agent 作用域 section）与侧信道目录。
    const promptDir = join(deltaDir, "prompts");
    mkdirSync(promptDir, { recursive: true });
    // 启动清理上次进程残留的提示词副本（会话恢复时由核心重新下发写入）。
    const stalePrompts = clearPromptDir(promptDir);
    if (stalePrompts > 0) {
      this.options.stderr?.(`[dsh] 清理残留系统提示词侧信道文件 ${stalePrompts} 个`);
    }
    this.promptDir = promptDir;
    try {
      materializePlugin(profileDir);
      materializePromptPlugin(profileDir);
    } catch (error) {
      throw new RpcError(
        ERROR_CODES.INTERNAL_ERROR,
        `插件注入失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const patchPath =
      cli.patchPath ??
      writePatchFile(cli.home, cli.profile, {
        ...(effectiveProvider !== undefined ? { provider: effectiveProvider } : {}),
        ...(effectiveModel !== undefined ? { model: effectiveModel } : {}),
        ...(effectiveProviderConfig !== undefined
          ? { providerConfig: effectiveProviderConfig }
          : {}),
        ...(skillDirs.length > 0 ? { skillDirs } : {}),
      });

    // DoD1：版本门闩（pin 精确匹配 + 插件契约帧）。
    const version = cli.dshVersion ?? resolveDshVersion(cli.bin);
    const latch = checkVersionLatch(version, cli.versionPin);
    if (!latch.ok) {
      throw new RpcError(ERROR_CODES.VERSION_MISMATCH, latch.detail);
    }

    this.pluginHello = null;
    this.channel = new DeltaChannel(deltaFile, {
      onFrame: (frame) => this.onDeltaFrame(frame),
      onMalformedLine: (line) =>
        this.options.stderr?.(`[dsh-delta] 无法解析的帧：${line.slice(0, 200)}`),
    });
    this.channel.start();

    this.server = new DshAcpClient({
      bin: cli.bin,
      ...(cli.nodeBin !== undefined ? { nodeBin: cli.nodeBin } : {}),
      profile: cli.profile,
      patchPath,
      home: cli.home,
      workspace: cli.workspace,
      deltaFile,
      extraArgs: cli.extraArgs,
      env: { [PROMPT_DIR_ENV]: promptDir },
      onUpdate: (params) => this.onAcpUpdate(params),
      onPermissionRequest: (params, requestId) => this.onPermissionRequest(params, requestId),
      onStderr: (line) => this.options.stderr?.(line),
      onClose: (detail) => this.onServerClosed(detail),
    });

    try {
      const initResult = await this.server.request(
        "initialize",
        {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: "aether-adapter-dsh", version: ADAPTER_VERSION },
        },
        dshInitializeTimeoutMs(),
      );
      const hello = await this.waitPluginHello(
        cli.helloTimeoutMs ?? DEFAULT_PLUGIN_HELLO_TIMEOUT_MS,
      );
      this.pluginHello = hello;
      this.defaultSkillDirsKey = JSON.stringify(skillDirs);
      this.initializeInfo = {
        capabilities: this.runtime.capabilities,
        protocol: "1.0",
        acknowledged: true,
        dsh_version: version,
        plugin_contract: hello.contract,
        acp: initResult ?? {},
      };
      return this.initializeInfo;
    } catch (error) {
      const stderrTail = (this.server?.stderr ?? "").trim();
      await this.cleanupServer();
      if (error instanceof RpcError) throw error;
      const detail = error instanceof Error ? error.message : String(error);
      throw new RpcError(
        ERROR_CODES.INTERNAL_ERROR,
        `${error instanceof AcpError ? "DSH ACP initialize 失败" : "DSH 启动失败"}：${detail}${
          stderrTail.length > 0 ? `；stderr 尾部：${stderrTail.slice(-600)}` : ""
        }`,
      );
    }
  }

  private waitPluginHello(timeoutMs: number): Promise<PluginHello> {
    if (this.pluginHello !== null) return Promise.resolve(this.pluginHello);
    return new Promise<PluginHello>((resolve, reject) => {
      const started = Date.now();
      const timer = setInterval(() => {
        if (this.pluginHello !== null) {
          clearInterval(timer);
          resolve(this.pluginHello);
          return;
        }
        if (Date.now() - started >= timeoutMs) {
          clearInterval(timer);
          reject(
            new RpcError(
              ERROR_CODES.VERSION_MISMATCH,
              `插件契约帧未在 ${timeoutMs}ms 内到达（期望 ${PLUGIN_CONTRACT}）→ DSH 内部事件契约不匹配，` +
                `请确认 DSH 版本 pin 与插件注入结果（ADR-002 §3.1）`,
            ),
          );
        }
      }, 25);
      if (typeof timer.unref === "function") timer.unref();
    });
  }

  private async cleanupServer(): Promise<void> {
    this.defaultSkillDirsKey = null;
    this.channel?.stop();
    this.channel = null;
    if (this.server) {
      const server = this.server;
      this.server = null;
      await server.close(2_000);
    }
  }

  // ===== D6 会话方法 =====

  private onCreateSession(params: unknown): Promise<Record<string, unknown>> {
    return this.performCreateSession(params);
  }

  // ===== ADR-028 v0.9：provider 会话的 per-session ACP/profile =====

  private serverFor(session: DshSession): DshAcpClient | null {
    if (session.providerId !== undefined) {
      return this.providerServers.get(session.id)?.server ?? null;
    }
    return this.server;
  }

  /** ADR-028 v0.9：目录查询校验（provider 启用 + model 归属/启用）。 */
  private async ensureCatalogSelection(
    providerId: string,
    model: string | undefined,
  ): Promise<void> {
    if (this.catalogClient === null) return;
    let catalog: ProviderCatalog;
    try {
      catalog = await this.catalogClient.fetch();
    } catch (error) {
      throw new RpcError(
        ERROR_CODES.INTERNAL_ERROR,
        `供应商目录查询失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const provider = catalog.providers.find(
      (entry) => entry.id === providerId && entry.enabled,
    );
    if (provider === undefined) {
      throw new RpcError(
        ERROR_CODES.INVALID_PARAMS,
        `供应商不存在或已停用：${providerId}`,
      );
    }
    if (model !== undefined) {
      const owned = provider.models.some(
        (entry) => entry.id === model && entry.enabled,
      );
      if (!owned) {
        throw new RpcError(
          ERROR_CODES.INVALID_PARAMS,
          `模型 ${model} 不属于供应商 ${providerId} 或未启用`,
        );
      }
    }
  }

  private async requireCredential(providerId: string): Promise<BrokerCredential> {    if (this.credentialClient === null) {
      throw new RpcError(
        ERROR_CODES.INTERNAL_ERROR,
        "凭据 broker 未接线：多供应商会话不可用（不回退单供应商 env）",
      );
    }
    try {
      return await this.credentialClient.get(providerId, "dsh", "deepseek-harness");
    } catch (error) {
      throw new RpcError(
        ERROR_CODES.INTERNAL_ERROR,
        `获取供应商凭据失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private sessionHomeRoot(): string {
    return (
      this.options.sessionHomesDir ??
      join(dirname(this.options.cli.home), "aether-dsh-sessions")
    );
  }

  /** per-session home 索引：native ACP sessionId → home key（Mode R 跨进程恢复）。 */
  private providerHomeIndexPath(): string {
    return join(this.sessionHomeRoot(), "provider-homes.json");
  }

  private loadProviderHomeIndex(): Record<string, string> {
    try {
      const parsed = JSON.parse(readFileSync(this.providerHomeIndexPath(), "utf8")) as unknown;
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
      const index: Record<string, string> = {};
      for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof value === "string" && /^[A-Za-z0-9_-]+$/.test(value)) index[key] = value;
      }
      return index;
    } catch {
      return {};
    }
  }

  /** native id → 已存在的 per-session home key（未登记 → 原值）。 */
  private resolveProviderHomeKey(nativeId: string): string {
    const mapped = this.loadProviderHomeIndex()[nativeId];
    return mapped ?? nativeId;
  }

  private rememberProviderHome(nativeId: string, homeKey: string): void {
    if (nativeId === homeKey) return;
    const index = this.loadProviderHomeIndex();
    index[nativeId] = homeKey;
    try {
      mkdirSync(this.sessionHomeRoot(), { recursive: true });
      const path = this.providerHomeIndexPath();
      writeFileSync(`${path}.tmp`, JSON.stringify(index), "utf8");
      rmSync(path, { force: true });
      renameSync(`${path}.tmp`, path);
    } catch (error) {
      this.options.stderr?.(`[dsh] provider home 索引写入失败：${String(error)}`);
    }
  }

  private forgetProviderHome(nativeId: string): void {
    const index = this.loadProviderHomeIndex();
    if (!(nativeId in index)) return;
    delete index[nativeId];
    try {
      writeFileSync(this.providerHomeIndexPath(), JSON.stringify(index), "utf8");
    } catch {
      /* 清理失败不影响会话收口 */
    }
  }

  /**
   * 首次 provider 会话：创建 per-session `DSH_HOME`/profile，复制/采用 legacy profile
   * 原生状态（legacy 不动），物化插件 + overlay patch + 独立 ACP 进程。
   */
  private async ensureProviderServer(
    sessionKey: string,
    providerId: string,
    model: string | undefined,
    copyState: boolean,
    workspace?: string,
    permissionMode?: DshPermissionMode,
    toolAllowlist?: readonly string[],
    skillDirs?: readonly string[],
  ): Promise<ProviderServer> {
    const existing = this.providerByHome.get(sessionKey) ?? this.providerServers.get(sessionKey);
    if (existing !== undefined) {
      return existing;
    }
    const cli = this.options.cli;
    const home = join(this.sessionHomeRoot(), sessionKey);
    const profileDir = join(home, "profiles", cli.profile);
    const legacyProfileDir = join(cli.home, "profiles", cli.profile);
    if (!existsSync(profileDir)) {
      mkdirSync(profileDir, { recursive: true });
      if (copyState && existsSync(legacyProfileDir)) {
        try {
          cpSync(legacyProfileDir, profileDir, {
            recursive: true,
            force: false,
            errorOnExist: false,
            filter: (source) =>
              !source.endsWith("aether-dsh-acp.patch.yml") &&
              !source.includes("aether-dsh-sessions"),
          });
        } catch (error) {
          rmSync(home, { recursive: true, force: true });
          throw new RpcError(
            ERROR_CODES.INTERNAL_ERROR,
            `复制 DSH 原生会话状态失败（已清理新目录）：${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }
      // 顶层会话状态文件（DSH 的 session 索引/settings；不含 delta/插件产物）。
      if (copyState) {
        try {
          for (const entry of readdirSync(cli.home, { withFileTypes: true })) {
            if (!entry.isFile()) continue;
            if (entry.name.startsWith("aether-dsh-") || entry.name.endsWith(".jsonl")) continue;
            copyFileSync(join(cli.home, entry.name), join(home, entry.name));
          }
        } catch {
          // 顶层状态复制失败不影响 profile（会话恢复退化由核心处理）。
        }
      }
    }
    try {
      materializePlugin(profileDir);
      materializePromptPlugin(profileDir);
    } catch (error) {
      rmSync(home, { recursive: true, force: true });
      throw new RpcError(
        ERROR_CODES.INTERNAL_ERROR,
        `DSH provider profile 插件注入失败：${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    const credential = await this.requireCredential(providerId);
    if (credential.base_url === undefined) {
      throw new RpcError(
        ERROR_CODES.INTERNAL_ERROR,
        `供应商 ${providerId} 缺少 dsh 协议端点（无法物化 profile）`,
      );
    }
    // DSH 版本门闩（每个 per-session ACP 进程独立校验；不静默降级）。
    const version = cli.dshVersion ?? resolveDshVersion(cli.bin);
    const latch = checkVersionLatch(version, cli.versionPin);
    if (!latch.ok) {
      rmSync(home, { recursive: true, force: true });
      throw new RpcError(ERROR_CODES.VERSION_MISMATCH, latch.detail);
    }
    const providerKey = dshProviderKey(providerId);
    // ADR-041 D-041-9：OpenCode 网关需要稳定的会话头（提升路由/缓存命中）。
    // 头值取 Aether 会话 id（不透明串；禁止拼接工作区路径/用户名）。
    const gatewayHeaders =
      credential.provider_type === "opencode"
        ? { "x-opencode-session": sessionKey }
        : undefined;
    const providerConfig = {
      providers: {
        [providerKey]: {
          displayName: providerId,
          apiKeyEnv: credential.auth_env,
          api: "openai-completions",
          baseURL: credential.base_url,
          ...(gatewayHeaders !== undefined ? { headers: gatewayHeaders } : {}),
          // llm-pi-ai 对**非目录路由**要求显式模型列表；空列表会被拒绝
          // （`resolves no models; the installed catalog does not define this provider`）。
          models: model !== undefined ? [{ id: model, name: model }] : [],
        },
      },
    };
    const patchPath = writePatchFile(home, cli.profile, {
      provider: providerKey,
      ...(model !== undefined ? { model } : {}),
      providerConfig,
      ...(permissionMode !== undefined ? { permissionMode } : {}),
      ...(toolAllowlist !== undefined ? { toolAllowlist } : {}),
      ...(skillDirs !== undefined && skillDirs.length > 0 ? { skillDirs } : {}),
    });
    const deltaDir = join(home, "aether-bridge");
    const promptDir = join(deltaDir, "prompts");
    mkdirSync(promptDir, { recursive: true });
    const deltaFile = join(deltaDir, `delta-${process.pid}-${Date.now()}.jsonl`);
    const channel = new DeltaChannel(deltaFile, {
      onFrame: (frame) => this.onDeltaFrame(frame),
      onMalformedLine: (line) =>
        this.options.stderr?.(`[dsh-delta] 无法解析的帧：${line.slice(0, 200)}`),
    });
    channel.start();
    const server = new DshAcpClient({
      bin: cli.bin,
      ...(cli.nodeBin !== undefined ? { nodeBin: cli.nodeBin } : {}),
      profile: cli.profile,
      patchPath,
      home,
      workspace: workspace ?? cli.workspace,
      deltaFile,
      extraArgs: cli.extraArgs,
      env: {
        [PROMPT_DIR_ENV]: promptDir,
        [credential.auth_env]: credential.api_key,
      },
      onUpdate: (params) => this.onAcpUpdate(params),
      onPermissionRequest: (params, requestId) => this.onPermissionRequest(params, requestId),
      onStderr: (line) => this.options.stderr?.(line),
      onClose: (detail) => this.onServerClosed(detail),
    });
    try {
      await server.request(
        "initialize",
        {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: "aether-adapter-dsh", version: ADAPTER_VERSION },
        },
        dshInitializeTimeoutMs(),
      );
    } catch (error) {
      const stderrTail = (server.stderr ?? "").trim();
      await server.close(2_000);
      channel.stop();
      rmSync(home, { recursive: true, force: true });
      throw new RpcError(
        ERROR_CODES.INTERNAL_ERROR,
        `DSH provider ACP initialize 失败（已清理 profile）：${
          error instanceof Error ? error.message : String(error)
        }${stderrTail.length > 0 ? `；stderr 尾部：${stderrTail.slice(-600)}` : ""}`,
      );
    }
    const state: ProviderServer = {
      home,
      profile: cli.profile,
      promptDir,
      deltaFile,
      server,
      channel,
    };
    this.providerServers.set(sessionKey, state);
    this.providerByHome.set(sessionKey, state);
    return state;
  }

  private async performCreateSession(params: unknown): Promise<Record<string, unknown>> {
    await this.ensureInitialized();
    const input = (params ?? {}) as {
      title?: unknown;
      workspace?: unknown;
      model?: unknown;
      native_id?: unknown;
      thinking_depth?: unknown;
      system_prompt?: unknown;
      provider_id?: unknown;
      permission_mode?: unknown;
      mcp_servers?: unknown;
      skill_dirs?: unknown;
      tool_allowlist?: unknown;
      memory_tools?: unknown;
      aether_session_id?: unknown;
    };
    const requested = input.native_id;
    if (requested !== undefined && (typeof requested !== "string" || requested.length === 0)) {
      throw new RpcError(ERROR_CODES.INVALID_PARAMS, "native_id 必须是非空字符串（ACP sessionId）");
    }
    const model = typeof input.model === "string" && input.model.length > 0 ? input.model : undefined;
    const permissionMode = parsePermissionMode(input.permission_mode);
    const thinkingDepth = parseThinkingDepth(input.thinking_depth);
    // 核心下发会话工作区根：ACP `session/new|resume` 的 `cwd`（否则继承适配器进程
    // cwd，即 daemon/安装目录——不是用户配置的工作区）。空值/非法形态忽略。
    const workspace =
      typeof input.workspace === "string" && input.workspace.length > 0
        ? input.workspace
        : undefined;
    const providerId =
      typeof input.provider_id === "string" && input.provider_id.length > 0
        ? input.provider_id
        : undefined;
    // ADR-047 T0-1：Bot 原生白名单 → 会话级 profile patch（关闭工具插件）。
    const toolAllowlist = Array.isArray(input.tool_allowlist)
      ? (input.tool_allowlist as unknown[]).filter(
          (item): item is string => typeof item === "string",
        )
      : undefined;
    const memoryTools = Array.isArray(input.memory_tools)
      ? (input.memory_tools as unknown[]).filter(
          (item): item is string => typeof item === "string",
        )
      : [];
    const skillDirs = parseSkillDirs(input.skill_dirs);
    const aetherSessionId =
      typeof input.aether_session_id === "string" && input.aether_session_id.length > 0
        ? input.aether_session_id
        : undefined;
    if (toolAllowlist !== undefined && providerId === undefined) {
      throw new RpcError(
        ERROR_CODES.CAPABILITY_MISSING,
        "DSH Bot 会话缺少 provider_id：无法物化会话级工具白名单（fail-closed）",
        {
          aether_code: "core_not_ready",
          business_code: "bot_tool_policy_unavailable",
        },
      );
    }
    if (providerId !== undefined) {
      await this.ensureCatalogSelection(providerId, model);
    }
    const existingSession =
      typeof requested === "string" ? this.sessions.get(requested) : undefined;
    if (
      providerId !== undefined &&
      existingSession !== undefined &&
      [...existingSession.runs.values()].some((run) => !run.finished)
    ) {
      throw new RpcError(
        ERROR_CODES.SESSION_NOT_FOUND,
        "会话有在途 run：禁止切换供应商/复制状态（session_busy）",
      );
    }
    // Mode R：native_id 经索引解析到创建时的 per-session home key（否则会新建空 home
    // 并导致 `session is not resumable`）。
    const providerKey =
      typeof requested === "string" && providerId !== undefined
        ? this.resolveProviderHomeKey(requested)
        : (requested ?? ulid());
    const providerServer =
      providerId !== undefined
        ? await this.ensureProviderServer(
            providerKey,
            providerId,
            model,
            typeof requested === "string",
            workspace,
            permissionMode,
            toolAllowlist,
            skillDirs,
          )
        : null;
    // 旧路径（无 provider_id）：按需启动默认 profile，不在 initialize 阶段提前启动。
    const server = providerServer?.server ?? (await this.ensureDefaultServer(skillDirs));
    const promptDir = providerServer?.promptDir ?? this.promptDir;
    // ADR-047 T2-3：记忆工具经运行时原生 MCP 暴露（Session 级 HTTP 桥）。
    let memoryBridge: MemoryToolBridge | undefined;
    if (memoryTools.length > 0) {
      try {
        memoryBridge = await createMemoryToolBridge({
          tools: memoryTools,
          sessionId: aetherSessionId ?? providerKey,
          emitToolRequest: (params) => this.adapter.emitToolRequest(params),
        });
      } catch (error) {
        throw new RpcError(
          ERROR_CODES.INTERNAL_ERROR,
          `记忆工具 MCP 桥启动失败：${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    const createParams = {
      cwd: workspace ?? this.options.cli.workspace,
      mcpServers: [
        ...(memoryBridge
          ? [
              {
                type: "http",
                name: MEMORY_MCP_SERVER_NAME,
                url: memoryBridge.url,
                headers: [],
              },
            ]
          : []),
        ...mapAcpMcpServers(input.mcp_servers),
      ],
      ...(providerId !== undefined
        ? { provider: dshProviderKey(providerId), ...(model !== undefined ? { model } : {}) }
        : {}),
    };
    let sessionId: string;
    let resumed = false;
    let configOptions: unknown;
    try {
      if (typeof requested === "string") {
        const result = (await this.requestWithProviderWait(
          server,
          "session/resume",
          { sessionId: requested, ...createParams },
          15_000,
        )) as { sessionId?: string; configOptions?: unknown } | null;
        sessionId = result?.sessionId ?? requested;
        configOptions = result?.configOptions;
        resumed = true;
      } else {
        const result = (await this.requestWithProviderWait(
          server,
          "session/new",
          createParams,
          30_000,
        )) as { sessionId?: string; configOptions?: unknown } | null;
        if (!result?.sessionId) {
          throw new RpcError(ERROR_CODES.INTERNAL_ERROR, "session/new 未返回 sessionId");
        }
        sessionId = result.sessionId;
        configOptions = result.configOptions;
      }
    } catch (error) {
      await memoryBridge?.close();
      if (error instanceof AcpError) {
        const details = error.data === undefined ? "" : `（${JSON.stringify(error.data)}）`;
        throw new RpcError(
          ERROR_CODES.SESSION_NOT_FOUND,
          `DSH 会话不可用：${error.message}${details}`,
        );
      }
      throw error;
    }
    // per-session ACP 进程按 sessionId 复用（provider 会话 id = 会话键）。
    if (providerServer !== null) {
      this.providerServers.set(sessionId, providerServer);
      this.providerByHome.set(providerKey, providerServer);
      // 首次创建：记录 native id → home key，供适配器/应用重启后 Mode R 恢复。
      this.rememberProviderHome(sessionId, providerKey);
    }
    const reasoningValues = dshReasoningValuesFrom(configOptions);
    // M7-06/ADR-024 DoD4：`session/new|resume` 广告的模型选项（provider×model）。
    const modelOptionEntries = modelOptionEntriesFrom(configOptions);
    // M7-09/ADR-027：合成系统提示词写入侧信道文件（插件按 `agent.id` 读取；
    // 写入发生在 `session/new|resume` 返回后、首个提示词组装前）。
    const systemPrompt =
      typeof input.system_prompt === "string" && input.system_prompt.length > 0
        ? input.system_prompt
        : undefined;
    let systemPromptFile: string | undefined;
    // ADR-027 v1.1：`has_system_prompt` = 核心已下发；`system_prompt_effective`
    // = 注入是否生效（null=未下发 / true=侧信道写入成功 / false=写入失败或目录缺失）。
    let systemPromptEffective: boolean | null = null;
    if (systemPrompt !== undefined) {
      if (promptDir !== null) {
        const file = promptFilePath(promptDir, sessionId);
        try {
          writeFileSync(file, systemPrompt, "utf8");
          systemPromptFile = file;
          systemPromptEffective = true;
        } catch (error) {
          systemPromptEffective = false;
          this.options.stderr?.(
            `[dsh] 系统提示词侧信道写入失败（继续会话；注入不生效）：${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      } else {
        systemPromptEffective = false;
        this.options.stderr?.("[dsh] 侧信道目录未初始化：系统提示词注入跳过（继续会话）");
      }
    } else if (promptDir !== null) {
      // 恢复会话但核心未下发提示词：清理上次进程可能残留的同 id 侧信道文件，
      // 避免旧提示词在下一次组装时被意外注入。
      removePromptFile(promptFilePath(promptDir, sessionId));
    }
    const session: DshSession = {
      id: sessionId,
      nativeId: sessionId,
      resumed,
      ...(model !== undefined ? { model } : {}),
      ...(thinkingDepth !== undefined ? { thinkingDepth } : {}),
      ...(permissionMode !== undefined ? { permissionMode } : {}),
      ...(reasoningValues.length > 0 ? { reasoningValues } : {}),
      ...(modelOptionEntries.length > 0 ? { modelOptionEntries } : {}),
      ...(systemPrompt !== undefined ? { systemPrompt } : {}),
      ...(systemPromptFile !== undefined ? { systemPromptFile } : {}),
      ...(providerId !== undefined ? { providerId } : {}),
      ...(workspace !== undefined ? { workspace } : {}),
      ...(providerServer !== null
        ? { providerHome: providerServer.home, providerPromptDir: providerServer.promptDir }
        : {}),
      ...(memoryBridge !== undefined ? { memoryBridge } : {}),
      clientMsgIds: new Map(),
      runs: new Map(),
      observedTools: new Set(),
      disposed: false,
    };
    this.sessions.set(sessionId, session);
    // M3-10/ADR-010：`session/new|resume` 的 configOptions 广告 `reasoning_effort`
    // （category=thought_level）。声明能力后按会话级档位设置；失败仅诊断不阻断
    // （模型级不支持时保持 provider 默认）。
    await this.applyReasoning(session, thinkingDepth, "session.create");    // M7-06/ADR-024 DoD4：按会话选模型（`session.create.model` → ACP `model` 配置项；
    // 实测 value = `["provider","model"]` JSON 字符串）。失败仅诊断不阻断。
    if (model !== undefined) {
      await this.applySessionModel(session, model, "session.create");
    }
    return {
      session_id: session.id,
      native_id: session.nativeId,
      resumed: session.resumed,
      model: model ?? this.options.cli.model ?? null,
      // M7-09/ADR-027：`has_system_prompt` = 是否下发（不含正文）；
      // `system_prompt_effective` = 是否注入生效（v1.1 三态，不含正文）。
      has_system_prompt: systemPrompt !== undefined,
      system_prompt_effective: systemPromptEffective,
      created_at: Date.now(),
    };
  }

  /**
   * 应用会话模型（M7-06/ADR-024 DoD4）。
   *
   * 选择规则：优先消费映射注入的 provider（`AETHER_PROVIDER_ID` → `aether-<id>` 键）
   * 命中项，否则按 configOptions 出现顺序取首个 `model` 匹配项；无匹配 → 保持 provider
   * 默认并写诊断（不阻断）。同值跳过（会话级有状态设置）。
   */
  private async applySessionModel(
    session: DshSession,
    model: string,
    source: string,
  ): Promise<void> {
    const providerId = session.providerId ?? process.env.AETHER_PROVIDER_ID;
    const preferredProvider =
      providerId !== undefined && providerId.length > 0
        ? dshProviderKey(providerId)
        : undefined;
    const entry = resolveModelOption(session.modelOptionEntries ?? [], model, preferredProvider);
    if (entry === undefined) {
      this.options.stderr?.(
        `[dsh] ${source}: 模型 ${model} 不在可用模型选项内（保持 provider 默认；ADR-024 DoD4）`,
      );
      return;
    }
    if (entry.value === session.appliedModelValue) return;
    if (await this.setModelOption(session, entry.value, source)) {
      session.appliedModelValue = entry.value;
    }
  }

  /** `session/set_config_option`（M7-06：`model`；失败仅诊断，不阻断 run）。 */
  private async setModelOption(
    session: DshSession,
    value: string,
    source: string,
  ): Promise<boolean> {
    const server = this.serverFor(session);
    if (!server || server.isClosed) return false;
    try {
      await server.request(
        "session/set_config_option",
        { sessionId: session.id, configId: DSH_MODEL_CONFIG_ID, value },
        MODEL_SET_TIMEOUT_MS,
      );
      return true;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.options.stderr?.(
        `[dsh-acp] ${source}: model=${value} 设置失败（继续，保持 provider 默认）：${detail}`,
      );
      return false;
    }
  }

  /**
   * 应用思考深度档位（M3-10/ADR-010；run 启动前判定）。
   *
   * ACP `session/set_config_option` 是**会话级有状态**设置（与 Claude Code 的 spawn env、
   * Codex 的 `-c` 参数不同）：`session.send` 的覆盖若不回位，会泄漏到后续 run。故每次
   * run 都按「覆盖 ?? 会话级」计算生效值并应用——同值跳过，覆盖 run 之后的下一次 run
   * 自动回到会话级（自愈；不依赖运行结束时的回写）。
   */
  private async applyReasoning(
    session: DshSession,
    depth: number | undefined,
    source: string,
  ): Promise<void> {
    if (depth === undefined) return;
    const value = dshReasoningValueForDepth(depth, session.reasoningValues ?? []);
    if (value === undefined || value === session.appliedReasoningValue) return;
    if (await this.setReasoningEffort(session, value, source)) {
      session.appliedReasoningValue = value;
    }
  }

  /**
   * `session/set_config_option`（M3-10/ADR-010：`reasoning_effort`）。
   * 失败仅写 stderr 诊断，不阻断 run（能力门非阻断语义）。
   */
  private async setReasoningEffort(
    session: DshSession,
    value: string,
    source: string,
  ): Promise<boolean> {
    const server = this.serverFor(session);
    if (!server || server.isClosed) return false;
    try {
      await server.request(
        "session/set_config_option",
        { sessionId: session.id, configId: DSH_REASONING_CONFIG_ID, value },
        REASONING_SET_TIMEOUT_MS,
      );
      return true;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.options.stderr?.(
        `[dsh-acp] ${source}: reasoning_effort=${value} 设置失败（继续，保持 provider 默认）：${detail}`,
      );
      return false;
    }
  }

  /**
   * `session/new|resume` 路由就绪等待：仅对 `no adapter registered for provider`
   * 做有界重试（≤ [`SESSION_PROVIDER_WAIT_MS`]），其余错误立即上抛。
   */
  private async requestWithProviderWait(
    server: DshAcpClient,
    method: string,
    params: unknown,
    timeoutMs: number,
  ): Promise<unknown> {
    const deadline = Date.now() + SESSION_PROVIDER_WAIT_MS;
    for (;;) {
      try {
        return await server.request(method, params, timeoutMs);
      } catch (error) {
        const detail =
          error instanceof AcpError
            ? `${error.message} ${JSON.stringify(error.data ?? {})}`
            : error instanceof Error
              ? error.message
              : String(error);
        const retryable =
          error instanceof AcpError && /no adapter registered for provider/i.test(detail);
        if (!retryable || Date.now() >= deadline) throw error;
        this.options.stderr?.(
          `[dsh-acp] ${method}: provider 路由尚未注册，等待重试（${detail.trim()}）`,
        );
        await new Promise((resolve) =>
          setTimeout(resolve, SESSION_PROVIDER_WAIT_INTERVAL_MS),
        );
      }
    }
  }

  private async onSend(params: unknown): Promise<Record<string, unknown>> {
    const input = (params ?? {}) as {
      session_id?: unknown;
      client_msg_id?: unknown;
      text?: unknown;
      run_id?: unknown;
      thinking_depth?: unknown;
      references?: unknown;
      subagent_context?: unknown;
    };
    const sessionId = typeof input.session_id === "string" ? input.session_id : "";
    const session = this.sessions.get(sessionId);
    if (!session || session.disposed) {
      throw new RpcError(ERROR_CODES.SESSION_NOT_FOUND, `会话不存在: ${sessionId || "<missing>"}`);
    }
    if (typeof input.text !== "string") {
      throw new RpcError(ERROR_CODES.INVALID_PARAMS, "session.send 缺少 text");
    }
    if (session.providerId !== undefined) {
      await this.ensureCatalogSelection(session.providerId, session.model);
    }
    if (!this.serverFor(session) || this.serverFor(session)?.isClosed === true) {
      throw new RpcError(ERROR_CODES.INTERNAL_ERROR, "DSH ACP 未连接");
    }
    const clientMsgId =
      typeof input.client_msg_id === "string" && input.client_msg_id.length > 0
        ? input.client_msg_id
        : ulid();
    const existing = session.clientMsgIds.get(clientMsgId);
    if (existing !== undefined) {
      return { accepted: true, run_id: existing, duplicate: true };
    }
    let subagentContext;
    try {
      subagentContext = parseSubagentContext(input.subagent_context);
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
        `DSH 适配器当前仅支持 message_append（请求 ${subagentContext.mode}）`,
        { aether_code: "invalid_value", business_code: "subagent_context_rejected" },
      );
    }
    const runId = typeof input.run_id === "string" && input.run_id.length > 0 ? input.run_id : ulid();
    const messageId = ulid();
    const run: DshRunState = {
      runId,
      sessionId: session.id,
      messageId,
      reconciler: new DeltaReconciler(),
      attemptIds: new Set(),
      emitChain: Promise.resolve(),
      interrupted: false,
      finished: false,
      stopReason: null,
      promptError: null,
      usage: null,
      openTools: new Map(),
      reasoningParts: [],
      toolOutputs: new Map(),
      settleWaiters: [],
    };
    session.clientMsgIds.set(clientMsgId, runId);
    session.runs.set(runId, run);

    void this.enqueue(run, async () => {
      await this.emit(run, "run.started", { run_id: runId });
    });
    // M7-06/ADR-024 A-3：统一映射 = 消息前缀引用块（核心不读内容；引用 ≠ 预授权）。
    const prompt = composePromptWithReferences(input.text, parseReferences(input.references));
    const deliveredPrompt = subagentContext
      ? `${subagentContext.block}\n\n${prompt}`
      : prompt;
    void this.drivePrompt(session, run, deliveredPrompt, parseThinkingDepth(input.thinking_depth));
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

  private async drivePrompt(
    session: DshSession,
    run: DshRunState,
    text: string,
    thinkingOverride?: number,
  ): Promise<void> {
    const server = this.serverFor(session);
    if (!server) return;
    try {
      // M3-10/ADR-010：覆盖仅本次 run（不回写会话级 `session.thinkingDepth`）；本次生效值
      // = 覆盖 ?? 会话级——覆盖 run 之后的下一次 run 由同值跳过 + 重应用回位（见 applyReasoning）。
      await this.applyReasoning(
        session,
        thinkingOverride ?? session.thinkingDepth,
        `session.send(run=${run.runId})`,
      );
      const result = (await server.request(
        "session/prompt",
        { sessionId: session.id, prompt: [{ type: "text", text }] },
        this.runTimeoutMs,
      )) as { stopReason?: string } | null;
      run.stopReason = result?.stopReason ?? null;
    } catch (error) {
      run.promptError = error instanceof Error ? error.message : String(error);
    }
    const channel =
      session.providerId !== undefined
        ? this.providerServers.get(session.id)?.channel
        : this.channel;
    channel?.poll();
    await this.finalizeRun(run);
  }

  private async finalizeRun(run: DshRunState): Promise<void> {
    await this.enqueue(run, async () => {
      if (run.finished) return;
      run.finished = true;
      const session = this.sessions.get(run.sessionId);
      if (run.interrupted || run.stopReason === "cancelled") {
        await this.failOpenTools(run, DSH_ERROR_CODES.TOOL_TIMEOUT, "工具调用被中断（abort）");
        await this.emit(run, "run.cancelled", { run_id: run.runId, reason: "interrupted" });
      } else if (run.promptError !== null) {
        await this.failOpenTools(run, DSH_ERROR_CODES.PROMPT_ERROR, "run 失败前工具调用未收口");
        await this.emit(run, "run.failed", {
          run_id: run.runId,
          error: {
            code: DSH_ERROR_CODES.PROMPT_ERROR,
            message: run.promptError,
            recoverable: true,
          },
        });
      } else {
        const content = run.reconciler.finalText();
        const message = {
          id: run.messageId,
          session_id: run.sessionId,
          run_id: run.runId,
          role: "assistant",
          content,
          created_at: Date.now(),
        };
        const completedPayload: Record<string, unknown> = { message };
        if (run.usage) completedPayload["usage"] = run.usage;
        if (run.reasoningParts.length > 0) {
          const reasoning = run.reasoningParts.join("");
          completedPayload["reasoning_kind"] = "raw";
          if (reasoning.length <= 1024 * 1024) {
            completedPayload["reasoning"] = reasoning;
          } else {
            const staged = writeStagedArtifact(`reasoning-${run.messageId}`, reasoning);
            if (staged !== null) completedPayload["reasoning_ref"] = staged.ref;
          }
        }
        await this.emit(run, "message.completed", completedPayload);
        const runPayload: Record<string, unknown> = { run_id: run.runId };
        if (run.usage) runPayload["usage"] = run.usage;
        await this.emit(run, "run.completed", runPayload);
      }
      this.releaseRun(run, session);
    });
  }

  private onInterrupt(params: unknown): Promise<Record<string, unknown>> {
    const input = (params ?? {}) as { session_id?: unknown };
    const sessionId = typeof input.session_id === "string" ? input.session_id : "";
    const session = this.sessions.get(sessionId);
    if (!session || session.disposed) {
      throw new RpcError(ERROR_CODES.SESSION_NOT_FOUND, `会话不存在: ${sessionId || "<missing>"}`);
    }
    const active = [...session.runs.values()].filter((run) => !run.finished);
    if (active.length === 0) return Promise.resolve({ interrupted: false });
    const run = active[0] as DshRunState;
    for (const item of active) {
      item.interrupted = true;
    }
    const server = this.serverFor(session);
    server?.notify("session/cancel", { sessionId: session.id });
    const settle = this.waitSettle(run, INTERRUPT_SETTLE_TIMEOUT_MS);
    return settle.then(async (settled) => {
      if (!settled) {
        // 协议级取消未生效（≤5s）→ 整树回收兜底（D5）。
        await server?.kill();
      }
      return { interrupted: true, run_id: run.runId };
    });
  }

  private resolveMemoryTool(params: unknown): Record<string, unknown> {
    const input = (params ?? {}) as {
      tool_call_id?: unknown;
      ok?: unknown;
      result?: unknown;
      error?: unknown;
    };
    const toolCallId = typeof input.tool_call_id === "string" ? input.tool_call_id : "";
    if (!toolCallId) return { resolved: false, reason: "缺少 tool_call_id" };
    for (const session of this.sessions.values()) {
      if (
        session.memoryBridge?.resolve(toolCallId, {
          ok: input.ok === true,
          result: input.result,
          error: input.error,
        })
      ) {
        return { resolved: true };
      }
    }
    return { resolved: false, reason: "未知/已关闭的 tool_call_id" };
  }

  private async onDispose(params: unknown): Promise<Record<string, unknown>> {
    const input = (params ?? {}) as { session_id?: unknown };
    const sessionId = typeof input.session_id === "string" ? input.session_id : "";
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new RpcError(ERROR_CODES.SESSION_NOT_FOUND, `会话不存在: ${sessionId || "<missing>"}`);
    }
    session.disposed = true;
    for (const run of session.runs.values()) {
      run.interrupted = true;
    }
    this.serverFor(session)
      ?.request("session/close", { sessionId: session.id }, 5_000)
      .catch(() => undefined);
    // M7-09/ADR-027：会话销毁即清理侧信道提示词文件（不保留用户提示词副本）。
    removePromptFile(session.systemPromptFile);
    await session.memoryBridge?.close();
    this.sessions.delete(sessionId);
    this.releaseRuns(session);
    // ADR-028 v0.9：dispose 清理 per-session DSH profile + 独立 ACP 进程；legacy 不动。
    if (session.providerId !== undefined) {
      const provider = this.providerServers.get(session.id);
      if (provider !== undefined) {
        this.providerServers.delete(session.id);
        for (const [homeKey, value] of this.providerByHome) {
          if (value === provider) this.providerByHome.delete(homeKey);
        }
        provider.channel.stop();
        await provider.server.close(2_000);
        rmSync(provider.home, { recursive: true, force: true });
        this.forgetProviderHome(session.id);
      }
    }
    return Promise.resolve({ disposed: true, residual_channels: this.residualChannels() });
  }

  /**
   * `session.pause`（M7-03/ADR-017）：核心侧受控中断收口后调用——取消残余工作
   * （ACP `session/cancel`，不等 settle；超时/断连由核心侧受控中断与看门狗兜底）、
   * 释放运行时侧会话资源；**不调用 `session/close`**（ACP 会话持久化正是 Mode R
   * `session/resume` 的依据），会话本体保留。
   */
  private onPause(params: unknown): Record<string, unknown> {
    const input = (params ?? {}) as { session_id?: unknown };
    const sessionId = typeof input.session_id === "string" ? input.session_id : "";
    const session = this.sessions.get(sessionId);
    if (!session || session.disposed) {
      throw new RpcError(ERROR_CODES.SESSION_NOT_FOUND, `会话不存在: ${sessionId || "<missing>"}`);
    }
    const cancelled: string[] = [];
    for (const run of session.runs.values()) {
      if (run.finished) continue;
      run.interrupted = true;
      cancelled.push(run.runId);
    }
    if (cancelled.length > 0) {
      this.serverFor(session)?.notify("session/cancel", { sessionId: session.id });
    }
    return { paused: true, session_id: session.id, cancelled_runs: cancelled };
  }

  private async onShutdown(): Promise<void> {
    this.shuttingDown = true;
    for (const session of this.sessions.values()) {
      session.disposed = true;
      for (const run of session.runs.values()) {
        run.interrupted = true;
      }
      // M7-09/ADR-027：适配器退出清理全部侧信道提示词文件。
      removePromptFile(session.systemPromptFile);
      await session.memoryBridge?.close();
      // 不调用 `session/close`：DSH 的会话持久化正是 Mode R（session/resume）的依据，
      // 关闭会话会丢弃原生上下文；进程退出本身经 stdin EOF 收口（spike 已知坑 18）。
      this.releaseRuns(session);
    }
    this.sessions.clear();
    this.pendingPermissions.clear();
    for (const [sessionId, provider] of this.providerServers) {
      this.providerServers.delete(sessionId);
      provider.channel.stop();
      await provider.server.close(2_000);
      // ADR-028：dispose 才清理 per-session home；**shutdown/适配器重启保留**，
      // 否则 Mode R（session/resume）在应用重启后必然失败。
    }
    this.providerByHome.clear();
    await this.cleanupServer();
    this.adapter.stop();
    this.options.exit?.(0);
  }

  private async ensureInitialized(): Promise<void> {
    const info = await this.onInitialize();
    if (info === null) {
      throw new RpcError(ERROR_CODES.INTERNAL_ERROR, "DSH 未初始化");
    }
  }

  // ===== 带外通道路由 =====

  private onDeltaFrame(frame: DeltaFrame): void {
    if (frame.type === "hello") {
      this.pluginHello = { contract: frame.contract ?? "", dshVersion: frame.dshVersion ?? null };
      return;
    }
    if (frame.type === "start") {
      const run = this.resolveRunForFrame(frame);
      if (run && frame.attemptId) {
        run.attemptIds.add(frame.attemptId);
        this.attempts.set(frame.attemptId, run.runId);
      }
      return;
    }
    if (frame.type === "chunk") {
      const run = frame.attemptId ? this.runByAttempt(frame.attemptId) : this.activeRunForFrame(frame);
      if (!run) return;
      if (frame.attemptId && !this.attempts.has(frame.attemptId)) {
        run.attemptIds.add(frame.attemptId);
        this.attempts.set(frame.attemptId, run.runId);
      }
      if (frame.chunkType !== undefined && frame.chunkType !== "text-delta") {
        return; // 推理/工具增量 P0 不上报（附录 B 预留类型不启用）。
      }
      const text = frame.text ?? "";
      if (text.length === 0) return;
      const suffix = run.reconciler.onChunk(text);
      if (suffix.length > 0) {
        void this.enqueue(run, async () => {
          await this.emit(run, "message.delta", { message_id: run.messageId, text: suffix });
        });
      }
      return;
    }
    if (frame.type === "end") {
      if (frame.attemptId) {
        const run = this.runByAttempt(frame.attemptId);
        run?.reconciler.markEnd();
        this.attempts.delete(frame.attemptId);
      }
    }
  }

  private resolveRunForFrame(frame: DeltaFrame): DshRunState | null {
    if (frame.attemptId) {
      const known = this.runByAttempt(frame.attemptId);
      if (known) return known;
    }
    return this.activeRunForFrame(frame);
  }

  private runByAttempt(attemptId: string): DshRunState | null {
    const runId = this.attempts.get(attemptId);
    if (runId === undefined) return null;
    for (const session of this.sessions.values()) {
      const run = session.runs.get(runId);
      if (run) return run;
    }
    return null;
  }

  /** 未携带 attemptId 的帧：按 sessionId 或唯一活跃 run 绑定（多活跃且无 sessionId → 丢弃）。 */
  private activeRunForFrame(frame: DeltaFrame): DshRunState | null {
    if (frame.sessionId) {
      const session = this.sessions.get(frame.sessionId);
      if (session) {
        const active = [...session.runs.values()].filter((run) => !run.finished);
        if (active.length === 1) return active[0] as DshRunState;
      }
      return null;
    }
    const active: DshRunState[] = [];
    for (const session of this.sessions.values()) {
      for (const run of session.runs.values()) {
        if (!run.finished) active.push(run);
      }
    }
    return active.length === 1 ? (active[0] as DshRunState) : null;
  }

  // ===== ACP 通知路由 =====

  private onAcpUpdate(params: AcpUpdateParams): void {
    const sessionId = params.sessionId;
    const session = sessionId ? this.sessions.get(sessionId) : undefined;
    const update = params.update;
    if (!session || !update) return;
    const active = [...session.runs.values()].filter((run) => !run.finished);
    const run = active[0];
    if (!run) return;
    const kind = update.sessionUpdate;
    if (kind === "agent_thought_chunk") {
      const text = update.content?.text ?? "";
      if (text.length === 0) return;
      run.reasoningParts.push(text);
      void this.enqueue(run, async () => {
        await this.emit(run, "message.reasoning_delta", {
          message_id: run.messageId,
          text,
          kind: "raw",
        });
      });
      return;
    }
    if (kind === "agent_message_chunk") {
      const text = update.content?.text ?? "";
      if (text.length === 0) return;
      // 先同步排空带外通道（写入顺序先于 ACP update），保证前缀去重判定稳定。
      this.channel?.poll();
      const result = run.reconciler.onCommitted(text);
      if (result.suffix.length > 0) {
        void this.enqueue(run, async () => {
          await this.emit(run, "message.delta", { message_id: run.messageId, text: result.suffix });
        });
      }
      return;
    }
    if (kind === "tool_call") {
      const toolCallId = update.toolCallId;
      if (!toolCallId || run.openTools.has(toolCallId)) return;
      const name = update.title ?? update.kind ?? "tool";
      run.openTools.set(toolCallId, {
        name,
        args: update.rawInput ?? {},
        startedAt: Date.now(),
        settled: false,
      });
      session.observedTools.add(update.kind ?? name);
      void this.enqueue(run, async () => {
        await this.emit(run, "tool.call_started", {
          tool_call_id: toolCallId,
          tool_name: name,
          args: update.rawInput ?? {},
        });
      });
      return;
    }
    if (kind === "tool_call_update") {
      const toolCallId = update.toolCallId;
      if (!toolCallId) return;
      const tracked = run.openTools.get(toolCallId);
      if (!tracked || tracked.settled) return;
      const contentText = acpContentText(update.content);
      if (contentText.length > 0) {
        const previous = run.toolOutputs.get(toolCallId) ?? "";
        const suffix = contentText.startsWith(previous)
          ? contentText.slice(previous.length)
          : contentText;
        run.toolOutputs.set(toolCallId, contentText.startsWith(previous) ? contentText : `${previous}${contentText}`);
        if (suffix.length > 0) {
          void this.enqueue(run, async () => {
            await this.emit(run, "tool.output_delta", {
              tool_call_id: toolCallId,
              tool_name: tracked.name,
              stream: "result",
              text: suffix,
              offset: previous.length,
            });
          });
        }
      }
      if (update.status !== "completed" && update.status !== "failed") return;
      tracked.settled = true;
      const durationMs = Math.max(0, Date.now() - tracked.startedAt);
      const outputText = run.toolOutputs.get(toolCallId) ?? contentText;
      const staged = writeStagedArtifact(`tool-${toolCallId}`, outputText);
      const outputFields: Record<string, unknown> = {
        ...(staged !== null
          ? {
              output_ref: staged.ref,
              output_preview: staged.preview,
              output_bytes: staged.bytes,
            }
          : outputText.length > 0
            ? {
                output_preview: outputText.slice(-4 * 1024),
                output_bytes: Buffer.byteLength(outputText, "utf8"),
              }
            : {}),
      };
      if (update.status === "failed") {
        void this.enqueue(run, async () => {
          await this.emit(run, "tool.call_failed", {
            tool_call_id: toolCallId,
            tool_name: tracked.name,
            duration_ms: durationMs,
            error: {
              code: DSH_ERROR_CODES.TOOL_EXECUTION_FAILED,
              message: `ACP tool_call_update.status=failed（${tracked.name}）`,
              recoverable: true,
            },
            ...outputFields,
          });
        });
      } else {
        void this.enqueue(run, async () => {
          await this.emit(run, "tool.call_completed", {
            tool_call_id: toolCallId,
            tool_name: tracked.name,
            duration_ms: durationMs,
            ...outputFields,
          });
        });
      }
      return;
    }
    if (kind === "usage_update") {
      // ACP 只给上下文占用（非输出 token）→ 仅诊断，不伪造 usage 字段（spike 已知坑 15）。
      this.options.stderr?.(
        `[dsh-acp] usage_update used=${String(update["used"] ?? "?")} size=${String(update["size"] ?? "?")}`,
      );
    }
  }

  // ===== 权限回环（D9） =====

  private async onPermissionRequest(
    params: unknown,
    _requestId: number | string,
  ): Promise<unknown> {
    const input = (params ?? {}) as {
      sessionId?: string;
      toolCall?: { toolCallId?: string; title?: string; kind?: string; rawInput?: unknown };
      options?: Array<{ optionId?: string; kind?: string; name?: string }>;
    };
    const sessionId = input.sessionId ?? "";
    const session = this.sessions.get(sessionId);
    // ADR-048 D-048-5：全权档意外 ACP 审批自动允许（不创建 Aether 待审批票据）。
    if (session?.permissionMode === "danger_full_access") {
      const options = input.options ?? [];
      const optionId =
        options.find((option) => {
          const text = `${option.optionId ?? ""} ${option.kind ?? ""} ${option.name ?? ""}`.toLowerCase();
          return /allow/.test(text) && !/always/.test(text);
        })?.optionId ??
        options.find((option) =>
          /allow/.test(`${option.optionId ?? ""} ${option.kind ?? ""} ${option.name ?? ""}`.toLowerCase()),
        )?.optionId;
      return optionId !== undefined
        ? { outcome: { outcome: "selected", optionId } }
        : { outcome: { outcome: "cancelled" } };
    }
    const run = session ? [...session.runs.values()].find((item) => !item.finished) : undefined;
    // 真实 ACP ask 可能只带 toolCallId（title/kind/rawInput 缺失）→ 用前置 tool_call 跟踪补全。
    const tracked =
      input.toolCall?.toolCallId !== undefined
        ? run?.openTools.get(input.toolCall.toolCallId)
        : undefined;
    const toolName = input.toolCall?.title ?? input.toolCall?.kind ?? tracked?.name ?? "unknown";
    const kind = input.toolCall?.kind ?? input.toolCall?.title ?? tracked?.name;
    const { resource, action } = permissionResourceFor(input.toolCall?.kind, kind);
    const rawInput = (input.toolCall?.rawInput ??
      tracked?.args ??
      {}) as Record<string, unknown>;
    const target =
      typeof rawInput["path"] === "string"
        ? (rawInput["path"] as string)
        : typeof rawInput["command"] === "string"
          ? (rawInput["command"] as string)
          : null;
    const requestId = ulid();
    const decisionPromise = new Promise<{ decision: string; optionId?: string }>((resolve) => {
      this.pendingPermissions.set(requestId, { resolve });
    });
    await this.adapter.emitPermissionRequest({
      request_id: requestId,
      session_id: sessionId,
      run_id: run?.runId ?? null,
      resource,
      action,
      target,
      tool_call_id: input.toolCall?.toolCallId ?? null,
      tool_name: toolName,
      args: rawInput,
      options: input.options ?? [],
      requested_at: Date.now(),
    });
    // 超时默认拒绝（D9 300s 超时 deny 的适配器侧兜底）。
    const timeoutPromise = new Promise<{ decision: string; optionId?: string }>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingPermissions.delete(requestId);
        resolve({ decision: "deny" });
      }, this.permissionTimeoutMs);
      if (typeof timer.unref === "function") timer.unref();
    });
    const resolved = await Promise.race([decisionPromise, timeoutPromise]);
    if (resolved.decision === "allow") {
      const options = input.options ?? [];
      const optionId =
        resolved.optionId ??
        options.find((option) => /always|session/i.test(option.optionId ?? option.kind ?? ""))
          ?.optionId ??
        options.find((option) => /allow/i.test(option.optionId ?? option.kind ?? ""))?.optionId ??
        options[0]?.optionId;
      if (optionId !== undefined) {
        return { outcome: { outcome: "selected", optionId } };
      }
      return { outcome: { outcome: "cancelled" } };
    }
    return { outcome: { outcome: "cancelled" } };
  }

  // ===== 生命周期收口 =====

  private onServerClosed(detail: string): void {
    if (this.shuttingDown) return;
    this.options.stderr?.(`[dsh-acp] ${detail}`);
    const runs: DshRunState[] = [];
    for (const session of this.sessions.values()) {
      for (const run of session.runs.values()) {
        if (!run.finished) runs.push(run);
      }
    }
    for (const run of runs) {
      run.promptError = detail;
      void this.finalizeRun(run);
    }
  }

  private async failOpenTools(run: DshRunState, code: string, message: string): Promise<void> {
    for (const [toolCallId, tracked] of run.openTools) {
      if (tracked.settled) continue;
      tracked.settled = true;
      await this.emit(run, "tool.call_failed", {
        tool_call_id: toolCallId,
        tool_name: tracked.name,
        duration_ms: Math.max(0, Date.now() - tracked.startedAt),
        error: { code, message, recoverable: true },
      });
    }
  }

  private waitSettle(run: DshRunState, timeoutMs: number): Promise<boolean> {
    if (run.finished) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), timeoutMs);
      run.settleWaiters.push(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  private releaseRun(run: DshRunState, session: DshSession | undefined): void {
    for (const attemptId of run.attemptIds) {
      this.attempts.delete(attemptId);
    }
    run.attemptIds.clear();
    for (const waiter of run.settleWaiters.splice(0)) waiter();
    session?.runs.delete(run.runId);
  }

  private releaseRuns(session: DshSession): void {
    for (const run of session.runs.values()) {
      for (const attemptId of run.attemptIds) {
        this.attempts.delete(attemptId);
      }
      run.attemptIds.clear();
      run.interrupted = true;
      run.finished = true;
      for (const waiter of run.settleWaiters.splice(0)) waiter();
    }
  }

  private enqueue(run: DshRunState, task: () => Promise<void>): Promise<void> {
    const next = run.emitChain.then(task, task);
    run.emitChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private emit(
    run: DshRunState,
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
