#!/usr/bin/env node
/**
 * 测试夹具：最小 Grok ACP server（NDJSON JSON-RPC over stdio）。
 * 仅模拟测试需要的 initialize/authenticate/session/* 与 permission 回环。
 */
import { appendFileSync } from "node:fs";
import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin });
let nextServerRequest = 1000;
const pendingPermission = new Map();
const LOG = process.env.AETHER_FAKE_ACP_LOG;

function log(entry) {
  if (LOG) appendFileSync(LOG, `${JSON.stringify(entry)}\n`, "utf8");
}

log({ kind: "spawn", grokHome: process.env.GROK_HOME ?? null });

function send(message) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
}

rl.on("line", (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  const id = message.id;
  if (message.method === undefined && id !== undefined) {
    const resolve = pendingPermission.get(id);
    if (resolve) {
      pendingPermission.delete(id);
      log({ kind: "permission", optionId: message.result?.outcome?.optionId ?? null });
      resolve(message.result);
    }
    return;
  }
  switch (message.method) {
    case "initialize":
      send({
        id,
        result: {
          protocolVersion: 1,
          authMethods: [{ id: "xai.api_key" }, { id: "cached_token" }],
        },
      });
      return;
    case "authenticate":
      send({ id, result: { authenticated: true } });
      return;
    case "session/new":
      log({ kind: "session/new", mcpServers: message.params?.mcpServers ?? [] });
      send({ id, result: { sessionId: "sess-1" } });
      return;
    case "session/load":
      send({ id, result: { sessionId: message.params?.sessionId ?? "sess-1" } });
      return;
    case "session/set_mode":
      send({ id, result: {} });
      return;
    case "session/prompt": {
      send({
        method: "session/update",
        params: {
          sessionId: message.params?.sessionId ?? "sess-1",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello" } },
        },
      });
      const permissionId = nextServerRequest++;
      const wait = new Promise((resolve) => pendingPermission.set(permissionId, resolve));
      send({
        id: permissionId,
        method: "session/request_permission",
        params: {
          sessionId: message.params?.sessionId ?? "sess-1",
          toolCall: {
            toolCallId: "tool-1",
            title: "Shell",
            kind: "shell",
            rawInput: { command: "echo hi" },
          },
          options: [
            { optionId: "allow-always", kind: "allow_always" },
            { optionId: "allow-once", kind: "allow_once" },
            { optionId: "reject-once", kind: "reject_once" },
          ],
        },
      });
      void wait.then((result) => {
        send({
          method: "session/update",
          params: {
            sessionId: message.params?.sessionId ?? "sess-1",
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "tool-1",
              title: "Shell",
              kind: "shell",
              status: "completed",
              rawInput: { command: "echo hi" },
              content: { type: "text", text: "hi" },
            },
          },
        });
        send({
          id,
          result: {
            stopReason: "end_turn",
            permissionOption: result?.outcome?.optionId ?? null,
          },
        });
      });
      return;
    }
    case "session/cancel":
      log({ kind: "cancel", sessionId: message.params?.sessionId ?? null });
      if (id !== undefined) send({ id, result: {} });
      setTimeout(() => process.exit(0), 10);
      return;
    default:
      send({ id, error: { code: -32601, message: `unknown method ${message.method}` } });
  }
});
