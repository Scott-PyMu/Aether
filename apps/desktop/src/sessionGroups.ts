/**
 * 会话列表分组（M3-12/ADR-011；UI-UX §2.2）。
 *
 * 固定组序：运行中（running/creating）→ 等待审批（waiting_permission）→
 * 失败（failed）→ 其他（idle/completed/cancelled）；组内按 `updated_at` 倒序；
 * 空组隐藏。锚点契约（UI-UX §7.3 冻结）：
 * - 分组容器：`data-testid="session-group"` + `data-group`（四组 id）；
 * - 分组标题：`data-testid="session-group-title"`；
 * - 既有锚点（`session-list` / `session-item` / `session-item-status` /
 *   `data-session-id` / `data-active`）不重命名。
 */
import type { SessionStatus, SessionSummary } from "./session";

/** 会话列表分组 id（`data-group` 取值；固定组序）。 */
export type SessionGroupId = "running" | "waiting_permission" | "failed" | "other";

/** 固定组序（UI-UX §2.2）。 */
export const SESSION_GROUP_ORDER: readonly SessionGroupId[] = [
  "running",
  "waiting_permission",
  "failed",
  "other",
];

/** 分组标题文案（断言不依赖文案；UI-UX §2.2）。 */
export const SESSION_GROUP_TITLES: Record<SessionGroupId, string> = {
  running: "app.common.running",
  waiting_permission: "app.common.awaiting_approval",
  failed: "app.common.failed",
  other: "session.group.other",
};

/** 会话状态 → 分组（running/creating 并入「运行中」）。 */
export function sessionGroupOf(status: SessionStatus): SessionGroupId {
  switch (status) {
    case "running":
    case "creating":
      return "running";
    case "waiting_permission":
      return "waiting_permission";
    case "failed":
      return "failed";
    default:
      return "other";
  }
}

/** 分组后的会话列表（固定组序；空组不渲染；组内 `updated_at` 倒序）。 */
export function groupSessions(
  sessions: readonly SessionSummary[],
): Array<{ group: SessionGroupId; sessions: SessionSummary[] }> {
  const buckets = new Map<SessionGroupId, SessionSummary[]>();
  for (const group of SESSION_GROUP_ORDER) {
    buckets.set(group, []);
  }
  for (const session of sessions) {
    buckets.get(sessionGroupOf(session.status))?.push(session);
  }
  return SESSION_GROUP_ORDER.map((group) => ({
    group,
    sessions: [...(buckets.get(group) ?? [])].sort(
      (left, right) => right.updated_at - left.updated_at,
    ),
  })).filter((entry) => entry.sessions.length > 0);
}

/** 工作流会话归属元数据（设计 v1.1 §7.1：锚点/节点子会话）。 */
export interface WorkflowSessionMeta {
  workflowId: string;
  runId: string;
  nodeId: string | null;
}

export function workflowSessionMeta(session: SessionSummary): WorkflowSessionMeta | null {
  const workflow = session.config?.aether?.workflow;
  if (
    !workflow ||
    typeof workflow.workflow_id !== "string" ||
    workflow.workflow_id.length === 0 ||
    typeof workflow.workflow_run_id !== "string" ||
    workflow.workflow_run_id.length === 0
  ) {
    return null;
  }
  return {
    workflowId: workflow.workflow_id,
    runId: workflow.workflow_run_id,
    nodeId: workflow.node_id ?? null,
  };
}

export interface WorkflowSessionRunGroup {
  runId: string;
  sessions: SessionSummary[];
}

export interface WorkflowSessionGroup {
  workflowId: string;
  runs: WorkflowSessionRunGroup[];
}

/**
 * 工作流会话按「工作流 → 运行」二级分组（设计 v1.1 §7.1）。
 * 工作流/运行按组内最近更新时间倒序，组内会话按更新时间倒序（锚点优先）。
 */
export function groupWorkflowSessions(
  sessions: readonly SessionSummary[],
): WorkflowSessionGroup[] {
  const workflows = new Map<
    string,
    { updatedAt: number; runs: Map<string, { updatedAt: number; sessions: SessionSummary[] }> }
  >();
  for (const session of sessions) {
    const meta = workflowSessionMeta(session);
    if (!meta) continue;
    let workflow = workflows.get(meta.workflowId);
    if (!workflow) {
      workflow = { updatedAt: session.updated_at, runs: new Map() };
      workflows.set(meta.workflowId, workflow);
    }
    workflow.updatedAt = Math.max(workflow.updatedAt, session.updated_at);
    let run = workflow.runs.get(meta.runId);
    if (!run) {
      run = { updatedAt: session.updated_at, sessions: [] };
      workflow.runs.set(meta.runId, run);
    }
    run.updatedAt = Math.max(run.updatedAt, session.updated_at);
    run.sessions.push(session);
  }
  return [...workflows.entries()]
    .sort((left, right) => right[1].updatedAt - left[1].updatedAt)
    .map(([workflowId, workflow]) => ({
      workflowId,
      runs: [...workflow.runs.entries()]
        .sort((left, right) => right[1].updatedAt - left[1].updatedAt)
        .map(([runId, run]) => ({
          runId,
          sessions: [...run.sessions].sort((left, right) => {
            const leftAnchor = left.parent_session_id ? 1 : 0;
            const rightAnchor = right.parent_session_id ? 1 : 0;
            return leftAnchor - rightAnchor || right.updated_at - left.updated_at;
          }),
        })),
    }));
}
