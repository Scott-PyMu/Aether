/**
 * 产物桌面打开协议：renderer 仅通过 `window.open("aether-artifact-open://preview/<run>/<artifact>")`
 * 发出请求；Electron main 拦截后向 daemon 导出到临时目录并调用系统默认查看器。
 *
 * 该 URL 不会真正被导航（`setWindowOpenHandler` 返回 deny），因此不新增协议注册或
 * preload 权限面；解析严格限制 host/path/ID 字符，拒绝任意本地路径。
 */
export const ARTIFACT_OPEN_SCHEME = "aether-artifact-open";
export const ARTIFACT_OPEN_HOST = "preview";

export interface ArtifactOpenTarget {
  workflowRunId: string;
  artifactId: string;
}

const ID_PATTERN = /^[0-9A-Za-z_-]{1,128}$/;

export function artifactOpenUrl(workflowRunId: string, artifactId: string): string {
  return `${ARTIFACT_OPEN_SCHEME}://${ARTIFACT_OPEN_HOST}/${encodeURIComponent(workflowRunId)}/${encodeURIComponent(artifactId)}`;
}

export function parseArtifactOpenUrl(raw: string): ArtifactOpenTarget | null {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (
    parsed.protocol !== `${ARTIFACT_OPEN_SCHEME}:` ||
    parsed.hostname !== ARTIFACT_OPEN_HOST ||
    parsed.search.length > 0 ||
    parsed.hash.length > 0
  ) {
    return null;
  }
  const segments = parsed.pathname.split("/").filter((segment) => segment.length > 0);
  if (segments.length !== 2) {
    return null;
  }
  let workflowRunId: string;
  let artifactId: string;
  try {
    workflowRunId = decodeURIComponent(segments[0]!);
    artifactId = decodeURIComponent(segments[1]!);
  } catch {
    return null;
  }
  if (!ID_PATTERN.test(workflowRunId) || !ID_PATTERN.test(artifactId)) {
    return null;
  }
  return { workflowRunId, artifactId };
}

/** 把产物显示名规整为安全单文件名（用于临时预览/保存默认名；不含路径分隔符/控制字符）。 */
export function safeArtifactFileName(name: string, fallback = "artifact"): string {
  const base = name.replace(/\\/g, "/").split("/").filter(Boolean).pop() ?? "";
  const cleaned = base
    .replace(/[\u0000-\u001f\u007f<>:"|?*]/g, "_")
    .trim()
    .replace(/[. ]+$/g, "");
  const chosen = cleaned.length > 0 ? cleaned : fallback;
  return chosen.slice(0, 180);
}
