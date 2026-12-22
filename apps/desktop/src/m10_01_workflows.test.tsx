/**
 * 工作流 Studio 回归用例：列表、画布拖拽/连线/键盘、自动保存/冲突、BOT 授权、
 * 一句话编排、启用门槛、测试运行与运行视图。旧版 JSON 编辑与手工正式运行入口已移除。
 */
import { AetherError } from "@aether/protocol";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { BotEntry, BotsIpc } from "./bots";
import { WorkflowsPage } from "./WorkflowsPage";
import type {
  WorkflowDetail,
  WorkflowIpc,
  WorkflowRunDetail,
  WorkflowRunSummary,
  WorkflowSummary,
} from "./workflows";
import type { WorkspacesIpc, WorkspacesListResult } from "./workspace";
import {
  applyOperations,
  autoLayoutGraph,
  createApprovalNode,
  createBotNode,
  createEdge,
  createEmptyGraph,
  createJoinNode,
  createOutputNode,
  createTriggerNode,
  findNode,
  type GraphOperation,
  type WorkflowGraph,
} from "./workflow/graph";

const SESSION = "01J8ZQ5R0N7W9Y8X6V4T2S0K1A";
const WORKFLOW = "01J8ZQ5R0N7W9Y8X6V4T2S0K1W";
const RUN = "01J8ZQ5R0N7W9Y8X6V4T2S0K1R";
const BOT_ID = "01JBOT0000000000000000001";

function validGraph(name = "demo"): WorkflowGraph {
  const trigger = createTriggerNode({ x: 40, y: 160 }, { kind: "schedule", expression: "0 9 * * 1" });
  const bot = createBotNode({ x: 340, y: 160 }, { id: BOT_ID, name: "写作 BOT" });
  bot.allow_workflow = true;
  const output = createOutputNode({ x: 640, y: 160 }, "交付周报");
  let graph = createEmptyGraph(name);
  graph.workspace_id = "ws_1";
  const ops: GraphOperation[] = [
    { kind: "add_node", node: trigger },
    { kind: "add_node", node: bot },
    { kind: "add_node", node: output },
    { kind: "connect", edge: createEdge({ from_node: trigger.id, to_node: bot.id, artifact: "触发信息" }) },
    { kind: "connect", edge: createEdge({ from_node: bot.id, to_node: output.id, artifact: "周报 PDF" }) },
  ];
  return applyOperations(graph, ops);
}

function botEntry(overrides: Partial<BotEntry> = {}): BotEntry {
  return {
    id: BOT_ID,
    name: "写作 BOT",
    description: "负责汇总材料并撰写初稿",
    avatar_ref: null,
    runtime_id: "claude-code",
    execution_target: "local",
    execution_server_id: null,
    model_id: "model-a",
    thinking_depth: 2,
    model_fallback: [],
    system_prompt: "人设",
    permission: { full_access: false, rules: {} },
    tool_allowlist: ["read"],
    delegate_limit: 2,
    accepts_from: ["general_assistant"],
    can_delegate_to: [],
    memory_enabled: false,
    is_builtin: false,
    created_at: 1,
    updated_at: 1,
    availability: { available: true, missing_dependencies: [], isolation_level: "enforced" },
    ...overrides,
  };
}

function makeBotsIpc(bots: BotEntry[] = [botEntry({ accepts_from: ["general_assistant", "workflow"] })]) {
  const state = [...bots];
  const saveBot = vi.fn(async (input) => {
    const existing = state.find((bot) => bot.id === input.bot_id);
    const saved: BotEntry = existing
      ? { ...existing, ...input, accepts_from: input.accepts_from ?? existing.accepts_from }
      : botEntry({
          id: "01JNEWBOT00000000000000001",
          name: input.name,
          accepts_from: input.accepts_from ?? ["general_assistant"],
          runtime_id: input.runtime_id,
          system_prompt: input.system_prompt ?? "",
        });
    const index = state.findIndex((bot) => bot.id === saved.id);
    if (index >= 0) {
      state[index] = saved;
    } else {
      state.push(saved);
    }
    return saved;
  });
  const ipc = {
    listBots: vi.fn(async () => state.map((bot) => ({ ...bot }))),
    listRuntimes: vi.fn(async () => [
      { id: "claude-code", name: "Claude Code", kind: "claude", version: "1", protocol: "1", capabilities: [], enabled: true, status: "ready" },
    ]),
    listProviders: vi.fn(async () => []),
    listModelOptions: vi.fn(async () => []),
    saveBot,
    duplicateBot: vi.fn(),
    deleteBot: vi.fn(),
    exportBot: vi.fn(),
    previewImport: vi.fn(),
    confirmImport: vi.fn(),
    getMemory: vi.fn(),
    updateMemory: vi.fn(),
    undoMemory: vi.fn(),
    listRuntimeTools: vi.fn(),
  } as unknown as BotsIpc;
  return { ipc, saveBot, state };
}

function makeWorkspacesIpc(
  overrides: { is_git?: boolean; name?: string; root_path?: string } = {},
): WorkspacesIpc {
  const result: WorkspacesListResult = {
    workspaces: [
      {
        workspace_id: "ws_1",
        name: "周报项目",
        root_path: "E:\\work\\weekly",
        memory_files: [],
        transport: "local",
        is_git: true,
        active_sessions: 0,
        total_sessions: 1,
        created_at: 1,
        updated_at: 1,
        ...overrides,
      },
    ],
    unassigned: { name: "未分配", root_path: null, active_sessions: 0, total_sessions: 0 },
  };
  return {
    list: vi.fn(async () => result),
    create: vi.fn(),
    update: vi.fn(),
    remove: vi.fn(),
    assignSession: vi.fn(),
    pickDirectory: vi.fn(async () => null),
  } as unknown as WorkspacesIpc;
}

function summaryOf(detail: WorkflowDetail): WorkflowSummary {
  return {
    workflow_id: detail.workflow_id,
    name: detail.name,
    description: detail.description,
    version: detail.version,
    is_template: detail.is_template,
    created_at: detail.created_at,
    updated_at: detail.updated_at,
  };
}

function makeWorkflowIpc(options: {
  detail?: WorkflowDetail | null;
  runs?: WorkflowRunSummary[];
  runDetail?: WorkflowRunDetail;
  updateImpl?: (input: Parameters<WorkflowIpc["update"]>[0]) => Promise<WorkflowDetail>;
} = {}) {
  let current: WorkflowDetail | null = options.detail ? { ...options.detail } : null;
  const runs = options.runs ?? [];
  const runDetail: WorkflowRunDetail = options.runDetail ?? {
    workflow_run_id: RUN,
    workflow_id: WORKFLOW,
    session_id: SESSION,
    status: "succeeded",
    priority: 0,
    started_at: 10,
    finished_at: 20,
    error: null,
    nodes: [
      {
        node_run_id: "nr1",
        node_id: "n1",
        type: "bot",
        status: "succeeded",
        attempt: 1,
        started_at: 10,
        finished_at: 15,
        error: null,
        result_summary: "初稿完成",
      },
    ],
  };
  const update = vi.fn(
    options.updateImpl ??
      (async (input) => {
        if (!current) {
          throw new Error("missing workflow");
        }
        if (input.expected_version !== current.version) {
          throw new AetherError({
            aether_code: "invalid_value",
            business_code: "workflow_version_conflict",
            message: "版本冲突",
          });
        }
        current = {
          ...current,
          version: current.version + 1,
          name: input.name ?? current.name,
          description: input.description ?? current.description,
          definition: input.definition ?? current.definition,
          updated_at: current.updated_at + 1,
        };
        return current;
      }),
  );
  const ipc = {
    list: vi.fn(async () => ({
      items: current ? [summaryOf(current)] : [],
      total: current ? 1 : 0,
    })),
    get: vi.fn(async () => {
      if (!current) {
        throw new Error("not found");
      }
      return current;
    }),
    create: vi.fn(async (input: { name: string; description?: string; definition: unknown }) => {
      const now = 100;
      current = {
        workflow_id: WORKFLOW,
        name: input.name,
        description: input.description ?? null,
        version: 1,
        is_template: false,
        created_at: now,
        updated_at: now,
        definition: input.definition,
      };
      return summaryOf(current);
    }),
    update,
    remove: vi.fn(async () => ({ deleted: true })),
    importWorkflow: vi.fn(),
    run: vi.fn(async () => ({ workflow_run_id: RUN, status: "queued" })),
    runGet: vi.fn(async () => runDetail),
    runList: vi.fn(async () => ({ items: runs, total: runs.length })),
    cancel: vi.fn(async () => ({ status: "cancelled" })),
    retryNode: vi.fn(),
  } as unknown as WorkflowIpc;
  return {
    ipc,
    update,
    getCurrent: () => current,
    setCurrent: (next: WorkflowDetail | null) => {
      current = next;
    },
  };
}

function detailFor(graph: WorkflowGraph): WorkflowDetail {
  return {
    workflow_id: WORKFLOW,
    name: graph.name,
    description: graph.description || null,
    version: 1,
    is_template: false,
    created_at: 1,
    updated_at: 1,
    definition: graph,
  };
}

async function openStudio(
  graph: WorkflowGraph,
  options: {
    bots?: BotEntry[];
    workflow?: ReturnType<typeof makeWorkflowIpc>;
    runs?: WorkflowRunSummary[];
    workspace?: { is_git?: boolean; name?: string; root_path?: string };
    onOpenSession?: (sessionId: string) => void;
  } = {},
) {
  const workflow = options.workflow ?? makeWorkflowIpc({ detail: detailFor(graph) });
  const bots = makeBotsIpc(options.bots);
  const workspaces = makeWorkspacesIpc(options.workspace);
  render(
    <WorkflowsPage
      ipc={workflow.ipc}
      botsIpc={bots.ipc}
      workspacesIpc={workspaces}
      sessionId={SESSION}
      onOpenSession={options.onOpenSession}
      onBack={() => {}}
    />,
  );
  fireEvent.click(within(await screen.findByTestId("workflow-item")).getAllByRole("button")[0]!);
  await screen.findByTestId("wf-studio");
  return { workflow, bots, workspaces };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("工作流列表", () => {
  it("显示最近运行、排队与待确认数量；打开进入画布编辑器", async () => {
    const graph = validGraph();
    const runs: WorkflowRunSummary[] = [
      { workflow_run_id: RUN, workflow_id: WORKFLOW, session_id: SESSION, status: "succeeded", priority: 0, started_at: 30, finished_at: 40, error: null },
      { workflow_run_id: "01JRUNQUEUED00000000000001", workflow_id: WORKFLOW, session_id: null, status: "queued", priority: 0, started_at: 20, finished_at: null, error: null },
      { workflow_run_id: "01JRUNPENDING0000000000001", workflow_id: WORKFLOW, session_id: null, status: "paused_for_approval", priority: 0, started_at: 10, finished_at: null, error: null },
    ];
    const { ipc } = makeWorkflowIpc({ detail: detailFor(graph), runs });
    render(<WorkflowsPage ipc={ipc} botsIpc={makeBotsIpc().ipc} workspacesIpc={makeWorkspacesIpc()} onBack={() => {}} />);
    const item = await screen.findByTestId("workflow-item");
    expect(item.textContent).toContain("demo");
    expect(item.textContent).toContain("成功");
    expect(item.textContent).toContain("1 个排队/执行中");
    expect(item.textContent).toContain("1 个待确认");
    fireEvent.click(within(item).getByText("demo"));
    expect(await screen.findByTestId("wf-studio")).toBeTruthy();
    expect(screen.getByTestId("wf-canvas")).toBeTruthy();
    expect(document.querySelectorAll(".wf-node").length).toBeGreaterThanOrEqual(3);
    expect(screen.queryByTestId("workflow-editor")).toBeNull();
  });

  it("新建空工作流直接进入画布；硬删除需确认", async () => {
    const workflow = makeWorkflowIpc({ detail: null });
    render(<WorkflowsPage ipc={workflow.ipc} botsIpc={makeBotsIpc().ipc} workspacesIpc={makeWorkspacesIpc()} onBack={() => {}} />);
    await screen.findByTestId("wf-list-empty");
    fireEvent.click(screen.getByTestId("wf-new"));
    await screen.findByTestId("wf-studio");
    expect(workflow.ipc.create).toHaveBeenCalledWith(
      expect.objectContaining({ definition: expect.objectContaining({ schema_version: 2 }) }),
    );
    fireEvent.click(screen.getByTestId("wf-studio-back"));
    await screen.findByTestId("workflow-list");
    fireEvent.click(screen.getByTestId("wf-delete"));
    expect(screen.getByTestId("wf-delete-dialog").textContent).toContain("不可恢复");
    fireEvent.click(screen.getByTestId("wf-delete-confirm"));
    await waitFor(() => expect(workflow.ipc.remove).toHaveBeenCalledWith(WORKFLOW));
  });

  it("导入旧版文件明确拒绝，新版文件落为停用草稿", async () => {
    const workflow = makeWorkflowIpc({ detail: null });
    const bots = makeBotsIpc();
    render(<WorkflowsPage ipc={workflow.ipc} botsIpc={bots.ipc} workspacesIpc={makeWorkspacesIpc()} onBack={() => {}} />);
    await screen.findByTestId("wf-list-empty");
    const input = screen.getByTestId("wf-import-input") as HTMLInputElement;
    const legacyFile = new File([JSON.stringify({ schema_version: 1, nodes: [], edges: [] })], "old.json", { type: "application/json" });
    Object.defineProperty(legacyFile, "text", { value: async () => JSON.stringify({ schema_version: 1, nodes: [], edges: [] }) });
    fireEvent.change(input, { target: { files: [legacyFile] } });
    expect((await screen.findByTestId("workflow-error")).textContent).toContain("旧版工作流文件不再支持导入");

    const graph = validGraph("imported");
    const exported = {
      schema_version: 2,
      name: graph.name,
      description: "",
      concurrency: "serial",
      nodes: graph.nodes,
      edges: graph.edges,
      layout: { version: 1 },
    };
    const text = JSON.stringify(exported);
    const newFile = new File([text], "new.aether-workflow.json", { type: "application/json" });
    Object.defineProperty(newFile, "text", { value: async () => text });
    fireEvent.change(input, { target: { files: [newFile] } });
    await screen.findByTestId("wf-studio");
    const created = vi.mocked(workflow.ipc.create).mock.calls[0]?.[0];
    expect(created?.name).toBe("imported");
    expect((created?.definition as WorkflowGraph).enabled).toBe(false);
  });
});

describe("工作流编辑器", () => {
  it("节点设置修改防抖自动保存，失败保留本地修改并可重试", async () => {
    const { workflow } = await openStudio(validGraph());
    const triggerId = (workflow.getCurrent()!.definition as WorkflowGraph).nodes[0]!.id;
    fireEvent.click(screen.getByTestId(`wf-node-${triggerId}`));
    fireEvent.click(screen.getByTestId("wf-tab-settings"));
    const titleInput = screen.getByLabelText("节点标题") as HTMLInputElement;
    fireEvent.change(titleInput, { target: { value: "每周一早九点" } });
    expect(workflow.update).not.toHaveBeenCalled();
    await waitFor(() => expect(workflow.update).toHaveBeenCalledTimes(1), { timeout: 2000 });
    expect(screen.getByTestId("wf-save-status").getAttribute("data-state")).toBe("saved");
    const firstCall = workflow.update.mock.calls[0]![0];
    expect(firstCall.expected_version).toBe(1);
    const savedGraph = firstCall.definition as WorkflowGraph;
    expect(findNode(savedGraph, triggerId)?.title).toBe("每周一早九点");

    workflow.update.mockRejectedValueOnce(new Error("保存接口暂时不可用"));
    fireEvent.change(screen.getByLabelText("节点标题"), { target: { value: "失败后仍保留" } });
    await waitFor(
      () => expect(screen.getByTestId("wf-save-status").getAttribute("data-state")).toBe("error"),
      { timeout: 2000 },
    );
    expect((screen.getByLabelText("节点标题") as HTMLInputElement).value).toBe("失败后仍保留");
    fireEvent.click(screen.getByTestId("wf-save-retry"));
    await waitFor(() => expect(workflow.update).toHaveBeenCalledTimes(3), { timeout: 2000 });
    expect(screen.getByTestId("wf-save-status").getAttribute("data-state")).toBe("saved");
  });

  it("版本冲突时拉取最新图，逐项选择采用最新值后基于最新版本保存", async () => {
    const workflow = makeWorkflowIpc({ detail: detailFor(validGraph()) });
    const { workflow: opened } = await openStudio(validGraph(), { workflow });
    const triggerId = (workflow.getCurrent()!.definition as WorkflowGraph).nodes[0]!.id;
    fireEvent.click(screen.getByTestId(`wf-node-${triggerId}`));
    fireEvent.click(screen.getByTestId("wf-tab-settings"));
    fireEvent.change(screen.getByLabelText("节点标题"), { target: { value: "我的标题" } });

    const remoteGraph = JSON.parse(
      JSON.stringify(workflow.getCurrent()!.definition),
    ) as WorkflowGraph;
    remoteGraph.nodes = remoteGraph.nodes.map((node) =>
      node.id === triggerId ? { ...node, title: "另一窗口的标题" } : node,
    );
    workflow.setCurrent({ ...detailFor(remoteGraph), version: 2 });
    await waitFor(() => expect(screen.getByTestId("wf-conflict-modal")).toBeTruthy(), { timeout: 2000 });
    fireEvent.click(screen.getByText("采用最新值"));
    fireEvent.click(screen.getByTestId("wf-conflict-apply"));
    await waitFor(() => expect(workflow.update).toHaveBeenCalledTimes(2), { timeout: 2000 });
    expect(opened.update.mock.calls[1]![0].expected_version).toBe(2);
    expect(screen.getByTestId("wf-save-status").getAttribute("data-state")).toBe("saved");
    expect((screen.getByLabelText("节点标题") as HTMLInputElement).value).toBe("另一窗口的标题");
  });

  it("拖入未授权 BOT 时就地确认授权，只追加 workflow 来源并保留原权限", async () => {
    const unauthorized = botEntry({ accepts_from: ["general_assistant"], permission: { full_access: false, rules: { read: "allow" } } });
    const workflow = makeWorkflowIpc({ detail: detailFor(createEmptyGraph("new")) });
    const { bots } = await openStudio(createEmptyGraph("new"), { bots: [unauthorized], workflow });
    const paletteBot = await screen.findByTestId(`wf-palette-bot-${BOT_ID}`);
    fireEvent.click(within(paletteBot).getByRole("button"));
    const authorize = await screen.findByTestId("wf-authorize-bot");
    expect(screen.getByTestId("wf-inspector").textContent).toContain("允许工作流调用");
    fireEvent.click(authorize);
    await waitFor(() => expect(bots.saveBot).toHaveBeenCalled());
    const input = bots.saveBot.mock.calls[0]![0] as { accepts_from?: string[]; permission?: unknown; name?: string };
    expect(input.accepts_from).toEqual(["general_assistant", "workflow"]);
    expect(input.permission).toEqual({ full_access: false, rules: { read: "allow" } });
    await waitFor(() =>
      expect(screen.getByTestId("wf-inspector").textContent).not.toContain("尚未允许工作流调用"),
    );
  });

  it("点击端口完成连线，编辑交接物并支持键盘方向键移动节点", async () => {
    const graph = createEmptyGraph("link");
    graph.workspace_id = "ws_1";
    const workflow = makeWorkflowIpc({ detail: detailFor(graph) });
    await openStudio(graph, { workflow });
    fireEvent.click(within(screen.getByTestId("wf-palette-block-trigger")).getByRole("button"));
    fireEvent.click(within(screen.getByTestId("wf-palette-block-output")).getByRole("button"));
    const triggerNode = document.querySelector('.wf-node[data-node-type="trigger"]') as HTMLElement;
    const outputNode = document.querySelector('.wf-node[data-node-type="output"]') as HTMLElement;
    expect(triggerNode).toBeTruthy();
    expect(outputNode).toBeTruthy();
    const outPort = triggerNode.querySelector(".wf-port--out") as HTMLButtonElement;
    fireEvent.click(outPort);
    expect(screen.getByText(/点击目标节点完成连线/)).toBeTruthy();
    const inPort = outputNode.querySelector(".wf-port--in") as HTMLButtonElement;
    fireEvent.click(inPort);
    expect(document.querySelectorAll(".wf-edge").length).toBe(1);
    expect(screen.getByTestId("wf-inspector")).toBeTruthy();
    const artifactInput = screen.getByLabelText("交接物名称") as HTMLInputElement;
    expect(artifactInput.value).toBe("触发信息");
    fireEvent.change(artifactInput, { target: { value: "周报草稿" } });
    fireEvent.click(triggerNode);
    fireEvent.keyDown(triggerNode, { key: "ArrowRight", shiftKey: true });
    await waitFor(() => expect(workflow.update).toHaveBeenCalled(), { timeout: 2000 });
    const saved = workflow.update.mock.calls.at(-1)![0].definition as WorkflowGraph;
    const savedTrigger = saved.nodes.find((node) => node.type === "trigger")!;
    expect(saved.edges[0]?.artifact).toBe("周报草稿");
    expect(savedTrigger.position.x).toBe(48 + 32);
  });

  it("调度预设与高级五段 cron 预览一致，非法规则就地提示", async () => {
    const graph = validGraph();
    const workflow = makeWorkflowIpc({ detail: detailFor(graph) });
    await openStudio(graph, { workflow });
    const trigger = graph.nodes.find((node) => node.type === "trigger")!;
    fireEvent.click(screen.getByTestId(`wf-node-${trigger.id}`));
    fireEvent.click(screen.getByTestId("wf-tab-settings"));
    fireEvent.click(screen.getByRole("tab", { name: "每天" }));
    const cronInput = screen.getByLabelText("高级定时规则（五段 cron）") as HTMLInputElement;
    expect(cronInput.value).toMatch(/^\d+ \d+ \* \* \*$/);
    expect(screen.getByText(/后续触发时间预览/)).toBeTruthy();
    fireEvent.change(cronInput, { target: { value: "61 * * * *" } });
    await waitFor(() => expect(cronInput.getAttribute("aria-invalid")).toBe("true"));
    expect(document.getElementById("wf-cron-help")?.textContent).toContain("分钟：取值 61 超出");
  });

  it("一句话编排：追问不超过 3 问，直接生成后更新画布并列出假设", async () => {
    const graph = createEmptyGraph("new");
    const workflow = makeWorkflowIpc({ detail: detailFor(graph) });
    await openStudio(graph, { workflow, bots: [] });
    const chatInput = screen.getByLabelText("输入工作流目标或修改") as HTMLTextAreaElement;
    fireEvent.change(chatInput, {
      target: {
        value:
          "每周一早上九点，让调研和数据两个 BOT 分头准备周报，写作 BOT 汇总。如果材料不全，就让它补充，最多两次。交给我确认，通过后给我 PDF。",
      },
    });
    fireEvent.click(screen.getByTestId("wf-chat-send"));
    const questions = await screen.findByTestId("wf-chat-questions");
    expect(questions.querySelectorAll("fieldset").length).toBeGreaterThan(0);
    expect(questions.querySelectorAll("fieldset").length).toBeLessThanOrEqual(3);
    fireEvent.click(within(questions).getByText("每周一 09:00"));
    fireEvent.click(screen.getByText("直接生成"));
    await waitFor(() => expect(document.querySelectorAll(".wf-node").length).toBeGreaterThan(4), {
      timeout: 3000,
    });
    expect(screen.getByTestId("wf-plan-result")).toBeTruthy();
    expect(screen.getByTestId("wf-plan-result").textContent).toContain("假设");
    await waitFor(
      () =>
        expect(
          (workflow.getCurrent()!.definition as WorkflowGraph).orchestration?.status,
        ).toBe("ready"),
      { timeout: 3000 },
    );
    const savedGraph = workflow.getCurrent()!.definition as WorkflowGraph;
    expect(savedGraph.nodes.some((node) => node.type === "approval")).toBe(true);
    expect(savedGraph.nodes.some((node) => node.type === "loop")).toBe(true);
    expect(savedGraph.nodes.some((node) => node.type === "output")).toBe(true);
  });

  it("一句话编排生产默认调用真实模型规划命令 workflow_plan", async () => {
    const graph = validGraph("model-plan");
    const workflow = makeWorkflowIpc({ detail: detailFor(graph) });
    const plan = vi.fn(async () => ({
      proposal: {
        operations: [{ kind: "update_meta", meta: { name: "模型生成流程" } }],
        assumptions: ["由模型生成的假设"],
        summary: ["模型重命名流程"],
      },
    }));
    Object.assign(workflow.ipc, { plan });
    await openStudio(graph, { workflow });
    const chatInput = screen.getByLabelText("输入工作流目标或修改") as HTMLTextAreaElement;
    fireEvent.change(chatInput, { target: { value: "把工作流改名为模型生成流程" } });
    fireEvent.click(screen.getByTestId("wf-chat-send"));
    await screen.findByTestId("wf-chat-questions");
    fireEvent.click(screen.getByText("直接生成"));
    await waitFor(() => expect(plan).toHaveBeenCalledTimes(1), { timeout: 3000 });
    const sent = (plan.mock.calls[0] as unknown as [{ input: Record<string, unknown> }])[0];
    expect(sent.input.goal).toBe("把工作流改名为模型生成流程");
    expect(sent.input.current_graph).toBeDefined();
    expect(sent.input.permissions).toContain("no_tools");
    await waitFor(() =>
      expect(screen.getByTestId("wf-plan-result").textContent).toContain("模型重命名流程"),
    );
    expect(screen.getByTestId("wf-plan-result").textContent).toContain("由模型生成的假设");
  });

  it("启用门槛：未绑定工作区/待配置触发器拦截启用，并给出可定位原因", async () => {
    const graph = validGraph();
    graph.workspace_id = null;
    const workflow = makeWorkflowIpc({ detail: detailFor(graph) });
    await openStudio(graph, { workflow });
    fireEvent.click(screen.getByTestId("wf-enable-toggle"));
    const reasons = await screen.findByTestId("wf-enable-reasons");
    expect(reasons.textContent).toContain("工作区");
    expect(screen.getByTestId("wf-enable-toggle").getAttribute("aria-checked")).toBe("false");
    expect(workflow.update).not.toHaveBeenCalled();
  });

  it("已启用图编辑出无效定时时保存为停用草稿并提示暂停触发", async () => {
    const graph = validGraph();
    graph.enabled = true;
    const workflow = makeWorkflowIpc({ detail: detailFor(graph) });
    await openStudio(graph, { workflow });
    const trigger = graph.nodes.find((node) => node.type === "trigger")!;
    fireEvent.click(screen.getByTestId(`wf-node-${trigger.id}`));
    fireEvent.click(screen.getByTestId("wf-tab-settings"));
    fireEvent.click(screen.getByRole("tab", { name: "每天" }));
    const cronInput = screen.getByLabelText("高级定时规则（五段 cron）") as HTMLInputElement;
    fireEvent.change(cronInput, { target: { value: "61 * * * *" } });
    await waitFor(() => expect(workflow.update).toHaveBeenCalled(), { timeout: 2000 });
    const saved = workflow.update.mock.calls[0]![0].definition as WorkflowGraph;
    expect(saved.enabled).toBe(false);
    expect(workflow.update.mock.calls[0]![0].expected_version).toBe(1);
    expect(screen.getByTestId("wf-studio").textContent).toContain("保存后将暂停新触发");
  });

  it("整理布局把手工打乱的坐标重新分层并保存", async () => {
    const graph = validGraph();
    graph.nodes = graph.nodes.map((node) => ({ ...node, position: { x: 900, y: 900 } }));
    const workflow = makeWorkflowIpc({ detail: detailFor(graph) });
    await openStudio(graph, { workflow });
    fireEvent.click(screen.getByTestId("wf-tidy-layout"));
    await waitFor(() => expect(workflow.update).toHaveBeenCalledTimes(1), { timeout: 2000 });
    const saved = workflow.update.mock.calls[0]![0].definition as WorkflowGraph;
    const expected = autoLayoutGraph(graph);
    expect(saved.nodes.map((node) => node.position)).toEqual(expected.nodes.map((node) => node.position));
  });

  it("测试运行提交测试载荷并在运行视图显示测试标记与交付物", async () => {
    const graph = validGraph();
    const workflow = makeWorkflowIpc({
      detail: detailFor(graph),
      runDetail: {
        workflow_run_id: RUN,
        workflow_id: WORKFLOW,
        session_id: SESSION,
        status: "succeeded",
        priority: 0,
        started_at: 10,
        finished_at: 20,
        error: null,
        nodes: [
          { node_run_id: "n1", node_id: "n1", type: "bot", status: "succeeded", attempt: 1, started_at: 10, finished_at: 15, error: null, result_summary: "完成" },
        ],
      },
    });
    await openStudio(graph, { workflow });
    await waitFor(() =>
      expect((screen.getByTestId("wf-test-run") as HTMLButtonElement).disabled).toBe(false),
    );
    fireEvent.click(screen.getByTestId("wf-test-run"));
    const dialog = await screen.findByTestId("wf-test-dialog");
    expect(dialog.textContent).toContain("临时工作树");
    fireEvent.click(within(dialog).getByTestId("wf-test-submit"));
    await waitFor(() => expect(workflow.ipc.run).toHaveBeenCalled());
    const runInput = vi.mocked(workflow.ipc.run).mock.calls[0]![0];
    expect(runInput.session_id).toBe(SESSION);
    expect(runInput.input).toEqual(
      expect.objectContaining({ test: true, workspace_id: "ws_1" }),
    );
    const runView = await screen.findByTestId("workflow-run-view");
    expect(runView.getAttribute("data-run-id")).toBe(RUN);
    expect(screen.getByTestId("wf-run-test-badge")).toBeTruthy();
    expect(runView.textContent).toContain("周报 PDF");
    expect(runView.textContent).toContain("最终交付物");
  });

  it("新版工作流测试运行优先调用 workflow_test_run", async () => {
    const graph = validGraph();
    const workflow = makeWorkflowIpc({
      detail: detailFor(graph),
      runDetail: {
        workflow_run_id: RUN,
        workflow_id: WORKFLOW,
        session_id: SESSION,
        status: "succeeded",
        priority: 0,
        started_at: 10,
        finished_at: 20,
        error: null,
        nodes: [],
      },
    });
    const testRun = vi.fn(async () => ({
      workflow_run_id: RUN,
      status: "queued",
      test_mode: true,
    }));
    (workflow.ipc as unknown as { testRun?: typeof testRun }).testRun = testRun;
    await openStudio(graph, { workflow });
    await waitFor(() =>
      expect((screen.getByTestId("wf-test-run") as HTMLButtonElement).disabled).toBe(false),
    );
    fireEvent.click(screen.getByTestId("wf-test-run"));
    const dialog = await screen.findByTestId("wf-test-dialog");
    fireEvent.click(within(dialog).getByTestId("wf-test-submit"));
    await waitFor(() => expect(testRun).toHaveBeenCalledTimes(1));
    expect(testRun).toHaveBeenCalledWith(
      expect.objectContaining({
        workflow_id: WORKFLOW,
        expected_version: 1,
        workspace_id: "ws_1",
        input: expect.objectContaining({
          trigger_kind: expect.any(String),
          simulated_time: expect.any(Number),
        }),
      }),
    );
    expect(workflow.ipc.run).not.toHaveBeenCalled();
  });

  it("新版测试运行不依赖普通会话，无 sessionId 也能启动", async () => {
    const graph = validGraph();
    const workflow = makeWorkflowIpc({
      detail: detailFor(graph),
      runDetail: {
        workflow_run_id: RUN,
        workflow_id: WORKFLOW,
        session_id: SESSION,
        status: "succeeded",
        priority: 0,
        started_at: 10,
        finished_at: 20,
        error: null,
        nodes: [],
      },
    });
    const testRun = vi.fn(async () => ({
      workflow_run_id: RUN,
      status: "queued",
      test_mode: true,
    }));
    (workflow.ipc as unknown as { testRun?: typeof testRun }).testRun = testRun;
    const bots = makeBotsIpc();
    const workspaces = makeWorkspacesIpc();
    render(
      <WorkflowsPage
        ipc={workflow.ipc}
        botsIpc={bots.ipc}
        workspacesIpc={workspaces}
        onBack={() => {}}
      />,
    );
    fireEvent.click(within(await screen.findByTestId("workflow-item")).getAllByRole("button")[0]!);
    await screen.findByTestId("wf-studio");
    await waitFor(() =>
      expect((screen.getByTestId("wf-test-run") as HTMLButtonElement).disabled).toBe(false),
    );
    fireEvent.click(screen.getByTestId("wf-test-run"));
    const dialog = await screen.findByTestId("wf-test-dialog");
    fireEvent.click(within(dialog).getByTestId("wf-test-submit"));
    await waitFor(() => expect(testRun).toHaveBeenCalledTimes(1));
    expect(workflow.ipc.run).not.toHaveBeenCalled();
    expect(await screen.findByTestId("workflow-run-view")).toBeTruthy();
  });

  it("运行记录打开只读快照视图，取消活动运行", async () => {
    const graph = validGraph();
    const running: WorkflowRunSummary = {
      workflow_run_id: RUN,
      workflow_id: WORKFLOW,
      session_id: SESSION,
      status: "running",
      priority: 0,
      started_at: 10,
      finished_at: null,
      error: null,
    };
    const workflow = makeWorkflowIpc({
      detail: detailFor(graph),
      runs: [running],
      runDetail: {
        workflow_run_id: RUN,
        workflow_id: WORKFLOW,
        session_id: SESSION,
        status: "running",
        priority: 0,
        started_at: 10,
        finished_at: null,
        error: null,
        nodes: [],
      },
    });
    await openStudio(graph, { workflow });
    fireEvent.click(screen.getByTestId("wf-open-runs"));
    const runView = await screen.findByTestId("workflow-run-view");
    expect(runView.getAttribute("data-status")).toBe("running");
    fireEvent.click(screen.getByTestId("wf-run-cancel"));
    await waitFor(() => expect(workflow.ipc.cancel).toHaveBeenCalledWith(RUN, "user"));
  });

  it("非 Git 工作区并行置灰，测试前提示会直接修改所选工作区且不自动撤销", async () => {
    const graph = validGraph();
    const workflow = makeWorkflowIpc({ detail: detailFor(graph) });
    await openStudio(graph, { workflow, workspace: { is_git: false } });
    const parallel = screen.getByRole("button", { name: "并行" }) as HTMLButtonElement;
    expect(parallel.disabled).toBe(true);
    expect(parallel.getAttribute("title")).toContain("非 Git");
    await waitFor(() =>
      expect((screen.getByTestId("wf-test-run") as HTMLButtonElement).disabled).toBe(false),
    );
    fireEvent.click(screen.getByTestId("wf-test-run"));
    const dialog = await screen.findByTestId("wf-test-dialog");
    expect(screen.getByTestId("wf-test-warning").textContent).toContain(
      "本次测试将直接修改所选工作区，结束后不会自动撤销",
    );
    const location = screen.getByTestId("wf-test-write-location").textContent ?? "";
    expect(location).toContain("周报项目");
    expect(location).toContain("E:\\work\\weekly");
    expect(dialog.textContent).not.toContain("临时工作树");
  });

  it("一句话编排缺 BOT 显示占位：取消不创建，确认后按原节点标识绑定", async () => {
    const graph = createEmptyGraph("new");
    const workflow = makeWorkflowIpc({ detail: detailFor(graph) });
    const { bots } = await openStudio(graph, { workflow, bots: [] });
    const chatInput = screen.getByLabelText("输入工作流目标或修改") as HTMLTextAreaElement;
    fireEvent.change(chatInput, {
      target: {
        value:
          "每周一早上九点，让调研和数据两个 BOT 分头准备周报，写作 BOT 汇总。如果材料不全，就让它补充，最多两次。交给我确认，通过后给我 PDF。",
      },
    });
    fireEvent.click(screen.getByTestId("wf-chat-send"));
    const questions = await screen.findByTestId("wf-chat-questions");
    fireEvent.click(within(questions).getByText("每周一 09:00"));
    fireEvent.click(screen.getByText("直接生成"));
    await screen.findByTestId("wf-plan-result");
    await waitFor(
      () =>
        expect(
          (workflow.getCurrent()!.definition as WorkflowGraph).orchestration?.status,
        ).toBe("ready"),
      { timeout: 3000 },
    );
    const saved = workflow.getCurrent()!.definition as WorkflowGraph;
    const placeholder =
      saved.nodes.find((node) => node.type === "bot" && node.placeholder) ??
      saved.nodes
        .flatMap((node) => (node.type === "loop" ? node.body.nodes : []))
        .find((node) => node.type === "bot" && node.placeholder);
    expect(placeholder).toBeTruthy();
    const nodeId = placeholder!.id;
    const nodeCount = saved.nodes.reduce(
      (count, node) => count + 1 + (node.type === "loop" ? node.body.nodes.length : 0),
      0,
    );

    fireEvent.click(screen.getByTestId(`wf-node-${nodeId}`));
    fireEvent.click(screen.getByTestId("wf-tab-settings"));
    fireEvent.click(
      within(screen.getByTestId("wf-inspector")).getByRole("button", { name: "新建 BOT" }),
    );
    const dialog = await screen.findByTestId("wf-new-bot-dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByTestId("wf-new-bot-dialog")).toBeNull());
    expect(bots.saveBot).not.toHaveBeenCalled();
    const afterCancel = workflow.getCurrent()!.definition as WorkflowGraph;
    const stillPlaceholder =
      afterCancel.nodes.find((node) => node.id === nodeId) ??
      afterCancel.nodes
        .flatMap((node) => (node.type === "loop" ? node.body.nodes : []))
        .find((node) => node.id === nodeId);
    expect(stillPlaceholder?.type === "bot" && stillPlaceholder.placeholder).toBe(true);

    fireEvent.click(
      within(screen.getByTestId("wf-inspector")).getByRole("button", { name: "新建 BOT" }),
    );
    const dialog2 = await screen.findByTestId("wf-new-bot-dialog");
    await waitFor(() => expect(within(dialog2).getByRole("combobox")).toBeTruthy());
    fireEvent.click(within(dialog2).getByTestId("wf-new-bot-save"));
    await waitFor(() => expect(bots.saveBot).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByTestId("wf-new-bot-dialog")).toBeNull());
    await waitFor(
      () =>
        expect(
          (
            workflow.getCurrent()!.definition as WorkflowGraph
          ).nodes.some(
            (node) =>
              (node.id === nodeId && node.type === "bot" && !node.placeholder && Boolean(node.bot_id)) ||
              (node.type === "loop" &&
                node.body.nodes.some(
                  (inner) =>
                    inner.id === nodeId &&
                    inner.type === "bot" &&
                    !inner.placeholder &&
                    Boolean(inner.bot_id),
                )),
          ),
        ).toBe(true),
      { timeout: 3000 },
    );
    const bound = workflow.getCurrent()!.definition as WorkflowGraph;
    const boundCount = bound.nodes.reduce(
      (count, node) => count + 1 + (node.type === "loop" ? node.body.nodes.length : 0),
      0,
    );
    expect(boundCount).toBe(nodeCount);
  });

  it("运行视图接线产物打开/另存与人工确认操作", async () => {
    const trigger = createTriggerNode({ x: 40, y: 160 }, { kind: "schedule", expression: "0 9 * * 1" });
    const bot = createBotNode({ x: 340, y: 160 }, { id: BOT_ID, name: "写作 BOT" });
    bot.allow_workflow = true;
    const approval = createApprovalNode({ x: 620, y: 160 }, "人工确认");
    approval.max_rework = 1;
    const output = createOutputNode({ x: 900, y: 160 }, "交付周报");
    let graph = createEmptyGraph("approval-run");
    graph.workspace_id = "ws_1";
    graph = applyOperations(graph, [
      { kind: "add_node", node: trigger },
      { kind: "add_node", node: bot },
      { kind: "add_node", node: approval },
      { kind: "add_node", node: output },
      { kind: "connect", edge: createEdge({ from_node: trigger.id, to_node: bot.id, artifact: "触发信息" }) },
      { kind: "connect", edge: createEdge({ from_node: bot.id, to_node: approval.id, artifact: "初稿" }) },
      { kind: "connect", edge: createEdge({ from_node: approval.id, to_node: output.id, artifact: "确认稿" }) },
    ]);
    const approvalId = "01JAPPROVAL0000000000000001";
    const runDetail = {
      workflow_run_id: RUN,
      workflow_id: WORKFLOW,
      session_id: SESSION,
      status: "waiting_approval",
      priority: 0,
      started_at: 10,
      finished_at: null,
      error: null,
      nodes: [],
      approvals: [
        {
          id: approvalId,
          node_id: approval.id,
          node_title: "人工确认",
          status: "pending",
          version: 1,
          requested_at: 10,
        },
      ],
      artifacts: [
        {
          id: "01J8ZQ5R0N7W9Y8X6V4T2S0KA1",
          name: "最终报告.md",
          kind: "text",
          size: 1024,
          final: true,
          preview: "REPORT_PREVIEW",
        },
      ],
    };
    const workflow = makeWorkflowIpc({
      detail: detailFor(graph),
      runs: [
        {
          workflow_run_id: RUN,
          workflow_id: WORKFLOW,
          session_id: SESSION,
          status: "waiting_approval",
          priority: 0,
          started_at: 10,
          finished_at: null,
          error: null,
        },
      ],
      runDetail,
    });
    const approvalResolve = vi.fn(async () => ({ approval_id: approvalId, status: "approved" }));
    const pickSavePath = vi.fn(async () => "C:\\temp\\最终报告.md");
    const pickDirectoryPath = vi.fn(async () => null);
    const artifactExport = vi.fn(async (input: { target_path: string }) => ({
      saved: true,
      path: input.target_path,
      name: "最终报告.md",
      kind: "text",
      size: 1024,
    }));
    Object.assign(workflow.ipc, {
      approvalResolve,
      pickSavePath,
      pickDirectoryPath,
      artifactExport,
    });
    const onOpenSession = vi.fn();
    await openStudio(graph, { workflow, onOpenSession });
    fireEvent.click(screen.getByTestId("wf-open-runs"));
    await screen.findByTestId("workflow-run-view");
    fireEvent.click(screen.getByTestId("wf-run-open-session"));
    expect(onOpenSession).toHaveBeenCalledWith(SESSION);

    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
    fireEvent.click(screen.getByTestId("wf-artifact-open-最终报告.md"));
    expect(openSpy).toHaveBeenCalledWith(
      `aether-artifact-open://preview/${RUN}/01J8ZQ5R0N7W9Y8X6V4T2S0KA1`,
      "_blank",
      "noopener,noreferrer",
    );
    fireEvent.click(screen.getByTestId("wf-artifact-save-最终报告.md"));
    await waitFor(() =>
      expect(artifactExport).toHaveBeenCalledWith({
        workflow_run_id: RUN,
        artifact_id: "01J8ZQ5R0N7W9Y8X6V4T2S0KA1",
        target_path: "C:\\temp\\最终报告.md",
      }),
    );
    expect(pickSavePath).toHaveBeenCalledWith("最终报告.md");
    expect(screen.getByTestId("wf-artifact-preview-最终报告.md").textContent).toContain(
      "REPORT_PREVIEW",
    );

    const note = screen.getByPlaceholderText("填写审批意见（打回必填）");
    fireEvent.change(note, { target: { value: "同意发布" } });
    fireEvent.click(screen.getByTestId(`wf-approval-approve-${approvalId}`));
    await waitFor(() =>
      expect(approvalResolve).toHaveBeenCalledWith({
        approval_id: approvalId,
        expected_version: 1,
        decision: "approve",
        note: "同意发布",
      }),
    );
  });

  it("汇聚设置只展示等待全部成功，不提供任一完成或法定人数选项", async () => {
    const trigger = createTriggerNode({ x: 40, y: 160 }, { kind: "schedule", expression: "0 9 * * 1" });
    const bot = createBotNode({ x: 320, y: 160 }, { id: BOT_ID, name: "写作 BOT" });
    bot.allow_workflow = true;
    const join = createJoinNode({ x: 600, y: 160 });
    const output = createOutputNode({ x: 880, y: 160 });
    let graph = createEmptyGraph("join-ui");
    graph.workspace_id = "ws_1";
    graph = applyOperations(graph, [
      { kind: "add_node", node: trigger },
      { kind: "add_node", node: bot },
      { kind: "add_node", node: join },
      { kind: "add_node", node: output },
      { kind: "connect", edge: createEdge({ from_node: trigger.id, to_node: bot.id, artifact: "触发信息" }) },
      { kind: "connect", edge: createEdge({ from_node: trigger.id, to_node: join.id, artifact: "分支一" }) },
      { kind: "connect", edge: createEdge({ from_node: bot.id, to_node: join.id, artifact: "分支二" }) },
      { kind: "connect", edge: createEdge({ from_node: join.id, to_node: output.id, artifact: "汇总结果" }) },
    ]);
    await openStudio(graph);
    fireEvent.click(screen.getByTestId(`wf-node-${join.id}`));
    fireEvent.click(screen.getByTestId("wf-tab-settings"));
    const inspector = screen.getByTestId("wf-inspector");
    expect(inspector.textContent).toContain("等待全部成功");
    expect(inspector.textContent).toContain("所有已激活分支都必须成功");
    expect(screen.queryByLabelText("汇聚方式")).toBeNull();
    expect(inspector.textContent).not.toContain("任一完成");
    expect(inspector.textContent).not.toContain("法定人数");
  });
});
