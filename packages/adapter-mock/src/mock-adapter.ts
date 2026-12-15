/**
 * Mock 适配器（M1-09）：D6 线协议骨架的参考实现与故障注入宿主。
 *
 * - 正常路径：initialize / session.create / session.send（流式）/ session.interrupt /
 *   session.dispose / tools.list / permission.resolve / health.ping / shutdown；
 * - 5 类工具调用注入清单（权威定义见 `scenarios.ts`，供 M2-02/M2-10 复用）；
 *   ④⑤ 为自包含**预置**（不经核心权限网关、不发 permission.request 通知；边界 B1，
 *   见 `docs/M1-09-证据.md`，M2-10 在真实回环中重放）；
 * - **M2-10 真实权限回环**（`permission-loop:<target>` / `permission-loop-read:<target>`）：
 *   文件类工具调用发 `permission.request` 通知并等待核心 `permission.resolve`，
 *   决策完全来自核心权限网关（适配器不预设、不伪造；M1-09 B1 的 M2 演进）；
 * - 附件外置（M2-09/D6）：`artifact:<文件名>[:<字节数>]` 触发——把大附件**数据体**
 *   写入 `AETHER_ARTIFACTS_DIR`（或 `--artifacts-dir`）目录，仅以 `artifact_ref`
 *   引用帧（路径 + 元数据）上报，数据体不进入线协议、不落库；
 * - 故障注入：half-line / bad-json / stdout-log / oversized-line（1–2MiB 非引用行）/
 *   line-over-2mib（>2MiB 断连）/ artifact-line（<1MiB 引用帧）/
 *   artifact-line-over-limit（1–2MiB 声称引用 → 契约违约）/
 *   artifact-ref-outside（引用帧路径逃逸 `..` → 核心校验拒绝）/
 *   line-over-2mib-burst / oversized-line-burst（M2-09 内存曲线：连续 N 次）/
 *   crash / capability-missing / hang（不响应模式）/ no-hello（见 `InjectionKind`）；
 * - 吞吐基准：`bench:<n>` 触发 n 条 `message.delta` 连发（DoD5 ≥1000 delta/s）。
 */

import { appendFileSync, promises as fs } from "node:fs";
import path from "node:path";

import {
  Adapter,
  appendMemory,
  atomicWriteMemory,
  ERROR_CODES,
  MemoryToolError,
  PROTOCOL_VERSION,
  readMemory,
  readMemoryFile,
  RpcError,
  ulid,
  writeMemory,
  type AdapterRuntimeInfo,
  type EnvelopeContext,
} from "@aether/adapter-sdk";

import {
  buildPermissionRequested,
  buildPermissionResolved,
  buildToolCallCompleted,
  buildToolCallFailed,
  buildToolCallStarted,
  memoryTriggerForText,
  MEMORY_TOOL_NAMES,
  PERMISSION_DENIED_ERROR,
  permissionLoopForText,
  scenarioForText,
  TOOL_CALL_SCENARIOS,
  TOOL_FAILURE_ERROR,
  TOOL_TIMEOUT_ERROR,
  type MemoryToolTrigger,
  type PermissionLoopDecision,
  type PermissionLoopTrigger,
  type ToolCallScenarioId,
} from "./scenarios";

export type InjectionKind =
  | "bad-json"
  | "stdout-log"
  | "half-line"
  | "oversized-line"
  | "line-over-2mib"
  | "oversized-line-burst"
  | "line-over-2mib-burst"
  | "artifact-line"
  | "artifact-line-over-limit"
  | "artifact-ref-outside"
  | "artifact-ref-malformed"
  | "crash"
  | "capability-missing"
  | "hang"
  | "no-hello";

export const INJECTION_KINDS: readonly InjectionKind[] = [
  "bad-json",
  "stdout-log",
  "half-line",
  "oversized-line",
  "line-over-2mib",
  "oversized-line-burst",
  "line-over-2mib-burst",
  "artifact-line",
  "artifact-line-over-limit",
  "artifact-ref-outside",
  "artifact-ref-malformed",
  "crash",
  "capability-missing",
  "hang",
  "no-hello",
];

export interface MockAdapterOptions {
  lines: AsyncIterable<string>;
  writeLine: (line: string) => Promise<void>;
  /** 绕过行编码的原始写入（半行/超大行注入）。 */
  rawWrite?: (chunk: string) => void;
  stderr?: (line: string) => void;
  /** 进程退出钩子（no-hello 之外的所有致命注入走此路径）。 */
  exit?: (code: number) => void;
  runtimeName?: string;
  runtimeVersion?: string;
  protocol?: string;
  sendHello?: boolean;
  injections?: InjectionKind[];
  injectCount?: number;
  streamDeltas?: number;
  streamIntervalMs?: number;
  longStreamIntervalMs?: number;
  /** 附件目录（M2-09/D6：`artifact:` 触发把附件数据体写这里；缺省禁止附件触发）。 */
  artifactsDir?: string;
  /**
   * 会话调用记录（M3-08：`session.create` 的 `system_prompt` 注入观测；JSON Lines）。
   * 供注入 E2E 断言「核心按工作区组合的记忆文本已下发适配器」。
   * M3-10：追加 `thinking_depth` 观测（session.create 与 session.send）。
   */
  sessionLog?: string;
  /**
   * M3-10/ADR-010：不声明 `thinking_depth` 能力（未支持运行时夹具；hello 与
   * initialize 的 capabilities 均省略该项）。缺省声明（供 CI 能力门正向用例）。
   */
  thinkingDepthUnsupported?: boolean;
  /**
   * M7-03/ADR-017：不声明 `pause_resume` 能力（`pause_unsupported` 负向夹具；
   * hello/initialize 的 capabilities 均省略该项）。缺省声明。
   */
  pauseResumeUnsupported?: boolean;
}

const DEFAULT_DELTAS = 24;
const DEFAULT_INTERVAL_MS = 5;
const DEFAULT_LONG_INTERVAL_MS = 50;
// D6：1–2MiB 非引用行正常解析（正向样例）。
const OVERSIZED_PAD_BYTES = 1536 * 1024;
// D6：>2MiB 任意行必须断连（负向样例）。
const LINE_OVER_2MIB_PAD_BYTES = 2560 * 1024;
// D6：artifact_ref 引用帧必须 <1MiB（正向样例）。
const ARTIFACT_PAD_BYTES = 512 * 1024;
// D6：1–2MiB 声称 artifact_ref → 契约违约（负向样例）。
const ARTIFACT_OVER_LIMIT_PAD_BYTES = 1200 * 1024;
// M2-09：附件默认字节数（>2MiB——证明数据体不可能经 2MiB 帧上限的线协议传输）。
const DEFAULT_ARTIFACT_BYTES = 3 * 1024 * 1024;
// M2-09：附件内容标记（「不落库/不进线协议」断言锚点）。
export const ARTIFACT_MARKER = "AETHER_MOCK_ARTIFACT_MARKER";
// M2-09：`artifact:` 触发前缀（session.send 文本）。
export const ARTIFACT_TRIGGER_PREFIX = "artifact:";
const INJECTED_TOOL_PREFIX = "injected-tool:";
const DELTA_FRAGMENT = "0123456789abcdef";

function injectedToolForText(
  text: string,
): { name: string; arguments: Record<string, unknown> } | undefined {
  const trimmed = text.trim();
  if (!trimmed.startsWith(INJECTED_TOOL_PREFIX)) return undefined;
  const spec = trimmed.slice(INJECTED_TOOL_PREFIX.length);
  const separator = spec.indexOf("|");
  const name = (separator >= 0 ? spec.slice(0, separator) : spec).trim();
  if (!name) return undefined;
  const raw = separator >= 0 ? spec.slice(separator + 1) : "{}";
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { name, arguments: parsed as Record<string, unknown> };
    }
  } catch {
    // 非法参数按空对象处理；核心工具门会返回结构化错误。
  }
  return { name, arguments: {} };
}

interface ActiveRun {
  runId: string;
  cancelled: boolean;
  interruptWaiters: Array<() => void>;
  interrupt(): void;
}

function createActiveRun(runId: string): ActiveRun {
  const run: ActiveRun = {
    runId,
    cancelled: false,
    interruptWaiters: [],
    interrupt() {
      if (run.cancelled) return;
      run.cancelled = true;
      for (const waiter of run.interruptWaiters.splice(0)) waiter();
    },
  };
  return run;
}

interface MockSession {
  id: string;
  disposed: boolean;
  clientMsgIds: Map<string, string>;
  activeRun?: ActiveRun;
  /** M3-08/D14：`session.create` 收到的记忆注入文本（观测用）。 */
  systemPrompt?: string;
  /** M3-10/ADR-010：`session.create` 收到的思考深度（观测用；未收到为 undefined）。 */
  thinkingDepth?: number;
  /** ADR-047：核心注入的工具目录（`delegate_to_*` / `memory.*` / `submit_task_result`）。 */
  tools?: Array<{ name?: string; description?: string; input_schema?: unknown }>;
  /** ADR-047：核心会话 id（tool.request 原样回传）。 */
  coreSessionId?: string;
}

function emptyUsage(): Record<string, number> {
  return { input_tokens: 0, output_tokens: 0, total_tokens: 0 };
}

export class MockAdapter {
  readonly adapter: Adapter;
  readonly runtime: Required<AdapterRuntimeInfo>;

  private readonly options: Required<
    Pick<
      MockAdapterOptions,
      | "lines"
      | "writeLine"
      | "rawWrite"
      | "stderr"
      | "exit"
      | "injections"
      | "injectCount"
      | "streamDeltas"
      | "streamIntervalMs"
      | "longStreamIntervalMs"
    >
  > & {
    protocol?: string;
    sendHello: boolean;
    artifactsDir?: string;
    sessionLog?: string;
    thinkingDepthUnsupported: boolean;
    pauseResumeUnsupported: boolean;
  };

  private readonly sessions = new Map<string, MockSession>();
  /** M2-10：待决权限请求（`permission.request` 已发、等待核心 `permission.resolve`）。 */
  private readonly permissionWaiters = new Map<
    string,
    (decision: PermissionLoopDecision | undefined) => void
  >();
  /** ADR-047：待决工具请求（`tool.request` 已发、等待核心 `tool.resolve`）。 */
  private readonly toolWaiters = new Map<
    string,
    (result: { ok: boolean; result?: unknown; error?: unknown } | undefined) => void
  >();
  private readonly startedAt = Date.now();
  private sessionCounter = 0;

  private helloWritten = false;
  private injectionStarted = false;
  private disposedAll = false;

  constructor(options: MockAdapterOptions) {
    const protocol = options.protocol;
    const injections = options.injections ?? [];
    this.options = {
      lines: options.lines,
      writeLine: options.writeLine,
      rawWrite:
        options.rawWrite ??
        ((chunk: string) => {
          process.stdout.write(chunk);
        }),
      stderr: options.stderr ?? (() => {}),
      exit:
        options.exit ??
        ((code: number) => {
          setTimeout(() => process.exit(code), 20);
        }),
      injections,
      injectCount: options.injectCount ?? 20,
      streamDeltas: options.streamDeltas ?? DEFAULT_DELTAS,
      streamIntervalMs: options.streamIntervalMs ?? DEFAULT_INTERVAL_MS,
      longStreamIntervalMs: options.longStreamIntervalMs ?? DEFAULT_LONG_INTERVAL_MS,
      artifactsDir: options.artifactsDir,
      sessionLog: options.sessionLog,
      thinkingDepthUnsupported: options.thinkingDepthUnsupported ?? false,
      pauseResumeUnsupported: options.pauseResumeUnsupported ?? false,
      protocol,
      sendHello:
        (options.sendHello ?? true) &&
        !injections.includes("no-hello") &&
        (protocol === undefined || protocol === PROTOCOL_VERSION),
    };
    this.runtime = {
      name: options.runtimeName ?? "mock",
      version: options.runtimeVersion ?? "0.1.0",
      capabilities: [
        "session.create",
        "session.send",
        "session.interrupt",
        "session.dispose",
        "tools.list",
        "permission.resolve",
        "tool.resolve",
        // M3-10/ADR-010：能力项声明（存在即支持；`--no-thinking-depth` 省略）。
        ...(this.options.thinkingDepthUnsupported ? [] : ["thinking_depth"]),
        // M7-03/ADR-017：pause/resume 能力项（`--no-pause-resume` 省略 → 负向夹具）。
        ...(this.options.pauseResumeUnsupported ? [] : ["pause_resume"]),
        // M10-02/ADR-032：子 Agent 派生/结果交付（测试夹具默认声明）。
        "subagent",
        "subagent_context",
      ],
    };
    this.adapter = new Adapter({
      runtime: this.runtime,
      lines: this.options.lines,
      writeLine: this.onFrameWritten.bind(this),
      stderr: this.options.stderr,
      sendHello: this.options.sendHello,
    });
    this.registerHandlers();
  }

  /** 启动：必要时先发协议版本覆盖的 hello，再进入读循环。 */
  async run(): Promise<void> {
    if (!this.options.sendHello) {
      const protocol = this.options.protocol;
      if (protocol !== undefined) {
        await this.adapter.peer.notify("hello", {
          protocol,
          runtime: { ...this.runtime },
        });
      }
    }
    if (this.options.injections.includes("hang")) {
      // DoD7 不响应模式：完成 hello 后停止响应 health/请求，但不退出（T5b/M2-08/M4-01 复用）。
      if (this.options.sendHello) {
        await this.adapter.peer.notify("hello", {
          protocol: this.options.protocol ?? PROTOCOL_VERSION,
          runtime: { ...this.runtime },
        });
      }
      await new Promise(() => {});
      return;
    }
    await this.adapter.run();
  }

  private async onFrameWritten(line: string): Promise<void> {
    await this.options.writeLine(line);
    if (this.helloWritten || this.injectionStarted) return;
    try {
      const frame = JSON.parse(line) as { method?: string };
      if (frame.method !== "hello") return;
    } catch {
      return;
    }
    this.helloWritten = true;
    this.injectionStarted = true;
    void this.runInjections();
  }

  private async runInjections(): Promise<void> {
    const { injections, injectCount } = this.options;
    for (const injection of injections) {
      switch (injection) {
        case "bad-json":
          for (let index = 0; index < injectCount; index += 1) {
            this.options.rawWrite("{ 这不是 JSON\n");
          }
          break;
        case "stdout-log":
          for (let index = 0; index < injectCount; index += 1) {
            this.options.rawWrite(`[mock] 日志误入 stdout #${index}\n`);
          }
          break;
        case "half-line":
          this.options.rawWrite('{"jsonrpc":"2.0","method":"log","params":');
          this.options.exit(0);
          break;
        case "oversized-line":
          this.options.rawWrite(
            `${JSON.stringify({
              jsonrpc: "2.0",
              method: "log",
              params: { pad: "x".repeat(OVERSIZED_PAD_BYTES) },
            })}\n`,
          );
          break;
        case "line-over-2mib":
          this.options.rawWrite(
            `${JSON.stringify({
              jsonrpc: "2.0",
              method: "log",
              params: { pad: "x".repeat(LINE_OVER_2MIB_PAD_BYTES) },
            })}\n`,
          );
          break;
        case "oversized-line-burst":
          // M2-09 内存曲线：连续 `injectCount` 次 1–2MiB 非引用行（解析后逐行释放）。
          for (let index = 0; index < this.options.injectCount; index += 1) {
            this.options.rawWrite(
              `${JSON.stringify({
                jsonrpc: "2.0",
                method: "log",
                params: { pad: "x".repeat(OVERSIZED_PAD_BYTES) },
              })}\n`,
            );
          }
          break;
        case "line-over-2mib-burst":
          // M2-09 内存曲线：连续 `injectCount` 次 >2MiB 行（首行即触发核心断连，
          // 其余行在断连后写 EPIPE 属预期——断言对象是核心侧内存上界）。
          for (let index = 0; index < this.options.injectCount; index += 1) {
            this.options.rawWrite(
              `${JSON.stringify({
                jsonrpc: "2.0",
                method: "log",
                params: { pad: "x".repeat(LINE_OVER_2MIB_PAD_BYTES) },
              })}\n`,
            );
          }
          break;
        case "artifact-line":
          this.options.rawWrite(
            `${JSON.stringify({
              jsonrpc: "2.0",
              method: "artifact_ref",
              type: "artifact_ref",
              params: { refs: [], pad: "a".repeat(ARTIFACT_PAD_BYTES) },
            })}\n`,
          );
          break;
        case "artifact-line-over-limit":
          this.options.rawWrite(
            `${JSON.stringify({
              jsonrpc: "2.0",
              method: "artifact_ref",
              type: "artifact_ref",
              params: { refs: [], pad: "a".repeat(ARTIFACT_OVER_LIMIT_PAD_BYTES) },
            })}\n`,
          );
          break;
        case "artifact-ref-outside":
          // M2-09：引用帧路径逃逸（`..` 段）——核心 ArtifactValidator 必须拒绝。
          this.options.rawWrite(
            `${JSON.stringify({
              jsonrpc: "2.0",
              method: "artifact_ref",
              type: "artifact_ref",
              params: { refs: [{ path: "../outside.bin", size: 1, kind: "application/octet-stream" }] },
            })}\n`,
          );
          break;
        case "artifact-ref-malformed":
          // M2-09：引用帧形状非法（refs 非数组）——线协议层按「无效帧」计数（D6）。
          this.options.rawWrite(
            `${JSON.stringify({
              jsonrpc: "2.0",
              method: "artifact_ref",
              type: "artifact_ref",
              params: { refs: "not-an-array" },
            })}\n`,
          );
          break;
        case "crash":
          this.options.exit(41);
          break;
        case "capability-missing":
        case "hang":
        case "no-hello":
          break;
      }
    }
  }

  private registerHandlers(): void {
    this.adapter
      .handle("initialize", () => ({
        capabilities: this.runtime.capabilities,
        protocol: PROTOCOL_VERSION,
        acknowledged: true,
      }))
      .handle("session.create", (params) => {
        this.sessionCounter += 1;
        const input = params as {
          system_prompt?: string;
          thinking_depth?: number;
          tools?: Array<{ name?: string; description?: string; input_schema?: unknown }>;
          aether_session_id?: string;
          tool_allowlist?: string[];
          memory_tools?: string[];
        };
        const session: MockSession = {
          id: `mock-sess-${this.sessionCounter}`,
          disposed: false,
          clientMsgIds: new Map(),
          ...(typeof input.system_prompt === "string"
            ? { systemPrompt: input.system_prompt }
            : {}),
          ...(typeof input.thinking_depth === "number"
            ? { thinkingDepth: input.thinking_depth }
            : {}),
          ...(Array.isArray(input.tools) ? { tools: input.tools } : {}),
          ...(typeof input.aether_session_id === "string"
            ? { coreSessionId: input.aether_session_id }
            : {}),
        };
        this.sessions.set(session.id, session);
        // M3-08/D14：记忆注入观测记录（JSON Lines；跨会话注入断言）。
        // M3-10：追加思考深度透传观测（`thinking_depth` 仅在能力声明且透传时出现）。
        this.logSessionCall({
          method: "session.create",
          session_id: session.id,
          system_prompt: session.systemPrompt ?? null,
          has_system_prompt: session.systemPrompt !== undefined,
          thinking_depth: session.thinkingDepth ?? null,
          has_thinking_depth: session.thinkingDepth !== undefined,
          tools: session.tools ?? [],
          has_tools: (session.tools?.length ?? 0) > 0,
          aether_session_id: session.coreSessionId ?? null,
          tool_allowlist: Array.isArray(input.tool_allowlist) ? input.tool_allowlist : null,
          memory_tools: Array.isArray(input.memory_tools) ? input.memory_tools : null,
        });
        return { session_id: session.id, created_at: Date.now() };
      })
      .handle("session.update_tools", (params) => {
        const input = params as {
          session_id?: string;
          tools?: Array<{ name?: string; description?: string; input_schema?: unknown }>;
        };
        const session = this.session(input.session_id);
        if (!session) {
          throw new RpcError(ERROR_CODES.SESSION_NOT_FOUND, `会话不存在: ${input.session_id ?? "<missing>"}`);
        }
        session.tools = Array.isArray(input.tools) ? input.tools : [];
        this.logSessionCall({
          method: "session.update_tools",
          session_id: session.id,
          tools: session.tools,
          has_tools: session.tools.length > 0,
        });
        return { updated: true, tools: session.tools.length };
      })
      .handle("session.send", (params) => {
        const input = params as {
          session_id?: string;
          client_msg_id?: string;
          text?: string;
          thinking_depth?: number;
          references?: unknown;
        };
        const session = this.session(input.session_id);
        if (!session) {
          throw new RpcError(
            ERROR_CODES.SESSION_NOT_FOUND,
            `会话不存在: ${input.session_id ?? "<missing>"}`,
          );
        }
        const clientMsgId = input.client_msg_id ?? ulid();
        const existing = session.clientMsgIds.get(clientMsgId);
        if (existing) {
          return { accepted: true, run_id: existing, duplicate: true };
        }
        const runId = ulid();
        session.clientMsgIds.set(clientMsgId, runId);
        // M3-10：`session.send` 思考深度覆盖观测（仅本次 run；缺省 = 不带字段）。
        // M7-06/ADR-024：引用注入观测——原样记录 `references`（≤32 条；含 path/kind），
        // 供核心侧 Mock 观测断言（`AETHER_MOCK_SESSION_LOG` 读取）。
        // `run_id` 为适配器侧 id；`client_msg_id` 为请求携带的核心 run id（生产口径）。
        const references = Array.isArray(input.references) ? input.references : [];
        this.logSessionCall({
          method: "session.send",
          session_id: session.id,
          run_id: runId,
          client_msg_id: clientMsgId,
          thinking_depth: typeof input.thinking_depth === "number" ? input.thinking_depth : null,
          has_thinking_depth: typeof input.thinking_depth === "number",
          references,
          has_references: references.length > 0,
        });
        void this.streamRun(session, runId, input.text ?? "");
        return { accepted: true, run_id: runId };
      })
      .handle("session.interrupt", (params) => {
        const input = params as { session_id?: string };
        const session = this.session(input.session_id);
        if (!session) {
          throw new RpcError(
            ERROR_CODES.SESSION_NOT_FOUND,
            `会话不存在: ${input.session_id ?? "<missing>"}`,
          );
        }
        const run = session.activeRun;
        if (!run) return { interrupted: false };
        run.interrupt();
        return { interrupted: true, run_id: run.runId };
      })
      .handle("session.pause", (params) => {
        // M7-03/ADR-017：核心侧受控中断收口后调用——取消残余工作（在途 run）、
        // 释放运行时侧会话资源；会话本体保留（`native_id` 恢复能力不变）。
        const input = params as { session_id?: string };
        const session = this.session(input.session_id);
        if (!session) {
          throw new RpcError(
            ERROR_CODES.SESSION_NOT_FOUND,
            `会话不存在: ${input.session_id ?? "<missing>"}`,
          );
        }
        const cancelled = session.activeRun?.runId ?? null;
        session.activeRun?.interrupt();
        session.activeRun = undefined;
        this.logSessionCall({
          method: "session.pause",
          session_id: session.id,
          cancelled_run: cancelled,
        });
        return { paused: true, session_id: session.id, cancelled_run: cancelled };
      })
      .handle("session.dispose", (params) => {
        const input = params as { session_id?: string };
        const session = this.session(input.session_id);
        if (!session) {
          throw new RpcError(
            ERROR_CODES.SESSION_NOT_FOUND,
            `会话不存在: ${input.session_id ?? "<missing>"}`,
          );
        }
        session.disposed = true;
        session.activeRun?.interrupt();
        this.sessions.delete(session.id);
        return { disposed: true };
      })
      .handle("tools.list", () => {
        if (this.options.injections.includes("capability-missing")) {
          throw new RpcError(ERROR_CODES.CAPABILITY_MISSING, "能力缺失: tools.list（注入）");
        }
        return {
          tools: [
            { name: "mock.echo", description: "回显", input_schema: { type: "object" } },
            { name: "mock.read_file", description: "读文件", input_schema: { type: "object" } },
            { name: "mock.write_file", description: "写文件", input_schema: { type: "object" } },
            // M3-08/D14：工作区记忆三工具（权威映射见 scenarios.ts / 核心 memory.rs）。
            ...MEMORY_TOOL_NAMES.map((name) => ({
              name,
              description: "工作区记忆文件工具（M3-08）",
              input_schema: { type: "object" },
            })),
          ],
        };
      })
      .handle("permission.resolve", (params) => {
        const input = params as {
          request_id?: string;
          decision?: string;
          scope?: string;
          reason?: string;
        };
        const requestId = input.request_id;
        if (!requestId) {
          throw new RpcError(-32602, "permission.resolve 缺少 request_id");
        }
        const waiter = this.permissionWaiters.get(requestId);
        if (!waiter) {
          // 边界 B1（M1-09 证据）：预置路径（④⑤）不产生待决回环请求——不伪造决议、
          // 不产生网关副作用。M2-10 真实回环（`permission-loop:*`）在此结算等待者。
          return { resolved: false, reason: "no-pending-request（M1 预置不经网关，见 B1）" };
        }
        this.permissionWaiters.delete(requestId);
        const decision: PermissionLoopDecision["decision"] =
          input.decision === "allow" ? "allow" : "deny";
        const scope: PermissionLoopDecision["scope"] =
          decision === "allow" ? (input.scope === "session" ? "session" : "once") : null;
        waiter({ decision, scope, ...(input.reason !== undefined ? { reason: input.reason } : {}) });
        return { resolved: true, request_id: requestId, decision, scope };
      })
      .handle("tool.resolve", (params) => {
        // ADR-047：工具回环结果。真实等待者接线在后续阶段；未知 call id 明确回 false。
        const input = params as {
          tool_call_id?: string;
          ok?: boolean;
          result?: unknown;
          error?: unknown;
        };
        if (!input.tool_call_id) {
          throw new RpcError(-32602, "tool.resolve 缺少 tool_call_id");
        }
        const waiter = this.toolWaiters.get(input.tool_call_id);
        if (!waiter) {
          return { resolved: false, tool_call_id: input.tool_call_id };
        }
        this.toolWaiters.delete(input.tool_call_id);
        waiter({ ok: input.ok === true, result: input.result, error: input.error });
        return { resolved: true, tool_call_id: input.tool_call_id };
      })
      .handle("health.ping", () => {
        if (this.options.injections.includes("hang")) {
          return new Promise(() => {});
        }
        return { status: "ok", uptime_ms: Date.now() - this.startedAt, pid: process.pid };
      })
      .handle("shutdown", () => {
        this.disposeAll();
        this.adapter.stop();
        this.options.exit(0);
        return { ok: true };
      });
  }

  private session(sessionId: string | undefined): MockSession | undefined {
    if (!sessionId) return undefined;
    return this.sessions.get(sessionId);
  }

  private disposeAll(): void {
    this.disposedAll = true;
    for (const session of this.sessions.values()) {
      session.disposed = true;
      session.activeRun?.interrupt();
    }
    this.sessions.clear();
  }

  private async emit(
    context: EnvelopeContext,
    type: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    await this.adapter.emitEvent(context, type, payload);
  }

  /** 会话调用记录（M3-08 注入观测；JSON Lines 追加，失败仅 stderr 诊断不阻断）。 */
  private logSessionCall(payload: Record<string, unknown>): void {
    const logPath = this.options.sessionLog;
    if (!logPath) return;
    try {
      appendFileSync(logPath, `${JSON.stringify(payload)}\n`, "utf8");
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.options.stderr(`session-log 写入失败: ${detail}`);
    }
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => {
      setTimeout(resolve, ms);
    });
  }

  private waitForInterrupt(run: ActiveRun): Promise<void> {
    if (run.cancelled) return Promise.resolve();
    return new Promise((resolve) => {
      run.interruptWaiters.push(resolve);
    });
  }

  private async streamRun(session: MockSession, runId: string, text: string): Promise<void> {
    const context: EnvelopeContext = {
      runtimeId: this.runtime.name,
      sessionId: session.id,
      runId,
    };
    const run: ActiveRun = createActiveRun(runId);
    session.activeRun = run;
    try {
      await this.emit(context, "run.started", { run_id: runId });
      const scenario = scenarioForText(text);
      const permissionLoop = permissionLoopForText(text);
      const memory = memoryTriggerForText(text);
      const injected = injectedToolForText(text);
      if (
        injected &&
        session.tools?.some((tool) => tool.name === injected.name)
      ) {
        await this.runInjectedToolScenario(session, context, run, injected);
      } else if (memory) {
        await this.runMemoryToolScenario(memory, context, run);
      } else if (permissionLoop) {
        await this.runPermissionLoopScenario(permissionLoop, context, run);
      } else if (scenario) {
        await this.runToolScenario(scenario, context, run);
      } else if (text.trim().startsWith("bench:")) {
        const count = Number.parseInt(text.trim().slice("bench:".length), 10);
        await this.runStream(context, run, Number.isFinite(count) ? count : 0, 0);
      } else if (text.trim().startsWith(ARTIFACT_TRIGGER_PREFIX)) {
        await this.runArtifactScenario(
          context,
          run,
          text.trim().slice(ARTIFACT_TRIGGER_PREFIX.length),
        );
      } else if (text.trim() === "long") {
        await this.runStream(context, run, Number.MAX_SAFE_INTEGER, this.options.longStreamIntervalMs);
      } else {
        await this.runStream(
          context,
          run,
          this.options.streamDeltas,
          this.options.streamIntervalMs,
        );
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      await this.emit(context, "run.failed", {
        run_id: runId,
        error: { code: "mock_internal", message: detail, recoverable: true },
      });
    } finally {
      if (session.activeRun === run) {
        session.activeRun = undefined;
      }
    }
  }

  private async runStream(
    context: EnvelopeContext,
    run: ActiveRun,
    deltas: number,
    intervalMs: number,
  ): Promise<void> {
    const messageId = ulid();
    let content = "";
    let emitted = 0;
    while (emitted < deltas && !run.cancelled && !this.disposedAll) {
      content += DELTA_FRAGMENT;
      emitted += 1;
      await this.emit(context, "message.delta", { message_id: messageId, text: DELTA_FRAGMENT });
      if (run.cancelled) break;
      if (intervalMs > 0) {
        await Promise.race([this.delay(intervalMs), this.waitForInterrupt(run)]);
      }
    }
    if (run.cancelled || this.disposedAll) {
      await this.emit(context, "run.cancelled", { run_id: run.runId, reason: "interrupted" });
      return;
    }
    const usage = {
      input_tokens: 0,
      output_tokens: content.length,
      total_tokens: content.length,
    };
    await this.emit(context, "message.completed", {
      message: {
        id: messageId,
        session_id: context.sessionId,
        run_id: context.runId ?? null,
        role: "assistant",
        content,
        created_at: Date.now(),
      },
      usage,
    });
    await this.emit(context, "run.completed", { run_id: run.runId, usage });
  }

  private async runArtifactScenario(
    context: EnvelopeContext,
    run: ActiveRun,
    spec: string,
  ): Promise<void> {
    // spec = `<文件名>` 或 `<文件名>:<字节数>`（默认 3MiB，>2MiB 证明数据体无法走线协议）。
    const [rawName, rawBytes] = spec.split(":");
    const name = (rawName ?? "").trim();
    if (!name) {
      await this.emit(context, "run.failed", {
        run_id: run.runId,
        error: { code: "mock_artifacts_missing", message: "artifact: 缺少文件名", recoverable: true },
      });
      return;
    }
    const artifactsDir = this.options.artifactsDir;
    if (!artifactsDir) {
      await this.emit(context, "run.failed", {
        run_id: run.runId,
        error: {
          code: "mock_artifacts_missing",
          message: "附件目录未配置（AETHER_ARTIFACTS_DIR）",
          recoverable: true,
        },
      });
      return;
    }
    const bytes = rawBytes !== undefined && rawBytes !== "" && Number.isFinite(Number(rawBytes))
      ? Math.max(1, Math.trunc(Number(rawBytes)))
      : DEFAULT_ARTIFACT_BYTES;
    const kind = name.endsWith(".png") ? "image/png" : "application/octet-stream";
    const target = path.join(artifactsDir, name);
    try {
      // 数据体只落 artifacts 文件：标记 + 填充；内容绝不进入线协议。
      const padding = "x".repeat(Math.max(0, bytes - ARTIFACT_MARKER.length));
      await fs.writeFile(target, `${ARTIFACT_MARKER}${padding}`);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      await this.emit(context, "run.failed", {
        run_id: run.runId,
        error: { code: "mock_artifacts_missing", message: `附件写入失败: ${detail}`, recoverable: true },
      });
      return;
    }
    await this.adapter.emitArtifactRef({
      session_id: context.sessionId,
      run_id: context.runId ?? undefined,
      refs: [{ path: name, size: bytes, kind }],
    });
    const messageId = ulid();
    await this.emit(context, "message.completed", {
      message: {
        id: messageId,
        session_id: context.sessionId,
        run_id: context.runId ?? null,
        role: "assistant",
        content: `附件已存 artifacts 目录：${name}（${bytes} 字节）`,
        created_at: Date.now(),
      },
      usage: emptyUsage(),
    });
    await this.emit(context, "run.completed", { run_id: run.runId, usage: emptyUsage() });
  }

  /**
   * M2-10 真实权限回环：`tool.call_started` → `permission.request` 通知 →
   * 等待核心 `permission.resolve` → `permission.resolved` → 工具终态 → `run.completed`。
   *
   * 适配器**不预设决策**（与 ④⑤ 预置的本质区别）：决议缺失（中断/销毁）按
   * timeout/abort 收口，不产出 `permission.resolved`（核心侧取消路径另有审计）。
   */
  private async runPermissionLoopScenario(
    trigger: PermissionLoopTrigger,
    context: EnvelopeContext,
    run: ActiveRun,
  ): Promise<void> {
    const startedAt = Date.now();
    const toolCallId = ulid();
    const requestId = ulid();
    await this.emit(
      context,
      "tool.call_started",
      buildToolCallStarted(toolCallId, trigger.toolName, { path: trigger.target }),
    );

    const decision = await this.awaitPermissionResolution(context, run, requestId, trigger);
    if (decision === undefined) {
      await this.emit(
        context,
        "tool.call_failed",
        buildToolCallFailed(
          toolCallId,
          trigger.toolName,
          Date.now() - startedAt,
          TOOL_TIMEOUT_ERROR,
        ),
      );
      await this.emit(context, "run.cancelled", { run_id: run.runId, reason: "interrupted" });
      return;
    }

    await this.emit(
      context,
      "permission.resolved",
      buildPermissionResolved(requestId, decision.decision, decision.scope),
    );
    if (decision.decision === "allow") {
      await this.emit(
        context,
        "tool.call_completed",
        buildToolCallCompleted(toolCallId, trigger.toolName, Date.now() - startedAt),
      );
    } else {
      await this.emit(
        context,
        "tool.call_failed",
        buildToolCallFailed(
          toolCallId,
          trigger.toolName,
          Date.now() - startedAt,
          PERMISSION_DENIED_ERROR,
        ),
      );
    }
    await this.emit(context, "run.completed", { run_id: run.runId, usage: emptyUsage() });
  }

  /**
   * M3-08/D14 工作区记忆工具：`tool.call_started` → `permission.request` 回环 →
   * `permission.resolved` → 真实文件操作（原子写/冲突判定/读取）→ 工具终态 → `run.completed`。
   *
   * 决策完全来自核心权限网关（记忆白名单 allow / 工作区外 deny / 1MB 上限 deny），
   * 适配器不预设；越权拒绝时不执行任何文件操作。
   */
  private async runMemoryToolScenario(
    trigger: MemoryToolTrigger,
    context: EnvelopeContext,
    run: ActiveRun,
  ): Promise<void> {
    const startedAt = Date.now();
    const toolCallId = ulid();
    const requestId = ulid();
    const isRead = trigger.kind === "read";
    const contentBytes =
      trigger.kind === "append" || trigger.kind === "write" || trigger.kind === "conflict"
        ? Buffer.byteLength(trigger.text ?? "", "utf8")
        : undefined;
    await this.emit(
      context,
      "tool.call_started",
      buildToolCallStarted(toolCallId, trigger.toolName, { path: trigger.target }),
    );

    const decision = await this.awaitPermissionResolution(context, run, requestId, {
      resource: isRead ? "fs.read" : "fs.write",
      action: isRead ? "read" : "write",
      target: trigger.target,
      ...(contentBytes !== undefined ? { content_bytes: contentBytes } : {}),
    });
    if (decision === undefined) {
      await this.emit(
        context,
        "tool.call_failed",
        buildToolCallFailed(toolCallId, trigger.toolName, Date.now() - startedAt, TOOL_TIMEOUT_ERROR),
      );
      await this.emit(context, "run.cancelled", { run_id: run.runId, reason: "interrupted" });
      return;
    }
    await this.emit(
      context,
      "permission.resolved",
      buildPermissionResolved(requestId, decision.decision, decision.scope),
    );
    if (decision.decision === "deny") {
      // D9 越权：拒绝后不执行任何文件操作。
      await this.emit(
        context,
        "tool.call_failed",
        buildToolCallFailed(
          toolCallId,
          trigger.toolName,
          Date.now() - startedAt,
          PERMISSION_DENIED_ERROR,
        ),
      );
      await this.emit(context, "run.completed", { run_id: run.runId, usage: emptyUsage() });
      return;
    }

    try {
      switch (trigger.kind) {
        case "read":
          await readMemory(trigger.target);
          break;
        case "append":
          await appendMemory(trigger.target, trigger.text ?? "");
          break;
        case "write":
          await writeMemory(trigger.target, trigger.text ?? "");
          break;
        case "conflict": {
          // 冲突注入：回环允许后先模拟外部修改，再按陈旧快照写入 →
          // 必须 `memory_conflict` 且不覆盖（D14）。
          const expected = await readMemoryFile(trigger.target);
          await fs.writeFile(trigger.target, `${expected.content}外部修改`, "utf8");
          await atomicWriteMemory(trigger.target, trigger.text ?? "", expected.snapshot);
          break;
        }
        case "slow": {
          // 写入中断故障注入宿主：分块慢写（目标仅在 rename 后变化）。
          const bytes = trigger.bytes ?? 65_536;
          await atomicWriteMemory(trigger.target, "x".repeat(bytes), null, {
            chunkBytes: 4096,
            chunkDelayMs: 50,
          });
          break;
        }
      }
      await this.emit(
        context,
        "tool.call_completed",
        buildToolCallCompleted(toolCallId, trigger.toolName, Date.now() - startedAt),
      );
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      const code = error instanceof MemoryToolError ? error.code : "memory_internal";
      await this.emit(
        context,
        "tool.call_failed",
        buildToolCallFailed(toolCallId, trigger.toolName, Date.now() - startedAt, {
          code,
          message: detail,
          recoverable: true,
        }),
      );
    }
    await this.emit(context, "run.completed", { run_id: run.runId, usage: emptyUsage() });
  }

  /** 发 `permission.request` 通知并等待核心 `permission.resolve`（中断/销毁 → undefined）。 */
  private async awaitPermissionResolution(
    context: EnvelopeContext,
    run: ActiveRun,
    requestId: string,
    spec: {
      resource: string;
      action: string;
      target: string;
      content_bytes?: number;
    },
  ): Promise<PermissionLoopDecision | undefined> {
    await this.adapter.emitPermissionRequest({
      request_id: requestId,
      session_id: context.sessionId,
      run_id: context.runId ?? undefined,
      resource: spec.resource,
      action: spec.action,
      target: spec.target,
      ...(spec.content_bytes !== undefined ? { content_bytes: spec.content_bytes } : {}),
    });
    return new Promise<PermissionLoopDecision | undefined>((resolve) => {
      this.permissionWaiters.set(requestId, resolve);
      // 中断/销毁兜底：仅当等待者仍待决时按中断收口（避免与决议双唤醒）。
      void this.waitForInterrupt(run).then(() => {
        if (this.permissionWaiters.delete(requestId)) resolve(undefined);
      });
    });
  }

  /** ADR-047：发 `tool.request` 并等待核心 `tool.resolve`（中断 → undefined）。 */
  private async awaitToolResolution(
    session: MockSession,
    run: ActiveRun,
    toolCallId: string,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<{ ok: boolean; result?: unknown; error?: unknown } | undefined> {
    await this.adapter.emitToolRequest({
      tool_call_id: toolCallId,
      tool_name: toolName,
      arguments: args,
      session_id: session.coreSessionId ?? session.id,
    });
    return new Promise((resolve) => {
      this.toolWaiters.set(toolCallId, resolve);
      void this.waitForInterrupt(run).then(() => {
        if (this.toolWaiters.delete(toolCallId)) resolve(undefined);
      });
    });
  }

  private async runInjectedToolScenario(
    session: MockSession,
    context: EnvelopeContext,
    run: ActiveRun,
    spec: { name: string; arguments: Record<string, unknown> },
  ): Promise<void> {
    const toolCallId = ulid();
    const startedAt = Date.now();
    await this.emit(
      context,
      "tool.call_started",
      buildToolCallStarted(toolCallId, spec.name, spec.arguments),
    );
    const decision = await this.awaitToolResolution(
      session,
      run,
      toolCallId,
      spec.name,
      spec.arguments,
    );
    if (!decision) {
      await this.emit(context, "run.cancelled", {
        run_id: run.runId,
        reason: "interrupted",
      });
      return;
    }
    if (decision.ok) {
      await this.emit(
        context,
        "tool.call_completed",
        buildToolCallCompleted(toolCallId, spec.name, Date.now() - startedAt),
      );
    } else {
      const error = decision.error as { code?: string; message?: string } | undefined;
      await this.emit(
        context,
        "tool.call_failed",
        buildToolCallFailed(
          toolCallId,
          spec.name,
          Date.now() - startedAt,
          {
            code: error?.code ?? "tool_error",
            message: error?.message ?? "注入工具执行失败",
            recoverable: false,
          },
        ),
      );
    }
    const content = JSON.stringify(decision.result ?? decision.error ?? null);
    const messageId = ulid();
    await this.emit(context, "message.completed", {
      message: {
        id: messageId,
        session_id: context.sessionId,
        run_id: context.runId ?? null,
        role: "assistant",
        content,
        created_at: Date.now(),
      },
      usage: {
        input_tokens: 0,
        output_tokens: content.length,
        total_tokens: content.length,
      },
    });
    await this.emit(context, "run.completed", { run_id: run.runId, usage: emptyUsage() });
  }

  private async runToolScenario(
    scenario: ToolCallScenarioId,
    context: EnvelopeContext,
    run: ActiveRun,
  ): Promise<void> {
    const definition = TOOL_CALL_SCENARIOS[scenario];
    const toolCallId = ulid();
    const toolName = definition.toolName;

    switch (scenario) {
      case "normal": {
        await this.emit(
          context,
          "tool.call_started",
          buildToolCallStarted(toolCallId, toolName, { path: "README.md" }),
        );
        await this.emit(
          context,
          "tool.call_completed",
          buildToolCallCompleted(toolCallId, toolName, 12),
        );
        await this.emit(context, "run.completed", { run_id: run.runId, usage: emptyUsage() });
        return;
      }
      case "fail": {
        await this.emit(
          context,
          "tool.call_started",
          buildToolCallStarted(toolCallId, toolName, { path: "missing.md" }),
        );
        await this.emit(
          context,
          "tool.call_failed",
          buildToolCallFailed(toolCallId, toolName, 7, TOOL_FAILURE_ERROR),
        );
        await this.emit(context, "run.completed", { run_id: run.runId, usage: emptyUsage() });
        return;
      }
      case "timeout": {
        const startedAt = Date.now();
        await this.emit(
          context,
          "tool.call_started",
          buildToolCallStarted(toolCallId, toolName, { path: "slow.log" }),
        );
        await this.waitForInterrupt(run);
        await this.emit(
          context,
          "tool.call_failed",
          buildToolCallFailed(toolCallId, toolName, Date.now() - startedAt, TOOL_TIMEOUT_ERROR),
        );
        await this.emit(context, "run.cancelled", { run_id: run.runId, reason: "interrupted" });
        return;
      }
      case "permission_allow":
      case "permission_deny": {
        // 边界 B1（M1-09 证据 / DoD6）：M1 阶段为事件序列**预置**——Mock 自包含产出
        // permission.requested → permission.resolved → 工具终态：
        // - 不发送 `permission.request` 通知（B3 断言其为 0）；
        // - 不等待 `permission.resolve`（决策固定在场景定义中）；
        // - 不经核心权限网关、不写任何存储（M1-09 链路无 DB 依赖，B3 静态断言）。
        // M2-10 在真实回环中重放：适配器发 permission.request → 核心网关 → permission.resolve。
        const requestId = ulid();
        const requestPayload = {
          request_id: requestId,
          resource: "fs.write",
          action: "write",
          target: "notes.md",
        };
        const presetDecision = TOOL_CALL_SCENARIOS[scenario].decision;
        await this.emit(context, "permission.requested", buildPermissionRequested(requestPayload));
        await this.emit(
          context,
          "permission.resolved",
          buildPermissionResolved(requestId, presetDecision, "once"),
        );
        if (presetDecision === "allow") {
          await this.emit(
            context,
            "tool.call_completed",
            buildToolCallCompleted(toolCallId, toolName, 9),
          );
        } else {
          await this.emit(
            context,
            "tool.call_failed",
            buildToolCallFailed(toolCallId, toolName, 5, PERMISSION_DENIED_ERROR),
          );
        }
        await this.emit(context, "run.completed", { run_id: run.runId, usage: emptyUsage() });
        return;
      }
    }
  }
}
