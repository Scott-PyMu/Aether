/**
 * 工作流页：列表（新建/导入/打开/运行状态/导出/删除）+ 工作流编辑器。
 * 编辑器使用自研画布与一句话编排侧栏；旧版 JSON 文本框和手工运行表单已移除。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
  botsIpc as productionBotsIpc,
  type BotsIpc,
} from "./bots";
import { formatDate, hasTranslation, t } from "./i18n";
import { describeIpcError } from "./startup";
import { WorkflowStudio } from "./workflow/WorkflowStudio";
import {
  createEmptyGraph,
  normalizeGraph,
  parseImportFile,
  type WorkflowGraph,
} from "./workflow/graph";
import { downloadGraphFile } from "./workflow/io";
import type { PlannerFn } from "./workflow/planner";
import { createModelPlanner, localPlanner } from "./workflow/planner";
import { WfIcon } from "./workflow/icons";
import {
  workflowIpc as productionWorkflowIpc,
  type WorkflowDetail,
  type WorkflowIpc,
  type WorkflowRunSummary,
  type WorkflowSummary,
} from "./workflows";
import {
  workspacesIpc as productionWorkspacesIpc,
  type WorkspacesIpc,
} from "./workspace";

export interface WorkflowsPageProps {
  /** 工作流 IPC（缺省 = 生产实现；测试可注入替身）。 */
  ipc?: WorkflowIpc;
  botsIpc?: BotsIpc;
  workspacesIpc?: WorkspacesIpc;
  /** 编排规划器（缺省使用离线本地规划器；接入模型时注入）。 */
  planner?: PlannerFn;
  /** 返回工作台。 */
  onBack: () => void;
  /** 测试运行可选的当前会话（缺省时尝试从会话列表取一个）。 */
  sessionId?: string;
  /** 从运行视图打开完整工作流会话（App 切回工作台并打开对应标签）。 */
  onOpenSession?: (sessionId: string) => void;
}

function uniqueWorkflowName(existing: WorkflowSummary[]): string {
  const base = t("wf.list.default_name");
  const names = new Set(existing.map((item) => item.name));
  if (!names.has(base)) {
    return base;
  }
  for (let index = 2; index < 500; index += 1) {
    const candidate = `${base} ${index}`;
    if (!names.has(candidate)) {
      return candidate;
    }
  }
  return `${base} ${Date.now()}`;
}

function formatUpdated(ms: number): string {
  try {
    return formatDate(ms, {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return String(ms);
  }
}

function runStatusLabel(status: string): string {
  const key = `wf.run.status_${status}`;
  return hasTranslation(key) ? t(key) : status;
}

export function WorkflowsPage({
  ipc = productionWorkflowIpc,
  botsIpc = productionBotsIpc,
  workspacesIpc = productionWorkspacesIpc,
  planner,
  onBack,
  sessionId,
  onOpenSession,
}: WorkflowsPageProps) {
  const [items, setItems] = useState<WorkflowSummary[]>([]);
  const [runs, setRuns] = useState<WorkflowRunSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<WorkflowDetail | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<WorkflowSummary | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  /** 生产默认接入真实模型规划器（`workflowIpc.plan`）；测试/离线替身无 plan 时退回本地规划器。 */
  const effectivePlanner = useMemo<PlannerFn>(
    () => planner ?? (ipc.plan ? createModelPlanner(ipc.plan) : localPlanner),
    [ipc, planner],
  );

  const refresh = useCallback(async () => {
    try {
      const [listResult, runResult] = await Promise.allSettled([
        ipc.list(),
        ipc.runList({ limit: 200 }),
      ]);
      if (listResult.status === "fulfilled") {
        setItems(listResult.value.items);
      } else {
        setError(describeIpcError(listResult.reason));
      }
      if (runResult.status === "fulfilled") {
        setRuns(runResult.value.items);
      }
    } finally {
      setLoading(false);
    }
  }, [ipc]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const runsByWorkflow = useMemo(() => {
    const map = new Map<string, WorkflowRunSummary[]>();
    for (const run of runs) {
      const list = map.get(run.workflow_id) ?? [];
      list.push(run);
      map.set(run.workflow_id, list);
    }
    for (const list of map.values()) {
      list.sort((a, b) => b.started_at - a.started_at);
    }
    return map;
  }, [runs]);

  const openWorkflow = useCallback(
    async (workflowId: string) => {
      setError(null);
      setBusy(true);
      try {
        const detail = await ipc.get(workflowId);
        setSelected(detail);
      } catch (failure) {
        setError(describeIpcError(failure));
      } finally {
        setBusy(false);
      }
    },
    [ipc],
  );

  const createWorkflow = useCallback(async () => {
    setError(null);
    setBusy(true);
    try {
      const name = uniqueWorkflowName(items);
      const graph = createEmptyGraph(name);
      const summary = await ipc.create({
        name,
        description: "",
        definition: graph,
      });
      const detail = await ipc.get(summary.workflow_id);
      setSelected(detail);
      await refresh();
    } catch (failure) {
      setError(describeIpcError(failure));
    } finally {
      setBusy(false);
    }
  }, [ipc, items, refresh]);

  const importFile = useCallback(
    async (file: File) => {
      setError(null);
      setBusy(true);
      try {
        const text = await file.text();
        const parsed = parseImportFile(text, file.name.replace(/\.(aether-workflow\.)?json$/i, ""));
        if (!parsed.ok || !parsed.graph) {
          setError(parsed.error ?? t("wf.list.import_failed"));
          return;
        }
        const graph: WorkflowGraph = parsed.graph;
        const summary = await ipc.create({
          name: graph.name,
          description: graph.description,
          definition: graph,
        });
        const detail = await ipc.get(summary.workflow_id);
        setSelected(detail);
        await refresh();
      } catch (failure) {
        setError(describeIpcError(failure));
      } finally {
        setBusy(false);
      }
    },
    [ipc, refresh],
  );

  const exportWorkflow = useCallback(
    async (workflowId: string) => {
      setError(null);
      try {
        const detail = await ipc.get(workflowId);
        const graph = normalizeGraph(detail.definition, detail.name);
        if (!graph) {
          setError(t("wf.legacy.export_blocked"));
          return;
        }
        downloadGraphFile(graph);
      } catch (failure) {
        setError(describeIpcError(failure));
      }
    },
    [ipc],
  );

  const confirmDelete = useCallback(async () => {
    if (!deleteTarget) {
      return;
    }
    setError(null);
    setBusy(true);
    try {
      await ipc.remove(deleteTarget.workflow_id);
      setDeleteTarget(null);
      await refresh();
    } catch (failure) {
      setError(describeIpcError(failure));
      setDeleteTarget(null);
    } finally {
      setBusy(false);
    }
  }, [deleteTarget, ipc, refresh]);

  if (selected) {
    return (
      <div className="overlay" data-testid="overlay-workflows">
        <WorkflowStudio
          key={selected.workflow_id}
          ipc={ipc}
          botsIpc={botsIpc}
          workspacesIpc={workspacesIpc}
          detail={selected}
          planner={effectivePlanner}
          sessionId={sessionId}
          onOpenSession={onOpenSession}
          onSaved={() => {
            void refresh();
          }}
          onExit={() => {
            setSelected(null);
            void refresh();
          }}
        />
      </div>
    );
  }

  return (
    <div className="overlay" data-testid="overlay-workflows">
      <section
        className="wf-list-page"
        data-testid="workflow-page"
        role="dialog"
        aria-modal="true"
        aria-labelledby="wf-list-title"
      >
        <header className="wf-list-header">
          <div>
            <p className="wf-eyebrow">{t("wf.list.eyebrow")}</p>
            <h2 id="wf-list-title">{t("wf.list.title")}</h2>
            <p className="wf-list-subtitle">{t("wf.list.subtitle")}</p>
          </div>
          <div className="wf-list-actions">
            <button
              type="button"
              className="wf-primary-btn"
              data-testid="wf-new"
              disabled={busy}
              onClick={() => void createWorkflow()}
            >
              <WfIcon name="plus" size={14} />
              {t("wf.list.new")}
            </button>
            <button
              type="button"
              className="wf-ghost-btn"
              data-testid="wf-import"
              disabled={busy}
              onClick={() => fileInputRef.current?.click()}
            >
              <WfIcon name="import" size={14} />
              {t("wf.list.import")}
            </button>
            <input
              ref={fileInputRef}
              type="file"
              accept=".json,application/json"
              className="wf-visually-hidden"
              data-testid="wf-import-input"
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = "";
                if (file) {
                  void importFile(file);
                }
              }}
            />
            <button type="button" className="wf-ghost-btn" onClick={() => void refresh()}>
              <WfIcon name="refresh" size={14} />
              {t("wf.list.refresh")}
            </button>
            <button type="button" className="wf-ghost-btn" data-testid="overlay-back" onClick={onBack}>
              {t("app.action.back_to_workbench")}
            </button>
          </div>
        </header>

        {error ? (
          <p className="wf-list-error" role="alert" data-testid="workflow-error">
            <WfIcon name="error" size={15} />
            {error}
          </p>
        ) : null}

        {loading ? (
          <p className="wf-muted">{t("wf.list.loading")}</p>
        ) : items.length === 0 ? (
          <div className="wf-list-empty" data-testid="wf-list-empty">
            <span className="wf-list-empty-icon" aria-hidden="true">
              <WfIcon name="sparkle" size={26} />
            </span>
            <h3>{t("wf.list.empty_title")}</h3>
            <p>{t("wf.list.empty_hint")}</p>
            <div className="wf-inline-actions">
              <button type="button" className="wf-primary-btn" onClick={() => void createWorkflow()}>
                <WfIcon name="plus" size={14} />
                {t("wf.list.new")}
              </button>
              <button type="button" className="wf-ghost-btn" onClick={() => fileInputRef.current?.click()}>
                <WfIcon name="import" size={14} />
                {t("wf.list.import")}
              </button>
            </div>
          </div>
        ) : (
          <ul className="wf-list-grid" data-testid="workflow-list">
            {items.map((item) => {
              const workflowRuns = runsByWorkflow.get(item.workflow_id) ?? [];
              const latest = workflowRuns[0] ?? null;
              const queued = workflowRuns.filter((run) => run.status === "queued").length;
              const pending = workflowRuns.filter(
                (run) => run.status === "paused_for_approval" || run.status === "waiting_approval",
              ).length;
              const running = workflowRuns.filter((run) => run.status === "running").length;
              return (
                <li key={item.workflow_id} className="wf-list-card" data-testid="workflow-item" data-workflow-id={item.workflow_id}>
                  <button
                    type="button"
                    className="wf-list-card-main"
                    disabled={busy}
                    onClick={() => void openWorkflow(item.workflow_id)}
                  >
                    <span className="wf-list-card-icon" aria-hidden="true">
                      <WfIcon name="workflow" size={18} />
                    </span>
                    <span className="wf-list-card-text">
                      <strong>{item.name}</strong>
                      <span className="wf-list-card-desc">
                        {item.description || t("wf.list.no_description")}
                      </span>
                        <span className="wf-list-card-meta">
                        <span>{t("wf.ui.workflows_page.i18n.1")}{item.version}</span>
                        <span>{formatUpdated(item.updated_at)}</span>
                        <span className={`wf-pill${item.enabled ? " is-status is-succeeded" : ""}`}>
                          {item.enabled ? t("wf.topbar.enabled") : t("wf.topbar.disabled")}
                        </span>
                        {latest ? (
                          <span className={`wf-pill is-status is-${latest.status}`}>
                            {t("wf.list.last_run")}{t("wf.ui.workflows_page.i18n.2")}{runStatusLabel(latest.status)}
                          </span>
                        ) : (
                          <span className="wf-pill">{t("wf.list.never_run")}</span>
                        )}
                        {queued + running > 0 ? (
                          <span className="wf-pill is-warning">
                            {t("wf.list.queued_count", { count: queued + running })}
                          </span>
                        ) : null}
                        {pending > 0 ? (
                          <span className="wf-pill is-warning">
                            {t("wf.list.pending_count", { count: pending })}
                          </span>
                        ) : null}
                      </span>
                    </span>
                    <span className="wf-list-card-open">
                      <WfIcon name="chevronRight" size={16} />
                    </span>
                  </button>
                  <div className="wf-list-card-actions">
                    <button
                      type="button"
                      className="wf-ghost-btn"
                      onClick={() => void exportWorkflow(item.workflow_id)}
                    >
                      <WfIcon name="export" size={13} />
                      {t("wf.list.export")}
                    </button>
                    <button
                      type="button"
                      className="wf-ghost-btn is-danger"
                      data-testid="wf-delete"
                      onClick={() => setDeleteTarget(item)}
                    >
                      <WfIcon name="trash" size={13} />
                      {t("wf.list.delete")}
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}

        {deleteTarget ? (
          <div className="wf-modal-backdrop" role="presentation">
            <section
              className="wf-modal"
              role="dialog"
              aria-modal="true"
              aria-labelledby="wf-delete-title"
              data-testid="wf-delete-dialog"
            >
              <header className="wf-modal-head">
                <h2 id="wf-delete-title">{t("wf.delete.title")}</h2>
                <p>{t("wf.delete.hint", { p0: deleteTarget.name })}</p>
              </header>
              <p className="wf-inline-alert is-warning">
                <WfIcon name="warning" size={15} />
                {t("wf.delete.irreversible")}
              </p>
              <div className="wf-modal-actions">
                <button
                  type="button"
                  className="wf-ghost-btn"
                  disabled={busy}
                  onClick={() => setDeleteTarget(null)}
                >
                  {t("wf.action.cancel")}
                </button>
                <button
                  type="button"
                  className="wf-danger-btn"
                  data-testid="wf-delete-confirm"
                  disabled={busy}
                  onClick={() => void confirmDelete()}
                >
                  {t("wf.delete.confirm")}
                </button>
              </div>
            </section>
          </div>
        ) : null}
      </section>
    </div>
  );
}
