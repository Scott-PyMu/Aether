import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";

import { GrokBuildAdapter } from "./grok-adapter";

const FAKE_ACP = fileURLToPath(new URL("./__fixtures__/fake-acp.mjs", import.meta.url));

class AsyncQueue {
  private readonly values: string[] = [];
  private readonly waiters: Array<(value: string | undefined) => void> = [];
  private closed = false;

  push(value: string): void {
    if (this.closed) return;
    const waiter = this.waiters.shift();
    if (waiter) waiter(value);
    else this.values.push(value);
  }

  close(): void {
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) waiter(undefined);
  }

  async *lines(): AsyncIterable<string> {
    for (;;) {
      if (this.values.length > 0) {
        yield this.values.shift() as string;
        continue;
      }
      if (this.closed) return;
      const next = await new Promise<string | undefined>((resolve) => {
        this.waiters.push(resolve);
      });
      if (next === undefined) return;
      yield next;
    }
  }
}

function wrapperForFakeGrok(dir: string): string {
  if (process.platform === "win32") {
    const file = join(dir, "fake-grok.cmd");
    writeFileSync(file, `@echo off\r\n"${process.execPath}" "${FAKE_ACP}"\r\n`, "utf8");
    return file;
  }
  const file = join(dir, "fake-grok.sh");
  writeFileSync(file, `#!/bin/sh\nexec "${process.execPath}" "${FAKE_ACP}"\n`, "utf8");
  chmodSync(file, 0o755);
  return file;
}

function waitFor<T>(
  read: () => T | undefined,
  timeoutMs = 8_000,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      const value = read();
      if (value !== undefined) {
        clearInterval(timer);
        resolve(value);
      } else if (Date.now() - started > timeoutMs) {
        clearInterval(timer);
        reject(new Error("等待适配器输出超时"));
      }
    }, 10);
  });
}

describe("GrokBuildAdapter 端到端（假 ACP）", () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      try {
        // Windows 上假 ACP 子进程退出/杀毒扫描可能短暂占用目录；重试并忽略
        // 临时目录清理的 EPERM/EBUSY，避免并行测试把清洁失败误报为用例失败。
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "EPERM" && code !== "EBUSY" && code !== "ENOTEMPTY") throw error;
      }
    }
  });

  it("session.create/send + permission 回环 + 终止事件", async () => {
    const dir = mkdtempSync(join(tmpdir(), "aether-grok-adapter-"));
    tempDirs.push(dir);
    const logPath = join(dir, "fake.log");
    const previousLog = process.env.AETHER_FAKE_ACP_LOG;
    process.env.AETHER_FAKE_ACP_LOG = logPath;
    const bin = wrapperForFakeGrok(dir);
    const queue = new AsyncQueue();
    const messages: Array<Record<string, unknown>> = [];
    const adapter = new GrokBuildAdapter({
      lines: queue.lines(),
      writeLine: async (line) => {
        messages.push(JSON.parse(line) as Record<string, unknown>);
      },
      cli: { bin, workspace: dir },
      sessionStorePath: join(dir, "sessions.json"),
      skipProbe: true,
    });
    const running = adapter.run();
    try {
      await waitFor(() => messages.find((message) => message["method"] === "hello"));
      queue.push(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`);
      await waitFor(() => messages.find((message) => message["id"] === 1));

      queue.push(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "session.create",
          params: { title: "t", model: "auto" },
        })}\n`,
      );
      const created = await waitFor(() =>
        messages.find(
          (message) =>
            message["id"] === 2 &&
            (message["result"] !== undefined || message["error"] !== undefined),
        ),
      );
      const sessionId = (created["result"] as { session_id?: string }).session_id ?? "";
      expect(sessionId.length).toBeGreaterThan(0);

      queue.push(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "session.send",
          params: { session_id: sessionId, text: "hi", client_msg_id: "c1" },
        })}\n`,
      );
      await waitFor(() =>
        messages.find(
          (message) =>
            message["id"] === 3 &&
            (message["result"] !== undefined || message["error"] !== undefined),
        ),
      );
      const permission = await waitFor(() =>
        messages.find((message) => message["method"] === "permission.request"),
      );
      const requestId =
        (permission["params"] as { request_id?: string }).request_id ?? "";
      expect(requestId.length).toBeGreaterThan(0);
      queue.push(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 4,
          method: "permission.resolve",
          params: { request_id: requestId, decision: "once" },
        })}\n`,
      );
      const completed = await waitFor(() =>
        messages.find(
          (message) =>
            message["method"] === "event" &&
            (message["params"] as { type?: string }).type === "message.completed",
        ),
      );
      const payload = (completed["params"] as { payload?: { message?: { content?: string } } })
        .payload;
      expect(payload?.message?.content).toBe("hello");
      const runCompleted = await waitFor(() =>
        messages.find(
          (message) =>
            message["method"] === "event" &&
            (message["params"] as { type?: string }).type === "run.completed",
        ),
      );
      expect(runCompleted).toBeDefined();
      expect(adapter.sessionCount).toBe(1);
      const logLines = readFileSync(logPath, "utf8")
        .trim()
        .split(/\r?\n/)
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as { kind?: string; optionId?: string | null });
      expect(logLines.find((entry) => entry.kind === "permission")?.optionId).toBe("allow-once");

      queue.push(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 5,
          method: "shutdown",
          params: {},
        })}\n`,
      );
      await waitFor(() => messages.find((message) => message["id"] === 5));
    } finally {
      if (previousLog === undefined) delete process.env.AETHER_FAKE_ACP_LOG;
      else process.env.AETHER_FAKE_ACP_LOG = previousLog;
      queue.close();
      await running.catch(() => undefined);
    }
  });

  it("T0-1：tool_allowlist → 会话级 GROK_HOME（config.toml）传给子进程", async () => {
    const dir = mkdtempSync(join(tmpdir(), "aether-grok-t01-"));
    tempDirs.push(dir);
    const sourceHome = join(dir, "source-home");
    mkdirSync(sourceHome, { recursive: true });
    writeFileSync(join(sourceHome, "auth.json"), '{"token":"unit"}', "utf8");
    const previousHome = process.env.GROK_HOME;
    process.env.GROK_HOME = sourceHome;
    const logPath = join(dir, "fake.log");
    const previousLog = process.env.AETHER_FAKE_ACP_LOG;
    process.env.AETHER_FAKE_ACP_LOG = logPath;
    const bin = wrapperForFakeGrok(dir);
    const queue = new AsyncQueue();
    const messages: Array<Record<string, unknown>> = [];
    const adapter = new GrokBuildAdapter({
      lines: queue.lines(),
      writeLine: async (line) => {
        messages.push(JSON.parse(line) as Record<string, unknown>);
      },
      cli: { bin, workspace: dir },
      sessionStorePath: join(dir, "sessions.json"),
      skipProbe: true,
    });
    const running = adapter.run();
    try {
      await waitFor(() => messages.find((message) => message["method"] === "hello"));
      queue.push(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`);
      await waitFor(() => messages.find((message) => message["id"] === 1));
      queue.push(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "session.create",
          params: { title: "t", tool_allowlist: ["fs.read", "exec"] },
        })}\n`,
      );
      const created = await waitFor(() =>
        messages.find(
          (message) =>
            message["id"] === 2 &&
            (message["result"] !== undefined || message["error"] !== undefined),
        ),
      );
      expect(created["error"]).toBeUndefined();
      const sessionId = (created["result"] as Record<string, unknown>)["session_id"] as string;
      queue.push(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "session.send",
          params: { session_id: sessionId, client_msg_id: "t01-1", text: "chat" },
        })}\n`,
      );
      await waitFor(() => messages.find((message) => message["id"] === 3));
      const spawn = await waitFor(() => {
        try {
          return readFileSync(logPath, "utf8")
            .trim()
            .split(/\r?\n/)
            .map((line) => JSON.parse(line) as { kind?: string; grokHome?: string | null })
            .find((entry) => entry.kind === "spawn");
        } catch {
          return undefined;
        }
      });
      expect(spawn.grokHome).toBeTruthy();
      expect(spawn.grokHome).not.toBe(sourceHome);
      const config = readFileSync(join(spawn.grokHome as string, "config.toml"), "utf8");
      expect(config).toContain('allow = ["Read", "Grep", "Bash"]');
      expect(config).toContain('"MCPTool(*)"');
      queue.push(`${JSON.stringify({ jsonrpc: "2.0", id: 4, method: "shutdown", params: {} })}\n`);
      await waitFor(() => messages.find((message) => message["id"] === 4));
    } finally {
      if (previousHome === undefined) delete process.env.GROK_HOME;
      else process.env.GROK_HOME = previousHome;
      if (previousLog === undefined) delete process.env.AETHER_FAKE_ACP_LOG;
      else process.env.AETHER_FAKE_ACP_LOG = previousLog;
      queue.close();
      await running.catch(() => undefined);
    }
  });

  it("T2-3：memory_tools → session/new.mcpServers + 记忆 MCP 回环", async () => {
    const dir = mkdtempSync(join(tmpdir(), "aether-grok-mem-"));
    tempDirs.push(dir);
    const sourceHome = join(dir, "source-home");
    mkdirSync(sourceHome, { recursive: true });
    writeFileSync(join(sourceHome, "auth.json"), '{"token":"unit"}', "utf8");
    const previousHome = process.env.GROK_HOME;
    process.env.GROK_HOME = sourceHome;
    const logPath = join(dir, "fake.log");
    const previousLog = process.env.AETHER_FAKE_ACP_LOG;
    process.env.AETHER_FAKE_ACP_LOG = logPath;
    const bin = wrapperForFakeGrok(dir);
    const queue = new AsyncQueue();
    const messages: Array<Record<string, unknown>> = [];
    const adapter = new GrokBuildAdapter({
      lines: queue.lines(),
      writeLine: async (line) => {
        messages.push(JSON.parse(line) as Record<string, unknown>);
      },
      cli: { bin, workspace: dir },
      sessionStorePath: join(dir, "sessions.json"),
      skipProbe: true,
    });
    const running = adapter.run();
    try {
      await waitFor(() => messages.find((message) => message["method"] === "hello"));
      queue.push(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`);
      await waitFor(() => messages.find((message) => message["id"] === 1));
      queue.push(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "session.create",
          params: {
            title: "t",
            tool_allowlist: ["fs.read"],
            memory_tools: ["memory.read"],
            aether_session_id: "01J00000000000000000000S01",
          },
        })}\n`,
      );
      const created = await waitFor(() =>
        messages.find(
          (message) =>
            message["id"] === 2 &&
            (message["result"] !== undefined || message["error"] !== undefined),
        ),
      );
      expect(created["error"]).toBeUndefined();
      const sessionId = (created["result"] as Record<string, unknown>)["session_id"] as string;
      queue.push(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "session.send",
          params: { session_id: sessionId, client_msg_id: "t23-1", text: "chat" },
        })}\n`,
      );
      await waitFor(() => messages.find((message) => message["id"] === 3));
      const sessionNew = await waitFor(() => {
        try {
          return readFileSync(logPath, "utf8")
            .trim()
            .split(/\r?\n/)
            .map((line) => JSON.parse(line) as Record<string, unknown>)
            .find((entry) => entry["kind"] === "session/new");
        } catch {
          return undefined;
        }
      });
      const servers = sessionNew["mcpServers"] as Array<{ name?: string; url?: string }>;
      expect(servers[0]?.name).toBe("aether-memory");
      expect(servers[0]?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp\//);

      const pending = fetch(String(servers[0]?.url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "memory_read", arguments: {} },
        }),
      });
      const request = await waitFor(() =>
        messages.find((message) => message["method"] === "tool.request"),
      );
      const params = request["params"] as Record<string, unknown>;
      expect(params["tool_name"]).toBe("memory.read");
      expect(params["session_id"]).toBe("01J00000000000000000000S01");
      queue.push(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 5,
          method: "tool.resolve",
          params: {
            tool_call_id: params["tool_call_id"],
            ok: true,
            result: { content: "hello", archive: "", bytes: 5, hash: "h" },
          },
        })}\n`,
      );
      await waitFor(() => messages.find((message) => message["id"] === 5));
      const reply = (await (await pending).json()) as {
        result: { content: Array<{ text: string }>; isError: boolean };
      };
      expect(reply.result.isError).toBe(false);
      expect(JSON.parse(reply.result.content[0]?.text ?? "null")).toMatchObject({
        content: "hello",
      });

      const config = readFileSync(join(dir, "bot-homes", "01J00000000000000000000S01", "config.toml"), "utf8");
      expect(config).toContain('"MCPTool(aether-memory__*)"');
      queue.push(`${JSON.stringify({ jsonrpc: "2.0", id: 4, method: "shutdown", params: {} })}\n`);
      await waitFor(() => messages.find((message) => message["id"] === 4));
    } finally {
      if (previousHome === undefined) delete process.env.GROK_HOME;
      else process.env.GROK_HOME = previousHome;
      if (previousLog === undefined) delete process.env.AETHER_FAKE_ACP_LOG;
      else process.env.AETHER_FAKE_ACP_LOG = previousLog;
      queue.close();
      await running.catch(() => undefined);
    }
  });

  it("deny → reject-once；interrupt 的 session/cancel 使用真实 ACP id", async () => {
    const dir = mkdtempSync(join(tmpdir(), "aether-grok-adapter-"));
    tempDirs.push(dir);
    const logPath = join(dir, "fake.log");
    const previousLog = process.env.AETHER_FAKE_ACP_LOG;
    process.env.AETHER_FAKE_ACP_LOG = logPath;
    const bin = wrapperForFakeGrok(dir);
    const queue = new AsyncQueue();
    const messages: Array<Record<string, unknown>> = [];
    const debug: string[] = [];
    const adapter = new GrokBuildAdapter({
      lines: queue.lines(),
      writeLine: async (line) => {
        messages.push(JSON.parse(line) as Record<string, unknown>);
      },
      stderr: (line) => debug.push(line),
      cli: { bin, workspace: dir },
      sessionStorePath: join(dir, "sessions.json"),
      skipProbe: true,
    });
    const running = adapter.run();
    const readLog = () =>
      readFileSync(logPath, "utf8")
        .trim()
        .split(/\r?\n/)
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as { kind?: string; optionId?: string | null; sessionId?: string });
    try {
      await waitFor(() => messages.find((message) => message["method"] === "hello"));
      queue.push(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`);
      await waitFor(() => messages.find((message) => message["id"] === 1));
      queue.push(
        `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session.create", params: { model: "auto" } })}\n`,
      );
      const created = await waitFor(() =>
        messages.find((message) => message["id"] === 2 && message["result"] !== undefined),
      );
      const sid = (created["result"] as { session_id?: string }).session_id ?? "";
      expect(sid.length).toBeGreaterThan(0);

      queue.push(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "session.send",
          params: { session_id: sid, text: "hi", client_msg_id: "deny-1" },
        })}\n`,
      );
      const permission = await waitFor(() =>
        messages.find((message) => message["method"] === "permission.request"),
      );
      const requestId =
        (permission["params"] as { request_id?: string }).request_id ?? "";
      queue.push(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 4,
          method: "permission.resolve",
          params: { request_id: requestId, decision: "deny" },
        })}\n`,
      );
      await waitFor(() =>
        messages.find(
          (message) =>
            message["method"] === "event" &&
            (message["params"] as { type?: string }).type === "run.completed",
        ),
      );
      expect(readLog().find((entry) => entry.kind === "permission")?.optionId).toBe("reject-once");

      const permissionCount = messages.filter(
        (message) => message["method"] === "permission.request",
      ).length;
      queue.push(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 5,
          method: "session.send",
          params: { session_id: sid, text: "again", client_msg_id: "cancel-1" },
        })}\n`,
      );
      await waitFor(() => messages.find((message) => message["id"] === 5));
      await waitFor(
        () =>
          messages.filter((message) => message["method"] === "permission.request").length >
            permissionCount
            ? messages[messages.length - 1]
            : undefined,
      );
      queue.push(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 6,
          method: "session.interrupt",
          params: { session_id: sid },
        })}\n`,
      );
      await waitFor(() =>
        messages.find(
          (message) =>
            message["method"] === "event" &&
            (message["params"] as { type?: string }).type === "run.cancelled",
        ),
      );
      expect(debug.join("\n")).toContain("acp_session=sess-1");
      expect(readLog().find((entry) => entry.kind === "cancel")?.sessionId).toBe("sess-1");

      queue.push(`${JSON.stringify({ jsonrpc: "2.0", id: 7, method: "shutdown", params: {} })}\n`);
      await waitFor(() => messages.find((message) => message["id"] === 7));
    } finally {
      if (previousLog === undefined) delete process.env.AETHER_FAKE_ACP_LOG;
      else process.env.AETHER_FAKE_ACP_LOG = previousLog;
      queue.close();
      await running.catch(() => undefined);
    }
  }, 15_000);

  it("initialize 后后台预热模型列表并合并并发 models.list 请求", async () => {
    const dir = mkdtempSync(join(tmpdir(), "aether-grok-prewarm-"));
    tempDirs.push(dir);
    const logPath = join(dir, "fake.log");
    const previousLog = process.env.AETHER_FAKE_ACP_LOG;
    process.env.AETHER_FAKE_ACP_LOG = logPath;
    const bin = wrapperForFakeGrok(dir);
    const queue = new AsyncQueue();
    const messages: Array<Record<string, unknown>> = [];
    let modelCalls = 0;
    const adapter = new GrokBuildAdapter({
      lines: queue.lines(),
      writeLine: async (line) => {
        messages.push(JSON.parse(line) as Record<string, unknown>);
      },
      cli: { bin, workspace: dir },
      sessionStorePath: join(dir, "sessions.json"),
      probe: {
        version: async () => "2.0.15",
        auth: async () => ({ state: "authenticated", account: "tester" }),
        systemPromptMode: async () => "prefix",
        detectNoAutoUpdate: async () => false,
        models: async () => {
          modelCalls += 1;
          await new Promise((resolve) => setTimeout(resolve, 40));
          return [{ id: "grok-4", display_name: "Grok 4", default: false }];
        },
      },
    });
    const running = adapter.run();
    try {
      await waitFor(() => messages.find((message) => message["method"] === "hello"));
      queue.push(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`);
      await waitFor(() => messages.find((message) => message["id"] === 1));
      // initialize 返回时连接已开始后台预热；随后并发的 models.list 应共享同一次探测。
      queue.push(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "models.list", params: {} })}\n`);
      queue.push(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "models.list", params: {} })}\n`);
      const second = await waitFor(() =>
        messages.find((message) => message["id"] === 2 && message["result"] !== undefined),
      );
      const third = await waitFor(() =>
        messages.find((message) => message["id"] === 3 && message["result"] !== undefined),
      );
      for (const response of [second, third]) {
        const result = response["result"] as {
          models?: Array<{ id: string }>;
          source?: string;
        };
        expect(result.models?.[0]?.id).toBe("auto");
        expect(result.source).toBe("acp session/new");
      }
      const countSessionNew = () =>
        readFileSync(logPath, "utf8")
          .trim()
          .split(/\r?\n/)
          .filter((line) => line.length > 0)
          .map((line) => JSON.parse(line) as { kind?: string })
          .filter((entry) => entry.kind === "session/new").length;
      expect(countSessionNew()).toBe(1);
      expect(modelCalls).toBe(0);

      // 缓存命中：后续 models.list 不再拉起 CLI 探测。
      queue.push(`${JSON.stringify({ jsonrpc: "2.0", id: 4, method: "models.list", params: {} })}\n`);
      const fourth = await waitFor(() =>
        messages.find((message) => message["id"] === 4 && message["result"] !== undefined),
      );
      expect(
        (fourth["result"] as { models?: Array<{ id: string }> }).models?.[0]?.id,
      ).toBe("auto");
      expect(countSessionNew()).toBe(1);

      // 过期缓存：立即返回旧清单并后台刷新，不阻塞选择模型。
      const realNow = Date.now;
      const nowSpy = vi
        .spyOn(Date, "now")
        .mockImplementation(() => realNow() + 301_000);
      try {
        queue.push(`${JSON.stringify({ jsonrpc: "2.0", id: 5, method: "models.list", params: {} })}\n`);
        const stale = await waitFor(() =>
          messages.find((message) => message["id"] === 5 && message["result"] !== undefined),
        );
        expect(
          (stale["result"] as { models?: Array<{ id: string }> }).models?.[0]?.id,
        ).toBe("auto");
        await waitFor(() => (countSessionNew() >= 2 ? true : undefined));
        await new Promise((resolve) => setTimeout(resolve, 100));
      } finally {
        nowSpy.mockRestore();
      }

      queue.push(`${JSON.stringify({ jsonrpc: "2.0", id: 6, method: "shutdown", params: {} })}\n`);
      await waitFor(() => messages.find((message) => message["id"] === 6));
    } finally {
      if (previousLog === undefined) delete process.env.AETHER_FAKE_ACP_LOG;
      else process.env.AETHER_FAKE_ACP_LOG = previousLog;
      queue.close();
      await running.catch(() => undefined);
    }
  }, 20_000);
});
