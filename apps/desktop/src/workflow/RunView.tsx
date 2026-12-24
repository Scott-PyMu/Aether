/**
 * 运行视图：顶部测试标记/状态/来源/最终交付物；下方快照图、节点尝试、
 * 审批、产物、日志、完整会话与并行改动。只读展示，不提供外部重试入口。
 */
import { useMemo, useState } from "react";

import { formatDate, hasTranslation, t } from "../i18n";
import { Markdown } from "../markdown";
import type { WorkflowRunDetail } from "../workflows";
import { FlowCanvas } from "./FlowCanvas";
import type { WorkflowGraph } from "./graph";
import { WfIcon } from "./icons";

export interface RunArtifactView {
  id?: string;
  name: string;
  kind: string;
  size?: number;
  final?: boolean;
  preview?: string;
  path?: string;
}

export interface RunLogView {
  at?: number;
  message: string;
  technical?: string;
  level?: "info" | "warning" | "error";
}

export interface RunApprovalView {
  id: string;
  node_id?: string;
  node_title: string;
  status: string;
  version?: number;
  requested_at?: number;
  decided_at?: number;
  decision?: string;
  note?: string;
  rework_target?: string | null;
}

export interface RunChangesView {
  branch?: string;
  base_branch?: string;
  commits?: string[];
  files?: Array<{ path: string; status: string; binary?: boolean }>;
  baseline_dirty?: boolean;
}

export interface ExtendedRunDetail extends WorkflowRunDetail {
  source?: string;
  test_mode?: boolean;
  run_kind?: string;
  logs?: RunLogView[];
  artifacts?: RunArtifactView[];
  approvals?: RunApprovalView[];
  changes?: RunChangesView | null;
}

export interface RunViewProps {
  run: ExtendedRunDetail;
  graph: WorkflowGraph;
  onBack: () => void;
  onCancel: (runId: string) => void;
  onDeleteRun?: () => void;
  onOpenSession?: (sessionId: string) => void;
  onOpenArtifact?: (artifact: RunArtifactView) => void;
  onSaveArtifact?: (artifact: RunArtifactView) => void;
  onMerge?: () => void;
  onDiscard?: () => void;
  onRetry?: () => void;
  onResolveApproval?: (
    approval: RunApprovalView,
    decision: "approve" | "reject" | "rework",
    note?: string,
    reworkTarget?: string,
  ) => void | Promise<void>;
  busy?: boolean;
}

const ACTIVE_STATUSES = new Set(["queued", "running", "paused_for_approval", "waiting_approval"]);

function statusLabel(status: string): string {
  const keys: Record<string, string> = {
    queued: "wf.run.status_queued",
    running: "wf.run.status_running",
    succeeded: "wf.run.status_succeeded",
    failed: "wf.run.status_failed",
    cancelled: "wf.run.status_cancelled",
    interrupted: "wf.run.status_interrupted",
    paused_for_approval: "wf.run.status_waiting",
    waiting_approval: "wf.run.status_waiting",
    rejected: "wf.run.status_rejected",
    timeout: "wf.run.status_timeout",
    skipped: "wf.run.status_skipped",
  };
  return keys[status] ? t(keys[status]!) : status;
}

function formatTime(value: number | null | undefined): string {
  if (!value) {
    return "—";
  }
  try {
    return formatDate(value, {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return String(value);
  }
}

function artifactKindLabel(kind: string): string {
  const key = `wf.run.artifact_kind_${kind}`;
  return hasTranslation(key) ? t(key) : kind;
}

function nodeAttemptStatusClass(status: string): string {
  if (status === "failed" || status === "timeout" || status === "error") {
    return "is-error";
  }
  if (status === "succeeded" || status === "success") {
    return "is-success";
  }
  if (status === "running" || status === "queued" || status === "pending") {
    return "is-running";
  }
  if (status === "paused_for_approval" || status === "waiting_approval") {
    return "is-warning";
  }
  return "";
}

function upstreamApprovalBots(
  graph: WorkflowGraph,
  approvalNodeId?: string,
): Array<{ id: string; title: string }> {
  if (!approvalNodeId) {
    return [];
  }
  const reachable = new Set<string>();
  const queue = [approvalNodeId];
  while (queue.length > 0) {
    const current = queue.shift();
    if (!current) {
      continue;
    }
    for (const edge of graph.edges) {
      if (edge.to_node === current && !reachable.has(edge.from_node)) {
        reachable.add(edge.from_node);
        queue.push(edge.from_node);
      }
    }
  }
  return graph.nodes
    .filter(
      (node) =>
        reachable.has(node.id) && node.type === "bot" && !node.placeholder && node.bot_id,
    )
    .map((node) => ({ id: node.id, title: node.title || node.id }));
}

export function RunView({
  run,
  graph,
  onBack,
  onCancel,
  onDeleteRun,
  onOpenSession,
  onOpenArtifact,
  onSaveArtifact,
  onMerge,
  onDiscard,
  onRetry,
  onResolveApproval,
  busy = false,
}: RunViewProps) {
  const [expandedLog, setExpandedLog] = useState<number | null>(null);
  const [approvalNotes, setApprovalNotes] = useState<Record<string, string>>({});
  const [approvalTargets, setApprovalTargets] = useState<Record<string, string>>({});
  const isTest = run.test_mode === true || run.run_kind === "test" || run.source === "test";
  const active = ACTIVE_STATUSES.has(run.status);
  const runNodeStatus = useMemo(() => {
    const map: Record<string, { status: string; attempt?: number }> = {};
    for (const node of run.nodes ?? []) {
      const existing = map[node.node_id];
      if (!existing || node.attempt >= (existing.attempt ?? 0)) {
        map[node.node_id] = { status: node.status, attempt: node.attempt };
      }
    }
    return map;
  }, [run.nodes]);

  const finalArtifacts = useMemo(() => {
    const explicit = (run.artifacts ?? []).filter((artifact) => artifact.final);
    if (explicit.length > 0) {
      return explicit;
    }
    const names = new Set<string>();
    for (const node of graph.nodes) {
      if (node.type === "output") {
        for (const deliverable of node.deliverables) {
          names.add(deliverable.name || t("wf.run_view.i18n.1"));
        }
      }
    }
    return [...names].map<RunArtifactView>((name) => ({
      name,
      kind: /pdf/i.test(name) ? "pdf" : "file",
      final: true,
    }));
  }, [graph.nodes, run.artifacts]);

  const nodeStatuses = run.nodes ?? [];

  const approvals = run.approvals ?? [];
  const logs = run.logs ?? [];
  const changes = run.changes ?? null;

  return (
    <section
      className="wf-run-page"
      data-testid="workflow-run-view"
      data-run-id={run.workflow_run_id}
      data-status={run.status}
      aria-label={t("wf.run.title")}
    >
      <header className="wf-run-head">
        <div className="wf-run-head-main">
          <button type="button" className="wf-ghost-btn" onClick={onBack} data-testid="wf-run-back">
            <WfIcon name="chevronRight" size={14} className="wf-flip-x" />
            {t("wf.run.back")}
          </button>
          <div className="wf-run-title-row">
            <h2>{t("wf.run.title")}</h2>
            {isTest ? (
              <span className="wf-pill is-test" data-testid="wf-run-test-badge">
                {t("wf.run.test_badge")}
              </span>
            ) : null}
            <span className={`wf-pill is-status is-${run.status}`} data-testid="wf-run-status">
              {statusLabel(run.status)}
            </span>
            <span className="wf-pill is-source">
              {run.source
                ? t(`wf.run.source_${run.source}`)
                : isTest
                  ? t("wf.run.source_test")
                  : t("wf.run.source_trigger")}
            </span>
          </div>
          <dl className="wf-run-meta">
            <div>
              <dt>{t("wf.run.run_id")}</dt>
              <dd className="wf-mono">{run.workflow_run_id}</dd>
            </div>
            <div>
              <dt>{t("wf.run.started_at")}</dt>
              <dd>{formatTime(run.started_at)}</dd>
            </div>
            <div>
              <dt>{t("wf.run.finished_at")}</dt>
              <dd>{formatTime(run.finished_at)}</dd>
            </div>
            {run.definition_version !== undefined ? (
              <div>
                <dt>{t("wf.run.snapshot_version")}</dt>
                <dd>{t("wf.run_view.i18n.2")}{run.definition_version}</dd>
              </div>
            ) : null}
          </dl>
        </div>
        <div className="wf-run-actions">
          {active ? (
            <button
              type="button"
              className="wf-danger-btn"
              disabled={busy}
              data-testid="wf-run-cancel"
              onClick={() => onCancel(run.workflow_run_id)}
            >
              {t("wf.run.cancel")}
            </button>
          ) : null}
          {!active && onDeleteRun ? (
            <button
              type="button"
              className="wf-ghost-btn is-danger"
              disabled={busy}
              data-testid="wf-run-delete"
              onClick={onDeleteRun}
            >
              {t("wf.run.delete")}
            </button>
          ) : null}
          {run.session_id && onOpenSession ? (
            <button
              type="button"
              className="wf-ghost-btn"
              data-testid="wf-run-open-session"
              onClick={() => onOpenSession(run.session_id!)}
            >
              <WfIcon name="chat" size={14} />
              {t("wf.run.open_session")}
            </button>
          ) : null}
        </div>
      </header>

      {run.error ? (
        <div className="wf-run-error" role="alert" data-testid="wf-run-error">
          <WfIcon name="error" size={16} />
          <div>
            <p>{run.error}</p>
            {onRetry ? (
              <button type="button" className="wf-link-btn" onClick={onRetry}>
                {t("wf.action.retry")}
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      <section className="wf-run-deliverables" aria-label={t("wf.run.final_deliverables")}>
        <h3>{t("wf.run.final_deliverables")}</h3>
        {finalArtifacts.length === 0 ? (
          <p className="wf-muted">{t("wf.run.no_deliverables")}</p>
        ) : (
          <div className="wf-artifact-grid">
            {finalArtifacts.map((artifact) => (
              <article className="wf-artifact-card is-final" key={`${artifact.name}-${artifact.path ?? ""}`}>
                <div className="wf-artifact-icon" aria-hidden="true">
                  <WfIcon name="file" size={18} />
                </div>
                <div className="wf-artifact-info">
                  <strong>{artifact.name}</strong>
                  <span>
                    {artifactKindLabel(artifact.kind)}
                    {artifact.size !== undefined ? ` · ${Math.max(1, Math.round(artifact.size / 1024))} KB` : ""}
                  </span>
                </div>
                <div className="wf-artifact-actions">
                  {onOpenArtifact ? (
                    <button
                      type="button"
                      className="wf-ghost-btn"
                      data-testid={`wf-artifact-open-${artifact.name}`}
                      onClick={() => onOpenArtifact(artifact)}
                    >
                      {t("wf.run.open")}
                    </button>
                  ) : null}
                  {onSaveArtifact ? (
                    <button
                      type="button"
                      className="wf-ghost-btn"
                      data-testid={`wf-artifact-save-${artifact.name}`}
                      onClick={() => onSaveArtifact(artifact)}
                    >
                      {t("wf.run.save_as")}
                    </button>
                  ) : null}
                </div>
                {artifact.preview && artifact.kind === "image" ? (
                  <img
                    src={artifact.preview}
                    alt={artifact.name}
                    className="wf-artifact-thumb"
                    data-testid={`wf-artifact-preview-${artifact.name}`}
                  />
                ) : null}
                {artifact.kind === "pdf" ? (
                  <button
                    type="button"
                    className="wf-artifact-pdf-open"
                    data-testid={`wf-artifact-preview-${artifact.name}`}
                    disabled={!onOpenArtifact}
                    onClick={() => onOpenArtifact?.(artifact)}
                  >
                    {t("wf.run.open_pdf_preview")}
                  </button>
                ) : null}
                {artifact.preview && artifact.kind === "markdown" ? (
                  <div
                    className="wf-artifact-markdown"
                    data-testid={`wf-artifact-preview-${artifact.name}`}
                  >
                    <Markdown text={artifact.preview.slice(0, 4096)} />
                  </div>
                ) : null}
                {artifact.preview &&
                (artifact.kind === "text" || artifact.kind === "directory") ? (
                  <pre
                    className="wf-artifact-text"
                    data-testid={`wf-artifact-preview-${artifact.name}`}
                  >
                    {artifact.preview.slice(0, 1200)}
                  </pre>
                ) : null}
              </article>
            ))}
          </div>
        )}
      </section>

      <div className="wf-run-grid">
        <section className="wf-run-card wf-run-snapshot">
          <header className="wf-run-card-head">
            <h3>{t("wf.run.snapshot_graph")}</h3>
            <span className="wf-muted">{t("wf.run.snapshot_hint")}</span>
          </header>
          <div className="wf-run-canvas-wrap">
            <FlowCanvas
              graph={graph}
              selectedNodeId={null}
              selectedEdgeId={null}
              issues={[]}
              readOnly
              runNodeStatus={runNodeStatus}
              onSelectNode={() => {}}
              onSelectEdge={() => {}}
              onMoveNodes={() => {}}
              onConnect={() => {}}
              onDeleteNode={() => {}}
              onDeleteEdge={() => {}}
              onDropPayload={() => {}}
            />
          </div>
        </section>

        <section className="wf-run-card">
          <header className="wf-run-card-head">
            <h3>{t("wf.run.node_attempts")}</h3>
          </header>
          {nodeStatuses.length === 0 ? (
            <p className="wf-muted">{t("wf.run.no_attempts")}</p>
          ) : (
            <ul className="wf-attempt-list" data-testid="workflow-node-status">
              {nodeStatuses.map((node) => (
                <li
                  key={node.node_run_id}
                  className={nodeAttemptStatusClass(node.status)}
                  data-testid="wf-run-node"
                  data-node-id={node.node_id}
                  data-attempt={node.attempt}
                  data-status={node.status}
                >
                  <div className="wf-attempt-head">
                    <strong>{node.node_id}</strong>
                    <span className={`wf-pill is-status is-${node.status}`}>
                      {statusLabel(node.status)}
                    </span>
                    <span className="wf-muted">#{node.attempt}</span>
                  </div>
                  <div className="wf-attempt-meta">
                    <span>{formatTime(node.started_at)}</span>
                    <span>→</span>
                    <span>{formatTime(node.finished_at)}</span>
                  </div>
                  {node.error ? <p className="wf-error-text">{node.error}</p> : null}
                  {node.result_summary ? (
                    <p className="wf-attempt-result">{node.result_summary}</p>
                  ) : null}
                  {node.session_id && onOpenSession ? (
                    <button
                      type="button"
                      className="wf-link-btn"
                      data-testid={`wf-node-session-${node.node_run_id}`}
                      onClick={() => onOpenSession(node.session_id!)}
                    >
                      {t("wf.run.open_session")}
                    </button>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="wf-run-card">
          <header className="wf-run-card-head">
            <h3>{t("wf.run.approvals")}</h3>
          </header>
          {approvals.length === 0 ? (
            <p className="wf-muted">{t("wf.run.no_approvals")}</p>
          ) : (
            <ul className="wf-approval-list">
              {approvals.map((approval) => {
                const candidates = upstreamApprovalBots(graph, approval.node_id);
                const approvalNode = graph.nodes.find(
                  (node) => node.id === approval.node_id && node.type === "approval",
                );
                const maxRework =
                  approvalNode && approvalNode.type === "approval" ? approvalNode.max_rework : 1;
                const usedRework = approvals.filter(
                  (item) => item.node_id === approval.node_id && item.status === "reworked",
                ).length;
                const target = approvalTargets[approval.id] ?? candidates[0]?.id ?? "";
                const note = approvalNotes[approval.id]?.trim() ?? "";
                const reworkBlocked = candidates.length === 0 || usedRework >= maxRework;
                return (
                <li key={approval.id}>
                  <div className="wf-attempt-head">
                    <strong>{approval.node_title}</strong>
                    <span className="wf-pill">{approval.status}</span>
                  </div>
                  <p className="wf-muted">
                    {t("wf.run.approval_requested")} {formatTime(approval.requested_at)}
                  </p>
                  {approval.decision ? (
                    <p>
                      {t("wf.run.approval_decision")}{t("wf.run_view.i18n.3")}{approval.decision}
                      {approval.note ? t("wf.run_view.i18n.4", { p0: (approval.note) }) : ""}
                    </p>
                  ) : null}
                  {approval.status === "pending" && onResolveApproval ? (
                    <>
                    <div className="wf-approval-actions">
                      <input
                        type="text"
                        value={approvalNotes[approval.id] ?? ""}
                        placeholder={t("wf.run.approval_note_placeholder")}
                        aria-label={t("wf.run.approval_note_placeholder")}
                        onChange={(event) =>
                          setApprovalNotes((current) => ({
                            ...current,
                            [approval.id]: event.target.value,
                          }))
                        }
                      />
                      <button
                        type="button"
                        className="wf-primary-btn"
                        disabled={busy}
                        data-testid={`wf-approval-approve-${approval.id}`}
                        onClick={() =>
                          void onResolveApproval(
                            approval,
                            "approve",
                            note || undefined,
                          )
                        }
                      >
                        {t("wf.run.approval_approve")}
                      </button>
                      <button
                        type="button"
                        className="wf-danger-btn"
                        disabled={busy}
                        data-testid={`wf-approval-reject-${approval.id}`}
                        onClick={() =>
                          void onResolveApproval(
                            approval,
                            "reject",
                            note || undefined,
                          )
                        }
                      >
                        {t("wf.run.approval_reject")}
                      </button>
                    </div>
                    {candidates.length > 0 ? (
                      <div className="wf-approval-rework">
                        <select
                          data-testid={`wf-approval-target-${approval.id}`}
                          aria-label={t("wf.run.approval_rework_target")}
                          value={target}
                          disabled={busy || usedRework >= maxRework}
                          onChange={(event) =>
                            setApprovalTargets((current) => ({
                              ...current,
                              [approval.id]: event.target.value,
                            }))
                          }
                        >
                          {candidates.map((candidate) => (
                            <option key={candidate.id} value={candidate.id}>
                              {candidate.title}
                            </option>
                          ))}
                        </select>
                        <button
                          type="button"
                          className="wf-ghost-btn"
                          disabled={busy || reworkBlocked || !note}
                          data-testid={`wf-approval-rework-${approval.id}`}
                          title={
                            reworkBlocked
                              ? usedRework >= maxRework
                                ? t("wf.run.rework_limit_reached")
                                : t("wf.run.rework_no_target")
                              : undefined
                          }
                          onClick={() =>
                            void onResolveApproval(approval, "rework", note, target)
                          }
                        >
                          {t("wf.run.approval_rework")}
                        </button>
                      </div>
                    ) : null}
                    {reworkBlocked ? (
                      <p className="wf-muted" data-testid={`wf-approval-rework-hint-${approval.id}`}>
                        {usedRework >= maxRework
                          ? t("wf.run.rework_limit_reached")
                          : t("wf.run.rework_no_target")}
                      </p>
                    ) : null}
                    </>
                  ) : null}
                </li>
                );
              })}
            </ul>
          )}
        </section>

        <section className="wf-run-card">
          <header className="wf-run-card-head">
            <h3>{t("wf.run.all_artifacts")}</h3>
          </header>
          {(run.artifacts ?? []).length === 0 ? (
            <p className="wf-muted">{t("wf.run.no_artifacts")}</p>
          ) : (
            <ul className="wf-artifact-list">
              {(run.artifacts ?? []).map((artifact) => (
                <li key={`${artifact.name}-${artifact.path ?? ""}`}>
                  <WfIcon name="file" size={14} />
                  <span>{artifact.name}</span>
                  <span className="wf-muted">{artifactKindLabel(artifact.kind)}</span>
                  {onOpenArtifact ? (
                    <button
                      type="button"
                      className="wf-ghost-btn"
                      data-testid={`wf-artifact-list-open-${artifact.name}`}
                      onClick={() => onOpenArtifact(artifact)}
                    >
                      {t("wf.run.open")}
                    </button>
                  ) : null}
                  {onSaveArtifact ? (
                    <button
                      type="button"
                      className="wf-ghost-btn"
                      data-testid={`wf-artifact-list-save-${artifact.name}`}
                      onClick={() => onSaveArtifact(artifact)}
                    >
                      {t("wf.run.save_as")}
                    </button>
                  ) : null}
                  {artifact.preview && artifact.kind === "image" ? (
                    <img
                      src={artifact.preview}
                      alt={artifact.name}
                      className="wf-artifact-thumb"
                      data-testid={`wf-artifact-list-preview-${artifact.name}`}
                    />
                  ) : null}
                  {artifact.kind === "pdf" ? (
                    <button
                      type="button"
                      className="wf-artifact-pdf-open"
                      data-testid={`wf-artifact-list-preview-${artifact.name}`}
                      disabled={!onOpenArtifact}
                      onClick={() => onOpenArtifact?.(artifact)}
                    >
                      {t("wf.run.open_pdf_preview")}
                    </button>
                  ) : null}
                  {artifact.preview && artifact.kind === "markdown" ? (
                    <div
                      className="wf-artifact-markdown"
                      data-testid={`wf-artifact-list-preview-${artifact.name}`}
                    >
                      <Markdown text={artifact.preview.slice(0, 4096)} />
                    </div>
                  ) : null}
                  {artifact.preview &&
                  (artifact.kind === "text" || artifact.kind === "directory") ? (
                    <pre
                      className="wf-artifact-text"
                      data-testid={`wf-artifact-list-preview-${artifact.name}`}
                    >
                      {artifact.preview.slice(0, 1200)}
                    </pre>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="wf-run-card wf-run-logs">
          <header className="wf-run-card-head">
            <h3>{t("wf.run.logs")}</h3>
          </header>
          {logs.length === 0 ? (
            <p className="wf-muted">{t("wf.run.no_logs")}</p>
          ) : (
            <ol className="wf-log-list">
              {logs.map((log, index) => (
                <li key={index} className={`is-${log.level ?? "info"}`}>
                  <span className="wf-log-time">{formatTime(log.at)}</span>
                  <span className="wf-log-message">{log.message}</span>
                  {log.technical ? (
                    <details
                      className="wf-log-tech"
                      open={expandedLog === index}
                      onToggle={(event) =>
                        setExpandedLog(
                          (event.currentTarget as HTMLDetailsElement).open ? index : null,
                        )
                      }
                    >
                      <summary>{t("wf.run.technical_details")}</summary>
                      <code>{log.technical}</code>
                    </details>
                  ) : null}
                </li>
              ))}
            </ol>
          )}
        </section>

        {changes ? (
          <section className="wf-run-card wf-run-changes">
            <header className="wf-run-card-head">
              <h3>{t("wf.run.parallel_changes")}</h3>
            </header>
            <dl className="wf-run-meta">
              {changes.base_branch ? (
                <div>
                  <dt>{t("wf.run.base_branch")}</dt>
                  <dd>{changes.base_branch}</dd>
                </div>
              ) : null}
              {changes.branch ? (
                <div>
                  <dt>{t("wf.run.run_branch")}</dt>
                  <dd className="wf-mono">{changes.branch}</dd>
                </div>
              ) : null}
            </dl>
            {changes.baseline_dirty ? (
              <p className="wf-inline-alert is-warning">
                <WfIcon name="warning" size={14} />
                {t("wf.run.baseline_dirty")}
              </p>
            ) : null}
            {(changes.commits ?? []).length > 0 ? (
              <ul className="wf-commit-list">
                {(changes.commits ?? []).map((commit) => (
                  <li key={commit} className="wf-mono">
                    {commit}
                  </li>
                ))}
              </ul>
            ) : null}
            {(changes.files ?? []).length > 0 ? (
              <ul className="wf-change-list">
                {(changes.files ?? []).map((file) => (
                  <li key={`${file.status}-${file.path}`}>
                    <span className="wf-change-badge">{file.status}</span>
                    <span className="wf-mono">{file.path}</span>
                    {file.binary ? <span className="wf-muted">{t("wf.run_view.i18n.5")}{t("wf.run.binary_file")}{t("wf.run_view.i18n.6")}</span> : null}
                  </li>
                ))}
              </ul>
            ) : null}
            <div className="wf-inline-actions">
              <button
                type="button"
                className="wf-primary-btn"
                disabled={busy}
                data-testid="wf-run-merge"
                onClick={onMerge}
              >
                {t("wf.run.merge_to_base")}
              </button>
              <button
                type="button"
                className="wf-danger-btn"
                disabled={busy}
                data-testid="wf-run-discard"
                onClick={onDiscard}
              >
                {t("wf.run.discard")}
              </button>
            </div>
          </section>
        ) : null}
      </div>
    </section>
  );
}
