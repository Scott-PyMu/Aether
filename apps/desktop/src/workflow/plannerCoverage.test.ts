import { describe, expect, it } from "vitest";

import { t } from "../i18n";
import {
  applyOperations,
  createApprovalNode,
  createBotNode,
  createEdge,
  createEmptyGraph,
  createOutputNode,
  createTriggerNode,
  findNode,
  validateGraph,
  type BotNode,
  type TriggerNode,
  type WorkflowGraph,
} from "./graph";
import {
  MAX_PLANNER_REPAIRS,
  MAX_PLANNER_ROUNDS,
  beginPlannerIntent,
  buildPlannerInput,
  conditionFieldOptions,
  createModelPlanner,
  describeOperations,
  emptyArchive,
  ensureCompleteField,
  excludeOrchestration,
  generateGraphFromPlan,
  localPlanner,
  planBlockingIssues,
  plannerBotContext,
  previewPlanGraph,
  questionsFor,
  submitPlannerTurn,
  type PlannerBot,
  type PlannerContext,
  type PlannerFn,
} from "./planner";

const BOTS: PlannerBot[] = [
  { id: "b-research", name: "调研 BOT", description: "资料调研", tools: ["read"], authorized: true },
  { id: "b-data", name: "数据 BOT", description: "整理数据", tools: [], authorized: true },
  { id: "b-write", name: "写作 BOT", description: "撰写汇总", tools: [], authorized: true },
  { id: "b-layout", name: "排版 BOT", description: "排版成稿", tools: [], authorized: false },
  { id: "b-fix", name: "补充 BOT", description: "补充材料", tools: [], authorized: true },
  { id: "b-arch", name: "归档 BOT", description: "旧", tools: [], authorized: true, archived: true },
];

function context(overrides: Partial<PlannerContext> = {}): PlannerContext {
  return {
    goal: "每周一早上九点，让调研和数据两个 BOT 分头准备周报，写作 BOT 汇总。如果材料不全就补充，最多两次。交给我确认，通过后给我 PDF。",
    graph: createEmptyGraph("new"),
    bots: BOTS,
    answers: {},
    assumptions: [],
    round: 1,
    attempt: 0,
    conversation: [],
    ...overrides,
  };
}

function simpleGraph(): WorkflowGraph {
  const trigger = createTriggerNode({ x: 0, y: 0 }, { kind: "schedule", expression: "0 9 * * 1" });
  const bot = createBotNode({ x: 200, y: 0 }, { id: "b-write", name: "写作 BOT" });
  bot.allow_workflow = true;
  const output = createOutputNode({ x: 400, y: 0 });
  let graph = createEmptyGraph("simple");
  graph.workspace_id = "ws";
  graph = applyOperations(graph, [
    { kind: "add_node", node: trigger },
    { kind: "add_node", node: bot },
    { kind: "add_node", node: output },
    { kind: "connect", edge: createEdge({ from_node: trigger.id, to_node: bot.id, artifact: "a" }) },
    { kind: "connect", edge: createEdge({ from_node: bot.id, to_node: output.id, artifact: "b" }) },
  ]);
  return graph;
}

describe("planner 规则/本地规划器", () => {
  it("问题决策：相关追问、已答过滤与后续轮次条件问题", () => {
    const initial = questionsFor("帮我搭个流程", {}, 1);
    expect(initial.map((q) => q.id)).toEqual(["trigger", "output"]);
    expect(questionsFor("如果材料不全怎么办", {}, 1).map((q) => q.id)).toContain("condition");
    expect(questionsFor("需要审批，最多补充 2 次", {}, 1).map((q) => q.id)).toEqual(
      expect.arrayContaining(["loop", "approval"]),
    );
    expect(questionsFor("帮我搭个流程", { trigger: "x", output: "y" }, 1)).toEqual([]);
    expect(questionsFor("帮我搭个流程", { trigger: " ", output: "y" }, 1).map((q) => q.id)).toEqual(["trigger"]);
    expect(questionsFor("帮我搭个流程", {}, 2).map((q) => q.id)).toContain("condition");
  });

  it("周报、通用、触发器解析、角色与增量规划分支", async () => {
    // 周报模板：完整路径（缺 BOT 占位/已有 BOT 匹配/布局/确认/循环/PDF）
    const weekly = await localPlanner(context({ goal: "每周一早上九点，让调研、数据、写作、排版 BOT 分头准备周报，材料不全就补充，最多两次，交给我确认后给我 PDF。" }));
    expect(weekly.ok).toBe(true);
    if (weekly.ok) {
      expect(weekly.proposal.operations.some((op) => op.kind === "add_node" && op.node?.type === "loop")).toBe(true);
      expect(weekly.proposal.operations.some((op) => op.kind === "add_node" && op.node?.type === "approval")).toBe(true);
      expect(weekly.proposal.operations.some((op) => op.kind === "add_node" && op.node?.type === "output")).toBe(true);
    }
    // 周报模板：无确认/无循环/无排版/文档与默认交付物
    const simpleWeekly = await localPlanner(context({
      goal: "每天九点准备周报文档",
      answers: { trigger: "每天 09:00" },
    }));
    expect(simpleWeekly.ok).toBe(true);
    const generic = await localPlanner(context({
      goal: "帮我搭一个流程，研究、数据并行执行，最后输出报告",
      bots: [],
    }));
    expect(generic.ok).toBe(true);
    if (generic.ok) {
      expect(generic.proposal.operations.some((op) => op.kind === "add_node" && op.node?.type === "join")).toBe(true);
      expect(generic.proposal.assumptions?.length).toBeGreaterThan(0);
    }
    // 通用串行、无角色、PDF/默认输出
    const serial = await localPlanner(context({ goal: "按顺序写文档", bots: [] }));
    expect(serial.ok).toBe(true);
    const noRole = await localPlanner(context({ goal: "每天九点运行", bots: [] }));
    expect(noRole.ok).toBe(true);
    const unknownGoal = await localPlanner(context({ goal: "随便弄一下", bots: [], answers: { trigger: "随便" } }));
    expect(unknownGoal.ok).toBe(true);
    if (unknownGoal.ok) {
      expect(unknownGoal.proposal.assumptions).toContain(t("wf.planner.i18n.67"));
    }
    // 触发器解析覆盖：每周、每天、分钟、小时、cron、任务、事件各类型、纯数字 cron、未知
    const triggerCases: Array<[string, string]> = [
      ["每周三上午十点", "schedule"],
      ["每天 08:30", "schedule"],
      ["每 15 分钟", "schedule"],
      ["每 6 小时", "schedule"],
      ["0 9 * * 1", "schedule"],
      ["任务到期时", "task"],
      ["会话收到新消息时", "event"],
      ["助手回合结束时", "event"],
      ["工作流运行完成时", "event"],
      ["任务状态变化时", "task_or_event"],
      ["待配置跳过", "pending"],
      ["30 8 1 * *", "schedule"],
      ["随便写点", "pending"],
    ];
    for (const [answer, kind] of triggerCases) {
      const result = await localPlanner(context({
        goal: "简单流程",
        bots: [],
        answers: { trigger: answer },
      }));
      expect(result.ok, answer).toBe(true);
      if (result.ok) {
        const added = result.proposal.operations.find((op) => op.kind === "add_node" && op.node?.type === "trigger");
        const trigger = added?.node as TriggerNode | undefined;
        if (kind === "task_or_event") {
          expect(["task", "event"]).toContain(trigger?.trigger.kind);
        } else {
          expect(trigger?.trigger.kind, answer).toBe(kind);
        }
      }
    }
    // 无答案但原话中含定时片段
    const weeklyLoose = await localPlanner(context({ goal: "每周二早上八点整理资料并写作", bots: [], answers: { trigger: "随便" } }));
    expect(weeklyLoose.ok).toBe(true);
    const fallbackSchedule = await localPlanner(context({ goal: "每天定时整理资料并写作", bots: [] }));
    expect(fallbackSchedule.ok).toBe(true);
    // 非法间隔走 fallback
    const badInterval = await localPlanner(context({ goal: "每 45 分钟执行写作", bots: [] }));
    expect(badInterval.ok).toBe(true);

    // 增量：插入确认、无产出、无入边、已有确认
    const base = simpleGraph();
    const addApproval = await localPlanner({ ...context({ graph: base }), goal: "在交付前加我确认" });
    expect(addApproval.ok).toBe(true);
    if (addApproval.ok) {
      expect(addApproval.proposal.operations.some((op) => op.kind === "add_node" && op.node?.type === "approval")).toBe(true);
    }
    const noOutput = createEmptyGraph("x");
    noOutput.nodes = [createTriggerNode({ x: 0, y: 0 }, { kind: "schedule", expression: "0 9 * * *" })];
    const noOutputResult = await localPlanner({ ...context({ graph: noOutput }), goal: "加确认" });
    expect(noOutputResult.ok).toBe(false);
    const isolatedOutput = createEmptyGraph("x");
    isolatedOutput.nodes = [createOutputNode({ x: 0, y: 0 })];
    const noIncoming = await localPlanner({ ...context({ graph: isolatedOutput }), goal: "在交付前加确认" });
    expect(noIncoming.ok).toBe(false);
    const withApproval = await localPlanner({ ...context({ graph: base }), goal: "在交付前加确认" });
    expect(withApproval.ok).toBe(true);
    if (withApproval.ok) {
      const next = applyOperations(base, withApproval.proposal.operations);
      const again = await localPlanner({ ...context({ graph: next }), goal: "在交付前加确认" });
      expect(again.ok).toBe(false);
    }

    // 增量：修改触发器（schedule/task/event/pending/无触发/无法识别）
    for (const [goal, expectedTitle] of [
      ["把触发器改成每周二 8:00", "定时触发"],
      ["把触发器改成任务", "任务触发"],
      ["把触发器改成事件", "事件触发"],
      ["把触发器改成暂不确定", "待配置触发器"],
    ] as const) {
      const result = await localPlanner({ ...context({ graph: base }), goal });
      expect(result.ok, goal).toBe(true);
      if (result.ok) {
        const op = result.proposal.operations.find((item) => item.kind === "update_node");
        expect(op?.node?.title).toBe(expectedTitle);
      }
    }
    const noTriggerGraph = createEmptyGraph("x");
    noTriggerGraph.nodes = [createOutputNode({ x: 0, y: 0 })];
    expect((await localPlanner({ ...context({ graph: noTriggerGraph }), goal: "把触发器改成任务" })).ok).toBe(false);
    const badTrigger = await localPlanner({ ...context({ graph: base }), goal: "把触发器改成也许吧" });
    expect(badTrigger.ok).toBe(false);
    if (!badTrigger.ok) expect(badTrigger.error).toContain("没有识别出");

    // 增量：交付前追加 BOT
    const addBot = await localPlanner({ ...context({ graph: base }), goal: "在交付前追加一个调研 BOT" });
    expect(addBot.ok).toBe(true);
    if (addBot.ok) {
      expect(addBot.proposal.operations.some((op) => op.kind === "add_node" && op.node?.type === "bot")).toBe(true);
    }
    const addBotPlaceholder = await localPlanner({
      ...context({ graph: base, bots: [] }),
      goal: "在交付前加一个机器人",
    });
    expect(addBotPlaceholder.ok).toBe(true);
    if (addBotPlaceholder.ok) {
      const placeholders = addBotPlaceholder.proposal.operations.filter(
        (op) => op.kind === "add_node" && op.node?.type === "bot",
      );
      expect(placeholders[0]?.node?.title).toContain("BOT");
    }
    expect((await localPlanner({ ...context({ graph: noTriggerGraph }), goal: "在交付前追加 BOT" })).ok).toBe(false);
    expect((await localPlanner({ ...context({ graph: isolatedOutput }), goal: "在交付前追加 BOT" })).ok).toBe(false);
    const unknownIncremental = await localPlanner({ ...context({ graph: base }), goal: "换个颜色" });
    expect(unknownIncremental.ok).toBe(false);
    // 已知失败返回：错误消息直接带出
    const failedPlanner: PlannerFn = () => ({ ok: false, error: "自定义失败" });
    const directFail = await generateGraphFromPlan({
      goal: "x",
      graph: base,
      archive: { messages: [], round: 1, assumptions: [], status: "collecting" },
      bots: BOTS,
      planner: failedPlanner,
    });
    expect(directFail.ok).toBe(false);
    expect(directFail.error).toBe("自定义失败");
    // localPlanner catch 分支：graph.nodes 访问抛错
    const throwingGraph = {
      ...createEmptyGraph("x"),
      get nodes(): WorkflowGraph["nodes"] {
        throw new Error("图读取失败");
      },
    } as WorkflowGraph;
    const thrown = await localPlanner(context({ graph: throwingGraph }));
    expect(thrown.ok).toBe(false);
    if (!thrown.ok) expect(thrown.error).toContain("图读取失败");
    const throwingNonErrorGraph = {
      ...createEmptyGraph("x"),
      get nodes(): WorkflowGraph["nodes"] {
        throw "字符串错误";
      },
    } as WorkflowGraph;
    const thrownNon = await localPlanner(context({ graph: throwingNonErrorGraph }));
    expect(thrownNon.ok).toBe(false);
    if (!thrownNon.ok) expect(thrownNon.error).toBe(t("wf.planner.i18n.124"));
  });

  it("真实模型规划器规范化、非法操作与错误分支", async () => {
    const okPlanner = createModelPlanner(async () => ({
      proposal: {
        operations: [
          { kind: "add_node", node: { id: "n1", type: "trigger", title: "T", trigger: { kind: "schedule", expression: "0 9 * * *" } } },
          { kind: "update_node", node: { id: "n2", type: "bot", title: "B", bot_id: "b" } },
          { kind: "add_node", node: { id: "n3", type: "bot", title: "内" }, loop_id: "loop1" },
          { kind: "remove_node", node_id: "n1" },
          { kind: "move_nodes", moves: [{ node_id: "n2", position: { x: 1, y: 2 } }] },
          { kind: "connect", edge: { id: "e1", from_node: "n1", to_node: "n2", artifact: "a" } },
          { kind: "update_edge", edge: { id: "e1", from_node: "n1", to_node: "n2", artifact: "b" } },
          { kind: "disconnect", edge_id: "e1" },
          { kind: "update_meta", meta: { name: "N", description: "D", concurrency: "parallel" } },
        ],
        assumptions: "单条假设",
        summary: ["摘要一", "摘要二"],
      },
    }));
    const result = await okPlanner(context());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.proposal.operations).toHaveLength(9);
      expect(result.proposal.assumptions).toEqual(["单条假设"]);
      expect(result.proposal.summary).toEqual(["摘要一", "摘要二"]);
    }
    // 空 operations / 非数组 summary/assumptions
    const empty = await createModelPlanner(async () => ({ proposal: { operations: [] } }))(context());
    expect(empty.ok).toBe(true);
    if (empty.ok) expect(empty.proposal.summary).toEqual(["未产生画布变更"]);
    const nonProd = await createModelPlanner(async () => ({ proposal: { operations: [{ kind: "remove_node", node_id: "x" }], assumptions: 1, summary: 2 } }))(context());
    expect(nonProd.ok).toBe(true);
    // 非法形状逐项
    const invalidProposals: unknown[] = [
      undefined,
      { proposal: null },
      { proposal: { operations: "bad" } },
      { proposal: { operations: [null] } },
      { proposal: { operations: [{ kind: "add_node", node: { id: "x", type: "unknown" } }] } },
      { proposal: { operations: [{ kind: "remove_node", node_id: "" }] } },
      { proposal: { operations: [{ kind: "move_nodes", moves: [] }] } },
      { proposal: { operations: [{ kind: "move_nodes", moves: [{ node_id: "x", position: { x: "bad", y: 0 } }] }] } },
      { proposal: { operations: [{ kind: "connect", edge: {} }] } },
      { proposal: { operations: [{ kind: "disconnect", edge_id: "" }] } },
      { proposal: { operations: [{ kind: "update_meta", meta: {} }] } },
      { proposal: { operations: [{ kind: "update_meta", meta: { name: 1 } }] } },
      { proposal: { operations: [{ kind: "update_meta", meta: { concurrency: "bad" } }] } },
      { proposal: { operations: [{ kind: "update_meta", meta: { extra: "x" } }] } },
      { proposal: { operations: [{ kind: "unknown" }] } },
    ];
    for (const proposal of invalidProposals) {
      const bad = await createModelPlanner(async () => proposal as { proposal?: unknown })(context());
      expect(bad.ok).toBe(false);
    }
    const thrown = await createModelPlanner(async () => {
      throw new Error("模型离线");
    })(context());
    expect(thrown.ok).toBe(false);
    if (!thrown.ok) expect(thrown.error).toContain("模型离线");
    const thrownNon = await createModelPlanner(async () => {
      throw "bad";
    })(context());
    expect(thrownNon.ok).toBe(false);
    // generateGraphFromPlan：非 Error 抛错 fallback
    const thrownFallback = await generateGraphFromPlan({
      goal: "x",
      graph: createEmptyGraph("x"),
      archive: { messages: [], round: 1, assumptions: [], status: "collecting" },
      bots: [],
      planner: () => {
        throw "非 Error";
      },
    });
    expect(thrownFallback.ok).toBe(false);
    if (!thrownFallback.ok) expect(thrownFallback.error).toBe(t("wf.planner.i18n.125"));
    // 模型规划器被 generateGraphFromPlan 调用并规范化
    const run = await generateGraphFromPlan({
      goal: "生成",
      graph: createEmptyGraph("x"),
      archive: { messages: [], round: 1, assumptions: [], status: "collecting" },
      bots: [],
      planner: okPlanner,
      round: 1,
    });
    expect(run.ok).toBe(false);
  });

  it("规划输入/上下文/阻塞/摘要/预览/字段辅助", () => {
    const input = buildPlannerInput("goal", createEmptyGraph("x"), BOTS, [{ role: "user", text: "hi" }]);
    expect((input.bot_catalog as Array<{ id: string }>).map((b) => b.id)).not.toContain("b-arch");
    expect(input.block_capabilities).toHaveLength(6);
    expect(plannerBotContext(BOTS)).toMatchObject({
      "b-research": { exists: true, authorized: true },
      "b-arch": { exists: false, authorized: true },
    });
    expect(planBlockingIssues(createEmptyGraph("x"), BOTS).length).toBeGreaterThan(0);
    const graph = simpleGraph();
    expect(planBlockingIssues(graph, BOTS)).toEqual([]);
    const missingBotGraph = simpleGraph();
    const bot = missingBotGraph.nodes.find((node) => node.type === "bot") as BotNode;
    bot.bot_id = "missing";
    bot.allow_workflow = true;
    expect(planBlockingIssues(missingBotGraph, BOTS).some((issue) => issue.code === "bot_missing")).toBe(true);
    expect(excludeOrchestration({ ...graph, orchestration: emptyArchive() }).orchestration).toBeUndefined();

    const ops = [
      { kind: "add_node" as const, node: createApprovalNode({ x: 0, y: 0 }) },
      { kind: "update_node" as const, node: { ...createOutputNode({ x: 0, y: 0 }), title: "O" } },
      { kind: "connect" as const, edge: createEdge({ from_node: graph.nodes[0]!.id, to_node: graph.nodes[2]!.id, artifact: "x" }) },
      { kind: "connect" as const, edge: createEdge({ from_node: "no", to_node: "no", artifact: "x" }) },
      { kind: "disconnect" as const, edge_id: "e" },
      { kind: "remove_node" as const, node_id: graph.nodes[0]!.id },
      { kind: "remove_node" as const, node_id: "missing" },
    ];
    const described = describeOperations(ops, graph);
    expect(described.length).toBeGreaterThanOrEqual(5);
    const preview = previewPlanGraph(ops.slice(0, 2));
    expect(preview.nodes).toHaveLength(1);
    const botNode = createBotNode({ x: 0, y: 0 }, { id: "b", name: "b" });
    const f1 = ensureCompleteField(botNode);
    const f2 = ensureCompleteField(botNode);
    expect(f1).toBe(f2);
    expect(botNode.fields).toHaveLength(1);
    expect(conditionFieldOptions(graph, graph.nodes[2]!.id).length).toBe(0);
    // createEdge 中未知节点摘要跳过
    expect(describeOperations([{ kind: "connect", edge: createEdge({ from_node: "no", to_node: "no", artifact: "x" }) }], graph)).toEqual([]);
    void validateGraph;
    void findNode;
  });

  it("对话推进：直接生成/轮次上限/无追问/问答 join/假设与修复耗尽", async () => {
    const empty = await beginPlannerIntent({ goal: "   ", graph: createEmptyGraph("x"), bots: BOTS });
    expect(empty.ok).toBe(false);
    const begun = await beginPlannerIntent({
      goal: "每周一早上九点准备周报，写作 BOT 汇总，最多两次补充，交给我确认后给我 PDF",
      graph: createEmptyGraph("x"),
      bots: BOTS,
    });
    expect(begun.ok).toBe(true);
    // 已有 orchestration 且所有问题已答 → 无追问直接生成
    const graphWithOrch = {
      ...createEmptyGraph("x"),
      orchestration: {
        ...emptyArchive(),
        answers: { trigger: "每天 09:00", output: "周报 PDF", condition: "x", loop: "2", approval: "需要" },
      },
    };
    const noQuestions = await beginPlannerIntent({
      goal: "直接开始",
      graph: graphWithOrch,
      bots: BOTS,
    });
    expect(noQuestions.ok).toBe(true);
    // submit：无 goal
    const noGoal = await submitPlannerTurn({
      graph: createEmptyGraph("x"),
      bots: BOTS,
      archive: { ...emptyArchive(), active_goal: undefined },
    });
    expect(noGoal.ok).toBe(false);
    // submit：answers 拼接 / 无文本默认「直接生成」 / 直接生成文本 / 跳过
    const archive = { ...emptyArchive(), active_goal: "准备周报", round: 1, status: "collecting" as const };
    const joined = await submitPlannerTurn({
      graph: createEmptyGraph("x"),
      bots: BOTS,
      archive,
      answers: { trigger: "每天 09:00" },
      direct: true,
      planner: async () => ({ ok: false, error: "stop" }),
    });
    expect(joined.ok).toBe(false);
    const defaultDirect = await submitPlannerTurn({
      graph: createEmptyGraph("x"),
      bots: BOTS,
      archive,
      planner: async () => ({ ok: false, error: "stop" }),
    });
    expect(defaultDirect.ok).toBe(false);
    const skipDirect = await submitPlannerTurn({
      graph: createEmptyGraph("x"),
      bots: BOTS,
      archive,
      text: "跳过",
      planner: async () => ({ ok: false, error: "stop" }),
    });
    expect(skipDirect.ok).toBe(false);
    // 轮次达到上限强制生成
    const maxRound = await submitPlannerTurn({
      graph: createEmptyGraph("x"),
      bots: BOTS,
      archive: { ...archive, round: MAX_PLANNER_ROUNDS },
      planner: async ({ answers }) => {
        expect(answers).toBeDefined();
        return { ok: false, error: "stop" };
      },
    });
    expect(maxRound.ok).toBe(false);
    // 下一轮无问题
    const noNextQuestion = await submitPlannerTurn({
      graph: createEmptyGraph("x"),
      bots: BOTS,
      archive: { ...archive, answers: { trigger: "每天 09:00", output: "x", condition: "x", loop: "2", approval: "y" } },
      answers: { condition: "x", loop: "2", approval: "y" },
      planner: async () => ({ ok: false, error: "stop" }),
    });
    expect(noNextQuestion.ok).toBe(false);
    // 正常进入下一轮
    const nextRound = await submitPlannerTurn({
      graph: createEmptyGraph("x"),
      bots: BOTS,
      archive,
      answers: { trigger: "每天 09:00", output: "周报 PDF" },
      planner: async () => ({ ok: false, error: "stop" }),
    });
    expect(nextRound.ok).toBe(true);
    if (nextRound.ok) expect(nextRound.archive.round).toBe(2);

    // generateGraphFromPlan：无 summary / 带假设去重 / 修复回喂带 fix 与不带 fix
    const plannerOk: PlannerFn = async ({ attempt }) => {
      if (attempt < 1) {
        const output = createOutputNode({ x: 0, y: 0 });
        return {
          ok: true,
          proposal: {
            operations: [{ kind: "add_node", node: output }],
            assumptions: ["", "假设A", "假设A"],
            summary: [],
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
            { kind: "connect", edge: createEdge({ from_node: trigger.id, to_node: output.id, artifact: "x" }) },
          ],
          assumptions: ["假设A", "假设B"],
          summary: ["完成"],
        },
      };
    };
    const generated = await generateGraphFromPlan({
      goal: "生成",
      graph: createEmptyGraph("x"),
      archive: { messages: [], round: 1, assumptions: [], status: "collecting" },
      bots: [],
      planner: plannerOk,
      round: 1,
    });
    expect(generated.ok).toBe(true);
    expect(generated.assumptions).toEqual(["假设A", "假设B"]);
    expect(generated.archive.messages.at(-1)?.text).toContain("完成");

    // 第一轮 issues 无 fix 输出，最终失败信息包含回喂问题
    const noFixPlanner: PlannerFn = async ({ attempt }) => {
      const trigger = createTriggerNode({ x: 0, y: 0 }, { kind: "schedule", expression: "0 9 * * *" });
      return {
        ok: true,
        proposal: {
          operations: [{ kind: "add_node", node: trigger }],
          summary: attempt === 0 ? ["缺产出"] : [],
        },
      };
    };
    const failed = await generateGraphFromPlan({
      goal: "生成",
      graph: createEmptyGraph("x"),
      archive: { messages: [], round: 1, assumptions: [], status: "collecting" },
      bots: [],
      planner: noFixPlanner,
    });
    expect(failed.ok).toBe(false);
    expect(failed.issues?.length).toBeGreaterThan(0);
    if (!failed.ok) expect(failed.error).toContain(`已自动修复 ${MAX_PLANNER_REPAIRS} 次`);

    // 校验器返回 bot_missing（非占位）额外补查路径
    const missingBotPlanner: PlannerFn = async () => {
      const trigger = createTriggerNode({ x: 0, y: 0 }, { kind: "schedule", expression: "0 9 * * *" });
      const bot = createBotNode({ x: 100, y: 0 }, { id: "ghost", name: "Ghost" });
      bot.allow_workflow = true;
      const output = createOutputNode({ x: 300, y: 0 });
      return {
        ok: true,
        proposal: {
          operations: [
            { kind: "add_node", node: trigger },
            { kind: "add_node", node: bot },
            { kind: "add_node", node: output },
            { kind: "connect", edge: createEdge({ from_node: trigger.id, to_node: bot.id, artifact: "a" }) },
            { kind: "connect", edge: createEdge({ from_node: bot.id, to_node: output.id, artifact: "b" }) },
          ],
          summary: ["x"],
        },
      };
    };
    const missing = await generateGraphFromPlan({
      goal: "x",
      graph: createEmptyGraph("x"),
      archive: { messages: [], round: 1, assumptions: [], status: "collecting" },
      bots: BOTS,
      planner: missingBotPlanner,
    });
    expect(missing.ok).toBe(false);
    expect(missing.issues?.some((item) => item.includes("已不存在"))).toBe(true);
    expect(missing.issues?.some((item) => item.includes("（"))).toBe(true);
  });
});
