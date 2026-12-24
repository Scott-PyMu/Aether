import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  CodexAdapter,
  reasoningForThinkingDepth,
  SYSTEM_PROMPT_FALLBACK_HEADER,
  type CodexAdapterOptions,
} from "./codex-adapter";
import { developerInstructionsLimit, type CodexCliConfig } from "./codex-cli";

const FAKE_CLI = fileURLToPath(
  new URL("../../../scripts/test/m2-11/fake-codex/cli.mjs", import.meta.url),
);

interface Frame {
  jsonrpc?: string;
  id?: number | string;
  method?: string;
  params?: Record<string, unknown> & { type?: string; run_id?: string };
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

class Harness {
  readonly frames: Frame[] = [];
  readonly stderr: string[] = [];
  readonly adapter: CodexAdapter;
  readonly home: string;
  readonly stateDir: string;
  readonly pidFile: string;

  private readonly pending: string[] = [];
  private wake?: () => void;
  private readonly lines = this.lineStream();

  constructor(options: Partial<CodexAdapterOptions> = {}, home?: string) {
    this.home = home ?? mkdtempSync(join(tmpdir(), "fake-codex-"));
    this.stateDir = join(this.home, "aether-bridge");
    this.pidFile = join(this.home, "pids.txt");
    process.env.CODEX_HOME = this.home;
    process.env.FAKE_CODEX_PID_FILE = this.pidFile;
    const cli: CodexCliConfig = {
      bin: process.execPath,
      extraArgs: [FAKE_CLI],
      home: this.home,
      workspace: process.cwd(),
      sandbox: "read-only",
      reasoning: "low",
      ...(options.cli ?? {}),
    };
    this.adapter = new CodexAdapter({
      lines: this.lines,
      writeLine: async (line) => {
        this.frames.push(JSON.parse(line) as Frame);
      },
      stderr: (line) => {
        this.stderr.push(line);
      },
      exit: () => {},
      cli,
      stateDir: this.stateDir,
      ...(options.runTimeoutMs !== undefined ? { runTimeoutMs: options.runTimeoutMs } : {}),
      ...(options.credentialClient !== undefined
        ? { credentialClient: options.credentialClient }
        : {}),
      ...(options.sessionHomesDir !== undefined
        ? { sessionHomesDir: options.sessionHomesDir }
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

  private sendRaw(line: string): void {
    this.pending.push(line);
    const wake = this.wake;
    this.wake = undefined;
    wake?.();
  }

  async requestResult(method: string, params: unknown = {}): Promise<Record<string, unknown>> {
    const id = 100_000 + this.frames.filter((frame) => frame.id !== undefined).length;
    this.sendRaw(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    const frame = await this.waitForFrame((candidate) => candidate.id === id, `response ${method}`);
    if (frame.error) throw new Error(`RPC error ${frame.error.code}: ${frame.error.message}`);
    return frame.result ?? {};
  }

  async requestError(method: string, params: unknown = {}): Promise<Frame> {
    const id = 200_000 + this.frames.filter((frame) => frame.id !== undefined).length;
    this.sendRaw(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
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

  payload(frame: Frame | undefined): Record<string, unknown> {
    return (frame?.params?.payload ?? {}) as Record<string, unknown>;
  }

  async waitPid(): Promise<number> {
    const deadline = Date.now() + 10_000;
    for (;;) {
      const pid = this.lastPid();
      if (pid !== null) return pid;
      if (Date.now() > deadline) throw new Error("等待夹具 pid-file 超时");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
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
        throw new Error(`等待 run ${runId} 终态超时；事件=${JSON.stringify(this.runTypes(runId))}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  lastPid(): number | null {
    try {
      const lines = readFileSync(this.pidFile, "utf8").trim().split(/\r?\n/);
      const last = lines[lines.length - 1];
      return last ? Number(last) : null;
    } catch {
      return null;
    }
  }
}

async function createSession(harness: Harness, nativeId?: string): Promise<Record<string, unknown>> {
  return harness.requestResult("session.create", nativeId ? { native_id: nativeId } : {});
}

async function send(harness: Harness, sessionId: string, text: string, clientMsgId: string) {
  return harness.requestResult("session.send", {
    session_id: sessionId,
    client_msg_id: clientMsgId,
    text,
  });
}

describe("CodexAdapter（D6 方法实现）", () => {
  it("initialize / health.ping / shutdown 基础面", async () => {
    const harness = new Harness();
    await harness.start();
    const initialized = await harness.requestResult("initialize", {});
    expect(initialized.acknowledged).toBe(true);
    const pong = await harness.requestResult("health.ping");
    expect(pong.status).toBe("ok");
    const shutdown = await harness.requestResult("shutdown");
    expect(shutdown.ok).toBe(true);
  });

  it("session.create 返回 ULID 别名并支持缺省/覆盖模型", async () => {
    const harness = new Harness();
    await harness.start();
    const session = await createSession(harness);
    expect(String(session.session_id)).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(session.native_id).toBe(session.session_id);
    expect(session.resumed).toBe(false);
    const bad = await harness.requestError("session.create", { native_id: "not-a-ulid" });
    expect(bad.error?.code).toBe(-32602);
  });

  it("session.create.memory_tools → 原生 MCP 配置 + tool.resolve 回环（T2-3）", { timeout: 40_000 }, async () => {
    const invocationFile = join(mkdtempSync(join(tmpdir(), "fake-codex-mem-")), "invocations.jsonl");
    const previous = process.env.FAKE_CODEX_INVOCATION_FILE;
    process.env.FAKE_CODEX_INVOCATION_FILE = invocationFile;
    try {
      const harness = new Harness();
      await harness.start();
      const created = await harness.requestResult("session.create", {
        memory_tools: ["memory.read"],
        aether_session_id: "01J00000000000000000000S01",
      });
      const runId = String(
        (await send(harness, String(created.session_id), "chat", "t23-1")).run_id,
      );
      expect(await harness.waitTerminal(runId)).toBe("run.completed");
      const record = JSON.parse(
        readFileSync(invocationFile, "utf8").trim().split(/\r?\n/)[0] ?? "{}",
      ) as { argv: string[] };
      const override = record.argv.find((arg) =>
        arg.startsWith("mcp_servers.aether-memory.url="),
      );
      expect(override).toBeTruthy();
      const url = JSON.parse(override?.slice("mcp_servers.aether-memory.url=".length) ?? '""');
      expect(String(url)).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp\//);

      const pending = fetch(String(url), {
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
      if (previous === undefined) delete process.env.FAKE_CODEX_INVOCATION_FILE;
      else process.env.FAKE_CODEX_INVOCATION_FILE = previous;
    }
  });

  it("流式 run：deltas 拼接等于 message.completed，含 usage", async () => {
    const harness = new Harness();
    await harness.start();
    const session = await createSession(harness);
    const ack = await send(harness, String(session.session_id), "chat", "m-codex-1");
    expect(ack.accepted).toBe(true);
    const runId = String(ack.run_id);
    expect(await harness.waitTerminal(runId)).toBe("run.completed");
    const types = harness.runTypes(runId);
    expect(types[0]).toBe("run.started");
    expect(types.filter((type) => type === "message.delta").length).toBeGreaterThan(0);

    const completed = harness.runEvents(runId).find(
      (frame) => frame.params?.type === "message.completed",
    );
    const message = harness.payload(completed)["message"] as Record<string, unknown>;
    const deltas = harness
      .runEvents(runId)
      .filter((frame) => frame.params?.type === "message.delta")
      .map((frame) => String(harness.payload(frame)["text"]))
      .join("");
    expect(message.content).toBe(deltas);
    expect(deltas).toContain("Aether M2-11 fake codex baseline");
    expect(harness.payload(completed)["usage"]).toMatchObject({
      input_tokens: 12,
      output_tokens: 34,
    });
  });

  it("stream:multi：item.updated 增量去重后拼接一致", async () => {
    const harness = new Harness();
    await harness.start();
    const session = await createSession(harness);
    const ack = await send(harness, String(session.session_id), "stream:multi", "m-codex-multi");
    const runId = String(ack.run_id);
    expect(await harness.waitTerminal(runId)).toBe("run.completed");
    const texts = harness
      .runEvents(runId)
      .filter((frame) => frame.params?.type === "message.delta")
      .map((frame) => String(harness.payload(frame)["text"]));
    expect(texts).toEqual(["part one", "part two"]);
    const completed = harness.runEvents(runId).find(
      (frame) => frame.params?.type === "message.completed",
    );
    const message = harness.payload(completed)["message"] as Record<string, unknown>;
    expect(message.content).toBe("part onepart two");
  });

  it("工具调用：正常完成与失败分别映射附录 B 事件", async () => {
    const harness = new Harness();
    await harness.start();
    const session = await createSession(harness);

    const normal = await send(harness, String(session.session_id), "tool:normal", "m-codex-tool-1");
    const normalId = String(normal.run_id);
    expect(await harness.waitTerminal(normalId)).toBe("run.completed");
    const normalTools = harness
      .runTypes(normalId)
      .filter((type) => type.startsWith("tool."));
    expect(normalTools).toEqual([
      "tool.call_started",
      "tool.output_delta",
      "tool.call_completed",
    ]);

    const failed = await send(harness, String(session.session_id), "tool:fail", "m-codex-tool-2");
    const failedId = String(failed.run_id);
    expect(await harness.waitTerminal(failedId)).toBe("run.completed");
    const failedEvent = harness
      .runEvents(failedId)
      .find((frame) => frame.params?.type === "tool.call_failed");
    const error = harness.payload(failedEvent)["error"] as Record<string, unknown>;
    expect(error.code).toBe("tool_execution_failed");
    expect(String(error.message)).toContain("failed");
    const tools = await harness.requestResult("tools.list", {
      session_id: session.session_id,
    });
    const names = (tools.tools as Array<{ name: string }>).map((tool) => tool.name);
    expect(names).toContain("command_execution");
    expect(names).toContain("file_change");
  });

  it("异常路径：turn.failed / 无终态退出 / 连续坏行", async () => {
    const harness = new Harness();
    await harness.start();
    const session = await createSession(harness);

    const turnFail = await send(harness, String(session.session_id), "fail:turn", "m-codex-f1");
    expect(await harness.waitTerminal(String(turnFail.run_id))).toBe("run.failed");
    const turnEvent = harness
      .runEvents(String(turnFail.run_id))
      .find((frame) => frame.params?.type === "run.failed");
    expect((harness.payload(turnEvent)["error"] as Record<string, unknown>).code).toBe(
      "turn_failed",
    );

    const orphan = await send(harness, String(session.session_id), "fail:no-terminal", "m-codex-f2");
    expect(await harness.waitTerminal(String(orphan.run_id))).toBe("run.failed");
    const orphanEvent = harness
      .runEvents(String(orphan.run_id))
      .find((frame) => frame.params?.type === "run.failed");
    expect((harness.payload(orphanEvent)["error"] as Record<string, unknown>).code).toBe(
      "cli_exit",
    );
    expect(
      String((harness.payload(orphanEvent)["error"] as Record<string, unknown>).message),
    ).toContain("exit=7");

    const unhealthy = await send(harness, String(session.session_id), "fail:bad-json", "m-codex-f3");
    expect(await harness.waitTerminal(String(unhealthy.run_id))).toBe("run.failed");
    const unhealthyEvent = harness
      .runEvents(String(unhealthy.run_id))
      .find((frame) => frame.params?.type === "run.failed");
    expect(
      String((harness.payload(unhealthyEvent)["error"] as Record<string, unknown>).message),
    ).toContain("20");
  }, 30_000);

  it("interrupt：run.cancelled + CLI 进程树回收", async () => {
    const harness = new Harness();
    await harness.start();
    const session = await createSession(harness);
    const ack = await send(harness, String(session.session_id), "slow", "m-codex-slow");
    await harness.waitForFrame(
      (frame) => frame.params?.type === "run.started" && frame.params?.run_id === ack.run_id,
      "run.started",
    );
    const pid = await harness.waitPid();
    expect(pid).toBeGreaterThan(0);
    const interrupted = await harness.requestResult("session.interrupt", {
      session_id: session.session_id,
    });
    expect(interrupted.interrupted).toBe(true);
    expect(await harness.waitTerminal(String(ack.run_id))).toBe("run.cancelled");
    const again = await harness.requestResult("session.interrupt", {
      session_id: session.session_id,
    });
    expect(again.interrupted).toBe(false);
  });

  it("暂停（M7-03/ADR-017）：能力声明 `pause_resume`；session.pause 取消在途 run 且会话保留", async () => {
    const harness = new Harness();
    await harness.start();
    const hello = harness.frames.find((frame) => frame.method === "hello");
    const runtime = hello?.params?.["runtime"] as Record<string, unknown> | undefined;
    expect(runtime?.["capabilities"]).toContain("pause_resume");
    const initialized = await harness.requestResult("initialize", { config: {} });
    expect(initialized["capabilities"] as string[]).toContain("pause_resume");

    const session = await createSession(harness);
    const ack = await send(harness, String(session.session_id), "slow", "m-codex-pause");
    await harness.waitForFrame(
      (frame) => frame.params?.type === "run.started" && frame.params?.run_id === ack.run_id,
      "run.started",
    );
    const paused = await harness.requestResult("session.pause", {
      session_id: session.session_id,
    });
    expect(paused["paused"]).toBe(true);
    expect(paused["session_id"]).toBe(session.session_id);
    expect(paused["cancelled_runs"] as string[]).toContain(ack.run_id);

    // 会话与别名映射保留：暂停后可继续送消息（Mode R 重放前提）。
    const next = await send(harness, String(session.session_id), "chat", "m-codex-pause-next");
    expect(await harness.waitTerminal(String(next.run_id))).toBe("run.completed");
  });

  it("幂等（client_msg_id）与 dispose 后拒绝", async () => {
    const harness = new Harness();
    await harness.start();
    const session = await createSession(harness);
    const first = await send(harness, String(session.session_id), "chat", "m-codex-dup");
    const duplicate = await send(harness, String(session.session_id), "chat", "m-codex-dup");
    expect(duplicate.duplicate).toBe(true);
    expect(duplicate.run_id).toBe(first.run_id);
    await harness.waitTerminal(String(first.run_id));

    const disposed = await harness.requestResult("session.dispose", {
      session_id: session.session_id,
    });
    expect(disposed.disposed).toBe(true);
    const after = await harness.requestError("session.send", {
      session_id: session.session_id,
      client_msg_id: "m-codex-after",
      text: "chat",
    });
    expect(after.error?.code).toBe(1005);
  });

  it("permission.resolve 声明 D9 边界（不伪造回环）", async () => {
    const harness = new Harness();
    await harness.start();
    const resolved = await harness.requestResult("permission.resolve", {
      request_id: "req-1",
      decision: "allow",
    });
    expect(resolved.resolved).toBe(false);
    expect(String(resolved.reason)).toContain("D9 边界");
  });

  it("Mode R：别名映射跨适配器进程恢复（exec resume）", async () => {
    const home = mkdtempSync(join(tmpdir(), "fake-codex-mode-r-"));
    const first = new Harness({}, home);
    await first.start();
    const session = await createSession(first);
    const nativeId = String(session.native_id);
    const remember = await send(first, String(session.session_id), "remember:AETHER-CODEX-TOKEN", "m-codex-r1");
    expect(await first.waitTerminal(String(remember.run_id))).toBe("run.completed");

    // 模拟适配器进程重启：同一 CODEX_HOME/stateDir 新建适配器。
    const second = new Harness({}, home);
    await second.start();
    const resumed = await createSession(second, nativeId);
    expect(resumed.resumed).toBe(true);
    expect(resumed.session_id).toBe(nativeId);
    const recall = await send(second, nativeId, "recall", "m-codex-r2");
    expect(await second.waitTerminal(String(recall.run_id))).toBe("run.completed");
    const completed = second
      .runEvents(String(recall.run_id))
      .find((frame) => frame.params?.type === "message.completed");
    const message = second.payload(completed)["message"] as Record<string, unknown>;
    expect(message.content).toBe("AETHER-CODEX-TOKEN");
  });
});

describe("CodexSessionStore", () => {
  it("损坏状态文件按空映射继续（诊断可见）", async () => {
    const home = mkdtempSync(join(tmpdir(), "fake-codex-store-"));
    const stateDir = join(home, "aether-bridge");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, "sessions.json"), "{ 不是 JSON", "utf8");
    const harness = new Harness({}, home);
    await harness.start();
    const session = await createSession(harness);
    expect(session.resumed).toBe(false);
    expect(harness.stderr.some((line) => line.includes("别名映射加载失败"))).toBe(true);
  });
});

describe("CodexAdapter：思考深度（M3-10 / ADR-010）", () => {
  it("能力声明 + 档位→reasoning effort 映射（纯函数；越界不覆盖）", async () => {
    const harness = new Harness();
    await harness.start();
    const hello = harness.frames.find((frame) => frame.method === "hello");
    const runtime = hello?.params?.["runtime"] as Record<string, unknown> | undefined;
    expect(runtime?.["capabilities"]).toContain("thinking_depth");
    const initialized = await harness.requestResult("initialize", {});
    expect(initialized["capabilities"] as string[]).toContain("thinking_depth");

    expect(reasoningForThinkingDepth(0)).toBe("minimal");
    expect(reasoningForThinkingDepth(1)).toBe("low");
    expect(reasoningForThinkingDepth(2)).toBe("medium");
    expect(reasoningForThinkingDepth(3)).toBe("high");
    expect(reasoningForThinkingDepth(4)).toBe("high");
    expect(reasoningForThinkingDepth(5)).toBeUndefined();
    expect(reasoningForThinkingDepth("高")).toBeUndefined();
  });

  it("会话级 2 → medium；覆盖 0 → minimal；未声明 → CLI 默认 low", { timeout: 40_000 }, async () => {
    const invocationFile = join(mkdtempSync(join(tmpdir(), "fake-codex-think-")), "invocations.jsonl");
    const previous = process.env.FAKE_CODEX_INVOCATION_FILE;
    process.env.FAKE_CODEX_INVOCATION_FILE = invocationFile;
    try {
      const harness = new Harness();
      await harness.start();
      const session = await harness.requestResult("session.create", { thinking_depth: 2 });
      const sessionId = String(session.session_id);

      const first = await send(harness, sessionId, "chat-1", "m3-10-c1");
      expect(await harness.waitTerminal(String(first.run_id))).toBe("run.completed");
      const second = await harness.requestResult("session.send", {
        session_id: sessionId,
        client_msg_id: "m3-10-c2",
        text: "chat-2",
        thinking_depth: 0,
      });
      expect(await harness.waitTerminal(String(second["run_id"]))).toBe("run.completed");

      const plain = await createSession(harness);
      const third = await send(harness, String(plain.session_id), "chat-3", "m3-10-c3");
      expect(await harness.waitTerminal(String(third.run_id))).toBe("run.completed");

      const records = readFileSync(invocationFile, "utf8")
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line) as { argv: string[] });
      expect(records).toHaveLength(3);
      expect(records[0]?.argv).toContain("model_reasoning_effort=medium");
      expect(records[1]?.argv).toContain("model_reasoning_effort=minimal");
      expect(records[2]?.argv).toContain("model_reasoning_effort=low");
    } finally {
      if (previous === undefined) delete process.env.FAKE_CODEX_INVOCATION_FILE;
      else process.env.FAKE_CODEX_INVOCATION_FILE = previous;
    }
  });
});

describe("CodexAdapter：档位投影、引用注入与供应商消费映射（M7-06 / ADR-024）", () => {
  it("session.create.permission_mode → --sandbox / resume -c sandbox_mode（逐档）", { timeout: 60_000 }, async () => {
    const invocationFile = join(mkdtempSync(join(tmpdir(), "fake-codex-m706-")), "invocations.jsonl");
    const previous = process.env.FAKE_CODEX_INVOCATION_FILE;
    process.env.FAKE_CODEX_INVOCATION_FILE = invocationFile;
    try {
      const harness = new Harness();
      await harness.start();
      const cases: Array<[string, string]> = [
        ["read_only", "read-only"],
        ["workspace_write", "workspace-write"],
        ["danger_full_access", "danger-full-access"],
      ];
      for (const [mode] of cases) {
        const session = await harness.requestResult("session.create", { permission_mode: mode });
        const ack = await send(harness, String(session.session_id), "chat", `m7-06-${mode}`);
        expect(await harness.waitTerminal(String(ack.run_id))).toBe("run.completed");
      }
      const records = readFileSync(invocationFile, "utf8")
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line) as { argv: string[] });
      expect(records).toHaveLength(3);
      for (const [index, [mode, expected]] of cases.entries()) {
        const argv = records[index]?.argv ?? [];
        if (mode === "workspace_write") {
          expect(argv, `workspace_write 应使用非交互自动审查`).toContain("--approve-for-me");
          expect(argv).not.toContain("--sandbox");
          expect(argv).not.toContain("--sandbox=workspace-write");
        } else {
          const flag = argv.indexOf("--sandbox");
          expect(flag, `--sandbox 缺失（mode=${mode}）`).toBeGreaterThanOrEqual(0);
          expect(argv[flag + 1], `档位 ${mode} 投影`).toBe(expected);
        }
      }
    } finally {
      if (previous === undefined) delete process.env.FAKE_CODEX_INVOCATION_FILE;
      else process.env.FAKE_CODEX_INVOCATION_FILE = previous;
    }
  });

  it("session.send.references → 提示词前缀引用块（逐字形态）", { timeout: 40_000 }, async () => {
    const invocationFile = join(mkdtempSync(join(tmpdir(), "fake-codex-ref-")), "invocations.jsonl");
    const previous = process.env.FAKE_CODEX_INVOCATION_FILE;
    process.env.FAKE_CODEX_INVOCATION_FILE = invocationFile;
    try {
      const harness = new Harness();
      await harness.start();
      const session = await createSession(harness);
      const ack = await harness.requestResult("session.send", {
        session_id: String(session.session_id),
        client_msg_id: "m7-06-ref-1",
        text: "读一下引用文件",
        references: [{ path: "C:\\ws\\a.txt", kind: "file" }],
      });
      expect(await harness.waitTerminal(String(ack["run_id"]))).toBe("run.completed");
      const records = readFileSync(invocationFile, "utf8")
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line) as { prompt: string });
      expect(records[0]?.prompt.trimEnd()).toBe(
        [
          "<aether-references>",
          "- file: C:\\ws\\a.txt",
          "以上为随消息附带的文件引用，按需读取",
          "</aether-references>",
          "",
          "读一下引用文件",
        ].join("\n"),
      );
    } finally {
      if (previous === undefined) delete process.env.FAKE_CODEX_INVOCATION_FILE;
      else process.env.FAKE_CODEX_INVOCATION_FILE = previous;
    }
  });

  it("供应商消费映射 env → initialize 物化隔离 config.toml（幂等；不含密钥值）", { timeout: 30_000 }, async () => {
    const home = mkdtempSync(join(tmpdir(), "fake-codex-provider-"));
    const previous = {
      base: process.env.AETHER_PROVIDER_BASE_URL,
      id: process.env.AETHER_PROVIDER_ID,
      key: process.env.AETHER_PROVIDER_ENV_KEY,
    };
    process.env.AETHER_PROVIDER_BASE_URL = "https://gateway.example.com/v1";
    process.env.AETHER_PROVIDER_ID = "01J00000000000000000000P01";
    process.env.AETHER_PROVIDER_ENV_KEY = "OPENAI_API_KEY";
    try {
      const harness = new Harness({}, home);
      await harness.start();
      await harness.requestResult("initialize", {});
      const configPath = join(home, "config.toml");
      const text = readFileSync(configPath, "utf8");
      expect(text).toContain('model_provider = "01J00000000000000000000P01"');
      expect(text).toContain('base_url = "https://gateway.example.com/v1"');
      expect(text).toContain('env_key = "OPENAI_API_KEY"');
      expect(text).not.toContain("sk-");
      // 重复 initialize 幂等（同标记覆盖）。
      await harness.requestResult("initialize", {});
      expect(readFileSync(configPath, "utf8")).toBe(text);
    } finally {
      if (previous.base === undefined) delete process.env.AETHER_PROVIDER_BASE_URL;
      else process.env.AETHER_PROVIDER_BASE_URL = previous.base;
      if (previous.id === undefined) delete process.env.AETHER_PROVIDER_ID;
      else process.env.AETHER_PROVIDER_ID = previous.id;
      if (previous.key === undefined) delete process.env.AETHER_PROVIDER_ENV_KEY;
      else process.env.AETHER_PROVIDER_ENV_KEY = previous.key;
    }
  });
});

describe("CodexAdapter：会话工作区（session.create.workspace）", () => {
  it("工作区根覆盖 --cd 与 CLI cwd（含 resume）；未提供时保持适配器缺省", { timeout: 60_000 }, async () => {
    const invocationFile = join(
      mkdtempSync(join(tmpdir(), "fake-codex-workspace-")),
      "invocations.jsonl",
    );
    const workspace = mkdtempSync(join(tmpdir(), "aether-codex-ws-"));
    const previous = process.env.FAKE_CODEX_INVOCATION_FILE;
    process.env.FAKE_CODEX_INVOCATION_FILE = invocationFile;
    try {
      const harness = new Harness();
      await harness.start();
      const scoped = await harness.requestResult("session.create", { workspace });
      const first = await send(harness, String(scoped.session_id), "chat-1", "ws-1");
      expect(await harness.waitTerminal(String(first.run_id))).toBe("run.completed");
      // 第二轮走 `exec resume`：不再携带 `--cd`，进程 cwd 必须仍为会话工作区。
      const second = await send(harness, String(scoped.session_id), "chat-2", "ws-2");
      expect(await harness.waitTerminal(String(second.run_id))).toBe("run.completed");

      const plain = await createSession(harness);
      const plainRun = await send(harness, String(plain.session_id), "chat-plain", "ws-plain");
      expect(await harness.waitTerminal(String(plainRun.run_id))).toBe("run.completed");

      const records = readFileSync(invocationFile, "utf8")
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line) as { argv: string[]; cwd: string });
      expect(records).toHaveLength(3);
      // 新会话：`--cd <workspace>` 与进程 cwd 同步。
      const cdFlag = records[0]?.argv.indexOf("--cd") ?? -1;
      expect(cdFlag).toBeGreaterThanOrEqual(0);
      expect(realpathSync(records[0]?.argv[cdFlag + 1] ?? "")).toBe(realpathSync(workspace));
      expect(realpathSync(records[0]?.cwd ?? "")).toBe(realpathSync(workspace));
      // resume：argv 无 `--cd`，但进程 cwd 仍为会话工作区。
      expect(records[1]?.argv).toContain("resume");
      expect(records[1]?.argv).not.toContain("--cd");
      expect(realpathSync(records[1]?.cwd ?? "")).toBe(realpathSync(workspace));
      // 未下发 workspace → 适配器 CLI 缺省（进程 cwd）。
      expect(realpathSync(records[2]?.cwd ?? "")).toBe(realpathSync(process.cwd()));
    } finally {
      if (previous === undefined) delete process.env.FAKE_CODEX_INVOCATION_FILE;
      else process.env.FAKE_CODEX_INVOCATION_FILE = previous;
    }
  });
});

describe("M7-09 系统提示词消费（ADR-026 §2.2-5）", () => {
  it("session.create.system_prompt → -c developer_instructions（解码一致；未提供不注入）", { timeout: 60_000 }, async () => {
    const invocationFile = join(mkdtempSync(join(tmpdir(), "fake-codex-prompt-")), "invocations.jsonl");
    const previous = process.env.FAKE_CODEX_INVOCATION_FILE;
    process.env.FAKE_CODEX_INVOCATION_FILE = invocationFile;
    const systemPrompt =
      "<!-- aether:preset:01J00000000000000000000P02 -->\n你是资深软件工程师，专注于代码实现。\n\n# 工作区约定（记忆文件注入，优先级低于系统提示）\n来源：AGENTS.md\n\n工作区约定内容";
    try {
      const harness = new Harness();
      await harness.start();
      const created = await harness.requestResult("session.create", { system_prompt: systemPrompt });
      expect(created["has_system_prompt"]).toBe(true);
      const ack = await harness.requestResult("session.send", {
        session_id: String(created["session_id"]),
        client_msg_id: "m7-09-prompt-1",
        text: "chat",
      });
      expect(await harness.waitTerminal(String(ack["run_id"]))).toBe("run.completed");

      const plain = await harness.requestResult("session.create", {});
      expect(plain["has_system_prompt"]).toBe(false);
      const plainAck = await harness.requestResult("session.send", {
        session_id: String(plain["session_id"]),
        client_msg_id: "m7-09-prompt-2",
        text: "chat",
      });
      expect(await harness.waitTerminal(String(plainAck["run_id"]))).toBe("run.completed");

      const records = readFileSync(invocationFile, "utf8")
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line) as { argv: string[] });
      expect(records).toHaveLength(2);
      const encoded = records[0]?.argv.find((arg) => arg.startsWith("developer_instructions="));
      expect(encoded).toBeTruthy();
      expect(JSON.parse(String(encoded).slice("developer_instructions=".length))).toBe(systemPrompt);
      expect(records[1]?.argv.some((arg) => arg.startsWith("developer_instructions="))).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.FAKE_CODEX_INVOCATION_FILE;
      else process.env.FAKE_CODEX_INVOCATION_FILE = previous;
    }
  });

  it("超长系统提示词回退为显式前缀块（内容完整；不注入 -c）", { timeout: 60_000 }, async () => {
    const invocationFile = join(mkdtempSync(join(tmpdir(), "fake-codex-prompt-long-")), "invocations.jsonl");
    const previous = process.env.FAKE_CODEX_INVOCATION_FILE;
    process.env.FAKE_CODEX_INVOCATION_FILE = invocationFile;
    // 编码后长度 > win32 保守上限 6000（测试按当前平台上限构造：上限 + 512）。
    const systemPrompt = "长".repeat(developerInstructionsLimit() + 512);
    try {
      const harness = new Harness();
      await harness.start();
      const created = await harness.requestResult("session.create", { system_prompt: systemPrompt });
      expect(created["has_system_prompt"]).toBe(true);
      const ack = await harness.requestResult("session.send", {
        session_id: String(created["session_id"]),
        client_msg_id: "m7-09-prompt-long",
        text: "chat",
      });
      expect(await harness.waitTerminal(String(ack["run_id"]))).toBe("run.completed");
      const record = readFileSync(invocationFile, "utf8")
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line) as { argv: string[]; prompt: string })[0];
      expect(record?.argv.some((arg) => arg.startsWith("developer_instructions="))).toBe(false);
      expect(record?.prompt.startsWith(SYSTEM_PROMPT_FALLBACK_HEADER)).toBe(true);
      expect(record?.prompt).toContain(systemPrompt);
      expect(record?.prompt.trim().endsWith("chat")).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.FAKE_CODEX_INVOCATION_FILE;
      else process.env.FAKE_CODEX_INVOCATION_FILE = previous;
    }
  });
});

describe("CodexAdapter: per-session provider（ADR-028 v0.9）", () => {
  it("旧会话补选复制 thread 状态；两会话 CODEX_HOME/config.toml/密钥隔离且不继承 broker token", {
    timeout: 90_000,
  }, async () => {
    const envFile = join(mkdtempSync(join(tmpdir(), "fake-codex-env-")), "env.jsonl");
    const previousEnvFile = process.env.FAKE_CODEX_ENV_FILE;
    process.env.FAKE_CODEX_ENV_FILE = envFile;
    const legacy = mkdtempSync(join(tmpdir(), "fake-codex-legacy-"));
    const homes = mkdtempSync(join(tmpdir(), "fake-codex-homes-"));
    const calls: string[] = [];
    try {
      const harness = new Harness(
        {
          sessionHomesDir: homes,
          credentialClient: {
            get: async (providerId: string, protocol: string) => {
              calls.push(`${providerId}:${protocol}`);
              if (providerId === "01J0000000000000000000PA") {
                return {
                  base_url: "https://a.example.com/v1",
                  api_key: "fake-key-a",
                  auth_env: "OPENAI_API_KEY",
                };
              }
              if (providerId === "01J0000000000000000000PB") {
                return {
                  base_url: "https://b.example.com/v1",
                  api_key: "fake-key-b",
                  auth_env: "OPENAI_API_KEY",
                };
              }
              throw new Error(`unknown provider ${providerId}`);
            },
          },
        },
        legacy,
      );
      await harness.start();
      const created = await harness.requestResult("session.create", {});
      const alias = String(created["native_id"]);
      const legacyAck = await harness.requestResult("session.send", {
        session_id: alias,
        client_msg_id: "m7-10-legacy",
        text: "remember:THREAD-SECRET",
      });
      expect(await harness.waitTerminal(String(legacyAck["run_id"]))).toBe("run.completed");

      // 旧会话补选：同一 native_id + provider A → 复制/采用 legacy thread 状态。
      const reselected = await harness.requestResult("session.create", {
        native_id: alias,
        provider_id: "01J0000000000000000000PA",
        model: "model-a",
      });
      expect(reselected["resumed"]).toBe(true);
      const recall = await harness.requestResult("session.send", {
        session_id: alias,
        client_msg_id: "m7-10-recall",
        text: "recall",
      });
      expect(await harness.waitTerminal(String(recall["run_id"]))).toBe("run.completed");
      const completed = harness
        .runEvents(String(recall["run_id"]))
        .find((frame) => frame.params?.type === "message.completed");
      expect(JSON.stringify(completed?.params)).toContain("THREAD-SECRET");

      const homeA = join(homes, alias);
      expect(existsSync(join(homeA, "config.toml"))).toBe(true);
      expect(readFileSync(join(homeA, "config.toml"), "utf8")).toContain(
        "https://a.example.com/v1",
      );

      // 并发第二会话使用另一 provider → 独立 CODEX_HOME/config。
      const second = await harness.requestResult("session.create", {
        provider_id: "01J0000000000000000000PB",
        model: "model-b",
      });
      const secondAlias = String(second["native_id"]);
      const secondAck = await harness.requestResult("session.send", {
        session_id: secondAlias,
        client_msg_id: "m7-10-second",
        text: "chat",
      });
      expect(await harness.waitTerminal(String(secondAck["run_id"]))).toBe("run.completed");
      const homeB = join(homes, secondAlias);
      expect(existsSync(join(homeB, "config.toml"))).toBe(true);
      expect(homeA).not.toBe(homeB);
      expect(readFileSync(join(homeB, "config.toml"), "utf8")).toContain(
        "https://b.example.com/v1",
      );
      expect(readFileSync(join(homeA, "config.toml"), "utf8")).not.toContain(
        "https://b.example.com/v1",
      );

      const records = readFileSync(envFile, "utf8")
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line) as Record<string, string | undefined>);
      const aRecord = records.find((record) => record.CODEX_HOME === homeA);
      const bRecord = records.find((record) => record.CODEX_HOME === homeB);
      expect(aRecord?.OPENAI_API_KEY).toBe("fake-key-a");
      expect(bRecord?.OPENAI_API_KEY).toBe("fake-key-b");
      for (const record of records) {
        expect(record.AETHER_CREDENTIAL_BROKER).toBeUndefined();
      }
      expect(calls).toContain("01J0000000000000000000PA:openai");
      expect(calls).toContain("01J0000000000000000000PB:openai");

      // dispose 清理 per-session 目录；legacy 不动。
      await harness.requestResult("session.dispose", { session_id: secondAlias });
      expect(existsSync(homeB)).toBe(false);
      expect(existsSync(legacy)).toBe(true);
    } finally {
      if (previousEnvFile === undefined) delete process.env.FAKE_CODEX_ENV_FILE;
      else process.env.FAKE_CODEX_ENV_FILE = previousEnvFile;
    }
  });
});
