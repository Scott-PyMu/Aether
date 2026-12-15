/**
 * M7-08 前端集成测试：左栏工作区树（ADR-026 §2.1；UI-UX §7.3 锚点
 * `workspace-tree` / `workspace-item` / `workspace-create`）。
 *
 * 覆盖：
 * - 树渲染：工作区分组 + 计数（在途/总数）+ 折叠 + 未分配合成组「默认（数据目录）」；
 * - `workspace_create` 入口（名称 + 目录选择器/手输 → 创建 → 刷新）；
 * - 改名 / 删除二次确认 / `workspace_in_use` 结构化错误；
 * - 会话改派（`session_workspace_assign`）+ 常驻提示「权限基准不变，如需变更请新建会话」；
 * - 入口去重：树内不提供第二个全局绑定入口（无「设为默认」）。
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { t as translate } from "./i18n";
import type { SessionSummary } from "./session";
import type { WorkspaceSummary, WorkspacesIpc, WorkspacesListResult } from "./workspace";
import {
  UNASSIGNED_WORKSPACE_KEY,
  WORKSPACE_BASELINE_NOTICE,
  WorkspaceTree,
} from "./WorkspaceTree";

afterEach(cleanup);

const WAIT = { timeout: 5000 };

/** 数组下标取值（`noUncheckedIndexedAccess` 下收敛为确定元素）。 */
function at<T>(items: T[], index: number): T {
  const item = items[index];
  if (item === undefined) {
    throw new Error(`缺少第 ${index} 项（实际 ${items.length} 项）`);
  }
  return item;
}

function session(
  id: string,
  workspaceId: string | null,
  title = id,
  extra: Partial<SessionSummary> = {},
): SessionSummary {
  return {
    id,
    runtime_id: "mock",
    workspace_id: workspaceId,
    title,
    status: "idle",
    created_at: 1,
    updated_at: 1,
    ...extra,
  };
}

function listFixture(overrides: Partial<WorkspacesListResult> = {}): WorkspacesListResult {
  return {
    workspaces: [
      {
        workspace_id: "01J0000000000000000000W01",
        name: "工作区 A",
        root_path: "C:\\ws\\a",
        memory_files: [],
        active_sessions: 1,
        total_sessions: 2,
        created_at: 1,
        updated_at: 2,
      },
      {
        workspace_id: "01J0000000000000000000W02",
        name: "工作区 B",
        root_path: "C:\\ws\\b",
        memory_files: [],
        active_sessions: 0,
        total_sessions: 0,
        created_at: 1,
        updated_at: 1,
      },
    ],
    unassigned: {
      name: "默认（数据目录）",
      root_path: "C:\\Local\\Aether",
      active_sessions: 0,
      total_sessions: 1,
    },
    ...overrides,
  };
}

function fakeIpc(overrides: Partial<WorkspacesIpc> = {}): WorkspacesIpc {
  return {
    list: vi.fn().mockResolvedValue(listFixture()),
    create: vi.fn().mockResolvedValue({
      workspace_id: "01J0000000000000000000W03",
      name: "新工作区",
      root_path: "C:\\ws\\c",
      memory_files: [],
      active_sessions: 0,
      total_sessions: 0,
      created_at: 1,
      updated_at: 1,
    }),
    update: vi.fn().mockResolvedValue({
      workspace_id: "01J0000000000000000000W01",
      name: "改名后",
      root_path: "C:\\ws\\a",
      memory_files: [],
      active_sessions: 1,
      total_sessions: 2,
      created_at: 1,
      updated_at: 3,
    }),
    remove: vi.fn().mockResolvedValue({
      workspace_id: "01J0000000000000000000W02",
      deleted: true,
      disk_untouched: true,
    }),
    assignSession: vi.fn().mockResolvedValue({
      session_id: "01J00000000000000000000S1",
      workspace_id: "01J0000000000000000000W02",
      previous_workspace_id: "01J0000000000000000000W01",
      changed: true,
      baseline_unchanged: true,
      baseline_root: "C:\\ws\\a",
      memory_injection_switched: true,
      notice: translate(WORKSPACE_BASELINE_NOTICE),
    }),
    pickDirectory: vi.fn().mockResolvedValue("C:\\ws\\c"),
    sshProbe: vi.fn().mockResolvedValue({
      os: "linux",
      arch: "x86_64",
      supported: true,
      root_exists: true,
      runtime_path: "/home/deploy/.aether/ssh-runtime/0.1.1/aether-adapter-host",
      runtime_version: "0.1.1",
      host_key_fingerprint: "SHA256:abc",
      newly_trusted: true,
      credential_ref: null,
    }),
    ...overrides,
  };
}

function renderTree(
  ipc: WorkspacesIpc,
  options: {
    sessions?: SessionSummary[];
    activeSessionId?: string | null;
    onAssigned?: () => void | Promise<void>;
    onOpenSession?: (id: string) => void;
    onRenameSession?: (id: string, title: string) => void | Promise<void>;
    onDeleteSession?: (id: string) => void | Promise<void>;
    onArchiveSession?: (id: string) => void | Promise<void>;
    onUnarchiveSession?: (id: string) => void | Promise<void>;
    onCreateSession?: (workspaceId: string) => void | Promise<void>;
    onWorkspaceCreated?: (workspace: WorkspaceSummary) => void | Promise<void>;
    archivedSessionIds?: ReadonlySet<string>;
  } = {},
) {
  return render(
    <WorkspaceTree
      ipc={ipc}
      sessions={
        options.sessions ?? [
          session("01J00000000000000000000S1", "01J0000000000000000000W01", "会话 A1"),
          session("01J00000000000000000000S2", "01J0000000000000000000W01", "会话 A2"),
          session("01J00000000000000000000S3", null, "会话 D1"),
        ]
      }
      activeSessionId={
        options.activeSessionId === undefined ? "01J00000000000000000000S1" : options.activeSessionId
      }
      onAssigned={options.onAssigned}
      onOpenSession={options.onOpenSession}
      onRenameSession={options.onRenameSession}
      onDeleteSession={options.onDeleteSession}
      onArchiveSession={options.onArchiveSession}
      onUnarchiveSession={options.onUnarchiveSession}
      onCreateSession={options.onCreateSession}
      onWorkspaceCreated={options.onWorkspaceCreated}
      archivedSessionIds={options.archivedSessionIds}
    />,
  );
}

describe("WorkspaceTree（M7-08）", () => {
  it("渲染工作区节点/计数 + 未分配合成组，且不提供第二个全局绑定入口", async () => {
    const ipc = fakeIpc();
    renderTree(ipc);

    const items = await screen.findAllByTestId("workspace-item", {}, WAIT);
    expect(items.map((item) => item.getAttribute("data-workspace-id"))).toEqual([
      "01J0000000000000000000W01",
      "01J0000000000000000000W02",
      UNASSIGNED_WORKSPACE_KEY,
    ]);
    const itemA = at(items, 0);
    expect(within(itemA).getByTestId("workspace-item-count").getAttribute("data-active")).toBe(
      "1",
    );
    expect(within(itemA).getByTestId("workspace-item-count").getAttribute("data-total")).toBe(
      "2",
    );
    expect(within(itemA).getByTestId("workspace-item-count").textContent).toBe("1/2");
    // 合成组名称与计数（不建 workspaces 行）；合成组无管理动作。
    const defaultGroup = at(items, 2);
    expect(defaultGroup.textContent).toContain("默认（数据目录）");
    expect(within(defaultGroup).queryByTestId("workspace-rename")).toBeNull();
    expect(within(defaultGroup).queryByTestId("workspace-delete")).toBeNull();
    // 常驻提示 + 无全局绑定入口（「设为默认」/「绑定工作区」）。
    expect(screen.getByTestId("workspace-assign-notice").textContent).toBe(
      translate(WORKSPACE_BASELINE_NOTICE),
    );
    expect(screen.queryByText(/设为默认/)).toBeNull();
    expect(screen.queryByText(/绑定工作区/)).toBeNull();
  });

  it("展开/折叠工作区节点；点击会话叶子打开", async () => {
    const open = vi.fn();
    const ipc = fakeIpc();
    renderTree(ipc, { onOpenSession: open });
    expect(await screen.findByText("会话 A1", {}, WAIT)).toBeTruthy();
    fireEvent.click(screen.getByText("会话 A1"));
    expect(open).toHaveBeenCalledWith("01J00000000000000000000S1");

    const itemA = at(await screen.findAllByTestId("workspace-item", {}, WAIT), 0);
    const toggle = within(itemA).getByTestId("workspace-item-toggle");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("会话 A1")).toBeNull();
    fireEvent.click(toggle);
    expect(await screen.findByText("会话 A1", {}, WAIT)).toBeTruthy();
  });

  it("创建工作区：目录选择器回填 + 提交调用 workspace_create 并刷新", async () => {
    const ipc = fakeIpc();
    renderTree(ipc);
    await screen.findAllByTestId("workspace-item", {}, WAIT);

    fireEvent.click(screen.getByTestId("workspace-create"));
    const form = await screen.findByTestId("workspace-create-form", {}, WAIT);
    const name = screen.getByTestId("workspace-name-input") as HTMLInputElement;
    fireEvent.change(name, { target: { value: "  新工作区  " } });
    fireEvent.click(within(form).getByTestId("workspace-root-pick"));
    await waitFor(() => {
      expect((screen.getByTestId("workspace-root-input") as HTMLInputElement).value).toBe(
        "C:\\ws\\c",
      );
    }, WAIT);
    expect(ipc.pickDirectory).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId("workspace-create-submit"));
    await waitFor(() => {
      expect(ipc.create).toHaveBeenCalledWith({ name: "新工作区", root_path: "C:\\ws\\c" });
    }, WAIT);
    await waitFor(() => {
      expect(screen.queryByTestId("workspace-create-form")).toBeNull();
    }, WAIT);
    expect(ipc.list).toHaveBeenCalledTimes(2);
  });

  it("创建工作区：空名称禁用提交、取消关闭表单", async () => {
    renderTree(fakeIpc());
    await screen.findAllByTestId("workspace-item", {}, WAIT);
    fireEvent.click(screen.getByTestId("workspace-create"));
    fireEvent.change(screen.getByTestId("workspace-name-input"), {
      target: { value: "   " },
    });
    expect(
      (screen.getByTestId("workspace-create-submit") as HTMLButtonElement).disabled,
    ).toBe(true);
    fireEvent.click(screen.getByTestId("workspace-create-cancel"));
    expect(screen.queryByTestId("workspace-create-form")).toBeNull();
  });

  it("创建失败展示结构化错误（data-code）", async () => {
    const ipc = fakeIpc({
      create: vi.fn().mockRejectedValue({
        code: "invalid_value",
        message: "工作区根路径已存在；请直接在左栏树中使用既有工作区",
      }),
    });
    renderTree(ipc);
    await screen.findAllByTestId("workspace-item", {}, WAIT);
    fireEvent.click(screen.getByTestId("workspace-create"));
    fireEvent.change(screen.getByTestId("workspace-name-input"), {
      target: { value: "已存在" },
    });
    fireEvent.change(screen.getByTestId("workspace-root-input"), {
      target: { value: "C:\\ws\\a" },
    });
    fireEvent.click(screen.getByTestId("workspace-create-submit"));
    const error = await screen.findByTestId("workspace-error", {}, WAIT);
    expect(error.getAttribute("data-code")).toBe("invalid_value");
    expect(error.textContent).toContain("已存在");
  });

  it("改名：输入新名称并保存（workspace_update）", async () => {
    const ipc = fakeIpc();
    renderTree(ipc);
    const itemA = at(await screen.findAllByTestId("workspace-item", {}, WAIT), 0);
    fireEvent.click(within(itemA).getByTestId("workspace-rename"));
    const input = within(itemA).getByTestId("workspace-rename-input") as HTMLInputElement;
    expect(input.value).toBe("工作区 A");
    fireEvent.change(input, { target: { value: "改名后" } });
    fireEvent.click(within(itemA).getByTestId("workspace-rename-save"));
    await waitFor(() => {
      expect(ipc.update).toHaveBeenCalledWith("01J0000000000000000000W01", "改名后");
    }, WAIT);
    await waitFor(() => {
      expect(within(itemA).queryByTestId("workspace-rename-input")).toBeNull();
    }, WAIT);
  });

  it("删除：二次确认后调用；存在引用 → workspace_in_use 提示", async () => {
    const remove = vi
      .fn()
      .mockRejectedValueOnce({
        code: "workspace_in_use",
        message: "仍有 2 个会话引用该工作区；请先改派会话再删除",
      })
      .mockResolvedValueOnce({
        workspace_id: "01J0000000000000000000W01",
        deleted: true,
        disk_untouched: true,
      });
    const ipc = fakeIpc({ remove });
    renderTree(ipc);
    const itemA = at(await screen.findAllByTestId("workspace-item", {}, WAIT), 0);
    fireEvent.click(within(itemA).getByTestId("workspace-delete"));
    expect(within(itemA).getByTestId("workspace-delete-confirm-box").textContent).toContain(
      "不删除磁盘文件",
    );
    fireEvent.click(within(itemA).getByTestId("workspace-delete-confirm"));
    const error = await screen.findByTestId("workspace-error", {}, WAIT);
    expect(error.getAttribute("data-code")).toBe("workspace_in_use");
    expect(error.textContent).toContain("仍有 2 个会话引用");
    expect(remove).toHaveBeenCalledWith("01J0000000000000000000W01");

    // 重试成功 → 关闭确认框并刷新。
    fireEvent.click(within(itemA).getByTestId("workspace-delete-confirm"));
    await waitFor(() => {
      expect(within(itemA).queryByTestId("workspace-delete-confirm-box")).toBeNull();
    }, WAIT);
    expect(ipc.list).toHaveBeenCalledTimes(2);
  });

  it("改派：调用 session_workspace_assign + 提示基准不变 + 触发刷新", async () => {
    const onAssigned = vi.fn();
    const ipc = fakeIpc();
    renderTree(ipc, { onAssigned });
    const items = await screen.findAllByTestId("workspace-item", {}, WAIT);
    const itemB = at(items, 1);
    const assign = within(itemB).getByTestId("workspace-assign") as HTMLButtonElement;
    expect(assign.disabled).toBe(false);
    expect(assign.getAttribute("data-session-id")).toBe("01J00000000000000000000S1");
    fireEvent.click(assign);
    await waitFor(() => {
      expect(ipc.assignSession).toHaveBeenCalledWith(
        "01J00000000000000000000S1",
        "01J0000000000000000000W02",
      );
    }, WAIT);
    const result = await screen.findByTestId("workspace-assign-result", {}, WAIT);
    expect(result.getAttribute("data-result")).toBe("ok");
    expect(result.textContent).toContain(translate(WORKSPACE_BASELINE_NOTICE));
    expect(result.textContent).toContain("C:\\ws\\a");
    expect(onAssigned).toHaveBeenCalledTimes(1);
    // 已在该工作区的节点改派按钮禁用。
    const itemA = at(items, 0);
    expect((within(itemA).getByTestId("workspace-assign") as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  it("无语义会话时改派按钮禁用（不提供空操作）", async () => {
    const ipc = fakeIpc();
    renderTree(ipc, { activeSessionId: null });
    const items = await screen.findAllByTestId("workspace-item", {}, WAIT);
    for (const item of items.slice(0, 2)) {
      expect((within(item).getByTestId("workspace-assign") as HTMLButtonElement).disabled).toBe(
        true,
      );
    }
  });

  it("工作区行菜单：改名/删除入口与取消", async () => {
    const ipc = fakeIpc();
    renderTree(ipc);
    const itemA = at(await screen.findAllByTestId("workspace-item", {}, WAIT), 0);
    fireEvent.click(within(itemA).getByTestId("workspace-more"));
    expect(within(itemA).getByTestId("workspace-row-menu")).toBeTruthy();
    fireEvent.click(within(itemA).getByTestId("workspace-menu-rename"));
    expect(within(itemA).getByTestId("workspace-rename-input")).toBeTruthy();
    fireEvent.click(within(itemA).getByTestId("workspace-rename-cancel"));
    expect(within(itemA).queryByTestId("workspace-rename-input")).toBeNull();

    fireEvent.click(within(itemA).getByTestId("workspace-more"));
    fireEvent.click(within(itemA).getByTestId("workspace-menu-delete"));
    expect(within(itemA).getByTestId("workspace-delete-confirm-box")).toBeTruthy();
    fireEvent.click(within(itemA).getByTestId("workspace-delete-cancel"));
    expect(within(itemA).queryByTestId("workspace-delete-confirm-box")).toBeNull();
  });

  it("工作区改名/删除失败展示错误", async () => {
    const ipc = fakeIpc({
      update: vi.fn().mockRejectedValue({ code: "invalid_value", message: "rename failed" }),
      remove: vi.fn().mockRejectedValue({ code: "workspace_in_use", message: "delete failed" }),
    });
    renderTree(ipc);
    const itemA = at(await screen.findAllByTestId("workspace-item", {}, WAIT), 0);
    fireEvent.click(within(itemA).getByTestId("workspace-rename"));
    fireEvent.change(within(itemA).getByTestId("workspace-rename-input"), {
      target: { value: "x" },
    });
    fireEvent.click(within(itemA).getByTestId("workspace-rename-save"));
    await waitFor(() => {
      expect(screen.getByTestId("workspace-error").textContent).toContain("rename failed");
    }, WAIT);
    fireEvent.click(within(itemA).getByTestId("workspace-rename-cancel"));

    fireEvent.click(within(itemA).getByTestId("workspace-delete"));
    fireEvent.click(within(itemA).getByTestId("workspace-delete-confirm"));
    await waitFor(() => {
      expect(screen.getByTestId("workspace-error").textContent).toContain("delete failed");
    }, WAIT);
  });

  it("会话菜单：改名 Enter/Escape、归档/取消归档、已归档不可打开", async () => {
    const open = vi.fn();
    const onRename = vi.fn().mockResolvedValue(undefined);
    const onArchive = vi.fn();
    const onUnarchive = vi.fn();
    const archived = new Set(["01J00000000000000000000S2"]);
    renderTree(fakeIpc(), {
      onOpenSession: open,
      onRenameSession: onRename,
      onArchiveSession: onArchive,
      onUnarchiveSession: onUnarchive,
      archivedSessionIds: archived,
    });
    await screen.findByText("会话 A1");
    expect(screen.queryByText("会话 A2")).toBeNull();
    fireEvent.click(screen.getByTestId("workspace-show-archived"));
    expect(await screen.findByText("会话 A2")).toBeTruthy();
    const s2 = screen
      .getAllByTestId("workspace-session")
      .find((element) => element.getAttribute("data-session-id") === "01J00000000000000000000S2");
    expect(s2?.getAttribute("data-archived")).toBe("true");
    fireEvent.click(s2 as HTMLElement);
    expect(open).not.toHaveBeenCalledWith("01J00000000000000000000S2");

    const more = (id: string) =>
      screen
        .getAllByTestId("workspace-session-more")
        .find((element) => element.getAttribute("data-session-id") === id) as HTMLElement;

    fireEvent.click(more("01J00000000000000000000S2"));
    fireEvent.click(screen.getByTestId("workspace-session-menu-unarchive"));
    expect(onUnarchive).toHaveBeenCalledWith("01J00000000000000000000S2");

    fireEvent.click(more("01J00000000000000000000S1"));
    fireEvent.click(screen.getByTestId("workspace-session-menu-archive"));
    expect(onArchive).toHaveBeenCalledWith("01J00000000000000000000S1");

    fireEvent.click(more("01J00000000000000000000S1"));
    fireEvent.click(screen.getByTestId("workspace-session-menu-rename"));
    const input = screen.getByTestId("workspace-session-rename-input") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "新标题" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => {
      expect(onRename).toHaveBeenCalledWith("01J00000000000000000000S1", "新标题");
    }, WAIT);

    fireEvent.click(more("01J00000000000000000000S1"));
    fireEvent.click(screen.getByTestId("workspace-session-menu-rename"));
    fireEvent.keyDown(screen.getByTestId("workspace-session-rename-input"), { key: "Escape" });
    expect(screen.queryByTestId("workspace-session-rename-form")).toBeNull();
  });

  it("会话删除：确认/取消、子会话禁用、失败提示", async () => {
    const onDelete = vi
      .fn()
      .mockRejectedValueOnce({ code: "invalid_value", message: "has children" })
      .mockResolvedValueOnce(undefined);
    renderTree(fakeIpc(), {
      onDeleteSession: onDelete,
      sessions: [
        session("01J00000000000000000000S1", "01J0000000000000000000W01", "会话 A1"),
        session("01J00000000000000000000S2", "01J0000000000000000000W01", "子会话", {
          has_children: true,
        }),
      ],
    });
    await screen.findByText("会话 A1");
    const more = (id: string) =>
      screen
        .getAllByTestId("workspace-session-more")
        .find((element) => element.getAttribute("data-session-id") === id) as HTMLElement;

    fireEvent.click(more("01J00000000000000000000S2"));
    const childDelete = screen.getByTestId("workspace-session-menu-delete") as HTMLButtonElement;
    expect(childDelete.disabled).toBe(true);
    fireEvent.click(document.body);
    fireEvent.click(more("01J00000000000000000000S1"));
    fireEvent.click(screen.getByTestId("workspace-session-menu-delete"));
    fireEvent.click(screen.getByTestId("workspace-session-delete-confirm"));
    const error = await screen.findByTestId("workspace-session-delete-confirm-box");
    expect(error.textContent).toContain("has children");
    fireEvent.click(screen.getByTestId("workspace-session-delete-cancel"));
    expect(screen.queryByTestId("workspace-session-delete-confirm-box")).toBeNull();

    fireEvent.click(more("01J00000000000000000000S1"));
    fireEvent.click(screen.getByTestId("workspace-session-menu-delete"));
    fireEvent.click(screen.getByTestId("workspace-session-delete-confirm"));
    await waitFor(() => {
      expect(screen.queryByTestId("workspace-session-delete-confirm-box")).toBeNull();
    }, WAIT);
    expect(onDelete).toHaveBeenCalledWith("01J00000000000000000000S1");
  });

  it("添加工作区：目录选择取消/成功 + onCreateSession/onWorkspaceCreated", async () => {
    const pick = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce("C:\\ws\\new");
    const ipc = fakeIpc({ pickDirectory: pick });
    const onWorkspaceCreated = vi.fn();
    const onCreateSession = vi.fn();
    renderTree(ipc, { onWorkspaceCreated, onCreateSession });
    await screen.findAllByTestId("workspace-item", {}, WAIT);

    fireEvent.click(screen.getByTestId("workspace-add"));
    await waitFor(() => expect(pick).toHaveBeenCalledTimes(1), WAIT);
    expect(ipc.create).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("workspace-add"));
    await waitFor(
      () =>
        expect(ipc.create).toHaveBeenCalledWith({ name: "new", root_path: "C:\\ws\\new" }),
      WAIT,
    );
    expect(onWorkspaceCreated).toHaveBeenCalled();

    const itemB = at(await screen.findAllByTestId("workspace-item", {}, WAIT), 1);
    fireEvent.click(within(itemB).getByTestId("workspace-new-session"));
    expect(onCreateSession).toHaveBeenCalledWith("01J0000000000000000000W02");
  });

  it("列表失败展示错误", async () => {
    renderTree(
      fakeIpc({
        list: vi.fn().mockRejectedValue({ code: "internal", message: "boom" }),
      }),
    );
    const error = await screen.findByTestId("workspace-error", {}, WAIT);
    expect(error.getAttribute("data-code")).toBe("internal");
  });

  it("空列表展示空态", async () => {
    renderTree(
      fakeIpc({
        list: vi.fn().mockResolvedValue({
          workspaces: [],
          unassigned: {
            name: "默认（数据目录）",
            root_path: "C:\\Local\\Aether",
            active_sessions: 0,
            total_sessions: 0,
          },
        }),
      }),
      { sessions: [] },
    );
    expect(await screen.findByTestId("workspace-tree-empty", {}, WAIT)).toBeTruthy();
  });

  it("orphan 会话按工作区根兜底分组", async () => {
    renderTree(
      fakeIpc({
        list: vi.fn().mockResolvedValue({
          workspaces: [],
          unassigned: {
            name: "默认（数据目录）",
            root_path: "C:\\Local\\Aether",
            active_sessions: 0,
            total_sessions: 0,
          },
        }),
      }),
      {
        sessions: [
          session("01J00000000000000000000S9", "01J0000000000000000000ORPH", "孤儿", {
            workspace_root: "D:\\projects\\orphan",
          }),
        ],
      },
    );
    const items = await screen.findAllByTestId("workspace-item", {}, WAIT);
    const orphan = items.find(
      (item) => item.getAttribute("data-workspace-id") === "01J0000000000000000000ORPH",
    );
    expect(orphan).toBeTruthy();
    expect(orphan?.getAttribute("data-manageable")).toBe("false");
    expect(orphan?.textContent).toContain("orphan");
  });

  it("改派失败：结构化错误 + data-result=failed", async () => {
    const ipc = fakeIpc({
      assignSession: vi.fn().mockRejectedValue({
        code: "invalid_value",
        message: "session_busy：会话在途，不可改派工作区",
      }),
    });
    renderTree(ipc);
    const items = await screen.findAllByTestId("workspace-item", {}, WAIT);
    fireEvent.click(within(at(items, 1)).getByTestId("workspace-assign"));
    const result = await screen.findByTestId("workspace-assign-result", {}, WAIT);
    expect(result.getAttribute("data-result")).toBe("failed");
    const error = screen.getByTestId("workspace-error");
    expect(error.getAttribute("data-code")).toBe("invalid_value");
    expect(error.textContent).toContain("session_busy");
  });

  it("ADR-045：SSH 工作区测试连接并创建（默认安装远端运行时）", async () => {
    const create = vi.fn().mockResolvedValue({
      workspace_id: "01J0000000000000000000W04",
      name: "deploy@203.0.113.7",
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
    });
    const sshProbe = vi.fn().mockResolvedValue({
      os: "linux",
      arch: "x86_64",
      supported: true,
      root_exists: true,
      runtime_path: "/home/deploy/.aether/ssh-runtime/0.1.1/aether-adapter-host",
      runtime_version: "0.1.1",
      host_key_fingerprint: "SHA256:abc",
      newly_trusted: true,
      credential_ref: null,
    });
    const ipc = fakeIpc({ create, sshProbe });
    renderTree(ipc);

    fireEvent.click(screen.getByTestId("workspace-ssh-add"));
    fireEvent.change(screen.getByTestId("workspace-ssh-host"), {
      target: { value: "203.0.113.7" },
    });
    fireEvent.change(screen.getByTestId("workspace-ssh-username"), {
      target: { value: "deploy" },
    });
    fireEvent.change(screen.getByTestId("workspace-ssh-root"), {
      target: { value: "/srv/app" },
    });

    fireEvent.click(screen.getByTestId("workspace-ssh-test"));
    await waitFor(() => expect(sshProbe).toHaveBeenCalledTimes(1), WAIT);
    expect(sshProbe).toHaveBeenCalledWith(
      expect.objectContaining({
        root_path: "/srv/app",
        ssh: expect.objectContaining({
          host: "203.0.113.7",
          username: "deploy",
          auth: { kind: "agent" },
        }),
      }),
    );
    const os = await screen.findByTestId("workspace-ssh-os", {}, WAIT);
    expect(os.textContent).toContain("linux");
    expect(os.textContent).toContain("0.1.1");

    fireEvent.click(screen.getByTestId("workspace-ssh-create"));
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1), WAIT);
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        root_path: "/srv/app",
        ssh: expect.objectContaining({ host: "203.0.113.7", username: "deploy" }),
      }),
    );
  });

  it("ADR-045：SSH 密码/私钥分支 + 错误 + 取消", async () => {
    const sshProbe = vi.fn().mockRejectedValue({
      code: "workspace_ssh_auth_failed",
      message: "bad auth",
    });
    const create = vi.fn().mockRejectedValue({
      code: "workspace_ssh_runtime_missing",
      message: "missing runtime",
    });
    renderTree(fakeIpc({ sshProbe, create }));
    fireEvent.click(screen.getByTestId("workspace-ssh-add"));
    fireEvent.change(screen.getByTestId("workspace-ssh-host"), {
      target: { value: "203.0.113.7" },
    });
    fireEvent.change(screen.getByTestId("workspace-ssh-username"), {
      target: { value: "deploy" },
    });
    fireEvent.change(screen.getByTestId("workspace-ssh-root"), {
      target: { value: "/srv/app" },
    });

    fireEvent.change(screen.getByTestId("workspace-ssh-auth"), {
      target: { value: "password" },
    });
    fireEvent.change(screen.getByTestId("workspace-ssh-password"), {
      target: { value: "secret" },
    });
    fireEvent.click(screen.getByTestId("workspace-ssh-test"));
    await waitFor(() => expect(sshProbe).toHaveBeenCalledTimes(1), WAIT);
    expect(sshProbe).toHaveBeenCalledWith(
      expect.objectContaining({
        ssh: expect.objectContaining({
          auth: { kind: "password", password: "secret" },
        }),
      }),
    );
    const failed = await screen.findByTestId("workspace-error", {}, WAIT);
    expect(failed.getAttribute("data-code")).toBe("workspace_ssh_auth_failed");

    fireEvent.change(screen.getByTestId("workspace-ssh-auth"), {
      target: { value: "private_key" },
    });
    fireEvent.change(screen.getByTestId("workspace-ssh-key-path"), {
      target: { value: "/home/deploy/.ssh/id_ed25519" },
    });
    fireEvent.change(screen.getByTestId("workspace-ssh-passphrase"), {
      target: { value: "pp" },
    });
    fireEvent.click(screen.getByTestId("workspace-ssh-create"));
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1), WAIT);
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        ssh: expect.objectContaining({
          auth: expect.objectContaining({
            kind: "private_key",
            key_path: "/home/deploy/.ssh/id_ed25519",
            passphrase: "pp",
          }),
        }),
      }),
    );
    const createFailed = await screen.findByTestId("workspace-error", {}, WAIT);
    expect(createFailed.getAttribute("data-code")).toBe(
      "workspace_ssh_runtime_missing",
    );

    fireEvent.click(screen.getByTestId("workspace-ssh-cancel"));
    expect(screen.queryByTestId("workspace-ssh-form")).toBeNull();
  });

  it("ADR-045: SSH workspace shows transport badge, endpoint and reachability", async () => {
    const ipc = fakeIpc({
      list: vi.fn().mockResolvedValue({
        workspaces: [
          {
            workspace_id: "01J0000000000000000000W04",
            name: "deploy@203.0.113.7",
            root_path: "/srv/app",
            memory_files: [],
            transport: "ssh",
            ssh_host: "203.0.113.7",
            ssh_port: 2222,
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
          },
        ],
        unassigned: {
          name: "default",
          root_path: "C:\\Local\\Aether",
          active_sessions: 0,
          total_sessions: 0,
        },
      }),
    });
    renderTree(ipc, { sessions: [] });
    const items = await screen.findAllByTestId("workspace-item", {}, WAIT);
    const sshItem = items.find(
      (item) => item.getAttribute("data-workspace-id") === "01J0000000000000000000W04",
    );
    expect(sshItem).toBeTruthy();
    expect(sshItem?.getAttribute("data-transport")).toBe("ssh");
    expect(sshItem?.getAttribute("data-ssh-status")).toBe("reachable");
    expect(within(sshItem as HTMLElement).getByTestId("workspace-ssh-badge").textContent).toBe(
      "SSH",
    );
    expect(within(sshItem as HTMLElement).getByTestId("workspace-ssh-meta").textContent).toContain(
      "deploy@203.0.113.7:2222",
    );
    expect(
      within(sshItem as HTMLElement).getByTestId("workspace-ssh-status").textContent,
    ).toContain(translate("workspace.ssh_status.reachable"));
  });

  it("ADR-045: SSH form and local form are mutually exclusive; stale probe clears on edit", async () => {
    const ipc = fakeIpc();
    renderTree(ipc);
    await screen.findAllByTestId("workspace-item", {}, WAIT);

    fireEvent.click(screen.getByTestId("workspace-create"));
    expect(screen.getByTestId("workspace-create-form")).toBeTruthy();
    fireEvent.click(screen.getByTestId("workspace-ssh-add"));
    expect(screen.queryByTestId("workspace-create-form")).toBeNull();
    expect(screen.getByTestId("workspace-ssh-form")).toBeTruthy();
    expect(
      (screen.getByTestId("workspace-ssh-create") as HTMLButtonElement).disabled,
    ).toBe(true);

    fireEvent.change(screen.getByTestId("workspace-ssh-host"), {
      target: { value: "203.0.113.7" },
    });
    fireEvent.change(screen.getByTestId("workspace-ssh-username"), {
      target: { value: "deploy" },
    });
    fireEvent.change(screen.getByTestId("workspace-ssh-root"), {
      target: { value: "/srv/app" },
    });
    expect(
      (screen.getByTestId("workspace-ssh-create") as HTMLButtonElement).disabled,
    ).toBe(false);
    fireEvent.click(screen.getByTestId("workspace-ssh-test"));
    await screen.findByTestId("workspace-ssh-os", {}, WAIT);
    fireEvent.change(screen.getByTestId("workspace-ssh-root"), {
      target: { value: "/srv/other" },
    });
    expect(screen.queryByTestId("workspace-ssh-os")).toBeNull();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("workspace-ssh-form")).toBeNull();
  });
});
