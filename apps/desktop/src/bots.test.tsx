/**
 * ADR-047 Bot 编辑器 UI 回归：列表/编辑保存/记忆上限/两阶段导入预览。
 */
import type { AetherEvent } from "@aether/protocol";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { BotsPage } from "./BotsPage";
import type { BotEntry, BotSaveInput, BotsIpc, BotImportPreview, BotModelOption } from "./bots";
import type { ProviderEntry } from "./providers";
import type { RuntimeInfo } from "./session";
import type { SshServerIpc, SshServerSummary } from "./sshServers";

function runtimeInfo(id: string, name: string): RuntimeInfo {
  return {
    id,
    name,
    kind: id,
    version: "1.0.0",
    protocol: "v1",
    capabilities: [],
    enabled: true,
    status: "ready",
  };
}

function modelOptionsFor(runtimeId: string): BotModelOption[] {
  if (runtimeId === "grok-build" || runtimeId.startsWith("cursor")) {
    return [
      { id: "auto", label: "Auto" },
      { id: "grok-4", label: "Grok 4" },
      { id: "grok-code", label: "Grok Code" },
    ];
  }
  return [];
}

function provider(
  id: string,
  name: string,
  type: ProviderEntry["type"],
  models: Array<{ id: string; enabled?: boolean }>,
  overrides: Partial<ProviderEntry> = {},
): ProviderEntry {
  return {
    id,
    name,
    type,
    base_url: null,
    api_key_ref: null,
    enabled: true,
    is_builtin: false,
    created_at: 1,
    updated_at: 1,
    models: models.map((model, index) => ({
      id: `${id}-model-${index}`,
      model_id: model.id,
      display_name: model.id,
      enabled: model.enabled ?? true,
    })),
    ...overrides,
  };
}

function providerList(): ProviderEntry[] {
  return [
    provider("prov-anthropic", "Anthropic", "anthropic", [
      { id: "claude-opus" },
      { id: "claude-sonnet" },
      { id: "claude-disabled", enabled: false },
    ]),
    provider("prov-openai", "OpenAI", "openai", [{ id: "gpt-5" }, { id: "gpt-4o" }]),
    provider("prov-disabled", "Disabled Provider", "openai", [{ id: "hidden-model" }], {
      enabled: false,
    }),
  ];
}

function bot(overrides: Partial<BotEntry> = {}): BotEntry {
  return {
    id: "01J00000000000000000000B01",
    name: "代码审查",
    description: "对抗式审查",
    avatar_ref: null,
    runtime_id: "claude-code",
    execution_target: "local",
    execution_server_id: null,
    model_id: null,
    thinking_depth: null,
    model_fallback: [],
    system_prompt: "你是审查者",
    permission: { full_access: false, rules: {} },
    tool_allowlist: ["fs.read"],
    delegate_limit: 5,
    accepts_from: ["general_assistant", "workflow"],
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
    ...overrides,
  };
}

function sshServer(
  overrides: Partial<SshServerSummary> & { server_id: string; name: string },
): SshServerSummary {
  return {
    host: "10.0.0.1",
    port: 22,
    username: "dev",
    auth_kind: "password",
    host_key_policy: "tofu",
    created_at: 1,
    updated_at: 1,
    ...overrides,
  };
}

function fakeSshServersIpc(servers: SshServerSummary[]): SshServerIpc {
  return {
    list: vi.fn(async () => ({ servers })),
    save: vi.fn(),
    remove: vi.fn(),
    addWorkspace: vi.fn(),
    listDir: vi.fn(),
  } as unknown as SshServerIpc;
}

function fakeIpc(overrides: Partial<BotsIpc> = {}): BotsIpc {
  const saveBot = vi.fn(async (input) => bot({ name: input.name, id: input.bot_id ?? "01J00000000000000000000B02" }));
  const base: BotsIpc = {
    listBots: vi.fn(async () => [bot()]),
    listRuntimes: vi.fn(async () => [
      runtimeInfo("claude-code", "Claude Code"),
      runtimeInfo("codex", "Codex"),
      runtimeInfo("deepseek-harness", "DeepSeek Harness"),
      runtimeInfo("grok-build", "Grok Build"),
    ]),
    listProviders: vi.fn(async () => providerList()),
    listModelOptions: vi.fn(async (runtimeId: string) => modelOptionsFor(runtimeId)),
    saveBot,
    duplicateBot: vi.fn(async () => bot({ id: "01J00000000000000000000B03", name: "代码审查 (克隆)" })),
    archiveBot: vi.fn(async () => bot({ archived_at: 2 })),
    restoreBot: vi.fn(async () => bot()),
    deleteBot: vi.fn(async () => ({ bot_id: "b1", deleted: true })),
    exportBot: vi.fn(async () => ({ file_path: "C:/exports/a.bot.json", schema_version: 1 })),
    previewImport: vi.fn(async () => preview()),
    confirmImport: vi.fn(async () => ({ bot: bot(), renamed: false })),
    getMemory: vi.fn(async () => ({ content: "## 偏好", archive: "", bytes: 7, hash: "h1" })),
    updateMemory: vi.fn(async () => ({ bytes: 7, hash: "h2", undo_available: true })),
    undoMemory: vi.fn(async () => ({ content: "", archive: "", bytes: 0, hash: "h0" })),
    listRuntimeTools: vi.fn(async () => ({
      runtime_id: "claude-code",
      tools: [],
      isolation_level: "prompt_only" as const,
      supports_dynamic_tools: false,
      is_cached: false,
      installed: true,
      ready: true,
    })),
  };
  return { ...base, ...overrides };
}

function preview(overrides: Partial<BotImportPreview> = {}): BotImportPreview {
  return {
    schema_version: 1,
    bot: {
      name: "审查",
      runtime_id: "codex",
      tool_allowlist: ["exec", "fs.write"],
    },
    high_risk: {
      full_access: true,
      tools: ["exec", "fs.write"],
      has_warning: true,
    },
    dependencies: {
      runtime_installed: false,
      runtime_ready: false,
      model_available: true,
      missing: ["缺失运行时: codex"],
    },
    name_conflict: true,
    suggested_name: "审查 (导入 1)",
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
});

describe("BotsPage", () => {
  it("lists bots and exposes isolation plus exec+memory warning", async () => {
    const ipc = fakeIpc();
    render(<BotsPage ipc={ipc} />);

    const item = await screen.findByTestId("bot-item");
    fireEvent.click(item);

    expect(screen.getByTestId("bot-isolation").dataset.level).toBe("prompt_only");
    expect(screen.queryByTestId("bot-exec-memory-warning")).toBeNull();
    fireEvent.click(screen.getByLabelText("exec"));
    expect(await screen.findByTestId("bot-exec-memory-warning")).toBeTruthy();
    expect(await screen.findByTestId("bot-high-risk-tool")).toBeTruthy();
  });

  it("shows the first configured bot on entry instead of a create form", async () => {
    const ipc = fakeIpc({
      listBots: vi.fn(async () => [
        bot({ model_id: "claude-sonnet", thinking_depth: 3 }),
        bot({
          id: "01J00000000000000000000B02",
          name: "代码专家",
          description: "实现功能",
        }),
      ]),
    });
    render(<BotsPage ipc={ipc} />);
    const items = await screen.findAllByTestId("bot-item");
    await waitFor(() => {
      expect((screen.getByTestId("bot-edit-name") as HTMLInputElement).value).toBe(
        "代码审查",
      );
    });
    expect(items[0]?.getAttribute("data-active")).toBe("true");
    expect(screen.queryByTestId("bot-create-dialog")).toBeNull();
    expect(screen.getByTestId("bot-memory")).toBeTruthy();
    expect(screen.queryByTestId("bots-editor-empty")).toBeNull();
    await waitFor(() => {
      expect((screen.getByTestId("bot-edit-provider") as HTMLSelectElement).value).toBe(
        "prov-anthropic",
      );
    });
    const modelSelect = screen.getByTestId("bot-edit-model") as HTMLSelectElement;
    expect(modelSelect.value).toBe("claude-sonnet");
    expect((screen.getByTestId("bot-edit-depth") as HTMLSelectElement).value).toBe("3");
  });

  it("supports direct create / edit entry from the main Bots view", async () => {
    const ipc = fakeIpc({
      listBots: vi.fn(async () => [
        bot({ id: "01J00000000000000000000B01", name: "代码审查" }),
        bot({ id: "01J00000000000000000000B02", name: "代码专家" }),
      ]),
    });

    const creating = render(<BotsPage ipc={ipc} initialCreateOpen />);
    const dialog = await screen.findByTestId("bot-create-dialog");
    expect(within(dialog).getByTestId("bot-edit-name")).toBeTruthy();
    expect((within(dialog).getByTestId("bot-edit-name") as HTMLInputElement).value).toBe("");
    creating.unmount();

    render(<BotsPage ipc={ipc} initialSelectedId="01J00000000000000000000B02" />);
    await waitFor(() => {
      expect((screen.getByTestId("bot-edit-name") as HTMLInputElement).value).toBe("代码专家");
    });
    expect(screen.queryByTestId("bot-create-dialog")).toBeNull();
  });

  it("opens the create dialog from New Bot and closes it on cancel", async () => {
    const ipc = fakeIpc();
    render(<BotsPage ipc={ipc} />);
    await screen.findByTestId("bot-item");
    await waitFor(() => {
      expect((screen.getByTestId("bot-edit-name") as HTMLInputElement).value).toBe(
        "代码审查",
      );
    });
    fireEvent.click(screen.getByTestId("bot-create"));
    const dialog = await screen.findByTestId("bot-create-dialog");
    expect(dialog.getAttribute("role")).toBe("dialog");
    expect(within(dialog).getByTestId("bot-edit-name")).toBeTruthy();
    expect((screen.getByTestId("bot-edit-name") as HTMLInputElement).value).toBe("");

    fireEvent.click(screen.getByTestId("bot-create-cancel"));
    expect(screen.queryByTestId("bot-create-dialog")).toBeNull();
    expect((screen.getByTestId("bot-edit-name") as HTMLInputElement).value).toBe(
      "代码审查",
    );
  });

  it("selects model by provider independently of runtime and thinking depth freely", async () => {
    const saveBot = vi.fn(async (input: Parameters<BotsIpc["saveBot"]>[0]) =>
      bot({
        id: "01J00000000000000000000B02",
        name: input.name,
        runtime_id: input.runtime_id,
        model_id: input.model_id ?? null,
        thinking_depth: input.thinking_depth ?? null,
      }),
    );
    const ipc = fakeIpc({ saveBot });
    render(<BotsPage ipc={ipc} />);
    await screen.findByTestId("bot-item");

    fireEvent.click(screen.getByTestId("bot-create"));
    await screen.findByTestId("bot-create-dialog");
    fireEvent.change(screen.getByTestId("bot-edit-name"), {
      target: { value: "新 Bot" },
    });
    const runtimeSelect = screen.getByTestId("bot-edit-runtime") as HTMLSelectElement;
    const providerSelect = screen.getByTestId("bot-edit-provider") as HTMLSelectElement;
    const modelSelect = screen.getByTestId("bot-edit-model") as HTMLSelectElement;
    const depthSelect = screen.getByTestId("bot-edit-depth") as HTMLSelectElement;
    expect(runtimeSelect.tagName).toBe("SELECT");
    expect(providerSelect.tagName).toBe("SELECT");
    expect(modelSelect.tagName).toBe("SELECT");
    expect(depthSelect.tagName).toBe("SELECT");
    expect(modelSelect.disabled).toBe(true);

    await waitFor(() => {
      expect(runtimeSelect.disabled).toBe(false);
      expect(providerSelect.disabled).toBe(false);
    });
    expect(
      within(runtimeSelect)
        .getAllByRole("option")
        .map((option) => option.getAttribute("value")),
    ).toEqual(["", "claude-code", "codex", "deepseek-harness", "grok-build"]);
    // 未选运行时时也能按供应商选择；只列出启用且带启用模型的供应商（不按运行时过滤）。
    expect(
      within(providerSelect)
        .getAllByRole("option")
        .map((option) => option.getAttribute("value")),
    ).toEqual(["", "prov-anthropic", "prov-openai"]);

    fireEvent.change(providerSelect, { target: { value: "prov-openai" } });
    expect(providerSelect.value).toBe("prov-openai");
    expect(modelSelect.disabled).toBe(false);
    expect(modelSelect.value).toBe("gpt-5");
    expect(
      within(modelSelect)
        .getAllByRole("option")
        .map((option) => option.getAttribute("value")),
    ).toEqual(["", "gpt-5", "gpt-4o"]);

    fireEvent.change(modelSelect, { target: { value: "gpt-4o" } });
    fireEvent.change(runtimeSelect, { target: { value: "claude-code" } });
    expect(providerSelect.value).toBe("prov-openai");
    expect(modelSelect.value).toBe("gpt-4o");
    expect(modelSelect.disabled).toBe(false);
    expect(
      within(providerSelect)
        .getAllByRole("option")
        .map((option) => option.getAttribute("value")),
    ).toEqual(["", "prov-anthropic", "prov-openai"]);

    // 切换同为供应商模式的运行时，不改变已选供应商/模型（模型不跟随运行时）。
    fireEvent.change(runtimeSelect, { target: { value: "codex" } });
    expect(providerSelect.value).toBe("prov-openai");
    expect(modelSelect.value).toBe("gpt-4o");

    // 思考深度向会话界面看齐：五档自由选择（+ 默认）。
    expect(depthSelect.disabled).toBe(false);
    expect(
      within(depthSelect)
        .getAllByRole("option")
        .map((option) => option.getAttribute("value")),
    ).toEqual(["", "0", "1", "2", "3", "4"]);
    fireEvent.change(depthSelect, { target: { value: "3" } });
    expect(depthSelect.value).toBe("3");

    fireEvent.click(screen.getByTestId("bot-save"));
    await screen.findByTestId("bots-notice");
    expect(saveBot).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "新 Bot",
        runtime_id: "codex",
        model_id: "gpt-4o",
        thinking_depth: 3,
      }),
    );
    expect(screen.queryByTestId("bot-create-dialog")).toBeNull();
  });

  it("uses internally fetched models only for account-login runtimes like Grok", async () => {
    const saveBot = vi.fn(async (input: Parameters<BotsIpc["saveBot"]>[0]) =>
      bot({
        id: "01J00000000000000000000B02",
        name: input.name,
        runtime_id: input.runtime_id,
        model_id: input.model_id ?? null,
      }),
    );
    const listModelOptions = vi.fn(async (runtimeId: string) =>
      modelOptionsFor(runtimeId),
    );
    const ipc = fakeIpc({ saveBot, listModelOptions });
    render(<BotsPage ipc={ipc} />);
    await screen.findByTestId("bot-item");
    fireEvent.click(screen.getByTestId("bot-create"));
    await screen.findByTestId("bot-create-dialog");
    fireEvent.change(screen.getByTestId("bot-edit-name"), {
      target: { value: "Grok Bot" },
    });
    const runtimeSelect = screen.getByTestId("bot-edit-runtime") as HTMLSelectElement;
    await waitFor(() => expect(runtimeSelect.disabled).toBe(false));

    fireEvent.change(runtimeSelect, { target: { value: "grok-build" } });
    expect(screen.queryByTestId("bot-edit-provider")).toBeNull();
    expect(screen.getByTestId("bot-login-runtime-hint")).toBeTruthy();
    const modelSelect = screen.getByTestId("bot-edit-model") as HTMLSelectElement;
    await waitFor(() => {
      expect(
        within(modelSelect)
          .getAllByRole("option")
          .map((option) => option.getAttribute("value")),
      ).toEqual(["", "auto", "grok-4", "grok-code"]);
    });
    expect(listModelOptions).toHaveBeenCalledWith("grok-build", null);
    fireEvent.change(modelSelect, { target: { value: "grok-code" } });

    // 从账号登录运行时切回供应商模式时清空内部模型并恢复供应商选择。
    fireEvent.change(runtimeSelect, { target: { value: "claude-code" } });
    await waitFor(() => {
      expect(screen.getByTestId("bot-edit-provider")).toBeTruthy();
    });
    expect((screen.getByTestId("bot-edit-model") as HTMLSelectElement).value).toBe("");

    fireEvent.change(runtimeSelect, { target: { value: "grok-build" } });
    await waitFor(() => {
      const options = within(
        screen.getByTestId("bot-edit-model") as HTMLSelectElement,
      ).getAllByRole("option");
      expect(options.map((option) => option.getAttribute("value"))).toEqual([
        "",
        "auto",
        "grok-4",
        "grok-code",
      ]);
    });
    fireEvent.change(screen.getByTestId("bot-edit-model"), {
      target: { value: "grok-code" },
    });
    fireEvent.click(screen.getByTestId("bot-save"));
    await screen.findByTestId("bots-notice");
    expect(saveBot).toHaveBeenCalledWith(
      expect.objectContaining({
        runtime_id: "grok-build",
        model_id: "grok-code",
      }),
    );
  });

  it("preloads and caches account-login model options without refetching on runtime switch", async () => {
    const listModelOptions = vi.fn(async (runtimeId: string) => modelOptionsFor(runtimeId));
    const ipc = fakeIpc({ listModelOptions });
    render(<BotsPage ipc={ipc} />);
    await screen.findByTestId("bot-item");
    // runtimes 加载后即后台预热 Grok Build 模型清单，无需等到创建弹窗选择运行时。
    await waitFor(() => expect(listModelOptions).toHaveBeenCalledWith("grok-build", null));
    expect(listModelOptions).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId("bot-create"));
    await screen.findByTestId("bot-create-dialog");
    const runtimeSelect = screen.getByTestId("bot-edit-runtime") as HTMLSelectElement;
    await waitFor(() => expect(runtimeSelect.disabled).toBe(false));
    fireEvent.change(runtimeSelect, { target: { value: "grok-build" } });
    const modelSelect = screen.getByTestId("bot-edit-model") as HTMLSelectElement;
    await waitFor(() =>
      expect([...modelSelect.options].map((option) => option.value)).toEqual([
        "",
        "auto",
        "grok-4",
        "grok-code",
      ]),
    );
    expect(listModelOptions).toHaveBeenCalledTimes(1);
    fireEvent.change(runtimeSelect, { target: { value: "claude-code" } });
    fireEvent.change(runtimeSelect, { target: { value: "grok-build" } });
    await waitFor(() =>
      expect([...modelSelect.options].map((option) => option.value)).toEqual([
        "",
        "auto",
        "grok-4",
        "grok-code",
      ]),
    );
    expect(listModelOptions).toHaveBeenCalledTimes(1);
  });

  it("marks a Bot unavailable when the local runtime is disconnected", async () => {
    const ipc = fakeIpc({
      listRuntimes: vi.fn(async () => [
        {
          ...runtimeInfo("claude-code", "Claude Code"),
          status: "degraded" as const,
          status_reason: "heartbeat_failed",
        },
      ]),
    });
    render(<BotsPage ipc={ipc} />);
    await screen.findByTestId("bot-item");
    await waitFor(() => expect(ipc.listRuntimes).toHaveBeenCalledWith(null));
    const warning = await screen.findByTestId("bot-missing-dependency");
    expect(warning.textContent).toContain("运行时不可用: claude-code");
  });

  it("refreshes Bot availability live on runtime.status_changed", async () => {
    let degraded = false;
    const listRuntimes = vi.fn(async () => [
      {
        ...runtimeInfo("claude-code", "Claude Code"),
        status: degraded ? ("degraded" as const) : ("ready" as const),
      },
    ]);
    let handler: ((event: AetherEvent) => void) | null = null;
    const eventListener = vi.fn(async (listen: (event: AetherEvent) => void) => {
      handler = listen;
      return () => {
        handler = null;
      };
    });
    const ipc = fakeIpc({ listRuntimes });
    render(<BotsPage ipc={ipc} eventListener={eventListener} />);
    await screen.findByTestId("bot-item");
    await waitFor(() => expect(listRuntimes).toHaveBeenCalledTimes(1));
    degraded = true;
    act(() => {
      handler?.({ type: "runtime.status_changed" } as AetherEvent);
    });
    const warning = await screen.findByTestId("bot-missing-dependency");
    expect(warning.textContent).toContain("运行时不可用: claude-code");
    expect(listRuntimes).toHaveBeenCalledTimes(2);
  });

  it("binds execution location to local machine or a server and probes server agents", async () => {
    const remoteId = "01J0000000000000000000S11";
    const otherId = "01J0000000000000000000S12";
    const servers = [
      sshServer({ server_id: remoteId, name: "remote", host: "10.0.0.1" }),
      sshServer({ server_id: otherId, name: "other", host: "10.0.0.2", port: 2222 }),
    ];
    const listRuntimes = vi.fn(async (scope?: string | null) => {
      if (scope === remoteId) {
        return [{ ...runtimeInfo("grok-build", "Grok Build (SSH 10.0.0.1)") }];
      }
      if (scope === otherId) {
        return [runtimeInfo("claude-code", "Claude Code (SSH 10.0.0.2)")];
      }
      return [runtimeInfo("codex", "Codex")];
    });
    const saveBot = vi.fn(async (input: BotSaveInput) =>
      bot({
        id: input.bot_id ?? "01J00000000000000000000B02",
        name: input.name,
        runtime_id: input.runtime_id,
        execution_target: input.execution_target ?? "local",
        execution_server_id: input.execution_server_id ?? null,
      }),
    );
    const ipc = fakeIpc({ listRuntimes, saveBot });
    render(
      <BotsPage
        ipc={ipc}
        sshServersIpc={fakeSshServersIpc(servers)}
      />,
    );
    await screen.findByTestId("bot-item");
    await waitFor(() => expect(listRuntimes).toHaveBeenCalledWith(null));

    fireEvent.click(screen.getByTestId("bot-create"));
    await screen.findByTestId("bot-create-dialog");
    const runtimeSelect = screen.getByTestId("bot-edit-runtime") as HTMLSelectElement;
    await waitFor(() => expect(runtimeSelect.disabled).toBe(false));

    const targetSelect = screen.getByTestId("bot-edit-target") as HTMLSelectElement;
    await waitFor(() => expect(targetSelect.options.length).toBe(3));
    expect(
      [...targetSelect.options].map((option) => [option.value, option.textContent]),
    ).toEqual([
      ["local", "本机"],
      [remoteId, "remote"],
      [otherId, "other"],
    ]);
    fireEvent.change(targetSelect, { target: { value: remoteId } });
    await waitFor(() => expect(listRuntimes).toHaveBeenCalledWith(remoteId));
    await waitFor(() =>
      expect(
        within(runtimeSelect).getByRole("option", { name: "Grok Build (SSH 10.0.0.1) (grok-build)" }),
      ).toBeTruthy(),
    );

    fireEvent.change(targetSelect, { target: { value: otherId } });
    await waitFor(() => expect(listRuntimes).toHaveBeenCalledWith(otherId));
    await waitFor(() =>
      expect(
        within(runtimeSelect).getByRole("option", {
          name: "Claude Code (SSH 10.0.0.2) (claude-code)",
        }),
      ).toBeTruthy(),
    );

    fireEvent.change(screen.getByTestId("bot-edit-name"), { target: { value: "服务器 Bot" } });
    fireEvent.change(runtimeSelect, { target: { value: "claude-code" } });
    fireEvent.click(screen.getByTestId("bot-save"));
    await screen.findByTestId("bots-notice");
    expect(saveBot).toHaveBeenCalledWith(
      expect.objectContaining({
        runtime_id: "claude-code",
        execution_target: "server",
        execution_server_id: otherId,
      }),
    );
  });

  it("probes runtimes and account-login models for the selected server", async () => {
    const serverId = "01J0000000000000000000S01";
    const remoteRuntimes: RuntimeInfo[] = [
      runtimeInfo("claude-code", "Claude Code (SSH 10.0.0.1)"),
      runtimeInfo("grok-build", "Grok Build (SSH 10.0.0.1)"),
    ];
    const localRuntimes: RuntimeInfo[] = [
      {
        ...runtimeInfo("grok-build", "Grok Build"),
        status: "disabled",
        status_reason: "start_failed",
      },
    ];
    const listRuntimes = vi.fn(async (scope?: string | null) =>
      scope === serverId ? remoteRuntimes : localRuntimes,
    );
    const listModelOptions = vi.fn(async (runtimeId: string, scope?: string | null) =>
      runtimeId === "grok-build" && scope === serverId ? modelOptionsFor(runtimeId) : [],
    );
    const ipc = fakeIpc({ listRuntimes, listModelOptions });
    render(
      <BotsPage
        ipc={ipc}
        sshServersIpc={fakeSshServersIpc([
          sshServer({ server_id: serverId, name: "remote", host: "10.0.0.1" }),
        ])}
      />,
    );
    await screen.findByTestId("bot-item");

    fireEvent.click(screen.getByTestId("bot-create"));
    await screen.findByTestId("bot-create-dialog");
    const targetSelect = screen.getByTestId("bot-edit-target") as HTMLSelectElement;
    await waitFor(() => expect(targetSelect.options.length).toBe(2));
    fireEvent.change(targetSelect, { target: { value: serverId } });
    await waitFor(() => expect(listRuntimes).toHaveBeenCalledWith(serverId));

    const runtimeSelect = screen.getByTestId("bot-edit-runtime") as HTMLSelectElement;
    await waitFor(() => expect(runtimeSelect.disabled).toBe(false));
    const grokOption = within(runtimeSelect).getByRole("option", {
      name: "Grok Build (SSH 10.0.0.1) (grok-build)",
    }) as HTMLOptionElement;
    expect(grokOption.disabled).toBe(false);

    fireEvent.change(runtimeSelect, { target: { value: "grok-build" } });
    const modelSelect = screen.getByTestId("bot-edit-model") as HTMLSelectElement;
    await waitFor(() => {
      expect(listModelOptions).toHaveBeenCalledWith("grok-build", serverId);
      expect(
        within(modelSelect)
          .getAllByRole("option")
          .map((option) => option.getAttribute("value")),
      ).toEqual(["", "auto", "grok-4", "grok-code"]);
    });
    expect(screen.queryByTestId("bot-model-error")).toBeNull();
  });

  it("saves the editor payload and refreshes the list", async () => {
    const saveBot = vi.fn(async (input: unknown) => bot({ name: (input as { name: string }).name }));
    const ipc = fakeIpc({ saveBot });
    render(<BotsPage ipc={ipc} />);

    fireEvent.click(await screen.findByTestId("bot-create"));
    await screen.findByTestId("bot-create-dialog");
    fireEvent.change(screen.getByTestId("bot-edit-name"), { target: { value: "新 Bot" } });
    await waitFor(() => {
      expect((screen.getByTestId("bot-edit-runtime") as HTMLSelectElement).disabled).toBe(
        false,
      );
    });
    fireEvent.change(screen.getByTestId("bot-edit-runtime"), { target: { value: "codex" } });
    fireEvent.click(screen.getByTestId("bot-save"));

    await screen.findByTestId("bots-notice");
    expect(saveBot).toHaveBeenCalledTimes(1);
    const payload = saveBot.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(payload.name).toBe("新 Bot");
    expect(payload.runtime_id).toBe("codex");
    expect(payload.tool_allowlist).toEqual([]);
  });

  it("blocks saving memory over 8 KiB and saves with the optimistic hash", async () => {
    const updateMemory = vi.fn(async () => ({ bytes: 7, hash: "h2", undo_available: true }));
    const ipc = fakeIpc({ updateMemory });
    render(<BotsPage ipc={ipc} />);

    fireEvent.click(await screen.findByTestId("bot-item"));
    const memory = await screen.findByTestId("bot-memory-content");
    expect((memory as HTMLTextAreaElement).value).toBe("## 偏好");

    fireEvent.change(memory, { target: { value: "x".repeat(8193) } });
    expect((screen.getByTestId("bot-memory-save") as HTMLButtonElement).disabled).toBe(true);

    fireEvent.change(memory, { target: { value: "updated" } });
    fireEvent.click(screen.getByTestId("bot-memory-save"));
    const diff = await screen.findByTestId("bot-memory-diff");
    expect(diff.textContent).toContain("updated");
    expect(updateMemory).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("bot-memory-diff-confirm"));
    await screen.findByTestId("bots-notice");
    expect(updateMemory).toHaveBeenCalledWith(expect.any(String), "updated", "", "h1");
  });

  it("customizes avatar shape and color in settings and saves icon avatar_ref", async () => {
    const saveBot = vi.fn(async (input: Parameters<BotsIpc["saveBot"]>[0]) =>
      bot({
        id: "01J00000000000000000000B02",
        name: input.name,
        avatar_ref: input.avatar_ref ?? null,
      }),
    );
    const ipc = fakeIpc({ saveBot });
    const { container } = render(<BotsPage ipc={ipc} />);
    fireEvent.click(await screen.findByTestId("bot-item"));
    await screen.findByTestId("bot-edit-avatar");
    const preview = within(screen.getByTestId("bot-avatar-preview")).getByTestId(
      "bot-avatar",
    );
    expect(screen.getAllByTestId(/^bot-avatar-style-/).length).toBeGreaterThanOrEqual(22);
    fireEvent.click(screen.getByTestId("bot-avatar-style-heart"));
    expect(preview.getAttribute("data-style")).toBe("heart");
    fireEvent.click(screen.getByTestId("bot-avatar-style-triangle"));
    const swatch = container.querySelector(
      '[data-testid="bot-avatar-color-preset"][data-color="#1084fe"]',
    ) as HTMLElement | null;
    expect(swatch).toBeTruthy();
    fireEvent.click(swatch!);
    expect(preview.getAttribute("data-style")).toBe("triangle");
    expect(preview.getAttribute("data-color")).toBe("#1084fe");
    fireEvent.click(screen.getByTestId("bot-save"));
    await screen.findByTestId("bots-notice");
    expect(saveBot).toHaveBeenCalledWith(
      expect.objectContaining({ avatar_ref: "icon://robot/triangle/1084fe" }),
    );
  });

  it("uses role icons in settings and ignores avatar files", async () => {
    const ipc = fakeIpc({
      listBots: vi.fn(async () => [
        bot({
          name: "代码实现",
          description: "实现功能",
          avatar_ref: "C:/avatars/ignored.png",
        }),
      ]),
    });
    const { container } = render(<BotsPage ipc={ipc} />);
    await screen.findByTestId("bot-item");
    const avatars = screen.getAllByTestId("bot-avatar");
    expect(avatars.length).toBeGreaterThan(0);
    expect(avatars[0]?.getAttribute("data-icon")).toBe("code");
    expect(avatars[0]?.getAttribute("data-style")).toBe("hexagon");
    expect(avatars.every((node) => node.getAttribute("data-animated") === "false")).toBe(
      true,
    );
    expect(container.querySelector("img")).toBeNull();
  });

  it("duplicates, exports, archives and restores non-builtin bots", async () => {
    const id = "01J00000000000000000000B10";
    const editable = bot({ id, name: "可编辑 Bot", is_builtin: false, archived_at: null });
    const archived = bot({ id, name: "可编辑 Bot", is_builtin: false, archived_at: 5 });
    let isArchived = false;
    const duplicateBot = vi.fn(async () =>
      bot({ id: "01J00000000000000000000B11", name: "可编辑 Bot (克隆)" }),
    );
    const exportBot = vi.fn(async () => ({
      file_path: "C:/exports/editable.bot.json",
      schema_version: 1,
    }));
    const archiveBot = vi.fn(async () => {
      isArchived = true;
      return archived;
    });
    const restoreBot = vi.fn(async () => {
      isArchived = false;
      return editable;
    });
    const listBots = vi.fn(async () => [isArchived ? archived : editable]);
    const ipc = fakeIpc({ listBots, duplicateBot, exportBot, archiveBot, restoreBot });
    render(<BotsPage ipc={ipc} />);
    await screen.findByTestId("bot-item");

    fireEvent.click(screen.getByTestId("bot-duplicate"));
    await waitFor(() => expect(duplicateBot).toHaveBeenCalledWith(id));
    await screen.findByTestId("bots-notice");

    fireEvent.click(screen.getByTestId("bot-export"));
    await waitFor(() => expect(exportBot).toHaveBeenCalledWith(id));
    await waitFor(() =>
      expect(screen.getByTestId("bots-notice").textContent).toContain("editable.bot.json"),
    );

    fireEvent.click(screen.getByTestId("bot-archive"));
    await waitFor(() => expect(archiveBot).toHaveBeenCalledWith(id));
    await waitFor(() => expect(screen.getByTestId("bot-archive").textContent).not.toBe(""));
    expect(listBots.mock.calls.length).toBeGreaterThanOrEqual(3);

    fireEvent.click(screen.getByTestId("bot-archive"));
    await waitFor(() => expect(restoreBot).toHaveBeenCalledWith(id));
  });

  it("requires name confirmation before deleting an archived non-builtin bot", async () => {
    const id = "01J00000000000000000000B12";
    const archived = bot({ id, name: "待删除 Bot", is_builtin: false, archived_at: 5 });
    const deleteBot = vi.fn(async () => ({ bot_id: id, deleted: true }));
    const ipc = fakeIpc({
      listBots: vi.fn(async () => [archived]),
      deleteBot,
    });
    render(<BotsPage ipc={ipc} />);
    await screen.findByTestId("bot-item");

    fireEvent.click(screen.getByTestId("bot-delete"));
    const confirm = await screen.findByTestId("bot-delete-confirm");
    fireEvent.change(screen.getByTestId("bot-delete-confirm-name"), {
      target: { value: "待删除 Bot" },
    });
    fireEvent.click(within(confirm).getAllByRole("button")[1]!);
    await waitFor(() => expect(screen.queryByTestId("bot-delete-confirm")).toBeNull());
    expect(deleteBot).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("bot-delete"));
    const confirmAgain = await screen.findByTestId("bot-delete-confirm");
    fireEvent.change(screen.getByTestId("bot-delete-confirm-name"), {
      target: { value: "待删除 Bot" },
    });
    fireEvent.click(within(confirmAgain).getAllByRole("button")[0]!);
    await waitFor(() => expect(deleteBot).toHaveBeenCalledWith(id, "待删除 Bot"));
    await screen.findByTestId("bots-notice");
  });

  it("handles memory undo and conflict refresh paths", async () => {
    const id = "01J00000000000000000000B13";
    const target = bot({ id, name: "记忆 Bot" });
    const getMemory = vi.fn(async () => ({
      content: "## 偏好\n- 原始",
      archive: "",
      bytes: 18,
      hash: "h1",
    }));
    const updateMemory = vi.fn(async () => {
      throw { code: "invalid_value", message: "memory_conflict" };
    });
    const undoMemory = vi.fn(async () => ({
      content: "## 偏好",
      archive: "archived",
      bytes: 7,
      hash: "h0",
    }));
    const ipc = fakeIpc({
      listBots: vi.fn(async () => [target]),
      getMemory,
      updateMemory,
      undoMemory,
    });
    render(<BotsPage ipc={ipc} />);
    await screen.findByTestId("bot-item");
    await waitFor(() => expect(getMemory).toHaveBeenCalledTimes(1));

    fireEvent.change(screen.getByTestId("bot-memory-content"), {
      target: { value: "## 偏好\n- 修改" },
    });
    fireEvent.click(screen.getByTestId("bot-memory-save"));
    fireEvent.click(await screen.findByTestId("bot-memory-diff-confirm"));
    await waitFor(() => expect(updateMemory).toHaveBeenCalledWith(id, "## 偏好\n- 修改", "", "h1"));
    await waitFor(() => expect(getMemory).toHaveBeenCalledTimes(2));
    expect(await screen.findByTestId("bots-error")).toBeTruthy();

    fireEvent.click(screen.getByTestId("bot-memory-undo"));
    await waitFor(() => expect(undoMemory).toHaveBeenCalledWith(id));
    await waitFor(() =>
      expect((screen.getByTestId("bot-memory-content") as HTMLTextAreaElement).value).toBe(
        "## 偏好",
      ),
    );
  });

  it("ignores empty import paths and shows preview/confirm errors", async () => {
    const previewImport = vi
      .fn()
      .mockRejectedValueOnce({ code: "invalid_value", message: "bad export" })
      .mockResolvedValueOnce(preview());
    const confirmImport = vi
      .fn()
      .mockRejectedValueOnce({ code: "internal", message: "import failed" });
    const ipc = fakeIpc({ previewImport, confirmImport });
    render(<BotsPage ipc={ipc} />);
    await screen.findByTestId("bot-item");

    fireEvent.click(screen.getByTestId("bot-import-preview"));
    expect(previewImport).not.toHaveBeenCalled();

    fireEvent.change(screen.getByTestId("bot-import-path"), {
      target: { value: "C:/tmp/bad.bot.json" },
    });
    fireEvent.click(screen.getByTestId("bot-import-preview"));
    await waitFor(() => expect(previewImport).toHaveBeenCalledWith("C:/tmp/bad.bot.json"));
    expect(await screen.findByTestId("bots-error")).toBeTruthy();

    fireEvent.change(screen.getByTestId("bot-import-path"), {
      target: { value: "C:/tmp/good.bot.json" },
    });
    fireEvent.click(screen.getByTestId("bot-import-preview"));
    await screen.findByTestId("bot-import-preview-panel");
    fireEvent.click(screen.getByTestId("bot-import-confirm"));
    await waitFor(() =>
      expect(confirmImport).toHaveBeenCalledWith("C:/tmp/good.bot.json"),
    );
    await waitFor(() => expect(screen.getByTestId("bots-error").textContent).toContain("import failed"));
  });

  it("previews high-risk imports and confirms explicitly", async () => {
    const previewImport = vi.fn(async () => preview());
    const confirmImport = vi.fn(async () => ({ bot: bot(), renamed: true }));
    const ipc = fakeIpc({ previewImport, confirmImport });
    render(<BotsPage ipc={ipc} />);

    fireEvent.change(await screen.findByTestId("bot-import-path"), {
      target: { value: "C:/tmp/review.bot.json" },
    });
    fireEvent.click(screen.getByTestId("bot-import-preview"));

    expect((await screen.findByTestId("bot-import-high-risk")).dataset.risk).toBe("true");
    expect(screen.getByTestId("bot-import-dependency").textContent).toContain("缺失运行时");
    fireEvent.click(screen.getByTestId("bot-import-confirm"));
    await screen.findByTestId("bots-notice");
    expect(confirmImport).toHaveBeenCalledWith("C:/tmp/review.bot.json");
  });
});
