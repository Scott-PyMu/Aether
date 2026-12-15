import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { BotStatusBoard } from "./BotStatusBoard";
import type { BotEntry } from "./bots";
import type { SessionSummary } from "./session";

afterEach(() => cleanup());

function bot(id: string, name: string, overrides: Partial<BotEntry> = {}): BotEntry {
  return {
    id,
    name,
    description: "",
    avatar_ref: null,
    runtime_id: "claude-code",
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
  };
}

describe("BotStatusBoard（T4-2）", () => {
  it("按 Bot 展示工作状态并优先排列忙碌中的 Bot", () => {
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
    const onOpenSession = vi.fn();
    render(
      <BotStatusBoard
        bots={bots}
        sessions={sessions}
        onOpenSession={onOpenSession}
      />,
    );
    const cards = screen.getAllByTestId("bot-status-card");
    expect(cards).toHaveLength(3);
    // waiting_permission 优先于 running，unavailable 最后。
    expect(cards[0]?.getAttribute("data-status")).toBe("waiting_permission");
    expect(cards[1]?.getAttribute("data-status")).toBe("working");
    expect(cards[2]?.getAttribute("data-status")).toBe("unavailable");
    expect(screen.getByTestId("bot-status-missing").textContent).toContain(
      "缺失运行时: codex",
    );

    fireEvent.click(screen.getAllByTestId("bot-status-open-session")[0]!);
    expect(onOpenSession).toHaveBeenCalledWith("01J00000000000000000000S02");
  });

  it("无会话的 Bot 显示空闲与暂无会话", () => {
    render(
      <BotStatusBoard
        bots={[bot("01J00000000000000000000B04", "空闲 Bot")]}
        sessions={[]}
      />,
    );
    const card = screen.getByTestId("bot-status-card");
    expect(card.getAttribute("data-status")).toBe("idle");
    expect(screen.getByText("暂无会话")).toBeTruthy();
    expect(screen.queryByTestId("bot-status-open-session")).toBeNull();
  });

  it("没有 Bot 时展示空态", () => {
    render(<BotStatusBoard bots={[]} sessions={[]} />);
    expect(screen.getByTestId("bot-status-empty")).toBeTruthy();
  });
});
