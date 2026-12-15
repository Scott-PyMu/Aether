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

  it("非 Grok 运行时只返回兼容且启用的供应商模型并去重", async () => {
    client.providersList.mockResolvedValue({
      providers: [
        provider("anthropic", "anthropic", {
          models: [
            {
              id: "m1",
              model_id: "claude-opus",
              display_name: "Claude Opus",
              enabled: true,
            },
            {
              id: "m2",
              model_id: "claude-sonnet",
              display_name: "Claude Sonnet",
              enabled: false,
            },
          ],
        }),
        provider("disabled", "anthropic", {
          enabled: false,
          models: [
            {
              id: "m3",
              model_id: "claude-disabled",
              display_name: "Disabled",
              enabled: true,
            },
          ],
        }),
        provider("deepseek", "deepseek", {
          models: [
            {
              id: "m4",
              model_id: "claude-opus",
              display_name: "Duplicate",
              enabled: true,
            },
            {
              id: "m5",
              model_id: "deepseek-v4-pro",
              display_name: "DeepSeek V4 Pro",
              enabled: true,
            },
          ],
        }),
      ],
    });
    await expect(botsIpc.listModelOptions("claude-code")).resolves.toEqual([
      { id: "claude-opus", label: "Claude Opus" },
      { id: "deepseek-v4-pro", label: "DeepSeek V4 Pro" },
    ]);
    await expect(botsIpc.listModelOptions("mock")).resolves.toEqual([]);
  });

  it("grok-build 读取 runtime_models_fetch 并过滤 auto", async () => {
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
