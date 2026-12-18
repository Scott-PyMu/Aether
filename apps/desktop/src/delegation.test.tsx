/**
 * ADR-047：Bot 首次派遣确认弹窗。
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DelegationConfirm } from "./DelegationConfirm";
import type { DelegationIpc, DelegationPendingEntry } from "./delegation";

afterEach(() => cleanup());

function entry(overrides: Partial<DelegationPendingEntry> = {}): DelegationPendingEntry {
  return {
    request_id: "01J00000000000000000000Q01",
    session_id: "01J00000000000000000000S01",
    bot_id: "01J00000000000000000000B01",
    bot_name: "审查 Bot",
    intent: "检查 auth.rs",
    waiting_ms: 1_000,
    ...overrides,
  };
}

function fakeIpc(overrides: Partial<DelegationIpc> = {}): DelegationIpc {
  return {
    listPending: vi.fn(async () => ({ items: [entry()], count: 1 })),
    confirm: vi.fn(async () => ({ allow: true })),
    ...overrides,
  };
}

describe("DelegationConfirm", () => {
  it("shows the first pending call and allows with remember", async () => {
    const ipc = fakeIpc();
    render(<DelegationConfirm ipc={ipc} pollMs={60_000} />);
    expect(await screen.findByTestId("delegation-confirm")).toBeTruthy();
    expect(screen.getByText(/审查 Bot/)).toBeTruthy();
    expect(screen.getByText(/检查 auth\.rs/)).toBeTruthy();

    fireEvent.click(screen.getByTestId("delegation-remember"));
    fireEvent.click(screen.getByTestId("delegation-allow"));
    await waitFor(() =>
      expect(ipc.confirm).toHaveBeenCalledWith(entry().request_id, true, true),
    );
  });

  it("denies without remember", async () => {
    const ipc = fakeIpc();
    render(<DelegationConfirm ipc={ipc} pollMs={60_000} />);
    fireEvent.click(await screen.findByTestId("delegation-deny"));
    await waitFor(() =>
      expect(ipc.confirm).toHaveBeenCalledWith(entry().request_id, false, false),
    );
  });

  it("renders nothing when the queue is empty", async () => {
    const ipc = fakeIpc({
      listPending: vi.fn(async () => ({ items: [], count: 0 })),
    });
    render(<DelegationConfirm ipc={ipc} pollMs={60_000} />);
    await waitFor(() => expect(ipc.listPending).toHaveBeenCalled());
    expect(screen.queryByTestId("delegation-confirm")).toBeNull();
  });
});
