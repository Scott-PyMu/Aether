/**
 * 工作流编排 IPC 契约（M10-01/ADR-031；UI-UX S-14）。
 *
 * 覆盖：列表、JSON 定义读取/保存/导入、运行、运行视图/节点状态、取消、节点重试。
 * 无拖拽画布（UI-04 画布仍属 P4）。
 */
import { client } from "@aether/protocol";

export interface WorkflowSummary {
  workflow_id: string;
  name: string;
  description: string | null;
  version: number;
  enabled?: boolean;
  is_template: boolean;
  created_at: number;
  updated_at: number;
}

export interface WorkflowDetail extends WorkflowSummary {
  definition: unknown;
  definition_hash?: string;
}

export interface WorkflowRunSummary {
  workflow_run_id: string;
  workflow_id: string;
  session_id: string | null;
  status: "queued" | "running" | "succeeded" | "failed" | "cancelled" | "interrupted" | string;
  priority: number;
  source?: string;
  test_mode?: boolean;
  run_kind?: string;
  started_at: number;
  finished_at: number | null;
  error: string | null;
  definition_version?: number;
  definition_hash?: string | null;
}

export interface WorkflowNodeStatus {
  node_run_id: string;
  node_id: string;
  type: string;
  status: string;
  attempt: number;
  started_at: number | null;
  finished_at: number | null;
  session_id?: string | null;
  error: string | null;
  result_summary: string | null;
}

export interface WorkflowArtifactExportResult {
  saved: boolean;
  path: string;
  name: string;
  kind: string;
  size: number;
}

/** 产物桌面打开协议 URL（Electron main 拦截并导出到临时目录后交系统查看器）。 */
export function artifactOpenUrl(workflowRunId: string, artifactId: string): string {
  return `aether-artifact-open://preview/${encodeURIComponent(workflowRunId)}/${encodeURIComponent(artifactId)}`;
}

export interface WorkflowRunDetail extends WorkflowRunSummary {
  nodes?: WorkflowNodeStatus[];
}

export interface WorkflowListResult {
  items: WorkflowSummary[];
  total: number;
}

export interface WorkflowRunListResult {
  items: WorkflowRunSummary[];
  total: number;
}

export interface WorkflowIpc {
  list(): Promise<WorkflowListResult>;
  get(workflowId: string): Promise<WorkflowDetail>;
  create(input: {
    name: string;
    description?: string;
    definition: unknown;
    is_template?: boolean;
  }): Promise<WorkflowSummary>;
  update(input: {
    workflow_id: string;
    expected_version: number;
    name?: string;
    description?: string;
    definition?: unknown;
    is_template?: boolean;
  }): Promise<WorkflowDetail>;
  remove(workflowId: string, force?: boolean): Promise<{ deleted: boolean }>;
  importWorkflow(sourcePath: string, nameOverride?: string): Promise<WorkflowDetail>;
  run(input: {
    workflow_id: string;
    session_id: string;
    input?: unknown;
    priority?: number;
  }): Promise<{ workflow_run_id: string; status: string }>;
  runGet(workflowRunId: string, includeNodes?: boolean): Promise<WorkflowRunDetail>;
  runList(input: {
    workflow_id?: string;
    session_id?: string;
    status?: string;
    limit?: number;
    offset?: number;
  }): Promise<WorkflowRunListResult>;
  cancel(workflowRunId: string, reason?: string): Promise<{ status: string }>;
  runDelete?(workflowRunId: string): Promise<{ deleted: boolean }>;
  retryNode(
    workflowRunId: string,
    nodeId: string,
    resetDownstream?: boolean,
  ): Promise<{ node_run_id: string; attempt: number }>;
  testRun?(input: {
    workflow_id: string;
    expected_version?: number;
    entry_node_id?: string;
    workspace_id?: string;
    input?: unknown;
  }): Promise<{ workflow_run_id: string; status: string; test_mode?: boolean }>;
  approvalResolve?(input: {
    approval_id: string;
    expected_version: number;
    decision: "approve" | "reject" | "rework";
    note?: string;
    rework_target?: string;
  }): Promise<{ approval_id: string; status: string }>;
  runChanges?(workflowRunId: string): Promise<unknown>;
  runWorktree?(
    workflowRunId: string,
    action: "diff" | "merge" | "discard",
    note?: string,
  ): Promise<unknown>;
  /** 原生“另存为”路径选择（`ref_pick(save)`；取消返回 null）。 */
  pickSavePath?(defaultName?: string): Promise<string | null>;
  /** 目录选择（`ref_pick(directory)`；取消返回 null）。 */
  pickDirectoryPath?(): Promise<string | null>;
  /** 将受管产物导出到另存目标（文件或目录）。 */
  artifactExport?(input: {
    workflow_run_id: string;
    artifact_id: string;
    target_path: string;
  }): Promise<WorkflowArtifactExportResult>;
  /** 一句话编排真实模型规划调用（只返回规划 JSON，不执行工具）。 */
  plan?(input: { input: unknown }): Promise<{ proposal: unknown }>;
}

export const workflowIpc: WorkflowIpc = {
  list: () => client.workflowList<WorkflowListResult>({ limit: 200 }),
  get: (workflowId) =>
    client.workflowGet<WorkflowDetail>({ workflow_id: workflowId }),
  create: (input) => client.workflowCreate<WorkflowSummary>(input),
  update: (input) => client.workflowUpdate<WorkflowDetail>(input),
  remove: (workflowId, force) =>
    client.workflowDelete<{ deleted: boolean }>({ workflow_id: workflowId, force }),
  importWorkflow: (sourcePath, nameOverride) =>
    client.workflowImport<WorkflowDetail>({
      source_path: sourcePath,
      name_override: nameOverride,
    }),
  run: (input) =>
    client.workflowRun<{ workflow_run_id: string; status: string }>(input),
  runGet: (workflowRunId, includeNodes = true) =>
    client.workflowRunGet<WorkflowRunDetail>({
      workflow_run_id: workflowRunId,
      include_nodes: includeNodes,
    }),
  runList: (input) => client.workflowRunList<WorkflowRunListResult>(input),
  cancel: (workflowRunId, reason) =>
    client.workflowRunCancel<{ status: string }>({
      workflow_run_id: workflowRunId,
      reason,
    }),
  runDelete: (workflowRunId) =>
    client.workflowRunDelete<{ deleted: boolean }>({
      workflow_run_id: workflowRunId,
    }),
  retryNode: (workflowRunId, nodeId, resetDownstream = false) =>
    client.workflowNodeRetry<{ node_run_id: string; attempt: number }>({
      workflow_run_id: workflowRunId,
      node_id: nodeId,
      reset_downstream: resetDownstream,
    }),
  testRun: (input) =>
    client.workflowTestRun<{ workflow_run_id: string; status: string; test_mode?: boolean }>(input),
  approvalResolve: (input) =>
    client.workflowApprovalResolve<{ approval_id: string; status: string }>(input),
  runChanges: (workflowRunId) =>
    client.workflowRunChanges<unknown>({ workflow_run_id: workflowRunId }),
  runWorktree: (workflowRunId, action, note) =>
    client.workflowRunWorktree<unknown>({
      workflow_run_id: workflowRunId,
      action,
      ...(note ? { note } : {}),
    }),
  pickSavePath: async (defaultName) => {
    const result = await client.refPick<{ path: string | null }>({
      kind: "save",
      ...(defaultName ? { default_name: defaultName } : {}),
    });
    return result.path;
  },
  pickDirectoryPath: async () => {
    const result = await client.refPick<{ path: string | null }>({
      kind: "directory",
    });
    return result.path;
  },
  artifactExport: (input) =>
    client.workflowArtifactExport<WorkflowArtifactExportResult>(input),
  plan: (input) => client.workflowPlan<{ proposal: unknown }>(input),
};
