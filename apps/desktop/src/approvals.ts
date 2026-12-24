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

export interface BusinessReworkTarget {
  id: string;
  title: string;
}

/** 新版显式工作流图的人工确认业务待办（与工具授权票据分离）。 */
export interface BusinessApprovalEntry {
  approval_id: string;
  workflow_run_id: string;
  workflow_id: string;
  workflow_name: string;
  node_id: string;
  node_title: string;
  status: string;
  version: number;
  requested_at: number;
  max_rework: number;
  used_rework: number;
  rework_targets: BusinessReworkTarget[];
  timeout_minutes?: number | null;
}

export interface ApprovalList {
  tickets: ApprovalTicketEntry[];
  count: number;
  paused_runs: PausedRunEntry[];
  business_approvals?: BusinessApprovalEntry[];
  business_count?: number;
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
