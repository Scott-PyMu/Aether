/**
 * 一句话编排：对话状态机 + 规划器契约 + 本地确定性规划器。
 *
 * 设计要点：
 * - 每轮最多 3 个短问题，最多 5 轮追问；用户可随时「直接生成」，第 5 轮结束后强制生成；
 * - 规划器只产出对当前图的增量操作（空图可生成完整候选图）；
 * - 候选先在隔离副本上应用并校验，首次输出后最多自动修复 2 次；
 * - 失败时绝不修改画布，只返回错误与问题列表；成功时返回新图与变更摘要。
 * - 本地规划器不调用模型，离线可用；接入真实模型时替换 PlannerFn 即可复用同一状态机与校验回喂。
 */
import { t } from "../i18n";
import { describeCron, presetToCron, validateCron } from "./cron";
import {
  applyOperations,
  cloneGraph,
  createApprovalNode,
  createBotNode,
  createConditionNode,
  createEdge,
  createEmptyGraph,
  createJoinNode,
  createLoopNode,
  createOutputNode,
  createTriggerNode,
  findNode,
  graphId,
  humanNodeType,
  type BotNode,
  type ChatMessage,
  type ConditionGroup,
  type ConditionLeaf,
  type GraphEdge,
  type GraphIssue,
  type GraphNode,
  type GraphOperation,
  type JoinNode,
  type LoopNode,
  type OrchestrationArchive,
  type OutputField,
  type TriggerConfig,
  type TriggerNode,
  type WorkflowGraph,
  normalizeGraph,
  validateGraph,
  visibleUpstreamFields,
} from "./graph";

export const MAX_PLANNER_ROUNDS = 5;
export const MAX_QUESTIONS_PER_ROUND = 3;
export const MAX_PLANNER_REPAIRS = 2;

export interface PlannerBot {
  id: string;
  name: string;
  description: string;
  tools: string[];
  authorized: boolean;
  archived?: boolean;
}

export interface PlannerQuestion {
  id: string;
  prompt: string;
  quick_options: string[];
}

export interface PlannerContext {
  goal: string;
  graph: WorkflowGraph;
  bots: PlannerBot[];
  answers: Record<string, string>;
  assumptions: string[];
  round: number;
  attempt: number;
  issues?: string[];
  conversation: Array<{ role: "user" | "assistant"; text: string }>;
}

export interface PlannerProposal {
  operations: GraphOperation[];
  assumptions?: string[];
  summary: string[];
}

export type PlannerResult =
  | { ok: true; proposal: PlannerProposal }
  | { ok: false; error: string };

export type PlannerFn = (context: PlannerContext) => PlannerResult | Promise<PlannerResult>;

/** 真实模型规划调用（生产 = `workflowIpc.plan`；测试注入替身）。 */
export type PlannerModelCall = (input: { input: unknown }) => Promise<{ proposal?: unknown }>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizePlannerNode(raw: unknown): GraphNode | null {
  if (!isRecord(raw) || typeof raw.type !== "string") {
    return null;
  }
  const normalized = normalizeGraph({
    schema_version: 2,
    name: "planner",
    description: "",
    workspace_id: null,
    concurrency: "serial",
    enabled: false,
    nodes: [raw],
    edges: [],
    layout: { version: 1 },
  });
  return normalized?.nodes[0] ?? null;
}

function normalizePlannerEdge(raw: unknown): GraphEdge | null {
  if (!isRecord(raw)) {
    return null;
  }
  const normalized = normalizeGraph({
    schema_version: 2,
    name: "planner",
    description: "",
    workspace_id: null,
    concurrency: "serial",
    enabled: false,
    nodes: [],
    edges: [raw],
    layout: { version: 1 },
  });
  return normalized?.edges[0] ?? null;
}

function coercePlannerOperations(raw: unknown): GraphOperation[] | null {
  if (!Array.isArray(raw)) {
    return null;
  }
  const operations: GraphOperation[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item.kind !== "string") {
      return null;
    }
    switch (item.kind) {
      case "add_node":
      case "update_node": {
        const node = normalizePlannerNode(item.node);
        if (!node) {
          return null;
        }
        operations.push({
          kind: item.kind,
          node,
          ...(item.kind === "add_node" &&
          typeof item.loop_id === "string" &&
          item.loop_id.length > 0
            ? { loop_id: item.loop_id }
            : {}),
        });
        break;
      }
      case "remove_node":
        if (typeof item.node_id !== "string" || item.node_id.length === 0) {
          return null;
        }
        operations.push({ kind: "remove_node", node_id: item.node_id });
        break;
      case "move_nodes": {
        if (!Array.isArray(item.moves) || item.moves.length === 0) {
          return null;
        }
        const moves: Array<{ node_id: string; position: { x: number; y: number } }> = [];
        for (const move of item.moves) {
          if (
            !isRecord(move) ||
            typeof move.node_id !== "string" ||
            move.node_id.length === 0 ||
            !isRecord(move.position) ||
            typeof move.position.x !== "number" ||
            typeof move.position.y !== "number" ||
            !Number.isFinite(move.position.x) ||
            !Number.isFinite(move.position.y)
          ) {
            return null;
          }
          moves.push({
            node_id: move.node_id,
            position: { x: move.position.x, y: move.position.y },
          });
        }
        operations.push({ kind: "move_nodes", moves });
        break;
      }
      case "connect":
      case "update_edge": {
        const edge = normalizePlannerEdge(item.edge);
        if (!edge) {
          return null;
        }
        operations.push({ kind: item.kind, edge });
        break;
      }
      case "disconnect":
        if (typeof item.edge_id !== "string" || item.edge_id.length === 0) {
          return null;
        }
        operations.push({ kind: "disconnect", edge_id: item.edge_id });
        break;
      case "update_meta": {
        if (!isRecord(item.meta)) {
          return null;
        }
        // 规划器不得通过 meta 启用工作流、绑定/变更工作区或写入编排存档；
        // 只允许用户可见的名称、描述与并发模式。
        const meta: { name?: string; description?: string; concurrency?: "serial" | "parallel" } =
          {};
        for (const [key, value] of Object.entries(item.meta)) {
          if (key === "name" || key === "description") {
            if (typeof value !== "string") {
              return null;
            }
            meta[key] = value;
          } else if (key === "concurrency") {
            if (value !== "serial" && value !== "parallel") {
              return null;
            }
            meta.concurrency = value;
          } else {
            return null;
          }
        }
        if (Object.keys(meta).length === 0) {
          return null;
        }
        operations.push({ kind: "update_meta", meta });
        break;
      }
      default:
        return null;
    }
  }
  return operations;
}

function stringList(raw: unknown): string[] | undefined {
  if (typeof raw === "string" && raw.trim().length > 0) {
    return [raw.trim()];
  }
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const values = raw.filter(
    (item): item is string => typeof item === "string" && item.trim().length > 0,
  );
  return values.length > 0 ? values : undefined;
}

/**
 * 真实模型规划器：把受限上下文送到 `workflow_plan`，将模型返回的规划 JSON
 * 规范化为 `PlannerProposal`。校验/修复仍由 `generateGraphFromPlan` 统一处理。
 */
export function createModelPlanner(call: PlannerModelCall): PlannerFn {
  return async (context: PlannerContext): Promise<PlannerResult> => {
    const input = {
      ...buildPlannerInput(
        context.goal,
        context.graph,
        context.bots,
        context.conversation,
      ),
      answers: context.answers,
      assumptions: context.assumptions,
      round: context.round,
      attempt: context.attempt,
      issues: context.issues ?? [],
    };
    try {
      const response = await call({ input });
      const proposalValue = response?.proposal;
      if (!isRecord(proposalValue)) {
        return { ok: false, error: t("wf.planner.i18n.1") };
      }
      const operations = coercePlannerOperations(proposalValue.operations);
      if (operations === null) {
        return { ok: false, error: t("wf.planner.i18n.2") };
      }
      return {
        ok: true,
        proposal: {
          operations,
          assumptions: stringList(proposalValue.assumptions),
          summary:
            stringList(proposalValue.summary) ??
            (operations.length > 0
              ? [t("wf.planner.i18n.3", { p0: (operations.length) })]
              : [t("wf.planner.i18n.4")]),
        },
      };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : t("wf.planner.i18n.5"),
      };
    }
  };
}

export interface PlannerSessionResult {
  ok: boolean;
  archive: OrchestrationArchive;
  graph?: WorkflowGraph;
  assumptions?: string[];
  summary?: string[];
  operations?: GraphOperation[];
  error?: string;
  issues?: string[];
}

/** 暴露给规划器的输入：仅包含必要上下文，不包含执行工具、授权或密钥。 */
export function buildPlannerInput(
  goal: string,
  graph: WorkflowGraph,
  bots: PlannerBot[],
  conversation: Array<{ role: "user" | "assistant"; text: string }> = [],
) {
  return {
    goal,
    conversation: conversation.slice(-20),
    current_graph: {
      name: graph.name,
      description: graph.description,
      nodes: graph.nodes,
      edges: graph.edges,
    },
    bot_catalog: bots
      .filter((bot) => !bot.archived)
      .map((bot) => ({
        id: bot.id,
        name: bot.name,
        description: bot.description,
        tool_summary: bot.tools.slice(0, 12),
      })),
    block_capabilities: [
      t("wf.planner.i18n.6"),
      t("wf.planner.i18n.7"),
      t("wf.planner.i18n.8"),
      t("wf.planner.i18n.9"),
      t("wf.planner.i18n.10"),
      t("wf.planner.i18n.11"),
    ],
    artifact_conventions: [
      t("wf.planner.i18n.12"),
      t("wf.planner.i18n.13"),
      t("wf.planner.i18n.14"),
    ],
    validation_limits: {
      max_nodes: 64,
      max_questions_per_round: MAX_QUESTIONS_PER_ROUND,
      max_rounds: MAX_PLANNER_ROUNDS,
      max_repairs: MAX_PLANNER_REPAIRS,
    },
    permissions: "read_only_planning_no_tools_no_bot_creation_no_enable",
  };
}

export function plannerBotContext(bots: PlannerBot[]): Record<string, { exists: boolean; authorized: boolean }> {
  const map: Record<string, { exists: boolean; authorized: boolean }> = {};
  for (const bot of bots) {
    map[bot.id] = { exists: !bot.archived, authorized: bot.authorized };
  }
  return map;
}

/** 规划候选的校验门槛：允许待配置/待授权/待新建占位，拦截图结构与逻辑错误。 */
export function planBlockingIssues(graph: WorkflowGraph, bots: PlannerBot[]): GraphIssue[] {
  const issues = validateGraph(graph, {
    bots: plannerBotContext(bots),
    workspaceOverride: true,
  });
  const allowedCodes = new Set([
    "bot_placeholder",
    "bot_unauthorized",
    "missing_workspace",
    "missing_trigger",
  ]);
  return issues.filter((issue) => {
    if (issue.severity !== "error") {
      return false;
    }
    if (issue.scope === "activation") {
      return false;
    }
    if (issue.scope === "structure") {
      return true;
    }
    return !allowedCodes.has(issue.code);
  });
}

export function emptyArchive(): OrchestrationArchive {
  return {
    messages: [],
    round: 0,
    assumptions: [],
    status: "idle",
  };
}

function message(role: "user" | "assistant", text: string, extra: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: graphId("msg"),
    role,
    text,
    at: Date.now(),
    ...extra,
  };
}

/* ------------------------------------------------------------------ */
/* 追问决策                                                            */
/* ------------------------------------------------------------------ */

interface QuestionCandidate {
  id: string;
  relevant: boolean;
  question: PlannerQuestion;
}

function questionCandidates(goal: string, round: number): QuestionCandidate[] {
  const conditional = /如果|缺|齐全|完整|不全|否则|条件/.test(goal);
  const hasApprovalWording = /确认|审批|通过|交给我/.test(goal);
  const hasLoopWording = /最多|补充|循环|重试|直到/.test(goal);
  const candidates: QuestionCandidate[] = [
    {
      id: "trigger",
      relevant: true,
      question: {
        id: "trigger",
        prompt: t("wf.planner.i18n.15"),
        quick_options: [t("wf.planner.i18n.16"), t("wf.planner.i18n.17"), t("wf.planner.i18n.18"), t("wf.planner.i18n.19"), t("wf.planner.i18n.20")],
      },
    },
    {
      id: "condition",
      relevant: conditional,
      question: {
        id: "condition",
        prompt: t("wf.planner.i18n.21"),
        quick_options: [t("wf.planner.i18n.22"), t("wf.planner.i18n.23")],
      },
    },
    {
      id: "loop",
      relevant: hasLoopWording,
      question: {
        id: "loop",
        prompt: t("wf.planner.i18n.24"),
        quick_options: [t("wf.planner.i18n.25"), t("wf.planner.i18n.26"), t("wf.planner.i18n.20")],
      },
    },
    {
      id: "approval",
      relevant: hasApprovalWording,
      question: {
        id: "approval",
        prompt: t("wf.planner.i18n.27"),
        quick_options: [t("wf.planner.i18n.28"), t("wf.planner.i18n.29")],
      },
    },
    {
      id: "output",
      relevant: true,
      question: {
        id: "output",
        prompt: t("wf.planner.i18n.30"),
        quick_options: [t("wf.planner.i18n.31"), t("wf.planner.i18n.32"), t("wf.planner.i18n.33")],
      },
    },
  ];
  // 首轮优先展示最相关的 3 个；后续轮次继续询问尚未回答的问题。
  return candidates.map((candidate) => ({
    ...candidate,
    relevant: candidate.relevant || (round >= 2 && candidate.id === "condition"),
  }));
}

export function questionsFor(
  goal: string,
  answers: Record<string, string>,
  round: number,
): PlannerQuestion[] {
  const pending = questionCandidates(goal, round).filter((candidate) => {
    if (!candidate.relevant) {
      return false;
    }
    const answer = answers[candidate.id];
    if (answer !== undefined && answer.trim().length > 0) {
      return false;
    }
    return true;
  });
  return pending.slice(0, MAX_QUESTIONS_PER_ROUND).map((candidate) => candidate.question);
}

/* ------------------------------------------------------------------ */
/* 本地规划器                                                          */
/* ------------------------------------------------------------------ */

function roleTokens(): Array<{ token: string; words: string[]; persona: string }> {
  return [
    { token: t("wf.planner.i18n.34"), words: [t("wf.planner.i18n.34"), t("wf.planner.i18n.35"), t("wf.planner.i18n.36")], persona: t("wf.planner.i18n.37") },
    { token: t("wf.planner.i18n.38"), words: [t("wf.planner.i18n.38"), t("wf.planner.i18n.39"), t("wf.planner.i18n.40")], persona: t("wf.planner.i18n.41") },
    { token: t("wf.planner.i18n.42"), words: [t("wf.planner.i18n.42"), t("wf.planner.i18n.43"), t("wf.planner.i18n.44"), t("wf.planner.i18n.45"), t("wf.planner.i18n.46")], persona: t("wf.planner.i18n.47") },
    { token: t("wf.planner.i18n.48"), words: [t("wf.planner.i18n.48"), t("wf.planner.i18n.49"), t("wf.planner.i18n.50")], persona: t("wf.planner.i18n.51") },
    { token: t("wf.planner.i18n.52"), words: [t("wf.planner.i18n.52"), t("wf.planner.i18n.53"), t("wf.planner.i18n.54"), t("wf.planner.i18n.55")], persona: t("wf.planner.i18n.56") },
    { token: t("wf.planner.i18n.57"), words: [t("wf.planner.i18n.57"), t("wf.planner.i18n.58"), t("wf.planner.i18n.59")], persona: t("wf.planner.i18n.60") },
    { token: t("wf.planner.i18n.61"), words: [t("wf.planner.i18n.61"), t("wf.planner.i18n.62")], persona: t("wf.planner.i18n.63") },
    { token: t("wf.planner.i18n.64"), words: [t("wf.planner.i18n.64"), t("wf.planner.i18n.65")], persona: t("wf.planner.i18n.66") },
  ];
}

function findRoleTokens(goal: string): Array<{ token: string; persona: string }> {
  const found: Array<{ token: string; persona: string; index: number }> = [];
  for (const role of roleTokens()) {
    let first = -1;
    for (const word of role.words) {
      const index = goal.indexOf(word);
      if (index >= 0 && (first < 0 || index < first)) {
        first = index;
      }
    }
    if (first >= 0) {
      found.push({ token: role.token, persona: role.persona, index: first });
    }
  }
  found.sort((a, b) => a.index - b.index);
  return found.map(({ token, persona }) => ({ token, persona }));
}

function matchBot(token: string, bots: PlannerBot[], goal: string): PlannerBot | null {
  const active = bots.filter((bot) => !bot.archived);
  const direct = active.find(
    (bot) => bot.name.includes(token) || token.includes(bot.name.replace(/\s*BOT\s*/i, "")),
  );
  if (direct) {
    return direct;
  }
  // 名称匹配不到时，尝试用描述中的关键词匹配原话。
  const byGoal = active.find((bot) => {
    if (!bot.description) {
      return false;
    }
    return goal.includes(bot.name) || (bot.description.includes(token) && bot.name.length > 0);
  });
  return byGoal ?? null;
}

function makeField(name: string, type: OutputField["type"], description: string): OutputField {
  return { id: graphId("field"), name, type, description };
}

function parseTriggerFromText(text: string): TriggerConfig | null {
  const normalized = text.trim();
  if (!normalized) {
    return null;
  }
  if (/暂不确定|待配置|先不选|不知道|跳过/.test(normalized)) {
    return { kind: "pending" };
  }
  const weekdays: Record<string, number> = {
    一: 1,
    二: 2,
    三: 3,
    四: 4,
    五: 5,
    六: 6,
    日: 0,
    天: 0,
  };
  const weekly = /每周([一二三四五六日天])/.exec(normalized);
  const daily = /每天|每日/.test(normalized);
  const timeMatch = /(\d{1,2})\s*(?::|点|时)\s*(\d{1,2})?/.exec(normalized);
  const hour = timeMatch ? Math.min(23, Math.max(0, Number(timeMatch[1]))) : 9;
  const minute = timeMatch?.[2] ? Math.min(59, Math.max(0, Number(timeMatch[2]))) : 0;
  if (weekly) {
    const day = weekdays[weekly[1]!] ?? 1;
    return { kind: "schedule", expression: `${minute} ${hour} * * ${day}` };
  }
  if (daily) {
    return { kind: "schedule", expression: `${minute} ${hour} * * *` };
  }
  const minuteInterval = /每\s*(\d+)\s*分钟/.exec(normalized);
  if (minuteInterval) {
    const result = presetToCron({ kind: "minutes", interval: Number(minuteInterval[1]) });
    if (result.ok && result.expression) {
      return { kind: "schedule", expression: result.expression };
    }
  }
  const hourInterval = /每\s*(\d+)\s*小时/.exec(normalized);
  if (hourInterval) {
    const result = presetToCron({ kind: "hours", interval: Number(hourInterval[1]) });
    if (result.ok && result.expression) {
      return { kind: "schedule", expression: result.expression };
    }
  }
  if (/定时|每天|每周|点|cron|\*/.test(normalized) && normalized.split(/\s+/).length === 5) {
    if (validateCron(normalized).valid) {
      return { kind: "schedule", expression: normalized.trim() };
    }
  }
  if (/任务/.test(normalized)) {
    return { kind: "task", entry_label: "" };
  }
  if (/事件|会话|回合|运行完成/.test(normalized)) {
    const eventKind = /回合/.test(normalized)
      ? "assistant_turn_end"
      : /任务/.test(normalized)
        ? "task_status_changed"
        : /运行完成/.test(normalized)
          ? "workflow_run_completed"
          : "session_user_message";
    return { kind: "event", event_kind: eventKind };
  }
  if (/^\d+(\s+\d+){4}$/.test(normalized)) {
    return { kind: "schedule", expression: normalized };
  }
  return null;
}

function resolveTriggerConfig(goal: string, answers: Record<string, string>, assumptions: string[]): TriggerConfig {
  const answer = answers.trigger;
  if (answer) {
    const parsed = parseTriggerFromText(answer);
    if (parsed) {
      return parsed;
    }
  }
  const fromGoal = parseTriggerFromText(goal);
  if (fromGoal) {
    return fromGoal;
  }
  // 原话里可能只写了“每周一早上九点”这类片段，再做一次宽松解析。
  const weekly = /每周([一二三四五六日天])[^。，,\n]{0,12}?(\d{1,2})\s*点/.exec(goal);
  if (weekly) {
    const days: Record<string, number> = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 0, 天: 0 };
    const hour = Math.min(23, Math.max(0, Number(weekly[2])));
    return { kind: "schedule", expression: `0 ${hour} * * ${days[weekly[1]!] ?? 1}` };
  }
  if (/定时|每周|每天|每\s*\d+\s*(分钟|小时)/.test(goal)) {
    const fallback = parseTriggerFromText(goal.replace(/早上|上午/g, ""));
    if (fallback && fallback.kind !== "pending") {
      return fallback;
    }
    return { kind: "schedule", expression: "0 9 * * 1" };
  }
  assumptions.push(t("wf.planner.i18n.67"));
  return { kind: "pending" };
}

interface CreatedBotRef {
  node: BotNode;
  role: string;
}

function resolveRoleBot(
  role: { token: string; persona: string },
  position: { x: number; y: number },
  bots: PlannerBot[],
  goal: string,
  assumptions: string[],
): CreatedBotRef {
  const matched = matchBot(role.token, bots, goal);
  if (matched) {
    const node = createBotNode(position, { id: matched.id, name: matched.name });
    node.allow_workflow = matched.authorized;
    return { node, role: role.token };
  }
  const suggestedName = `${role.token} BOT`;
  const node = createBotNode(position, {
    id: null,
    name: suggestedName,
    suggested: {
      name: suggestedName,
      persona: role.persona,
      model: "",
      tools: [],
    },
  });
  node.placeholder = true;
  node.allow_workflow = false;
  assumptions.push(t("wf.planner.i18n.68", { p0: (role.token), p1: (suggestedName) }));
  return { node, role: role.token };
}

function leaf(
  nodeId: string,
  fieldId: string,
  operator: ConditionLeaf["operator"],
  value: string,
): ConditionLeaf {
  return {
    kind: "leaf",
    id: graphId("leaf"),
    field: { node_id: nodeId, field_id: fieldId },
    operator,
    value,
  };
}

function conditionGroupOf(items: ConditionGroup["items"], combinator: "all" | "any" = "all"): ConditionGroup {
  return { kind: "group", id: graphId("grp"), combinator, items };
}

function planWeeklyReport(
  goal: string,
  answers: Record<string, string>,
  bots: PlannerBot[],
  assumptions: string[],
): GraphOperation[] {
  const operations: GraphOperation[] = [];
  const add = (node: GraphNode, loopId?: string | null) => {
    operations.push({ kind: "add_node", node, loop_id: loopId ?? null });
    return node;
  };
  const connect = (
    from: GraphNode,
    to: GraphNode,
    artifact: string,
    fromPort = "out",
  ) => {
    const edge = createEdge({
      from_node: from.id,
      from_port: fromPort,
      to_node: to.id,
      artifact,
    });
    operations.push({ kind: "connect", edge });
    return edge;
  };

  const triggerConfig = resolveTriggerConfig(goal, answers, assumptions);
  const trigger = add(createTriggerNode({ x: 40, y: 240 }, triggerConfig)) as TriggerNode;

  const roles = findRoleTokens(goal);
  const tokens = new Set(roles.map((role) => role.token));
  if (!tokens.has(t("wf.planner.i18n.34"))) {
    roles.unshift({ token: t("wf.planner.i18n.34"), persona: t("wf.planner.i18n.37") });
  }
  if (!tokens.has(t("wf.planner.i18n.38"))) {
    roles.splice(Math.min(1, roles.length), 0, { token: t("wf.planner.i18n.38"), persona: t("wf.planner.i18n.41") });
  }
  if (!tokens.has(t("wf.planner.i18n.42"))) {
    roles.push({ token: t("wf.planner.i18n.42"), persona: t("wf.planner.i18n.47") });
  }
  const roleOf = (token: string) =>
    roles.find((role) => role.token === token) ?? {
      token,
      persona: roleTokens().find((item) => item.token === token)?.persona ?? t("wf.planner.i18n.69"),
    };

  const research = resolveRoleBot(roleOf(t("wf.planner.i18n.34")), { x: 330, y: 80 }, bots, goal, assumptions);
  const data = resolveRoleBot(roleOf(t("wf.planner.i18n.38")), { x: 330, y: 260 }, bots, goal, assumptions);
  add(research.node);
  add(data.node);

  const join = add(createJoinNode({ x: 620, y: 160 })) as JoinNode;
  join.mode = "all";

  const writer = resolveRoleBot(roleOf(t("wf.planner.i18n.42")), { x: 880, y: 160 }, bots, goal, assumptions);
  // 写作 BOT 声明「材料齐全」字段，供条件与循环退出使用。
  const completeField = makeField(t("wf.planner.i18n.70"), "boolean", t("wf.planner.i18n.71"));
  writer.node.fields = [completeField];
  add(writer.node);

  const condition = add(createConditionNode({ x: 1160, y: 160 }, t("wf.planner.i18n.72"))) as ReturnType<
    typeof createConditionNode
  >;
  const approvedLeaf = leaf(writer.node.id, completeField.id, "is_true", "");
  const branchId = condition.branches[0]!.id;
  condition.branches = [
    {
      id: branchId,
      label: t("wf.planner.i18n.73"),
      condition: conditionGroupOf([approvedLeaf]),
    },
  ];

  const needsApproval =
    /确认|审批|通过|交给我/.test(goal) ||
    /需要/.test(answers.approval ?? "") ||
    (answers.approval === undefined && /交给我|确认/.test(goal));
  const approval = needsApproval ? (add(createApprovalNode({ x: 1760, y: 160 })) as ReturnType<typeof createApprovalNode>) : null;
  if (needsApproval && approval) {
    assumptions.push(t("wf.planner.i18n.74"));
  }

  const wantsLoop = /最多|补充|循环|缺|如果/.test(goal) || answers.loop !== undefined;
  const loop = wantsLoop ? (add(createLoopNode({ x: 1430, y: 360 }, t("wf.planner.i18n.75"))) as LoopNode) : null;
  let supplement: CreatedBotRef | null = null;
  if (loop) {
    const maxIterations = parseLoopLimit(answers.loop ?? goal);
    loop.max_iterations = maxIterations;
    supplement = resolveRoleBot(roleOf(t("wf.planner.i18n.48")), { x: 24, y: 24 }, bots, goal, assumptions);
    const supplementField = makeField(t("wf.planner.i18n.70"), "boolean", t("wf.planner.i18n.76"));
    supplement.node.fields = [supplementField];
    add(supplement.node, loop.id);
    loop.exit_condition = conditionGroupOf([
      leaf(supplement.node.id, supplementField.id, "is_true", ""),
    ]);
    assumptions.push(t("wf.planner.i18n.77", { p0: (maxIterations) }));
  }

  const hasLayoutRole = tokens.has(t("wf.planner.i18n.52")) || /排版|PDF|pdf/.test(goal);
  const layout = hasLayoutRole ? resolveRoleBot(roleOf(t("wf.planner.i18n.52")), { x: 2040, y: 160 }, bots, goal, assumptions) : null;
  if (layout) {
    add(layout.node);
  }

  const outputArtifact = /PDF|pdf/.test(goal)
    ? t("wf.planner.i18n.31")
    : /文档|word|Word/.test(goal)
      ? t("wf.planner.i18n.32")
      : t("wf.planner.i18n.78");
  const output = add(createOutputNode({ x: layout ? 2320 : 2020, y: 160 }, t("wf.planner.i18n.79"))) as ReturnType<
    typeof createOutputNode
  >;

  connect(trigger, research.node, t("wf.planner.i18n.80"));
  connect(trigger, data.node, t("wf.planner.i18n.80"));
  connect(research.node, join, t("wf.planner.i18n.81"));
  connect(data.node, join, t("wf.planner.i18n.82"));
  connect(join, writer.node, t("wf.planner.i18n.83"));
  connect(writer.node, condition, t("wf.planner.i18n.84"));

  const branchTarget: GraphNode = approval ?? layout?.node ?? output;
  if (loop) {
    connect(condition, loop, t("wf.planner.i18n.85"), "else");
    connect(condition, branchTarget, needsApproval ? t("wf.planner.i18n.44") : t("wf.planner.i18n.86"), branchId);
    connect(loop, branchTarget, needsApproval ? t("wf.planner.i18n.87") : t("wf.planner.i18n.88"));
  } else {
    connect(condition, branchTarget, t("wf.planner.i18n.44"), branchId);
    connect(condition, branchTarget, t("wf.planner.i18n.89"), "else");
  }
  let current: GraphNode = branchTarget;
  if (approval && layout) {
    connect(approval, layout.node, t("wf.planner.i18n.90"));
    current = layout.node;
  }
  if (current !== output) {
    connect(current, output, outputArtifact);
  }
  // 产出交付物显式登记展示名。
  const outputNode = output;
  outputNode.deliverables = [];
  for (const op of operations) {
    if (op.kind === "connect" && op.edge?.to_node === outputNode.id) {
      outputNode.deliverables.push({ edge_id: op.edge.id, name: outputArtifact });
    }
  }
  return operations;
}

function parseLoopLimit(text: string): number {
  const match = /(?:最多|上限|循环)?\s*([一二两三四五\d]+)\s*(?:次|轮)/.exec(text);
  if (!match) {
    return 2;
  }
  const map: Record<string, number> = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5 };
  const raw = match[1]!;
  const value = /^\d+$/.test(raw) ? Number(raw) : map[raw] ?? 2;
  return Math.min(50, Math.max(1, value));
}

function planGeneric(
  goal: string,
  answers: Record<string, string>,
  bots: PlannerBot[],
  assumptions: string[],
): GraphOperation[] {
  const operations: GraphOperation[] = [];
  const add = (node: GraphNode, loopId?: string | null) => {
    operations.push({ kind: "add_node", node, loop_id: loopId ?? null });
    return node;
  };
  const connect = (from: GraphNode, to: GraphNode, artifact: string, fromPort = "out") => {
    const edge = createEdge({ from_node: from.id, from_port: fromPort, to_node: to.id, artifact });
    operations.push({ kind: "connect", edge });
    return edge;
  };

  const trigger = add(createTriggerNode({ x: 40, y: 160 }, resolveTriggerConfig(goal, answers, assumptions)));
  const roles = findRoleTokens(goal);
  if (roles.length === 0) {
    roles.push({ token: t("wf.planner.i18n.91"), persona: t("wf.planner.i18n.92") });
  }
  const created: CreatedBotRef[] = [];
  let cursorX = 330;
  for (const role of roles) {
    const ref = resolveRoleBot(role, { x: cursorX, y: 160 }, bots, goal, assumptions);
    add(ref.node);
    created.push(ref);
    cursorX += 280;
  }
  const parallel = created.length > 1 && /并行|分头|同时|一起/.test(goal);
  let last: GraphNode = trigger;
  if (parallel) {
    for (const ref of created) {
      connect(trigger, ref.node, t("wf.planner.i18n.80"));
    }
    const join = add(createJoinNode({ x: cursorX, y: 160 })) as JoinNode;
    join.mode = "all";
    for (const ref of created) {
      connect(ref.node, join, t("wf.planner.i18n.93", { p0: (ref.role) }));
    }
    last = join;
    cursorX += 280;
  } else {
    for (const ref of created) {
      connect(last, ref.node, last === trigger ? t("wf.planner.i18n.80") : t("wf.planner.i18n.94"));
      last = ref.node;
    }
  }
  const artifact = /PDF|pdf/.test(goal)
    ? t("wf.planner.i18n.95")
    : /文档|报告/.test(goal)
      ? t("wf.planner.i18n.96")
      : t("wf.planner.i18n.97");
  const output = add(createOutputNode({ x: cursorX, y: 160 }, t("wf.planner.i18n.98"))) as ReturnType<typeof createOutputNode>;
  connect(last, output, artifact);
  output.deliverables = [];
  for (const op of operations) {
    if (op.kind === "connect" && op.edge?.to_node === output.id) {
      output.deliverables.push({ edge_id: op.edge.id, name: artifact });
    }
  }
  return operations;
}

function planIncremental(
  goal: string,
  graph: WorkflowGraph,
  bots: PlannerBot[],
  assumptions: string[],
): PlannerResult {
  const trimmed = goal.trim();
  // 1. 在交付前加人工确认
  if (/确认|审批/.test(trimmed) && /加|插入|增加|前/.test(trimmed)) {
    const output = graph.nodes.find((node) => node.type === "output");
    if (!output) {
      return { ok: false, error: t("wf.planner.i18n.99") };
    }
    const incoming = graph.edges.filter((edge) => edge.to_node === output.id);
    if (incoming.length === 0) {
      return { ok: false, error: t("wf.planner.i18n.100") };
    }
    const existingApproval = graph.edges.find(
      (edge) =>
        edge.to_node === output.id &&
        graph.nodes.find((node) => node.id === edge.from_node)?.type === "approval",
    );
    if (existingApproval) {
      return { ok: false, error: t("wf.planner.i18n.101") };
    }
    const operations: GraphOperation[] = [];
    const approval = createApprovalNode({ x: output.position.x - 280, y: output.position.y }, t("wf.planner.i18n.102"));
    operations.push({ kind: "add_node", node: approval });
    for (const edge of incoming) {
      operations.push({ kind: "disconnect", edge_id: edge.id });
      operations.push({
        kind: "connect",
        edge: createEdge({
          from_node: edge.from_node,
          from_port: edge.from_port,
          to_node: approval.id,
          artifact: edge.artifact,
        }),
      });
      operations.push({
        kind: "connect",
        edge: createEdge({
          from_node: approval.id,
          to_node: output.id,
          artifact: t("wf.planner.i18n.90"),
        }),
      });
    }
    assumptions.push(t("wf.planner.i18n.103"));
    return {
      ok: true,
      proposal: {
        operations,
        summary: [t("wf.planner.i18n.104", { p0: (output.title) }), t("wf.planner.i18n.105")],
      },
    };
  }
  // 2. 修改触发器
  if (/触发/.test(trimmed) && /改|换|设为|变成/.test(trimmed)) {
    const trigger = graph.nodes.find((node) => node.type === "trigger");
    if (!trigger || trigger.type !== "trigger") {
      return { ok: false, error: t("wf.planner.i18n.106") };
    }
    const parsed = parseTriggerFromText(trimmed.replace(/^.*?(?:改成|改为|换成|设为|变成)/, ""));
    if (!parsed) {
      return { ok: false, error: t("wf.planner.i18n.107") };
    }
    const nextTrigger: TriggerNode = {
      ...trigger,
      title: parsed.kind === "schedule" ? t("wf.planner.i18n.108") : parsed.kind === "task" ? t("wf.planner.i18n.109") : parsed.kind === "event" ? t("wf.planner.i18n.110") : t("wf.planner.i18n.111"),
      trigger: parsed,
    };
    return {
      ok: true,
      proposal: {
        operations: [{ kind: "update_node", node: nextTrigger }],
        summary: [
          t("wf.planner.i18n.114", { p0: (parsed.kind === "schedule"
              ? describeCron(parsed.expression)
              : parsed.kind === "task"
                ? t("wf.planner.i18n.112")
                : parsed.kind === "event"
                  ? t("wf.planner.i18n.19")
                  : t("wf.planner.i18n.113")) }),
        ],
      },
    };
  }
  // 3. 在交付前追加一个 BOT
  if (/加|增加|追加/.test(trimmed) && /BOT|bot|机器人/.test(trimmed)) {
    const output = graph.nodes.find((node) => node.type === "output");
    if (!output) {
      return { ok: false, error: t("wf.planner.i18n.115") };
    }
    const incoming = graph.edges.filter((edge) => edge.to_node === output.id);
    if (incoming.length === 0) {
      return { ok: false, error: t("wf.planner.i18n.116") };
    }
    const role = findRoleTokens(trimmed)[0] ?? { token: t("wf.planner.i18n.91"), persona: t("wf.planner.i18n.117") };
    const ref = resolveRoleBot(role, { x: output.position.x - 280, y: output.position.y }, bots, trimmed, assumptions);
    const operations: GraphOperation[] = [{ kind: "add_node", node: ref.node }];
    for (const edge of incoming) {
      operations.push({ kind: "disconnect", edge_id: edge.id });
      operations.push({
        kind: "connect",
        edge: createEdge({
          from_node: edge.from_node,
          from_port: edge.from_port,
          to_node: ref.node.id,
          artifact: edge.artifact,
        }),
      });
      operations.push({
        kind: "connect",
        edge: createEdge({ from_node: ref.node.id, to_node: output.id, artifact: t("wf.planner.i18n.97") }),
      });
    }
    return {
      ok: true,
      proposal: {
        operations,
        summary: [t("wf.planner.i18n.118", { p0: (output.title), p1: (ref.node.title) }), t("wf.planner.i18n.119")],
      },
    };
  }
  return {
    ok: false,
    error: t("wf.planner.i18n.120"),
  };
}

export async function localPlanner(context: PlannerContext): Promise<PlannerResult> {
  const { goal, graph, bots, answers } = context;
  const assumptions = [...context.assumptions];
  try {
    let proposal: PlannerProposal;
    if (graph.nodes.length === 0) {
      const operations = /周报|调研|数据.*写作|写作.*排版/.test(goal)
        ? planWeeklyReport(goal, answers, bots, assumptions)
        : planGeneric(goal, answers, bots, assumptions);
      const candidate = applyOperations(graph, operations);
      const issues = planBlockingIssues(candidate, bots);
      if (issues.length > 0 && context.attempt < MAX_PLANNER_REPAIRS) {
        // 本地规划器对已知字段/连线问题做一次确定性修复：补空条件字段为未配置提示会阻止执行，
        // 因此这里返回错误让上层触发修复循环；若仍失败，上层保持原图。
        return { ok: false, error: issues.map((issue) => issue.message).join(t("wf.planner.i18n.121")) };
      }
      const output = candidate.nodes.find((node) => node.type === "output");
      const summary = [
        t("wf.planner.i18n.122", { p0: (candidate.nodes.length), p1: (candidate.edges.length) }),
        output ? t("wf.planner.i18n.123", { p0: (output.title) }) : t("wf.planner.i18n.98"),
      ];
      proposal = { operations, assumptions, summary };
    } else {
      const incremental = planIncremental(goal, graph, bots, assumptions);
      if (!incremental.ok) {
        return incremental;
      }
      proposal = incremental.proposal;
    }
    // 仅保留新增的假设，避免重复。
    const freshAssumptions = assumptions.filter((item) => !context.assumptions.includes(item));
    return {
      ok: true,
      proposal: {
        ...proposal,
        assumptions: freshAssumptions,
      },
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : t("wf.planner.i18n.124") };
  }
}

/* ------------------------------------------------------------------ */
/* 规划管线：应用 → 校验 → 最多自动修复 2 次                               */
/* ------------------------------------------------------------------ */

export async function generateGraphFromPlan(input: {
  goal: string;
  graph: WorkflowGraph;
  archive: OrchestrationArchive;
  bots: PlannerBot[];
  planner?: PlannerFn;
  round?: number;
}): Promise<PlannerSessionResult> {
  const planner = input.planner ?? localPlanner;
  const base = cloneGraph(input.graph);
  const botsContext = plannerBotContext(input.bots);
  const conversation = input.archive.messages.map((item) => ({ role: item.role, text: item.text }));
  let issues: string[] = [];
  for (let attempt = 0; attempt <= MAX_PLANNER_REPAIRS; attempt += 1) {
    let result: PlannerResult;
    try {
      result = await planner({
        goal: input.goal,
        graph: base,
        bots: input.bots,
        answers: input.archive.answers ?? {},
        assumptions: input.archive.assumptions,
        round: input.round ?? input.archive.round,
        attempt,
        issues: issues.length > 0 ? issues : undefined,
        conversation,
      });
    } catch (error) {
      return {
        ok: false,
        archive: {
          ...input.archive,
          status: "failed",
        },
        error: error instanceof Error ? error.message : t("wf.planner.i18n.125"),
      };
    }
    if (!result.ok) {
      // 规划器报告失败：不重试（除非是校验回喂阶段）。直接保留上一有效图。
      return {
        ok: false,
        archive: {
          ...input.archive,
          status: "failed",
        },
        error: result.error,
      };
    }
    const candidate = applyOperations(base, result.proposal.operations);
    const candidateIssues = planBlockingIssues(candidate, input.bots);
    // 额外检查：若规划器引用了不存在的 BOT（非占位），planBlockingIssues 不会拦截，这里补查。
    const missingBots = validateGraph(candidate, { bots: botsContext, workspaceOverride: true }).filter(
      (issue) => issue.code === "bot_missing",
    );
    const blockers = [...candidateIssues, ...missingBots];
    if (blockers.length === 0) {
      const newAssumptions = [
        ...input.archive.assumptions,
        ...(result.proposal.assumptions ?? []),
      ];
      const finalGraph: WorkflowGraph = {
        ...candidate,
        orchestration: {
          ...input.archive,
          status: "ready",
          assumptions: uniqueStrings(newAssumptions),
          pending_questions: undefined,
          messages: [
            ...input.archive.messages,
            message(
              "assistant",
              result.proposal.summary.length > 0
                ? t("wf.planner.i18n.126", { p0: (result.proposal.summary.join(t("wf.planner.i18n.121"))) })
                : t("wf.planner.i18n.127"),
              { round: input.archive.round },
            ),
          ],
        },
      };
      return {
        ok: true,
        archive: finalGraph.orchestration!,
        graph: finalGraph,
        assumptions: uniqueStrings(newAssumptions),
        summary: result.proposal.summary,
        operations: result.proposal.operations,
      };
    }
    issues = blockers.map((issue) => t("wf.planner.i18n.129", { p0: (issue.message), p1: (issue.fix ? t("wf.planner.i18n.128", { p0: (issue.fix) }) : "") }));
    if (attempt === MAX_PLANNER_REPAIRS) {
      return {
        ok: false,
        archive: {
          ...input.archive,
          status: "failed",
        },
        error: t("wf.planner.i18n.131", { p0: (MAX_PLANNER_REPAIRS), p1: (issues[0] ?? t("wf.planner.i18n.130")) }),
        issues,
      };
    }
  }
  return {
    ok: false,
    archive: { ...input.archive, status: "failed" },
    error: t("wf.planner.i18n.132"),
    issues,
  };
}

function uniqueStrings(items: string[]): string[] {
  return [...new Set(items.filter((item) => item.trim().length > 0))];
}

/* ------------------------------------------------------------------ */
/* 对话推进                                                            */
/* ------------------------------------------------------------------ */

export async function beginPlannerIntent(input: {
  goal: string;
  graph: WorkflowGraph;
  bots: PlannerBot[];
  planner?: PlannerFn;
}): Promise<PlannerSessionResult> {
  const goal = input.goal.trim();
  if (!goal) {
    return {
      ok: false,
      archive: input.graph.orchestration ?? emptyArchive(),
      error: t("wf.planner.i18n.133"),
    };
  }
  const existing = input.graph.orchestration ?? emptyArchive();
  const messages = [...existing.messages, message("user", goal)];
  const answers = { ...(existing.answers ?? {}) };
  const questions = questionsFor(goal, answers, 1);
  if (questions.length === 0) {
    const archive: OrchestrationArchive = {
      ...existing,
      messages,
      round: 1,
      answers,
      active_goal: goal,
      pending_questions: undefined,
    };
    return generateGraphFromPlan({
      goal,
      graph: excludeOrchestration(input.graph),
      archive: { ...archive, round: 1 },
      bots: input.bots,
      planner: input.planner,
      round: 1,
    });
  }
  const archive: OrchestrationArchive = {
    ...existing,
    messages: [
      ...messages,
      message("assistant", t("wf.planner.i18n.134"), {
        round: 1,
        quick_options: questions[0]?.quick_options ?? [],
      }),
    ],
    round: 1,
    answers,
    assumptions: existing.assumptions ?? [],
    status: "collecting",
    active_goal: goal,
    pending_questions: questions,
  };
  return { ok: true, archive, assumptions: archive.assumptions };
}

export async function submitPlannerTurn(input: {
  graph: WorkflowGraph;
  bots: PlannerBot[];
  archive: OrchestrationArchive;
  answers?: Record<string, string>;
  text?: string;
  direct?: boolean;
  planner?: PlannerFn;
}): Promise<PlannerSessionResult> {
  const archive = input.archive;
  const goal = archive.active_goal ?? "";
  if (!goal) {
    return { ok: false, archive, error: t("wf.planner.i18n.135") };
  }
  const answers = { ...(archive.answers ?? {}), ...(input.answers ?? {}) };
  const answerText =
    input.text?.trim() ||
    Object.entries(input.answers ?? {})
      .map(([, value]) => value)
      .join(t("wf.planner.i18n.121")) ||
    t("wf.planner.i18n.136");
  const messages = [...archive.messages, message("user", answerText, { round: archive.round })];

  const direct = input.direct === true || /直接生成|开始生成|跳过/.test(answerText);
  const currentRound = archive.round;
  if (direct) {
    const assumptions = uniqueStrings([
      ...archive.assumptions,
      ...unansweredAssumptions(goal, answers),
    ]);
    const generated = await generateGraphFromPlan({
      goal,
      graph: excludeOrchestration(input.graph),
      archive: { ...archive, messages, answers, assumptions },
      bots: input.bots,
      planner: input.planner,
      round: currentRound,
    });
    return generated;
  }

  if (currentRound >= MAX_PLANNER_ROUNDS) {
    const assumptions = uniqueStrings([
      ...archive.assumptions,
      t("wf.planner.i18n.137"),
      ...unansweredAssumptions(goal, answers),
    ]);
    return generateGraphFromPlan({
      goal,
      graph: excludeOrchestration(input.graph),
      archive: { ...archive, messages, answers, assumptions },
      bots: input.bots,
      planner: input.planner,
      round: currentRound,
    });
  }

  const nextRound = currentRound + 1;
  const questions = questionsFor(goal, answers, nextRound);
  if (questions.length === 0) {
    const assumptions = uniqueStrings([...archive.assumptions, ...unansweredAssumptions(goal, answers)]);
    return generateGraphFromPlan({
      goal,
      graph: excludeOrchestration(input.graph),
      archive: { ...archive, messages, answers, assumptions },
      bots: input.bots,
      planner: input.planner,
      round: nextRound,
    });
  }
  const nextArchive: OrchestrationArchive = {
    ...archive,
    messages: [
      ...messages,
      message("assistant", t("wf.planner.i18n.138"), {
        round: nextRound,
        quick_options: questions[0]?.quick_options ?? [],
      }),
    ],
    round: nextRound,
    answers,
    status: "collecting",
    pending_questions: questions,
  };
  return { ok: true, archive: nextArchive, assumptions: nextArchive.assumptions };
}

function unansweredAssumptions(goal: string, answers: Record<string, string>): string[] {
  const result: string[] = [];
  if (!answers.trigger || /暂不确定/.test(answers.trigger)) {
    result.push(t("wf.planner.i18n.139"));
  }
  if (!answers.condition) {
    result.push(t("wf.planner.i18n.140"));
  }
  if (!answers.loop && /最多|补充|循环|缺/.test(goal)) {
    result.push(t("wf.planner.i18n.141"));
  }
  return result;
}

export function excludeOrchestration(graph: WorkflowGraph): WorkflowGraph {
  const copy = cloneGraph(graph);
  delete copy.orchestration;
  return copy;
}

/** 供 UI 展示的变更摘要：节点类型与标题列表。 */
export function describeOperations(operations: GraphOperation[], base: WorkflowGraph): string[] {
  const result: string[] = [];
  const draft = cloneGraph(base);
  for (const operation of operations) {
    if (operation.kind === "add_node" && operation.node) {
      result.push(t("wf.planner.i18n.142", { p0: (humanNodeType(operation.node.type)), p1: (operation.node.title) }));
    }
    if (operation.kind === "update_node" && operation.node) {
      result.push(t("wf.planner.i18n.143", { p0: (humanNodeType(operation.node.type)), p1: (operation.node.title) }));
    }
    if (operation.kind === "connect" && operation.edge) {
      const from = findNode(draft, operation.edge.from_node);
      const to = findNode(draft, operation.edge.to_node);
      if (from && to) {
        result.push(t("wf.planner.i18n.144", { p0: (from.title), p1: (to.title), p2: (operation.edge.artifact) }));
      }
    }
    if (operation.kind === "disconnect" && operation.edge_id) {
      result.push(t("wf.planner.i18n.145"));
    }
    if (operation.kind === "remove_node" && operation.node_id) {
      const node = findNode(base, operation.node_id);
      if (node) {
        result.push(t("wf.planner.i18n.146", { p0: (humanNodeType(node.type)), p1: (node.title) }));
      }
    }
  }
  return result;
}

/** 将本地规划器产出物快照成草稿定义（用于空画布快速预览）。 */
export function previewPlanGraph(operations: GraphOperation[]): WorkflowGraph {
  return applyOperations(createEmptyGraph(t("wf.planner.i18n.147")), operations);
}

/** 条件字段辅助：为写作/补充节点注入「材料齐全」字段时保持稳定标识。 */
export function ensureCompleteField(node: BotNode): OutputField {
  const existing = node.fields.find((field) => field.name === t("wf.planner.i18n.70"));
  if (existing) {
    return existing;
  }
  const field = makeField(t("wf.planner.i18n.70"), "boolean", t("wf.planner.i18n.71"));
  node.fields = [...node.fields, field];
  return field;
}

/** 从图里读取一个可展示的字段列表（条件构造器用）。 */
export function conditionFieldOptions(graph: WorkflowGraph, nodeId: string): Array<{
  node: BotNode;
  field: OutputField;
}> {
  return visibleUpstreamFields(graph, nodeId);
}
