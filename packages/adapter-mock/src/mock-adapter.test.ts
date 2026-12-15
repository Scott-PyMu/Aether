import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { MockAdapter, ARTIFACT_MARKER, type MockAdapterOptions } from "./mock-adapter";

interface Frame {
  jsonrpc?: string;
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
  type?: string;
}

class Harness {
  readonly frames: Frame[] = [];
  readonly raw = { text: "" };
  readonly stderr: string[] = [];
  readonly exits: number[] = [];
  readonly mock: MockAdapter;

  private readonly pending: string[] = [];
  private wake?: () => void;
  private readonly lines = this.lineStream();

  constructor(options: Partial<MockAdapterOptions> = {}) {
    this.mock = new MockAdapter({
      lines: this.lines,
      writeLine: async (line) => {
        this.frames.push(JSON.parse(line) as Frame);
      },
      rawWrite: (chunk) => {
        this.raw.text += chunk;
      },
      stderr: (line) => {
        this.stderr.push(line);
      },
      exit: (code) => {
        this.exits.push(code);
      },
      ...options,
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
    void this.mock.run();
    await this.waitForFrame((frame) => frame.method === "hello", "hello");
  }

  send(line: string): void {
    this.pending.push(line);
    const wake = this.wake;
    this.wake = undefined;
    wake?.();
  }

  request(method: string, params: unknown = {}, id?: number): void {
    const nextId = id ?? this.frames.filter((frame) => frame.id !== undefined).length + 100;
    this.send(JSON.stringify({ jsonrpc: "2.0", id: nextId, method, params }));
  }

  async requestResult(method: string, params: unknown = {}): Promise<Record<string, unknown>> {
    const id = 100_000 + this.frames.filter((frame) => frame.id !== undefined).length;
    this.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    const frame = await this.waitForFrame((candidate) => candidate.id === id, `response ${method}`);
    if (frame.error) throw new Error(`RPC error ${frame.error.code}: ${frame.error.message}`);
    return frame.result ?? {};
  }

  requestError(method: string, params: unknown = {}): Promise<Frame> {
    const id = 200_000 + this.frames.filter((frame) => frame.id !== undefined).length;
    this.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    return this.waitForFrame((candidate) => candidate.id === id && candidate.error !== undefined, `error ${method}`);
  }

  events(): Frame[] {
    return this.frames.filter((frame) => frame.method === "event");
  }

  async createSession(): Promise<string> {
    const result = await this.requestResult("session.create", { title: "test" });
    return result.session_id as string;
  }

  async sendMessage(
    sessionId: string,
    text: string,
    clientMsgId = `c-${Math.random().toString(36).slice(2)}`,
  ): Promise<string> {
    const result = await this.requestResult("session.send", {
      session_id: sessionId,
      client_msg_id: clientMsgId,
      text,
    });
    return result.run_id as string;
  }

  async waitForFrame(predicate: (frame: Frame) => boolean, label = "frame"): Promise<Frame> {
    const deadline = Date.now() + 5000;
    for (;;) {
      const found = this.frames.find(predicate);
      if (found) return found;
      if (Date.now() > deadline) {
        throw new Error(`等待 ${label} 超时；已收帧=${JSON.stringify(this.frames, null, 2)}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  async waitForEvent(type: string): Promise<Frame> {
    return this.waitForFrame(
      (frame) => frame.method === "event" && frame.params?.type === type,
      `event ${type}`,
    );
  }
}

function eventTypesBetween(harness: Harness, runId: string): string[] {
  return harness
    .events()
    .filter((frame) => frame.params?.run_id === runId)
    .map((frame) => frame.params?.type as string);
}

function toolEventTypes(types: string[]): string[] {
  return types.filter((type) => type.startsWith("tool.") || type.startsWith("permission."));
}

describe("Mock 适配器：ADR-047 注入工具回环", () => {
  it("session.create 注入工具后，session.send 发 tool.request 并等待 tool.resolve", async () => {
    const harness = new Harness();
    await harness.start();
    const created = await harness.requestResult("session.create", {
      title: "injected",
      aether_session_id: "01J00000000000000000000S01",
      tools: [
        {
          name: "delegate_to_01J00000",
          description: "【目标角色：审查】",
          input_schema: { type: "object" },
        },
      ],
    });
    const sessionId = created.session_id as string;
    await harness.sendMessage(
      sessionId,
      'injected-tool:delegate_to_01J00000|{"intent":"review","prompt":"check"}',
    );
    const request = await harness.waitForFrame(
      (frame) => frame.method === "tool.request",
      "tool.request",
    );
    expect(request.params?.["tool_name"]).toBe("delegate_to_01J00000");
    expect(request.params?.["session_id"]).toBe("01J00000000000000000000S01");
    expect(request.params?.["arguments"]).toEqual({ intent: "review", prompt: "check" });

    harness.request(
      "tool.resolve",
      {
        tool_call_id: request.params?.["tool_call_id"],
        ok: true,
        result: { status: "success", conclusion: "ok" },
      },
      900_001,
    );
    await harness.waitForEvent("tool.call_completed");
    await harness.waitForEvent("run.completed");
  });
});

describe("Mock 适配器：基础协议路径", () => {
  it("hello + initialize + tools.list", async () => {
    const harness = new Harness();
    await harness.start();
    const hello = harness.frames.find((frame) => frame.method === "hello");
    expect(hello?.params?.protocol).toBe("1.0");

    const initialized = await harness.requestResult("initialize", {});
    expect(initialized.acknowledged).toBe(true);
    expect((initialized.capabilities as string[]).length).toBeGreaterThan(0);

    const tools = await harness.requestResult("tools.list", {});
    expect((tools.tools as unknown[]).length).toBeGreaterThan(0);
  });

  it("未知方法回 -32601 且连接可用（D6 前向兼容）", async () => {
    const harness = new Harness();
    await harness.start();
    const error = await harness.requestError("session.listen", {});
    expect(error.error?.code).toBe(-32601);
    const pong = await harness.requestResult("health.ping", {});
    expect(pong.status).toBe("ok");
  });

  it("未知会话 → 1005；capability 缺失 → 1004", async () => {
    const harness = new Harness({ injections: ["capability-missing"] });
    await harness.start();
    const missing = await harness.requestError("session.send", {
      session_id: "nope",
      client_msg_id: "c1",
      text: "hi",
    });
    expect(missing.error?.code).toBe(1005);
    const capability = await harness.requestError("tools.list", {});
    expect(capability.error?.code).toBe(1004);
  });

  it("session.send 幂等（client_msg_id 重复不产生新 run）", async () => {
    const harness = new Harness();
    await harness.start();
    const sessionId = await harness.createSession();
    const first = await harness.requestResult("session.send", {
      session_id: sessionId,
      client_msg_id: "dup-1",
      text: "hello",
    });
    const second = await harness.requestResult("session.send", {
      session_id: sessionId,
      client_msg_id: "dup-1",
      text: "hello",
    });
    expect(second.run_id).toBe(first.run_id);
    expect(second.duplicate).toBe(true);
  });

  it("流式跑完：run.started → message.delta×N → message.completed → run.completed", async () => {
    const harness = new Harness({ streamDeltas: 24, streamIntervalMs: 1 });
    await harness.start();
    const sessionId = await harness.createSession();
    const runId = await harness.sendMessage(sessionId, "普通消息");
    await harness.waitForEvent("run.completed");
    const types = eventTypesBetween(harness, runId);
    expect(types.filter((type) => type === "message.delta")).toHaveLength(24);
    expect(types[0]).toBe("run.started");
    expect(types[types.length - 1]).toBe("run.completed");

    const completed = harness.events().find((frame) => frame.params?.type === "message.completed");
    const message = completed?.params?.payload as { content: string; message: { content: string } };
    const deltas = harness
      .events()
      .filter((frame) => frame.params?.type === "message.delta")
      .map((frame) => (frame.params?.payload as { text: string }).text)
      .join("");
    expect(message.message.content).toBe(deltas);

    const seqs = harness
      .events()
      .filter((frame) => frame.params?.session_id === sessionId)
      .map((frame) => frame.params?.seq as number);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(new Set(seqs).size).toBe(seqs.length);
  });
});

describe("Mock 适配器：5 类工具调用注入清单（DoD6 权威序列）", () => {
  it("① 正常完成：tool.call_started → tool.call_completed", async () => {
    const harness = new Harness();
    await harness.start();
    const sessionId = await harness.createSession();
    const runId = await harness.sendMessage(sessionId, "tool:normal");
    await harness.waitForEvent("run.completed");
    expect(toolEventTypes(eventTypesBetween(harness, runId))).toEqual([
      "tool.call_started",
      "tool.call_completed",
    ]);
  });

  it("② 执行失败：tool.call_started → tool.call_failed(error)", async () => {
    const harness = new Harness();
    await harness.start();
    const sessionId = await harness.createSession();
    const runId = await harness.sendMessage(sessionId, "tool:fail");
    await harness.waitForEvent("run.completed");
    const types = toolEventTypes(eventTypesBetween(harness, runId));
    expect(types).toEqual(["tool.call_started", "tool.call_failed"]);
    const failed = harness.events().find((frame) => frame.params?.type === "tool.call_failed");
    const error = (failed?.params?.payload as { error: { code: string } }).error;
    expect(error.code).toBe("tool_execution_failed");
  });

  it("③ 超时中断：tool.call_started → tool.call_failed(timeout/abort) + run.cancelled", async () => {
    const harness = new Harness();
    await harness.start();
    const sessionId = await harness.createSession();
    const runId = await harness.sendMessage(sessionId, "tool:timeout");
    await harness.waitForEvent("tool.call_started");
    const interrupted = await harness.requestResult("session.interrupt", { session_id: sessionId });
    expect(interrupted.interrupted).toBe(true);
    await harness.waitForEvent("run.cancelled");
    const types = toolEventTypes(eventTypesBetween(harness, runId));
    expect(types).toEqual(["tool.call_started", "tool.call_failed"]);
    const failed = harness.events().find((frame) => frame.params?.type === "tool.call_failed");
    const error = (failed?.params?.payload as { error: { code: string } }).error;
    expect(error.code).toBe("timeout");
  });

  it("④ 权限 ask→允许：预置 permission.requested → permission.resolved(allow) + tool.call_completed", async () => {
    // 边界验证（B3，非功能验证）：M1 预置不经核心权限网关——不发明细 permission.request、
    // 不依赖 permission.resolve；决策固定为场景定义（见 docs/M1-09-证据.md B1）。
    const harness = new Harness();
    await harness.start();
    const sessionId = await harness.createSession();
    const runId = await harness.sendMessage(sessionId, "tool:permission-allow");
    await harness.waitForEvent("run.completed");
    expect(toolEventTypes(eventTypesBetween(harness, runId))).toEqual([
      "permission.requested",
      "permission.resolved",
      "tool.call_completed",
    ]);
    const resolved = harness.events().find((frame) => frame.params?.type === "permission.resolved");
    expect((resolved?.params?.payload as { decision: string }).decision).toBe("allow");
    expect(
      harness.frames.some((frame) => frame.method === "permission.request"),
      "预置路径不得发送 permission.request 通知（B3）",
    ).toBe(false);
  });

  it("⑤ 权限 ask→拒绝：预置 permission.requested → permission.resolved(deny) + tool.call_failed(denied)", async () => {
    // 边界验证（B3，非功能验证）：同 ④，拒绝决策由场景预置直接产出。
    const harness = new Harness();
    await harness.start();
    const sessionId = await harness.createSession();
    const runId = await harness.sendMessage(sessionId, "tool:permission-deny");
    await harness.waitForEvent("run.completed");
    expect(toolEventTypes(eventTypesBetween(harness, runId))).toEqual([
      "permission.requested",
      "permission.resolved",
      "tool.call_failed",
    ]);
    const failed = harness.events().find((frame) => frame.params?.type === "tool.call_failed");
    expect((failed?.params?.payload as { error: { code: string } }).error.code).toBe("denied");
    const resolved = harness.events().find((frame) => frame.params?.type === "permission.resolved");
    expect((resolved?.params?.payload as { decision: string }).decision).toBe("deny");
    expect(
      harness.frames.some((frame) => frame.method === "permission.request"),
      "预置路径不得发送 permission.request 通知（B3）",
    ).toBe(false);
  });

  it("permission.resolve 在 M1 预置路径下返回 resolved=false（不产生网关副作用）", async () => {
    const harness = new Harness();
    await harness.start();
    const result = await harness.requestResult("permission.resolve", {
      request_id: "does-not-exist",
      decision: "allow",
      scope: "once",
    });
    expect(result.resolved).toBe(false);
  });
});

describe("Mock 适配器：M2-10 真实权限回环（permission.request ↔ permission.resolve）", () => {
  it("permission-loop：发 permission.request 并等待核心决议（allow → permission.resolved + completed）", async () => {
    const harness = new Harness();
    await harness.start();
    const sessionId = await harness.createSession();
    const runId = await harness.sendMessage(sessionId, "permission-loop:C:/ws/notes.md");
    const request = await harness.waitForFrame(
      (frame) => frame.method === "permission.request",
      "permission.request",
    );
    const params = request.params as {
      request_id: string;
      session_id: string;
      run_id: string;
      resource: string;
      action: string;
      target: string;
    };
    expect(params.resource).toBe("fs.write");
    expect(params.action).toBe("write");
    expect(params.target).toBe("C:/ws/notes.md");
    expect(params.session_id).toBe(sessionId);
    expect(params.run_id).toBe(runId);
    // 核心决议前不得产出 permission.resolved / 工具终态（真实回环 ≠ 预置）。
    expect(
      harness.events().some((frame) => frame.params?.type === "permission.resolved"),
    ).toBe(false);

    const resolved = await harness.requestResult("permission.resolve", {
      request_id: params.request_id,
      decision: "allow",
      scope: "once",
    });
    expect(resolved.resolved).toBe(true);
    await harness.waitForEvent("run.completed");
    expect(toolEventTypes(eventTypesBetween(harness, runId))).toEqual([
      "tool.call_started",
      "permission.resolved",
      "tool.call_completed",
    ]);
    const resolvedEvent = harness
      .events()
      .find((frame) => frame.params?.type === "permission.resolved");
    const payload = resolvedEvent?.params?.payload as { decision: string; scope: string };
    expect(payload.decision).toBe("allow");
    expect(payload.scope).toBe("once");
  });

  it("permission-loop：deny → permission.resolved(deny, scope=null) + tool.call_failed(denied)", async () => {
    const harness = new Harness();
    await harness.start();
    const sessionId = await harness.createSession();
    const runId = await harness.sendMessage(sessionId, "permission-loop:C:/ws/blocked.md");
    const request = await harness.waitForFrame(
      (frame) => frame.method === "permission.request",
      "permission.request",
    );
    const requestId = (request.params as { request_id: string }).request_id;
    await harness.requestResult("permission.resolve", {
      request_id: requestId,
      decision: "deny",
      reason: "用户拒绝",
    });
    await harness.waitForEvent("run.completed");
    expect(toolEventTypes(eventTypesBetween(harness, runId))).toEqual([
      "tool.call_started",
      "permission.resolved",
      "tool.call_failed",
    ]);
    const resolvedEvent = harness
      .events()
      .find((frame) => frame.params?.type === "permission.resolved");
    expect((resolvedEvent?.params?.payload as { decision: string }).decision).toBe("deny");
    expect((resolvedEvent?.params?.payload as { scope: string | null }).scope).toBe(null);
    const failed = harness.events().find((frame) => frame.params?.type === "tool.call_failed");
    expect((failed?.params?.payload as { error: { code: string } }).error.code).toBe("denied");
  });

  it("permission-loop-read：resource=fs.read（策略直决路径同样经回环）", async () => {
    const harness = new Harness();
    await harness.start();
    const sessionId = await harness.createSession();
    const runId = await harness.sendMessage(sessionId, "permission-loop-read:C:/ws/readme.md");
    const request = await harness.waitForFrame(
      (frame) => frame.method === "permission.request",
      "permission.request",
    );
    const params = request.params as { request_id: string; resource: string; action: string };
    expect(params.resource).toBe("fs.read");
    expect(params.action).toBe("read");
    await harness.requestResult("permission.resolve", {
      request_id: params.request_id,
      decision: "allow",
      scope: "once",
    });
    await harness.waitForEvent("run.completed");
    expect(toolEventTypes(eventTypesBetween(harness, runId))).toEqual([
      "tool.call_started",
      "permission.resolved",
      "tool.call_completed",
    ]);
  });

  it("permission-loop 等待期中断：按 timeout/abort 收口，不伪造 permission.resolved", async () => {
    const harness = new Harness();
    await harness.start();
    const sessionId = await harness.createSession();
    const runId = await harness.sendMessage(sessionId, "permission-loop:C:/ws/slow.md");
    await harness.waitForFrame((frame) => frame.method === "permission.request", "permission.request");
    const interrupted = await harness.requestResult("session.interrupt", { session_id: sessionId });
    expect(interrupted.interrupted).toBe(true);
    await harness.waitForEvent("run.cancelled");
    expect(toolEventTypes(eventTypesBetween(harness, runId))).toEqual([
      "tool.call_started",
      "tool.call_failed",
    ]);
    expect(
      harness.events().some((frame) => frame.params?.type === "permission.resolved"),
    ).toBe(false);
    const failed = harness.events().find((frame) => frame.params?.type === "tool.call_failed");
    expect((failed?.params?.payload as { error: { code: string } }).error.code).toBe("timeout");
  });
});

describe("Mock 适配器：生命周期与基准", () => {
  it("session.dispose 后会话不可用（1005）", async () => {
    const harness = new Harness();
    await harness.start();
    const sessionId = await harness.createSession();
    const disposed = await harness.requestResult("session.dispose", { session_id: sessionId });
    expect(disposed.disposed).toBe(true);
    const error = await harness.requestError("session.send", {
      session_id: sessionId,
      client_msg_id: "c-after",
      text: "hi",
    });
    expect(error.error?.code).toBe(1005);
  });

  it("shutdown 回复 ok 并退出码 0", async () => {
    const harness = new Harness();
    await harness.start();
    const result = await harness.requestResult("shutdown", {});
    expect(result.ok).toBe(true);
    expect(harness.exits).toContain(0);
  });

  it("bench:N 连发 N 条 delta 且不丢帧", async () => {
    const harness = new Harness();
    await harness.start();
    const sessionId = await harness.createSession();
    const runId = await harness.sendMessage(sessionId, "bench:500");
    await harness.waitForEvent("run.completed");
    const deltas = harness
      .events()
      .filter((frame) => frame.params?.run_id === runId && frame.params?.type === "message.delta");
    expect(deltas).toHaveLength(500);
  });
});

describe("Mock 适配器：附件外置（M2-09/D6）", () => {
  it("artifact: 触发 → 附件写入 artifacts 目录 + artifact_ref 引用帧（数据体不进线协议）", async () => {
    const artifactsDir = mkdtempSync(path.join(tmpdir(), "aether-m2-09-"));
    try {
      const harness = new Harness({ artifactsDir });
      await harness.start();
      const sessionId = await harness.createSession();
      const runId = await harness.sendMessage(sessionId, "artifact:big.png");
      await harness.waitForEvent("run.completed");

      // 引用帧：method/type 双判别键 + 路径/元数据（3MiB 默认）。
      const artifactRef = harness.frames.find((frame) => frame.method === "artifact_ref");
      expect(artifactRef).toBeDefined();
      expect(artifactRef?.type).toBe("artifact_ref");
      const params = artifactRef?.params as Record<string, unknown>;
      expect(params.session_id).toBe(sessionId);
      expect(params.run_id).toBe(runId);
      const refs = params.refs as Array<{ path: string; size: number; kind: string }>;
      expect(refs).toEqual([{ path: "big.png", size: 3 * 1024 * 1024, kind: "image/png" }]);

      // 附件数据体只存 artifacts 文件（标记 + 填充；内容不进入任何帧）。
      const file = path.join(artifactsDir, "big.png");
      const content = readFileSync(file);
      expect(content).toHaveLength(3 * 1024 * 1024);
      expect(content.subarray(0, ARTIFACT_MARKER.length).toString()).toBe(ARTIFACT_MARKER);
      const wireText = JSON.stringify(harness.frames);
      expect(wireText).not.toContain(ARTIFACT_MARKER);
    } finally {
      rmSync(artifactsDir, { recursive: true, force: true });
    }
  });

  it("artifact: 指定字节数（<文件名>:<字节>）", async () => {
    const artifactsDir = mkdtempSync(path.join(tmpdir(), "aether-m2-09-"));
    try {
      const harness = new Harness({ artifactsDir });
      await harness.start();
      const sessionId = await harness.createSession();
      await harness.sendMessage(sessionId, "artifact:small.bin:2048");
      await harness.waitForEvent("run.completed");
      const artifactRef = harness.frames.find((frame) => frame.method === "artifact_ref");
      const refs = artifactRef?.params?.refs as Array<{ path: string; size: number }>;
      expect(refs[0]).toEqual({ path: "small.bin", size: 2048, kind: "application/octet-stream" });
      expect(readFileSync(path.join(artifactsDir, "small.bin"))).toHaveLength(2048);
    } finally {
      rmSync(artifactsDir, { recursive: true, force: true });
    }
  });

  it("artifact: 未配置 artifacts 目录 → run.failed（mock_artifacts_missing）", async () => {
    const harness = new Harness();
    await harness.start();
    const sessionId = await harness.createSession();
    await harness.sendMessage(sessionId, "artifact:nodir.png");
    const failed = await harness.waitForEvent("run.failed");
    const payload = failed.params?.payload as { error?: { code: string } };
    expect(payload.error?.code).toBe("mock_artifacts_missing");
  });
});

describe("Mock 适配器：故障注入", () => {
  it("bad-json：hello 后连发 20 条坏 JSON", async () => {
    const harness = new Harness({ injections: ["bad-json"], injectCount: 20 });
    await harness.start();
    await harness.waitForFrame(() => harness.raw.text.split("\n").filter(Boolean).length >= 20, "20 条坏 JSON");
    const badLines = harness.raw.text.split("\n").filter(Boolean);
    expect(badLines).toHaveLength(20);
    for (const line of badLines) {
      expect(() => JSON.parse(line)).toThrow();
    }
  });

  it("stdout-log：hello 后混入 N 条日志", async () => {
    const harness = new Harness({ injections: ["stdout-log"], injectCount: 5 });
    await harness.start();
    await harness.waitForFrame(() => harness.raw.text.split("\n").filter(Boolean).length >= 5, "5 条日志");
    expect(harness.raw.text).toContain("[mock]");
  });

  it("half-line：写残行后退出", async () => {
    const harness = new Harness({ injections: ["half-line"] });
    await harness.start();
    await harness.waitForFrame(() => harness.raw.text.length > 0, "残行");
    expect(harness.raw.text.endsWith("params\":")).toBe(true);
    await harness.waitForFrame(() => harness.exits.length > 0, "退出");
    expect(harness.exits[0]).toBe(0);
  });

  it("oversized-line：1–2MiB 非 artifact_ref 行（D6 正常解析样例）", async () => {
    const harness = new Harness({ injections: ["oversized-line"] });
    await harness.start();
    await harness.waitForFrame(() => harness.raw.text.includes('"pad"'), "超大行");
    expect(harness.raw.text.length).toBeGreaterThan(1024 * 1024);
    expect(harness.raw.text.length).toBeLessThan(2 * 1024 * 1024);
    expect(harness.raw.text.includes('"type":"artifact_ref"')).toBe(false);
  });

  it("line-over-2mib：>2MiB 任意行（D6 断连样例）", async () => {
    const harness = new Harness({ injections: ["line-over-2mib"] });
    await harness.start();
    await harness.waitForFrame(() => harness.raw.text.includes('"pad"'), "超 2MiB 行");
    expect(harness.raw.text.length).toBeGreaterThan(2 * 1024 * 1024);
  });

  it("line-over-2mib-burst：连发 N 次 >2MiB 行（M2-09 内存曲线注入）", async () => {
    const harness = new Harness({ injections: ["line-over-2mib-burst"], injectCount: 20 });
    await harness.start();
    await harness.waitForFrame(
      () => harness.raw.text.split("\n").filter((line) => line.includes('"pad"')).length >= 20,
      "20 条超 2MiB 行",
    );
    expect(harness.raw.text.length).toBeGreaterThan(20 * 2 * 1024 * 1024);
  });

  it("oversized-line-burst：连发 N 次 1–2MiB 非引用行（M2-09 内存曲线注入）", async () => {
    const harness = new Harness({ injections: ["oversized-line-burst"], injectCount: 20 });
    await harness.start();
    await harness.waitForFrame(
      () => harness.raw.text.split("\n").filter((line) => line.includes('"pad"')).length >= 20,
      "20 条超大行",
    );
    expect(harness.raw.text.length).toBeGreaterThan(20 * 1024 * 1024);
    expect(harness.raw.text).not.toContain('"type":"artifact_ref"');
  });

  it("artifact-line：<1MiB artifact_ref 行（顶层 type，D6 契约内样例）", async () => {
    const harness = new Harness({ injections: ["artifact-line"] });
    await harness.start();
    await harness.waitForFrame(() => harness.raw.text.includes('"type":"artifact_ref"'), "引用行");
    expect(harness.raw.text.length).toBeGreaterThan(256 * 1024);
    expect(harness.raw.text.length).toBeLessThan(1024 * 1024);
  });

  it("artifact-line-over-limit：1–2MiB 声称 artifact_ref（D6 契约违约样例）", async () => {
    const harness = new Harness({ injections: ["artifact-line-over-limit"] });
    await harness.start();
    await harness.waitForFrame(() => harness.raw.text.includes('"type":"artifact_ref"'), "违约引用行");
    expect(harness.raw.text.length).toBeGreaterThan(1024 * 1024);
    expect(harness.raw.text.length).toBeLessThan(2 * 1024 * 1024);
  });

  it("artifact-ref-outside：引用帧路径逃逸 `..`（M2-09 核心拒绝样例）", async () => {
    const harness = new Harness({ injections: ["artifact-ref-outside"] });
    await harness.start();
    const frame = JSON.parse(
      harness.raw.text
        .split("\n")
        .filter(Boolean)
        .find((line) => line.includes("artifact_ref"))!,
    );
    expect(frame.method).toBe("artifact_ref");
    expect(frame.type).toBe("artifact_ref");
    expect(frame.params.refs[0].path).toBe("../outside.bin");
  });

  it("artifact-ref-malformed：形状非法引用帧（M2-09 无效帧计数样例）", async () => {
    const harness = new Harness({ injections: ["artifact-ref-malformed"] });
    await harness.start();
    const frame = JSON.parse(
      harness.raw.text
        .split("\n")
        .filter(Boolean)
        .find((line) => line.includes("artifact_ref"))!,
    );
    expect(frame.params.refs).toBe("not-an-array");
  });

  it("crash：退出码 41", async () => {
    const harness = new Harness({ injections: ["crash"] });
    await harness.start();
    await harness.waitForFrame(() => harness.exits.length > 0, "退出");
    expect(harness.exits[0]).toBe(41);
  });

  it("no-hello：不发 hello", async () => {
    const harness = new Harness({ injections: ["no-hello"] });
    void harness.mock.run();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(harness.frames).toHaveLength(0);
  });

  it("hang：不响应 health/请求且不退出（DoD7 不响应模式）", async () => {
    const harness = new Harness({ injections: ["hang"] });
    await harness.start();
    harness.request("health.ping", {});
    harness.request("session.create", { title: "x" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(harness.frames.filter((frame) => frame.id !== undefined)).toHaveLength(0);
    expect(harness.exits).toHaveLength(0);
  });

  it("协议版本覆盖：hello 携带指定 protocol", async () => {
    const harness = new Harness({ protocol: "2.0" });
    await harness.start();
    const hello = harness.frames.find((frame) => frame.method === "hello");
    expect(hello?.params?.protocol).toBe("2.0");
  });
});

describe("Mock 适配器：M3-08 工作区记忆工具（D14）", () => {
  it("`memory.write`：经回环允许后真实原子写，事件序列 started → resolved → completed", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "aether-m3-08-mock-write-"));
    const harness = new Harness();
    await harness.start();
    const sessionId = await harness.createSession();
    const target = path.join(dir, "AGENTS.md");
    const runId = await harness.sendMessage(
      sessionId,
      `memory.write|${target}|会话 A 写入的记忆`,
    );
    const request = await harness.waitForFrame(
      (frame) => frame.method === "permission.request",
      "permission.request",
    );
    const params = request.params as {
      request_id: string;
      resource: string;
      action: string;
      target: string;
      content_bytes?: number;
    };
    expect(params.resource).toBe("fs.write");
    expect(params.action).toBe("write");
    expect(params.target).toBe(target);
    expect(params.content_bytes).toBe(Buffer.byteLength("会话 A 写入的记忆", "utf8"));

    // 决议前不得执行写/产出终态（真实回环）。
    expect(() => readFileSync(target)).toThrow();
    await harness.requestResult("permission.resolve", {
      request_id: params.request_id,
      decision: "allow",
      scope: "once",
    });
    await harness.waitForEvent("run.completed");
    expect(toolEventTypes(eventTypesBetween(harness, runId))).toEqual([
      "tool.call_started",
      "permission.resolved",
      "tool.call_completed",
    ]);
    expect(readFileSync(target, "utf8")).toBe("会话 A 写入的记忆");
    rmSync(dir, { recursive: true, force: true });
  });

  it("`memory.append`：读取现值后追加（跨会话写读口径）", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "aether-m3-08-mock-append-"));
    const target = path.join(dir, "AETHER.md");
    writeFileSync(target, "第一段|");
    const harness = new Harness();
    await harness.start();
    const sessionId = await harness.createSession();
    await harness.sendMessage(sessionId, `memory.append|${target}|第二段`);
    const request = await harness.waitForFrame(
      (frame) => frame.method === "permission.request",
      "permission.request",
    );
    await harness.requestResult("permission.resolve", {
      request_id: (request.params as { request_id: string }).request_id,
      decision: "allow",
      scope: "once",
    });
    await harness.waitForEvent("run.completed");
    expect(readFileSync(target, "utf8")).toBe("第一段|第二段");
    rmSync(dir, { recursive: true, force: true });
  });

  it("`memory.read`：resource=fs.read、无 content_bytes；拒绝路径不执行读取", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "aether-m3-08-mock-read-"));
    const target = path.join(dir, "CLAUDE.md");
    writeFileSync(target, "读我");
    const harness = new Harness();
    await harness.start();
    const sessionId = await harness.createSession();
    const runId = await harness.sendMessage(sessionId, `memory.read|${target}`);
    const request = await harness.waitForFrame(
      (frame) => frame.method === "permission.request",
      "permission.request",
    );
    const params = request.params as {
      request_id: string;
      resource: string;
      action: string;
      content_bytes?: number;
    };
    expect(params.resource).toBe("fs.read");
    expect(params.action).toBe("read");
    expect(params.content_bytes).toBeUndefined();
    await harness.requestResult("permission.resolve", {
      request_id: params.request_id,
      decision: "allow",
      scope: "once",
    });
    await harness.waitForEvent("run.completed");
    expect(toolEventTypes(eventTypesBetween(harness, runId))).toEqual([
      "tool.call_started",
      "permission.resolved",
      "tool.call_completed",
    ]);
    rmSync(dir, { recursive: true, force: true });
  });

  it("拒绝（工作区外/越权）→ tool.call_failed(denied) 且不产生文件", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "aether-m3-08-mock-deny-"));
    const target = path.join(dir, "outside.md");
    const harness = new Harness();
    await harness.start();
    const sessionId = await harness.createSession();
    const runId = await harness.sendMessage(sessionId, `memory.write|${target}|越权`);
    const request = await harness.waitForFrame(
      (frame) => frame.method === "permission.request",
      "permission.request",
    );
    await harness.requestResult("permission.resolve", {
      request_id: (request.params as { request_id: string }).request_id,
      decision: "deny",
    });
    await harness.waitForEvent("run.completed");
    expect(toolEventTypes(eventTypesBetween(harness, runId))).toEqual([
      "tool.call_started",
      "permission.resolved",
      "tool.call_failed",
    ]);
    const failed = harness.events().find((frame) => frame.params?.type === "tool.call_failed");
    expect((failed?.params?.payload as { error: { code: string } }).error.code).toBe("denied");
    expect(() => readFileSync(target)).toThrow();
    rmSync(dir, { recursive: true, force: true });
  });

  it("`memory.conflict`：外部修改后写入 → memory_conflict 且不覆盖", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "aether-m3-08-mock-conflict-"));
    const target = path.join(dir, "AGENTS.md");
    writeFileSync(target, "原始内容");
    const harness = new Harness();
    await harness.start();
    const sessionId = await harness.createSession();
    const runId = await harness.sendMessage(sessionId, `memory.conflict|${target}|本次写入`);
    const request = await harness.waitForFrame(
      (frame) => frame.method === "permission.request",
      "permission.request",
    );
    await harness.requestResult("permission.resolve", {
      request_id: (request.params as { request_id: string }).request_id,
      decision: "allow",
      scope: "once",
    });
    await harness.waitForEvent("run.completed");
    expect(toolEventTypes(eventTypesBetween(harness, runId))).toEqual([
      "tool.call_started",
      "permission.resolved",
      "tool.call_failed",
    ]);
    const failed = harness.events().find((frame) => frame.params?.type === "tool.call_failed");
    expect((failed?.params?.payload as { error: { code: string } }).error.code).toBe(
      "memory_conflict",
    );
    expect(readFileSync(target, "utf8")).toBe("原始内容外部修改");
    rmSync(dir, { recursive: true, force: true });
  });

  it("`memory.slow`：分块慢写（写入中断演练宿主），完成后内容完整", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "aether-m3-08-mock-slow-"));
    const target = path.join(dir, "AGENTS.md");
    const harness = new Harness();
    await harness.start();
    const sessionId = await harness.createSession();
    const runId = await harness.sendMessage(sessionId, `memory.slow|${target}|8192`);
    const request = await harness.waitForFrame(
      (frame) => frame.method === "permission.request",
      "permission.request",
    );
    await harness.requestResult("permission.resolve", {
      request_id: (request.params as { request_id: string }).request_id,
      decision: "allow",
      scope: "once",
    });
    await harness.waitForEvent("run.completed");
    expect(readFileSync(target, "utf8")).toHaveLength(8192);
    expect(toolEventTypes(eventTypesBetween(harness, runId))).toContain("tool.call_completed");
    rmSync(dir, { recursive: true, force: true });
  });

  it("tools.list 声明三记忆工具；session.create 记录 system_prompt 注入", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "aether-m3-08-mock-log-"));
    const logPath = path.join(dir, "session-log.jsonl");
    const harness = new Harness({ sessionLog: logPath });
    await harness.start();
    const tools = await harness.requestResult("tools.list", {});
    const names = (tools.tools as Array<{ name: string }>).map((tool) => tool.name);
    for (const expected of ["memory.read", "memory.append", "memory.write"]) {
      expect(names).toContain(expected);
    }
    await harness.requestResult("session.create", {
      title: "注入观测",
      system_prompt: "# 工作区约定\n来源：AGENTS.md\n\n内容",
    });
    await harness.waitForFrame(() => readFileSync(logPath, "utf8").includes("system_prompt"), "session-log");
    const record = JSON.parse(readFileSync(logPath, "utf8").trim()) as {
      method: string;
      system_prompt: string;
      has_system_prompt: boolean;
    };
    expect(record.method).toBe("session.create");
    expect(record.has_system_prompt).toBe(true);
    expect(record.system_prompt).toContain("工作区约定");
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("Mock 适配器：思考深度能力与观测（M3-10 / ADR-010）", () => {
  function records(logPath: string): Array<Record<string, unknown>> {
    return readFileSync(logPath, "utf8")
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  }

  it("hello/initialize 默认声明 `thinking_depth`；`--no-thinking-depth` 省略", async () => {
    const supported = new Harness();
    await supported.start();
    const hello = supported.frames.find((frame) => frame.method === "hello");
    expect((hello?.params?.runtime as { capabilities: string[] }).capabilities).toContain(
      "thinking_depth",
    );
    const initialized = await supported.requestResult("initialize", {});
    expect(initialized.capabilities as string[]).toContain("thinking_depth");

    const unsupported = new Harness({ thinkingDepthUnsupported: true });
    await unsupported.start();
    const helloNo = unsupported.frames.find((frame) => frame.method === "hello");
    expect(
      (helloNo?.params?.runtime as { capabilities: string[] }).capabilities,
    ).not.toContain("thinking_depth");
    const initializedNo = await unsupported.requestResult("initialize", {});
    expect(initializedNo.capabilities as string[]).not.toContain("thinking_depth");
  });

  it("session.create / session.send 记录 thinking_depth（缺省 = null + has=false）", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "aether-m3-10-mock-log-"));
    const logPath = path.join(dir, "session-log.jsonl");
    const harness = new Harness({ sessionLog: logPath, streamDeltas: 1, streamIntervalMs: 1 });
    await harness.start();
    const created = await harness.requestResult("session.create", {
      title: "思考深度观测",
      thinking_depth: 4,
    });
    await harness.requestResult("session.send", {
      session_id: created.session_id as string,
      client_msg_id: "m3-10-c1",
      text: "hello",
      thinking_depth: 1,
    });
    await harness.requestResult("session.send", {
      session_id: created.session_id as string,
      client_msg_id: "m3-10-c2",
      text: "hello",
    });
    await harness.waitForFrame(
      () => records(logPath).length >= 3,
      "session-log（create + 两次 send）",
    );
    const logRecords = records(logPath);
    expect(logRecords[0]).toMatchObject({
      method: "session.create",
      thinking_depth: 4,
      has_thinking_depth: true,
    });
    expect(logRecords[1]).toMatchObject({
      method: "session.send",
      client_msg_id: "m3-10-c1",
      thinking_depth: 1,
      has_thinking_depth: true,
    });
    expect(logRecords[2]).toMatchObject({
      method: "session.send",
      client_msg_id: "m3-10-c2",
      thinking_depth: null,
      has_thinking_depth: false,
    });
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("Mock 适配器：暂停/恢复能力与观测（M7-03 / ADR-017）", () => {
  it("hello/initialize 默认声明 `pause_resume`；`--no-pause-resume` 省略", async () => {
    const supported = new Harness();
    await supported.start();
    const hello = supported.frames.find((frame) => frame.method === "hello");
    expect((hello?.params?.runtime as { capabilities: string[] }).capabilities).toContain(
      "pause_resume",
    );
    const initialized = await supported.requestResult("initialize", {});
    expect(initialized.capabilities as string[]).toContain("pause_resume");

    const unsupported = new Harness({ pauseResumeUnsupported: true });
    await unsupported.start();
    const helloNo = unsupported.frames.find((frame) => frame.method === "hello");
    expect(
      (helloNo?.params?.runtime as { capabilities: string[] }).capabilities,
    ).not.toContain("pause_resume");
    const initializedNo = await unsupported.requestResult("initialize", {});
    expect(initializedNo.capabilities as string[]).not.toContain("pause_resume");
  });

  it("session.pause 取消残余工作在途 run、会话保留（可继续送消息）；调用入 session-log", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "aether-m7-03-mock-log-"));
    const logPath = path.join(dir, "session-log.jsonl");
    const harness = new Harness({
      sessionLog: logPath,
      longStreamIntervalMs: 5,
    });
    await harness.start();
    const sessionId = await harness.createSession();

    // 在途 run（`long` 保持流式）；暂停 → 响应 paused + 残余 run 取消。
    const runId = await harness.sendMessage(sessionId, "long");
    await harness.waitForFrame(
      (frame) => frame.method === "event" && (frame.params as { type?: string })?.type === "run.started",
      "run.started",
    );
    const paused = await harness.requestResult("session.pause", { session_id: sessionId });
    expect(paused["paused"]).toBe(true);
    expect(paused["cancelled_run"]).toBe(runId);

    // 会话保留：同一 session_id 仍可送消息（native 会话恢复能力不因暂停丢失）。
    const nextRun = await harness.sendMessage(sessionId, "hello");
    expect(nextRun).not.toBe(runId);
    await harness.waitForFrame(
      (frame) =>
        frame.method === "event" &&
        (frame.params as { type?: string; run_id?: string })?.type === "run.completed" &&
        (frame.params as { run_id?: string })?.run_id === nextRun,
      "重放后的 run.completed",
    );

    const logRecords = readFileSync(logPath, "utf8")
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const pauseRecord = logRecords.find((record) => record.method === "session.pause");
    expect(pauseRecord).toMatchObject({
      method: "session.pause",
      session_id: sessionId,
      cancelled_run: runId,
    });
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("Mock 适配器：引用注入观测（M7-06 / ADR-024 A-3）", () => {
  it("session.send.references 原样记入 session-log（含 path/kind；缺省为空 + has=false）", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "aether-m7-06-mock-ref-"));
    const logPath = path.join(dir, "session-log.jsonl");
    const harness = new Harness({ sessionLog: logPath, streamDeltas: 1, streamIntervalMs: 1 });
    await harness.start();
    const sessionId = await harness.createSession();
    await harness.requestResult("session.send", {
      session_id: sessionId,
      client_msg_id: "m7-06-ref-1",
      text: "读一下",
      references: [
        { path: "/ws/a.txt", kind: "file" },
        { path: "/ws/dir", kind: "directory" },
      ],
    });
    await harness.sendMessage(sessionId, "hello");
    await harness.waitForFrame(() => {
      const text = readFileSync(logPath, "utf8");
      return text.includes("m7-06-ref-1") && text.includes("has_references");
    }, "session-log（含 references 观测）");
    const records = readFileSync(logPath, "utf8")
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const withRefs = records.find((record) => record.client_msg_id === "m7-06-ref-1");
    expect(withRefs).toMatchObject({
      method: "session.send",
      has_references: true,
      references: [
        { path: "/ws/a.txt", kind: "file" },
        { path: "/ws/dir", kind: "directory" },
      ],
    });
    const withoutRefs = records.find(
      (record) => record.method === "session.send" && record.client_msg_id !== "m7-06-ref-1",
    );
    expect(withoutRefs).toMatchObject({ has_references: false, references: [] });
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("Mock 适配器：ADR-047 T3-2 动态工具目录", () => {
  it("session.update_tools 可物理移除注入工具（之后不再发 tool.request）", async () => {
    const harness = new Harness();
    await harness.start();
    const created = await harness.requestResult("session.create", {
      title: "injected",
      aether_session_id: "01J00000000000000000000S01",
      tools: [
        {
          name: "delegate_to_01J00000",
          description: "【目标角色：审查】",
          input_schema: { type: "object" },
        },
      ],
    });
    const sessionId = created.session_id as string;
    await harness.requestResult("session.update_tools", {
      session_id: sessionId,
      tools: [],
    });
    await harness.sendMessage(
      sessionId,
      'injected-tool:delegate_to_01J00000|{"intent":"review","prompt":"check"}',
    );
    await harness.waitForEvent("run.completed");
    expect(harness.frames.some((frame) => frame.method === "tool.request")).toBe(false);
  });
});
