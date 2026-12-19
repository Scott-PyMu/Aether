import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { APP_VERSION, PROTOCOL_VERSION } from "@aether/protocol";
import { App } from "./App";

// M2-07：主界面挂载 HealthMonitor（5s 轮询 health）；本文件只验证 M9 主界面骨架，
// 健康查询以永不落定的 Promise 挂起（保持 loading，不触发无响应定时器干扰断言）。
vi.mock("./health", async (importOriginal) => {
  const original = await importOriginal<typeof import("./health")>();
  return {
    ...original,
    fetchHealth: vi.fn().mockReturnValue(new Promise(() => {})),
    requestAppRestart: vi.fn(),
  };
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("App（M9-08 主界面）", () => {
  it("直接渲染主界面（M9 无启动门；S-01/S-01a 不可达）", async () => {
    render(<App />);
    expect(await screen.findByTestId("workbench")).toBeTruthy();
    expect(screen.queryByTestId("startup-gate")).toBeNull();
    expect(screen.queryByTestId("startup-loading")).toBeNull();
    expect(screen.queryByTestId("startup-load-error")).toBeNull();
  });

  it("底部用户菜单保留版本与设置等入口；顶部「更多」入口已移除", async () => {
    render(<App />);
    expect(await screen.findByTestId("app-version")).toBeTruthy();
    expect(screen.getByTestId("app-version").textContent).toBe(
      `版本 ${APP_VERSION}`,
    );
    expect(screen.getByTestId("protocol-version").textContent).toBe(
      `线协议 v${PROTOCOL_VERSION.major}.${PROTOCOL_VERSION.minor}`,
    );
    for (const removed of ["side-more"]) {
      expect(screen.queryByTestId(removed)).toBeNull();
    }
    // 用户菜单仍可打开，设置/备份/诊断/审计/关于入口保留。
    fireEvent.click(screen.getByTestId("user-menu-toggle"));
    expect(screen.getByTestId("user-menu").classList.contains("show")).toBe(true);
    for (const entry of [
      "settings-open",
      "backup-open",
      "diagnostics-open",
      "audit-open",
      "about-open",
    ]) {
      expect(screen.getByTestId(entry)).toBeTruthy();
    }
    for (const anchor of [
      "startup-migrate",
      "startup-exit",
      "startup-reasons",
      "startup-pick",
    ]) {
      expect(screen.queryByTestId(anchor)).toBeNull();
    }
  });

  it("主界面挂载健康监控（HealthMonitor）", async () => {
    render(<App />);
    expect(await screen.findByTestId("workbench")).toBeTruthy();
    expect(screen.queryByTestId("core-not-ready-banner")).toBeNull();
  });

  it("侧栏主导航：Bots 独立入口位于任务列表与工作流之间，扩展入口文案为「扩展」", async () => {
    render(<App />);
    await screen.findByTestId("workbench");
    const nav = screen.getByRole("navigation", { name: "主导航" });
    const tasksEntry = screen.getByTestId("tasks-open");
    const botsEntry = screen.getByTestId("mode-bot");
    const workflowEntry = screen.getByTestId("workflow-open");
    expect(nav.contains(tasksEntry)).toBe(true);
    expect(nav.contains(botsEntry)).toBe(true);
    expect(nav.contains(workflowEntry)).toBe(true);
    expect(botsEntry.textContent).toBe("Bots");
    expect(screen.queryByTestId("mode-agent")).toBeNull();
    expect(
      tasksEntry.compareDocumentPosition(botsEntry) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      botsEntry.compareDocumentPosition(workflowEntry) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(screen.getByTestId("extensions-open").textContent).toBe("扩展");
    expect(screen.queryByTestId("extensions-open")?.closest(".mode-row")).toBeNull();

    // 点击 Bots 直接进入 Bot 视图；再从「发起新对话」回到 Agent 新会话。
    fireEvent.click(botsEntry);
    await waitFor(() => {
      expect(screen.getByTestId("workbench").getAttribute("data-mode")).toBe("bot");
    });
    expect(screen.getByTestId("mode-bot").getAttribute("aria-current")).toBe("page");
    // 左栏保留工作区/会话；各 Bot 状态移到右区独立列，执行过程面板位于其右侧。
    const sidebar = screen.getByTestId("sidebar");
    expect(within(sidebar).getByTestId("workspace-tree")).toBeTruthy();
    expect(within(sidebar).queryByTestId("bot-sidebar")).toBeNull();
    const botColumn = screen.getByTestId("bot-board-column");
    expect(within(botColumn).getByTestId("bot-sidebar")).toBeTruthy();
    expect(within(botColumn).getByTestId("bot-status-count")).toBeTruthy();
    expect(screen.getByTestId("bot-board-layout").contains(botColumn)).toBe(true);
    expect(screen.getByTestId("bot-process-panel")).toBeTruthy();
    const newChatEntry = screen.getByTestId("new-session-open");
    expect(newChatEntry.classList.contains("is-active")).toBe(false);
    fireEvent.click(newChatEntry);
    await waitFor(() => {
      expect(screen.getByTestId("workbench").getAttribute("data-mode")).toBe("agent");
    });
    expect(screen.getByTestId("new-session-open").classList.contains("is-active")).toBe(true);
  });

  it("侧栏任务列表入口切换到看板视图，发起新对话返回工作台", async () => {
    render(<App />);
    const tasksEntry = await screen.findByTestId("tasks-open");
    expect(tasksEntry.textContent).toContain("任务列表");

    fireEvent.click(tasksEntry);
    expect(await screen.findByTestId("task-board")).toBeTruthy();
    expect(screen.getByTestId("workbench").getAttribute("data-view")).toBe("tasks");
    expect(screen.getByTestId("tasks-open").getAttribute("aria-current")).toBe("page");
    expect(screen.queryByTestId("pane-primary")).toBeNull();

    fireEvent.click(screen.getByTestId("new-session-open"));
    await waitFor(() => {
      expect(screen.queryByTestId("task-board")).toBeNull();
    });
    expect(screen.getByTestId("workbench").getAttribute("data-view")).toBe("workbench");
    expect(await screen.findByTestId("pane-primary")).toBeTruthy();
  });
});
