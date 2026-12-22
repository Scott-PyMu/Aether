import { describe, expect, it } from "vitest";

import {
  applyOperations,
  createBotNode,
  createEdge,
  createEmptyGraph,
  createOutputNode,
  createTriggerNode,
  findNode,
  type GraphOperation,
  type WorkflowGraph,
} from "./graph";
import {
  MAX_PLANNER_REPAIRS,
  MAX_PLANNER_ROUNDS,
  beginPlannerIntent,
  createModelPlanner,
  generateGraphFromPlan,
  submitPlannerTurn,
  type PlannerBot,
  type PlannerFn,
} from "./planner";

const BOTS: PlannerBot[] = [
  { id: "bot_research", name: "调研 BOT", description: "资料调研", tools: ["read"], authorized: true },
  { id: "bot_data", name: "数据 BOT", description: "整理数据表", tools: ["read"], authorized: true },
  { id: "bot_write", name: "写作 BOT", description: "撰写与汇总", tools: ["write"], authorized: true },
  { id: "bot_layout", name: "排版 BOT", description: "排版成稿", tools: ["write"], authorized: true },
  { id: "bot_fix", name: "补充 BOT", description: "补充材料", tools: ["read"], authorized: true },
];

function simpleGraph(): WorkflowGraph {
  const trigger = createTriggerNode({ x: 0, y: 0 }, { kind: "schedule", expression: "0 9 * * 1" });
  const bot = createBotNode({ x: 300, y: 0 }, { id: "bot_write", name: "写作 BOT" });
  bot.allow_workflow = true;
  const output = createOutputNode({ x: 600, y: 0 });
  let graph = createEmptyGraph("simple");
  graph.workspace_id = "ws_1";
  const ops: GraphOperation[] = [
    { kind: "add_node", node: trigger },
    { kind: "add_node", node: bot },
    { kind: "add_node", node: output },
    { kind: "connect", edge: createEdge({ from_node: trigger.id, to_node: bot.id, artifact: "触发信息" }) },
    { kind: "connect", edge: createEdge({ from_node: bot.id, to_node: output.id, artifact: "报告" }) },
  ];
  graph = applyOperations(graph, ops);
  return graph;
}

describe("一句话编排状态机", () => {
  it("首轮最多 3 个短问题并带快捷选项，可随时直接生成", async () => {
    const graph = createEmptyGraph("new");
    const begun = await beginPlannerIntent({
      goal: "每周一早上九点让调研和写作 BOT 准备周报，材料不齐全就补充，交给我确认后给我 PDF",
      graph,
      bots: BOTS,
    });
    expect(begun.ok).toBe(true);
    expect(begun.archive.status).toBe("collecting");
    const questions = begun.archive.pending_questions ?? [];
    expect(questions.length).toBeGreaterThan(0);
    expect(questions.length).toBeLessThanOrEqual(3);
    for (const question of questions) {
      expect(question.quick_options.length).toBeGreaterThan(0);
    }
    const direct = await submitPlannerTurn({
      graph,
      bots: BOTS,
      archive: begun.archive,
      direct: true,
    });
    expect(direct.ok).toBe(true);
    expect(direct.graph).toBeDefined();
    expect(direct.summary?.length).toBeGreaterThan(0);
    expect(direct.graph!.orchestration?.status).toBe("ready");
  });

  it("经历 5 轮追问后强制生成，不发起第 6 轮", async () => {
    const graph = createEmptyGraph("new");
    const bots: PlannerBot[] = [];
    let turn = await beginPlannerIntent({ goal: "帮我搭一个流程", graph, bots });
    expect(turn.ok).toBe(true);
    expect(turn.archive.round).toBe(1);
    for (let round = 1; round <= 4; round += 1) {
      expect(turn.archive.status).toBe("collecting");
      expect((turn.archive.pending_questions ?? []).length).toBeLessThanOrEqual(3);
      turn = await submitPlannerTurn({
        graph,
        bots,
        archive: turn.archive,
        answers: {},
        text: "继续",
      });
      expect(turn.ok).toBe(true);
      expect(turn.archive.round).toBe(round + 1);
    }
    expect(turn.archive.round).toBe(MAX_PLANNER_ROUNDS);
    // 第 5 轮结束后的提交直接生成，不再返回问题。
    const forced = await submitPlannerTurn({
      graph,
      bots,
      archive: turn.archive,
      answers: {},
      text: "继续",
    });
    expect(forced.ok).toBe(true);
    expect(forced.graph).toBeDefined();
    expect(forced.graph!.orchestration?.status).toBe("ready");
    expect(
      forced.graph!.orchestration?.assumptions.some((item) => item.includes("5 轮")),
    ).toBe(true);
    expect(forced.archive.pending_questions ?? []).toEqual([]);
  });

  it("模型不可用或抛出错误时报错且不修改原图", async () => {
    const base = simpleGraph();
    const beforeIds = base.nodes.map((node) => node.id);
    const failing: PlannerFn = () => {
      throw new Error("模型离线");
    };
    const result = await generateGraphFromPlan({
      goal: "在交付前加我确认",
      graph: base,
      archive: {
        messages: [],
        round: 1,
        assumptions: [],
        status: "collecting",
        active_goal: "在交付前加我确认",
      },
      bots: BOTS,
      planner: failing,
    });
    expect(result.ok).toBe(false);
    expect(result.error).toContain("模型离线");
    expect(result.graph).toBeUndefined();
    expect(base.nodes.map((node) => node.id)).toEqual(beforeIds);
  });

  it("首次输出校验失败后最多自动修复 2 次，并把问题回喂", async () => {
    const calls: Array<{ attempt: number; issues?: string[] }> = [];
    const planner: PlannerFn = (context) => {
      calls.push({ attempt: context.attempt, issues: context.issues });
      if (context.attempt < 2) {
        // 缺少产出节点的不完整候选
        const trigger = createTriggerNode({ x: 0, y: 0 }, { kind: "schedule", expression: "0 9 * * *" });
        return {
          ok: true,
          proposal: {
            operations: [{ kind: "add_node", node: trigger }],
            summary: ["只有触发器"],
          },
        };
      }
      const trigger = createTriggerNode({ x: 0, y: 0 }, { kind: "schedule", expression: "0 9 * * *" });
      const output = createOutputNode({ x: 300, y: 0 });
      return {
        ok: true,
        proposal: {
          operations: [
            { kind: "add_node", node: trigger },
            { kind: "add_node", node: output },
            { kind: "connect", edge: createEdge({ from_node: trigger.id, to_node: output.id, artifact: "结果" }) },
          ],
          summary: ["已修复"],
        },
      };
    };
    const result = await generateGraphFromPlan({
      goal: "每天九点生成结果",
      graph: createEmptyGraph("new"),
      archive: { messages: [], round: 1, assumptions: [], status: "collecting" },
      bots: [],
      planner,
      round: 1,
    });
    expect(result.ok).toBe(true);
    expect(calls).toHaveLength(MAX_PLANNER_REPAIRS + 1);
    expect(calls[1]?.issues?.length).toBeGreaterThan(0);
    expect(calls[2]?.issues?.length).toBeGreaterThan(0);
  });

  it("修复耗尽后保持上一有效图并返回错误", async () => {
    let calls = 0;
    const planner: PlannerFn = () => {
      calls += 1;
      const trigger = createTriggerNode({ x: 0, y: 0 }, { kind: "schedule", expression: "0 9 * * *" });
      return {
        ok: true,
        proposal: { operations: [{ kind: "add_node", node: trigger }], summary: [] },
      };
    };
    const result = await generateGraphFromPlan({
      goal: "每天九点",
      graph: createEmptyGraph("new"),
      archive: { messages: [], round: 1, assumptions: [], status: "collecting" },
      bots: [],
      planner,
    });
    expect(result.ok).toBe(false);
    expect(calls).toBe(MAX_PLANNER_REPAIRS + 1);
    expect(result.error).toContain("自动修复");
    expect(result.graph).toBeUndefined();
  });

  it("已有图走增量修改：在交付前插入确认，保留无关节点与标识", async () => {
    const base = simpleGraph();
    const originalIds = base.nodes.map((node) => node.id);
    const originalBotTitle = findNode(base, base.nodes[1]!.id)!.title;
    const generated = await generateGraphFromPlan({
      goal: "在交付前加我确认",
      graph: base,
      archive: {
        messages: [],
        round: 1,
        assumptions: [],
        status: "collecting",
        active_goal: "在交付前加我确认",
      },
      bots: BOTS,
    });
    expect(generated.ok).toBe(true);
    const graph = generated.graph!;
    for (const id of originalIds) {
      expect(findNode(graph, id)).not.toBeNull();
    }
    expect(findNode(graph, base.nodes[1]!.id)?.title).toBe(originalBotTitle);
    const approvals = graph.nodes.filter((node) => node.type === "approval");
    expect(approvals).toHaveLength(1);
    const output = graph.nodes.find((node) => node.type === "output")!;
    const incoming = graph.edges.filter((edge) => edge.to_node === output.id);
    expect(incoming.some((edge) => edge.from_node === approvals[0]!.id)).toBe(true);
  });

  it("带 BOT 目录时周报示例绑定已有 BOT 且条件字段引用稳定", async () => {
    const graph = createEmptyGraph("new");
    const result = await generateGraphFromPlan({
      goal: "每周一早上九点，让调研和数据两个 BOT 分头准备周报，写作 BOT 汇总。如果材料不全，就让它补充，最多两次。交给我确认，通过后给我 PDF。",
      graph,
      archive: {
        messages: [],
        round: 1,
        assumptions: [],
        status: "collecting",
        active_goal: "x",
        answers: { trigger: "每周一 09:00" },
      },
      bots: BOTS,
    });
    expect(result.ok).toBe(true);
    const generated = result.graph!;
    const botNodes = generated.nodes.filter((node) => node.type === "bot");
    expect(botNodes.every((node) => node.bot_id !== null)).toBe(true);
    expect(botNodes.map((node) => node.bot_id)).toContain("bot_research");
    expect(botNodes.map((node) => node.bot_id)).toContain("bot_write");
    const trigger = generated.nodes.find((node) => node.type === "trigger");
    const join = generated.nodes.find((node) => node.type === "join");
    expect(join?.type).toBe("join");
    if (join?.type === "join") {
      expect(join.mode).toBe("all");
      expect(join.quorum).toBeUndefined();
    }
    expect(trigger?.type).toBe("trigger");
    if (trigger?.type === "trigger") {
      expect(trigger.trigger.kind).toBe("schedule");
    }
    const output = generated.nodes.find((node) => node.type === "output");
    expect(output?.type).toBe("output");
    if (output?.type === "output") {
      expect(output.deliverables[0]?.name).toContain("PDF");
    }
  });

  it("真实模型规划器把受限上下文发送到 workflow_plan 并规范化规划 JSON", async () => {
    const calls: unknown[] = [];
    const planner = createModelPlanner(async ({ input }) => {
      calls.push(input);
      const trigger = createTriggerNode({ x: 0, y: 0 }, { kind: "schedule", expression: "0 9 * * *" });
      const output = createOutputNode({ x: 320, y: 0 });
      return {
        proposal: {
          operations: [
            { kind: "add_node", node: trigger },
            { kind: "add_node", node: output },
            {
              kind: "connect",
              edge: createEdge({ from_node: trigger.id, to_node: output.id, artifact: "结果" }),
            },
          ],
          assumptions: "模型假设",
          summary: "生成每日定时流程",
        },
      };
    });
    const result = await generateGraphFromPlan({
      goal: "每天九点生成结果",
      graph: createEmptyGraph("new"),
      archive: {
        messages: [],
        round: 1,
        assumptions: [],
        status: "collecting",
        active_goal: "每天九点生成结果",
      },
      bots: BOTS,
      planner,
      round: 1,
    });
    expect(result.ok).toBe(true);
    expect(result.graph?.nodes).toHaveLength(2);
    expect(result.assumptions).toContain("模型假设");
    expect(result.summary).toEqual(["生成每日定时流程"]);
    expect(calls).toHaveLength(1);
    const sent = calls[0] as Record<string, unknown>;
    expect(sent.goal).toBe("每天九点生成结果");
    expect(sent.current_graph).toBeDefined();
    expect(sent.permissions).toContain("no_tools");
    expect(sent.bot_catalog).toHaveLength(BOTS.length);
  });

  it("真实模型规划器报错或返回非法形状时不修改原图", async () => {
    const base = simpleGraph();
    const offline = createModelPlanner(async () => {
      throw new Error("模型离线");
    });
    const failed = await generateGraphFromPlan({
      goal: "加确认",
      graph: base,
      archive: { messages: [], round: 1, assumptions: [], status: "collecting" },
      bots: BOTS,
      planner: offline,
    });
    expect(failed.ok).toBe(false);
    expect(failed.error).toContain("模型离线");
    expect(failed.graph).toBeUndefined();

    const malformed = createModelPlanner(async () => ({ proposal: { operations: "bad" } }));
    const invalid = await generateGraphFromPlan({
      goal: "加确认",
      graph: base,
      archive: { messages: [], round: 1, assumptions: [], status: "collecting" },
      bots: BOTS,
      planner: malformed,
    });
    expect(invalid.ok).toBe(false);
    expect(invalid.error).toContain("操作列表格式无效");
  });

  it("真实模型规划器不能通过 update_meta 启用工作流或改动工作区", async () => {
    const base = { ...simpleGraph(), enabled: false, workspace_id: "ws-original" };
    const forbidden = createModelPlanner(async () => ({
      proposal: {
        operations: [
          {
            kind: "update_meta",
            meta: { name: "被篡改", enabled: true, workspace_id: "ws-evil" },
          },
        ],
      },
    }));
    const rejected = await generateGraphFromPlan({
      goal: "改名",
      graph: base,
      archive: { messages: [], round: 1, assumptions: [], status: "collecting" },
      bots: BOTS,
      planner: forbidden,
    });
    expect(rejected.ok).toBe(false);
    expect(rejected.graph).toBeUndefined();
    expect(rejected.error).toContain("操作列表格式无效");

    const allowed = createModelPlanner(async () => ({
      proposal: {
        operations: [{ kind: "update_meta", meta: { name: "周报流程", concurrency: "parallel" } }],
      },
    }));
    const generated = await generateGraphFromPlan({
      goal: "改名为周报流程",
      graph: base,
      archive: { messages: [], round: 1, assumptions: [], status: "collecting" },
      bots: BOTS,
      planner: allowed,
    });
    expect(generated.ok).toBe(true);
    expect(generated.graph?.name).toBe("周报流程");
    expect(generated.graph?.concurrency).toBe("parallel");
    expect(generated.graph?.enabled).toBe(false);
    expect(generated.graph?.workspace_id).toBe("ws-original");
  });
});
