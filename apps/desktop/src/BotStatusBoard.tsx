/**
 * ADR-047 T4-2：Bot 工作台。
 *
 * - 右区独立列 `BotSidebarList`：列出各个 Bot 的工作状态（左侧栏仍展示工作区/会话）；
 * - 右区主面板 `BotProcessPanel`：展示选中 Bot 的各执行模块（会话/子任务）的过程与进展，
 *   进程步骤来自 EventStore 实时投影与 `messages_page` 历史消息。
 */
import { useEffect, useId, useMemo, useState } from "react";

import { BotAvatar } from "./BotAvatar";
import type { BotEntry } from "./bots";
import type { EventStore } from "./eventStore";
import { formatTime, t } from "./i18n";
import { projectSession } from "./sessionProjection";
import {
  SESSION_STATUS_LABELS,
  sessionIpc,
  type MessageRow,
  type SessionIpc,
  type SessionStatus,
  type SessionSummary,
} from "./session";
import { useSessionEvents } from "./useSessionEvents";

export type BotWorkState =
  | "working"
  | "waiting_permission"
  | "paused"
  | "starting"
  | "idle"
  | "unavailable";

export interface BotRow {
  bot: BotEntry;
  active: SessionSummary[];
  current: SessionSummary | null;
  state: BotWorkState;
}

const ACTIVE_STATUS_RANK: Record<string, number> = {
  waiting_permission: 5,
  running: 4,
  paused: 3,
  creating: 2,
};

const STATE_RANK: Record<BotWorkState, number> = {
  waiting_permission: 6,
  working: 5,
  paused: 4,
  starting: 3,
  idle: 2,
  unavailable: 1,
};

const MODULE_STATUS_RANK: Record<string, number> = {
  waiting_permission: 5,
  running: 4,
  creating: 3,
  paused: 2,
};

function isActive(status: string): boolean {
  return (ACTIVE_STATUS_RANK[status] ?? 0) > 0;
}

function workStateFor(bot: BotEntry, active: SessionSummary[]): BotWorkState {
  if (!bot.availability.available) return "unavailable";
  if (active.some((session) => session.status === "waiting_permission")) {
    return "waiting_permission";
  }
  if (active.some((session) => session.status === "running")) return "working";
  if (active.some((session) => session.status === "paused")) return "paused";
  if (active.some((session) => session.status === "creating")) return "starting";
  return "idle";
}

function stateLabel(state: BotWorkState): string {
  return t(`bot_board.status.${state}`);
}

export function computeBotRows(
  bots: BotEntry[],
  sessions: SessionSummary[],
): BotRow[] {
  return bots
    .map((bot) => {
      const botSessions = sessions
        .filter((session) => session.bot_id === bot.id)
        .slice()
        .sort((left, right) => right.updated_at - left.updated_at);
      const active = botSessions
        .filter((session) => isActive(session.status))
        .sort(
          (left, right) =>
            (ACTIVE_STATUS_RANK[right.status] ?? 0) -
              (ACTIVE_STATUS_RANK[left.status] ?? 0) ||
            right.updated_at - left.updated_at,
        );
      const current = active[0] ?? botSessions[0] ?? null;
      const state = workStateFor(bot, active);
      return { bot, active, current, state };
    })
    .sort(
      (left, right) =>
        STATE_RANK[right.state] - STATE_RANK[left.state] ||
        left.bot.name.localeCompare(right.bot.name),
    );
}

export interface BotSidebarListProps {
  bots: BotEntry[];
  sessions: SessionSummary[];
  selectedBotId: string | null;
  onSelectBot: (botId: string) => void;
  /** 主界面 Bots 视图：打开新建 Bot（抽屉）。 */
  onCreateBot?: () => void;
  /** 主界面 Bots 视图：打开导入 .bot.json（抽屉）。 */
  onImportBot?: () => void;
}

/** 右区独立列：从上往下展示各个 Bot 的工作状态。 */
export function BotSidebarList({
  bots,
  sessions,
  selectedBotId,
  onSelectBot,
  onCreateBot,
  onImportBot,
}: BotSidebarListProps) {
  const rows = useMemo(() => computeBotRows(bots, sessions), [bots, sessions]);

  return (
    <div className="bot-side" data-testid="bot-sidebar">
      <div className="bot-side-head">
        <span className="bot-side-title">{t("bot_board.sidebar_title")}</span>
        <div className="bot-side-head-actions">
          <span className="bot-board-count" data-testid="bot-status-count">
            {rows.length}
          </span>
          {onImportBot ? (
            <button
              type="button"
              className="bot-side-add"
              data-testid="bot-side-import"
              aria-label={t("bots.import_title")}
              title={t("bots.import_title")}
              onClick={onImportBot}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M14 4h4a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-4" />
                <path d="M3 12h11M10 8l4 4-4 4" />
              </svg>
            </button>
          ) : null}
          {onCreateBot ? (
            <button
              type="button"
              className="bot-side-add"
              data-testid="bot-side-create"
              aria-label={t("bots.create")}
              title={t("bots.create")}
              onClick={onCreateBot}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M12 5v14M5 12h14" />
              </svg>
            </button>
          ) : null}
        </div>
      </div>
      {rows.length === 0 ? (
        <p className="bot-side-empty" data-testid="bot-status-empty">
          {t("bot_board.empty")}
        </p>
      ) : (
        <div className="bot-side-list" role="list">
          {rows.map(({ bot, active, current, state }) => {
            const selected = bot.id === selectedBotId;
            return (
              <button
                key={bot.id}
                type="button"
                role="listitem"
                className={`bot-side-item state-${state}${selected ? " selected" : ""}`}
                data-testid="bot-status-card"
                data-bot-id={bot.id}
                data-status={state}
                aria-pressed={selected}
                onClick={() => onSelectBot(bot.id)}
              >
                <span className="bot-side-item-head">
                  <BotAvatar bot={bot} state={state} size="sm" />
                  <span className="bot-side-item-name">{bot.name}</span>
                  <span
                    className={`bot-status-badge state-${state}`}
                    data-testid="bot-status-badge"
                  >
                    {stateLabel(state)}
                  </span>
                </span>
                {bot.description ? (
                  <span className="bot-side-item-desc">{bot.description}</span>
                ) : null}
                <span className="bot-side-item-meta">
                  {t("bot_board.runtime", { p0: bot.runtime_id || "—" })}
                  {" · "}
                  {t("bot_board.model", {
                    p0: bot.model_id ?? t("bot_board.model_default"),
                  })}
                </span>
                {state === "unavailable" ? (
                  <span className="bot-status-warning" data-testid="bot-status-missing">
                    {t("bot_board.missing", {
                      p0: bot.availability.missing_dependencies.join("; ") || "—",
                    })}
                  </span>
                ) : (
                  <span className="bot-side-item-session">
                    {active.length > 1
                      ? `${t("bot_board.in_progress_count", {
                          p0: String(active.length),
                        })} · `
                      : ""}
                    {current ? current.title : t("bot_board.no_session")}
                  </span>
                )}
                {current?.bot_degraded ? (
                  <span className="bot-status-degraded" data-testid="bot-status-degraded">
                    {t("bots.degraded_badge")}
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

type StepTone = "done" | "active" | "failed" | "pending";

interface ProcessStep {
  key: string;
  label: string;
  title: string;
  detail?: string;
  statusText?: string;
  tone: StepTone;
  openSessionId?: string;
}

function toneForSessionStatus(status: SessionStatus): StepTone {
  if (status === "running" || status === "creating") return "active";
  if (status === "waiting_permission" || status === "paused" || status === "idle") {
    return "pending";
  }
  if (status === "failed" || status === "cancelled") return "failed";
  return "done";
}

function truncate(text: string, max: number): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= max) return normalized;
  return `${normalized.slice(0, max - 1)}…`;
}

function botNameOf(bots: BotEntry[], botId: string | null | undefined): string | null {
  if (!botId) return null;
  return bots.find((bot) => bot.id === botId)?.name ?? null;
}

function isTerminalStatus(status: SessionStatus): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

interface BotModuleCardProps {
  session: SessionSummary;
  bots: BotEntry[];
  sessions: SessionSummary[];
  store: EventStore;
  ipc: Pick<SessionIpc, "messagesPage">;
  onOpenSession?: (sessionId: string) => void;
}

function BotModuleCard({
  session,
  bots,
  sessions,
  store,
  ipc,
  onOpenSession,
}: BotModuleCardProps) {
  const eventsState = useSessionEvents(store, session.id);
  const [messages, setMessages] = useState<MessageRow[]>([]);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const detailsId = useId();

  useEffect(() => {
    let cancelled = false;
    setMessages([]);
    void ipc
      .messagesPage({ session_id: session.id, limit: 60 })
      .then((page) => {
        if (!cancelled) {
          setMessages(page.messages ?? []);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setMessages([]);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [ipc, session.id, session.status, session.updated_at]);

  const projection = useMemo(
    () => projectSession(eventsState.events, messages),
    [eventsState.events, messages],
  );

  const children = useMemo(
    () =>
      sessions
        .filter((candidate) => candidate.parent_session_id === session.id)
        .slice()
        .sort((left, right) => right.updated_at - left.updated_at),
    [session.id, sessions],
  );

  const steps = useMemo<ProcessStep[]>(() => {
    const result: ProcessStep[] = [];
    const lastUser = [...projection.bubbles]
      .reverse()
      .find((bubble) => bubble.role === "user" && bubble.text.trim().length > 0);
    if (lastUser) {
      result.push({
        key: "task",
        label: t("bot_board.step.task"),
        title: truncate(lastUser.text, 120),
        tone: "done",
      });
    }

    const runs = projection.runs
      .slice()
      .sort((left, right) => (left.lastActivityTs ?? 0) - (right.lastActivityTs ?? 0));
    for (const run of runs) {
      const tone: StepTone =
        run.status === "running"
          ? "active"
          : run.status === "failed"
            ? "failed"
            : run.status === "cancelled"
              ? "pending"
              : "done";
      result.push({
        key: `run-${run.runId}`,
        label: t("bot_board.step.model_step"),
        title:
          run.status === "running"
            ? t("bot_board.step.run_running")
            : run.status === "completed"
              ? t("bot_board.step.run_completed")
              : run.status === "failed"
                ? t("bot_board.step.run_failed")
                : t("bot_board.step.run_cancelled"),
        detail: run.errorMessage ?? run.cancelReason,
        tone,
      });
    }

    for (const tool of projection.toolCalls) {
      const tone: StepTone =
        tool.status === "running"
          ? "active"
          : tool.status === "failed"
            ? "failed"
            : "done";
      const detailParts: string[] = [];
      if (tool.errorMessage) detailParts.push(tool.errorMessage);
      else if (tool.errorCode) detailParts.push(tool.errorCode);
      if (typeof tool.durationMs === "number") detailParts.push(`${tool.durationMs} ms`);
      result.push({
        key: `tool-${tool.id}`,
        label: t("bot_board.step.tool_step"),
        title: tool.name,
        statusText:
          tool.status === "running"
            ? t("bot_board.step.tool_running")
            : tool.status === "failed"
              ? t("bot_board.step.tool_failed")
              : t("bot_board.step.tool_completed"),
        detail: detailParts.length > 0 ? detailParts.join(" · ") : undefined,
        tone,
      });
    }

    for (const child of children) {
      const target = botNameOf(bots, child.bot_id) ?? child.bot_name;
      result.push({
        key: `child-${child.id}`,
        label: t("bot_board.step.delegated_step"),
        title: target ? `${target} · ${child.title}` : child.title,
        statusText: t(SESSION_STATUS_LABELS[child.status]),
        detail: child.bot_degraded ? t("bots.degraded_badge") : undefined,
        tone: toneForSessionStatus(child.status),
        openSessionId: child.id,
      });
    }

    if (session.status === "waiting_permission") {
      result.push({
        key: "waiting-permission",
        label: t("bot_board.step.approval_step"),
        title: t("bot_board.step.waiting_permission"),
        tone: "active",
      });
    } else if (session.status === "paused") {
      result.push({
        key: "paused",
        label: t("bot_board.step.control_step"),
        title: t(SESSION_STATUS_LABELS.paused),
        tone: "pending",
      });
    }

    const lastAssistant = [...projection.bubbles]
      .reverse()
      .find(
        (bubble) => bubble.role === "assistant" && bubble.text.trim().length > 0,
      );
    if (lastAssistant) {
      result.push({
        key: "output",
        label: t("bot_board.step.output_step"),
        title: truncate(lastAssistant.text, 140),
        statusText: lastAssistant.streaming
          ? t("bot_board.step.output_streaming")
          : undefined,
        tone: lastAssistant.streaming ? "active" : "done",
      });
    }

    if (result.length === 0 && isTerminalStatus(session.status)) {
      result.push({
        key: "terminal",
        label: t("bot_board.step.model_step"),
        title: t(SESSION_STATUS_LABELS[session.status]),
        tone:
          session.status === "completed"
            ? "done"
            : session.status === "cancelled"
              ? "pending"
              : "failed",
      });
    }

    return result;
  }, [bots, children, projection.bubbles, projection.runs, projection.toolCalls, session.status]);

  const terminal = isTerminalStatus(session.status);
  const hasPendingStep = steps.some(
    (step) => step.tone === "active" || step.tone === "pending",
  );
  const completedSteps = steps.filter(
    (step) => step.tone === "done" || step.tone === "failed",
  ).length;
  let progressPercent = terminal
    ? 100
    : steps.length === 0
      ? session.status === "idle"
        ? 0
        : 8
      : Math.round((completedSteps / steps.length) * 100);
  if (!terminal && hasPendingStep) {
    progressPercent = Math.min(progressPercent, 90);
  }
  if (!terminal && session.status === "running" && progressPercent === 0) {
    progressPercent = 8;
  }
  progressPercent = Math.max(0, Math.min(100, progressPercent));

  return (
    <article
      className={`bot-module-card status-${session.status}`}
      data-testid="bot-module-card"
      data-session-id={session.id}
      data-status={session.status}
    >
      <header className="bot-module-head">
        <div className="bot-module-title-wrap">
          <span className="bot-module-kicker">{t("bot_board.module_kicker")}</span>
          <h4>{session.title}</h4>
        </div>
        <span
          className={`bot-module-state status-${session.status}`}
          data-testid="bot-module-state"
        >
          {t(SESSION_STATUS_LABELS[session.status])}
        </span>
      </header>
      <div className="bot-module-progress-row">
        <div
          className="bot-module-progress-track"
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={progressPercent}
        >
          <span
            className="bot-module-progress-fill"
            style={{ transform: `scaleX(${progressPercent / 100})` }}
          />
        </div>
        <span
          className="bot-module-progress-text"
          data-testid="bot-module-progress"
          data-progress={String(progressPercent)}
        >
          {t("bot_board.module_progress", { p0: String(progressPercent) })}
        </span>
      </div>
      <div className="bot-module-foot">
        <button
          type="button"
          className="bot-module-toggle"
          data-testid="bot-module-toggle"
          aria-expanded={detailsOpen}
          aria-controls={detailsId}
          onClick={() => setDetailsOpen((open) => !open)}
        >
          <span>
            {t(detailsOpen ? "bot_board.collapse_details" : "bot_board.expand_details")}
          </span>
          <span className="bot-module-step-count">
            {t("bot_board.step_count", { p0: String(steps.length) })}
          </span>
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M6 9l6 6 6-6" />
          </svg>
        </button>
        <div className="bot-module-foot-actions">
          <span className="bot-module-time">{formatTime(session.updated_at)}</span>
          {onOpenSession ? (
            <button
              type="button"
              className="bot-module-open"
              data-testid="bot-module-open-session"
              onClick={() => onOpenSession(session.id)}
            >
              {t("bot_board.open_session")}
            </button>
          ) : null}
        </div>
      </div>
      {detailsOpen ? (
        <div className="bot-module-details" id={detailsId} data-testid="bot-module-details">
          {steps.length === 0 ? (
            <p className="bot-module-empty" data-testid="bot-module-empty">
              {t("bot_board.module_empty_steps")}
            </p>
          ) : (
            <ol className="bot-module-steps">
              {steps.map((step) => (
                <li
                  key={step.key}
                  className={`bot-module-step tone-${step.tone}`}
                  data-testid="bot-module-step"
                  data-tone={step.tone}
                >
                  <span className="bot-step-dot" aria-hidden="true" />
                  <div className="bot-step-body">
                    <span className="bot-step-label">
                      {step.label}
                      {step.statusText ? (
                        <span className="bot-step-status">{step.statusText}</span>
                      ) : null}
                    </span>
                    <span className="bot-step-title">{step.title}</span>
                    {step.detail ? (
                      <span className="bot-step-detail">{step.detail}</span>
                    ) : null}
                  </div>
                  {step.openSessionId && onOpenSession ? (
                    <button
                      type="button"
                      className="bot-step-open"
                      data-testid="bot-step-open"
                      onClick={() => onOpenSession(step.openSessionId as string)}
                    >
                      {t("bot_board.open_session")}
                    </button>
                  ) : null}
                </li>
              ))}
            </ol>
          )}
        </div>
      ) : null}
    </article>
  );
}

export interface BotProcessPanelProps {
  bot: BotEntry | null;
  bots: BotEntry[];
  sessions: SessionSummary[];
  store: EventStore;
  ipc?: Pick<SessionIpc, "messagesPage">;
  onOpenSession?: (sessionId: string) => void;
  /** 主界面 Bots 视图：打开该 Bot 的编辑/管理界面。 */
  onEditBot?: (botId: string) => void;
}

const MAX_VISIBLE_MODULES = 12;

/** 主面板：展示选中 Bot 的各执行模块及其过程、进展。 */
export function BotProcessPanel({
  bot,
  bots,
  sessions,
  store,
  ipc = sessionIpc,
  onOpenSession,
  onEditBot,
}: BotProcessPanelProps) {
  const modules = useMemo(() => {
    if (!bot) return [];
    return sessions
      .filter((session) => session.bot_id === bot.id)
      .slice()
      .sort(
        (left, right) =>
          (MODULE_STATUS_RANK[right.status] ?? 0) -
            (MODULE_STATUS_RANK[left.status] ?? 0) ||
          right.updated_at - left.updated_at,
      );
  }, [bot, sessions]);

  const rows = useMemo(() => computeBotRows(bots, sessions), [bots, sessions]);
  const row = bot ? rows.find((candidate) => candidate.bot.id === bot.id) ?? null : null;
  const activeCount = modules.filter((session) => isActive(session.status)).length;
  const current = row?.current ?? modules[0] ?? null;
  const state: BotWorkState = row?.state ?? "unavailable";

  if (!bot) {
    return (
      <section className="bot-process" data-testid="bot-process-panel" data-bot-id="">
        <div className="bot-process-empty" data-testid="bot-process-empty">
          <h2>{t("bot_board.title")}</h2>
          <p>{t("bot_board.empty")}</p>
        </div>
      </section>
    );
  }

  return (
    <section
      className="bot-process"
      data-testid="bot-process-panel"
      data-bot-id={bot.id}
      data-status={state}
    >
      <header className="bot-process-head">
        <div className="bot-process-title-row">
          <div className="bot-process-title">
            <div className="bot-process-profile">
              <BotAvatar bot={bot} state={state} size="lg" />
              <h2>{t("bot_board.process_title", { p0: bot.name })}</h2>
            </div>
            <p>{bot.description || t("bot_board.process_subtitle")}</p>
          </div>
          <div className="bot-process-head-actions">
            <span
              className={`bot-status-badge state-${state}`}
              data-testid="bot-process-state"
            >
              {stateLabel(state)}
            </span>
            {onEditBot ? (
              <button
                type="button"
                className="bot-process-edit"
                data-testid="bot-process-edit"
                onClick={() => onEditBot(bot.id)}
              >
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16v4z" />
                  <path d="M13.5 6.5l4 4" />
                </svg>
                <span>{t("bots.edit")}</span>
              </button>
            ) : null}
          </div>
        </div>
        <div className="bot-process-meta">
          <span>{t("bot_board.runtime", { p0: bot.runtime_id || "—" })}</span>
          <span>
            {t("bot_board.model", {
              p0: bot.model_id ?? t("bot_board.model_default"),
            })}
          </span>
          <span className={`bot-status-isolation level-${bot.availability.isolation_level}`}>
            {bot.availability.isolation_level === "enforced"
              ? t("bot_board.isolation_enforced")
              : t("bot_board.isolation_prompt")}
          </span>
        </div>
        {state === "unavailable" ? (
          <p className="bot-status-warning" data-testid="bot-process-missing">
            {t("bot_board.missing", {
              p0: bot.availability.missing_dependencies.join("; ") || "—",
            })}
          </p>
        ) : null}
        <div className="bot-process-actions">
          <span className="bot-process-summary">
            {t("bot_board.module_count", { p0: String(modules.length) })}
            {" · "}
            {t("bot_board.active_count", { p0: String(activeCount) })}
          </span>
          {current && onOpenSession ? (
            <button
              type="button"
              className="bot-process-open"
              data-testid="bot-process-open-session"
              onClick={() => onOpenSession(current.id)}
            >
              {t("bot_board.open_session")}
            </button>
          ) : null}
        </div>
      </header>

      <section className="bot-process-modules">
        <div className="bot-process-section-head">
          <h3>{t("bot_board.modules_title")}</h3>
          <p>{t("bot_board.modules_subtitle")}</p>
        </div>
        {modules.length === 0 ? (
          <div className="bot-process-empty" data-testid="bot-process-empty">
            <h3>{t("bot_board.no_process")}</h3>
            <p>{t("bot_board.no_process_hint")}</p>
          </div>
        ) : (
          <div className="bot-module-list">
            {modules.slice(0, MAX_VISIBLE_MODULES).map((session) => (
              <BotModuleCard
                key={session.id}
                session={session}
                bots={bots}
                sessions={sessions}
                store={store}
                ipc={ipc}
                onOpenSession={onOpenSession}
              />
            ))}
          </div>
        )}
      </section>
    </section>
  );
}
