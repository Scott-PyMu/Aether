/**
 * 工作流全局审批中心 IPC 客户端（ADR-047 T4-4）。
 */
import { client } from "@aether/protocol";

/** main 进程在用户点击系统通知后派发的 shell-only DOM 事件。 */
export const APPROVAL_OPEN_EVENT = "aether:approval-open";

export interface ApprovalTicketEntry {
  ticket_id: string;
  request_id: string;
  session_id: string;
  workflow_run_id: string;
  workflow_name: string | null;
  node_id: string;
  bot_id: string | null;
  resource: string;
  action: string;
  target: string | null;
  canonical_target: string | null;
  requested_at: number;
  waiting_ms: number;
}

export interface PausedRunEntry {
  workflow_run_id: string;
  workflow_name: string | null;
  paused_nodes: number;
}

export interface ApprovalList {
  tickets: ApprovalTicketEntry[];
  count: number;
  paused_runs: PausedRunEntry[];
}

export interface ApprovalsIpc {
  listPending(workflowRunId?: string): Promise<ApprovalList>;
  resolve(ticketIds: string[], decision: "allow" | "deny"): Promise<{ resolved: number; missing: string[] }>;
}

export const approvalsIpc: ApprovalsIpc = {
  async listPending(workflowRunId) {
    return client.approvalListPending<ApprovalList>(
      workflowRunId ? { workflow_run_id: workflowRunId } : {},
    );
  },
  async resolve(ticketIds, decision) {
    return client.approvalResolve<{ resolved: number; missing: string[] }>({
      ticket_ids: ticketIds,
      decision,
    });
  },
};
