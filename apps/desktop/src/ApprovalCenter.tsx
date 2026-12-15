/**
 * 全局待办审批中心（ADR-047 T4-4）。
 *
 * - 顶栏入口显示数字角标；后台工作流审批不弹模态框，统一进入侧滑抽屉；
 * - 按「工作流实例 > 节点名称」分组；新条目追加尾部，不抢占当前操作；
 * - 支持逐项允许/拒绝与同工作流批量允许。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
  APPROVAL_OPEN_EVENT,
  approvalsIpc as productionApprovalsIpc,
  type ApprovalList,
  type ApprovalTicketEntry,
  type ApprovalsIpc,
} from "./approvals";
import { describeIpcError } from "./startup";
import { t } from "./i18n";

export interface ApprovalCenterProps {
  ipc?: ApprovalsIpc;
  pollMs?: number;
}

interface RunGroup {
  workflow_run_id: string;
  workflow_name: string | null;
  nodes: Array<{ node_id: string; tickets: ApprovalTicketEntry[] }>;
}

function groupTickets(tickets: ApprovalTicketEntry[]): RunGroup[] {
  const runs = new Map<string, RunGroup>();
  // 新条目追加尾部：先按请求时间升序，再按首次出现顺序保留运行/节点分组；
  // 不做 id 字典序重排，避免新审批到达时把用户正在看的内容顶走。
  const ordered = [...tickets].sort((left, right) => left.requested_at - right.requested_at);
  for (const ticket of ordered) {
    const run = runs.get(ticket.workflow_run_id) ?? {
      workflow_run_id: ticket.workflow_run_id,
      workflow_name: ticket.workflow_name,
      nodes: [],
    };
    let node = run.nodes.find((entry) => entry.node_id === ticket.node_id);
    if (!node) {
      node = { node_id: ticket.node_id, tickets: [] };
      run.nodes.push(node);
    }
    node.tickets.push(ticket);
    runs.set(ticket.workflow_run_id, run);
  }
  return [...runs.values()];
}

export function ApprovalCenter({
  ipc = productionApprovalsIpc,
  pollMs = 3_000,
}: ApprovalCenterProps) {
  const [list, setList] = useState<ApprovalList>({
    tickets: [],
    count: 0,
    paused_runs: [],
  });
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [focusNonce, setFocusNonce] = useState(0);
  const focusedNonce = useRef(0);
  const drawerRef = useRef<HTMLElement | null>(null);

  const refresh = useCallback(async () => {
    try {
      const next = await ipc.listPending();
      setList(next);
      setError(null);
    } catch (failure) {
      // 审批中心是后台辅助面：轮询失败不打断主工作台。
      setError(describeIpcError(failure));
    }
  }, [ipc]);

  useEffect(() => {
    let active = true;
    const tick = () => {
      if (active) {
        void refresh();
      }
    };
    tick();
    const timer = window.setInterval(tick, pollMs);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [pollMs, refresh]);

  useEffect(() => {
    if (!open) {
      return undefined;
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open]);

  // Electron main 在系统通知被点击时派发；直接展开审批抽屉。
  useEffect(() => {
    const onOpen = () => setOpen(true);
    window.addEventListener(APPROVAL_OPEN_EVENT, onOpen);
    return () => window.removeEventListener(APPROVAL_OPEN_EVENT, onOpen);
  }, []);

  const groups = useMemo(() => groupTickets(list.tickets), [list.tickets]);

  // 决议后等列表重渲染完成，再把焦点交给下一条待办（或关闭按钮）。
  useEffect(() => {
    if (!open || focusNonce === 0 || focusedNonce.current === focusNonce) {
      return;
    }
    focusedNonce.current = focusNonce;
    const next =
      drawerRef.current?.querySelector<HTMLButtonElement>('[data-testid="approval-allow"]') ??
      drawerRef.current?.querySelector<HTMLButtonElement>('[data-testid="approval-center-close"]');
    next?.focus();
  }, [focusNonce, open, list.tickets]);

  const resolve = useCallback(
    async (ticketIds: string[], decision: "allow" | "deny") => {
      if (ticketIds.length === 0) {
        return;
      }
      setBusy(true);
      try {
        await ipc.resolve(ticketIds, decision);
        await refresh();
        setFocusNonce((value) => value + 1);
      } catch (failure) {
        setError(describeIpcError(failure));
        await refresh();
      } finally {
        setBusy(false);
      }
    },
    [ipc, refresh],
  );

  return (
    <>
      <button
        type="button"
        className="approval-center-trigger"
        data-testid="approval-center-trigger"
        data-count={list.count}
        aria-label={t("approval.title")}
        title={t("approval.title")}
        onClick={() => setOpen((value) => !value)}
      >
        {t("approval.badge")}
        <span className="approval-center-badge" data-testid="approval-center-badge">
          {list.count}
        </span>
      </button>

      <aside
        ref={drawerRef}
        className={open ? "approval-center-drawer open" : "approval-center-drawer"}
        data-testid="approval-center-drawer"
        data-open={String(open)}
        aria-hidden={!open}
      >
        <header className="approval-center-head">
          <h2>{t("approval.title")}</h2>
          <button
            type="button"
            className="approval-center-close"
            data-testid="approval-center-close"
            aria-label={t("app.action.close")}
            title={t("app.action.close")}
            onClick={() => setOpen(false)}
          >
            <svg viewBox="0 0 16 16" aria-hidden="true" className="icon-x">
              <path d="M4 4l8 8M12 4l-8 8" />
            </svg>
          </button>
        </header>
        <p className="settings-note">{t("approval.hint")}</p>
        {groups.length === 0 ? (
          <p data-testid="approval-center-empty">{t("approval.empty")}</p>
        ) : null}
        {groups.map((run) => {
          const runTicketIds = run.nodes.flatMap((node) =>
            node.tickets.map((ticket) => ticket.ticket_id),
          );
          return (
            <section
              key={run.workflow_run_id}
              className="approval-run"
              data-testid="approval-run"
              data-run-id={run.workflow_run_id}
            >
              <header className="approval-run-head">
                <strong>
                  {t("approval.workflow")}
                  {run.workflow_name ?? run.workflow_run_id}
                </strong>
                <button
                  type="button"
                  data-testid="approval-run-allow-all"
                  disabled={busy}
                  onClick={() => void resolve(runTicketIds, "allow")}
                >
                  {t("approval.allow_all_run")}
                </button>
              </header>
              {run.nodes.map((node) => (
                <div key={node.node_id} className="approval-node" data-testid="approval-node">
                  <div className="approval-node-head">
                    {t("approval.node")}
                    {node.node_id}
                  </div>
                  {node.tickets.map((ticket) => (
                    <article
                      key={ticket.ticket_id}
                      className="approval-ticket"
                      data-testid="approval-ticket"
                      data-ticket-id={ticket.ticket_id}
                      data-bot-id={ticket.bot_id ?? ""}
                    >
                      <div>
                        <code>
                          {ticket.resource}/{ticket.action}
                        </code>
                        {ticket.target ? <span> · {ticket.target}</span> : null}
                      </div>
                      {ticket.bot_id ? (
                        <div className="approval-ticket-bot" data-testid="approval-ticket-bot">
                          {t("approval.bot", { p0: ticket.bot_id })}
                        </div>
                      ) : null}
                      {ticket.canonical_target && ticket.canonical_target !== ticket.target ? (
                        <div className="approval-ticket-canonical">
                          {t("approval.canonical_target", { p0: ticket.canonical_target })}
                        </div>
                      ) : null}
                      <small>
                        {t("approval.waiting", {
                          p0: String(Math.max(0, Math.round(ticket.waiting_ms / 1000))),
                        })}
                      </small>
                      <div className="approval-ticket-actions">
                        <button
                          type="button"
                          data-testid="approval-allow"
                          disabled={busy}
                          onClick={() => void resolve([ticket.ticket_id], "allow")}
                        >
                          {t("approval.allow")}
                        </button>
                        <button
                          type="button"
                          data-testid="approval-deny"
                          disabled={busy}
                          onClick={() => void resolve([ticket.ticket_id], "deny")}
                        >
                          {t("approval.deny")}
                        </button>
                      </div>
                    </article>
                  ))}
                </div>
              ))}
            </section>
          );
        })}
        {error ? (
          <p className="settings-error" data-testid="approval-center-error" role="alert">
            {error}
          </p>
        ) : null}
      </aside>
    </>
  );
}
