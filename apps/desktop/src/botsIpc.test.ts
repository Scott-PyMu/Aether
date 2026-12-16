import { beforeEach, describe, expect, it, vi } from "vitest";

const { client } = vi.hoisted(() => ({
  client: {
    providersList: vi.fn(),
    runtimeModelsFetch: vi.fn(),
    runtimesList: vi.fn(),
  },
}));

vi.mock("@aether/protocol", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@aether/protocol")>();
  return { ...actual, client };
});

import { botsIpc, dedupeBotModelOptions, withRuntimeAvailability } from "./bots";
import type { BotEntry } from "./bots";
import type { ProviderEntry } from "./providers";
import type { RuntimeInfo } from "./session";

function provider(
  id: string,
  type: ProviderEntry["type"],
  overrides: Partial<ProviderEntry> = {},
): ProviderEntry {
  return {
    id,
    name: id,
    type,
    base_url: null,
    api_key_ref: null,
    enabled: true,
    is_builtin: false,
    created_at: 1,
    updated_at: 1,
    models: [],
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("botsIpc 运行时与模型选项", () => {
  it("listRuntimes 按工作区透传 runtimes_list（SSH 工作区探测远端运行时）", async () => {
    const local = [{ id: "claude-code", name: "Claude Code" }];
    client.runtimesList.mockResolvedValueOnce(local);
    await expect(botsIpc.listRuntimes()).resolves.toEqual(local);
    expect(client.runtimesList).toHaveBeenLastCalledWith(undefined);

    const remote = [
      { id: "claude-code", name: "Claude Code" },
      { id: "grok-build", name: "Grok Build" },
    ];
    client.runtimesList.mockResolvedValueOnce(remote);
    await expect(botsIpc.listRuntimes("01J0000000000000000000W01")).resolves.toEqual(remote);
    expect(client.runtimesList).toHaveBeenLastCalledWith({
      workspace_id: "01J0000000000000000000W01",
    });
    expect(client.runtimesList).toHaveBeenCalledTimes(2);
  });

  it("listProviders 返回 providers_list 的供应商与模型", async () => {
    const entries = [
      provider("anthropic", "anthropic", {
        name: "Anthropic",
        models: [
          {
            id: "m1",
            model_id: "claude-opus",
            display_name: "Claude Opus",
            enabled: true,
          },
        ],
      }),
    ];
    client.providersList.mockResolvedValueOnce({ providers: entries });
    await expect(botsIpc.listProviders()).resolves.toEqual(entries);
    expect(client.providersList).toHaveBeenCalledTimes(1);
  });

  it("listModelOptions 读取账号登录运行时的内部模型（保留 Auto），支持工作区探测", async () => {
    const result = {
      models: [
        { id: "auto", display_name: "Auto", default: true },
        { id: "grok-4", display_name: "", default: false },
      ],
      source: "cli",
      fetched_at: 1,
    };
    client.runtimeModelsFetch.mockResolvedValueOnce(result);
    await expect(botsIpc.listModelOptions("grok-build")).resolves.toEqual([
      { id: "auto", label: "Auto" },
      { id: "grok-4", label: "grok-4" },
    ]);
    expect(client.runtimeModelsFetch).toHaveBeenLastCalledWith({ runtime_id: "grok-build" });

    client.runtimeModelsFetch.mockResolvedValueOnce(result);
    await expect(
      botsIpc.listModelOptions("grok-build", "01J0000000000000000000W01"),
    ).resolves.toEqual([
      { id: "auto", label: "Auto" },
      { id: "grok-4", label: "grok-4" },
    ]);
    expect(client.runtimeModelsFetch).toHaveBeenLastCalledWith({
      runtime_id: "grok-build",
      workspace_id: "01J0000000000000000000W01",
    });
    expect(client.providersList).not.toHaveBeenCalled();
  });

  it("usesAccountLoginRuntime 识别 Grok / Cursor 登录运行时", async () => {
    const { usesAccountLoginRuntime } = await import("./bots");
    expect(usesAccountLoginRuntime("grok-build")).toBe(true);
    expect(usesAccountLoginRuntime("cursor")).toBe(true);
    expect(usesAccountLoginRuntime("cursor-agent")).toBe(true);
    expect(usesAccountLoginRuntime("claude-code")).toBe(false);
    expect(usesAccountLoginRuntime("")).toBe(false);
  });

  it("dedupeBotModelOptions 保留首个同 id 选项", () => {
    expect(
      dedupeBotModelOptions([
        { id: "a", label: "first" },
        { id: "b", label: "second" },
        { id: "a", label: "dup" },
      ]),
    ).toEqual([
      { id: "a", label: "first" },
      { id: "b", label: "second" },
    ]);
  });

  it("withRuntimeAvailability 将工作区断开/禁用的运行时映射为 Agent 不可用", () => {
    const bot: BotEntry = {
      id: "01J00000000000000000000B01",
      name: "审查",
      description: "",
      avatar_ref: null,
      runtime_id: "grok-build",
      execution_target: "follow_session",
      execution_workspace_id: null,
      model_id: "grok-4",
      thinking_depth: null,
      model_fallback: [],
      system_prompt: "",
      permission: { full_access: false, rules: {} },
      tool_allowlist: [],
      delegate_limit: 5,
      accepts_from: ["general_assistant"],
      can_delegate_to: [],
      memory_enabled: true,
      archived_at: null,
      is_builtin: false,
      created_at: 1,
      updated_at: 1,
      availability: {
        available: true,
        missing_dependencies: [],
        isolation_level: "prompt_only",
      },
    };
    const runtime = (status: RuntimeInfo["status"], id = "grok-build"): RuntimeInfo => ({
      id,
      name: id,
      kind: id,
      version: "0.1.1",
      protocol: "1.0",
      capabilities: [],
      enabled: status !== "disabled",
      status,
    });

    expect(withRuntimeAvailability(bot, [runtime("ready")])).toBe(bot);
    const degraded = withRuntimeAvailability(bot, [runtime("degraded")]);
    expect(degraded.availability.available).toBe(false);
    expect(degraded.availability.missing_dependencies).toEqual(["运行时不可用: grok-build"]);
    const disabled = withRuntimeAvailability(bot, [runtime("disabled")]);
    expect(disabled.availability.available).toBe(false);
    expect(disabled.availability.missing_dependencies).toEqual(["运行时已禁用: grok-build"]);
    const starting = withRuntimeAvailability(bot, [runtime("starting")]);
    expect(starting.availability.missing_dependencies).toEqual(["运行时未就绪: grok-build"]);
    // 其他运行时的状态不影响本 Bot；后端已报告的缺失依赖保持不变。
    expect(withRuntimeAvailability(bot, [runtime("disabled", "claude-code")])).toBe(bot);
    const missing = {
      ...bot,
      availability: {
        ...bot.availability,
        available: false,
        missing_dependencies: ["缺失模型: grok-4"],
      },
    };
    expect(withRuntimeAvailability(missing, [runtime("degraded")])).toBe(missing);

    const remoteBot = {
      ...bot,
      execution_target: "workspace" as const,
      execution_workspace_id: "01J0000000000000000000W01",
    };
    expect(
      withRuntimeAvailability(remoteBot, [runtime("degraded")], {
        workspaceId: "01J0000000000000000000W02",
        transport: "local",
      }),
    ).toBe(remoteBot);
    expect(
      withRuntimeAvailability(remoteBot, [runtime("degraded")], {
        workspaceId: "01J0000000000000000000W01",
        transport: "ssh",
      }).availability.available,
    ).toBe(false);
    const localBot = { ...bot, execution_target: "local" as const };
    expect(
      withRuntimeAvailability(localBot, [runtime("degraded")], {
        workspaceId: "01J0000000000000000000W01",
        transport: "ssh",
      }),
    ).toBe(localBot);
    const followBot = { ...bot, execution_target: "follow_session" as const };
    expect(
      withRuntimeAvailability(followBot, [runtime("degraded")], {
        workspaceId: "01J0000000000000000000W01",
        transport: "ssh",
        sessionWorkspaceId: "01J0000000000000000000W02",
      }),
    ).toBe(followBot);
    expect(
      withRuntimeAvailability(followBot, [runtime("degraded")], {
        workspaceId: "01J0000000000000000000W01",
        transport: "ssh",
        sessionWorkspaceId: "01J0000000000000000000W01",
      }).availability.available,
    ).toBe(false);
  });
});
