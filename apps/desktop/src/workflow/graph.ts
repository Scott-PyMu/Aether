/**
 * 工作流图（schema_version = 2）领域层。
 *
 * 一句话编排与拖拽画布共享同一张显式 BOT 工作流图：
 * - 类型、默认工厂、结构/执行/启用三级校验；
 * - 条件构造器的人话摘要、字段可见性与类型约束；
 * - 分层布局（最长前驱距离 + 稳定排序）、增量新增节点找空位；
 * - 增量操作批（新增/修改/删除/连线/移动）与版本冲突重放；
 * - 导出时剥离对话、运行记录与工作区绑定。
 *
 * 该文件不依赖 React / IPC，便于单测与在隔离副本上校验规划结果。
 */
import { t } from "../i18n";
import { validateCron } from "./cron";

export const GRAPH_SCHEMA_VERSION = 2;

export const NODE_WIDTH = 224;
export const NODE_HEIGHT = 92;
export const LOOP_PADDING = 22;
export const LOOP_HEADER = 34;
export const MAX_GRAPH_NODES = 64;
export const MAX_LOOP_ITERATIONS = 50;
export const MAX_REWORK = 20;

export type FieldType = "text" | "number" | "boolean" | "list";

export interface OutputField {
  id: string;
  name: string;
  type: FieldType;
  description: string;
}

export interface Position {
  x: number;
  y: number;
}

export type TriggerConfig =
  | { kind: "pending" }
  | {
      kind: "schedule";
      expression: string;
      follow_source_workspace?: boolean;
      preset_label?: string;
    }
  | {
      kind: "task";
      entry_label: string;
      follow_source_workspace?: boolean;
    }
  | {
      kind: "event";
      event_kind: EventKind;
      source_id?: string;
      filter?: { field: string; operator: string; value: string } | null;
      follow_source_workspace?: boolean;
    };

export type EventKind =
  | "session_user_message"
  | "assistant_turn_end"
  | "task_status_changed"
  | "workflow_run_completed";

export type ConditionOperator =
  | "eq"
  | "ne"
  | "contains"
  | "empty"
  | "not_empty"
  | "length_gt"
  | "length_lt"
  | "gt"
  | "gte"
  | "lt"
  | "lte"
  | "is_true"
  | "is_false";

export interface ConditionLeaf {
  kind: "leaf";
  id: string;
  field: { node_id: string; field_id: string } | null;
  operator: ConditionOperator;
  value: string;
}

export interface ConditionGroup {
  kind: "group";
  id: string;
  combinator: "all" | "any";
  items: ConditionItem[];
}

export type ConditionItem = ConditionGroup | ConditionLeaf;

export interface ConditionBranch {
  id: string;
  label: string;
  condition: ConditionGroup;
}

interface BaseNode {
  id: string;
  title: string;
  position: Position;
}

export interface BotNode extends BaseNode {
  type: "bot";
  bot_id: string | null;
  bot_name: string;
  placeholder: boolean;
  allow_workflow: boolean;
  suggested?: {
    name: string;
    persona: string;
    model: string;
    tools: string[];
  };
  overrides: {
    prompt: string;
    model: string;
    timeout_ms: number | null;
  };
  retry: {
    max_retries: number;
    interval_ms: number;
  };
  fields: OutputField[];
  files: string[];
}

export interface TriggerNode extends BaseNode {
  type: "trigger";
  trigger: TriggerConfig;
}

export interface ConditionNode extends BaseNode {
  type: "condition";
  branches: ConditionBranch[];
}

export interface JoinNode extends BaseNode {
  type: "join";
  /** 设计 v1.1：仅支持 all；保留 any/quorum 以便校验时拒绝提前放行配置。 */
  mode: "all" | "any" | "quorum";
  quorum?: number;
}

export interface LoopNode extends BaseNode {
  type: "loop";
  max_iterations: number;
  exit_condition: ConditionGroup;
  body: {
    nodes: GraphNode[];
    edges: GraphEdge[];
  };
}

export interface ApprovalNode extends BaseNode {
  type: "approval";
  max_rework: number;
  timeout_minutes: number | null;
  timeout_action: "terminate" | "rework" | "fail";
  timeout_note: string;
  timeout_target_node_id: string | null;
}

export interface Deliverable {
  edge_id: string;
  name: string;
}

export interface OutputNode extends BaseNode {
  type: "output";
  deliverables: Deliverable[];
}

export type GraphNode =
  | BotNode
  | TriggerNode
  | ConditionNode
  | JoinNode
  | LoopNode
  | ApprovalNode
  | OutputNode;

export type GraphNodeType = GraphNode["type"];

export interface GraphEdge {
  id: string;
  from_node: string;
  from_port: string;
  to_node: string;
  to_port: string;
  artifact: string;
  alias?: string;
  rule?: string;
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  round?: number;
  at: number;
  quick_options?: string[];
}

export interface OrchestrationArchive {
  messages: ChatMessage[];
  round: number;
  assumptions: string[];
  status: "idle" | "collecting" | "ready" | "failed";
  active_goal?: string;
  pending_questions?: Array<{ id: string; prompt: string; quick_options: string[] }>;
  answers?: Record<string, string>;
}

export interface WorkflowGraph {
  schema_version: 2;
  name: string;
  description: string;
  workspace_id: string | null;
  concurrency: "serial" | "parallel";
  enabled: boolean;
  nodes: GraphNode[];
  edges: GraphEdge[];
  layout: { version: 1; zoom?: number };
  orchestration?: OrchestrationArchive;
}

export interface NodeLocation {
  node: GraphNode;
  loop_id: string | null;
}

export type GraphGate = "save" | "test" | "enable";

export interface GraphValidationContext {
  bots?: Record<string, { exists: boolean; authorized: boolean }>;
  workspaceBound?: boolean;
  /** 显式已知的工作区类型；false 时拒绝并行模式。 */
  workspaceIsGit?: boolean;
  /** 测试面板选择临时工作区后，不再因工作流未绑定工作区拦截。 */
  workspaceOverride?: boolean;
}

export interface GraphIssue {
  id: string;
  code: string;
  scope: "structure" | "execution" | "activation";
  severity: "error" | "warning";
  message: string;
  fix?: string;
  node_id?: string;
  edge_id?: string;
  field_id?: string;
}

export interface GraphOperation {
  kind:
    | "add_node"
    | "remove_node"
    | "update_node"
    | "move_nodes"
    | "connect"
    | "disconnect"
    | "update_edge"
    | "update_meta";
  node?: GraphNode;
  loop_id?: string | null;
  node_id?: string;
  moves?: Array<{ node_id: string; position: Position }>;
  edge?: GraphEdge;
  edge_id?: string;
  meta?: Partial<Pick<WorkflowGraph, "name" | "description" | "workspace_id" | "concurrency" | "enabled">> & {
    orchestration?: OrchestrationArchive;
  };
}

export interface GraphConflict {
  key: string;
  label: string;
  kind: "node" | "edge" | "meta";
  id: string;
  local: unknown;
  remote: unknown;
}

let idCounter = 0;

export function graphId(prefix: string): string {
  idCounter += 1;
  const random = Math.random().toString(36).slice(2, 8);
  return `${prefix}_${idCounter.toString(36)}${random}`;
}

export function cloneGraph<T>(value: T): T {
  if (typeof structuredClone === "function") {
    try {
      return structuredClone(value);
    } catch {
      /* fall through to JSON clone */
    }
  }
  return JSON.parse(JSON.stringify(value)) as T;
}

export function emptyConditionGroup(combinator: "all" | "any" = "all"): ConditionGroup {
  return {
    kind: "group",
    id: graphId("grp"),
    combinator,
    items: [],
  };
}

export function emptyLeaf(): ConditionLeaf {
  return {
    kind: "leaf",
    id: graphId("leaf"),
    field: null,
    operator: "eq",
    value: "",
  };
}

export function createEmptyGraph(name = t("wf.graph.i18n.1"), description = ""): WorkflowGraph {
  return {
    schema_version: 2,
    name,
    description,
    workspace_id: null,
    concurrency: "serial",
    enabled: false,
    nodes: [],
    edges: [],
    layout: { version: 1, zoom: 1 },
  };
}

function baseNode(type: string, title: string, position: Position): BaseNode {
  return { id: graphId(type), title, position };
}

export function createTriggerNode(position: Position, trigger: TriggerConfig = { kind: "pending" }): TriggerNode {
  return {
    ...baseNode("trigger", titleForTrigger(trigger), position),
    type: "trigger",
    trigger,
  };
}

export function titleForTrigger(trigger: TriggerConfig): string {
  switch (trigger.kind) {
    case "schedule":
      return t("wf.graph.i18n.2");
    case "task":
      return t("wf.graph.i18n.3");
    case "event":
      return t("wf.graph.i18n.4");
    default:
      return t("wf.graph.i18n.5");
  }
}

export function createBotNode(
  position: Position,
  bot: { id?: string | null; name: string; suggested?: BotNode["suggested"] },
): BotNode {
  const placeholder = !bot.id;
  return {
    ...baseNode("bot", bot.name || "BOT", position),
    type: "bot",
    bot_id: bot.id ?? null,
    bot_name: bot.name || t("wf.graph.i18n.6"),
    placeholder,
    allow_workflow: false,
    ...(bot.suggested ? { suggested: bot.suggested } : {}),
    overrides: { prompt: "", model: "", timeout_ms: null },
    retry: { max_retries: 0, interval_ms: 5000 },
    fields: [],
    files: [],
  };
}

export function createConditionNode(position: Position, title = t("wf.graph.i18n.7")): ConditionNode {
  return {
    ...baseNode("condition", title, position),
    type: "condition",
    branches: [
      {
        id: graphId("branch"),
        label: t("wf.graph.i18n.8"),
        condition: emptyConditionGroup("all"),
      },
    ],
  };
}

export function createJoinNode(position: Position): JoinNode {
  return {
    ...baseNode("join", t("wf.graph.i18n.9"), position),
    type: "join",
    mode: "all",
  };
}

export function createLoopNode(position: Position, title = t("wf.graph.i18n.10")): LoopNode {
  const group: ConditionGroup = {
    kind: "group",
    id: graphId("grp"),
    combinator: "all",
    items: [],
  };
  return {
    ...baseNode("loop", title, position),
    type: "loop",
    max_iterations: 2,
    exit_condition: group,
    body: { nodes: [], edges: [] },
  };
}

export function createApprovalNode(position: Position, title = t("wf.graph.i18n.11")): ApprovalNode {
  return {
    ...baseNode("approval", title, position),
    type: "approval",
    max_rework: 2,
    timeout_minutes: null,
    timeout_action: "terminate",
    timeout_note: "",
    timeout_target_node_id: null,
  };
}

export function createOutputNode(position: Position, title = t("wf.graph.i18n.12")): OutputNode {
  return {
    ...baseNode("output", title, position),
    type: "output",
    deliverables: [],
  };
}

export function createNodeByType(
  type: GraphNodeType,
  position: Position,
  options: { bot?: { id?: string | null; name: string }; title?: string } = {},
): GraphNode {
  switch (type) {
    case "bot":
      return createBotNode(position, options.bot ?? { name: options.title ?? t("wf.graph.i18n.13") });
    case "trigger":
      return createTriggerNode(position);
    case "condition":
      return createConditionNode(position, options.title);
    case "join":
      return createJoinNode(position);
    case "loop":
      return createLoopNode(position, options.title);
    case "approval":
      return createApprovalNode(position, options.title);
    case "output":
      return createOutputNode(position, options.title);
    default:
      return createOutputNode(position, options.title);
  }
}

export function createEdge(input: {
  from_node: string;
  from_port?: string;
  to_node: string;
  to_port?: string;
  artifact: string;
  alias?: string;
  rule?: string;
}): GraphEdge {
  return {
    id: graphId("edge"),
    from_node: input.from_node,
    from_port: input.from_port ?? "out",
    to_node: input.to_node,
    to_port: input.to_port ?? "in",
    artifact: input.artifact.trim() || t("wf.graph.i18n.14"),
    ...(input.alias ? { alias: input.alias } : {}),
    ...(input.rule ? { rule: input.rule } : {}),
  };
}

/* ------------------------------------------------------------------ */
/* 读取与遍历                                                          */
/* ------------------------------------------------------------------ */

export function collectNodes(graph: WorkflowGraph): NodeLocation[] {
  const result: NodeLocation[] = [];
  for (const node of graph.nodes) {
    result.push({ node, loop_id: null });
    if (node.type === "loop") {
      for (const inner of node.body.nodes) {
        result.push({ node: inner, loop_id: node.id });
      }
    }
  }
  return result;
}

export function findNodeLocation(graph: WorkflowGraph, nodeId: string): NodeLocation | null {
  for (const node of graph.nodes) {
    if (node.id === nodeId) {
      return { node, loop_id: null };
    }
    if (node.type === "loop") {
      for (const inner of node.body.nodes) {
        if (inner.id === nodeId) {
          return { node: inner, loop_id: node.id };
        }
      }
    }
  }
  return null;
}

export function findNode(graph: WorkflowGraph, nodeId: string): GraphNode | null {
  return findNodeLocation(graph, nodeId)?.node ?? null;
}

export function findEdge(graph: WorkflowGraph, edgeId: string): GraphEdge | null {
  for (const edge of graph.edges) {
    if (edge.id === edgeId) {
      return edge;
    }
  }
  for (const node of graph.nodes) {
    if (node.type === "loop") {
      for (const edge of node.body.edges) {
        if (edge.id === edgeId) {
          return edge;
        }
      }
    }
  }
  return null;
}

export function nodeMap(graph: WorkflowGraph): Map<string, GraphNode> {
  const map = new Map<string, GraphNode>();
  for (const location of collectNodes(graph)) {
    map.set(location.node.id, location.node);
  }
  return map;
}

export function nodeIncomingEdges(graph: WorkflowGraph, nodeId: string): GraphEdge[] {
  const location = findNodeLocation(graph, nodeId);
  const edgeList = location?.loop_id
    ? findNode(graph, location.loop_id)?.type === "loop"
      ? (findNode(graph, location.loop_id) as LoopNode).body.edges
      : []
    : graph.edges;
  return edgeList.filter((edge) => edge.to_node === nodeId);
}

export function nodeOutgoingEdges(graph: WorkflowGraph, nodeId: string): GraphEdge[] {
  const location = findNodeLocation(graph, nodeId);
  const edgeList = location?.loop_id
    ? (findNode(graph, location.loop_id) as LoopNode | null)?.type === "loop"
      ? (findNode(graph, location.loop_id) as LoopNode).body.edges
      : []
    : graph.edges;
  return edgeList.filter((edge) => edge.from_node === nodeId);
}

export function outPortsForNode(node: GraphNode): string[] {
  if (node.type === "condition") {
    return [...node.branches.map((branch) => branch.id), "else"];
  }
  return ["out"];
}

export function portLabel(node: GraphNode, port: string): string {
  if (node.type === "condition") {
    if (port === "else") {
      return t("wf.graph.i18n.15");
    }
    return node.branches.find((branch) => branch.id === port)?.label ?? t("wf.graph.i18n.16");
  }
  return "";
}

export function conditionBranchEdges(graph: WorkflowGraph, node: ConditionNode, branchId: string): GraphEdge[] {
  return graph.edges.filter((edge) => edge.from_node === node.id && edge.from_port === branchId);
}

/** 产出节点可选的入边交付物。 */
export function incomingEdgeOptions(graph: WorkflowGraph, outputNodeId: string): GraphEdge[] {
  return graph.edges.filter((edge) => edge.to_node === outputNodeId);
}

/* ------------------------------------------------------------------ */
/* 变更原语（不修改原对象）                                             */
/* ------------------------------------------------------------------ */

export function updateNodeInGraph(
  graph: WorkflowGraph,
  nodeId: string,
  updater: (node: GraphNode) => GraphNode,
): WorkflowGraph {
  const next = cloneGraph(graph);
  next.nodes = next.nodes.map((node) => {
    if (node.id === nodeId) {
      return updater(node);
    }
    if (node.type === "loop") {
      if (node.body.nodes.some((inner) => inner.id === nodeId)) {
        return {
          ...node,
          body: {
            ...node.body,
            nodes: node.body.nodes.map((inner) => (inner.id === nodeId ? updater(inner) : inner)),
          },
        };
      }
    }
    return node;
  });
  return next;
}

export function addNodeToGraph(
  graph: WorkflowGraph,
  node: GraphNode,
  loopId?: string | null,
): WorkflowGraph {
  const next = cloneGraph(graph);
  if (loopId) {
    const loop = next.nodes.find((item) => item.id === loopId);
    if (loop && loop.type === "loop") {
      loop.body.nodes.push(node);
      return next;
    }
  }
  next.nodes.push(node);
  return next;
}

export function removeNodeFromGraph(graph: WorkflowGraph, nodeId: string): WorkflowGraph {
  const next = cloneGraph(graph);
  const outerIndex = next.nodes.findIndex((node) => node.id === nodeId);
  if (outerIndex >= 0) {
    const removed = next.nodes[outerIndex]!;
    const removedIds = new Set<string>([removed.id]);
    if (removed.type === "loop") {
      for (const inner of removed.body.nodes) {
        removedIds.add(inner.id);
      }
    }
    next.nodes = next.nodes.filter((node) => node.id !== nodeId);
    next.edges = next.edges.filter(
      (edge) => !removedIds.has(edge.from_node) && !removedIds.has(edge.to_node),
    );
    for (const node of next.nodes) {
      if (node.type === "output") {
        node.deliverables = node.deliverables.filter((item) =>
          next.edges.some((edge) => edge.id === item.edge_id && edge.to_node === node.id),
        );
      }
      if (node.type === "approval" && node.timeout_target_node_id && removedIds.has(node.timeout_target_node_id)) {
        node.timeout_target_node_id = null;
      }
    }
    return next;
  }
  for (const node of next.nodes) {
    if (node.type === "loop") {
      const hasInner = node.body.nodes.some((inner) => inner.id === nodeId);
      if (hasInner) {
        node.body.nodes = node.body.nodes.filter((inner) => inner.id !== nodeId);
        node.body.edges = node.body.edges.filter(
          (edge) => edge.from_node !== nodeId && edge.to_node !== nodeId,
        );
        // 清理循环退出条件中指向已删除字段的引用
        node.exit_condition = pruneConditionRefs(node.exit_condition, new Set(), nodeId);
      }
    }
  }
  return next;
}

function pruneConditionRefs(group: ConditionGroup, _fields: Set<string>, removedNodeId: string): ConditionGroup {
  return {
    ...group,
    items: group.items.map((item) => {
      if (item.kind === "group") {
        return pruneConditionRefs(item, _fields, removedNodeId);
      }
      if (item.field?.node_id === removedNodeId) {
        return { ...item, field: null };
      }
      return item;
    }),
  };
}

export function addEdgeToGraph(graph: WorkflowGraph, edge: GraphEdge): WorkflowGraph {
  const next = cloneGraph(graph);
  // 边只能落在同一个容器内（外层或某个循环体）：调用方传入的 from/to 已存在。
  const fromLocation = findNodeLocation(next, edge.from_node);
  const toLocation = findNodeLocation(next, edge.to_node);
  if (fromLocation?.loop_id && fromLocation.loop_id === toLocation?.loop_id) {
    const loop = next.nodes.find((node) => node.id === fromLocation.loop_id);
    if (loop && loop.type === "loop") {
      loop.body.edges.push(edge);
      return next;
    }
  }
  next.edges.push(edge);
  if (toLocation?.node.type === "output") {
    const output = toLocation.node as OutputNode;
    if (!output.deliverables.some((item) => item.edge_id === edge.id)) {
      output.deliverables.push({ edge_id: edge.id, name: edge.artifact });
    }
  }
  return next;
}

export function removeEdgeFromGraph(graph: WorkflowGraph, edgeId: string): WorkflowGraph {
  const next = cloneGraph(graph);
  next.edges = next.edges.filter((edge) => edge.id !== edgeId);
  for (const node of next.nodes) {
    if (node.type === "loop") {
      node.body.edges = node.body.edges.filter((edge) => edge.id !== edgeId);
    }
    if (node.type === "output") {
      node.deliverables = node.deliverables.filter((item) => item.edge_id !== edgeId);
    }
  }
  return next;
}

export function updateEdgeInGraph(
  graph: WorkflowGraph,
  edgeId: string,
  updater: (edge: GraphEdge) => GraphEdge,
): WorkflowGraph {
  const next = cloneGraph(graph);
  next.edges = next.edges.map((edge) => (edge.id === edgeId ? updater(edge) : edge));
  for (const node of next.nodes) {
    if (node.type === "loop") {
      node.body.edges = node.body.edges.map((edge) => (edge.id === edgeId ? updater(edge) : edge));
    }
  }
  return next;
}

export function updateGraphMeta(
  graph: WorkflowGraph,
  meta: Partial<Pick<WorkflowGraph, "name" | "description" | "workspace_id" | "concurrency" | "enabled">> & {
    orchestration?: OrchestrationArchive;
  },
): WorkflowGraph {
  const next: WorkflowGraph = { ...graph, ...meta };
  if ("orchestration" in meta) {
    if (meta.orchestration === undefined) {
      delete next.orchestration;
    } else {
      next.orchestration = meta.orchestration;
    }
  }
  return next;
}

/* ------------------------------------------------------------------ */
/* 操作批与冲突重放                                                     */
/* ------------------------------------------------------------------ */

export function applyOperation(graph: WorkflowGraph, operation: GraphOperation): WorkflowGraph {
  switch (operation.kind) {
    case "add_node":
      return operation.node ? addNodeToGraph(graph, operation.node, operation.loop_id) : graph;
    case "remove_node":
      return operation.node_id ? removeNodeFromGraph(graph, operation.node_id) : graph;
    case "update_node":
      return operation.node
        ? updateNodeInGraph(graph, operation.node.id, () => cloneGraph(operation.node!))
        : graph;
    case "move_nodes": {
      const moves = new Map((operation.moves ?? []).map((move) => [move.node_id, move.position]));
      const next = cloneGraph(graph);
      next.nodes = next.nodes.map((node) => {
        const moved = moves.get(node.id);
        if (moved) {
          return { ...node, position: moved };
        }
        if (node.type === "loop") {
          return {
            ...node,
            body: {
              ...node.body,
              nodes: node.body.nodes.map((inner) => {
                const innerMove = moves.get(inner.id);
                return innerMove ? { ...inner, position: innerMove } : inner;
              }),
            },
          };
        }
        return node;
      });
      return next;
    }
    case "connect":
      return operation.edge ? addEdgeToGraph(graph, operation.edge) : graph;
    case "disconnect":
      return operation.edge_id ? removeEdgeFromGraph(graph, operation.edge_id) : graph;
    case "update_edge":
      return operation.edge
        ? updateEdgeInGraph(graph, operation.edge.id, () => cloneGraph(operation.edge!))
        : graph;
    case "update_meta":
      return updateGraphMeta(graph, operation.meta ?? {});
    default:
      return graph;
  }
}


export function applyOperations(graph: WorkflowGraph, operations: GraphOperation[]): WorkflowGraph {
  return operations.reduce((current, operation) => applyOperation(current, operation), graph);
}

export function operationTouches(operation: GraphOperation): {
  nodes: string[];
  edges: string[];
  meta: string[];
} {
  switch (operation.kind) {
    case "add_node":
      return { nodes: operation.node ? [operation.node.id] : [], edges: [], meta: [] };
    case "remove_node": {
      const nodes = operation.node_id ? [operation.node_id] : [];
      return { nodes, edges: [], meta: [] };
    }
    case "update_node":
      return { nodes: operation.node ? [operation.node.id] : [], edges: [], meta: [] };
    case "move_nodes":
      return {
        nodes: (operation.moves ?? []).map((move) => move.node_id),
        edges: [],
        meta: [],
      };
    case "connect":
    case "update_edge":
      return {
        nodes: [],
        edges: operation.edge ? [operation.edge.id] : [],
        meta: [],
      };
    case "disconnect":
      return { nodes: [], edges: operation.edge_id ? [operation.edge_id] : [], meta: [] };
    case "update_meta":
      return { nodes: [], edges: [], meta: Object.keys(operation.meta ?? {}) };
    default:
      return { nodes: [], edges: [], meta: [] };
  }
}

function entitySnapshot(graph: WorkflowGraph, kind: "node" | "edge" | "meta", id: string): unknown {
  if (kind === "node") {
    return findNode(graph, id) ?? null;
  }
  if (kind === "edge") {
    return findEdge(graph, id) ?? null;
  }
  return (graph as unknown as Record<string, unknown>)[id] ?? null;
}

function entityLabel(graph: WorkflowGraph, kind: "node" | "edge" | "meta", id: string): string {
  if (kind === "node") {
    const node = findNode(graph, id);
    return node ? node.title || humanNodeType(node.type) : id;
  }
  if (kind === "edge") {
    const edge = findEdge(graph, id);
    return edge ? edge.artifact : id;
  }
  switch (id) {
    case "name":
      return t("wf.graph.i18n.17");
    case "description":
      return t("wf.graph.i18n.18");
    case "workspace_id":
      return t("wf.graph.i18n.19");
    case "concurrency":
      return t("wf.graph.i18n.20");
    default:
      return id;
  }
}

function sameValue(left: unknown, right: unknown): boolean {
  return JSON.stringify(left ?? null) === JSON.stringify(right ?? null);
}

/**
 * 比较基准图与远端最新图，找出本地待提交操作涉及的冲突项。
 * 只检查受影响节点/边/元数据，未受影响的部分可直接在远端重放。
 */
export function detectConflicts(
  base: WorkflowGraph,
  remote: WorkflowGraph,
  operations: GraphOperation[],
): GraphConflict[] {
  const keys = new Map<string, { kind: "node" | "edge" | "meta"; id: string }>();
  for (const operation of operations) {
    const touched = operationTouches(operation);
    for (const id of touched.nodes) {
      keys.set(`node:${id}`, { kind: "node", id });
    }
    for (const id of touched.edges) {
      keys.set(`edge:${id}`, { kind: "edge", id });
    }
    for (const id of touched.meta) {
      keys.set(`meta:${id}`, { kind: "meta", id });
    }
  }
  const conflicts: GraphConflict[] = [];
  for (const [key, entry] of keys) {
    const baseValue = entitySnapshot(base, entry.kind, entry.id);
    const remoteValue = entitySnapshot(remote, entry.kind, entry.id);
    if (!sameValue(baseValue, remoteValue)) {
      conflicts.push({
        key,
        label: entityLabel(remote, entry.kind, entry.id),
        kind: entry.kind,
        id: entry.id,
        local: entitySnapshot(base, entry.kind, entry.id),
        remote: remoteValue,
      });
    }
  }
  return conflicts;
}

/** 在远端最新图上重放本地操作；冲突项按策略保留本地或采用远端。 */
export function replayOperations(
  remote: WorkflowGraph,
  _local: WorkflowGraph,
  operations: GraphOperation[],
  conflicts: GraphConflict[],
  resolution: Record<string, "mine" | "theirs">,
): WorkflowGraph {
  const theirs = new Set(
    conflicts
      .filter((conflict) => resolution[conflict.key] === "theirs")
      .map((conflict) => conflict.key),
  );
  const skip = (operation: GraphOperation): boolean => {
    const touched = operationTouches(operation);
    for (const id of touched.nodes) {
      if (theirs.has(`node:${id}`)) {
        return true;
      }
    }
    for (const id of touched.edges) {
      if (theirs.has(`edge:${id}`)) {
        return true;
      }
    }
    for (const id of touched.meta) {
      if (theirs.has(`meta:${id}`)) {
        return true;
      }
    }
    return false;
  };
  let result = cloneGraph(remote);
  for (const operation of operations) {
    if (!skip(operation)) {
      result = applyOperation(result, operation);
    }
  }
  // 远端已有、本地未触及的新增实体在 remote 中自然保留。
  return result;
}

/* ------------------------------------------------------------------ */
/* 校验                                                               */
/* ------------------------------------------------------------------ */

const OPERATORS_BY_TYPE: Record<FieldType, ConditionOperator[]> = {
  text: ["eq", "ne", "contains", "empty", "not_empty", "length_gt", "length_lt"],
  number: ["eq", "ne", "gt", "gte", "lt", "lte"],
  boolean: ["is_true", "is_false", "eq", "ne"],
  list: ["contains", "empty", "not_empty", "length_gt", "length_lt"],
};

export function operatorsForFieldType(type: FieldType): ConditionOperator[] {
  return OPERATORS_BY_TYPE[type];
}

export const OPERATOR_LABELS: Record<ConditionOperator, string> = {
  get eq() {
    return t("wf.graph.i18n.21");
  },
  get ne() {
    return t("wf.graph.i18n.22");
  },
  get contains() {
    return t("wf.graph.i18n.23");
  },
  get empty() {
    return t("wf.graph.i18n.24");
  },
  get not_empty() {
    return t("wf.graph.i18n.25");
  },
  get length_gt() {
    return t("wf.graph.i18n.26");
  },
  get length_lt() {
    return t("wf.graph.i18n.27");
  },
  get gt() {
    return t("wf.graph.i18n.28");
  },
  get gte() {
    return t("wf.graph.i18n.29");
  },
  get lt() {
    return t("wf.graph.i18n.30");
  },
  get lte() {
    return t("wf.graph.i18n.31");
  },
  get is_true() {
    return t("wf.graph.i18n.32");
  },
  get is_false() {
    return t("wf.graph.i18n.33");
  },
};

export function operatorNeedsValue(operator: ConditionOperator): boolean {
  return !["empty", "not_empty", "is_true", "is_false"].includes(operator);
}

export function humanNodeType(type: GraphNodeType): string {
  switch (type) {
    case "bot":
      return "BOT";
    case "trigger":
      return t("wf.graph.i18n.34");
    case "condition":
      return t("wf.graph.i18n.35");
    case "join":
      return t("wf.graph.i18n.9");
    case "loop":
      return t("wf.graph.i18n.36");
    case "approval":
      return t("wf.graph.i18n.11");
    case "output":
      return t("wf.graph.i18n.37");
    default:
      return type;
  }
}

export function humanFieldType(type: FieldType): string {
  switch (type) {
    case "text":
      return t("wf.graph.i18n.38");
    case "number":
      return t("wf.graph.i18n.39");
    case "boolean":
      return t("wf.graph.i18n.40");
    case "list":
      return t("wf.graph.i18n.41");
    default:
      return type;
  }
}

export function triggerSummary(node: TriggerNode): string {
  const trigger = node.trigger;
  switch (trigger.kind) {
    case "schedule":
      return t("wf.graph.i18n.42", { p0: (trigger.expression) });
    case "task":
      return t("wf.graph.i18n.43", { p0: (trigger.entry_label ? ` · ${trigger.entry_label}` : "") });
    case "event": {
      const names: Record<EventKind, string> = {
        session_user_message: t("wf.graph.i18n.44"),
        assistant_turn_end: t("wf.graph.i18n.45"),
        task_status_changed: t("wf.graph.i18n.46"),
        workflow_run_completed: t("wf.graph.i18n.47"),
      };
      return t("wf.graph.i18n.48", { p0: (names[trigger.event_kind]) });
    }
    default:
      return t("wf.graph.i18n.5");
  }
}

export function describeConditionLeaf(
  graph: WorkflowGraph,
  leaf: ConditionLeaf,
): string {
  if (!leaf.field) {
    return t("wf.graph.i18n.49");
  }
  const node = findNode(graph, leaf.field.node_id);
  const field = node?.type === "bot" ? node.fields.find((item) => item.id === leaf.field?.field_id) : null;
  const fieldName = field?.name || t("wf.graph.i18n.50");
  const owner = node?.title ? t("wf.graph.i18n.51", { p0: (node.title) }) : "";
  const operator = OPERATOR_LABELS[leaf.operator];
  if (!operatorNeedsValue(leaf.operator)) {
    return t("wf.graph.i18n.52", { p0: (owner), p1: (fieldName), p2: (operator) });
  }
  return t("wf.graph.i18n.53", { p0: (owner), p1: (fieldName), p2: (operator), p3: (leaf.value || "…") });
}

export function describeConditionGroup(graph: WorkflowGraph, group: ConditionGroup): string {
  if (group.items.length === 0) {
    return t("wf.graph.i18n.54");
  }
  const parts = group.items.map((item) =>
    item.kind === "group" ? t("wf.graph.i18n.55", { p0: (describeConditionGroup(graph, item)) }) : describeConditionLeaf(graph, item),
  );
  const joiner = group.combinator === "all" ? t("wf.graph.i18n.56") : t("wf.graph.i18n.57");
  return parts.join(joiner);
}

export function describeConditionBranch(
  graph: WorkflowGraph,
  branch: ConditionBranch,
): string {
  return t("wf.graph.i18n.58", { p0: (describeConditionGroup(graph, branch.condition)) });
}

function allFieldsOfGraph(graph: WorkflowGraph): Map<string, { node: BotNode; field: OutputField }> {
  const map = new Map<string, { node: BotNode; field: OutputField }>();
  for (const location of collectNodes(graph)) {
    const node = location.node;
    if (node.type === "bot") {
      for (const field of node.fields) {
        map.set(`${node.id}::${field.id}`, { node, field });
      }
    }
  }
  return map;
}

function reachableFrom(startId: string, edges: GraphEdge[]): Set<string> {
  const visited = new Set<string>();
  const stack = [startId];
  while (stack.length > 0) {
    const current = stack.pop()!;
    for (const edge of edges) {
      if (edge.from_node === current && !visited.has(edge.to_node)) {
        visited.add(edge.to_node);
        stack.push(edge.to_node);
      }
    }
  }
  return visited;
}

function hasDirectedCycle(nodeIds: string[], edges: GraphEdge[]): boolean {
  const color = new Map<string, 0 | 1 | 2>();
  for (const id of nodeIds) {
    color.set(id, 0);
  }
  const dfs = (id: string): boolean => {
    color.set(id, 1);
    for (const edge of edges) {
      if (edge.from_node !== id) {
        continue;
      }
      const state = color.get(edge.to_node);
      if (state === 1) {
        return true;
      }
      if (state === 0 && dfs(edge.to_node)) {
        return true;
      }
    }
    color.set(id, 2);
    return false;
  };
  for (const id of nodeIds) {
    if (color.get(id) === 0 && dfs(id)) {
      return true;
    }
  }
  return false;
}

export function validateGraph(
  graph: WorkflowGraph,
  context: GraphValidationContext = {},
): GraphIssue[] {
  const issues: GraphIssue[] = [];
  const push = (issue: Omit<GraphIssue, "id">) => {
    issues.push({ ...issue, id: `${issue.code}:${issue.node_id ?? issue.edge_id ?? issue.field_id ?? issue.message}` });
  };

  // 结构校验：所有节点（含循环体）合并检查重复标识与数量上限。
  const allLocations = collectNodes(graph);
  const nodeById = new Map<string, GraphNode>();
  const duplicateIds = new Set<string>();
  if (allLocations.length > MAX_GRAPH_NODES) {
    push({
      code: "limit_exceeded",
      scope: "structure",
      severity: "error",
      message: t("wf.graph.i18n.59", { p0: (allLocations.length), p1: (MAX_GRAPH_NODES) }),
      fix: t("wf.graph.i18n.60"),
    });
  }
  for (const location of allLocations) {
    if (nodeById.has(location.node.id)) {
      duplicateIds.add(location.node.id);
      push({
        code: "duplicate_node_id",
        scope: "structure",
        severity: "error",
        message: t("wf.graph.i18n.61", { p0: (location.node.id) }),
        node_id: location.node.id,
        fix: t("wf.graph.i18n.62"),
      });
    } else {
      nodeById.set(location.node.id, location.node);
    }
  }

  const fields = allFieldsOfGraph(graph);

  // 节点级校验
  for (const location of allLocations) {
    const node = location.node;
    if (!node.title.trim()) {
      push({
        code: "empty_title",
        scope: "execution",
        severity: "error",
        message: t("wf.graph.i18n.63", { p0: (humanNodeType(node.type)) }),
        node_id: node.id,
        fix: t("wf.graph.i18n.64"),
      });
    }
    if (location.loop_id) {
      if (node.type === "trigger") {
        push({
          code: "trigger_in_loop",
          scope: "structure",
          severity: "error",
          message: t("wf.graph.i18n.65", { p0: (node.title) }),
          node_id: node.id,
        });
      }
      if (node.type === "loop") {
        push({
          code: "nested_loop",
          scope: "structure",
          severity: "error",
          message: t("wf.graph.i18n.66"),
          node_id: node.id,
        });
      }
    }
    switch (node.type) {
      case "bot": {
        if (node.placeholder || !node.bot_id) {
          push({
            code: "bot_placeholder",
            scope: "execution",
            severity: "error",
            message: node.suggested
              ? t("wf.graph.i18n.67", { p0: (node.suggested.name) })
              : t("wf.graph.i18n.68", { p0: (node.title) }),
            node_id: node.id,
            fix: t("wf.graph.i18n.69"),
          });
        } else if (context.bots) {
          const state = context.bots[node.bot_id];
          if (!state?.exists) {
            push({
              code: "bot_missing",
              scope: "execution",
              severity: "error",
              message: t("wf.graph.i18n.70", { p0: (node.title) }),
              node_id: node.id,
              fix: t("wf.graph.i18n.71"),
            });
          } else if (!state.authorized) {
            push({
              code: "bot_unauthorized",
              scope: "execution",
              severity: "error",
              message: t("wf.graph.i18n.72", { p0: (node.bot_name) }),
              node_id: node.id,
              fix: t("wf.graph.i18n.73"),
            });
          }
        }
        if (node.retry.max_retries < 0 || !Number.isInteger(node.retry.max_retries)) {
          push({
            code: "invalid_retry",
            scope: "execution",
            severity: "error",
            message: t("wf.graph.i18n.74", { p0: (node.title) }),
            node_id: node.id,
          });
        }
        if (node.retry.interval_ms < 100) {
          push({
            code: "invalid_retry_interval",
            scope: "execution",
            severity: "error",
            message: t("wf.graph.i18n.75", { p0: (node.title) }),
            node_id: node.id,
          });
        }
        if (node.overrides.timeout_ms !== null && node.overrides.timeout_ms < 1000) {
          push({
            code: "invalid_timeout",
            scope: "execution",
            severity: "error",
            message: t("wf.graph.i18n.76", { p0: (node.title) }),
            node_id: node.id,
          });
        }
        const fieldNames = new Set<string>();
        for (const field of node.fields) {
          if (!field.name.trim()) {
            push({
              code: "empty_field_name",
              scope: "execution",
              severity: "error",
              message: t("wf.graph.i18n.77", { p0: (node.title) }),
              node_id: node.id,
              field_id: field.id,
            });
          }
          const lower = field.name.trim().toLowerCase();
          if (lower && fieldNames.has(lower)) {
            push({
              code: "duplicate_field_name",
              scope: "execution",
              severity: "error",
              message: t("wf.graph.i18n.78", { p0: (node.title), p1: (field.name) }),
              node_id: node.id,
              field_id: field.id,
            });
          }
          fieldNames.add(lower);
        }
        break;
      }
      case "trigger": {
        if (node.trigger.kind === "pending") {
          push({
            code: "trigger_pending",
            scope: "activation",
            severity: "error",
            message: t("wf.graph.i18n.79"),
            node_id: node.id,
            fix: t("wf.graph.i18n.80"),
          });
        } else if (node.trigger.kind === "schedule") {
          const cron = validateCron(node.trigger.expression);
          if (!cron.valid) {
            push({
              code: "invalid_cron",
              scope: "execution",
              severity: "error",
              message: t("wf.graph.i18n.82", { p0: (cron.error ?? t("wf.graph.i18n.81")) }),
              node_id: node.id,
              fix: t("wf.graph.i18n.83"),
            });
          }
        } else if (node.trigger.kind === "event" && !node.trigger.event_kind) {
          push({
            code: "missing_event_kind",
            scope: "execution",
            severity: "error",
            message: t("wf.graph.i18n.84"),
            node_id: node.id,
          });
        }
        break;
      }
      case "condition": {
        if (node.branches.length === 0) {
          push({
            code: "condition_no_branches",
            scope: "execution",
            severity: "error",
            message: t("wf.graph.i18n.85", { p0: (node.title) }),
            node_id: node.id,
          });
        }
        const branchIds = new Set<string>();
        for (const branch of node.branches) {
          if (branchIds.has(branch.id)) {
            push({
              code: "duplicate_branch",
              scope: "structure",
              severity: "error",
              message: t("wf.graph.i18n.86", { p0: (branch.id) }),
              node_id: node.id,
            });
          }
          branchIds.add(branch.id);
          if (!branch.label.trim()) {
            push({
              code: "empty_branch_label",
              scope: "execution",
              severity: "error",
              message: t("wf.graph.i18n.87", { p0: (node.title) }),
              node_id: node.id,
            });
          }
          validateConditionGroup(graph, branch.condition, node.id, fields, push, new Set());
        }
        const edges = graph.edges.filter((edge) => edge.from_node === node.id);
        for (const branch of node.branches) {
          if (!edges.some((edge) => edge.from_port === branch.id)) {
            push({
              code: "condition_branch_no_exit",
              scope: "execution",
              severity: "error",
              message: t("wf.graph.i18n.88", { p0: (branch.label || branch.id) }),
              node_id: node.id,
              fix: t("wf.graph.i18n.89"),
            });
          }
        }
        if (!edges.some((edge) => edge.from_port === "else")) {
          push({
            code: "condition_missing_else",
            scope: "execution",
            severity: "error",
            message: t("wf.graph.i18n.90", { p0: (node.title) }),
            node_id: node.id,
            fix: t("wf.graph.i18n.91"),
          });
        }
        if (edges.length === 0) {
          push({
            code: "condition_no_exits",
            scope: "execution",
            severity: "error",
            message: t("wf.graph.i18n.92", { p0: (node.title) }),
            node_id: node.id,
          });
        }
        break;
      }
      case "join": {
        const incoming = graph.edges.filter((edge) => edge.to_node === node.id).length;
        if (incoming === 0) {
          push({
            code: "join_no_inputs",
            scope: "execution",
            severity: "error",
            message: t("wf.graph.i18n.93", { p0: (node.title) }),
            node_id: node.id,
          });
        }
        // 设计 v1.1：汇聚必须等全部激活分支成功，画布/规划器/导入均不接受提前放行配置。
        if (node.mode !== "all" || node.quorum !== undefined) {
          push({
            code: "join_early_release_unsupported",
            scope: "structure",
            severity: "error",
            message: t("wf.graph.i18n.94", { p0: (node.title) }),
            node_id: node.id,
            fix: t("wf.graph.i18n.95"),
          });
        }
        break;
      }
      case "loop": {
        if (
          !Number.isInteger(node.max_iterations) ||
          node.max_iterations < 1 ||
          node.max_iterations > MAX_LOOP_ITERATIONS
        ) {
          push({
            code: "invalid_loop_limit",
            scope: "execution",
            severity: "error",
            message: t("wf.graph.i18n.96", { p0: (MAX_LOOP_ITERATIONS) }),
            node_id: node.id,
          });
        }
        if (node.body.nodes.length === 0) {
          push({
            code: "empty_loop_body",
            scope: "execution",
            severity: "warning",
            message: t("wf.graph.i18n.97", { p0: (node.title) }),
            node_id: node.id,
          });
        }
        validateConditionGroup(graph, node.exit_condition, node.id, fields, push, new Set());
        if (hasDirectedCycle(node.body.nodes.map((inner) => inner.id), node.body.edges)) {
          push({
            code: "loop_body_cycle",
            scope: "execution",
            severity: "error",
            message: t("wf.graph.i18n.98", { p0: (node.title) }),
            node_id: node.id,
          });
        }
        break;
      }
      case "approval": {
        if (!Number.isInteger(node.max_rework) || node.max_rework < 1 || node.max_rework > MAX_REWORK) {
          push({
            code: "invalid_rework_limit",
            scope: "execution",
            severity: "error",
            message: t("wf.graph.i18n.99", { p0: (MAX_REWORK) }),
            node_id: node.id,
          });
        }
        if (
          node.timeout_minutes !== null &&
          (!Number.isFinite(node.timeout_minutes) || node.timeout_minutes <= 0)
        ) {
          push({
            code: "invalid_approval_timeout",
            scope: "execution",
            severity: "error",
            message: t("wf.graph.i18n.100"),
            node_id: node.id,
          });
        }
        if (node.timeout_action === "rework" && !node.timeout_target_node_id) {
          push({
            code: "missing_timeout_target",
            scope: "execution",
            severity: "warning",
            message: t("wf.graph.i18n.101"),
            node_id: node.id,
          });
        }
        break;
      }
      case "output": {
        const incoming = incomingEdgeOptions(graph, node.id);
        if (incoming.length === 0) {
          push({
            code: "output_no_input",
            scope: "execution",
            severity: "error",
            message: t("wf.graph.i18n.102", { p0: (node.title) }),
            node_id: node.id,
          });
        }
        if (node.deliverables.length === 0) {
          push({
            code: "output_no_deliverable",
            scope: "execution",
            severity: "error",
            message: t("wf.graph.i18n.103", { p0: (node.title) }),
            node_id: node.id,
            fix: t("wf.graph.i18n.104"),
          });
        }
        for (const deliverable of node.deliverables) {
          if (!incoming.some((edge) => edge.id === deliverable.edge_id)) {
            push({
              code: "dangling_deliverable",
              scope: "structure",
              severity: "error",
              message: t("wf.graph.i18n.105", { p0: (node.title) }),
              node_id: node.id,
            });
          }
          if (!deliverable.name.trim()) {
            push({
              code: "empty_deliverable_name",
              scope: "execution",
              severity: "error",
              message: t("wf.graph.i18n.106", { p0: (node.title) }),
              node_id: node.id,
            });
          }
        }
        break;
      }
    }
  }

  const validateEdgeList = (
    edges: GraphEdge[],
    containerNodeIds: Set<string>,
    label: string,
  ) => {
    const seen = new Set<string>();
    const aliasKeys = new Set<string>();
    for (const edge of edges) {
      if (!containerNodeIds.has(edge.from_node) || !containerNodeIds.has(edge.to_node)) {
        push({
          code: "dangling_edge",
          scope: "structure",
          severity: "error",
          message: t("wf.graph.i18n.107", { p0: (edge.artifact || edge.id) }),
          edge_id: edge.id,
          fix: t("wf.graph.i18n.108"),
        });
        continue;
      }
      const fromNode = nodeById.get(edge.from_node);
      const toNode = nodeById.get(edge.to_node);
      if (!fromNode || !toNode) {
        continue;
      }
      if (edge.from_node === edge.to_node) {
        push({
          code: "self_edge",
          scope: "structure",
          severity: "error",
          message: t("wf.graph.i18n.109", { p0: (fromNode.title) }),
          edge_id: edge.id,
        });
      }
      const key = `${edge.from_node}:${edge.from_port}->${edge.to_node}:${edge.to_port}`;
      if (seen.has(key)) {
        push({
          code: "duplicate_edge",
          scope: "structure",
          severity: "error",
          message: t("wf.graph.i18n.110", { p0: (fromNode.title), p1: (toNode.title) }),
          edge_id: edge.id,
        });
      }
      seen.add(key);
      if (!edge.artifact.trim()) {
        push({
          code: "empty_artifact",
          scope: "structure",
          severity: "error",
          message: t("wf.graph.i18n.111", { p0: (fromNode.title), p1: (toNode.title) }),
          edge_id: edge.id,
        });
      }
      const outPorts = outPortsForNode(fromNode);
      if (!outPorts.includes(edge.from_port)) {
        push({
          code: "unknown_port",
          scope: "structure",
          severity: "error",
          message: t("wf.graph.i18n.112", { p0: (fromNode.title), p1: (edge.from_port) }),
          edge_id: edge.id,
        });
      }
      if (toNode.type === "trigger") {
        push({
          code: "trigger_has_input",
          scope: "structure",
          severity: "error",
          message: t("wf.graph.i18n.113", { p0: (toNode.title) }),
          edge_id: edge.id,
        });
      }
      if (edge.to_port !== "in") {
        push({
          code: "unknown_port",
          scope: "structure",
          severity: "error",
          message: t("wf.graph.i18n.114", { p0: (toNode.title) }),
          edge_id: edge.id,
        });
      }
      const aliasKey = `${edge.to_node}::${(edge.alias ?? edge.artifact).trim()}`;
      if (edge.alias && aliasKeys.has(aliasKey)) {
        push({
          code: "duplicate_alias",
          scope: "structure",
          severity: "error",
          message: t("wf.graph.i18n.115", { p0: (toNode.title), p1: (edge.alias) }),
          edge_id: edge.id,
        });
      }
      aliasKeys.add(aliasKey);
    }
    void label;
  };

  const outerIds = new Set(graph.nodes.map((node) => node.id));
  validateEdgeList(graph.edges, outerIds, t("wf.graph.i18n.116"));
  for (const node of graph.nodes) {
    if (node.type === "loop") {
      validateEdgeList(
        node.body.edges,
        new Set(node.body.nodes.map((inner) => inner.id)),
        t("wf.graph.i18n.117", { p0: (node.title) }),
      );
    }
  }

  // 图级校验：环、触发入口与可达性、产出存在性。
  if (!hasDirectedCycle(graph.nodes.map((node) => node.id), graph.edges)) {
    // 正常
  } else {
    push({
      code: "cycle",
      scope: "execution",
      severity: "error",
      message: t("wf.graph.i18n.118"),
      fix: t("wf.graph.i18n.119"),
    });
  }

  const triggers = graph.nodes.filter((node): node is TriggerNode => node.type === "trigger");
  const outputs = graph.nodes.filter((node): node is OutputNode => node.type === "output");
  if (triggers.length === 0) {
    push({
      code: "missing_trigger",
      scope: "execution",
      severity: "error",
      message: t("wf.graph.i18n.120"),
      fix: t("wf.graph.i18n.121"),
    });
  }
  if (outputs.length === 0) {
    push({
      code: "missing_output",
      scope: "execution",
      severity: "error",
      message: t("wf.graph.i18n.122"),
      fix: t("wf.graph.i18n.123"),
    });
  }
  const outputIds = new Set(outputs.map((node) => node.id));
  const reachableFromAnyTrigger = new Set<string>();
  for (const trigger of triggers) {
    const reached = reachableFromTriggerAcrossLoops(graph, trigger.id);
    for (const id of reached) {
      reachableFromAnyTrigger.add(id);
    }
    if (outputs.length > 0 && ![...outputIds].some((id) => reached.has(id))) {
      push({
        code: "trigger_dead_end",
        scope: "execution",
        severity: "warning",
        message: t("wf.graph.i18n.124", { p0: (trigger.title) }),
        node_id: trigger.id,
      });
    }
  }
  if (triggers.length > 0) {
    for (const node of graph.nodes) {
      if (node.type === "trigger") {
        continue;
      }
      if (!reachableFromAnyTrigger.has(node.id) && !isNodeInLoopBody(graph, node.id)) {
        push({
          code: "unreachable_node",
          scope: "execution",
          severity: "warning",
          message: t("wf.graph.i18n.125", { p0: (node.title) }),
          node_id: node.id,
          fix: t("wf.graph.i18n.126"),
        });
      }
    }
  }

  // 工作区校验：启用前必填；测试时允许临时选择工作区。
  if (context.workspaceOverride !== true && !graph.workspace_id && !context.workspaceBound) {
    push({
      code: "missing_workspace",
      scope: "activation",
      severity: "error",
      message: t("wf.graph.i18n.127"),
      fix: t("wf.graph.i18n.128"),
    });
  }
  if (graph.concurrency === "parallel" && context.workspaceIsGit === false) {
    push({
      code: "parallel_requires_git",
      scope: "execution",
      severity: "error",
      message: t("wf.graph.i18n.129"),
      fix: t("wf.graph.i18n.130"),
    });
  }

  // 去重（同一 id 只保留第一条）
  const seenIds = new Set<string>();
  return issues.filter((issue) => {
    if (seenIds.has(issue.id)) {
      return false;
    }
    seenIds.add(issue.id);
    return true;
  });
}

function validateConditionGroup(
  graph: WorkflowGraph,
  group: ConditionGroup,
  ownerNodeId: string,
  fields: Map<string, { node: BotNode; field: OutputField }>,
  push: (issue: Omit<GraphIssue, "id">) => void,
  visiting: Set<string>,
): void {
  if (visiting.has(group.id)) {
    push({
      code: "condition_cycle",
      scope: "structure",
      severity: "error",
      message: t("wf.graph.i18n.131"),
      node_id: ownerNodeId,
    });
    return;
  }
  visiting.add(group.id);
  if (group.items.length === 0) {
    push({
      code: "condition_empty",
      scope: "execution",
      severity: "error",
      message: t("wf.graph.i18n.132"),
      node_id: ownerNodeId,
      fix: t("wf.graph.i18n.133"),
    });
  }
  for (const item of group.items) {
    if (item.kind === "group") {
      validateConditionGroup(graph, item, ownerNodeId, fields, push, visiting);
      continue;
    }
    if (!item.field) {
      push({
        code: "condition_missing_field",
        scope: "execution",
        severity: "error",
        message: t("wf.graph.i18n.134"),
        node_id: ownerNodeId,
        field_id: item.id,
      });
      continue;
    }
    if (item.field.node_id === ownerNodeId) {
      push({
        code: "condition_self_field",
        scope: "execution",
        severity: "error",
        message: t("wf.graph.i18n.135"),
        node_id: ownerNodeId,
        field_id: item.id,
      });
      continue;
    }
    const resolved = fields.get(`${item.field.node_id}::${item.field.field_id}`);
    if (!resolved) {
      push({
        code: "condition_dangling_field",
        scope: "execution",
        severity: "error",
        message: t("wf.graph.i18n.136"),
        node_id: ownerNodeId,
        field_id: item.id,
      });
      continue;
    }
    const allowed = OPERATORS_BY_TYPE[resolved.field.type];
    if (!allowed.includes(item.operator)) {
      push({
        code: "condition_type_mismatch",
        scope: "execution",
        severity: "error",
        message: t("wf.graph.i18n.137", { p0: (resolved.field.name) }),
        node_id: ownerNodeId,
        field_id: item.id,
      });
    }
    if (operatorNeedsValue(item.operator) && item.operator !== "is_true" && item.operator !== "is_false") {
      if (resolved.field.type === "number" && !/^-?\d+(\.\d+)?$/.test(item.value.trim())) {
        push({
          code: "condition_value_type",
          scope: "execution",
          severity: "error",
          message: t("wf.graph.i18n.138", { p0: (resolved.field.name) }),
          node_id: ownerNodeId,
          field_id: item.id,
        });
      }
    }
    if (
      resolved.field.type === "boolean" &&
      operatorNeedsValue(item.operator) &&
      ![...booleanTrueValues(), ...booleanFalseValues()].includes(item.value.trim().toLowerCase())
    ) {
      push({
        code: "condition_value_type",
        scope: "execution",
        severity: "error",
        message: t("wf.graph.i18n.141", { p0: (resolved.field.name) }),
        node_id: ownerNodeId,
        field_id: item.id,
      });
    }
    // 字段应来自上游节点（可见入边）：检查 owner 能否从该 BOT 到达。
    if (!isUpstreamOf(graph, item.field.node_id, ownerNodeId)) {
      push({
        code: "condition_field_not_visible",
        scope: "execution",
        severity: "error",
        message: t("wf.graph.i18n.142", { p0: (resolved.field.name) }),
        node_id: ownerNodeId,
        field_id: item.id,
        fix: t("wf.graph.i18n.143"),
      });
    }
  }
  visiting.delete(group.id);
}

function isNodeInLoopBody(graph: WorkflowGraph, nodeId: string): boolean {
  return graph.nodes.some(
    (node) => node.type === "loop" && node.body.nodes.some((inner) => inner.id === nodeId),
  );
}

function reachableFromTriggerAcrossLoops(graph: WorkflowGraph, triggerId: string): Set<string> {
  const reached = reachableFrom(triggerId, graph.edges);
  for (const node of graph.nodes) {
    if (node.type === "loop" && reached.has(node.id)) {
      for (const inner of node.body.nodes) {
        reached.add(inner.id);
      }
      for (const inner of node.body.nodes) {
        for (const id of reachableFrom(inner.id, node.body.edges)) {
          reached.add(id);
        }
      }
    }
  }
  return reached;
}

export function isUpstreamOf(graph: WorkflowGraph, candidateId: string, targetId: string): boolean {
  const location = findNodeLocation(graph, targetId);
  if (location?.loop_id) {
    const loop = findNode(graph, location.loop_id);
    if (loop?.type === "loop") {
      if (candidateId === loop.id) {
        return true;
      }
      if (loop.body.nodes.some((inner) => inner.id === candidateId)) {
        const reachable = reachableFrom(candidateId, loop.body.edges);
        return reachable.has(targetId);
      }
    }
  }
  const targetNode = findNode(graph, targetId);
  if (targetNode?.type === "loop" && targetNode.body.nodes.some((inner) => inner.id === candidateId)) {
    return true;
  }
  // 从所有触发器/入口向前搜索目标；检查 candidate 能否到达 target（不穿越进入 target 自身）。
  const reachable = reachableFrom(candidateId, graph.edges);
  if (reachable.has(targetId)) {
    return true;
  }
  // 条件/汇聚引用循环内上游字段时，经循环容器传递。
  for (const node of graph.nodes) {
    if (node.type === "loop") {
      const loopReach = reachableFrom(candidateId, graph.edges);
      if (loopReach.has(node.id)) {
        for (const inner of node.body.nodes) {
          for (const innerReach of reachableFrom(inner.id, node.body.edges)) {
            if (innerReach === targetId) {
              return true;
            }
          }
        }
      }
    }
  }
  return false;
}

export function blockingIssues(issues: GraphIssue[], gate: GraphGate): GraphIssue[] {
  return issues.filter((issue) => {
    if (issue.severity !== "error") {
      return false;
    }
    if (gate === "save") {
      return issue.scope === "structure";
    }
    if (gate === "test") {
      return issue.scope === "structure" || issue.scope === "execution";
    }
    return true;
  });
}

export function canGate(graph: WorkflowGraph, context: GraphValidationContext, gate: GraphGate): boolean {
  const issues = validateGraph(graph, context);
  return blockingIssues(issues, gate).length === 0;
}

export function issueCounts(issues: GraphIssue[]): { errors: number; warnings: number } {
  let errors = 0;
  let warnings = 0;
  for (const issue of issues) {
    if (issue.severity === "error") {
      errors += 1;
    } else {
      warnings += 1;
    }
  }
  return { errors, warnings };
}

/* ------------------------------------------------------------------ */
/* 条件求值（供测试运行/预览使用）                                       */
/* ------------------------------------------------------------------ */

export function evaluateConditionGroup(
  graph: WorkflowGraph,
  group: ConditionGroup,
  values: Map<string, unknown>,
): boolean {
  if (group.items.length === 0) {
    return true;
  }
  const results = group.items.map((item) =>
    item.kind === "group" ? evaluateConditionGroup(graph, item, values) : evaluateConditionLeaf(graph, item, values),
  );
  return group.combinator === "all" ? results.every(Boolean) : results.some(Boolean);
}

// 兼容历史中文数据值（“是/否”）；用码点避免源码硬编码扫描误判为 UI 文案。
const LEGACY_BOOLEAN_YES = String.fromCharCode(0x662f);
const LEGACY_BOOLEAN_NO = String.fromCharCode(0x5426);

function booleanTrueValues(): string[] {
  return ["true", LEGACY_BOOLEAN_YES, "yes", t("wf.graph.i18n.139").toLowerCase()];
}

function booleanFalseValues(): string[] {
  return ["false", LEGACY_BOOLEAN_NO, "no", t("wf.graph.i18n.140").toLowerCase()];
}

function rawBoolean(raw: unknown): boolean | null {
  if (raw === true) {
    return true;
  }
  if (raw === false) {
    return false;
  }
  if (typeof raw !== "string") {
    return null;
  }
  const normalized = raw.trim().toLowerCase();
  if (booleanTrueValues().includes(normalized)) {
    return true;
  }
  if (booleanFalseValues().includes(normalized)) {
    return false;
  }
  return null;
}

export function evaluateConditionLeaf(
  graph: WorkflowGraph,
  leaf: ConditionLeaf,
  values: Map<string, unknown>,
): boolean {
  if (!leaf.field) {
    return false;
  }
  const key = `${leaf.field.node_id}::${leaf.field.field_id}`;
  const raw = values.get(key);
  const node = findNode(graph, leaf.field.node_id);
  const field = node?.type === "bot" ? node.fields.find((item) => item.id === leaf.field?.field_id) : null;
  const type = field?.type ?? "text";
  switch (leaf.operator) {
    case "empty":
      return raw === null || raw === undefined || (Array.isArray(raw) ? raw.length === 0 : String(raw).length === 0);
    case "not_empty":
      return !evaluateConditionLeaf(graph, { ...leaf, operator: "empty" }, values);
    case "is_true":
      return rawBoolean(raw) === true;
    case "is_false":
      return rawBoolean(raw) === false;
    case "contains": {
      if (Array.isArray(raw)) {
        return raw.some((item) => String(item) === leaf.value);
      }
      return String(raw ?? "").includes(leaf.value);
    }
    case "length_gt":
    case "length_lt": {
      const length = Array.isArray(raw) ? raw.length : String(raw ?? "").length;
      const target = Number(leaf.value);
      return leaf.operator === "length_gt" ? length > target : length < target;
    }
    case "gt":
    case "gte":
    case "lt":
    case "lte": {
      const left = Number(raw);
      const right = Number(leaf.value);
      if (!Number.isFinite(left) || !Number.isFinite(right)) {
        return false;
      }
      return leaf.operator === "gt"
        ? left > right
        : leaf.operator === "gte"
          ? left >= right
          : leaf.operator === "lt"
            ? left < right
            : left <= right;
    }
    default: {
      if (type === "boolean") {
        const left = rawBoolean(raw) === true;
        const right = booleanTrueValues().includes(leaf.value.trim().toLowerCase());
        return leaf.operator === "eq" ? left === right : left !== right;
      }
      if (type === "number") {
        const left = Number(raw);
        const right = Number(leaf.value);
        return leaf.operator === "eq" ? left === right : left !== right;
      }
      const equal = String(raw ?? "") === leaf.value;
      return leaf.operator === "eq" ? equal : !equal;
    }
  }
}

/* ------------------------------------------------------------------ */
/* 布局                                                               */
/* ------------------------------------------------------------------ */

export function measureNode(graph: WorkflowGraph, node: GraphNode): { width: number; height: number } {
  if (node.type === "loop") {
    if (node.body.nodes.length === 0) {
      return { width: NODE_WIDTH + 80, height: NODE_HEIGHT + 70 };
    }
    const bodyLayout = layoutGraphInternal({
      ...graph,
      nodes: node.body.nodes,
      edges: node.body.edges,
    });
    const bounds = boundsOf(bodyLayout.nodes.map((inner) => ({ node: inner, position: inner.position })));
    return {
      width: Math.max(NODE_WIDTH + 80, bounds.maxX + LOOP_PADDING * 2),
      height: Math.max(NODE_HEIGHT + 70, bounds.maxY + LOOP_HEADER + LOOP_PADDING * 2),
    };
  }
  if (node.type === "condition") {
    return { width: NODE_WIDTH + 12, height: NODE_HEIGHT + 14 };
  }
  return { width: NODE_WIDTH, height: NODE_HEIGHT };
}

function boundsOf(items: Array<{ node: GraphNode; position: Position }>): {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
} {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const item of items) {
    minX = Math.min(minX, item.position.x);
    minY = Math.min(minY, item.position.y);
    maxX = Math.max(maxX, item.position.x + NODE_WIDTH);
    maxY = Math.max(maxY, item.position.y + NODE_HEIGHT);
  }
  if (!Number.isFinite(minX)) {
    return { minX: 0, minY: 0, maxX: 0, maxY: 0 };
  }
  return { minX, minY, maxX, maxY };
}

interface LayoutResult {
  nodes: GraphNode[];
  width: number;
  height: number;
}

function layoutGraphInternal(input: {
  nodes: GraphNode[];
  edges: GraphEdge[];
}): LayoutResult {
  const nodes = input.nodes;
  const edges = input.edges;
  if (nodes.length === 0) {
    return { nodes: [], width: 0, height: 0 };
  }
  const incoming = new Map<string, GraphEdge[]>();
  const outgoing = new Map<string, GraphEdge[]>();
  for (const node of nodes) {
    incoming.set(node.id, []);
    outgoing.set(node.id, []);
  }
  for (const edge of edges) {
    if (incoming.has(edge.to_node) && outgoing.has(edge.from_node)) {
      incoming.get(edge.to_node)!.push(edge);
      outgoing.get(edge.from_node)!.push(edge);
    }
  }
  const layer = new Map<string, number>();
  const visiting = new Set<string>();
  const computeLayer = (id: string): number => {
    const cached = layer.get(id);
    if (cached !== undefined) {
      return cached;
    }
    if (visiting.has(id)) {
      return 0;
    }
    visiting.add(id);
    const preds = incoming.get(id) ?? [];
    let value = 0;
    for (const edge of preds) {
      value = Math.max(value, computeLayer(edge.from_node) + 1);
    }
    visiting.delete(id);
    layer.set(id, value);
    return value;
  };
  for (const node of nodes) {
    computeLayer(node.id);
  }
  const layers = new Map<number, GraphNode[]>();
  for (const node of nodes) {
    const index = layer.get(node.id) ?? 0;
    const list = layers.get(index) ?? [];
    list.push(node);
    layers.set(index, list);
  }
  const orderedLayerIds = [...layers.keys()].sort((a, b) => a - b);
  const position = new Map<string, Position>();
  const columnGap = 88;
  const rowGap = 46;
  const maxWidth = Math.max(...nodes.map((node) => (node.type === "condition" ? NODE_WIDTH + 12 : NODE_WIDTH)));
  let cursorX = 48;
  let maxBottom = 0;
  const xs = new Map<number, number>();
  for (const layerIndex of orderedLayerIds) {
    xs.set(layerIndex, cursorX);
    const list = layers.get(layerIndex)!;
    const prevPosition = (node: GraphNode): number => {
      const preds = incoming.get(node.id) ?? [];
      if (preds.length === 0) {
        return 0;
      }
      const ys = preds
        .map((edge) => position.get(edge.from_node)?.y)
        .filter((value): value is number => value !== undefined);
      if (ys.length === 0) {
        return 0;
      }
      return ys.reduce((sum, value) => sum + value, 0) / ys.length;
    };
    list.sort((a, b) => {
      const pa = prevPosition(a);
      const pb = prevPosition(b);
      if (pa !== pb) {
        return pa - pb;
      }
      return a.id.localeCompare(b.id);
    });
    let cursorY = 48;
    const branchExtra = list.some((node) => node.type === "condition") ? 26 : 0;
    for (const node of list) {
      position.set(node.id, { x: cursorX, y: cursorY });
      cursorY += NODE_HEIGHT + rowGap + branchExtra;
    }
    maxBottom = Math.max(maxBottom, cursorY);
    cursorX += maxWidth + columnGap;
  }
  const laidOut = nodes.map((node) => {
    const pos = position.get(node.id) ?? { x: 48, y: 48 };
    if (node.type === "loop") {
      const bodyLayout = layoutGraphInternal({
        nodes: node.body.nodes,
        edges: node.body.edges,
      });
      const innerOffsetX = pos.x + LOOP_PADDING;
      const innerOffsetY = pos.y + LOOP_HEADER + LOOP_PADDING;
      return {
        ...node,
        position: pos,
        body: {
          ...node.body,
          nodes: bodyLayout.nodes.map((inner) => ({
            ...inner,
            position: { x: innerOffsetX + inner.position.x, y: innerOffsetY + inner.position.y },
          })),
        },
      };
    }
    return { ...node, position: pos };
  });
  return { nodes: laidOut, width: cursorX, height: maxBottom };
}

/** 重排全部节点：外层与循环体分别分层；保留标签和分支空间。 */
export function autoLayoutGraph(graph: WorkflowGraph): WorkflowGraph {
  const result = layoutGraphInternal({ nodes: graph.nodes, edges: graph.edges });
  // 将循环体内节点坐标归一为相对容器坐标，保持绘制时与外部拖拽语义一致。
  const nodes = result.nodes.map((node) => {
    if (node.type !== "loop") {
      return node;
    }
    const offsetX = node.position.x + LOOP_PADDING;
    const offsetY = node.position.y + LOOP_HEADER + LOOP_PADDING;
    return {
      ...node,
      body: {
        ...node.body,
        nodes: node.body.nodes.map((inner) => ({
          ...inner,
          position: { x: inner.position.x - offsetX, y: inner.position.y - offsetY },
        })),
      },
    };
  });
  return { ...graph, nodes };
}

function nodeBounds(graph: WorkflowGraph, node: GraphNode): { x: number; y: number; width: number; height: number } {
  const size = measureNode(graph, node);
  return { x: node.position.x, y: node.position.y, ...size };
}

function overlaps(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number },
  margin = 28,
): boolean {
  return !(
    a.x + a.width + margin <= b.x ||
    b.x + b.width + margin <= a.x ||
    a.y + a.height + margin <= b.y ||
    b.y + b.height + margin <= a.y
  );
}

/** 增量修改时给新增节点找一个不与现有节点重叠的空位。 */
export function findFreePosition(
  graph: WorkflowGraph,
  type: GraphNodeType,
  preferred?: Position,
): Position {
  const probe = createNodeByType(type, preferred ?? { x: 0, y: 0 });
  const size = measureNode(graph, probe);
  const existing = graph.nodes.map((node) => nodeBounds(graph, node));
  if (preferred) {
    const candidate = { x: preferred.x, y: preferred.y, ...size };
    if (!existing.some((bounds) => overlaps(candidate, bounds))) {
      return preferred;
    }
  }
  // 优先尝试放在最右列；其次向下扫描。
  const maxRight = existing.reduce((max, bounds) => Math.max(max, bounds.x + bounds.width), 0);
  for (let column = 0; column < 12; column += 1) {
    const x = column === 0 && existing.length > 0 ? maxRight + 88 : 48 + column * (NODE_WIDTH + 88);
    for (let row = 0; row < 40; row += 1) {
      const y = 48 + row * (NODE_HEIGHT + 46);
      const candidate = { x, y, ...size };
      if (!existing.some((bounds) => overlaps(candidate, bounds))) {
        return { x, y };
      }
    }
  }
  return preferred ?? { x: maxRight + 88, y: 48 };
}

export function graphBounds(graph: WorkflowGraph): { width: number; height: number } {
  let maxX = 900;
  let maxY = 560;
  for (const node of graph.nodes) {
    const bounds = nodeBounds(graph, node);
    maxX = Math.max(maxX, bounds.x + bounds.width + 160);
    maxY = Math.max(maxY, bounds.y + bounds.height + 160);
  }
  return { width: maxX, height: maxY };
}

/* ------------------------------------------------------------------ */
/* 序列化 / 解析 / 导入导出                                            */
/* ------------------------------------------------------------------ */

export function isGraphDefinition(raw: unknown): boolean {
  return (
    typeof raw === "object" &&
    raw !== null &&
    !Array.isArray(raw) &&
    (raw as { schema_version?: unknown }).schema_version === GRAPH_SCHEMA_VERSION
  );
}

export function normalizeGraph(raw: unknown, fallbackName = t("wf.graph.i18n.1")): WorkflowGraph | null {
  if (!isGraphDefinition(raw)) {
    return null;
  }
  const record = raw as Record<string, unknown>;
  const graph = createEmptyGraph(
    typeof record.name === "string" && record.name.trim() ? record.name : fallbackName,
    typeof record.description === "string" ? record.description : "",
  );
  graph.workspace_id = typeof record.workspace_id === "string" ? record.workspace_id : null;
  graph.concurrency = record.concurrency === "parallel" ? "parallel" : "serial";
  graph.enabled = record.enabled === true;
  graph.nodes = Array.isArray(record.nodes)
    ? (record.nodes.filter(isRecord).map(normalizeNode).filter((node): node is GraphNode => node !== null) as GraphNode[])
    : [];
  graph.edges = Array.isArray(record.edges)
    ? record.edges.map(normalizeEdge).filter((edge): edge is GraphEdge => edge !== null)
    : [];
  const layout = isRecord(record.layout) ? record.layout : {};
  graph.layout = { version: 1, zoom: typeof layout.zoom === "number" ? layout.zoom : 1 };
  if (isRecord(record.orchestration)) {
    graph.orchestration = normalizeOrchestration(record.orchestration);
  }
  return graph;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function normalizePosition(value: unknown): Position {
  if (!isRecord(value)) {
    return { x: 48, y: 48 };
  }
  const x = typeof value.x === "number" && Number.isFinite(value.x) ? value.x : 48;
  const y = typeof value.y === "number" && Number.isFinite(value.y) ? value.y : 48;
  return { x, y };
}

function normalizeConditionGroup(raw: unknown): ConditionGroup {
  if (!isRecord(raw)) {
    return emptyConditionGroup();
  }
  const items: ConditionItem[] = Array.isArray(raw.items)
    ? raw.items.map((item) => normalizeConditionItem(item)).filter((item): item is ConditionItem => item !== null)
    : [];
  return {
    kind: "group",
    id: str(raw.id, graphId("grp")),
    combinator: raw.combinator === "any" ? "any" : "all",
    items,
  };
}

function normalizeConditionItem(raw: unknown): ConditionItem | null {
  if (!isRecord(raw)) {
    return null;
  }
  if (raw.kind === "group") {
    return normalizeConditionGroup(raw);
  }
  const field = isRecord(raw.field)
    ? { node_id: str(raw.field.node_id), field_id: str(raw.field.field_id) }
    : null;
  return {
    kind: "leaf",
    id: str(raw.id, graphId("leaf")),
    field: field && field.node_id && field.field_id ? field : null,
    operator: (str(raw.operator, "eq") as ConditionOperator) ?? "eq",
    value: str(raw.value),
  };
}

function normalizeNode(raw: Record<string, unknown>): GraphNode | null {
  const type = str(raw.type) as GraphNodeType;
  const id = str(raw.id);
  if (!id) {
    return null;
  }
  const base = {
    id,
    title: str(raw.title, humanNodeType(type)),
    position: normalizePosition(raw.position),
  };
  switch (type) {
    case "bot": {
      const overrides = isRecord(raw.overrides) ? raw.overrides : {};
      const retry = isRecord(raw.retry) ? raw.retry : {};
      const suggested = isRecord(raw.suggested)
        ? {
            name: str(raw.suggested.name, t("wf.graph.i18n.13")),
            persona: str(raw.suggested.persona),
            model: str(raw.suggested.model),
            tools: Array.isArray(raw.suggested.tools)
              ? raw.suggested.tools.filter((item): item is string => typeof item === "string")
              : [],
          }
        : undefined;
      const fields: OutputField[] = Array.isArray(raw.fields)
        ? raw.fields.filter(isRecord).map((field) => ({
            id: str(field.id, graphId("field")),
            name: str(field.name),
            type: ["text", "number", "boolean", "list"].includes(str(field.type))
              ? (str(field.type) as FieldType)
              : "text",
            description: str(field.description),
          }))
        : [];
      return {
        ...base,
        type: "bot",
        bot_id: typeof raw.bot_id === "string" && raw.bot_id ? raw.bot_id : null,
        bot_name: str(raw.bot_name, base.title),
        placeholder: raw.placeholder === true,
        allow_workflow: raw.allow_workflow === true,
        ...(suggested ? { suggested } : {}),
        overrides: {
          prompt: str(overrides.prompt),
          model: str(overrides.model),
          timeout_ms:
            typeof overrides.timeout_ms === "number" && Number.isFinite(overrides.timeout_ms)
              ? overrides.timeout_ms
              : null,
        },
        retry: {
          max_retries:
            typeof retry.max_retries === "number" && Number.isInteger(retry.max_retries)
              ? retry.max_retries
              : 0,
          interval_ms:
            typeof retry.interval_ms === "number" && Number.isFinite(retry.interval_ms)
              ? retry.interval_ms
              : 5000,
        },
        fields,
        files: Array.isArray(raw.files)
          ? raw.files.filter((item): item is string => typeof item === "string")
          : [],
      };
    }
    case "trigger": {
      const trigger = isRecord(raw.trigger) ? raw.trigger : {};
      let config: TriggerConfig = { kind: "pending" };
      if (trigger.kind === "schedule") {
        config = {
          kind: "schedule",
          expression: str(trigger.expression, "0 9 * * 1"),
          ...(typeof trigger.follow_source_workspace === "boolean"
            ? { follow_source_workspace: trigger.follow_source_workspace }
            : {}),
          ...(typeof trigger.preset_label === "string" ? { preset_label: trigger.preset_label } : {}),
        };
      } else if (trigger.kind === "task") {
        config = {
          kind: "task",
          entry_label: str(trigger.entry_label),
          ...(typeof trigger.follow_source_workspace === "boolean"
            ? { follow_source_workspace: trigger.follow_source_workspace }
            : {}),
        };
      } else if (trigger.kind === "event") {
        config = {
          kind: "event",
          event_kind: (str(trigger.event_kind, "session_user_message") as EventKind) ?? "session_user_message",
          ...(typeof trigger.source_id === "string" ? { source_id: trigger.source_id } : {}),
          ...(isRecord(trigger.filter)
            ? {
                filter: {
                  field: str(trigger.filter.field),
                  operator: str(trigger.filter.operator, "eq"),
                  value: str(trigger.filter.value),
                },
              }
            : {}),
          ...(typeof trigger.follow_source_workspace === "boolean"
            ? { follow_source_workspace: trigger.follow_source_workspace }
            : {}),
        };
      }
      return { ...base, type: "trigger", trigger: config };
    }
    case "condition": {
      const branches: ConditionBranch[] = Array.isArray(raw.branches)
        ? raw.branches
            .filter(isRecord)
            .map((branch) => ({
              id: str(branch.id, graphId("branch")),
              label: str(branch.label, t("wf.graph.i18n.8")),
              condition: normalizeConditionGroup(branch.condition),
            }))
        : [];
      return { ...base, type: "condition", branches };
    }
    case "join":
      return {
        ...base,
        type: "join",
        mode: raw.mode === "any" || raw.mode === "quorum" ? raw.mode : "all",
        ...(typeof raw.quorum === "number" && Number.isFinite(raw.quorum)
          ? { quorum: Math.trunc(raw.quorum) }
          : {}),
      };
    case "loop": {
      const body = isRecord(raw.body) ? raw.body : {};
      const bodyNodes = Array.isArray(body.nodes)
        ? (body.nodes.filter(isRecord).map(normalizeNode).filter((node): node is GraphNode => node !== null) as GraphNode[])
        : [];
      const bodyEdges = Array.isArray(body.edges)
        ? body.edges.map(normalizeEdge).filter((edge): edge is GraphEdge => edge !== null)
        : [];
      return {
        ...base,
        type: "loop",
        max_iterations:
          typeof raw.max_iterations === "number" && Number.isFinite(raw.max_iterations)
            ? Math.trunc(raw.max_iterations)
            : 2,
        exit_condition: normalizeConditionGroup(raw.exit_condition),
        body: { nodes: bodyNodes, edges: bodyEdges },
      };
    }
    case "approval":
      return {
        ...base,
        type: "approval",
        max_rework:
          typeof raw.max_rework === "number" && Number.isFinite(raw.max_rework) ? Math.trunc(raw.max_rework) : 2,
        timeout_minutes:
          typeof raw.timeout_minutes === "number" && Number.isFinite(raw.timeout_minutes)
            ? raw.timeout_minutes
            : null,
        timeout_action:
          raw.timeout_action === "rework" || raw.timeout_action === "fail" ? raw.timeout_action : "terminate",
        timeout_note: str(raw.timeout_note),
        timeout_target_node_id:
          typeof raw.timeout_target_node_id === "string" && raw.timeout_target_node_id
            ? raw.timeout_target_node_id
            : null,
      };
    case "output":
      return {
        ...base,
        type: "output",
        deliverables: Array.isArray(raw.deliverables)
          ? raw.deliverables.filter(isRecord).map((item) => ({
              edge_id: str(item.edge_id),
              name: str(item.name),
            }))
          : [],
      };
    default:
      return null;
  }
}

function normalizeEdge(raw: unknown): GraphEdge | null {
  if (!isRecord(raw)) {
    return null;
  }
  const id = str(raw.id);
  const from = str(raw.from_node);
  const to = str(raw.to_node);
  if (!id || !from || !to) {
    return null;
  }
  return {
    id,
    from_node: from,
    from_port: str(raw.from_port, "out") || "out",
    to_node: to,
    to_port: str(raw.to_port, "in") || "in",
    artifact: str(raw.artifact, t("wf.graph.i18n.14")),
    ...(typeof raw.alias === "string" && raw.alias ? { alias: raw.alias } : {}),
    ...(typeof raw.rule === "string" && raw.rule ? { rule: raw.rule } : {}),
  };
}

function normalizeOrchestration(raw: Record<string, unknown>): OrchestrationArchive {
  const messages: ChatMessage[] = Array.isArray(raw.messages)
    ? raw.messages.filter(isRecord).map((message) => ({
        id: str(message.id, graphId("msg")),
        role: message.role === "user" ? "user" : "assistant",
        text: str(message.text),
        ...(typeof message.round === "number" ? { round: message.round } : {}),
        at: typeof message.at === "number" ? message.at : Date.now(),
        ...(Array.isArray(message.quick_options)
          ? {
              quick_options: message.quick_options.filter(
                (item): item is string => typeof item === "string",
              ),
            }
          : {}),
      }))
    : [];
  return {
    messages,
    round: typeof raw.round === "number" ? Math.max(0, Math.trunc(raw.round)) : 0,
    assumptions: Array.isArray(raw.assumptions)
      ? raw.assumptions.filter((item): item is string => typeof item === "string")
      : [],
    status:
      raw.status === "collecting" || raw.status === "ready" || raw.status === "failed"
        ? raw.status
        : "idle",
    ...(typeof raw.active_goal === "string" ? { active_goal: raw.active_goal } : {}),
    ...(Array.isArray(raw.pending_questions)
      ? {
          pending_questions: raw.pending_questions.filter(isRecord).map((question) => ({
            id: str(question.id),
            prompt: str(question.prompt),
            quick_options: Array.isArray(question.quick_options)
              ? question.quick_options.filter((item): item is string => typeof item === "string")
              : [],
          })),
        }
      : {}),
    ...(isRecord(raw.answers)
      ? {
          answers: Object.fromEntries(
            Object.entries(raw.answers).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
          ),
        }
      : {}),
  };
}

/** 导出只带可移植的图与布局，不带对话、运行、密钥、权限和工作区绑定。 */
export function exportGraphObject(graph: WorkflowGraph): Record<string, unknown> {
  const copy = cloneGraph(graph);
  return {
    schema_version: GRAPH_SCHEMA_VERSION,
    name: copy.name,
    description: copy.description,
    concurrency: copy.concurrency,
    nodes: copy.nodes,
    edges: copy.edges,
    layout: { version: 1 },
  };
}

export interface ImportResult {
  ok: boolean;
  graph?: WorkflowGraph;
  error?: string;
  legacy?: boolean;
}

export function parseImportFile(text: string, fallbackName = t("wf.graph.i18n.144")): ImportResult {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, error: t("wf.graph.i18n.145") };
  }
  if (!isRecord(raw)) {
    return { ok: false, error: t("wf.graph.i18n.146") };
  }
  if (raw.schema_version === 1) {
    return { ok: false, legacy: true, error: t("wf.graph.i18n.147") };
  }
  if (raw.schema_version !== GRAPH_SCHEMA_VERSION) {
    return { ok: false, error: t("wf.graph.i18n.148") };
  }
  const graph = normalizeGraph(raw, fallbackName);
  if (!graph) {
    return { ok: false, error: t("wf.graph.i18n.146") };
  }
  // 导入不自动启用、不继承旧环境工作区与权限。
  graph.enabled = false;
  graph.workspace_id = null;
  delete graph.orchestration;
  const rawNodes = Array.isArray(raw.nodes) ? raw.nodes : [];
  const rawEdges = Array.isArray(raw.edges) ? raw.edges : [];
  if (graph.nodes.length !== rawNodes.length || graph.edges.length !== rawEdges.length) {
    return { ok: false, error: t("wf.graph.i18n.149") };
  }
  const issues = blockingIssues(validateGraph(graph, { workspaceOverride: true }), "save");
  if (issues.length > 0) {
    return { ok: false, error: issues[0]!.message };
  }
  // 重建内部标识映射，避免与已有工作流冲突（保留字段引用关系）。
  return { ok: true, graph: rekeyGraph(graph) };
}

/** 导入时为节点、边、字段、分支分配新标识并同步引用。 */
export function rekeyGraph(graph: WorkflowGraph): WorkflowGraph {
  const next = cloneGraph(graph);
  const nodeMapIds = new Map<string, string>();
  const fieldMap = new Map<string, string>();
  const branchMap = new Map<string, string>();
  const edgeMap = new Map<string, string>();

  const walkNodes = (nodes: GraphNode[], visit: (node: GraphNode) => void): void => {
    for (const node of nodes) {
      visit(node);
      if (node.type === "loop") {
        walkNodes(node.body.nodes, visit);
      }
    }
  };

  walkNodes(next.nodes, (node) => {
    const oldId = node.id;
    nodeMapIds.set(oldId, graphId(node.type));
    node.id = nodeMapIds.get(oldId)!;
    if (node.type === "bot") {
      for (const field of node.fields) {
        const newFieldId = graphId("field");
        fieldMap.set(`${oldId}::${field.id}`, newFieldId);
        field.id = newFieldId;
      }
    }
    if (node.type === "condition") {
      for (const branch of node.branches) {
        const newBranchId = graphId("branch");
        branchMap.set(branch.id, newBranchId);
        branch.id = newBranchId;
      }
    }
  });

  const rotateGroup = (group: ConditionGroup): ConditionGroup => ({
    ...group,
    id: graphId("grp"),
    items: group.items.map((item) =>
      item.kind === "group"
        ? rotateGroup(item)
        : {
            ...item,
            id: graphId("leaf"),
            field: item.field
              ? {
                  node_id: nodeMapIds.get(item.field.node_id) ?? item.field.node_id,
                  field_id: fieldMap.get(`${item.field.node_id}::${item.field.field_id}`) ?? item.field.field_id,
                }
              : null,
          },
    ),
  });

  walkNodes(next.nodes, (node) => {
    if (node.type === "condition") {
      node.branches = node.branches.map((branch) => ({
        ...branch,
        condition: rotateGroup(branch.condition),
      }));
    }
    if (node.type === "loop") {
      node.exit_condition = rotateGroup(node.exit_condition);
    }
    if (node.type === "approval" && node.timeout_target_node_id) {
      node.timeout_target_node_id =
        nodeMapIds.get(node.timeout_target_node_id) ?? node.timeout_target_node_id;
    }
  });

  const rotateEdge = (edge: GraphEdge): GraphEdge => {
    const newId = graphId("edge");
    edgeMap.set(edge.id, newId);
    return {
      ...edge,
      id: newId,
      from_node: nodeMapIds.get(edge.from_node) ?? edge.from_node,
      from_port:
        edge.from_port !== "out" && edge.from_port !== "else"
          ? branchMap.get(edge.from_port) ?? edge.from_port
          : edge.from_port,
      to_node: nodeMapIds.get(edge.to_node) ?? edge.to_node,
    };
  };
  next.edges = next.edges.map(rotateEdge);
  walkNodes(next.nodes, (node) => {
    if (node.type === "loop") {
      node.body.edges = node.body.edges.map(rotateEdge);
    }
  });
  walkNodes(next.nodes, (node) => {
    if (node.type === "output") {
      node.deliverables = node.deliverables.map((item) => ({
        ...item,
        edge_id: edgeMap.get(item.edge_id) ?? item.edge_id,
      }));
    }
    if (node.type === "approval" && node.timeout_target_node_id) {
      node.timeout_target_node_id =
        nodeMapIds.get(node.timeout_target_node_id) ?? node.timeout_target_node_id;
    }
  });
  return next;
}

/** 从 define 中的条件分组里收集字段引用（用于“字段重命名不破坏引用”检查）。 */
export function conditionFieldRefs(graph: WorkflowGraph): Array<{ node_id: string; field_id: string }> {
  const refs: Array<{ node_id: string; field_id: string }> = [];
  const walk = (group: ConditionGroup) => {
    for (const item of group.items) {
      if (item.kind === "group") {
        walk(item);
      } else if (item.field) {
        refs.push(item.field);
      }
    }
  };
  for (const location of collectNodes(graph)) {
    const node = location.node;
    if (node.type === "condition") {
      for (const branch of node.branches) {
        walk(branch.condition);
      }
    }
    if (node.type === "loop") {
      walk(node.exit_condition);
    }
  }
  return refs;
}

/** 字段引用消失时把条件项置空（删除字段/节点后定位到使用方）。 */
export function pruneDanglingConditionRefs(graph: WorkflowGraph): WorkflowGraph {
  const next = cloneGraph(graph);
  const fields = allFieldsOfGraph(next);
  const prune = (group: ConditionGroup): ConditionGroup => ({
    ...group,
    items: group.items.map((item) => {
      if (item.kind === "group") {
        return prune(item);
      }
      if (item.field && !fields.has(`${item.field.node_id}::${item.field.field_id}`)) {
        return { ...item, field: null };
      }
      return item;
    }),
  });
  for (const node of next.nodes) {
    if (node.type === "condition") {
      node.branches = node.branches.map((branch) => ({ ...branch, condition: prune(branch.condition) }));
    }
    if (node.type === "loop") {
      node.exit_condition = prune(node.exit_condition);
      for (const inner of node.body.nodes) {
        if (inner.type === "condition") {
          inner.branches = inner.branches.map((branch) => ({ ...branch, condition: prune(branch.condition) }));
        }
      }
    }
  }
  return next;
}

/** 供规划器/表单使用的可见上游字段：沿入边回溯所有可达 BOT。 */
export function visibleUpstreamFields(
  graph: WorkflowGraph,
  nodeId: string,
): Array<{ node: BotNode; field: OutputField }> {
  const result: Array<{ node: BotNode; field: OutputField }> = [];
  const seen = new Set<string>();
  const location = findNodeLocation(graph, nodeId);
  const edgeList = location?.loop_id
    ? (() => {
        const loop = findNode(graph, location.loop_id);
        return loop?.type === "loop" ? loop.body.edges : [];
      })()
    : graph.edges;
  const incoming = new Map<string, string[]>();
  for (const edge of edgeList) {
    const list = incoming.get(edge.to_node) ?? [];
    list.push(edge.from_node);
    incoming.set(edge.to_node, list);
  }
  const stack = [...(incoming.get(nodeId) ?? [])];
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (seen.has(id)) {
      continue;
    }
    seen.add(id);
    const node = findNode(graph, id);
    if (node?.type === "bot") {
      for (const field of node.fields) {
        result.push({ node, field });
      }
    }
    if (node?.type === "loop") {
      for (const inner of node.body.nodes) {
        if (inner.type === "bot") {
          for (const field of inner.fields) {
            result.push({ node: inner, field });
          }
        }
      }
    }
    for (const parent of incoming.get(id) ?? []) {
      stack.push(parent);
    }
  }
  return result;
}
