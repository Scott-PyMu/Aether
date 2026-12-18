import { describe, expect, it, vi } from "vitest";

import { approvalNoticeFromList, createApprovalNotifier } from "./approvalNotify";

describe("approval notice mapping", () => {
  it("includes one workflow name and aggregates multiple runs", () => {
    expect(
      approvalNoticeFromList({
        count: 2,
        tickets: [
          { workflow_name: "发布检查", workflow_run_id: "run-1" },
          { workflow_name: "发布检查", workflow_run_id: "run-1" },
        ],
      }),
    ).toEqual({
      count: 2,
      title: "工作流「发布检查」有待审批",
      body: "有 2 项操作等待审批",
    });

    expect(
      approvalNoticeFromList({
        count: 3,
        tickets: [
          { workflow_name: "发布检查" },
          { workflow_name: "回归测试" },
          { workflow_run_id: "run-3" },
        ],
      }),
    ).toEqual({
      count: 3,
      title: "Aether：工作流待审批",
      body: "3 个工作流共 3 项操作等待审批",
    });

    expect(approvalNoticeFromList({ count: 0, tickets: [] })).toBeNull();
    expect(approvalNoticeFromList(null)).toBeNull();
  });
});

describe("approval OS notifier", () => {
  it("rate-limits to one notification per three-second window", () => {
    let now = 1_000;
    const show = vi.fn();
    const create = vi.fn(() => ({ show }));
    const notify = createApprovalNotifier({
      isFocused: () => false,
      create,
      open: vi.fn(),
      now: () => now,
    });

    notify(2);
    expect(create).toHaveBeenCalledTimes(1);
    expect(show).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenLastCalledWith(
      "Aether：待审批队列",
      "有 2 项操作等待审批",
      expect.any(Function),
    );

    now += 2_999;
    notify(3);
    expect(create).toHaveBeenCalledTimes(1);

    now += 1;
    notify(4);
    expect(create).toHaveBeenCalledTimes(2);
    expect(create).toHaveBeenLastCalledWith(
      "Aether：待审批队列",
      "有 4 项操作等待审批",
      expect.any(Function),
    );

    now += 3_000;
    notify({
      count: 1,
      title: "工作流「发布检查」有待审批",
      body: "有 1 项操作等待审批",
    });
    expect(create).toHaveBeenCalledTimes(3);
    expect(create).toHaveBeenLastCalledWith(
      "工作流「发布检查」有待审批",
      "有 1 项操作等待审批",
      expect.any(Function),
    );
  });

  it("ignores zero counts and focused windows, and opens on click", () => {
    let focused = false;
    let now = 10_000;
    const clicks: Array<() => void> = [];
    const show = vi.fn();
    const open = vi.fn();
    const create = vi.fn((_title: string, _body: string, click: () => void) => {
      clicks.push(click);
      return { show };
    });
    const notify = createApprovalNotifier({
      isFocused: () => focused,
      create,
      open,
      now: () => now,
    });

    notify(0);
    expect(create).not.toHaveBeenCalled();

    focused = true;
    notify(1);
    expect(create).not.toHaveBeenCalled();

    focused = false;
    now += 3_000;
    notify(1);
    expect(create).toHaveBeenCalledTimes(1);
    clicks[0]?.();
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("treats unsupported notifications as non-fatal", () => {
    let now = 0;
    const create = vi.fn(() => null);
    const notify = createApprovalNotifier({
      isFocused: () => false,
      create,
      open: vi.fn(),
      now: () => now,
    });
    notify(1);
    now += 5_000;
    notify(1);
    expect(create).toHaveBeenCalledTimes(2);
  });
});
