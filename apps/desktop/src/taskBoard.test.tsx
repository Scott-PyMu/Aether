import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { BotsIpc, BotEntry } from "./bots";
import { TaskBoard } from "./TaskBoard";
import {
  createTask,
  loadTasks,
  saveTasks,
  TASK_BOARD_STORAGE_KEY,
  type TaskDraft,
  type TaskItem,
} from "./tasks";
import type { WorkflowIpc, WorkflowSummary } from "./workflows";
import type { WorkspacesIpc, WorkspacesListResult } from "./workspace";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function botEntry(id: string, name: string, archived = false): BotEntry {
  return {
    id,
    name,
    description: "",
    avatar_ref: null,
    runtime_id: "claude",
    execution_target: "local",
    execution_server_id: null,
    model_id: null,
    thinking_depth: null,
    model_fallback: [],
    system_prompt: "",
    permission: { full_access: false, rules: {} },
    tool_allowlist: [],
    delegate_limit: 0,
    accepts_from: ["general_assistant"],
    can_delegate_to: [],
    memory_enabled: false,
    archived_at: archived ? 100 : null,
    is_builtin: false,
    created_at: 1,
    updated_at: 1,
    availability: { available: true, missing_dependencies: [], isolation_level: "enforced" },
  };
}

function workflowEntry(id: string, name: string): WorkflowSummary {
  return {
    workflow_id: id,
    name,
    description: null,
    version: 1,
    is_template: false,
    created_at: 1,
    updated_at: 1,
  };
}

function makeIpc() {
  const botsIpc = {
    listBots: vi.fn(async () => [
      botEntry("bot-1", "信息架构助手"),
      botEntry("bot-2", "前端工程师"),
      botEntry("bot-archived", "已归档助手", true),
    ]),
  } as unknown as BotsIpc;
  const workflowIpc = {
    list: vi.fn(async () => ({
      items: [
        workflowEntry("wf-1", "内容发布流水线"),
        workflowEntry("wf-2", "反馈洞察流水线"),
      ],
      total: 2,
    })),
  } as unknown as WorkflowIpc;
  const workspaces = [
    {
      workspace_id: "ws-1",
      name: "官网改版",
      root_path: "E:/work/website",
      memory_files: [],
      active_sessions: 0,
      total_sessions: 0,
      created_at: 1,
      updated_at: 1,
    },
  ];
  const workspacesIpc = {
    list: vi.fn(async (): Promise<WorkspacesListResult> => ({
      workspaces,
      unassigned: { name: "未分配", root_path: null, active_sessions: 0, total_sessions: 0 },
    })),
  } as unknown as WorkspacesIpc;
  return { botsIpc, workflowIpc, workspacesIpc };
}

let idCounter = 0;
function makeTask(overrides: Partial<TaskDraft> = {}, options: { id?: string; createdAt?: number } = {}): TaskItem {
  idCounter += 1;
  return createTask(
    {
      title: "默认任务",
      content: "",
      project: "默认项目",
      startAt: null,
      endAt: null,
      binding: null,
      status: "unscheduled",
      ...overrides,
    },
    {
      now: options.createdAt ?? Date.parse("2026-12-01T08:00:00Z"),
      id: options.id ?? `TASK-${String(idCounter).padStart(4, "0")}`,
      defaultProject: "默认项目",
    },
  );
}

function dragDataTransfer() {
  const store: Record<string, string> = {};
  return {
    effectAllowed: "all",
    dropEffect: "none",
    types: ["text/plain"],
    setData: (type: string, value: string) => {
      store[type] = value;
    },
    getData: (type: string) => store[type] ?? "",
  };
}

describe("TaskBoard 看板基础", () => {
  it("展示四个状态列、空态与总量；可选项来自注入 IPC", async () => {
    const ipc = makeIpc();
    render(<TaskBoard {...ipc} />);

    for (const [status, label] of [
      ["unscheduled", "未安排"],
      ["queued", "待执行"],
      ["in_progress", "进行中"],
      ["done", "已完成"],
    ] as const) {
      const column = screen.getByTestId(`task-column-${status}`);
      expect(within(column).getByRole("heading", { level: 2 }).textContent).toBe(label);
      expect(column.getAttribute("data-count")).toBe("0");
      expect(within(column).getByTestId(`task-empty-${status}`)).toBeTruthy();
    }
    expect(screen.getByTestId("task-total").textContent).toBe("共 0 个任务");

    await waitFor(() => {
      expect(ipc.botsIpc.listBots).toHaveBeenCalledWith(false);
      expect(ipc.workflowIpc.list).toHaveBeenCalledTimes(1);
      expect(ipc.workspacesIpc.list).toHaveBeenCalledTimes(1);
    });
  });

  it("新建任务：填写内容/项目/时间/Bot 绑定/状态并持久化，创建后展示详情", async () => {
    const ipc = makeIpc();
    render(<TaskBoard {...ipc} />);

    fireEvent.click(screen.getByTestId("task-new-open"));
    const form = screen.getByTestId("task-form-modal");
    expect(within(form).getByRole("heading", { level: 2 }).textContent).toBe("新建任务");

    fireEvent.change(screen.getByTestId("task-form-title"), {
      target: { value: "  发布 12 月版本  " },
    });
    fireEvent.change(screen.getByTestId("task-form-content"), {
      target: { value: "核对版本号与安装包签名" },
    });
    fireEvent.change(screen.getByTestId("task-form-project"), {
      target: { value: "桌面端" },
    });
    fireEvent.click(screen.getByTestId("task-form-kind-bot"));
    await waitFor(() => {
      const select = screen.getByTestId("task-form-binding-select") as HTMLSelectElement;
      expect(Array.from(select.options).map((option) => option.textContent)).toContain(
        "信息架构助手",
      );
    });
    const bindingSelect = screen.getByTestId("task-form-binding-select") as HTMLSelectElement;
    expect(Array.from(bindingSelect.options).map((option) => option.textContent)).not.toContain(
      "已归档助手",
    );
    fireEvent.change(bindingSelect, { target: { value: "bot-1" } });
    fireEvent.change(screen.getByTestId("task-form-start"), {
      target: { value: "2026-12-20T09:00" },
    });
    fireEvent.change(screen.getByTestId("task-form-end"), {
      target: { value: "2026-12-21T18:00" },
    });
    fireEvent.change(screen.getByTestId("task-form-status"), {
      target: { value: "queued" },
    });
    fireEvent.click(screen.getByTestId("task-form-submit"));

    expect(screen.queryByTestId("task-form-modal")).toBeNull();
    expect(screen.getByTestId("task-column-queued").getAttribute("data-count")).toBe("1");
    expect(screen.getByTestId("task-total").textContent).toBe("共 1 个任务");
    expect(screen.getByTestId("task-live-region").textContent).toContain("已创建任务");

    const detail = screen.getByTestId("task-detail");
    expect(within(detail).getByTestId("task-detail-title").textContent).toBe("发布 12 月版本");
    expect(within(detail).getByTestId("task-detail-content").textContent).toBe(
      "核对版本号与安装包签名",
    );
    expect(within(detail).getByTestId("task-detail-project").textContent).toBe("桌面端");
    expect(within(detail).getByTestId("task-detail-binding").textContent).toContain("Bot");
    expect(within(detail).getByTestId("task-detail-binding").textContent).toContain(
      "信息架构助手",
    );
    expect(within(detail).getByTestId("task-detail-status").textContent).toContain("待执行");
    expect(within(detail).getByTestId("task-detail-start").textContent).toContain("2026");
    expect(within(detail).getByTestId("task-detail-end").textContent).toContain("2026");

    const stored = loadTasks();
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      title: "发布 12 月版本",
      content: "核对版本号与安装包签名",
      project: "桌面端",
      startAt: "2026-12-20T09:00",
      endAt: "2026-12-21T18:00",
      status: "queued",
      binding: { kind: "bot", id: "bot-1", name: "信息架构助手" },
    });
    const card = screen.getByTestId("task-card");
    expect(card.getAttribute("data-status")).toBe("queued");
    expect(within(card).getByText("信息架构助手")).toBeTruthy();
  });

  it("从列头 + 新建时预置该列状态，工作流绑定与项目候选生效", async () => {
    const ipc = makeIpc();
    render(<TaskBoard {...ipc} />);
    await waitFor(() => {
      const filter = screen.getByTestId("task-project-filter") as HTMLSelectElement;
      expect(Array.from(filter.options).map((option) => option.textContent)).toContain("官网改版");
    });

    fireEvent.click(screen.getByTestId("task-add-in_progress"));
    expect((screen.getByTestId("task-form-status") as HTMLSelectElement).value).toBe("in_progress");
    expect((screen.getByTestId("task-form-project") as HTMLInputElement).value).toBe("官网改版");

    fireEvent.change(screen.getByTestId("task-form-title"), { target: { value: "工作流任务" } });
    fireEvent.click(screen.getByTestId("task-form-kind-workflow"));
    await waitFor(() => {
      const select = screen.getByTestId("task-form-binding-select") as HTMLSelectElement;
      expect(Array.from(select.options).map((option) => option.textContent)).toContain(
        "内容发布流水线",
      );
    });
    fireEvent.change(screen.getByTestId("task-form-binding-select"), {
      target: { value: "wf-2" },
    });
    fireEvent.click(screen.getByTestId("task-form-submit"));

    expect(screen.getByTestId("task-column-in_progress").getAttribute("data-count")).toBe("1");
    expect(screen.getByTestId("task-detail-binding").textContent).toContain("工作流");
    expect(screen.getByTestId("task-detail-binding").textContent).toContain("反馈洞察流水线");
    expect(screen.getByTestId("task-detail-project").textContent).toBe("官网改版");
  });
});

describe("TaskBoard 阶段推进与详情", () => {
  it("拖拽卡片到其他阶段：更新列计数、详情状态与本地存储", async () => {
    const seeded = makeTask({ title: "拖拽任务", status: "unscheduled" }, { id: "TASK-DRAG" });
    saveTasks([seeded]);
    render(<TaskBoard {...makeIpc()} />);

    const card = screen.getByTestId("task-card");
    const dataTransfer = dragDataTransfer();
    fireEvent.dragStart(card, { dataTransfer });
    const queuedColumn = screen.getByTestId("task-column-queued");
    fireEvent.dragOver(queuedColumn, { dataTransfer });
    expect(queuedColumn.className).toContain("is-drop-target");
    fireEvent.drop(queuedColumn, { dataTransfer });

    await waitFor(() => {
      expect(screen.getByTestId("task-column-queued").getAttribute("data-count")).toBe("1");
    });
    expect(screen.getByTestId("task-column-unscheduled").getAttribute("data-count")).toBe("0");
    expect(screen.getByTestId("task-card").getAttribute("data-status")).toBe("queued");
    expect(loadTasks()[0]?.status).toBe("queued");
    expect(screen.getByTestId("task-live-region").textContent).toContain("待执行");

    // 同列拖放不改变数据；再次拖到“进行中”。
    const secondTransfer = dragDataTransfer();
    const movedCard = screen.getByTestId("task-card");
    fireEvent.dragStart(movedCard, { dataTransfer: secondTransfer });
    fireEvent.dragOver(queuedColumn, { dataTransfer: secondTransfer });
    fireEvent.drop(queuedColumn, { dataTransfer: secondTransfer });
    expect(screen.getByTestId("task-card").getAttribute("data-status")).toBe("queued");

    const thirdTransfer = dragDataTransfer();
    fireEvent.dragStart(screen.getByTestId("task-card"), { dataTransfer: thirdTransfer });
    const progressColumn = screen.getByTestId("task-column-in_progress");
    fireEvent.dragOver(progressColumn, { dataTransfer: thirdTransfer });
    fireEvent.drop(progressColumn, { dataTransfer: thirdTransfer });
    await waitFor(() => {
      expect(screen.getByTestId("task-card").getAttribute("data-status")).toBe("in_progress");
    });
    expect(loadTasks()[0]?.status).toBe("in_progress");
  });

  it("卡片箭头与详情按钮推进到下一阶段；点击卡片打开最右侧详情，Esc 关闭", async () => {
    saveTasks([makeTask({ title: "推进任务", status: "unscheduled" }, { id: "TASK-ADV" })]);
    render(<TaskBoard {...makeIpc()} />);

    expect(screen.queryByTestId("task-detail")).toBeNull();
    // 卡片内箭头：未安排 → 待执行（不打开详情）。
    fireEvent.click(screen.getByTestId("task-card-advance"));
    expect(screen.getByTestId("task-card").getAttribute("data-status")).toBe("queued");
    expect(screen.queryByTestId("task-detail")).toBeNull();

    fireEvent.click(screen.getByTestId("task-card-open"));
    const detail = screen.getByTestId("task-detail");
    expect(within(detail).getByTestId("task-detail-title").textContent).toBe("推进任务");
    fireEvent.click(within(detail).getByTestId("task-detail-advance"));
    expect(within(detail).getByTestId("task-detail-status").textContent).toContain("进行中");
    fireEvent.click(within(detail).getByTestId("task-detail-advance"));
    expect(within(detail).getByTestId("task-detail-status").textContent).toContain("已完成");
    expect(within(detail).getByTestId("task-done-banner")).toBeTruthy();
    expect(within(detail).queryByTestId("task-detail-advance")).toBeNull();

    // 详情阶段步骤可直接跳转（后退到待执行）。
    fireEvent.click(within(detail).getByTestId("task-step-queued"));
    expect(within(detail).getByTestId("task-detail-status").textContent).toContain("待执行");

    fireEvent.keyDown(screen.getByTestId("task-board"), { key: "Escape" });
    expect(screen.queryByTestId("task-detail")).toBeNull();
  });

  it("点击详情面板以外的区域自动收起详情；面板内点击与卡片切换不受影响", () => {
    saveTasks([
      makeTask({ title: "任务一", status: "unscheduled" }, { id: "TASK-OUT-1" }),
      makeTask({ title: "任务二", status: "queued" }, { id: "TASK-OUT-2" }),
    ]);
    render(<TaskBoard {...makeIpc()} />);

    fireEvent.click(screen.getAllByTestId("task-card-open")[0] as HTMLElement);
    const detail = screen.getByTestId("task-detail");
    expect(within(detail).getByTestId("task-detail-title").textContent).toBe("任务一");

    // 面板内部点击不收起。
    fireEvent.pointerDown(within(detail).getByTestId("task-detail-title"));
    expect(screen.getByTestId("task-detail")).toBeTruthy();

    // 点击另一张卡片：详情切换到新任务，而不是先收起。
    const cards = screen.getAllByTestId("task-card");
    fireEvent.pointerDown(cards[1] as HTMLElement);
    fireEvent.click(screen.getAllByTestId("task-card-open")[1] as HTMLElement);
    expect(screen.getByTestId("task-detail-title").textContent).toBe("任务二");

    // 点击面板外的搜索框：自动收起。
    fireEvent.pointerDown(screen.getByTestId("task-search"));
    expect(screen.queryByTestId("task-detail")).toBeNull();

    // 删除确认框打开时点击面板内也不收起。
    fireEvent.click(screen.getAllByTestId("task-card-open")[0] as HTMLElement);
    fireEvent.click(screen.getByTestId("task-detail-delete"));
    fireEvent.pointerDown(screen.getByTestId("task-delete-confirm-box"));
    expect(screen.getByTestId("task-detail")).toBeTruthy();
    expect(screen.getByTestId("task-delete-confirm-box")).toBeTruthy();
  });

  it("编辑任务（含切换为工作流绑定）并保存", async () => {
    saveTasks([
      makeTask(
        {
          title: "旧标题",
          content: "旧内容",
          project: "旧项目",
          status: "queued",
          binding: { kind: "bot", id: "bot-1", name: "信息架构助手" },
        },
        { id: "TASK-EDIT" },
      ),
    ]);
    render(<TaskBoard {...makeIpc()} />);

    fireEvent.click(screen.getByTestId("task-card-open"));
    fireEvent.click(screen.getByTestId("task-detail-edit"));
    const modal = screen.getByTestId("task-form-modal");
    expect(within(modal).getByRole("heading", { level: 2 }).textContent).toBe("编辑任务");
    expect((screen.getByTestId("task-form-title") as HTMLInputElement).value).toBe("旧标题");
    expect((screen.getByTestId("task-form-content") as HTMLTextAreaElement).value).toBe("旧内容");
    expect((screen.getByTestId("task-form-status") as HTMLSelectElement).value).toBe("queued");
    expect((screen.getByTestId("task-form-kind-bot") as HTMLButtonElement).getAttribute("aria-checked")).toBe("true");

    fireEvent.change(screen.getByTestId("task-form-title"), { target: { value: "新标题" } });
    fireEvent.change(screen.getByTestId("task-form-content"), { target: { value: "新内容" } });
    fireEvent.change(screen.getByTestId("task-form-project"), { target: { value: "官网改版" } });
    fireEvent.click(screen.getByTestId("task-form-kind-workflow"));
    await waitFor(() => {
      const select = screen.getByTestId("task-form-binding-select") as HTMLSelectElement;
      expect(Array.from(select.options).map((option) => option.textContent)).toContain(
        "内容发布流水线",
      );
    });
    fireEvent.change(screen.getByTestId("task-form-binding-select"), {
      target: { value: "wf-1" },
    });
    fireEvent.change(screen.getByTestId("task-form-end"), {
      target: { value: "2026-12-24T12:00" },
    });
    fireEvent.click(screen.getByTestId("task-form-submit"));

    expect(screen.queryByTestId("task-form-modal")).toBeNull();
    expect(screen.getByTestId("task-detail-title").textContent).toBe("新标题");
    expect(screen.getByTestId("task-detail-content").textContent).toBe("新内容");
    expect(screen.getByTestId("task-detail-project").textContent).toBe("官网改版");
    expect(screen.getByTestId("task-detail-binding").textContent).toContain("工作流");
    expect(screen.getByTestId("task-detail-binding").textContent).toContain("内容发布流水线");
    const stored = loadTasks()[0];
    expect(stored).toMatchObject({
      title: "新标题",
      content: "新内容",
      project: "官网改版",
      endAt: "2026-12-24T12:00",
      binding: { kind: "workflow", id: "wf-1", name: "内容发布流水线" },
    });
    expect(screen.getByTestId("task-live-region").textContent).toContain("已更新任务");
  });

  it("删除任务需二次确认：取消保留，确认后移除卡片、详情与持久化记录", async () => {
    saveTasks([makeTask({ title: "待删除任务", status: "done" }, { id: "TASK-DEL" })]);
    render(<TaskBoard {...makeIpc()} />);

    fireEvent.click(screen.getByTestId("task-card-open"));
    expect(screen.getByTestId("task-detail")).toBeTruthy();
    fireEvent.click(screen.getByTestId("task-detail-delete"));
    expect(screen.getByTestId("task-delete-confirm-box")).toBeTruthy();
    fireEvent.click(screen.getByTestId("task-delete-cancel"));
    expect(screen.queryByTestId("task-delete-confirm-box")).toBeNull();
    expect(screen.getByTestId("task-detail")).toBeTruthy();

    fireEvent.click(screen.getByTestId("task-detail-delete"));
    fireEvent.click(screen.getByTestId("task-delete-confirm"));
    expect(screen.queryByTestId("task-detail")).toBeNull();
    expect(screen.queryByTestId("task-card")).toBeNull();
    expect(screen.getByTestId("task-count-done").textContent).toBe("0");
    expect(loadTasks()).toEqual([]);
    expect(screen.getByTestId("task-live-region").textContent).toContain("已删除任务");
  });

  it("表单校验：必填标题/项目、时间区间、绑定对象；Esc 关闭弹窗", async () => {
    const ipc = makeIpc();
    render(<TaskBoard {...ipc} />);
    await waitFor(() => {
      expect(
        Array.from((screen.getByTestId("task-project-filter") as HTMLSelectElement).options).map(
          (option) => option.textContent,
        ),
      ).toContain("官网改版");
    });

    fireEvent.click(screen.getByTestId("task-new-open"));
    fireEvent.click(screen.getByTestId("task-form-submit"));
    expect(screen.getByTestId("task-form-error").textContent).toBe("请填写任务标题。");

    fireEvent.change(screen.getByTestId("task-form-title"), { target: { value: "校验任务" } });
    fireEvent.change(screen.getByTestId("task-form-project"), { target: { value: "   " } });
    fireEvent.click(screen.getByTestId("task-form-submit"));
    expect(screen.getByTestId("task-form-error").textContent).toBe("请填写所属项目。");

    fireEvent.change(screen.getByTestId("task-form-project"), { target: { value: "官网改版" } });
    fireEvent.change(screen.getByTestId("task-form-start"), {
      target: { value: "2026-12-22T10:00" },
    });
    fireEvent.change(screen.getByTestId("task-form-end"), {
      target: { value: "2026-12-21T10:00" },
    });
    fireEvent.click(screen.getByTestId("task-form-submit"));
    expect(screen.getByTestId("task-form-error").textContent).toBe(
      "结束时间不能早于开始时间。",
    );

    fireEvent.change(screen.getByTestId("task-form-end"), {
      target: { value: "2026-12-23T10:00" },
    });
    fireEvent.click(screen.getByTestId("task-form-kind-bot"));
    fireEvent.click(screen.getByTestId("task-form-submit"));
    expect(screen.getByTestId("task-form-error").textContent).toBe(
      "请选择要绑定的 Bot 或工作流。",
    );
    expect(screen.getByTestId("task-form-modal")).toBeTruthy();

    fireEvent.keyDown(screen.getByTestId("task-form-modal"), { key: "Escape" });
    expect(screen.queryByTestId("task-form-modal")).toBeNull();
    expect(screen.queryByTestId("task-card")).toBeNull();
  });

  it("任务弹窗点击遮罩或其他区域不会自动关闭，已填内容保留，需显式取消或关闭", () => {
    render(<TaskBoard {...makeIpc()} />);
    fireEvent.click(screen.getByTestId("task-new-open"));
    fireEvent.change(screen.getByTestId("task-form-title"), {
      target: { value: "误触也不能丢的标题" },
    });
    fireEvent.change(screen.getByTestId("task-form-content"), {
      target: { value: "已经填写的任务内容" },
    });

    const overlay = screen.getByTestId("task-modal-overlay");
    fireEvent.mouseDown(overlay);
    fireEvent.pointerDown(overlay);
    fireEvent.click(overlay);

    expect(screen.getByTestId("task-form-modal")).toBeTruthy();
    expect((screen.getByTestId("task-form-title") as HTMLInputElement).value).toBe(
      "误触也不能丢的标题",
    );
    expect((screen.getByTestId("task-form-content") as HTMLTextAreaElement).value).toBe(
      "已经填写的任务内容",
    );

    fireEvent.click(screen.getByTestId("task-form-cancel"));
    expect(screen.queryByTestId("task-form-modal")).toBeNull();
    expect(screen.queryAllByTestId("task-card")).toHaveLength(0);
  });

  it("绑定对象缺失时仍保留既有绑定（选择其他选项后可切换），无可用选项时显示提示", async () => {
    const ipc = makeIpc();
    saveTasks([
      makeTask(
        {
          title: "遗留绑定",
          status: "queued",
          binding: { kind: "bot", id: "bot-removed", name: "已移除的旧助手" },
        },
        { id: "TASK-LEGACY" },
      ),
    ]);
    render(<TaskBoard {...ipc} />);
    fireEvent.click(screen.getByTestId("task-card-open"));
    fireEvent.click(screen.getByTestId("task-detail-edit"));
    await waitFor(() => {
      const select = screen.getByTestId("task-form-binding-select") as HTMLSelectElement;
      expect(Array.from(select.options).map((option) => option.textContent)).toContain(
        "信息架构助手",
      );
    });
    const select = screen.getByTestId("task-form-binding-select") as HTMLSelectElement;
    expect(Array.from(select.options).map((option) => option.textContent)).toContain(
      "已移除的旧助手",
    );
    fireEvent.click(screen.getByTestId("task-form-submit"));
    expect(screen.queryByTestId("task-form-modal")).toBeNull();
    expect(screen.getByTestId("task-detail-binding").textContent).toContain("已移除的旧助手");
  });

  it("可选项 IPC 全部失败时优雅降级：仍可创建不绑定任务", async () => {
    const failing = {
      botsIpc: { listBots: vi.fn(async () => Promise.reject(new Error("no bots"))) } as unknown as BotsIpc,
      workflowIpc: { list: vi.fn(async () => Promise.reject(new Error("no workflows"))) } as unknown as WorkflowIpc,
      workspacesIpc: { list: vi.fn(async () => Promise.reject(new Error("no workspaces"))) } as unknown as WorkspacesIpc,
    };
    render(<TaskBoard {...failing} />);
    await waitFor(() => {
      expect(failing.botsIpc.listBots).toHaveBeenCalled();
    });
    await waitFor(() => {
      expect(failing.workspacesIpc.list).toHaveBeenCalled();
    });
    fireEvent.click(screen.getByTestId("task-new-open"));
    expect((screen.getByTestId("task-form-project") as HTMLInputElement).value).toBe("默认工作区");
    fireEvent.click(screen.getByTestId("task-form-kind-workflow"));
    await waitFor(() => {
      expect(screen.getByText("暂无可选工作流")).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("task-form-kind-none"));
    fireEvent.change(screen.getByTestId("task-form-title"), { target: { value: "离线任务" } });
    fireEvent.click(screen.getByTestId("task-form-submit"));
    expect(screen.getByTestId("task-column-unscheduled").getAttribute("data-count")).toBe("1");
    expect(screen.getByTestId("task-detail-binding").textContent).toContain("未绑定");
  });
});

describe("TaskBoard 搜索与项目筛选", () => {
  it("按关键词与项目筛选卡片，计数/总量随结果更新，可一键清除", () => {
    saveTasks([
      makeTask({ title: "官网改版信息架构", project: "官网改版", status: "unscheduled" }, { id: "S-1" }),
      makeTask({ title: "用户反馈洞察", project: "增长实验", status: "queued" }, { id: "S-2" }),
      makeTask({ title: "官网性能优化", project: "官网改版", status: "in_progress" }, { id: "S-3" }),
    ]);
    render(<TaskBoard {...makeIpc()} />);

    expect(screen.getAllByTestId("task-card")).toHaveLength(3);
    fireEvent.change(screen.getByTestId("task-search"), { target: { value: "官网" } });
    expect(screen.getAllByTestId("task-card")).toHaveLength(2);
    expect(screen.getByTestId("task-total").textContent).toBe("显示 2 / 3 个任务");
    expect(screen.getByTestId("task-empty-queued").textContent).toContain("没有匹配的任务");

    fireEvent.click(screen.getByTestId("task-search-clear"));
    expect(screen.getAllByTestId("task-card")).toHaveLength(3);

    fireEvent.change(screen.getByTestId("task-project-filter"), {
      target: { value: "增长实验" },
    });
    expect(screen.getAllByTestId("task-card")).toHaveLength(1);
    expect(screen.getByTestId("task-total").textContent).toBe("显示 1 / 3 个任务");
    expect(screen.getByTestId("task-card").textContent).toContain("用户反馈洞察");

    fireEvent.click(screen.getByTestId("task-clear-filters"));
    expect(screen.getAllByTestId("task-card")).toHaveLength(3);
    expect(screen.getByTestId("task-total").textContent).toBe("共 3 个任务");
  });
});

describe("TaskBoard 持久化恢复", () => {
  it("重新挂载后从 localStorage 恢复卡片与状态", () => {
    saveTasks([
      makeTask({ title: "持久化任务", status: "in_progress", project: "桌面端" }, { id: "P-1" }),
    ]);
    const ipc = makeIpc();
    const first = render(<TaskBoard {...ipc} />);
    expect(screen.getByTestId("task-card").textContent).toContain("持久化任务");
    first.unmount();

    render(<TaskBoard {...ipc} />);
    expect(screen.getByTestId("task-column-in_progress").getAttribute("data-count")).toBe("1");
    expect(screen.getByTestId("task-card").getAttribute("data-task-id")).toBe("P-1");
  });

  it("损坏的本地载荷回退为空看板并写回合法结构", async () => {
    window.localStorage.setItem(TASK_BOARD_STORAGE_KEY, "{bad json");
    render(<TaskBoard {...makeIpc()} />);
    expect(screen.queryAllByTestId("task-card")).toHaveLength(0);
    await waitFor(() => {
      const raw = window.localStorage.getItem(TASK_BOARD_STORAGE_KEY);
      expect(raw).not.toBeNull();
      expect(JSON.parse(raw as string)).toEqual({ version: 1, tasks: [] });
    });
  });
});
