/**
 * 编排侧栏：一句话生成/增量修改工作流的独立对话。
 *
 * 对话单独按工作流存档（不进入普通会话列表）；每轮最多 3 个短问题，最多 5 轮，
 * 随时可「直接生成」；失败时画布保持原样并提供「重试」。
 */
import { useEffect, useMemo, useRef, useState } from "react";

import { t } from "../i18n";
import {
  beginPlannerIntent,
  emptyArchive,
  generateGraphFromPlan,
  submitPlannerTurn,
  type PlannerBot,
  type PlannerFn,
  type PlannerSessionResult,
} from "./planner";
import type { OrchestrationArchive, WorkflowGraph } from "./graph";
import { WfIcon } from "./icons";

export interface OrchestrationPanelProps {
  graph: WorkflowGraph;
  bots: PlannerBot[];
  planner?: PlannerFn;
  readOnly?: boolean;
  onApply: (result: PlannerSessionResult) => void;
  onUpdateArchive: (archive: OrchestrationArchive) => void;
}

export function OrchestrationPanel({
  graph,
  bots,
  planner,
  readOnly = false,
  onApply,
  onUpdateArchive,
}: OrchestrationPanelProps) {
  const archive = graph.orchestration ?? emptyArchive();
  const [input, setInput] = useState("");
  const [selectedAnswers, setSelectedAnswers] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastSummary, setLastSummary] = useState<string[]>([]);
  const [lastAssumptions, setLastAssumptions] = useState<string[]>([]);
  const messageEndRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    setSelectedAnswers({});
  }, [archive.round, archive.active_goal]);

  useEffect(() => {
    messageEndRef.current?.scrollIntoView?.({ block: "end" });
  }, [archive.messages.length, archive.pending_questions?.length, busy]);

  const pendingQuestions = archive.status === "collecting" ? archive.pending_questions ?? [] : [];
  const collecting = pendingQuestions.length > 0;
  const canSend = !busy && !readOnly && input.trim().length > 0;
  const canContinue =
    !busy &&
    !readOnly &&
    collecting &&
    (Object.keys(selectedAnswers).length > 0 || input.trim().length > 0);

  const handleResult = (result: PlannerSessionResult) => {
    if (result.ok && result.graph) {
      setLastSummary(result.summary ?? []);
      setLastAssumptions(result.assumptions ?? []);
      setError(null);
      setInput("");
      setSelectedAnswers({});
      onApply(result);
      return;
    }
    if (result.ok) {
      setError(null);
      onUpdateArchive(result.archive);
      setInput("");
      setSelectedAnswers({});
      return;
    }
    setError(result.error ?? t("wf.chat.generic_error"));
    setLastSummary([]);
    if (result.archive) {
      onUpdateArchive(result.archive);
    }
  };

  const run = async (action: () => Promise<PlannerSessionResult>) => {
    if (busy || readOnly) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const result = await action();
      handleResult(result);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : t("wf.chat.generic_error"));
    } finally {
      setBusy(false);
    }
  };

  const sendGoal = () => {
    const goal = input.trim();
    if (busy || readOnly) {
      return;
    }
    if (collecting) {
      const answers: Record<string, string> = { ...selectedAnswers };
      if (!goal && Object.keys(answers).length === 0) {
        return;
      }
      let freeText = goal;
      if (Object.keys(answers).length === 0 && pendingQuestions.length > 0) {
        const first = pendingQuestions[0]!;
        answers[first.id] = freeText;
        freeText = "";
      }
      void run(() =>
        submitPlannerTurn({
          graph,
          bots,
          archive,
          answers,
          text: freeText || undefined,
          planner,
        }),
      );
      return;
    }
    if (!goal) {
      return;
    }
    void run(() => beginPlannerIntent({ goal, graph, bots, planner }));
  };

  const directGenerate = () => {
    if (busy || readOnly) {
      return;
    }
    if (collecting) {
      void run(() =>
        submitPlannerTurn({
          graph,
          bots,
          archive,
          answers: { ...selectedAnswers },
          text: t("wf.chat.direct_generate"),
          direct: true,
          planner,
        }),
      );
      return;
    }
    const goal = input.trim() || archive.active_goal || "";
    if (!goal) {
      inputRef.current?.focus();
      setError(t("wf.chat.need_goal"));
      return;
    }
    const baseArchive: OrchestrationArchive = {
      ...archive,
      messages: [
        ...archive.messages,
        {
          id: `msg_direct_${Date.now()}`,
          role: "user",
          text: t("wf.orchestration_panel.i18n.1", { p0: (goal) }),
          at: Date.now(),
        },
      ],
      active_goal: goal,
      round: Math.max(1, archive.round),
    };
    void run(() =>
      generateGraphFromPlan({
        goal,
        graph,
        archive: baseArchive,
        bots,
        planner,
        round: Math.max(1, archive.round),
      }),
    );
  };

  const retry = () => {
    const goal = archive.active_goal || input.trim();
    if (!goal || busy || readOnly) {
      return;
    }
    void run(() =>
      generateGraphFromPlan({
        goal,
        graph,
        archive: { ...archive, status: "collecting" },
        bots,
        planner,
        round: Math.max(1, archive.round),
      }),
    );
  };

  const resetConversation = () => {
    if (busy) {
      return;
    }
    setError(null);
    setLastSummary([]);
    setLastAssumptions([]);
    setInput("");
    setSelectedAnswers({});
    onUpdateArchive(emptyArchive());
  };

  const visibleMessages = useMemo(() => archive.messages.slice(-40), [archive.messages]);

  return (
    <div className="wf-chat" data-testid="wf-chat">
      <div className="wf-chat-head">
        <div>
          <h3>{t("wf.chat.title")}</h3>
          <p>{t("wf.chat.subtitle")}</p>
        </div>
        {archive.messages.length > 0 ? (
          <button
            type="button"
            className="wf-link-btn"
            disabled={busy || readOnly}
            onClick={resetConversation}
          >
            {t("wf.chat.reset")}
          </button>
        ) : null}
      </div>

      <div className="wf-chat-messages" role="log" aria-live="polite" aria-label={t("wf.chat.log_label")}>
        {archive.messages.length === 0 ? (
          <div className="wf-chat-empty">
            <span className="wf-chat-empty-mark" aria-hidden="true">
              <WfIcon name="sparkle" size={20} />
            </span>
            <h4>{t("wf.chat.empty_title")}</h4>
            <p>{t("wf.chat.empty_hint")}</p>
            <div className="wf-chat-suggestions">
              {[
                t("wf.orchestration_panel.i18n.2"),
                t("wf.orchestration_panel.i18n.3"),
              ].map((sample) => (
                <button
                  key={sample}
                  type="button"
                  className="wf-suggestion"
                  disabled={readOnly}
                  onClick={() => {
                    setInput(sample);
                    inputRef.current?.focus();
                  }}
                >
                  {sample}
                </button>
              ))}
            </div>
          </div>
        ) : (
          visibleMessages.map((message) => (
            <div key={message.id} className={`wf-msg is-${message.role}`}>
              <span className="wf-msg-role">
                {message.role === "user" ? t("wf.chat.you") : t("wf.chat.planner")}
              </span>
              <div className="wf-msg-bubble">
                <p>{message.text}</p>
              </div>
            </div>
          ))
        )}
        {busy ? (
          <div className="wf-msg is-assistant is-pending" role="status">
            <span className="wf-msg-role">{t("wf.chat.planner")}</span>
            <div className="wf-msg-bubble wf-typing" aria-label={t("wf.chat.thinking")}>
              <span />
              <span />
              <span />
            </div>
          </div>
        ) : null}
        {collecting ? (
          <div className="wf-questions" data-testid="wf-chat-questions">
            <div className="wf-questions-meta">
              <span>{t("wf.chat.round", { p0: archive.round, p1: 5 })}</span>
              <span>{t("wf.chat.max_questions")}</span>
            </div>
            {pendingQuestions.map((question, index) => (
              <fieldset className="wf-question" key={question.id}>
                <legend>
                  {index + 1}. {question.prompt}
                </legend>
                <div className="wf-question-options">
                  {question.quick_options.map((option) => {
                    const active = selectedAnswers[question.id] === option;
                    return (
                      <button
                        key={option}
                        type="button"
                        className={`wf-option${active ? " is-active" : ""}`}
                        aria-pressed={active}
                        disabled={busy || readOnly}
                        onClick={() =>
                          setSelectedAnswers((current) => ({
                            ...current,
                            [question.id]: active ? "" : option,
                          }))
                        }
                      >
                        {option}
                      </button>
                    );
                  })}
                </div>
              </fieldset>
            ))}
            <button
              type="button"
              className="wf-primary-btn wf-continue-btn"
              data-testid="wf-chat-continue"
              disabled={!canContinue}
              onClick={sendGoal}
            >
              {t("wf.chat.continue")}
            </button>
          </div>
        ) : null}
        {(lastSummary.length > 0 || lastAssumptions.length > 0) && !busy ? (
          <div className="wf-plan-result" data-testid="wf-plan-result">
            {lastSummary.length > 0 ? (
              <div>
                <h4>{t("wf.chat.change_summary")}</h4>
                <ul>
                  {lastSummary.map((item) => (
                    <li key={item}>{item}</li>
                  ))}
                </ul>
              </div>
            ) : null}
            {lastAssumptions.length > 0 ? (
              <div>
                <h4>{t("wf.chat.assumptions")}</h4>
                <ul className="wf-assumption-list">
                  {lastAssumptions.map((item) => (
                    <li key={item}>{item}</li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>
        ) : null}
        {error ? (
          <div className="wf-chat-error" role="alert" data-testid="wf-chat-error">
            <WfIcon name="error" size={15} />
            <div>
              <p>{error}</p>
              {archive.active_goal ? (
                <button type="button" className="wf-link-btn" disabled={busy} onClick={retry}>
                  {t("wf.action.retry")}
                </button>
              ) : null}
            </div>
          </div>
        ) : null}
        <div ref={messageEndRef} />
      </div>

      <div className="wf-chat-composer">
        <label className="wf-visually-hidden" htmlFor="wf-chat-input">
          {t("wf.chat.input_label")}
        </label>
        <textarea
          id="wf-chat-input"
          ref={inputRef}
          rows={collecting ? 2 : 3}
          value={input}
          disabled={busy || readOnly}
          placeholder={
            collecting ? t("wf.chat.collecting_placeholder") : t("wf.chat.placeholder")
          }
          onChange={(event) => setInput(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              if (collecting) {
                if (canContinue) {
                  sendGoal();
                }
              } else if (canSend) {
                sendGoal();
              }
            }
          }}
        />
        <div className="wf-chat-actions">
          <button
            type="button"
            className="wf-ghost-btn"
            disabled={busy || readOnly || (!collecting && !input.trim() && !archive.active_goal)}
            onClick={directGenerate}
          >
            {t("wf.chat.direct_generate")}
          </button>
          <button
            type="button"
            className="wf-primary-btn"
            data-testid="wf-chat-send"
            disabled={collecting ? !canContinue : !canSend}
            onClick={collecting ? sendGoal : sendGoal}
          >
            <WfIcon name={collecting ? "chevronRight" : "send"} size={14} />
            {collecting ? t("wf.chat.continue") : t("wf.chat.send")}
          </button>
        </div>
        <p className="wf-chat-footnote">{t("wf.chat.footnote")}</p>
      </div>
    </div>
  );
}
