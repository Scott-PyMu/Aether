import { describe, expect, it, vi } from "vitest";

const { client } = vi.hoisted(() => ({
  client: {
    startupPickTarget: vi.fn(),
    workspaceSet: vi.fn(),
    workspacesList: vi.fn(),
    workspaceCreate: vi.fn(),
    workspaceUpdate: vi.fn(),
    workspaceDelete: vi.fn(),
    sessionWorkspaceAssign: vi.fn(),
    workspaceSshProbe: vi.fn(),
  },
}));

vi.mock("@aether/protocol", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@aether/protocol")>();
  return { ...actual, client };
});

import { workspaceErrorOf, workspaceIpc, workspacesIpc } from "./workspace";

describe("workspace helpers", () => {
  it("workspaceErrorOf 归一 typed/legacy/非结构化错误", () => {
    expect(
      workspaceErrorOf({ aether_code: "invalid_value", message: "bad", field: "root" }),
    ).toEqual({ code: "invalid_value", message: "bad", field: "root" });
    expect(workspaceErrorOf({ code: "workspace_in_use", message: "used" })).toEqual({
      code: "workspace_in_use",
      message: "used",
      field: undefined,
    });
    expect(workspaceErrorOf({ code: "workspace_missing" })).toEqual({
      code: "workspace_missing",
      message: "workspace_missing",
      field: undefined,
    });
    expect(workspaceErrorOf("boom")).toEqual({ code: "internal", message: "boom" });
    expect(workspaceErrorOf(null).code).toBe("internal");
  });

  it("设置页 IPC 映射", async () => {
    client.startupPickTarget.mockResolvedValueOnce({ target_dir: "C:\\ws" });
    await expect(workspaceIpc.pickDirectory()).resolves.toBe("C:\\ws");
    client.startupPickTarget.mockResolvedValueOnce({ target_dir: null });
    await expect(workspaceIpc.pickDirectory()).resolves.toBeNull();

    client.workspaceSet.mockResolvedValueOnce({ workspace_id: "w1" });
    await expect(workspaceIpc.set("C:\\ws")).resolves.toEqual({ workspace_id: "w1" });
    expect(client.workspaceSet).toHaveBeenCalledWith({ root_path: "C:\\ws" });
  });

  it("工作区管理 IPC 映射", async () => {
    client.workspacesList.mockResolvedValueOnce({ workspaces: [], unassigned: {} });
    await expect(workspacesIpc.list()).resolves.toEqual({ workspaces: [], unassigned: {} });

    client.workspaceCreate.mockResolvedValueOnce({ workspace_id: "w2" });
    await expect(workspacesIpc.create({ name: "n", root_path: "C:\\ws" })).resolves.toEqual({
      workspace_id: "w2",
    });
    expect(client.workspaceCreate).toHaveBeenCalledWith({ name: "n", root_path: "C:\\ws" });

    client.workspaceUpdate.mockResolvedValueOnce({ workspace_id: "w2" });
    await expect(workspacesIpc.update("w2", "new")).resolves.toEqual({ workspace_id: "w2" });
    expect(client.workspaceUpdate).toHaveBeenCalledWith({ workspace_id: "w2", name: "new" });

    client.workspaceDelete.mockResolvedValueOnce({ workspace_id: "w2", deleted: true });
    await expect(workspacesIpc.remove("w2")).resolves.toEqual({
      workspace_id: "w2",
      deleted: true,
    });
    expect(client.workspaceDelete).toHaveBeenCalledWith({ workspace_id: "w2" });

    client.sessionWorkspaceAssign.mockResolvedValueOnce({ changed: true });
    await expect(workspacesIpc.assignSession("s1", "w2")).resolves.toEqual({ changed: true });
    expect(client.sessionWorkspaceAssign).toHaveBeenCalledWith({
      session_id: "s1",
      workspace_id: "w2",
    });

    client.startupPickTarget.mockResolvedValueOnce({ target_dir: "D:\\ws" });
    await expect(workspacesIpc.pickDirectory()).resolves.toBe("D:\\ws");
  });

  it("SSH probe 映射（ADR-045）", async () => {
    const input = {
      root_path: "/srv/app",
      ssh: {
        host: "example.com",
        username: "deploy",
        auth: { kind: "agent" as const },
        host_key_policy: "tofu" as const,
      },
    };
    const result = {
      os: "linux",
      arch: "x86_64",
      supported: true,
      root_exists: true,
      runtime_path: "/home/deploy/aether-adapter-host",
      runtime_version: "1.0.0",
      host_key_fingerprint: "SHA256:abc",
      newly_trusted: true,
      credential_ref: null,
    };
    client.workspaceSshProbe.mockResolvedValueOnce(result);
    await expect(workspacesIpc.sshProbe!(input)).resolves.toEqual(result);
    expect(client.workspaceSshProbe).toHaveBeenCalledWith(input);
  });
});
