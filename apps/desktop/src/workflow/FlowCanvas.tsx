/**
 * 自研流程画布：DOM 节点 + SVG 连线，无第三方图编辑依赖。
 *
 * - 指针位置先逆变换到画布坐标；拖动期间仅更新局部位置与关联连线，释放后提交一次移动；
 * - 支持点击输出端口再点击目标连线，键盘可聚焦端口完成同样操作；
 * - 键盘方向键可移动选中节点（Shift 加速），Delete 删除，Escape 取消；
 * - 缩放/平移只属本地视图，不写回定义。
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
} from "react";

import { t } from "../i18n";
import {
  LOOP_HEADER,
  LOOP_PADDING,
  createEdge,
  findNode,
  graphBounds,
  measureNode,
  type GraphEdge,
  type GraphIssue,
  type GraphNode,
  type GraphNodeType,
  type LoopNode,
  type NodeLocation,
  type Position,
  type WorkflowGraph,
} from "./graph";
import { WfIcon, nodeTypeIcon } from "./icons";

export type CanvasDropPayload =
  | { kind: "bot"; id: string; name: string }
  | { kind: "block"; type: GraphNodeType };

export interface FlowCanvasProps {
  graph: WorkflowGraph;
  selectedNodeId: string | null;
  selectedEdgeId: string | null;
  issues: GraphIssue[];
  readOnly?: boolean;
  runNodeStatus?: Record<string, { status: string; attempt?: number }>;
  onSelectNode: (nodeId: string | null) => void;
  onSelectEdge: (edgeId: string | null) => void;
  onMoveNodes: (moves: Array<{ node_id: string; position: Position }>) => void;
  onConnect: (edge: GraphEdge) => void;
  onDeleteNode: (nodeId: string) => void;
  onDeleteEdge: (edgeId: string) => void;
  onDropPayload: (payload: CanvasDropPayload, position: Position, loopId: string | null) => void;
  onRequestSettings?: () => void;
}

interface Viewport {
  x: number;
  y: number;
  zoom: number;
}

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface DragState {
  nodeId: string;
  pointerId: number;
  startClientX: number;
  startClientY: number;
  original: Position;
  moved: boolean;
}

function contentOrigin(loop: LoopNode): Position {
  return {
    x: loop.position.x + LOOP_PADDING,
    y: loop.position.y + LOOP_HEADER + LOOP_PADDING,
  };
}

function resolveLocation(graph: WorkflowGraph, nodeId: string): {
  location: NodeLocation | null;
  loop: LoopNode | null;
} {
  for (const node of graph.nodes) {
    if (node.id === nodeId) {
      return { location: { node, loop_id: null }, loop: null };
    }
    if (node.type === "loop") {
      const inner = node.body.nodes.find((item) => item.id === nodeId);
      if (inner) {
        return { location: { node: inner, loop_id: node.id }, loop: node };
      }
    }
  }
  return { location: null, loop: null };
}

function worldRect(
  graph: WorkflowGraph,
  nodeId: string,
  overrides: Map<string, Position>,
): Rect | null {
  const { location, loop } = resolveLocation(graph, nodeId);
  if (!location) {
    return null;
  }
  const node = location.node;
  const size = measureNode(graph, node);
  const override = overrides.get(nodeId);
  const base = override ?? node.position;
  if (loop && location.loop_id) {
    const origin = contentOrigin(loop);
    return { x: origin.x + base.x, y: origin.y + base.y, ...size };
  }
  return { x: base.x, y: base.y, ...size };
}

function portPoint(
  graph: WorkflowGraph,
  nodeId: string,
  port: string,
  side: "in" | "out",
  overrides: Map<string, Position>,
): { x: number; y: number } | null {
  const rect = worldRect(graph, nodeId, overrides);
  const node = findNode(graph, nodeId);
  if (!rect || !node) {
    return null;
  }
  if (side === "in") {
    return { x: rect.x, y: rect.y + rect.height / 2 };
  }
  if (node.type === "condition") {
    const ports = [...node.branches.map((branch) => branch.id), "else"];
    const index = Math.max(0, ports.indexOf(port));
    const step = Math.min(22, (rect.height - 30) / Math.max(1, ports.length));
    return {
      x: rect.x + rect.width,
      y: rect.y + Math.min(rect.height - 16, 34 + index * step),
    };
  }
  return { x: rect.x + rect.width, y: rect.y + rect.height / 2 };
}

function edgePath(start: { x: number; y: number }, end: { x: number; y: number }): string {
  const dx = Math.max(48, Math.min(180, Math.abs(end.x - start.x) * 0.55));
  return `M ${start.x} ${start.y} C ${start.x + dx} ${start.y}, ${end.x - dx} ${end.y}, ${end.x} ${end.y}`;
}

function defaultArtifact(graph: WorkflowGraph, fromNodeId: string, port: string): string {
  const node = findNode(graph, fromNodeId);
  if (!node) {
    return t("wf.flow_canvas.i18n.1");
  }
  switch (node.type) {
    case "trigger":
      return t("wf.artifact.trigger");
    case "condition": {
      if (port === "else") {
        return t("wf.condition.else");
      }
      return node.branches.find((branch) => branch.id === port)?.label || t("wf.flow_canvas.i18n.2");
    }
    case "approval":
      return t("wf.artifact.approved");
    case "loop":
      return t("wf.artifact.loop_result");
    case "join":
      return t("wf.artifact.join_result");
    default:
      return t("wf.artifact.default");
  }
}

function nodeSubtitle(node: GraphNode): string {
  switch (node.type) {
    case "bot": {
      if (node.placeholder || !node.bot_id) {
        return node.suggested ? t("wf.flow_canvas.i18n.3", { p0: (t("wf.node.new_bot_placeholder")), p1: (node.suggested.name) }) : t("wf.node.unbound_bot");
      }
      const parts: string[] = [];
      if (node.overrides.prompt.trim()) {
        parts.push(t("wf.node.prompt_overridden"));
      }
      if (node.overrides.model.trim()) {
        parts.push(node.overrides.model.trim());
      }
      if (node.fields.length > 0) {
        parts.push(`${node.fields.length} ${t("wf.node.fields_unit")}`);
      }
      if (node.files.length > 0) {
        parts.push(`${node.files.length} ${t("wf.node.files_unit")}`);
      }
      return parts.join(" · ") || t("wf.node.no_override");
    }
    case "trigger": {
      switch (node.trigger.kind) {
        case "schedule":
          return `${t("wf.trigger.schedule")} · ${node.trigger.expression}`;
        case "task":
          return `${t("wf.trigger.task")}${node.trigger.entry_label ? ` · ${node.trigger.entry_label}` : ""}`;
        case "event":
          return `${t("wf.trigger.event")} · ${node.trigger.event_kind}`;
        default:
          return t("wf.trigger.pending");
      }
    }
    case "condition":
      return node.branches.length > 0
        ? node.branches.map((branch) => branch.label).join(" / ")
        : t("wf.node.no_branch");
    case "join":
      return t("wf.join.all");
    case "loop":
      return `${t("wf.node.max_iterations")} ${node.max_iterations} · ${t("wf.node.body_nodes", { count: node.body.nodes.length })}`;
    case "approval":
      return `${t("wf.node.max_rework")} ${node.max_rework} · ${
        node.timeout_minutes ? `${node.timeout_minutes} ${t("wf.node.minutes")}` : t("wf.node.wait_forever")
      }`;
    case "output":
      return node.deliverables.length > 0
        ? node.deliverables.map((item) => item.name).join(t("wf.flow_canvas.i18n.4"))
        : t("wf.node.no_deliverable");
    default:
      return "";
  }
}

function parseDropPayload(event: ReactDragEvent): CanvasDropPayload | null {
  const transfer = event.dataTransfer;
  const botJson = transfer.getData("application/x-aether-bot");
  if (botJson) {
    try {
      const parsed = JSON.parse(botJson) as { id?: string; name?: string };
      if (parsed.id && parsed.name) {
        return { kind: "bot", id: parsed.id, name: parsed.name };
      }
    } catch {
      /* ignore malformed drop payload */
    }
  }
  const blockType = transfer.getData("application/x-aether-block") as GraphNodeType;
  if (
    ["trigger", "condition", "join", "loop", "approval", "output"].includes(blockType)
  ) {
    return { kind: "block", type: blockType };
  }
  const text = transfer.getData("text/plain");
  if (text.startsWith("aether-bot:")) {
    const rest = text.slice("aether-bot:".length);
    const separator = rest.indexOf(":");
    if (separator > 0) {
      return { kind: "bot", id: rest.slice(0, separator), name: rest.slice(separator + 1) || "BOT" };
    }
  }
  if (text.startsWith("aether-block:")) {
    const type = text.slice("aether-block:".length) as GraphNodeType;
    if (["trigger", "condition", "join", "loop", "approval", "output"].includes(type)) {
      return { kind: "block", type };
    }
  }
  return null;
}

export function FlowCanvas({
  graph,
  selectedNodeId,
  selectedEdgeId,
  issues,
  readOnly = false,
  runNodeStatus,
  onSelectNode,
  onSelectEdge,
  onMoveNodes,
  onConnect,
  onDeleteNode,
  onDeleteEdge,
  onDropPayload,
  onRequestSettings,
}: FlowCanvasProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [viewport, setViewport] = useState<Viewport>({ x: 0, y: 0, zoom: 1 });
  const [dragOverrides, setDragOverrides] = useState<Map<string, Position>>(new Map());
  const dragRef = useRef<DragState | null>(null);
  const dragOverridesRef = useRef<Map<string, Position>>(new Map());
  const panRef = useRef<{ pointerId: number; startX: number; startY: number; originX: number; originY: number } | null>(null);
  const [panning, setPanning] = useState(false);
  const [connecting, setConnecting] = useState<{ node_id: string; port: string } | null>(null);
  const [dropActive, setDropActive] = useState(false);

  const issuesByNode = useMemo(() => {
    const map = new Map<string, GraphIssue[]>();
    for (const issue of issues) {
      if (issue.node_id) {
        const list = map.get(issue.node_id) ?? [];
        list.push(issue);
        map.set(issue.node_id, list);
      }
    }
    return map;
  }, [issues]);

  const issuesByEdge = useMemo(() => {
    const map = new Map<string, GraphIssue[]>();
    for (const issue of issues) {
      if (issue.edge_id) {
        const list = map.get(issue.edge_id) ?? [];
        list.push(issue);
        map.set(issue.edge_id, list);
      }
    }
    return map;
  }, [issues]);

  const bounds = useMemo(() => graphBounds(graph), [graph]);

  const screenToCanvas = useCallback(
    (clientX: number, clientY: number): Position => {
      const rect = containerRef.current?.getBoundingClientRect();
      const left = rect?.left ?? 0;
      const top = rect?.top ?? 0;
      return {
        x: (clientX - left - viewport.x) / viewport.zoom,
        y: (clientY - top - viewport.y) / viewport.zoom,
      };
    },
    [viewport],
  );

  const commitDrag = useCallback(() => {
    const drag = dragRef.current;
    dragRef.current = null;
    if (!drag) {
      return;
    }
    const moved = dragOverridesRef.current.get(drag.nodeId);
    dragOverridesRef.current = new Map();
    setDragOverrides(new Map());
    if (drag.moved && moved) {
      onMoveNodes([{ node_id: drag.nodeId, position: moved }]);
    }
  }, [onMoveNodes]);

  useEffect(() => {
    const onPointerMove = (event: PointerEvent) => {
      const drag = dragRef.current;
      if (drag && event.pointerId === drag.pointerId) {
        const dx = (event.clientX - drag.startClientX) / viewport.zoom;
        const dy = (event.clientY - drag.startClientY) / viewport.zoom;
        if (Math.abs(dx) > 2 || Math.abs(dy) > 2) {
          drag.moved = true;
        }
        const next = new Map(dragOverridesRef.current);
        next.set(drag.nodeId, {
          x: Math.round(drag.original.x + dx),
          y: Math.round(drag.original.y + dy),
        });
        dragOverridesRef.current = next;
        setDragOverrides(next);
        return;
      }
      const pan = panRef.current;
      if (pan && event.pointerId === pan.pointerId) {
        setViewport((current) => ({
          ...current,
          x: pan.originX + (event.clientX - pan.startX),
          y: pan.originY + (event.clientY - pan.startY),
        }));
      }
    };
    const onPointerUp = (event: PointerEvent) => {
      const drag = dragRef.current;
      if (drag && event.pointerId === drag.pointerId) {
        const wasMoved = drag.moved;
        const nodeId = drag.nodeId;
        commitDrag();
        if (!wasMoved) {
          onSelectNode(nodeId);
          onSelectEdge(null);
        }
        return;
      }
      const pan = panRef.current;
      if (pan && event.pointerId === pan.pointerId) {
        panRef.current = null;
        setPanning(false);
      }
    };
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerUp);
    return () => {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerUp);
    };
  }, [commitDrag, onSelectEdge, onSelectNode, viewport.zoom]);

  const zoomBy = useCallback((factor: number, anchor?: { x: number; y: number }) => {
    setViewport((current) => {
      const nextZoom = Math.min(2, Math.max(0.35, current.zoom * factor));
      if (anchor) {
        const ratio = nextZoom / current.zoom;
        return {
          zoom: nextZoom,
          x: anchor.x - (anchor.x - current.x) * ratio,
          y: anchor.y - (anchor.y - current.y) * ratio,
        };
      }
      const rect = containerRef.current?.getBoundingClientRect();
      const cx = (rect?.width ?? 800) / 2;
      const cy = (rect?.height ?? 500) / 2;
      const ratio = nextZoom / current.zoom;
      return {
        zoom: nextZoom,
        x: cx - (cx - current.x) * ratio,
        y: cy - (cy - current.y) * ratio,
      };
    });
  }, []);

  const fitView = useCallback(() => {
    const rect = containerRef.current?.getBoundingClientRect();
    const width = rect?.width ?? 900;
    const height = rect?.height ?? 560;
    const contentWidth = Math.max(480, bounds.width - 160);
    const contentHeight = Math.max(320, bounds.height - 160);
    const zoom = Math.min(1.15, Math.max(0.45, Math.min(width / contentWidth, height / contentHeight)));
    setViewport({ zoom, x: 24, y: 24 });
  }, [bounds.height, bounds.width]);

  const beginNodeDrag = useCallback(
    (event: ReactPointerEvent, node: GraphNode, origin: Position) => {
      if (readOnly || event.button !== 0) {
        return;
      }
      event.stopPropagation();
      dragRef.current = {
        nodeId: node.id,
        pointerId: event.pointerId,
        startClientX: event.clientX,
        startClientY: event.clientY,
        original: origin,
        moved: false,
      };
      onSelectNode(node.id);
      onSelectEdge(null);
    },
    [onSelectEdge, onSelectNode, readOnly],
  );

  const beginPan = useCallback((event: ReactPointerEvent) => {
    if (event.button !== 0 && event.button !== 1) {
      return;
    }
    panRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: viewport.x,
      originY: viewport.y,
    };
    setPanning(true);
  }, [viewport.x, viewport.y]);

  const handleWheel = useCallback(
    (event: ReactWheelEvent) => {
      if (event.ctrlKey || event.metaKey) {
        event.preventDefault();
        const rect = containerRef.current?.getBoundingClientRect();
        const anchor = {
          x: event.clientX - (rect?.left ?? 0),
          y: event.clientY - (rect?.top ?? 0),
        };
        zoomBy(event.deltaY < 0 ? 1.08 : 0.92, anchor);
      } else {
        setViewport((current) => ({
          ...current,
          x: current.x - event.deltaX,
          y: current.y - event.deltaY,
        }));
      }
    },
    [zoomBy],
  );

  const handleDrop = useCallback(
    (event: ReactDragEvent) => {
      event.preventDefault();
      setDropActive(false);
      const payload = parseDropPayload(event);
      if (!payload) {
        return;
      }
      const point = screenToCanvas(event.clientX, event.clientY);
      let loopId: string | null = null;
      let position = point;
      for (const node of graph.nodes) {
        if (node.type !== "loop") {
          continue;
        }
        const size = measureNode(graph, node);
        if (
          point.x >= node.position.x &&
          point.x <= node.position.x + size.width &&
          point.y >= node.position.y &&
          point.y <= node.position.y + size.height
        ) {
          loopId = node.id;
          const origin = contentOrigin(node);
          position = { x: Math.max(8, point.x - origin.x - 8), y: Math.max(8, point.y - origin.y - 8) };
          break;
        }
      }
      onDropPayload(payload, position, loopId);
    },
    [graph, onDropPayload, screenToCanvas],
  );

  const completeConnection = useCallback(
    (toNodeId: string) => {
      if (!connecting) {
        return;
      }
      if (connecting.node_id === toNodeId) {
        setConnecting(null);
        return;
      }
      const edge = createEdge({
        from_node: connecting.node_id,
        from_port: connecting.port,
        to_node: toNodeId,
        to_port: "in",
        artifact: defaultArtifact(graph, connecting.node_id, connecting.port),
      });
      onConnect(edge);
      setConnecting(null);
    },
    [connecting, graph, onConnect],
  );

  const handleNodeKeyDown = useCallback(
    (event: ReactKeyboardEvent, node: GraphNode, origin: Position) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        if (connecting) {
          completeConnection(node.id);
        } else {
          onSelectNode(node.id);
          onSelectEdge(null);
        }
        return;
      }
      if (event.key === "Escape") {
        setConnecting(null);
        return;
      }
      if (readOnly) {
        return;
      }
      if (event.key === "Delete" || event.key === "Backspace") {
        event.preventDefault();
        onDeleteNode(node.id);
        return;
      }
      if (event.key === "F2" || event.key === "e") {
        event.preventDefault();
        onSelectNode(node.id);
        onRequestSettings?.();
        return;
      }
      const step = event.shiftKey ? 32 : 8;
      const delta: Record<string, Position> = {
        ArrowLeft: { x: -step, y: 0 },
        ArrowRight: { x: step, y: 0 },
        ArrowUp: { x: 0, y: -step },
        ArrowDown: { x: 0, y: step },
      };
      const move = delta[event.key];
      if (move) {
        event.preventDefault();
        onMoveNodes([{ node_id: node.id, position: { x: origin.x + move.x, y: origin.y + move.y } }]);
      }
    },
    [completeConnection, connecting, onDeleteNode, onMoveNodes, onRequestSettings, onSelectEdge, onSelectNode, readOnly],
  );

  const edges = useMemo(() => {
    const items: Array<{ edge: GraphEdge; start: { x: number; y: number }; end: { x: number; y: number }; inner: boolean }> = [];
    const overrides = dragOverrides;
    for (const edge of graph.edges) {
      const start = portPoint(graph, edge.from_node, edge.from_port, "out", overrides);
      const end = portPoint(graph, edge.to_node, edge.to_port, "in", overrides);
      if (start && end) {
        items.push({ edge, start, end, inner: false });
      }
    }
    for (const node of graph.nodes) {
      if (node.type !== "loop") {
        continue;
      }
      for (const edge of node.body.edges) {
        const start = portPoint(graph, edge.from_node, edge.from_port, "out", overrides);
        const end = portPoint(graph, edge.to_node, edge.to_port, "in", overrides);
        if (start && end) {
          items.push({ edge, start, end, inner: true });
        }
      }
    }
    return items;
  }, [dragOverrides, graph]);

  const renderNode = (node: GraphNode, loop: LoopNode | null) => {
    const size = measureNode(graph, node);
    const override = dragOverrides.get(node.id);
    const base = override ?? node.position;
    const origin = loop ? contentOrigin(loop) : { x: 0, y: 0 };
    const left = origin.x + base.x;
    const top = origin.y + base.y;
    const nodeIssues = issuesByNode.get(node.id) ?? [];
    const errorCount = nodeIssues.filter((issue) => issue.severity === "error").length;
    const warningCount = nodeIssues.filter((issue) => issue.severity === "warning").length;
    const isSelected = selectedNodeId === node.id;
    const status = runNodeStatus?.[node.id]?.status;
    const style: CSSProperties = {
      left,
      top,
      width: size.width,
      height: size.height,
    };
    const className = [
      "wf-node",
      `wf-node--${node.type}`,
      isSelected ? "is-selected" : "",
      nodeIssues.some((issue) => issue.severity === "error") ? "has-error" : "",
      connecting?.node_id === node.id ? "is-connecting-source" : "",
      connecting && connecting.node_id !== node.id ? "is-connect-target" : "",
    ]
      .filter(Boolean)
      .join(" ");
    return (
      <div
        key={node.id}
        className={className}
        style={style}
        data-testid={`wf-node-${node.id}`}
        data-node-type={node.type}
        data-node-id={node.id}
        data-selected={isSelected ? "true" : "false"}
        data-status={status ?? ""}
        role="group"
        tabIndex={readOnly ? -1 : 0}
        aria-label={t("wf.flow_canvas.i18n.5", { p0: (t(`wf.node_type.${node.type}`)), p1: (node.title), p2: (isSelected ? t("wf.canvas.selected_suffix") : "") })}
        aria-describedby={nodeIssues.length > 0 ? `wf-node-issues-${node.id}` : undefined}
        onPointerDown={(event) => {
          const target = event.target as HTMLElement;
          if (target.closest("button")) {
            return;
          }
          if (node.type === "loop" && !target.closest(".wf-node-head")) {
            return;
          }
          beginNodeDrag(event, node, node.position);
        }}
        onClick={(event) => {
          event.stopPropagation();
          if (connecting) {
            completeConnection(node.id);
          } else {
            onSelectNode(node.id);
            onSelectEdge(null);
          }
        }}
        onKeyDown={(event) => handleNodeKeyDown(event, node, node.position)}
      >
        <div className="wf-node-head">
          <span className="wf-node-icon" aria-hidden="true">
            <WfIcon name={nodeTypeIcon(node.type)} size={15} />
          </span>
          <span className="wf-node-type">{t(`wf.node_type.${node.type}`)}</span>
          {errorCount > 0 ? (
            <span className="wf-node-badge is-error" aria-label={t("wf.canvas.error_count", { count: errorCount })}>
              {errorCount}
            </span>
          ) : warningCount > 0 ? (
            <span className="wf-node-badge is-warning" aria-label={t("wf.canvas.warning_count", { count: warningCount })}>
              {warningCount}
            </span>
          ) : null}
        </div>
        <p className="wf-node-title">{node.title}</p>
        <p className="wf-node-sub">{nodeSubtitle(node)}</p>
        {node.type === "loop" && node.body.nodes.length === 0 ? (
          <p className="wf-loop-empty">{t("wf.canvas.loop_empty")}</p>
        ) : null}
        {node.type === "bot" && node.placeholder ? (
          <span className="wf-node-tag">{t("wf.node.new_bot")}</span>
        ) : null}
        {node.type === "bot" && node.allow_workflow && !readOnly ? (
          <span className="wf-node-authorized">{t("wf.node.workflow_allowed")}</span>
        ) : null}
        {nodeIssues.length > 0 ? (
          <span id={`wf-node-issues-${node.id}`} className="wf-node-issue-hint">
            {nodeIssues[0]!.message}
          </span>
        ) : null}
        {node.type === "condition" ? (
          <div className="wf-node-ports wf-node-ports--multi">
            {[...node.branches.map((branch) => ({ id: branch.id, label: branch.label })), { id: "else", label: t("wf.condition.else") }].map(
              (port) => (
                <span className="wf-port-row" key={port.id}>
                  <span className="wf-port-label">{port.label}</span>
                  <button
                    type="button"
                    className={`wf-port wf-port--out${connecting?.node_id === node.id && connecting.port === port.id ? " is-active" : ""}`}
                    aria-label={t("wf.canvas.connect_from_port", { p0: node.title, p1: port.label })}
                    disabled={readOnly}
                    onClick={(event) => {
                      event.stopPropagation();
                      if (readOnly) {
                        return;
                      }
                      setConnecting((current) =>
                        current && current.node_id === node.id && current.port === port.id
                          ? null
                          : { node_id: node.id, port: port.id },
                      );
                    }}
                  />
                </span>
              ),
            )}
          </div>
        ) : (
          <button
            type="button"
            className={`wf-port wf-port--out wf-port--single${connecting?.node_id === node.id ? " is-active" : ""}`}
            aria-label={t("wf.canvas.connect_from", { p0: node.title })}
            disabled={readOnly}
            onClick={(event) => {
              event.stopPropagation();
              if (readOnly) {
                return;
              }
              setConnecting((current) =>
                current && current.node_id === node.id && current.port === "out"
                  ? null
                  : { node_id: node.id, port: "out" },
              );
            }}
          />
        )}
        {node.type !== "trigger" ? (
          <button
            type="button"
            className="wf-port wf-port--in"
            aria-label={t("wf.canvas.connect_to", { p0: node.title })}
            disabled={readOnly}
            onClick={(event) => {
              event.stopPropagation();
              if (connecting) {
                completeConnection(node.id);
              } else {
                onSelectNode(node.id);
              }
            }}
          />
        ) : null}
      </div>
    );
  };

  return (
    <div
      className={`wf-canvas${panning ? " is-panning" : ""}${dropActive ? " is-drop-target" : ""}${
        connecting ? " is-connecting" : ""
      }`}
      ref={containerRef}
      data-testid="wf-canvas"
      tabIndex={0}
      role="application"
      aria-label={t("wf.canvas.label")}
      onWheel={handleWheel}
      onPointerDown={(event) => {
        if (event.target === event.currentTarget || (event.target as HTMLElement).classList.contains("wf-canvas-world")) {
          if (connecting) {
            setConnecting(null);
          }
          onSelectNode(null);
          onSelectEdge(null);
          beginPan(event);
        }
      }}
      onDragOver={(event) => {
        event.preventDefault();
        if (!dropActive) {
          setDropActive(true);
        }
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          setDropActive(false);
        }
      }}
      onDrop={handleDrop}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          setConnecting(null);
          onSelectNode(null);
          onSelectEdge(null);
        }
        if (event.key === "+" || event.key === "=") {
          zoomBy(1.1);
        }
        if (event.key === "-") {
          zoomBy(0.9);
        }
        if (event.key === "0") {
          fitView();
        }
      }}
    >
      {graph.nodes.length === 0 ? (
        <div className="wf-canvas-empty" data-testid="wf-canvas-empty">
          <span className="wf-canvas-empty-icon">
            <WfIcon name="sparkle" size={26} />
          </span>
          <h3>{t("wf.canvas.empty_title")}</h3>
          <p>{t("wf.canvas.empty_hint")}</p>
        </div>
      ) : null}
      <div
        className="wf-canvas-world"
        style={{
          width: bounds.width,
          height: bounds.height,
          transform: `translate(${viewport.x}px, ${viewport.y}px) scale(${viewport.zoom})`,
        }}
      >
        <svg
          className="wf-edges"
          width={bounds.width}
          height={bounds.height}
          aria-hidden="true"
        >
          {edges.map(({ edge, start, end }) => {
            const selected = selectedEdgeId === edge.id;
            const issue = issuesByEdge.get(edge.id)?.some((item) => item.severity === "error");
            const midX = (start.x + end.x) / 2;
            const midY = (start.y + end.y) / 2;
            const labelWidth = Math.max(40, edge.artifact.length * 12 + 14);
            return (
              <g key={edge.id} className={`wf-edge${selected ? " is-selected" : ""}${issue ? " has-error" : ""}`}>
                <path className="wf-edge-path" d={edgePath(start, end)} />
                <path
                  className="wf-edge-hit"
                  d={edgePath(start, end)}
                  onClick={(event) => {
                    event.stopPropagation();
                    onSelectEdge(edge.id);
                    onSelectNode(null);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      onSelectEdge(edge.id);
                      onSelectNode(null);
                    }
                    if (event.key === "Delete" || event.key === "Backspace") {
                      event.preventDefault();
                      onDeleteEdge(edge.id);
                    }
                  }}
                  data-testid={`wf-edge-${edge.id}`}
                  role="button"
                  tabIndex={readOnly ? -1 : 0}
                  aria-label={t("wf.canvas.edge_label", { p0: edge.artifact })}
                />
                <g
                  className="wf-edge-label"
                  transform={`translate(${midX - labelWidth / 2}, ${midY - 11})`}
                  onClick={(event) => {
                    event.stopPropagation();
                    onSelectEdge(edge.id);
                    onSelectNode(null);
                  }}
                >
                  <rect width={labelWidth} height={22} rx={6} />
                  <text x={labelWidth / 2} y={15} textAnchor="middle">
                    {edge.artifact}
                  </text>
                </g>
              </g>
            );
          })}
        </svg>
        {graph.nodes.flatMap((node) => {
          if (node.type === "loop") {
            return [
              renderNode(node, null),
              ...node.body.nodes.map((inner) => renderNode(inner, node)),
            ];
          }
          return [renderNode(node, null)];
        })}
      </div>
      <div className="wf-canvas-controls" role="toolbar" aria-label={t("wf.canvas.zoom")}>
        <button type="button" className="wf-icon-btn" onClick={() => zoomBy(0.9)} aria-label={t("wf.canvas.zoom_out")}>
          <WfIcon name="zoomOut" />
        </button>
        <span className="wf-zoom-readout" aria-live="polite">
          {Math.round(viewport.zoom * 100)}%
        </span>
        <button type="button" className="wf-icon-btn" onClick={() => zoomBy(1.1)} aria-label={t("wf.canvas.zoom_in")}>
          <WfIcon name="zoomIn" />
        </button>
        <button type="button" className="wf-icon-btn" onClick={fitView} aria-label={t("wf.canvas.fit")}>
          <WfIcon name="fit" />
        </button>
      </div>
      {connecting ? (
        <div className="wf-connect-banner" role="status">
          <WfIcon name="connect" size={14} />
          {t("wf.canvas.connecting_hint")}
          <button type="button" className="wf-link-btn" onClick={() => setConnecting(null)}>
            {t("wf.action.cancel")}
          </button>
        </div>
      ) : null}
      {selectedNodeId && !readOnly ? (
        <div className="wf-canvas-selection-actions">
          <button
            type="button"
            className="wf-ghost-btn"
            onClick={() => onSelectNode(selectedNodeId)}
            onDoubleClick={() => onRequestSettings?.()}
          >
            {t("wf.canvas.keyboard_hint")}
          </button>
        </div>
      ) : null}
      <span className="wf-visually-hidden" role="status">
        {issues.length > 0 && issuesByEdge.size > 0
          ? t("wf.canvas.issue_count", { count: issues.length })
          : ""}
      </span>
    </div>
  );
}
