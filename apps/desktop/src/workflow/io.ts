/** 新版工作流文件导出（只含可移植图与布局，不含对话/运行/工作区/权限）。 */
import { exportGraphObject, type WorkflowGraph } from "./graph";

function safeFileName(name: string): string {
  const trimmed = name.trim().replace(/[\\/:*?"<>|]+/g, "-").replace(/\s+/g, "-");
  return trimmed.length > 0 ? trimmed.slice(0, 64) : "workflow";
}

export function serializeGraphForExport(graph: WorkflowGraph): string {
  return JSON.stringify(exportGraphObject(graph), null, 2);
}

export function downloadGraphFile(graph: WorkflowGraph): string {
  const filename = `${safeFileName(graph.name)}.aether-workflow.json`;
  const text = serializeGraphForExport(graph);
  if (typeof document === "undefined") {
    return filename;
  }
  const blob = new Blob([text], { type: "application/json" });
  const url = typeof URL.createObjectURL === "function" ? URL.createObjectURL(blob) : null;
  if (!url) {
    return filename;
  }
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  if (typeof URL.revokeObjectURL === "function") {
    URL.revokeObjectURL(url);
  }
  return filename;
}
