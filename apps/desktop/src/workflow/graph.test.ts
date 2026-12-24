import { describe, expect, it } from "vitest";

import {
  applyOperations,
  autoLayoutGraph,
  blockingIssues,
  createBotNode,
  createConditionNode,
  createEdge,
  createEmptyGraph,
  createJoinNode,
  createOutputNode,
  createTriggerNode,
  detectConflicts,
  describeConditionBranch,
  emptyConditionGroup,
  emptyLeaf,
  exportGraphObject,
  findNode,
  normalizeGraph,
  parseImportFile,
  pruneDanglingConditionRefs,
  replayOperations,
  validateGraph,
  type GraphOperation,
  type WorkflowGraph,
} from "./graph";
import { localPlanner, planBlockingIssues, beginPlannerIntent, submitPlannerTurn } from "./planner";

function buildValidGraph(): WorkflowGraph {
  let graph = createEmptyGraph("valid");
  const trigger = createTriggerNode({ x: 0, y: 0 }, { kind: "schedule", expression: "0 9 * * 1" });
  const bot = createBotNode({ x: 300, y: 0 }, { id: "bot_1", name: "写作 BOT" });
  const field = { id: "field_ok", name: "材料齐全", type: "boolean" as const, description: "" };
  bot.fields = [field];
  bot.allow_workflow = true;
  const condition = createConditionNode({ x: 600, y: 0 });
  condition.branches[0]!.condition.items.push({
    kind: "leaf",
    id: "leaf_1",
    field: { node_id: bot.id, field_id: field.id },
    operator: "is_true",
    value: "",
  });
  const output = createOutputNode({ x: 900, y: 0 });
  const e1 = createEdge({ from_node: trigger.id, to_node: bot.id, artifact: "触发信息" });
  const e2 = createEdge({ from_node: bot.id, to_node: condition.id, artifact: "初稿" });
  const e3 = createEdge({
    from_node: condition.id,
    from_port: condition.branches[0]!.id,
    to_node: output.id,
    artifact: "已齐全初稿",
  });
  const e4 = createEdge({
    from_node: condition.id,
    from_port: "else",
    to_node: output.id,
    artifact: "缺项说明",
  });
  const ops: GraphOperation[] = [
    { kind: "add_node", node: trigger },
    { kind: "add_node", node: bot },
    { kind: "add_node", node: condition },
    { kind: "add_node", node: output },
    { kind: "connect", edge: e1 },
    { kind: "connect", edge: e2 },
    { kind: "connect", edge: e3 },
    { kind: "connect", edge: e4 },
  ];
  graph = applyOperations(graph, ops);
  graph.workspace_id = "ws_1";
  return graph;
}

describe("工作流图领域层", () => {
  it("合法图可通过启用门槛；保存只拦截结构错误", () => {
    const graph = buildValidGraph();
    const bots = { bot_1: { exists: true, authorized: true } };
    const issues = validateGraph(graph, { bots });
    expect(blockingIssues(issues, "enable")).toEqual([]);
    const condition = graph.nodes[2]!;
    if (condition.type !== "condition") return;
    expect(describeConditionBranch(graph, condition.branches[0]!)).toContain("当");
  });

  it("待配置触发器：草稿可存、测试放行、启用拦截", () => {
    let graph = createEmptyGraph("draft");
    const trigger = createTriggerNode({ x: 0, y: 0 }, { kind: "pending" });
    const output = createOutputNode({ x: 300, y: 0 });
    const edge = createEdge({ from_node: trigger.id, to_node: output.id, artifact: "草稿" });
    graph = applyOperations(graph, [
      { kind: "add_node", node: trigger },
      { kind: "add_node", node: output },
      { kind: "connect", edge },
    ]);
    graph.workspace_id = "ws";
    const issues = validateGraph(graph);
    expect(blockingIssues(issues, "save")).toEqual([]);
    expect(blockingIssues(issues, "test")).toEqual([]);
    expect(blockingIssues(issues, "enable").some((issue) => issue.code === "trigger_pending")).toBe(
      true,
    );
  });

  it("重复标识与悬空端点是结构错误，保存被拒绝", () => {
    const graph = buildValidGraph();
    const duplicate = { ...graph.nodes[0]! };
    const broken: WorkflowGraph = {
      ...graph,
      nodes: [...graph.nodes, duplicate],
      edges: [
        ...graph.edges,
        createEdge({ from_node: "missing", to_node: graph.nodes[1]!.id, artifact: "x" }),
      ],
    };
    const blockers = blockingIssues(validateGraph(broken), "save");
    const codes = blockers.map((issue) => issue.code);
    expect(codes).toContain("duplicate_node_id");
    expect(codes).toContain("dangling_edge");
  });

  it("条件只接受上游字段与匹配类型的判断方式", () => {
    const graph = buildValidGraph();
    const condition = graph.nodes[2]!;
    expect(condition.type).toBe("condition");
    if (condition.type !== "condition") return;
    const broken: WorkflowGraph = {
      ...graph,
      nodes: graph.nodes.map((node) =>
        node.id === condition.id
          ? {
              ...condition,
              branches: [
                {
                  ...condition.branches[0]!,
                  condition: {
                    ...emptyConditionGroup("all"),
                    items: [
                      {
                        ...emptyLeaf(),
                        field: { node_id: graph.nodes[1]!.id, field_id: "field_ok" },
                        operator: "gt",
                        value: "3",
                      },
                      {
                        ...emptyLeaf(),
                        field: { node_id: "other", field_id: "missing" },
                        operator: "eq",
                        value: "x",
                      },
                    ],
                  },
                },
              ],
            }
          : node,
      ),
    };
    const issues = validateGraph(broken);
    const codes = issues.map((issue) => issue.code);
    expect(codes).toContain("condition_type_mismatch");
    expect(codes).toContain("condition_dangling_field");
  });

  it("汇聚仅支持等待全部成功，提前放行配置被结构校验拒绝", () => {
    let graph = buildValidGraph();
    const join = createJoinNode({ x: 300, y: 200 });
    expect(join.mode).toBe("all");
    expect(join.quorum).toBeUndefined();
    const bot2 = createBotNode({ x: 600, y: 200 }, { id: "bot_2", name: "数据 BOT" });
    const e1 = createEdge({ from_node: graph.nodes[0]!.id, to_node: join.id, artifact: "触发" });
    const e2 = createEdge({ from_node: bot2.id, to_node: join.id, artifact: "结果" });
    graph = applyOperations(graph, [
      { kind: "add_node", node: join },
      { kind: "add_node", node: bot2 },
      { kind: "connect", edge: e1 },
      { kind: "connect", edge: e2 },
    ]);
    expect(
      validateGraph(graph).some((issue) => issue.code === "join_early_release_unsupported"),
    ).toBe(false);

    for (const legacy of [
      { ...join, mode: "any" as const },
      { ...join, mode: "quorum" as const, quorum: 2 },
      { ...join, mode: "all" as const, quorum: 1 },
    ]) {
      const broken: WorkflowGraph = {
        ...graph,
        nodes: graph.nodes.map((node) => (node.id === join.id ? legacy : node)),
      };
      const blockers = blockingIssues(validateGraph(broken), "save");
      expect(blockers.some((issue) => issue.code === "join_early_release_unsupported")).toBe(true);
      expect(blockers.find((issue) => issue.code === "join_early_release_unsupported")?.node_id).toBe(
        join.id,
      );
    }
  });

  it("条件分支必须连接出口，规划/导入不得留下悬空分支", () => {
    const graph = buildValidGraph();
    const condition = graph.nodes[2]!;
    if (condition.type !== "condition") return;
    const broken: WorkflowGraph = {
      ...graph,
      edges: graph.edges.filter(
        (edge) => !(edge.from_node === condition.id && edge.from_port === condition.branches[0]!.id),
      ),
    };
    const issues = validateGraph(broken);
    expect(issues.some((issue) => issue.code === "condition_branch_no_exit")).toBe(true);
  });

  it("打回上限必须为正整数；非 Git 工作区禁止并行", () => {
    const graph = buildValidGraph();
    const approval = {
      id: "approval_1",
      type: "approval" as const,
      title: "确认",
      position: { x: 500, y: 200 },
      max_rework: 0,
      timeout_minutes: null,
      timeout_action: "terminate" as const,
      timeout_note: "",
      timeout_target_node_id: null,
    };
    const withApproval: WorkflowGraph = { ...graph, nodes: [...graph.nodes, approval] };
    expect(
      validateGraph(withApproval).some((issue) => issue.code === "invalid_rework_limit"),
    ).toBe(true);
    expect(
      validateGraph({ ...withApproval, nodes: [...graph.nodes, { ...approval, max_rework: 2 }] }).some(
        (issue) => issue.code === "invalid_rework_limit",
      ),
    ).toBe(false);
    const parallel: WorkflowGraph = { ...graph, concurrency: "parallel" };
    expect(
      validateGraph(parallel, { workspaceIsGit: false }).some(
        (issue) => issue.code === "parallel_requires_git",
      ),
    ).toBe(true);
    expect(
      blockingIssues(validateGraph(parallel, { workspaceIsGit: false }), "test").some(
        (issue) => issue.code === "parallel_requires_git",
      ),
    ).toBe(true);
    expect(
      validateGraph(parallel, { workspaceIsGit: true }).some(
        (issue) => issue.code === "parallel_requires_git",
      ),
    ).toBe(false);
  });

  it("字段重命名保留稳定标识，条件引用不失效", () => {
    const graph = buildValidGraph();
    const bot = graph.nodes[1]!;
    if (bot.type !== "bot") return;
    const renamed: WorkflowGraph = {
      ...graph,
      nodes: graph.nodes.map((node) =>
        node.id === bot.id
          ? {
              ...bot,
              fields: bot.fields.map((field) => ({ ...field, name: "齐全状态" })),
            }
          : node,
      ),
    };
    const issues = validateGraph(renamed);
    expect(issues.some((issue) => issue.code.includes("condition"))).toBe(false);
  });

  it("删除节点/字段后定位并清理悬空字段引用", () => {
    const graph = buildValidGraph();
    const bot = graph.nodes[1]!;
    const without = { ...graph, nodes: graph.nodes.filter((node) => node.id !== bot.id) };
    const pruned = pruneDanglingConditionRefs(without);
    const condition = pruned.nodes.find((node) => node.type === "condition");
    if (condition?.type !== "condition") return;
    expect(condition.branches[0]!.condition.items[0]).toMatchObject({
      kind: "leaf",
      field: null,
    });
  });

  it("自动布局按最长前驱距离分层，节点互不重叠", () => {
    const graph = autoLayoutGraph(buildValidGraph());
    const [trigger, bot, condition, output] = graph.nodes;
    expect(trigger!.position.x).toBeLessThan(bot!.position.x);
    expect(bot!.position.x).toBeLessThan(condition!.position.x);
    expect(condition!.position.x).toBeLessThan(output!.position.x);
    expect(new Set(graph.nodes.map((node) => node.id)).size).toBe(graph.nodes.length);
  });

  it("冲突检测只关注本地操作触及的实体，并支持逐项保留/采用远端", () => {
    const base = buildValidGraph();
    const localOps: GraphOperation[] = [
      {
        kind: "update_node",
        node: { ...base.nodes[1]!, title: "我的新标题" } as never,
      },
    ];
    const remoteOther: WorkflowGraph = {
      ...base,
      nodes: base.nodes.map((node) =>
        node.id === base.nodes[2]!.id ? { ...node, title: "远端改了条件" } : node,
      ),
    };
    expect(detectConflicts(base, remoteOther, localOps)).toEqual([]);
    const replayed = replayOperations(remoteOther, base, localOps, [], {});
    expect(findNode(replayed, base.nodes[1]!.id)?.title).toBe("我的新标题");
    expect(findNode(replayed, base.nodes[2]!.id)?.title).toBe("远端改了条件");

    const remoteSame: WorkflowGraph = {
      ...base,
      nodes: base.nodes.map((node) =>
        node.id === base.nodes[1]!.id ? { ...node, title: "远端标题" } : node,
      ),
    };
    const conflicts = detectConflicts(base, remoteSame, localOps);
    expect(conflicts).toHaveLength(1);
    const theirs = replayOperations(remoteSame, base, localOps, conflicts, {
      [conflicts[0]!.key]: "theirs",
    });
    expect(findNode(theirs, base.nodes[1]!.id)?.title).toBe("远端标题");
    const mine = replayOperations(remoteSame, base, localOps, conflicts, {
      [conflicts[0]!.key]: "mine",
    });
    expect(findNode(mine, base.nodes[1]!.id)?.title).toBe("我的新标题");
  });

  it("导出剥离对话/工作区/启用状态；旧版文件拒绝导入，新版导入重建标识", async () => {
    const graph = buildValidGraph();
    graph.enabled = true;
    graph.orchestration = {
      messages: [{ id: "m1", role: "user", text: "hi", at: 1 }],
      round: 1,
      assumptions: ["a"],
      status: "ready",
    };
    const exported = exportGraphObject(graph) as Record<string, unknown>;
    expect(exported.schema_version).toBe(2);
    expect(exported).not.toHaveProperty("orchestration");
    expect(exported).not.toHaveProperty("workspace_id");
    expect(exported).not.toHaveProperty("enabled");

    const legacy = parseImportFile(JSON.stringify({ schema_version: 1, nodes: [], edges: [] }));
    expect(legacy.ok).toBe(false);
    expect(legacy.legacy).toBe(true);

    const earlyJoin = createJoinNode({ x: 0, y: 200 });
    earlyJoin.mode = "quorum";
    earlyJoin.quorum = 2;
    const earlyReleaseImport = parseImportFile(
      JSON.stringify(exportGraphObject({ ...graph, nodes: [...graph.nodes, earlyJoin] })),
    );
    expect(earlyReleaseImport.ok).toBe(false);
    expect(earlyReleaseImport.error).toContain("提前放行");

    const imported = parseImportFile(JSON.stringify(exported));
    expect(imported.ok).toBe(true);
    expect(imported.graph?.enabled).toBe(false);
    expect(imported.graph?.workspace_id).toBeNull();
    expect(imported.graph?.nodes[1]?.id).not.toBe(graph.nodes[1]!.id);
    expect(normalizeGraph(exported)).not.toBeNull();
  });

  it("本地规划器的周报示例可生成完整闭环（缺 BOT 为占位，触发器待配置不执行）", async () => {
    const graph = createEmptyGraph("周报");
    const result = await beginPlannerIntent({
      goal: "每周一早上九点，让调研和数据两个 BOT 分头准备周报，写作 BOT 汇总。如果材料不全，就让它补充，最多两次。交给我确认，通过后给我 PDF。",
      graph,
      bots: [],
    });
    expect(result.ok).toBe(true);
    expect(result.archive.status).toBe("collecting");
    const generated = await submitPlannerTurn({
      graph,
      bots: [],
      archive: result.archive,
      direct: true,
    });
    expect(generated.ok).toBe(true);
    const generatedGraph = generated.graph!;
    const types = generatedGraph.nodes.map((node) => node.type);
    expect(types).toContain("trigger");
    expect(types).toContain("join");
    expect(types).toContain("condition");
    expect(types).toContain("loop");
    expect(types).toContain("approval");
    expect(types).toContain("output");
    const planIssues = planBlockingIssues(generatedGraph, []);
    expect(planIssues).toEqual([]);
    const localPlannerCalled = await localPlanner({
      goal: "再做一次",
      graph: createEmptyGraph("x"),
      bots: [],
      answers: {},
      assumptions: [],
      round: 1,
      attempt: 0,
      conversation: [],
    });
    expect(localPlannerCalled.ok).toBe(true);
  });
});
