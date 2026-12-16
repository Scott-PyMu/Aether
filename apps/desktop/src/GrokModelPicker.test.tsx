import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { GrokModelPicker } from "./GrokModelPicker";
import type { SessionIpc } from "./session";

afterEach(cleanup);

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

  it("reuses cached models across remounts and force refreshes on demand", async () => {
    const fetchRuntimeModels = vi.fn(async () => ({
      models: [
        { id: "auto", display_name: "Auto", default: true },
        { id: "grok-4.7", display_name: "Grok 4.7", default: false },
      ],
      source: "acp session/new",
      fetched_at: 1,
    }));
    const ipc = ipcWith({ fetchRuntimeModels });
    const first = render(<GrokModelPicker ipc={ipc} value="" onChange={() => {}} />);
    await waitFor(() => expect(fetchRuntimeModels).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screen.getByTestId("grok-model-select").textContent).toContain("Grok 4.7"),
    );
    first.unmount();
    render(<GrokModelPicker ipc={ipc} value="auto" onChange={() => {}} />);
    await waitFor(() =>
      expect(screen.getByTestId("grok-model-select").textContent).toContain("Grok 4.7"),
    );
    expect(fetchRuntimeModels).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId("grok-models-refresh"));
    await waitFor(() => expect(fetchRuntimeModels).toHaveBeenCalledTimes(2));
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
