/**
 * 任务列表（本地看板）领域模型。
 *
 * 任务数据仅保存在渲染进程 `localStorage`（与已归档会话 / 思考深度等 UI 状态同口径，
 * 不新增核心 IPC 命令或数据库迁移）。持久化结构带版本号；损坏或未知版本回退为空板。
 */
import { generateUlid } from "./ulid";

export const TASK_BOARD_STORAGE_KEY = "aether.ui.tasks.v1";
export const TASK_BOARD_SCHEMA_VERSION = 1;
export const TASK_BOARD_MAX_TASKS = 500;

export const TASK_STATUSES = ["unscheduled", "queued", "in_progress", "done"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number] | "failed";

export type TaskBindingKind = "bot" | "workflow";

export interface TaskBinding {
  kind: TaskBindingKind;
  id: string;
  name: string;
}

export interface TaskItem {
  id: string;
  title: string;
  content: string;
  project: string;
  startAt: string | null;
  endAt: string | null;
  binding: TaskBinding | null;
  status: TaskStatus;
  createdAt: number;
  updatedAt: number;
}

export interface TaskDraft {
  title: string;
  content: string;
  project: string;
  startAt: string | null;
  endAt: string | null;
  binding: TaskBinding | null;
  status: TaskStatus;
}

interface StoredTaskBoard {
  version: number;
  tasks: TaskItem[];
}

type StorageLike = Pick<Storage, "getItem" | "setItem">;

function defaultStorage(): StorageLike | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function isTaskStatus(value: unknown): value is TaskStatus {
  return value === "failed" || (typeof value === "string" && (TASK_STATUSES as readonly string[]).includes(value));
}

/** 下一阶段：未安排 → 待执行 → 进行中 → 已完成（已完成/已失败保持终态）。 */
export function nextTaskStatus(status: TaskStatus): TaskStatus {
  if (status === "failed") {
    return "failed";
  }
  const index = (TASK_STATUSES as readonly string[]).indexOf(status);
  const next = TASK_STATUSES[Math.min(index + 1, TASK_STATUSES.length - 1)];
  return next ?? "done";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseBinding(value: unknown): TaskBinding | null | undefined {
  if (value === null || value === undefined) {
    return null;
  }
  if (!isRecord(value)) {
    return undefined;
  }
  const { kind, id, name } = value;
  if (
    (kind !== "bot" && kind !== "workflow") ||
    typeof id !== "string" ||
    id.trim().length === 0 ||
    typeof name !== "string" ||
    name.trim().length === 0
  ) {
    return undefined;
  }
  return { kind, id, name };
}

function parseTask(value: unknown): TaskItem | null {
  if (!isRecord(value)) {
    return null;
  }
  const { id, title, content, project, startAt, endAt, status, createdAt, updatedAt } = value;
  if (
    typeof id !== "string" ||
    id.trim().length === 0 ||
    typeof title !== "string" ||
    title.trim().length === 0 ||
    typeof content !== "string" ||
    typeof project !== "string" ||
    !isTaskStatus(status) ||
    typeof createdAt !== "number" ||
    !Number.isFinite(createdAt) ||
    typeof updatedAt !== "number" ||
    !Number.isFinite(updatedAt)
  ) {
    return null;
  }
  if (startAt !== null && typeof startAt !== "string") {
    return null;
  }
  if (endAt !== null && typeof endAt !== "string") {
    return null;
  }
  const binding = parseBinding(value.binding);
  if (binding === undefined) {
    return null;
  }
  return {
    id,
    title,
    content,
    project,
    startAt: startAt ?? null,
    endAt: endAt ?? null,
    binding,
    status,
    createdAt,
    updatedAt,
  };
}

/** 解析持久化 JSON；任何结构损坏 → 空列表（不抛错）。 */
export function parseStoredTasks(raw: string | null): TaskItem[] {
  if (raw === null) {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!isRecord(parsed) || parsed.version !== TASK_BOARD_SCHEMA_VERSION || !Array.isArray(parsed.tasks)) {
    return [];
  }
  if (parsed.tasks.length > TASK_BOARD_MAX_TASKS) {
    return [];
  }
  const tasks: TaskItem[] = [];
  for (const entry of parsed.tasks) {
    const task = parseTask(entry);
    if (task !== null) {
      tasks.push(task);
    }
  }
  return tasks;
}

export function loadTasks(storage: StorageLike | null = defaultStorage()): TaskItem[] {
  if (storage === null) {
    return [];
  }
  try {
    return parseStoredTasks(storage.getItem(TASK_BOARD_STORAGE_KEY));
  } catch {
    return [];
  }
}

export function saveTasks(
  tasks: readonly TaskItem[],
  storage: StorageLike | null = defaultStorage(),
): boolean {
  if (storage === null) {
    return false;
  }
  try {
    const payload: StoredTaskBoard = {
      version: TASK_BOARD_SCHEMA_VERSION,
      tasks: tasks.slice(0, TASK_BOARD_MAX_TASKS).map((task) => ({ ...task })),
    };
    storage.setItem(TASK_BOARD_STORAGE_KEY, JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

/** 规范化表单草稿（去首尾空白；空字符串时间/项目回退为缺省）。 */
export function normalizeTaskDraft(draft: TaskDraft, defaultProject: string): TaskDraft {
  const project = draft.project.trim() || defaultProject;
  return {
    title: draft.title.trim(),
    content: draft.content.trim(),
    project,
    startAt: draft.startAt?.trim() || null,
    endAt: draft.endAt?.trim() || null,
    binding: draft.binding
      ? {
          kind: draft.binding.kind,
          id: draft.binding.id.trim(),
          name: draft.binding.name.trim(),
        }
      : null,
    status: isTaskStatus(draft.status) ? draft.status : "unscheduled",
  };
}

export function createTask(
  draft: TaskDraft,
  options: { now?: number; id?: string; defaultProject?: string } = {},
): TaskItem {
  const now = options.now ?? Date.now();
  const normalized = normalizeTaskDraft(draft, options.defaultProject ?? "");
  return {
    id: options.id ?? generateUlid(now),
    ...normalized,
    createdAt: now,
    updatedAt: now,
  };
}

export function updateTask(
  tasks: readonly TaskItem[],
  taskId: string,
  draft: TaskDraft,
  options: { now?: number; defaultProject?: string } = {},
): TaskItem[] {
  const index = tasks.findIndex((task) => task.id === taskId);
  const currentTask = index >= 0 ? tasks[index] : undefined;
  if (!currentTask) {
    return tasks as TaskItem[];
  }
  const now = options.now ?? Date.now();
  const normalized = normalizeTaskDraft(
    draft,
    currentTask.project || options.defaultProject || "",
  );
  return tasks.map((task, current) =>
    current === index
      ? {
          ...task,
          ...normalized,
          updatedAt: Math.max(now, task.updatedAt),
        }
      : task,
  );
}

/** 移动任务到指定状态（同列或不存在时原样返回，保持引用稳定）。 */
export function moveTask(
  tasks: readonly TaskItem[],
  taskId: string,
  status: TaskStatus,
  now: number = Date.now(),
): TaskItem[] {
  const target = tasks.find((task) => task.id === taskId);
  if (!target || target.status === status) {
    return tasks as TaskItem[];
  }
  return tasks.map((task) =>
    task.id === taskId ? { ...task, status, updatedAt: Math.max(now, task.updatedAt) } : task,
  );
}

export function deleteTask(tasks: readonly TaskItem[], taskId: string): TaskItem[] {
  const next = tasks.filter((task) => task.id !== taskId);
  return next.length === tasks.length ? (tasks as TaskItem[]) : next;
}

export function tasksForStatus(tasks: readonly TaskItem[], status: TaskStatus): TaskItem[] {
  return tasks.filter((task) => task.status === status);
}

/** 时间区间校验：两者均填写时结束不得早于开始。 */
export function isTaskTimeRangeValid(startAt: string | null, endAt: string | null): boolean {
  if (!startAt || !endAt) {
    return true;
  }
  const start = Date.parse(startAt);
  const end = Date.parse(endAt);
  if (!Number.isFinite(start) || !Number.isFinite(end)) {
    return true;
  }
  return end >= start;
}
