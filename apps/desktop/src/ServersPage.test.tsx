import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ServersPage } from "./ServersPage";
import { SettingsPage } from "./SettingsPage";
import type { SshServerIpc, SshServerSummary } from "./sshServers";
import type { WorkspaceSummary, WorkspacesIpc } from "./workspace";

const WAIT = { timeout: 5000 };

afterEach(cleanup);

function server(overrides: Partial<SshServerSummary> = {}): SshServerSummary {
  return {
    server_id: "01J0000000000000000000S01",
    name: "prod",
    host: "203.0.113.7",
    port: 22,
    username: "deploy",
    auth_kind: "password",
    host_key_policy: "tofu",
    host_key_fingerprint: "SHA256:abc",
    remote_os: "linux",
    remote_arch: "x86_64",
    runtime_version: null,
    last_status: "reachable",
    last_error: null,
    created_at: 1,
    updated_at: 1,
    ...overrides,
  };
}

function workspace(overrides: Partial<WorkspaceSummary> = {}): WorkspaceSummary {
  return {
    workspace_id: "01J0000000000000000000W01",
    name: "app",
    root_path: "/srv/app",
    memory_files: [],
    transport: "ssh",
    ssh_host: "203.0.113.7",
    ssh_port: 22,
    ssh_username: "deploy",
    remote_os: "linux",
    remote_arch: "x86_64",
    remote_runtime_version: "0.1.1",
    ssh_last_status: "reachable",
    ssh_host_key_fingerprint: "SHA256:abc",
    active_sessions: 0,
    total_sessions: 0,
    created_at: 1,
    updated_at: 1,
    ...overrides,
  };
}

function fakeServersIpc(overrides: Partial<SshServerIpc> = {}): SshServerIpc {
  return {
    list: vi.fn().mockResolvedValue({ servers: [] }),
    save: vi.fn().mockResolvedValue(server()),
    remove: vi.fn().mockResolvedValue({ server_id: server().server_id, deleted: true }),
    addWorkspace: vi.fn().mockResolvedValue(workspace()),
    listDir: vi.fn().mockResolvedValue({
      path: "/home/deploy",
      home: "/home/deploy",
      parent: "/home",
      entries: [],
    }),
    ...overrides,
  };
}

function fakeWorkspacesIpc(overrides: Partial<WorkspacesIpc> = {}): WorkspacesIpc {
  return {
    list: vi.fn().mockResolvedValue({
      workspaces: [],
      unassigned: { name: "default", root_path: "C:\\Local\\Aether", active_sessions: 0, total_sessions: 0 },
    }),
    create: vi.fn(),
    update: vi.fn(),
    remove: vi.fn().mockResolvedValue({
      workspace_id: workspace().workspace_id,
      deleted: true,
      disk_untouched: true,
    }),
    assignSession: vi.fn(),
    sshProbe: vi.fn(),
    pickDirectory: vi.fn().mockResolvedValue(null),
    ...overrides,
  };
}

describe("ServersPage（设置 → 服务器）", () => {
  it("空态下添加服务器：输入地址/用户名/密码并登录保存", async () => {
    const serversIpc = fakeServersIpc({
      list: vi.fn().mockResolvedValue({ servers: [] }),
    });
    const workspacesIpc = fakeWorkspacesIpc();
    render(
      <ServersPage sshServersIpc={serversIpc} workspacesIpc={workspacesIpc} />,
    );
    expect(await screen.findByTestId("servers-empty", {}, WAIT)).toBeTruthy();

    fireEvent.click(screen.getByTestId("servers-add"));
    fireEvent.change(screen.getByTestId("servers-name"), {
      target: { value: "prod" },
    });
    fireEvent.change(screen.getByTestId("servers-host"), {
      target: { value: "203.0.113.7" },
    });
    fireEvent.change(screen.getByTestId("servers-username"), {
      target: { value: "deploy" },
    });
    fireEvent.change(screen.getByTestId("servers-password"), {
      target: { value: "secret" },
    });
    expect(
      (screen.getByTestId("servers-submit") as HTMLButtonElement).disabled,
    ).toBe(false);
    fireEvent.click(screen.getByTestId("servers-submit"));

    await waitFor(() => expect(serversIpc.save).toHaveBeenCalledTimes(1), WAIT);
    expect(serversIpc.save).toHaveBeenCalledWith({
      name: "prod",
      host: "203.0.113.7",
      port: 22,
      username: "deploy",
      auth: { kind: "password", password: "secret" },
      host_key_policy: "tofu",
    });
    const card = await screen.findByTestId("ssh-server-card", {}, WAIT);
    expect(card.getAttribute("data-status")).toBe("reachable");
    expect(screen.getByTestId("servers-endpoint").textContent).toBe(
      "deploy@203.0.113.7",
    );
    expect(screen.getByTestId("servers-notice")).toBeTruthy();
  });

  it("登录失败保留表单并显示 data-code", async () => {
    const serversIpc = fakeServersIpc({
      list: vi.fn().mockResolvedValue({ servers: [] }),
      save: vi.fn().mockRejectedValue({
        code: "workspace_ssh_auth_failed",
        message: "bad auth",
      }),
    });
    render(
      <ServersPage
        sshServersIpc={serversIpc}
        workspacesIpc={fakeWorkspacesIpc()}
      />,
    );
    await screen.findByTestId("servers-empty", {}, WAIT);
    fireEvent.click(screen.getByTestId("servers-add"));
    fireEvent.change(screen.getByTestId("servers-host"), {
      target: { value: "203.0.113.7" },
    });
    fireEvent.change(screen.getByTestId("servers-username"), {
      target: { value: "deploy" },
    });
    fireEvent.change(screen.getByTestId("servers-password"), {
      target: { value: "wrong" },
    });
    fireEvent.click(screen.getByTestId("servers-submit"));
    const error = await screen.findByTestId("servers-form-error", {}, WAIT);
    expect(error.getAttribute("data-code")).toBe("workspace_ssh_auth_failed");
    expect(screen.getByTestId("servers-form")).toBeTruthy();
  });

  it("添加工作路径时自动列出服务器文件夹并选择目录", async () => {
    const target = server();
    const created = workspace({
      workspace_id: "01J0000000000000000000W02",
      name: "api",
      root_path: "/home/deploy/api",
    });
    const listDir = vi
      .fn()
      .mockResolvedValueOnce({
        path: "/home/deploy",
        home: "/home/deploy",
        parent: "/home",
        entries: [{ name: "api", path: "/home/deploy/api", is_dir: true }],
      })
      .mockResolvedValueOnce({
        path: "/home/deploy/api",
        home: "/home/deploy",
        parent: "/home/deploy",
        entries: [],
      });
    const serversIpc = fakeServersIpc({
      list: vi.fn().mockResolvedValue({ servers: [target] }),
      addWorkspace: vi.fn().mockResolvedValue(created),
      listDir,
    });
    render(
      <ServersPage sshServersIpc={serversIpc} workspacesIpc={fakeWorkspacesIpc()} />,
    );
    await screen.findByTestId("ssh-server-card", {}, WAIT);
    expect(screen.getByTestId("servers-workspace-empty")).toBeTruthy();

    fireEvent.click(screen.getByTestId("server-add-workspace"));
    await waitFor(
      () => expect(listDir).toHaveBeenCalledWith({ server_id: target.server_id }),
      WAIT,
    );
    const entry = await screen.findByTestId("servers-path-entry", {}, WAIT);
    expect(entry.getAttribute("data-path")).toBe("/home/deploy/api");

    fireEvent.click(entry);
    expect(entry.getAttribute("data-selected")).toBe("true");
    expect(
      (screen.getByTestId("servers-path-root") as HTMLInputElement).value,
    ).toBe("/home/deploy/api");
    expect(listDir).toHaveBeenCalledTimes(1);
    expect(
      screen.getByTestId("servers-path-current").querySelector("code")?.textContent,
    ).toBe("/home/deploy");

    fireEvent.doubleClick(entry);
    await waitFor(
      () =>
        expect(listDir).toHaveBeenLastCalledWith({
          server_id: target.server_id,
          path: "/home/deploy/api",
        }),
      WAIT,
    );
    await waitFor(
      () =>
        expect(
          screen.getByTestId("servers-path-current").querySelector("code")?.textContent,
        ).toBe("/home/deploy/api"),
      WAIT,
    );
    expect(await screen.findByTestId("servers-path-empty", {}, WAIT)).toBeTruthy();

    fireEvent.click(screen.getByTestId("servers-path-submit"));
    await waitFor(() => expect(serversIpc.addWorkspace).toHaveBeenCalledTimes(1), WAIT);
    expect(serversIpc.addWorkspace).toHaveBeenCalledWith({
      server_id: target.server_id,
      name: "api",
      root_path: "/home/deploy/api",
    });
    const item = await screen.findByTestId("server-workspace-item", {}, WAIT);
    expect(item.textContent).toContain("api");
    expect(item.textContent).toContain("/home/deploy/api");
  });

  it("单击文件夹选中工作区路径但不进入下一级", async () => {
    const target = server();
    const created = workspace({
      workspace_id: "01J0000000000000000000W03",
      name: "app",
      root_path: "/home/deploy/app",
    });
    const listDir = vi.fn().mockResolvedValue({
      path: "/home/deploy",
      home: "/home/deploy",
      parent: "/home",
      entries: [{ name: "app", path: "/home/deploy/app", is_dir: true }],
    });
    const serversIpc = fakeServersIpc({
      list: vi.fn().mockResolvedValue({ servers: [target] }),
      addWorkspace: vi.fn().mockResolvedValue(created),
      listDir,
    });
    render(
      <ServersPage sshServersIpc={serversIpc} workspacesIpc={fakeWorkspacesIpc()} />,
    );
    await screen.findByTestId("ssh-server-card", {}, WAIT);
    fireEvent.click(screen.getByTestId("server-add-workspace"));
    const entry = await screen.findByTestId("servers-path-entry", {}, WAIT);
    fireEvent.click(entry);

    expect(entry.getAttribute("data-selected")).toBe("true");
    expect(
      (screen.getByTestId("servers-path-root") as HTMLInputElement).value,
    ).toBe("/home/deploy/app");
    expect(
      screen.getByTestId("servers-path-current").querySelector("code")?.textContent,
    ).toBe("/home/deploy");
    expect(listDir).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId("servers-path-submit"));
    await waitFor(() => expect(serversIpc.addWorkspace).toHaveBeenCalledTimes(1), WAIT);
    expect(serversIpc.addWorkspace).toHaveBeenCalledWith({
      server_id: target.server_id,
      name: "app",
      root_path: "/home/deploy/app",
    });
  });

  it("目录浏览支持上一级、主目录、刷新与失败重试", async () => {
    const target = server();
    const listDir = vi
      .fn()
      .mockRejectedValueOnce({ code: "internal", message: "list failed" })
      .mockResolvedValueOnce({
        path: "/home/deploy",
        home: "/home/deploy",
        parent: "/home",
        entries: [{ name: "app", path: "/home/deploy/app", is_dir: true }],
      })
      .mockResolvedValueOnce({
        path: "/home",
        home: "/home/deploy",
        parent: "/",
        entries: [{ name: "deploy", path: "/home/deploy", is_dir: true }],
      })
      .mockResolvedValueOnce({
        path: "/home/deploy",
        home: "/home/deploy",
        parent: "/home",
        entries: [],
      })
      .mockResolvedValueOnce({
        path: "/home/deploy",
        home: "/home/deploy",
        parent: "/home",
        entries: [],
      });
    const serversIpc = fakeServersIpc({
      list: vi.fn().mockResolvedValue({ servers: [target] }),
      listDir,
    });
    render(
      <ServersPage sshServersIpc={serversIpc} workspacesIpc={fakeWorkspacesIpc()} />,
    );
    await screen.findByTestId("ssh-server-card", {}, WAIT);
    fireEvent.click(screen.getByTestId("server-add-workspace"));
    const error = await screen.findByTestId("servers-path-list-error", {}, WAIT);
    expect(error.getAttribute("data-code")).toBe("internal");
    expect(error.textContent).toContain("list failed");

    fireEvent.click(screen.getByTestId("servers-path-retry"));
    await screen.findByTestId("servers-path-entry", {}, WAIT);
    expect(
      (screen.getByTestId("servers-path-root") as HTMLInputElement).value,
    ).toBe("/home/deploy");

    fireEvent.click(screen.getByTestId("servers-path-up"));
    await waitFor(
      () =>
        expect(
          (screen.getByTestId("servers-path-root") as HTMLInputElement).value,
        ).toBe("/home"),
      WAIT,
    );
    expect(listDir).toHaveBeenLastCalledWith({
      server_id: target.server_id,
      path: "/home",
    });

    fireEvent.click(screen.getByTestId("servers-path-home"));
    await waitFor(
      () =>
        expect(
          (screen.getByTestId("servers-path-root") as HTMLInputElement).value,
        ).toBe("/home/deploy"),
      WAIT,
    );
    expect(listDir).toHaveBeenLastCalledWith({
      server_id: target.server_id,
      path: "/home/deploy",
    });

    fireEvent.click(screen.getByTestId("servers-path-refresh"));
    await waitFor(() => expect(listDir).toHaveBeenCalledTimes(5), WAIT);
    expect(listDir).toHaveBeenLastCalledWith({
      server_id: target.server_id,
      path: "/home/deploy",
    });
  });
  it("有关联工作区时禁用删除服务器；移除工作区失败显示错误", async () => {
    const target = server();
    const linked = workspace();
    const serversIpc = fakeServersIpc({
      list: vi.fn().mockResolvedValue({ servers: [target] }),
    });
    const remove = vi.fn().mockRejectedValue({
      code: "workspace_in_use",
      message: "workspace in use",
    });
    const workspacesIpc = fakeWorkspacesIpc({
      list: vi.fn().mockResolvedValue({
        workspaces: [linked],
        unassigned: { name: "default", root_path: "C:\\Local\\Aether", active_sessions: 0, total_sessions: 0 },
      }),
      remove,
    });
    render(
      <ServersPage sshServersIpc={serversIpc} workspacesIpc={workspacesIpc} />,
    );
    await screen.findByTestId("server-workspace-item", {}, WAIT);
    expect(
      (screen.getByTestId("server-delete") as HTMLButtonElement).disabled,
    ).toBe(true);

    fireEvent.click(screen.getByTestId("server-workspace-remove"));
    fireEvent.click(screen.getByTestId("server-workspace-remove-confirm"));
    await waitFor(() => expect(remove).toHaveBeenCalledWith(linked.workspace_id), WAIT);
    const error = await screen.findByTestId("servers-workspace-error", {}, WAIT);
    expect(error.getAttribute("data-code")).toBe("workspace_in_use");
  });

  it("设置页新增服务器页签并可进入", async () => {
    const serversIpc = fakeServersIpc();
    const workspacesIpc = fakeWorkspacesIpc();
    render(
      <SettingsPage
        onBack={() => {}}
        sshServersIpc={serversIpc}
        workspacesIpc={workspacesIpc}
      />,
    );
    fireEvent.click(screen.getByTestId("settings-tab-servers"));
    expect(await screen.findByTestId("servers-page", {}, WAIT)).toBeTruthy();
    expect(serversIpc.list).toHaveBeenCalled();
  });
});
