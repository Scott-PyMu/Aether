import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { GrokModelPicker } from "./GrokModelPicker";
import type { SessionIpc } from "./session";

function ipcWith(overrides: Partial<SessionIpc>): SessionIpc {
  return {
    listRuntimes: vi.fn(async () => []),
    listSessions: vi.fn(async () => []),
    searchSessions: vi.fn(async () => ({ items: [], total: 0 })),
    renameSession: vi.fn(),
    deleteSession: vi.fn(),
    createSession: vi.fn(),
    sendMessage: vi.fn(),
    interruptSession: vi.fn(),
    pauseSession: vi.fn(),
    resumeSession: vi.fn(),
    disposeSession: vi.fn(),
    messagesPage: vi.fn(),
    retryRun: vi.fn(),
    setPermissionMode: vi.fn(),
    ...overrides,
  } as unknown as SessionIpc;
}

describe("GrokModelPicker（ADR-046）", () => {
  it("加载模型、Auto 置顶并默认选择 auto", async () => {
    const onChange = vi.fn();
    const fetchRuntimeModels = vi.fn(async () => ({
      models: [
        { id: "auto", display_name: "Auto", default: true },
        { id: "gpt-5", display_name: "GPT-5", default: false },
      ],
      source: "grok models",
      fetched_at: 1,
    }));
    render(
      <GrokModelPicker
        ipc={ipcWith({ fetchRuntimeModels })}
        value=""
        onChange={onChange}
      />,
    );
    await waitFor(() => expect(fetchRuntimeModels).toHaveBeenCalled());
    expect(screen.getByTestId("grok-model-select").textContent).toContain("GPT-5");
    expect(onChange).toHaveBeenCalledWith("auto");
  });

  it("登录按钮调用 loginRuntime 并展示设备码/URL", async () => {
    const loginRuntime = vi.fn(async () => ({
      state: "pending" as const,
      login_url: "https://grok.example/device",
      device_code: "ABCD-1234",
    }));
    const fetchRuntimeModels = vi.fn(async () => {
      throw { code: "runtime_auth_required", message: "未登录" };
    });
    render(
      <GrokModelPicker
        ipc={ipcWith({ fetchRuntimeModels, loginRuntime })}
        value="auto"
        onChange={() => {}}
      />,
    );
    const login = await screen.findByTestId("grok-auth-login");
    fireEvent.click(login);
    await waitFor(() => expect(loginRuntime).toHaveBeenCalledWith({ runtime_id: "grok-build" }));
    expect((await screen.findByTestId("grok-auth-hint")).textContent).toContain(
      "https://grok.example/device",
    );
  });
});
