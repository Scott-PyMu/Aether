import { describe, expect, it, vi } from "vitest";

import { parseArgs, runCli, withDiscoveredArgs } from "./cli";
import { GrokBuildAdapter } from "./grok-adapter";
import { GrokProbeError } from "./grok-probe";

function adapterWith(overrides: Record<string, unknown> = {}): GrokBuildAdapter {
  const writes: string[] = [];
  const adapter = new GrokBuildAdapter({
    lines: (async function* () {})() as AsyncIterable<string>,
    writeLine: async (line: string) => {
      writes.push(line);
    },
    stderr: () => {},
    exit: () => {},
    cli: { bin: "grok", workspace: "/tmp" },
    sessionStorePath: "/tmp/aether-grok-sessions-test.json",
    skipProbe: true,
    ...overrides,
  } as never);
  (adapter as any).writes = writes;
  return adapter;
}

function session(adapter: GrokBuildAdapter, id = "s-1"): any {
  return (adapter as any).sessions.get(id);
}

describe("GrokBuildAdapter：初始化 / 会话 / 运行时命令（ADR-046）", () => {
  it("initialize 并行探测：版本/登录态/系统提示词/auto-update", async () => {
    const stderr: string[] = [];
    const adapter = adapterWith({
      skipProbe: false,
      stderr: (line: string) => stderr.push(line),
      probe: {
        version: vi.fn(async () => "2026.08.11-e8db854"),
        auth: vi.fn(async () => ({ state: "authenticated", account: "a@b.c" })),
        systemPromptMode: vi.fn(async () => "file"),
        detectNoAutoUpdate: vi.fn(async () => true),
      },
    });
    const result = await (adapter as any).onInitialize();
    expect(result.auth_state).toBe("authenticated");
    expect(result.cli_version).toBe("2026.08.11-e8db854");
    expect(stderr.join("")).toContain("旧 Cursor CLI");
  });

  it("initialize CLI 缺失 → capability_missing + runtime_cli_missing", async () => {
    const adapter = adapterWith({
      skipProbe: false,
      probe: {
        version: vi.fn(async () => null),
        auth: vi.fn(async () => ({ state: "cli_missing" })),
        systemPromptMode: vi.fn(async () => "prefix"),
        detectNoAutoUpdate: vi.fn(async () => false),
      },
    });
    await expect((adapter as any).onInitialize()).rejects.toMatchObject({
      data: { business_code: "runtime_cli_missing" },
    });
  });

  it("initialize 已登录 + 旧 CLI 缺少 auto-update flag → 不传 flag", async () => {
    const adapter = adapterWith({
      skipProbe: false,
      probe: {
        version: vi.fn(async () => "2025.1.1"),
        auth: vi.fn(async () => ({ state: "authenticated" })),
        systemPromptMode: vi.fn(async () => "append"),
        detectNoAutoUpdate: vi.fn(async () => false),
      },
    });
    await (adapter as any).onInitialize();
    expect((adapter as any).buildArgs({})).toEqual(["acp"]);
  });

  it("skipProbe 初始化直接返回能力", async () => {
    const adapter = adapterWith();
    const result = await (adapter as any).onInitialize();
    expect(result.acknowledged).toBe(true);
    expect(result.capabilities).toContain("session.create");
  });

  it("session.create：新会话探测登录态；未登录/CLI 缺失分别报错", async () => {
    const adapter = adapterWith({
      skipProbe: false,
      probe: {
        auth: vi
          .fn()
          .mockResolvedValueOnce({ state: "unauthenticated" })
          .mockResolvedValueOnce({ state: "cli_missing" }),
      },
    });
    await expect((adapter as any).onCreateSession({})).rejects.toMatchObject({
      data: { business_code: "runtime_auth_required" },
    });
    await expect((adapter as any).onCreateSession({})).rejects.toMatchObject({
      data: { business_code: "runtime_cli_missing" },
    });
  });

  it("session.create：显式 native_id UUID 视为恢复；非法 native_id 拒绝", async () => {
    const adapter = adapterWith();
    const created = await (adapter as any).onCreateSession({
      native_id: "11111111-1111-4111-8111-111111111111",
      model: "grok-4.7",
    });
    expect(created.resumed).toBe(true);
    await expect((adapter as any).onCreateSession({ native_id: 42 })).rejects.toMatchObject({
      code: -32602,
    });
  });

  it("session.create：read_only/workspace/system_prompt 参数落库", async () => {
    const adapter = adapterWith();
    const created = await (adapter as any).onCreateSession({
      title: "t",
      permission_mode: "read_only",
      workspace: "/w",
      system_prompt: "sys",
    });
    const state = session(adapter, created.session_id);
    expect(state.permissionMode).toBe("read_only");
    expect(state.workspace).toBe("/w");
    expect(state.systemPrompt).toBe("sys");
  });

  it("tools.list / session.send / dispose / pause / interrupt 错误边界", async () => {
    const adapter = adapterWith();
    expect((adapter as any).onToolsList({}).tools.length).toBeGreaterThan(0);
    expect(() => (adapter as any).onToolsList({ session_id: "missing" })).toThrow(/会话不存在/);
    await expect(
      (adapter as any).onSend({ session_id: "missing", text: "x" }),
    ).rejects.toThrow(/会话不存在/);
    const created = await (adapter as any).onCreateSession({});
    await expect(
      (adapter as any).onSend({ session_id: created.session_id }),
    ).rejects.toThrow(/缺少 text/);
    expect((adapter as any).onInterrupt({ session_id: created.session_id })).toEqual({
      interrupted: false,
    });
    expect((adapter as any).onPause({ session_id: created.session_id }).paused).toBe(true);
    expect((adapter as any).onDispose({ session_id: created.session_id }).disposed).toBe(true);
    expect(() => (adapter as any).onDispose({ session_id: created.session_id })).toThrow(
      /会话不存在/,
    );
  });

  it("session.send 幂等：相同 client_msg_id 返回 duplicate", async () => {
    const adapter = adapterWith();
    (adapter as any).driveRun = vi.fn(async () => {});
    const created = await (adapter as any).onCreateSession({});
    const first = await (adapter as any).onSend({
      session_id: created.session_id,
      client_msg_id: "c-1",
      text: "hi",
    });
    const second = await (adapter as any).onSend({
      session_id: created.session_id,
      client_msg_id: "c-1",
      text: "hi",
    });
    expect(second.duplicate).toBe(true);
    expect(second.run_id).toBe(first.run_id);
  });

  it("session.send 拒绝非 message_append 的 subagent_context", async () => {
    const adapter = adapterWith();
    const created = await (adapter as any).onCreateSession({});
    await expect(
      (adapter as any).onSend({
        session_id: created.session_id,
        text: "hi",
        subagent_context: { mode: "fork", version: 1, block: "" },
      }),
    ).rejects.toMatchObject({ code: -32602 });
  });

  it("auth.status：缓存 + 未登录 + probe 错误", async () => {
    const auth = vi
      .fn()
      .mockResolvedValueOnce({ state: "authenticated", account: "a@b.c" })
      .mockResolvedValueOnce({ state: "unauthenticated" });
    const adapter = adapterWith({ probe: { auth } });
    const first = await (adapter as any).onAuthStatus();
    const cached = await (adapter as any).onAuthStatus();
    expect(first.state).toBe("authenticated");
    expect(cached.state).toBe("authenticated");
    expect(auth).toHaveBeenCalledTimes(1);
    (adapter as any).authCache = null;
    (adapter as any).authState = "unknown";
    (adapter as any).authAccount = undefined;
    expect((await (adapter as any).onAuthStatus()).state).toBe("unauthenticated");

    const failing = adapterWith({
      probe: { auth: vi.fn(async () => { throw new GrokProbeError("x", "runtime_cli_missing"); }) },
    });
    await expect((failing as any).onAuthStatus()).rejects.toMatchObject({
      data: { business_code: "runtime_cli_missing" },
    });
  });

  it("models.list：ACP 成功缓存 + ACP 失败回退 grok models + 未登录", async () => {
    const models = [
      { id: "auto", display_name: "Auto", default: true },
      { id: "grok-4.7", display_name: "Grok 4.7", default: false },
    ];
    const adapter = adapterWith({
      probe: { auth: vi.fn(async () => ({ state: "authenticated" })), models: vi.fn(async () => models) },
    });
    (adapter as any).acpModels = vi.fn(async () => models);
    const first = await (adapter as any).onModelsList();
    expect(first.source).toBe("acp session/new");
    const cached = await (adapter as any).onModelsList();
    expect(cached).toBe(first);

    (adapter as any).modelsCache = null;
    (adapter as any).acpModels = vi.fn(async () => {
      throw new Error("acp failed");
    });
    const fallback = await (adapter as any).onModelsList();
    expect(fallback.source).toBe("grok models");

    const unauth = adapterWith({
      probe: { auth: vi.fn(async () => ({ state: "unauthenticated" })) },
    });
    await expect((unauth as any).onModelsList()).rejects.toMatchObject({
      data: { business_code: "runtime_auth_required" },
    });
  });

  it("auth.login：已登录直接返回；pending 返回 URL/设备码；缺失 URL 给 detail", async () => {
    const authenticated = adapterWith({
      probe: { auth: vi.fn(async () => ({ state: "authenticated", account: "a@b.c" })) },
    });
    expect(await (authenticated as any).onAuthLogin()).toMatchObject({
      state: "authenticated",
      account: "a@b.c",
    });

    const stop = vi.fn();
    const login = {
      pid: 1,
      output: "",
      info: { loginUrl: "https://x", deviceCode: "ABCD" },
      stop,
    };
    const pending = adapterWith({
      probe: {
        auth: vi.fn(async () => ({ state: "unauthenticated" })),
        login: vi.fn(async () => login),
      },
    });
    const result = await (pending as any).onAuthLogin();
    expect(result.state).toBe("pending");
    expect(result.login_url).toBe("https://x");
    expect(result.device_code).toBe("ABCD");

    const missing = adapterWith({
      probe: {
        auth: vi.fn(async () => ({ state: "unauthenticated" })),
        login: vi.fn(async () => ({ ...login, info: {} })),
      },
    });
    expect((await (missing as any).onAuthLogin()).detail).toContain("未输出 URL");
    await (pending as any).onShutdown();
  });

  it("applyModel：set_model 成功；失败回退 set_config_option；两者失败报错", async () => {
    const adapter = adapterWith();
    const client = { request: vi.fn(async () => ({})) };
    await (adapter as any).applyModel(client, { model: "grok-4.7" }, "s");
    expect(client.request).toHaveBeenCalledWith(
      "session/set_model",
      { sessionId: "s", modelId: "grok-4.7" },
      5_000,
    );

    const fallback = {
      request: vi
        .fn()
        .mockRejectedValueOnce(new Error("no set_model"))
        .mockResolvedValueOnce({}),
    };
    await (adapter as any).applyModel(fallback, { model: "grok-4.7" }, "s");
    expect(fallback.request).toHaveBeenLastCalledWith(
      "session/set_config_option",
      { sessionId: "s", configId: "model", value: "grok-4.7" },
      5_000,
    );

    const failing = { request: vi.fn(async () => { throw new Error("no"); }) };
    await expect((adapter as any).applyModel(failing, { model: "x" }, "s")).rejects.toMatchObject({
      code: -32602,
    });
  });

  it("chooseAuthMethod：优先 cached_token，其次已登录 cursor_login", () => {
    const adapter = adapterWith();
    (adapter as any).authState = "unauthenticated";
    expect(
      (adapter as any).chooseAuthMethod({ authMethods: [{ id: "cached_token" }, { id: "cursor_login" }] }),
    ).toBe("cached_token");
    (adapter as any).authState = "authenticated";
    expect(
      (adapter as any).chooseAuthMethod({ authMethods: [{ id: "cursor_login" }] }),
    ).toBe("cursor_login");
    expect((adapter as any).chooseAuthMethod({ authMethods: [] })).toBeNull();
  });

  it("CLI 参数：launch-token / extraArgs / timeout / 错误边界", () => {
    const warnings: string[] = [];
    const parsed = parseArgs(
      [
        "--grok-bin",
        "grok",
        "--launch-token=01J00000000000000000000000",
        "--grok-arg",
        "--foo",
        "--run-timeout-ms",
        "1234",
        "--permission-timeout-ms",
        "5678",
      ],
      (line) => warnings.push(line),
    );
    expect(parsed.launchToken).toBe("01J00000000000000000000000");
    expect(parsed.extraArgs).toEqual(["--foo"]);
    expect(parsed.runTimeoutMs).toBe(1234);
    expect(parsed.permissionTimeoutMs).toBe(5678);
    expect(warnings).toEqual([]);

    parseArgs(["--grok-bin", "grok", "--launch-token=bad"], (line) => warnings.push(line));
    parseArgs(["--grok-bin", "grok", "--launch-token"], (line) => warnings.push(line));
    expect(warnings.join("")).toContain("ULID");
    expect(() => parseArgs(["--grok-bin"], () => {})).toThrow(/缺少/);
    expect(() => parseArgs(["--grok-bin", "grok", "--unknown"], () => {})).toThrow(/未知/);

    const discovered = withDiscoveredArgs(
      ["--grok-skip-probe"],
      { PATH: "C:\\bin", PATHEXT: ".EXE" },
      (path) => path === "C:\\bin\\grok.exe",
      "win32",
    );
    expect(discovered[0]).toBe("--grok-bin");
  });

  it("runCli：成功构造 adapter；参数错误 exit=2", async () => {
    const writes: string[] = [];
    const stderr: string[] = [];
    const exits: number[] = [];
    await runCli({
      argv: ["--grok-bin", "grok", "--grok-skip-probe"],
      lines: (async function* () {})(),
      writeLine: async (line: string) => {
        writes.push(line);
      },
      stderr: (line: string) => stderr.push(line),
      exit: (code: number) => exits.push(code),
    });
    expect(writes.join("")).toContain("hello");
    expect(exits).toEqual([]);
    expect(stderr).toEqual([]);

    await runCli({
      argv: ["--unknown"],
      lines: (async function* () {})(),
      writeLine: async () => {},
      stderr: (line: string) => stderr.push(line),
      exit: (code: number) => exits.push(code),
    });
    expect(exits).toEqual([2]);
    expect(stderr.join("")).toContain("参数错误");
  });

  it("buildArgs：auto-update、系统提示词文件/追加、extraArgs 顺序", () => {
    const adapter = adapterWith({
      cli: { bin: "grok", workspace: "/tmp", extraArgs: ["--x"] },
    });
    (adapter as any).noAutoUpdate = true;
    expect((adapter as any).buildArgs({ systemPromptFile: "/tmp/s.md" })).toEqual([
      "--no-auto-update",
      "--system-prompt-file",
      "/tmp/s.md",
      "--x",
      "acp",
    ]);
    expect(
      (adapter as any).buildArgs({ systemPrompt: "sys", extraArgs: ["--x"] }),
    ).toEqual(["--no-auto-update", "--append-system-prompt", "sys", "--x", "acp"]);
  });
});
