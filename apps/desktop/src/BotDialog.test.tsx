import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { BotDialog } from "./BotDialog";
import type {
  BotEntry,
  BotImportPreview,
  BotModelOption,
  BotSaveInput,
  BotsIpc,
} from "./bots";
import type { ExtensionsIpc, ExtensionsSnapshot, ExtensionAsset, ExtensionBinding } from "./extensions";
import type { ProviderEntry } from "./providers";
import type { RuntimeInfo } from "./session";
import type { SshServerIpc } from "./sshServers";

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

function provider(id: string, name: string, models: string[]): ProviderEntry {
  return {
    id,
    name,
    type: "openai",
    base_url: null,
    api_key_ref: null,
    enabled: true,
    is_builtin: false,
    created_at: 1,
    updated_at: 1,
    models: models.map((modelId, index) => ({
      id: `${id}-${index}`,
      model_id: modelId,
      display_name: modelId,
      enabled: true,
    })),
  };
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
    availability: { available: true, missing_dependencies: [], isolation_level: "prompt_only" },
    ...overrides,
  };
}

function preview(): BotImportPreview {
  return {
    schema_version: 1,
    bot: { name: "审查", runtime_id: "claude-code", tool_allowlist: ["fs.read"] },
    high_risk: { full_access: false, tools: [], has_warning: false },
    dependencies: { runtime_installed: true, runtime_ready: true, model_available: true, missing: [] },
    name_conflict: false,
    suggested_name: "审查",
  };
}

function fakeIpc(overrides: Partial<BotsIpc> = {}): BotsIpc {
  const base: BotsIpc = {
    listBots: vi.fn(async () => [bot()]),
    listRuntimes: vi.fn(async () => [
      runtimeInfo("claude-code", "Claude Code"),
      runtimeInfo("codex", "Codex"),
    ]),
    listProviders: vi.fn(async () => [provider("prov-openai", "OpenAI", ["gpt-5"])]),
    listModelOptions: vi.fn(async (): Promise<BotModelOption[]> => []),
    saveBot: vi.fn(async (input: BotSaveInput) =>
      bot({ id: input.bot_id ?? "01J00000000000000000000B02", name: input.name }),
    ),
    duplicateBot: vi.fn(async () => bot({ id: "01J00000000000000000000B03", name: "代码审查 (副本)" })),
    archiveBot: vi.fn(async () => bot({ archived_at: 2 })),
    restoreBot: vi.fn(async () => bot()),
    deleteBot: vi.fn(async () => ({ bot_id: "01J00000000000000000000B01", deleted: true })),
    exportBot: vi.fn(async () => ({ file_path: "C:/exports/review.bot.json", schema_version: 1 })),
    previewImport: vi.fn(async () => preview()),
    confirmImport: vi.fn(async () => ({
      bot: bot({ id: "01J00000000000000000000B09", name: "审查" }),
      renamed: false,
    })),
    getMemory: vi.fn(async () => ({ content: "## 规则", archive: "", bytes: 7, hash: "h1" })),
    updateMemory: vi.fn(async () => ({ bytes: 10, hash: "h2", undo_available: true })),
    undoMemory: vi.fn(async () => ({ content: "## 规则", archive: "", bytes: 7, hash: "h3" })),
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

function extensionAsset(
  kind: ExtensionAsset["kind"],
  id: string,
  name: string,
  overrides: Partial<ExtensionAsset> = {},
): ExtensionAsset {
  return {
    kind,
    id,
    name,
    version: "1.0.0",
    hash: `hash-${id}`,
    trust_state: "trusted",
    trust_epoch: 3,
    support: [{ runtime_id: "claude-code", supported: true, reason: null }],
    ...overrides,
  };
}

function fakeExtensionsIpc(initial: {
  assets: ExtensionAsset[];
  bindings?: ExtensionBinding[];
}) {
  const bindings: ExtensionBinding[] = [...(initial.bindings ?? [])];
  const snapshot = vi.fn(async (request: { bot_id?: string | null }): Promise<ExtensionsSnapshot> => ({
    assets: initial.assets,
    bindings: bindings.filter((b) => !request.bot_id || b.bot_id === request.bot_id),
    view_entries: [],
    candidates: [],
    bots: [],
    catalog: { source_url: null, updated_at: null, entries: 0, cached: false },
    notices: [],
    bot_id: request.bot_id ?? null,
    runtime_id: null,
    generated_at: 1,
  }));
  const upsert = (
    kind: ExtensionAsset["kind"],
    assetId: string,
    botId: string,
    enabled: boolean,
  ) => {
    const existing = bindings.find(
      (b) => b.kind === kind && b.asset_id === assetId && b.bot_id === botId,
    );
    if (existing) {
      existing.enabled = enabled;
    } else {
      bindings.push({
        kind,
        asset_id: assetId,
        bot_id: botId,
        runtime_id: "claude-code",
        enabled,
        sync_status: "ok",
        sync_error: null,
      });
    }
  };
  const pluginEnable = vi.fn(async (req: { plugin_id: string; bot_id: string }) => {
    upsert("plugin", req.plugin_id, req.bot_id, true);
    return {};
  });
  const pluginDisable = vi.fn(async (req: { plugin_id: string; bot_id: string }) => {
    upsert("plugin", req.plugin_id, req.bot_id, false);
    return {};
  });
  const skillEnable = vi.fn(async (req: { skill_id: string; bot_id: string }) => {
    upsert("skill", req.skill_id, req.bot_id, true);
    return {};
  });
  const skillDisable = vi.fn(async (req: { skill_id: string; bot_id: string }) => {
    upsert("skill", req.skill_id, req.bot_id, false);
    return {};
  });
  const mcpEnable = vi.fn(async (req: { server_id: string; bot_id: string }) => {
    upsert("mcp", req.server_id, req.bot_id, true);
    return {};
  });
  const mcpDisable = vi.fn(async (req: { server_id: string; bot_id: string }) => {
    upsert("mcp", req.server_id, req.bot_id, false);
    return {};
  });
  const ipc = {
    snapshot,
    pluginEnable,
    pluginDisable,
    skillEnable,
    skillDisable,
    mcpEnable,
    mcpDisable,
  } as unknown as ExtensionsIpc;
  return { ipc, snapshot, pluginEnable, pluginDisable, skillEnable, skillDisable, mcpEnable, mcpDisable };
}

function fakeServers(): SshServerIpc {
  return {
    list: vi.fn(async () => ({ servers: [] })),
    save: vi.fn(),
    remove: vi.fn(),
    addWorkspace: vi.fn(),
    listDir: vi.fn(),
  } as unknown as SshServerIpc;
}

afterEach(() => {
  cleanup();
});

describe("BotDialog（主界面 Bots 配置抽屉）", () => {
  it("新建：填写名称与运行时后保存；点击遮罩不关闭，Esc 通知关闭", async () => {
    const ipc = fakeIpc();
    const onClose = vi.fn();
    const onDone = vi.fn();
    render(
      <BotDialog
        state={{ mode: "create" }}
        bot={null}
        ipc={ipc}
        sshServersIpc={fakeServers()}
        onClose={onClose}
        onDone={onDone}
      />,
    );
    const dialog = screen.getByTestId("bot-dialog");
    expect(dialog.getAttribute("data-mode")).toBe("create");
    await waitFor(() => {
      const runtimeSelect = screen.getByTestId("bot-edit-runtime") as HTMLSelectElement;
      expect(runtimeSelect.disabled).toBe(false);
    });

    fireEvent.mouseDown(screen.getByTestId("bot-dialog-overlay"));
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.change(screen.getByTestId("bot-edit-name"), { target: { value: "发布助手" } });
    fireEvent.change(screen.getByTestId("bot-edit-runtime"), { target: { value: "claude-code" } });
    fireEvent.click(screen.getByTestId("bot-save"));
    await waitFor(() => {
      expect(ipc.saveBot).toHaveBeenCalledWith(
        expect.objectContaining({ name: "发布助手", runtime_id: "claude-code" }),
      );
    });
    expect(onDone).toHaveBeenCalledWith("01J00000000000000000000B02");

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("新建校验：名称为空时提示错误且不调用 saveBot", async () => {
    const ipc = fakeIpc();
    const onDone = vi.fn();
    render(
      <BotDialog
        state={{ mode: "create" }}
        bot={null}
        ipc={ipc}
        sshServersIpc={fakeServers()}
        onClose={() => {}}
        onDone={onDone}
      />,
    );
    await waitFor(() => {
      expect((screen.getByTestId("bot-edit-runtime") as HTMLSelectElement).disabled).toBe(false);
    });
    fireEvent.click(screen.getByTestId("bot-save"));
    expect(await screen.findByTestId("bot-dialog-error")).toBeTruthy();
    expect(ipc.saveBot).not.toHaveBeenCalled();
    expect(onDone).not.toHaveBeenCalled();
  });

  it("编辑：保存修改并携带 bot_id；配置/扩展/记忆/更多页签可用", async () => {
    const existing = bot();
    const ipc = fakeIpc();
    const onDone = vi.fn();
    render(
      <BotDialog
        state={{ mode: "edit", botId: existing.id }}
        bot={existing}
        ipc={ipc}
        sshServersIpc={fakeServers()}
        onClose={() => {}}
        onDone={onDone}
      />,
    );
    await waitFor(() => expect(ipc.getMemory).toHaveBeenCalledWith(existing.id));
    await waitFor(() => {
      expect((screen.getByTestId("bot-edit-runtime") as HTMLSelectElement).disabled).toBe(false);
    });
    fireEvent.change(screen.getByTestId("bot-edit-name"), { target: { value: "代码审查 2" } });
    fireEvent.click(screen.getByTestId("bot-save"));
    await waitFor(() => {
      expect(ipc.saveBot).toHaveBeenCalledWith(
        expect.objectContaining({ bot_id: existing.id, name: "代码审查 2" }),
      );
    });
    expect(onDone).toHaveBeenCalledWith(existing.id);

    fireEvent.click(screen.getByTestId("bot-dialog-tab-memory"));
    expect(screen.getByTestId("bot-memory")).toBeTruthy();
    expect((screen.getByTestId("bot-memory-content") as HTMLTextAreaElement).value).toBe("## 规则");

    fireEvent.click(screen.getByTestId("bot-dialog-tab-more"));
    expect(screen.getByTestId("bot-more-duplicate")).toBeTruthy();
    expect(screen.getByTestId("bot-more-export")).toBeTruthy();
    expect(screen.getByTestId("bot-more-archive")).toBeTruthy();
    expect(screen.queryByTestId("bot-more-delete")).toBeNull();
  });

  it("记忆页：保存先展示差异，确认后调用 updateMemory（带乐观锁 hash）", async () => {
    const existing = bot();
    const ipc = fakeIpc();
    const onDone = vi.fn();
    render(
      <BotDialog
        state={{ mode: "edit", botId: existing.id }}
        bot={existing}
        ipc={ipc}
        sshServersIpc={fakeServers()}
        onClose={() => {}}
        onDone={onDone}
      />,
    );
    await waitFor(() => expect(ipc.getMemory).toHaveBeenCalledWith(existing.id));
    fireEvent.click(screen.getByTestId("bot-dialog-tab-memory"));
    await waitFor(() =>
      expect((screen.getByTestId("bot-memory-content") as HTMLTextAreaElement).value).toBe(
        "## 规则",
      ),
    );
    fireEvent.change(screen.getByTestId("bot-memory-content"), {
      target: { value: "## 规则\n- 先跑测试" },
    });
    fireEvent.click(screen.getByTestId("bot-memory-save"));
    expect(await screen.findByTestId("bot-memory-diff")).toBeTruthy();
    expect(ipc.updateMemory).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("bot-memory-diff-confirm"));
    await waitFor(() => {
      expect(ipc.updateMemory).toHaveBeenCalledWith(
        existing.id,
        "## 规则\n- 先跑测试",
        "",
        "h1",
      );
    });
    expect(await screen.findByTestId("bot-dialog-notice")).toBeTruthy();
    expect(onDone).not.toHaveBeenCalled();
  });

  it("更多操作：未归档不提供删除；导出留在抽屉、复制关闭并选中副本、归档 Bot 删除需输入名称确认", async () => {
    const existing = bot();
    const ipc = fakeIpc();
    const onDone = vi.fn();
    const onClose = vi.fn();
    const { unmount } = render(
      <BotDialog
        state={{ mode: "edit", botId: existing.id }}
        bot={existing}
        ipc={ipc}
        sshServersIpc={fakeServers()}
        onClose={onClose}
        onDone={onDone}
      />,
    );
    fireEvent.click(await screen.findByTestId("bot-dialog-tab-more"));
    expect(screen.queryByTestId("bot-more-delete")).toBeNull();
    fireEvent.click(screen.getByTestId("bot-more-export"));
    await waitFor(() => expect(ipc.exportBot).toHaveBeenCalledWith(existing.id));
    expect((await screen.findByTestId("bot-dialog-notice")).textContent).toContain(
      "C:/exports/review.bot.json",
    );
    expect(onDone).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("bot-more-duplicate"));
    await waitFor(() => expect(ipc.duplicateBot).toHaveBeenCalledWith(existing.id));
    expect(onDone).toHaveBeenCalledWith("01J00000000000000000000B03");
    unmount();

    const archived = bot({ archived_at: 2 });
    const ipc2 = fakeIpc();
    const onDone2 = vi.fn();
    render(
      <BotDialog
        state={{ mode: "edit", botId: archived.id }}
        bot={archived}
        ipc={ipc2}
        sshServersIpc={fakeServers()}
        onClose={() => {}}
        onDone={onDone2}
      />,
    );
    fireEvent.click(await screen.findByTestId("bot-dialog-tab-more"));
    fireEvent.click(screen.getByTestId("bot-more-delete"));
    const submit = screen.getByTestId("bot-delete-confirm-submit") as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    fireEvent.change(screen.getByTestId("bot-delete-confirm-name"), {
      target: { value: archived.name },
    });
    fireEvent.click(submit);
    await waitFor(() => {
      expect(ipc2.deleteBot).toHaveBeenCalledWith(archived.id, archived.name);
    });
    expect(onDone2).toHaveBeenCalledTimes(1);
    expect(onDone2.mock.calls[0]).toEqual([]);
  });

  it("精简提示：加载失败收敛到输入框背景与 title，不显示原始错误内容；关键输入提供占位提示", async () => {
    const ipc = fakeIpc({
      listRuntimes: vi.fn(async () => {
        throw { code: "runtime_unavailable", message: "RAW_IPC_ERROR_42" };
      }),
      listProviders: vi.fn(async () => {
        throw { code: "provider_unavailable", message: "RAW_IPC_ERROR_43" };
      }),
    });
    render(
      <BotDialog
        state={{ mode: "create" }}
        bot={null}
        ipc={ipc}
        sshServersIpc={fakeServers()}
        onClose={() => {}}
        onDone={() => {}}
      />,
    );
    await waitFor(() => {
      expect(screen.getByTestId("bot-edit-runtime").getAttribute("data-state")).toBe("error");
      expect(screen.getByTestId("bot-edit-provider").getAttribute("data-state")).toBe("error");
    });
    expect(screen.queryByTestId("bot-runtime-error")).toBeNull();
    expect(screen.queryByTestId("bot-provider-error")).toBeNull();
    expect(screen.queryByTestId("bot-target-servers-empty")).toBeNull();
    expect(screen.queryByText(/RAW_IPC_ERROR/)).toBeNull();
    expect(screen.getByTestId("bot-edit-runtime").getAttribute("title")).toBe("可选项加载失败");
    expect((screen.getByTestId("bot-edit-runtime") as HTMLSelectElement).selectedOptions[0]?.textContent).toBe(
      "可选项加载失败",
    );
    expect((screen.getByTestId("bot-edit-provider") as HTMLSelectElement).selectedOptions[0]?.textContent).toBe(
      "可选项加载失败",
    );
    expect((screen.getByTestId("bot-edit-name") as HTMLInputElement).placeholder).toBe(
      "例如：发布助手",
    );
    expect((screen.getByTestId("bot-edit-description") as HTMLInputElement).placeholder).toBe(
      "一句话说明职责与适用场景",
    );
    expect((screen.getByTestId("bot-edit-prompt") as HTMLTextAreaElement).placeholder).toBe(
      "说明职责、输出格式与边界…",
    );
  });

  it("导入：预览后展示依赖与高风险，确认导入后回调新 Bot id", async () => {
    const ipc = fakeIpc({
      previewImport: vi.fn(async () => ({
        ...preview(),
        high_risk: { full_access: true, tools: ["exec"], has_warning: true },
        dependencies: {
          runtime_installed: false,
          runtime_ready: false,
          model_available: true,
          missing: ["缺失运行时: codex"],
        },
      })),
    });
    const onDone = vi.fn();
    render(
      <BotDialog
        state={{ mode: "import" }}
        bot={null}
        ipc={ipc}
        sshServersIpc={fakeServers()}
        onClose={() => {}}
        onDone={onDone}
      />,
    );
    const confirmBefore = screen.getByTestId("bot-import-confirm") as HTMLButtonElement;
    expect(confirmBefore.disabled).toBe(true);
    fireEvent.change(screen.getByTestId("bot-import-path"), {
      target: { value: "C:\\bots\\review.bot.json" },
    });
    fireEvent.click(screen.getByTestId("bot-import-preview"));
    expect(await screen.findByTestId("bot-import-preview-panel")).toBeTruthy();
    expect(screen.getByTestId("bot-import-name").textContent).toContain("审查");
    expect(screen.getByTestId("bot-import-dependency").textContent).toContain("codex");
    expect(screen.getByTestId("bot-import-high-risk")).toBeTruthy();
    expect(ipc.previewImport).toHaveBeenCalledWith("C:\\bots\\review.bot.json");
    fireEvent.click(screen.getByTestId("bot-import-confirm"));
    await waitFor(() => {
      expect(ipc.confirmImport).toHaveBeenCalledWith("C:\\bots\\review.bot.json");
    });
    expect(onDone).toHaveBeenCalledWith("01J00000000000000000000B09");
  });

  it("扩展页：按运行时展示可用插件/Skill/MCP，支持 Bot 级开关，并隐藏不支持与子资产", async () => {
    const existing = bot();
    const ext = fakeExtensionsIpc({
      assets: [
        extensionAsset("plugin", "plug-1", "发布插件"),
        extensionAsset("skill", "skill-child", "插件子技能", { owner_plugin_id: "plug-1" }),
        extensionAsset("skill", "skill-1", "发布检查"),
        extensionAsset("skill", "skill-untrusted", "未信任技能", { trust_state: "untrusted" }),
        extensionAsset("mcp", "mcp-1", "文档 MCP"),
        extensionAsset("mcp", "mcp-unsupported", "仅 Codex MCP", {
          support: [{ runtime_id: "codex", supported: true, reason: null }],
        }),
      ],
      bindings: [
        {
          kind: "plugin",
          asset_id: "plug-1",
          bot_id: existing.id,
          runtime_id: "claude-code",
          enabled: true,
          sync_status: "ok",
          sync_error: null,
        },
        {
          kind: "skill",
          asset_id: "skill-child",
          bot_id: existing.id,
          runtime_id: "claude-code",
          enabled: true,
          sync_status: "ok",
          sync_error: null,
        },
        {
          kind: "mcp",
          asset_id: "mcp-unsupported",
          bot_id: existing.id,
          runtime_id: "codex",
          enabled: true,
          sync_status: "ok",
          sync_error: null,
        },
      ],
    });
    render(
      <BotDialog
        state={{ mode: "edit", botId: existing.id }}
        bot={existing}
        ipc={fakeIpc()}
        sshServersIpc={fakeServers()}
        extensionsIpc={ext.ipc}
        onClose={() => {}}
        onDone={() => {}}
      />,
    );
    expect(screen.getByTestId("bot-dialog-tab-extensions")).toBeTruthy();
    fireEvent.click(screen.getByTestId("bot-dialog-tab-extensions"));
    expect(await screen.findByTestId("bot-extensions")).toBeTruthy();
    await waitFor(() => expect(ext.snapshot).toHaveBeenCalledWith({ bot_id: existing.id }));
    await waitFor(() => expect(screen.getAllByTestId("bot-ext-row")).toHaveLength(4));
    expect(screen.getByTestId("bot-ext-group-plugin")).toBeTruthy();
    expect(screen.getByTestId("bot-ext-group-skill")).toBeTruthy();
    expect(screen.getByTestId("bot-ext-group-mcp")).toBeTruthy();
    expect(screen.queryByText("插件子技能")).toBeNull();
    expect(screen.queryByText("仅 Codex MCP")).toBeNull();
    expect(screen.getByTestId("bot-extensions-count").textContent).toBe("已启用 1 / 4");

    const rows = screen.getAllByTestId("bot-ext-row");
    expect(rows.map((row) => row.getAttribute("data-asset-id"))).toEqual([
      "plug-1",
      "skill-1",
      "skill-untrusted",
      "mcp-1",
    ]);

    // 已启用的插件：当前 Bot 绑定为 on，点击后调用 pluginDisable。
    const pluginRow = rows[0] as HTMLElement;
    const pluginToggle = pluginRow.querySelector(
      '[data-testid="bot-ext-toggle"]',
    ) as HTMLButtonElement;
    expect(pluginToggle.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(pluginToggle);
    await waitFor(() => {
      expect(ext.pluginDisable).toHaveBeenCalledWith({
        plugin_id: "plug-1",
        bot_id: existing.id,
      });
    });
    expect((await screen.findByTestId("bot-extensions-notice")).textContent).toContain(
      "已停用「发布插件」",
    );

    // 未启用的独立 Skill：点击后调用 skillEnable 并携带信任代次。
    const skillRow = screen
      .getAllByTestId("bot-ext-row")
      .find((row) => row.getAttribute("data-asset-id") === "skill-1") as HTMLElement;
    fireEvent.click(skillRow.querySelector('[data-testid="bot-ext-toggle"]') as HTMLButtonElement);
    await waitFor(() => {
      expect(ext.skillEnable).toHaveBeenCalledWith({
        skill_id: "skill-1",
        bot_id: existing.id,
        expected_trust_epoch: 3,
      });
    });
    expect((await screen.findByTestId("bot-extensions-notice")).textContent).toContain(
      "已为当前 Bot 启用「发布检查」",
    );

    // 未信任的 Skill：开关禁用并展示简短状态标签。
    const untrustedRow = screen
      .getAllByTestId("bot-ext-row")
      .find((row) => row.getAttribute("data-asset-id") === "skill-untrusted") as HTMLElement;
    const untrustedToggle = untrustedRow.querySelector(
      '[data-testid="bot-ext-toggle"]',
    ) as HTMLButtonElement;
    expect(untrustedToggle.disabled).toBe(true);
    expect(untrustedToggle.title).toBe("请先在扩展中心信任此扩展");
    expect(untrustedRow.textContent).toContain("未信任");
  });

  it("扩展页：编辑模式改运行时锁定绑定；新建模式可进入扩展页且无附加工具ID", async () => {
    const existing = bot();
    const ext = fakeExtensionsIpc({
      assets: [extensionAsset("skill", "skill-1", "发布检查")],
    });
    const ipc = fakeIpc();
    const { unmount } = render(
      <BotDialog
        state={{ mode: "edit", botId: existing.id }}
        bot={existing}
        ipc={ipc}
        sshServersIpc={fakeServers()}
        extensionsIpc={ext.ipc}
        onClose={() => {}}
        onDone={() => {}}
      />,
    );
    await waitFor(() => {
      expect((screen.getByTestId("bot-edit-runtime") as HTMLSelectElement).disabled).toBe(false);
    });
    fireEvent.change(screen.getByTestId("bot-edit-runtime"), {
      target: { value: "codex" },
    });
    fireEvent.click(screen.getByTestId("bot-dialog-tab-extensions"));
    expect(await screen.findByTestId("bot-extensions-runtime-changed")).toBeTruthy();
    const toggle = screen.getByTestId("bot-ext-toggle") as HTMLButtonElement;
    expect(toggle.disabled).toBe(true);
    expect(ext.skillEnable).not.toHaveBeenCalled();
    unmount();

    render(
      <BotDialog
        state={{ mode: "create" }}
        bot={null}
        ipc={ipc}
        sshServersIpc={fakeServers()}
        extensionsIpc={ext.ipc}
        onClose={() => {}}
        onDone={() => {}}
      />,
    );
    expect(screen.queryByTestId("bot-edit-custom-tools")).toBeNull();
    expect(screen.getByTestId("bot-dialog-tab-extensions")).toBeTruthy();
    expect(screen.queryByTestId("bot-extensions-after-create")).toBeNull();
    fireEvent.click(screen.getByTestId("bot-dialog-tab-extensions"));
    expect(await screen.findByTestId("bot-extensions-pick-runtime")).toBeTruthy();
  });

  it("新建：可在扩展页选择插件/Skill/MCP，创建成功后按新 Bot id 启用", async () => {
    const ipc = fakeIpc();
    const onDone = vi.fn();
    const ext = fakeExtensionsIpc({
      assets: [
        extensionAsset("plugin", "plug-1", "发布插件"),
        extensionAsset("skill", "skill-1", "发布检查"),
        extensionAsset("mcp", "mcp-1", "文档 MCP"),
        extensionAsset("skill", "skill-untrusted", "未信任技能", { trust_state: "untrusted" }),
      ],
    });
    render(
      <BotDialog
        state={{ mode: "create" }}
        bot={null}
        ipc={ipc}
        sshServersIpc={fakeServers()}
        extensionsIpc={ext.ipc}
        onClose={() => {}}
        onDone={onDone}
      />,
    );
    await waitFor(() => {
      expect((screen.getByTestId("bot-edit-runtime") as HTMLSelectElement).disabled).toBe(false);
    });
    fireEvent.change(screen.getByTestId("bot-edit-name"), {
      target: { value: "新建助手" },
    });
    fireEvent.change(screen.getByTestId("bot-edit-runtime"), {
      target: { value: "claude-code" },
    });
    fireEvent.click(screen.getByTestId("bot-dialog-tab-extensions"));
    expect(await screen.findByTestId("bot-extensions")).toBeTruthy();
    await waitFor(() => expect(ext.snapshot).toHaveBeenCalledWith({}));
    await waitFor(() => expect(screen.getAllByTestId("bot-ext-row")).toHaveLength(4));
    expect(screen.getByTestId("bot-extensions-count").textContent).toBe("已选择 0 / 4");

    const row = (assetId: string): HTMLElement =>
      screen
        .getAllByTestId("bot-ext-row")
        .find((item) => item.getAttribute("data-asset-id") === assetId) as HTMLElement;
    for (const assetId of ["plug-1", "skill-1", "mcp-1"]) {
      fireEvent.click(row(assetId).querySelector('[data-testid="bot-ext-toggle"]') as HTMLButtonElement);
    }
    expect(screen.getByTestId("bot-extensions-count").textContent).toBe("已选择 3 / 4");
    expect(row("plug-1").getAttribute("data-enabled")).toBe("true");
    expect(
      (row("skill-untrusted").querySelector('[data-testid="bot-ext-toggle"]') as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(ext.pluginEnable).not.toHaveBeenCalled();
    expect(ext.skillEnable).not.toHaveBeenCalled();
    expect(ext.mcpEnable).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("bot-save"));
    await waitFor(() => expect(onDone).toHaveBeenCalledWith("01J00000000000000000000B02"));
    expect(ext.pluginEnable).toHaveBeenCalledWith({
      plugin_id: "plug-1",
      bot_id: "01J00000000000000000000B02",
      expected_trust_epoch: 3,
    });
    expect(ext.skillEnable).toHaveBeenCalledWith({
      skill_id: "skill-1",
      bot_id: "01J00000000000000000000B02",
      expected_trust_epoch: 3,
    });
    expect(ext.mcpEnable).toHaveBeenCalledWith({
      server_id: "mcp-1",
      bot_id: "01J00000000000000000000B02",
      expected_trust_epoch: 3,
    });
    expect(ext.pluginEnable.mock.invocationCallOrder[0]!).toBeLessThan(
      ext.skillEnable.mock.invocationCallOrder[0]!,
    );
    expect(ext.skillEnable.mock.invocationCallOrder[0]!).toBeLessThan(
      ext.mcpEnable.mock.invocationCallOrder[0]!,
    );
  });

  it("新建：扩展绑定失败时先归档再删除刚创建的 Bot，保留已选扩展并显示友好错误", async () => {
    const archiveBot = vi.fn(async () => bot({ id: "01J00000000000000000000B02", archived_at: 2 }));
    const deleteBot = vi.fn(async () => ({
      bot_id: "01J00000000000000000000B02",
      deleted: true,
    }));
    const ipc = fakeIpc({ archiveBot, deleteBot });
    const onDone = vi.fn();
    const ext = fakeExtensionsIpc({
      assets: [
        extensionAsset("plugin", "plug-1", "发布插件"),
        extensionAsset("skill", "skill-1", "发布检查"),
      ],
    });
    ext.skillEnable.mockRejectedValueOnce({
      code: "extension_failed",
      message: "RAW_BIND_ERROR_91",
    });
    render(
      <BotDialog
        state={{ mode: "create" }}
        bot={null}
        ipc={ipc}
        sshServersIpc={fakeServers()}
        extensionsIpc={ext.ipc}
        onClose={() => {}}
        onDone={onDone}
      />,
    );
    await waitFor(() => {
      expect((screen.getByTestId("bot-edit-runtime") as HTMLSelectElement).disabled).toBe(false);
    });
    fireEvent.change(screen.getByTestId("bot-edit-name"), {
      target: { value: "回滚助手" },
    });
    fireEvent.change(screen.getByTestId("bot-edit-runtime"), {
      target: { value: "claude-code" },
    });
    fireEvent.click(screen.getByTestId("bot-dialog-tab-extensions"));
    await waitFor(() => expect(screen.getAllByTestId("bot-ext-row")).toHaveLength(2));
    for (const row of screen.getAllByTestId("bot-ext-row")) {
      fireEvent.click(row.querySelector('[data-testid="bot-ext-toggle"]') as HTMLButtonElement);
    }
    fireEvent.click(screen.getByTestId("bot-save"));
    await waitFor(() => {
      expect(deleteBot).toHaveBeenCalledWith("01J00000000000000000000B02", "回滚助手");
    });
    expect(archiveBot).toHaveBeenCalledWith("01J00000000000000000000B02");
    expect(archiveBot.mock.invocationCallOrder[0]!).toBeLessThan(
      deleteBot.mock.invocationCallOrder[0]!,
    );
    expect(onDone).not.toHaveBeenCalled();
    expect(ext.pluginEnable).toHaveBeenCalledTimes(1);
    expect(ext.skillEnable).toHaveBeenCalledTimes(1);
    const error = await screen.findByTestId("bot-dialog-error");
    expect(error.textContent).toBe("操作失败，请稍后重试。");
    expect(screen.queryByText(/RAW_BIND_ERROR_91/)).toBeNull();
    expect(screen.getByTestId("bot-extensions")).toBeTruthy();
    expect(screen.getByTestId("bot-extensions-count").textContent).toBe("已选择 2 / 2");
  });

  it("新建：扩展绑定失败且删除回滚也失败时恢复 Bot 并关闭抽屉，避免重复创建", async () => {
    const archiveBot = vi.fn(async () => bot({ id: "01J00000000000000000000B02", archived_at: 2 }));
    const deleteBot = vi.fn(async () => {
      throw { code: "bot_in_use", message: "RAW_DELETE_FAILED_88" };
    });
    const restoreBot = vi.fn(async () => bot({ id: "01J00000000000000000000B02" }));
    const ipc = fakeIpc({ archiveBot, deleteBot, restoreBot });
    const onDone = vi.fn();
    const ext = fakeExtensionsIpc({
      assets: [extensionAsset("skill", "skill-1", "发布检查")],
    });
    ext.skillEnable.mockRejectedValueOnce({
      code: "extension_failed",
      message: "RAW_BIND_ERROR_92",
    });
    render(
      <BotDialog
        state={{ mode: "create" }}
        bot={null}
        ipc={ipc}
        sshServersIpc={fakeServers()}
        extensionsIpc={ext.ipc}
        onClose={() => {}}
        onDone={onDone}
      />,
    );
    await waitFor(() => {
      expect((screen.getByTestId("bot-edit-runtime") as HTMLSelectElement).disabled).toBe(false);
    });
    fireEvent.change(screen.getByTestId("bot-edit-name"), {
      target: { value: "恢复助手" },
    });
    fireEvent.change(screen.getByTestId("bot-edit-runtime"), {
      target: { value: "claude-code" },
    });
    fireEvent.click(screen.getByTestId("bot-dialog-tab-extensions"));
    await waitFor(() => expect(screen.getAllByTestId("bot-ext-row")).toHaveLength(1));
    fireEvent.click(screen.getByTestId("bot-ext-toggle"));
    fireEvent.click(screen.getByTestId("bot-save"));
    await waitFor(() => {
      expect(onDone).toHaveBeenCalledWith("01J00000000000000000000B02");
    });
    expect(archiveBot).toHaveBeenCalledWith("01J00000000000000000000B02");
    expect(deleteBot).toHaveBeenCalledWith("01J00000000000000000000B02", "恢复助手");
    expect(restoreBot).toHaveBeenCalledWith("01J00000000000000000000B02");
    expect(screen.queryByText(/RAW_DELETE_FAILED_88/)).toBeNull();
    expect(screen.queryByText(/RAW_BIND_ERROR_92/)).toBeNull();
  });

  it("扩展页加载失败：显示本地化友好提示并可重试，不透传原始错误内容", async () => {
    const existing = bot();
    const failing = {
      snapshot: vi.fn(async () => {
        throw { code: "extension_failed", message: "RAW_EXTENSION_ERROR_77" };
      }),
    } as unknown as ExtensionsIpc;
    render(
      <BotDialog
        state={{ mode: "edit", botId: existing.id }}
        bot={existing}
        ipc={fakeIpc()}
        sshServersIpc={fakeServers()}
        extensionsIpc={failing}
        onClose={() => {}}
        onDone={() => {}}
      />,
    );
    fireEvent.click(screen.getByTestId("bot-dialog-tab-extensions"));
    const error = await screen.findByTestId("bot-extensions-error");
    expect(error.textContent).toBe("操作失败，请稍后重试。");
    expect(screen.queryByText(/RAW_EXTENSION_ERROR_77/)).toBeNull();
    expect(screen.getByTestId("bot-extensions-retry")).toBeTruthy();
  });
});
