/**
 * ADR-047 T4-2：Bot 工作状态看板。
 *
 * 展示每个 Bot 的当前工作状态（工作中/等待审批/已暂停/准备中/空闲/不可用）
 * 与最近一次单 Bot 会话；点击可打开该会话。
 */
import type { BotEntry } from "./bots";
import { t } from "./i18n";
import type { SessionSummary } from "./session";

export type BotWorkState =
  | "working"
  | "waiting_permission"
  | "paused"
  | "starting"
  | "idle"
  | "unavailable";

export interface BotStatusBoardProps {
  bots: BotEntry[];
  sessions: SessionSummary[];
  onOpenSession?: (sessionId: string) => void;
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

export function BotStatusBoard({
  bots,
  sessions,
  onOpenSession,
}: BotStatusBoardProps) {
  const rows = bots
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

  return (
    <div className="bot-board" data-testid="bot-status-board">
      <div className="bot-board-head">
        <div>
          <h2>{t("bot_board.title")}</h2>
          <p>{t("bot_board.subtitle")}</p>
        </div>
        <span className="bot-board-count" data-testid="bot-status-count">
          {rows.length}
        </span>
      </div>
      {rows.length === 0 ? (
        <p className="bot-board-empty" data-testid="bot-status-empty">
          {t("bot_board.empty")}
        </p>
      ) : (
        <div className="bot-board-grid">
          {rows.map(({ bot, active, current, state }) => (
            <article
              key={bot.id}
              className={`bot-status-card state-${state}`}
              data-testid="bot-status-card"
              data-bot-id={bot.id}
              data-status={state}
            >
              <header className="bot-status-card-head">
                <div className="bot-status-card-title">
                  <h3>{bot.name}</h3>
                  <span
                    className={`bot-status-badge state-${state}`}
                    data-testid="bot-status-badge"
                  >
                    {stateLabel(state)}
                  </span>
                </div>
                {active.length > 1 ? (
                  <span className="bot-status-active-count">
                    {t("bot_board.in_progress_count", { p0: String(active.length) })}
                  </span>
                ) : null}
              </header>
              {bot.description ? (
                <p className="bot-status-desc">{bot.description}</p>
              ) : null}
              <div className="bot-status-meta">
                <span>{t("bot_board.runtime", { p0: bot.runtime_id || "—" })}</span>
                <span>
                  {t("bot_board.model", {
                    p0: bot.model_id ?? t("bot_board.model_default"),
                  })}
                </span>
                <span
                  className={`bot-status-isolation level-${bot.availability.isolation_level}`}
                >
                  {bot.availability.isolation_level === "enforced"
                    ? t("bot_board.isolation_enforced")
                    : t("bot_board.isolation_prompt")}
                </span>
              </div>
              {state === "unavailable" ? (
                <p className="bot-status-warning" data-testid="bot-status-missing">
                  {t("bot_board.missing", {
                    p0: bot.availability.missing_dependencies.join("; ") || "—",
                  })}
                </p>
              ) : null}
              <div className="bot-status-session">
                {current ? (
                  <>
                    <span className="bot-status-session-title">
                      {active.length > 0
                        ? current.title
                        : t("bot_board.last_session", { p0: current.title })}
                    </span>
                    {current.bot_degraded ? (
                      <span className="bot-status-degraded" data-testid="bot-status-degraded">
                        {t("bots.degraded_badge")}
                      </span>
                    ) : null}
                    {onOpenSession ? (
                      <button
                        type="button"
                        data-testid="bot-status-open-session"
                        onClick={() => onOpenSession(current.id)}
                      >
                        {t("bot_board.open_session")}
                      </button>
                    ) : null}
                  </>
                ) : (
                  <span className="bot-status-session-empty">
                    {t("bot_board.no_session")}
                  </span>
                )}
              </div>
            </article>
          ))}
        </div>
      )}
    </div>
  );
}
