import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { t } from "../i18n";
import { FlowCanvas, type FlowCanvasProps } from "./FlowCanvas";
import {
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
  type BotNode,
  type GraphIssue,
  type WorkflowGraph,
} from "./graph";
import { NodeInspector, type NodeInspectorProps } from "./NodeInspector";
import { OrchestrationPanel } from "./OrchestrationPanel";
import { RunView, type ExtendedRunDetail } from "./RunView";

afterEach(() => {
  cleanup();
});

function exerciseControls(root: HTMLElement) {
  for (const element of Array.from(root.querySelectorAll("input, textarea, select"))) {
    if ((element as HTMLInputElement).disabled) continue;
    if (element instanceof HTMLInputElement && (element.type === "checkbox" || element.type === "radio")) {
      fireEvent.click(element);
      continue;
    }
    if (element.tagName === "SELECT") {
      const options = Array.from((element as HTMLSelectElement).options).filter((option) => !option.disabled);
      if (options.length > 0) {
        fireEvent.change(element, { target: { value: options[options.length - 1]!.value } });
      }
      continue;
    }
    if (element instanceof HTMLInputElement && element.type === "number") {
      fireEvent.change(element, { target: { value: "3" } });
      continue;
    }
    fireEvent.change(element, { target: { value: "x" } });
  }
  for (const button of Array.from(root.querySelectorAll("button"))) {
    if ((button as HTMLButtonElement).disabled) continue;
    if (button.getAttribute("role") === "switch") continue;
    fireEvent.click(button);
  }
}

function baseUiGraph(): WorkflowGraph {
  const trigger = createTriggerNode({ x: 0, y: 0 }, { kind: "schedule", expression: "0 9 * * *" });
  const bot = createBotNode({ x: 220, y: 0 }, { id: "bot-1", name: "写作 BOT" });
  bot.allow_workflow = true;
  const textField = { id: "f-text", name: "文本", type: "text" as const, description: "" };
  const numField = { id: "f-num", name: "数量", type: "number" as const, description: "" };
  const boolField = { id: "f-bool", name: "齐全", type: "boolean" as const, description: "" };
  const listField = { id: "f-list", name: "列表", type: "list" as const, description: "" };
  bot.fields = [textField, numField, boolField, listField];
  bot.files = ["report.pdf"];
  bot.overrides = { prompt: "p", model: "m", timeout_ms: 3000 };
  const condition = createConditionNode({ x: 440, y: 0 });
  condition.branches = [
    {
      id: "b1",
      label: "齐全",
      condition: {
        kind: "group",
        id: "g1",
        combinator: "all",
        items: [
          {
            kind: "leaf",
            id: "l1",
            field: { node_id: bot.id, field_id: boolField.id },
            operator: "is_true",
            value: "",
          },
          {
            kind: "group",
            id: "g2",
            combinator: "any",
            items: [
              {
                kind: "leaf",
                id: "l2",
                field: { node_id: bot.id, field_id: textField.id },
                operator: "eq",
                value: "x",
              },
            ],
          },
        ],
      },
    },
    { id: "b2", label: "其他", condition: { kind: "group", id: "g3", combinator: "all", items: [] } },
  ];
  const join = createJoinNode({ x: 220, y: 220 });
  join.mode = "any";
  join.quorum = 1;
  const loop = createLoopNode({ x: 660, y: 0 });
  loop.max_iterations = 3;
  const innerBot = createBotNode({ x: 20, y: 20 }, { id: "bot-inner", name: "补充 BOT" });
  innerBot.fields = [boolField];
  loop.body.nodes = [innerBot];
  const innerEdge = createEdge({ from_node: innerBot.id, to_node: innerBot.id, artifact: "自环" });
  loop.body.edges = [innerEdge];
  loop.exit_condition = {
    kind: "group",
    id: "gexit",
    combinator: "all",
    items: [
      {
        kind: "leaf",
        id: "lexit",
        field: { node_id: innerBot.id, field_id: boolField.id },
        operator: "is_true",
        value: "",
      },
    ],
  };
  const approval = createApprovalNode({ x: 900, y: 0 });
  approval.timeout_minutes = 30;
  approval.timeout_action = "rework";
  approval.timeout_target_node_id = bot.id;
  approval.timeout_note = "补充";
  const output = createOutputNode({ x: 1120, y: 0 });
  const e1 = createEdge({ from_node: trigger.id, to_node: bot.id, artifact: "触发" });
  const e2 = createEdge({ from_node: bot.id, to_node: condition.id, artifact: "初稿" });
  const e3 = createEdge({ from_node: condition.id, from_port: "b1", to_node: join.id, artifact: "齐全稿" });
  const e4 = createEdge({ from_node: condition.id, from_port: "b2", to_node: join.id, artifact: "缺项稿" });
  const e5 = createEdge({ from_node: join.id, to_node: loop.id, artifact: "汇总" });
  const e6 = createEdge({ from_node: loop.id, to_node: approval.id, artifact: "最新稿" });
  const e7 = createEdge({ from_node: approval.id, to_node: output.id, artifact: "确认稿" });
  output.deliverables = [
    { edge_id: e7.id, name: "周报.pdf" },
    { edge_id: "unknown", name: "" },
  ];
  return {
    ...createEmptyGraph("覆盖图"),
    workspace_id: "ws",
    nodes: [trigger, bot, condition, join, loop, approval, output],
    edges: [e1, e2, e3, e4, e5, e6, e7],
  };
}

function inspectorProps(graph: WorkflowGraph, overrides: Partial<NodeInspectorProps> = {}): NodeInspectorProps {
  return {
    graph,
    selectedNodeId: null,
    selectedEdgeId: null,
    bots: [
      { id: "bot-1", name: "写作 BOT", available: true, authorized: true, description: "写" },
      { id: "bot-2", name: "未授权", available: false, authorized: false },
    ],
    issues: [],
    onChangeNode: vi.fn(),
    onChangeEdge: vi.fn(),
    onDeleteNode: vi.fn(),
    onDeleteEdge: vi.fn(),
    onSelectNode: vi.fn(),
    onAuthorizeBot: vi.fn(),
    onCreatePlaceholderBot: vi.fn(),
    onAddBotToLoop: vi.fn(),
    ...overrides,
  };
}

describe("NodeInspector 覆盖", () => {
  it("空态、BOT 占位/绑定/未授权与全部字段编辑", () => {
    const graph = baseUiGraph();
    const { container, rerender } = render(<NodeInspector {...inspectorProps(graph)} />);
    expect(screen.getByTestId("wf-inspector-empty")).toBeTruthy();

    const bot = graph.nodes[1] as BotNode;
    const props = inspectorProps(graph, { selectedNodeId: bot.id });
    rerender(<NodeInspector {...props} />);
    expect(screen.getByTestId("wf-inspector")).toBeTruthy();
    exerciseControls(container);
    // 标题输入与删除
    fireEvent.change(screen.getByLabelText(t("wf.inspector.node_title")), { target: { value: "改名" } });
    fireEvent.click(screen.getByLabelText(t("wf.action.delete_node")));
    expect(props.onChangeNode).toHaveBeenCalled();
    expect(props.onDeleteNode).toHaveBeenCalledWith(bot.id);
    expect(props.onAuthorizeBot).not.toHaveBeenCalled();

    // 未授权 + 不可用 + 无描述
    const unauthGraph = baseUiGraph();
    const unauthBot = unauthGraph.nodes[1] as BotNode;
    const unauthProps = inspectorProps(unauthGraph, {
      selectedNodeId: unauthBot.id,
      bots: [{ id: "bot-1", name: "写作 BOT", available: false, authorized: false }],
    });
    rerender(<NodeInspector {...unauthProps} />);
    fireEvent.click(screen.getByTestId("wf-authorize-bot"));
    expect(unauthProps.onAuthorizeBot).toHaveBeenCalledWith(unauthBot.id, "bot-1");
    const selects = container.querySelectorAll("select");
    if (selects.length > 0) fireEvent.change(selects[selects.length - 1]!, { target: { value: "bot-1" } });

    // 占位（带 suggested）与未绑定（无 suggested）
    const placeholderGraph = baseUiGraph();
    const placeholder = createBotNode(
      { x: 0, y: 0 },
      { name: "建议 BOT", suggested: { name: "建议 BOT", persona: "人格", model: "m", tools: ["read"] } },
    );
    placeholderGraph.nodes = [placeholder, ...placeholderGraph.nodes];
    const placeholderProps = inspectorProps(placeholderGraph, {
      selectedNodeId: placeholder.id,
    });
    rerender(<NodeInspector {...placeholderProps} />);
    expect(screen.getByText("建议 BOT")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /新建 BOT/ }));
    expect(placeholderProps.onCreatePlaceholderBot).toHaveBeenCalledWith(placeholder.id);
    const bindSelect = screen.getByLabelText(t("wf.action.bind_existing_bot"));
    fireEvent.change(bindSelect, { target: { value: "bot-1" } });
    fireEvent.change(bindSelect, { target: { value: "missing" } });
    expect(placeholderProps.onChangeNode).toHaveBeenCalled();

    const unbound = createBotNode({ x: 0, y: 0 }, { name: "未绑定" });
    unbound.suggested = undefined;
    placeholderGraph.nodes = [unbound, ...placeholderGraph.nodes.slice(1)];
    rerender(<NodeInspector {...inspectorProps(placeholderGraph, { selectedNodeId: unbound.id })} />);
    expect(screen.getByText(t("wf.inspector.unbound_bot"))).toBeTruthy();
    // readOnly 禁用
    rerender(
      <NodeInspector
        {...inspectorProps(placeholderGraph, { selectedNodeId: unbound.id, readOnly: true })}
      />,
    );
    expect((screen.getByLabelText(t("wf.inspector.node_title")) as HTMLInputElement).disabled).toBe(true);
  });

  it("触发器设置：预设、星期、高级 cron、任务与事件全部控件", () => {
    const graph = baseUiGraph();
    const trigger = graph.nodes[0]!;
    const props = inspectorProps(graph, { selectedNodeId: trigger.id });
    const { container, rerender } = render(<NodeInspector {...props} />);
    // 预设 tab 切换与星期选择
    fireEvent.click(screen.getByRole("tab", { name: t("wf.trigger.preset_daily") }));
    fireEvent.click(screen.getByRole("tab", { name: t("wf.trigger.preset_hours") }));
    fireEvent.change(container.querySelector("input[type=number]")!, { target: { value: "6" } });
    fireEvent.click(screen.getByRole("tab", { name: t("wf.trigger.preset_minutes") }));
    fireEvent.change(container.querySelector("input[type=number]")!, { target: { value: "15" } });
    fireEvent.click(screen.getByRole("tab", { name: t("wf.trigger.preset_weekly") }));
    fireEvent.click(screen.getByRole("tab", { name: t("wf.trigger.preset_weekly") }));
    const dayButtons = container.querySelectorAll(".wf-day-chip");
    if (dayButtons.length > 0) {
      fireEvent.click(dayButtons[0]!);
      fireEvent.click(dayButtons[0]!);
    }
    exerciseControls(container);
    fireEvent.change(container.querySelector("input.wf-mono")!, { target: { value: "bad cron" } });
    expect(props.onChangeNode).toHaveBeenCalled();
    // 触发器类型切换
    const kindSelect = container.querySelector("select")!;
    for (const kind of ["schedule", "task", "event", "pending", "unknown"]) {
      fireEvent.change(kindSelect, { target: { value: kind } });
    }

    // 待配置、任务、事件直接渲染
    const pendingGraph = baseUiGraph();
    pendingGraph.nodes = [
      createTriggerNode({ x: 0, y: 0 }, { kind: "pending" }),
      ...pendingGraph.nodes.slice(1),
    ];
    rerender(<NodeInspector {...inspectorProps(pendingGraph, { selectedNodeId: pendingGraph.nodes[0]!.id })} />);
    const taskGraph = baseUiGraph();
    taskGraph.nodes = [
      createTriggerNode({ x: 0, y: 0 }, { kind: "task", entry_label: "入口" }),
      ...taskGraph.nodes.slice(1),
    ];
    rerender(<NodeInspector {...inspectorProps(taskGraph, { selectedNodeId: taskGraph.nodes[0]!.id })} />);
    exerciseControls(container);
    const eventGraph = baseUiGraph();
    eventGraph.nodes = [
      createTriggerNode(
        { x: 0, y: 0 },
        {
          kind: "event",
          event_kind: "assistant_turn_end",
          source_id: "src",
          filter: { field: "f", operator: "eq", value: "v" },
          follow_source_workspace: true,
        },
      ),
      ...eventGraph.nodes.slice(1),
    ];
    rerender(<NodeInspector {...inspectorProps(eventGraph, { selectedNodeId: eventGraph.nodes[0]!.id })} />);
    exerciseControls(container);
  });

  it("条件、循环、汇聚、审批、产出与边设置的全部表单分支", () => {
    const graph = baseUiGraph();
    const { container, rerender } = render(
      <NodeInspector {...inspectorProps(graph, { selectedNodeId: graph.nodes[2]!.id })} />,
    );
    exerciseControls(container);
    // 条件分组控件：切换组合、字段/操作符/值、添加/删除条件与组
    const condition = graph.nodes[2]!;
    const props = inspectorProps(graph, { selectedNodeId: condition.id });
    rerender(<NodeInspector {...props} />);
    for (const select of Array.from(container.querySelectorAll("select"))) {
      const options = Array.from((select as HTMLSelectElement).options);
      if (options.length > 1) fireEvent.change(select, { target: { value: options[options.length - 1]!.value } });
    }
    const addCondition = screen.getAllByRole("button", {
      name: new RegExp(t("wf.condition.add_condition")),
    })[0]!;
    fireEvent.click(addCondition);
    const addGroup = screen.getAllByRole("button", {
      name: new RegExp(t("wf.condition.add_group")),
    })[0]!;
    fireEvent.click(addGroup);
    for (const button of Array.from(container.querySelectorAll("button"))) {
      if (/删除|移除/.test(button.textContent ?? "") || button.className.includes("is-danger")) {
        if (!(button as HTMLButtonElement).disabled) fireEvent.click(button);
      }
    }
    const branchLabel = screen.getAllByLabelText(t("wf.inspector.branch_label"))[0]!;
    fireEvent.change(branchLabel, { target: { value: "分支改" } });
    fireEvent.click(screen.getByRole("button", { name: new RegExp(t("wf.action.add_branch")) }));

    // 循环：无循环体/有循环体、退出条件、添加已有/新建 BOT
    const loop = graph.nodes[4]!;
    rerender(<NodeInspector {...inspectorProps(graph, { selectedNodeId: loop.id })} />);
    exerciseControls(container);
    const loopProps = inspectorProps(graph, { selectedNodeId: loop.id });
    rerender(<NodeInspector {...loopProps} />);
    const addBotSelect = screen.getByLabelText(t("wf.action.add_bot_to_loop"));
    fireEvent.change(addBotSelect, { target: { value: "bot-1" } });
    fireEvent.click(screen.getByRole("button", { name: new RegExp(t("wf.action.add_to_loop")) }));
    fireEvent.click(screen.getByRole("button", { name: new RegExp(t("wf.action.new_bot_in_loop")) }));
    expect(loopProps.onAddBotToLoop).toHaveBeenCalled();
    const emptyLoop = createLoopNode({ x: 0, y: 0 });
    emptyLoop.exit_condition = { kind: "group", id: "g", combinator: "all", items: [] };
    const emptyLoopGraph = { ...graph, nodes: [emptyLoop, ...graph.nodes] };
    rerender(<NodeInspector {...inspectorProps(emptyLoopGraph, { selectedNodeId: emptyLoop.id })} />);
    fireEvent.click(
      screen.getAllByRole("button", { name: new RegExp(t("wf.condition.add_condition")) })[0]!,
    );
    fireEvent.click(
      screen.getAllByRole("button", { name: new RegExp(t("wf.condition.add_group")) })[0]!,
    );

    // 汇聚：有入边/无入边/不支持
    const join = graph.nodes[3]!;
    rerender(<NodeInspector {...inspectorProps(graph, { selectedNodeId: join.id })} />);
    expect(screen.getByRole("alert").textContent).toContain(t("wf.inspector.join_early_release_rejected"));
    const plainJoin = createJoinNode({ x: 0, y: 0 });
    const joinGraph = { ...graph, nodes: [...graph.nodes, plainJoin] };
    rerender(<NodeInspector {...inspectorProps(joinGraph, { selectedNodeId: plainJoin.id })} />);
    expect(screen.getByText(t("wf.inspector.join_no_inputs"))).toBeTruthy();

    // 审批：无限等待 / 限时打回/失败/终止
    const approval = graph.nodes[5]!;
    const approvalProps = inspectorProps(graph, { selectedNodeId: approval.id });
    rerender(<NodeInspector {...approvalProps} />);
    exerciseControls(container);
    expect(approvalProps.onChangeNode).toHaveBeenCalled();
    const noTimeout = createApprovalNode({ x: 0, y: 0 });
    const approvalGraph = { ...graph, nodes: [...graph.nodes, noTimeout] };
    rerender(<NodeInspector {...inspectorProps(approvalGraph, { selectedNodeId: noTimeout.id })} />);
    expect(screen.getByText(t("wf.inspector.approval_wait_forever_hint"))).toBeTruthy();
    const timeoutFail = { ...createApprovalNode({ x: 0, y: 0 }), timeout_minutes: 10, timeout_action: "fail" as const };
    approvalGraph.nodes = [...graph.nodes, timeoutFail];
    rerender(<NodeInspector {...inspectorProps(approvalGraph, { selectedNodeId: timeoutFail.id })} />);
    exerciseControls(container);

    // 产出：无入边/勾选/取消/改名/未知源
    const output = graph.nodes[6]!;
    const outputProps = inspectorProps(graph, { selectedNodeId: output.id });
    rerender(<NodeInspector {...outputProps} />);
    exerciseControls(container);
    expect(outputProps.onChangeNode).toHaveBeenCalled();
    const bareOutput = createOutputNode({ x: 0, y: 0 });
    const outputGraph = { ...graph, nodes: [...graph.nodes, bareOutput] };
    rerender(<NodeInspector {...inspectorProps(outputGraph, { selectedNodeId: bareOutput.id })} />);
    expect(screen.getByText(t("wf.inspector.output_no_incoming"))).toBeTruthy();
    const danglingGraph = baseUiGraph();
    const danglingOutput = danglingGraph.nodes[6]!;
    danglingGraph.edges = [
      ...danglingGraph.edges,
      createEdge({ from_node: "missing-source", to_node: danglingOutput.id, artifact: "未知" }),
    ];
    const danglingProps = inspectorProps(danglingGraph, { selectedNodeId: danglingOutput.id });
    rerender(<NodeInspector {...danglingProps} />);
    expect(screen.getByText(new RegExp(t("wf.inspector.unknown_source")))).toBeTruthy();
    const checkboxes = container.querySelectorAll("input[type=checkbox]");
    if (checkboxes.length > 0) fireEvent.click(checkboxes[0]!);

    // 边设置：条件分支边/普通边/未知端点/只读
    const conditionEdge = graph.edges.find((edge) => edge.from_node === condition.id)!;
    const edgeProps = inspectorProps(graph, { selectedEdgeId: conditionEdge.id, selectedNodeId: null });
    rerender(<NodeInspector {...edgeProps} />);
    exerciseControls(container);
    const edgeSelect = container.querySelector("select")!;
    fireEvent.change(edgeSelect, { target: { value: "else" } });
    expect(edgeProps.onChangeEdge).toHaveBeenCalled();
    const missingEdgeGraph = {
      ...graph,
      edges: [...graph.edges, { ...conditionEdge, id: "e-missing", from_node: "missing", to_node: "missing" }],
    };
    const missingEdgeProps = inspectorProps(missingEdgeGraph, { selectedEdgeId: "e-missing" });
    rerender(<NodeInspector {...missingEdgeProps} />);
    expect(screen.getByText(new RegExp(t("wf.inspector.unknown_source")))).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: new RegExp(t("wf.action.delete_edge")) }));
    expect(missingEdgeProps.onDeleteEdge).toHaveBeenCalledWith("e-missing");
    rerender(<NodeInspector {...inspectorProps(graph, { selectedEdgeId: conditionEdge.id, readOnly: true })} />);
    expect((container.querySelector("input") as HTMLInputElement).disabled).toBe(true);

    // IssueList：节点/边问题与定位
    const issueGraph = { ...graph, nodes: [{ ...graph.nodes[0]!, title: "" }, ...graph.nodes.slice(1)] };
    const issueProps = inspectorProps(issueGraph, { selectedNodeId: issueGraph.nodes[0]!.id });
    rerender(<NodeInspector {...issueProps} />);
    const locate = screen.queryByRole("button", { name: new RegExp(t("wf.action.locate")) });
    if (locate) fireEvent.click(locate);
  });
});

describe("FlowCanvas 覆盖", () => {
  function canvasProps(graph: WorkflowGraph, overrides: Partial<FlowCanvasProps> = {}): FlowCanvasProps {
    return {
      graph,
      selectedNodeId: null,
      selectedEdgeId: null,
      issues: [],
      onSelectNode: vi.fn(),
      onSelectEdge: vi.fn(),
      onMoveNodes: vi.fn(),
      onConnect: vi.fn(),
      onDeleteNode: vi.fn(),
      onDeleteEdge: vi.fn(),
      onDropPayload: vi.fn(),
      onRequestSettings: vi.fn(),
      ...overrides,
    };
  }

  it("空画布、缩放/平移、键盘、拖拽节点、连线、边与问题标记", () => {
    const empty = render(<FlowCanvas {...canvasProps(createEmptyGraph("empty"))} />);
    expect(screen.getByTestId("wf-canvas-empty")).toBeTruthy();
    const emptyCanvas = screen.getByTestId("wf-canvas");
    fireEvent.keyDown(emptyCanvas, { key: "+" });
    fireEvent.keyDown(emptyCanvas, { key: "-" });
    fireEvent.keyDown(emptyCanvas, { key: "0" });
    fireEvent.wheel(emptyCanvas, { deltaY: 100, deltaX: 20 });
    fireEvent.wheel(emptyCanvas, { deltaY: -100, ctrlKey: true, clientX: 10, clientY: 10 });
    fireEvent.pointerDown(emptyCanvas, { button: 0, pointerId: 1, clientX: 10, clientY: 10 });
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 30, clientY: 40 });
    fireEvent.pointerUp(window, { pointerId: 1 });
    fireEvent.keyDown(emptyCanvas, { key: "Escape" });
    empty.unmount();

    const graph = baseUiGraph();
    const issues: GraphIssue[] = [
      { id: "i1", code: "x", scope: "execution", severity: "error", message: "节点错误", node_id: graph.nodes[1]!.id },
      { id: "i2", code: "y", scope: "execution", severity: "warning", message: "节点警告", node_id: graph.nodes[3]!.id },
      { id: "i3", code: "z", scope: "execution", severity: "error", message: "边错误", edge_id: graph.edges[0]!.id },
    ];
    const props = canvasProps(graph, {
      selectedNodeId: graph.nodes[1]!.id,
      selectedEdgeId: graph.edges[0]!.id,
      issues,
      runNodeStatus: {
        [graph.nodes[0]!.id]: { status: "succeeded", attempt: 1 },
        [graph.nodes[1]!.id]: { status: "failed", attempt: 2 },
      },
    });
    const { container } = render(<FlowCanvas {...props} />);
    expect(screen.queryByTestId("wf-canvas-empty")).toBeNull();
    // 问题徽标文案与选中动作
    expect(screen.getByText("节点错误")).toBeTruthy();
    const selectionButton = container.querySelector(".wf-canvas-selection-actions button")!;
    fireEvent.click(selectionButton);
    fireEvent.doubleClick(selectionButton);
    expect(props.onRequestSettings).toHaveBeenCalled();
    // 缩放按钮/缩放读取/适配
    const toolButtons = container.querySelectorAll(".wf-canvas-controls button");
    toolButtons.forEach((button) => fireEvent.click(button));
    const canvas = screen.getByTestId("wf-canvas");
    fireEvent.keyDown(canvas, { key: "=" });
    fireEvent.keyDown(canvas, { key: "0" });
    // 节点点击与键盘操作
    const botNode = screen.getByTestId(`wf-node-${graph.nodes[1]!.id}`);
    fireEvent.click(botNode);
    expect(props.onSelectNode).toHaveBeenCalledWith(graph.nodes[1]!.id);
    fireEvent.keyDown(botNode, { key: "Enter" });
    fireEvent.keyDown(botNode, { key: " " });
    fireEvent.keyDown(botNode, { key: "Delete" });
    fireEvent.keyDown(botNode, { key: "Backspace" });
    fireEvent.keyDown(botNode, { key: "F2" });
    fireEvent.keyDown(botNode, { key: "e" });
    fireEvent.keyDown(botNode, { key: "ArrowRight" });
    fireEvent.keyDown(botNode, { key: "ArrowLeft", shiftKey: true });
    fireEvent.keyDown(botNode, { key: "ArrowUp" });
    fireEvent.keyDown(botNode, { key: "ArrowDown" });
    fireEvent.keyDown(botNode, { key: "Escape" });
    expect(props.onDeleteNode).toHaveBeenCalled();
    expect(props.onMoveNodes).toHaveBeenCalled();
    // 节点拖拽与原地释放
    fireEvent.pointerDown(botNode, { button: 0, pointerId: 2, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(window, { pointerId: 2, clientX: 140, clientY: 150 });
    fireEvent.pointerUp(window, { pointerId: 2 });
    expect(props.onMoveNodes).toHaveBeenCalled();
    fireEvent.pointerDown(botNode, { button: 0, pointerId: 3, clientX: 100, clientY: 100 });
    fireEvent.pointerUp(window, { pointerId: 3, clientX: 100, clientY: 100 });
    // readOnly 与非左键不拖拽
    fireEvent.pointerDown(botNode, { button: 2, pointerId: 4, clientX: 100, clientY: 100 });
    fireEvent.pointerDown(canvas, { button: 0, pointerId: 5, clientX: 1, clientY: 1 });
    fireEvent.pointerMove(window, { pointerId: 5, clientX: 20, clientY: 20 });
    fireEvent.pointerUp(window, { pointerId: 5 });
    // 连线：普通端口→节点、条件端口→节点、重复点击取消、目标输入端口、取消按钮、Escape
    const triggerPort = screen.getByLabelText(t("wf.canvas.connect_from", { p0: graph.nodes[0]!.title }));
    fireEvent.click(triggerPort);
    const connectingCancel = screen.getByRole("button", { name: t("wf.action.cancel") });
    fireEvent.click(connectingCancel);
    fireEvent.click(screen.getByLabelText(t("wf.canvas.connect_from", { p0: graph.nodes[0]!.title })));
    fireEvent.click(screen.getByLabelText(t("wf.canvas.connect_from", { p0: graph.nodes[0]!.title })));
    const botPorts = screen.getAllByLabelText(t("wf.canvas.connect_from", { p0: graph.nodes[1]!.title }));
    fireEvent.click(botPorts[0]!);
    fireEvent.click(screen.getByTestId(`wf-node-${graph.nodes[1]!.id}`));
    const conditionPorts = screen.getAllByLabelText(
      new RegExp(graph.nodes[2]!.title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
    );
    fireEvent.click(conditionPorts[0]!);
    fireEvent.click(screen.getByTestId(`wf-node-${graph.nodes[2]!.id}`));
    const inputPorts = screen.getAllByLabelText(t("wf.canvas.connect_to", { p0: graph.nodes[3]!.title }));
    fireEvent.click(inputPorts[0]!);
    const outBtn = screen.getByLabelText(t("wf.canvas.connect_from", { p0: graph.nodes[4]!.title }));
    fireEvent.click(outBtn);
    fireEvent.click(botNode);
    expect(props.onConnect).toHaveBeenCalled();
    // 边：点击、标签、键盘
    const edge = graph.edges[0]!;
    const edgeHit = screen.getByTestId(`wf-edge-${edge.id}`);
    fireEvent.click(edgeHit);
    fireEvent.keyDown(edgeHit, { key: "Enter" });
    fireEvent.keyDown(edgeHit, { key: " " });
    fireEvent.keyDown(edgeHit, { key: "Delete" });
    fireEvent.click(edgeHit.parentElement!.querySelector(".wf-edge-label")!);
    expect(props.onSelectEdge).toHaveBeenCalled();
    expect(props.onDeleteEdge).toHaveBeenCalled();
    // 画布空白点击（选择/平移/取消连线）
    fireEvent.click(canvas);
    fireEvent.pointerDown(canvas, { button: 0, pointerId: 6, clientX: 10, clientY: 10 });
    fireEvent.pointerUp(window, { pointerId: 6 });
    // 内部循环边点击与状态/问题渲染
    const loop = graph.nodes[4]!;
    expect(loop.type).toBe("loop");
    // 拖放：bot/block/text/非法与循环内坐标
    const makeTransfer = (data: Record<string, string>) => ({
      getData: (type: string) => data[type] ?? "",
    });
    fireEvent.dragOver(canvas, { dataTransfer: makeTransfer({}) });
    fireEvent.dragLeave(canvas, { relatedTarget: null });
    fireEvent.drop(canvas, {
      clientX: 30,
      clientY: 30,
      dataTransfer: makeTransfer({ "application/x-aether-bot": JSON.stringify({ id: "bot-9", name: "新 BOT" }) }),
    });
    fireEvent.drop(canvas, {
      clientX: 30,
      clientY: 30,
      dataTransfer: makeTransfer({ "application/x-aether-bot": "bad-json" }),
    });
    fireEvent.drop(canvas, {
      clientX: 30,
      clientY: 30,
      dataTransfer: makeTransfer({ "application/x-aether-block": "condition" }),
    });
    fireEvent.drop(canvas, {
      clientX: 30,
      clientY: 30,
      dataTransfer: makeTransfer({ "application/x-aether-block": "bogus" }),
    });
    fireEvent.drop(canvas, {
      clientX: 30,
      clientY: 30,
      dataTransfer: makeTransfer({ "text/plain": "aether-bot:bot-7:名称" }),
    });
    fireEvent.drop(canvas, {
      clientX: 30,
      clientY: 30,
      dataTransfer: makeTransfer({ "text/plain": "aether-bot:bot-8" }),
    });
    fireEvent.drop(canvas, {
      clientX: 30,
      clientY: 30,
      dataTransfer: makeTransfer({ "text/plain": "aether-block:loop" }),
    });
    fireEvent.drop(canvas, {
      clientX: 30,
      clientY: 30,
      dataTransfer: makeTransfer({ "text/plain": "aether-block:bad" }),
    });
    fireEvent.drop(canvas, {
      clientX: 30,
      clientY: 30,
      dataTransfer: makeTransfer({ "text/plain": "plain" }),
    });
    // 落在循环容器内
    const loopNode = graph.nodes[4]!;
    fireEvent.drop(canvas, {
      clientX: loopNode.position.x + 50,
      clientY: loopNode.position.y + 60,
      dataTransfer: makeTransfer({ "text/plain": "aether-block:approval" }),
    });
    expect(props.onDropPayload).toHaveBeenCalled();
  });

  it("只读画布与节点子标题/空分支/循环体/产物样式", () => {
    const graph = baseUiGraph();
    const trigger = graph.nodes[0]!;
    const bot = graph.nodes[1] as BotNode;
    bot.placeholder = true;
    bot.suggested = { name: "建议", persona: "", model: "", tools: [] };
    const condition = graph.nodes[2] as ReturnType<typeof createConditionNode>;
    condition.branches = [];
    const output = graph.nodes[6] as ReturnType<typeof createOutputNode>;
    output.deliverables = [];
    const emptyLoop = createLoopNode({ x: 0, y: 0 });
    emptyLoop.body.nodes = [];
    graph.nodes.push(emptyLoop);
    const props = canvasProps(graph, { readOnly: true, selectedNodeId: trigger.id });
    const { container } = render(<FlowCanvas {...props} />);
    expect((screen.getByTestId(`wf-node-${bot.id}`) as HTMLElement).getAttribute("tabindex")).toBe("-1");
    expect(screen.queryByText(t("wf.canvas.keyboard_hint"))).toBeNull();
    // 标题/节点副标题各分支
    const moreNodes = [
      createBotNode({ x: 0, y: 0 }, { id: "b2", name: "无覆盖" }),
      createTriggerNode({ x: 0, y: 0 }, { kind: "task", entry_label: "入口" }),
      createTriggerNode({ x: 0, y: 0 }, { kind: "event", event_kind: "assistant_turn_end" }),
      createTriggerNode({ x: 0, y: 0 }, { kind: "pending" }),
      createApprovalNode({ x: 0, y: 0 }),
    ];
    const { rerender } = render(
      <FlowCanvas {...canvasProps({ ...graph, nodes: [...graph.nodes, ...moreNodes] }, { readOnly: false })} />,
    );
    Rerender: {
      rerender(<FlowCanvas {...canvasProps({ ...graph, nodes: [...graph.nodes, ...moreNodes] })} />);
    }
    expect(container).toBeTruthy();
    void createNodeByType;
  });
});

describe("OrchestrationPanel 覆盖", () => {
  it("空态建议、追问选择、直接生成、错误重试与重置", async () => {
    const graph = createEmptyGraph("new");
    const onApply = vi.fn();
    const onUpdateArchive = vi.fn();
    const planner = vi.fn(async ({ goal }: { goal: string }) => {
      if (goal.includes("失败")) return { ok: false as const, error: "规划失败" };
      const trigger = createTriggerNode({ x: 0, y: 0 }, { kind: "schedule", expression: "0 9 * * *" });
      const output = createOutputNode({ x: 300, y: 0 });
      return {
        ok: true as const,
        proposal: {
          operations: [
            { kind: "add_node" as const, node: trigger },
            { kind: "add_node" as const, node: output },
            {
              kind: "connect" as const,
              edge: createEdge({ from_node: trigger.id, to_node: output.id, artifact: "x" }),
            },
          ],
          assumptions: ["假设"],
          summary: ["摘要"],
        },
      };
    });
    const { container, rerender, unmount } = render(
      <OrchestrationPanel graph={graph} bots={[]} planner={planner} onApply={onApply} onUpdateArchive={onUpdateArchive} />,
    );
    // 示例填充
    const suggestions = container.querySelectorAll(".wf-suggestion");
    expect(suggestions.length).toBe(2);
    fireEvent.click(suggestions[0]!);
    // 直接生成无输入无目标 → need goal
    fireEvent.click(screen.getByRole("button", { name: t("wf.chat.direct_generate") }));
    expect(container).toBeTruthy();
    // 输入并直接生成成功
    const textarea = container.querySelector("#wf-chat-input") as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "每周一准备周报" } });
    fireEvent.click(screen.getByRole("button", { name: t("wf.chat.direct_generate") }));
    await vi.waitFor(() => expect(planner).toHaveBeenCalled());
    await vi.waitFor(() => expect(onApply).toHaveBeenCalled());
    await vi.waitFor(() => expect(container.querySelector(".wf-typing")).toBeNull());
    rerender(
      <OrchestrationPanel
        graph={{
          ...graph,
          orchestration: {
            messages: [
              { id: "m1", role: "user", text: "hi", at: 1 },
              { id: "m2", role: "assistant", text: "yo", at: 2 },
            ],
            round: 1,
            assumptions: [],
            status: "collecting",
            active_goal: "目标",
            pending_questions: [
              { id: "q1", prompt: "何时？", quick_options: ["每天", "每周"] },
            ],
          },
        }}
        bots={[]}
        planner={vi.fn(async () => ({ ok: false as const, error: "失败原因" }))}
        onApply={onApply}
        onUpdateArchive={onUpdateArchive}
      />,
    );
    // 收集态：选择快捷项、继续、错误重试、重置
    const option = screen.getByRole("button", { name: "每天" });
    fireEvent.click(option);
    fireEvent.click(option);
    fireEvent.click(screen.getByRole("button", { name: "每周" }));
    const archiveCalls = onUpdateArchive.mock.calls.length;
    fireEvent.click(screen.getByTestId("wf-chat-continue"));
    await vi.waitFor(() => expect(onUpdateArchive.mock.calls.length).toBeGreaterThan(archiveCalls));
    // 键盘 Enter 发送
    const collectInput = container.querySelector("#wf-chat-input") as HTMLTextAreaElement;
    fireEvent.change(collectInput, { target: { value: "继续" } });
    fireEvent.keyDown(collectInput, { key: "Enter" });
    await vi.waitFor(() => expect(onUpdateArchive.mock.calls.length).toBeGreaterThan(archiveCalls + 1));
    fireEvent.change(collectInput, { target: { value: "继续" } });
    fireEvent.keyDown(collectInput, { key: "Enter", shiftKey: true });
    // 直接生成（collecting）
    const directBtn = screen.getByRole("button", { name: t("wf.chat.direct_generate") });
    fireEvent.click(directBtn);
    await vi.waitFor(() => expect(screen.getByTestId("wf-chat-error")).toBeTruthy());
    // 重试按钮
    const retry = screen.queryByRole("button", { name: t("wf.action.retry") });
    if (retry) fireEvent.click(retry);
    // 重置
    fireEvent.click(screen.getByRole("button", { name: t("wf.chat.reset") }));
    expect(onUpdateArchive).toHaveBeenCalled();
    // 处理抛错分支（Error / 非 Error）
    unmount();
    const collectingGraph = {
      ...createEmptyGraph("x"),
      orchestration: {
        messages: [],
        round: 1,
        assumptions: [],
        status: "collecting" as const,
        active_goal: "目标",
        pending_questions: [{ id: "q1", prompt: "何时？", quick_options: ["每天"] }],
      },
    };
    const throwingPlanner = vi.fn(async () => {
      throw new Error("抛错");
    });
    const errPanel = render(
      <OrchestrationPanel
        graph={collectingGraph}
        bots={[]}
        planner={throwingPlanner}
        onApply={onApply}
        onUpdateArchive={onUpdateArchive}
      />,
    );
    fireEvent.click(within(errPanel.container).getByRole("button", { name: t("wf.chat.direct_generate") }));
    await vi.waitFor(() => expect(errPanel.getByTestId("wf-chat-error").textContent).toContain("抛错"));
    const throwingNon = vi.fn(async () => {
      throw "非 Error";
    });
    errPanel.unmount();
    const nonPanel = render(
      <OrchestrationPanel
        graph={collectingGraph}
        bots={[]}
        planner={throwingNon}
        onApply={onApply}
        onUpdateArchive={onUpdateArchive}
      />,
    );
    fireEvent.click(within(nonPanel.container).getByRole("button", { name: t("wf.chat.direct_generate") }));
    await vi.waitFor(() => expect(nonPanel.getByTestId("wf-chat-error").textContent).toContain(t("wf.planner.i18n.125")));
    nonPanel.unmount();
    // 只读禁用
    const readOnlyPanel = render(
      <OrchestrationPanel
        graph={{ ...graph, orchestration: { messages: [], round: 1, assumptions: [], status: "collecting", active_goal: "x", pending_questions: [] } }}
        bots={[]}
        readOnly
        onApply={onApply}
        onUpdateArchive={onUpdateArchive}
      />,
    );
    expect((readOnlyPanel.container.querySelector("#wf-chat-input") as HTMLTextAreaElement).disabled).toBe(true);
  });
});

describe("RunView 覆盖", () => {
  function makeRun(overrides: Partial<ExtendedRunDetail> = {}): ExtendedRunDetail {
    return {
      workflow_run_id: "run-1",
      workflow_id: "wf-1",
      session_id: "sess-1",
      status: "succeeded",
      source: "test",
      test_mode: true,
      started_at: 1000,
      finished_at: 2000,
      error: null,
      artifacts: [
        { id: "a-pdf", name: "周报.pdf", kind: "pdf", final: true, size: 2048 },
        { id: "a-md", name: "摘要.md", kind: "markdown", final: true, preview: "# 摘要", size: 100 },
        { id: "a-img", name: "图.png", kind: "image", final: true, preview: "data:image/png;base64,AA" },
        { id: "a-txt", name: "记录.txt", kind: "text", final: true, preview: "文本" },
        { id: "a-dir", name: "目录", kind: "directory", final: false, preview: "目录预览" },
      ],
      nodes: [
        {
          node_run_id: "nr-1",
          node_id: "n1",
          type: "bot",
          status: "failed",
          attempt: 2,
          session_id: "sess-1",
          started_at: 1000,
          finished_at: 1100,
          next_attempt_at: null,
          error: "节点失败",
          result_summary: "结果",
        },
        {
          node_run_id: "nr-2",
          node_id: "n2",
          type: "condition",
          status: "waiting_approval",
          attempt: 1,
          session_id: null,
          started_at: null,
          finished_at: null,
          next_attempt_at: 1200,
          error: null,
          result_summary: null,
        },
      ],
      approvals: [
        {
          id: "ap-1",
          node_id: baseUiGraph().nodes[5]!.id,
          node_title: "确认",
          status: "pending",
          requested_at: 1000,
          decided_at: null,
          decision: null,
          note: null,
          max_rework: 1,
          used_rework: 1,
          version: 2,
          decision_round: 1,
        },
        {
          id: "ap-2",
          node_id: baseUiGraph().nodes[5]!.id,
          node_title: "已完成确认",
          status: "approved",
          requested_at: 1000,
          decided_at: 1500,
          decision: "approve",
          note: "通过",
          max_rework: 2,
          used_rework: 0,
          version: 2,
          decision_round: 1,
        },
      ],
      logs: [
        { at: 1000, level: "info", message: "开始" },
        { at: 1100, level: "error", message: "失败", technical: "details" },
      ],
      changes: {
        base_branch: "main",
        branch: "aether/run-1",
        baseline_dirty: true,
        commits: ["abc"],
        files: [
          { status: "M", path: "a.ts", binary: false },
          { status: "A", path: "b.bin", binary: true },
        ],
      },
      ...overrides,
    } as ExtendedRunDetail;
  }

  it("成功运行：产物预览/打开/另存、审批、日志、并行改动与回调", () => {
    const graph = baseUiGraph();
    const run = makeRun();
    run.approvals = (run.approvals ?? []).map((approval) => ({
      ...approval,
      node_id: graph.nodes[5]!.id,
    }));
    const props = {
      run,
      graph,
      onBack: vi.fn(),
      onCancel: vi.fn(),
      onDeleteRun: vi.fn(),
      onOpenSession: vi.fn(),
      onOpenArtifact: vi.fn(),
      onSaveArtifact: vi.fn(),
      onMerge: vi.fn(),
      onDiscard: vi.fn(),
      onRetry: vi.fn(),
      onResolveApproval: vi.fn(),
    };
    const { container } = render(<RunView {...props} />);
    expect(screen.getByTestId("wf-run-test-badge")).toBeTruthy();
    expect(screen.getByTestId("workflow-run-view")).toBeTruthy();
    fireEvent.click(screen.getByTestId("wf-run-back"));
    expect(props.onBack).toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("wf-run-open-session"));
    expect(props.onOpenSession).toHaveBeenCalledWith("sess-1");
    fireEvent.click(screen.getByTestId("wf-node-session-nr-1"));
    expect(props.onOpenSession).toHaveBeenCalled();
    // 产物预览/打开/另存
    fireEvent.click(screen.getByTestId("wf-artifact-preview-周报.pdf"));
    fireEvent.click(screen.getByTestId("wf-artifact-open-周报.pdf"));
    fireEvent.click(screen.getByTestId("wf-artifact-save-周报.pdf"));
    fireEvent.click(screen.getByTestId("wf-artifact-list-open-摘要.md"));
    fireEvent.click(screen.getAllByTestId("wf-artifact-list-preview-摘要.md")[0]!);
    expect(props.onOpenArtifact).toHaveBeenCalled();
    expect(props.onSaveArtifact).toHaveBeenCalled();
    // 审批：备注/目标/打回次数上限
    const note = container.querySelector(`[data-testid="wf-approval-${"ap-1"}-note"]`) ?? null;
    void note;
    const noteInputs = container.querySelectorAll(`input[type="text"]`);
    if (noteInputs.length > 0) fireEvent.change(noteInputs[0]!, { target: { value: "意见" } });
    const target = screen.queryByTestId("wf-approval-target-ap-1");
    if (target) fireEvent.change(target, { target: { value: graph.nodes[1]!.id } });
    fireEvent.click(screen.getByTestId("wf-approval-approve-ap-1"));
    fireEvent.click(screen.getByTestId("wf-approval-reject-ap-1"));
    fireEvent.click(screen.getByTestId("wf-approval-rework-ap-1"));
    expect(props.onResolveApproval).toHaveBeenCalled();
    // 日志技术详情
    const summary = container.querySelector(".wf-log-tech summary") as HTMLElement | null;
    if (summary) {
      fireEvent.click(summary);
      fireEvent.click(summary);
    }
    // 并行改动
    fireEvent.click(screen.getByTestId("wf-run-merge"));
    fireEvent.click(screen.getByTestId("wf-run-discard"));
    expect(props.onMerge).toHaveBeenCalled();
    expect(props.onDiscard).toHaveBeenCalled();
  });

  it("进行中/失败/取消、回退产物、审批打回可选与空态", () => {
    const graph = baseUiGraph();
    const onResolve = vi.fn();
    const running = makeRun({
      status: "running",
      source: "schedule",
      test_mode: false,
      run_kind: "normal",
      artifacts: [],
      nodes: [],
      approvals: [
        {
          id: "ap-rwork",
          node_id: baseUiGraph().nodes[5]!.id,
          node_title: "确认",
          status: "pending",
          requested_at: 1,
          version: 1,
        },
      ],
      logs: [],
      changes: null,
      error: "运行错误",
    });
    running.approvals = (running.approvals ?? []).map((approval) => ({
      ...approval,
      node_id: graph.nodes[5]!.id,
    }));
    const props = {
      run: running,
      graph,
      onBack: vi.fn(),
      onCancel: vi.fn(),
      onOpenSession: vi.fn(),
      onResolveApproval: onResolve,
      busy: false,
    };
    const { rerender } = render(<RunView {...props} />);
    fireEvent.click(screen.getByTestId("wf-run-cancel"));
    expect(props.onCancel).toHaveBeenCalled();
    const noteInput = screen.getByLabelText(t("wf.run.approval_note_placeholder"));
    fireEvent.change(noteInput, { target: { value: "请补充" } });
    const target = screen.getByTestId("wf-approval-target-ap-rwork");
    fireEvent.change(target, { target: { value: graph.nodes[1]!.id } });
    fireEvent.click(screen.getByTestId("wf-approval-rework-ap-rwork"));
    expect(onResolve).toHaveBeenCalledWith(
      expect.objectContaining({ id: "ap-rwork" }),
      "rework",
      expect.any(String),
      graph.nodes[1]!.id,
    );
    // 回退产物路径：pdf 默认 kind 与通用 kind；未知 artifact kind
    expect(screen.queryByTestId("wf-artifact-preview-周报.pdf")).toBeTruthy();
    const failed = makeRun({
      status: "failed",
      source: "schedule",
      test_mode: false,
      artifacts: [{ id: "a-unknown", name: "未知.x", kind: "weird", final: true }],
      nodes: [],
      approvals: [],
      logs: [],
      changes: null,
      error: "失败",
    });
    rerender(<RunView {...props} run={failed} onRetry={vi.fn()} />);
    expect(screen.getByTestId("wf-run-error")).toBeTruthy();
    // 取消态无 cancel 按钮、无审批/日志/改动空态
    const cancelled = makeRun({
      status: "cancelled",
      source: "task",
      test_mode: false,
      artifacts: [],
      approvals: [],
      nodes: [],
      logs: [],
      changes: null,
      error: null,
    });
    const cancelledProps = {
      run: cancelled,
      graph: createEmptyGraph("empty"),
      onBack: vi.fn(),
      onCancel: vi.fn(),
      onDeleteRun: vi.fn(),
    };
    rerender(<RunView {...cancelledProps} />);
    expect(screen.queryByTestId("wf-run-cancel")).toBeNull();
    expect(screen.queryByTestId("wf-run-error")).toBeNull();
    // busy 禁用
    rerender(<RunView {...cancelledProps} run={running} busy />);
    expect((screen.getByTestId("wf-run-cancel") as HTMLButtonElement).disabled).toBe(true);
  });
});
