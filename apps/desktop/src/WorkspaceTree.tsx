/**
 * 左栏工作区树（M7-08/ADR-026 §2.1；UI-UX §7.3 锚点 `workspace-tree` /
 * `workspace-item` / `workspace-create`）。
 *
 * 职责（DoD5）：
 * - 工作区树：分组（每个工作区节点 + 未分配会话合成组「默认（数据目录）」）、
 *   计数（在途/总数）、折叠；
 * - `workspace_create` 入口（名称 + 目录选择器/手输）；改名、删除（二次确认 +
 *   `workspace_in_use` 提示）；会话改派（`session_workspace_assign`）；
 * - **入口去重**（ADR-026 §2.1-2）：本树不提供第二个全局绑定入口——设置页
 *   `workspace_set` 仍是「缺省工作区绑定（仅新会话生效）」，本树只管理与改派；
 * - 改派提示「权限基准不变，如需变更请新建会话」（R5/R15，不变量 11）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { SessionSummary } from "./session";
import {
  workspaceErrorOf,
  workspacesIpc as productionWorkspacesIpc,
  type SessionWorkspaceAssignResult,
  type WorkspaceIpcError,
  type WorkspaceSshConfig,
  type WorkspaceSshProbeResult,
  type WorkspaceSummary,
  type WorkspacesIpc,
  type WorkspacesListResult,
} from "./workspace";
import { t } from "./i18n";

export interface WorkspaceTreeProps {
  /** 工作区管理 IPC（测试注入替身；缺省 = 生产 Tauri 实现）。 */
  ipc?: WorkspacesIpc;
  /** 会话列表（分组用；`session_list` 同源，含 `workspace_id`）。 */
  sessions: SessionSummary[];
  /** 当前聚焦会话（改派入口作用对象；`null` = 无会话 → 改派禁用）。 */
  activeSessionId: string | null;
  /** 点击会话叶子节点（打开/聚焦标签）。 */
  onOpenSession?: (sessionId: string) => void;
  /** 改派成功后的刷新钩子（会话列表 `workspace_id` 已变更）。 */
  onAssigned?: () => void | Promise<void>;
  /** 会话改名（左栏工作区树内联入口；缺省 = 不渲染改名入口）。 */
  onRenameSession?: (sessionId: string, title: string) => Promise<void> | void;
  /** 会话删除（工作区树内联入口；缺省 = 不渲染删除入口）。 */
  onDeleteSession?: (sessionId: string) => Promise<void> | void;
  /** DSH 口径：工作区行「新建会话」（在该工作区内直接创建空白会话）。 */
  onCreateSession?: (workspaceId: string) => Promise<void> | void;
  /** 添加工作区并成功注册后回调（调用方在该工作区中创建会话并打开）。 */
  onWorkspaceCreated?: (workspace: WorkspaceSummary) => Promise<void> | void;
  /** 已归档会话 id（DSH 归档；默认隐藏，可经标题栏眼睛按钮显示）。 */
  archivedSessionIds?: ReadonlySet<string>;
  /** 归档会话（保留数据，仅从会话列表隐藏）。 */
  onArchiveSession?: (sessionId: string) => void | Promise<void>;
  /** 取消归档。 */
  onUnarchiveSession?: (sessionId: string) => void | Promise<void>;
}

/** 未分配会话合成组的稳定键（`data-workspace-id=""`）。 */
export const UNASSIGNED_WORKSPACE_KEY = "";

/** 默认工作区显示文案 key（DSH 口径：直接显示「默认工作区」）。 */
export const DEFAULT_WORKSPACE_LABEL_KEY = "workspace.default_label";

/** 会话归属键：工作区 → 未分配合成组（DSH 口径不按目录再拆分）。 */
function sessionWorkspaceKey(session: SessionSummary): string {
  return session.workspace_id ?? UNASSIGNED_WORKSPACE_KEY;
}

/** 在途会话数（与列表计数口径一致的非终态集合）。 */
function countActiveSessions(items: readonly SessionSummary[]): number {
  return items.filter(
    (session) =>
      session.status === "running" ||
      session.status === "creating" ||
      session.status === "waiting_permission",
  ).length;
}

/** 目录路径 → 工作区显示名（DSH：添加目录即注册，名称取目录基名）。 */
function workspaceNameForPath(path: string): string {
  const parts = path.split(/[\\/]/).filter((part) => part.trim().length > 0);
  return parts.at(-1) ?? path;
}

function ChevronIcon({ open }: { open: boolean }) {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true" className={open ? "chev open" : "chev"}>
      <path d="M6 3.5L10.5 8 6 12.5" />
    </svg>
  );
}

function FolderIcon({ open }: { open: boolean }) {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true" className="folder-icon">
      {open ? (
        <path d="M1.8 4.2h4l1.3 1.4h7.1v7.2H1.8V4.2z" />
      ) : (
        <path d="M1.8 3.8h4l1.3 1.4h7.1v7H1.8v-8.4z" />
      )}
    </svg>
  );
}

function NewChatIcon() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M3 3.2h6.2a2 2 0 0 1 2 2v3.2M3 3.2v8.2a1.4 1.4 0 0 0 1.4 1.4h3.1" />
      <path d="M11.8 9.2v4.4M9.6 11.4h4.4" />
    </svg>
  );
}

function MoreIcon() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <circle cx="3" cy="8" r="1.2" />
      <circle cx="8" cy="8" r="1.2" />
      <circle cx="13" cy="8" r="1.2" />
    </svg>
  );
}

function PencilIcon() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M3 13l.7-3.1L10.9 2.7a1.4 1.4 0 0 1 2 0l.4.4a1.4 1.4 0 0 1 0 2L6.1 12.3 3 13z" />
    </svg>
  );
}

function ArchiveIcon() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M2 3.2h12v2.4H2zM3 5.6h10V13H3zM6.2 8.2h3.6" />
    </svg>
  );
}

function TrashIcon() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M2.8 4.4h10.4M6 4.4V3h4v1.4M4.2 4.4l.6 8.6h6.4l.6-8.6M6.6 7v3.6M9.4 7v3.6" />
    </svg>
  );
}

function EyeIcon({ active }: { active: boolean }) {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true" className={active ? "eye active" : "eye"}>
      <path d="M1.5 8s2.4-4 6.5-4 6.5 4 6.5 4-2.4 4-6.5 4S1.5 8 1.5 8z" />
      <circle cx="8" cy="8" r="1.8" />
    </svg>
  );
}

function ServerIcon() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true" className="server-icon">
      <rect x="2" y="2.2" width="12" height="4.7" rx="1.4" />
      <rect x="2" y="9.1" width="12" height="4.7" rx="1.4" />
      <path d="M4.4 4.55h.01M4.4 11.45h.01M8.2 4.55h3.6M8.2 11.45h3.6" />
    </svg>
  );
}

function ServerPlusIcon() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <rect x="2" y="2.2" width="9.2" height="4.3" rx="1.3" />
      <rect x="2" y="8.8" width="9.2" height="4.3" rx="1.3" />
      <path d="M4.2 4.35h.01M4.2 10.95h.01M12.2 9.4v4.2M10.1 11.5h4.2" />
    </svg>
  );
}

function PlugIcon() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M6.1 2.4v3.2M9.9 2.4v3.2M4.4 5.6h7.2v2.2a3.6 3.6 0 0 1-3.6 3.6 3.6 3.6 0 0 1-3.6-3.6V5.6zM8 11.4v2.2" />
    </svg>
  );
}

function PlusIcon() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M8 3v10M3 8h10" />
    </svg>
  );
}

/** 提示文案（ADR-026 §2.1-1/2：R15 基准固定）。 */
export const WORKSPACE_BASELINE_NOTICE = "workspace.the_permission_baseline_is_unchanged";

const EMPTY_LIST: WorkspacesListResult = {
  workspaces: [],
  unassigned: { name: "workspace.default_data_directory", root_path: null, active_sessions: 0, total_sessions: 0 },
};

const EMPTY_ARCHIVED: ReadonlySet<string> = new Set<string>();

export function WorkspaceTree({
  ipc = productionWorkspacesIpc,
  sessions,
  activeSessionId,
  onOpenSession,
  onAssigned,
  onRenameSession,
  onDeleteSession,
  onCreateSession,
  onWorkspaceCreated,
  archivedSessionIds,
  onArchiveSession,
  onUnarchiveSession,
}: WorkspaceTreeProps) {
  const [list, setList] = useState<WorkspacesListResult>(EMPTY_LIST);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<WorkspaceIpcError | null>(null);
  /** 折叠状态（缺省全部展开；键为 `workspace_id` 或未分配组空串）。 */
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [createOpen, setCreateOpen] = useState(false);
  const [createName, setCreateName] = useState("");
  const [createRoot, setCreateRoot] = useState("");
  // ADR-045：SSH 工作区表单（默认自动安装远端运行时）。
  const [sshOpen, setSshOpen] = useState(false);
  const [sshName, setSshName] = useState("");
  const [sshHost, setSshHost] = useState("");
  const [sshPort, setSshPort] = useState("22");
  const [sshUsername, setSshUsername] = useState("");
  const [sshAuthKind, setSshAuthKind] = useState<"password" | "private_key" | "agent">("agent");
  const [sshPassword, setSshPassword] = useState("");
  const [sshKeyPath, setSshKeyPath] = useState("");
  const [sshPassphrase, setSshPassphrase] = useState("");
  const [sshRoot, setSshRoot] = useState("/");
  const [sshPolicy, setSshPolicy] = useState<"tofu" | "strict">("tofu");
  const [sshProbeResult, setSshProbeResult] = useState<WorkspaceSshProbeResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [renameTarget, setRenameTarget] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<string | null>(null);
  const [assignResult, setAssignResult] = useState<{
    result: "ok" | "failed";
    workspaceId?: string;
    baselineRoot?: string | null;
  } | null>(null);
  /** 会话内联改名/删除（工作区树入口；与全局列表共用 IPC，状态各自本地化）。 */
  const [sessionRenameTarget, setSessionRenameTarget] = useState<string | null>(null);
  const [sessionRenameDraft, setSessionRenameDraft] = useState("");
  const [sessionDeleteTarget, setSessionDeleteTarget] = useState<string | null>(null);
  const [sessionDeleteError, setSessionDeleteError] = useState<WorkspaceIpcError | null>(
    null,
  );
  /** DSH 行内菜单（工作区 / 会话；点击空白关闭）。 */
  const [rowMenu, setRowMenu] = useState<{ kind: "workspace" | "session"; id: string } | null>(
    null,
  );
  /** 显示已归档会话（DSH 视图选项的本地等价物）。 */
  const [showArchived, setShowArchived] = useState(false);
  const archived = archivedSessionIds ?? EMPTY_ARCHIVED;

  /** 启动过渡窗口：`core_not_ready` 时 1s 后重试（最多 10 次；成功即清空错误）。 */
  const retryTimer = useRef<number | null>(null);
  const retryCount = useRef(0);
  const refreshRef = useRef<() => Promise<void>>(async () => {});

  const refresh = useCallback(async () => {
    try {
      const next = await ipc.list();
      setList(next);
      setError(null);
      retryCount.current = 0;
      if (retryTimer.current !== null) {
        window.clearTimeout(retryTimer.current);
        retryTimer.current = null;
      }
    } catch (cause) {
      const normalized = workspaceErrorOf(cause);
      setError(normalized);
      if (
        normalized.code === "core_not_ready" &&
        retryCount.current < 10 &&
        retryTimer.current === null
      ) {
        retryCount.current += 1;
        retryTimer.current = window.setTimeout(() => {
          retryTimer.current = null;
          void refreshRef.current();
        }, 1_000);
      }
    } finally {
      setLoading(false);
    }
  }, [ipc]);
  refreshRef.current = refresh;

  useEffect(
    () => () => {
      if (retryTimer.current !== null) {
        window.clearTimeout(retryTimer.current);
        retryTimer.current = null;
      }
    },
    [],
  );

  /** 会话归属签名：新会话/改派后刷新工作区计数（会话列表同源）。 */
  const sessionSignature = useMemo(
    () =>
      sessions
        .map((session) => `${session.id}:${session.workspace_id ?? ""}`)
        .join("|"),
    [sessions],
  );

  useEffect(() => {
    void refresh();
  }, [refresh, sessionSignature]);

  useEffect(() => {
    if (rowMenu === null) {
      return undefined;
    }
    const onDocumentClick = () => setRowMenu(null);
    document.addEventListener("click", onDocumentClick);
    return () => document.removeEventListener("click", onDocumentClick);
  }, [rowMenu]);

  useEffect(() => {
    if (sessionDeleteTarget === null) {
      return undefined;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy) {
        setSessionDeleteTarget(null);
        setSessionDeleteError(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [busy, sessionDeleteTarget]);

  /** `workspace_id → 会话`（未分配但带基准根 → 路径分组；其余归入空串键）。 */
  const sessionsByWorkspace = useMemo(() => {
    const grouped = new Map<string, SessionSummary[]>();
    for (const session of sessions) {
      const key = sessionWorkspaceKey(session);
      const bucket = grouped.get(key);
      if (bucket) {
        bucket.push(session);
      } else {
        grouped.set(key, [session]);
      }
    }
    return grouped;
  }, [sessions]);

  const activeSession =
    activeSessionId === null
      ? undefined
      : sessions.find((session) => session.id === activeSessionId);

  /**
   * 兜底分组：会话引用了 `workspaces_list` 暂未返回的工作区（列表失败/刷新时序）
   * 时仍按工作区根展示，避免「会话消失」。
   */
  const orphanWorkspaces = useMemo(() => {
    const known = new Set(list.workspaces.map((workspace) => workspace.workspace_id));
    const orphans: Array<{
      key: string;
      name: string;
      rootPath: string | null;
      active: number;
      total: number;
    }> = [];
    for (const [key, nodeSessions] of sessionsByWorkspace) {
      if (key === UNASSIGNED_WORKSPACE_KEY || known.has(key)) {
        continue;
      }
      const rootPath =
        nodeSessions.find((session) => (session.workspace_root ?? "").length > 0)
          ?.workspace_root ?? null;
      const base = rootPath?.split(/[\\/]/).filter((part) => part.length > 0).pop();
      orphans.push({
        key,
        name: base ?? key,
        rootPath,
        active: countActiveSessions(nodeSessions),
        total: nodeSessions.length,
      });
    }
    return orphans;
  }, [list.workspaces, sessionsByWorkspace]);

  /** 未分配且无基准根的会话（缺省数据目录组）。 */
  const defaultGroupSessions = sessionsByWorkspace.get(UNASSIGNED_WORKSPACE_KEY) ?? [];

  const sessionDeleteSession =
    sessionDeleteTarget === null
      ? null
      : sessions.find((session) => session.id === sessionDeleteTarget) ?? null;

  const toggleCollapsed = (key: string) => {
    setCollapsed((previous) => {
      const next = new Set(previous);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  };

  const ensureIdle = () => {
    if (busy) {
      return false;
    }
    setBusy(true);
    setError(null);
    return true;
  };

  const handlePickRoot = async () => {
    try {
      const picked = await ipc.pickDirectory();
      if (picked !== null) {
        setCreateRoot(picked);
      }
    } catch (cause) {
      setError(workspaceErrorOf(cause));
      setBusy(false);
    }
  };

  const handleCreate = async () => {
    if (!ensureIdle()) {
      return;
    }
    try {
      await ipc.create({ name: createName.trim(), root_path: createRoot.trim() });
      setCreateOpen(false);
      setCreateName("");
      setCreateRoot("");
      await refresh();
    } catch (cause) {
      setError(workspaceErrorOf(cause));
    } finally {
      setBusy(false);
    }
  };

  /**
   * DSH 口径「添加工作区」：直接选择目录 → 注册工作区（名称取目录基名）
   * → 由调用方在该工作区中创建并打开会话。无名称/根路径表单。
   */
  const handleAddWorkspace = async () => {
    if (!ensureIdle()) {
      return;
    }
    try {
      const picked = await ipc.pickDirectory();
      if (picked === null) {
        return;
      }
      const workspace = await ipc.create({
        name: workspaceNameForPath(picked),
        root_path: picked,
      });
      await refresh();
      await onWorkspaceCreated?.(workspace);
    } catch (cause) {
      setError(workspaceErrorOf(cause));
    } finally {
      setBusy(false);
    }
  };

  const buildSshConfig = (): WorkspaceSshConfig => ({
    host: sshHost.trim(),
    port: Number(sshPort) || 22,
    username: sshUsername.trim(),
    auth:
      sshAuthKind === "password"
        ? { kind: "password", password: sshPassword }
        : sshAuthKind === "private_key"
          ? {
              kind: "private_key",
              key_path: sshKeyPath.trim(),
              passphrase: sshPassphrase.trim() || null,
            }
          : { kind: "agent" },
    host_key_policy: sshPolicy,
  });

  const sshAuthValid =
    sshAuthKind === "agent" ||
    (sshAuthKind === "password" && sshPassword.length > 0) ||
    (sshAuthKind === "private_key" && sshKeyPath.trim().length > 0);
  const sshFormValid =
    sshHost.trim().length > 0 &&
    sshUsername.trim().length > 0 &&
    sshRoot.trim().length > 0 &&
    sshAuthValid;

  // 连接参数变化后旧的探测结果失效，避免用户基于过期结果创建。
  useEffect(() => {
    setSshProbeResult(null);
  }, [
    sshHost,
    sshPort,
    sshUsername,
    sshAuthKind,
    sshPassword,
    sshKeyPath,
    sshPassphrase,
    sshRoot,
    sshPolicy,
  ]);

  useEffect(() => {
    if (!createOpen && !sshOpen) {
      return undefined;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy) {
        setCreateOpen(false);
        setSshOpen(false);
        setError(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [busy, createOpen, sshOpen]);

  const resetSshForm = () => {
    setSshOpen(false);
    setSshName("");
    setSshHost("");
    setSshPort("22");
    setSshUsername("");
    setSshAuthKind("agent");
    setSshPassword("");
    setSshKeyPath("");
    setSshPassphrase("");
    setSshRoot("/");
    setSshPolicy("tofu");
    setSshProbeResult(null);
    setError(null);
  };

  const handleSshProbe = async () => {
    if (!ensureIdle()) {
      return;
    }
    try {
      if (!ipc.sshProbe) {
        setError({ code: "not_implemented", message: t("workspace.ssh_unavailable") });
        return;
      }
      const result = await ipc.sshProbe({
        root_path: sshRoot.trim(),
        ssh: buildSshConfig(),
      });
      setSshProbeResult(result);
    } catch (cause) {
      setSshProbeResult(null);
      setError(workspaceErrorOf(cause));
    } finally {
      setBusy(false);
    }
  };

  const handleSshCreate = async () => {
    if (!ensureIdle()) {
      return;
    }
    try {
      const workspace = await ipc.create({
        name: sshName.trim() || `${sshUsername.trim()}@${sshHost.trim()}`,
        root_path: sshRoot.trim(),
        ssh: buildSshConfig(),
      });
      resetSshForm();
      await refresh();
      await onWorkspaceCreated?.(workspace);
    } catch (cause) {
      setError(workspaceErrorOf(cause));
    } finally {
      setBusy(false);
    }
  };

  const handleRename = async (workspaceId: string) => {    if (!ensureIdle()) {
      return;
    }
    try {
      await ipc.update(workspaceId, renameDraft.trim());
      setRenameTarget(null);
      setRenameDraft("");
      await refresh();
    } catch (cause) {
      setError(workspaceErrorOf(cause));
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async (workspaceId: string) => {
    if (!ensureIdle()) {
      return;
    }
    try {
      await ipc.remove(workspaceId);
      setDeleteTarget(null);
      await refresh();
    } catch (cause) {
      setError(workspaceErrorOf(cause));
    } finally {
      setBusy(false);
    }
  };

  const handleAssign = async (workspaceId: string) => {
    if (!activeSession || !ensureIdle()) {
      return;
    }
    try {
      const result: SessionWorkspaceAssignResult = await ipc.assignSession(
        activeSession.id,
        workspaceId,
      );
      setAssignResult({
        result: "ok",
        workspaceId,
        baselineRoot: result.baseline_root,
      });
      await refresh();
      await onAssigned?.();
    } catch (cause) {
      setAssignResult({ result: "failed", workspaceId });
      setError(workspaceErrorOf(cause));
    } finally {
      setBusy(false);
    }
  };

  /** 内联会话改名（工作区树；仅保存非空标题）。 */
  const handleSessionRename = async (sessionId: string) => {
    if (!onRenameSession || !ensureIdle()) {
      return;
    }
    const title = sessionRenameDraft.trim();
    if (title.length === 0) {
      setError({ code: "invalid_value", message: t("session.title_cannot_be_empty_or") });
      setBusy(false);
      return;
    }
    try {
      await onRenameSession(sessionId, title);
      setSessionRenameTarget(null);
      setSessionRenameDraft("");
      setError(null);
      await refresh();
    } catch (cause) {
      setError(workspaceErrorOf(cause));
    } finally {
      setBusy(false);
    }
  };

  /** 删除会话（工作区树；二次确认后调用；有子会话时由后端拒绝）。 */
  const handleSessionDelete = async (sessionId: string) => {
    if (!onDeleteSession || !ensureIdle()) {
      return;
    }
    setSessionDeleteError(null);
    try {
      await onDeleteSession(sessionId);
      setSessionDeleteTarget(null);
      setSessionDeleteError(null);
      await refresh();
    } catch (cause) {
      setSessionDeleteError(workspaceErrorOf(cause));
    } finally {
      setBusy(false);
    }
  };

  const renderWorkspaceNode = (
    key: string,
    name: string,
    rootPath: string | null,
    active: number,
    total: number,
    options: {
      workspaceId: string | null;
      manageable: boolean;
      transport?: "local" | "ssh";
      sshHost?: string | null;
      sshPort?: number | null;
      sshUsername?: string | null;
      sshLastStatus?: string | null;
      remoteOs?: string | null;
      remoteArch?: string | null;
      remoteRuntimeVersion?: string | null;
    },
  ) => {
    const nodeSessions = sessionsByWorkspace.get(key) ?? [];
    const visibleSessions = showArchived
      ? nodeSessions
      : nodeSessions.filter((session) => !archived.has(session.id));
    const isCollapsed = collapsed.has(key);
    const workspaceMenuOpen = rowMenu?.kind === "workspace" && rowMenu.id === key;
    const assignable =
      options.manageable &&
      activeSession !== undefined &&
      activeSession.workspace_id !== options.workspaceId &&
      !busy;
    const transport = options.transport ?? "local";
    const isSsh = transport === "ssh";
    const sshUser = options.sshUsername?.trim() || "";
    const sshHost = options.sshHost?.trim() || "";
    const sshPort = options.sshPort ?? 22;
    const sshEndpoint =
      sshUser || sshHost
        ? `${sshUser}${sshUser && sshHost ? "@" : ""}${sshHost}${
            sshPort !== 22 ? `:${sshPort}` : ""
          }`
        : "";
    const sshStatus = options.sshLastStatus ?? "unknown";
    const sshStatusKey =
      sshStatus === "reachable"
        ? "workspace.ssh_status.reachable"
        : sshStatus === "unreachable"
          ? "workspace.ssh_status.unreachable"
          : "workspace.ssh_status.unknown";
    const sshTooltip = isSsh
      ? [
          `${t("workspace.ssh_badge")} ${sshEndpoint}${rootPath ? `:${rootPath}` : ""}`,
          options.remoteOs || options.remoteArch
            ? `${options.remoteOs ?? ""}/${options.remoteArch ?? ""}`
            : "",
          options.remoteRuntimeVersion
            ? `${t("workspace.ssh_probe_success", {
                p0: options.remoteOs ?? "",
                p1: options.remoteArch ?? "",
                p2: options.remoteRuntimeVersion,
              })}`
            : "",
        ]
          .filter((part) => part.length > 0)
          .join(" · ")
      : undefined;
    return (
      <li
        key={key === "" ? "__unassigned__" : key}
        className={isSsh ? "workspace-item ws transport-ssh" : "workspace-item ws"}
        data-testid="workspace-item"
        data-workspace-id={key}
        data-manageable={String(options.manageable)}
        data-transport={transport}
        data-ssh-status={isSsh ? sshStatus : undefined}
      >
        <div
          className="workspace-item-row ws-h"
          onClick={() => toggleCollapsed(key)}
        >
          <button
            type="button"
            className="workspace-item-toggle arw"
            data-testid="workspace-item-toggle"
            aria-expanded={!isCollapsed}
          >
            <ChevronIcon open={!isCollapsed} />
          </button>
          <span
            className={isSsh ? "workspace-folder ssh" : "workspace-folder"}
            aria-hidden="true"
          >
            {isSsh ? <ServerIcon /> : <FolderIcon open={!isCollapsed} />}
          </span>
          <button
            type="button"
            className="workspace-item-name nm"
            data-testid="workspace-item-name"
            data-workspace-id={key}
            title={sshTooltip ?? rootPath ?? undefined}
          >
            {key === UNASSIGNED_WORKSPACE_KEY ? t(DEFAULT_WORKSPACE_LABEL_KEY) : name}
          </button>
          {isSsh ? (
            <span
              className="workspace-transport-badge"
              data-testid="workspace-ssh-badge"
              title={sshTooltip}
            >
              {t("workspace.ssh_badge")}
            </span>
          ) : null}
          {key === UNASSIGNED_WORKSPACE_KEY ? (
            <span hidden data-workspace-default-label>
              {name}
            </span>
          ) : null}
          <span
            className="workspace-item-count ct"
            data-testid="workspace-item-count"
            data-active={String(active)}
            data-total={String(total)}
            title={t("workspace.in_flight_sessions_all_sessions")}
          >
            {active}/{total}
          </span>
          {options.manageable ? (
            <span
              className="workspace-item-actions"
              onClick={(event) => event.stopPropagation()}
            >
              <button
                type="button"
                className="workspace-row-icon"
                data-testid="workspace-more"
                data-workspace-id={key}
                aria-expanded={workspaceMenuOpen}
                aria-label={t("workspace.workspace_actions", { p0: name })}
                title={t("workspace.workspace_actions", { p0: name })}
                onClick={(event) => {
                  event.stopPropagation();
                  setRowMenu(
                    workspaceMenuOpen ? null : { kind: "workspace", id: key },
                  );
                }}
              >
                <MoreIcon />
              </button>
              {onCreateSession ? (
                <button
                  type="button"
                  className="workspace-row-icon"
                  data-testid="workspace-new-session"
                  data-workspace-id={key}
                  disabled={busy}
                  title={t("workspace.new_session_hint", { p0: name })}
                  aria-label={t("workspace.new_session_hint", { p0: name })}
                  onClick={() => void onCreateSession(key)}
                >
                  <NewChatIcon />
                </button>
              ) : null}
              {workspaceMenuOpen ? (
                <div
                  className="row-menu workspace-row-menu"
                  data-testid="workspace-row-menu"
                  onClick={(event) => event.stopPropagation()}
                >
                  <button
                    type="button"
                    data-testid="workspace-menu-rename"
                    onClick={() => {
                      setRowMenu(null);
                      setRenameTarget(key);
                      setRenameDraft(name);
                    }}
                  >
                    <PencilIcon />
                    <span>{t("workspace.rename_workspace")}</span>
                  </button>
                  <button
                    type="button"
                    data-testid="workspace-menu-delete"
                    onClick={() => {
                      setRowMenu(null);
                      setDeleteTarget(key);
                    }}
                  >
                    <TrashIcon />
                    <span>{t("workspace.delete_workspace")}</span>
                  </button>
                </div>
              ) : null}
            </span>
          ) : null}
        </div>
        {isSsh ? (
          <div
            className="workspace-ssh-meta"
            data-testid="workspace-ssh-meta"
            data-status={sshStatus}
            title={sshTooltip}
          >
            <span className="workspace-ssh-endpoint">
              {sshEndpoint || "—"}
              {rootPath ? ` · ${rootPath}` : ""}
            </span>
            <span
              className={`workspace-ssh-status status-${sshStatus}`}
              data-testid="workspace-ssh-status"
            >
              {t(sshStatusKey)}
            </span>
          </div>
        ) : null}
        {options.manageable ? (
          // 旧行内操作仅保留 DOM 锚点（DSH 已改为行尾「…」菜单 + 新建会话图标）。
          <div className="workspace-item-actions workspace-legacy-actions" aria-hidden="true">
            <button
              type="button"
              data-testid="workspace-assign"
              data-workspace-id={key}
              data-session-id={activeSessionId ?? ""}
              disabled={!assignable}
              title={
                activeSession === undefined
                  ? t("workspace.open_a_session_first_then")
                  : activeSession.workspace_id === options.workspaceId
                    ? t("workspace.the_session_is_already_in")
                    : t(WORKSPACE_BASELINE_NOTICE)
              }
              onClick={() => void handleAssign(key)}
            >
              {t("workspace.reassign_current_session")}
            </button>
            <button
              type="button"
              data-testid="workspace-rename"
              data-workspace-id={key}
              onClick={() => {
                setRenameTarget(key);
                setRenameDraft(name);
              }}
            >
              {t("app.action.rename")}
            </button>
            <button
              type="button"
              data-testid="workspace-delete"
              data-workspace-id={key}
              onClick={() => setDeleteTarget(key)}
            >
              {t("app.action.delete")}
            </button>
          </div>
        ) : null}
        {renameTarget === key ? (
          <div className="workspace-rename-form">
            <input
              data-testid="workspace-rename-input"
              data-workspace-id={key}
              value={renameDraft}
              maxLength={64}
              onChange={(event) => setRenameDraft(event.target.value)}
            />
            <button
              type="button"
              data-testid="workspace-rename-save"
              disabled={busy || renameDraft.trim() === ""}
              onClick={() => void handleRename(key)}
            >
              {t("app.action.save")}
            </button>
            <button
              type="button"
              data-testid="workspace-rename-cancel"
              onClick={() => setRenameTarget(null)}
            >
              {t("app.action.cancel")}
            </button>
          </div>
        ) : null}
        {deleteTarget === key ? (
          <div className="workspace-delete-confirm" data-testid="workspace-delete-confirm-box">
            <p>{t("workspace.deleting_a_workspace_unbinds_it")}</p>
            <button
              type="button"
              data-testid="workspace-delete-confirm"
              disabled={busy}
              onClick={() => void handleDelete(key)}
            >
              {t("app.action.confirm_delete")}
            </button>
            <button
              type="button"
              data-testid="workspace-delete-cancel"
              onClick={() => setDeleteTarget(null)}
            >
              {t("app.action.cancel")}
            </button>
          </div>
        ) : null}
        {isCollapsed ? null : visibleSessions.length === 0 ? (
          <p className="workspace-session-empty" data-testid="workspace-session-empty">
            {t("workspace.no_sessions")}
          </p>
        ) : (
          <ul className="workspace-session-list sess">
            {visibleSessions.map((session) => {
              const isArchived = archived.has(session.id);
              const sessionMenuOpen =
                rowMenu?.kind === "session" && rowMenu.id === session.id;
              return (
                <li
                  key={session.id}
                  className={
                    isArchived
                      ? "workspace-session-row archived"
                      : "workspace-session-row"
                  }
                >
                  {sessionRenameTarget === session.id ? (
                    <div
                      className="workspace-session-rename"
                      data-testid="workspace-session-rename-form"
                    >
                      <input
                        data-testid="workspace-session-rename-input"
                        aria-label={t("session.new_session_title")}
                        value={sessionRenameDraft}
                        autoFocus
                        onChange={(event) => setSessionRenameDraft(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.key === "Enter") {
                            event.preventDefault();
                            void handleSessionRename(session.id);
                          }
                          if (event.key === "Escape") {
                            setSessionRenameTarget(null);
                          }
                        }}
                      />
                      <button
                        type="button"
                        data-testid="workspace-session-rename-save"
                        disabled={busy || sessionRenameDraft.trim() === ""}
                        onClick={() => void handleSessionRename(session.id)}
                      >
                        {t("app.action.save")}
                      </button>
                      <button
                        type="button"
                        data-testid="workspace-session-rename-cancel"
                        onClick={() => setSessionRenameTarget(null)}
                      >
                        {t("app.action.cancel")}
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      className={
                        session.id === activeSessionId
                          ? "workspace-session active"
                          : "workspace-session"
                      }
                      data-testid="workspace-session"
                      data-session-id={session.id}
                      data-active={String(session.id === activeSessionId)}
                      data-status={session.status}
                      data-archived={String(isArchived)}
                      title={session.title}
                      onClick={() => {
                        if (!isArchived) {
                          onOpenSession?.(session.id);
                        }
                      }}
                    >
                      <span
                        className="workspace-session-dot"
                        data-status={session.status}
                        aria-hidden="true"
                      />
                      <span className="workspace-session-title">{session.title}</span>
                      {isArchived ? (
                        <span className="workspace-session-archived-tag">
                          {t("workspace.archived")}
                        </span>
                      ) : null}
                    </button>
                  )}
                  {sessionRenameTarget !== session.id &&
                  (onRenameSession ||
                    onDeleteSession ||
                    onArchiveSession ||
                    onUnarchiveSession) ? (
                    <button
                      type="button"
                      className="workspace-session-more"
                      data-testid="workspace-session-more"
                      data-session-id={session.id}
                      aria-expanded={sessionMenuOpen}
                      aria-label={t("workspace.session_actions", { p0: session.title })}
                      title={t("workspace.session_actions", { p0: session.title })}
                      onClick={(event) => {
                        event.stopPropagation();
                        setRowMenu(
                          sessionMenuOpen
                            ? null
                            : { kind: "session", id: session.id },
                        );
                      }}
                    >
                      <MoreIcon />
                    </button>
                  ) : null}
                  {sessionMenuOpen && sessionRenameTarget !== session.id ? (
                    <div
                      className="row-menu session-row-menu"
                      data-testid="workspace-session-menu"
                      onClick={(event) => event.stopPropagation()}
                    >
                      {onRenameSession ? (
                        <button
                          type="button"
                          data-testid="workspace-session-menu-rename"
                          onClick={() => {
                            setRowMenu(null);
                            setSessionRenameTarget(session.id);
                            setSessionRenameDraft(session.title);
                          }}
                        >
                          <PencilIcon />
                          <span>{t("workspace.rename_session")}</span>
                        </button>
                      ) : null}
                      {onDeleteSession ? (
                        <button
                          type="button"
                          data-testid="workspace-session-menu-delete"
                          disabled={session.has_children === true}
                          title={
                            session.has_children
                              ? t("session.delete_child_sessions_first")
                              : undefined
                          }
                          onClick={() => {
                            if (session.has_children) {
                              return;
                            }
                            setRowMenu(null);
                            setSessionRenameTarget(null);
                            setSessionDeleteTarget(session.id);
                            setSessionDeleteError(null);
                          }}
                        >
                          <TrashIcon />
                          <span>{t("workspace.delete_session")}</span>
                        </button>
                      ) : null}
                      {isArchived ? (
                        onUnarchiveSession ? (
                          <button
                            type="button"
                            data-testid="workspace-session-menu-unarchive"
                            onClick={() => {
                              setRowMenu(null);
                              void onUnarchiveSession(session.id);
                            }}
                          >
                            <ArchiveIcon />
                            <span>{t("workspace.unarchive_session")}</span>
                          </button>
                        ) : null
                      ) : onArchiveSession ? (
                        <button
                          type="button"
                          data-testid="workspace-session-menu-archive"
                          onClick={() => {
                            setRowMenu(null);
                            void onArchiveSession(session.id);
                          }}
                        >
                          <ArchiveIcon />
                          <span>{t("workspace.archive_session")}</span>
                        </button>
                      ) : null}
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </li>
    );
  };

  return (
    <section className="workspace-tree" data-testid="workspace-tree" aria-label={t("workspace.workspaces")}>
      <div className="workspace-tree-header">
        <h2 className="workbench-title">{t("workspace.workspaces")}</h2>
        <button
          type="button"
          className={showArchived ? "workspace-view-toggle active" : "workspace-view-toggle"}
          data-testid="workspace-show-archived"
          aria-pressed={showArchived}
          aria-label={
            showArchived ? t("workspace.hide_archived") : t("workspace.show_archived")
          }
          title={
            showArchived ? t("workspace.hide_archived") : t("workspace.show_archived")
          }
          onClick={() => setShowArchived((value) => !value)}
        >
          <EyeIcon active={showArchived} />
        </button>
        <button
          type="button"
          className="workspace-add"
          data-testid="workspace-add"
          disabled={busy}
          aria-label={t("workspace.add_local_workspace")}
          title={t("workspace.add_local_workspace")}
          onClick={() => void handleAddWorkspace()}
        >
          <PlusIcon />
        </button>
        <button
          type="button"
          className={
            sshOpen
              ? "workspace-add workspace-ssh-add active"
              : "workspace-add workspace-ssh-add"
          }
          data-testid="workspace-ssh-add"
          disabled={busy}
          aria-expanded={sshOpen}
          aria-label={t("workspace.add_ssh_workspace")}
          title={t("workspace.add_ssh_workspace")}
          onClick={() => {
            setSshOpen((open) => !open);
            setCreateOpen(false);
            setError(null);
          }}
        >
          <ServerPlusIcon />
        </button>
      </div>
      {sshOpen ? (
        <div
          className="workspace-create-form workspace-ssh-form"
          data-testid="workspace-ssh-form"
        >
          <div className="workspace-form-head">
            <h3 className="workspace-form-title">{t("workspace.ssh_form_title")}</h3>
            <button
              type="button"
              className="workspace-icon-btn"
              data-testid="workspace-ssh-close"
              aria-label={t("app.action.close")}
              title={t("app.action.close")}
              onClick={resetSshForm}
            >
              <svg viewBox="0 0 16 16" aria-hidden="true">
                <path d="M4 4l8 8M12 4l-8 8" />
              </svg>
            </button>
          </div>
          <p className="workspace-create-hint">{t("workspace.ssh_form_hint")}</p>
          <div className="workspace-ssh-row">
            <label className="workspace-field workspace-field-grow">
              <span className="workspace-field-label">{t("workspace.ssh_host")}</span>
              <input
                data-testid="workspace-ssh-host"
                placeholder={t("workspace.ssh_host_placeholder")}
                value={sshHost}
                disabled={busy}
                autoFocus
                onChange={(event) => setSshHost(event.target.value)}
              />
            </label>
            <label className="workspace-field workspace-field-port">
              <span className="workspace-field-label">{t("workspace.ssh_port")}</span>
              <input
                data-testid="workspace-ssh-port"
                placeholder={t("workspace.ssh_port_placeholder")}
                inputMode="numeric"
                value={sshPort}
                disabled={busy}
                onChange={(event) => setSshPort(event.target.value)}
              />
            </label>
          </div>
          <label className="workspace-field">
            <span className="workspace-field-label">{t("workspace.ssh_username")}</span>
            <input
              data-testid="workspace-ssh-username"
              placeholder={t("workspace.ssh_username_placeholder")}
              value={sshUsername}
              disabled={busy}
              onChange={(event) => setSshUsername(event.target.value)}
            />
          </label>
          <label className="workspace-field">
            <span className="workspace-field-label">{t("workspace.ssh_auth")}</span>
            <select
              data-testid="workspace-ssh-auth"
              value={sshAuthKind}
              disabled={busy}
              onChange={(event) =>
                setSshAuthKind(
                  event.target.value as "password" | "private_key" | "agent",
                )
              }
            >
              <option value="agent">{t("workspace.ssh_auth_agent")}</option>
              <option value="password">{t("workspace.ssh_auth_password")}</option>
              <option value="private_key">
                {t("workspace.ssh_auth_private_key")}
              </option>
            </select>
          </label>
          {sshAuthKind === "password" ? (
            <label className="workspace-field">
              <span className="workspace-field-label">
                {t("workspace.ssh_password")}
              </span>
              <input
                data-testid="workspace-ssh-password"
                type="password"
                placeholder={t("workspace.ssh_password_placeholder")}
                value={sshPassword}
                disabled={busy}
                onChange={(event) => setSshPassword(event.target.value)}
              />
            </label>
          ) : null}
          {sshAuthKind === "private_key" ? (
            <>
              <label className="workspace-field">
                <span className="workspace-field-label">
                  {t("workspace.ssh_key_path")}
                </span>
                <input
                  data-testid="workspace-ssh-key-path"
                  placeholder={t("workspace.ssh_key_path_placeholder")}
                  value={sshKeyPath}
                  disabled={busy}
                  onChange={(event) => setSshKeyPath(event.target.value)}
                />
              </label>
              <label className="workspace-field">
                <span className="workspace-field-label">
                  {t("workspace.ssh_passphrase")}
                </span>
                <input
                  data-testid="workspace-ssh-passphrase"
                  type="password"
                  placeholder={t("workspace.ssh_passphrase_placeholder")}
                  value={sshPassphrase}
                  disabled={busy}
                  onChange={(event) => setSshPassphrase(event.target.value)}
                />
              </label>
            </>
          ) : null}
          <label className="workspace-field">
            <span className="workspace-field-label">{t("workspace.ssh_root")}</span>
            <input
              data-testid="workspace-ssh-root"
              placeholder={t("workspace.ssh_root_placeholder")}
              value={sshRoot}
              disabled={busy}
              onChange={(event) => setSshRoot(event.target.value)}
            />
          </label>
          <label className="workspace-field">
            <span className="workspace-field-label">
              {t("workspace.ssh_policy")}
            </span>
            <select
              data-testid="workspace-ssh-policy"
              value={sshPolicy}
              disabled={busy}
              onChange={(event) =>
                setSshPolicy(event.target.value as "tofu" | "strict")
              }
            >
              <option value="tofu">{t("workspace.ssh_policy_tofu")}</option>
              <option value="strict">{t("workspace.ssh_policy_strict")}</option>
            </select>
          </label>
          <label className="workspace-field">
            <span className="workspace-field-label">{t("workspace.ssh_name")}</span>
            <input
              data-testid="workspace-ssh-name"
              placeholder={t("workspace.ssh_name_placeholder")}
              maxLength={64}
              value={sshName}
              disabled={busy}
              onChange={(event) => setSshName(event.target.value)}
            />
          </label>
          <p className="workspace-ssh-security">{t("workspace.ssh_security_note")}</p>
          <div className="workspace-create-actions workspace-ssh-actions">
            <button
              type="button"
              className="workspace-action-primary"
              data-testid="workspace-ssh-create"
              disabled={busy || !sshFormValid}
              onClick={() => void handleSshCreate()}
            >
              <PlusIcon />
              <span>
                {busy ? t("workspace.ssh_creating") : t("workspace.ssh_create")}
              </span>
            </button>
            <button
              type="button"
              className="workspace-action-secondary"
              data-testid="workspace-ssh-test"
              disabled={busy || !sshFormValid}
              onClick={() => void handleSshProbe()}
            >
              <PlugIcon />
              <span>
                {busy ? t("workspace.ssh_testing") : t("workspace.ssh_test")}
              </span>
            </button>
            <button
              type="button"
              className="workspace-action-ghost"
              data-testid="workspace-ssh-cancel"
              disabled={busy}
              onClick={resetSshForm}
            >
              {t("app.action.cancel")}
            </button>
          </div>
          {sshProbeResult ? (
            <div
              className="workspace-ssh-result"
              data-testid="workspace-ssh-os"
              role="status"
            >
              <span className="workspace-ssh-result-dot" aria-hidden="true" />
              <span>
                {t("workspace.ssh_probe_success", {
                  p0: sshProbeResult.os,
                  p1: sshProbeResult.arch,
                  p2: sshProbeResult.runtime_version,
                })}
                {sshProbeResult.newly_trusted
                  ? ` · ${t("workspace.ssh_probe_trusted")}`
                  : ""}
              </span>
            </div>
          ) : null}
        </div>
      ) : null}
      <p className="workspace-tree-notice" data-testid="workspace-assign-notice">
        {t(WORKSPACE_BASELINE_NOTICE)}
      </p>
      {error ? (
        <p
          className="workspace-error"
          data-testid="workspace-error"
          data-code={error.code}
          role="alert"
        >
          {error.message}
        </p>
      ) : null}
      {assignResult ? (
        <p
          className="workspace-assign-result"
          data-testid="workspace-assign-result"
          data-result={assignResult.result}
        >
          {assignResult.result === "ok"
            ? t("workspace.reassigned_workspace", { p0: assignResult.workspaceId, p1: t(WORKSPACE_BASELINE_NOTICE), p2: assignResult.baselineRoot ? t("workspace.current_baseline", { p0: assignResult.baselineRoot }) : "" })
            : t("workspace.reassignment_failed_see_error_message")}
        </p>
      ) : null}
      {loading ? (
        <p className="workspace-tree-loading" data-testid="workspace-tree-loading">
          {t("workspace.loading_workspaces")}
        </p>
      ) : (
        <ul className="workspace-tree-list">
          {list.workspaces.map((workspace: WorkspaceSummary) =>
            renderWorkspaceNode(
              workspace.workspace_id,
              workspace.name,
              workspace.root_path,
              workspace.active_sessions,
              workspace.total_sessions,
              {
                workspaceId: workspace.workspace_id,
                manageable: true,
                transport: workspace.transport ?? "local",
                sshHost: workspace.ssh_host,
                sshPort: workspace.ssh_port,
                sshUsername: workspace.ssh_username,
                sshLastStatus: workspace.ssh_last_status,
                remoteOs: workspace.remote_os,
                remoteArch: workspace.remote_arch,
                remoteRuntimeVersion: workspace.remote_runtime_version,
              },
            ),
          )}
          {orphanWorkspaces.map((workspace) =>
            renderWorkspaceNode(
              workspace.key,
              workspace.name,
              workspace.rootPath,
              workspace.active,
              workspace.total,
              { workspaceId: workspace.key, manageable: false },
            ),
          )}
          {renderWorkspaceNode(
            UNASSIGNED_WORKSPACE_KEY,
            t(list.unassigned.name),
            list.unassigned.root_path,
            countActiveSessions(defaultGroupSessions),
            defaultGroupSessions.length,
            { workspaceId: null, manageable: false },
          )}
        </ul>
      )}
      {!loading && list.workspaces.length === 0 && list.unassigned.total_sessions === 0 ? (
        <p className="workspace-tree-empty" data-testid="workspace-tree-empty">
          {t("workspace.no_workspaces_click_new_workspace")}
        </p>
      ) : null}
      {/* 旧「名称 + 根路径」表单：仅保留 DOM 锚点兼容（DSH 口径已改为
          标题栏「添加工作区」直接选择目录）。 */}
      <button
        type="button"
        className="new-ws legacy"
        data-testid="workspace-create"
        aria-expanded={createOpen}
        onClick={() => {
          setCreateOpen((open) => !open);
          setSshOpen(false);
          setError(null);
        }}
      >
        {t("workspace.new_workspace")}
      </button>
      {createOpen ? (
        <div className="workspace-create-form" data-testid="workspace-create-form">          <input
            data-testid="workspace-name-input"
            placeholder={t("workspace.workspace_name_64_characters")}
            maxLength={64}
            value={createName}
            onChange={(event) => setCreateName(event.target.value)}
          />
          <div className="workspace-root-row">
            <input
              data-testid="workspace-root-input"
              placeholder={t("workspace.workspace_root_absolute_path")}
              value={createRoot}
              onChange={(event) => setCreateRoot(event.target.value)}
            />
            <button
              type="button"
              data-testid="workspace-root-pick"
              onClick={() => void handlePickRoot()}
            >
              {t("workspace.choose")}
            </button>
          </div>
          <div className="workspace-create-actions">
            <button
              type="button"
              data-testid="workspace-create-submit"
              disabled={busy || createName.trim() === "" || createRoot.trim() === ""}
              onClick={() => void handleCreate()}
            >
              {t("workspace.create_workspace")}
            </button>
            <button
              type="button"
              data-testid="workspace-create-cancel"
              onClick={() => setCreateOpen(false)}
            >
              {t("app.action.cancel")}
            </button>
          </div>
          <p className="workspace-create-hint">
            {t("workspace.workspace_binding_in_settings_default")}
          </p>
        </div>
      ) : null}
      {/* ADR-045：SSH 工作区（连接/探测/默认安装远端 adapter-host）。 */}
      {sessionDeleteTarget ? (
        <div
          className="overlay session-delete-overlay"
          role="presentation"
          onClick={() => {
            if (!busy) {
              setSessionDeleteTarget(null);
              setSessionDeleteError(null);
            }
          }}
        >
          <div
            className="session-delete-modal"
            data-testid="workspace-session-delete-confirm-box"
            role="dialog"
            aria-modal="true"
            aria-labelledby="session-delete-title"
            onClick={(event) => event.stopPropagation()}
          >
            <h3 id="session-delete-title">
              {t("workspace.delete_session_title")}
            </h3>
            <p className="session-delete-subtitle">
              {t("workspace.delete_session_subtitle")}
            </p>
            {sessionDeleteSession?.has_children ? (
              <p className="session-delete-warning" role="alert">
                {t("session.delete_child_sessions_first")}
              </p>
            ) : null}
            {sessionDeleteError ? (
              <p
                className="session-delete-error"
                data-code={sessionDeleteError.code}
                role="alert"
              >
                {sessionDeleteError.message}
              </p>
            ) : null}
            <div className="session-delete-actions">
              <button
                type="button"
                className="confirm-cancel"
                data-testid="workspace-session-delete-cancel"
                disabled={busy}
                onClick={() => {
                  setSessionDeleteTarget(null);
                  setSessionDeleteError(null);
                }}
              >
                {t("app.action.cancel")}
              </button>
              <button
                type="button"
                className="confirm-danger"
                data-testid="workspace-session-delete-confirm"
                disabled={busy || sessionDeleteSession?.has_children === true}
                onClick={() => {
                  if (sessionDeleteTarget) {
                    void handleSessionDelete(sessionDeleteTarget);
                  }
                }}
              >
                {t("app.action.delete_conversation")}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}
