import { describe, expect, it, vi } from "vitest";

const { client } = vi.hoisted(() => ({
  client: {
    runtimesList: vi.fn(),
    sessionList: vi.fn(),
    sessionSearch: vi.fn(),
    sessionRename: vi.fn(),
    sessionDelete: vi.fn(),
    sessionCreate: vi.fn(),
    sessionSend: vi.fn(),
    sessionInterrupt: vi.fn(),
    sessionPause: vi.fn(),
    sessionResume: vi.fn(),
    sessionDispose: vi.fn(),
    messagesPage: vi.fn(),
    runRetry: vi.fn(),
    sessionPermissionModeSet: vi.fn(),
  },
}));

vi.mock("@aether/protocol", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@aether/protocol")>();
  return { ...actual, client };
});

import {
  asPermissionMode,
  normalizePermissionMode,
  PERMISSION_MODE_DEFAULT,
  sessionIpc,
  supportsPauseResume,
  supportsThinkingDepth,
  type RuntimeInfo,
} from "./session";

function runtime(capabilities: string[]): RuntimeInfo {
  return {
    id: "mock",
    name: "Mock",
    kind: "official",
    version: "1",
    protocol: "1.0",
    capabilities,
    enabled: true,
    status: "ready",
  };
}

describe("session helpers", () => {
  it("权限模式取值/归一", () => {
    expect(asPermissionMode("read_only")).toBe("read_only");
    expect(asPermissionMode("workspace_write")).toBe("workspace_write");
    expect(asPermissionMode("danger_full_access")).toBe("danger_full_access");
    expect(asPermissionMode("other")).toBeNull();
    expect(asPermissionMode(null)).toBeNull();
    expect(normalizePermissionMode("danger_full_access")).toBe("danger_full_access");
    expect(normalizePermissionMode("other")).toBe(PERMISSION_MODE_DEFAULT);
    expect(normalizePermissionMode(undefined)).toBe(PERMISSION_MODE_DEFAULT);
  });

  it("运行时能力判定", () => {
    expect(supportsThinkingDepth(runtime(["thinking_depth"]))).toBe(true);
    expect(supportsThinkingDepth(runtime([]))).toBe(false);
    expect(supportsThinkingDepth(null)).toBe(false);
    expect(supportsPauseResume(runtime(["pause_resume"]))).toBe(true);
    expect(supportsPauseResume(runtime([]))).toBe(false);
    expect(supportsPauseResume(undefined)).toBe(false);
  });

  it("生产 IPC 映射", async () => {
    const id = "01J00000000000000000000S1";
    client.runtimesList.mockResolvedValueOnce([]);
    await expect(sessionIpc.listRuntimes()).resolves.toEqual([]);
    client.runtimesList.mockResolvedValueOnce([]);
    await expect(sessionIpc.listRuntimes(id)).resolves.toEqual([]);
    expect(client.runtimesList).toHaveBeenLastCalledWith({ workspace_id: id });
    client.sessionList.mockResolvedValueOnce([]);
    await expect(sessionIpc.listSessions()).resolves.toEqual([]);
    expect(client.sessionList).toHaveBeenCalledWith({});
    client.sessionSearch.mockResolvedValueOnce([]);
    await expect(sessionIpc.searchSessions({ query: "x" })).resolves.toEqual([]);
    client.sessionRename.mockResolvedValueOnce({});
    await sessionIpc.renameSession(id, "t");
    expect(client.sessionRename).toHaveBeenCalledWith({ session_id: id, title: "t" });
    client.sessionDelete.mockResolvedValueOnce({});
    await sessionIpc.deleteSession(id);
    expect(client.sessionDelete).toHaveBeenCalledWith({ session_id: id });
    client.sessionCreate.mockResolvedValueOnce({ id });
    await sessionIpc.createSession({ title: "t" });
    expect(client.sessionCreate).toHaveBeenCalledWith({ title: "t" });
    client.sessionSend.mockResolvedValueOnce({ run_id: "r" });
    await sessionIpc.sendMessage({ session_id: id, text: "x", client_msg_id: "c" });
    expect(client.sessionSend).toHaveBeenCalledWith({
      session_id: id,
      text: "x",
      client_msg_id: "c",
    });
    client.sessionInterrupt.mockResolvedValueOnce({});
    await sessionIpc.interruptSession(id);
    expect(client.sessionInterrupt).toHaveBeenCalledWith({ session_id: id });
    client.sessionPause.mockResolvedValueOnce({});
    await sessionIpc.pauseSession(id);
    expect(client.sessionPause).toHaveBeenCalledWith({ session_id: id });
    client.sessionResume.mockResolvedValueOnce({});
    await sessionIpc.resumeSession(id);
    expect(client.sessionResume).toHaveBeenCalledWith({ session_id: id });
    client.sessionDispose.mockResolvedValueOnce({});
    await sessionIpc.disposeSession(id);
    expect(client.sessionDispose).toHaveBeenCalledWith({ session_id: id });
    client.messagesPage.mockResolvedValueOnce({});
    await sessionIpc.messagesPage({ session_id: id });
    expect(client.messagesPage).toHaveBeenCalledWith({ session_id: id });
    client.runRetry.mockResolvedValueOnce({});
    await sessionIpc.retryRun("r");
    expect(client.runRetry).toHaveBeenCalledWith({ run_id: "r" });
    client.sessionPermissionModeSet.mockResolvedValueOnce({});
    await sessionIpc.setPermissionMode(id, "read_only");
    expect(client.sessionPermissionModeSet).toHaveBeenCalledWith({
      session_id: id,
      permission_mode: "read_only",
    });
  });
});
