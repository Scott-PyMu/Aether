import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  ACP_INITIALIZE_TIMEOUT_MS,
  DshAdapter,
  dshInitializeTimeoutMs,
  dshReasoningValueForDepth,
  dshReasoningValuesFrom,
  type DshAdapterOptions,
} from "./dsh-adapter";
import { DEFAULT_DSH_VERSION_PIN, promptFilePath } from "./dsh-plugin";

const FAKE_ACP = fileURLToPath(
  new URL("../../../scripts/test/m2-11/fake-dsh/acp-server.mjs", import.meta.url),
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
  readonly adapter: DshAdapter;
  readonly home: string;
  readonly workspace: string;
  readonly pidFile: string;

  private readonly pending: string[] = [];
  private wake?: () => void;
  private readonly lines = this.lineStream();

  constructor(options: Partial<DshAdapterOptions> = {}, home?: string) {
    this.home = home ?? mkdtempSync(join(tmpdir(), "fake-dsh-"));
    this.workspace = mkdtempSync(join(tmpdir(), "fake-dsh-ws-"));
    this.pidFile = join(this.home, "pids.txt");
    process.env.FAKE_DSH_PID_FILE = this.pidFile;
    this.adapter = new DshAdapter({
      lines: this.lines,
      writeLine: async (line) => {
        this.frames.push(JSON.parse(line) as Frame);
      },
      stderr: (line) => {
        this.stderr.push(line);
      },
      exit: () => {},
      cli: {
        bin: FAKE_ACP,
        nodeBin: process.execPath,
        home: this.home,
        profile: "acp",
        provider: "fake",
        model: "fake-model",
        extraArgs: [],
        workspace: this.workspace,
        versionPin: DEFAULT_DSH_VERSION_PIN,
        dshVersion: DEFAULT_DSH_VERSION_PIN,
        ...(options.cli ?? {}),
      },
      ...(options.runTimeoutMs !== undefined ? { runTimeoutMs: options.runTimeoutMs } : {}),
      ...(options.permissionTimeoutMs !== undefined
        ? { permissionTimeoutMs: options.permissionTimeoutMs }
        : {}),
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

  private nextId(offset: number): number {
    return offset + this.frames.filter((frame) => frame.id !== undefined).length;
  }

  async requestResult(method: string, params: unknown = {}): Promise<Record<string, unknown>> {
    const id = this.nextId(100_000);
    this.sendRaw(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    const frame = await this.waitForFrame((candidate) => candidate.id === id, `response ${method}`);
    if (frame.error) throw new Error(`RPC error ${frame.error.code}: ${frame.error.message}`);
    return frame.result ?? {};
  }

  async requestError(method: string, params: unknown = {}): Promise<Frame> {
    const id = this.nextId(200_000);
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

  payload(frame: Frame | undefined): Record<string, unknown> {
    return (frame?.params?.payload ?? {}) as Record<string, unknown>;
  }

  deltaText(runId: string): string {
    return this.runEvents(runId)
      .filter((frame) => frame.params?.type === "message.delta")
      .map((frame) => String(this.payload(frame)["text"] ?? ""))
      .join("");
  }

  completedText(runId: string): string {
    const frame = this.runEvents(runId).find(
      (candidate) => candidate.params?.type === "message.completed",
    );
    const message = this.payload(frame)["message"] as Record<string, unknown> | undefined;
    return String(message?.content ?? "");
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

  async waitPermissionRequest(count = 1): Promise<Record<string, unknown>> {
    const frame = await this.waitForFrame(
      () =>
        this.frames.filter((candidate) => candidate.method === "permission.request").length >=
        count,
      `permission.request #${count}`,
    );
    void frame;
    const all = this.frames.filter((candidate) => candidate.method === "permission.request");
    return all[all.length - 1]?.params ?? {};
  }

  async createSession(nativeId?: string): Promise<Record<string, unknown>> {
    return this.requestResult("session.create", nativeId ? { native_id: nativeId } : {});
  }

  async send(sessionId: string, text: string, clientMsgId: string) {
    return this.requestResult("session.send", {
      session_id: sessionId,
      client_msg_id: clientMsgId,
      text,
    });
  }

  async resolvePermission(requestId: string, decision: "allow" | "deny"): Promise<void> {
    await this.requestResult("permission.resolve", { request_id: requestId, decision });
  }

  async shutdown(): Promise<void> {
    await this.requestResult("shutdown").catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
}

async function initializedHarness(options: Partial<DshAdapterOptions> = {}) {
  const harness = new Harness(options);
  await harness.start();
  const initialized = await harness.requestResult("initialize", {});
  expect(initialized.acknowledged).toBe(true);
  return { harness, initialized };
}

describe("DshAdapter initialize / 版本门闩 / 注入（DoD1/2）", () => {
  it("broker 路径：initialize 不启动 DSH（推迟到 session.create）", async () => {
    const { harness, initialized } = await initializedHarness({
      credentialClient: {
        get: async () => ({
          api_key: "unit-key",
          auth_env: "DEEPSEEK_API_KEY",
          base_url: "https://example.invalid/v1",
        }),
      },
    });
    expect(initialized.dsh_version).toBe(DEFAULT_DSH_VERSION_PIN);
    expect(initialized.plugin_contract).toBe("aether-dsh-stream@1");
    const pong = await harness.requestResult("health.ping");
    expect(pong.dsh_pid).toBeNull();
    const pids = existsSync(harness.pidFile) ? readFileSync(harness.pidFile, "utf8").trim() : "";
    expect(pids).toBe("");
    await harness.shutdown();
  });

  it("initialize 返回 dsh 版本与插件契约；health.ping 两态", async () => {
    const { harness, initialized } = await initializedHarness();
    expect(initialized.dsh_version).toBe(DEFAULT_DSH_VERSION_PIN);
    expect(initialized.plugin_contract).toBe("aether-dsh-stream@1");
    const pong = await harness.requestResult("health.ping");
    expect(pong.status).toBe("ok");
    expect(pong.plugin_contract).toBe("aether-dsh-stream@1");
    expect(pong.dsh_pid).toBeTypeOf("number");

    // 插件包已落盘且无 BOM。
    const pluginPkg = join(
      harness.home,
      "profiles",
      "acp",
      "node_modules",
      "aether-dsh-stream",
      "package.json",
    );
    expect(existsSync(pluginPkg)).toBe(true);
    const bytes = readFileSync(pluginPkg);
    expect([bytes[0], bytes[1], bytes[2]]).not.toEqual([0xef, 0xbb, 0xbf]);
    const patch = readFileSync(join(harness.home, "aether-dsh-acp.patch.yml"), "utf8");
    expect(patch).toContain("insert");
    expect(patch).toContain("aether-dsh-stream");
    await harness.shutdown();
  });

  it("版本不匹配 → initialize 返回 1003 + 升级提示（disabled + version_mismatch 输入）", async () => {
    const harness = new Harness({ cli: { dshVersion: "0.1.1-rc.2" } as never });
    await harness.start();
    const error = await harness.requestError("initialize", {});
    expect(error.error?.code).toBe(1003);
    expect(String(error.error?.message)).toContain(DEFAULT_DSH_VERSION_PIN);
    await harness.shutdown();
  });

  it("插件契约帧缺失（帧形状探针失败）→ 1003", async () => {
    process.env.FAKE_DSH_NO_PLUGIN_HELLO = "1";
    try {
      const harness = new Harness({ cli: { helloTimeoutMs: 300 } as never });
      await harness.start();
      const error = await harness.requestError("initialize", {});
      expect(error.error?.code).toBe(1003);
      expect(String(error.error?.message)).toContain("插件契约帧");
      await harness.shutdown();
    } finally {
      delete process.env.FAKE_DSH_NO_PLUGIN_HELLO;
    }
  });
});

describe("DshAdapter provider 路由就绪（冷启动竞态兜底）", () => {
  it("前 2 次 session/new 报 no adapter registered → 有界重试后成功", async () => {
    process.env.FAKE_DSH_NEW_FAILS = "2";
    try {
      const { harness } = await initializedHarness();
      const session = await harness.createSession();
      expect(String(session.session_id)).toMatch(/^acp-/);
      expect(harness.stderr.some((line) => line.includes("等待重试"))).toBe(true);
      await harness.shutdown();
    } finally {
      delete process.env.FAKE_DSH_NEW_FAILS;
    }
  });

  it("路由持续缺失 → 重试预算耗尽后失败（不无限阻塞）", async () => {
    process.env.FAKE_DSH_NEW_FAILS = "999";
    try {
      const { harness } = await initializedHarness();
      await expect(harness.createSession()).rejects.toThrow(/no adapter registered/);
      await harness.shutdown();
    } finally {
      delete process.env.FAKE_DSH_NEW_FAILS;
    }
  }, 20_000);
});

describe("DshAdapter 流式 / 去重 / 兜底（DoD3/5）", () => {
  it("默认路径：token 级 delta 拼接等于 message.completed", async () => {
    const { harness } = await initializedHarness();
    const session = await harness.createSession();
    const ack = await harness.send(String(session.session_id), "chat", "m-dsh-1");
    const runId = String(ack.run_id);
    expect(await harness.waitTerminal(runId)).toBe("run.completed");
    const types = harness.runTypes(runId);
    expect(types[0]).toBe("run.started");
    expect(types.filter((type) => type === "message.delta").length).toBeGreaterThan(3);
    const deltas = harness.deltaText(runId);
    expect(deltas).toBe(harness.completedText(runId));
    expect(deltas).toContain("Aether M2-11 fake dsh baseline");
    await harness.shutdown();
  });

  it("dedupe:suffix：final-only 后缀作为增量补发，无重复", async () => {
    const { harness } = await initializedHarness();
    const session = await harness.createSession();
    const ack = await harness.send(String(session.session_id), "dedupe:suffix", "m-dsh-2");
    const runId = String(ack.run_id);
    expect(await harness.waitTerminal(runId)).toBe("run.completed");
    const deltas = harness.deltaText(runId);
    expect(deltas).toBe(harness.completedText(runId));
    expect(deltas).toContain("final-only suffix");
    await harness.shutdown();
  });

  it("no-end：丢弃 end 帧不影响去重与终稿", async () => {
    const { harness } = await initializedHarness();
    const session = await harness.createSession();
    const ack = await harness.send(String(session.session_id), "no-end", "m-dsh-3");
    const runId = String(ack.run_id);
    expect(await harness.waitTerminal(runId)).toBe("run.completed");
    expect(harness.deltaText(runId)).toBe(harness.completedText(runId));
    await harness.shutdown();
  });

  it("drop-frames：通道截断 → 丢弃增量并按 ACP final 重建", async () => {
    const { harness } = await initializedHarness();
    const session = await harness.createSession();
    const ack = await harness.send(String(session.session_id), "drop-frames", "m-dsh-4");
    const runId = String(ack.run_id);
    expect(await harness.waitTerminal(runId)).toBe("run.completed");
    const completed = harness.completedText(runId);
    expect(completed).toContain("Aether M2-11 fake dsh dedupe");
    // 兜底：部分流式已上报，但终稿以 ACP final 为准（可能不等于 delta 拼接）。
    expect(harness.deltaText(runId)).not.toBe(completed);
    await harness.shutdown();
  });
});

describe("DshAdapter 工具 / 权限回环（DoD4）", () => {
  it("tool:normal / tool:fail 映射附录 B 工具事件", async () => {
    const { harness } = await initializedHarness();
    const session = await harness.createSession();

    const normal = await harness.send(String(session.session_id), "tool:normal", "m-dsh-t1");
    expect(await harness.waitTerminal(String(normal.run_id))).toBe("run.completed");
    const normalTools = harness
      .runTypes(String(normal.run_id))
      .filter((type) => type.startsWith("tool."));
    expect(normalTools).toEqual(["tool.call_started", "tool.call_completed"]);

    const failed = await harness.send(String(session.session_id), "tool:fail", "m-dsh-t2");
    expect(await harness.waitTerminal(String(failed.run_id))).toBe("run.completed");
    const failedEvent = harness
      .runEvents(String(failed.run_id))
      .find((frame) => frame.params?.type === "tool.call_failed");
    expect((harness.payload(failedEvent)["error"] as Record<string, unknown>).code).toBe(
      "tool_execution_failed",
    );
    await harness.shutdown();
  });

  it("permission：100% 经 permission.request 回环；allow/deny 决议映射工具终态", async () => {
    const { harness } = await initializedHarness();
    const session = await harness.createSession();

    const allow = harness.send(
      String(session.session_id),
      "permission:allow",
      "m-dsh-p1",
    );
    const request = await harness.waitPermissionRequest();
    expect(request.session_id).toBe(session.session_id);
    expect(request.tool_name).toBe("edit");
    // M2-10 冻结形状：resource/action/target 必须齐备（PermissionLoopRequest::from_params）。
    expect(request.resource).toBe("fs.write");
    expect(request.action).toBe("write");
    expect(request.target).toBe("a.txt");
    await harness.resolvePermission(String(request.request_id), "allow");
    const allowAck = await allow;
    expect(await harness.waitTerminal(String(allowAck.run_id))).toBe("run.completed");
    const allowTools = harness
      .runTypes(String(allowAck.run_id))
      .filter((type) => type.startsWith("tool."));
    expect(allowTools).toEqual(["tool.call_started", "tool.call_completed"]);

    const deny = harness.send(String(session.session_id), "permission:deny", "m-dsh-p2");
    const request2 = await harness.waitPermissionRequest(2);
    expect(request2.request_id).not.toBe(request.request_id);
    await harness.resolvePermission(String(request2.request_id), "deny");
    const denyAck = await deny;
    expect(await harness.waitTerminal(String(denyAck.run_id))).toBe("run.completed");
    const denyFailed = harness
      .runEvents(String(denyAck.run_id))
      .find((frame) => frame.params?.type === "tool.call_failed");
    expect(denyFailed).toBeDefined();

    // 零直通断言：两个 ask 场景各产生 1 条 permission.request 通知。
    const permissionRequests = harness.frames.filter(
      (frame) => frame.method === "permission.request",
    );
    expect(permissionRequests.length).toBe(2);
    await harness.shutdown();
  });

  it("权限超时 → 默认 deny（300s 口径的适配器侧兜底，压测注入 200ms）", async () => {
    const { harness } = await initializedHarness({ permissionTimeoutMs: 200 });
    const session = await harness.createSession();
    const ack = harness.send(String(session.session_id), "permission:deny", "m-dsh-p3");
    await harness.waitPermissionRequest();
    // 不决议，等待超时。
    const settled = await harness.waitTerminal(String((await ack).run_id));
    expect(settled).toBe("run.completed");
    const failed = harness
      .runEvents(String((await ack).run_id))
      .find((frame) => frame.params?.type === "tool.call_failed");
    expect(failed).toBeDefined();
    await harness.shutdown();
  });
});

describe("DshAdapter 中断 / dispose / Mode R", () => {
  it("session.interrupt：协议级 cancel 5s 内 settle → run.cancelled，无残留通道", async () => {
    const { harness } = await initializedHarness();
    const session = await harness.createSession();
    const ack = await harness.send(String(session.session_id), "cancel:long", "m-dsh-c1");
    const started = Date.now();
    const interrupted = await harness.requestResult("session.interrupt", {
      session_id: session.session_id,
    });
    expect(interrupted.interrupted).toBe(true);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(await harness.waitTerminal(String(ack.run_id))).toBe("run.cancelled");
    expect(harness.adapter.residualChannels()).toBe(0);
    const again = await harness.requestResult("session.interrupt", {
      session_id: session.session_id,
    });
    expect(again.interrupted).toBe(false);
    await harness.shutdown();
  });

  it("session.pause（M7-03/ADR-017）：能力声明 `pause_resume`；cancel 残余工作在途 run 且会话保留", async () => {
    const { harness } = await initializedHarness();
    const hello = harness.frames.find((frame) => frame.method === "hello");
    const runtime = hello?.params?.["runtime"] as Record<string, unknown> | undefined;
    expect(runtime?.["capabilities"]).toContain("pause_resume");
    const initialized = await harness.requestResult("initialize", { config: {} });
    expect(initialized["capabilities"] as string[]).toContain("pause_resume");

    const session = await harness.createSession();
    const ack = await harness.send(String(session.session_id), "cancel:long", "m-dsh-pause");
    await harness.waitForFrame(
      (frame) => frame.params?.type === "run.started" && frame.params?.run_id === ack.run_id,
      "run.started",
    );
    const paused = await harness.requestResult("session.pause", {
      session_id: session.session_id,
    });
    expect(paused["paused"]).toBe(true);
    expect(paused["cancelled_runs"] as string[]).toContain(ack.run_id);

    // 会话保留（不调用 session/close）：暂停后可继续送消息（ACP `session/resume` 前提）。
    const next = await harness.send(String(session.session_id), "chat", "m-dsh-pause-next");
    expect(await harness.waitTerminal(String(next.run_id))).toBe("run.completed");
    expect(harness.adapter.residualChannels()).toBe(0);
    await harness.shutdown();
  });

  it("session.dispose：残留通道数 0（DoD6 探针）", async () => {
    const { harness } = await initializedHarness();
    const session = await harness.createSession();
    const ack = await harness.send(String(session.session_id), "chat", "m-dsh-d1");
    await harness.waitTerminal(String(ack.run_id));
    const disposed = await harness.requestResult("session.dispose", {
      session_id: session.session_id,
    });
    expect(disposed.disposed).toBe(true);
    expect(disposed.residual_channels).toBe(0);
    expect(harness.adapter.residualChannels()).toBe(0);
    const after = await harness.requestError("session.send", {
      session_id: session.session_id,
      client_msg_id: "m-dsh-d2",
      text: "chat",
    });
    expect(after.error?.code).toBe(1005);
    await harness.shutdown();
  });

  it("幂等（client_msg_id）", async () => {
    const { harness } = await initializedHarness();
    const session = await harness.createSession();
    const first = await harness.send(String(session.session_id), "chat", "m-dsh-dup");
    const duplicate = await harness.send(String(session.session_id), "chat", "m-dsh-dup");
    expect(duplicate.duplicate).toBe(true);
    expect(duplicate.run_id).toBe(first.run_id);
    await harness.shutdown();
  });

  it("Mode R：native_id 跨适配器进程 session/resume 恢复", async () => {
    const home = mkdtempSync(join(tmpdir(), "fake-dsh-mode-r-"));
    const first = new Harness({}, home);
    await first.start();
    await first.requestResult("initialize", {});
    const session = await first.createSession();
    const nativeId = String(session.native_id);
    const remember = await first.send(
      String(session.session_id),
      "remember:AETHER-DSH-TOKEN",
      "m-dsh-r1",
    );
    expect(await first.waitTerminal(String(remember.run_id))).toBe("run.completed");
    await first.shutdown();

    const second = new Harness({}, home);
    await second.start();
    await second.requestResult("initialize", {});
    const resumed = await second.createSession(nativeId);
    expect(resumed.resumed).toBe(true);
    expect(resumed.session_id).toBe(nativeId);
    const recall = await second.send(nativeId, "recall", "m-dsh-r2");
    expect(await second.waitTerminal(String(recall.run_id))).toBe("run.completed");
    expect(second.completedText(String(recall.run_id))).toBe("AETHER-DSH-TOKEN");
    await second.shutdown();
  });
});

describe("DshAdapter：思考深度（M3-10 / ADR-010，ACP reasoning_effort）", () => {
  it("能力声明 + configOptions 提取/档位映射纯函数", async () => {
    const { harness, initialized } = await initializedHarness();
    expect(initialized.capabilities as string[]).toContain("thinking_depth");
    const hello = harness.frames.find((frame) => frame.method === "hello");
    const runtime = hello?.params?.["runtime"] as Record<string, unknown> | undefined;
    expect(runtime?.["capabilities"]).toContain("thinking_depth");

    const flat = [
      {
        id: "reasoning_effort",
        options: [
          { value: "", name: "Provider default" },
          { value: "minimal", name: "minimal" },
          { value: "low", name: "low" },
          { value: "medium", name: "medium" },
          { value: "high", name: "high" },
        ],
      },
      { id: "model", options: [{ value: "fake-model" }] },
    ];
    expect(dshReasoningValuesFrom(flat)).toEqual(["minimal", "low", "medium", "high"]);
    const grouped = [
      {
        id: "reasoning_effort",
        options: [{ options: [{ value: "low" }, { value: "high" }] }],
      },
    ];
    expect(dshReasoningValuesFrom(grouped)).toEqual(["low", "high"]);
    expect(dshReasoningValuesFrom([])).toEqual([]);
    expect(dshReasoningValuesFrom(null)).toEqual([]);

    expect(dshReasoningValueForDepth(0, ["minimal", "low", "medium", "high"])).toBe("minimal");
    expect(dshReasoningValueForDepth(2, ["minimal", "low", "medium", "high"])).toBe("medium");
    expect(dshReasoningValueForDepth(4, ["minimal", "low", "medium", "high"])).toBe("high");
    expect(dshReasoningValueForDepth(0, ["low", "high"])).toBe("low");
    expect(dshReasoningValueForDepth(4, ["low", "high"])).toBe("high");
    expect(dshReasoningValueForDepth(2, [])).toBeUndefined();
    expect(dshReasoningValueForDepth("高", ["low"])).toBeUndefined();
    await harness.shutdown();
  });

  it("会话级 4 → high；覆盖 0 → minimal（仅本次 run，下次回位）；未声明不设置", { timeout: 60_000 }, async () => {
    const configFile = join(mkdtempSync(join(tmpdir(), "fake-dsh-cfg-")), "config.jsonl");
    const previous = process.env.FAKE_DSH_CONFIG_FILE;
    process.env.FAKE_DSH_CONFIG_FILE = configFile;
    try {
      const { harness } = await initializedHarness();
      const created = await harness.requestResult("session.create", { thinking_depth: 4 });
      const sessionId = String(created.session_id);
      // 会话级在 create 阶段已设置（响应返回前完成）。
      const first = await harness.send(sessionId, "chat-1", "m-dsh-think-1");
      expect(await harness.waitTerminal(String(first.run_id))).toBe("run.completed");

      const override = await harness.requestResult("session.send", {
        session_id: sessionId,
        client_msg_id: "m-dsh-think-2",
        text: "chat-2",
        thinking_depth: 0,
      });
      expect(await harness.waitTerminal(String(override["run_id"]))).toBe("run.completed");

      // 覆盖仅本次 run：ACP `set_config_option` 为会话级有状态设置，下一次 run 必须回位到
      // 会话级档位（4 → high），否则覆盖会泄漏到后续 run（与 runs.thinking_depth 记录不符）。
      const restored = await harness.send(sessionId, "chat-3", "m-dsh-think-3");
      expect(await harness.waitTerminal(String(restored.run_id))).toBe("run.completed");
      // 回位后同值跳过：不再重复下发（幂等，不产生多余 ACP 调用）。
      const again = await harness.send(sessionId, "chat-4", "m-dsh-think-4");
      expect(await harness.waitTerminal(String(again.run_id))).toBe("run.completed");

      const plain = await harness.createSession();
      const third = await harness.send(String(plain.session_id), "chat-5", "m-dsh-think-5");
      expect(await harness.waitTerminal(String(third.run_id))).toBe("run.completed");

      const records = readFileSync(configFile, "utf8")
        .trim()
        .split(/\r?\n/)
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as { configId: string; value: string });
      expect(records.map((record) => record.configId)).toEqual([
        "reasoning_effort",
        "reasoning_effort",
        "reasoning_effort",
      ]);
      expect(records.map((record) => record.value)).toEqual(["high", "minimal", "high"]);
      await harness.shutdown();
    } finally {
      if (previous === undefined) delete process.env.FAKE_DSH_CONFIG_FILE;
      else process.env.FAKE_DSH_CONFIG_FILE = previous;
    }
  });
});

describe("DshAdapter：按会话选模型与供应商消费映射（M7-06 / ADR-024）", () => {
  it("session.create.model → ACP set_config_option（model=[provider,model]）；未知模型不设置", { timeout: 60_000 }, async () => {
    const configFile = join(mkdtempSync(join(tmpdir(), "fake-dsh-model-")), "config.jsonl");
    const previous = process.env.FAKE_DSH_CONFIG_FILE;
    process.env.FAKE_DSH_CONFIG_FILE = configFile;
    try {
      const { harness } = await initializedHarness();
      // 明确指定第二个广告模型（value = ["aether-unit","fake-model-2"]）。
      const created = await harness.requestResult("session.create", { model: "fake-model-2" });
      expect(created.model).toBe("fake-model-2");
      const plain = await harness.requestResult("session.create", { model: "unknown-model" });
      expect(plain.model).toBe("unknown-model");

      const records = readFileSync(configFile, "utf8")
        .trim()
        .split(/\r?\n/)
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as { configId: string; value: string });
      const modelSets = records.filter((record) => record.configId === "model");
      expect(modelSets).toHaveLength(1);
      expect(modelSets[0]?.value).toBe('["aether-unit","fake-model-2"]');
      // 无匹配 → 不产生设置调用（保持 provider 默认）。
      expect(
        harness.stderr.some((line) => line.includes("不在可用模型选项内")),
      ).toBe(true);
      await harness.shutdown();
    } finally {
      if (previous === undefined) delete process.env.FAKE_DSH_CONFIG_FILE;
      else process.env.FAKE_DSH_CONFIG_FILE = previous;
    }
  });

  it("消费映射 env → overlay patch 含 provider 分层配置（apiKeyEnv 引用；无密钥值）", { timeout: 60_000 }, async () => {
    const home = mkdtempSync(join(tmpdir(), "fake-dsh-provider-"));
    const keys = [
      "AETHER_PROVIDER_BASE_URL",
      "AETHER_PROVIDER_ID",
      "AETHER_PROVIDER_ENV_KEY",
      "AETHER_PROVIDER_MODELS",
      "AETHER_PROVIDER_MODEL",
    ] as const;
    const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]])) as Record<
      (typeof keys)[number],
      string | undefined
    >;
    process.env.AETHER_PROVIDER_BASE_URL = "https://gateway.example.com/open/v1";
    process.env.AETHER_PROVIDER_ID = "01J00000000000000000000P03";
    process.env.AETHER_PROVIDER_ENV_KEY = "DEEPSEEK_API_KEY";
    process.env.AETHER_PROVIDER_MODEL = "prov-model";
    process.env.AETHER_PROVIDER_MODELS = JSON.stringify([{ id: "prov-model", name: "prov-model" }]);
    try {
      const harness = new Harness({}, home);
      await harness.start();
      await harness.requestResult("initialize", {});
      const patch = readFileSync(join(home, "aether-dsh-acp.patch.yml"), "utf8");
      expect(patch).toContain("provider: aether-01J00000000000000000000P03");
      // 实测：acp 行缺省模型缺失时 DSH 不注册 provider 模型选项 → 必须写入 model。
      expect(patch).toContain("model: prov-model");
      expect(patch).toContain('"apiKeyEnv":"DEEPSEEK_API_KEY"');
      expect(patch).toContain('"baseURL":"https://gateway.example.com/open/v1"');
      expect(patch).toContain('"prov-model"');
      expect(patch).not.toContain("sk-");
      await harness.shutdown();
    } finally {
      for (const key of keys) {
        const value = previous[key];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});

describe("M7-09/ADR-027 系统提示词侧信道", () => {
  it("session.create.system_prompt → 侧信道文件（按会话 id）；dispose 删除；未提供不写", {
    timeout: 60_000,
  }, async () => {
    const harness = new Harness();
    await harness.start();
    const prompt =
      "<!-- aether:preset:01J00000000000000000000P02 -->\n你是资深软件工程师\n\n# 工作区约定（记忆文件注入，优先级低于系统提示）\n来源：AGENTS.md\n\n工作区约定内容";
    const created = await harness.requestResult("session.create", { system_prompt: prompt });
    expect(created.has_system_prompt).toBe(true);
    expect(created.system_prompt_effective).toBe(true);
    const sessionId = String(created.session_id);
    const promptDir = join(harness.home, "aether-bridge", "prompts");
    const promptFile = promptFilePath(promptDir, sessionId);
    expect(readFileSync(promptFile, "utf8")).toBe(prompt);

    // 未提供 system_prompt：不回显、不写文件，生效位为 null/缺省。
    const plain = await harness.requestResult("session.create", {});
    expect(plain.has_system_prompt).toBe(false);
    expect(plain.system_prompt_effective).toBeNull();
    const plainFile = promptFilePath(promptDir, String(plain.session_id));
    expect(existsSync(plainFile)).toBe(false);

    // dispose：删除侧信道文件。
    await harness.requestResult("session.dispose", { session_id: sessionId });
    expect(existsSync(promptFile)).toBe(false);

    // 侧信道写失败：核心已下发（true），但生效位必须为 false（不得假装生效）。
    // 用同名文件占位 `prompts/` 目录，使 writeFileSync 报 ENOTDIR。
    rmSync(promptDir, { recursive: true, force: true });
    writeFileSync(promptDir, "blocked", "utf8");
    const failed = await harness.requestResult("session.create", {
      system_prompt: prompt,
    });
    expect(failed.has_system_prompt).toBe(true);
    expect(failed.system_prompt_effective).toBe(false);
    await harness.requestResult("session.dispose", { session_id: String(failed.session_id) });
    await harness.shutdown();
  });
});

describe("DshAdapter: per-session provider（ADR-028 v0.9）", () => {
  it("旧会话补选复制会话状态；两会话 DSH_HOME/patch/密钥隔离且不继承 broker token", {
    timeout: 120_000,
  }, async () => {
    const envFile = join(mkdtempSync(join(tmpdir(), "fake-dsh-env-")), "env.jsonl");
    const previousEnvFile = process.env.FAKE_DSH_ENV_FILE;
    process.env.FAKE_DSH_ENV_FILE = envFile;
    const home = mkdtempSync(join(tmpdir(), "fake-dsh-legacy-"));
    const homes = mkdtempSync(join(tmpdir(), "fake-dsh-sessions-"));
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
                  base_url: "https://a.example.com/open/v1",
                  api_key: "fake-key-a",
                  auth_env: "DEEPSEEK_API_KEY",
                };
              }
              if (providerId === "01J0000000000000000000PB") {
                return {
                  base_url: "https://b.example.com/open/v1",
                  api_key: "fake-key-b",
                  auth_env: "DEEPSEEK_API_KEY",
                };
              }
              throw new Error(`unknown provider ${providerId}`);
            },
          },
        },
        home,
      );
      await harness.start();
      await harness.requestResult("initialize", {});
      const legacy = await harness.requestResult("session.create", {});
      const nativeId = String(legacy["native_id"]);
      const legacySend = await harness.requestResult("session.send", {
        session_id: nativeId,
        client_msg_id: "m7-10-dsh-legacy",
        text: "remember:DSH-THREAD-SECRET",
      });
      expect(await harness.waitTerminal(String(legacySend["run_id"]))).toBe("run.completed");

      const reselected = await harness.requestResult("session.create", {
        native_id: nativeId,
        provider_id: "01J0000000000000000000PA",
        model: "fake-model-2",
      });
      expect(reselected["resumed"]).toBe(true);
      const recall = await harness.requestResult("session.send", {
        session_id: nativeId,
        client_msg_id: "m7-10-dsh-recall",
        text: "recall",
      });
      expect(await harness.waitTerminal(String(recall["run_id"]))).toBe("run.completed");
      const completed = harness
        .runEvents(String(recall["run_id"]))
        .find((frame) => frame.params?.type === "message.completed");
      expect(JSON.stringify(completed?.params)).toContain("DSH-THREAD-SECRET");

      const homeA = join(homes, nativeId);
      expect(existsSync(join(homeA, "aether-dsh-acp.patch.yml"))).toBe(true);
      expect(readFileSync(join(homeA, "aether-dsh-acp.patch.yml"), "utf8")).toContain(
        "https://a.example.com/open/v1",
      );

      const second = await harness.requestResult("session.create", {
        provider_id: "01J0000000000000000000PB",
        model: "fake-model",
      });
      const secondId = String(second["session_id"]);
      const secondSend = await harness.requestResult("session.send", {
        session_id: secondId,
        client_msg_id: "m7-10-dsh-second",
        text: "chat",
      });
      expect(await harness.waitTerminal(String(secondSend["run_id"]))).toBe("run.completed");

      const records = readFileSync(envFile, "utf8")
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line) as Record<string, string | undefined>);
      const aHome = records.find(
        (record) =>
          typeof record.DSH_HOME === "string" &&
          readFileSync(join(record.DSH_HOME, "aether-dsh-acp.patch.yml"), "utf8").includes(
            "https://a.example.com/open/v1",
          ),
      )?.DSH_HOME;
      const bHome = records.find(
        (record) =>
          typeof record.DSH_HOME === "string" &&
          readFileSync(join(record.DSH_HOME, "aether-dsh-acp.patch.yml"), "utf8").includes(
            "https://b.example.com/open/v1",
          ),
      )?.DSH_HOME;
      expect(aHome).toBeTruthy();
      expect(bHome).toBeTruthy();
      expect(aHome).not.toBe(bHome);
      const aRecord = records.find((record) => record.DSH_HOME === aHome);
      const bRecord = records.find((record) => record.DSH_HOME === bHome);
      expect(aRecord?.DEEPSEEK_API_KEY).toBe("fake-key-a");
      expect(bRecord?.DEEPSEEK_API_KEY).toBe("fake-key-b");
      for (const record of records) {
        expect(record.AETHER_CREDENTIAL_BROKER).toBeUndefined();
      }
      expect(calls).toContain("01J0000000000000000000PA:dsh");
      expect(calls).toContain("01J0000000000000000000PB:dsh");

      await harness.requestResult("session.dispose", { session_id: secondId });
      expect(bHome !== undefined && existsSync(bHome)).toBe(false);
      expect(existsSync(home)).toBe(true);
    } finally {
      if (previousEnvFile === undefined) delete process.env.FAKE_DSH_ENV_FILE;
      else process.env.FAKE_DSH_ENV_FILE = previousEnvFile;
    }
  });

  it("provider 会话 Mode R：适配器重启后 native_id 索引恢复原 per-session home", {
    timeout: 120_000,
  }, async () => {
    const homes = mkdtempSync(join(tmpdir(), "fake-dsh-provider-mode-r-"));
    const home = mkdtempSync(join(tmpdir(), "fake-dsh-legacy-mode-r-"));
    const credentialClient = {
      get: async (providerId: string) => {
        if (providerId !== "01J0000000000000000000PA") {
          throw new Error(`unknown provider ${providerId}`);
        }
        return {
          base_url: "https://a.example.com/open/v1",
          api_key: "fake-key-a",
          auth_env: "DEEPSEEK_API_KEY",
        };
      },
    };
    const first = new Harness({ sessionHomesDir: homes, credentialClient }, home);
    await first.start();
    await first.requestResult("initialize", {});
    const created = await first.requestResult("session.create", {
      provider_id: "01J0000000000000000000PA",
      model: "fake-model",
    });
    const nativeId = String(created.native_id);
    const remember = await first.requestResult("session.send", {
      session_id: nativeId,
      client_msg_id: "m12-dsh-provider-r1",
      text: "remember:AETHER-PROVIDER-TOKEN",
    });
    expect(await first.waitTerminal(String(remember["run_id"]))).toBe("run.completed");
    await first.shutdown();

    // 适配器重启：per-session home 必须保留，索引把 native id 映射回原 home key。
    expect(existsSync(join(homes, "provider-homes.json"))).toBe(true);
    const second = new Harness({ sessionHomesDir: homes, credentialClient }, home);
    await second.start();
    await second.requestResult("initialize", {});
    const resumed = await second.requestResult("session.create", {
      native_id: nativeId,
      provider_id: "01J0000000000000000000PA",
      model: "fake-model",
    });
    expect(resumed["resumed"]).toBe(true);
    const recall = await second.requestResult("session.send", {
      session_id: nativeId,
      client_msg_id: "m12-dsh-provider-r2",
      text: "recall",
    });
    expect(await second.waitTerminal(String(recall["run_id"]))).toBe("run.completed");
    const completed = second
      .runEvents(String(recall["run_id"]))
      .find((frame) => frame.params?.type === "message.completed");
    expect(JSON.stringify(completed?.params)).toContain("AETHER-PROVIDER-TOKEN");
    await second.shutdown();
  });
});

describe("DshAdapter：会话工作区（session.create.workspace）", () => {
  it("memory_tools → ACP session/new.mcpServers + tool.resolve 回环（T2-3）", { timeout: 60_000 }, async () => {
    const { harness } = await initializedHarness();
    const created = await harness.requestResult("session.create", {
      memory_tools: ["memory.read"],
      aether_session_id: "01J00000000000000000000S01",
    });
    const sessions = JSON.parse(
      readFileSync(join(harness.home, "fake-dsh-sessions.json"), "utf8"),
    ) as {
      sessions: Record<string, { mcpServers?: Array<{ type?: string; name?: string; url?: string }> }>;
    };
    const server = sessions.sessions[String(created.session_id)]?.mcpServers?.[0];
    expect(server?.type).toBe("http");
    expect(server?.name).toBe("aether-memory");
    expect(server?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp\//);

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
  });

  it("workspace → ACP session/new.cwd；未提供时使用适配器 CLI 缺省", { timeout: 60_000 }, async () => {
    const { harness } = await initializedHarness();
    const workspace = mkdtempSync(join(tmpdir(), "aether-dsh-ws-"));
    const scoped = await harness.requestResult("session.create", { workspace });
    const scopedRun = await harness.send(String(scoped.session_id), "chat", "dsh-ws-1");
    expect(await harness.waitTerminal(String(scopedRun.run_id))).toBe("run.completed");

    const plain = await harness.requestResult("session.create", {});
    const plainRun = await harness.send(String(plain.session_id), "chat", "dsh-ws-2");
    expect(await harness.waitTerminal(String(plainRun.run_id))).toBe("run.completed");

    const sessions = JSON.parse(
      readFileSync(join(harness.home, "fake-dsh-sessions.json"), "utf8"),
    ) as { sessions: Record<string, { cwd?: string | null }> };
    const scopedCwd = sessions.sessions[String(scoped.session_id)]?.cwd;
    const plainCwd = sessions.sessions[String(plain.session_id)]?.cwd;
    // 会话工作区 → ACP `session/new` 的 cwd（agent 工作区边界）。
    expect(realpathSync(String(scopedCwd))).toBe(realpathSync(workspace));
    // 未下发 workspace → 适配器 CLI 缺省 `--workspace`。
    expect(realpathSync(String(plainCwd))).toBe(realpathSync(harness.workspace));
  });
});

describe("DSH ACP initialize 预算（ADR-043 / M7-03 冷启动）", () => {
  it("isolated/per-session profile 首轮 initialize 预算为 30s（可 env 覆盖）", () => {
    expect(ACP_INITIALIZE_TIMEOUT_MS).toBe(30_000);
    expect(dshInitializeTimeoutMs({})).toBe(30_000);
    expect(dshInitializeTimeoutMs({ AETHER_DSH_INIT_TIMEOUT_MS: "45000" })).toBe(45_000);
    expect(dshInitializeTimeoutMs({ AETHER_DSH_INIT_TIMEOUT_MS: "999999" })).toBe(300_000);
    expect(dshInitializeTimeoutMs({ AETHER_DSH_INIT_TIMEOUT_MS: "bad" })).toBe(30_000);
  });
});

describe("ADR-048 DSH Skill 视图投递", () => {
  it("session.create skill_dirs 注入 skill-filesystem customSkillDirs（预启动后按新配置重启）", { timeout: 60_000 }, async () => {
    const harness = new Harness();
    await harness.start();
    await harness.requestResult("initialize", {});
    const skillRoot = join(harness.home, "views", "deepseek-harness", "skills");
    const created = await harness.requestResult("session.create", {
      skill_dirs: [skillRoot, skillRoot, "  "],
    });
    expect(created.session_id).toBeTruthy();
    const patch = readFileSync(join(harness.home, "aether-dsh-acp.patch.yml"), "utf8");
    expect(patch).toContain("- id: skill-filesystem");
    expect(patch).toContain("customSkillDirs:");
    expect(patch).toContain(JSON.stringify(skillRoot));
    expect(patch.split(JSON.stringify(skillRoot)).length - 1).toBe(1);
    await harness.shutdown();
  });
});
