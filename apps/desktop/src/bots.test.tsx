/**
 * ADR-047 Bot 编辑器 UI 回归：列表/编辑保存/记忆上限/两阶段导入预览。
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { BotsPage } from "./BotsPage";
import type { BotEntry, BotsIpc, BotImportPreview, BotModelOption } from "./bots";
import type { RuntimeInfo } from "./session";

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
  if (runtimeId === "claude-code") {
    return [
      { id: "claude-opus", label: "Claude Opus" },
      { id: "claude-sonnet", label: "Claude Sonnet" },
    ];
  }
  if (runtimeId === "codex") {
    return [{ id: "gpt-5", label: "GPT-5" }];
  }
  return [];
}

function bot(overrides: Partial<BotEntry> = {}): BotEntry {
  return {
    id: "01J00000000000000000000B01",
    name: "代码审查",
    description: "对抗式审查",
    avatar_ref: null,
    runtime_id: "claude-code",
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
        bot(),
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

  it("selects runtime and model from the supported options without manual input", async () => {
    const saveBot = vi.fn(async (input: Parameters<BotsIpc["saveBot"]>[0]) =>
      bot({
        id: "01J00000000000000000000B02",
        name: input.name,
        runtime_id: input.runtime_id,
        model_id: input.model_id ?? null,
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
    const modelSelect = screen.getByTestId("bot-edit-model") as HTMLSelectElement;
    expect(runtimeSelect.tagName).toBe("SELECT");
    expect(modelSelect.tagName).toBe("SELECT");
    expect(modelSelect.disabled).toBe(true);

    await waitFor(() => {
      expect(runtimeSelect.disabled).toBe(false);
    });
    expect(
      within(runtimeSelect)
        .getAllByRole("option")
        .map((option) => option.getAttribute("value")),
    ).toEqual(["", "claude-code", "codex", "deepseek-harness", "grok-build"]);

    fireEvent.change(runtimeSelect, { target: { value: "claude-code" } });
    expect(modelSelect.disabled).toBe(true);
    await waitFor(() => {
      expect(modelSelect.disabled).toBe(false);
    });
    expect(
      within(modelSelect)
        .getAllByRole("option")
        .map((option) => option.getAttribute("value")),
    ).toEqual(["", "claude-opus", "claude-sonnet"]);

    fireEvent.change(modelSelect, { target: { value: "claude-opus" } });
    expect(modelSelect.value).toBe("claude-opus");
    fireEvent.change(runtimeSelect, { target: { value: "codex" } });
    expect(modelSelect.value).toBe("");
    await waitFor(() => {
      expect(
        within(modelSelect)
          .getAllByRole("option")
          .map((option) => option.getAttribute("value")),
      ).toEqual(["", "gpt-5"]);
    });
    fireEvent.change(modelSelect, { target: { value: "gpt-5" } });
    fireEvent.click(screen.getByTestId("bot-save"));
    await screen.findByTestId("bots-notice");
    expect(saveBot).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "新 Bot",
        runtime_id: "codex",
        model_id: "gpt-5",
      }),
    );
    expect(screen.queryByTestId("bot-create-dialog")).toBeNull();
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
