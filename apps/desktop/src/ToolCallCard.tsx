/**
 * ADR-043 v0.2：工具调用卡（live tail / preview / artifact 入口；无 2h 警告、不提供重跑）。
 *
 * 数据属性（UI-UX v0.22；复用 `tool-call`，不新增 testid）：
 * `data-tool-name` / `data-tool-status` / `data-output-state` / `data-output-ref` /
 * `data-output-bytes`。
 */
import { useEffect, useState } from "react";

import { t } from "./i18n";
import type { ToolCallView } from "./sessionProjection";

export interface ToolCallCardProps {
  tool: ToolCallView;
  /** 当前会话 artifact id 集合（恢复/导出后缺失 → 输出不可用）。 */
  artifactIds?: Set<string>;
}

function statusLabel(tool: ToolCallView): string {
  if (tool.status === "running") return t("session.tool.running");
  if (tool.status === "failed") return t("session.tool.failed");
  return t("session.tool.completed");
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m${seconds % 60}s`;
}

function artifactIdOf(ref: string | undefined): string | undefined {
  if (ref === undefined || !ref.startsWith("artifact:")) return undefined;
  return ref.slice("artifact:".length);
}

export function ToolCallCard({ tool, artifactIds }: ToolCallCardProps) {
  const [expanded, setExpanded] = useState(false);
  const [showOutput, setShowOutput] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (tool.status !== "running" || tool.startedAt === undefined) return undefined;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [tool.status, tool.startedAt]);

  const elapsed =
    tool.durationMs ??
    (tool.startedAt !== undefined && tool.status === "running"
      ? Math.max(0, now - tool.startedAt)
      : undefined);
  const referencedId = artifactIdOf(tool.outputRef);
  const missingArtifact =
    referencedId !== undefined &&
    artifactIds !== undefined &&
    !artifactIds.has(referencedId);
  const outputState = missingArtifact ? "unavailable" : tool.outputState;
  const canOpenArtifact =
    outputState === "available" && tool.outputRef !== undefined && !missingArtifact;

  return (
    <li
      className={`tool-call tool-${tool.status}`}
      data-testid="tool-call"
      data-tool-name={tool.name}
      data-tool-status={tool.status}
      data-output-state={outputState ?? ""}
      data-output-ref={tool.outputRef ?? ""}
      data-output-bytes={tool.outputBytes ?? ""}
    >
      <button
        type="button"
        className="tool-call-head"
        aria-expanded={expanded}
        onClick={() => setExpanded((value) => !value)}
      >
        <span className="tool-call-name">{tool.name}</span>
        <span className="tool-call-status">{statusLabel(tool)}</span>
        {elapsed !== undefined ? (
          <span className="tool-call-elapsed">{formatDuration(elapsed)}</span>
        ) : null}
      </button>
      {expanded ? (
        <div className="tool-call-body">
          {tool.args !== undefined ? (
            <pre className="tool-call-args">{tool.args}</pre>
          ) : null}
          {tool.outputPreview !== undefined && tool.outputPreview.length > 0 ? (
            <pre className="tool-call-output">{tool.outputPreview}</pre>
          ) : tool.status === "running" ? (
            <span className="tool-call-output-waiting">{t("session.tool.waiting_output")}</span>
          ) : null}
          {outputState === "streaming" ? (
            <span className="tool-call-output-streaming">{t("session.tool.output_streaming")}</span>
          ) : null}
          {canOpenArtifact ? (
            <button
              type="button"
              className="tool-call-artifact"
              onClick={() => setShowOutput(true)}
            >
              {t("session.tool.view_full_output")}
            </button>
          ) : outputState === "unavailable" ? (
            <span className="tool-call-output-unavailable">{t("session.tool.output_unavailable")}</span>
          ) : null}
          {tool.errorMessage !== undefined ? (
            <p className="tool-call-error">{tool.errorMessage}</p>
          ) : null}
        </div>
      ) : null}
      {showOutput ? (
        <div className="tool-call-artifact-dialog" role="dialog">
          <div className="tool-call-artifact-head">
            <span>{t("session.tool.full_output")}</span>
            <button type="button" onClick={() => setShowOutput(false)}>
              {t("app.action.close")}
            </button>
          </div>
          <pre className="tool-call-artifact-content">{tool.outputPreview ?? ""}</pre>
          <p className="tool-call-artifact-ref" data-output-ref={tool.outputRef}>
            {t("session.tool.artifact_ref", { p0: tool.outputRef ?? "" })}
          </p>
        </div>
      ) : null}
    </li>
  );
}
