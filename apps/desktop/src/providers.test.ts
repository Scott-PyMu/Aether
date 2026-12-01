import { describe, expect, it, vi } from "vitest";

const { client } = vi.hoisted(() => ({
  client: {
    providersList: vi.fn(),
    providerCreate: vi.fn(),
    providerUpdate: vi.fn(),
    providerDelete: vi.fn(),
    providerToggle: vi.fn(),
    providerModelAdd: vi.fn(),
    providerModelToggle: vi.fn(),
    providerTest: vi.fn(),
    providerModelsFetch: vi.fn(),
  },
}));

vi.mock("@aether/protocol", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@aether/protocol")>();
  return { ...actual, client };
});

import type { ProviderEntry, ProviderModel, ProviderType } from "./providers";
import {
  deriveModelGroups,
  endpointPreview,
  ensureSelectedModelValid,
  findModelProvider,
  firstEnabledModel,
  parseProviderSelectionMemory,
  presetFor,
  providerAbbr,
  providerColor,
  providerDesc,
  providerSupportsRuntime,
  providersForRuntime,
  providersIpc,
  rememberedProvider,
  requiresProviderSelection,
  runtimeProtocol,
} from "./providers";

function model(id: string, enabled = true): ProviderModel {
  return { id: `m-${id}`, model_id: id, display_name: id, enabled };
}

function provider(
  id: string,
  type: ProviderType,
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
    models: [model("model-a")],
    ...overrides,
  };
}

describe("providers helpers", () => {
  it("官方预设/缩写/颜色/描述覆盖自定义与空名称", () => {
    expect(presetFor("anthropic")?.abbr).toBe("A");
    expect(presetFor("opencode")?.name).toBe("OpenCode Go");
    expect(presetFor("custom")).toBeNull();
    expect(providerAbbr({ name: "  demo", type: "custom" })).toBe("D");
    expect(providerAbbr({ name: "   ", type: "custom" })).toBe("?");
    expect(providerColor("google")).toContain("brand-google");
    expect(providerColor("custom")).toContain("fallback");
    expect(providerDesc(provider("p", "custom", { name: "Demo" }))).toContain("Demo");
    expect(
      providerDesc(
        provider("p", "custom", {
          name: "Demo",
          models: [model("a", false), model("b", true)],
        }),
      ),
    ).toContain("1");
  });

  it("模型分组/选择回退/反查供应商", () => {
    const a = provider("a", "openai", { updated_at: 1, models: [model("m1")] });
    const b = provider("b", "openai", { updated_at: 2, models: [model("m1")] });
    const disabled = provider("c", "openai", { enabled: false, models: [model("m1")] });
    expect(deriveModelGroups([a, disabled])).toHaveLength(1);
    expect(findModelProvider([a, b, disabled], "m1")?.id).toBe("b");

    const groups = [{ id: "a", name: "a", models: [model("m1")] }];
    expect(
      ensureSelectedModelValid({ providerId: "a", modelId: "m1" }, groups),
    ).toEqual({ providerId: "a", modelId: "m1" });
    expect(
      ensureSelectedModelValid({ providerId: "x", modelId: "nope" }, groups),
    ).toEqual({ providerId: "a", modelId: "m1" });
    expect(ensureSelectedModelValid({ providerId: "x", modelId: "nope" }, [])).toBeNull();
    expect(ensureSelectedModelValid(null, groups)).toBeNull();
  });

  it("运行时协议/必选判定/供应商兼容矩阵", () => {
    expect(runtimeProtocol("claude-code")).toBe("anthropic");
    expect(runtimeProtocol("codex")).toBe("openai");
    expect(runtimeProtocol("deepseek-harness")).toBe("dsh");
    expect(runtimeProtocol("mock")).toBeNull();
    expect(requiresProviderSelection("codex")).toBe(true);
    expect(requiresProviderSelection("mock")).toBe(false);

    const deepseek = provider("d", "deepseek", { base_url: "https://api.deepseek.com" });
    const anthropic = provider("a", "anthropic");
    const openai = provider("o", "openai");
    expect(providerSupportsRuntime(anthropic, "claude-code")).toBe(true);
    expect(providerSupportsRuntime(deepseek, "claude-code")).toBe(true);
    expect(providerSupportsRuntime(deepseek, "codex")).toBe(true);
    expect(providerSupportsRuntime(deepseek, "deepseek-harness")).toBe(true);
    expect(providerSupportsRuntime(openai, "deepseek-harness")).toBe(false);
    expect(providerSupportsRuntime(provider("c", "custom", { base_url: null }), "codex")).toBe(
      false,
    );
    expect(
      providerSupportsRuntime(provider("c", "custom", { base_url: "https://x" }), "codex"),
    ).toBe(true);
    expect(
      providerSupportsRuntime(
        provider("e", "custom", { endpoints: { openai: "https://x" } }),
        "codex",
      ),
    ).toBe(true);
    expect(providerSupportsRuntime(anthropic, null)).toBe(false);
    expect(providersForRuntime([anthropic, openai], null)).toEqual([anthropic, openai]);
    expect(providersForRuntime([anthropic, openai], "codex")).toEqual([openai]);
  });

  it("生产 IPC 映射", async () => {
    const p = provider("p1", "openai");
    client.providersList.mockResolvedValueOnce({ providers: [p] });
    await expect(providersIpc.list()).resolves.toEqual([p]);

    client.providerCreate.mockResolvedValueOnce(p);
    await expect(
      providersIpc.create({ name: "n", type: "openai", enabled: true }),
    ).resolves.toBe(p);
    client.providerUpdate.mockResolvedValueOnce(p);
    await expect(
      providersIpc.update({ id: "p1", name: "n", enabled: true }),
    ).resolves.toBe(p);

    client.providerDelete.mockResolvedValueOnce({ deleted: true });
    await expect(providersIpc.remove("p1")).resolves.toBe(true);
    expect(client.providerDelete).toHaveBeenCalledWith({ id: "p1" });

    client.providerToggle.mockResolvedValueOnce({ id: "p1", enabled: false });
    await expect(providersIpc.toggle("p1", false)).resolves.toEqual({
      id: "p1",
      enabled: false,
    });

    client.providerModelAdd.mockResolvedValueOnce(model("m2"));
    await expect(providersIpc.addModel("p1", "m2", "M2")).resolves.toEqual(model("m2"));
    expect(client.providerModelAdd).toHaveBeenCalledWith({
      provider_id: "p1",
      model_id: "m2",
      display_name: "M2",
    });

    client.providerModelToggle.mockResolvedValueOnce({ provider_id: "p1", model_id: "m2", enabled: true });
    await providersIpc.toggleModel("p1", "m2", true);
    expect(client.providerModelToggle).toHaveBeenCalledWith({
      provider_id: "p1",
      model_id: "m2",
      enabled: true,
    });

    client.providerTest.mockResolvedValueOnce({ ok: true });
    await providersIpc.test("p1");
    expect(client.providerTest).toHaveBeenLastCalledWith({ provider_id: "p1" });
    client.providerTest.mockResolvedValueOnce({ ok: true });
    await providersIpc.test("p1", "draft");
    expect(client.providerTest).toHaveBeenLastCalledWith({
      provider_id: "p1",
      api_key: "draft",
    });

    client.providerModelsFetch.mockResolvedValueOnce({ ok: true });
    await providersIpc.fetchModels("p1");
    expect(client.providerModelsFetch).toHaveBeenLastCalledWith({ provider_id: "p1" });
    client.providerModelsFetch.mockResolvedValueOnce({ ok: true });
    await providersIpc.fetchModels("p1", "draft");
    expect(client.providerModelsFetch).toHaveBeenLastCalledWith({
      provider_id: "p1",
      api_key: "draft",
    });
  });

  it("记忆解析/预填/首模型/端点预览", () => {
    expect(parseProviderSelectionMemory(undefined)).toEqual({});
    expect(parseProviderSelectionMemory("")).toEqual({});
    expect(parseProviderSelectionMemory("not-json")).toEqual({});
    expect(parseProviderSelectionMemory("[]")).toEqual({});
    expect(parseProviderSelectionMemory('{"codex":"p1","x":1}')).toEqual({ codex: "p1" });

    const p = provider("p1", "openai");
    expect(rememberedProvider([p], "codex", { codex: "p1" })).toBe(p);
    expect(rememberedProvider([p], "codex", { codex: "missing" })).toBeNull();
    expect(rememberedProvider([p], null, { codex: "p1" })).toBeNull();
    expect(firstEnabledModel(p)?.model_id).toBe("model-a");
    expect(firstEnabledModel(null)).toBeNull();

    expect(
      endpointPreview(
        { type: "deepseek", base_url: "https://api.deepseek.com", endpoints: null },
        "anthropic",
      ),
    ).toEqual({ url: "https://api.deepseek.com/anthropic", source: "base_url" });
    expect(
      endpointPreview(
        { type: "custom", base_url: "https://x", endpoints: { openai: "https://y" } },
        "openai",
      ),
    ).toEqual({ url: "https://y", source: "explicit" });
    expect(
      endpointPreview({ type: "openai", base_url: "https://api.openai.com", endpoints: null }, "openai"),
    ).toEqual({ url: "https://api.openai.com/v1", source: "base_url" });
    expect(
      endpointPreview({ type: "anthropic", base_url: null, endpoints: null }, "anthropic"),
    ).toEqual({ url: "https://api.anthropic.com", source: "default" });
    expect(
      endpointPreview({ type: "deepseek", base_url: null, endpoints: null }, "openai"),
    ).toEqual({ url: "https://api.deepseek.com", source: "default" });
    expect(endpointPreview({ type: "google", base_url: null, endpoints: null }, "anthropic")).toBeNull();
  });
});
