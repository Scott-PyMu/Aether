import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { RunView, type ExtendedRunDetail, type RunApprovalView } from "./workflow/RunView";
import {
  createApprovalNode,
  createBotNode,
  createEdge,
  createEmptyGraph,
} from "./workflow/graph";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const APPROVAL_ID = "01J00000000000000000000A01";

function buildGraph(reworkCount = 0) {
  const graph = createEmptyGraph("审批回归");
  const writer = createBotNode({ x: 100, y: 100 }, { id: "01J0000000000000000000000B", name: "写作 BOT" });
  const approval = createApprovalNode({ x: 320, y: 100 }, "人工确认");
  approval.max_rework = 1;
  const publisher = createBotNode({ x: 540, y: 100 }, { id: "01J0000000000000000000000B", name: "发布 BOT" });
  graph.nodes = [writer, approval, publisher];
  graph.edges = [
    createEdge({ from_node: writer.id, to_node: approval.id, artifact: "草稿" }),
    createEdge({ from_node: approval.id, to_node: publisher.id, artifact: "确认稿" }),
  ];
  return { graph, approvalId: approval.id, writerId: writer.id, reworkCount };
}

function makeRun(approvalNodeId: string, reworkCount = 0): ExtendedRunDetail {
  const approvals: RunApprovalView[] = [];
  for (let index = 0; index < reworkCount; index += 1) {
    approvals.push({
      id: `01J00000000000000000000A1${index}`,
      node_id: approvalNodeId,
      node_title: "人工确认",
      status: "reworked",
      version: 2,
      requested_at: 10 + index,
      decided_at: 12 + index,
      decision: "rework",
      note: "补充来源",
    });
  }
  approvals.push({
    id: APPROVAL_ID,
    node_id: approvalNodeId,
    node_title: "人工确认",
    status: "pending",
    version: 1,
    requested_at: 100,
  });
  return {
    workflow_run_id: "01J00000000000000000000R01",
    workflow_id: "01J00000000000000000000W01",
    session_id: "01J00000000000000000000S01",
    status: "waiting_approval",
    priority: 0,
    started_at: 10,
    finished_at: null,
    error: null,
    approvals,
  };
}

describe("RunView 人工确认", () => {
  it("打回要求填写意见并选择上游 BOT，提交后携带目标", async () => {
    const { graph, approvalId, writerId } = buildGraph();
    const onResolveApproval = vi.fn(async () => {});
    render(
      <RunView
        run={makeRun(approvalId)}
        graph={graph}
        onBack={() => {}}
        onCancel={() => {}}
        onResolveApproval={onResolveApproval}
      />,
    );
    const input = screen.getByPlaceholderText("填写审批意见（打回必填）") as HTMLInputElement;
    const rework = screen.getByTestId(`wf-approval-rework-${APPROVAL_ID}`) as HTMLButtonElement;
    expect(rework.disabled).toBe(true);
    fireEvent.change(input, { target: { value: "请补充数据来源" } });
    expect(screen.getByTestId(`wf-approval-target-${APPROVAL_ID}`)).toBeTruthy();
    expect(rework.disabled).toBe(false);
    fireEvent.click(rework);
    await waitFor(() =>
      expect(onResolveApproval).toHaveBeenCalledWith(
        expect.objectContaining({ id: APPROVAL_ID }),
        "rework",
        "请补充数据来源",
        writerId,
      ),
    );
  });

  it("达到打回上限后禁用打回并显示原因", () => {
    const { graph, approvalId } = buildGraph(1);
    render(
      <RunView
        run={makeRun(approvalId, 1)}
        graph={graph}
        onBack={() => {}}
        onCancel={() => {}}
        onResolveApproval={vi.fn()}
      />,
    );
    const input = screen.getByPlaceholderText("填写审批意见（打回必填）") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "再次修改" } });
    const rework = screen.getByTestId(`wf-approval-rework-${APPROVAL_ID}`) as HTMLButtonElement;
    expect(rework.disabled).toBe(true);
    expect(screen.getByTestId(`wf-approval-rework-hint-${APPROVAL_ID}`).textContent).toContain(
      "已达打回上限",
    );
  });

  it("通过与否决按钮提交决定，意见随请求携带", async () => {
    const { graph, approvalId } = buildGraph();
    const onResolveApproval = vi.fn(async () => {});
    render(
      <RunView
        run={makeRun(approvalId)}
        graph={graph}
        onBack={() => {}}
        onCancel={() => {}}
        onResolveApproval={onResolveApproval}
      />,
    );
    const input = screen.getByPlaceholderText("填写审批意见（打回必填）") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "同意" } });
    fireEvent.click(screen.getByTestId(`wf-approval-approve-${APPROVAL_ID}`));
    await waitFor(() =>
      expect(onResolveApproval).toHaveBeenCalledWith(
        expect.objectContaining({ id: APPROVAL_ID }),
        "approve",
        "同意",
      ),
    );
    fireEvent.click(screen.getByTestId(`wf-approval-reject-${APPROVAL_ID}`));
    await waitFor(() =>
      expect(onResolveApproval).toHaveBeenLastCalledWith(
        expect.objectContaining({ id: APPROVAL_ID }),
        "reject",
        "同意",
      ),
    );
  });

  it("文件产物最终交付展示受限预览", () => {
    const { graph, approvalId } = buildGraph();
    const run = makeRun(approvalId);
    run.status = "succeeded";
    run.artifacts = [
      {
        name: "最终报告.md",
        kind: "text",
        size: 2048,
        final: true,
        path: "workflow-artifacts/run/report.md",
        preview: "AETHER_FILE_PREVIEW_OK",
      },
    ];
    render(
      <RunView run={run} graph={graph} onBack={() => {}} onCancel={() => {}} />,
    );
    const preview = screen.getByTestId("wf-artifact-preview-最终报告.md");
    expect(preview.textContent).toContain("AETHER_FILE_PREVIEW_OK");
  });

  it("PDF 与目录产物展示受限预览，打开/另存按钮触发回调", () => {
    const { graph, approvalId } = buildGraph();
    const onOpenArtifact = vi.fn();
    const onSaveArtifact = vi.fn();
    const run = makeRun(approvalId);
    run.status = "succeeded";
    run.artifacts = [
      {
        name: "周报.pdf",
        kind: "pdf",
        final: true,
        preview: "data:application/pdf;base64,JVBERi0xLjQ=",
      },
      {
        name: "材料目录",
        kind: "directory",
        final: true,
        preview: "a.txt\nnested/",
      },
      {
        name: "复盘.md",
        kind: "markdown",
        final: true,
        preview: "# 复盘标题\n\n- 第一项",
      },
    ];
    render(
      <RunView
        run={run}
        graph={graph}
        onBack={() => {}}
        onCancel={() => {}}
        onOpenArtifact={onOpenArtifact}
        onSaveArtifact={onSaveArtifact}
      />,
    );
    const pdfPreview = screen.getByTestId("wf-artifact-preview-周报.pdf");
    expect(pdfPreview.tagName).toBe("BUTTON");
    expect(screen.getByTestId("wf-artifact-preview-材料目录").textContent).toContain("nested/");
    const markdown = screen.getByTestId("wf-artifact-preview-复盘.md");
    expect(markdown.querySelector("h1")?.textContent).toContain("复盘标题");
    expect(markdown.textContent).toContain("第一项");
    fireEvent.click(pdfPreview);
    fireEvent.click(screen.getByTestId("wf-artifact-open-周报.pdf"));
    fireEvent.click(screen.getByTestId("wf-artifact-save-材料目录"));
    fireEvent.click(screen.getByTestId("wf-artifact-list-save-周报.pdf"));
    expect(onOpenArtifact).toHaveBeenCalledTimes(2);
    expect(onSaveArtifact).toHaveBeenCalledTimes(2);
  });

  it("运行页提供运行会话与节点子会话入口", () => {
    const { graph, approvalId } = buildGraph();
    const onOpenSession = vi.fn();
    const run = makeRun(approvalId);
    run.nodes = [
      {
        node_run_id: "nr-child",
        node_id: "writer",
        type: "bot",
        status: "succeeded",
        attempt: 1,
        started_at: 10,
        finished_at: 12,
        session_id: "01J8ZQ5R0N7W9Y8X6V4T2S0K9C",
        error: null,
        result_summary: "初稿完成",
      },
    ];
    render(
      <RunView
        run={run}
        graph={graph}
        onBack={() => {}}
        onCancel={() => {}}
        onOpenSession={onOpenSession}
      />,
    );
    fireEvent.click(screen.getByTestId("wf-run-open-session"));
    fireEvent.click(screen.getByTestId("wf-node-session-nr-child"));
    expect(onOpenSession).toHaveBeenNthCalledWith(1, "01J00000000000000000000S01");
    expect(onOpenSession).toHaveBeenNthCalledWith(2, "01J8ZQ5R0N7W9Y8X6V4T2S0K9C");
  });

  it("终态运行提供删除入口，活动运行只显示取消", () => {
    const { graph, approvalId } = buildGraph();
    const onDeleteRun = vi.fn();
    const done = makeRun(approvalId);
    done.status = "succeeded";
    const { rerender } = render(
      <RunView
        run={done}
        graph={graph}
        onBack={() => {}}
        onCancel={() => {}}
        onDeleteRun={onDeleteRun}
      />,
    );
    fireEvent.click(screen.getByTestId("wf-run-delete"));
    expect(onDeleteRun).toHaveBeenCalledTimes(1);

    const active = makeRun(approvalId);
    rerender(
      <RunView
        run={active}
        graph={graph}
        onBack={() => {}}
        onCancel={() => {}}
        onDeleteRun={onDeleteRun}
      />,
    );
    expect(screen.queryByTestId("wf-run-delete")).toBeNull();
    expect(screen.getByTestId("wf-run-cancel")).toBeTruthy();
  });

  it("并行改动面板提供合并与丢弃操作", () => {
    const { graph, approvalId } = buildGraph();
    const onMerge = vi.fn();
    const onDiscard = vi.fn();
    const run = makeRun(approvalId);
    run.changes = {
      branch: "aether/run-01J",
      base_branch: "master",
      commits: ["abc123 demo"],
      files: [{ path: "report.md", status: "modified" }],
    };
    render(
      <RunView
        run={run}
        graph={graph}
        onBack={() => {}}
        onCancel={() => {}}
        onMerge={onMerge}
        onDiscard={onDiscard}
      />,
    );
    expect(screen.getByText("aether/run-01J")).toBeTruthy();
    expect(screen.getByText("report.md")).toBeTruthy();
    fireEvent.click(screen.getByTestId("wf-run-merge"));
    fireEvent.click(screen.getByTestId("wf-run-discard"));
    expect(onMerge).toHaveBeenCalledTimes(1);
    expect(onDiscard).toHaveBeenCalledTimes(1);
  });
});
