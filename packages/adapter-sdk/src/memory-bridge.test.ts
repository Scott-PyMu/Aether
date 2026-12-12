import { afterEach, describe, expect, it } from "vitest";

import {
  createMemoryToolBridge,
  MEMORY_MCP_SERVER_NAME,
  type MemoryToolBridge,
} from "./memory-bridge";

const bridges: MemoryToolBridge[] = [];
const calls: Array<Record<string, unknown>> = [];

async function start(tools: string[] = ["memory.read", "memory.append"]): Promise<MemoryToolBridge> {
  const bridge = await createMemoryToolBridge({
    tools,
    sessionId: "01J00000000000000000000S01",
    emitToolRequest: async (params) => {
      calls.push(params);
      const id = String(params["tool_call_id"]);
      setTimeout(() => {
        bridge.resolve(id, { ok: true, result: { content: "ok", tool: params["tool_name"] } });
      }, 0);
    },
  });
  bridges.push(bridge);
  return bridge;
}

async function rpc(
  bridge: MemoryToolBridge,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const response = await fetch(bridge.url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  expect(response.status).toBe(200);
  return (await response.json()) as Record<string, unknown>;
}

afterEach(async () => {
  calls.length = 0;
  for (const bridge of bridges.splice(0)) await bridge.close();
});

describe("ADR-047 T2-3：记忆 MCP 桥", () => {
  it("initialize/tools.list 只暴露允许的记忆工具", async () => {
    const bridge = await start(["memory.read", "memory.append"]);
    const init = await rpc(bridge, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "t", version: "0" },
      },
    });
    expect((init["result"] as Record<string, unknown>)["serverInfo"]).toEqual({
      name: MEMORY_MCP_SERVER_NAME,
      version: "1.0.0",
    });
    const list = await rpc(bridge, { jsonrpc: "2.0", id: 2, method: "tools/list" });
    const tools = (list["result"] as { tools: Array<{ name: string }> }).tools;
    expect(tools.map((tool) => tool.name)).toEqual(["memory_read", "memory_append"]);
    expect(bridge.toolNames).toEqual(["memory_read", "memory_append"]);
  });

  it("tools.call 转成 canonical tool.request 并返回 tool.resolve 结果", async () => {
    const bridge = await start(["memory.read"]);
    const reply = await rpc(bridge, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "memory_read", arguments: {} },
    });
    const result = reply["result"] as {
      content: Array<{ type: string; text: string }>;
      isError: boolean;
    };
    expect(result.isError).toBe(false);
    expect(JSON.parse(result.content[0]?.text ?? "null")).toEqual({
      content: "ok",
      tool: "memory.read",
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.["tool_name"]).toBe("memory.read");
    expect(calls[0]?.["session_id"]).toBe("01J00000000000000000000S01");
  });

  it("未暴露的工具返回 isError，未命中 tool.resolve 返回 false", async () => {
    const bridge = await start(["memory.read"]);
    const reply = await rpc(bridge, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "memory_write", arguments: { content: "x" } },
    });
    const result = reply["result"] as { isError: boolean };
    expect(result.isError).toBe(true);
    expect(bridge.resolve("unknown", { ok: true })).toBe(false);
  });
});
