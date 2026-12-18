import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { MemoryWriteConfirm } from "./MemoryWriteConfirm";
import type { MemoryWriteIpc, MemoryWritePendingEntry } from "./memoryWrite";

afterEach(() => cleanup());

const entry: MemoryWritePendingEntry = {
  request_id: "01J00000000000000000000W01",
  session_id: "01J00000000000000000000S01",
  bot_id: "01J00000000000000000000B01",
  bot_name: "审查",
  tool: "memory.write",
  before: "## 偏好\n- 旧",
  after: "## 偏好\n- 新",
  base_hash: "h1",
  waiting_ms: 10,
};

function fakeIpc(overrides: Partial<MemoryWriteIpc> = {}): MemoryWriteIpc {
  let listed = false;
  return {
    listPending: vi.fn(async () => {
      if (listed) return { items: [], count: 0 };
      listed = true;
      return { items: [entry], count: 1 };
    }),
    confirm: vi.fn(async () => ({
      request_id: entry.request_id,
      allowed: true,
      conflict: false,
    })),
    undo: vi.fn(async () => ({ content: "", archive: "", bytes: 0, hash: "h0" })),
    ...overrides,
  };
}

describe("MemoryWriteConfirm（T4-3）", () => {
  it("展示 Diff；确认后提供撤销入口", async () => {
    const ipc = fakeIpc();
    render(<MemoryWriteConfirm sessionId={entry.session_id} ipc={ipc} pollMs={60_000} />);
    expect(await screen.findByTestId("memory-write-confirm")).toBeTruthy();
    expect(screen.getByText(/旧/)).toBeTruthy();
    expect(screen.getByText(/新/)).toBeTruthy();
    fireEvent.click(screen.getByTestId("memory-write-confirm-allow"));
    expect(ipc.confirm).toHaveBeenCalledWith(entry.request_id, true);
    fireEvent.click(await screen.findByTestId("memory-write-confirm-undo"));
    expect(ipc.undo).toHaveBeenCalledWith(entry.bot_id);
    expect(await screen.findByTestId("memory-write-confirm-notice")).toBeTruthy();
  });

  it("确认前哈希变化 → 冲突提示，不提供撤销", async () => {
    const ipc = fakeIpc({
      confirm: vi.fn(async () => ({
        request_id: entry.request_id,
        allowed: false,
        conflict: true,
        current: "changed",
        hash: "h2",
      })),
    });
    render(<MemoryWriteConfirm sessionId={entry.session_id} ipc={ipc} pollMs={60_000} />);
    await screen.findByTestId("memory-write-confirm");
    fireEvent.click(screen.getByTestId("memory-write-confirm-allow"));
    expect(await screen.findByTestId("memory-write-confirm-notice")).toBeTruthy();
    expect(await screen.findByTestId("memory-write-conflict-current")).toBeTruthy();
    expect(screen.queryByTestId("memory-write-confirm-undo")).toBeNull();
  });

  it("拒绝后不发撤销入口", async () => {
    const ipc = fakeIpc({
      confirm: vi.fn(async () => ({
        request_id: entry.request_id,
        allowed: false,
        conflict: false,
      })),
    });
    render(<MemoryWriteConfirm sessionId={entry.session_id} ipc={ipc} pollMs={60_000} />);
    await screen.findByTestId("memory-write-confirm");
    fireEvent.click(screen.getByTestId("memory-write-confirm-deny"));
    await screen.findByTestId("memory-write-confirm-notice");
    expect(screen.queryByTestId("memory-write-confirm-undo")).toBeNull();
  });
});
