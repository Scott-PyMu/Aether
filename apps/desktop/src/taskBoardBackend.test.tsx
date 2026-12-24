import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { BotsIpc } from "./bots";
import { TaskBoard } from "./TaskBoard";
import type { BoardTaskBackendItem, BoardTasksIpc } from "./boardTasks";
import { loadTasks, saveTasks } from "./tasks";
import type { WorkflowIpc } from "./workflows";
import type { WorkspacesIpc } from "./workspace";

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.clearAllMocks();
});

function backendTask(overrides: Partial<BoardTaskBackendItem> = {}): BoardTaskBackendItem {
  return {
    task_id: "01J00000000000000000000T01",
    title: "后端任务",
    content: "说明",
    project: "项目",
    start_at: null,
    end_at: null,
    binding_kind: null,
    binding_id: null,
    binding_name: null,
    status: "unscheduled",
    version: 1,
    enqueue_seq: 0,
    current_run_id: null,
    last_run_id: null,
    last_result: null,
    failure_reason: null,
    source: "user",
    external_id: null,
    created_at: 1_800_000_000_000,
    updated_at: 1_800_000_000_000,
    ...overrides,
  };
}

function makeIpc(initial: BoardTaskBackendItem[]) {
  const items = initial.map((item) => ({ ...item }));
  let sequence = 0;
  const boardTasksIpc: BoardTasksIpc = {
    list: vi.fn(async () => ({ items: items.map((item) => ({ ...item })), total: items.length })),
    save: vi.fn(async (input) => {
      if (input.task_id) {
        const index = items.findIndex((item) => item.task_id === input.task_id);
        const next = {
          ...items[index]!,
          title: input.title,
          content: input.content,
          project: input.project,
          start_at: input.start_at ?? null,
          end_at: input.end_at ?? null,
          binding_kind: input.binding?.kind ?? null,
          binding_id: input.binding?.id ?? null,
          binding_name: input.binding?.name ?? null,
          status: input.status ?? items[index]!.status,
          version: items[index]!.version + 1,
        };
        items[index] = next;
        return { ...next };
      }
      sequence += 1;
      const created = backendTask({
        task_id: `01J00000000000000000000T1${sequence}`,
        title: input.title,
        content: input.content,
        project: input.project,
        start_at: input.start_at ?? null,
        end_at: input.end_at ?? null,
        status: input.status ?? "unscheduled",
      });
      items.push(created);
      return { ...created };
    }),
    move: vi.fn(async (taskId, expectedVersion, status) => {
      const index = items.findIndex((item) => item.task_id === taskId);
      const next = {
        ...items[index]!,
        status,
        version: expectedVersion + 1,
      };
      items[index] = next;
      return { ...next };
    }),
    remove: vi.fn(async (taskId) => {
      const index = items.findIndex((item) => item.task_id === taskId);
      if (index >= 0) {
        items.splice(index, 1);
      }
      return { deleted: true, task_id: taskId };
    }),
    migrate: vi.fn(async (tasks: Parameters<BoardTasksIpc["migrate"]>[0]) => ({
      results: tasks.map((task) => ({ local_id: task.local_id, ok: true, skipped: false })),
    })),
  };
  const botsIpc = {
    listBots: vi.fn(async () => []),
  } as unknown as BotsIpc;
  const workflowIpc = {
    list: vi.fn(async () => ({ items: [], total: 0 })),
  } as unknown as WorkflowIpc;
  const workspacesIpc = {
    list: vi.fn(async () => ({
      workspaces: [],
      unassigned: { name: "未指定", root_path: null, active_sessions: 0, total_sessions: 0 },
    })),
  } as unknown as WorkspacesIpc;
  return { boardTasksIpc, botsIpc, workflowIpc, workspacesIpc, items };
}

describe("TaskBoard 后端模式", () => {
  it("首次进入迁移本地任务并只从后端读取，展示失败原因与待重绑提示", async () => {
    saveTasks([
      {
        id: "LOCAL-1",
        title: "本地旧任务",
        content: "",
        project: "项目",
        startAt: null,
        endAt: null,
        binding: { kind: "workflow", id: "wf-old", name: "旧流程" },
        status: "unscheduled",
        createdAt: 1000,
        updatedAt: 1000,
      },
    ]);
    const ipc = makeIpc([
      backendTask({
        task_id: "01J00000000000000000000T11",
        title: "失败任务",
        status: "failed",
        failure_reason: "绑定的工作流未启用，请先启用或解除绑定",
        last_run_id: "01J00000000000000000000R01",
        binding_kind: "workflow",
        binding_id: "wf-1",
        binding_name: "流程一",
      }),
      backendTask({
        task_id: "01J00000000000000000000T12",
        title: "待重绑任务",
        status: "unscheduled",
        binding_kind: "workflow",
        binding_id: null,
        binding_name: "已删除流程",
        source: "local_migration",
        external_id: "local-x",
      }),
    ]);
    render(<TaskBoard {...ipc} />);

    await waitFor(() => expect(ipc.boardTasksIpc.migrate).toHaveBeenCalledTimes(1));
    expect(loadTasks()).toEqual([]);
    await waitFor(() => expect(ipc.boardTasksIpc.list).toHaveBeenCalled());
    expect(screen.getByTestId("task-column-failed")).toBeTruthy();
    expect(screen.getByTestId("task-column-failed").getAttribute("data-count")).toBe("1");
    expect(screen.getByTestId("task-card-failure").textContent).toContain("未启用");
    expect(screen.getByTestId("task-card-pending-binding").textContent).toContain("已删除流程");

    const failedCard = screen.getByText("失败任务").closest("article");
    expect(failedCard).toBeTruthy();
    fireEvent.click(within(failedCard!).getByTestId("task-card-open"));
    await waitFor(() => expect(screen.getByTestId("task-detail-run").textContent).toContain("R01"));
    expect(screen.getByTestId("task-failed-panel").textContent).toContain("任务运行失败");
  });

  it("拖动与新建任务走后端 IPC 并同步版本", async () => {
    const ipc = makeIpc([
      backendTask({ task_id: "01J00000000000000000000T21", title: "推进任务" }),
    ]);
    render(<TaskBoard {...ipc} />);
    await waitFor(() =>
      expect(screen.getByTestId("task-column-unscheduled").getAttribute("data-count")).toBe("1"),
    );

    const transfer = {
      effectAllowed: "all",
      dropEffect: "none",
      types: ["text/plain"],
      setData: () => {},
      getData: () => "",
    };
    const card = screen.getByTestId("task-card");
    fireEvent.dragStart(card, { dataTransfer: transfer });
    const queuedColumn = screen.getByTestId("task-column-queued");
    fireEvent.dragOver(queuedColumn, { dataTransfer: transfer });
    fireEvent.drop(queuedColumn, { dataTransfer: transfer });

    await waitFor(() =>
      expect(ipc.boardTasksIpc.move).toHaveBeenCalledWith(
        "01J00000000000000000000T21",
        1,
        "queued",
      ),
    );
    await waitFor(() =>
      expect(screen.getByTestId("task-column-queued").getAttribute("data-count")).toBe("1"),
    );

    fireEvent.click(screen.getByTestId("task-new-open"));
    fireEvent.change(screen.getByTestId("task-form-title"), { target: { value: "新建后端任务" } });
    fireEvent.click(screen.getByTestId("task-form-submit"));
    await waitFor(() =>
      expect(ipc.boardTasksIpc.save).toHaveBeenCalledWith(
        expect.objectContaining({ title: "新建后端任务", status: "unscheduled" }),
      ),
    );
    await waitFor(() =>
      expect(screen.getByTestId("task-total").textContent).toContain("2"),
    );
  });

  it("编辑与删除任务走后端 IPC 并携带期望版本", async () => {
    const ipc = makeIpc([
      backendTask({
        task_id: "01J00000000000000000000T31",
        title: "原任务",
        content: "原内容",
      }),
    ]);
    render(<TaskBoard {...ipc} />);
    await waitFor(() =>
      expect(screen.getByTestId("task-column-unscheduled").getAttribute("data-count")).toBe("1"),
    );
    fireEvent.click(screen.getByTestId("task-card-open"));
    await waitFor(() => expect(screen.getByTestId("task-detail")).toBeTruthy());
    fireEvent.click(screen.getByTestId("task-detail-edit"));
    await waitFor(() => expect(screen.getByTestId("task-form-modal")).toBeTruthy());
    fireEvent.change(screen.getByTestId("task-form-title"), {
      target: { value: "修改后任务" },
    });
    fireEvent.change(screen.getByTestId("task-form-content"), {
      target: { value: "新内容" },
    });
    fireEvent.click(screen.getByTestId("task-form-submit"));
    await waitFor(() =>
      expect(ipc.boardTasksIpc.save).toHaveBeenCalledWith(
        expect.objectContaining({
          task_id: "01J00000000000000000000T31",
          expected_version: 1,
          title: "修改后任务",
          content: "新内容",
        }),
      ),
    );
    await waitFor(() =>
      expect(screen.getByTestId("task-detail-title").textContent).toBe("修改后任务"),
    );

    fireEvent.click(screen.getByTestId("task-detail-delete"));
    await waitFor(() => expect(screen.getByTestId("task-delete-confirm")).toBeTruthy());
    fireEvent.click(screen.getByTestId("task-delete-confirm"));
    await waitFor(() =>
      expect(ipc.boardTasksIpc.remove).toHaveBeenCalledWith("01J00000000000000000000T31"),
    );
    await waitFor(() => expect(screen.queryByTestId("task-card")).toBeNull());
  });

  it("后端版本冲突时显示错误提示并重新拉取任务", async () => {
    const ipc = makeIpc([
      backendTask({
        task_id: "01J00000000000000000000T41",
        title: "冲突任务",
        status: "unscheduled",
      }),
    ]);
    ipc.boardTasksIpc.move = vi.fn(async () => {
      throw new Error("看板任务版本冲突，请刷新后重试");
    });
    render(<TaskBoard {...ipc} />);
    await waitFor(() =>
      expect(screen.getByTestId("task-column-unscheduled").getAttribute("data-count")).toBe("1"),
    );
    const listCallsBefore = vi.mocked(ipc.boardTasksIpc.list).mock.calls.length;
    fireEvent.click(screen.getByTestId("task-card-advance"));
    await waitFor(() =>
      expect(screen.getByTestId("task-toast").textContent).toContain("版本冲突"),
    );
    await waitFor(() =>
      expect(vi.mocked(ipc.boardTasksIpc.list).mock.calls.length).toBeGreaterThan(
        listCallsBefore,
      ),
    );
  });
});
