/**
 * M12-05 / ADR-043 v0.2：思考折叠、工具输出状态、25min/30min 文案与 answer complete。
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { ReasoningBlock } from "./ReasoningBlock";
import { ToolCallCard } from "./ToolCallCard";
import { TopBar } from "./TopBar";
import type { SessionSummary } from "./session";

afterEach(cleanup);

const session: SessionSummary = {
  id: "01J8ZQ5R0N7W9Y8X6V4T2S0K1A",
  runtime_id: "mock",
  workspace_id: null,
  title: "M12",
  status: "running",
  model: null,
  thinking_depth: 2,
  created_at: 1,
  updated_at: 1,
};

function renderTopBar(overrides: {
  idleState?: "none" | "warn" | "timeout";
  idleStateCode?: string;
  answerComplete?: boolean;
  runStatusText?: string;
}) {
  render(
    <TopBar
      session={session}
      runId="01J8ZQ5R0N7W9Y8X6V4T2S0K1R"
      runStatusText={overrides.runStatusText ?? "run running"}
      idleState={overrides.idleState ?? "none"}
      idleStateCode={overrides.idleStateCode}
      answerComplete={overrides.answerComplete ?? false}
      interruptible
      onInterrupt={() => {}}
      lastAck={null}
      runtimes={[]}
      pendingCount={0}
    />,
  );
  return screen.getByTestId("run-status");
}

describe("M12-05 UI/UX v0.22", () => {
  it("思考块默认折叠；omitted 无展开", () => {
    const { rerender } = render(
      <ReasoningBlock
        reasoning={{ text: "raw thought", fidelity: "raw", streaming: false }}
      />,
    );
    const block = screen.getByText("思考").closest(".message-reasoning") as HTMLElement;
    expect(block.getAttribute("data-reasoning-state")).toBe("collapsed");
    expect(block.getAttribute("data-reasoning-fidelity")).toBe("raw");
    expect(screen.queryByText("raw thought")).toBeNull();
    fireEvent.click(screen.getByText("思考"));
    expect(screen.getByText("raw thought")).toBeTruthy();

    rerender(
      <ReasoningBlock
        reasoning={{ text: "", fidelity: "omitted", streaming: false }}
      />,
    );
    const unavailable = screen.getByText("思考不可用（运行时未提供文本）");
    expect(unavailable.closest(".message-reasoning")?.getAttribute("data-reasoning-state")).toBe(
      "unavailable",
    );
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("工具输出：live/preview/artifact（无 2h 警告）", () => {
    render(
      <ToolCallCard
        tool={{
          id: "t-1",
          name: "shell",
          status: "running",
          startedAt: Date.now() - 2_000,
          outputState: "streaming",
          outputPreview: "tail",
        }}
      />,
    );
    const card = screen.getByTestId("tool-call");
    expect(card.getAttribute("data-output-state")).toBe("streaming");
    expect(screen.queryByText(/2h|2 小时/)).toBeNull();
    fireEvent.click(screen.getByText("shell"));
    expect(screen.getByText("tail")).toBeTruthy();
  });

  it("工具输出：artifact 可用与不可用状态", () => {
    render(
      <ToolCallCard
        tool={{
          id: "t-1",
          name: "shell",
          status: "completed",
          outputState: "available",
          outputRef: "artifact:01J000000000000000000000A1",
          outputPreview: "tail",
          outputBytes: 4,
        }}
      />,
    );
    const completed = screen.getByTestId("tool-call");
    expect(completed.getAttribute("data-output-ref")).toBe(
      "artifact:01J000000000000000000000A1",
    );
    expect(completed.getAttribute("data-output-bytes")).toBe("4");
    fireEvent.click(screen.getByText("shell"));
    expect(screen.getByText("查看完整输出")).toBeTruthy();
    cleanup();

    render(
      <ToolCallCard
        tool={{
          id: "t-1",
          name: "shell",
          status: "completed",
          outputState: "unavailable",
          outputBytes: 4,
        }}
      />,
    );
    fireEvent.click(screen.getByText("shell"));
    expect(
      screen.getByText("输出不可用（未随导出/备份恢复或已滚动覆盖）"),
    ).toBeTruthy();
    cleanup();

    // 恢复/导出后：事件仍有 output_ref，但 artifacts 集合缺失 → 不可用。
    render(
      <ToolCallCard
        artifactIds={new Set()}
        tool={{
          id: "t-1",
          name: "shell",
          status: "completed",
          outputState: "available",
          outputRef: "artifact:01J000000000000000000000A1",
          outputPreview: "tail",
          outputBytes: 4,
        }}
      />,
    );
    const restored = screen.getByTestId("tool-call");
    expect(restored.getAttribute("data-output-state")).toBe("unavailable");
  });

  it("状态条：25min 提示 / run_no_progress / answer complete", () => {
    const warn = renderTopBar({
      idleState: "warn",
      runStatusText: "已 25 分钟无输出；30 分钟将停止运行。",
    });
    expect(warn.getAttribute("data-idle-state")).toBe("warn");
    expect(warn.textContent).toContain("25 分钟");
    cleanup();

    const timeout = renderTopBar({
      idleState: "timeout",
      idleStateCode: "run_no_progress",
      runStatusText: "无输出且没有工具在运行超过 30 分钟，运行已停止；可重试。",
    });
    expect(timeout.getAttribute("data-code")).toBe("run_no_progress");
    expect(timeout.textContent).toContain("30 分钟");
    cleanup();

    const done = renderTopBar({
      answerComplete: true,
      runStatusText: "已回答完成，正在收尾；请稍候。",
    });
    expect(done.getAttribute("data-answer-complete")).toBe("true");
  });

  it("agent 工具自超时不伪装 Aether 无进展超时", () => {
    render(
      <ToolCallCard
        tool={{
          id: "t-1",
          name: "shell",
          status: "failed",
          errorCode: "timeout",
          errorMessage: "runtime tool timeout",
          outputState: "unavailable",
        }}
      />,
    );
    fireEvent.click(screen.getByText("shell"));
    expect(screen.queryByTestId("run-status")).toBeNull();
    expect(screen.getByText("runtime tool timeout")).toBeTruthy();
  });
});
