/**
 * ADR-043 v0.2：思考块（默认折叠；fidelity raw/summary/omitted）。
 *
 * - 复用 `message-bubble`（不新增 testid/锚点）；
 * - `omitted` 无展开；不做 LLM 摘要；不进入工具 artifact。
 */
import { useState } from "react";

import { t } from "./i18n";
import type { ReasoningView } from "./sessionProjection";

export interface ReasoningBlockProps {
  reasoning: ReasoningView;
}

export function ReasoningBlock({ reasoning }: ReasoningBlockProps) {
  const [expanded, setExpanded] = useState(false);
  const omitted = reasoning.fidelity === "omitted";
  const state = omitted ? "unavailable" : expanded ? "expanded" : "collapsed";
  const title = omitted
    ? t("session.reasoning.unavailable")
    : reasoning.fidelity === "summary"
      ? t("session.reasoning.summary")
      : t("session.reasoning.raw");
  return (
    <div
      className="message-reasoning"
      data-reasoning-state={state}
      data-reasoning-fidelity={reasoning.fidelity}
    >
      {omitted ? (
        <span className="message-reasoning-title">{title}</span>
      ) : (
        <button
          type="button"
          className="message-reasoning-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
        >
          {title}
        </button>
      )}
      {!omitted && expanded ? (
        <pre className="message-reasoning-text">{reasoning.text}</pre>
      ) : null}
    </div>
  );
}
