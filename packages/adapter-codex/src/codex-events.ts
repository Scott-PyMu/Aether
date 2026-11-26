/**
 * Codex `exec --json` 事件 → Aether 附录 B 事件映射（ADR-008 / M2-11 Codex 路径）。
 *
 * 权威输入（M1-11 接入笔记「流式事件模型 / Codex」与 `codex exec --json` 实测）：
 * - `thread.started`：`thread_id`（服务端生成；适配器持久化为别名映射，Mode R 依据）；
 * - `turn.started` / `turn.completed(usage)` / `turn.failed(error)`：run 生命周期与终态；
 * - `item.started|updated|completed`：`agent_message`（正文整段；本环境无 token delta）、
 *   `reasoning`（ADR-043：summary → `message.reasoning_delta`）、
 *   `command_execution` / `file_change` / `mcp_tool_call` 等工具条目；
 * - `error`：瞬态诊断（已知坑 5：不得见 error 即判失败，终态仲裁以 turn.completed/failed 为准）。
 */

/** 适配器侧稳定错误码（`run.failed` / `tool.call_failed` 使用）。 */
export const CODEX_ERROR_CODES = {
  /** CLI 进程无法启动（ENOENT 等）。 */
  SPAWN_FAILED: "spawn_failed",
  /** CLI 退出但未产出终态事件。 */
  CLI_EXIT: "cli_exit",
  /** `turn.failed`（模型/中转/执行错误）。 */
  TURN_FAILED: "turn_failed",
  /** 适配器侧 run 超时上限（兜底；核心 120s 断流看门狗优先）。 */
  RUN_TIMEOUT: "run_timeout",
  /** 工具条目以非零退出码/失败状态结束。 */
  TOOL_EXECUTION_FAILED: "tool_execution_failed",
  /** 工具调用被中断（与 Mock ③ 口径一致：message 含 abort）。 */
  TOOL_TIMEOUT: "timeout",
} as const;

export interface MappedEvent {
  type: string;
  payload: Record<string, unknown>;
}

export interface CodexRunContext {
  sessionId: string;
  runId: string;
  messageId: string;
}

export type RunEndReason =
  | "interrupted"
  | "timeout"
  | "spawn-error"
  | "child-unhealthy"
  | "process-exit";

export interface RunEndInfo {
  reason: RunEndReason;
  exitCode?: number | null;
  signal?: string | null;
  detail?: string;
}

/** Codex 工具条目类型 → 工具名（`tools.list` 目录与事件 `tool_name` 共用）。 */
export const CODEX_TOOL_TYPES: readonly string[] = [
  "command_execution",
  "file_change",
  "mcp_tool_call",
  "web_search",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function truncate(text: string, limit = 500): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}…`;
}

/** `turn.completed.usage` → 附录 B `TokenUsage`（字段名兼容 input/output 变体）。 */
export function mapUsage(usage: unknown): Record<string, number> | null {
  if (!isRecord(usage)) return null;
  const input = asNumber(usage.input_tokens) ?? asNumber(usage.inputTokens) ?? 0;
  const output = asNumber(usage.output_tokens) ?? asNumber(usage.outputTokens) ?? 0;
  const total = asNumber(usage.total_tokens) ?? asNumber(usage.totalTokens) ?? input + output;
  return { input_tokens: input, output_tokens: output, total_tokens: total };
}

interface TrackedToolCall {
  name: string;
  startedAt: number;
  settled: boolean;
  /** 已上报的输出字符数（item.updated 增量去重）。 */
  outputEmitted: number;
}

/** 适配器侧 staging 写入结果（ADR-043；未注入时为 `null`）。 */
export interface CodexStagedArtifact {
  ref: string;
  bytes: number;
  preview: string;
}

export type CodexArtifactStager = (
  token: string,
  text: string,
) => CodexStagedArtifact | null;

/** 单个 `tool.output_delta` 帧上限（core 侧 8KB 合并）。 */
const TOOL_OUTPUT_CHUNK_BYTES = 8 * 1024;
/** durable 思考块 inline 上限（ADR-043 D-043-5：1MiB；超出走 reasoning_ref）。 */
const REASONING_INLINE_MAX_BYTES = 1024 * 1024;

interface TrackedAgentMessage {
  /** 已上报的文本长度（item.updated 增量去重用）。 */
  emitted: number;
}

/**
 * 单 run 事件映射器（纯函数式：输入事件流 → 输出 Aether 事件序列，便于单测）。
 */
export class CodexRunMapper {
  private readonly textParts: string[] = [];
  private readonly toolCalls = new Map<string, TrackedToolCall>();
  private readonly agentMessages = new Map<string, TrackedAgentMessage>();
  private nativeThreadId: string | null = null;
  private terminal: "completed" | "failed" | null = null;
  private usage: Record<string, number> | null = null;
  private failureDetail: string | null = null;
  private finished = false;

  private readonly reasoningParts: string[] = [];
  private reasoningSeen = false;

  constructor(
    private readonly context: CodexRunContext,
    private readonly now: () => number = Date.now,
    private readonly stage: CodexArtifactStager | null = null,
  ) {}

  /** durable 思考块（Codex `--json` 只有 reasoning summary）。 */
  get reasoningText(): string | undefined {
    const text = this.reasoningParts.join("");
    return text.length > 0 ? text : undefined;
  }

  get reasoningObserved(): boolean {
    return this.reasoningSeen;
  }

  get isFinished(): boolean {
    return this.finished;
  }

  /** `thread.started.thread_id`（Mode R 别名映射的来源）。 */
  get threadId(): string | null {
    return this.nativeThreadId;
  }

  /** 已流式拼接的正文（`message.delta` 之和）。 */
  get streamedText(): string {
    return this.textParts.join("");
  }

  /** 未收口的工具调用数（诊断用）。 */
  get openToolCalls(): number {
    let count = 0;
    for (const call of this.toolCalls.values()) {
      if (!call.settled) count += 1;
    }
    return count;
  }

  /** 喂入一条已解析的 CLI 事件（未知类型忽略，前向兼容）。 */
  push(event: unknown): MappedEvent[] {
    if (this.finished || !isRecord(event)) return [];
    switch (asString(event.type)) {
      case "thread.started":
        this.nativeThreadId = asString(event.thread_id) ?? this.nativeThreadId;
        return [];
      case "turn.started":
        return [];
      case "item.started":
      case "item.updated":
      case "item.completed":
        return this.onItem(asString(event.type) ?? "", event.item);
      case "turn.completed":
        this.terminal = "completed";
        this.usage = mapUsage(event.usage);
        return [];
      case "turn.failed":
        this.terminal = "failed";
        this.failureDetail = truncate(
          JSON.stringify(event.error ?? event.message ?? event),
        );
        return [];
      default:
        return [];
    }
  }

  /** 进程结束（或中断/超时/启动失败）→ 终态事件序列（幂等）。 */
  finish(end: RunEndInfo): MappedEvent[] {
    if (this.finished) return [];
    this.finished = true;
    const { runId } = this.context;

    if (end.reason === "interrupted") {
      return [
        ...this.failOpenToolCalls(CODEX_ERROR_CODES.TOOL_TIMEOUT, "工具调用被中断（abort）"),
        { type: "run.cancelled", payload: { run_id: runId, reason: "interrupted" } },
      ];
    }
    if (end.reason === "timeout") {
      return [
        ...this.failOpenToolCalls(
          CODEX_ERROR_CODES.TOOL_TIMEOUT,
          "工具调用超时并被中断（abort）",
        ),
        {
          type: "run.failed",
          payload: {
            run_id: runId,
            error: {
              code: CODEX_ERROR_CODES.RUN_TIMEOUT,
              message: end.detail ?? "适配器侧 run 超时（Codex CLI 已整树回收）",
              recoverable: true,
            },
          },
        },
      ];
    }
    if (end.reason === "spawn-error") {
      return [
        {
          type: "run.failed",
          payload: {
            run_id: runId,
            error: {
              code: CODEX_ERROR_CODES.SPAWN_FAILED,
              message: end.detail ?? "Codex CLI 启动失败",
              recoverable: true,
            },
          },
        },
      ];
    }
    if (end.reason === "child-unhealthy") {
      return [
        ...this.failOpenToolCalls(
          CODEX_ERROR_CODES.CLI_EXIT,
          "Codex CLI stdout 不健康（连续 20 次无法解析）",
        ),
        {
          type: "run.failed",
          payload: {
            run_id: runId,
            error: {
              code: CODEX_ERROR_CODES.CLI_EXIT,
              message: end.detail ?? "Codex CLI stdout 连续无效帧达到阈值（D6 口径 20）",
              recoverable: true,
            },
          },
        },
      ];
    }

    if (this.terminal === "failed") {
      return [
        ...this.failOpenToolCalls(CODEX_ERROR_CODES.TURN_FAILED, "run 失败前工具调用未收口"),
        {
          type: "run.failed",
          payload: {
            run_id: runId,
            error: {
              code: CODEX_ERROR_CODES.TURN_FAILED,
              message: truncate(this.failureDetail ?? "Codex turn.failed（无详情）"),
              recoverable: true,
            },
          },
        },
      ];
    }
    if (this.terminal !== "completed") {
      return [
        ...this.failOpenToolCalls(CODEX_ERROR_CODES.CLI_EXIT, "进程退出前工具调用未收口"),
        {
          type: "run.failed",
          payload: {
            run_id: runId,
            error: {
              code: CODEX_ERROR_CODES.CLI_EXIT,
              message: `Codex CLI 退出但未产出 turn.completed/turn.failed（exit=${end.exitCode ?? "null"} signal=${end.signal ?? "null"}）`,
              recoverable: true,
            },
          },
        },
      ];
    }

    const finalText = this.streamedText;
    const message = {
      id: this.context.messageId,
      session_id: this.context.sessionId,
      run_id: this.context.runId,
      role: "assistant",
      content: finalText,
      created_at: this.now(),
    };
    const reasoningText = this.reasoningText;
    let reasoningPayload: Record<string, unknown> = {};
    if (reasoningText !== undefined) {
      reasoningPayload = { reasoning_kind: "summary" };
      if (reasoningText.length <= REASONING_INLINE_MAX_BYTES) {
        reasoningPayload["reasoning"] = reasoningText;
      } else {
        const staged = this.stage?.(`reasoning-${this.context.messageId}`, reasoningText);
        if (staged !== null && staged !== undefined) {
          reasoningPayload["reasoning_ref"] = staged.ref;
        }
      }
    }
    const completed: MappedEvent = {
      type: "message.completed",
      payload: {
        message,
        ...(this.usage ? { usage: this.usage } : {}),
        ...reasoningPayload,
      },
    };
    const runCompleted: MappedEvent = {
      type: "run.completed",
      payload: this.usage ? { run_id: runId, usage: this.usage } : { run_id: runId },
    };
    return [completed, runCompleted];
  }

  private onItem(eventType: string, rawItem: unknown): MappedEvent[] {
    if (!isRecord(rawItem)) return [];
    const itemType = asString(rawItem.type) ?? "";
    if (itemType === "agent_message") {
      return this.onAgentMessage(eventType, rawItem);
    }
    if (itemType === "reasoning") {
      return this.onReasoning(eventType, rawItem);
    }
    if (!CODEX_TOOL_TYPES.includes(itemType)) {
      return [];
    }
    const itemId = asString(rawItem.id);
    if (itemId === undefined) return [];
    if (eventType === "item.started") {
      if (this.toolCalls.has(itemId)) return [];
      this.toolCalls.set(itemId, {
        name: itemType,
        startedAt: this.now(),
        settled: false,
        outputEmitted: 0,
      });
      return [
        {
          type: "tool.call_started",
          payload: {
            tool_call_id: itemId,
            tool_name: itemType,
            args: this.toolArgs(rawItem),
          },
        },
      ];
    }
    const tracked = this.toolCalls.get(itemId);
    if (!tracked || tracked.settled) return [];
    const emissions = this.outputDelta(itemId, tracked, rawItem);
    if (eventType !== "item.completed") return emissions;
    tracked.settled = true;
    const durationMs = Math.max(0, this.now() - tracked.startedAt);
    const failure = this.toolFailure(rawItem);
    const outputText = this.toolOutputText(rawItem);
    const staged = this.stage?.(`tool-${itemId}`, outputText) ?? null;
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
    if (failure !== null) {
      emissions.push({
        type: "tool.call_failed",
        payload: {
          tool_call_id: itemId,
          tool_name: tracked.name,
          duration_ms: durationMs,
          error: {
            code: CODEX_ERROR_CODES.TOOL_EXECUTION_FAILED,
            message: truncate(failure),
            recoverable: true,
          },
          ...outputFields,
        },
      });
    } else {
      emissions.push({
        type: "tool.call_completed",
        payload: {
          tool_call_id: itemId,
          tool_name: tracked.name,
          duration_ms: durationMs,
          ...outputFields,
        },
      });
    }
    return emissions;
  }

  /** Codex reasoning item（summary）：增量只补未上报后缀。 */
  private onReasoning(eventType: string, item: Record<string, unknown>): MappedEvent[] {
    if (eventType === "item.started") return [];
    const text = this.reasoningTextOf(item);
    if (text.length === 0) return [];
    const itemId = asString(item.id) ?? "reasoning";
    const tracked = this.agentMessages.get(`r:${itemId}`) ?? { emitted: 0 };
    this.agentMessages.set(`r:${itemId}`, tracked);
    if (text.length <= tracked.emitted) return [];
    const suffix = text.slice(tracked.emitted);
    tracked.emitted = text.length;
    this.reasoningSeen = true;
    this.reasoningParts.push(suffix);
    return [
      {
        type: "message.reasoning_delta",
        payload: { message_id: this.context.messageId, text: suffix, kind: "summary" },
      },
    ];
  }

  private reasoningTextOf(item: Record<string, unknown>): string {
    const direct = asString(item.text) ?? asString(item.summary);
    if (direct !== undefined) return direct;
    const summary = item.summary;
    if (Array.isArray(summary)) {
      const parts = summary
        .map((entry) => (isRecord(entry) ? asString(entry.text) : undefined))
        .filter((text): text is string => text !== undefined);
      if (parts.length > 0) return parts.join("");
    }
    const content = item.content;
    if (!Array.isArray(content)) return "";
    const parts: string[] = [];
    for (const entry of content) {
      if (isRecord(entry) && typeof entry.text === "string") parts.push(entry.text);
    }
    return parts.join("");
  }

  /** 工具运行中的输出增量（`aggregated_output` 等字段；去重后分块）。 */
  private outputDelta(
    itemId: string,
    tracked: TrackedToolCall,
    item: Record<string, unknown>,
  ): MappedEvent[] {
    const text = this.toolOutputText(item);
    if (text.length <= tracked.outputEmitted) return [];
    const suffix = text.slice(tracked.outputEmitted);
    tracked.outputEmitted = text.length;
    const emissions: MappedEvent[] = [];
    for (let offset = 0; offset < suffix.length; offset += TOOL_OUTPUT_CHUNK_BYTES) {
      emissions.push({
        type: "tool.output_delta",
        payload: {
          tool_call_id: itemId,
          tool_name: tracked.name,
          stream: "stdout",
          text: suffix.slice(offset, offset + TOOL_OUTPUT_CHUNK_BYTES),
          offset: tracked.outputEmitted - suffix.length + offset,
        },
      });
    }
    return emissions;
  }

  private toolOutputText(item: Record<string, unknown>): string {
    const direct =
      asString(item.aggregated_output) ??
      asString(item.output) ??
      asString(item.result);
    if (direct !== undefined) return direct;
    const stdout = asString(item.stdout) ?? "";
    const stderr = asString(item.stderr) ?? "";
    if (stdout.length > 0 || stderr.length > 0) {
      return `${stdout}${stderr.length > 0 ? `\n[stderr]\n${stderr}` : ""}`;
    }
    return "";
  }

  private onAgentMessage(eventType: string, item: Record<string, unknown>): MappedEvent[] {
    const itemId = asString(item.id) ?? "agent_message";
    const text = asString(item.text) ?? "";
    const tracked = this.agentMessages.get(itemId) ?? { emitted: 0 };
    this.agentMessages.set(itemId, tracked);
    if (text.length <= tracked.emitted) return [];
    const suffix = text.slice(tracked.emitted);
    tracked.emitted = text.length;
    if (eventType === "item.started") return [];
    this.textParts.push(suffix);
    return [
      {
        type: "message.delta",
        payload: { message_id: this.context.messageId, text: suffix },
      },
    ];
  }

  private toolArgs(item: Record<string, unknown>): Record<string, unknown> {
    // ADR-043 D-043-4：停止 6-key 子集投影——`function_call.arguments` 全量转发。
    const explicit = item.arguments;
    if (typeof explicit === "string") {
      try {
        const parsed = JSON.parse(explicit) as unknown;
        if (isRecord(parsed)) return parsed;
      } catch {
        return { arguments: explicit };
      }
    }
    if (isRecord(explicit)) return explicit;
    // exec --json 条目：排除内部/结果字段，其余参数全量。
    const args: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(item)) {
      if (
        key === "id" ||
        key === "type" ||
        key === "status" ||
        key === "output" ||
        key === "aggregated_output" ||
        key === "exit_code" ||
        key === "error"
      ) {
        continue;
      }
      args[key] = value;
    }
    return args;
  }

  private toolFailure(item: Record<string, unknown>): string | null {
    const exitCode = asNumber(item.exit_code);
    if (exitCode !== undefined && exitCode !== 0) {
      return `退出码 ${exitCode}（${truncate(asString(item.aggregated_output) ?? "无输出")}）`;
    }
    const status = asString(item.status);
    if (status !== undefined && ["failed", "error", "declined", "cancelled"].includes(status)) {
      return `状态 ${status}`;
    }
    if (isRecord(item.error)) {
      return asString(item.error.message) ?? JSON.stringify(item.error);
    }
    return null;
  }

  private failOpenToolCalls(code: string, message: string): MappedEvent[] {
    const emissions: MappedEvent[] = [];
    for (const [toolCallId, tracked] of this.toolCalls) {
      if (tracked.settled) continue;
      tracked.settled = true;
      emissions.push({
        type: "tool.call_failed",
        payload: {
          tool_call_id: toolCallId,
          tool_name: tracked.name,
          duration_ms: Math.max(0, this.now() - tracked.startedAt),
          error: { code, message, recoverable: true },
        },
      });
    }
    return emissions;
  }
}
