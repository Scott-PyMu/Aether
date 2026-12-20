import type { AetherEvent } from "@aether/protocol";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  BotProcessPanel,
  BotSidebarList,
  computeBotRows,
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
    execution_target: "local",
    execution_server_id: null,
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
      avatar_ref: "icon://robot/athena/e11d48",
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
    expect(avatar.getAttribute("data-style")).toBe("athena");
    expect(avatar.getAttribute("data-color")).toBe("#e11d48");
    expect(avatar.querySelector(".bot-avatar-shape")).toBeTruthy();
    expect(avatar.querySelector(".bot-avatar-face")).toBeTruthy();
    expect(avatar.querySelectorAll(".bot-avatar-eye")).toHaveLength(1);
    expect(avatar.querySelector(".bot-char-pose")).toBeTruthy();
    expect(avatar.getAttribute("data-size")).toBe("lg");
    expect(avatar.getAttribute("data-animated")).toBe("true");
    const cards = screen.getAllByTestId("bot-module-card");
    expect(cards).toHaveLength(2);
    expect(cards[0]?.getAttribute("data-session-id")).toBe(modules[0]!.id);
    expect(cards[1]?.getAttribute("data-session-id")).toBe(modules[1]!.id);
    expect(cards[1]?.getAttribute("data-status")).toBe("completed");

    // 每个任务的明细默认收起，但每张卡都保留打开会话按钮。
    const toggles = screen.getAllByTestId("bot-module-toggle");
    expect(toggles).toHaveLength(2);
    expect(toggles[0]?.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getAllByTestId("bot-module-open-session")).toHaveLength(2);
    expect(screen.queryAllByTestId("bot-module-step")).toHaveLength(0);
    expect(screen.queryByTestId("bot-module-details")).toBeNull();
    expect(screen.queryByText("fs.read")).toBeNull();
    expect(screen.queryByText("审查 PR 变更")).toBeNull();

    await waitFor(() => {
      const selectedProgress = Number(
        cards[0]!.querySelector('[data-testid="bot-module-progress"]')?.getAttribute("data-progress"),
      );
      expect(selectedProgress).toBeGreaterThan(0);
      expect(selectedProgress).toBeLessThanOrEqual(90);
    });
    expect(
      cards[1]!
        .querySelector('[data-testid="bot-module-progress"]')
        ?.getAttribute("data-progress"),
    ).toBe("100");

    fireEvent.click(toggles[0]!);
    expect(toggles[0]?.getAttribute("aria-expanded")).toBe("true");
    await waitFor(() => {
      expect(screen.getByText("fs.read")).toBeTruthy();
    });
    expect(screen.getByText("审查 PR 变更")).toBeTruthy();
    expect(screen.getByText("实现 · 补充测试")).toBeTruthy();
    expect(screen.queryByText("其他 Bot 的会话")).toBeNull();

    fireEvent.click(toggles[1]!);
    expect(toggles[1]?.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getAllByTestId("bot-module-details")).toHaveLength(2);

    fireEvent.click(screen.getAllByTestId("bot-step-open")[0]!);
    expect(onOpenSession).toHaveBeenCalledWith(child.id);
    const footerButtons = screen.getAllByTestId("bot-module-open-session");
    fireEvent.click(footerButtons[0]!);
    expect(onOpenSession).toHaveBeenCalledWith(modules[0]!.id);

    fireEvent.click(toggles[0]!);
    expect(toggles[0]?.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("fs.read")).toBeNull();
    expect(screen.queryByText("实现 · 补充测试")).toBeNull();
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

  it("computeBotRows 覆盖状态排序并展示多活动会话、降级与缺省字段", () => {
    const paused = bot("01J00000000000000000000B11", "乙 Bot", {
      description: "描述文本",
      runtime_id: "",
      model_id: null,
    });
    const starting = bot("01J00000000000000000000B12", "甲 Bot");
    const idleA = bot("01J00000000000000000000B13", "空闲 B");
    const idleB = bot("01J00000000000000000000B14", "空闲 A");
    const offline = bot("01J00000000000000000000B15", "离线", {
      availability: {
        available: false,
        missing_dependencies: [],
        isolation_level: "prompt_only",
      },
    });
    const sessions = [
      session("01J00000000000000000000S11", paused.id, "paused", "暂停一", 10),
      session("01J00000000000000000000S12", paused.id, "paused", "暂停二", 20),
      session("01J00000000000000000000S13", starting.id, "creating", "启动中", 5, {
        bot_degraded: true,
      }),
    ];

    const rows = computeBotRows([paused, starting, idleA, idleB, offline], sessions);
    expect(rows.map((row) => [row.bot.name, row.state])).toEqual([
      ["乙 Bot", "paused"],
      ["甲 Bot", "starting"],
      ["空闲 A", "idle"],
      ["空闲 B", "idle"],
      ["离线", "unavailable"],
    ]);
    expect(rows[1]?.current?.bot_degraded).toBe(true);
    expect(rows[0]?.active).toHaveLength(2);

    render(
      <BotSidebarList
        bots={[paused, starting, idleA, idleB, offline]}
        sessions={sessions}
        selectedBotId={paused.id}
        onSelectBot={vi.fn()}
      />,
    );
    expect(screen.getByText("描述文本")).toBeTruthy();
    expect(screen.getByTestId("bot-status-degraded")).toBeTruthy();
    expect(screen.getAllByTestId("bot-status-missing")[0]?.textContent).toContain("—");
  });

  it("BotProcessPanel 无 bot 与缺失 bot 元数据时回退空态", () => {
    render(
      <BotProcessPanel
        bot={null}
        bots={[]}
        sessions={[]}
        store={newStore()}
        ipc={fakeMessagesIpc()}
      />,
    );
    expect(screen.getByTestId("bot-process-empty")).toBeTruthy();
  });

  it("BotProcessPanel 在 bots 缺失时回退 unavailable 并展示缺失依赖提示", () => {
    const orphan = bot("01J00000000000000000000B21", "孤儿 Bot", {
      description: "",
      runtime_id: "",
      model_id: null,
      availability: {
        available: false,
        missing_dependencies: [],
        isolation_level: "prompt_only",
      },
    });
    const orphanSession = session(
      "01J00000000000000000000S21",
      orphan.id,
      "waiting_permission",
      "待审批",
      10,
    );
    const onOpenSession = vi.fn();
    render(
      <BotProcessPanel
        bot={orphan}
        bots={[]}
        sessions={[orphanSession]}
        store={newStore()}
        ipc={fakeMessagesIpc()}
        onOpenSession={onOpenSession}
      />,
    );
    expect(screen.getByTestId("bot-process-missing").textContent).toContain("—");
    expect(screen.queryByTestId("bot-process-open-session")).toBeNull();
    fireEvent.click(screen.getByTestId("bot-module-open-session"));
    expect(onOpenSession).toHaveBeenCalledWith(orphanSession.id);
  });

  it("BotProcessPanel 覆盖运行/失败/取消/待审批/暂停/终态与工具/子任务步骤分支", async () => {
    const selected = bot("01J00000000000000000000B31", "主编排", {
      description: "",
      runtime_id: "",
      model_id: null,
      availability: {
        available: true,
        missing_dependencies: [],
        isolation_level: "prompt_only",
      },
    });
    const worker = bot("01J00000000000000000000B32", "执行者");
    const waiting = session(
      "01J00000000000000000000S31",
      selected.id,
      "waiting_permission",
      "等待审批",
      50,
    );
    const paused = session(
      "01J00000000000000000000S32",
      selected.id,
      "paused",
      "已暂停",
      40,
    );
    const failedSession = session(
      "01J00000000000000000000S33",
      selected.id,
      "failed",
      "失败会话",
      30,
    );
    const cancelledSession = session(
      "01J00000000000000000000S34",
      selected.id,
      "cancelled",
      "取消会话",
      20,
    );
    const idleModule = session(
      "01J00000000000000000000S35",
      selected.id,
      "idle",
      "空闲模块",
      10,
    );
    const runningTool = session(
      "01J00000000000000000000S36",
      selected.id,
      "running",
      "运行工具",
      5,
    );
    const children = [
      session(
        "01J00000000000000000000S41",
        worker.id,
        "failed",
        "子任务失败",
        49,
        { parent_session_id: waiting.id, bot_degraded: true },
      ),
      session(
        "01J00000000000000000000S42",
        "",
        "paused",
        "无来源子任务",
        48,
        { parent_session_id: waiting.id, bot_name: null },
      ),
      session(
        "01J00000000000000000000S43",
        "01J00000000000000000000MISS",
        "running",
        "外部来源",
        47,
        { parent_session_id: waiting.id, bot_name: "外部 Bot" },
      ),
      session(
        "01J00000000000000000000S44",
        worker.id,
        "waiting_permission",
        "待审批子任务",
        46,
        { parent_session_id: waiting.id },
      ),
      session(
        "01J00000000000000000000S45",
        worker.id,
        "creating",
        "创建中子任务",
        45,
        { parent_session_id: waiting.id },
      ),
      session(
        "01J00000000000000000000S46",
        worker.id,
        "cancelled",
        "取消子任务",
        44,
        { parent_session_id: waiting.id },
      ),
      session(
        "01J00000000000000000000S47",
        worker.id,
        "idle",
        "空闲子任务",
        43,
        { parent_session_id: waiting.id },
      ),
      session(
        "01J00000000000000000000S48",
        worker.id,
        "completed",
        "完成子任务",
        42,
        { parent_session_id: waiting.id },
      ),
    ];
    const store = newStore();
    store.ingest(makeEvent(waiting.id, 1, "run.started", "run-run", {}));
    store.ingest(makeEvent(waiting.id, 2, "run.started", "run-fail", {}));
    store.ingest(
      makeEvent(waiting.id, 3, "run.failed", "run-fail", {
        error: { message: "模型失败" },
      }),
    );
    store.ingest(
      makeEvent(waiting.id, 4, "run.cancelled", "run-cancel", {
        reason: "user_cancelled",
      }),
    );
    store.ingest(makeEvent(waiting.id, 5, "run.started", "run-done", {}));
    store.ingest(makeEvent(waiting.id, 6, "run.completed", "run-done", {}));
    store.ingest(
      makeEvent(waiting.id, 7, "tool.call_started", "run-run", {
        tool_call_id: "t-run",
        tool_name: "工具运行",
      }),
    );
    store.ingest(
      makeEvent(waiting.id, 8, "tool.call_started", "run-run", {
        tool_call_id: "t-fail-msg",
        tool_name: "工具失败消息",
      }),
    );
    store.ingest(
      makeEvent(waiting.id, 9, "tool.call_failed", "run-run", {
        tool_call_id: "t-fail-msg",
        error: { code: "E1", message: "工具坏了" },
        duration_ms: 4,
      }),
    );
    store.ingest(
      makeEvent(waiting.id, 10, "tool.call_started", "run-run", {
        tool_call_id: "t-fail-code",
        tool_name: "工具失败码",
      }),
    );
    store.ingest(
      makeEvent(waiting.id, 11, "tool.call_failed", "run-run", {
        tool_call_id: "t-fail-code",
        error: { code: "E2" },
        duration_ms: 7,
      }),
    );
    store.ingest(
      makeEvent(waiting.id, 12, "tool.call_started", "run-run", {
        tool_call_id: "t-done",
        tool_name: "工具完成",
      }),
    );
    store.ingest(
      makeEvent(waiting.id, 13, "tool.call_completed", "run-run", {
        tool_call_id: "t-done",
        duration_ms: 9,
      }),
    );
    store.ingest(
      makeEvent(waiting.id, 14, "tool.call_started", "run-run", {
        tool_call_id: "t-fail-empty",
        tool_name: "工具空失败",
      }),
    );
    store.ingest(
      makeEvent(waiting.id, 15, "tool.call_failed", "run-run", {
        tool_call_id: "t-fail-empty",
        error: {},
      }),
    );
    store.ingest(
      makeEvent(waiting.id, 16, "message.delta", "run-run", {
        text: "流式回答".repeat(40),
      }),
    );
    store.ingest(
      makeEvent(runningTool.id, 1, "tool.call_started", "run-tool", {
        tool_call_id: "t-live",
        tool_name: "运行中工具",
      }),
    );

    const messagesPage = vi.fn(
      async (input: { session_id: string }): Promise<MessagesPageResult> => {
      if (input.session_id === paused.id) {
        return {
          session_id: input.session_id,
          max_seq: null,
          events: [],
          messages: [
            {
              id: "m-assistant",
              session_id: paused.id,
              role: "assistant",
              content: "已有助手回答".repeat(40),
              created_at: 2,
              seq: 2,
            },
          ],
          complete: true,
        };
      }
      if (input.session_id === waiting.id) {
        return {
          session_id: input.session_id,
          max_seq: null,
          events: [],
          messages: [
            {
              id: "m-user-long",
              session_id: waiting.id,
              role: "user",
              content: "请审查这段非常长的代码并给出完整结论".repeat(8),
              created_at: 1,
              seq: 1,
            },
          ],
          complete: true,
        };
      }
      return {
        session_id: input.session_id,
        max_seq: null,
        events: [],
        messages: [],
        complete: true,
      };
    });
    const onOpenSession = vi.fn();

    render(
      <BotProcessPanel
        bot={selected}
        bots={[selected, worker]}
        sessions={[
          waiting,
          paused,
          failedSession,
          cancelledSession,
          idleModule,
          runningTool,
          ...children,
        ]}
        store={store}
        ipc={{ messagesPage }}
        onOpenSession={onOpenSession}
      />,
    );

    const cards = screen.getAllByTestId("bot-module-card");
    expect(cards).toHaveLength(6);
    expect(screen.queryAllByTestId("bot-module-step")).toHaveLength(0);
    expect(screen.queryByTestId("bot-module-empty")).toBeNull();
    for (const toggle of screen.getAllByTestId("bot-module-toggle")) {
      fireEvent.click(toggle);
    }
    await waitFor(() => expect(screen.getByText("工具坏了 · 4 ms")).toBeTruthy());
    expect(screen.getByText("E2 · 7 ms")).toBeTruthy();
    expect(screen.getByText("9 ms")).toBeTruthy();
    expect(screen.getByText("执行者 · 子任务失败")).toBeTruthy();
    expect(screen.getByText("外部 Bot · 外部来源")).toBeTruthy();
    expect(screen.getAllByTestId("bot-module-empty").length).toBeGreaterThanOrEqual(1);
    const openButtons = screen.getAllByTestId("bot-step-open");
    fireEvent.click(openButtons[0]!);
    expect(onOpenSession).toHaveBeenCalled();
  });

  it("BotModuleCard 消息加载失败时回退为空步骤并保持运行中进度", async () => {
    const selected = bot("01J00000000000000000000B41", "运行 Bot");
    const running = session(
      "01J00000000000000000000S51",
      selected.id,
      "running",
      "运行中",
      10,
    );
    const messagesPage = vi.fn(async () => {
      throw new Error("network down");
    });
    render(
      <BotProcessPanel
        bot={selected}
        bots={[selected]}
        sessions={[running]}
        store={newStore()}
        ipc={{ messagesPage }}
      />,
    );
    await waitFor(() => expect(messagesPage).toHaveBeenCalled());
    expect(screen.queryByTestId("bot-module-empty")).toBeNull();
    fireEvent.click(screen.getByTestId("bot-module-toggle"));
    expect(screen.getByTestId("bot-module-empty")).toBeTruthy();
    expect(screen.getByTestId("bot-module-progress").getAttribute("data-progress")).toBe("8");
  });
});
