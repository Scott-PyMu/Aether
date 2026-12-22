/**
 * 后端任务看板 IPC 适配（设计 v1.1）：任务实体、版本冲突、入队与运行回写均由后端判定。
 */
import { client } from "@aether/protocol";

export type BoardTaskStatus =
  | "unscheduled"
  | "queued"
  | "in_progress"
  | "done"
  | "failed";

export interface BoardTaskBindingInput {
  kind: "bot" | "workflow";
  id: string;
  name: string;
  entry_node_id?: string | null;
}

export interface BoardTaskBackendItem {
  task_id: string;
  id?: string;
  title: string;
  content: string;
  project: string;
  start_at: string | null;
  end_at: string | null;
  binding_kind: "bot" | "workflow" | null;
  binding_id: string | null;
  binding_name: string | null;
  binding_entry_node_id?: string | null;
  status: BoardTaskStatus;
  version: number;
  enqueue_seq?: number;
  current_run_id?: string | null;
  last_run_id?: string | null;
  last_result?: string | null;
  failure_reason?: string | null;
  source?: string;
  external_id?: string | null;
  created_at: number;
  updated_at: number;
}

export interface BoardTaskSaveInput {
  task_id?: string;
  expected_version?: number;
  title: string;
  content: string;
  project: string;
  start_at?: string | null;
  end_at?: string | null;
  binding?: BoardTaskBindingInput | null;
  status?: BoardTaskStatus;
}

export interface BoardTaskMigrationInput {
  local_id: string;
  title: string;
  content: string;
  project: string;
  start_at?: string | null;
  end_at?: string | null;
  binding?: BoardTaskBindingInput | null;
  status: BoardTaskStatus;
  created_at: number;
  updated_at: number;
}

export interface BoardTaskMigrationResult {
  local_id: string;
  ok: boolean;
  task_id?: string;
  skipped?: boolean;
  error?: string;
}

export interface BoardTasksIpc {
  list(includeTerminal?: boolean): Promise<{ items: BoardTaskBackendItem[]; total: number }>;
  save(input: BoardTaskSaveInput): Promise<BoardTaskBackendItem>;
  move(taskId: string, expectedVersion: number, status: BoardTaskStatus): Promise<BoardTaskBackendItem>;
  remove(taskId: string): Promise<{ deleted: boolean; task_id?: string }>;
  migrate(tasks: BoardTaskMigrationInput[]): Promise<{ results: BoardTaskMigrationResult[] }>;
}

export const boardTasksIpc: BoardTasksIpc = {
  list: (includeTerminal = true) =>
    client.boardTaskList<{ items: BoardTaskBackendItem[]; total: number }>({
      include_terminal: includeTerminal,
    }),
  save: (input) =>
    client.boardTaskSave<BoardTaskBackendItem>({
      ...(input.task_id ? { task_id: input.task_id } : {}),
      ...(input.expected_version !== undefined
        ? { expected_version: input.expected_version }
        : {}),
      title: input.title,
      content: input.content,
      project: input.project,
      ...(input.start_at !== undefined ? { start_at: input.start_at } : {}),
      ...(input.end_at !== undefined ? { end_at: input.end_at } : {}),
      ...(input.binding !== undefined
        ? {
            binding: input.binding
              ? {
                  kind: input.binding.kind,
                  id: input.binding.id,
                  name: input.binding.name,
                  ...(input.binding.entry_node_id
                    ? { entry_node_id: input.binding.entry_node_id }
                    : {}),
                }
              : undefined,
          }
        : {}),
      ...(input.status ? { status: input.status } : {}),
    }),
  move: (taskId, expectedVersion, status) =>
    client.boardTaskMove<BoardTaskBackendItem>({
      task_id: taskId,
      expected_version: expectedVersion,
      status,
    }),
  remove: (taskId) =>
    client.boardTaskDelete<{ deleted: boolean; task_id?: string }>({ task_id: taskId }),
  migrate: (tasks) =>
    client.boardTaskMigrate<{ results: BoardTaskMigrationResult[] }>({
      tasks: tasks.map((task) => ({
        local_id: task.local_id,
        title: task.title,
        content: task.content,
        project: task.project,
        ...(task.start_at ? { start_at: task.start_at } : {}),
        ...(task.end_at ? { end_at: task.end_at } : {}),
        ...(task.binding
          ? {
              binding: {
                kind: task.binding.kind,
                id: task.binding.id,
                name: task.binding.name,
                ...(task.binding.entry_node_id
                  ? { entry_node_id: task.binding.entry_node_id }
                  : {}),
              },
            }
          : {}),
        status: task.status,
        created_at: task.created_at,
        updated_at: task.updated_at,
      })),
    }),
};
