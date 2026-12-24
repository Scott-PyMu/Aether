/**
 * 工作流编辑器（Studio）：画布 + 资源栏 + 编排对话/节点设置 + 自动保存/冲突处理 + 测试运行。
 *
 * 自动保存口径：
 * - 连续输入防抖 400ms；同一时刻只允许一个保存请求在途，后续操作留到下一批；
 * - 切换到运行视图、测试、启用、导出或退出前必须等待保存确认；
 * - 保存失败保留本地修改并提示重试，不显示“已保存”；
 * - 版本冲突拉取最新图，仅当受影响实体未被对方改动时重放，否则逐项让用户选择。
 */
import { client } from "@aether/protocol";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
} from "react";

import type { BotEntry, BotSaveInput, BotsIpc } from "../bots";
import { describeIpcError, ipcErrorCode } from "../startup";
import { t } from "../i18n";
import type { WorkflowDetail, WorkflowIpc } from "../workflows";
import { artifactOpenUrl } from "../workflows";
import type { WorkspaceSummary, WorkspacesIpc } from "../workspace";
import { FlowCanvas, type CanvasDropPayload } from "./FlowCanvas";
import {
  applyOperations,
  autoLayoutGraph,
  blockingIssues,
  cloneGraph,
  createBotNode,
  createEmptyGraph,
  createNodeByType,
  detectConflicts,
  findFreePosition,
  findNode,
  issueCounts,
  normalizeGraph,
  pruneDanglingConditionRefs,
  replayOperations,
  updateGraphMeta,
  validateGraph,
  type GraphConflict,
  type GraphEdge,
  type GraphIssue,
  type GraphNode,
  type GraphNodeType,
  type GraphOperation,
  type OrchestrationArchive,
  type Position,
  type WorkflowGraph,
} from "./graph";
import { NodeInspector, type InspectorBotOption } from "./NodeInspector";
import { OrchestrationPanel } from "./OrchestrationPanel";
import { RunView, type ExtendedRunDetail, type RunArtifactView } from "./RunView";
import { WfIcon } from "./icons";
import { downloadGraphFile } from "./io";
import type { PlannerBot, PlannerFn } from "./planner";

export interface WorkflowStudioProps {
  ipc: WorkflowIpc;
  botsIpc: BotsIpc;
  workspacesIpc: WorkspacesIpc;
  detail: WorkflowDetail;
  sessionId?: string;
  planner?: PlannerFn;
  onSaved?: (detail: WorkflowDetail) => void;
  onOpenSession?: (sessionId: string) => void;
  onExit: () => void;
}

const ACTIVE_RUN_STATUSES = new Set([
  "queued",
  "preparing",
  "running",
  "paused_for_approval",
  "waiting_approval",
  "cancelling",
]);

const SAVE_DEBOUNCE_MS = 400;

interface ConflictModalState {
  remote: WorkflowGraph;
  latestVersion: number;
  conflicts: GraphConflict[];
  localOps: GraphOperation[];
  resolution: Record<string, "mine" | "theirs">;
}

interface NewBotDraft {
  nodeId: string;
  name: string;
  persona: string;
  model: string;
  tools: string;
  runtimeId: string;
}

function botsContextOf(bots: BotEntry[]): Record<string, { exists: boolean; authorized: boolean }> {
  const map: Record<string, { exists: boolean; authorized: boolean }> = {};
  for (const bot of bots) {
    map[bot.id] = { exists: true, authorized: bot.accepts_from.includes("workflow") };
  }
  return map;
}

function isConflictFailure(failure: unknown): boolean {
  if (ipcErrorCode(failure) === "workflow_version_conflict") {
    return true;
  }
  return (
    typeof failure === "object" &&
    failure !== null &&
    (failure as { business_code?: unknown }).business_code === "workflow_version_conflict"
  );
}

function conflictValueLabel(value: unknown): string {
  if (value === null || value === undefined) {
    return t("wf.conflict.deleted");
  }
  if (typeof value === "string") {
    return value || t("wf.conflict.empty");
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (typeof record.title === "string") {
      return record.title || t("wf.conflict.untitled");
    }
    if (typeof record.artifact === "string") {
      return record.artifact;
    }
    if (typeof record.name === "string") {
      return record.name;
    }
  }
  return t("wf.conflict.changed");
}

function layoutMoves(before: WorkflowGraph, after: WorkflowGraph): Array<{ node_id: string; position: Position }> {
  const beforePositions = new Map<string, Position>();
  const afterPositions = new Map<string, Position>();
  const collect = (graph: WorkflowGraph, target: Map<string, Position>) => {
    for (const node of graph.nodes) {
      target.set(node.id, node.position);
      if (node.type === "loop") {
        for (const inner of node.body.nodes) {
          target.set(inner.id, inner.position);
        }
      }
    }
  };
  collect(before, beforePositions);
  collect(after, afterPositions);
  const moves: Array<{ node_id: string; position: Position }> = [];
  for (const [nodeId, position] of afterPositions) {
    const previous = beforePositions.get(nodeId);
    if (!previous || previous.x !== position.x || previous.y !== position.y) {
      moves.push({ node_id: nodeId, position });
    }
  }
  return moves;
}

function localDateTimeInput(ms = Date.now()): string {
  const date = new Date(ms);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function WorkflowStudio({
  ipc,
  botsIpc,
  workspacesIpc,
  detail,
  sessionId,
  planner,
  onSaved,
  onOpenSession,
  onExit,
}: WorkflowStudioProps) {
  const [initialGraph] = useState<WorkflowGraph>(() => {
    const normalized = normalizeGraph(detail.definition, detail.name);
    return normalized ?? createEmptyGraph(detail.name || t("wf.workflow_studio.i18n.1"));
  });
  const [legacy] = useState(() => normalizeGraph(detail.definition, detail.name) === null);
  const [graph, setGraph] = useState<WorkflowGraph>(initialGraph);
  const graphRef = useRef<WorkflowGraph>(initialGraph);
  const baseGraphRef = useRef<WorkflowGraph>(cloneGraph(initialGraph));
  const confirmedVersionRef = useRef<number>(detail.version);
  const pendingOpsRef = useRef<GraphOperation[]>([]);
  const savingRef = useRef(false);
  const savingPromiseRef = useRef<Promise<boolean> | null>(null);
  const saveAgainRef = useRef(false);
  const saveTimerRef = useRef<number | null>(null);
  const performSaveRef = useRef<() => Promise<boolean>>(async () => true);
  const mountedRef = useRef(true);
  const onSavedRef = useRef(onSaved);
  onSavedRef.current = onSaved;

  const [bots, setBots] = useState<BotEntry[]>([]);
  const botsRef = useRef<BotEntry[]>([]);
  botsRef.current = bots;
  const [workspaces, setWorkspaces] = useState<WorkspaceSummary[]>([]);
  const workspacesRef = useRef<WorkspaceSummary[]>([]);
  workspacesRef.current = workspaces;
  const [catalogError, setCatalogError] = useState<string | null>(null);

  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);
  const [sidebarTab, setSidebarTab] = useState<"chat" | "settings">("chat");
  const [saveState, setSaveState] = useState<"saved" | "dirty" | "saving" | "error" | "conflict">("saved");
  const [saveError, setSaveError] = useState<string | null>(null);
  const [lastSavedAt, setLastSavedAt] = useState<number | null>(null);
  const [conflictModal, setConflictModal] = useState<ConflictModalState | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [showEnableReasons, setShowEnableReasons] = useState(false);
  const [showProblems, setShowProblems] = useState(false);
  const [currentRun, setCurrentRun] = useState<ExtendedRunDetail | null>(null);
  const [runBusy, setRunBusy] = useState(false);

  const [testOpen, setTestOpen] = useState(false);
  const [testTriggerId, setTestTriggerId] = useState("");
  const [testWorkspaceId, setTestWorkspaceId] = useState("");
  const [testTime, setTestTime] = useState(() => localDateTimeInput());
  const [testSample, setTestSample] = useState("");
  const [testBusy, setTestBusy] = useState(false);
  const [testError, setTestError] = useState<string | null>(null);

  const [newBotDraft, setNewBotDraft] = useState<NewBotDraft | null>(null);
  const [newBotBusy, setNewBotBusy] = useState(false);
  const [newBotError, setNewBotError] = useState<string | null>(null);
  const [newBotRuntimes, setNewBotRuntimes] = useState<Array<{ id: string; name: string }>>([]);

  const legacyGraph = legacy;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      const hadPendingTimer = saveTimerRef.current !== null;
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      // 离开页面（例如按 Esc 返回工作台）时若仍有未提交修改，立即发起一次保存。
      if (hadPendingTimer && pendingOpsRef.current.length > 0) {
        void performSaveRef.current();
      }
    };
  }, []);

  useEffect(() => {
    let active = true;
    void Promise.allSettled([botsIpc.listBots(), workspacesIpc.list()]).then(([botsResult, workspacesResult]) => {
      if (!active) {
        return;
      }
      const failures: string[] = [];
      if (botsResult.status === "fulfilled") {
        setBots(botsResult.value);
      } else {
        failures.push(describeIpcError(botsResult.reason));
      }
      if (workspacesResult.status === "fulfilled") {
        setWorkspaces(workspacesResult.value.workspaces);
      } else {
        failures.push(describeIpcError(workspacesResult.reason));
      }
      setCatalogError(failures.length > 0 ? failures.join(t("wf.workflow_studio.i18n.2")) : null);
    });
    return () => {
      active = false;
    };
  }, [botsIpc, workspacesIpc]);

  useEffect(() => {
    if (!notice) {
      return undefined;
    }
    const timer = window.setTimeout(() => setNotice(null), 3600);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const plannerBots = useMemo<PlannerBot[]>(
    () =>
      bots.map((bot) => ({
        id: bot.id,
        name: bot.name,
        description: bot.description,
        tools: bot.tool_allowlist,
        authorized: bot.accepts_from.includes("workflow"),
      })),
    [bots],
  );

  const inspectorBots = useMemo<InspectorBotOption[]>(
    () =>
      bots.map((bot) => ({
        id: bot.id,
        name: bot.name,
        available: bot.availability.available,
        authorized: bot.accepts_from.includes("workflow"),
        description: bot.description,
      })),
    [bots],
  );

  const artifactFileName = useCallback((artifact: RunArtifactView): string => {
    const raw = artifact.name.split(/[\\/]/).filter(Boolean).pop() ?? "artifact";
    return raw.replace(/[<>:"|?*]/g, "_") || "artifact";
  }, []);

  const openArtifact = useCallback(
    (artifact: RunArtifactView) => {
      if (!currentRun || !artifact.id) {
        setNotice(t("wf.notice.artifact_unavailable"));
        return;
      }
      // Electron main 拦截该自定义 URL：向 daemon 导出到临时目录后交系统默认查看器，
      // 避免被 CSP frame-src 'none' / 导航白名单拦截。
      window.open(
        artifactOpenUrl(currentRun.workflow_run_id, artifact.id),
        "_blank",
        "noopener,noreferrer",
      );
    },
    [currentRun],
  );

  const saveArtifact = useCallback(
    async (artifact: RunArtifactView) => {
      if (
        !currentRun ||
        !artifact.id ||
        !ipc.artifactExport ||
        !ipc.pickSavePath ||
        !ipc.pickDirectoryPath
      ) {
        setNotice(t("wf.notice.artifact_unavailable"));
        return;
      }
      setRunBusy(true);
      try {
        let targetPath: string | null;
        if (artifact.kind === "directory") {
          const directory = await ipc.pickDirectoryPath();
          if (!directory) {
            return;
          }
          const separator = directory.includes("\\") ? "\\" : "/";
          targetPath = `${directory.replace(/[\\/]+$/, "")}${separator}${artifactFileName(artifact)}`;
        } else {
          targetPath = await ipc.pickSavePath(artifactFileName(artifact));
          if (!targetPath) {
            return;
          }
        }
        const result = await ipc.artifactExport({
          workflow_run_id: currentRun.workflow_run_id,
          artifact_id: artifact.id,
          target_path: targetPath,
        });
        setNotice(t("wf.notice.artifact_saved", { p0: result.path }));
      } catch (failure) {
        setNotice(describeIpcError(failure));
      } finally {
        setRunBusy(false);
      }
    },
    [artifactFileName, currentRun, ipc],
  );

  const botContext = useMemo(() => botsContextOf(bots), [bots]);
  const workspaceIsGit = useMemo(() => {
    if (!graph.workspace_id) {
      return undefined;
    }
    return workspaces.find((workspace) => workspace.workspace_id === graph.workspace_id)?.is_git;
  }, [graph.workspace_id, workspaces]);

  const issues = useMemo<GraphIssue[]>(() => {
    if (legacyGraph) {
      return [];
    }
    return validateGraph(graph, {
      bots: botContext,
      workspaceBound: Boolean(graph.workspace_id),
      workspaceIsGit,
    });
  }, [botContext, graph, legacyGraph, workspaceIsGit]);

  const testIssues = useMemo<GraphIssue[]>(() => {
    if (legacyGraph) {
      return [];
    }
    return validateGraph(graph, {
      bots: botContext,
      workspaceBound: Boolean(graph.workspace_id),
      workspaceIsGit,
      workspaceOverride: true,
    });
  }, [botContext, graph, legacyGraph, workspaceIsGit]);

  const enableBlockers = useMemo(() => blockingIssues(issues, "enable"), [issues]);
  const testBlockers = useMemo(() => blockingIssues(testIssues, "test"), [testIssues]);
  const counts = useMemo(() => issueCounts(issues), [issues]);

  const validationContext = useCallback(() => {
    const target = graphRef.current;
    const workspace = target.workspace_id
      ? workspacesRef.current.find((item) => item.workspace_id === target.workspace_id)
      : null;
    return {
      bots: botsContextOf(botsRef.current),
      workspaceBound: Boolean(target.workspace_id),
      workspaceIsGit: workspace?.is_git,
    };
  }, []);

  const scheduleSave = useCallback((delay: number) => {
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
    }
    saveTimerRef.current = window.setTimeout(() => {
      saveTimerRef.current = null;
      void performSaveRef.current();
    }, delay);
  }, []);

  const performSave = async (): Promise<boolean> => {
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    if (savingRef.current) {
      saveAgainRef.current = true;
      return (await savingPromiseRef.current) ?? true;
    }
    if (pendingOpsRef.current.length === 0) {
      return true;
    }
    const snapshotName = graphRef.current.name;
    if (snapshotName.trim().length === 0) {
      setSaveState("error");
      setSaveError(t("wf.save.name_required"));
      return false;
    }
    const blockers = blockingIssues(validateGraph(graphRef.current, validationContext()), "save");
    if (blockers.length > 0) {
      setSaveState("error");
      setSaveError(blockers[0]!.message);
      return false;
    }
    savingRef.current = true;
    setSaveState("saving");
    setSaveError(null);
    const promise = (async (): Promise<boolean> => {
      let conflictAttempts = 0;
      for (;;) {
        const opsBatch = pendingOpsRef.current.slice();
        if (opsBatch.length === 0) {
          if (mountedRef.current) {
            setSaveState("saved");
            setLastSavedAt(Date.now());
          }
          return true;
        }
        const snapshot = graphRef.current;
        const expected = confirmedVersionRef.current;
        try {
          const updated = await ipc.update({
            workflow_id: detail.workflow_id,
            expected_version: expected,
            name: snapshot.name,
            description: snapshot.description,
            definition: snapshot,
          });
          confirmedVersionRef.current = updated.version;
          baseGraphRef.current = snapshot;
          pendingOpsRef.current = pendingOpsRef.current.slice(opsBatch.length);
          onSavedRef.current?.(updated);
          if (pendingOpsRef.current.length === 0) {
            if (mountedRef.current) {
              setSaveState("saved");
              setSaveError(null);
              setLastSavedAt(Date.now());
            }
            return true;
          }
        } catch (failure) {
          if (isConflictFailure(failure)) {
            if (conflictAttempts >= 2) {
              if (mountedRef.current) {
                setSaveState("error");
                setSaveError(describeIpcError(failure));
              }
              return false;
            }
            conflictAttempts += 1;
            try {
              const latest = await ipc.get(detail.workflow_id);
              const remote = normalizeGraph(latest.definition, latest.name);
              if (!remote) {
                if (mountedRef.current) {
                  setSaveState("error");
                  setSaveError(t("wf.save.conflict_legacy"));
                }
                return false;
              }
              const opsForConflict = pendingOpsRef.current.slice();
              const conflicts = detectConflicts(baseGraphRef.current, remote, opsForConflict);
              baseGraphRef.current = remote;
              confirmedVersionRef.current = latest.version;
              onSavedRef.current?.(latest);
              if (conflicts.length === 0) {
                const replayed = replayOperations(remote, graphRef.current, opsForConflict, [], {});
                graphRef.current = replayed;
                if (mountedRef.current) {
                  setGraph(replayed);
                }
                continue;
              }
              if (mountedRef.current) {
                setConflictModal({
                  remote,
                  latestVersion: latest.version,
                  conflicts,
                  localOps: opsForConflict,
                  resolution: Object.fromEntries(conflicts.map((item) => [item.key, "mine" as const])),
                });
                setSaveState("conflict");
              }
              return false;
            } catch (inner) {
              if (mountedRef.current) {
                setSaveState("error");
                setSaveError(describeIpcError(inner));
              }
              return false;
            }
          }
          if (mountedRef.current) {
            setSaveState("error");
            setSaveError(describeIpcError(failure));
          }
          return false;
        }
      }
    })();
    savingPromiseRef.current = promise;
    const ok = await promise;
    savingRef.current = false;
    savingPromiseRef.current = null;
    if (ok && saveAgainRef.current) {
      saveAgainRef.current = false;
      return performSave();
    }
    return ok;
  };
  performSaveRef.current = performSave;

  const pushGraph = useCallback(
    (nextInput: WorkflowGraph, ops: GraphOperation[], options: { immediate?: boolean } = {}) => {
      let next = nextInput;
      const allOps = [...ops];
      const changingEnabled = ops.some(
        (op) => op.kind === "update_meta" && op.meta !== undefined && "enabled" in op.meta,
      );
      if (next.enabled && !changingEnabled) {
        const nextWorkspace = next.workspace_id
          ? workspacesRef.current.find((item) => item.workspace_id === next.workspace_id)
          : null;
        const blockers = blockingIssues(
          validateGraph(next, {
            bots: botsContextOf(botsRef.current),
            workspaceBound: Boolean(next.workspace_id),
            workspaceIsGit: nextWorkspace?.is_git,
          }),
          "enable",
        );
        if (blockers.length > 0) {
          next = updateGraphMeta(next, { enabled: false });
          allOps.push({ kind: "update_meta", meta: { enabled: false } });
          setNotice(t("wf.notice.auto_disabled"));
        }
      }
      graphRef.current = next;
      setGraph(next);
      if (allOps.length > 0) {
        pendingOpsRef.current = [...pendingOpsRef.current, ...allOps];
      }
      const saveWorkspace = next.workspace_id
        ? workspacesRef.current.find((item) => item.workspace_id === next.workspace_id)
        : null;
      const blockers = blockingIssues(
        validateGraph(next, {
          bots: botsContextOf(botsRef.current),
          workspaceBound: Boolean(next.workspace_id),
          workspaceIsGit: saveWorkspace?.is_git,
        }),
        "save",
      );
      if (blockers.length > 0) {
        if (saveTimerRef.current !== null) {
          window.clearTimeout(saveTimerRef.current);
          saveTimerRef.current = null;
        }
        setSaveState("error");
        setSaveError(blockers[0]!.message);
        return;
      }
      setSaveState("dirty");
      setSaveError(null);
      scheduleSave(options.immediate ? 0 : SAVE_DEBOUNCE_MS);
    },
    [scheduleSave],
  );

  const applyOps = useCallback(
    (ops: GraphOperation[], options: { immediate?: boolean; nextGraph?: WorkflowGraph } = {}) => {
      const current = graphRef.current;
      let next = options.nextGraph ?? applyOperations(current, ops);
      if (ops.some((op) => op.kind === "remove_node")) {
        next = pruneDanglingConditionRefs(next);
      }
      pushGraph(next, ops, options);
    },
    [pushGraph],
  );

  const flushNow = useCallback(async (): Promise<boolean> => {
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    return performSaveRef.current();
  }, []);

  const refreshBots = useCallback(async (): Promise<BotEntry[] | null> => {
    try {
      const list = await botsIpc.listBots();
      setBots(list);
      botsRef.current = list;
      return list;
    } catch (failure) {
      setCatalogError(describeIpcError(failure));
      return null;
    }
  }, [botsIpc]);

  /* ---------------- 选择与图编辑操作 ---------------- */

  const selectNode = useCallback((nodeId: string | null) => {
    setSelectedNodeId(nodeId);
    if (nodeId) {
      setSelectedEdgeId(null);
    }
  }, []);

  const selectEdge = useCallback((edgeId: string | null) => {
    setSelectedEdgeId(edgeId);
    if (edgeId) {
      setSelectedNodeId(null);
      setSidebarTab("settings");
    }
  }, []);

  const updateNode = useCallback(
    (node: GraphNode) => {
      applyOps([{ kind: "update_node", node }]);
    },
    [applyOps],
  );

  const updateEdge = useCallback(
    (edge: GraphEdge) => {
      applyOps([{ kind: "update_edge", edge }]);
    },
    [applyOps],
  );

  const deleteNode = useCallback(
    (nodeId: string) => {
      applyOps([{ kind: "remove_node", node_id: nodeId }], { immediate: true });
      setSelectedNodeId((current) => (current === nodeId ? null : current));
    },
    [applyOps],
  );

  const deleteEdge = useCallback(
    (edgeId: string) => {
      applyOps([{ kind: "disconnect", edge_id: edgeId }]);
      setSelectedEdgeId((current) => (current === edgeId ? null : current));
    },
    [applyOps],
  );

  const moveNodes = useCallback(
    (moves: Array<{ node_id: string; position: Position }>) => {
      if (moves.length === 0) {
        return;
      }
      applyOps([{ kind: "move_nodes", moves }]);
    },
    [applyOps],
  );

  const connectEdge = useCallback(
    (edge: GraphEdge) => {
      applyOps([{ kind: "connect", edge }]);
      setSelectedEdgeId(edge.id);
      setSelectedNodeId(null);
      setSidebarTab("settings");
    },
    [applyOps],
  );

  const handleDropPayload = useCallback(
    (payload: CanvasDropPayload, position: Position, loopId: string | null) => {
      if (payload.kind === "bot") {
        const bot = botsRef.current.find((item) => item.id === payload.id);
        const node = createBotNode(position, { id: payload.id, name: payload.name });
        node.title = payload.name;
        node.allow_workflow = bot?.accepts_from.includes("workflow") ?? false;
        applyOps([{ kind: "add_node", node, loop_id: loopId }]);
        setSelectedNodeId(node.id);
        setSelectedEdgeId(null);
        setSidebarTab("settings");
        return;
      }
      const type: GraphNodeType = payload.type;
      const targetLoop = loopId && type !== "trigger" && type !== "loop" ? loopId : null;
      const node = createNodeByType(type, position);
      applyOps([{ kind: "add_node", node, loop_id: targetLoop }]);
      setSelectedNodeId(node.id);
      setSelectedEdgeId(null);
      setSidebarTab("settings");
    },
    [applyOps],
  );

  const tidyLayout = useCallback(() => {
    const current = graphRef.current;
    const laidOut = autoLayoutGraph(current);
    const moves = layoutMoves(current, laidOut);
    if (moves.length > 0) {
      applyOps([{ kind: "move_nodes", moves }]);
    }
  }, [applyOps]);

  const updateMeta = useCallback(
    (meta: Partial<Pick<WorkflowGraph, "name" | "description" | "workspace_id" | "concurrency" | "enabled">>) => {
      applyOps([{ kind: "update_meta", meta }]);
    },
    [applyOps],
  );

  const toggleEnabled = useCallback(async () => {
    if (graphRef.current.enabled) {
      applyOps([{ kind: "update_meta", meta: { enabled: false } }], { immediate: true });
      setShowEnableReasons(false);
      await flushNow();
      return;
    }
    const ok = await flushNow();
    if (!ok) {
      return;
    }
    const blockers = blockingIssues(
      validateGraph(graphRef.current, validationContext()),
      "enable",
    );
    if (blockers.length > 0) {
      setShowEnableReasons(true);
      return;
    }
    applyOps([{ kind: "update_meta", meta: { enabled: true } }], { immediate: true });
    setShowEnableReasons(false);
    await flushNow();
  }, [applyOps, flushNow, validationContext]);

  /* ---------------- 编排侧栏 ---------------- */

  const handleApplyPlan = useCallback(
    (result: {
      graph?: WorkflowGraph;
      archive: OrchestrationArchive;
      operations?: GraphOperation[];
    }) => {
      if (!result.graph) {
        return;
      }
      const operations = [...(result.operations ?? [])];
      if (result.graph.orchestration) {
        operations.push({ kind: "update_meta", meta: { orchestration: result.graph.orchestration } });
      }
      applyOps(operations, { nextGraph: result.graph, immediate: true });
    },
    [applyOps],
  );

  const handleUpdateArchive = useCallback(
    (archive: OrchestrationArchive) => {
      const next = updateGraphMeta(graphRef.current, { orchestration: archive });
      applyOps([{ kind: "update_meta", meta: { orchestration: archive } }], { nextGraph: next });
    },
    [applyOps],
  );

  /* ---------------- 冲突处理 ---------------- */

  const resolveConflict = useCallback(() => {
    if (!conflictModal) {
      return;
    }
    const merged = replayOperations(
      conflictModal.remote,
      graphRef.current,
      conflictModal.localOps,
      conflictModal.conflicts,
      conflictModal.resolution,
    );
    baseGraphRef.current = conflictModal.remote;
    confirmedVersionRef.current = conflictModal.latestVersion;
    pendingOpsRef.current = conflictModal.localOps;
    graphRef.current = merged;
    setGraph(merged);
    setConflictModal(null);
    setSaveState("dirty");
    void performSaveRef.current();
  }, [conflictModal]);

  /* ---------------- BOT 授权 / 新建 ---------------- */

  const authorizeBot = useCallback(
    async (nodeId: string, botId: string) => {
      const bot = botsRef.current.find((item) => item.id === botId);
      if (!bot) {
        setNotice(t("wf.notice.bot_not_found"));
        return;
      }
      const input: BotSaveInput = {
        bot_id: bot.id,
        name: bot.name,
        description: bot.description,
        avatar_ref: bot.avatar_ref,
        runtime_id: bot.runtime_id,
        execution_target: bot.execution_target,
        execution_server_id: bot.execution_server_id,
        model_id: bot.model_id,
        thinking_depth: bot.thinking_depth,
        model_fallback: bot.model_fallback,
        system_prompt: bot.system_prompt,
        permission: bot.permission,
        tool_allowlist: bot.tool_allowlist,
        delegate_limit: bot.delegate_limit,
        accepts_from: [...new Set([...bot.accepts_from, "workflow" as const])],
        memory_enabled: bot.memory_enabled,
      };
      try {
        const saved = await botsIpc.saveBot(input);
        const list = await refreshBots();
        const node = findNode(graphRef.current, nodeId);
        if (node && node.type === "bot") {
          updateNode({ ...node, allow_workflow: true, bot_name: saved.name || node.bot_name });
        }
        setNotice(
          list
            ? t("wf.notice.bot_authorized", { p0: saved.name })
            : t("wf.notice.bot_authorized", { p0: saved.name }),
        );
      } catch (failure) {
        setNotice(describeIpcError(failure));
      }
    },
    [botsIpc, refreshBots, updateNode],
  );

  const openNewBotDialog = useCallback(
    async (nodeId: string) => {
      const node = findNode(graphRef.current, nodeId);
      if (!node || node.type !== "bot") {
        return;
      }
      const suggested = node.suggested ?? {
        name: node.title || t("wf.workflow_studio.i18n.3"),
        persona: "",
        model: "",
        tools: [],
      };
      setNewBotError(null);
      setNewBotDraft({
        nodeId,
        name: suggested.name,
        persona: suggested.persona,
        model: suggested.model,
        tools: suggested.tools.join(", "),
        runtimeId: "",
      });
      try {
        const runtimes = await botsIpc.listRuntimes();
        const options = runtimes
          .filter((runtime) => runtime.enabled && runtime.status !== "disabled")
          .map((runtime) => ({ id: runtime.id, name: runtime.name || runtime.id }));
        setNewBotRuntimes(options);
        if (options.length > 0) {
          setNewBotDraft((current) =>
            current && !current.runtimeId ? { ...current, runtimeId: options[0]!.id } : current,
          );
        }
      } catch {
        setNewBotRuntimes([]);
      }
    },
    [botsIpc],
  );

  const saveNewBot = useCallback(async () => {
    if (!newBotDraft || newBotBusy) {
      return;
    }
    if (!newBotDraft.name.trim()) {
      setNewBotError(t("wf.inspector.new_bot_name_required"));
      return;
    }
    if (!newBotDraft.runtimeId.trim()) {
      setNewBotError(t("wf.inspector.new_bot_runtime_required"));
      return;
    }
    setNewBotBusy(true);
    setNewBotError(null);
    try {
      const tools = newBotDraft.tools
        .split(/[,，\n]/)
        .map((item) => item.trim())
        .filter(Boolean);
      const saved = await botsIpc.saveBot({
        name: newBotDraft.name.trim(),
        description: newBotDraft.persona.trim(),
        runtime_id: newBotDraft.runtimeId,
        system_prompt: newBotDraft.persona.trim(),
        model_id: newBotDraft.model.trim() || null,
        tool_allowlist: tools,
        accepts_from: ["workflow"],
      });
      const list = await botsIpc.listBots().catch(() => null);
      if (list) {
        setBots(list);
        botsRef.current = list;
      }
      const node = findNode(graphRef.current, newBotDraft.nodeId);
      if (node && node.type === "bot") {
        updateNode({
          ...node,
          bot_id: saved.id,
          bot_name: saved.name,
          title: node.title && node.title !== t("wf.workflow_studio.i18n.3") ? node.title : saved.name,
          placeholder: false,
          allow_workflow: true,
          suggested: undefined,
        });
        setNotice(t("wf.notice.bot_created_and_bound", { p0: saved.name }));
      } else {
        setNotice(t("wf.notice.bot_created_node_gone", { p0: saved.name }));
      }
      setNewBotDraft(null);
    } catch (failure) {
      setNewBotError(describeIpcError(failure));
    } finally {
      setNewBotBusy(false);
    }
  }, [botsIpc, newBotBusy, newBotDraft, updateNode]);

  const addBotToLoop = useCallback(
    (loopId: string, botId: string | null) => {
      const loop = findNode(graphRef.current, loopId);
      if (!loop || loop.type !== "loop") {
        return;
      }
      if (botId) {
        const bot = botsRef.current.find((item) => item.id === botId);
        if (!bot) {
          return;
        }
        const node = createBotNode(
          { x: 16, y: 16 + loop.body.nodes.length * 112 },
          { id: bot.id, name: bot.name },
        );
        node.title = bot.name;
        node.allow_workflow = bot.accepts_from.includes("workflow");
        applyOps([{ kind: "add_node", node, loop_id: loopId }]);
        setSelectedNodeId(node.id);
        setSelectedEdgeId(null);
        setSidebarTab("settings");
      } else {
        const node = createBotNode(
          { x: 16, y: 16 + loop.body.nodes.length * 112 },
          { id: null, name: t("wf.workflow_studio.i18n.3") },
        );
        applyOps([{ kind: "add_node", node, loop_id: loopId }]);
        setSelectedNodeId(node.id);
        setSidebarTab("settings");
      }
    },
    [applyOps],
  );

  /* ---------------- 运行 / 测试 / 导出 / 返回 ---------------- */

  const openLatestRun = useCallback(async () => {
    const ok = await flushNow();
    if (!ok) {
      return;
    }
    setRunBusy(true);
    try {
      const runs = await ipc.runList({ workflow_id: detail.workflow_id, limit: 5 });
      if (runs.items.length === 0) {
        setNotice(t("wf.notice.no_runs"));
        return;
      }
      const summary = runs.items[0]!;
      const runDetail = await ipc.runGet(summary.workflow_run_id, true);
      setCurrentRun({
        ...runDetail,
        source: runDetail.source ?? summary.source,
        test_mode: runDetail.test_mode ?? summary.test_mode ?? false,
      });
    } catch (failure) {
      setNotice(describeIpcError(failure));
    } finally {
      setRunBusy(false);
    }
  }, [detail.workflow_id, flushNow, ipc]);

  const cancelRun = useCallback(
    async (runId: string) => {
      setRunBusy(true);
      try {
        await ipc.cancel(runId, "user");
        const next = await ipc.runGet(runId, true);
        setCurrentRun((prev) => (prev ? { ...prev, ...next } : next));
      } catch (failure) {
        setNotice(describeIpcError(failure));
      } finally {
        setRunBusy(false);
      }
    },
    [ipc],
  );

  useEffect(() => {
    if (!currentRun || !ACTIVE_RUN_STATUSES.has(currentRun.status)) {
      return undefined;
    }
    let active = true;
    const timer = window.setInterval(() => {
      void ipc
        .runGet(currentRun.workflow_run_id, true)
        .then((next) => {
          if (active) {
            setCurrentRun((prev) => (prev ? { ...prev, ...next } : next));
          }
        })
        .catch(() => {
          /* 轮询失败保留上一次状态，用户可手动返回重试 */
        });
    }, 1000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [currentRun, ipc]);

  const resolveSessionForTest = useCallback(async (): Promise<string | null> => {
    if (sessionId && sessionId.trim()) {
      return sessionId.trim();
    }
    try {
      const result = await client.sessionList<
        { items?: Array<{ session_id?: string; id?: string }> } | Array<{ session_id?: string; id?: string }>
      >({ limit: 1 });
      const items = Array.isArray(result) ? result : result.items ?? [];
      const first = items[0];
      return first?.session_id ?? first?.id ?? null;
    } catch {
      return null;
    }
  }, [sessionId]);

  const openTestDialog = useCallback(async () => {
    const ok = await flushNow();
    if (!ok) {
      return;
    }
    if (testBlockers.length > 0) {
      setShowProblems(true);
      return;
    }
    const triggers = graphRef.current.nodes.filter((node) => node.type === "trigger");
    setTestTriggerId(triggers[0]?.id ?? "");
    const wsId = graphRef.current.workspace_id ?? workspacesRef.current[0]?.workspace_id ?? "";
    setTestWorkspaceId(wsId);
    setTestTime(localDateTimeInput());
    setTestSample("");
    setTestError(null);
    setTestOpen(true);
  }, [flushNow, testBlockers.length]);

  const submitTestRun = useCallback(async () => {
    if (testBusy) {
      return;
    }
    if (testBlockers.length > 0) {
      setTestError(testBlockers[0]!.message);
      return;
    }
    if (!testTriggerId) {
      setTestError(t("wf.test.choose_entry"));
      return;
    }
    if (!testWorkspaceId) {
      setTestError(t("wf.test.choose_workspace"));
      return;
    }
    setTestBusy(true);
    setTestError(null);
    try {
      const trigger = findNode(graphRef.current, testTriggerId);
      const triggerKind = trigger?.type === "trigger" ? trigger.trigger.kind : "pending";
      const testInput = {
        simulated_time: new Date(testTime).getTime(),
        trigger_kind: triggerKind,
        sample_text: testSample,
        workspace_name: testWorkspace?.name ?? "",
        workspace_root: testWorkspace?.root_path ?? "",
      };
      let started: { workflow_run_id: string };
      if (ipc.testRun) {
        started = await ipc.testRun({
          workflow_id: detail.workflow_id,
          expected_version: confirmedVersionRef.current,
          entry_node_id: testTriggerId,
          workspace_id: testWorkspaceId,
          input: testInput,
        });
      } else {
        const resolved = await resolveSessionForTest();
        if (!resolved) {
          setTestError(t("wf.test.no_session"));
          return;
        }
        started = await ipc.run({
          workflow_id: detail.workflow_id,
          session_id: resolved,
          input: {
            test: true,
            entry_node_id: testTriggerId,
            workspace_id: testWorkspaceId,
            simulated_time: testInput.simulated_time,
            trigger_kind: triggerKind,
            sample_text: testSample,
            workspace_name: testInput.workspace_name,
            workspace_root: testInput.workspace_root,
          },
        });
      }
      const runDetail = await ipc.runGet(started.workflow_run_id, true);
      setCurrentRun({
        ...runDetail,
        test_mode: true,
        run_kind: "test",
        source: "test",
      });
      setTestOpen(false);
    } catch (failure) {
      setTestError(describeIpcError(failure));
    } finally {
      setTestBusy(false);
    }
  }, [
    detail.workflow_id,
    ipc,
    resolveSessionForTest,
    testBlockers,
    testBusy,
    testSample,
    testTime,
    testTriggerId,
    testWorkspaceId,
  ]);

  const exportWorkflow = useCallback(async () => {
    const ok = await flushNow();
    if (!ok) {
      return;
    }
    try {
      const filename = downloadGraphFile(graphRef.current);
      setNotice(t("wf.notice.exported", { p0: filename }));
    } catch (failure) {
      setNotice(describeIpcError(failure));
    }
  }, [flushNow]);

  const exitEditor = useCallback(async () => {
    const ok = await flushNow();
    if (!ok) {
      return;
    }
    onExit();
  }, [flushNow, onExit]);

  /* ---------------- 渲染 ---------------- */

  if (legacyGraph) {
    return (
      <section className="wf-studio" data-testid="wf-studio">
        <header className="wf-topbar">
          <button type="button" className="wf-ghost-btn" onClick={onExit}>
            <WfIcon name="chevronRight" size={14} className="wf-flip-x" />
            {t("wf.action.back_to_list")}
          </button>
          <h2>{detail.name}</h2>
        </header>
        <div className="wf-legacy-notice" role="alert">
          <WfIcon name="warning" size={20} />
          <div>
            <h3>{t("wf.legacy.title")}</h3>
            <p>{t("wf.legacy.body")}</p>
          </div>
        </div>
      </section>
    );
  }

  const selectedWorkspace = workspaces.find((workspace) => workspace.workspace_id === graph.workspace_id) ?? null;
  const parallelDisabled =
    !graph.workspace_id ||
    selectedWorkspace?.transport === "ssh" ||
    selectedWorkspace?.is_git === false;
  const savingLabel =
    saveState === "saved"
      ? t("wf.save.saved")
      : saveState === "saving"
        ? t("wf.save.saving")
        : saveState === "error"
          ? t("wf.save.failed")
          : saveState === "conflict"
            ? t("wf.save.conflict")
            : t("wf.save.dirty");
  const triggerNodes = graph.nodes.filter((node) => node.type === "trigger");
  const selectedTrigger = triggerNodes.find((node) => node.id === testTriggerId);
  const testWorkspace = workspaces.find((workspace) => workspace.workspace_id === testWorkspaceId) ?? null;
  const testNonGit = testWorkspace?.is_git === false;
  const testGit = testWorkspace?.is_git === true;
  const testNeedsSample =
    !selectedTrigger ||
    selectedTrigger.type !== "trigger" ||
    selectedTrigger.trigger.kind === "pending" ||
    selectedTrigger.trigger.kind === "task" ||
    selectedTrigger.trigger.kind === "event";

  return (
    <section className="wf-studio" data-testid="wf-studio">
      <header className="wf-topbar">
        <div className="wf-topbar-left">
          <button
            type="button"
            className="wf-icon-btn"
            aria-label={t("wf.action.back_to_list")}
            data-testid="wf-studio-back"
            onClick={() => void exitEditor()}
          >
            <WfIcon name="chevronRight" size={16} className="wf-flip-x" />
          </button>
          <input
            className="wf-name-input"
            aria-label={t("wf.inspector.workflow_name")}
            value={graph.name}
            onChange={(event) => updateMeta({ name: event.target.value })}
          />
          <span
            className={`wf-save-status is-${saveState}`}
            data-testid="wf-save-status"
            data-state={saveState}
            role="status"
            aria-live="polite"
            title={
              saveError ??
              (saveState === "error"
                ? t("wf.save.failed")
                : lastSavedAt
                  ? t("wf.save.last_saved")
                  : undefined)
            }
          >
            {saveState === "saving" ? <span className="wf-spinner" aria-hidden="true" /> : null}
            {saveState === "saved" ? <WfIcon name="check" size={13} /> : null}
            {saveState === "error" ? <WfIcon name="error" size={13} /> : null}
            {savingLabel}
          </span>
          {saveState === "error" ? (
            <button
              type="button"
              className="wf-link-btn is-danger"
              data-testid="wf-save-retry"
              onClick={() => void flushNow()}
            >
              {t("wf.action.retry")}
            </button>
          ) : null}
        </div>

        <div className="wf-topbar-center">
          <label className="wf-select-field">
            <span className="wf-visually-hidden">{t("wf.topbar.workspace")}</span>
            <WfIcon name="task" size={14} />
            <select
              aria-label={t("wf.topbar.workspace")}
              value={graph.workspace_id ?? ""}
              onChange={(event) => updateMeta({ workspace_id: event.target.value || null })}
            >
              <option value="">{t("wf.topbar.no_workspace")}</option>
              {workspaces.map((workspace) => (
                <option key={workspace.workspace_id} value={workspace.workspace_id}>
                  {workspace.name}
                </option>
              ))}
            </select>
          </label>
          <div className="wf-segment" role="group" aria-label={t("wf.topbar.concurrency")}>
            <button
              type="button"
              className={graph.concurrency === "serial" ? "is-active" : ""}
              aria-pressed={graph.concurrency === "serial"}
              onClick={() => updateMeta({ concurrency: "serial" })}
            >
              {t("wf.topbar.serial")}
            </button>
            <button
              type="button"
              className={graph.concurrency === "parallel" ? "is-active" : ""}
              aria-pressed={graph.concurrency === "parallel"}
              disabled={parallelDisabled}
              title={
                parallelDisabled
                  ? !graph.workspace_id
                    ? t("wf.topbar.parallel_needs_workspace")
                    : selectedWorkspace?.is_git === false
                      ? t("wf.topbar.parallel_non_git")
                      : t("wf.topbar.parallel_git_only")
                  : undefined
              }
              onClick={() => updateMeta({ concurrency: "parallel" })}
            >
              {t("wf.topbar.parallel")}
            </button>
          </div>
        </div>

        <div className="wf-topbar-actions">
          <button type="button" className="wf-ghost-btn" onClick={tidyLayout} data-testid="wf-tidy-layout">
            <WfIcon name="layout" size={14} />
            {t("wf.topbar.tidy")}
          </button>
          <button
            type="button"
            className="wf-ghost-btn"
            onClick={() => void openLatestRun()}
            disabled={runBusy}
            data-testid="wf-open-runs"
          >
            <WfIcon name="clock" size={14} />
            {t("wf.topbar.runs")}
          </button>
          <button
            type="button"
            className="wf-ghost-btn"
            onClick={() => void exportWorkflow()}
            data-testid="wf-export"
          >
            <WfIcon name="export" size={14} />
            {t("wf.topbar.export")}
          </button>
          <button
            type="button"
            className="wf-primary-btn wf-test-btn"
            data-testid="wf-test-run"
            disabled={testBlockers.length > 0 || legacyGraph}
            title={testBlockers.length > 0 ? testBlockers[0]!.message : undefined}
            onClick={() => void openTestDialog()}
          >
            <WfIcon name="play" size={13} />
            {t("wf.topbar.test_run")}
          </button>
          <button
            type="button"
            className={`wf-enable-btn${graph.enabled ? " is-on" : ""}`}
            role="switch"
            aria-checked={graph.enabled}
            data-testid="wf-enable-toggle"
            onClick={() => void toggleEnabled()}
          >
            <span className="wf-switch-track" aria-hidden="true">
              <span className="wf-switch-thumb" />
            </span>
            {graph.enabled ? t("wf.topbar.enabled") : t("wf.topbar.disabled")}
          </button>
        </div>
      </header>

      {showEnableReasons && enableBlockers.length > 0 ? (
        <div className="wf-enable-reasons" role="alert" data-testid="wf-enable-reasons">
          <WfIcon name="warning" size={15} />
          <strong>{t("wf.enable.blocked_title")}</strong>
          <ul>
            {enableBlockers.slice(0, 4).map((issue) => (
              <li key={issue.id}>
                <span>{issue.message}</span>
                {issue.node_id ? (
                  <button
                    type="button"
                    className="wf-link-btn"
                    onClick={() => {
                      selectNode(issue.node_id!);
                      setSidebarTab("settings");
                      setShowEnableReasons(false);
                    }}
                  >
                    {t("wf.action.locate")}
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
          <button type="button" className="wf-icon-btn" aria-label={t("wf.action.close")} onClick={() => setShowEnableReasons(false)}>
            <WfIcon name="close" size={14} />
          </button>
        </div>
      ) : null}

      {catalogError ? (
        <div className="wf-catalog-error" role="status">
          <WfIcon name="warning" size={14} />
          {catalogError}
        </div>
      ) : null}

      <div className="wf-problem-bar">
        <button
          type="button"
          className={`wf-problem-toggle${counts.errors > 0 ? " has-errors" : ""}`}
          aria-expanded={showProblems}
          onClick={() => setShowProblems((value) => !value)}
          data-testid="wf-problem-toggle"
        >
          <WfIcon name={counts.errors > 0 ? "error" : counts.warnings > 0 ? "warning" : "check"} size={14} />
          {counts.errors > 0
            ? t("wf.problems.errors", { count: counts.errors })
            : counts.warnings > 0
              ? t("wf.problems.warnings", { count: counts.warnings })
              : t("wf.problems.clean")}
          <WfIcon name={showProblems ? "chevronDown" : "chevronRight"} size={12} />
        </button>
        {showProblems ? (
          <ul className="wf-problem-list" data-testid="wf-problem-list">
            {issues.length === 0 ? (
              <li className="wf-muted">{t("wf.problems.clean_hint")}</li>
            ) : (
              issues.map((issue) => (
                <li key={issue.id} className={`is-${issue.severity}`}>
                  <WfIcon name={issue.severity === "error" ? "error" : "warning"} size={13} />
                  <span>{issue.message}</span>
                  {issue.fix ? <em>· {issue.fix}</em> : null}
                  {issue.node_id ? (
                    <button
                      type="button"
                      className="wf-link-btn"
                      onClick={() => {
                        selectNode(issue.node_id!);
                        setSidebarTab("settings");
                      }}
                    >
                      {t("wf.action.locate")}
                    </button>
                  ) : null}
                  {issue.edge_id ? (
                    <button
                      type="button"
                      className="wf-link-btn"
                      onClick={() => selectEdge(issue.edge_id!)}
                    >
                      {t("wf.action.locate")}
                    </button>
                  ) : null}
                </li>
              ))
            )}
          </ul>
        ) : null}
      </div>

      {currentRun ? (
        <RunView
          run={currentRun}
          graph={graph}
          busy={runBusy}
          onBack={() => setCurrentRun(null)}
          onCancel={(runId) => void cancelRun(runId)}
          onDeleteRun={
            ipc.runDelete
              ? () => {
                  setRunBusy(true);
                  void ipc
                    .runDelete!(currentRun.workflow_run_id)
                    .then(() => {
                      setCurrentRun(null);
                      setNotice(t("wf.notice.run_deleted"));
                    })
                    .catch((failure) => setNotice(describeIpcError(failure)))
                    .finally(() => setRunBusy(false));
                }
              : undefined
          }
          onRetry={() => void openLatestRun()}
          onOpenSession={onOpenSession}
          onOpenArtifact={openArtifact}
          onSaveArtifact={(artifact) => void saveArtifact(artifact)}
          onResolveApproval={async (approval, decision, note, reworkTarget) => {
            if (!ipc.approvalResolve) {
              setNotice(t("wf.notice.approval_unavailable"));
              return;
            }
            setRunBusy(true);
            try {
              await ipc.approvalResolve({
                approval_id: approval.id,
                expected_version: approval.version ?? 1,
                decision,
                ...(note ? { note } : {}),
                ...(reworkTarget ? { rework_target: reworkTarget } : {}),
              });
              const next = await ipc.runGet(currentRun.workflow_run_id, true);
              setCurrentRun((prev) => (prev ? { ...prev, ...next } : next));
              setNotice(
                decision === "approve"
                  ? t("wf.notice.approval_approved")
                  : decision === "rework"
                    ? t("wf.notice.approval_reworked")
                    : t("wf.notice.approval_rejected"),
              );
            } catch (failure) {
              setNotice(describeIpcError(failure));
            } finally {
              setRunBusy(false);
            }
          }}
          onMerge={() => {
            if (!ipc.runWorktree) {
              setNotice(t("wf.notice.worktree_unavailable"));
              return;
            }
            setRunBusy(true);
            void ipc
              .runWorktree(currentRun.workflow_run_id, "merge")
              .then(() => ipc.runGet(currentRun.workflow_run_id, true))
              .then((next) => setCurrentRun((prev) => (prev ? { ...prev, ...next } : next)))
              .catch((failure) => setNotice(describeIpcError(failure)))
              .finally(() => setRunBusy(false));
          }}
          onDiscard={() => {
            if (!ipc.runWorktree) {
              setNotice(t("wf.notice.worktree_unavailable"));
              return;
            }
            setRunBusy(true);
            void ipc
              .runWorktree(currentRun.workflow_run_id, "discard")
              .then(() => ipc.runGet(currentRun.workflow_run_id, true))
              .then((next) => setCurrentRun((prev) => (prev ? { ...prev, ...next } : next)))
              .catch((failure) => setNotice(describeIpcError(failure)))
              .finally(() => setRunBusy(false));
          }}
        />
      ) : (
        <div className="wf-workspace">
          <aside className="wf-resource-bar" aria-label={t("wf.resource.title")}>
            <h3>{t("wf.resource.title")}</h3>
            <BotPalette
              bots={bots}
              onRefresh={() => void refreshBots()}
              onDropToCanvas={(botId) => {
                const bot = botsRef.current.find((item) => item.id === botId);
                if (!bot) {
                  return;
                }
                // 键盘/点击添加：为新增节点找不与现有节点重叠的空位。
                const node = createBotNode(findFreePosition(graphRef.current, "bot"), {
                  id: bot.id,
                  name: bot.name,
                });
                node.title = bot.name;
                node.allow_workflow = bot.accepts_from.includes("workflow");
                applyOps([{ kind: "add_node", node }]);
                setSelectedNodeId(node.id);
                setSelectedEdgeId(null);
                setSidebarTab("settings");
              }}
            />
            <BlockPalette
              onAdd={(type) => {
                const node = createNodeByType(type, findFreePosition(graphRef.current, type));
                applyOps([{ kind: "add_node", node }]);
                setSelectedNodeId(node.id);
                setSelectedEdgeId(null);
                setSidebarTab("settings");
              }}
            />
          </aside>

          <div className="wf-canvas-wrap">
            <FlowCanvas
              graph={graph}
              selectedNodeId={selectedNodeId}
              selectedEdgeId={selectedEdgeId}
              issues={issues}
              runNodeStatus={currentRun ? undefined : undefined}
              onSelectNode={selectNode}
              onSelectEdge={selectEdge}
              onMoveNodes={moveNodes}
              onConnect={connectEdge}
              onDeleteNode={deleteNode}
              onDeleteEdge={deleteEdge}
              onDropPayload={handleDropPayload}
              onRequestSettings={() => setSidebarTab("settings")}
            />
            <div className="wf-canvas-statusline" aria-live="polite">
              <span>
                {t("wf.canvas.summary_nodes", { count: graph.nodes.length })} ·{" "}
                {t("wf.canvas.summary_edges", { count: graph.edges.length })}
              </span>
              <span>
                {graph.enabled ? t("wf.topbar.enabled") : t("wf.topbar.disabled")}
              </span>
            </div>
          </div>

          <aside className="wf-side-panel" aria-label={t("wf.sidebar.title")}>
            <div className="wf-side-tabs" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={sidebarTab === "chat"}
                className={sidebarTab === "chat" ? "is-active" : ""}
                data-testid="wf-tab-chat"
                onClick={() => setSidebarTab("chat")}
              >
                <WfIcon name="chat" size={14} />
                {t("wf.sidebar.chat")}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={sidebarTab === "settings"}
                className={sidebarTab === "settings" ? "is-active" : ""}
                data-testid="wf-tab-settings"
                onClick={() => setSidebarTab("settings")}
              >
                <WfIcon name="settings" size={14} />
                {t("wf.sidebar.settings")}
              </button>
            </div>
            <div className="wf-side-body" role="tabpanel">
              {sidebarTab === "chat" ? (
                <OrchestrationPanel
                  graph={graph}
                  bots={plannerBots}
                  planner={planner}
                  onApply={handleApplyPlan}
                  onUpdateArchive={handleUpdateArchive}
                />
              ) : (
                <NodeInspector
                  graph={graph}
                  selectedNodeId={selectedNodeId}
                  selectedEdgeId={selectedEdgeId}
                  bots={inspectorBots}
                  issues={issues}
                  onChangeNode={updateNode}
                  onChangeEdge={updateEdge}
                  onDeleteNode={deleteNode}
                  onDeleteEdge={deleteEdge}
                  onSelectNode={selectNode}
                  onAuthorizeBot={(nodeId, botId) => void authorizeBot(nodeId, botId)}
                  onCreatePlaceholderBot={(nodeId) => void openNewBotDialog(nodeId)}
                  onAddBotToLoop={addBotToLoop}
                />
              )}
            </div>
          </aside>
        </div>
      )}

      {notice ? (
        <div className="wf-toast" role="status" data-testid="wf-toast">
          {notice}
        </div>
      ) : null}

      {conflictModal ? (
        <div className="wf-modal-backdrop" role="presentation">
          <section
            className="wf-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="wf-conflict-title"
            data-testid="wf-conflict-modal"
          >
            <header className="wf-modal-head">
              <h3 id="wf-conflict-title">{t("wf.conflict.title")}</h3>
              <p>{t("wf.conflict.hint")}</p>
            </header>
            <ul className="wf-conflict-list">
              {conflictModal.conflicts.map((conflict) => (
                <li key={conflict.key}>
                  <div>
                    <strong>{conflict.label}</strong>
                    <p className="wf-muted">
                      {t("wf.conflict.local")}{t("wf.workflow_studio.i18n.4")}{conflictValueLabel(conflict.local)}
                    </p>
                    <p className="wf-muted">
                      {t("wf.conflict.remote")}{t("wf.workflow_studio.i18n.4")}{conflictValueLabel(conflict.remote)}
                    </p>
                  </div>
                  <div className="wf-segment" role="group" aria-label={t("wf.conflict.choose", { p0: conflict.label })}>
                    <button
                      type="button"
                      className={conflictModal.resolution[conflict.key] === "mine" ? "is-active" : ""}
                      aria-pressed={conflictModal.resolution[conflict.key] === "mine"}
                      onClick={() =>
                        setConflictModal((current) =>
                          current
                            ? {
                                ...current,
                                resolution: { ...current.resolution, [conflict.key]: "mine" },
                              }
                            : current,
                        )
                      }
                    >
                      {t("wf.conflict.keep_mine")}
                    </button>
                    <button
                      type="button"
                      className={conflictModal.resolution[conflict.key] === "theirs" ? "is-active" : ""}
                      aria-pressed={conflictModal.resolution[conflict.key] === "theirs"}
                      onClick={() =>
                        setConflictModal((current) =>
                          current
                            ? {
                                ...current,
                                resolution: { ...current.resolution, [conflict.key]: "theirs" },
                              }
                            : current,
                        )
                      }
                    >
                      {t("wf.conflict.use_remote")}
                    </button>
                  </div>
                </li>
              ))}
            </ul>
            <div className="wf-modal-actions">
              <button type="button" className="wf-primary-btn" data-testid="wf-conflict-apply" onClick={resolveConflict}>
                {t("wf.conflict.apply")}
              </button>
            </div>
          </section>
        </div>
      ) : null}

      {testOpen ? (
        <div className="wf-modal-backdrop" role="presentation">
          <section
            className="wf-modal wf-test-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="wf-test-title"
            data-testid="wf-test-dialog"
          >
            <header className="wf-modal-head">
              <h2 id="wf-test-title">{t("wf.test.title")}</h2>
              <p>{t("wf.test.hint")}</p>
            </header>
            {testBlockers.length > 0 ? (
              <ul className="wf-issue-list">
                {testBlockers.map((issue) => (
                  <li key={issue.id} className="wf-issue is-error">
                    <WfIcon name="error" size={14} />
                    <span>{issue.message}</span>
                  </li>
                ))}
              </ul>
            ) : null}
            <label className="wf-field">
              <span>{t("wf.test.entry")}</span>
              <select
                value={testTriggerId}
                onChange={(event) => setTestTriggerId(event.target.value)}
                aria-label={t("wf.test.entry")}
              >
                <option value="">{t("wf.test.choose_entry")}</option>
                {triggerNodes.map((node) => (
                  <option key={node.id} value={node.id}>
                    {node.title}
                  </option>
                ))}
              </select>
            </label>
            <label className="wf-field">
              <span>{t("wf.test.workspace")}</span>
              <select
                value={testWorkspaceId}
                onChange={(event) => setTestWorkspaceId(event.target.value)}
                aria-label={t("wf.test.workspace")}
              >
                <option value="">{t("wf.test.choose_workspace")}</option>
                {workspaces.map((workspace) => (
                  <option key={workspace.workspace_id} value={workspace.workspace_id}>
                    {workspace.name}
                  </option>
                ))}
              </select>
            </label>
            {testWorkspace ? (
              <p className={`wf-small ${testNonGit ? "wf-error-text" : "wf-muted"}`} data-testid="wf-test-write-location">
                {t("wf.test.write_location", {
                  p0: testWorkspace.name,
                  p1: testWorkspace.root_path,
                })}
              </p>
            ) : null}
            <p className="wf-muted wf-small">{t("wf.test.side_effect_hint")}</p>
            {selectedTrigger?.type === "trigger" && selectedTrigger.trigger.kind === "schedule" ? (
              <label className="wf-field">
                <span>{t("wf.test.simulated_time")}</span>
                <input
                  type="datetime-local"
                  value={testTime}
                  onChange={(event: ChangeEvent<HTMLInputElement>) => setTestTime(event.target.value)}
                />
              </label>
            ) : null}
            {testNeedsSample ? (
              <label className="wf-field">
                <span>{t("wf.test.sample")}</span>
                <textarea
                  rows={4}
                  value={testSample}
                  placeholder={t("wf.test.sample_placeholder")}
                  onChange={(event) => setTestSample(event.target.value)}
                />
              </label>
            ) : null}
            {testError ? (
              <p className="wf-error-text" role="alert">
                {testError}
              </p>
            ) : null}
            <div className={`wf-inline-alert${testNonGit ? " is-warning" : ""}`} data-testid="wf-test-warning">
              <WfIcon name="warning" size={14} />
              <span>
                {testNonGit
                  ? t("wf.test.non_git_warning")
                  : testGit
                    ? t("wf.test.git_worktree_hint")
                    : t("wf.test.isolation_hint")}
                {testNonGit ? ` ${t("wf.test.non_git_no_git_repo_hint")}` : ""}
              </span>
            </div>
            <div className="wf-modal-actions">
              <button type="button" className="wf-ghost-btn" onClick={() => setTestOpen(false)} disabled={testBusy}>
                {t("wf.action.cancel")}
              </button>
              <button
                type="button"
                className="wf-primary-btn"
                data-testid="wf-test-submit"
                disabled={testBusy || testBlockers.length > 0}
                onClick={() => void submitTestRun()}
              >
                <WfIcon name="play" size={13} />
                {testBusy ? t("wf.test.starting") : t("wf.test.start")}
              </button>
            </div>
          </section>
        </div>
      ) : null}

      {newBotDraft ? (
        <div className="wf-modal-backdrop" role="presentation">
          <section
            className="wf-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="wf-new-bot-title"
            data-testid="wf-new-bot-dialog"
          >
            <header className="wf-modal-head">
              <h2 id="wf-new-bot-title">{t("wf.inspector.new_bot_title")}</h2>
              <p>{t("wf.inspector.new_bot_hint")}</p>
            </header>
            <label className="wf-field">
              <span>{t("wf.inspector.new_bot_name")}</span>
              <input
                type="text"
                value={newBotDraft.name}
                onChange={(event) =>
                  setNewBotDraft((current) => (current ? { ...current, name: event.target.value } : current))
                }
              />
            </label>
            <label className="wf-field">
              <span>{t("wf.inspector.new_bot_persona")}</span>
              <textarea
                rows={3}
                value={newBotDraft.persona}
                onChange={(event) =>
                  setNewBotDraft((current) => (current ? { ...current, persona: event.target.value } : current))
                }
              />
            </label>
            <label className="wf-field">
              <span>{t("wf.inspector.new_bot_model")}</span>
              <input
                type="text"
                value={newBotDraft.model}
                onChange={(event) =>
                  setNewBotDraft((current) => (current ? { ...current, model: event.target.value } : current))
                }
              />
            </label>
            <label className="wf-field">
              <span>{t("wf.inspector.new_bot_tools")}</span>
              <input
                type="text"
                value={newBotDraft.tools}
                placeholder={t("wf.inspector.new_bot_tools_placeholder")}
                onChange={(event) =>
                  setNewBotDraft((current) => (current ? { ...current, tools: event.target.value } : current))
                }
              />
            </label>
            <label className="wf-field">
              <span>{t("wf.inspector.new_bot_runtime")}</span>
              {newBotRuntimes.length > 0 ? (
                <select
                  value={newBotDraft.runtimeId}
                  onChange={(event) =>
                    setNewBotDraft((current) =>
                      current ? { ...current, runtimeId: event.target.value } : current,
                    )
                  }
                >
                  <option value="">{t("wf.inspector.choose_runtime")}</option>
                  {newBotRuntimes.map((runtime) => (
                    <option key={runtime.id} value={runtime.id}>
                      {runtime.name}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  type="text"
                  value={newBotDraft.runtimeId}
                  placeholder={t("wf.inspector.new_bot_runtime_placeholder")}
                  onChange={(event) =>
                    setNewBotDraft((current) =>
                      current ? { ...current, runtimeId: event.target.value } : current,
                    )
                  }
                />
              )}
            </label>
            <p className="wf-muted wf-small">{t("wf.inspector.new_bot_permission_note")}</p>
            {newBotError ? (
              <p className="wf-error-text" role="alert">
                {newBotError}
              </p>
            ) : null}
            <div className="wf-modal-actions">
              <button
                type="button"
                className="wf-ghost-btn"
                disabled={newBotBusy}
                onClick={() => setNewBotDraft(null)}
              >
                {t("wf.action.cancel")}
              </button>
              <button
                type="button"
                className="wf-primary-btn"
                data-testid="wf-new-bot-save"
                disabled={newBotBusy}
                onClick={() => void saveNewBot()}
              >
                {newBotBusy ? t("wf.inspector.new_bot_saving") : t("wf.inspector.new_bot_save")}
              </button>
            </div>
          </section>
        </div>
      ) : null}
    </section>
  );
}

function BotPalette({
  bots,
  onRefresh,
  onDropToCanvas,
}: {
  bots: BotEntry[];
  onRefresh: () => void;
  onDropToCanvas: (botId: string) => void;
}) {
  const [query, setQuery] = useState("");
  const filtered = useMemo(() => {
    const keyword = query.trim().toLowerCase();
    if (!keyword) {
      return bots;
    }
    return bots.filter(
      (bot) =>
        bot.name.toLowerCase().includes(keyword) ||
        bot.description.toLowerCase().includes(keyword),
    );
  }, [bots, query]);
  return (
    <section className="wf-palette-section">
      <div className="wf-palette-head">
        <h4>{t("wf.resource.bots")}</h4>
        <button
          type="button"
          className="wf-icon-btn"
          aria-label={t("wf.resource.refresh_bots")}
          onClick={onRefresh}
        >
          <WfIcon name="refresh" size={13} />
        </button>
      </div>
      <label className="wf-search-box">
        <WfIcon name="search" size={13} />
        <span className="wf-visually-hidden">{t("wf.resource.search_bots")}</span>
        <input
          type="search"
          value={query}
          placeholder={t("wf.resource.search_bots")}
          onChange={(event) => setQuery(event.target.value)}
        />
      </label>
      {filtered.length === 0 ? (
        <p className="wf-muted wf-small">{t("wf.resource.no_bots")}</p>
      ) : (
        <ul className="wf-bot-palette">
          {filtered.map((bot) => {
            const authorized = bot.accepts_from.includes("workflow");
            return (
              <li
                key={bot.id}
                className="wf-palette-bot"
                draggable
                data-testid={`wf-palette-bot-${bot.id}`}
                onDragStart={(event) => {
                  const payload = JSON.stringify({ id: bot.id, name: bot.name });
                  event.dataTransfer.setData("application/x-aether-bot", payload);
                  event.dataTransfer.setData("text/plain", `aether-bot:${bot.id}:${bot.name}`);
                  event.dataTransfer.effectAllowed = "copy";
                }}
              >
                <span className="wf-palette-bot-icon" aria-hidden="true">
                  <WfIcon name="bot" size={14} />
                </span>
                <span className="wf-palette-bot-body">
                  <strong>{bot.name}</strong>
                  <span className="wf-muted">
                    {bot.description || (authorized ? t("wf.resource.authorized") : t("wf.resource.needs_auth"))}
                  </span>
                </span>
                <button
                  type="button"
                  className="wf-icon-btn"
                  aria-label={t("wf.resource.add_bot", { p0: bot.name })}
                  onClick={() => onDropToCanvas(bot.id)}
                >
                  <WfIcon name="plus" size={14} />
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

const BLOCK_TYPES: GraphNodeType[] = [
  "trigger",
  "condition",
  "join",
  "loop",
  "approval",
  "output",
];

function BlockPalette({ onAdd }: { onAdd: (type: GraphNodeType) => void }) {
  return (
    <section className="wf-palette-section">
      <div className="wf-palette-head">
        <h4>{t("wf.resource.blocks")}</h4>
      </div>
      <ul className="wf-block-palette">
        {BLOCK_TYPES.map((type) => (
          <li
            key={type}
            className="wf-palette-block"
            draggable
            data-testid={`wf-palette-block-${type}`}
            onDragStart={(event) => {
              event.dataTransfer.setData("application/x-aether-block", type);
              event.dataTransfer.setData("text/plain", `aether-block:${type}`);
              event.dataTransfer.effectAllowed = "copy";
            }}
          >
            <span className="wf-palette-bot-icon" aria-hidden="true">
              <WfIcon name={type === "condition" ? "condition" : type === "join" ? "join" : type === "loop" ? "loop" : type === "approval" ? "approval" : type === "output" ? "output" : "trigger"} size={14} />
            </span>
            <span className="wf-palette-bot-body">
              <strong>{t(`wf.node_type.${type}`)}</strong>
            </span>
            <button
              type="button"
              className="wf-icon-btn"
              aria-label={t("wf.resource.add_block", { p0: t(`wf.node_type.${type}`) })}
              onClick={() => onAdd(type)}
            >
              <WfIcon name="plus" size={14} />
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
