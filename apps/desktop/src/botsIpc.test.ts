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

import { botsIpc, dedupeBotModelOptions } from "./bots";
import type { ProviderEntry } from "./providers";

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
  it("listRuntimes 读取 runtimes_list", async () => {
    client.runtimesList.mockResolvedValueOnce([{ id: "claude-code", name: "Claude Code" }]);
    await expect(botsIpc.listRuntimes()).resolves.toEqual([
      { id: "claude-code", name: "Claude Code" },
    ]);
    expect(client.runtimesList).toHaveBeenCalledTimes(1);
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

  it("listModelOptions 读取账号登录运行时的内部模型并过滤 auto", async () => {
    client.runtimeModelsFetch.mockResolvedValueOnce({
      models: [
        { id: "auto", display_name: "Auto", default: true },
        { id: "grok-4", display_name: "", default: false },
      ],
      source: "cli",
      fetched_at: 1,
    });
    await expect(botsIpc.listModelOptions("grok-build")).resolves.toEqual([
      { id: "grok-4", label: "grok-4" },
    ]);
    expect(client.runtimeModelsFetch).toHaveBeenCalledWith({ runtime_id: "grok-build" });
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
});
