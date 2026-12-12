import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { GrokAcpClient, type AcpUpdateParams } from "./grok-acp-client";

const FAKE_ACP = fileURLToPath(new URL("./__fixtures__/fake-acp.mjs", import.meta.url));

describe("GrokAcpClient（NDJSON JSON-RPC）", () => {
  it("initialize/authenticate/session 流程 + update/permission 回调", async () => {
    const updates: AcpUpdateParams[] = [];
    const permissions: unknown[] = [];
    const client = new GrokAcpClient({
      bin: process.execPath,
      args: [FAKE_ACP],
      cwd: process.cwd(),
      onUpdate: (params) => updates.push(params),
      onPermissionRequest: (params) => {
        permissions.push(params);
        return { outcome: { outcome: "selected", optionId: "allow-once" } };
      },
    });
    try {
      const init = (await client.request("initialize", { protocolVersion: 1 }, 5_000)) as {
        authMethods?: Array<{ id: string }>;
      };
      expect(init.authMethods?.map((method) => method.id)).toEqual([
        "xai.api_key",
        "cached_token",
      ]);
      await client.request("authenticate", { methodId: "cached_token" }, 5_000);
      const created = (await client.request("session/new", { cwd: process.cwd() }, 5_000)) as {
        sessionId: string;
      };
      expect(created.sessionId).toBe("sess-1");
      const result = (await client.request(
        "session/prompt",
        { sessionId: created.sessionId, prompt: [{ type: "text", text: "hi" }] },
        10_000,
      )) as { permissionOption?: string | null };
      expect(result.permissionOption).toBe("allow-once");
      expect(permissions).toHaveLength(1);
      expect(updates.some((entry) => entry.update?.sessionUpdate === "agent_message_chunk")).toBe(
        true,
      );
      expect(updates.some((entry) => entry.update?.sessionUpdate === "tool_call")).toBe(true);
    } finally {
      await client.close(1_000);
    }
  });

  it("未注册方法返回 AcpError", async () => {
    const client = new GrokAcpClient({
      bin: process.execPath,
      args: [FAKE_ACP],
      cwd: process.cwd(),
      onUpdate: () => {},
      onPermissionRequest: () => ({ outcome: { outcome: "cancelled" } }),
    });
    try {
      await expect(client.request("unknown.method", {}, 5_000)).rejects.toMatchObject({
        code: -32601,
      });
    } finally {
      await client.close(1_000);
    }
  });
});
