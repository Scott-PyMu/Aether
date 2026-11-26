/**
 * 会话事件 → 工作台视图投影（M3-02；UI-01/02/05）。
 *
 * 数据来源：
 * - **消息基线**（`messages_page` 最近一页）：用户/助手历史气泡（`messages` 表）；
 * - **事件流**（EventStore，`aether://event`）：`message.delta` 流式增量、
 *   `message.completed` 终稿、`run.*` 状态、`tool.call_*` 工具调用。
 *
 * 归属键：
 * - 助手气泡以 `run:<run_id>` 为键——消息表落库的助手消息与实时事件投影到同一气泡，
 *   避免「刷新后重复气泡」；
 * - 用户气泡以 `msg:<message_id>` 为键（发送即乐观展示，历史从消息表回填）。
 */
import type { AetherEvent } from "@aether/protocol";

import type { MessageRow } from "./session";
import type { MessageContentPart } from "./session";
import { t } from "./i18n";

/** 思考保真度（ADR-043：raw/summary/omitted）。 */
export type ReasoningFidelity = "raw" | "summary" | "omitted";

export interface ReasoningView {
  text: string;
  fidelity: ReasoningFidelity;
  /** `message.reasoning_delta` 仍在追加。 */
  streaming: boolean;
}

export interface ChatBubble {
  key: string;
  role: "user" | "assistant";
  text: string;
  /** M10-05/ADR-035：消息附件引用（缩略图协议由 main 提供）。 */
  attachments?: MessageContentPart[];
  /** ADR-043 v0.2：折叠思考块（默认折叠；UI 不伪造 CoT）。 */
  reasoning?: ReasoningView;
  /** 流式进行中（`message.delta` 已到、终稿未到）。 */
  streaming: boolean;
  runId: string | null;
  ts: number;
  /** 排序稳定项（消息 seq / 事件 seq）。 */
  order: number;
}

export type ToolCallStatus = "running" | "completed" | "failed";
export type ToolOutputState = "waiting" | "streaming" | "available" | "unavailable";

export interface ToolCallView {
  id: string;
  name: string;
  status: ToolCallStatus;
  errorCode?: string;
  errorMessage?: string;
  durationMs?: number;
  /** 参数摘要（脱敏后 JSON；展开态显示全文）。 */
  args?: string;
  /** live tail / preview（≤4KiB；artifact 为准）。 */
  outputPreview?: string;
  outputRef?: string;
  outputBytes?: number;
  outputState?: ToolOutputState;
  /** 运行中 elapsed 起点（事件 ts）。 */
  startedAt?: number;
}

export type RunStatusView = "running" | "completed" | "failed" | "cancelled";

export interface RunView {
  runId: string;
  status: RunStatusView;
  errorCode?: string;
  errorMessage?: string;
  recoverable?: boolean;
  /** 取消原因（`run.cancelled.payload.reason`；`persist_degraded` 为存储降级中断）。 */
  cancelReason?: string;
  /** 最近活动事件 ts（25min 无进展提示；不伪造心跳）。 */
  lastActivityTs?: number;
  /** answer complete：adapter 停止运行时后立即收口（无长态）。 */
  answerComplete?: boolean;
}

export interface SessionProjection {
  bubbles: ChatBubble[];
  toolCalls: ToolCallView[];
  runs: RunView[];
  activeRunId: string | null;
  lastError: { code: string; message: string } | null;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : {};
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function assistantKey(runId: string | null, messageId: string | undefined): string {
  return runId ? `run:${runId}` : `msg:${messageId ?? "unknown"}`;
}

/** 投影会话视图（纯函数；输入为消息基线与已发布事件）。 */
export function projectSession(
  events: AetherEvent[],
  messages: MessageRow[] = [],
): SessionProjection {
  const bubbles = new Map<string, ChatBubble>();
  const toolCalls = new Map<string, ToolCallView>();
  const runs = new Map<string, RunView>();
  let activeRunId: string | null = null;
  let lastError: SessionProjection["lastError"] = null;

  // 1) 消息基线（历史气泡；助手按 run 归属与实时事件合并）。
  for (const message of messages) {
    if (message.role === "user") {
      bubbles.set(`msg:${message.id}`, {
        key: `msg:${message.id}`,
        role: "user",
        text: message.content,
        attachments: message.content_parts ?? undefined,
        streaming: false,
        runId: message.run_id ?? null,
        ts: message.created_at,
        order: message.seq,
      });
    } else if (message.role === "assistant") {
      const key = assistantKey(message.run_id ?? null, message.id);
      bubbles.set(key, {
        key,
        role: "assistant",
        text: message.content,
        attachments: message.content_parts ?? undefined,
        streaming: false,
        runId: message.run_id ?? null,
        ts: message.created_at,
        order: message.seq,
      });
    }
  }

  // 2) 事件流（按到达顺序；EventStore 已按 seq 排序）。
  for (const event of events) {
    const payload = asRecord(event.payload);
    const runId = event.run_id ?? null;
    switch (event.type) {
      case "run.started": {
        if (runId) {
          runs.set(runId, { runId, status: "running", lastActivityTs: event.ts });
          activeRunId = runId;
          // 立即建立流式助手气泡（首 token 前显示生成中）。
          const key = assistantKey(runId, undefined);
          if (!bubbles.has(key)) {
            bubbles.set(key, {
              key,
              role: "assistant",
              text: "",
              streaming: true,
              runId,
              ts: event.ts,
              order: event.seq,
            });
          }
        }
        break;
      }
      case "message.delta": {
        const messageId = asString(payload.message_id);
        const text = asString(payload.text) ?? "";
        const key = assistantKey(runId, messageId);
        const existing = bubbles.get(key);
        if (existing) {
          existing.text += text;
          existing.streaming = true;
          existing.ts = event.ts;
        } else {
          bubbles.set(key, {
            key,
            role: "assistant",
            text,
            streaming: true,
            runId,
            ts: event.ts,
            order: event.seq,
          });
        }
        if (runId) {
          const run = runs.get(runId);
          if (run) run.lastActivityTs = event.ts;
        }
        break;
      }
      case "message.reasoning_delta": {
        const messageId = asString(payload.message_id);
        const text = asString(payload.text) ?? "";
        const kind = asString(payload.kind);
        const fidelity: ReasoningFidelity = kind === "summary" ? "summary" : "raw";
        const key = assistantKey(runId, messageId);
        const existing = bubbles.get(key);
        if (existing) {
          const reasoning = existing.reasoning ?? {
            text: "",
            fidelity,
            streaming: true,
          };
          reasoning.text += text;
          reasoning.fidelity = fidelity;
          reasoning.streaming = true;
          existing.reasoning = reasoning;
        } else {
          bubbles.set(key, {
            key,
            role: "assistant",
            text: "",
            reasoning: { text, fidelity, streaming: true },
            streaming: true,
            runId,
            ts: event.ts,
            order: event.seq,
          });
        }
        if (runId) {
          const run = runs.get(runId);
          if (run) run.lastActivityTs = event.ts;
        }
        break;
      }
      case "message.completed": {
        const message = asRecord(payload.message);
        const content = asString(message.content) ?? "";
        const messageId = asString(message.id);
        const key = assistantKey(runId, messageId);
        const existing = bubbles.get(key);
        const reasoningText = asString(payload.reasoning);
        const reasoningKind = asString(payload.reasoning_kind) as
          | ReasoningFidelity
          | undefined;
        const reasoning: ReasoningView | undefined =
          reasoningText !== undefined && reasoningText.length > 0
            ? {
                text: reasoningText,
                fidelity: reasoningKind === "summary" ? "summary" : "raw",
                streaming: false,
              }
            : reasoningKind === "omitted"
              ? { text: "", fidelity: "omitted", streaming: false }
              : existing?.reasoning
                ? { ...existing.reasoning, streaming: false }
                : undefined;
        if (existing) {
          existing.text = content;
          existing.streaming = false;
          existing.ts = event.ts;
          if (reasoning !== undefined) existing.reasoning = reasoning;
        } else {
          bubbles.set(key, {
            key,
            role: "assistant",
            text: content,
            ...(reasoning !== undefined ? { reasoning } : {}),
            streaming: false,
            runId,
            ts: event.ts,
            order: event.seq,
          });
        }
        if (runId) {
          const run = runs.get(runId);
          if (run) run.lastActivityTs = event.ts;
        }
        break;
      }
      case "run.completed": {
        if (runId) {
          runs.set(runId, {
            runId,
            status: "completed",
            answerComplete: true,
            lastActivityTs: event.ts,
          });
          if (activeRunId === runId) {
            activeRunId = null;
          }
          const bubble = bubbles.get(assistantKey(runId, undefined));
          if (bubble) {
            bubble.streaming = false;
          }
        }
        break;
      }
      case "run.failed": {
        const error = asRecord(payload.error);
        const code = asString(error.code) ?? "run_failed";
        const message = asString(error.message) ?? t("session.projection.run_failed");
        if (runId) {
          runs.set(runId, {
            runId,
            status: "failed",
            errorCode: code,
            errorMessage: message,
            recoverable: error.recoverable === true,
            lastActivityTs: event.ts,
          });
          if (activeRunId === runId) {
            activeRunId = null;
          }
          const bubble = bubbles.get(assistantKey(runId, undefined));
          if (bubble) {
            bubble.streaming = false;
          }
        }
        lastError = { code, message };
        break;
      }
      case "run.cancelled": {
        if (runId) {
          runs.set(runId, {
            runId,
            status: "cancelled",
            cancelReason: asString(payload.reason),
            lastActivityTs: event.ts,
          });
          if (activeRunId === runId) {
            activeRunId = null;
          }
          const bubble = bubbles.get(assistantKey(runId, undefined));
          if (bubble) {
            bubble.streaming = false;
          }
        }
        break;
      }
      case "tool.call_started": {
        const id = asString(payload.tool_call_id) ?? `tool-${event.seq}`;
        const args = payload.args;
        toolCalls.set(id, {
          id,
          name: asString(payload.tool_name) ?? "tool",
          status: "running",
          ...(args !== undefined
            ? { args: typeof args === "string" ? args : JSON.stringify(args) }
            : {}),
          outputState: "waiting",
          startedAt: event.ts,
        });
        break;
      }
      case "tool.output_delta": {
        const id = asString(payload.tool_call_id) ?? `tool-${event.seq}`;
        const existing = toolCalls.get(id);
        const text = asString(payload.text) ?? "";
        const current = existing?.outputPreview ?? "";
        const combined = `${current}${text}`;
        toolCalls.set(id, {
          id,
          name: asString(payload.tool_name) ?? existing?.name ?? "tool",
          status: existing?.status ?? "running",
          ...(existing?.args !== undefined ? { args: existing.args } : {}),
          ...(existing?.startedAt !== undefined ? { startedAt: existing.startedAt } : {}),
          outputPreview: combined.slice(-4 * 1024),
          outputState: "streaming",
        });
        break;
      }
      case "tool.call_completed": {
        const id = asString(payload.tool_call_id) ?? `tool-${event.seq}`;
        const existing = toolCalls.get(id);
        const outputRef = asString(payload.output_ref);
        const outputPreview = asString(payload.output_preview) ?? existing?.outputPreview;
        const outputBytes =
          typeof payload.output_bytes === "number" ? payload.output_bytes : undefined;
        toolCalls.set(id, {
          id,
          name: asString(payload.tool_name) ?? existing?.name ?? "tool",
          status: "completed",
          durationMs:
            typeof payload.duration_ms === "number" ? payload.duration_ms : undefined,
          ...(existing?.args !== undefined ? { args: existing.args } : {}),
          ...(existing?.startedAt !== undefined ? { startedAt: existing.startedAt } : {}),
          ...(outputPreview !== undefined ? { outputPreview } : {}),
          ...(outputRef !== undefined ? { outputRef } : {}),
          ...(outputBytes !== undefined ? { outputBytes } : {}),
          ...(outputRef !== undefined
            ? { outputState: "available" as const }
            : outputBytes !== undefined && outputBytes > 0
              ? { outputState: "unavailable" as const }
              : {}),
        });
        break;
      }
      case "tool.call_failed": {
        const id = asString(payload.tool_call_id) ?? `tool-${event.seq}`;
        const existing = toolCalls.get(id);
        const error = asRecord(payload.error);
        const outputRef = asString(payload.output_ref);
        const outputPreview = asString(payload.output_preview) ?? existing?.outputPreview;
        const outputBytes =
          typeof payload.output_bytes === "number" ? payload.output_bytes : undefined;
        toolCalls.set(id, {
          id,
          name: asString(payload.tool_name) ?? existing?.name ?? "tool",
          status: "failed",
          errorCode: asString(error.code),
          errorMessage: asString(error.message),
          durationMs:
            typeof payload.duration_ms === "number" ? payload.duration_ms : undefined,
          ...(existing?.args !== undefined ? { args: existing.args } : {}),
          ...(existing?.startedAt !== undefined ? { startedAt: existing.startedAt } : {}),
          ...(outputPreview !== undefined ? { outputPreview } : {}),
          ...(outputRef !== undefined ? { outputRef } : {}),
          ...(outputBytes !== undefined ? { outputBytes } : {}),
          ...(outputRef !== undefined
            ? { outputState: "available" as const }
            : outputBytes !== undefined && outputBytes > 0
              ? { outputState: "unavailable" as const }
              : {}),
        });
        break;
      }
      case "error": {
        lastError = {
          code: asString(payload.code) ?? "error",
          message: asString(payload.message) ?? t("session.projection.core_error"),
        };
        break;
      }
      default:
        break;
    }
  }

  const ordered = [...bubbles.values()].sort((left, right) => {
    // 同一 run 的用户消息恒在助手回复之前：`run.started` 的事件时钟可能早于
    // 发送 ack 后才落地的乐观用户气泡（本地时间），仅按 ts 排序会把「思考中」
    // 占位气泡排到用户消息上方（显示在上一轮回复下面）。
    if (left.runId !== null && left.runId === right.runId && left.role !== right.role) {
      return left.role === "user" ? -1 : 1;
    }
    if (left.ts !== right.ts) {
      return left.ts - right.ts;
    }
    return left.order - right.order;
  });
  return {
    bubbles: ordered,
    toolCalls: [...toolCalls.values()],
    runs: [...runs.values()],
    activeRunId,
    lastError,
  };
}
