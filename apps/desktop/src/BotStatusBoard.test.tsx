import type { AetherEvent } from "@aether/protocol";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  BotProcessPanel,
  BotSidebarList,
} from "./BotStatusBoard";
import type { BotEntry } from "./bots";
import { EventStore } from "./eventStore";
import type { MessageRow, MessagesPageResult, SessionSummary } from "./session";

const stores: EventStore[] = [];

function newStore(): EventStore {
  const store = new EventStore();
  stores.push(store);
  return store;
}

afterEach(() => {
  cleanup();
  for (const store of stores.splice(0)) {
    store.dispose();
  }
});

function bot(id: string, name: string, overrides: Partial<BotEntry> = {}): BotEntry {
  return {
    id,
    name,
    description: "",
    avatar_ref: null,
    runtime_id: "claude-code",
    execution_target: "follow_session",
    execution_workspace_id: null,
    model_id: "claude-opus",
    thinking_depth: null,
    model_fallback: [],
    system_prompt: "",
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
      isolation_level: "enforced",
    },
    ...overrides,
  };
}

function session(
  id: string,
  botId: string,
  status: SessionSummary["status"],
  title: string,
  updatedAt = 10,
  overrides: Partial<SessionSummary> = {},
): SessionSummary {
  return {
    id,
    runtime_id: "claude-code",
    workspace_id: null,
    parent_session_id: null,
    title,
    status,
    model: "claude-opus",
    bot_id: botId,
    bot_name: "Bot",
    session_type: "single_bot",
    created_at: 1,
    updated_at: updatedAt,
    ...overrides,
  };
}

let eventCounter = 0;

function makeEvent(
  sessionId: string,
  seq: number,
  type: string,
  runId: string | null,
  payload: Record<string, unknown>,
): AetherEvent {
  eventCounter += 1;
  return {
    v: 1,
    id: `01J${String(eventCounter).padStart(23, "0")}`,
    session_id: sessionId,
    run_id: runId,
    runtime_id: "claude-code",
    seq,
    ts: 1_700_000_000_000 + seq,
    type,
    payload,
  };
}

function fakeMessagesIpc(
  bySession: Record<string, MessageRow[]> = {},
): { messagesPage: ReturnType<typeof vi.fn> } {
  return {
    messagesPage: vi.fn(async (input: { session_id: string }): Promise<MessagesPageResult> => ({
      session_id: input.session_id,
      max_seq: null,
      events: [],
      messages: bySession[input.session_id] ?? [],
      complete: true,
    })),
  };
}

describe("BotSidebarList（T4-2 左侧状态列表）", () => {
  it("按工作状态从高到低纵向展示 Bot，并可点击切换选中", () => {
    const bots = [
      bot("01J00000000000000000000B01", "审查", { runtime_id: "claude-code" }),
      bot("01J00000000000000000000B02", "实现"),
      bot("01J00000000000000000000B03", "离线", {
        availability: {
          available: false,
          missing_dependencies: ["缺失运行时: codex"],
          isolation_level: "prompt_only",
        },
      }),
    ];
    const sessions = [
      session("01J00000000000000000000S01", bots[0]!.id, "running", "审查 PR"),
      session("01J00000000000000000000S02", bots[1]!.id, "waiting_permission", "改代码"),
    ];
    const onSelectBot = vi.fn();
    render(
      <BotSidebarList
        bots={bots}
        sessions={sessions}
        selectedBotId={bots[0]!.id}
        onSelectBot={onSelectBot}
      />,
    );
    const items = screen.getAllByTestId("bot-status-card");
    expect(items).toHaveLength(3);
    expect(items[0]?.getAttribute("data-status")).toBe("waiting_permission");
    expect(items[1]?.getAttribute("data-status")).toBe("working");
    expect(items[1]?.getAttribute("aria-pressed")).toBe("true");
    expect(items[2]?.getAttribute("data-status")).toBe("unavailable");
    const avatars = screen.getAllByTestId("bot-avatar");
    expect(avatars).toHaveLength(3);
    expect(avatars.every((node) => node.getAttribute("data-animated") === "true")).toBe(true);
    expect(screen.getByTestId("bot-status-missing").textContent).toContain(
      "缺失运行时: codex",
    );
    fireEvent.click(items[0]!);
    expect(onSelectBot).toHaveBeenCalledWith(bots[1]!.id);
  });

  it("没有 Bot 时展示空态", () => {
    render(
      <BotSidebarList bots={[]} sessions={[]} selectedBotId={null} onSelectBot={vi.fn()} />,
    );
    expect(screen.getByTestId("bot-status-empty")).toBeTruthy();
  });
});

describe("BotProcessPanel（T4-2 右侧执行过程与进展）", () => {
  it("展示选中 Bot 的模块、工具步骤、子任务与进展", async () => {
    const selected = bot("01J00000000000000000000B01", "审查", {
      avatar_ref: "icon://robot/flower/ff2f9a",
    });
    const worker = bot("01J00000000000000000000B02", "实现");
    const modules = [
      session("01J00000000000000000000S01", selected.id, "running", "审查 PR", 30),
      session("01J00000000000000000000S03", selected.id, "completed", "旧会话", 10),
    ];
    const child = session(
      "01J00000000000000000000S02",
      worker.id,
      "completed",
      "补充测试",
      25,
      { parent_session_id: modules[0]!.id, bot_name: worker.name },
    );
    const other = session(
      "01J00000000000000000000S04",
      worker.id,
      "completed",
      "其他 Bot 的会话",
      40,
    );
    const store = newStore();
    store.ingest(makeEvent(modules[0]!.id, 1, "run.started", "run-1", {}));
    store.ingest(
      makeEvent(modules[0]!.id, 2, "tool.call_started", "run-1", {
        tool_call_id: "tool-1",
        tool_name: "fs.read",
        args: { path: "a.ts" },
      }),
    );
    store.ingest(
      makeEvent(modules[0]!.id, 3, "tool.call_completed", "run-1", {
        tool_call_id: "tool-1",
        tool_name: "fs.read",
        duration_ms: 12,
      }),
    );
    const ipc = fakeMessagesIpc({
      [modules[0]!.id]: [
        {
          id: "m1",
          session_id: modules[0]!.id,
          role: "user",
          content: "审查 PR 变更",
          created_at: 1,
          seq: 1,
        },
      ],
    });
    const onOpenSession = vi.fn();

    render(
      <BotProcessPanel
        bot={selected}
        bots={[selected, worker]}
        sessions={[...modules, child, other]}
        store={store}
        ipc={ipc}
        onOpenSession={onOpenSession}
      />,
    );

    expect(screen.getByTestId("bot-process-panel").getAttribute("data-bot-id")).toBe(
      selected.id,
    );
    const avatar = screen.getByTestId("bot-avatar");
    expect(avatar.getAttribute("data-icon")).toBe("review");
    expect(avatar.getAttribute("data-style")).toBe("flower");
    expect(avatar.getAttribute("data-color")).toBe("#ff2f9a");
    expect(avatar.querySelector(".bot-avatar-shape")).toBeTruthy();
    expect(avatar.querySelectorAll(".bot-eye")).toHaveLength(2);
    expect(avatar.getAttribute("data-size")).toBe("lg");
    expect(avatar.getAttribute("data-animated")).toBe("true");
    const cards = screen.getAllByTestId("bot-module-card");
    expect(cards).toHaveLength(2);
    expect(cards[0]?.getAttribute("data-session-id")).toBe(modules[0]!.id);
    expect(cards[1]?.getAttribute("data-session-id")).toBe(modules[1]!.id);
    expect(cards[1]?.getAttribute("data-status")).toBe("completed");

    await waitFor(() => {
      expect(screen.getByText("fs.read")).toBeTruthy();
    });
    expect(screen.getByText("审查 PR 变更")).toBeTruthy();
    expect(screen.getByText("实现 · 补充测试")).toBeTruthy();
    expect(screen.queryByText("其他 Bot 的会话")).toBeNull();

    const selectedProgress = Number(
      cards[0]!.querySelector('[data-testid="bot-module-progress"]')?.getAttribute("data-progress"),
    );
    expect(selectedProgress).toBeGreaterThan(0);
    expect(selectedProgress).toBeLessThanOrEqual(90);
    expect(
      cards[1]!
        .querySelector('[data-testid="bot-module-progress"]')
        ?.getAttribute("data-progress"),
    ).toBe("100");

    fireEvent.click(screen.getAllByTestId("bot-step-open")[0]!);
    expect(onOpenSession).toHaveBeenCalledWith(child.id);
    const footerButtons = screen.getAllByTestId("bot-module-open-session");
    fireEvent.click(footerButtons[0]!);
    expect(onOpenSession).toHaveBeenCalledWith(modules[0]!.id);
  });

  it("选中 Bot 没有会话时展示空态", () => {
    const selected = bot("01J00000000000000000000B01", "空闲 Bot");
    render(
      <BotProcessPanel
        bot={selected}
        bots={[selected]}
        sessions={[]}
        store={newStore()}
        ipc={fakeMessagesIpc()}
      />,
    );
    expect(screen.getByTestId("bot-process-empty")).toBeTruthy();
  });
});
