/**
 * M3-06 崩溃恢复体验（前端）集成测试：
 * - DoD2：失败/中断 run 的气泡提供「重试」（`run_retry`，仅终态；降级期禁用）；
 * - DoD3：`persist_degraded` → 发送入口禁用 + 在途 run「已中断（存储降级）」提示；
 *   降级横幅经共享健康总线联动（注入 + E2E 口径）。
 */
import type { AetherEvent } from "@aether/protocol";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { EventStore } from "./eventStore";
import { publishHealthState, resetHealthBusForTests } from "./healthBus";
import { t } from "./i18n";
import { SessionWorkbench } from "./SessionWorkbench";
import type {
  MessagesPageResult,
  PermissionMode,
  RuntimeInfo,
  SessionIpc,
  SessionStatus,
  SessionSummary,
} from "./session";

const SESSION = "01J8ZQ5R0N7W9Y8X6V4T2S0K1A";
const RUN_FAILED = "01J8ZQ5R0N7W9Y8X6V4T2S0K1R";
const RUN_CANCELLED = "01J8ZQ5R0N7W9Y8X6V4T2S0K1S";

let idCounter = 0;

function event(
  seq: number,
  type: string,
  payload: unknown,
  runId: string | null,
): AetherEvent {
  idCounter += 1;
  return {
    v: 1,
    id: `01J${String(idCounter).padStart(23, "0")}`,
    session_id: SESSION,
    run_id: runId,
    runtime_id: "mock",
    seq,
    ts: 1_700_000_000_000 + seq,
    type,
    payload,
  };
}

function runtime(): RuntimeInfo {
  return {
    id: "mock",
    name: "Mock",
    kind: "mock",
    version: "0.1.0",
    protocol: "1.0",
    capabilities: [],
    enabled: true,
    status: "ready",
    status_reason: null,
  };
}

function sessionSummary(status: SessionStatus): SessionSummary {
  return {
    id: SESSION,
    runtime_id: "mock",
    workspace_id: null,
    parent_session_id: null,
    title: "恢复会话",
    status,
    model: null,
    created_at: 1,
    updated_at: 1,
    closed_at: null,
  };
}

function emptyPage(): MessagesPageResult {
  return { session_id: SESSION, max_seq: null, events: [], messages: [], complete: true };
}

function fakeIpc(overrides: Partial<SessionIpc> = {}): SessionIpc {
  return {
    listRuntimes: vi.fn(async () => [runtime()]),
    searchSessions: vi.fn(async () => []),
    renameSession: vi.fn(async (sessionId: string, title: string) => ({
      session_id: sessionId,
      title,
      updated_at: 0,
    })),
    deleteSession: vi.fn(async (sessionId: string) => ({ session_id: sessionId, deleted: true })),
    listSessions: vi.fn(async () => [sessionSummary("idle")]),
    createSession: vi.fn(async () => sessionSummary("idle")),
    sendMessage: vi.fn(async () => ({
      session_id: SESSION,
      message_id: "01J8ZQ5R0N7W9Y8X6V4T2S0K1M",
      run_id: RUN_FAILED,
      queued: false,
      duplicate: false,
    })),
    interruptSession: vi.fn(async () => ({ session_id: SESSION, interrupted_run: null })),
    // M7-03/ADR-017：暂停/恢复命令面（本文件不消费；缺省替身保持接口完整）。
    pauseSession: vi.fn(),
    resumeSession: vi.fn(),
    disposeSession: vi.fn(async () => ({ session_id: SESSION, status: "completed" as SessionStatus })),
    messagesPage: vi.fn(async () => emptyPage()),
    retryRun: vi.fn(async () => ({
      session_id: SESSION,
      run_id: "01J8ZQ5R0N7W9Y8X6V4T2S0K2R",
      input_message_id: "01J8ZQ5R0N7W9Y8X6V4T2S0K1M",
      queued: false,
    })),
    // M6-01/ADR-014：权限模式命令面（本文件不消费；缺省替身保持接口完整）。
    setPermissionMode: vi.fn(async (sessionId: string, mode: PermissionMode) => ({
      session_id: sessionId,
      permission_mode: mode,
      previous_permission_mode: "workspace_write",
    })),
    ...overrides,
  };
}

const stores: EventStore[] = [];

function newStore(): EventStore {
  const store = new EventStore();
  stores.push(store);
  return store;
}

afterEach(() => {
  cleanup();
  for (const store of stores.splice(0)) {
    store.dispose();
  }
  resetHealthBusForTests();
  vi.restoreAllMocks();
});

async function renderWithFailedRun(
  ipc: SessionIpc,
  failure: { code: string; message: string } = {
    code: "run_interrupted",
    message: "核心重启中断",
  },
) {
  const store = newStore();
  render(<SessionWorkbench store={store} ipc={ipc} />);
  fireEvent.click(await screen.findByTestId("session-item"));
  await screen.findByTestId("composer-input");
  act(() => {
    store.ingest(event(1, "run.started", { run_id: RUN_FAILED }, RUN_FAILED));
    store.ingest(
      event(
        2,
        "run.failed",
        {
          run_id: RUN_FAILED,
          error: { ...failure, recoverable: true },
        },
        RUN_FAILED,
      ),
    );
    store.flush();
  });
  return store;
}

describe("M3-06 崩溃恢复体验（前端）", () => {
  it("M11-01：run.failed 的 RegionError 显示区域文案", async () => {
    await renderWithFailedRun(fakeIpc(), {
      code: "api_error",
      message:
        '{"type":"error","error":{"type":"RegionError","message":"This model is not available in your country"}}',
    });
    const outcome = await screen.findByTestId("run-outcome");
    expect(outcome.getAttribute("data-provider-kind")).toBe("region");
    expect(outcome.textContent).toContain(t("error.provider_kind.region.message"));
  });

  it("DoD2：失败 run 的气泡展示错误码与重试按钮；点击调用 run_retry", async () => {
    const retryRun = vi.fn(async () => ({
      session_id: SESSION,
      run_id: "01J8ZQ5R0N7W9Y8X6V4T2S0K2R",
      input_message_id: "01J8ZQ5R0N7W9Y8X6V4T2S0K1M",
      queued: false,
    }));
    const ipc = fakeIpc({ retryRun });
    await renderWithFailedRun(ipc);

    const outcome = await screen.findByTestId("run-outcome");
    expect(outcome.getAttribute("data-status")).toBe("failed");
    expect(outcome.textContent).toContain("运行失败：run_interrupted");
    const retry = screen.getByTestId("run-retry");
    expect(retry.getAttribute("data-run-id")).toBe(RUN_FAILED);
    expect((retry as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(retry);
    await waitFor(() => expect(retryRun).toHaveBeenCalledTimes(1));
    expect(retryRun).toHaveBeenCalledWith(RUN_FAILED);
  });

  it("DoD2：存储降级中断的 run 显示「已中断（存储降级）」+ 重试（降级期禁用）", async () => {
    const ipc = fakeIpc();
    const store = newStore();
    render(<SessionWorkbench store={store} ipc={ipc} />);
    fireEvent.click(await screen.findByTestId("session-item"));
    await screen.findByTestId("composer-input");
    act(() => {
      store.ingest(event(1, "run.started", { run_id: RUN_CANCELLED }, RUN_CANCELLED));
      store.ingest(
        event(
          2,
          "run.cancelled",
          { run_id: RUN_CANCELLED, reason: "persist_degraded" },
          RUN_CANCELLED,
        ),
      );
      store.flush();
    });
    const outcome = await screen.findByTestId("run-outcome");
    expect(outcome.getAttribute("data-status")).toBe("cancelled");
    expect(outcome.textContent).toContain("已中断（存储降级）");

    // 注入降级：发送入口禁用 + 提示；重试按钮禁用（修复后可用）。
    act(() => {
      publishHealthState({
        status: "degraded",
        report: {
          storage_state: "persist_degraded",
          write_queue_depth: 0,
          runtimes: null,
          ts: 1,
          degrade_trigger: "write_failure",
        },
        error: null,
        errorCode: null,
      });
    });
    await waitFor(() => {
      expect((screen.getByTestId("composer-send") as HTMLButtonElement).disabled).toBe(true);
    });
    expect((screen.getByTestId("composer-input") as HTMLTextAreaElement).disabled).toBe(true);
    expect(screen.getByTestId("composer-degraded-hint").textContent).toContain("存储降级");
    expect((screen.getByTestId("run-retry") as HTMLButtonElement).disabled).toBe(true);
  });

  it("DoD2：重试失败展示结构化错误（不崩溃）", async () => {
    const retryRun = vi.fn(async () => {
      throw { code: "invalid_value", message: "run 非终态（run_not_retryable）" };
    });
    const ipc = fakeIpc({ retryRun });
    await renderWithFailedRun(ipc);

    fireEvent.click(await screen.findByTestId("run-retry"));
    const error = await screen.findByTestId("workbench-error");
    expect(error.textContent).toContain("run_not_retryable");
  });

  it("DoD3：正常态发送入口可用（降级联动不误伤）", async () => {
    const ipc = fakeIpc();
    render(<SessionWorkbench store={newStore()} ipc={ipc} />);
    fireEvent.click(await screen.findByTestId("session-item"));
    await screen.findByTestId("composer-input");
    act(() => {
      publishHealthState({
        status: "normal",
        report: {
          storage_state: "normal",
          write_queue_depth: 0,
          runtimes: [],
          ts: 1,
        },
        error: null,
        errorCode: null,
      });
    });
    fireEvent.change(screen.getByTestId("composer-input"), { target: { value: "hi" } });
    await waitFor(() => {
      expect((screen.getByTestId("composer-send") as HTMLButtonElement).disabled).toBe(false);
    });
    expect(screen.queryByTestId("composer-degraded-hint")).toBeNull();
    expect(screen.queryByTestId("storage-backpressure-notice")).toBeNull();
  });

  // M3-06（UI-UX 锚点）：临时背压提示——L2 写队列高水位（scope=run）与适配器
  // 背压隔离（scope=adapter）区分；与 persist_degraded（只读）不混用。
  it("storage-backpressure-notice：L2（写队列 >4096）→ scope=run", async () => {
    const ipc = fakeIpc();
    render(<SessionWorkbench store={newStore()} ipc={ipc} />);
    fireEvent.click(await screen.findByTestId("session-item"));
    await screen.findByTestId("composer-input");
    act(() => {
      publishHealthState({
        status: "normal",
        report: {
          storage_state: "normal",
          write_queue_depth: 4_097,
          runtimes: [],
          ts: 1,
        },
        error: null,
        errorCode: null,
      });
    });
    const notice = await screen.findByTestId("storage-backpressure-notice");
    expect(notice.getAttribute("data-scope")).toBe("run");
    expect(notice.textContent).toContain("L2");
    // 临时背压只提示、不禁用发送（拒绝由核心准入执行；队列回落自动解除，
    // 与 persist_degraded 的发送禁用/修复+重启路径区分）。
    fireEvent.change(screen.getByTestId("composer-input"), { target: { value: "hi" } });
    expect((screen.getByTestId("composer-send") as HTMLButtonElement).disabled).toBe(false);
  });

  it("storage-backpressure-notice：适配器背压隔离 → scope=adapter", async () => {
    const ipc = fakeIpc();
    render(<SessionWorkbench store={newStore()} ipc={ipc} />);
    fireEvent.click(await screen.findByTestId("session-item"));
    await screen.findByTestId("composer-input");
    act(() => {
      publishHealthState({
        status: "normal",
        report: {
          storage_state: "normal",
          write_queue_depth: 10,
          runtimes: [
            { id: "mock", status: "degraded", status_reason: "storage_backpressure" },
          ],
          ts: 1,
        },
        error: null,
        errorCode: null,
      });
    });
    const notice = await screen.findByTestId("storage-backpressure-notice");
    expect(notice.getAttribute("data-scope")).toBe("adapter");
    expect(notice.textContent).toContain("storage_backpressure");
    expect(notice.textContent).toContain("mock");
  });
});
