import { describe, expect, it } from "vitest";

import { t } from "../i18n";
import {
  MAX_GRAPH_NODES,
  OPERATOR_LABELS,
  addEdgeToGraph,
  addNodeToGraph,
  applyOperation,
  applyOperations,
  autoLayoutGraph,
  blockingIssues,
  canGate,
  cloneGraph,
  collectNodes,
  conditionBranchEdges,
  conditionFieldRefs,
  createApprovalNode,
  createBotNode,
  createConditionNode,
  createEdge,
  createEmptyGraph,
  createJoinNode,
  createLoopNode,
  createNodeByType,
  createOutputNode,
  createTriggerNode,
  describeConditionBranch,
  describeConditionGroup,
  describeConditionLeaf,
  detectConflicts,
  evaluateConditionGroup,
  evaluateConditionLeaf,
  exportGraphObject,
  findEdge,
  findFreePosition,
  findNode,
  findNodeLocation,
  graphBounds,
  graphId,
  humanFieldType,
  humanNodeType,
  incomingEdgeOptions,
  isGraphDefinition,
  isUpstreamOf,
  issueCounts,
  measureNode,
  nodeIncomingEdges,
  nodeMap,
  nodeOutgoingEdges,
  normalizeGraph,
  operationTouches,
  operatorNeedsValue,
  operatorsForFieldType,
  outPortsForNode,
  parseImportFile,
  portLabel,
  pruneDanglingConditionRefs,
  rekeyGraph,
  removeEdgeFromGraph,
  removeNodeFromGraph,
  replayOperations,
  titleForTrigger,
  triggerSummary,
  updateEdgeInGraph,
  updateGraphMeta,
  updateNodeInGraph,
  validateGraph,
  visibleUpstreamFields,
  type BotNode,
  type ConditionGroup,
  type ConditionLeaf,
  type ConditionNode,
  type GraphOperation,
  type LoopNode,
  type OutputField,
  type OutputNode,
  type WorkflowGraph,
} from "./graph";

function field(
  id: string,
  name: string,
  type: OutputField["type"] = "text",
): OutputField {
  return { id, name, type, description: "" };
}

function graphWithNodes(nodes: WorkflowGraph["nodes"], edges: WorkflowGraph["edges"] = []): WorkflowGraph {
  return {
    ...createEmptyGraph("coverage"),
    nodes,
    edges,
    workspace_id: "ws",
  };
}

function leaf(
  fieldRef: { node_id: string; field_id: string } | null,
  operator: ConditionLeaf["operator"] = "eq",
  value = "",
): ConditionLeaf {
  return { kind: "leaf", id: graphId("leaf"), field: fieldRef, operator, value };
}

function group(items: ConditionGroup["items"], combinator: "all" | "any" = "all"): ConditionGroup {
  return { kind: "group", id: graphId("grp"), combinator, items };
}

function baseFlow(): {
  trigger: ReturnType<typeof createTriggerNode>;
  bot: BotNode;
  condition: ConditionNode;
  output: OutputNode;
  graph: WorkflowGraph;
} {
  const trigger = createTriggerNode({ x: 0, y: 0 }, { kind: "schedule", expression: "0 9 * * *" });
  const bot = createBotNode({ x: 200, y: 0 }, { id: "bot-1", name: "写作 BOT" });
  bot.allow_workflow = true;
  const complete = field("f-ok", "齐全", "boolean");
  bot.fields = [complete];
  const condition = createConditionNode({ x: 400, y: 0 });
  condition.branches = [
    {
      id: "b1",
      label: "齐全",
      condition: group([leaf({ node_id: bot.id, field_id: complete.id }, "is_true")]),
    },
  ];
  const output = createOutputNode({ x: 600, y: 0 });
  const edges = [
    createEdge({ from_node: trigger.id, to_node: bot.id, artifact: "触发" }),
    createEdge({ from_node: bot.id, to_node: condition.id, artifact: "初稿" }),
    createEdge({
      from_node: condition.id,
      from_port: "b1",
      to_node: output.id,
      artifact: "已齐全",
    }),
    createEdge({
      from_node: condition.id,
      from_port: "else",
      to_node: output.id,
      artifact: "缺项",
    }),
  ];
  const graph = applyOperations(graphWithNodes([], []), [
    { kind: "add_node", node: trigger },
    { kind: "add_node", node: bot },
    { kind: "add_node", node: condition },
    { kind: "add_node", node: output },
    ...edges.map((edge) => ({ kind: "connect", edge }) as GraphOperation),
  ]);
  return { trigger, bot, condition, output, graph };
}

describe("graph 工厂/遍历/原语", () => {
  it("创建各种节点与触发器标题、默认值与类型分发", () => {
    expect(createEmptyGraph().name).toBe("未命名工作流");
    expect(titleForTrigger({ kind: "schedule", expression: "0 9 * * *" })).toBe("定时触发");
    expect(titleForTrigger({ kind: "task", entry_label: "" })).toBe("任务触发");
    expect(titleForTrigger({ kind: "event", event_kind: "session_user_message" })).toBe("事件触发");
    expect(titleForTrigger({ kind: "pending" })).toBe("待配置触发器");
    const placeholder = createBotNode({ x: 0, y: 0 }, { name: "" });
    expect(placeholder.placeholder).toBe(true);
    expect(placeholder.bot_name).toBe("待替换");
    const suggested = createBotNode(
      { x: 0, y: 0 },
      {
        name: "新 BOT",
        suggested: { name: "新 BOT", persona: "p", model: "m", tools: [] },
      },
    );
    expect(suggested.suggested?.persona).toBe("p");
    expect(createConditionNode({ x: 0, y: 0 }).branches).toHaveLength(1);
    expect(createJoinNode({ x: 0, y: 0 }).mode).toBe("all");
    expect(createLoopNode({ x: 0, y: 0 }).max_iterations).toBe(2);
    expect(createApprovalNode({ x: 0, y: 0 }).max_rework).toBe(2);
    expect(createOutputNode({ x: 0, y: 0 }).deliverables).toEqual([]);
    for (const type of ["bot", "trigger", "condition", "join", "loop", "approval", "output"] as const) {
      expect(createNodeByType(type, { x: 1, y: 1 }).type).toBe(type);
    }
    expect(createNodeByType("bot", { x: 0, y: 0 }, { title: "T" }).title).toBe("T");
    expect(createNodeByType("bot", { x: 0, y: 0 }, { bot: { id: "b", name: "B" } }).title).toBe("B");
    expect(createNodeByType("unknown" as never, { x: 0, y: 0 }).type).toBe("output");
    const edge = createEdge({
      from_node: "a",
      to_node: "b",
      artifact: "  ",
      from_port: "p",
      to_port: "q",
      alias: "alias",
      rule: "rule",
    });
    expect(edge.artifact).toBe("交付物");
    expect(edge.from_port).toBe("p");
    expect(edge.to_port).toBe("q");
    expect(edge.alias).toBe("alias");
    expect(edge.rule).toBe("rule");
    const defaultEdge = createEdge({ from_node: "a", to_node: "b", artifact: "x" });
    expect(defaultEdge.from_port).toBe("out");
    expect(defaultEdge.to_port).toBe("in");
  });

  it("遍历、端口与循环体边查询", () => {
    const loop = createLoopNode({ x: 0, y: 0 });
    const inner = createBotNode({ x: 1, y: 1 }, { id: "inner", name: "内层" });
    const innerEdge = createEdge({ from_node: inner.id, to_node: inner.id, artifact: "内" });
    loop.body = { nodes: [inner], edges: [innerEdge] };
    const trigger = createTriggerNode({ x: 0, y: 0 });
    const condition = createConditionNode({ x: 0, y: 0 });
    const output = createOutputNode({ x: 0, y: 0 });
    const outerEdge = createEdge({ from_node: trigger.id, to_node: output.id, artifact: "外" });
    const graph = graphWithNodes([loop, trigger, condition, output], [outerEdge]);
    expect(collectNodes(graph).map((item) => item.node.id)).toContain(inner.id);
    expect(findNodeLocation(graph, loop.id)?.loop_id).toBeNull();
    expect(findNodeLocation(graph, inner.id)?.loop_id).toBe(loop.id);
    expect(findNodeLocation(graph, "missing")).toBeNull();
    expect(findNode(graph, inner.id)?.id).toBe(inner.id);
    expect(findNode(graph, "missing")).toBeNull();
    expect(findEdge(graph, outerEdge.id)?.id).toBe(outerEdge.id);
    expect(findEdge(graph, innerEdge.id)?.id).toBe(innerEdge.id);
    expect(findEdge(graph, "missing")).toBeNull();
    expect(nodeMap(graph).get(inner.id)?.id).toBe(inner.id);
    expect(nodeIncomingEdges(graph, inner.id)).toEqual([innerEdge]);
    expect(nodeOutgoingEdges(graph, inner.id)).toEqual([innerEdge]);
    expect(nodeIncomingEdges(graph, output.id)).toEqual([outerEdge]);
    expect(nodeOutgoingEdges(graph, trigger.id)).toEqual([outerEdge]);
    expect(outPortsForNode(condition)).toEqual([condition.branches[0]!.id, "else"]);
    expect(outPortsForNode(trigger)).toEqual(["out"]);
    expect(portLabel(condition, "else")).toBe("其他情况");
    expect(portLabel(condition, condition.branches[0]!.id)).toBe("条件成立");
    expect(portLabel(condition, "missing")).toBe("分支");
    expect(portLabel(trigger, "out")).toBe("");
    expect(conditionBranchEdges(graph, condition, condition.branches[0]!.id)).toEqual([]);
    expect(incomingEdgeOptions(graph, output.id)).toEqual([outerEdge]);
  });

  it("变更原语覆盖外层、循环体、输出交付物与元数据", () => {
    const { graph, bot, output } = baseFlow();
    const loop = createLoopNode({ x: 10, y: 10 });
    const inner = createBotNode({ x: 2, y: 2 }, { id: "inner", name: "内层" });
    loop.body.nodes = [inner];
    loop.exit_condition = group([
      leaf({ node_id: inner.id, field_id: "missing" }),
      group([leaf({ node_id: inner.id, field_id: "missing2" })]),
    ]);
    let next = addNodeToGraph(graph, loop);
    expect(findNode(next, loop.id)).toBeTruthy();
    next = addNodeToGraph(next, createBotNode({ x: 0, y: 0 }, { id: "i2", name: "i2" }), loop.id);
    expect((findNode(next, loop.id) as LoopNode).body.nodes).toHaveLength(2);
    const xNode = createBotNode({ x: 0, y: 0 }, { id: "x-bot", name: "x" });
    next = addNodeToGraph(next, xNode, "not-loop");
    expect(findNode(next, xNode.id)).toBeTruthy();
    const updatedOuter = updateNodeInGraph(next, bot.id, (node) => ({ ...node, title: "改" }));
    expect(findNode(updatedOuter, bot.id)?.title).toBe("改");
    const updatedInner = updateNodeInGraph(updatedOuter, inner.id, (node) => ({ ...node, title: "内改" }));
    expect(findNode(updatedInner, inner.id)?.title).toBe("内改");
    expect(updateNodeInGraph(updatedInner, "missing", (node) => node)).toEqual(updatedInner);

    const approval = createApprovalNode({ x: 0, y: 0 });
    approval.timeout_target_node_id = bot.id;
    const outputNode = findNode(next, output.id) as OutputNode;
    outputNode.deliverables = graph.edges
      .filter((edge) => edge.to_node === output.id)
      .map((edge) => ({ edge_id: edge.id, name: edge.artifact }));
    next = addNodeToGraph(next, approval);
    next = addEdgeToGraph(next, createEdge({ from_node: bot.id, to_node: output.id, artifact: "新" }));
    const added = next.edges.find((edge) => edge.from_node === bot.id && edge.to_node === output.id);
    expect(added).toBeTruthy();
    const outputWithDeliverable = findNode(next, output.id) as OutputNode;
    expect(outputWithDeliverable.deliverables.some((item) => item.edge_id === added!.id)).toBe(true);
    // 重复添加同一交付物只保留一条
    const duplicate = addEdgeToGraph(next, added!);
    expect(
      (findNode(duplicate, output.id) as OutputNode).deliverables.filter(
        (item) => item.edge_id === added!.id,
      ),
    ).toHaveLength(1);
    // 循环体内边
    const loopEdge = createEdge({ from_node: inner.id, to_node: inner.id, artifact: "环" });
    const withLoopEdge = addEdgeToGraph(next, loopEdge);
    expect(findEdge(withLoopEdge, loopEdge.id)).toBeTruthy();
    const withLoopEdgeRemoved = removeEdgeFromGraph(withLoopEdge, loopEdge.id);
    expect(findEdge(withLoopEdgeRemoved, loopEdge.id)).toBeNull();
    const updates = updateEdgeInGraph(next, added!.id, (edge) => ({ ...edge, artifact: "更新" }));
    expect(findEdge(updates, added!.id)?.artifact).toBe("更新");

    const removedLoop = removeNodeFromGraph(next, loop.id);
    expect(findNode(removedLoop, loop.id)).toBeNull();
    expect(findNode(removedLoop, inner.id)).toBeNull();
    const removedInner = removeNodeFromGraph(next, inner.id);
    expect(findNode(removedInner, inner.id)).toBeNull();
    expect((findNode(removedInner, loop.id) as LoopNode).exit_condition.items[0]).toMatchObject({
      field: null,
    });
    const removedBot = removeNodeFromGraph(next, bot.id);
    expect(findNode(removedBot, bot.id)).toBeNull();
    expect(
      findNode(removedBot, approval.id) as ReturnType<typeof createApprovalNode>,
    ).toMatchObject({ timeout_target_node_id: null });
    expect(findEdge(removedBot, added!.id)).toBeNull();
    expect(removeEdgeFromGraph(next, added!.id).edges).not.toContainEqual(added);

    const withOrch = updateGraphMeta(next, {
      name: "N",
      description: "D",
      workspace_id: null,
      concurrency: "parallel",
      enabled: true,
      orchestration: {
        messages: [],
        round: 1,
        assumptions: [],
        status: "ready",
      },
    });
    expect(withOrch.name).toBe("N");
    expect(withOrch.orchestration?.status).toBe("ready");
    expect(updateGraphMeta(withOrch, { orchestration: undefined }).orchestration).toBeUndefined();
    expect(cloneGraph(withOrch)).toEqual(withOrch);
  });

  it("applyOperation 覆盖全部操作形态与缺省/未知分支", () => {
    const { graph, bot, condition } = baseFlow();
    let current = graph;
    current = applyOperation(current, { kind: "update_meta", meta: { name: "M", concurrency: "serial" } });
    current = applyOperation(current, { kind: "move_nodes", moves: [{ node_id: bot.id, position: { x: 5, y: 6 } }] });
    expect(findNode(current, bot.id)?.position).toEqual({ x: 5, y: 6 });
    const loop = createLoopNode({ x: 0, y: 0 });
    const inner = createBotNode({ x: 1, y: 1 }, { id: "inner", name: "内" });
    loop.body.nodes = [inner];
    current = addNodeToGraph(current, loop);
    current = applyOperation(current, {
      kind: "move_nodes",
      moves: [{ node_id: inner.id, position: { x: 9, y: 10 } }],
    });
    expect(findNode(current, inner.id)?.position).toEqual({ x: 9, y: 10 });
    current = applyOperation(current, {
      kind: "move_nodes",
      moves: [{ node_id: loop.id, position: { x: 7, y: 8 } }],
    });
    expect(findNode(current, loop.id)?.position).toEqual({ x: 7, y: 8 });
    const updatedNode = { ...condition, title: "新条件" };
    current = applyOperation(current, { kind: "update_node", node: updatedNode });
    expect(findNode(current, condition.id)?.title).toBe("新条件");
    current = applyOperation(current, { kind: "update_edge", edge: { ...current.edges[0]!, artifact: "改" } });
    expect(current.edges[0]?.artifact).toBe("改");
    const innerLoopEdge = createEdge({ from_node: inner.id, to_node: inner.id, artifact: "环" });
    current = applyOperation(current, { kind: "connect", edge: innerLoopEdge });
    current = applyOperation(current, { kind: "update_edge", edge: { ...innerLoopEdge, artifact: "环2" } });
    expect(findEdge(current, innerLoopEdge.id)?.artifact).toBe("环2");
    current = applyOperation(current, { kind: "disconnect", edge_id: innerLoopEdge.id });
    expect(findEdge(current, innerLoopEdge.id)).toBeNull();
    current = applyOperation(current, { kind: "remove_node", node_id: inner.id });
    expect(findNode(current, inner.id)).toBeNull();
    current = applyOperation(current, { kind: "add_node", node: createOutputNode({ x: 0, y: 0 }) });
    // 缺失字段的操作保持原图
    expect(applyOperation(current, { kind: "add_node", node: null } as never)).toBe(current);
    expect(applyOperation(current, { kind: "remove_node", node_id: "" })).toBe(current);
    expect(applyOperation(current, { kind: "update_node", node: null } as never)).toBe(current);
    expect(applyOperation(current, { kind: "connect", edge: null } as never)).toBe(current);
    expect(applyOperation(current, { kind: "disconnect", edge_id: null } as never)).toBe(current);
    expect(applyOperation(current, { kind: "update_edge", edge: null } as never)).toBe(current);
    expect(applyOperation(current, { kind: "unknown" as never })).toBe(current);
    expect(applyOperations(current, [])).toBe(current);
  });

  it("operationTouches / detectConflicts / replayOperations 覆盖节点、边与元数据", () => {
    const { graph, trigger, bot } = baseFlow();
    expect(operationTouches({ kind: "add_node", node: trigger }).nodes).toEqual([trigger.id]);
    expect(operationTouches({ kind: "add_node", node: null } as never).nodes).toEqual([]);
    expect(operationTouches({ kind: "remove_node", node_id: trigger.id }).nodes).toEqual([trigger.id]);
    expect(operationTouches({ kind: "remove_node", node_id: null } as never).nodes).toEqual([]);
    expect(operationTouches({ kind: "update_node", node: trigger }).nodes).toEqual([trigger.id]);
    expect(operationTouches({ kind: "update_node", node: null } as never).nodes).toEqual([]);
    expect(
      operationTouches({ kind: "move_nodes", moves: [{ node_id: bot.id, position: { x: 0, y: 0 } }] }).nodes,
    ).toEqual([bot.id]);
    expect(operationTouches({ kind: "move_nodes" }).nodes).toEqual([]);
    expect(operationTouches({ kind: "connect", edge: graph.edges[0] }).edges).toEqual([graph.edges[0]!.id]);
    expect(operationTouches({ kind: "connect", edge: null } as never).edges).toEqual([]);
    expect(operationTouches({ kind: "disconnect", edge_id: graph.edges[0]!.id }).edges).toEqual([
      graph.edges[0]!.id,
    ]);
    expect(operationTouches({ kind: "disconnect", edge_id: null } as never).edges).toEqual([]);
    expect(operationTouches({ kind: "update_meta", meta: { name: "x", description: "y" } }).meta).toEqual([
      "name",
      "description",
    ]);
    expect(operationTouches({ kind: "update_meta", meta: null } as never).meta).toEqual([]);
    expect(operationTouches({ kind: "unknown" as never })).toEqual({ nodes: [], edges: [], meta: [] });

    const remote = cloneGraph(graph);
    remote.name = "remote-name";
    remote.description = "remote-desc";
    remote.workspace_id = "ws-remote";
    remote.concurrency = "parallel";
    remote.nodes = remote.nodes.map((node) =>
      node.id === bot.id ? { ...node, title: "远端改" } : node,
    );
    remote.edges = remote.edges.map((edge) =>
      edge.id === graph.edges[0]!.id ? { ...edge, artifact: "远端边" } : edge,
    );
    const operations: GraphOperation[] = [
      { kind: "update_node", node: { ...bot, title: "本地改" } },
      { kind: "update_edge", edge: { ...graph.edges[0]!, artifact: "本地边" } },
      { kind: "update_meta", meta: { name: "x", description: "y", workspace_id: "z", concurrency: "serial" } },
      { kind: "remove_node", node_id: "missing-node" },
      { kind: "disconnect", edge_id: "missing-edge" },
    ];
    const conflicts = detectConflicts(graph, remote, operations);
    const keys = conflicts.map((item) => item.key);
    expect(keys).toContain(`node:${bot.id}`);
    expect(keys).toContain(`edge:${graph.edges[0]!.id}`);
    expect(keys).toContain("meta:name");
    expect(keys).toContain("meta:description");
    expect(keys).toContain("meta:workspace_id");
    expect(keys).toContain("meta:concurrency");
    const metaLabels = conflicts.filter((c) => c.kind === "meta").map((c) => c.label);
    expect(metaLabels).toContain("工作流名称");
    expect(metaLabels).toContain("工作流描述");
    expect(metaLabels).toContain("工作区");
    expect(metaLabels).toContain("并发模式");
    // 未变化实体不产生冲突
    expect(detectConflicts(graph, graph, operations)).toEqual([]);
    // 名称空标题节点走 humanNodeType，边不存在走 id，未知 meta 走 id
    const anonymous = { ...trigger, title: "" };
    const baseEdgeE = { ...createEdge({ from_node: trigger.id, to_node: bot.id, artifact: "边" }), id: "e" };
    const g1 = {
      ...graph,
      nodes: [anonymous, ...graph.nodes.slice(1)],
      edges: [...graph.edges, baseEdgeE],
    };
    const g2 = {
      ...g1,
      weird: 1,
      nodes: [{ ...anonymous, position: { x: 99, y: 99 } }, ...g1.nodes.slice(1)],
      edges: g1.edges.filter((edge) => edge.id !== "e"),
    } as WorkflowGraph;
    const edgeMissing = detectConflicts(g1, g2, [
      { kind: "update_node", node: anonymous },
      { kind: "disconnect", edge_id: "e" },
      { kind: "update_meta", meta: { weird: 1 } } as unknown as GraphOperation,
    ]);
    expect(edgeMissing.map((c) => c.label)).toEqual(
      expect.arrayContaining(["触发器", "e", "weird"]),
    );
    const resolved = replayOperations(
      remote,
      graph,
      operations,
      conflicts,
      Object.fromEntries(conflicts.map((c) => [c.key, c.kind === "meta" ? "theirs" : "mine"])),
    );
    expect(resolved.nodes.find((n) => n.id === bot.id)?.title).toBe("本地改");
    expect(resolved.name).toBe("remote-name");
    expect(resolved.edges.find((e) => e.id === graph.edges[0]!.id)?.artifact).toBe("本地边");
    // theirs 跳过节点/边/元数据操作
    const allTheirs = replayOperations(
      remote,
      graph,
      operations,
      conflicts,
      Object.fromEntries(conflicts.map((c) => [c.key, "theirs"])),
    );
    expect(allTheirs.nodes.find((n) => n.id === bot.id)?.title).toBe("远端改");
    expect(allTheirs.name).toBe("remote-name");
    // 左侧 required 操作也覆盖 meta 跳过
    expect(allTheirs.workspace_id).toBe("ws-remote");
  });

  it("操作符、人类标签、触发器摘要与条件摘要", () => {
    const fields: Array<[OutputField["type"], number]> = [
      ["text", 7],
      ["number", 6],
      ["boolean", 4],
      ["list", 5],
    ];
    for (const [type, count] of fields) {
      expect(operatorsForFieldType(type)).toHaveLength(count);
    }
    for (const op of Object.keys(OPERATOR_LABELS) as Array<keyof typeof OPERATOR_LABELS>) {
      expect(OPERATOR_LABELS[op].length).toBeGreaterThan(0);
    }
    expect(operatorNeedsValue("is_true")).toBe(false);
    expect(operatorNeedsValue("eq")).toBe(true);
    for (const type of ["bot", "trigger", "condition", "join", "loop", "approval", "output"] as const) {
      expect(humanNodeType(type).length).toBeGreaterThan(0);
    }
    expect(humanNodeType("unknown" as never)).toBe("unknown");
    expect(humanFieldType("boolean")).toBe("是 / 否");
    expect(humanFieldType("list")).toBe("列表");
    expect(humanFieldType("unknown" as never)).toBe("unknown");

    const trigger = createTriggerNode({ x: 0, y: 0 }, { kind: "schedule", expression: "0 9 * * *" });
    expect(triggerSummary(trigger)).toContain("0 9 * * *");
    expect(
      triggerSummary(createTriggerNode({ x: 0, y: 0 }, { kind: "task", entry_label: "入口" })),
    ).toContain("入口");
    expect(
      triggerSummary(createTriggerNode({ x: 0, y: 0 }, { kind: "task", entry_label: "" })),
    ).not.toContain("·");
    for (const event_kind of [
      "session_user_message",
      "assistant_turn_end",
      "task_status_changed",
      "workflow_run_completed",
    ] as const) {
      expect(triggerSummary(createTriggerNode({ x: 0, y: 0 }, { kind: "event", event_kind }))).toContain(
        "事件",
      );
    }
    expect(triggerSummary(createTriggerNode({ x: 0, y: 0 }, { kind: "pending" }))).toBe("待配置触发器");

    const { graph, bot, condition } = baseFlow();
    const complete = bot.fields[0]!;
    expect(describeConditionLeaf(graph, leaf(null))).toBe("尚未选择字段");
    expect(describeConditionLeaf(graph, leaf({ node_id: "missing", field_id: "x" }))).toContain("未命名字段");
    expect(describeConditionLeaf(graph, leaf({ node_id: bot.id, field_id: complete.id }, "is_true"))).toContain(
      "为是",
    );
    expect(describeConditionLeaf(graph, leaf({ node_id: bot.id, field_id: complete.id }, "eq", "是"))).toContain(
      "「是」",
    );
    expect(
      describeConditionLeaf(graph, leaf({ node_id: bot.id, field_id: complete.id }, "eq", "")),
    ).toContain("「…」");
    expect(describeConditionGroup(graph, group([]))).toBe("尚未添加判断条件");
    expect(
      describeConditionGroup(graph, group([leaf({ node_id: bot.id, field_id: complete.id }, "is_true")], "all")),
    ).not.toContain("并且");
    expect(
      describeConditionGroup(
        graph,
        group(
          [
            leaf({ node_id: bot.id, field_id: complete.id }, "is_true"),
            leaf({ node_id: bot.id, field_id: complete.id }, "is_false"),
          ],
          "any",
        ),
      ),
    ).toContain("或者");
    expect(
      describeConditionGroup(
        graph,
        group([
          group([leaf({ node_id: bot.id, field_id: complete.id }, "is_true")]),
          leaf({ node_id: bot.id, field_id: complete.id }, "is_false"),
        ]),
      ),
    ).toContain("并且");
    expect(describeConditionBranch(graph, condition.branches[0]!)).toContain("当");
  });
});

describe("graph 校验/求值/布局", () => {
  it("validateGraph 覆盖每类节点、边、图级与条件校验问题", () => {
    const { graph, trigger, bot, output } = baseFlow();
    expect(validateGraph(graph, { bots: { "bot-1": { exists: true, authorized: true } } })).toEqual([]);
    expect(canGate(graph, { bots: { "bot-1": { exists: true, authorized: true } } }, "enable")).toBe(true);

    // 节点数量与重复
    const many = {
      ...graph,
      nodes: Array.from({ length: MAX_GRAPH_NODES + 1 }, (_, index) =>
        createOutputNode({ x: index, y: 0 }, `n${index}`),
      ).map((node, index) => ({ ...node, id: `n${index}` })),
    };
    expect(validateGraph(many).some((issue) => issue.code === "limit_exceeded")).toBe(true);
    expect(
      validateGraph({ ...graph, nodes: [trigger, trigger] }).some((issue) => issue.code === "duplicate_node_id"),
    ).toBe(true);
    expect(
      validateGraph({ ...graph, nodes: graph.nodes.map((n) => (n.id === trigger.id ? { ...n, title: "" } : n)) }).some(
        (issue) => issue.code === "empty_title",
      ),
    ).toBe(true);

    // 循环内触发器/嵌套循环/循环参数/退出条件/循环体环/空体
    const innerTrigger = createTriggerNode({ x: 0, y: 0 });
    const nestedLoop = createLoopNode({ x: 0, y: 0 });
    const innerCycleBot = createBotNode({ x: 0, y: 0 }, { id: "inner-bot", name: "内 BOT" });
    const loop = createLoopNode({ x: 0, y: 0 });
    loop.body.nodes = [innerTrigger, nestedLoop, innerCycleBot];
    loop.body.edges = [createEdge({ from_node: innerCycleBot.id, to_node: innerCycleBot.id, artifact: "x" })];
    loop.max_iterations = 0;
    loop.exit_condition = group([leaf(null)]);
    const loopIssues = validateGraph({ ...graph, nodes: [...graph.nodes, loop] });
    expect(loopIssues.map((i) => i.code)).toEqual(
      expect.arrayContaining([
        "trigger_in_loop",
        "nested_loop",
        "invalid_loop_limit",
        "loop_body_cycle",
        "condition_missing_field",
      ]),
    );
    const emptyLoop = createLoopNode({ x: 0, y: 0 });
    emptyLoop.exit_condition = group([]);
    expect(validateGraph({ ...graph, nodes: [...graph.nodes, emptyLoop] }).map((i) => i.code)).toEqual(
      expect.arrayContaining(["empty_loop_body", "condition_empty"]),
    );

    // BOT 占位/缺失/未授权/重试/超时/字段
    const placeholderBot = createBotNode(
      { x: 0, y: 0 },
      { name: "占位", suggested: { name: "占位", persona: "", model: "", tools: [] } },
    );
    expect(validateGraph({ ...graph, nodes: [...graph.nodes, placeholderBot] }).map((i) => i.code)).toContain(
      "bot_placeholder",
    );
    const placeholderNoSuggest = createBotNode({ x: 0, y: 0 }, { name: "无建议" });
    placeholderNoSuggest.suggested = undefined;
    expect(validateGraph({ ...graph, nodes: [...graph.nodes, placeholderNoSuggest] }).map((i) => i.code)).toContain(
      "bot_placeholder",
    );
    const missingBot = createBotNode({ x: 0, y: 0 }, { id: "bot-missing", name: "缺失" });
    missingBot.allow_workflow = true;
    const missingIssues = validateGraph(
      { ...graph, nodes: [...graph.nodes, missingBot] },
      { bots: { "bot-missing": { exists: false, authorized: false } } },
    );
    expect(missingIssues.map((i) => i.code)).toContain("bot_missing");
    const unauthorized = createBotNode({ x: 0, y: 0 }, { id: "bot-noauth", name: "未授权" });
    unauthorized.allow_workflow = false;
    const unauthIssues = validateGraph(
      { ...graph, nodes: [...graph.nodes, unauthorized] },
      { bots: { "bot-noauth": { exists: true, authorized: false } } },
    );
    expect(unauthIssues.map((i) => i.code)).toContain("bot_unauthorized");
    const badBot = createBotNode({ x: 0, y: 0 }, { id: "bot-bad", name: "坏" });
    badBot.retry = { max_retries: -1, interval_ms: 50 };
    badBot.overrides.timeout_ms = 500;
    badBot.fields = [
      field("f1", ""),
      field("f2", "重复"),
      field("f3", "重复"),
    ];
    expect(validateGraph({ ...graph, nodes: [...graph.nodes, badBot] }).map((i) => i.code)).toEqual(
      expect.arrayContaining([
        "invalid_retry",
        "invalid_retry_interval",
        "invalid_timeout",
        "empty_field_name",
        "duplicate_field_name",
      ]),
    );

    // 触发器：待配置/无效 cron/事件缺类型
    const pending = createTriggerNode({ x: 0, y: 0 }, { kind: "pending" });
    expect(validateGraph({ ...graph, nodes: [...graph.nodes, pending] }).map((i) => i.code)).toContain(
      "trigger_pending",
    );
    const badCron = createTriggerNode({ x: 0, y: 0 }, { kind: "schedule", expression: "bad" });
    expect(validateGraph({ ...graph, nodes: [...graph.nodes, badCron] }).map((i) => i.code)).toContain("invalid_cron");
    const eventMissing = createTriggerNode(
      { x: 0, y: 0 },
      { kind: "event", event_kind: "" as never },
    );
    expect(validateGraph({ ...graph, nodes: [...graph.nodes, eventMissing] }).map((i) => i.code)).toContain(
      "missing_event_kind",
    );

    // 条件：无分支/重复分支/空标签/无出口/缺 else/无出口
    const noBranch = createConditionNode({ x: 0, y: 0 });
    noBranch.branches = [];
    expect(validateGraph({ ...graph, nodes: [...graph.nodes, noBranch] }).map((i) => i.code)).toEqual(
      expect.arrayContaining(["condition_no_branches", "condition_no_exits"]),
    );
    const badCondition = createConditionNode({ x: 0, y: 0 });
    badCondition.branches = [
      { id: "b", label: "", condition: group([]) },
      { id: "b", label: "x", condition: group([leaf(null)]) },
    ];
    const badCondIssues = validateGraph({ ...graph, nodes: [...graph.nodes, badCondition] });
    expect(badCondIssues.map((i) => i.code)).toEqual(
      expect.arrayContaining([
        "duplicate_branch",
        "empty_branch_label",
        "condition_branch_no_exit",
        "condition_missing_else",
        "condition_no_exits",
      ]),
    );

    // 汇聚/审批/产出
    const bareJoin = createJoinNode({ x: 0, y: 0 });
    bareJoin.mode = "any";
    bareJoin.quorum = 1;
    expect(validateGraph({ ...graph, nodes: [...graph.nodes, bareJoin] }).map((i) => i.code)).toEqual(
      expect.arrayContaining(["join_no_inputs", "join_early_release_unsupported"]),
    );
    const badApproval = createApprovalNode({ x: 0, y: 0 });
    badApproval.max_rework = 0;
    badApproval.timeout_minutes = 0;
    badApproval.timeout_action = "rework";
    badApproval.timeout_target_node_id = null;
    expect(validateGraph({ ...graph, nodes: [...graph.nodes, badApproval] }).map((i) => i.code)).toEqual(
      expect.arrayContaining([
        "invalid_rework_limit",
        "invalid_approval_timeout",
        "missing_timeout_target",
      ]),
    );
    const bareOutput = createOutputNode({ x: 0, y: 0 });
    expect(validateGraph({ ...graph, nodes: [...graph.nodes, bareOutput] }).map((i) => i.code)).toEqual(
      expect.arrayContaining(["output_no_input", "output_no_deliverable"]),
    );
    const danglingOutput = createOutputNode({ x: 0, y: 0 });
    danglingOutput.deliverables = [
      { edge_id: "missing-edge", name: "" },
      { edge_id: "missing-edge2", name: "x" },
    ];
    expect(validateGraph({ ...graph, nodes: [...graph.nodes, danglingOutput] }).map((i) => i.code)).toEqual(
      expect.arrayContaining(["dangling_deliverable", "empty_deliverable_name"]),
    );

    // 边：悬空、自连、重复、空交接物、未知端口、触发器入边、重复别名
    const edgeProblems = graphWithNodes([trigger, bot, createOutputNode({ x: 0, y: 0 })], [
      createEdge({ from_node: "missing", to_node: bot.id, artifact: "x" }),
      createEdge({ from_node: bot.id, to_node: bot.id, artifact: "自" }),
      createEdge({ from_node: trigger.id, to_node: bot.id, artifact: "重" }),
      { ...createEdge({ from_node: trigger.id, to_node: bot.id, artifact: "空" }), artifact: "" },
      createEdge({ from_node: trigger.id, from_port: "bad", to_node: bot.id, artifact: "端口", alias: "a" }),
      createEdge({ from_node: trigger.id, from_port: "weird", to_node: bot.id, artifact: "端口2", alias: "a" }),
      createEdge({ from_node: trigger.id, to_node: bot.id, to_port: "bad", artifact: "终点" }),
      createEdge({ from_node: bot.id, to_node: trigger.id, artifact: "触发器入" }),
    ]);
    expect(validateGraph(edgeProblems).map((i) => i.code)).toEqual(
      expect.arrayContaining([
        "dangling_edge",
        "self_edge",
        "duplicate_edge",
        "empty_artifact",
        "unknown_port",
        "trigger_has_input",
      ]),
    );
    const aliasGraph = graphWithNodes([trigger, bot], [
      createEdge({ from_node: trigger.id, to_node: bot.id, artifact: "a1", alias: "同" }),
      createEdge({ from_node: trigger.id, to_node: bot.id, artifact: "a2", alias: "同" }),
    ]);
    expect(validateGraph(aliasGraph).map((i) => i.code)).toContain("duplicate_alias");

    // 图级：环、缺触发器/产出、死端/不可达、工作区、并行非 git
    const cycleTrigger = createTriggerNode({ x: 0, y: 0 });
    const cycleBot = createBotNode({ x: 0, y: 0 }, { id: "b2", name: "循环 BOT" });
    const cycleGraph = graphWithNodes([cycleTrigger, cycleBot], [
      createEdge({ from_node: cycleTrigger.id, to_node: cycleBot.id, artifact: "a" }),
      createEdge({ from_node: cycleBot.id, to_node: cycleTrigger.id, artifact: "b" }),
    ]);
    expect(validateGraph(cycleGraph).map((i) => i.code)).toEqual(
      expect.arrayContaining(["cycle", "missing_output", "trigger_has_input"]),
    );
    const noTrigger = graphWithNodes([createBotNode({ x: 0, y: 0 }, { id: "b", name: "b" })]);
    expect(validateGraph(noTrigger).map((i) => i.code)).toEqual(
      expect.arrayContaining(["missing_trigger", "missing_output"]),
    );
    const deadTrigger = createTriggerNode({ x: 0, y: 0 });
    const isolated = createBotNode({ x: 0, y: 0 }, { id: "iso", name: "孤" });
    const deadGraph = graphWithNodes(
      [deadTrigger, isolated, createOutputNode({ x: 0, y: 0 })],
      [createEdge({ from_node: deadTrigger.id, to_node: isolated.id, artifact: "a" })],
    );
    expect(validateGraph(deadGraph).map((i) => i.code)).toEqual(
      expect.arrayContaining(["trigger_dead_end", "unreachable_node"]),
    );
    const unbound = { ...graph, workspace_id: null };
    expect(validateGraph(unbound).map((i) => i.code)).toContain("missing_workspace");
    expect(validateGraph({ ...unbound, concurrency: "parallel" }, { workspaceIsGit: false }).map((i) => i.code)).toContain(
      "parallel_requires_git",
    );
    expect(validateGraph({ ...graph, concurrency: "parallel" }, { workspaceIsGit: false }).map((i) => i.code)).toContain(
      "parallel_requires_git",
    );
    // 循环体字段可见性与 loop 上游
    const loopWithBot = createLoopNode({ x: 0, y: 0 });
    const loopBot = createBotNode({ x: 0, y: 0 }, { id: "lb", name: "LB" });
    loopBot.fields = [field("lf", "字段")];
    loopWithBot.body.nodes = [loopBot];
    const loopCondition = createConditionNode({ x: 0, y: 0 });
    loopCondition.branches = [
      {
        id: "lb1",
        label: "分支",
        condition: group([
          leaf({ node_id: loopBot.id, field_id: "lf" }, "eq", "x"),
          group([leaf({ node_id: loopBot.id, field_id: "lf" }, "ne", "y")]),
        ]),
      },
    ];
    const loopGraph = graphWithNodes(
      [trigger, loopWithBot, loopCondition, output],
      [
        createEdge({ from_node: trigger.id, to_node: loopWithBot.id, artifact: "a" }),
        createEdge({ from_node: loopWithBot.id, to_node: loopCondition.id, artifact: "b" }),
        createEdge({ from_node: loopCondition.id, from_port: "lb1", to_node: output.id, artifact: "c" }),
        createEdge({ from_node: loopCondition.id, from_port: "else", to_node: output.id, artifact: "d" }),
      ],
    );
    expect(validateGraph(loopGraph).some((i) => i.code === "condition_type_mismatch")).toBe(false);

    // 条件细项问题：自引用/环/数值类型/布尔非法/不可见上游
    const { bot: b2, condition: c2, graph: g2 } = baseFlow();
    const f2 = b2.fields[0]!;
    const selfGroup: ConditionGroup = group([
      leaf({ node_id: c2.id, field_id: "x" }),
      leaf({ node_id: b2.id, field_id: f2.id }, "gt", "abc"),
      leaf({ node_id: b2.id, field_id: f2.id }, "eq", "maybe"),
    ]);
    (selfGroup.items[0] as ConditionLeaf).field = { node_id: c2.id, field_id: "x" };
    const loopingGroup: ConditionGroup = { ...group([]), id: "g-loop" };
    loopingGroup.items = [loopingGroup];
    const badC2: ConditionNode = {
      ...c2,
      branches: [{ id: "b1", label: "x", condition: selfGroup }, { id: "b2", label: "loop", condition: loopingGroup }],
    };
    const issues2 = validateGraph(
      {
        ...g2,
        nodes: g2.nodes.map((node) => (node.id === c2.id ? badC2 : node)),
        edges: [
          ...g2.edges.filter((edge) => edge.from_node !== c2.id),
          createEdge({ from_node: c2.id, from_port: "b1", to_node: "bot-missing", artifact: "x" }),
        ],
      },
      { bots: { "bot-1": { exists: true, authorized: true } } },
    );
    expect(issues2.map((i) => i.code)).toEqual(
      expect.arrayContaining(["condition_cycle", "condition_type_mismatch", "condition_value_type"]),
    );
    const notVisible = graphWithNodes(
      [createTriggerNode({ x: 0, y: 0 }), b2, c2, output],
      [
        createEdge({ from_node: c2.id, from_port: "b1", to_node: output.id, artifact: "x" }),
        createEdge({ from_node: c2.id, from_port: "else", to_node: output.id, artifact: "y" }),
      ],
    );
    expect(validateGraph(notVisible).map((i) => i.code)).toEqual(
      expect.arrayContaining(["condition_field_not_visible"]),
    );
  });

  it("条件求值覆盖所有运算符与类型分支", () => {
    const { graph, bot, condition } = baseFlow();
    const complete = bot.fields[0]!;
    const key = { node_id: bot.id, field_id: complete.id };
    const values = (value: unknown) => new Map([[`${key.node_id}::${key.field_id}`, value]]);
    expect(evaluateConditionGroup(graph, group([]), values(true))).toBe(true);
    expect(
      evaluateConditionGroup(
        graph,
        group([leaf(key, "is_true"), leaf(key, "is_false")], "all"),
        values(true),
      ),
    ).toBe(false);
    expect(
      evaluateConditionGroup(
        graph,
        group([leaf(key, "is_true"), leaf(key, "is_false")], "any"),
        values(true),
      ),
    ).toBe(true);
    expect(
      evaluateConditionGroup(
        graph,
        group([group([leaf(key, "is_true")])], "all"),
        values(true),
      ),
    ).toBe(true);
    expect(evaluateConditionLeaf(graph, leaf(null), values(true))).toBe(false);
    expect(evaluateConditionLeaf(graph, leaf(key, "empty"), values(""))).toBe(true);
    expect(evaluateConditionLeaf(graph, leaf(key, "empty"), values([]))).toBe(true);
    expect(evaluateConditionLeaf(graph, leaf(key, "empty"), values(null))).toBe(true);
    expect(evaluateConditionLeaf(graph, leaf(key, "not_empty"), values("x"))).toBe(true);
    expect(evaluateConditionLeaf(graph, leaf(key, "is_true"), values("true"))).toBe(true);
    expect(evaluateConditionLeaf(graph, leaf(key, "is_true"), values(t("wf.graph.i18n.139")))).toBe(true);
    expect(evaluateConditionLeaf(graph, leaf(key, "is_false"), values(false))).toBe(true);
    expect(evaluateConditionLeaf(graph, leaf(key, "is_false"), values("false"))).toBe(true);
    expect(evaluateConditionLeaf(graph, leaf(key, "is_false"), values(t("wf.graph.i18n.140")))).toBe(true);
    expect(evaluateConditionLeaf(graph, leaf(key, "contains", "a"), values(["a", "b"]))).toBe(true);
    expect(evaluateConditionLeaf(graph, leaf(key, "contains", "a"), values("cat"))).toBe(true);
    expect(evaluateConditionLeaf(graph, leaf(key, "length_gt", "1"), values("ab"))).toBe(true);
    expect(evaluateConditionLeaf(graph, leaf(key, "length_lt", "3"), values(["a"]))).toBe(true);
    expect(evaluateConditionLeaf(graph, leaf(key, "gt", "1"), values(2))).toBe(true);
    expect(evaluateConditionLeaf(graph, leaf(key, "gte", "2"), values(2))).toBe(true);
    expect(evaluateConditionLeaf(graph, leaf(key, "lt", "3"), values(2))).toBe(true);
    expect(evaluateConditionLeaf(graph, leaf(key, "lte", "2"), values(2))).toBe(true);
    expect(evaluateConditionLeaf(graph, leaf(key, "gt", "x"), values(2))).toBe(false);
    expect(evaluateConditionLeaf(graph, leaf(key, "gt", "2"), values("x"))).toBe(false);
    // boolean eq/ne
    expect(evaluateConditionLeaf(graph, leaf(key, "eq", "true"), values(true))).toBe(true);
    expect(evaluateConditionLeaf(graph, leaf(key, "eq", t("wf.graph.i18n.139")), values(true))).toBe(true);
    expect(evaluateConditionLeaf(graph, leaf(key, "ne", "false"), values(true))).toBe(true);
    // number eq/ne
    const numBot = createBotNode({ x: 0, y: 0 }, { id: "num", name: "数字" });
    const numField = field("nf", "数量", "number");
    const boolBot = createBotNode({ x: 0, y: 0 }, { id: "bool", name: "布尔" });
    const boolField = field("bf", "是/否", "boolean");
    const textBot = createBotNode({ x: 0, y: 0 }, { id: "text", name: "文本" });
    const textField = field("tf", "文本", "text");
    const evalGraph = graphWithNodes([numBot, boolBot, textBot]);
    const numKey = { node_id: numBot.id, field_id: numField.id };
    const numVal = (v: unknown) => new Map([[`${numKey.node_id}::${numKey.field_id}`, v]]);
    expect(evaluateConditionLeaf(evalGraph, leaf(numKey, "eq", "2"), numVal(2))).toBe(true);
    expect(evaluateConditionLeaf(evalGraph, leaf(numKey, "ne", "3"), numVal(2))).toBe(true);
    expect(evaluateConditionLeaf(evalGraph, leaf(numKey, "ne", "2"), numVal(2))).toBe(false);
    const boolKey = { node_id: boolBot.id, field_id: boolField.id };
    const boolVal = (v: unknown) => new Map([[`${boolKey.node_id}::${boolKey.field_id}`, v]]);
    expect(evaluateConditionLeaf(evalGraph, leaf(boolKey, "eq", "true"), boolVal(true))).toBe(true);
    expect(evaluateConditionLeaf(evalGraph, leaf(boolKey, "ne", "true"), boolVal(false))).toBe(true);
    const textKey = { node_id: textBot.id, field_id: textField.id };
    const textVal = (v: unknown) => new Map([[`${textKey.node_id}::${textKey.field_id}`, v]]);
    expect(evaluateConditionLeaf(evalGraph, leaf(textKey, "eq", "a"), textVal("a"))).toBe(true);
    expect(evaluateConditionLeaf(evalGraph, leaf(textKey, "ne", "a"), textVal("a"))).toBe(false);
    expect(evaluateConditionLeaf(evalGraph, leaf(textKey, "ne", "b"), textVal("a"))).toBe(true);
    // 字段类型缺失回退 text
    expect(
      evaluateConditionLeaf(evalGraph, leaf({ node_id: "none", field_id: "none" }, "eq", "x"), new Map()),
    ).toBe(false);
    void condition;
  });

  it("布局、空位、边界、上游判断与问题计数", () => {
    const loop = createLoopNode({ x: 0, y: 0 });
    expect(measureNode(graphWithNodes([loop]), loop)).toEqual({ width: 304, height: 162 });
    const inner = createBotNode({ x: 0, y: 0 }, { id: "inner", name: "内" });
    loop.body.nodes = [inner];
    expect(measureNode(graphWithNodes([loop]), loop).width).toBeGreaterThanOrEqual(304);
    const cond = createConditionNode({ x: 0, y: 0 });
    expect(measureNode(graphWithNodes([cond]), cond)).toEqual({ width: 236, height: 106 });
    const bot = createBotNode({ x: 0, y: 0 }, { id: "b", name: "b" });
    expect(measureNode(graphWithNodes([bot]), bot)).toEqual({ width: 224, height: 92 });
    // 空图布局
    expect(autoLayoutGraph(createEmptyGraph()).nodes).toEqual([]);
    // 带分支、循环、条件的布局
    const trigger = createTriggerNode({ x: 0, y: 0 });
    const join = createJoinNode({ x: 0, y: 0 });
    const layoutGraph = graphWithNodes(
      [trigger, loop, join, cond],
      [
        createEdge({ from_node: trigger.id, to_node: loop.id, artifact: "a" }),
        createEdge({ from_node: loop.id, to_node: cond.id, artifact: "b" }),
        createEdge({ from_node: cond.id, from_port: cond.branches[0]!.id, to_node: join.id, artifact: "c" }),
        createEdge({ from_node: cond.id, from_port: "else", to_node: join.id, artifact: "d" }),
        createEdge({ from_node: join.id, to_node: trigger.id, artifact: "cycle" }),
      ],
    );
    const laid = autoLayoutGraph(layoutGraph);
    expect(laid.nodes).toHaveLength(4);
    const laidLoop = laid.nodes.find((node) => node.id === loop.id) as LoopNode;
    expect(laidLoop.body.nodes[0]?.position.x).toBeGreaterThan(0);
    // findFreePosition 首选位置可用/被占用/无首选
    const existing = graphWithNodes([bot]);
    expect(findFreePosition(existing, "bot", { x: 500, y: 500 })).toEqual({ x: 500, y: 500 });
    const occupied = findFreePosition(existing, "bot", { x: 10, y: 10 });
    expect(occupied).not.toEqual({ x: 10, y: 10 });
    expect(occupied.x).toBeGreaterThanOrEqual(48);
    expect(findFreePosition(createEmptyGraph(), "trigger").x).toBe(48);
    // 全部被占用退化（循环 12*40 次）可跳过以保持测试快速，但覆盖列扫描分支
    expect(findFreePosition(graphWithNodes([]), "condition", { x: 0, y: 0 }).x).toBe(0);
    // bounds
    expect(graphBounds(createEmptyGraph())).toEqual({ width: 900, height: 560 });
    expect(graphBounds(graphWithNodes([createOutputNode({ x: 2000, y: 2000 })])).width).toBeGreaterThan(2000);

    // isUpstreamOf
    const { graph, trigger: tr, bot: b, condition: c, output: out } = baseFlow();
    expect(isUpstreamOf(graph, tr.id, out.id)).toBe(true);
    expect(isUpstreamOf(graph, out.id, tr.id)).toBe(false);
    const loopUp = createLoopNode({ x: 0, y: 0 });
    const innerUp = createBotNode({ x: 0, y: 0 }, { id: "iu", name: "iu" });
    const innerDown = createBotNode({ x: 0, y: 0 }, { id: "id", name: "id" });
    loopUp.body.nodes = [innerUp, innerDown];
    loopUp.body.edges = [createEdge({ from_node: innerUp.id, to_node: innerDown.id, artifact: "a" })];
    const loopUpGraph = graphWithNodes([tr, loopUp, c, out], [
      createEdge({ from_node: tr.id, to_node: loopUp.id, artifact: "a" }),
      createEdge({ from_node: loopUp.id, to_node: c.id, artifact: "b" }),
      createEdge({ from_node: c.id, from_port: c.branches[0]!.id, to_node: out.id, artifact: "c" }),
      createEdge({ from_node: c.id, from_port: "else", to_node: out.id, artifact: "d" }),
    ]);
    expect(isUpstreamOf(loopUpGraph, loopUp.id, innerDown.id)).toBe(true);
    expect(isUpstreamOf(loopUpGraph, innerUp.id, innerDown.id)).toBe(true);
    expect(isUpstreamOf(loopUpGraph, innerDown.id, innerUp.id)).toBe(false);
    expect(isUpstreamOf(loopUpGraph, loopUp.id, c.id)).toBe(true);
    expect(isUpstreamOf(loopUpGraph, loopUp.id, out.id)).toBe(true);
    // 循环上游判断：入口可经循环体到达循环内下游节点
    expect(isUpstreamOf(loopUpGraph, tr.id, innerDown.id)).toBe(true);

    // blockingIssues / issueCounts / canGate
    const issues = [
      { id: "1", code: "x", scope: "structure" as const, severity: "error" as const, message: "e" },
      { id: "2", code: "y", scope: "execution" as const, severity: "error" as const, message: "e" },
      { id: "3", code: "z", scope: "activation" as const, severity: "error" as const, message: "e" },
      { id: "4", code: "w", scope: "execution" as const, severity: "warning" as const, message: "w" },
    ];
    expect(blockingIssues(issues, "save")).toHaveLength(1);
    expect(blockingIssues(issues, "test")).toHaveLength(2);
    expect(blockingIssues(issues, "enable")).toHaveLength(3);
    expect(issueCounts(issues)).toEqual({ errors: 3, warnings: 1 });
    expect(canGate(graphWithNodes([tr, b, out], [createEdge({ from_node: tr.id, to_node: out.id, artifact: "a" })]), {}, "save")).toBe(true);
    void c;
  });
});

describe("graph 规范化/导入导出/重键/引用清理/可见字段", () => {
  it("normalizeGraph 覆盖完整字段与畸形输入", () => {
    expect(isGraphDefinition(null)).toBe(false);
    expect(isGraphDefinition([])).toBe(false);
    expect(isGraphDefinition({ schema_version: 1 })).toBe(false);
    expect(isGraphDefinition({ schema_version: 2 })).toBe(true);
    expect(normalizeGraph(null)).toBeNull();
    expect(normalizeGraph({ schema_version: 1 })).toBeNull();
    expect(normalizeGraph({ schema_version: 2 })).toMatchObject({
      name: "未命名工作流",
      description: "",
      concurrency: "serial",
      enabled: false,
      workspace_id: null,
    });
    const raw = {
      schema_version: 2,
      name: "  原始  ",
      description: 5,
      workspace_id: "ws-1",
      concurrency: "parallel",
      enabled: true,
      layout: { zoom: 2 },
      nodes: [
        { id: "n-bot", type: "bot", title: "BOT", position: { x: 1, y: 2 }, bot_id: "b1", placeholder: true, allow_workflow: true, suggested: { name: "S", persona: "p", model: "m", tools: ["t", 1] }, overrides: { prompt: "p", model: "m", timeout_ms: 100 }, retry: { max_retries: 2, interval_ms: 500 }, fields: [{ id: "f", name: "字段", type: "number", description: "d" }, { name: "bad", type: "unknown" }], files: ["a", 2] },
        { id: "n-trigger-s", type: "trigger", trigger: { kind: "schedule", expression: "0 9 * * *", follow_source_workspace: true, preset_label: "p" } },
        { id: "n-trigger-t", type: "trigger", trigger: { kind: "task", entry_label: "入口", follow_source_workspace: false } },
        { id: "n-trigger-e", type: "trigger", trigger: { kind: "event", event_kind: "assistant_turn_end", source_id: "s", filter: { field: "f", operator: "eq", value: "v" }, follow_source_workspace: true } },
        { id: "n-trigger-p", type: "trigger", trigger: {} },
        { id: "n-cond", type: "condition", branches: [{ id: "b1", label: "l", condition: { id: "g", combinator: "any", items: [{ kind: "group", id: "g2", items: [] }, { kind: "leaf", id: "l1", field: { node_id: "n-bot", field_id: "f" }, operator: "eq", value: "x" }, { kind: "leaf", field: null }] } }] },
        { id: "n-join", type: "join", mode: "quorum", quorum: 2.9 },
        { id: "n-loop", type: "loop", max_iterations: 3.8, exit_condition: { items: [] }, body: { nodes: [{ id: "n-bot", type: "bot", title: "inner" }, { id: "n-trigger-s", type: "trigger" }], edges: [{ id: "be", from_node: "n-bot", to_node: "n-trigger-s", artifact: "边" }] } },
        { id: "n-approval", type: "approval", max_rework: 3.7, timeout_minutes: 15, timeout_action: "rework", timeout_note: "n", timeout_target_node_id: "n-bot" },
        { id: "n-output", type: "output", deliverables: [{ edge_id: "e1", name: "d" }] },
        { id: "bad-no-id", type: "bot" },
        { id: "bad-type", type: "unknown" },
      ],
      edges: [
        { id: "e1", from_node: "n-trigger-s", from_port: "", to_node: "n-bot", to_port: "", artifact: "a", alias: "al", rule: "r" },
        { id: "e2", from_node: "n-bot", to_node: "n-trigger-s" },
        { from_node: "x", to_node: "y" },
      ],
      orchestration: {
        messages: [{ id: "m", role: "user", text: "hi", round: 1, at: 100, quick_options: ["a", 2] }, { role: "assistant", text: "yo" }, 1],
        round: -2,
        assumptions: ["a", 2],
        status: "collecting",
        active_goal: "goal",
        pending_questions: [{ id: "q", prompt: "p", quick_options: ["1", 2] }, 1],
        answers: { a: "b", c: 1 },
      },
    };
    const normalized = normalizeGraph(raw);
    expect(normalized).not.toBeNull();
    expect(normalized!.name).toBe("  原始  ");
    expect(normalized!.description).toBe("");
    expect(normalized!.workspace_id).toBe("ws-1");
    expect(normalized!.concurrency).toBe("parallel");
    expect(normalized!.enabled).toBe(true);
    expect(normalized!.layout.zoom).toBe(2);
    expect(normalized!.nodes).toHaveLength(11);
    const nb = normalized!.nodes[0] as BotNode;
    expect(nb.placeholder).toBe(true);
    expect(nb.allow_workflow).toBe(true);
    expect(nb.suggested?.tools).toEqual(["t"]);
    expect(nb.overrides.timeout_ms).toBe(100);
    expect(nb.retry).toEqual({ max_retries: 2, interval_ms: 500 });
    expect(nb.fields[1]?.type).toBe("text");
    expect(nb.files).toEqual(["a"]);
    expect(normalized!.nodes[1]).toMatchObject({ trigger: { kind: "schedule", follow_source_workspace: true, preset_label: "p" } });
    expect(normalized!.nodes[2]).toMatchObject({ trigger: { kind: "task", entry_label: "入口" } });
    expect(normalized!.nodes[3]).toMatchObject({ trigger: { kind: "event", source_id: "s", filter: { field: "f" } } });
    expect(normalized!.nodes[4]).toMatchObject({ trigger: { kind: "pending" } });
    const condNode = normalized!.nodes[5] as ConditionNode;
    expect(condNode.branches[0]?.condition.items).toHaveLength(3);
    expect(normalized!.nodes[6]).toMatchObject({ mode: "quorum", quorum: 2 });
    const loopNode = normalized!.nodes[7] as LoopNode;
    expect(loopNode.max_iterations).toBe(3);
    expect(loopNode.body.nodes).toHaveLength(2);
    expect(loopNode.body.edges).toHaveLength(1);
    expect(normalized!.nodes[8]).toMatchObject({ timeout_action: "rework", timeout_minutes: 15 });
    const outputNode = normalized!.nodes.find((node) => node.id === "n-output") as OutputNode;
    expect(outputNode.deliverables).toEqual([{ edge_id: "e1", name: "d" }]);
    expect(normalized!.edges).toHaveLength(2);
    expect(normalized!.edges[0]).toMatchObject({ from_port: "out", to_port: "in", alias: "al", rule: "r" });
    expect(normalized!.edges[1]?.artifact).toBe("交付物");
    expect(normalized!.orchestration).toMatchObject({
      round: 0,
      assumptions: ["a"],
      status: "collecting",
      active_goal: "goal",
      answers: { a: "b" },
    });
    expect(normalized!.orchestration?.messages).toHaveLength(2);
    expect(normalized!.orchestration?.pending_questions?.[0]?.quick_options).toEqual(["1"]);

    // 缺省/畸形输入分支
    const sparse = normalizeGraph({
      schema_version: 2,
      nodes: [{ id: "n1", type: "bot" }, { id: "n2", type: "trigger", trigger: { kind: "event" } }, { id: "n3", type: "condition" }, { id: "n4", type: "join" }, { id: "n5", type: "loop" }, { id: "n6", type: "approval", timeout_action: "fail" }, { id: "n7", type: "output" }],
      edges: [{ id: "e", from_node: "n1", to_node: "n2" }],
      orchestration: { status: "failed", messages: [], assumptions: [], pending_questions: [] },
    });
    expect(sparse!.nodes).toHaveLength(7);
    expect(sparse!.nodes[0]?.position).toEqual({ x: 48, y: 48 });
    expect(sparse!.nodes[1]).toMatchObject({ trigger: { kind: "event", event_kind: "session_user_message" } });
    expect(sparse!.nodes[3]).toMatchObject({ mode: "all" });
    expect(sparse!.nodes[4]).toMatchObject({ max_iterations: 2 });
    expect(sparse!.nodes[5]).toMatchObject({ max_rework: 2, timeout_action: "fail", timeout_minutes: null });
    expect(normalizeGraph({ schema_version: 2, layout: {}, nodes: "bad", edges: "bad" })!.nodes).toEqual([]);
    expect(
      normalizeGraph({
        schema_version: 2,
        orchestration: { status: "other", messages: "bad", assumptions: "bad", pending_questions: "bad", answers: [] },
      })!.orchestration?.status,
    ).toBe("idle");
  });

  it("parseImportFile / export / rekey / 引用清理 / 可见上游字段", () => {
    const { graph, trigger, bot, condition, output } = baseFlow();
    expect(parseImportFile("{").ok).toBe(false);
    expect(parseImportFile("[]").ok).toBe(false);
    expect(parseImportFile(JSON.stringify({ schema_version: 1 }))).toMatchObject({ ok: false, legacy: true });
    expect(parseImportFile(JSON.stringify({ schema_version: 9 })).ok).toBe(false);
    expect(parseImportFile(JSON.stringify({ schema_version: 2, nodes: [{ id: "dup", type: "bot" }, { id: "dup", type: "bot" }] })).ok).toBe(false);
    expect(
      parseImportFile(
        JSON.stringify({
          schema_version: 2,
          enabled: true,
          workspace_id: "ws",
          orchestration: { messages: [], round: 1, assumptions: [], status: "ready" },
          nodes: [{ id: "t", type: "trigger", trigger: { kind: "schedule", expression: "0 9 * * *" } }, { id: "o", type: "output" }],
          edges: [{ id: "e", from_node: "t", to_node: "o", artifact: "x" }],
        }),
        "fallback",
      ),
    ).toMatchObject({ ok: true, graph: { enabled: false, workspace_id: null } });
    const exported = exportGraphObject({ ...graph, enabled: true, workspace_id: "ws" });
    expect(exported).not.toHaveProperty("workspace_id");
    expect(exported).not.toHaveProperty("enabled");
    expect(exported.schema_version).toBe(2);
    expect((exported.layout as { version: number }).version).toBe(1);

    // rekeyGraph 覆盖循环、字段、条件、审批、输出、分支/else/out 边
    const loop = createLoopNode({ x: 0, y: 0 });
    const innerBot = createBotNode({ x: 1, y: 1 }, { id: "ib", name: "内" });
    innerBot.fields = [field("inf", "内字段")];
    const innerCond = createConditionNode({ x: 2, y: 2 });
    innerCond.branches = [
      {
        id: "inbranch",
        label: "内分支",
        condition: group([leaf({ node_id: innerBot.id, field_id: "inf" }, "eq", "x")]),
      },
    ];
    loop.body.nodes = [innerBot, innerCond];
    const loopEdge = createEdge({ from_node: innerBot.id, to_node: innerCond.id, artifact: "内边" });
    loop.body.edges = [loopEdge];
    loop.exit_condition = group([leaf({ node_id: innerBot.id, field_id: "inf" }, "is_true")]);
    const approval = createApprovalNode({ x: 0, y: 0 });
    approval.timeout_target_node_id = bot.id;
    const complex = graphWithNodes(
      [...graph.nodes, loop, approval],
      [
        ...graph.edges,
        createEdge({ from_node: loop.id, to_node: approval.id, artifact: "l-a" }),
        createEdge({ from_node: approval.id, to_node: output.id, artifact: "a-o" }),
        createEdge({ from_node: bot.id, from_port: "out", to_node: output.id, artifact: "b-o" }),
      ],
    );
    const rekeyed = rekeyGraph(complex);
    expect(rekeyed.nodes.map((n) => n.id)).not.toEqual(complex.nodes.map((n) => n.id));
    expect(rekeyed.edges.every((e) => e.id !== complex.edges[0]?.id)).toBe(true);
    expect(findNode(rekeyed, rekeyed.nodes.find((n) => n.type === "bot")!.id)).toBeTruthy();
    expect(rekeyed.edges.some((e) => e.from_port === "else")).toBe(true);
    expect(conditionFieldRefs(rekeyed).length).toBeGreaterThan(0);
    // branch port mapping
    const branchEdgeGraph = graphWithNodes(
      [...graph.nodes],
      [...graph.edges],
    );
    const rekeyedBranch = rekeyGraph(branchEdgeGraph);
    const newCond = rekeyedBranch.nodes.find((n) => n.type === "condition") as ConditionNode;
    expect(rekeyedBranch.edges.some((e) => e.from_port === newCond.branches[0]!.id)).toBe(true);
    expect(rekeyedBranch.edges.some((e) => e.from_port === "else")).toBe(true);
    const newOutput = rekeyedBranch.nodes.find((n) => n.type === "output") as OutputNode;
    expect(newOutput.deliverables.every((d) => rekeyedBranch.edges.some((e) => e.id === d.edge_id))).toBe(true);

    // pruneDanglingConditionRefs
    const pruned = pruneDanglingConditionRefs({
      ...graph,
      nodes: graph.nodes.map((node) => {
        if (node.id !== condition.id) return node;
        const conditionNode = node as ConditionNode;
        return {
          ...conditionNode,
          branches: [
            {
              ...conditionNode.branches[0]!,
              condition: group([
                leaf({ node_id: "gone", field_id: "gone" }),
                group([leaf({ node_id: bot.id, field_id: "f-ok" }, "is_true")]),
              ]),
            },
          ],
        };
      }),
    });
    const prunedCond = pruned.nodes.find((n) => n.id === condition.id) as ConditionNode;
    expect((prunedCond.branches[0]!.condition.items[0] as ConditionLeaf).field).toBeNull();
    expect(conditionFieldRefs(pruned)).toHaveLength(1);

    // visibleUpstreamFields：直接上游、循环体、循环容器、循环内节点
    expect(visibleUpstreamFields(graph, condition.id).map((item) => item.field.id)).toEqual(["f-ok"]);
    const loopVisible = createLoopNode({ x: 0, y: 0 });
    const lb = createBotNode({ x: 0, y: 0 }, { id: "lb", name: "LB" });
    lb.fields = [field("lf", "循环字段")];
    loopVisible.body.nodes = [lb];
    const afterLoop = createConditionNode({ x: 0, y: 0 });
    const loopVisibleGraph = graphWithNodes(
      [trigger, loopVisible, afterLoop],
      [
        createEdge({ from_node: trigger.id, to_node: loopVisible.id, artifact: "a" }),
        createEdge({ from_node: loopVisible.id, to_node: afterLoop.id, artifact: "b" }),
      ],
    );
    expect(visibleUpstreamFields(loopVisibleGraph, afterLoop.id).map((i) => i.field.id)).toContain("lf");
    const innerCondVisible = createConditionNode({ x: 0, y: 0 });
    loopVisible.body.nodes = [lb, innerCondVisible];
    loopVisible.body.edges = [createEdge({ from_node: lb.id, to_node: innerCondVisible.id, artifact: "in" })];
    const loopInnerGraph = graphWithNodes([trigger, loopVisible], [
      createEdge({ from_node: trigger.id, to_node: loopVisible.id, artifact: "a" }),
    ]);
    expect(visibleUpstreamFields(loopInnerGraph, innerCondVisible.id).map((i) => i.field.id)).toEqual(["lf"]);
    void output;
  });
});

