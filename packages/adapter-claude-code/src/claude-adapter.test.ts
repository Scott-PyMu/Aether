import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { ClaudeCodeAdapter, type ClaudeAdapterOptions } from "./claude-adapter";
import { thinkingBudgetForDepth, type ClaudeCliConfig } from "./claude-cli";

const FAKE_CLI = fileURLToPath(
  new URL("../../../scripts/test/m2-02/fake-claude/cli.mjs", import.meta.url),
);

interface Frame {
  jsonrpc?: string;
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

class Harness {
  readonly frames: Frame[] = [];
  readonly stderr: string[] = [];
  readonly exits: number[] = [];
  readonly adapter: ClaudeCodeAdapter;
  readonly home: string;
  readonly pidFile: string;

  private readonly pending: string[] = [];
  private wake?: () => void;
  private nextRequestId = 100_000;
  private readonly lines = this.lineStream();

  constructor(options: Partial<ClaudeAdapterOptions> = {}) {
    this.home = mkdtempSync(join(tmpdir(), "fake-claude-"));
    this.pidFile = join(this.home, "pids.txt");
    process.env.FAKE_CLAUDE_HOME = this.home;
    process.env.FAKE_CLAUDE_PID_FILE = this.pidFile;
    const cli: ClaudeCliConfig = {
      bin: process.execPath,
      extraArgs: [FAKE_CLI],
      workspace: process.cwd(),
      tools: "none",
      ...(options.cli ?? {}),
    };
    this.adapter = new ClaudeCodeAdapter({
      lines: this.lines,
      writeLine: async (line) => {
        this.frames.push(JSON.parse(line) as Frame);
      },
      stderr: (line) => {
        this.stderr.push(line);
      },
      exit: (code) => {
        this.exits.push(code);
      },
      cli,
      ...(options.runTimeoutMs !== undefined ? { runTimeoutMs: options.runTimeoutMs } : {}),
      ...(options.credentialClient !== undefined
        ? { credentialClient: options.credentialClient }
        : {}),
    });
  }

  private async *lineStream(): AsyncGenerator<string> {
    for (;;) {
      if (this.pending.length === 0) {
        await new Promise<void>((resolve) => {
          this.wake = resolve;
        });
      }
      while (this.pending.length > 0) {
        yield this.pending.shift()!;
      }
    }
  }

  async start(): Promise<void> {
    void this.adapter.run();
    await this.waitForFrame((frame) => frame.method === "hello", "hello");
  }

  private send(line: string): void {
    this.pending.push(line);
    const wake = this.wake;
    this.wake = undefined;
    wake?.();
  }

  async requestResult(method: string, params: unknown = {}): Promise<Record<string, unknown>> {
    const id = this.nextRequestId++;
    this.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    const frame = await this.waitForFrame((candidate) => candidate.id === id, `response ${method}`);
    if (frame.error) throw new Error(`RPC error ${frame.error.code}: ${frame.error.message}`);
    return frame.result ?? {};
  }

  async requestError(method: string, params: unknown = {}): Promise<Frame> {
    const id = this.nextRequestId++;
    this.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    return this.waitForFrame(
      (candidate) => candidate.id === id && candidate.error !== undefined,
      `error ${method}`,
    );
  }

  events(): Frame[] {
    return this.frames.filter((frame) => frame.method === "event");
  }

  runEvents(runId: string): Frame[] {
    return this.events().filter((frame) => frame.params?.run_id === runId);
  }

  runTypes(runId: string): string[] {
    return this.runEvents(runId).map((frame) => String(frame.params?.type));
  }

  async waitForFrame(predicate: (frame: Frame) => boolean, label = "frame"): Promise<Frame> {
    const deadline = Date.now() + 20_000;
    for (;;) {
      const found = this.frames.find(predicate);
      if (found) return found;
      if (Date.now() > deadline) {
        throw new Error(`等待 ${label} 超时；已收帧=${JSON.stringify(this.frames, null, 2)}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  waitForEvent(type: string, runId?: string): Promise<Frame> {
    return this.waitForFrame(
      (frame) =>
        frame.method === "event" &&
        frame.params?.type === type &&
        (runId === undefined || frame.params.run_id === runId),
      `event ${type}`,
    );
  }

  async waitTerminal(runId: string): Promise<string> {
    const terminal = ["run.completed", "run.failed", "run.cancelled"];
    const deadline = Date.now() + 20_000;
    for (;;) {
      const found = this.runEvents(runId).find((frame) =>
        terminal.includes(String(frame.params?.type)),
      );
      if (found) return String(found.params?.type);
      if (Date.now() > deadline) {
        throw new Error(
          `等待 run 终态超时；序列=${JSON.stringify(this.runTypes(runId))}；stderr=${JSON.stringify(this.stderr)}`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  async createSession(params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    return this.requestResult("session.create", params);
  }

  async sendMessage(sessionId: string, text: string, clientMsgId?: string): Promise<string> {
    const result = await this.requestResult("session.send", {
      session_id: sessionId,
      client_msg_id: clientMsgId ?? `c-${Math.random().toString(36).slice(2)}`,
      text,
    });
    return String(result.run_id);
  }

  lastPid(): number | null {
    try {
      const lines = readFileSync(this.pidFile, "utf8").trim().split(/\r?\n/);
      const value = Number(lines[lines.length - 1]);
      return Number.isFinite(value) ? value : null;
    } catch {
      return null;
    }
  }
}

function pidAlive(pid: number): boolean {
  if (process.platform === "win32") {
    const out = spawnSync("tasklist", ["/FI", `PID eq ${pid}`, "/NH", "/FO", "CSV"], {
      encoding: "utf8",
      windowsHide: true,
    });
    return (out.stdout ?? "").includes(`"${pid}"`);
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitPidGone(pid: number, timeoutMs = 10_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!pidAlive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return !pidAlive(pid);
}

async function waitUntil(predicate: () => boolean, timeoutMs = 10_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return predicate();
}

function payload(frame: Frame | undefined): Record<string, unknown> {
  return (frame?.params?.payload ?? {}) as Record<string, unknown>;
}

interface MockAnthropic {
  server: Server;
  baseUrl: string;
  hits: Array<{ path: string; key: string }>;
}

async function startMockAnthropic(tag: string): Promise<MockAnthropic> {
  const hits: Array<{ path: string; key: string }> = [];
  const server = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      hits.push({
        path: request.url ?? "",
        key: String(request.headers["x-api-key"] ?? ""),
      });
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ tag }));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address() as AddressInfo;
  return { server, baseUrl: `http://127.0.0.1:${address.port}`, hits };
}

async function closeMockAnthropic(server: Server): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

describe("ClaudeCodeAdapter：D6 方法（M2-02 DoD1/DoD2）", () => {
  it("hello + initialize + session.create 生成 UUID native_id；tools.list", { timeout: 30_000 }, async () => {
    const harness = new Harness();
    await harness.start();
    const hello = harness.frames.find((frame) => frame.method === "hello");
    expect(hello?.params?.["protocol"]).toBe("1.0");
    const runtime = hello?.params?.["runtime"] as Record<string, unknown> | undefined;
    expect(runtime?.["name"]).toBe("claude-code");
    expect(runtime?.["capabilities"]).toContain("session.send");

    const initialized = await harness.requestResult("initialize", { config: {} });
    expect(initialized["acknowledged"]).toBe(true);

    const created = await harness.createSession({ title: "t" });
    const nativeId = created["native_id"] as string;
    expect(created["session_id"]).toBe(nativeId);
    expect(created["resumed"]).toBe(false);
    expect(nativeId).toMatch(/^[0-9a-f-]{36}$/i);

    const tools = await harness.requestResult("tools.list", { session_id: nativeId });
    expect((tools["tools"] as unknown[]).length).toBeGreaterThan(0);

    const resolved = await harness.requestResult("permission.resolve", {
      request_id: "r-1",
      decision: "allow",
      scope: "once",
    });
    expect(resolved["resolved"]).toBe(false);
    expect(String(resolved["reason"])).toContain("D9 边界");
  });

  it("sendMessage 流式：ack 快路径 + delta 拼接 = 终稿 + seq 单调", { timeout: 30_000 }, async () => {
    const harness = new Harness();
    await harness.start();
    const { session_id: sessionId } = await harness.createSession();
    const started = Date.now();
    const runId = await harness.sendMessage(String(sessionId), "chat");
    expect(Date.now() - started).toBeLessThan(1000);

    expect(await harness.waitTerminal(runId)).toBe("run.completed");
    const types = harness.runTypes(runId);
    expect(types[0]).toBe("run.started");
    expect(types[types.length - 1]).toBe("run.completed");
    const deltas = harness.runEvents(runId).filter((frame) => frame.params?.type === "message.delta");
    expect(deltas.length).toBeGreaterThan(1);
    const concatenated = deltas
      .map((frame) => payload(frame)["text"] as string)
      .join("");
    const completed = harness
      .runEvents(runId)
      .find((frame) => frame.params?.type === "message.completed");
    const message = payload(completed)["message"] as Record<string, unknown>;
    expect(message["content"]).toBe(concatenated);
    expect(String(message["content"])).toContain("Aether M2-02 fake");

    const seqs = harness.runEvents(runId).map((frame) => Number(frame.params?.seq));
    expect(new Set(seqs).size).toBe(seqs.length);
    expect([...seqs].sort((a, b) => a - b)).toEqual(seqs);
  });

  it("同一 client_msg_id 重发不重复；不同消息可续聊", { timeout: 30_000 }, async () => {
    const harness = new Harness();
    await harness.start();
    const { session_id: sessionId } = await harness.createSession();
    const first = await harness.sendMessage(String(sessionId), "chat", "dup-1");
    const duplicate = await harness.requestResult("session.send", {
      session_id: sessionId,
      client_msg_id: "dup-1",
      text: "chat",
    });
    expect(duplicate["duplicate"]).toBe(true);
    expect(duplicate["run_id"]).toBe(first);
    await harness.waitTerminal(first);

    const second = await harness.sendMessage(String(sessionId), "chat", "dup-2");
    expect(second).not.toBe(first);
    expect(await harness.waitTerminal(second)).toBe("run.completed");
  });

  it("工具调用：正常完成 / 执行失败（附录 B 序列 + tools.list 观察子集）", { timeout: 30_000 }, async () => {
    const harness = new Harness();
    await harness.start();
    const { session_id: sessionId } = await harness.createSession();

    const normalRun = await harness.sendMessage(String(sessionId), "tool:normal");
    expect(await harness.waitTerminal(normalRun)).toBe("run.completed");
    expect(harness.runTypes(normalRun).filter((type) => type.startsWith("tool."))).toEqual([
      "tool.call_started",
      "tool.output_delta",
      "tool.call_completed",
    ]);

    const failedRun = await harness.sendMessage(String(sessionId), "tool:fail");
    expect(await harness.waitTerminal(failedRun)).toBe("run.completed");
    expect(harness.runTypes(failedRun).filter((type) => type.startsWith("tool."))).toEqual([
      "tool.call_started",
      "tool.output_delta",
      "tool.call_failed",
    ]);
    const failed = harness
      .runEvents(failedRun)
      .find((frame) => frame.params?.type === "tool.call_failed");
    const error = payload(failed)["error"] as Record<string, unknown>;
    expect(error["code"]).toBe("tool_execution_failed");
    expect(String(error["message"])).toContain("ENOENT");

    const tools = await harness.requestResult("tools.list", { session_id: sessionId });
    const names = (tools["tools"] as Array<Record<string, unknown>>).map((tool) => tool["name"]);
    expect(names).toContain("Bash");
    expect(names).toContain("Write");
  });

  it("interrupt：5s 内返回；工具收口 + run.cancelled；CLI 进程被回收", { timeout: 40_000 }, async () => {
    const harness = new Harness();
    await harness.start();
    const { session_id: sessionId } = await harness.createSession();
    const runId = await harness.sendMessage(String(sessionId), "tool:slow");
    await harness.waitForEvent("tool.call_started", runId);
    await waitUntil(() => harness.lastPid() !== null);
    const pid = harness.lastPid();
    expect(pid).not.toBeNull();

    const started = Date.now();
    const interrupted = await harness.requestResult("session.interrupt", {
      session_id: sessionId,
    });
    expect(Date.now() - started).toBeLessThan(5000);
    expect(interrupted["interrupted"]).toBe(true);
    expect(await harness.waitTerminal(runId)).toBe("run.cancelled");
    const toolFailed = harness
      .runEvents(runId)
      .find((frame) => frame.params?.type === "tool.call_failed");
    const error = payload(toolFailed)["error"] as Record<string, unknown>;
    expect(error["code"]).toBe("timeout");
    expect(String(error["message"])).toContain("abort");
    expect(await waitPidGone(pid as number)).toBe(true);

    const noActive = await harness.requestResult("session.interrupt", { session_id: sessionId });
    expect(noActive["interrupted"]).toBe(false);
  });

  it("暂停（M7-03/ADR-017）：能力声明 `pause_resume`；session.pause 取消在途 run 且会话保留", { timeout: 40_000 }, async () => {
    const harness = new Harness();
    await harness.start();
    const hello = harness.frames.find((frame) => frame.method === "hello");
    const runtime = hello?.params?.["runtime"] as Record<string, unknown> | undefined;
    expect(runtime?.["capabilities"]).toContain("pause_resume");
    const initialized = await harness.requestResult("initialize", { config: {} });
    expect(initialized["capabilities"] as string[]).toContain("pause_resume");

    const { session_id: sessionId } = await harness.createSession();
    const runId = await harness.sendMessage(String(sessionId), "tool:slow");
    await harness.waitForEvent("tool.call_started", runId);
    const paused = await harness.requestResult("session.pause", { session_id: sessionId });
    expect(paused["paused"]).toBe(true);
    expect(paused["session_id"]).toBe(sessionId);
    expect(paused["cancelled_runs"] as string[]).toContain(runId);

    // 会话与 nativeId 保留：暂停后可继续送消息（Mode R 重放前提）。
    const next = await harness.sendMessage(String(sessionId), "chat");
    expect(await harness.waitTerminal(next)).toBe("run.completed");
  });

  it("异常路径：api 错误 / 无 result / 坏行不健康 / spawn 失败 / 会话与方法的错误码", { timeout: 90_000 }, async () => {
    const harness = new Harness();
    await harness.start();
    const { session_id: sessionId } = await harness.createSession();

    const apiRun = await harness.sendMessage(String(sessionId), "fail:api-error");
    expect(await harness.waitTerminal(apiRun)).toBe("run.failed");
    const apiError = payload(
      harness.runEvents(apiRun).find((frame) => frame.params?.type === "run.failed"),
    )["error"] as Record<string, unknown>;
    expect(apiError["code"]).toBe("api_error");
    expect(String(apiError["message"])).toContain("503");
    expect(apiError["recoverable"]).toBe(true);

    const noResult = await harness.sendMessage(String(sessionId), "fail:no-result");
    expect(await harness.waitTerminal(noResult)).toBe("run.failed");
    const exitError = payload(
      harness.runEvents(noResult).find((frame) => frame.params?.type === "run.failed"),
    )["error"] as Record<string, unknown>;
    expect(exitError["code"]).toBe("cli_exit");
    expect(String(exitError["message"])).toContain("exit=7");

    const badJson = await harness.sendMessage(String(sessionId), "fail:bad-json");
    expect(await harness.waitTerminal(badJson)).toBe("run.failed");
    const unhealthyError = payload(
      harness.runEvents(badJson).find((frame) => frame.params?.type === "run.failed"),
    )["error"] as Record<string, unknown>;
    expect(unhealthyError["code"]).toBe("cli_exit");
    expect(String(unhealthyError["message"])).toContain("20");

    const spawnHarness = new Harness({ cli: { bin: "definitely-missing-claude-binary-xyz" } as ClaudeCliConfig });
    await spawnHarness.start();
    const spawnSession = await spawnHarness.createSession();
    const spawnRun = await spawnHarness.sendMessage(String(spawnSession["session_id"]), "chat");
    expect(await spawnHarness.waitTerminal(spawnRun)).toBe("run.failed");
    const spawnError = payload(
      spawnHarness.runEvents(spawnRun).find((frame) => frame.params?.type === "run.failed"),
    )["error"] as Record<string, unknown>;
    expect(spawnError["code"]).toBe("spawn_failed");

    const missingSession = await harness.requestError("session.send", {
      session_id: "11111111-2222-3333-4444-555555555555",
      client_msg_id: "x",
      text: "chat",
    });
    expect(missingSession.error?.code).toBe(1005);

    const unknown = await harness.requestError("session.listen", {});
    expect(unknown.error?.code).toBe(-32601);

    const disposed = await harness.requestResult("session.dispose", { session_id: sessionId });
    expect(disposed["disposed"]).toBe(true);
    const afterDispose = await harness.requestError("session.send", {
      session_id: sessionId,
      client_msg_id: "after",
      text: "chat",
    });
    expect(afterDispose.error?.code).toBe(1005);
  });

  it("Mode R：跨适配器进程用 native_id 恢复原生会话并续聊", { timeout: 40_000 }, async () => {
    const first = new Harness();
    await first.start();
    const created = await first.createSession();
    const nativeId = String(created["session_id"]);
    const rememberRun = await first.sendMessage(nativeId, "remember:AETHER-M2-02-TOKEN");
    expect(await first.waitTerminal(rememberRun)).toBe("run.completed");
    await first.requestResult("session.dispose", { session_id: nativeId });

    // 模拟适配器进程重启：新实例（无内存会话表），仅凭 native_id 恢复。
    const second = new Harness();
    process.env.FAKE_CLAUDE_HOME = first.home;
    await second.start();
    const resumed = await second.createSession({ native_id: nativeId });
    expect(resumed["resumed"]).toBe(true);
    const recallRun = await second.sendMessage(nativeId, "recall");
    expect(await second.waitTerminal(recallRun)).toBe("run.completed");
    const completed = second
      .runEvents(recallRun)
      .find((frame) => frame.params?.type === "message.completed");
    const message = payload(completed)["message"] as Record<string, unknown>;
    expect(String(message["content"])).toBe("AETHER-M2-02-TOKEN");
  });

  it("native_id 非法 → invalid_params；shutdown 退出码 0", { timeout: 30_000 }, async () => {
    const harness = new Harness();
    await harness.start();
    const invalid = await harness.requestError("session.create", { native_id: "not-a-uuid" });
    expect(invalid.error?.code).toBe(-32602);

    await harness.requestResult("shutdown", {});
    await waitUntil(() => harness.exits.length > 0);
    expect(harness.exits).toContain(0);
  });
});

describe("ClaudeCodeAdapter：思考深度（M3-10 / ADR-010）", () => {
  it("能力声明 + 档位→预算映射（纯函数；越界不注入）", async () => {
    const harness = new Harness();
    await harness.start();
    const hello = harness.frames.find((frame) => frame.method === "hello");
    const runtime = hello?.params?.["runtime"] as Record<string, unknown> | undefined;
    expect(runtime?.["capabilities"]).toContain("thinking_depth");
    const initialized = await harness.requestResult("initialize", { config: {} });
    expect(initialized["capabilities"] as string[]).toContain("thinking_depth");

    expect(thinkingBudgetForDepth(0)).toBe(0);
    expect(thinkingBudgetForDepth(2)).toBe(8192);
    expect(thinkingBudgetForDepth(4)).toBe(32768);
    expect(thinkingBudgetForDepth(5)).toBeUndefined();
    expect(thinkingBudgetForDepth(-1)).toBeUndefined();
    expect(thinkingBudgetForDepth(1.5)).toBeUndefined();
    expect(thinkingBudgetForDepth("高")).toBeUndefined();
  });

  it("会话级 4 注入 32768；本次覆盖 0 注入 0；无声明不注入", { timeout: 40_000 }, async () => {
    const invocationFile = join(mkdtempSync(join(tmpdir(), "fake-claude-think-")), "invocations.jsonl");
    const previous = process.env.FAKE_CLAUDE_INVOCATION_FILE;
    process.env.FAKE_CLAUDE_INVOCATION_FILE = invocationFile;
    try {
      const harness = new Harness();
      await harness.start();
      const created = await harness.createSession({ thinking_depth: 4 });
      const sessionId = String(created["session_id"]);

      // 会话级 4 → 首次 run 注入 32768。
      const first = await harness.sendMessage(sessionId, "chat-1");
      expect(await harness.waitTerminal(first)).toBe("run.completed");
      // 本次覆盖 0 → 注入 0（会话级值不被回写）。
      const second = await harness.requestResult("session.send", {
        session_id: sessionId,
        client_msg_id: "m3-10-override",
        text: "chat-2",
        thinking_depth: 0,
      });
      expect(await harness.waitTerminal(String(second["run_id"]))).toBe("run.completed");

      // 另一会话未声明档位 → 不注入（null）。
      const plain = await harness.createSession();
      const third = await harness.sendMessage(String(plain["session_id"]), "chat-3");
      expect(await harness.waitTerminal(third)).toBe("run.completed");

      const records = readFileSync(invocationFile, "utf8")
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line) as { max_thinking_tokens: string | null });
      expect(records).toHaveLength(3);
      expect(records[0]?.max_thinking_tokens).toBe("32768");
      expect(records[1]?.max_thinking_tokens).toBe("0");
      expect(records[2]?.max_thinking_tokens).toBeNull();
    } finally {
      if (previous === undefined) delete process.env.FAKE_CLAUDE_INVOCATION_FILE;
      else process.env.FAKE_CLAUDE_INVOCATION_FILE = previous;
    }
  });
});

describe("ClaudeCodeAdapter：档位投影与引用注入（M7-06 / ADR-024）", () => {
  it("session.create.permission_mode 投影为 --permission-mode（三档逐条）", { timeout: 60_000 }, async () => {
    const invocationFile = join(mkdtempSync(join(tmpdir(), "fake-claude-m706-")), "invocations.jsonl");
    const previous = process.env.FAKE_CLAUDE_INVOCATION_FILE;
    process.env.FAKE_CLAUDE_INVOCATION_FILE = invocationFile;
    try {
      const harness = new Harness();
      await harness.start();
      const modes: Array<[string, string]> = [
        ["read_only", "plan"],
        ["workspace_write", "acceptEdits"],
        ["danger_full_access", "bypassPermissions"],
      ];
      for (const [mode] of modes) {
        const created = await harness.createSession({ permission_mode: mode });
        const runId = await harness.sendMessage(String(created["session_id"]), "chat");
        expect(await harness.waitTerminal(runId)).toBe("run.completed");
      }
      const records = readFileSync(invocationFile, "utf8")
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line) as { argv: string[] });
      expect(records).toHaveLength(3);
      for (const [index, [mode, expected]] of modes.entries()) {
        const argv = records[index]?.argv ?? [];
        const flag = argv.indexOf("--permission-mode");
        expect(flag, "argv 必须携带 --permission-mode（mode=%s）").toBeGreaterThanOrEqual(0);
        expect(argv[flag + 1], `档位 ${mode} 投影`).toBe(expected);
      }
    } finally {
      if (previous === undefined) delete process.env.FAKE_CLAUDE_INVOCATION_FILE;
      else process.env.FAKE_CLAUDE_INVOCATION_FILE = previous;
    }
  });

  it("session.create.tool_allowlist 投影为 --tools + 空 --mcp-config（T0-1）", { timeout: 60_000 }, async () => {
    const invocationFile = join(mkdtempSync(join(tmpdir(), "fake-claude-t01-")), "invocations.jsonl");
    const previous = process.env.FAKE_CLAUDE_INVOCATION_FILE;
    process.env.FAKE_CLAUDE_INVOCATION_FILE = invocationFile;
    try {
      const harness = new Harness();
      await harness.start();
      const created = await harness.createSession({
        tool_allowlist: ["fs.read", "exec"],
      });
      const runId = await harness.sendMessage(String(created["session_id"]), "chat");
      expect(await harness.waitTerminal(runId)).toBe("run.completed");
      const record = JSON.parse(
        readFileSync(invocationFile, "utf8").trim().split(/\r?\n/)[0] ?? "{}",
      ) as { argv: string[] };
      const toolsFlag = record.argv.indexOf("--tools");
      expect(toolsFlag).toBeGreaterThanOrEqual(0);
      expect(record.argv[toolsFlag + 1]).toBe("Read,Glob,Grep,Bash");
      const mcpFlag = record.argv.indexOf("--mcp-config");
      expect(mcpFlag).toBeGreaterThanOrEqual(0);
      expect(record.argv[mcpFlag + 1]).toMatch(/mcp\.json$/);
    } finally {
      if (previous === undefined) delete process.env.FAKE_CLAUDE_INVOCATION_FILE;
      else process.env.FAKE_CLAUDE_INVOCATION_FILE = previous;
    }
  });

  it("session.create.memory_tools → 原生 MCP 配置 + tool.resolve 回环（T2-3）", { timeout: 60_000 }, async () => {
    const invocationFile = join(mkdtempSync(join(tmpdir(), "fake-claude-mem-")), "invocations.jsonl");
    const previous = process.env.FAKE_CLAUDE_INVOCATION_FILE;
    process.env.FAKE_CLAUDE_INVOCATION_FILE = invocationFile;
    try {
      const harness = new Harness();
      await harness.start();
      const created = await harness.createSession({
        memory_tools: ["memory.read"],
        aether_session_id: "01J00000000000000000000S01",
      });
      const runId = await harness.sendMessage(String(created["session_id"]), "chat");
      expect(await harness.waitTerminal(runId)).toBe("run.completed");
      const record = JSON.parse(
        readFileSync(invocationFile, "utf8").trim().split(/\r?\n/)[0] ?? "{}",
      ) as { argv: string[] };
      const mcpFlag = record.argv.indexOf("--mcp-config");
      expect(mcpFlag).toBeGreaterThanOrEqual(0);
      const mcp = JSON.parse(readFileSync(record.argv[mcpFlag + 1] ?? "", "utf8")) as {
        mcpServers: Record<string, { type?: string; url?: string }>;
      };
      const server = mcp.mcpServers["aether-memory"];
      expect(server?.type).toBe("http");
      expect(server?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp\//);
      const allowedFlag = record.argv.indexOf("--allowedTools");
      expect(allowedFlag).toBeGreaterThanOrEqual(0);
      expect(record.argv[allowedFlag + 1]).toContain("mcp__aether-memory__memory_read");

      const pending = fetch(String(server?.url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "memory_read", arguments: {} },
        }),
      });
      const frame = await harness.waitForFrame(
        (candidate) => candidate.method === "tool.request",
        "tool.request",
      );
      expect(frame.params?.["tool_name"]).toBe("memory.read");
      expect(frame.params?.["session_id"]).toBe("01J00000000000000000000S01");
      await harness.requestResult("tool.resolve", {
        tool_call_id: frame.params?.["tool_call_id"],
        ok: true,
        result: { content: "hello", archive: "", bytes: 5, hash: "h" },
      });
      const reply = (await (await pending).json()) as {
        result: { content: Array<{ text: string }>; isError: boolean };
      };
      expect(reply.result.isError).toBe(false);
      expect(JSON.parse(reply.result.content[0]?.text ?? "null")).toMatchObject({
        content: "hello",
      });
    } finally {
      if (previous === undefined) delete process.env.FAKE_CLAUDE_INVOCATION_FILE;
      else process.env.FAKE_CLAUDE_INVOCATION_FILE = previous;
    }
  });

  it("session.send.references → 提示词前缀引用块（逐字形态）", { timeout: 40_000 }, async () => {
    const invocationFile = join(mkdtempSync(join(tmpdir(), "fake-claude-ref-")), "invocations.jsonl");
    const previous = process.env.FAKE_CLAUDE_INVOCATION_FILE;
    process.env.FAKE_CLAUDE_INVOCATION_FILE = invocationFile;
    try {
      const harness = new Harness();
      await harness.start();
      const created = await harness.createSession();
      const ack = await harness.requestResult("session.send", {
        session_id: String(created["session_id"]),
        client_msg_id: "m7-06-ref-1",
        text: "读一下引用文件",
        references: [
          { path: "/ws/a.txt", kind: "file" },
          { path: "/ws/dir", kind: "directory" },
        ],
      });
      expect(await harness.waitTerminal(String(ack["run_id"]))).toBe("run.completed");
      const records = readFileSync(invocationFile, "utf8")
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line) as { prompt: string });
      expect(records).toHaveLength(1);
      expect(records[0]?.prompt).toBe(
        [
          "<aether-references>",
          "- file: /ws/a.txt",
          "- directory: /ws/dir",
          "以上为随消息附带的文件引用，按需读取",
          "</aether-references>",
          "",
          "读一下引用文件",
        ].join("\n"),
      );
    } finally {
      if (previous === undefined) delete process.env.FAKE_CLAUDE_INVOCATION_FILE;
      else process.env.FAKE_CLAUDE_INVOCATION_FILE = previous;
    }
  });
});

describe("ClaudeCodeAdapter：会话工作区（session.create.workspace）", () => {
  it("工作区根覆盖 CLI cwd；未提供时保持适配器缺省 cwd", { timeout: 60_000 }, async () => {
    const invocationFile = join(
      mkdtempSync(join(tmpdir(), "fake-claude-workspace-")),
      "invocations.jsonl",
    );
    const workspace = mkdtempSync(join(tmpdir(), "aether-claude-ws-"));
    const previous = process.env.FAKE_CLAUDE_INVOCATION_FILE;
    process.env.FAKE_CLAUDE_INVOCATION_FILE = invocationFile;
    try {
      const harness = new Harness();
      await harness.start();
      const scoped = await harness.createSession({ workspace });
      const scopedRun = await harness.sendMessage(String(scoped["session_id"]), "chat-ws");
      expect(await harness.waitTerminal(scopedRun)).toBe("run.completed");

      const plain = await harness.createSession();
      const plainRun = await harness.sendMessage(String(plain["session_id"]), "chat-plain");
      expect(await harness.waitTerminal(plainRun)).toBe("run.completed");

      const records = readFileSync(invocationFile, "utf8")
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line) as { cwd: string });
      expect(records).toHaveLength(2);
      // 会话工作区 → CLI 子进程 cwd（权限档位/工作区写边界同源）。
      expect(realpathSync(records[0]?.cwd ?? "")).toBe(realpathSync(workspace));
      // 未下发 workspace → 适配器 CLI 缺省（进程 cwd）。
      expect(realpathSync(records[1]?.cwd ?? "")).toBe(realpathSync(process.cwd()));
    } finally {
      if (previous === undefined) delete process.env.FAKE_CLAUDE_INVOCATION_FILE;
      else process.env.FAKE_CLAUDE_INVOCATION_FILE = previous;
    }
  });
});

describe("M7-09 系统提示词消费（ADR-026 §2.2-5）", () => {
  it("session.create.system_prompt → CLI --append-system-prompt-file（内容原样；未提供不注入）", {
    timeout: 40_000,
  }, async () => {
    const invocationFile = join(
      mkdtempSync(join(tmpdir(), "fake-claude-system-prompt-")),
      "invocations.jsonl",
    );
    const previous = process.env.FAKE_CLAUDE_INVOCATION_FILE;
    process.env.FAKE_CLAUDE_INVOCATION_FILE = invocationFile;
    const systemPrompt =
      "<!-- aether:preset:01J00000000000000000000P02 -->\n你是资深软件工程师，专注于代码实现。\n\n# 工作区约定（记忆文件注入，优先级低于系统提示）\n来源：AGENTS.md\n\n工作区约定内容";
    try {
      const harness = new Harness();
      await harness.start();
      const created = await harness.createSession({ system_prompt: systemPrompt });
      expect(created["has_system_prompt"]).toBe(true);
      const runId = await harness.sendMessage(String(created["session_id"]), "chat-1");
      expect(await harness.waitTerminal(runId)).toBe("run.completed");

      // 未提供 system_prompt 的会话：不注入该参数。
      const plain = await harness.createSession();
      expect(plain["has_system_prompt"]).toBe(false);
      const plainRun = await harness.sendMessage(String(plain["session_id"]), "chat-2");
      expect(await harness.waitTerminal(plainRun)).toBe("run.completed");

      const records = readFileSync(invocationFile, "utf8")
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line) as { argv: string[] });
      expect(records).toHaveLength(2);
      const argv = records[0]?.argv ?? [];
      const index = argv.indexOf("--append-system-prompt-file");
      expect(index).toBeGreaterThanOrEqual(0);
      const file = argv[index + 1];
      expect(file).toBeTruthy();
      expect(readFileSync(String(file), "utf8")).toBe(systemPrompt);
      expect(records[1]?.argv ?? []).not.toContain("--append-system-prompt-file");
    } finally {
      if (previous === undefined) delete process.env.FAKE_CLAUDE_INVOCATION_FILE;
      else process.env.FAKE_CLAUDE_INVOCATION_FILE = previous;
    }
  });
});

describe("ADR-028 / M7-10: concurrent providers", () => {
  it(
    "两个并发会话按 provider 取不同 base_url/key（本地 mock Anthropic 上游）",
    { timeout: 60_000 },
    async () => {
      const invocationFile = join(
        mkdtempSync(join(tmpdir(), "fake-claude-multi-provider-")),
        "invocations.jsonl",
      );
      const previousFile = process.env.FAKE_CLAUDE_INVOCATION_FILE;
      const previousProbe = process.env.FAKE_CLAUDE_PROVIDER_PROBE;
      process.env.FAKE_CLAUDE_INVOCATION_FILE = invocationFile;
      process.env.FAKE_CLAUDE_PROVIDER_PROBE = "1";
      const providerA = await startMockAnthropic("A");
      const providerB = await startMockAnthropic("B");
      const providerAId = "01J0000000000000000000PA01";
      const providerBId = "01J0000000000000000000PB02";
      const credentials = new Map([
        [
          providerAId,
          {
            base_url: providerA.baseUrl,
            api_key: "test-key-a",
            auth_env: "ANTHROPIC_API_KEY",
          },
        ],
        [
          providerBId,
          {
            base_url: providerB.baseUrl,
            api_key: "test-key-b",
            auth_env: "ANTHROPIC_API_KEY",
          },
        ],
      ]);
      try {
        const harness = new Harness({
          credentialClient: {
            get: async (providerId: string) => {
              // 让两路 onSend 在取凭据阶段也交错，验证不是共享进程级 env。
              await new Promise((resolve) => setTimeout(resolve, 50));
              const credential = credentials.get(providerId);
              if (!credential) throw new Error(`unknown provider ${providerId}`);
              return credential;
            },
          },
        });
        await harness.start();
        const [createdA, createdB] = await Promise.all([
          harness.createSession({ provider_id: providerAId }),
          harness.createSession({ provider_id: providerBId }),
        ]);
        const [runA, runB] = await Promise.all([
          harness.sendMessage(String(createdA["session_id"]), "chat-a"),
          harness.sendMessage(String(createdB["session_id"]), "chat-b"),
        ]);
        const terminals = await Promise.all([
          harness.waitTerminal(runA),
          harness.waitTerminal(runB),
        ]);
        expect(terminals).toEqual(["run.completed", "run.completed"]);
        expect(providerA.hits).toHaveLength(1);
        expect(providerB.hits).toHaveLength(1);
        expect(providerA.hits[0]?.key).toBe("test-key-a");
        expect(providerB.hits[0]?.key).toBe("test-key-b");
        expect(providerA.hits[0]?.path).toBe("/v1/messages");
        expect(providerB.hits[0]?.path).toBe("/v1/messages");

        const records = readFileSync(invocationFile, "utf8")
          .trim()
          .split(/\r?\n/)
          .map(
            (line) =>
              JSON.parse(line) as {
                provider_probe?: { body?: string; base_url?: string } | null;
              },
          );
        expect(records).toHaveLength(2);
        const bodies = records.map((record) => record.provider_probe?.body ?? "");
        expect(bodies.some((body) => body.includes('"tag":"A"'))).toBe(true);
        expect(bodies.some((body) => body.includes('"tag":"B"'))).toBe(true);
        // 两个会话都不得把 broker token 继承给 CLI。
        const raw = JSON.stringify(records);
        expect(raw).not.toContain("AETHER_CREDENTIAL_BROKER");
      } finally {
        if (previousFile === undefined) delete process.env.FAKE_CLAUDE_INVOCATION_FILE;
        else process.env.FAKE_CLAUDE_INVOCATION_FILE = previousFile;
        if (previousProbe === undefined) delete process.env.FAKE_CLAUDE_PROVIDER_PROBE;
        else process.env.FAKE_CLAUDE_PROVIDER_PROBE = previousProbe;
        await closeMockAnthropic(providerA.server);
        await closeMockAnthropic(providerB.server);
      }
    },
  );
});

describe("ADR-028 / M7-10: per-session provider credential", () => {
  it("session.create.provider_id -> broker -> current CLI env", { timeout: 40_000 }, async () => {
    const invocationFile = join(
      mkdtempSync(join(tmpdir(), "fake-claude-provider-")),
      "invocations.jsonl",
    );
    const previous = process.env.FAKE_CLAUDE_INVOCATION_FILE;
    process.env.FAKE_CLAUDE_INVOCATION_FILE = invocationFile;
    const previousBroker = process.env.AETHER_CREDENTIAL_BROKER;
    process.env.AETHER_CREDENTIAL_BROKER = JSON.stringify({
      endpoint: process.platform === "win32" ? "\\\\.\\pipe\\unused" : "/tmp/unused.sock",
      token: "test-token",
    });
    const calls: Array<[string, string]> = [];
    const testKey = "test-provider-key-not-real";
    try {
      const harness = new Harness({
        credentialClient: {
          get: async (providerId: string, protocol: string) => {
            calls.push([providerId, protocol]);
            return {
              base_url: "https://api.deepseek.com/anthropic",
              api_key: testKey,
              auth_env: "ANTHROPIC_API_KEY",
            };
          },
        },
      });
      await harness.start();
      const created = await harness.createSession({
        provider_id: "01J0000000000000000000M710",
      });
      const runId = await harness.sendMessage(String(created["session_id"]), "chat");
      expect(await harness.waitTerminal(runId)).toBe("run.completed");
      expect(calls).toEqual([["01J0000000000000000000M710", "anthropic"]]);

      const records = readFileSync(invocationFile, "utf8")
        .trim()
        .split(/\r?\n/)
        .map(
          (line) =>
            JSON.parse(line) as {
              provider_base_url?: string | null;
              provider_api_key_present?: boolean;
              broker_token_present?: boolean;
            },
        );
      expect(records).toHaveLength(1);
      expect(records[0]?.provider_base_url).toBe("https://api.deepseek.com/anthropic");
      expect(records[0]?.provider_api_key_present).toBe(true);
      // broker token 不能被子 CLI 继承（否则可绕过适配器取任意 provider 凭据）。
      expect(records[0]?.broker_token_present).toBe(false);
      // 密钥只在当前 CLI 子进程 env 中；不得出现在适配器输出/错误日志。
      expect(JSON.stringify(harness.frames)).not.toContain(testKey);
      expect(JSON.stringify(harness.stderr)).not.toContain(testKey);
    } finally {
      if (previous === undefined) delete process.env.FAKE_CLAUDE_INVOCATION_FILE;
      else process.env.FAKE_CLAUDE_INVOCATION_FILE = previous;
      if (previousBroker === undefined) delete process.env.AETHER_CREDENTIAL_BROKER;
      else process.env.AETHER_CREDENTIAL_BROKER = previousBroker;
    }
  });
});
