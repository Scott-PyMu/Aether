/**
 * 任务列表（本地看板 · 四阶段 · 右侧详情）。
 *
 * - 状态列：未安排 / 待执行 / 进行中 / 已完成（卡片可拖拽到任意阶段，或点箭头推进下一阶段）；
 * - 卡片点击 → 最右侧详情面板（查看 / 编辑 / 阶段推进 / 删除确认）；
 * - 新建 / 编辑弹窗：任务内容、所属项目、开始/结束时间、绑定 Bot 或工作流、状态；
 * - Bot / 工作流 / 项目可选项来自既有 IPC（不可用时优雅降级为空选项）；
 * - 任务数据经 localStorage 持久化（见 `tasks.ts`），不新增核心命令。
 */
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
  type FormEvent as ReactFormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";

import { botsIpc as productionBotsIpc, type BotsIpc } from "./bots";
import {
  boardTasksIpc as productionBoardTasksIpc,
  type BoardTaskBackendItem,
  type BoardTaskStatus,
  type BoardTasksIpc,
} from "./boardTasks";
import { describeIpcError } from "./startup";
import { formatDate, t } from "./i18n";
import {
  createTask,
  deleteTask,
  isTaskTimeRangeValid,
  loadTasks,
  moveTask,
  nextTaskStatus,
  normalizeTaskDraft,
  saveTasks,
  TASK_STATUSES,
  updateTask,
  type TaskBinding,
  type TaskBindingKind,
  type TaskDraft,
  type TaskItem,
  type TaskStatus,
} from "./tasks";
import {
  workflowIpc as productionWorkflowIpc,
  type WorkflowIpc,
} from "./workflows";
import {
  workspacesIpc as productionWorkspacesIpc,
  type WorkspacesIpc,
} from "./workspace";

export interface TaskBoardProps {
  /** Bot 清单 IPC（缺省 = 生产实现；测试可注入替身）。 */
  botsIpc?: BotsIpc;
  /** 工作流清单 IPC（缺省 = 生产实现；测试可注入替身）。 */
  workflowIpc?: WorkflowIpc;
  /** 工作区 / 项目清单 IPC（缺省 = 生产实现；测试可注入替身）。 */
  workspacesIpc?: WorkspacesIpc;
  /** 后端任务看板 IPC；Electron 生产环境自动启用，测试可注入替身。 */
  boardTasksIpc?: BoardTasksIpc;
}

interface BoardTaskItem extends TaskItem {
  version?: number;
  backend?: boolean;
  currentRunId?: string | null;
  lastRunId?: string | null;
  lastResult?: string | null;
  failureReason?: string | null;
  pendingBindingName?: string | null;
}

function mapBackendTask(item: BoardTaskBackendItem): BoardTaskItem {
  const binding: TaskBinding | null =
    item.binding_kind && item.binding_id
      ? { kind: item.binding_kind, id: item.binding_id, name: item.binding_name ?? "" }
      : null;
  return {
    id: item.task_id || item.id || "",
    title: item.title,
    content: item.content,
    project: item.project,
    startAt: item.start_at ?? null,
    endAt: item.end_at ?? null,
    binding,
    status: item.status,
    createdAt: item.created_at,
    updatedAt: item.updated_at,
    version: item.version,
    backend: true,
    currentRunId: item.current_run_id ?? null,
    lastRunId: item.last_run_id ?? null,
    lastResult: item.last_result ?? null,
    failureReason: item.failure_reason ?? null,
    pendingBindingName:
      item.binding_kind === "workflow" && !item.binding_id
        ? (item.binding_name ?? null)
        : null,
  };
}

interface CatalogOption {
  id: string;
  name: string;
}

interface TaskCatalog {
  bots: CatalogOption[];
  workflows: CatalogOption[];
  projects: string[];
  loading: boolean;
}

type FormErrorField = "title" | "project" | "time" | "binding";

interface FormError {
  field: FormErrorField;
  message: string;
}

interface ModalState {
  mode: "create" | "edit";
  taskId?: string;
  initialStatus?: TaskStatus;
}

const STATUS_LABEL_KEYS: Record<TaskStatus, string> = {
  unscheduled: "task.status.unscheduled",
  queued: "task.status.queued",
  in_progress: "task.status.in_progress",
  done: "task.status.done",
  failed: "task.status.failed",
};

const EMPTY_CATALOG: TaskCatalog = {
  bots: [],
  workflows: [],
  projects: [],
  loading: true,
};

type IconName =
  | "plus"
  | "search"
  | "folder"
  | "bot"
  | "workflow"
  | "calendar"
  | "clock"
  | "arrowRight"
  | "chevronRight"
  | "x"
  | "edit"
  | "trash"
  | "check"
  | "grip"
  | "inbox";

function TaskIcon({ name, size = 18 }: { name: IconName; size?: number }) {
  const common = {
    width: size,
    height: size,
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.7,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    "aria-hidden": true,
    focusable: false,
  };
  switch (name) {
    case "plus":
      return (
        <svg {...common}>
          <path d="M12 5v14M5 12h14" />
        </svg>
      );
    case "search":
      return (
        <svg {...common}>
          <circle cx="11" cy="11" r="7" />
          <path d="M20 20l-4-4" />
        </svg>
      );
    case "folder":
      return (
        <svg {...common}>
          <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z" />
        </svg>
      );
    case "bot":
      return (
        <svg {...common}>
          <rect x="4" y="7" width="16" height="12" rx="4" />
          <path d="M12 3v4M9 13h.01M15 13h.01M9.5 16h5" />
        </svg>
      );
    case "workflow":
      return (
        <svg {...common}>
          <rect x="3" y="4" width="6.5" height="5" rx="1.6" />
          <rect x="14.5" y="15" width="6.5" height="5" rx="1.6" />
          <path d="M9.5 6.5h3.2a3 3 0 0 1 3 3V15" />
        </svg>
      );
    case "calendar":
      return (
        <svg {...common}>
          <rect x="3" y="5" width="18" height="16" rx="3" />
          <path d="M8 3v4M16 3v4M3 10h18" />
        </svg>
      );
    case "clock":
      return (
        <svg {...common}>
          <circle cx="12" cy="12" r="8.5" />
          <path d="M12 7.5V12l3 2" />
        </svg>
      );
    case "arrowRight":
      return (
        <svg {...common}>
          <path d="M5 12h14M13 6l6 6-6 6" />
        </svg>
      );
    case "chevronRight":
      return (
        <svg {...common}>
          <path d="M9 6l6 6-6 6" />
        </svg>
      );
    case "x":
      return (
        <svg {...common}>
          <path d="M6 6l12 12M18 6L6 18" />
        </svg>
      );
    case "edit":
      return (
        <svg {...common}>
          <path d="M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16v4z" />
          <path d="M13.5 6.5l4 4" />
        </svg>
      );
    case "trash":
      return (
        <svg {...common}>
          <path d="M4 7h16M9 7V4h6v3M7 7l1 13h8l1-13M10 11v5M14 11v5" />
        </svg>
      );
    case "check":
      return (
        <svg {...common}>
          <path d="M5 12.5l4.2 4L19 7" />
        </svg>
      );
    case "grip":
      return (
        <svg {...common} stroke="none" fill="currentColor">
          <circle cx="9" cy="6" r="1.15" />
          <circle cx="15" cy="6" r="1.15" />
          <circle cx="9" cy="12" r="1.15" />
          <circle cx="15" cy="12" r="1.15" />
          <circle cx="9" cy="18" r="1.15" />
          <circle cx="15" cy="18" r="1.15" />
        </svg>
      );
    case "inbox":
    default:
      return (
        <svg {...common}>
          <path d="M4 13l2.4-7h11.2L20 13v5a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-5z" />
          <path d="M4 13h5l1.5 2h3L15 13h5" />
        </svg>
      );
  }
}

function statusLabel(status: TaskStatus): string {
  return t(STATUS_LABEL_KEYS[status]);
}

function formatDateTime(value: string | null, full = false): string | null {
  if (!value) {
    return null;
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) {
    return value;
  }
  return full
    ? formatDate(parsed, {
        year: "numeric",
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      })
    : formatDate(parsed, {
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      });
}

function taskScheduleText(task: TaskItem): string {
  const start = formatDateTime(task.startAt);
  const end = formatDateTime(task.endAt);
  if (start && end) {
    return `${start} → ${end}`;
  }
  if (start) {
    return t("task.start_prefix", { p0: start });
  }
  if (end) {
    return t("task.end_prefix", { p0: end });
  }
  return t("task.time_unset");
}

function draftFromTask(task: TaskItem): TaskDraft {
  return {
    title: task.title,
    content: task.content,
    project: task.project,
    startAt: task.startAt,
    endAt: task.endAt,
    binding: task.binding ? { ...task.binding } : null,
    status: task.status,
  };
}

function emptyDraft(status: TaskStatus, defaultProject: string): TaskDraft {
  return {
    title: "",
    content: "",
    project: defaultProject,
    startAt: null,
    endAt: null,
    binding: null,
    status,
  };
}

export function TaskBoard({
  botsIpc = productionBotsIpc,
  workflowIpc = productionWorkflowIpc,
  workspacesIpc = productionWorkspacesIpc,
  boardTasksIpc,
}: TaskBoardProps) {
  const backendIpc: BoardTasksIpc | null =
    boardTasksIpc ??
    (typeof window !== "undefined" && window.aether ? productionBoardTasksIpc : null);
  const backendMode = backendIpc !== null;
  const [tasks, setTasks] = useState<BoardTaskItem[]>(() => loadTasks());
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [projectFilter, setProjectFilter] = useState("all");
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dragOverStatus, setDragOverStatus] = useState<TaskStatus | null>(null);
  const [modal, setModal] = useState<ModalState | null>(null);
  const [deleteConfirmId, setDeleteConfirmId] = useState<string | null>(null);
  const [catalog, setCatalog] = useState<TaskCatalog>(EMPTY_CATALOG);
  const [toast, setToast] = useState<{ id: number; text: string } | null>(null);
  const [liveMessage, setLiveMessage] = useState("");
  const toastTimer = useRef<number | null>(null);
  const dragEndTimer = useRef<number | null>(null);
  const suppressClick = useRef(false);
  const inspectorRef = useRef<HTMLElement | null>(null);

  // 持久化（首次挂载也写回一次规范化后的数据，损坏的载荷被修复为空板）。
  useEffect(() => {
    if (backendMode) {
      return;
    }
    saveTasks(tasks);
  }, [backendMode, tasks]);

  useEffect(() => {
    if (!backendIpc) {
      return undefined;
    }
    let active = true;
    const loadFromBackend = async () => {
      try {
        const local = loadTasks();
        if (local.length > 0) {
          const migration = await backendIpc.migrate(
            local.map((task) => ({
              local_id: task.id,
              title: task.title,
              content: task.content,
              project: task.project,
              start_at: task.startAt,
              end_at: task.endAt,
              binding: task.binding
                ? {
                    kind: task.binding.kind,
                    id: task.binding.id,
                    name: task.binding.name,
                  }
                : null,
              status: task.status as BoardTaskStatus,
              created_at: task.createdAt,
              updated_at: task.updatedAt,
            })),
          );
          const failed = new Set(
            migration.results.filter((item) => !item.ok).map((item) => item.local_id),
          );
          saveTasks(local.filter((task) => failed.has(task.id)));
        }
        const listed = await backendIpc.list(true);
        if (active) {
          setTasks(listed.items.map(mapBackendTask));
        }
      } catch (failure) {
        if (active) {
          setToast({ id: Date.now(), text: describeIpcError(failure) });
        }
      }
    };
    void loadFromBackend();
    return () => {
      active = false;
    };
  }, [backendIpc]);

  // 后端模式：定期刷新，运行结束由 daemon 回写状态与关联运行（含到期触发）。
  useEffect(() => {
    if (!backendIpc) {
      return undefined;
    }
    let active = true;
    const timer = window.setInterval(() => {
      void backendIpc
        .list(true)
        .then((listed) => {
          if (active) {
            setTasks(listed.items.map(mapBackendTask));
          }
        })
        .catch(() => {
          /* 轮询失败保留上一次状态 */
        });
    }, 1500);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [backendIpc]);

  useEffect(
    () => () => {
      if (toastTimer.current !== null) {
        window.clearTimeout(toastTimer.current);
      }
      if (dragEndTimer.current !== null) {
        window.clearTimeout(dragEndTimer.current);
      }
    },
    [],
  );

  // 绑定对象 / 项目可选项：来自既有 IPC；任一失败仅降级该数据源。
  useEffect(() => {
    let active = true;
    void Promise.allSettled([
      botsIpc.listBots(),
      workflowIpc.list(),
      workspacesIpc.list(),
    ]).then(([botsResult, workflowsResult, workspacesResult]) => {
      if (!active) {
        return;
      }
      setCatalog({
        loading: false,
        bots:
          botsResult.status === "fulfilled"
            ? botsResult.value.map((bot) => ({ id: bot.id, name: bot.name }))
            : [],
        workflows:
          workflowsResult.status === "fulfilled"
            ? workflowsResult.value.items.map((workflow) => ({
                id: workflow.workflow_id,
                name: workflow.name,
              }))
            : [],
        projects:
          workspacesResult.status === "fulfilled"
            ? workspacesResult.value.workspaces
                .map((workspace) => workspace.name.trim())
                .filter((name) => name.length > 0)
            : [],
      });
    });
    return () => {
      active = false;
    };
  }, [botsIpc, workflowIpc, workspacesIpc]);

  const announce = useCallback((message: string) => {
    setLiveMessage(message);
    setToast({ id: Date.now(), text: message });
    if (toastTimer.current !== null) {
      window.clearTimeout(toastTimer.current);
    }
    toastTimer.current = window.setTimeout(() => {
      setToast(null);
      toastTimer.current = null;
    }, 2800);
  }, []);

  const selectedTask = useMemo(
    () => (selectedId ? tasks.find((task) => task.id === selectedId) ?? null : null),
    [selectedId, tasks],
  );

  // 点击详情面板以外的任意区域自动收起（卡片与弹窗触发器除外；弹窗打开时不处理）。
  useEffect(() => {
    if (selectedTask === null || modal !== null) {
      return undefined;
    }
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) {
        return;
      }
      if (inspectorRef.current?.contains(target)) {
        return;
      }
      if (
        target instanceof Element &&
        target.closest(
          '[data-testid="task-card"], [data-testid="task-modal-overlay"], [data-testid="task-toast"]',
        )
      ) {
        return;
      }
      setSelectedId(null);
      setDeleteConfirmId(null);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [modal, selectedTask]);

  const projectOptions = useMemo(() => {
    const names: string[] = [];
    const seen = new Set<string>();
    for (const project of [...catalog.projects, ...tasks.map((task) => task.project)]) {
      const trimmed = project.trim();
      if (trimmed.length > 0 && !seen.has(trimmed)) {
        seen.add(trimmed);
        names.push(trimmed);
      }
    }
    return names;
  }, [catalog.projects, tasks]);

  const defaultProject = useMemo(() => {
    if (projectFilter !== "all") {
      return projectFilter;
    }
    return projectOptions[0] ?? t("workspace.default_label");
  }, [projectFilter, projectOptions]);

  const defaultProjectRef = useRef(defaultProject);
  defaultProjectRef.current = defaultProject;

  // 当前项目筛选在任务删除/改名后失效时回到“全部项目”，避免下拉显示空白。
  useEffect(() => {
    if (projectFilter !== "all" && !projectOptions.includes(projectFilter)) {
      setProjectFilter("all");
    }
  }, [projectFilter, projectOptions]);

  const normalizedQuery = query.trim().toLocaleLowerCase();
  const visibleTasks = useMemo(() => {
    return tasks.filter((task) => {
      if (projectFilter !== "all" && task.project !== projectFilter) {
        return false;
      }
      if (normalizedQuery.length === 0) {
        return true;
      }
      const haystack = [
        task.title,
        task.content,
        task.project,
        task.binding?.name ?? "",
        statusLabel(task.status),
      ]
        .join("\n")
        .toLocaleLowerCase();
      return haystack.includes(normalizedQuery);
    });
  }, [normalizedQuery, projectFilter, tasks]);

  const tasksByStatus = useMemo(() => {
    const grouped: Record<TaskStatus, BoardTaskItem[]> = {
      unscheduled: [],
      queued: [],
      in_progress: [],
      done: [],
      failed: [],
    };
    for (const task of visibleTasks) {
      grouped[task.status].push(task);
    }
    return grouped;
  }, [visibleTasks]);

  const displayStatuses: readonly TaskStatus[] = backendMode
    ? [...TASK_STATUSES, "failed"]
    : TASK_STATUSES;

  const filtersActive = normalizedQuery.length > 0 || projectFilter !== "all";
  const editingTask =
    modal?.mode === "edit" && modal.taskId
      ? tasks.find((task) => task.id === modal.taskId) ?? null
      : null;

  const notifyMoved = useCallback(
    (task: TaskItem, status: TaskStatus) => {
      announce(t("task.moved", { p0: task.title, p1: statusLabel(status) }));
    },
    [announce],
  );

  const changeTaskStatus = useCallback(
    (task: TaskItem, status: TaskStatus) => {
      if (task.status === status) {
        return;
      }
      if (backendIpc) {
        const version = (task as BoardTaskItem).version;
        if (version === undefined) {
          return;
        }
        void backendIpc
          .move(task.id, version, status as BoardTaskStatus)
          .then((saved) => {
            const mapped = mapBackendTask(saved);
            setTasks((previous) =>
              previous.map((item) => (item.id === task.id ? mapped : item)),
            );
            notifyMoved(task, status);
          })
          .catch((failure) => {
            setToast({ id: Date.now(), text: describeIpcError(failure) });
            void backendIpc
              .list(true)
              .then((listed) => setTasks(listed.items.map(mapBackendTask)))
              .catch(() => {});
          });
        return;
      }
      setTasks((previous) => moveTask(previous, task.id, status));
      notifyMoved(task, status);
    },
    [backendIpc, notifyMoved],
  );

  const advanceTask = useCallback(
    (task: TaskItem) => {
      const next = nextTaskStatus(task.status);
      if (next !== task.status) {
        changeTaskStatus(task, next);
      }
    },
    [changeTaskStatus],
  );

  const openCreate = useCallback((status: TaskStatus) => {
    setDeleteConfirmId(null);
    setModal({ mode: "create", initialStatus: status });
  }, []);

  const submitForm = useCallback(
    (draft: TaskDraft) => {
      if (backendIpc) {
        const normalized = normalizeTaskDraft(draft, defaultProjectRef.current);
        const binding = normalized.binding
          ? {
              kind: normalized.binding.kind,
              id: normalized.binding.id,
              name: normalized.binding.name,
            }
          : null;
        const request =
          modal?.mode === "edit" && modal.taskId
            ? backendIpc.save({
                task_id: modal.taskId,
                expected_version: editingTask?.version,
                title: normalized.title,
                content: normalized.content,
                project: normalized.project,
                start_at: normalized.startAt,
                end_at: normalized.endAt,
                binding,
                status: normalized.status as BoardTaskStatus,
              })
            : backendIpc.save({
                title: normalized.title,
                content: normalized.content,
                project: normalized.project,
                start_at: normalized.startAt,
                end_at: normalized.endAt,
                binding,
                status: normalized.status as BoardTaskStatus,
              });
        void request
          .then((saved) => {
            const mapped = mapBackendTask(saved);
            setTasks((previous) =>
              modal?.mode === "edit" && modal.taskId
                ? previous.map((item) => (item.id === modal.taskId ? mapped : item))
                : [...previous, mapped],
            );
            setSelectedId(mapped.id);
            announce(
              modal?.mode === "edit"
                ? t("task.updated", { p0: normalized.title })
                : t("task.created", { p0: normalized.title }),
            );
            setModal(null);
          })
          .catch((failure) => {
            setToast({ id: Date.now(), text: describeIpcError(failure) });
          });
        return;
      }
      if (modal?.mode === "edit" && modal.taskId) {
        setTasks((previous) =>
          updateTask(previous, modal.taskId as string, draft, {
            defaultProject: defaultProjectRef.current,
          }),
        );
        announce(t("task.updated", { p0: draft.title.trim() }));
      } else {
        const created = createTask(draft, {
          defaultProject: defaultProjectRef.current,
        });
        setTasks((previous) => [...previous, created]);
        setSelectedId(created.id);
        announce(t("task.created", { p0: created.title }));
      }
      setModal(null);
    },
    [announce, backendIpc, editingTask, modal],
  );

  const confirmDelete = useCallback(
    (task: TaskItem) => {
      if (backendIpc) {
        void backendIpc
          .remove(task.id)
          .then(() => {
            setTasks((previous) => deleteTask(previous, task.id));
            if (selectedId === task.id) {
              setSelectedId(null);
            }
            setDeleteConfirmId(null);
            announce(t("task.deleted", { p0: task.title }));
          })
          .catch((failure) => {
            setToast({ id: Date.now(), text: describeIpcError(failure) });
          });
        return;
      }
      setTasks((previous) => deleteTask(previous, task.id));
      if (selectedId === task.id) {
        setSelectedId(null);
      }
      setDeleteConfirmId(null);
      announce(t("task.deleted", { p0: task.title }));
    },
    [announce, backendIpc, selectedId],
  );

  const handleDragStart = useCallback(
    (event: ReactDragEvent<HTMLElement>, task: TaskItem) => {
      if (dragEndTimer.current !== null) {
        window.clearTimeout(dragEndTimer.current);
      }
      setDraggingId(task.id);
      suppressClick.current = true;
      if (event.dataTransfer) {
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData("text/plain", task.id);
      }
    },
    [],
  );

  const clearDragState = useCallback(() => {
    setDraggingId(null);
    setDragOverStatus(null);
    if (dragEndTimer.current !== null) {
      window.clearTimeout(dragEndTimer.current);
    }
    dragEndTimer.current = window.setTimeout(() => {
      suppressClick.current = false;
      dragEndTimer.current = null;
    }, 0);
  }, []);

  const handleDragOverColumn = useCallback(
    (event: ReactDragEvent<HTMLElement>, status: TaskStatus) => {
      if (!draggingId && !event.dataTransfer?.types?.includes("text/plain")) {
        return;
      }
      event.preventDefault();
      if (event.dataTransfer) {
        event.dataTransfer.dropEffect = "move";
      }
      setDragOverStatus((current) => (current === status ? current : status));
    },
    [draggingId],
  );

  const handleDropOnColumn = useCallback(
    (event: ReactDragEvent<HTMLElement>, status: TaskStatus) => {
      event.preventDefault();
      const taskId = event.dataTransfer?.getData("text/plain") || draggingId;
      clearDragState();
      if (!taskId) {
        return;
      }
      const task = tasks.find((candidate) => candidate.id === taskId);
      if (!task || task.status === status) {
        return;
      }
      changeTaskStatus(task, status);
    },
    [changeTaskStatus, clearDragState, draggingId, tasks],
  );

  const handleDragLeaveColumn = useCallback(
    (event: ReactDragEvent<HTMLElement>, status: TaskStatus) => {
      const next = event.relatedTarget as Node | null;
      if (next && next instanceof Node && event.currentTarget.contains(next)) {
        return;
      }
      setDragOverStatus((current) => (current === status ? null : current));
    },
    [],
  );

  const clearFilters = useCallback(() => {
    setQuery("");
    setProjectFilter("all");
  }, []);

  return (
    <section
      className="tb"
      data-testid="task-board"
      data-inspector-open={selectedTask !== null ? "true" : "false"}
      data-dragging={draggingId !== null ? "true" : "false"}
      aria-label={t("task.board_aria")}
      onKeyDown={(event) => {
        if (event.key === "Escape" && modal === null && selectedTask !== null) {
          event.stopPropagation();
          setSelectedId(null);
          setDeleteConfirmId(null);
        }
      }}
    >
      <header className="tb-header">
        <div className="tb-heading">
          <h1>{t("task.title")}</h1>
          <p>{t("task.subtitle")}</p>
        </div>
        <div className="tb-header-actions">
          <span className="tb-total" data-testid="task-total">
            {filtersActive
              ? t("task.filtered_total", { p0: visibleTasks.length, p1: tasks.length })
              : t("task.total", { p0: tasks.length })}
          </span>
          <button
            type="button"
            className="tb-btn tb-btn-primary tb-new-btn"
            data-testid="task-new-open"
            onClick={() => openCreate("unscheduled")}
          >
            <TaskIcon name="plus" size={17} />
            <span>{t("task.new")}</span>
          </button>
        </div>
      </header>

      <div className="tb-toolbar">
        <div className="tb-search">
          <TaskIcon name="search" size={16} />
          <input
            type="search"
            data-testid="task-search"
            aria-label={t("task.search_label")}
            placeholder={t("task.search_placeholder")}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          {query ? (
            <button
              type="button"
              className="tb-search-clear"
              data-testid="task-search-clear"
              aria-label={t("task.clear_search")}
              onClick={() => setQuery("")}
            >
              <TaskIcon name="x" size={14} />
            </button>
          ) : null}
        </div>
        <label className="tb-project-filter">
          <TaskIcon name="folder" size={15} />
          <select
            data-testid="task-project-filter"
            aria-label={t("task.project_filter")}
            value={projectFilter}
            onChange={(event) => setProjectFilter(event.target.value)}
          >
            <option value="all">{t("task.all_projects")}</option>
            {projectOptions.map((project) => (
              <option key={project} value={project}>
                {project}
              </option>
            ))}
          </select>
        </label>
        {filtersActive ? (
          <button
            type="button"
            className="tb-clear-filters"
            data-testid="task-clear-filters"
            onClick={clearFilters}
          >
            {t("task.clear_filters")}
          </button>
        ) : null}
      </div>

      <div className="tb-layout">
        <div className="tb-board-scroll">
          <div className="tb-columns">
            {displayStatuses.map((status) => {
              const label = statusLabel(status);
              const columnTasks = tasksByStatus[status];
              const dropTarget = draggingId !== null && dragOverStatus === status;
              return (
                <section
                  key={status}
                  className={`tb-column${dropTarget ? " is-drop-target" : ""}`}
                  data-status={status}
                  data-testid={`task-column-${status}`}
                  data-count={columnTasks.length}
                  aria-label={t("task.column_label", { p0: label, p1: columnTasks.length })}
                  onDragOver={(event) => handleDragOverColumn(event, status)}
                  onDragLeave={(event) => handleDragLeaveColumn(event, status)}
                  onDrop={(event) => handleDropOnColumn(event, status)}
                >
                  <header className="tb-column-head">
                    <div className="tb-column-title">
                      <span className="tb-status-dot" aria-hidden="true" />
                      <h2>{label}</h2>
                      <span className="tb-column-count" data-testid={`task-count-${status}`}>
                        {columnTasks.length}
                      </span>
                    </div>
                    <button
                      type="button"
                      className="tb-icon-btn tb-column-add"
                      data-testid={`task-add-${status}`}
                      aria-label={t("task.add_to_column", { p0: label })}
                      title={t("task.add_to_column", { p0: label })}
                      onClick={() => openCreate(status)}
                    >
                      <TaskIcon name="plus" size={17} />
                    </button>
                  </header>

                  <div className="tb-column-body">
                    {columnTasks.map((task) => {
                      const next = nextTaskStatus(task.status);
                      const canAdvance = next !== task.status;
                      const bindingKindLabel = task.binding
                        ? task.binding.kind === "bot"
                          ? t("task.binding_bot")
                          : t("task.binding_workflow")
                        : null;
                      return (
                        <article
                          key={task.id}
                          className={`tb-card${selectedId === task.id ? " is-selected" : ""}${
                            draggingId === task.id ? " is-dragging" : ""
                          }${canAdvance ? " has-advance" : ""}`}
                          data-testid="task-card"
                          data-task-id={task.id}
                          data-status={task.status}
                          data-selected={selectedId === task.id ? "true" : "false"}
                          draggable
                          onDragStart={(event) => handleDragStart(event, task)}
                          onDragEnd={clearDragState}
                        >
                          <button
                            type="button"
                            className="tb-card-open"
                            data-testid="task-card-open"
                            aria-label={t("task.card_aria", {
                              p0: task.title,
                              p1: statusLabel(task.status),
                            })}
                            onClick={() => {
                              if (suppressClick.current) {
                                return;
                              }
                              setDeleteConfirmId(null);
                              setSelectedId(task.id);
                            }}
                          >
                            <span className="tb-card-top">
                              <span className="tb-card-project" title={task.project}>
                                <TaskIcon name="folder" size={13} />
                                <span>{task.project || t("task.project_unset")}</span>
                              </span>
                              <span className="tb-card-grip" aria-hidden="true">
                                <TaskIcon name="grip" size={15} />
                              </span>
                            </span>
                            <span className="tb-card-title">{task.title}</span>
                            {task.content ? (
                              <span className="tb-card-excerpt">{task.content}</span>
                            ) : null}
                            {task.binding ? (
                              <span className="tb-card-binding" data-kind={task.binding.kind}>
                                <TaskIcon
                                  name={task.binding.kind === "bot" ? "bot" : "workflow"}
                                  size={14}
                                />
                                <span className="tb-card-binding-kind">{bindingKindLabel}</span>
                                <span className="tb-card-binding-name" title={task.binding.name}>
                                  {task.binding.name}
                                </span>
                              </span>
                            ) : task.pendingBindingName ? (
                              <span
                                className="tb-card-binding is-pending"
                                data-kind="workflow"
                                data-testid="task-card-pending-binding"
                              >
                                <TaskIcon name="workflow" size={14} />
                                <span className="tb-card-binding-kind">
                                  {t("task.pending_rebind")}
                                </span>
                                <span
                                  className="tb-card-binding-name"
                                  title={task.pendingBindingName}
                                >
                                  {task.pendingBindingName}
                                </span>
                              </span>
                            ) : null}
                            {task.failureReason ? (
                              <span
                                className="tb-card-failure"
                                data-testid="task-card-failure"
                                title={task.failureReason}
                              >
                                {task.failureReason}
                              </span>
                            ) : null}
                            <span className="tb-card-footer">
                              <span
                                className="tb-card-schedule"
                                data-empty={
                                  taskScheduleText(task) === t("task.time_unset")
                                    ? "true"
                                    : "false"
                                }
                              >
                                <TaskIcon name="clock" size={13} />
                                <span>{taskScheduleText(task)}</span>
                              </span>
                            </span>
                          </button>
                          {canAdvance ? (
                            <button
                              type="button"
                              className="tb-card-advance"
                              data-testid="task-card-advance"
                              aria-label={t("task.card_advance_aria", {
                                p0: task.title,
                                p1: statusLabel(next),
                              })}
                              title={t("task.move_to_next", { p0: statusLabel(next) })}
                              onClick={() => advanceTask(task)}
                            >
                              <TaskIcon name="arrowRight" size={15} />
                            </button>
                          ) : null}
                        </article>
                      );
                    })}

                    {columnTasks.length === 0 ? (
                      <div
                        className="tb-column-empty"
                        data-testid={`task-empty-${status}`}
                        data-filtered={filtersActive && tasks.length > 0 ? "true" : "false"}
                      >
                        <span className="tb-empty-icon" aria-hidden="true">
                          <TaskIcon name={filtersActive ? "search" : "inbox"} size={20} />
                        </span>
                        <span className="tb-empty-title">
                          {filtersActive && tasks.length > 0
                            ? t("task.filter_empty")
                            : t("task.column_empty")}
                        </span>
                        <span className="tb-empty-hint">
                          {filtersActive && tasks.length > 0
                            ? t("task.filter_empty_hint")
                            : t("task.column_empty_hint")}
                        </span>
                        {!filtersActive || tasks.length === 0 ? (
                          <button
                            type="button"
                            className="tb-empty-add"
                            data-testid={`task-empty-add-${status}`}
                            onClick={() => openCreate(status)}
                          >
                            <TaskIcon name="plus" size={14} />
                            <span>{t("task.add_short")}</span>
                          </button>
                        ) : null}
                      </div>
                    ) : null}

                    {dropTarget ? (
                      <div className="tb-drop-hint" aria-hidden="true">
                        {t("task.drop_hint", { p0: label })}
                      </div>
                    ) : null}
                  </div>
                </section>
              );
            })}
          </div>
        </div>

        {selectedTask ? (
          <aside
            key={selectedTask.id}
            ref={inspectorRef}
            className="tb-inspector"
            data-testid="task-detail"
            aria-label={t("task.details")}
          >
            <header className="tb-inspector-head">
              <span className="tb-inspector-eyebrow">{t("task.details")}</span>
              <button
                type="button"
                className="tb-icon-btn"
                data-testid="task-detail-close"
                aria-label={t("task.close_details")}
                title={t("task.close_details")}
                onClick={() => {
                  setSelectedId(null);
                  setDeleteConfirmId(null);
                }}
              >
                <TaskIcon name="x" size={17} />
              </button>
            </header>

            <div className="tb-inspector-body">
              <div className="tb-detail-status">
                <span
                  className="tb-status-pill"
                  data-status={selectedTask.status}
                  data-testid="task-detail-status"
                >
                  <span className="tb-status-dot" aria-hidden="true" />
                  {statusLabel(selectedTask.status)}
                </span>
                <span className="tb-detail-id" title={selectedTask.id}>
                  #{selectedTask.id.slice(-6).toUpperCase()}
                </span>
              </div>

              <h2 className="tb-detail-title" data-testid="task-detail-title">
                {selectedTask.title}
              </h2>
              <p className="tb-detail-content" data-testid="task-detail-content">
                {selectedTask.content || t("task.no_content")}
              </p>

              {selectedTask.status === "failed" ? (
                <div
                  className="tb-failed-panel"
                  data-testid="task-failed-panel"
                  role="alert"
                >
                  <p className="tb-failed-title">{t("task.failed_banner")}</p>
                  {selectedTask.failureReason ? (
                    <p className="tb-failed-reason" data-testid="task-failure-reason">
                      {t("task.failure_reason")}{t("wf.ui.task_board.i18n.1")}{selectedTask.failureReason}
                    </p>
                  ) : null}
                </div>
              ) : (
                <div className="tb-steps" role="group" aria-label={t("task.progress")}>
                  {TASK_STATUSES.map((step) => {
                    const currentStatus = selectedTask.status as (typeof TASK_STATUSES)[number];
                    const currentIndex = TASK_STATUSES.indexOf(currentStatus);
                    const stepIndex = TASK_STATUSES.indexOf(step);
                    const state =
                      step === selectedTask.status
                        ? "current"
                        : stepIndex < currentIndex
                          ? "complete"
                          : "upcoming";
                    return (
                      <button
                        key={step}
                        type="button"
                        className="tb-step"
                        data-state={state}
                        data-testid={`task-step-${step}`}
                        aria-current={state === "current" ? "step" : undefined}
                        aria-label={t("task.set_status_step", {
                          p0: statusLabel(step),
                        })}
                        onClick={() => changeTaskStatus(selectedTask, step)}
                      >
                        <span className="tb-step-mark" aria-hidden="true">
                          {state === "complete" ? <TaskIcon name="check" size={11} /> : null}
                        </span>
                        <span className="tb-step-label">{statusLabel(step)}</span>
                      </button>
                    );
                  })}
                </div>
              )}

              <dl className="tb-meta">
                <div className="tb-meta-row">
                  <dt>
                    <TaskIcon name="folder" size={15} />
                    {t("task.field_project")}
                  </dt>
                  <dd data-testid="task-detail-project">
                    {selectedTask.project || t("task.project_unset")}
                  </dd>
                </div>
                <div className="tb-meta-row">
                  <dt>
                    <TaskIcon
                      name={
                        selectedTask.binding?.kind === "workflow" ? "workflow" : "bot"
                      }
                      size={15}
                    />
                    {t("task.field_binding")}
                  </dt>
                  <dd data-testid="task-detail-binding">
                    {selectedTask.binding ? (
                      <span className="tb-binding-value" data-kind={selectedTask.binding.kind}>
                        <span className="tb-binding-kind">
                          {selectedTask.binding.kind === "bot"
                            ? t("task.binding_bot")
                            : t("task.binding_workflow")}
                        </span>
                        <span className="tb-binding-name">{selectedTask.binding.name}</span>
                      </span>
                    ) : selectedTask.pendingBindingName ? (
                      <span
                        className="tb-binding-value is-pending"
                        data-kind="workflow"
                        data-testid="task-detail-pending-binding"
                      >
                        <span className="tb-binding-kind">{t("task.pending_rebind")}</span>
                        <span className="tb-binding-name">{selectedTask.pendingBindingName}</span>
                        <span className="tb-muted">{t("task.binding_pending_hint")}</span>
                      </span>
                    ) : (
                      <span className="tb-muted">{t("task.unbound")}</span>
                    )}
                  </dd>
                </div>
                <div className="tb-meta-row">
                  <dt>
                    <TaskIcon name="calendar" size={15} />
                    {t("task.field_start")}
                  </dt>
                  <dd data-testid="task-detail-start">
                    {formatDateTime(selectedTask.startAt, true) ?? (
                      <span className="tb-muted">{t("task.not_set")}</span>
                    )}
                  </dd>
                </div>
                <div className="tb-meta-row">
                  <dt>
                    <TaskIcon name="clock" size={15} />
                    {t("task.field_end")}
                  </dt>
                  <dd data-testid="task-detail-end">
                    {formatDateTime(selectedTask.endAt, true) ?? (
                      <span className="tb-muted">{t("task.not_set")}</span>
                    )}
                  </dd>
                </div>
                {selectedTask.currentRunId || selectedTask.lastRunId ? (
                  <div className="tb-meta-row">
                    <dt>
                      <TaskIcon name="workflow" size={15} />
                      {selectedTask.currentRunId ? t("task.current_run") : t("task.last_run")}
                    </dt>
                    <dd data-testid="task-detail-run">
                      <code>{selectedTask.currentRunId ?? selectedTask.lastRunId}</code>
                    </dd>
                  </div>
                ) : null}
                {selectedTask.lastResult ? (
                  <div className="tb-meta-row">
                    <dt>
                      <TaskIcon name="check" size={15} />
                      {t("task.last_result")}
                    </dt>
                    <dd data-testid="task-detail-result">{selectedTask.lastResult}</dd>
                  </div>
                ) : null}
              </dl>

              <div className="tb-detail-timestamps">
                <span>
                  {t("task.created_at", {
                    p0: formatDateTime(new Date(selectedTask.createdAt).toISOString(), true),
                  })}
                </span>
                <span>
                  {t("task.updated_at", {
                    p0: formatDateTime(new Date(selectedTask.updatedAt).toISOString(), true),
                  })}
                </span>
              </div>
            </div>

            <footer className="tb-inspector-foot">
              {deleteConfirmId === selectedTask.id ? (
                <div
                  className="tb-delete-confirm"
                  data-testid="task-delete-confirm-box"
                  role="alertdialog"
                  aria-label={t("task.delete_confirm_title")}
                >
                  <p className="tb-delete-title">{t("task.delete_confirm_title")}</p>
                  <p className="tb-delete-body">{t("task.delete_confirm_body")}</p>
                  <div className="tb-delete-actions">
                    <button
                      type="button"
                      className="tb-btn"
                      data-testid="task-delete-cancel"
                      onClick={() => setDeleteConfirmId(null)}
                    >
                      {t("app.action.cancel")}
                    </button>
                    <button
                      type="button"
                      className="tb-btn tb-btn-danger-solid"
                      data-testid="task-delete-confirm"
                      onClick={() => confirmDelete(selectedTask)}
                    >
                      {t("app.action.confirm_delete")}
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  <div className="tb-inspector-primary">
                    {selectedTask.status !== "done" && selectedTask.status !== "failed" ? (
                      <button
                        type="button"
                        className="tb-btn tb-btn-primary tb-advance-btn"
                        data-testid="task-detail-advance"
                        onClick={() => advanceTask(selectedTask)}
                      >
                        <span>
                          {t("task.move_to_next", {
                            p0: statusLabel(nextTaskStatus(selectedTask.status)),
                          })}
                        </span>
                        <TaskIcon name="arrowRight" size={16} />
                      </button>
                    ) : selectedTask.status === "failed" ? (
                      <div
                        className="tb-done-banner tb-failed-banner"
                        data-testid="task-failed-banner"
                      >
                        <span className="tb-done-icon" aria-hidden="true">
                          <TaskIcon name="x" size={14} />
                        </span>
                        {t("task.failed_banner")}
                      </div>
                    ) : (
                      <div className="tb-done-banner" data-testid="task-done-banner">
                        <span className="tb-done-icon" aria-hidden="true">
                          <TaskIcon name="check" size={14} />
                        </span>
                        {t("task.completed_banner")}
                      </div>
                    )}
                    <button
                      type="button"
                      className="tb-btn"
                      data-testid="task-detail-edit"
                      onClick={() => setModal({ mode: "edit", taskId: selectedTask.id })}
                    >
                      <TaskIcon name="edit" size={15} />
                      <span>{t("app.action.edit")}</span>
                    </button>
                  </div>
                  <button
                    type="button"
                    className="tb-delete-link"
                    data-testid="task-detail-delete"
                    onClick={() => setDeleteConfirmId(selectedTask.id)}
                  >
                    <TaskIcon name="trash" size={14} />
                    <span>{t("app.action.delete")}</span>
                  </button>
                </>
              )}
            </footer>
          </aside>
        ) : null}
      </div>

      {modal !== null && (modal.mode === "create" || editingTask !== null) ? (
        <TaskFormModal
          key={modal.mode === "edit" ? `edit-${modal.taskId}` : `create-${modal.initialStatus}`}
          mode={modal.mode}
          initialDraft={
            modal.mode === "edit" && editingTask
              ? draftFromTask(editingTask)
              : emptyDraft(modal.initialStatus ?? "unscheduled", defaultProjectRef.current)
          }
          catalog={catalog}
          projectOptions={projectOptions}
          onCancel={() => setModal(null)}
          onSubmit={submitForm}
        />
      ) : null}

      {toast ? (
        <div key={toast.id} className="tb-toast" data-testid="task-toast" role="status">
          <span className="tb-toast-icon" aria-hidden="true">
            <TaskIcon name="check" size={14} />
          </span>
          <span>{toast.text}</span>
        </div>
      ) : null}
      <div className="tb-sr-only" aria-live="polite" data-testid="task-live-region">
        {liveMessage}
      </div>
    </section>
  );
}

interface TaskFormModalProps {
  mode: "create" | "edit";
  initialDraft: TaskDraft;
  catalog: TaskCatalog;
  projectOptions: readonly string[];
  onCancel: () => void;
  onSubmit: (draft: TaskDraft) => void;
}

function TaskFormModal({
  mode,
  initialDraft,
  catalog,
  projectOptions,
  onCancel,
  onSubmit,
}: TaskFormModalProps) {
  const formId = useId();
  const titleId = `${formId}-title`;
  const datalistId = `${formId}-projects`;
  const dialogRef = useRef<HTMLDivElement>(null);
  const titleRef = useRef<HTMLInputElement>(null);
  const projectRef = useRef<HTMLInputElement>(null);
  const bindingRef = useRef<HTMLSelectElement>(null);
  const startRef = useRef<HTMLInputElement>(null);

  const [title, setTitle] = useState(initialDraft.title);
  const [content, setContent] = useState(initialDraft.content);
  const [project, setProject] = useState(initialDraft.project);
  const [startAt, setStartAt] = useState(initialDraft.startAt ?? "");
  const [endAt, setEndAt] = useState(initialDraft.endAt ?? "");
  const [status, setStatus] = useState<TaskStatus>(initialDraft.status);
  const [bindingKind, setBindingKind] = useState<"none" | TaskBindingKind>(
    initialDraft.binding?.kind ?? "none",
  );
  const [bindingId, setBindingId] = useState(initialDraft.binding?.id ?? "");
  const [error, setError] = useState<FormError | null>(null);

  useEffect(() => {
    titleRef.current?.focus();
  }, []);

  const options =
    bindingKind === "bot"
      ? catalog.bots
      : bindingKind === "workflow"
        ? catalog.workflows
        : [];

  const legacyBinding =
    initialDraft.binding &&
    initialDraft.binding.kind === bindingKind &&
    bindingId === initialDraft.binding.id &&
    !options.some((option) => option.id === initialDraft.binding?.id)
      ? initialDraft.binding
      : null;

  const chooseKind = (kind: "none" | TaskBindingKind) => {
    setError((current) => (current?.field === "binding" ? null : current));
    if (kind === bindingKind) {
      return;
    }
    setBindingKind(kind);
    setBindingId("");
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onCancel();
      return;
    }
    if (event.key !== "Tab") {
      return;
    }
    const root = dialogRef.current;
    if (!root) {
      return;
    }
    const focusable = Array.from(
      root.querySelectorAll<HTMLElement>(
        'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ),
    );
    if (focusable.length === 0) {
      return;
    }
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (!first || !last) {
      return;
    }
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  const handleSubmit = (event: ReactFormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (title.trim().length === 0) {
      setError({ field: "title", message: t("task.error_title_required") });
      titleRef.current?.focus();
      return;
    }
    if (project.trim().length === 0) {
      setError({ field: "project", message: t("task.error_project_required") });
      projectRef.current?.focus();
      return;
    }
    const normalizedStart = startAt.trim() || null;
    const normalizedEnd = endAt.trim() || null;
    if (!isTaskTimeRangeValid(normalizedStart, normalizedEnd)) {
      setError({ field: "time", message: t("task.error_time_range") });
      startRef.current?.focus();
      return;
    }
    let binding: TaskBinding | null = null;
    if (bindingKind !== "none") {
      const selectedOption = options.find((option) => option.id === bindingId);
      if (selectedOption) {
        binding = { kind: bindingKind, id: selectedOption.id, name: selectedOption.name };
      } else if (legacyBinding) {
        binding = { ...legacyBinding };
      } else {
        setError({ field: "binding", message: t("task.error_binding_required") });
        bindingRef.current?.focus();
        return;
      }
    }
    setError(null);
    onSubmit({
      title,
      content,
      project,
      startAt: normalizedStart,
      endAt: normalizedEnd,
      binding,
      status,
    });
  };

  return (
    <div className="tb-modal-overlay" data-testid="task-modal-overlay">
      <div
        ref={dialogRef}
        className="tb-modal"
        data-testid="task-form-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onKeyDown={handleKeyDown}
      >
        <header className="tb-modal-head">
          <div>
            <h2 id={titleId}>{mode === "edit" ? t("task.edit_title") : t("task.new_title")}</h2>
            <p>{t("task.form_subtitle")}</p>
          </div>
          <button
            type="button"
            className="tb-icon-btn"
            data-testid="task-form-close"
            aria-label={t("app.action.close")}
            title={t("app.action.close")}
            onClick={onCancel}
          >
            <TaskIcon name="x" size={18} />
          </button>
        </header>

        <form className="tb-form" data-testid="task-form" noValidate onSubmit={handleSubmit}>
          <label className="tb-field">
            <span className="tb-field-label">{t("task.field_title")}</span>
            <input
              ref={titleRef}
              type="text"
              data-testid="task-form-title"
              placeholder={t("task.field_title_placeholder")}
              value={title}
              maxLength={160}
              aria-invalid={error?.field === "title" ? "true" : undefined}
              onChange={(event) => {
                setTitle(event.target.value);
                if (error?.field === "title") setError(null);
              }}
            />
            {error?.field === "title" ? (
              <span className="tb-field-error" data-testid="task-form-error" role="alert">
                {error.message}
              </span>
            ) : null}
          </label>

          <label className="tb-field">
            <span className="tb-field-label">{t("task.field_content")}</span>
            <textarea
              data-testid="task-form-content"
              rows={3}
              placeholder={t("task.field_content_placeholder")}
              value={content}
              maxLength={4000}
              onChange={(event) => setContent(event.target.value)}
            />
          </label>

          <div className="tb-form-grid">
            <label className="tb-field">
              <span className="tb-field-label">{t("task.field_project")}</span>
              <input
                ref={projectRef}
                type="text"
                data-testid="task-form-project"
                list={datalistId}
                placeholder={t("task.field_project_placeholder")}
                value={project}
                maxLength={120}
                aria-invalid={error?.field === "project" ? "true" : undefined}
                onChange={(event) => {
                  setProject(event.target.value);
                  if (error?.field === "project") setError(null);
                }}
              />
              <datalist id={datalistId}>
                {projectOptions.map((option) => (
                  <option key={option} value={option} />
                ))}
              </datalist>
              {error?.field === "project" ? (
                <span className="tb-field-error" data-testid="task-form-error" role="alert">
                  {error.message}
                </span>
              ) : null}
            </label>

            <label className="tb-field">
              <span className="tb-field-label">{t("task.field_status")}</span>
              <select
                data-testid="task-form-status"
                value={status}
                onChange={(event) => setStatus(event.target.value as TaskStatus)}
              >
                {TASK_STATUSES.map((candidate) => (
                  <option key={candidate} value={candidate}>
                    {statusLabel(candidate)}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <fieldset className="tb-field tb-binding-field">
            <legend className="tb-field-label">{t("task.field_binding")}</legend>
            <div
              className="tb-kind-toggle"
              role="radiogroup"
              aria-label={t("task.field_binding")}
            >
              {(
                [
                  ["none", "task.binding_none"],
                  ["bot", "task.binding_bot"],
                  ["workflow", "task.binding_workflow"],
                ] as const
              ).map(([kind, labelKey]) => (
                <button
                  key={kind}
                  type="button"
                  role="radio"
                  aria-checked={bindingKind === kind}
                  className={bindingKind === kind ? "is-active" : ""}
                  data-testid={`task-form-kind-${kind}`}
                  onClick={() => chooseKind(kind)}
                >
                  {kind === "bot" ? (
                    <TaskIcon name="bot" size={15} />
                  ) : kind === "workflow" ? (
                    <TaskIcon name="workflow" size={15} />
                  ) : null}
                  <span>{t(labelKey)}</span>
                </button>
              ))}
            </div>
            {bindingKind !== "none" ? (
              <>
                <select
                  ref={bindingRef}
                  data-testid="task-form-binding-select"
                  aria-label={
                    bindingKind === "bot" ? t("task.select_bot") : t("task.select_workflow")
                  }
                  value={bindingId}
                  aria-invalid={error?.field === "binding" ? "true" : undefined}
                  onChange={(event) => {
                    setBindingId(event.target.value);
                    if (error?.field === "binding") setError(null);
                  }}
                >
                  <option value="">{t("task.select_placeholder")}</option>
                  {legacyBinding ? (
                    <option value={legacyBinding.id}>{legacyBinding.name}</option>
                  ) : null}
                  {options.map((option) => (
                    <option key={option.id} value={option.id}>
                      {option.name}
                    </option>
                  ))}
                </select>
                {options.length === 0 && !legacyBinding ? (
                  <span className="tb-field-hint">
                    {catalog.loading
                      ? t("task.loading_options")
                      : bindingKind === "bot"
                        ? t("task.no_bots")
                        : t("task.no_workflows")}
                  </span>
                ) : null}
                {error?.field === "binding" ? (
                  <span className="tb-field-error" data-testid="task-form-error" role="alert">
                    {error.message}
                  </span>
                ) : null}
              </>
            ) : (
              <span className="tb-field-hint">{t("task.binding_hint")}</span>
            )}
          </fieldset>

          <div className="tb-form-grid">
            <label className="tb-field">
              <span className="tb-field-label">{t("task.field_start")}</span>
              <input
                ref={startRef}
                type="datetime-local"
                data-testid="task-form-start"
                value={startAt}
                aria-invalid={error?.field === "time" ? "true" : undefined}
                onChange={(event) => {
                  setStartAt(event.target.value);
                  if (error?.field === "time") setError(null);
                }}
              />
            </label>
            <label className="tb-field">
              <span className="tb-field-label">{t("task.field_end")}</span>
              <input
                type="datetime-local"
                data-testid="task-form-end"
                value={endAt}
                aria-invalid={error?.field === "time" ? "true" : undefined}
                onChange={(event) => {
                  setEndAt(event.target.value);
                  if (error?.field === "time") setError(null);
                }}
              />
            </label>
          </div>
          {error?.field === "time" ? (
            <p className="tb-field-error tb-form-error" data-testid="task-form-error" role="alert">
              {error.message}
            </p>
          ) : (
            <p className="tb-field-hint tb-form-hint">{t("task.form_hint_time")}</p>
          )}

          <footer className="tb-form-actions">
            <button
              type="button"
              className="tb-btn"
              data-testid="task-form-cancel"
              onClick={onCancel}
            >
              {t("app.action.cancel")}
            </button>
            <button
              type="submit"
              className="tb-btn tb-btn-primary"
              data-testid="task-form-submit"
            >
              {mode === "edit" ? t("task.save_changes") : t("task.create")}
            </button>
          </footer>
        </form>
      </div>
    </div>
  );
}
