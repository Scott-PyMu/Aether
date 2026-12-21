import { describe, expect, it } from "vitest";

import {
  createTask,
  deleteTask,
  isTaskTimeRangeValid,
  loadTasks,
  moveTask,
  nextTaskStatus,
  parseStoredTasks,
  saveTasks,
  TASK_BOARD_SCHEMA_VERSION,
  TASK_BOARD_STORAGE_KEY,
  updateTask,
  type TaskDraft,
  type TaskItem,
} from "./tasks";

const BASE_DRAFT: TaskDraft = {
  title: "  发布检查  ",
  content: " 核对版本与安装包 ",
  project: " 桌面端 ",
  startAt: "2026-12-19T09:00",
  endAt: "2026-12-19T18:00",
  binding: { kind: "bot", id: "bot-1", name: " 发布助手 " },
  status: "queued",
};

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
    dump: () => map,
  };
}

describe("tasks 数据模型", () => {
  it("createTask 规范化字段并使用注入时钟/ID", () => {
    const task = createTask(BASE_DRAFT, { now: 1000, id: "T1", defaultProject: "默认工作区" });
    expect(task).toMatchObject({
      id: "T1",
      title: "发布检查",
      content: "核对版本与安装包",
      project: "桌面端",
      binding: { kind: "bot", id: "bot-1", name: "发布助手" },
      status: "queued",
      createdAt: 1000,
      updatedAt: 1000,
    });
  });

  it("空项目回退默认项目；空时间归一为 null", () => {
    const task = createTask(
      {
        ...BASE_DRAFT,
        project: "   ",
        startAt: " ",
        endAt: "",
        binding: null,
      },
      { now: 2000, defaultProject: "默认工作区" },
    );
    expect(task.project).toBe("默认工作区");
    expect(task.startAt).toBeNull();
    expect(task.endAt).toBeNull();
    expect(task.binding).toBeNull();
  });

  it("nextTaskStatus 按 未安排→待执行→进行中→已完成 推进并停留在已完成", () => {
    expect(nextTaskStatus("unscheduled")).toBe("queued");
    expect(nextTaskStatus("queued")).toBe("in_progress");
    expect(nextTaskStatus("in_progress")).toBe("done");
    expect(nextTaskStatus("done")).toBe("done");
  });

  it("moveTask / updateTask / deleteTask 保持不可变更新与引用稳定", () => {
    const first = createTask(BASE_DRAFT, { now: 1000, id: "A", defaultProject: "p" });
    const second = createTask(
      { ...BASE_DRAFT, title: "第二个任务", status: "unscheduled" },
      { now: 1100, id: "B", defaultProject: "p" },
    );
    const tasks: TaskItem[] = [first, second];

    expect(moveTask(tasks, "A", "queued")).toBe(tasks);
    expect(moveTask(tasks, "missing", "done")).toBe(tasks);
    const moved = moveTask(tasks, "A", "in_progress", 1500);
    expect(moved).not.toBe(tasks);
    expect(moved[0]).toMatchObject({ status: "in_progress", updatedAt: 1500 });
    expect(tasks[0]?.status).toBe("queued");

    const updated = updateTask(
      tasks,
      "A",
      { ...BASE_DRAFT, title: "更新后的标题", status: "done", binding: null },
      { now: 2000, defaultProject: "p" },
    );
    expect(updated[0]).toMatchObject({
      title: "更新后的标题",
      status: "done",
      binding: null,
      createdAt: 1000,
      updatedAt: 2000,
    });
    expect(updateTask(tasks, "missing", BASE_DRAFT)).toBe(tasks);

    const removed = deleteTask(tasks, "A");
    expect(removed.map((task) => task.id)).toEqual(["B"]);
    expect(deleteTask(tasks, "missing")).toBe(tasks);
  });

  it("时间区间校验：仅两者均填写且可解析时比较", () => {
    expect(isTaskTimeRangeValid(null, "2026-12-19T10:00")).toBe(true);
    expect(isTaskTimeRangeValid("2026-12-19T10:00", null)).toBe(true);
    expect(isTaskTimeRangeValid("not-a-date", "2026-12-19T10:00")).toBe(true);
    expect(isTaskTimeRangeValid("2026-12-19T10:00", "2026-12-19T09:00")).toBe(false);
    expect(isTaskTimeRangeValid("2026-12-19T09:00", "2026-12-19T09:00")).toBe(true);
    expect(isTaskTimeRangeValid("2026-12-19T09:00", "2026-12-19T10:00")).toBe(true);
  });
});

describe("tasks 本地持久化", () => {
  it("saveTasks / loadTasks 往返，损坏或未知版本回退空列表", () => {
    const storage = memoryStorage();
    const task = createTask(BASE_DRAFT, { now: 1000, id: "A", defaultProject: "p" });
    expect(saveTasks([task], storage)).toBe(true);
    expect(loadTasks(storage)).toEqual([task]);

    const raw = storage.getItem(TASK_BOARD_STORAGE_KEY);
    expect(raw).not.toBeNull();

    storage.setItem(TASK_BOARD_STORAGE_KEY, "{broken");
    expect(loadTasks(storage)).toEqual([]);

    storage.setItem(
      TASK_BOARD_STORAGE_KEY,
      JSON.stringify({ version: TASK_BOARD_SCHEMA_VERSION + 1, tasks: [task] }),
    );
    expect(loadTasks(storage)).toEqual([]);

    expect(
      parseStoredTasks(
        JSON.stringify({
          version: TASK_BOARD_SCHEMA_VERSION,
          tasks: [task, { id: "bad" }, { ...task, id: "C", status: "unknown" }],
        }),
      ),
    ).toEqual([task]);
  });

  it("storage 抛错时安全降级", () => {
    const throwing = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("quota");
      },
    };
    expect(loadTasks(throwing)).toEqual([]);
    expect(saveTasks([], throwing)).toBe(false);
  });
});
