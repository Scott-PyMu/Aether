/**
 * ADR-047 T4-4：全局审批中心分组、批量允许与拒绝。
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ApprovalCenter } from "./ApprovalCenter";
import {
  APPROVAL_OPEN_EVENT,
  type ApprovalList,
  type ApprovalsIpc,
  type ApprovalTicketEntry,
} from "./approvals";

afterEach(() => cleanup());

function ticket(overrides: Partial<ApprovalTicketEntry> = {}): ApprovalTicketEntry {
  return {
    ticket_id: "01J00000000000000000000T01",
    request_id: "req-1",
    session_id: "01J00000000000000000000S01",
    workflow_run_id: "01J00000000000000000000R01",
    workflow_name: "发布检查",
    node_id: "node-a",
    bot_id: "01J00000000000000000000B01",
    resource: "exec",
    action: "execute",
    target: "cargo test",
    canonical_target: null,
    requested_at: 1,
    waiting_ms: 1500,
    ...overrides,
  };
}

function list(overrides: Partial<ApprovalList> = {}): ApprovalList {
  const tickets = [ticket()];
  return { tickets, count: tickets.length, paused_runs: [], ...overrides };
}

function fakeIpc(overrides: Partial<ApprovalsIpc> = {}): ApprovalsIpc {
  return {
    listPending: vi.fn(async () => list()),
    resolve: vi.fn(async () => ({ resolved: 1, missing: [] })),
    ...overrides,
  };
}

describe("ApprovalCenter", () => {
  it("shows badge and groups by workflow run > node", async () => {
    render(<ApprovalCenter ipc={fakeIpc()} pollMs={60_000} />);
    await waitFor(() =>
      expect(screen.getByTestId("approval-center-badge").textContent).toBe("1"),
    );
    fireEvent.click(screen.getByTestId("approval-center-trigger"));
    expect(screen.getByTestId("approval-center-drawer").dataset.open).toBe("true");
    expect(screen.getByTestId("approval-run").dataset.runId).toBe(
      "01J00000000000000000000R01",
    );
    expect(screen.getByTestId("approval-node").textContent).toContain("node-a");
    expect(screen.getByText(/cargo test/)).toBeTruthy();
    expect(screen.getByTestId("approval-ticket-bot").textContent).toContain(
      "01J00000000000000000000B01",
    );
  });

  it("resolves single tickets and all tickets in one run", async () => {
    const resolve = vi.fn(async () => ({ resolved: 1, missing: [] }));
    const second = ticket({
      ticket_id: "01J00000000000000000000T02",
      request_id: "req-2",
      node_id: "node-b",
    });
    const ipc = fakeIpc({
      resolve,
      listPending: vi.fn(async () => list({ tickets: [ticket(), second], count: 2 })),
    });
    render(<ApprovalCenter ipc={ipc} pollMs={60_000} />);
    fireEvent.click(await screen.findByTestId("approval-center-trigger"));

    const allowButtons = await screen.findAllByTestId("approval-allow");
    fireEvent.click(allowButtons[0]!);
    await waitFor(() => expect(resolve).toHaveBeenCalledWith([ticket().ticket_id], "allow"));
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getAllByTestId("approval-allow")[0]),
    );

    fireEvent.click(screen.getByTestId("approval-run-allow-all"));
    await waitFor(() =>
      expect(resolve).toHaveBeenCalledWith(
        [ticket().ticket_id, second.ticket_id],
        "allow",
      ),
    );
  });

  it("appends newer tickets to the tail without reordering groups", async () => {
    const older = ticket({
      ticket_id: "01J00000000000000000000T10",
      node_id: "node-a",
      requested_at: 100,
    });
    const newer = ticket({
      ticket_id: "01J00000000000000000000T11",
      node_id: "node-b",
      requested_at: 200,
    });
    const newest = ticket({
      ticket_id: "01J00000000000000000000T12",
      node_id: "node-c",
      requested_at: 300,
    });
    const ipc = fakeIpc({
      listPending: vi.fn(async () => list({ tickets: [newer, newest, older], count: 3 })),
    });
    render(<ApprovalCenter ipc={ipc} pollMs={60_000} />);
    fireEvent.click(await screen.findByTestId("approval-center-trigger"));
    const nodes = await screen.findAllByTestId("approval-node");
    expect(nodes.map((node) => node.textContent)).toEqual([
      expect.stringContaining("node-a"),
      expect.stringContaining("node-b"),
      expect.stringContaining("node-c"),
    ]);
  });

  it("opens the drawer when the OS notification dispatches the shell event", async () => {
    render(<ApprovalCenter ipc={fakeIpc()} pollMs={60_000} />);
    await screen.findByTestId("approval-center-trigger");
    expect(screen.getByTestId("approval-center-drawer").dataset.open).toBe("false");
    window.dispatchEvent(new Event(APPROVAL_OPEN_EVENT));
    await waitFor(() =>
      expect(screen.getByTestId("approval-center-drawer").dataset.open).toBe("true"),
    );
  });

  it("denies a ticket without blocking the queue", async () => {
    const resolve = vi.fn(async () => ({ resolved: 1, missing: [] }));
    render(<ApprovalCenter ipc={fakeIpc({ resolve })} pollMs={60_000} />);
    fireEvent.click(await screen.findByTestId("approval-center-trigger"));
    fireEvent.click(await screen.findByTestId("approval-deny"));
    await waitFor(() => expect(resolve).toHaveBeenCalledWith([ticket().ticket_id], "deny"));
  });

  it("merges business confirmations and resolves approve/rework via workflow IPC", async () => {
    const approvalId = "01J00000000000000000000A01";
    const approvalResolve = vi.fn(async () => ({ approval_id: approvalId, status: "approved" }));
    const listPending = vi.fn(async () => ({
      tickets: [],
      count: 1,
      paused_runs: [],
      business_count: 1,
      business_approvals: [
        {
          approval_id: approvalId,
          workflow_run_id: "01J00000000000000000000R01",
          workflow_id: "01J00000000000000000000W01",
          workflow_name: "周报流程",
          node_id: "check",
          node_title: "人工确认",
          status: "pending",
          version: 1,
          requested_at: 100,
          max_rework: 2,
          used_rework: 0,
          rework_targets: [{ id: "write", title: "写作 BOT" }],
        },
      ],
    }));
    render(
      <ApprovalCenter
        ipc={fakeIpc({ listPending })}
        workflowIpc={{ approvalResolve } as never}
        pollMs={60_000}
      />,
    );
    await waitFor(() =>
      expect(screen.getByTestId("approval-center-badge").textContent).toBe("1"),
    );
    fireEvent.click(screen.getByTestId("approval-center-trigger"));
    const card = await screen.findByTestId("approval-business-ticket");
    expect(card.textContent).toContain("周报流程");
    expect(card.textContent).toContain("人工确认");
    const note = screen.getByPlaceholderText("填写审批意见（打回必填）");
    fireEvent.change(note, { target: { value: "同意发布" } });
    fireEvent.click(screen.getByTestId(`approval-business-approve-${approvalId}`));
    await waitFor(() =>
      expect(approvalResolve).toHaveBeenCalledWith({
        approval_id: approvalId,
        expected_version: 1,
        decision: "approve",
        note: "同意发布",
      }),
    );
    fireEvent.change(note, { target: { value: "请补充数据" } });
    fireEvent.click(screen.getByTestId(`approval-business-rework-${approvalId}`));
    await waitFor(() =>
      expect(approvalResolve).toHaveBeenLastCalledWith({
        approval_id: approvalId,
        expected_version: 1,
        decision: "rework",
        note: "请补充数据",
        rework_target: "write",
      }),
    );
  });
});
