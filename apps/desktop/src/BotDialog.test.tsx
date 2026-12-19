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

  it("编辑：保存修改并携带 bot_id；配置/记忆/更多三个页签可用", async () => {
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
    expect(screen.getByTestId("bot-more-delete")).toBeTruthy();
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

  it("更多操作：导出留在抽屉、复制关闭并选中副本、删除需输入名称确认", async () => {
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
    fireEvent.click(screen.getByTestId("bot-more-export"));
    await waitFor(() => expect(ipc.exportBot).toHaveBeenCalledWith(existing.id));
    expect((await screen.findByTestId("bot-dialog-notice")).textContent).toContain(
      "C:/exports/review.bot.json",
    );
    expect(onDone).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("bot-more-delete"));
    const submit = screen.getByTestId("bot-delete-confirm-submit") as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    fireEvent.change(screen.getByTestId("bot-delete-confirm-name"), {
      target: { value: existing.name },
    });
    fireEvent.click(submit);
    await waitFor(() => {
      expect(ipc.deleteBot).toHaveBeenCalledWith(existing.id, existing.name);
    });
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(onDone.mock.calls[0]).toEqual([]);
    unmount();

    const onDone2 = vi.fn();
    render(
      <BotDialog
        state={{ mode: "edit", botId: existing.id }}
        bot={existing}
        ipc={ipc}
        sshServersIpc={fakeServers()}
        onClose={() => {}}
        onDone={onDone2}
      />,
    );
    fireEvent.click(await screen.findByTestId("bot-dialog-tab-more"));
    fireEvent.click(screen.getByTestId("bot-more-duplicate"));
    await waitFor(() => expect(ipc.duplicateBot).toHaveBeenCalledWith(existing.id));
    expect(onDone2).toHaveBeenCalledWith("01J00000000000000000000B03");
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
});
