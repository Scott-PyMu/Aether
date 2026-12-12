/**
 * ADR-047 T2-3：Bot 记忆工具的原生 MCP 桥。
 *
 * 官方运行时普遍不支持 `session.create.tools` 动态注入，但都支持 MCP
 *（Claude `--mcp-config`、Grok/DSH ACP `mcpServers`、Codex
 * `mcp_servers.<name>.url`）。这里在每个适配器进程内启动一个仅监听
 * `127.0.0.1` 的 Streamable HTTP MCP 服务：
 *
 * - `tools/list` 只暴露本会话允许的 `memory.read/append/write`；
 * - `tools/call` 转成 Aether `tool.request` 通知，由核心 `BotDelegationGate`
 *   执行单写队列、容量与权限校验，再经 `tool.resolve` 返回；
 * - URL 带随机路径 token，且只绑定回环地址；不记录记忆正文。
 */

import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

/** MCP server 名（运行时工具名前缀；Claude/Grok 均按此命名）。 */
export const MEMORY_MCP_SERVER_NAME = "aether-memory";
/** 单次记忆工具调用等待核心 `tool.resolve` 的预算。 */
export const MEMORY_MCP_CALL_TIMEOUT_MS = 300_000;
/** MCP 协议版本回退值（客户端未声明时）。 */
export const MEMORY_MCP_PROTOCOL_VERSION = "2025-06-18";

export interface MemoryMcpTool {
  /** Aether canonical id（`memory.read` 等）。 */
  canonical: string;
  /** MCP 工具名（只允许字母/数字/下划线）。 */
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/** 可暴露的记忆工具目录（顺序固定）。 */
export const MEMORY_MCP_TOOLS: readonly MemoryMcpTool[] = [
  {
    canonical: "memory.read",
    name: "memory_read",
    description: "读取当前 Bot 的自有记忆（memory.md 与 archive.md）。",
    inputSchema: { type: "object", properties: {} },
  },
  {
    canonical: "memory.append",
    name: "memory_append",
    description: "向当前 Bot 的 memory.md 末尾追加内容（受 8 KiB 上限与单写队列约束）。",
    inputSchema: {
      type: "object",
      required: ["content"],
      properties: {
        content: { type: "string", description: "要追加的文本" },
      },
    },
  },
  {
    canonical: "memory.write",
    name: "memory_write",
    description:
      "覆盖当前 Bot 的 memory.md（受 8 KiB 上限、单写队列与 expected_hash 乐观锁约束）。",
    inputSchema: {
      type: "object",
      required: ["content"],
      properties: {
        content: { type: "string", description: "新的完整记忆内容" },
        expected_hash: {
          type: "string",
          description: "可选；读取时的哈希，用于防止覆盖并发写入",
        },
      },
    },
  },
];

export interface MemoryMcpResolveOutcome {
  ok: boolean;
  result?: unknown;
  error?: unknown;
}

export interface MemoryToolBridgeOptions {
  /** 本会话允许的 canonical 记忆工具（子集）。 */
  tools: readonly string[];
  /** Aether 核心会话 id（`tool.request.session_id`）。 */
  sessionId: string;
  /** 发 `tool.request` 通知（适配器 `Adapter.emitToolRequest`）。 */
  emitToolRequest: (params: Record<string, unknown>) => Promise<void>;
  /** 等待核心 `tool.resolve` 的预算。 */
  timeoutMs?: number;
}

export interface MemoryToolBridge {
  /** MCP HTTP endpoint（带随机路径 token）。 */
  url: string;
  /** 已暴露的 MCP 工具名（用于运行时 allowedTools 配置）。 */
  toolNames: string[];
  /** 核心 `tool.resolve` 到达时唤醒等待者；返回是否命中。 */
  resolve: (toolCallId: string, outcome: MemoryMcpResolveOutcome) => boolean;
  /** 停止 HTTP 服务并释放等待者。 */
  close: () => Promise<void>;
}

interface PendingCall {
  resolve: (outcome: MemoryMcpResolveOutcome) => void;
  timer: NodeJS.Timeout;
}

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: Record<string, unknown>;
}

function jsonRpcResult(id: JsonRpcMessage["id"], result: unknown): Record<string, unknown> {
  return { jsonrpc: "2.0", id: id ?? null, result };
}

function jsonRpcError(
  id: JsonRpcMessage["id"],
  code: number,
  message: string,
): Record<string, unknown> {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}

function textResult(text: string, isError = false): Record<string, unknown> {
  return {
    content: [{ type: "text", text }],
    isError,
  };
}

function errorMessage(error: unknown): string {
  if (typeof error === "string") return error;
  if (error !== null && typeof error === "object") {
    const record = error as Record<string, unknown>;
    if (typeof record["message"] === "string") return record["message"];
    if (typeof record["code"] === "string") return record["code"];
  }
  return JSON.stringify(error ?? null);
}

/** 启动会话级记忆 MCP 桥。 */
export async function createMemoryToolBridge(
  options: MemoryToolBridgeOptions,
): Promise<MemoryToolBridge> {
  const allowed = MEMORY_MCP_TOOLS.filter((tool) => options.tools.includes(tool.canonical));
  if (allowed.length === 0) {
    throw new Error("memory_tools 为空：不启动记忆 MCP 桥");
  }
  const byName = new Map(allowed.map((tool) => [tool.name, tool]));
  const pending = new Map<string, PendingCall>();
  const token = randomBytes(18).toString("hex");
  const sessionId = randomBytes(18).toString("hex");
  const path = `/mcp/${token}`;
  let nextCall = 0;
  let closed = false;

  const resolve = (toolCallId: string, outcome: MemoryMcpResolveOutcome): boolean => {
    const call = pending.get(toolCallId);
    if (call === undefined) return false;
    pending.delete(toolCallId);
    clearTimeout(call.timer);
    call.resolve(outcome);
    return true;
  };

  const callTool = async (
    tool: MemoryMcpTool,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> => {
    const toolCallId = `${MEMORY_MCP_SERVER_NAME}-${process.pid}-${++nextCall}-${randomBytes(4).toString("hex")}`;
    let resolvePending: (outcome: MemoryMcpResolveOutcome) => void = () => undefined;
    const outcome = new Promise<MemoryMcpResolveOutcome>((resolvePromise) => {
      resolvePending = resolvePromise;
    });
    const timer = setTimeout(() => {
      if (pending.delete(toolCallId)) {
        resolvePending({ ok: false, error: { code: "tool_timeout", message: "记忆工具调用超时" } });
      }
    }, options.timeoutMs ?? MEMORY_MCP_CALL_TIMEOUT_MS);
    if (typeof timer.unref === "function") timer.unref();
    pending.set(toolCallId, { resolve: resolvePending, timer });
    try {
      await options.emitToolRequest({
        tool_call_id: toolCallId,
        tool_name: tool.canonical,
        arguments: args,
        session_id: options.sessionId,
      });
    } catch (error) {
      resolve(toolCallId, { ok: false, error: { code: "tool_request_failed", message: String(error) } });
    }
    const settled = await outcome;
    if (!settled.ok) {
      return textResult(`Error: ${errorMessage(settled.error)}`, true);
    }
    return textResult(stringifyResult(settled.result));
  };

  const handleMessage = async (
    message: JsonRpcMessage,
  ): Promise<Record<string, unknown> | undefined> => {
    const method = message.method;
    if (method === undefined) return undefined;
    if (method === "initialize") {
      const requested = message.params?.["protocolVersion"];
      return jsonRpcResult(message.id, {
        protocolVersion:
          typeof requested === "string" ? requested : MEMORY_MCP_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: MEMORY_MCP_SERVER_NAME, version: "1.0.0" },
      });
    }
    if (method === "notifications/initialized") return undefined;
    if (method === "ping") return jsonRpcResult(message.id, {});
    if (method === "tools/list") {
      return jsonRpcResult(message.id, {
        tools: allowed.map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
        })),
      });
    }
    if (method === "tools/call") {
      const params = message.params ?? {};
      const name = typeof params["name"] === "string" ? params["name"] : "";
      const tool = byName.get(name);
      if (tool === undefined) {
        return jsonRpcResult(message.id, textResult(`Error: unknown tool ${name}`, true));
      }
      const rawArgs = params["arguments"];
      const args =
        rawArgs !== null && typeof rawArgs === "object" && !Array.isArray(rawArgs)
          ? (rawArgs as Record<string, unknown>)
          : {};
      return jsonRpcResult(message.id, await callTool(tool, args));
    }
    return jsonRpcError(message.id, -32601, `method not found: ${method}`);
  };

  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    void handleHttp(request, response);
  });

  const writeJson = (response: ServerResponse, status: number, payload?: unknown): void => {
    const body = payload === undefined ? "" : JSON.stringify(payload);
    response.statusCode = status;
    response.setHeader("mcp-session-id", sessionId);
    if (payload !== undefined) response.setHeader("content-type", "application/json");
    response.setHeader("content-length", Buffer.byteLength(body));
    response.end(body);
  };

  const handleHttp = async (
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> => {
    if (closed) {
      writeJson(response, 503, jsonRpcError(null, -32000, "bridge closed"));
      return;
    }
    if (request.url !== path) {
      writeJson(response, 404, { error: "not found" });
      return;
    }
    if (request.method === "GET") {
      writeJson(response, 405, { error: "sse not supported" });
      return;
    }
    if (request.method === "DELETE") {
      writeJson(response, 200, {});
      return;
    }
    if (request.method !== "POST") {
      writeJson(response, 405, { error: "method not allowed" });
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      if (chunks.reduce((sum, item) => sum + item.length, 0) > 1_048_576) {
        writeJson(response, 413, jsonRpcError(null, -32000, "payload too large"));
        return;
      }
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      writeJson(response, 400, jsonRpcError(null, -32700, "parse error"));
      return;
    }
    if (Array.isArray(parsed)) {
      const replies = (
        await Promise.all(parsed.map((item) => handleMessage(item as JsonRpcMessage)))
      ).filter((item): item is Record<string, unknown> => item !== undefined);
      if (replies.length === 0) writeJson(response, 202);
      else writeJson(response, 200, replies);
      return;
    }
    const reply = await handleMessage(parsed as JsonRpcMessage);
    if (reply === undefined) writeJson(response, 202);
    else writeJson(response, 200, reply);
  };

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => resolveListen());
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    server.close();
    throw new Error("记忆 MCP 桥监听失败");
  }
  return {
    url: `http://127.0.0.1:${address.port}${path}`,
    toolNames: allowed.map((tool) => tool.name),
    resolve,
    close: async () => {
      if (closed) return;
      closed = true;
      for (const [toolCallId, call] of pending) {
        clearTimeout(call.timer);
        call.resolve({
          ok: false,
          error: { code: "bridge_closed", message: "记忆 MCP 桥已关闭" },
        });
        pending.delete(toolCallId);
      }
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    },
  };
}

function stringifyResult(result: unknown): string {
  if (typeof result === "string") return result;
  try {
    return JSON.stringify(result ?? null);
  } catch {
    return String(result);
  }
}
