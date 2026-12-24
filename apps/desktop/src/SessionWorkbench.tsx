/**
 * 会话工作台（M3-02；M3-03 集成权限中心与运行状态面板）。
 *
 * 组成：
 * - 顶栏（TopBar；Q8：合并原状态条 + 运行时徽标/存储指示/待审批计数）；
 * - 会话列表 / 切换、新建会话（左侧栏）；
 * - 消息流（虚拟滚动 + Markdown + 代码高亮；事件流实时投影）；
 * - 输入区（发送 → `session_send` ack 快路径 → 乐观用户气泡）；
 * - 右栏（RuntimePanel S-04 + PermissionPanel S-03；<1280px 折叠为抽屉）。
 *
 * 依赖注入：`store`（EventStore，默认 `appEventStore`）、`ipc`（会话命令面，默认
 * `@aether/protocol` typed client）与 `permissionIpc`（权限/运行时控制命令面，默认
 * typed client）——E2E/单测注入替身即可覆盖完整交互路径。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ClipboardEvent, type CSSProperties, type DragEvent, type ReactNode } from "react";

import { appEventStore } from "./aetherStore";
import { archiveIpc as productionArchiveIpc, type ArchiveIpc } from "./archive";
import { artifactsIpc as productionArtifactsIpc, type ArtifactsIpc } from "./artifacts";
import {
  attachmentIpc as productionAttachmentIpc,
  attachmentDisplayName,
  attachmentErrorMessage,
  attachmentFailureHint,
  attachmentThumbUrl,
  ATTACHMENT_MAX_PER_MESSAGE,
  formatAttachmentBytes,
  MULTIMODAL_MODEL_UNVERIFIED,
  runtimeSupportsMultimodal,
  validateAttachmentCandidate,
  type AttachmentIpc,
  type AttachmentSummary,
} from "./attachments";
import { classifyProviderError } from "./providerErrors";
import { describeIpcError, ipcBusinessCode, ipcErrorCode } from "./startup";
import {
  defaultAetherEventListener,
  type AetherEventListener,
} from "./eventBridge";
import type { EventStore } from "./eventStore";
import { FilePanel } from "./FilePanel";
import { fetchHealth, STORAGE_L2_THRESHOLD } from "./health";
import { publishHealthState, useStorageHealth } from "./healthBus";
import { HistoryOverflowNotice } from "./HistoryOverflowNotice";
import { BotAvatar } from "./BotAvatar";
import { BotDialog, type BotDialogState } from "./BotDialog";
import { MemoryWriteConfirm } from "./MemoryWriteConfirm";
import {
  BotProcessPanel,
  BotSidebarList,
  computeBotRows,
} from "./BotStatusBoard";
import {
  activateTab,
  clampLayout,
  closeTab,
  defaultLayout,
  loadLayout,
  openTab,
  saveLayout,
  setSplit,
  type WorkbenchLayout,
} from "./layout";
import { GrokModelPicker, useGrokRuntimeModels } from "./GrokModelPicker";
import { Markdown } from "./markdown";
import { ModelSelector, type ModelSelectorExternalSource } from "./ModelSelector";
import { permissionIpc as productionPermissionIpc, type PermissionIpc } from "./permission";
import { PermissionPanel } from "./PermissionPanel";
import {
  botsIpc as productionBotsIpc,
  usesAccountLoginRuntime,
  withRuntimeAvailabilityForBots,
  type BotEntry,
  type BotsIpc,
} from "./bots";
import {
  sshServersIpc as productionSshServersIpc,
  workspaceMatchesServer,
  type SshServerIpc,
  type SshServerSummary,
} from "./sshServers";
import { presetsIpc as productionPresetsIpc, type PresetEntry, type PresetsIpc } from "./presets";
import {
  firstEnabledModel,
  parseProviderSelectionMemory,
  providerSupportsRuntime,
  providersForRuntime,
  providersIpc as productionProvidersIpc,
  rememberedProvider,
  requiresProviderSelection,
  type ProviderEntry,
  type ProviderSelectionMemory,
  type ProvidersIpc,
} from "./providers";
import { RuntimePanel } from "./RuntimePanel";
import { SubagentPanel } from "./SubagentPanel";
import {
  normalizePermissionMode,
  PAUSED_STATUS_HINT,
  PAUSE_SEMANTICS_NOTICE,
  RUNTIME_STATUS_LABELS,
  SESSION_STATUS_LABELS,
  sessionIpc,
  supportsPauseResume,
  supportsThinkingDepth,
  THINKING_DEPTH_DEFAULT,
  THINKING_DEPTH_LABELS,
  THINKING_DEPTH_MAX,
  THINKING_DEPTH_MIN,
  THINKING_DEPTH_UNSUPPORTED_CODE,
  THINKING_DEPTH_UNSUPPORTED_HINT,
  type MessageRow,
  type PermissionMode,
  type RunQueuePosition,
  type RuntimeInfo,
  type SessionIpc,
  type SessionReference,
  type SessionSearchHit,
  type SessionSendResult,
  type SessionSummary,
  type SessionWarning,
} from "./session";
import { ReasoningBlock } from "./ReasoningBlock";
import { ToolCallCard } from "./ToolCallCard";
import { projectSession } from "./sessionProjection";
import {
  groupSessions,
  groupWorkflowSessions,
  SESSION_GROUP_TITLES,
} from "./sessionGroups";
import {
  settingsIpc as productionSettingsIpc,
  UI_PROVIDER_SELECTION_KEY,
  type SettingsIpc,
} from "./settings";
import { SIDEBAR_WIDTH_MAX, SIDEBAR_WIDTH_MIN } from "./sidebarWidth";
import { SplitPane } from "./SplitPane";
import { TopBar } from "./TopBar";
import { generateUlid } from "./ulid";
import { useSessionEvents } from "./useSessionEvents";
import { useSidebarResize } from "./useSidebarResize";
import { VirtualList } from "./VirtualList";
import { WorkbenchTabs } from "./WorkbenchTabs";
import { workspacesIpc as productionWorkspacesIpc, type WorkspaceSummary, type WorkspacesIpc } from "./workspace";
import { WorkspaceTree, DEFAULT_WORKSPACE_LABEL_KEY } from "./WorkspaceTree";
import { t } from "./i18n";

/** 历史消息加载条数（`messages_page` 最近一页；与 EventStore 重载默认一致）。 */
export const DEFAULT_HISTORY_LIMIT = 500;
/** 虚拟列表行高估计值 / 无布局环境视口回落（真实布局中按内容实测高度与容器视口）。 */
export const STREAM_ITEM_HEIGHT = 96;
export const STREAM_VIEWPORT_HEIGHT = 480;
/** 空会话占位 id（未选会话时 hook 仍需一个稳定键）。 */
const NO_SESSION = "__none__";

/** DSH 会话归档的本地持久化键（仅 UI 隐藏，不删除核心数据）。 */
const ARCHIVED_SESSIONS_STORAGE_KEY = "aether.ui.archived_sessions";

function loadArchivedSessionIds(): string[] {
  try {
    const raw = window.localStorage.getItem(ARCHIVED_SESSIONS_STORAGE_KEY);
    if (raw === null) {
      return [];
    }
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((value): value is string => typeof value === "string")
      : [];
  } catch {
    return [];
  }
}

/** 思考深度档位 tick 顺序（关闭/低/高/极高/最高；ADR-010）。 */
const THINKING_DEPTH_TICKS = [
  THINKING_DEPTH_MIN,
  1,
  THINKING_DEPTH_DEFAULT,
  3,
  THINKING_DEPTH_MAX,
];

/** 按会话推理强度覆盖的本地持久化键（UI 进程；不写核心库）。 */
const SESSION_THINKING_STORAGE_KEY = "aether.sessionThinkingDepth";

function loadSessionThinkingDepths(): Record<string, number> {
  if (typeof window === "undefined") {
    return {};
  }
  try {
    const raw = window.localStorage.getItem(SESSION_THINKING_STORAGE_KEY);
    if (!raw) {
      return {};
    }
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return {};
    }
    const result: Record<string, number> = {};
    for (const [sessionId, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (
        typeof value === "number" &&
        Number.isInteger(value) &&
        value >= THINKING_DEPTH_MIN &&
        value <= THINKING_DEPTH_MAX
      ) {
        result[sessionId] = value;
      }
    }
    return result;
  } catch {
    return {};
  }
}

/** 运行时选择器配色（与原型 agent picker 一致）。 */
const RUNTIME_ACCENTS: Record<string, string> = {
  claude: "var(--brand-claude)",
  codex: "var(--brand-codex)",
  dsh: "var(--brand-dsh)",
  deepseek: "var(--brand-deepseek)",
};

function runtimeAccentOf(runtime: RuntimeInfo | null | undefined): string {
  if (!runtime) {
    return "var(--brand-fallback)";
  }
  return RUNTIME_ACCENTS[runtime.kind] ?? RUNTIME_ACCENTS[runtime.id] ?? "var(--brand-fallback)";
}

function runtimeAbbrOf(runtime: RuntimeInfo | null | undefined): string {
  if (!runtime) {
    return "?";
  }
  if (runtime.kind in RUNTIME_ACCENTS) {
    return runtime.kind === "claude" ? "CC" : runtime.kind === "codex" ? "CX" : "DS";
  }
  const letters = runtime.name.replace(/[^A-Za-z]/g, "");
  return (letters.slice(0, 2) || runtime.name.slice(0, 2)).toUpperCase();
}

type UserMenuIconName = "settings" | "backup" | "diagnostics" | "audit" | "about";

/** 用户菜单线性图标（与主导航图标同一笔画规格，不使用 emoji 字符）。 */
function UserMenuIcon({ name }: { name: UserMenuIconName }) {
  const common = {
    className: "user-menu-icon",
    viewBox: "0 0 24 24",
    "aria-hidden": true,
    focusable: false,
  };
  switch (name) {
    case "settings":
      return (
        <svg {...common}>
          <path d="M4 7h9M18 7h2M4 17h2M11 17h9" />
          <circle cx="15.5" cy="7" r="2.2" />
          <circle cx="8.5" cy="17" r="2.2" />
        </svg>
      );
    case "backup":
      return (
        <svg {...common}>
          <ellipse cx="12" cy="5.5" rx="7" ry="2.8" />
          <path d="M5 5.5v6c0 1.5 3.1 2.8 7 2.8s7-1.3 7-2.8v-6" />
          <path d="M5 11.5v6c0 1.5 3.1 2.8 7 2.8 1.4 0 2.7-.2 3.8-.5" />
        </svg>
      );
    case "diagnostics":
      return (
        <svg {...common}>
          <path d="M3 12h4l2.2-5 4.2 10 2.4-5H21" />
        </svg>
      );
    case "audit":
      return (
        <svg {...common}>
          <rect x="4.5" y="4" width="15" height="16" rx="2.5" />
          <path d="M8.5 9h7M8.5 13h7M8.5 17h4" />
        </svg>
      );
    case "about":
    default:
      return (
        <svg {...common}>
          <circle cx="12" cy="12" r="8.5" />
          <path d="M12 11v5M12 7.8h.01" />
        </svg>
      );
  }
}

/** 从响应 `warnings` 提取思考深度非阻断提示（无则 `null`）。 */
function thinkingWarningOf(warnings?: SessionWarning[]): string | null {
  const warning = warnings?.find(
    (item) => item.code === THINKING_DEPTH_UNSUPPORTED_CODE,
  );
  return warning?.message ?? null;
}

/** 启动过渡窗口的发送重试预算（daemon 预热典型 <10s；超过则按失败呈现）。 */
const CORE_READY_TIMEOUT_MS = 15_000;
const CORE_READY_POLL_MS = 400;

/**
 * 等待 daemon 完成启动序列（`health` 成功即视为可发命令）。
 *
 * 发送路径在 `core_not_ready` 时调用：期间复用同一 `client_msg_id` 重试一次，
 * 由核心幂等去重保证不会产生重复消息。
 */
async function waitForCoreReady(
  timeoutMs = CORE_READY_TIMEOUT_MS,
  intervalMs = CORE_READY_POLL_MS,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const report = await fetchHealth();
      // 立即解除 `coreNotReady`（writesBlocked），无需等下一轮 5s 健康轮询。
      publishHealthState({
        status: report.storage_state === "persist_degraded" ? "degraded" : "normal",
        report,
        error: null,
        errorCode: null,
      });
      return true;
    } catch {
      // 启动窗口/重启窗口：继续等待；超时由调用方按原错误呈现。
    }
    if (Date.now() >= deadline) {
      return false;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

export interface SessionWorkbenchProps {
  store?: EventStore;
  ipc?: SessionIpc;
  permissionIpc?: PermissionIpc;
  historyLimit?: number;
  streamItemHeight?: number;
  /** 固定消息视口高度；缺省 = 撑满工作台（真实布局中实测并自动跟随底部）。 */
  streamHeight?: number;
  /** M3-05：打开 S-07 诊断导出页（用户菜单入口）。 */
  onOpenDiagnostics?: () => void;
  /** M3-09：文件引用面板 IPC 注入（测试替身；缺省 = 生产 Tauri 实现）。 */
  artifactsIpc?: ArtifactsIpc;
  /** M3-11：供应商配置 IPC 注入（模型选择器派生数据源；缺省 = 生产 Tauri 实现）。 */
  providersIpc?: ProvidersIpc;
  /** M5-05：归档导出 IPC 注入（单会话导出；缺省 = 生产 Tauri 实现）。 */
  archiveIpc?: ArchiveIpc;
  /**
   * M7-01/ADR-015（DoD0）：`aether://event` 监听注入（测试替身；缺省 = 生产
   * tauri-specta 生成绑定）。`runtime.status_changed` 到达时实时刷新运行时注册表
   * （徽标即时变化；health 轮询保留为兜底）。
   */
  eventListener?: AetherEventListener;
  /**
   * M7-04/ADR-018 附录 A-6：布局持久化 IPC（`ui.layout`；缺省 = 生产实现；
   * 测试注入替身以覆盖重启恢复与损坏回退）。
   */
  settingsIpc?: SettingsIpc;
  /**
   * M7-09/ADR-026：Agent 预设 IPC（新建会话入口的预设选择数据源；
   * 缺省 = 生产 Tauri 实现；测试注入替身）。
   */
  presetsIpc?: PresetsIpc;
  /** ADR-047：Bot 清单（单 Bot 会话入口；缺省 = 生产 IPC）。 */
  botsIpc?: BotsIpc;
  /** SSH 服务器清单（Bot 服务器运行位置可用性/工作区匹配；缺省 = 生产 IPC）。 */
  sshServersIpc?: SshServerIpc;
  /** 设置页服务器/工作区变更后递增，用于刷新工作区树与新会话工作区列表。 */
  workspaceRefreshSignal?: number;
  /** App：从工作流运行视图请求打开完整工作流会话（已从普通列表隔离，需单独加载摘要）。 */
  openSessionRequest?: { sessionId: string; nonce: number } | null;
  /**
   * M10-05/ADR-035：附件 IPC（`attachment_add/list/remove`；缺省 = 生产 typed client；
   * 测试注入替身以覆盖上传/失败/删除/能力门）。
   */
  attachmentIpc?: AttachmentIpc;
  /** M7-09/ADR-026：新建会话入口当前选中的预设（由 `App` 持有，供设置页「使用中」标记）。 */
  activePresetId?: string | null;
  /** M7-09/ADR-026：预设选择变更（缺省 = 本地只读展示）。 */
  onActivePresetChange?: (presetId: string | null) => void;
  /** M7-09/ADR-026：预设清单版本（设置页增改删后递增 → 重新拉取清单）。 */
  presetsVersion?: number;
  /**
   * M7-08/ADR-026 §2.1：左栏工作区树 IPC（工作区管理五命令；缺省 = 生产实现；
   * 测试注入替身以覆盖创建/改名/删除/改派与错误路径）。
   */
  workspacesIpc?: WorkspacesIpc;
  /** 用户菜单入口与版本信息（底部用户区；缺省不渲染）。 */
  onOpenSettings?: (workspaceId?: string | null) => void;
  onOpenBackup?: () => void;
  onOpenAudit?: () => void;
  /** 侧栏主导航：工作流 / 扩展入口（App 注入；缺省不渲染入口）。 */
  onOpenWorkflows?: () => void;
  onOpenExtensions?: () => void;
  onOpenAbout?: () => void;
  /** 任务列表入口（App 注入；缺省不渲染导航入口）。 */
  onOpenTasks?: () => void;
  /** 任务列表激活态：中栏 + 右栏由 `taskBoardSlot` 替代，左侧主导航保持可用。 */
  tasksOpen?: boolean;
  /** 返回工作台（点击发起新对话 / 已有会话时由 App 关闭任务视图）。 */
  onCloseTasks?: () => void;
  /** 任务列表视图内容（App 注入）。 */
  taskBoardSlot?: ReactNode;
  appVersion?: string;
  protocolVersion?: { major: number; minor: number };
  dataDir?: string;
  /** 侧栏底部状态槽（健康横幅 / 事件通道指示；由 App 注入）。 */
  statusSlot?: ReactNode;
  /** ADR-047 T4-4：顶栏待审批队列入口（由 App 注入）。 */
  approvalSlot?: ReactNode;
}

function mergeMessages(previous: MessageRow[], incoming: MessageRow[]): MessageRow[] {
  const merged = new Map<string, MessageRow>();
  for (const message of previous) {
    merged.set(message.id, message);
  }
  for (const message of incoming) {
    merged.set(message.id, message);
  }
  return [...merged.values()].sort((left, right) => left.created_at - right.created_at);
}

/** 单次发送引用条数上限（M7-06/ADR-024 §2.1-5：≤32 条；核心命令层同值校验）。 */
export const MAX_SESSION_REFERENCES = 32;

/** 待发送附件状态（M10-05；UI-UX `data-state` 口径）。 */
export interface PendingAttachment {
  key: string;
  sourcePath: string;
  state: "uploading" | "ready" | "failed";
  summary?: AttachmentSummary;
  errorCode?: string;
}

/** `@` 提及菜单条目：文件引用动作 + 可用 Bot。 */
export type MentionMenuItem =
  | { key: string; kind: "file" }
  | { key: string; kind: "bot"; bot: BotEntry };

/**
 * 拖拽路径 → 引用类型（拖拽事件只携带路径，无类型信息）。
 *
 * 启发式：基名含 `.`（且非尾点）视为文件，否则视为目录；仅影响引用块呈现文本，
 * 路径可访问性与 canonicalize 由核心命令层裁决（`artifact_path_rejected`）。
 */
export function kindForPath(path: string): SessionReference["kind"] {
  const base = path.split(/[\\/]/).pop() ?? "";
  if (base.length === 0) {
    return "file";
  }
  return base.includes(".") && !base.endsWith(".") ? "file" : "directory";
}

export function SessionWorkbench({
  store = appEventStore,
  ipc = sessionIpc,
  permissionIpc = productionPermissionIpc,
  historyLimit = DEFAULT_HISTORY_LIMIT,
  streamItemHeight = STREAM_ITEM_HEIGHT,
  streamHeight,
  onOpenDiagnostics,
  artifactsIpc: artifactsIpcProp = productionArtifactsIpc,
  providersIpc: providersIpcProp = productionProvidersIpc,
  archiveIpc: archiveIpcProp = productionArchiveIpc,
  eventListener = defaultAetherEventListener,
  settingsIpc: settingsIpcProp = productionSettingsIpc,
  presetsIpc: presetsIpcProp = productionPresetsIpc,
  botsIpc: botsIpcProp = productionBotsIpc,
  sshServersIpc: sshServersIpcProp = productionSshServersIpc,
  workspaceRefreshSignal = 0,
  openSessionRequest = null,
  attachmentIpc: attachmentIpcProp = productionAttachmentIpc,
  activePresetId = null,
  onActivePresetChange,
  presetsVersion = 0,
  workspacesIpc: workspacesIpcProp = productionWorkspacesIpc,
  onOpenSettings,
  onOpenBackup,
  onOpenAudit,
  onOpenWorkflows,
  onOpenExtensions,
  onOpenAbout,
  onOpenTasks,
  tasksOpen = false,
  onCloseTasks,
  taskBoardSlot,
  appVersion,
  protocolVersion,
  dataDir,
  statusSlot,
  approvalSlot,
}: SessionWorkbenchProps) {
  const [runtimes, setRuntimes] = useState<RuntimeInfo[]>([]);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  /** 从工作流运行页单独打开的工作流会话（锚点/节点子会话；普通侧栏列表继续排除）。 */
  const [pinnedWorkflowSessions, setPinnedWorkflowSessions] = useState<SessionSummary[]>([]);
  /** 设计 v1.1 §7.1：侧栏工作流会话树（按工作流折叠，再按运行展开）。 */
  const [workflowTreeOpen, setWorkflowTreeOpen] = useState(false);
  const [workflowTreeLoading, setWorkflowTreeLoading] = useState(false);
  const [workflowTreeLoaded, setWorkflowTreeLoaded] = useState(false);
  const [workflowTreeError, setWorkflowTreeError] = useState<string | null>(null);
  const [workflowSessions, setWorkflowSessions] = useState<SessionSummary[]>([]);
  const [expandedWorkflows, setExpandedWorkflows] = useState<Set<string>>(
    () => new Set(),
  );
  /** DSH 归档：默认从工作区树隐藏；仅本地 UI 状态，不删除核心会话/消息。 */
  const [archivedSessionIds, setArchivedSessionIds] = useState<string[]>(
    loadArchivedSessionIds,
  );
  const archivedSessionIdSet = useMemo(
    () => new Set(archivedSessionIds),
    [archivedSessionIds],
  );
  /** 本次运行内新建、尚未发送首条消息的会话（DSH 新会话首屏）。 */
  const [draftSessionIds, setDraftSessionIds] = useState<string[]>([]);

  const markDraftSession = useCallback((sessionId: string) => {
    setDraftSessionIds((previous) =>
      previous.includes(sessionId) ? previous : [...previous, sessionId],
    );
  }, []);

  const clearDraftSession = useCallback((sessionId: string | null) => {
    if (!sessionId) {
      return;
    }
    setDraftSessionIds((previous) =>
      previous.includes(sessionId)
        ? previous.filter((id) => id !== sessionId)
        : previous,
    );
  }, []);
  const persistArchivedSessionIds = useCallback((next: string[]) => {
    setArchivedSessionIds(next);
    try {
      window.localStorage.setItem(
        ARCHIVED_SESSIONS_STORAGE_KEY,
        JSON.stringify(next),
      );
    } catch {
      // 本地存储不可用：仅保留内存态（不阻断会话操作）。
    }
  }, []);
  /**
   * M7-07/ADR-025：会话检索（Ctrl+K 聚焦；标题 + 正文 FTS）。
   * `searchHits === null` = 未检索（显示常规分组列表）；空数组 = 无命中。
   */
  const [searchQuery, setSearchQuery] = useState("");
  const [searchHits, setSearchHits] = useState<SessionSearchHit[] | null>(null);
  const [searchBusy, setSearchBusy] = useState(false);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  /** M7-07：改名/删除的进行中与错误态（锚点 `session-rename*` / `session-delete*`）。 */
  const [renamingSessionId, setRenamingSessionId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [renameBusy, setRenameBusy] = useState(false);
  const [deletingSessionId, setDeletingSessionId] = useState<string | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [manageError, setManageError] = useState<{ code: string | null; message: string } | null>(
    null,
  );
  /**
   * M7-04（UI-01 完整）：工作台多视图布局（标签页/分屏/聚焦窗格）。
   *
   * - 持久化落点 = settings `ui.layout`（ADR-018 附录 A-6）；损坏回退默认布局；
   * - 首次运行（无持久化布局）延续 P0 行为：自动打开首个会话；
   * - 用户显式操作（打开/切换/关闭/分屏）后立即持久化。
   */
  const [layout, setLayout] = useState<WorkbenchLayout>(defaultLayout);
  /** 布局是否为「显式」（持久化存在或用户已操作）——决定是否自动打开首个会话。 */
  const layoutExplicit = useRef(false);
  const activeSessionId = layout.active;
  /** 消息基线请求守卫：会话切换后丢弃上一条会话的迟到响应。 */
  const activeSessionIdRef = useRef(activeSessionId);
  activeSessionIdRef.current = activeSessionId;
  const pinnedWorkflowSessionsRef = useRef<SessionSummary[]>([]);
  pinnedWorkflowSessionsRef.current = pinnedWorkflowSessions;
  const layoutRef = useRef(layout);
  layoutRef.current = layout;
  // M10-05/ADR-035：加载当前会话附件索引（attachment_id → sha256），供历史消息缩略图。
  useEffect(() => {
    let cancelled = false;
    setAttachmentIndex({});
    if (!activeSessionId) {
      return () => {
        cancelled = true;
      };
    }
    void attachmentIpcProp
      .list(activeSessionId)
      .then((items) => {
        if (cancelled) return;
        const index: Record<string, string> = {};
        for (const item of items) {
          index[item.attachment_id] = item.sha256;
        }
        setAttachmentIndex(index);
      })
      .catch(() => {
        // 附件索引失败不阻塞消息流（缩略图降级为空；错误由用户操作路径报告）。
      });
    return () => {
      cancelled = true;
    };
  }, [activeSessionId, attachmentIpcProp]);
  const [messages, setMessages] = useState<MessageRow[]>([]);
  const [selectedRuntime, setSelectedRuntime] = useState<string>("");
  /**
   * M7-02/ADR-022：自动路由开关（缺省关闭 = 手动指定优先；开启后 `session_create`
   * 不带 `runtime_id`，由固定优先级常量路由；失败回 `no_candidate_runtime`）。
   */
  const [autoRoute, setAutoRoute] = useState(false);
  const [modelDraft, setModelDraft] = useState("");
  /** M3-11：输入区模型选择（作用于新建会话；与手动输入共用 `modelDraft` 草稿字段）。 */
  const [selectedModelId, setSelectedModelId] = useState<string | null>(null);
  /** ADR-028：选择器选中的模型所属供应商（新建会话透传 `provider_id`）。 */
  const [selectedProviderId, setSelectedProviderId] = useState<string | null>(null);
  /** ADR-028 v0.9：供应商目录（运行时过滤/记忆预填/旧会话补选共用）。 */
  const [providerCatalog, setProviderCatalog] = useState<ProviderEntry[]>([]);
  /** ADR-028 v0.9：全局供应商记忆（`ui.provider_selection`；runtime → provider_id）。 */
  const [providerMemory, setProviderMemory] = useState<ProviderSelectionMemory>({});
  /** 目录/记忆是否已加载（预填仅在加载完成后执行一次，不覆盖用户后续选择）。 */
  const [providerCatalogLoaded, setProviderCatalogLoaded] = useState(false);
  /** ADR-028 v0.9：旧会话补选草稿（仅 provider 为空时允许 provider 切换）。 */
  const [reselectProviderId, setReselectProviderId] = useState<string | null>(null);
  const [reselectModelId, setReselectModelId] = useState<string | null>(null);
  /**
   * M7-09/ADR-026：Agent 预设清单（新建会话入口可选；读取失败静默降级为空清单——
   * 预设为可选能力，不阻断工作台）。
   */
  const [presets, setPresets] = useState<PresetEntry[]>([]);
  const [bots, setBots] = useState<BotEntry[]>([]);
  const [selectedBotId, setSelectedBotId] = useState<string | null>(null);
  /** ADR-047 T4-2：Bot 工作台包含子会话（派遣子任务），与普通会话列表分开。 */
  const [botBoardSessions, setBotBoardSessions] = useState<SessionSummary[]>([]);
  const [botBoardSelectedId, setBotBoardSelectedId] = useState<string | null>(null);
  /** 主界面 Bots 视图：新建/编辑/导入抽屉（null = 未打开，仍停留在状态看板）。 */
  const [botDialog, setBotDialog] = useState<BotDialogState | null>(null);
  const [mentionOpen, setMentionOpen] = useState(false);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [draft, setDraft] = useState("");
  const mentionMenuRef = useRef<HTMLDivElement | null>(null);
  /**
   * M7-06/ADR-024：随消息附带的文件引用（待发送；`@` 入口 + 拖拽添加，≤32 条；
   * 发送成功后清空；**引用 ≠ 预授权**——Agent 读取仍走 `fs.read` 权限门）。
   */
  const [pendingReferences, setPendingReferences] = useState<SessionReference[]>([]);
  // M10-05/ADR-035：待发送附件（上传中不阻塞输入；发送仅取 ready）。
  const [pendingAttachments, setPendingAttachments] = useState<PendingAttachment[]>([]);
  // 快速粘贴/拖拽时 state 更新存在批处理窗口：用 ref 同步执行数量限额判定。
  const pendingAttachmentCount = useRef(0);
  // attachment_id → sha256（消息历史缩略图协议需要；来源 attachment_list + 本次上传摘要）。
  const [attachmentIndex, setAttachmentIndex] = useState<Record<string, string>>({});
  const [multimodalWarning, setMultimodalWarning] = useState<string | null>(null);
  useEffect(() => {
    pendingAttachmentCount.current = pendingAttachments.length;
  }, [pendingAttachments]);
  const composerRef = useRef<HTMLDivElement | null>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** 结构化错误码（UI-UX §7.3 通用行：错误元素补 `data-code`；无码为 `null`）。 */
  const [errorCode, setErrorCode] = useState<string | null>(null);
  /** 业务码（attachment_* 友好文案/诊断；无业务码为 `null`）。 */
  const [errorBusinessCode, setErrorBusinessCode] = useState<string | null>(null);
  /** retry 附件行内错误（runId 关联；仅附件业务码使用，避免全局条难以定位）。 */
  const [retryError, setRetryError] = useState<{
    runId: string;
    message: string;
    businessCode: string;
    aetherCode: string;
  } | null>(null);
  useEffect(() => {
    setRetryError(null);
  }, [activeSessionId]);
  const [lastAck, setLastAck] = useState<{
    runId: string;
    duplicate: boolean;
    /** M7-02/ADR-022：ack 所属会话（闸门排队位置展示的作用域判定）。 */
    sessionId: string;
    /** M7-02/ADR-022：超闸门排队位置（无排队为 `null`）。 */
    queue: RunQueuePosition | null;
  } | null>(null);
  /** T1 埋点：会话创建（点击 → `session_create` ack）耗时（毫秒）。 */
  const [createLatencyMs, setCreateLatencyMs] = useState<number | null>(null);
  /** M3-06：重放进行中的 run（按钮去抖）。 */
  const [retryingRunId, setRetryingRunId] = useState<string | null>(null);
  /** 右栏默认折叠（启动不展开）；由顶栏按钮按需展开。 */
  const [rightOpen, setRightOpen] = useState(false);
  /** 原型版式：Agent / Bot 双模式；Bot 模式展示各 Bot 工作状态看板。 */
  const [mode, setMode] = useState<"agent" | "bot">("agent");
  /** 原型版式：左栏折叠 / 新建会话展开 / 用户菜单。 */
  const [sideCollapsed, setSideCollapsed] = useState(false);
  /** 原型版式：左栏宽度可拖拽调整（默认 200px，仅内存状态）。 */
  const sidebarResize = useSidebarResize();
  const [userMenuOpen, setUserMenuOpen] = useState(false);
  useEffect(() => {
    if (!userMenuOpen) {
      return undefined;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setUserMenuOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [userMenuOpen]);
  /** 右栏分区：文件（原型默认）/ 改动（P1 占位）。 */
  const [rightTab, setRightTab] = useState<"files" | "changes">("files");
  /** 输入区 Agent 运行时选择器（原型 agent picker）。 */
  const [agentPickerOpen, setAgentPickerOpen] = useState(false);
  const agentPickerRef = useRef<HTMLDivElement | null>(null);
  // 点击 agent 选择弹层外部自动关闭。
  useEffect(() => {
    if (!agentPickerOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const root = agentPickerRef.current;
      if (root !== null && !root.contains(event.target as Node)) {
        setAgentPickerOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [agentPickerOpen]);
  /** DSH 新会话首屏：工作区选择（下拉）与切换中的忙碌态。 */
  const [heroWorkspaces, setHeroWorkspaces] = useState<WorkspaceSummary[]>([]);
  const [sshServers, setSshServers] = useState<SshServerSummary[]>([]);
  const [heroWorkspacesVersion, setHeroWorkspacesVersion] = useState(0);
  const [heroWorkspaceMenuOpen, setHeroWorkspaceMenuOpen] = useState(false);
  const [heroWorkspaceBusy, setHeroWorkspaceBusy] = useState(false);
  /** 新建会话配置面板（Agent/模型/推理强度；不要求标题）。 */
  const [createOpen, setCreateOpen] = useState(false);
  /** 新建会话目标工作区（工作区行新建入口预选；`null` = 缺省绑定/当前工作区）。 */
  const [createWorkspaceId, setCreateWorkspaceId] = useState<string | null>(null);
  /** DSH 首屏草稿：尚未创建后端会话的工作区上下文。 */
  const [newSessionDraft, setNewSessionDraft] = useState<{
    workspaceId: string | null;
  } | null>(null);
  /** 启动后是否已至少完成一次会话列表读取（空数据首启显示新会话首屏）。 */
  const [sessionsLoaded, setSessionsLoaded] = useState(false);
  /** 首屏草稿发送：创建会话成功后自动补发当前草稿。 */
  const pendingDraftSend = useRef(false);
  /** M3-03：待审批计数（全局面板数据源 → 顶栏徽标）。 */
  const [pendingPermissionCount, setPendingPermissionCount] = useState(0);
  /** M3-10：思考深度档位（0–4；**新建会话草稿**；活动会话见 `sessionThinking`）。 */
  const [thinkingDepth, setThinkingDepth] = useState<number>(THINKING_DEPTH_DEFAULT);
  /** 活动会话的按会话推理强度覆盖（`session.send.thinking_depth`；本地持久化）。 */
  const [sessionThinking, setSessionThinking] = useState<Record<string, number>>(
    loadSessionThinkingDepths,
  );
  const [thinkingOpen, setThinkingOpen] = useState(false);
  /** M3-10：同步能力门非阻断提示（`thinking_depth_unsupported`；无则 `null`）。 */
  const [thinkingWarning, setThinkingWarning] = useState<string | null>(null);
  /** M6-01/ADR-014 决策 3：会话级权限模式（缺省 `workspace_write`；随会话回显）。 */
  const [permissionMode, setPermissionMode] = useState<PermissionMode>("workspace_write");
  /** M7-03/ADR-017：暂停/恢复进行中（顶栏按钮去抖）。 */
  const [pauseBusy, setPauseBusy] = useState(false);
  /** M5-05：单会话导出进行中（顶栏按钮去抖）与结果回执（`session-export-result`）。 */
  const [exportBusy, setExportBusy] = useState(false);
  const [exportResult, setExportResult] = useState<{
    result: "ok" | "failed";
    message: string;
  } | null>(null);
  const sendInFlight = useRef(false);

  // M3-06：存储降级（只读）联动——发送入口禁用；修复 + 重启前不得恢复。
  const storageHealth = useStorageHealth();
  const degraded = storageHealth.status === "degraded";
  // M10-10/ADR-039 D-039-5：备份/恢复维护态下写入与新任务同样不可用，
  // 但不得显示为 persist_degraded（S-08）；维护态由 S-06 承接。
  const maintenance = storageHealth.report?.maintenance !== undefined;
  /**
   * M9-09 / ADR-007 过渡窗口：daemon `initialize` 返回 `warming` 时业务命令会回
   * `core_not_ready`。在健康轮询确认 ready 前禁用写入入口，避免用户点发送/新建
   * 后收到「核心后端未就绪」。健康成功即解除（`useHealthPolling` 清空 errorCode）。
   */
  const coreNotReady = storageHealth.errorCode === "core_not_ready";
  const writesBlocked = degraded || maintenance || coreNotReady;
  // M3-06 `storage-backpressure-notice`（D8/ADR-004 临时背压，与 persist_degraded 区分）：
  // - scope=run：写队列 > L2（4096）→ 新 run 被拒，队列回落（≤1024）自动解除；
  // - scope=adapter：适配器 `degraded + status_reason=storage_backpressure` 隔离中，
  //   重启后自动解除。仅提示，不改变发送入口（拒绝由核心准入执行）。
  const queueDepth = storageHealth.report?.write_queue_depth ?? 0;
  const queueBackpressured = !degraded && queueDepth > STORAGE_L2_THRESHOLD;
  const isolatedRuntime = (storageHealth.report?.runtimes ?? []).find(
    (runtime) => runtime.status === "degraded" && runtime.status_reason === "storage_backpressure",
  );
  const backpressureScope = queueBackpressured
    ? "run"
    : isolatedRuntime
      ? "adapter"
      : null;

  const eventsState = useSessionEvents(store, activeSessionId ?? NO_SESSION);
  /**
   * 消息基线按当前会话过滤：切换会话的首帧不闪现上一条会话的历史消息
   * （状态清理在 effect 中异步执行，投影层必须同步隔离）。
   */
  const currentMessages = useMemo(
    () => messages.filter((message) => message.session_id === activeSessionId),
    [messages, activeSessionId],
  );
  const projection = useMemo(
    () => projectSession(eventsState.events, currentMessages),
    [eventsState.events, currentMessages],
  );
  // 会话列表规模小；直接合并（不用 useMemo），避免测试/调用方原地更新列表数组时陈旧。
  const allSessions = (() => {
    const merged = new Map(sessions.map((session) => [session.id, session]));
    for (const session of pinnedWorkflowSessions) {
      merged.set(session.id, session);
    }
    return [...merged.values()];
  })();
  const activeSession = allSessions.find((session) => session.id === activeSessionId) ?? null;
  /**
   * DSH 新会话首屏：新建后尚未发送任何消息时展示居中 hero（品牌、工作区、
   * 模式与输入框）；发送第一条消息后自动进入正式会话界面。
   */
  const isNewSessionHero =
    newSessionDraft !== null ||
    (activeSession !== null &&
      projection.bubbles.length === 0 &&
      (activeSession.title === t("session.new_session_2") ||
        draftSessionIds.includes(activeSession.id))) ||
    (sessionsLoaded && sessions.length === 0 && activeSession === null);
  const heroWorkspaceId =
    newSessionDraft !== null
      ? newSessionDraft.workspaceId
      : activeSession?.workspace_id ?? null;
  const heroWorkspaceLabel = useMemo(() => {
    if (!heroWorkspaceId) {
      return t(DEFAULT_WORKSPACE_LABEL_KEY);
    }
    const known = heroWorkspaces.find(
      (workspace) => workspace.workspace_id === heroWorkspaceId,
    );
    if (known) {
      return known.name;
    }
    const root = activeSession?.workspace_root?.trim();
    const base = root?.split(/[\\/]/).filter((part) => part.length > 0).pop();
    return base ?? t("workspace.workspaces");
  }, [activeSession, heroWorkspaceId, heroWorkspaces]);
  const heroWorkspaceBadge = useMemo(() => {
    if (!heroWorkspaceId) {
      return t("workspace.local_badge");
    }
    const known = heroWorkspaces.find(
      (workspace) => workspace.workspace_id === heroWorkspaceId,
    );
    if (!known || known.transport !== "ssh") {
      return t("workspace.local_badge");
    }
    const port =
      known.ssh_port && known.ssh_port !== 22 ? `:${known.ssh_port}` : "";
    return `${known.ssh_username ?? ""}@${known.ssh_host ?? ""}${port}`;
  }, [heroWorkspaceId, heroWorkspaces]);
  const heroWorkspaceTransport = useMemo<"local" | "ssh" | null>(() => {
    if (!heroWorkspaceId) return "local";
    const known = heroWorkspaces.find(
      (workspace) => workspace.workspace_id === heroWorkspaceId,
    );
    return known?.transport ?? null;
  }, [heroWorkspaceId, heroWorkspaces]);
  const heroServerId = useMemo<string | null>(() => {
    if (!heroWorkspaceId) return null;
    const workspace = heroWorkspaces.find(
      (item) => item.workspace_id === heroWorkspaceId,
    );
    if (!workspace || workspace.transport !== "ssh") return null;
    const server = sshServers.find((item) => workspaceMatchesServer(workspace, item));
    return server?.server_id ?? null;
  }, [heroWorkspaceId, heroWorkspaces, sshServers]);
  /** 当前工作区/服务器运行时状态并入 Bot 可用性（断开/重启中 → Agent 不可用）。 */
  const effectiveBots = useMemo(
    () =>
      withRuntimeAvailabilityForBots(bots, runtimes, {
        serverId: heroServerId,
        transport: heroWorkspaceTransport,
      }),
    [bots, heroServerId, heroWorkspaceTransport, runtimes],
  );
  const mentionItems = useMemo<MentionMenuItem[]>(
    () => [
      { key: "file", kind: "file" },
      ...effectiveBots.map((bot) => ({ key: `bot:${bot.id}`, kind: "bot" as const, bot })),
    ],
    [effectiveBots],
  );
  const selectedBotEntry = useMemo(
    () => bots.find((bot) => bot.id === selectedBotId) ?? null,
    [bots, selectedBotId],
  );
  // 固定运行位置的 Bot 被选为单 Bot 会话时，自动把新建会话草稿切到兼容的工作区：
  // - server 目标：若当前工作区不在该服务器下，切到该服务器下第一个远端工作区；
  // - local 目标：若当前是 SSH 工作区则回到本机默认。
  useEffect(() => {
    if (selectedBotEntry === null) return;
    if (selectedBotEntry.execution_target === "server") {
      const server = sshServers.find(
        (item) => item.server_id === selectedBotEntry.execution_server_id,
      );
      if (!server) return;
      const current = heroWorkspaces.find(
        (workspace) => workspace.workspace_id === heroWorkspaceId,
      );
      if (current && workspaceMatchesServer(current, server)) return;
      const target = heroWorkspaces.find((workspace) =>
        workspaceMatchesServer(workspace, server),
      );
      if (target) {
        setNewSessionDraft({ workspaceId: target.workspace_id });
        setCreateWorkspaceId(target.workspace_id);
        setHeroWorkspaceMenuOpen(false);
      }
    } else if (
      selectedBotEntry.execution_target === "local" &&
      heroWorkspaceTransport === "ssh"
    ) {
      setNewSessionDraft({ workspaceId: null });
      setCreateWorkspaceId(null);
      setHeroWorkspaceMenuOpen(false);
    }
  }, [
    heroWorkspaceId,
    heroWorkspaceTransport,
    heroWorkspaces,
    selectedBotEntry,
    sshServers,
  ]);
  /** ADR-028 v0.9：活动会话的供应商/模型状态（只读、补选与优先级）。 */
  const activeRequiresProvider =
    activeSession?.provider_state !== undefined &&
    requiresProviderSelection(activeSession.runtime_id);
  const activeProviderState = activeSession?.provider_state ?? "missing";
  const activeModelState = activeSession?.model_state ?? "missing";
  const activeProvider = activeSession?.provider_id
    ? (providerCatalog.find((provider) => provider.id === activeSession.provider_id) ?? null)
    : null;
  const activeProviderModels = activeProvider?.models.filter((model) => model.enabled) ?? [];
  const reselectOptions = useMemo(
    () =>
      activeSession
        ? providersForRuntime(providerCatalog, activeSession.runtime_id)
        : [],
    [activeSession, providerCatalog],
  );
  const selectionRunInFlight =
    activeSession?.status === "running" || activeSession?.status === "waiting_permission";
  // M7-04：布局恢复（settings `ui.layout`；损坏回退默认布局，ADR-018 附录 A-6）。
  // 仅在挂载时读取一次；后续由显式操作写回（失败静默，不阻断工作台）。
  // 注意：无持久化布局（首次运行）时**不覆盖**已发生的 P0 自动选中；读取与
  // `session_list` 的完成顺序不可假设。
  useEffect(() => {
    let active = true;
    void loadLayout(settingsIpcProp).then((result) => {
      if (!active) {
        return;
      }
      if (layoutExplicit.current) {
        // 用户在布局读取完成前已显式操作：以用户操作为准，不覆盖。
        return;
      }
      const restored = result.persisted || result.corrupted;
      layoutExplicit.current = restored;
      if (restored) {
        setLayout(result.layout);
      }
    });
    return () => {
      active = false;
    };
  }, [settingsIpcProp]);
  // DSH 新会话首屏：工作区下拉数据（真实注册工作区；默认组单列）。
  useEffect(() => {
    if (!isNewSessionHero) {
      setHeroWorkspaceMenuOpen(false);
      return undefined;
    }
    let active = true;
    void workspacesIpcProp
      .list()
      .then((result) => {
        if (active) {
          setHeroWorkspaces(result.workspaces);
        }
      })
      .catch(() => {
        // 读取失败时仅显示当前会话已有工作区（不阻断首屏）。
      });
    return () => {
      active = false;
    };
  }, [activeSessionId, heroWorkspacesVersion, isNewSessionHero, workspaceRefreshSignal, workspacesIpcProp]);

  // SSH 服务器清单：Bot 服务器运行位置可用性映射 + 选择 Bot 时匹配工作区归属。
  useEffect(() => {
    let active = true;
    void sshServersIpcProp
      .list()
      .then((result) => {
        if (active) setSshServers(result.servers ?? []);
      })
      .catch(() => {
        // 服务器列表读取失败不影响工作台主流程。
      });
    return () => {
      active = false;
    };
  }, [sshServersIpcProp, workspaceRefreshSignal]);

  useEffect(() => {
    if (!heroWorkspaceMenuOpen) {
      return undefined;
    }
    const onDocumentClick = () => setHeroWorkspaceMenuOpen(false);
    document.addEventListener("click", onDocumentClick);
    return () => document.removeEventListener("click", onDocumentClick);
  }, [heroWorkspaceMenuOpen]);

  // M7-09/ADR-026：预设清单（新建会话入口可选；失败静默降级——不阻断会话创建）。
  useEffect(() => {
    let active = true;
    void presetsIpcProp
      .listPresets()
      .then((list) => {
        if (active) {
          setPresets(list);
        }
      })
      .catch(() => {
        if (active) {
          setPresets([]);
        }
      });
    return () => {
      active = false;
    };
  }, [presetsIpcProp, presetsVersion]);
  // ADR-047：Bot 清单（新建单 Bot 会话入口；失败静默降级）。
  useEffect(() => {
    let active = true;
    void botsIpcProp
      .listBots()
      .then((list) => {
        if (active) {
          setBots(list);
        }
      })
      .catch(() => {
        if (active) {
          setBots([]);
        }
      });
    return () => {
      active = false;
    };
  }, [botsIpcProp]);
  // ADR-028 v0.9：供应商目录 + 全局供应商记忆（读取失败静默降级：不自动选择）。
  useEffect(() => {
    let active = true;
    void Promise.all([
      providersIpcProp.list().catch(() => [] as ProviderEntry[]),
      settingsIpcProp
        .get(UI_PROVIDER_SELECTION_KEY)
        .then((result) => parseProviderSelectionMemory(result.value))
        .catch(() => ({}) as ProviderSelectionMemory),
    ]).then(([providers, memory]) => {
      if (!active) return;
      setProviderCatalog(providers);
      setProviderMemory(memory);
      setProviderCatalogLoaded(true);
    });
    return () => {
      active = false;
    };
  }, [providersIpcProp, settingsIpcProp]);
  /** M7-04：打开的标签会话（按标签顺序；过滤已不存在的会话）。 */
  const tabSessions = useMemo(() => {
    const byId = new Map(allSessions.map((session) => [session.id, session]));
    return layout.tabs
      .map((id) => byId.get(id))
      .filter((session): session is SessionSummary => session !== undefined);
  }, [allSessions, layout.tabs]);
  /** M7-04：分屏第二窗格会话（`null` = 单窗格）。 */
  const splitSession = useMemo(
    () => allSessions.find((session) => session.id === layout.split) ?? null,
    [allSessions, layout.split],
  );
  /** M7-04：分屏开关可用（已开 → 可关；未开 → 需存在可放入第二窗格的其他标签）。 */
  const splitEnabled =
    layout.split !== null ||
    (layout.active !== null && layout.tabs.some((id) => id !== layout.active));
  /** M3-10：所选运行时能力预判（滑块置灰依据；`runtimes_list` 快照）。 */
  const selectedRuntimeInfo = useMemo(
    () => runtimes.find((runtime) => runtime.id === selectedRuntime) ?? null,
    [runtimes, selectedRuntime],
  );
  /** ADR-028 v0.9：新建会话的供应商选择与必选提示（静态能力，不依赖 hello/ready）。 */
  const createRequiresProvider = autoRoute || requiresProviderSelection(selectedRuntime);
  const availableCreateProviders = useMemo(
    () => providersForRuntime(providerCatalog, autoRoute ? null : selectedRuntime),
    [autoRoute, providerCatalog, selectedRuntime],
  );
  const createProviderMissing = createRequiresProvider && !selectedProviderId;
  const createModelMissing = createRequiresProvider && modelDraft.trim().length === 0;
  /** M7-03/ADR-017：当前会话运行时的 `pause_resume` 能力（置灰依据；ADR-017 附录 A-5）。 */
  const activeSessionRuntime = useMemo(
    () => runtimes.find((runtime) => runtime.id === activeSession?.runtime_id) ?? null,
    [runtimes, activeSession],
  );
  /** 活动会话的生效推理强度：UI 覆盖优先，其次会话创建时的 `thinking_depth`。 */
  const activeSessionDepth = activeSession?.thinking_depth ?? THINKING_DEPTH_DEFAULT;
  const activeThinkingSupported = supportsThinkingDepth(activeSessionRuntime);
  const createThinkingSupported =
    autoRoute ||
    selectedRuntimeInfo === null ||
    selectedRuntimeInfo.status !== "ready" ||
    supportsThinkingDepth(selectedRuntimeInfo);
  /**
   * 新建会话面板打开（或无活动会话）时，输入区 Agent/模型/推理强度作为**新建草稿**
   * 可编辑；面板关闭且存在活动会话时，输入区只读展示该会话各自配置。
   */
  const draftPickers = createOpen || activeSessionId === null;
  const effectiveThinkingDepth = draftPickers
    ? thinkingDepth
    : sessionThinking[activeSessionId] ?? activeSessionDepth;
  // 输入区控件能力门：草稿模式看所选运行时；活动会话模式看该会话运行时。
  const thinkingSupported = draftPickers ? createThinkingSupported : activeThinkingSupported;
  const thinkingPercent = (effectiveThinkingDepth / THINKING_DEPTH_MAX) * 100;
  // 输入区 Agent/模型：草稿模式展示新建草稿；活动会话模式只读展示各自配置。
  const displayAutoRoute = draftPickers ? autoRoute : false;
  const displayRuntimeId = draftPickers ? selectedRuntime : activeSession?.runtime_id ?? "";
  const displayRuntimeInfo = draftPickers ? selectedRuntimeInfo : activeSessionRuntime;
  const displayProviderId = draftPickers
    ? selectedProviderId
    : activeSession?.provider_id ?? null;
  const displayModelId = draftPickers ? selectedModelId : activeSession?.model ?? null;
  // ADR-046：账号登录型运行时（Grok Build）使用同一模型选择器入口，仅数据源换成
  // 运行时内部模型清单；provider 始终保持为空。
  const grokComposerActive =
    draftPickers && !displayAutoRoute && displayRuntimeId === "grok-build";
  const grokWorkspaceId = heroWorkspaceId ?? createWorkspaceId ?? null;
  const grokRuntime = useGrokRuntimeModels(ipc, grokWorkspaceId, grokComposerActive);
  const grokExternalSource = useMemo<ModelSelectorExternalSource | undefined>(() => {
    if (!grokComposerActive) return undefined;
    return {
      groupId: "grok-build",
      groupLabel: "Grok Build",
      models: grokRuntime.models,
      loading: grokRuntime.loading,
      error: grokRuntime.error,
      hint: grokRuntime.authHint,
      login:
        grokRuntime.authRequired && ipc.loginRuntime !== undefined
          ? {
              label: t("wf.ui.session_workbench.i18n.1"),
              busyLabel: t("wf.ui.session_workbench.i18n.2"),
              busy: grokRuntime.loginBusy,
              onClick: () => void grokRuntime.login(),
            }
          : null,
      refresh:
        ipc.fetchRuntimeModels !== undefined
          ? {
              label: t("wf.ui.session_workbench.i18n.3"),
              busyLabel: t("wf.ui.session_workbench.i18n.4"),
              busy: grokRuntime.loading,
              onClick: () => void grokRuntime.refresh(true),
            }
          : null,
    };
  }, [grokComposerActive, grokRuntime, ipc]);
  /**
   * M10-05：附件入口可用性 = 有活动会话 + 该会话运行时声明 `multimodal`。
   *
   * 无会话时入口本来就不可用，不能再以「运行时未声明 multimodal」解释
   * （否则空工作台会误报能力缺失）。
   */
  const attachmentEntryEnabled =
    activeSessionId !== null &&
    runtimeSupportsMultimodal(activeSessionRuntime?.capabilities);
  const pauseSupported = supportsPauseResume(activeSessionRuntime);
  /** 暂停/恢复入口置灰：无会话 / 能力未声明 / 降级或维护 / 状态不可暂停（creating/终态）。 */
  const pauseDisabled =
    !activeSession ||
    !pauseSupported ||
    writesBlocked ||
    (activeSession.status !== "paused" &&
      activeSession.status !== "idle" &&
      activeSession.status !== "running" &&
      activeSession.status !== "waiting_permission");
  /** M3-06：run 视图索引（消息气泡 → 终态/取消原因 → 重试入口）。 */
  const runViews = useMemo(
    () => new Map(projection.runs.map((run) => [run.runId, run])),
    [projection.runs],
  );
  /**
   * M7-02/ADR-022：闸门排队位置（最近一次发送 ack 的 `queue` 快照；`run.started`
   * 到达（run 视图出现）即隐藏——仅当前会话、仅未派发窗口展示）。
   */
  const queueNotice = useMemo(() => {
    if (!lastAck?.queue || lastAck.sessionId !== activeSessionId) {
      return null;
    }
    return runViews.has(lastAck.runId) ? null : lastAck.queue;
  }, [lastAck, activeSessionId, runViews]);
  /**
   * M3-12/ADR-011：会话列表分组（固定组序 + 空组隐藏 + 组内 `updated_at` 倒序）。
   *
   * 直接计算（不 `useMemo`）：会话列表规模小；且对调用方原地更新列表数组（测试替身
   * 或增量维护）保持视图一致，不引入引用不变导致的陈旧分组。
   */
  const sessionGroups = groupSessions(sessions);
  const workflowSessionGroups = groupWorkflowSessions(workflowSessions);

  /** 结构化错误上报（展示文本 + `data-code`；UI-UX §7.3）。 */
  const reportError = useCallback((failure: unknown) => {
    const businessCode = ipcBusinessCode(failure);
    setError(attachmentErrorMessage(businessCode, describeIpcError(failure)));
    setErrorCode(ipcErrorCode(failure));
    setErrorBusinessCode(businessCode);
  }, []);
  const clearError = useCallback(() => {
    setError(null);
    setErrorCode(null);
    setErrorBusinessCode(null);
  }, []);

  /** 启动过渡窗口：`core_not_ready` 时等待健康就绪后重试（最多 3 次）。 */
  const errorCodeRef = useRef<string | null>(null);
  errorCodeRef.current = errorCode;
  /** 当前运行时探测作用域：工作区 id（SSH 工作区由后端按服务器探测）；null = 本机。 */
  const runtimeScopeRef = useRef<string | null>(null);
  const runtimeRequestSeq = useRef(0);
  const refreshRuntimesRef = useRef<() => Promise<void>>(async () => {});
  const refreshSessionsRef = useRef<() => Promise<void>>(async () => {});
  const refreshBotBoardSessionsRef = useRef<() => Promise<void>>(async () => {});
  const modeRef = useRef(mode);
  const coreRetryRuntimes = useRef(0);
  const coreRetrySessions = useRef(0);

  const refreshRuntimes = useCallback(
    async (workspaceId?: string | null) => {
      const scope =
        workspaceId === undefined ? runtimeScopeRef.current : workspaceId;
      const requestId = ++runtimeRequestSeq.current;
      try {
        const list = await ipc.listRuntimes(scope ?? undefined);
        if (requestId !== runtimeRequestSeq.current) {
          return;
        }
        setRuntimes(list);
        setSelectedRuntime((current) => {
          if (current && list.some((runtime) => runtime.id === current)) {
            return current;
          }
          // M3-03 DoD3：`disabled` 运行时不可选（不可创建会话）；默认优先 ready。
          const firstReady =
            list.find((runtime) => runtime.status === "ready") ??
            list.find((runtime) => runtime.status !== "disabled");
          return firstReady?.id ?? "";
        });
        coreRetryRuntimes.current = 0;
        if (errorCodeRef.current === "core_not_ready") {
          clearError();
        }
      } catch (failure) {
        if (requestId !== runtimeRequestSeq.current) {
          return;
        }
        if (ipcErrorCode(failure) === "core_not_ready" && coreRetryRuntimes.current < 3) {
          coreRetryRuntimes.current += 1;
          void (async () => {
            if (await waitForCoreReady()) {
              await refreshRuntimesRef.current();
            } else {
              reportError(failure);
            }
          })();
          return;
        }
        reportError(failure);
      }
    },
    [clearError, ipc, reportError],
  );

  const refreshSessions = useCallback(async () => {
    try {
      const list = await ipc.listSessions();
      setSessions(list);
      setLayout((current) => {
        // M7-04：会话删除/列表刷新 → 清掉悬空标签（active/split 随之归位）。
        const clamped = clampLayout(
          current,
          [
            ...list.map((session) => session.id),
            ...pinnedWorkflowSessionsRef.current.map((session) => session.id),
          ],
        );
        // 首次运行（无持久化布局且用户未操作）：延续 P0 行为自动打开首个会话。
        if (!layoutExplicit.current && clamped.tabs.length === 0) {
          const first = [...list]
            .filter((session) => !archivedSessionIdSet.has(session.id))
            .sort((left, right) => right.updated_at - left.updated_at)[0];
          return first ? openTab(clamped, first.id) : clamped;
        }
        return clamped;
      });
      setSessionsLoaded(true);
      coreRetrySessions.current = 0;
      if (errorCodeRef.current === "core_not_ready") {
        clearError();
      }
    } catch (failure) {
      setSessionsLoaded(true);
      if (ipcErrorCode(failure) === "core_not_ready" && coreRetrySessions.current < 3) {
        coreRetrySessions.current += 1;
        void (async () => {
          if (await waitForCoreReady()) {
            await refreshSessionsRef.current();
          } else {
            reportError(failure);
          }
        })();
        return;
      }
      reportError(failure);
    }
  }, [archivedSessionIdSet, clearError, ipc, reportError]);

  /** 首屏切换新会话工作区（空会话通过 session_workspace_assign 改派）。 */
  const onSelectHeroWorkspace = useCallback(
    async (workspace: WorkspaceSummary) => {
      setHeroWorkspaceMenuOpen(false);
      if (newSessionDraft !== null || (!activeSessionId && isNewSessionHero)) {
        setNewSessionDraft({ workspaceId: workspace.workspace_id });
        setCreateWorkspaceId(workspace.workspace_id);
        return;
      }
      if (
        !activeSessionId ||
        !activeSession ||
        heroWorkspaceBusy ||
        activeSession.workspace_id === workspace.workspace_id
      ) {
        return;
      }
      setHeroWorkspaceBusy(true);
      try {
        await workspacesIpcProp.assignSession(
          activeSessionId,
          workspace.workspace_id,
        );
        await refreshSessions();
      } catch (failure) {
        reportError(failure);
      } finally {
        setHeroWorkspaceBusy(false);
      }
    },
    [
      activeSession,
      activeSessionId,
      heroWorkspaceBusy,
      isNewSessionHero,
      newSessionDraft,
      refreshSessions,
      reportError,
      workspacesIpcProp,
    ],
  );

  /** ADR-047 T4-2：Bot 工作台会话（含派遣子会话）。 */
  const refreshBotBoardSessions = useCallback(async () => {
    try {
      const list = await ipc.listSessions({ include_children: true, limit: 500 });
      setBotBoardSessions(list.filter((session) => !archivedSessionIdSet.has(session.id)));
    } catch {
      /* 保留上次成功结果，下一轮事件/进入模式时重试 */
    }
  }, [archivedSessionIdSet, ipc]);

  // ADR-047 T4-2：进入 Bot 模式时刷新 Bot 清单与会话状态。
  useEffect(() => {
    if (mode !== "bot") return;
    let active = true;
    void botsIpcProp
      .listBots()
      .then((list) => {
        if (active) setBots(list);
      })
      .catch(() => {
        /* Bot 清单读取失败保留既有数据 */
      });
    void refreshBotBoardSessions();
    return () => {
      active = false;
    };
  }, [botsIpcProp, mode, refreshBotBoardSessions]);

  const botBoardRows = useMemo(
    () => computeBotRows(effectiveBots, botBoardSessions),
    [effectiveBots, botBoardSessions],
  );
  const activeBotBoardId =
    botBoardSelectedId !== null &&
    effectiveBots.some((bot) => bot.id === botBoardSelectedId)
      ? botBoardSelectedId
      : botBoardRows[0]?.bot.id ?? null;
  const activeBoardBot =
    effectiveBots.find((bot) => bot.id === activeBotBoardId) ?? null;

  // 离开 Bots 模式时关闭 Bot 配置抽屉（再次进入回到状态看板）。
  useEffect(() => {
    if (mode !== "bot") {
      setBotDialog(null);
    }
  }, [mode]);

  /** 刷新主界面 Bot 状态列与 Bot 会话（可选定位到指定 Bot）。 */
  const refreshMainBots = useCallback(
    async (preferId?: string) => {
      try {
        const list = await botsIpcProp.listBots();
        setBots(list);
        if (preferId) {
          setBotBoardSelectedId(preferId);
        }
      } catch {
        /* 保留既有列表；下次进入 Bots 模式再刷新 */
      }
      await refreshBotBoardSessions();
    },
    [botsIpcProp, refreshBotBoardSessions],
  );

  /** 抽屉内完成创建/保存/复制/导入/删除后：关闭抽屉并回到状态看板。 */
  const handleBotDialogDone = useCallback(
    (preferId?: string) => {
      setBotDialog(null);
      if (preferId) {
        setBotBoardSelectedId(preferId);
      }
      void refreshMainBots(preferId);
    },
    [refreshMainBots],
  );

  const handleBotDialogClose = useCallback(() => {
    setBotDialog(null);
  }, []);

  // M7-07/ADR-025 §2.1-2：搜索防抖（250ms）；空查询回到常规分组列表。
  useEffect(() => {
    const query = searchQuery.trim();
    if (!query) {
      setSearchHits(null);
      setSearchBusy(false);
      return;
    }
    let cancelled = false;
    setSearchBusy(true);
    const timer = window.setTimeout(() => {
      void ipc
        .searchSessions({ query, limit: 20 })
        .then((hits) => {
          if (!cancelled) {
            setSearchHits(hits);
            setManageError(null);
          }
        })
        .catch((failure: unknown) => {
          if (!cancelled) {
            setSearchHits([]);
            setManageError({
              code: ipcErrorCode(failure),
              message: describeIpcError(failure),
            });
          }
        })
        .finally(() => {
          if (!cancelled) {
            setSearchBusy(false);
          }
        });
    }, 250);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [ipc, searchQuery]);

  // M7-07（UI-UX §9）：Ctrl+K / Cmd+K 聚焦会话搜索。
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        searchInputRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const refreshActiveSearch = useCallback(async () => {
    const query = searchQuery.trim();
    if (!query) return;
    try {
      const hits = await ipc.searchSessions({ query, limit: 20 });
      setSearchHits(hits);
    } catch (failure) {
      setManageError({
        code: ipcErrorCode(failure),
        message: describeIpcError(failure),
      });
    }
  }, [ipc, searchQuery]);

  /** 左栏工作区树删除会话（刷新后标签由 `clampLayout` 归位）。 */
  const deleteSessionFromTree = useCallback(
    async (sessionId: string) => {
      await ipc.deleteSession(sessionId);
      setManageError(null);
      await refreshSessions();
      await refreshActiveSearch();
    },
    [ipc, refreshActiveSearch, refreshSessions],
  );

  const submitRename = useCallback(async () => {
    if (!renamingSessionId || renameBusy) return;
    const title = renameDraft.trim();
    if (!title) {
      setManageError({ code: "invalid_value", message: t("session.title_cannot_be_empty_or") });
      return;
    }
    setRenameBusy(true);
    try {
      await ipc.renameSession(renamingSessionId, title);
      setRenamingSessionId(null);
      setManageError(null);
      await refreshSessions();
      await refreshActiveSearch();
    } catch (failure) {
      setManageError({
        code: ipcErrorCode(failure),
        message: describeIpcError(failure),
      });
    } finally {
      setRenameBusy(false);
    }
  }, [ipc, refreshActiveSearch, refreshSessions, renameBusy, renameDraft, renamingSessionId]);

  const confirmDelete = useCallback(async () => {
    if (!deletingSessionId || deleteBusy) return;
    setDeleteBusy(true);
    try {
      await ipc.deleteSession(deletingSessionId);
      setDeletingSessionId(null);
      setManageError(null);
      await refreshSessions();
      await refreshActiveSearch();
    } catch (failure) {
      setManageError({
        code: ipcErrorCode(failure),
        message: describeIpcError(failure),
      });
    } finally {
      setDeleteBusy(false);
    }
  }, [deleteBusy, deletingSessionId, ipc, refreshActiveSearch, refreshSessions]);

  /** 左栏工作区树内联改名（与全局列表同一命令面；错误抛回树内呈现）。 */
  const renameSessionFromTree = useCallback(
    async (sessionId: string, title: string) => {
      await ipc.renameSession(sessionId, title);
      setManageError(null);
      await refreshSessions();
      await refreshActiveSearch();
    },
    [ipc, refreshActiveSearch, refreshSessions],
  );

  /**
   * M7-04：显式布局操作（打开/切换/关闭/分屏）→ 状态更新 + 立即持久化
   * （`ui.layout`；写入失败静默——布局为非关键状态，下次操作重试）。
   */
  const applyLayout = useCallback(
    (next: WorkbenchLayout) => {
      if (next === layout) {
        return;
      }
      layoutExplicit.current = true;
      setLayout(next);
      void saveLayout(settingsIpcProp, next);
    },
    [layout, settingsIpcProp],
  );

  /** DSH 归档：隐藏会话并关闭其标签（数据保留，可取消归档）。 */
  const archiveSessionFromTree = useCallback(
    (sessionId: string) => {
      if (!archivedSessionIdSet.has(sessionId)) {
        persistArchivedSessionIds([...archivedSessionIds, sessionId]);
      }
      if (layout.tabs.includes(sessionId)) {
        applyLayout(closeTab(layout, sessionId));
      }
    },
    [
      applyLayout,
      archivedSessionIdSet,
      archivedSessionIds,
      layout,
      persistArchivedSessionIds,
    ],
  );

  /** 取消归档（仅在「显示已归档」视图中可见）。 */
  const unarchiveSessionFromTree = useCallback(
    (sessionId: string) => {
      persistArchivedSessionIds(
        archivedSessionIds.filter((id) => id !== sessionId),
      );
    },
    [archivedSessionIds, persistArchivedSessionIds],
  );

  /**
   * DSH 首屏：退出「新建会话」草稿态（收起首屏/配置面板）。
   * `isNewSessionHero` 在 `newSessionDraft !== null` 时恒为真，因此打开已有会话前
   * 必须先退出草稿态，否则主窗格会继续停留在新会话首屏（点击会话看似无响应）。
   */
  const exitNewSessionDraft = useCallback(() => {
    setNewSessionDraft(null);
    setCreateOpen(false);
    setCreateWorkspaceId(null);
    setHeroWorkspaceMenuOpen(false);
  }, []);

  /** M7-04：打开/切换标签（左栏会话项点击与新建会话复用；不存在则追加标签）。 */
  const openSessionView = useCallback(
    (sessionId: string) => {
      onCloseTasks?.();
      setMode("agent");
      exitNewSessionDraft();
      applyLayout(openTab(layout, sessionId));
    },
    [applyLayout, exitNewSessionDraft, layout, onCloseTasks],
  );

  /** 从工作流会话树打开锚点/节点子会话：先加入 pinned 再激活标签。 */
  const openWorkflowSession = useCallback(
    (session: SessionSummary) => {
      setPinnedWorkflowSessions((previous) => {
        const next = previous.some((item) => item.id === session.id)
          ? previous
          : [...previous, session];
        pinnedWorkflowSessionsRef.current = next;
        return next;
      });
      openSessionView(session.id);
    },
    [openSessionView],
  );

  /** 侧栏工作流会话树展开/折叠；首次展开按 include_workflow 拉取（普通列表仍隔离）。 */
  const toggleWorkflowTree = useCallback(async () => {
    if (workflowTreeOpen) {
      setWorkflowTreeOpen(false);
      return;
    }
    setWorkflowTreeOpen(true);
    if (workflowTreeLoaded || workflowTreeLoading) {
      return;
    }
    setWorkflowTreeLoading(true);
    setWorkflowTreeError(null);
    try {
      const list = await ipc.listSessions({
        include_children: true,
        include_workflow: true,
        limit: 500,
      });
      setWorkflowSessions(list);
      setWorkflowTreeLoaded(true);
    } catch (failure) {
      setWorkflowTreeError(describeIpcError(failure));
    } finally {
      setWorkflowTreeLoading(false);
    }
  }, [ipc, workflowTreeLoaded, workflowTreeLoading, workflowTreeOpen]);

  const toggleWorkflowGroup = useCallback((workflowId: string) => {
    setExpandedWorkflows((previous) => {
      const next = new Set(previous);
      if (next.has(workflowId)) {
        next.delete(workflowId);
      } else {
        next.add(workflowId);
      }
      return next;
    });
  }, []);

  /** M7-04：标签点击（聚焦；分屏窗格会话被聚焦时两窗格对调）。 */
  const onActivateTab = useCallback(
    (sessionId: string) => {
      exitNewSessionDraft();
      applyLayout(activateTab(layout, sessionId));
    },
    [applyLayout, exitNewSessionDraft, layout],
  );

  /** M7-04：关闭标签（不删除会话；聚焦/分屏归位）。 */
  const onCloseTab = useCallback(
    (sessionId: string) => {
      applyLayout(closeTab(layout, sessionId));
    },
    [applyLayout, layout],
  );

  /** 工作流运行页请求打开完整会话：加载摘要到 pinned（不进入普通侧栏）并激活标签。 */
  const handledOpenSessionNonce = useRef<number | null>(null);
  useEffect(() => {
    if (!openSessionRequest) {
      return;
    }
    if (handledOpenSessionNonce.current === openSessionRequest.nonce) {
      return;
    }
    handledOpenSessionNonce.current = openSessionRequest.nonce;
    let cancelled = false;
    const targetId = openSessionRequest.sessionId;
    void (async () => {
      try {
        const list = await ipc.listSessions({
          include_children: true,
          include_workflow: true,
          limit: 500,
        });
        if (cancelled) {
          return;
        }
        const target = list.find((session) => session.id === targetId);
        if (!target) {
          reportError(new Error(t("wf.ui.session_workbench.i18n.5")));
          return;
        }
        setPinnedWorkflowSessions((previous) => {
          const next = previous.some((session) => session.id === target.id)
            ? previous
            : [...previous, target];
          pinnedWorkflowSessionsRef.current = next;
          return next;
        });
        onCloseTasks?.();
        setMode("agent");
        exitNewSessionDraft();
        const next = openTab(layoutRef.current, target.id);
        layoutExplicit.current = true;
        setLayout(next);
        void saveLayout(settingsIpcProp, next);
      } catch (failure) {
        if (!cancelled) {
          reportError(failure);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [ipc, onCloseTasks, openSessionRequest, reportError, settingsIpcProp]);

  /** M10-02/ADR-032：点击子会话节点 → 进入父树下的子会话（仅父会话入口）。 */
  const onOpenSubagentChild = useCallback(
    async (childSessionId: string) => {
      try {
        const list = await ipc.listSessions({ include_children: true, limit: 500 });
        const child = list.find((session) => session.id === childSessionId);
        if (!child) {
          return;
        }
        setSessions((previous) =>
          previous.some((session) => session.id === child.id)
            ? previous
            : [...previous, child],
        );
        exitNewSessionDraft();
        applyLayout(openTab(layout, child.id));
      } catch (failure) {
        reportError(failure);
      }
    },
    [applyLayout, exitNewSessionDraft, ipc, layout, reportError],
  );

  /** M7-04：分屏开关（打开 = 第二个已打开标签进入右窗格；关闭 = 回单窗格）。 */
  const onToggleSplit = useCallback(() => {
    if (layout.split !== null) {
      applyLayout(setSplit(layout, null));
      return;
    }
    const other = layout.tabs.find((id) => id !== layout.active);
    if (!other) {
      return;
    }
    applyLayout(setSplit(layout, other));
  }, [applyLayout, layout]);

  const loadMessages = useCallback(
    async (sessionId: string) => {
      try {
        const page = await ipc.messagesPage({ session_id: sessionId, limit: historyLimit });
        if (activeSessionIdRef.current !== sessionId) {
          return;
        }
        setMessages((previous) => mergeMessages(previous, page.messages ?? []));
      } catch (failure) {
        reportError(failure);
      }
    },
    [ipc, historyLimit, reportError],
  );

  useEffect(() => {
    void refreshSessions();
  }, [refreshSessions]);

  // ADR-045/ADR-046：进入工作区时按其作用域探测运行时；SSH 工作区由后端按所选
  // 服务器/工作区派生远端监督器，避免把本机 CLI 缺失误判为远端不可用。
  useEffect(() => {
    runtimeScopeRef.current = heroWorkspaceId;
    setRuntimes([]);
    void refreshRuntimes(heroWorkspaceId);
  }, [heroWorkspaceId, refreshRuntimes]);

  // M9-09：daemon 崩溃重启后，健康状态会从 `normal` 掉到 `loading/core_not_ready`
  // （或 `unresponsive`）再回到 `normal`；此时重新拉 `session_list`，并重读当前会话
  // `messages_page`，补上崩溃窗口内可能遗漏的状态（不新增 IPC/事件类型）。
  const healthEverNormal = useRef(false);
  const previousHealthStatus = useRef(storageHealth.status);
  const previousHealthError = useRef(storageHealth.errorCode);
  useEffect(() => {
    const previousStatus = previousHealthStatus.current;
    const previousError = previousHealthError.current;
    previousHealthStatus.current = storageHealth.status;
    previousHealthError.current = storageHealth.errorCode;
    if (storageHealth.status === "normal") {
      const recovered = previousStatus !== "normal" || previousError === "core_not_ready";
      if (healthEverNormal.current && recovered) {
        void refreshSessions();
        if (activeSessionId) {
          void loadMessages(activeSessionId);
        }
      }
      healthEverNormal.current = true;
    }
  }, [
    activeSessionId,
    loadMessages,
    refreshSessions,
    storageHealth.errorCode,
    storageHealth.status,
  ]);

  // M3-03：运行时状态随既有 `health` 轮询（5s）变化刷新注册表快照——不新增轮询循环，
  // 仅在摘要签名（id/status/reason）变化时重取（disabled/degraded 徽标与恢复入口联动）。
  // `health.runtimes` 为数组（含 `[]`，监督器已接线）时附加就绪标记，覆盖启动过渡窗口
  // 首次 `runtimes_list` 失败后的恢复重取。
  const runtimeSummaries = storageHealth.report?.runtimes ?? null;
  const runtimeSummarySignature =
    runtimeSummaries === null
      ? ""
      : `${runtimeSummaries
          .map((runtime) => `${runtime.id}:${runtime.status}:${runtime.status_reason ?? ""}`)
          .join("|")}#wired`;
  const lastRuntimeSignature = useRef("");
  useEffect(() => {
    if (
      runtimeSummarySignature === "" ||
      lastRuntimeSignature.current === runtimeSummarySignature
    ) {
      return;
    }
    lastRuntimeSignature.current = runtimeSummarySignature;
    void refreshRuntimes();
  }, [refreshRuntimes, runtimeSummarySignature]);

  // M7-01/ADR-015（DoD0）：`runtime.status_changed` 事件实时刷新运行时注册表
  // （合成归段 `runtime:<id>`；徽标/选择器即时变化）。监听注册失败不阻断工作台
  // （health 轮询仍为兜底刷新路径）。
  // M7-04（DoD4）：`session.status_changed` 到达时刷新会话列表——标签页后台状态
  // 角标（运行中/等待审批/失败）与 M3-12 分组口径同源（`sessionGroupOf`）。
  refreshRuntimesRef.current = refreshRuntimes;
  refreshSessionsRef.current = refreshSessions;
  refreshBotBoardSessionsRef.current = refreshBotBoardSessions;
  modeRef.current = mode;
  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | null = null;
    void eventListener((event) => {
      if (event.type === "runtime.status_changed") {
        void refreshRuntimesRef.current();
      } else if (
        event.type === "session.status_changed" ||
        event.type === "session.updated"
      ) {
        void refreshSessionsRef.current();
        if (modeRef.current === "bot") {
          void refreshBotBoardSessionsRef.current();
        }
      }
    })
      .then((dispose) => {
        if (active) {
          unlisten = dispose;
        } else {
          dispose();
        }
      })
      .catch(() => {
        // 事件通道不可用（如 jsdom 测试环境）：保持静默，由 health 轮询兜底。
      });
    return () => {
      active = false;
      if (unlisten) {
        unlisten();
      }
    };
  }, [eventListener]);

  useEffect(() => {
    // 会话切换：清空上一条会话的消息基线，避免历史消息串会话显示。
    setMessages([]);
    if (!activeSessionId) {
      return;
    }
    void loadMessages(activeSessionId);
  }, [activeSessionId, loadMessages]);

  // M3-10：会话切换只清空同步能力警告；推理强度按会话独立（`sessionThinking`
  // 覆盖 / `SessionSummary.thinking_depth` 创建值），不再覆盖新建会话草稿。
  useEffect(() => {
    setThinkingWarning(null);
  }, [activeSessionId]);

  // 按会话推理强度覆盖持久化（仅本机 UI；不写核心库/不改变 `sessions.thinking_depth`）。
  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    try {
      window.localStorage.setItem(
        SESSION_THINKING_STORAGE_KEY,
        JSON.stringify(sessionThinking),
      );
    } catch {
      // localStorage 不可用（隐私模式/配额）不影响会话内调整。
    }
  }, [sessionThinking]);

  // M6-01/ADR-014：会话切换/生效值变化时回显档位；非法值回退缺省 `workspace_write`
  // （会话列表刷新但档位不变时不重置用户当前调整，与思考深度回显同口径）。
  // ADR-048 D-048-5：新建会话省略 permission_mode 时由核心落 danger_full_access；
  // 草稿态无活动会话时按实际默认档位展示，旧会话仍按存储值回显。
  const activeSessionPermissionMode: PermissionMode = activeSession
    ? normalizePermissionMode(activeSession.permission_mode)
    : "danger_full_access";
  useEffect(() => {
    setPermissionMode(activeSessionPermissionMode);
  }, [activeSessionId, activeSessionPermissionMode]);

  /**
   * M3-10：推理强度变更——有活动会话时写入该会话的 UI 覆盖（随 `session.send`
   * 的 `thinking_depth` 生效，不串到其他会话）；无会话时更新新建会话草稿。
   */
  const onThinkingDepthChange = useCallback(
    (value: number) => {
      if (draftPickers) {
        setThinkingDepth(value);
      } else if (activeSessionId) {
        setSessionThinking((previous) => ({ ...previous, [activeSessionId]: value }));
      }
    },
    [activeSessionId, draftPickers],
  );

  /**
   * M3-11：模型选择器选择（作用于新建会话；M3-11 前置登记：与手动输入共存）。
   * 选择结果写入 `modelDraft`（UI-05 既有透传路径），不引入运行期切换入口。
   */
  const onSelectModel = useCallback((modelId: string | null) => {
    setSelectedModelId(modelId);
    setModelDraft(modelId ?? "");
  }, []);

  /** ADR-028：模型选择器同时回传所属供应商（`null` = 清空）。 */
  const onModelProviderChange = useCallback((providerId: string | null) => {
    setSelectedProviderId(providerId);
  }, []);

  /** ADR-028 v0.9：显式选择供应商（新建会话）；默认带出该供应商首个启用模型。 */
  const onSelectCreateProvider = useCallback(
    (providerId: string) => {
      setSelectedProviderId(providerId);
      const provider = providerCatalog.find((entry) => entry.id === providerId) ?? null;
      const model = firstEnabledModel(provider);
      setSelectedModelId(model?.model_id ?? null);
      setModelDraft(model?.model_id ?? "");
    },
    [providerCatalog],
  );

  /** ADR-028 v0.9：旧会话补选供应商（仅 provider 为空时显示；带出首个模型）。 */
  const onSelectReselectProvider = useCallback(
    (providerId: string) => {
      setReselectProviderId(providerId || null);
      const provider = providerCatalog.find((entry) => entry.id === providerId) ?? null;
      const model = firstEnabledModel(provider);
      setReselectModelId(model?.model_id ?? null);
    },
    [providerCatalog],
  );

  /** ADR-028 v0.9：切换运行时 → 记忆预填（失效不自动回退；无记忆保持空选择）。 */
  const lastPrefillRuntime = useRef<string>("");
  useEffect(() => {
    if (autoRoute) {
      lastPrefillRuntime.current = "";
      return;
    }
    if (usesAccountLoginRuntime(selectedRuntime)) {
      // 账号登录型运行时（Grok Build/Cursor）使用内部模型清单，不走供应商目录；
      // 切换过来时清空供应商模型草稿，避免把其它运行时的模型带给它。
      lastPrefillRuntime.current = selectedRuntime;
      setSelectedProviderId(null);
      setSelectedModelId(null);
      setModelDraft("");
      return;
    }
    if (!providerCatalogLoaded || !selectedRuntime || lastPrefillRuntime.current === selectedRuntime) {
      return;
    }
    lastPrefillRuntime.current = selectedRuntime;
    const remembered = rememberedProvider(providerCatalog, selectedRuntime, providerMemory);
    if (remembered !== null) {
      setSelectedProviderId(remembered.id);
      const model = firstEnabledModel(remembered);
      if (model !== null) {
        setSelectedModelId(model.model_id);
        setModelDraft(model.model_id);
      }
    } else {
      // 供应商失效/无记忆：不自动选择（ADR-028：不得自动回退到其他 provider）。
      setSelectedProviderId(null);
      setSelectedModelId(null);
      setModelDraft("");
    }
  }, [autoRoute, providerCatalog, providerCatalogLoaded, providerMemory, selectedRuntime]);

  /** M3-11：手动输入模型（保留 UI-05 路径）；与选择器选择不一致时清空选择态。 */
  const onModelDraftChange = useCallback((value: string) => {
    setModelDraft(value);
    setSelectedModelId((current) => (current !== null && current !== value ? null : current));
    setSelectedProviderId((current) => (selectedModelId === value ? current : null));
  }, [selectedModelId]);

  const openCreateSessionPanel = useCallback(
    (workspaceId?: string) => {
      onCloseTasks?.();
      setMode("agent");
      const target =
        workspaceId === undefined
          ? activeSession?.workspace_id ?? null
          : workspaceId;
      setCreateWorkspaceId(target);
      setNewSessionDraft({ workspaceId: target });
      setCreateOpen(true);
      setHeroWorkspaceMenuOpen(false);
      clearError();
    },
    [activeSession, clearError, onCloseTasks],
  );

  const toggleCreateSessionPanel = useCallback(() => {
    setUserMenuOpen(false);
    if (mode !== "agent" || tasksOpen) {
      onCloseTasks?.();
      openCreateSessionPanel(activeSession?.workspace_id ?? undefined);
      return;
    }
    if (newSessionDraft !== null) {
      setNewSessionDraft(null);
      setCreateOpen(false);
      setCreateWorkspaceId(null);
      return;
    }
    openCreateSessionPanel(activeSession?.workspace_id ?? undefined);
  }, [activeSession, mode, newSessionDraft, openCreateSessionPanel, onCloseTasks, tasksOpen]);

  const onCreateSession = useCallback(
    async (options?: {
      workspaceId?: string | null;
      fromDraft?: boolean;
    }): Promise<boolean> => {
    const workspaceId =
      options?.workspaceId !== undefined
        ? options.workspaceId
        : createWorkspaceId;
    if (!autoRoute && !selectedRuntime) {
      setErrorCode(null);
      setError(t("session.select_a_runtime_or_enable"));
      return false;
    }
    // M3-03 DoD3（D5）：`disabled` 运行时不可创建会话（选择器已禁用；此处兜底
    // 覆盖「选中后运行时转为 disabled」的窗口；后端另有等价防线）。自动路由不带
    // 运行时（后端按候选过滤排除禁用项；无候选回 `no_candidate_runtime`）。
    if (!autoRoute) {
      const selected = runtimes.find((runtime) => runtime.id === selectedRuntime);
      if (selected?.status === "disabled") {
        const reason = selected.status_reason ?? "disabled";
        setErrorCode("invalid_value");
        setError(t("session.runtime_is_disabled_sessions_cannot", { p0: selected.name, p1: reason }));
        return false;
      }
    }
    // 新建会话不要求标题：始终由核心在首条用户消息后生成（手动改名入口保留）。
    const title = t("session.new_session_2");
    // ADR-028 v0.9：三官方运行时（以及自动路由）新建会话 provider + model 必选。
    // DSH 口径：点「新建会话」应直接得到空白会话，因此优先沿用当前会话的
    // provider/model，否则取该运行时下首个启用供应商的首个启用模型（选择器仍可改）。
    const requiresProvider = autoRoute || requiresProviderSelection(selectedRuntime);
    let catalog = providerCatalog;
    // 供应商目录可能在本页挂载后才被配置/启用（例如刚在供应商页保存）：
    // 只要当前运行时没有可用候选，就按需刷新一次，避免“模型可选但提示请选择供应商”。
    const hasUsableProvider = (entries: ProviderEntry[]): boolean =>
      autoRoute
        ? entries.some((entry) => entry.enabled)
        : providersForRuntime(entries, selectedRuntime).some((entry) => entry.enabled);
    if (requiresProvider && !hasUsableProvider(catalog)) {
      try {
        catalog = await providersIpcProp.list();
        setProviderCatalog(catalog);
        setProviderCatalogLoaded(true);
      } catch {
        // 目录读取失败：下方按无可用供应商提示（不阻断其他运行时）。
      }
    }
    const candidateProviders = autoRoute
      ? catalog.filter((entry) => entry.enabled)
      : providersForRuntime(catalog, selectedRuntime);
    const providerForCreate =
      candidateProviders.find((entry) => entry.id === selectedProviderId) ??
      candidateProviders.find((entry) => entry.id === activeSession?.provider_id) ??
      candidateProviders.find((entry) =>
        firstEnabledModel(entry) !== null,
      ) ??
      candidateProviders[0] ??
      null;
    const selectedModelEntry = providerForCreate?.models.find(
      (entry) => entry.model_id === modelDraft.trim() && entry.enabled,
    );
    const activeModelEntry = providerForCreate?.models.find(
      (entry) => entry.model_id === activeSession?.model && entry.enabled,
    );
    const modelForCreate =
      (providerForCreate?.id === selectedProviderId
        ? selectedModelEntry?.model_id ?? ""
        : "") ||
      (providerForCreate?.id === activeSession?.provider_id
        ? activeModelEntry?.model_id ?? ""
        : "") ||
      firstEnabledModel(providerForCreate)?.model_id ||
      "";
    if (requiresProvider) {
      if (!providerForCreate) {
        setErrorCode(null);
        setError(t("session.select_a_provider"));
        return false;
      }
      if (!modelForCreate) {
        setErrorCode(null);
        setError(t("session.select_a_model"));
        return false;
      }
      if (
        !providerForCreate.enabled ||
        (!autoRoute && !providerSupportsRuntime(providerForCreate, selectedRuntime))
      ) {
        setErrorCode("invalid_value");
        setError(t("session.provider_unavailable_disabled_deleted_does"));
        return false;
      }
      // 记录本次自动选择，供模型选择器回显（不改变用户在表单中的显式输入）。
      if (selectedProviderId !== providerForCreate.id) {
        setSelectedProviderId(providerForCreate.id);
      }
      if (selectedModelId !== modelForCreate) {
        setSelectedModelId(modelForCreate);
        setModelDraft(modelForCreate);
      }
    }
    // M7-09/ADR-026：所选预设（清单刷新后已消失的 id 不再透传，避免无谓的
    // `preset_not_found`；服务端仍为权威校验方）。
    const selectedPresetId =
      activePresetId && presets.some((preset) => preset.id === activePresetId)
        ? activePresetId
        : null;
    const providerIdForPayload = requiresProvider
      ? providerForCreate?.id
      : selectedProviderId ?? undefined;
    const modelForPayload = requiresProvider
      ? modelForCreate
      : modelDraft.trim() || undefined;
    const startedAt = performance.now();
    const createPayload: Parameters<SessionIpc["createSession"]>[0] = {
      // M7-02/ADR-022：缺省 = 自动路由（不带 `runtime_id`）；显式 = 手动优先。
      // ADR-047：单 Bot 会话的运行时由 Bot 配置锁定，不再透传会话选择。
      ...(autoRoute || selectedBotId ? {} : { runtime_id: selectedRuntime }),
      title,
      // DSH 口径：工作区行/新增工作区创建时显式落到目标工作区。
      ...(workspaceId ? { workspace_id: workspaceId } : {}),
      ...(modelForPayload ? { model: modelForPayload } : {}),
      // ADR-028 v0.9：显式消歧 provider + model（三官方运行时/自动路由必选；
      // 其他运行时仅在用户显式选择时透传，由核心按能力校验）。
      ...(providerIdForPayload ? { provider_id: providerIdForPayload } : {}),
      // M3-10/ADR-010：会话级思考深度随 `session_create` 透传（缺省 2）。
      thinking_depth: thinkingDepth,
      // ADR-048 D-048-5：新建会话省略 permission_mode（默认 danger_full_access）。
      // M7-09/ADR-026：预设随 `session_create` 透传（合成提示词由核心完成）。
      // ADR-047：Bot 与预设互斥（bot_id 为主入口）。
      ...(selectedBotId
        ? { bot_id: selectedBotId }
        : selectedPresetId
          ? { preset_id: selectedPresetId }
          : {}),
      // 新建会话标题由核心在首条用户消息后生成。
      auto_title: true,
    };
    try {
      let created: SessionSummary;
      try {
        created = await ipc.createSession(createPayload);
      } catch (failure) {
        // 工作区已被删除/失效时回退到缺省工作区/数据目录，保证「新建会话」始终
        // 能打开一张空白对话（其他错误照常上报）。
        const message = describeIpcError(failure).toLowerCase();
        const errorCode = ipcErrorCode(failure);
        const workspaceFailure =
          workspaceId !== undefined &&
          (errorCode === "workspace_not_found" ||
            message.includes("workspace") ||
            message.includes("workspace_id"));
        if (!workspaceFailure) {
          throw failure;
        }
        const fallback: Parameters<SessionIpc["createSession"]>[0] = {
          ...createPayload,
        };
        delete fallback.workspace_id;
        created = await ipc.createSession(fallback);
      }
      // ADR-028 v0.9：首次成功创建后写入全局记忆（runtime → provider；跨工作区）。
      if (requiresProvider && providerIdForPayload) {
        const runtimeKey = created.runtime_id || selectedRuntime;
        if (runtimeKey) {
          const next = { ...providerMemory, [runtimeKey]: providerIdForPayload };
          setProviderMemory(next);
          void settingsIpcProp
            .set(UI_PROVIDER_SELECTION_KEY, JSON.stringify(next))
            .catch(() => {
              // 记忆写入失败不阻断创建（下次需重新选择）。
            });
        }
      }
      // M3-10：同步判定路径非阻断警告（delta 等；延迟判定路径无警告，以回显为准）。
      setThinkingWarning(thinkingWarningOf(created.warnings));
      // 创建成功关闭新建配置面板；活动会话随后只读展示各自配置。
      setCreateOpen(false);
      setCreateWorkspaceId(null);
      setNewSessionDraft(null);
      // T1 埋点（M4-04 验收读取）：会话创建 P50<500ms / P95<2s 的 UI 侧锚点。
      setCreateLatencyMs(Math.round(performance.now() - startedAt));
      // 立即入列表并选中（不依赖列表刷新时序）；随后以 `session_list` 为准刷新。
      setSessions((previous) =>
        previous.some((session) => session.id === created.id)
          ? previous
          : [created, ...previous],
      );
      markDraftSession(created.id);
      // M7-04：新建会话即打开标签（并聚焦），布局持久化。
      applyLayout(openTab(layout, created.id));
      await refreshSessions();
      return true;
    } catch (failure) {
      reportError(failure);
      return false;
    }
  }, [
    applyLayout,
    activePresetId,
    activeSession,
    autoRoute,
    createWorkspaceId,
    ipc,
    layout,
    markDraftSession,
    modelDraft,
    permissionMode,
    presets,
    providerCatalog,
    providerCatalogLoaded,
    providerMemory,
    providersIpcProp,
    refreshSessions,
    reportError,
    runtimes,
    settingsIpcProp,
    selectedBotId,
    selectedRuntime,
    selectedProviderId,
    selectedModelId,
    thinkingDepth,
  ]);

  const onSend = useCallback(async () => {
    const text = draft.trim();
    const readyAttachments = pendingAttachments.flatMap((item) =>
      item.state === "ready" && item.summary ? [item.summary] : [],
    );
    const uploadingAttachments = pendingAttachments.some(
      (item) => item.state === "uploading",
    );
    if (
      (text.length === 0 && readyAttachments.length === 0) ||
      sendInFlight.current
    ) {
      return;
    }
    if (uploadingAttachments) {
      setErrorCode("attachment_limit_exceeded");
      setError(t("session.attachments_are_still_uploading_wait"));
      return;
    }
    // DSH 首屏：尚未落地新会话时，先创建空白会话，成功后再自动发送当前草稿。
    if (newSessionDraft !== null || (!activeSessionId && isNewSessionHero)) {
      if (pendingDraftSend.current) {
        return;
      }
      pendingDraftSend.current = true;
      setSending(true);
      const created = await onCreateSession({
        workspaceId: heroWorkspaceId,
        fromDraft: true,
      });
      if (!created) {
        pendingDraftSend.current = false;
        setSending(false);
      }
      return;
    }
    if (!activeSessionId) {
      return;
    }
    sendInFlight.current = true;
    setSending(true);
    clearError();
    // ADR-028 v0.9：只读（provider 失效）禁止发送；旧会话 provider/model 补选经
    // `session_send.provider_id/model` 承载（不新增命令）。
    if (activeRequiresProvider && activeSession?.provider_state === "invalid") {
      sendInFlight.current = false;
      setSending(false);
      setErrorCode("invalid_value");
      setError(t("session.provider_disabled_deleted_the_current"));
      return;
    }
    const selection: { provider_id?: string; model?: string } = {};
    if (activeRequiresProvider && !activeSession?.provider_id) {
      if (reselectProviderId) {
        selection.provider_id = reselectProviderId;
      }
    }
    if (
      activeRequiresProvider &&
      activeSession &&
      (!activeSession.provider_id || activeSession.model_state !== "active")
    ) {
      if (reselectModelId) {
        selection.model = reselectModelId;
      }
    }
    const payload: Parameters<SessionIpc["sendMessage"]>[0] = {
      session_id: activeSessionId,
      text,
      client_msg_id: generateUlid(),
      ...selection,
      // M3-10/ADR-010：本次 run 覆盖（仅本次 run，不回写会话级值）。
      // 按会话独立：活动会话取 `sessionThinking` 覆盖，否则取会话创建值。
      thinking_depth: effectiveThinkingDepth,
      // M7-06/ADR-024：随消息附带的文件引用（空数组省略字段）。
      ...(pendingReferences.length > 0 ? { references: pendingReferences } : {}),
      // M10-05/ADR-035：附件 id（≤8；能力门/归属在核心复核）。
      ...(readyAttachments.length > 0
        ? { attachments: readyAttachments.map((item) => item.attachment_id) }
        : {}),
    };
    try {
      // ADR-007 过渡窗口：daemon 预热中直接发送会回 `core_not_ready`。这里等待
      // 核心 ready 后用**同一个 client_msg_id** 重试一次（核心幂等去重）。
      let ack: SessionSendResult;
      try {
        ack = await ipc.sendMessage(payload);
      } catch (failure) {
        if (ipcErrorCode(failure) !== "core_not_ready") {
          throw failure;
        }
        setErrorCode("core_not_ready");
        setError(t("session.core_is_starting_auto_retry"));
        if (!(await waitForCoreReady())) {
          throw failure;
        }
        ack = await ipc.sendMessage(payload);
        clearError();
      }
      setThinkingWarning(thinkingWarningOf(ack.warnings));
      setMultimodalWarning(
        ack.warnings?.some((warning) => warning.code === MULTIMODAL_MODEL_UNVERIFIED)
          ? t("session.the_model_does_not_declare")
          : null,
      );
      setDraft("");
      setReselectProviderId(null);
      setReselectModelId(null);
      // M7-06：引用为一次性上下文（不落库、不跨 run；发送成功后清空）。
      setPendingReferences([]);
      // M10-05：附件已绑定到本次消息（DB 元数据保留；输入条清空）。
      setPendingAttachments([]);
      pendingAttachmentCount.current = 0;
      setLastAck({
        runId: ack.run_id,
        duplicate: ack.duplicate,
        sessionId: activeSessionId,
        // M7-02/ADR-022：超闸门排队位置（无排队省略）。
        queue: ack.queue ?? null,
      });
      // DSH：首条消息已进入会话，退出新会话首屏，进入正式会话界面。
      clearDraftSession(activeSessionId);
      if (!ack.duplicate) {
        // 乐观用户气泡（发送即展示；历史由 messages_page 基线回填）。
        const optimistic: MessageRow = {
          id: ack.message_id,
          session_id: activeSessionId,
          run_id: ack.run_id,
          client_msg_id: null,
          role: "user",
          content: text,
          content_parts:
            readyAttachments.length > 0
              ? readyAttachments.map((item) => ({
                  kind: "image",
                  attachment_id: item.attachment_id,
                  mime: item.mime,
                  width: item.width ?? null,
                  height: item.height ?? null,
                }))
              : null,
          seq: Number.MAX_SAFE_INTEGER,
          created_at: Date.now(),
        };
        setMessages((previous) => mergeMessages(previous, [optimistic]));
      }
      await refreshSessions();
    } catch (failure) {
      reportError(failure);
    } finally {
      sendInFlight.current = false;
      setSending(false);
    }
  }, [
    activeRequiresProvider,
    activeSession,
    activeSessionId,
    clearDraftSession,
    clearError,
    draft,
    effectiveThinkingDepth,
    heroWorkspaceId,
    ipc,
    isNewSessionHero,
    newSessionDraft,
    onCreateSession,
    pendingAttachments,
    pendingReferences,
    refreshSessions,
    reportError,
    reselectModelId,
    reselectProviderId,
  ]);

  // 首屏草稿发送：会话创建成功并成为活动会话后，自动补发首条消息。
  useEffect(() => {
    if (!pendingDraftSend.current || !activeSessionId) {
      return;
    }
    pendingDraftSend.current = false;
    void onSend();
  }, [activeSessionId, onSend]);

  /** M7-06/ADR-024：添加引用（去重；上限 32 条，与核心命令层同值）。 */
  const addReference = useCallback((path: string, kind: SessionReference["kind"]) => {
    const trimmed = path.trim();
    if (trimmed.length === 0) {
      return;
    }
    setPendingReferences((previous) => {
      if (previous.length >= MAX_SESSION_REFERENCES) {
        return previous;
      }
      if (previous.some((reference) => reference.path === trimmed)) {
        return previous;
      }
      return [...previous, { path: trimmed, kind }];
    });
  }, []);

  const removeReference = useCallback((path: string) => {
    setPendingReferences((previous) =>
      previous.filter((reference) => reference.path !== path),
    );
  }, []);

  /**
   * M10-05/ADR-035：附件采集（粘贴/拖拽/文件选择共用）。
   *
   * UI 先做类型/大小/数量前置校验（不阻塞输入）；上传失败保留条目并显示
   * `data-error-code`，可重试/删除。权威校验在核心（魔数/像素/会话限额）。
   */
  const addAttachment = useCallback(
    (path: string) => {
      const trimmed = path.trim();
      if (!activeSessionId || trimmed.length === 0) {
        return;
      }
      if (!runtimeSupportsMultimodal(activeSessionRuntime?.capabilities)) {
        setErrorCode("attachment_type_unsupported");
        setError(t("session.the_current_runtime_does_not_3"));
        return;
      }
      const key = `${trimmed}#${Date.now()}#${Math.random().toString(36).slice(2)}`;
      if (pendingAttachmentCount.current >= ATTACHMENT_MAX_PER_MESSAGE) {
        setErrorCode("attachment_limit_exceeded");
        setError(t("session.attachment_limit_per_message", { p0: ATTACHMENT_MAX_PER_MESSAGE }));
        return;
      }
      pendingAttachmentCount.current += 1;
      setPendingAttachments((previous) => [
        ...previous,
        { key, sourcePath: trimmed, state: "uploading" },
      ]);
      void (async () => {
        try {
          const summary = await attachmentIpcProp.add(activeSessionId, trimmed);
          setAttachmentIndex((previous) => ({
            ...previous,
            [summary.attachment_id]: summary.sha256,
          }));
          setPendingAttachments((previous) =>
            previous.map((item) =>
              item.key === key ? { ...item, state: "ready", summary } : item,
            ),
          );
        } catch (failure) {
          const code =
            ipcBusinessCode(failure) ??
            ipcErrorCode(failure) ??
            "attachment_storage_failed";
          setPendingAttachments((previous) =>
            previous.map((item) =>
              item.key === key ? { ...item, state: "failed", errorCode: code } : item,
            ),
          );
        }
      })();
    },
    [activeSessionRuntime, activeSessionId, attachmentIpcProp],
  );

  /** M10-05：删除待发送附件（已上传的同步删除 DB 行；失败条目仅本地移除）。 */
  const removeAttachment = useCallback(
    (item: PendingAttachment) => {
      pendingAttachmentCount.current = Math.max(0, pendingAttachmentCount.current - 1);
      setPendingAttachments((previous) =>
        previous.filter((candidate) => candidate.key !== item.key),
      );
      if (item.summary) {
        const removedId = item.summary.attachment_id;
        setAttachmentIndex((previous) => {
          const next = { ...previous };
          delete next[removedId];
          return next;
        });
        void attachmentIpcProp.remove(removedId).catch((failure) => {
          reportError(failure);
        });
      }
    },
    [attachmentIpcProp, reportError],
  );

  /** M10-05：失败重试（重新走 `attachment_add`，同一路径）。 */
  const retryAttachment = useCallback(
    (item: PendingAttachment) => {
      pendingAttachmentCount.current = Math.max(0, pendingAttachmentCount.current - 1);
      setPendingAttachments((previous) =>
        previous.filter((candidate) => candidate.key !== item.key),
      );
      addAttachment(item.sourcePath);
    },
    [addAttachment],
  );

  /** M10-05：文件选择器入口（受运行时多模态能力门约束）。 */
  const onPickAttachment = useCallback(async () => {
    if (!activeSessionId) {
      return;
    }
    if (!runtimeSupportsMultimodal(activeSessionRuntime?.capabilities)) {
      setErrorCode("attachment_type_unsupported");
      setError(t("session.the_current_runtime_does_not_3"));
      return;
    }
    try {
      const picked = await artifactsIpcProp.pick("file");
      if (picked) {
        addAttachment(picked);
      }
    } catch (failure) {
      reportError(failure);
    }
  }, [activeSessionId, activeSessionRuntime, artifactsIpcProp, addAttachment, reportError]);

  /**
   * M7-06/ADR-024：`@` 入口（空输入框按 `@` → 系统文件选择器 → 添加引用）。
   * 输入框非空时 `@` 按普通字符输入（不劫持）。
   */
  const onPickReference = useCallback(async () => {
    try {
      const picked = await artifactsIpcProp.pick("file");
      if (picked) {
        addReference(picked, "file");
      }
    } catch (failure) {
      reportError(failure);
    }
  }, [addReference, artifactsIpcProp, reportError]);

  const openMentionMenu = useCallback(() => {
    setMentionOpen(true);
    setMentionIndex(0);
    // 首次加载可能早于核心就绪；打开菜单时补刷一次，避免只看到文件项。
    void botsIpcProp
      .listBots()
      .then((list) => setBots(list))
      .catch(() => {
        /* 保留既有 Bot 列表 */
      });
  }, [botsIpcProp]);

  const activateMentionItem = useCallback(
    (item: MentionMenuItem | undefined) => {
      if (!item) return;
      setMentionOpen(false);
      if (item.kind === "file") {
        void onPickReference();
        return;
      }
      setSelectedBotId(item.bot.id);
      setDraft(`@${item.bot.name} `);
    },
    [onPickReference],
  );

  useEffect(() => {
    if (!mentionOpen) return;
    setMentionIndex((current) =>
      mentionItems.length === 0 ? 0 : Math.min(current, mentionItems.length - 1),
    );
    const active = mentionMenuRef.current?.querySelector<HTMLElement>('[data-active="true"]');
    active?.scrollIntoView?.({ block: "nearest" });
  }, [mentionIndex, mentionItems.length, mentionOpen]);

  useEffect(() => {
    if (!mentionOpen) return undefined;
    const onPointerDown = (event: PointerEvent) => {
      const root = composerRef.current;
      if (root !== null && !root.contains(event.target as Node)) {
        setMentionOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [mentionOpen]);

  /**
   * M7-06/ADR-024：拖拽注入（DOM `drop` + preload `pathForFile`；ADR-029 §7）。
   * 命中输入区即接收；非 Electron 环境（vitest/jsdom）无 `window.aether` 时静默跳过。
   */
  const onComposerDragOver = useCallback((event: DragEvent<HTMLDivElement>) => {
    if (event.dataTransfer?.types.includes("Files")) {
      event.preventDefault();
    }
  }, []);

  const onComposerDrop = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      const files = Array.from(event.dataTransfer?.files ?? []);
      if (files.length === 0) {
        return;
      }
      event.preventDefault();
      const container = composerRef.current;
      if (container) {
        const rect = container.getBoundingClientRect();
        if (
          event.clientX < rect.left ||
          event.clientX > rect.right ||
          event.clientY < rect.top ||
          event.clientY > rect.bottom
        ) {
          return;
        }
      }
      for (const file of files) {
        const path = window.aether?.pathForFile(file);
        if (path) {
          // M10-05：图像文件走附件通道；其他文件保持引用语义（ADR-024）。
          if (file.type.startsWith("image/") || /\.(png|jpe?g|webp|gif)$/i.test(file.name)) {
            const rejection = validateAttachmentCandidate(file);
            if (rejection) {
              setErrorCode(rejection);
              setError(
                rejection === "attachment_too_large"
                  ? t("session.attachment_exceeds_the_10_mib")
                  : t("session.attachment_type_unsupported_png_jpeg"),
              );
              continue;
            }
            addAttachment(path);
          } else {
            addReference(path, kindForPath(path));
          }
        }
      }
    },
    [addAttachment, addReference],
  );

  /**
   * M10-05/ADR-035：粘贴图像（剪贴板文件 → `attachment_add`；非图像忽略，
   * 不劫持文本粘贴）。
   */
  const onComposerPaste = useCallback(
    (event: ClipboardEvent<HTMLTextAreaElement>) => {
      const files = Array.from(event.clipboardData?.files ?? []);
      const images = files.filter(
        (file) => file.type.startsWith("image/") || /\.(png|jpe?g|webp|gif)$/i.test(file.name),
      );
      if (images.length === 0) {
        return;
      }
      event.preventDefault();
      for (const file of images) {
        const path = window.aether?.pathForFile(file);
        if (path) {
          addAttachment(path);
        }
      }
    },
    [addAttachment],
  );

  const onInterrupt = useCallback(async () => {    if (!activeSessionId) {
      return;
    }
    try {
      await ipc.interruptSession(activeSessionId);
      await refreshSessions();
    } catch (failure) {
      reportError(failure);
    }
  }, [activeSessionId, ipc, refreshSessions, reportError]);

  /**
   * M7-03/ADR-017：暂停/恢复切换（`session_pause` / `session_resume`）。
   *
   * 暂停 = 核心层受控中断（在途 run 收口 `cancelled(user_pause)`）+ `paused` 门禁态；
   * 恢复 = 有暂停标记时重放被中断输入（Mode R 原生上下文），否则 `paused → idle`。
   * 能力未声明/连接未就绪 → `pause_unsupported`（按钮已置灰；后端为硬门）。
   */
  const onTogglePause = useCallback(async () => {
    if (!activeSessionId || !activeSession || pauseBusy) {
      return;
    }
    setPauseBusy(true);
    clearError();
    try {
      if (activeSession.status === "paused") {
        await ipc.resumeSession(activeSessionId);
      } else {
        await ipc.pauseSession(activeSessionId);
      }
      await refreshSessions();
    } catch (failure) {
      reportError(failure);
    } finally {
      setPauseBusy(false);
    }
  }, [
    activeSession,
    activeSessionId,
    clearError,
    ipc,
    pauseBusy,
    refreshSessions,
    reportError,
  ]);

  /** M5-05：单会话导出（缺省写入数据目录 `archives/`；锚点 `session-export`）。 */
  const onExportSession = useCallback(async () => {
    if (!activeSessionId || exportBusy) {
      return;
    }
    setExportBusy(true);
    setExportResult(null);
    try {
      const response = await archiveIpcProp.exportSession(activeSessionId);
      setExportResult({
        result: "ok",
        message: t("session.exported_rows_sha256", { p0: response.export.path, p1: response.export.rows, p2: response.export.sha256.slice(0, 12) }),
      });
    } catch (failure) {
      setExportResult({ result: "failed", message: describeIpcError(failure) });
    } finally {
      setExportBusy(false);
    }
  }, [activeSessionId, archiveIpcProp, exportBusy]);

  /** M3-06：一键重放（`run_retry`；仅终态 run 由后端判定；新 run 事件流驱动渲染）。 */
  const onRetryRun = useCallback(
    async (runId: string) => {
      if (retryingRunId !== null) {
        return;
      }
      if (
        activeRequiresProvider &&
        (activeProviderState === "invalid" || activeModelState !== "active")
      ) {
        setErrorCode("invalid_value");
        setErrorBusinessCode(null);
        setError(t("session.provider_invalid_or_model_invalid"));
        return;
      }
      setRetryingRunId(runId);
      setRetryError(null);
      clearError();
      try {
        await ipc.retryRun(runId);
        await refreshSessions();
      } catch (failure) {
        const businessCode = ipcBusinessCode(failure);
        if (businessCode?.startsWith("attachment_")) {
          setRetryError({
            runId,
            message: attachmentErrorMessage(businessCode, describeIpcError(failure)),
            businessCode,
            aetherCode: ipcErrorCode(failure) ?? "",
          });
        } else {
          reportError(failure);
        }
      } finally {
        setRetryingRunId(null);
      }
    },
    [
      activeModelState,
      activeProviderState,
      activeRequiresProvider,
      activeSession,
      clearError,
      ipc,
      refreshSessions,
      reportError,
      retryingRunId,
    ],
  );

  const interruptible =
    projection.activeRunId !== null || activeSession?.status === "running";
  // ADR-043 v0.2：25min 无进展提示（不伪造心跳；30min 由核心收口）。
  const [idleNow, setIdleNow] = useState(() => Date.now());
  useEffect(() => {
    if (projection.activeRunId === null) return undefined;
    const timer = setInterval(() => setIdleNow(Date.now()), 15_000);
    return () => clearInterval(timer);
  }, [projection.activeRunId]);
  const activeRunView = projection.activeRunId
    ? runViews.get(projection.activeRunId)
    : undefined;
  const idleElapsedMs =
    activeRunView?.lastActivityTs !== undefined
      ? Math.max(0, idleNow - activeRunView.lastActivityTs)
      : 0;
  const idleState =
    activeRunView?.status === "failed" && activeRunView.errorCode === "run_no_progress"
      ? "timeout"
      : activeRunView !== undefined && idleElapsedMs >= 25 * 60 * 1000
        ? "warn"
        : "none";
  // ADR-043：恢复/导出后 artifact 文件缺失 → 工具输出显示「输出不可用」。
  const [sessionArtifactIds, setSessionArtifactIds] = useState<Set<string>>(
    () => new Set(),
  );
  const artifactRefSignature = projection.toolCalls
    .map((tool) => tool.outputRef ?? "")
    .join("|");
  useEffect(() => {
    let cancelled = false;
    if (!activeSessionId) {
      setSessionArtifactIds(new Set());
      return undefined;
    }
    void artifactsIpcProp
      .list(activeSessionId)
      .then((rows) => {
        if (!cancelled) setSessionArtifactIds(new Set(rows.map((row) => row.id)));
      })
      .catch(() => {
        if (!cancelled) setSessionArtifactIds(new Set());
      });
    return () => {
      cancelled = true;
    };
  }, [activeSessionId, artifactRefSignature, artifactsIpcProp]);
  const lastRun = projection.runs.at(-1);
  const answerComplete =
    activeRunView === undefined &&
    lastRun?.answerComplete === true &&
    lastRun.lastActivityTs !== undefined &&
    Date.now() - lastRun.lastActivityTs < 3_000;
  const runStatusText =
    idleState === "timeout"
      ? t("session.idle.timeout")
      : idleState === "warn"
        ? t("session.idle.warn")
        : answerComplete
          ? t("session.answer_complete")
          : projection.activeRunId
            ? t("session.run_in_progress")
            : (lastRun?.status ?? t("session.no_run_in_progress"));
  /** DSH：运行中且草稿为空时，输入区主按钮切换为「停止生成」。 */
  const hasSendableContent =
    draft.trim().length > 0 ||
    pendingAttachments.some((item) => item.state === "ready");
  const composerPrimaryStops =
    interruptible &&
    !hasSendableContent &&
    !sending &&
    !writesBlocked &&
    activeSession?.status !== "paused" &&
    !(activeRequiresProvider && activeProviderState === "invalid");
  const composerPrimaryLabel = composerPrimaryStops
    ? t("session.stop_generating")
    : t("session.send_message");

  return (
    <section
      className={`workbench${sideCollapsed ? " side-collapsed" : ""}${
        sidebarResize.resizing ? " side-resizing" : ""
      }`}
      style={{ "--side-width": `${sidebarResize.width}px` } as CSSProperties}
      data-testid="workbench"
      data-mode={mode}
      data-view={tasksOpen ? "tasks" : "workbench"}
      data-new-session={String(isNewSessionHero)}
    >
      {/* T1 埋点锚点（M4-04 读取；`data-ms` 为空表示尚未创建会话）。 */}
      <span
        hidden
        data-testid="create-latency-ms"
        data-ms={createLatencyMs === null ? "" : String(createLatencyMs)}
      />

      {/* ===== 左侧栏（原型 .side：模式切换 / 新建 / 搜索 / 工作区 / 会话 / 用户） ===== */}
      <aside
        id="aether-sidebar"
        className={sideCollapsed ? "side collapsed" : "side"}
        data-testid="sidebar"
      >
        <div className="side-inner">
          <div className="side-top">
            <button
              type="button"
              className="side-collapse side-collapse-float"
              title={t("session.collapse_sidebar")}
              aria-label={t("session.collapse_sidebar")}
              data-testid="side-collapse"
              onClick={() => setSideCollapsed(true)}
            >
              <svg viewBox="0 0 24 24">
                <rect x="3" y="4" width="18" height="16" rx="2" />
                <path d="M9 4v16" />
              </svg>
            </button>

            <nav className="side-nav" aria-label={t("session.nav_primary")}>
              <button
                type="button"
                className={`side-nav-item side-nav-primary${
                  mode === "agent" &&
                  !tasksOpen &&
                  (newSessionDraft !== null || isNewSessionHero)
                    ? " is-active"
                    : ""
                }`}
                data-testid="new-session-open"
                aria-expanded={mode === "agent" && newSessionDraft !== null && !tasksOpen}
                title={t("session.new_session_hint")}
                onClick={toggleCreateSessionPanel}
              >
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M12.4 4.5H6.8a2.3 2.3 0 0 0-2.3 2.3v10.4a2.3 2.3 0 0 0 2.3 2.3h10.4a2.3 2.3 0 0 0 2.3-2.3v-5.6" />
                  <path d="M17 3.6a2.1 2.1 0 0 1 3 3l-8.3 8.3-3.8.9.9-3.8L17 3.6z" />
                </svg>
                <span>{t("session.nav_new_chat")}</span>
              </button>
              {onOpenTasks ? (
                <button
                  type="button"
                  className={`side-nav-item${tasksOpen ? " is-active" : ""}`}
                  data-testid="tasks-open"
                  aria-current={tasksOpen ? "page" : undefined}
                  onClick={() => {
                    setUserMenuOpen(false);
                    onOpenTasks();
                  }}
                >
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M9.2 6.2h10.6M9.2 12h10.6M9.2 17.8h10.6" />
                    <path d="M3.6 6.2l1.2 1.2 2.1-2.3M3.6 12l1.2 1.2 2.1-2.3M3.6 17.8l1.2 1.2 2.1-2.3" />
                  </svg>
                  <span>{t("session.nav_tasks")}</span>
                </button>
              ) : null}
              <button
                type="button"
                className={`side-nav-item${mode === "bot" && !tasksOpen ? " is-active" : ""}`}
                data-testid="mode-bot"
                aria-current={mode === "bot" && !tasksOpen ? "page" : undefined}
                title={t("session.nav_bots")}
                onClick={() => {
                  setUserMenuOpen(false);
                  setBotDialog(null);
                  onCloseTasks?.();
                  setMode("bot");
                }}
              >
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <rect x="4" y="7" width="16" height="12" rx="4" />
                  <path d="M12 3v4M9 13h.01M15 13h.01M9.5 16h5" />
                </svg>
                <span>{t("session.nav_bots")}</span>
              </button>
              {onOpenWorkflows ? (
                <button
                  type="button"
                  className="side-nav-item"
                  data-testid="workflow-open"
                  onClick={() => {
                    setUserMenuOpen(false);
                    onOpenWorkflows();
                  }}
                >
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    <circle cx="6" cy="6" r="2.3" />
                    <circle cx="18" cy="6" r="2.3" />
                    <circle cx="18" cy="18" r="2.3" />
                    <path d="M8.3 6h7.4M18 8.3v7.4M8.4 7.6l7.4 8.8" />
                  </svg>
                  <span>{t("session.nav_workflows")}</span>
                </button>
              ) : null}
              {onOpenExtensions ? (
                <button
                  type="button"
                  className="side-nav-item"
                  data-testid="extensions-open"
                  title={t("extensions.title")}
                  onClick={() => {
                    setUserMenuOpen(false);
                    onOpenExtensions();
                  }}
                >
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    <rect x="3.8" y="3.8" width="6.6" height="6.6" rx="2" />
                    <rect x="13.6" y="3.8" width="6.6" height="6.6" rx="2" />
                    <rect x="3.8" y="13.6" width="6.6" height="6.6" rx="2" />
                    <rect x="13.6" y="13.6" width="6.6" height="6.6" rx="2" />
                  </svg>
                  <span>{t("session.nav_extensions")}</span>
                </button>
              ) : null}
            </nav>
          </div>

          <div className="ws-list">
            <div className="workbench-sidebar side-sessions">
          {/* M7-08/ADR-026 §2.1：工作区树（分组/计数/折叠 + 创建/改名/删除/改派；
              锚点 `workspace-tree` / `workspace-item` / `workspace-create`）。 */}
          <WorkspaceTree
            ipc={workspacesIpcProp}
            sessions={sessions}
            activeSessionId={activeSessionId}
            onOpenSession={openSessionView}
            onAssigned={() => {
              void refreshSessionsRef.current();
            }}
            onRenameSession={renameSessionFromTree}
            onDeleteSession={deleteSessionFromTree}
            onCreateSession={openCreateSessionPanel}
            onWorkspaceCreated={(workspace) => {
              setHeroWorkspacesVersion((value) => value + 1);
              openCreateSessionPanel(workspace.workspace_id);
            }}
            archivedSessionIds={archivedSessionIdSet}
            onArchiveSession={archiveSessionFromTree}
            onUnarchiveSession={unarchiveSessionFromTree}
            refreshKey={workspaceRefreshSignal}
          />
          <h2 className="workbench-title">{t("app.common.sessions")}</h2>
          {/* M7-07/ADR-025 §2.1-2：会话搜索（Ctrl+K；锚点 `session-search` /
              `session-search-result`）。空查询显示常规分组列表。 */}
          <div className="session-search">
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <circle cx="11" cy="11" r="7" />
              <path d="M21 21l-4.35-4.35" />
            </svg>
            <input
              ref={searchInputRef}
              type="search"
              data-testid="session-search"
              aria-label={t("session.search_sessions")}
              placeholder={t("session.search_sessions_ctrl_k")}
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
            />
            {searchQuery ? (
              <button
                type="button"
                data-testid="session-search-clear"
                onClick={() => setSearchQuery("")}
              >
                {t("session.clear")}
              </button>
            ) : null}
          </div>
          {searchBusy ? (
            <div className="session-search-loading" data-testid="session-search-loading">
              {t("session.searching")}
            </div>
          ) : null}
          {manageError ? (
            <div
              className="session-manage-error"
              data-testid="session-manage-error"
              data-code={manageError.code ?? ""}
            >
              {manageError.message}
            </div>
          ) : null}
          {searchHits !== null ? (
            <ul className="session-search-results" data-testid="session-search-results">
              {searchHits.map((hit) => (
                <li key={hit.id}>
                  <button
                    type="button"
                    data-testid="session-search-result"
                    data-session-id={hit.id}
                    data-source={hit.source}
                    className={
                      hit.id === activeSessionId
                        ? "session-search-result active"
                        : "session-search-result"
                    }
                    onClick={() => openSessionView(hit.id)}
                  >
                    <span className="session-item-title">{hit.title}</span>
                    <span className="session-search-snippet">{hit.snippet}</span>
                    <span className="session-search-source">
                      {hit.source === "title" ? t("session.title_match") : t("session.body_match")}
                    </span>
                  </button>
                </li>
              ))}
              {searchHits.length === 0 ? (
                <li className="session-empty" data-testid="session-search-empty">
                  {t("session.no_matching_sessions")}
                </li>
              ) : null}
            </ul>
          ) : (
            <ul className="session-list" data-testid="session-list">
              {sessionGroups.map(({ group, sessions: groupedSessions }) => (
                <li
                  key={group}
                  className={`session-group session-group-${group}`}
                  data-testid="session-group"
                  data-group={group}
                >
                  <span className="session-group-title" data-testid="session-group-title">
                    {t(SESSION_GROUP_TITLES[group])}
                  </span>
                  <ul className="session-group-items">
                    {groupedSessions.map((session) => (
                      <li key={session.id} className="session-row">
                        {renamingSessionId === session.id ? (
                          <div className="session-rename-form" data-testid="session-rename-form">
                            <input
                              data-testid="session-rename-input"
                              aria-label={t("session.new_session_title")}
                              value={renameDraft}
                              autoFocus
                              onChange={(event) => setRenameDraft(event.target.value)}
                              onKeyDown={(event) => {
                                if (event.key === "Enter") {
                                  event.preventDefault();
                                  void submitRename();
                                }
                                if (event.key === "Escape") {
                                  setRenamingSessionId(null);
                                }
                              }}
                            />
                            <button
                              type="button"
                              data-testid="session-rename-save"
                              disabled={renameBusy}
                              onClick={() => void submitRename()}
                            >
                              {t("app.action.save")}
                            </button>
                            <button
                              type="button"
                              data-testid="session-rename-cancel"
                              onClick={() => setRenamingSessionId(null)}
                            >
                              {t("app.action.cancel")}
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            data-testid="session-item"
                            data-session-id={session.id}
                            data-active={String(session.id === activeSessionId)}
                            data-status={session.status}
                            className={
                              session.id === activeSessionId ? "session-item active" : "session-item"
                            }
                            onClick={() => openSessionView(session.id)}
                          >
                            <span className="session-item-title">
                              {session.session_type === "single_bot" ? (
                                <span
                                  className="session-type-prefix"
                                  data-testid="session-bot-badge"
                                  title={session.bot_name ?? session.preset_name ?? "Bot"}
                                >
                                  ◆{" "}
                                </span>
                              ) : null}
                              {session.title}
                            </span>
                            <span className="session-item-status" data-testid="session-item-status">
                              {t(SESSION_STATUS_LABELS[session.status])}
                            </span>
                            {session.model ? (
                              <span className="session-item-model" data-testid="session-item-model">
                                {session.model}
                              </span>
                            ) : null}
                            {session.bot_degraded ? (
                              <span
                                className="session-item-model"
                                data-testid="session-bot-degraded"
                              >
                                {t("bots.degraded_badge")}
                              </span>
                            ) : null}
                          </button>
                        )}
                        <div className="session-item-actions">
                          <button
                            type="button"
                            data-testid="session-rename"
                            data-session-id={session.id}
                            onClick={() => {
                              setDeletingSessionId(null);
                              setRenamingSessionId(session.id);
                              setRenameDraft(session.title);
                            }}
                          >
                            {t("app.action.rename")}
                          </button>
                          <button
                            type="button"
                            data-testid="session-delete"
                            data-session-id={session.id}
                            data-has-children={String(session.has_children ?? false)}
                            disabled={session.has_children === true}
                            title={
                              session.has_children
                                ? t("session.delete_child_sessions_first")
                                : undefined
                            }
                            onClick={() => {
                              setRenamingSessionId(null);
                              setDeletingSessionId(session.id);
                            }}
                          >
                            {t("app.action.delete")}
                          </button>
                        </div>
                        {deletingSessionId === session.id ? (
                          <div
                            className="session-delete-confirm-box"
                            data-testid="session-delete-confirm-box"
                          >
                            <span className="session-delete-warning">
                              {t("session.deletion_cannot_be_undone_messages")}
                            </span>
                            <button
                              type="button"
                              data-testid="session-delete-confirm"
                              disabled={deleteBusy}
                              onClick={() => void confirmDelete()}
                            >
                              {t("app.action.confirm_delete")}
                            </button>
                            <button
                              type="button"
                              data-testid="session-delete-cancel"
                              onClick={() => setDeletingSessionId(null)}
                            >
                              {t("app.action.cancel")}
                            </button>
                          </div>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                </li>
              ))}
              {sessions.length === 0 ? (
                <li className="session-empty" data-testid="session-list-empty">
                  {t("session.no_sessions")}
                </li>
              ) : null}
            </ul>
          )}

          {/* 设计 v1.1 §7.1：工作流锚点/节点子会话从普通列表隔离，按工作流折叠、再按运行展开。 */}
          <section className="workflow-session-section" data-testid="workflow-session-section">
            <button
              type="button"
              className="workflow-session-toggle"
              data-testid="workflow-session-toggle"
              aria-expanded={workflowTreeOpen}
              onClick={() => void toggleWorkflowTree()}
            >
              <span>{t("session.workflow_sessions_title")}</span>
              <span className="workflow-session-toggle-icon" aria-hidden="true">
                {workflowTreeOpen ? "▾" : "▸"}
              </span>
            </button>
            {workflowTreeOpen ? (
              <div className="workflow-session-tree" data-testid="workflow-session-tree">
                {workflowTreeLoading ? (
                  <p className="workflow-session-muted" data-testid="workflow-sessions-loading">
                    {t("session.workflow_sessions_loading")}
                  </p>
                ) : null}
                {workflowTreeError ? (
                  <p
                    className="workflow-session-error"
                    data-testid="workflow-sessions-error"
                    role="alert"
                  >
                    {t("session.workflow_load_failed", { p0: workflowTreeError })}
                  </p>
                ) : null}
                {!workflowTreeLoading && !workflowTreeError && workflowSessionGroups.length === 0 ? (
                  <p className="workflow-session-muted" data-testid="workflow-sessions-empty">
                    {t("session.workflow_sessions_empty")}
                  </p>
                ) : null}
                {workflowSessionGroups.map((workflow) => {
                  const expanded = expandedWorkflows.has(workflow.workflowId);
                  return (
                    <div
                      key={workflow.workflowId}
                      className="workflow-session-group"
                      data-testid="workflow-session-group"
                      data-workflow-id={workflow.workflowId}
                    >
                      <button
                        type="button"
                        className="workflow-session-group-toggle"
                        data-testid="workflow-session-group-toggle"
                        aria-expanded={expanded}
                        onClick={() => toggleWorkflowGroup(workflow.workflowId)}
                      >
                        <span>{t("session.workflow_group_label", { p0: workflow.workflowId })}</span>
                        <span className="workflow-session-count">{workflow.runs.length}</span>
                      </button>
                      {expanded ? (
                        <div className="workflow-session-runs" data-testid="workflow-session-runs">
                          {workflow.runs.map((run) => (
                            <div
                              key={run.runId}
                              className="workflow-session-run"
                              data-testid="workflow-run-group"
                              data-run-id={run.runId}
                            >
                              <span className="workflow-run-label">
                                {t("session.workflow_run_label", { p0: run.runId })}
                              </span>
                              <ul className="workflow-run-items">
                                {run.sessions.map((session) => (
                                  <li key={session.id}>
                                    <button
                                      type="button"
                                      className={
                                        session.id === activeSessionId
                                          ? "workflow-session-item active"
                                          : "workflow-session-item"
                                      }
                                      data-testid="workflow-session-item"
                                      data-session-id={session.id}
                                      aria-label={t("session.workflow_open_session_aria", {
                                        p0: session.title,
                                      })}
                                      onClick={() => openWorkflowSession(session)}
                                    >
                                      {session.title}
                                    </button>
                                  </li>
                                ))}
                              </ul>
                            </div>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            ) : null}
          </section>

          <div
            className={createOpen ? "session-create" : "session-create collapsed"}
            data-testid="session-create-form"
            data-open={String(createOpen)}
          >
            <p className="session-create-title">
              {t("session.new_session_config")}
            </p>
            <p className="session-create-hint">{t("session.title_auto_hint")}</p>
            <p className="session-create-runtime">{t("app.label.agent")}</p>
            <select
              data-testid="session-runtime-select"
              aria-label={t("app.label.agent")}
              value={autoRoute ? "__auto__" : selectedRuntime}
              onChange={(event) => {
                const value = event.target.value;
                if (value === "__auto__") {
                  setAutoRoute(true);
                  setSelectedRuntime("");
                  return;
                }
                setAutoRoute(false);
                setSelectedRuntime(value);
              }}
            >
              <option value="__auto__">{t("session.automatic_routing")}</option>
              <option value="">{t("session.select_agent")}</option>
              {runtimes.map((runtime) => (
                <option key={runtime.id} value={runtime.id} disabled={runtime.status === "disabled"}>
                  {runtime.name}
                </option>
              ))}
            </select>
            <p className="session-create-runtime">{t("session.thinking_depth")}</p>
            <select
              data-testid="session-thinking-depth"
              aria-label={t("session.thinking_depth")}
              value={thinkingDepth}
              disabled={!createThinkingSupported}
              title={createThinkingSupported ? undefined : t(THINKING_DEPTH_UNSUPPORTED_HINT)}
              onChange={(event) => setThinkingDepth(Number(event.target.value))}
            >
              {THINKING_DEPTH_TICKS.map((value) => (
                <option key={value} value={value}>
                  {t(THINKING_DEPTH_LABELS[value] ?? "session.high")}
                </option>
              ))}
            </select>
            {createRequiresProvider ? (
              <>
                <p className="session-create-runtime">{t("session.provider")}</p>
                <select
                  data-testid="session-provider-select"
                  data-context="create"
                  data-provider-id={selectedProviderId ?? ""}
                  data-disabled={String(availableCreateProviders.length === 0)}
                  data-invalid={String(
                    selectedProviderId !== null &&
                      !availableCreateProviders.some(
                        (provider) => provider.id === selectedProviderId,
                      ),
                  )}
                  aria-label={t("session.provider")}
                  value={selectedProviderId ?? ""}
                  disabled={availableCreateProviders.length === 0}
                  onChange={(event) => onSelectCreateProvider(event.target.value)}
                >
                  <option value="">
                    {availableCreateProviders.length === 0
                      ? t("session.no_available_providers_configure_and")
                      : t("session.select_provider")}
                  </option>
                  {availableCreateProviders.map((provider) => (
                    <option key={provider.id} value={provider.id}>
                      {provider.name}
                    </option>
                  ))}
                </select>
              </>
            ) : null}
            {createProviderMissing ? (
              <p
                className="provider-required-notice"
                data-testid="provider-required-notice"
                data-state="missing"
                data-field="provider"
                role="status"
              >
                {t("session.select_a_provider")}
              </p>
            ) : createModelMissing ? (
              <p
                className="provider-required-notice"
                data-testid="provider-required-notice"
                data-state="missing"
                data-field="model"
                role="status"
              >
                {t("session.select_a_model")}
              </p>
            ) : null}
            {!createRequiresProvider && selectedRuntime === "grok-build" ? (
              <GrokModelPicker
                ipc={ipc}
                workspaceId={createWorkspaceId}
                value={modelDraft}
                onChange={(modelId) => {
                  setSelectedModelId(modelId.length > 0 ? modelId : null);
                  setModelDraft(modelId);
                }}
              />
            ) : null}
            <p className="session-create-runtime">{t("provider.models.model")}</p>
            <input
              type="text"
              data-testid="session-model-input"
              placeholder={createRequiresProvider ? t("session.model_required") : t("session.session_level_model_optional_overrides")}
              value={modelDraft}
              onChange={(event) => onModelDraftChange(event.target.value)}
            />
            {/* M7-09/ADR-026：新建会话入口可选预设（合成提示词由核心按
                「预设块 → 工作区约定块」完成；失败不阻断会话创建以外的路径）。 */}
            <p className="session-create-runtime">{t("app.common.agent_presets")}</p>
            <select
              data-testid="session-preset-select"
              aria-label={t("app.common.agent_presets")}
              value={activePresetId ?? ""}
              onChange={(event) =>
                onActivePresetChange?.(event.target.value === "" ? null : event.target.value)
              }
            >
              <option value="">{t("session.no_preset")}</option>
              {presets.map((preset) => (
                <option key={preset.id} value={preset.id}>
                  {preset.is_builtin ? t("session.built_in", { p0: preset.name }) : preset.name}
                </option>
              ))}
            </select>
            {/* ADR-047：单 Bot 会话入口（会话内锁定 Bot；与预设互斥）。 */}
            <p className="session-create-runtime">{t("bots.select_for_session")}</p>
            <select
              data-testid="session-bot-select"
              aria-label={t("bots.select_for_session")}
              value={selectedBotId ?? ""}
              onChange={(event) => {
                const value = event.target.value === "" ? null : event.target.value;
                setSelectedBotId(value);
                if (value) {
                  onActivePresetChange?.(null);
                }
              }}
            >
              <option value="">{t("bots.no_bot")}</option>
              {effectiveBots
                .filter((bot) => bot.availability.available)
                .map((bot) => (
                  <option key={bot.id} value={bot.id}>
                    {bot.is_builtin ? t("session.built_in", { p0: bot.name }) : bot.name}
                  </option>
                ))}
            </select>
            {selectedBotId ? (
              <p className="settings-note" data-testid="session-bot-lock">
                {t("bots.session_locked_hint")}
              </p>
            ) : null}
            <button
              type="button"
              data-testid="session-create-submit"
              disabled={writesBlocked || createProviderMissing || createModelMissing}
              onClick={() => void onCreateSession()}
            >
              {t("session.new_session_2")}
            </button>
          </div>
            </div>
          </div>

          {statusSlot ? <div className="side-status">{statusSlot}</div> : null}

          <div className="user-area">
            <button
              type="button"
              className="user-btn"
              data-testid="user-menu-toggle"
              aria-expanded={userMenuOpen}
              onClick={() => setUserMenuOpen((open) => !open)}
            >
              <span className="avatar">{t("session.use")}</span>
              <span className="nm">{t("session.user")}</span>
              <svg className="ge" viewBox="0 0 24 24" aria-hidden="true">
                <circle cx="5" cy="12" r="1.45" />
                <circle cx="12" cy="12" r="1.45" />
                <circle cx="19" cy="12" r="1.45" />
              </svg>
            </button>
            <div
              id="aether-user-menu"
              className={userMenuOpen ? "user-menu show" : "user-menu"}
              data-testid="user-menu"
            >
              {onOpenSettings ? (
                <button
                  type="button"
                  data-testid="settings-open"
                  onClick={() => {
                    setUserMenuOpen(false);
                    onOpenSettings(heroWorkspaceId);
                  }}
                >
                  <UserMenuIcon name="settings" />
                  <span>{t("session.settings")}</span>
                </button>
              ) : null}
              {onOpenBackup ? (
                <button
                  type="button"
                  data-testid="backup-open"
                  onClick={() => {
                    setUserMenuOpen(false);
                    onOpenBackup();
                  }}
                >
                  <UserMenuIcon name="backup" />
                  <span>{t("session.backup_restore")}</span>
                </button>
              ) : null}
              {onOpenDiagnostics ? (
                <button
                  type="button"
                  data-testid="diagnostics-open"
                  onClick={() => {
                    setUserMenuOpen(false);
                    onOpenDiagnostics();
                  }}
                >
                  <UserMenuIcon name="diagnostics" />
                  <span>{t("session.diagnostics")}</span>
                </button>
              ) : null}
              {onOpenAudit ? (
                <button
                  type="button"
                  data-testid="audit-open"
                  onClick={() => {
                    setUserMenuOpen(false);
                    onOpenAudit();
                  }}
                >
                  <UserMenuIcon name="audit" />
                  <span>{t("session.audit")}</span>
                </button>
              ) : null}
              {onOpenAbout ? (
                <button
                  type="button"
                  data-testid="about-open"
                  onClick={() => {
                    setUserMenuOpen(false);
                    onOpenAbout();
                  }}
                >
                  <UserMenuIcon name="about" />
                  <span>{t("session.about")}</span>
                </button>
              ) : null}
              {appVersion || protocolVersion || dataDir ? (
                <>
                  <hr />
                  <div className="user-meta">
                    {appVersion ? (
                      <span data-testid="app-version">{t("app.common.version")} {appVersion}</span>
                    ) : null}
                    {protocolVersion ? (
                      <span data-testid="protocol-version">
                        {t("app.common.wire_protocol_v")}{protocolVersion.major}.{protocolVersion.minor}
                      </span>
                    ) : null}
                    {dataDir ? (
                      <span data-testid="app-data-dir" title={dataDir}>
                        {t("app.common.data_directory")}{dataDir}
                      </span>
                    ) : null}
                  </div>
                </>
              ) : null}
            </div>
          </div>
        </div>
      </aside>

      {/* 左栏右缘拖拽手柄：调整侧栏宽度（200–480px；双击复位）。 */}
      <div
        className="side-resizer"
        role="separator"
        aria-orientation="vertical"
        aria-label={t("session.resize_sidebar")}
        aria-controls="aether-sidebar"
        aria-valuemin={SIDEBAR_WIDTH_MIN}
        aria-valuemax={SIDEBAR_WIDTH_MAX}
        aria-valuenow={sidebarResize.width}
        aria-hidden={sideCollapsed}
        title={t("session.resize_sidebar_hint")}
        tabIndex={sideCollapsed ? -1 : 0}
        onPointerDown={sidebarResize.onPointerDown}
        onPointerMove={sidebarResize.onPointerMove}
        onPointerUp={sidebarResize.onPointerUp}
        onPointerCancel={sidebarResize.onPointerCancel}
        onLostPointerCapture={sidebarResize.onLostPointerCapture}
        onKeyDown={sidebarResize.onKeyDown}
        onDoubleClick={sidebarResize.reset}
      />

      {sideCollapsed ? (
        <button
          type="button"
          className="side-reopen show"
          title={t("session.expand_sidebar")}
          aria-label={t("session.expand_sidebar")}
          data-testid="side-reopen"
          onClick={() => setSideCollapsed(false)}
        >
          <svg viewBox="0 0 24 24">
            <rect x="3" y="4" width="18" height="16" rx="2" />
            <path d="M9 4v16" />
          </svg>
        </button>
      ) : null}

      {tasksOpen && taskBoardSlot ? (
        <div className="task-board-host" data-testid="task-board-host">
          {taskBoardSlot}
        </div>
      ) : (
        <>
      {/* ===== 中栏（原型 .center：会话头 / 标签 / 消息流 / 输入区） ===== */}
      <div className="center">
        <TopBar
          session={activeSession}
          runId={projection.activeRunId}
          runStatusText={runStatusText}
          idleState={idleState}
          idleStateCode={activeRunView?.errorCode}
          answerComplete={answerComplete}
          interruptible={interruptible}
          onInterrupt={onInterrupt}
          lastAck={lastAck}
          runtimes={runtimes}
          pendingCount={pendingPermissionCount}
          onExportSession={activeSession ? () => void onExportSession() : undefined}
          exportBusy={exportBusy}
          exportResult={exportResult?.result ?? null}
          // M7-03/ADR-017：暂停/恢复（锚点 `session-pause-toggle`；有会话时渲染）。
          pauseSupported={pauseSupported}
          pauseDisabled={pauseDisabled}
          onTogglePause={activeSession ? () => void onTogglePause() : undefined}
          pauseBusy={pauseBusy}
          approvalSlot={approvalSlot}
        />
        {/* M7-04：标签页（UI-01 完整；锚点 `workbench-tabs` / `session-tab` /
            `session-tab-badge` / `session-tab-close` / `split-toggle`）。 */}
        <WorkbenchTabs
          sessions={tabSessions}
          activeSessionId={activeSessionId}
          splitSessionId={splitSession?.id ?? null}
          onActivate={onActivateTab}
          onClose={onCloseTab}
          onToggleSplit={onToggleSplit}
          splitEnabled={splitEnabled}
        />

        {mode === "bot" ? (
          <div className="bot-board-layout" data-testid="bot-board-layout">
            <aside
              className="bot-board-column"
              data-testid="bot-board-column"
              aria-label={t("bot_board.sidebar_title")}
            >
              <BotSidebarList
                bots={effectiveBots}
                sessions={botBoardSessions}
                selectedBotId={activeBotBoardId}
                onSelectBot={(botId) => setBotBoardSelectedId(botId)}
                onCreateBot={() => setBotDialog({ mode: "create" })}
                onImportBot={() => setBotDialog({ mode: "import" })}
              />
            </aside>
            <BotProcessPanel
              bot={activeBoardBot}
              bots={effectiveBots}
              sessions={botBoardSessions}
              store={store}
              ipc={ipc}
              onOpenSession={(sessionId) => {
                setMode("agent");
                openSessionView(sessionId);
              }}
              onEditBot={(botId) => setBotDialog({ mode: "edit", botId })}
            />
          </div>
        ) : null}

        {botDialog ? (
          <BotDialog
            key={botDialog.mode === "edit" ? `edit-${botDialog.botId}` : botDialog.mode}
            state={botDialog}
            bot={
              botDialog.mode === "edit"
                ? effectiveBots.find((candidate) => candidate.id === botDialog.botId) ?? null
                : null
            }
            ipc={botsIpcProp}
            sshServersIpc={sshServersIpcProp}
            onClose={handleBotDialogClose}
            onDone={handleBotDialogDone}
          />
        ) : null}

        <div className="workbench-main-pair" data-split={String(splitSession !== null)}>
          <div
            className="workbench-main"
            data-testid="pane-primary"
            data-session-id={activeSessionId ?? ""}
            data-new-session={String(isNewSessionHero)}
          >
          {!activeSession ? (
            <p className="workbench-hint" data-testid="no-session-hint">
              {t("session.select_or_create_a_session")}
            </p>
          ) : null}

          {/* ADR-028：仅在供应商/模型需要补选或失效时才在会话区展示配置行；
              正常会话不重复展示供应商与模型（对齐原型/DeepSeek Harness 对话区）。 */}
          {activeSession &&
          activeRequiresProvider &&
          (activeProviderState !== "active" ||
            activeModelState !== "active" ||
            !activeSession.provider_id) ? (
            <div className="session-provider-bar">
              <span
                data-testid="session-provider-current"
                data-provider-id={activeSession.provider_id ?? ""}
                data-state={
                  activeProviderState === "invalid"
                    ? "readonly"
                    : activeProviderState === "active"
                      ? "active"
                      : "invalid"
                }
                data-model-state={activeModelState}
              >
                {t("session.provider_2")}{activeSession.provider_name ?? activeSession.provider_id ?? t("session.not_selected")} {t("session.model")}
                {activeSession.model ?? t("session.not_selected")}
              </span>
              {activeProviderState === "invalid" ? (
                <p
                  className="session-provider-readonly"
                  data-testid="session-provider-readonly"
                  data-reason={
                    activeSession.provider_id
                      ? activeSession.provider_name
                        ? "provider_disabled"
                        : "provider_deleted"
                      : "provider_missing"
                  }
                  role="alert"
                >
                  {t("session.provider_disabled_deleted_the_current_2")}
                </p>
              ) : null}
              {activeProviderState !== "invalid" && !activeSession.provider_id ? (
                <>
                  <select
                    data-testid="session-provider-select"
                    data-context="reselect"
                    data-provider-id={reselectProviderId ?? ""}
                    data-busy={selectionRunInFlight ? "run_in_flight" : undefined}
                    data-disabled={String(selectionRunInFlight)}
                    aria-label={t("session.reselect_provider")}
                    value={reselectProviderId ?? ""}
                    disabled={selectionRunInFlight || reselectOptions.length === 0}
                    onChange={(event) => onSelectReselectProvider(event.target.value)}
                  >
                    <option value="">
                      {reselectOptions.length === 0 ? t("session.no_available_providers") : t("session.reselect_provider")}
                    </option>
                    {reselectOptions.map((provider) => (
                      <option key={provider.id} value={provider.id}>
                        {provider.name}
                      </option>
                    ))}
                  </select>
                  {!reselectProviderId ? (
                    <p
                      className="provider-required-notice"
                      data-testid="provider-required-notice"
                      data-state="missing"
                      data-field="provider"
                      role="status"
                    >
                      {t("session.select_a_provider")}
                    </p>
                  ) : null}
                </>
              ) : null}
              {activeProviderState !== "invalid" &&
              activeSession.provider_id &&
              activeModelState !== "active" ? (
                <>
                  <select
                    data-testid="session-model-reselect"
                    data-model-state={activeModelState}
                    data-busy={selectionRunInFlight ? "run_in_flight" : undefined}
                    aria-label={t("session.reselect_model")}
                    value={reselectModelId ?? ""}
                    disabled={selectionRunInFlight || activeProviderModels.length === 0}
                    onChange={(event) => setReselectModelId(event.target.value || null)}
                  >
                    <option value="">
                      {activeProviderModels.length === 0 ? t("session.no_available_models") : t("session.reselect_model")}
                    </option>
                    {activeProviderModels.map((model) => (
                      <option key={model.id} value={model.model_id}>
                        {model.display_name}
                      </option>
                    ))}
                  </select>
                  {!reselectModelId ? (
                    <p
                      className="provider-required-notice"
                      data-testid="provider-required-notice"
                      data-state="missing"
                      data-field="model"
                      role="status"
                    >
                      {t("session.select_a_model")}
                    </p>
                  ) : null}
                </>
              ) : null}
              {selectionRunInFlight &&
              !activeSession.provider_id &&
              reselectProviderId ? (
                <p className="provider-required-notice" data-state="invalid" data-field="provider">
                  {t("session.the_current_task_is_still")}
                </p>
              ) : null}
            </div>
          ) : null}

          {activeSessionId ? (
            <>
              <HistoryOverflowNotice
                store={store}
                sessionId={activeSessionId}
                onReload={() => {
                  void loadMessages(activeSessionId);
                }}
              />
              <SubagentPanel
                parentSessionId={activeSessionId}
                store={store}
                onOpenChild={(childId) => void onOpenSubagentChild(childId)}
              />
            </>
          ) : null}

          <div className="msgs message-stream" data-testid="message-stream">
            <VirtualList
              items={projection.bubbles}
              itemHeight={streamItemHeight}
              height={streamHeight}
              resetKey={activeSessionId ?? NO_SESSION}
              testId="message-list"
              className="message-list"
              itemKey={(bubble) => bubble.key}
              renderItem={(bubble) => {
                // M3-06：失败/中断的 run 提供重试（仅终态 run 可重试；降级期禁用）。
                const runView = bubble.runId ? runViews.get(bubble.runId) : undefined;
                const retryable =
                  bubble.role === "assistant" &&
                  (runView?.status === "failed" || runView?.status === "cancelled");
                const interruptedByDegraded =
                  runView?.status === "cancelled" &&
                  runView.cancelReason === "persist_degraded";
                // 失败原因（适配器 run.failed.message；如 Claude `api_error` 的
                // api_error_status / 服务端返回详情）。展示截断文本，完整内容见 title。
                const providerErrorKind = classifyProviderError({
                  code: runView?.errorCode,
                  message: runView?.errorMessage,
                });
                const providerErrorText = providerErrorKind
                  ? t(`error.provider_kind.${providerErrorKind}.message`)
                  : "";
                const errorDetail = runView?.errorMessage?.replace(/\s+/g, " ").trim() ?? "";
                const errorDetailShort =
                  providerErrorText ||
                  (errorDetail.length > 160 ? `${errorDetail.slice(0, 160)}…` : errorDetail);
                return (
                  <article
                    className={`message-bubble message-${bubble.role}`}
                    data-testid="message-bubble"
                    data-role={bubble.role}
                    data-streaming={String(bubble.streaming)}
                    data-run-id={bubble.runId ?? ""}
                    data-key={bubble.key}
                    data-reasoning-state={
                      bubble.reasoning
                        ? bubble.reasoning.fidelity === "omitted"
                          ? "unavailable"
                          : "collapsed"
                        : ""
                    }
                    data-reasoning-fidelity={bubble.reasoning?.fidelity ?? ""}
                  >
                    <span className="message-role">
                      {bubble.role === "user" ? t("app.common.you") : t("app.common.assistant")}
                    </span>
                    {bubble.reasoning ? <ReasoningBlock reasoning={bubble.reasoning} /> : null}
                    <div className="message-content">
                      {bubble.role === "user" ? (
                        // 用户输入按纯文本渲染（不解释 Markdown；预格式保留换行）。
                        <span className="message-plain">{bubble.text}</span>
                      ) : (
                        <Markdown text={bubble.text} />
                      )}
                    </div>
                    {bubble.attachments && bubble.attachments.length > 0 ? (
                      <div className="message-attachments" data-kind="image">
                        {bubble.attachments.map((part) => {
                          const sha = attachmentIndex[part.attachment_id];
                          if (!sha) {
                            return null;
                          }
                          return (
                            <img
                              key={part.attachment_id}
                              className="message-attachment-thumb"
                              src={attachmentThumbUrl(sha)}
                              alt={part.mime}
                              loading="lazy"
                            />
                          );
                        })}
                      </div>
                    ) : null}
                    {bubble.role === "user" ? (
                      <span className="message-meta">{t("session.sent")}</span>
                    ) : null}
                    {bubble.streaming ? (
                      <span
                        className="message-streaming"
                        data-testid="streaming-indicator"
                        data-state={bubble.text.length === 0 ? "thinking" : "generating"}
                      >
                        {t(
                          bubble.text.length === 0
                            ? "app.common.thinking"
                            : "app.common.generating",
                        )}
                      </span>
                    ) : null}
                    {retryable && bubble.runId ? (
                      <div
                        className="message-run-actions"
                        data-testid="run-actions"
                        data-run-id={bubble.runId}
                      >
                        <span
                          className="run-outcome"
                          data-testid="run-outcome"
                          data-status={runView?.status}
                          data-code={runView?.errorCode ?? ""}
                          data-provider-kind={providerErrorKind ?? ""}
                          title={errorDetail.length > 0 ? errorDetail : undefined}
                        >
                          {runView?.status === "failed"
                            ? t("session.run_failed", { p0: runView.errorCode ?? "run_failed", p1: errorDetailShort ? ` · ${errorDetailShort}` : "" })
                            : interruptedByDegraded
                              ? t("session.interrupted_storage_degraded")
                              : t("session.interrupted")}
                        </span>
                        <button
                          type="button"
                          data-testid="run-retry"
                          data-run-id={bubble.runId}
                          // M7-03/ADR-017：paused 态 `run_retry` 被拒（session_paused）→ 入口禁用。
                          disabled={
                            writesBlocked ||
                            retryingRunId !== null ||
                            activeSession?.status === "paused" ||
                            (activeRequiresProvider &&
                              (activeProviderState === "invalid" ||
                                activeModelState !== "active"))
                          }
                          onClick={() => void onRetryRun(bubble.runId as string)}
                        >
                          {t("app.action.retry")}
                        </button>
                      </div>
                    ) : null}
                    {retryError && retryError.runId === bubble.runId ? (
                      <p
                        className="run-retry-error"
                        role="alert"
                        data-error="attachment_replay"
                        data-code={retryError.aetherCode}
                        data-business-code={retryError.businessCode}
                      >
                        {retryError.message}
                      </p>
                    ) : null}
                  </article>
                );
              }}
            />
            {projection.bubbles.length === 0 ? (
              <p className="stream-empty" data-testid="message-stream-empty">
                {t("app.common.no_messages")}
              </p>
            ) : null}
          </div>

          {projection.toolCalls.length > 0 ? (
            <ul className="tool-calls" data-testid="tool-calls">
              {projection.toolCalls.map((tool) => (
                <ToolCallCard
                  key={tool.id}
                  tool={tool}
                  artifactIds={sessionArtifactIds}
                />
              ))}
            </ul>
          ) : null}

          {backpressureScope ? (
            <p
              className="storage-backpressure-notice"
              data-testid="storage-backpressure-notice"
              data-scope={backpressureScope}
              role="status"
            >
              {backpressureScope === "run"
                ? t("session.storage_write_queue_high_water")
                : t("session.adapter_is_isolated_by_backpressure", { p0: isolatedRuntime?.id ?? "" })}
            </p>
          ) : null}

          {exportResult ? (
            <p
              className="session-export-result"
              data-testid="session-export-result"
              data-result={exportResult.result}
              role={exportResult.result === "failed" ? "alert" : "status"}
            >
              {exportResult.message}
            </p>
          ) : null}

          {/* M7-02/ADR-022 + M10-07/ADR-037：闸门排队位置与等待原因（最近发送 ack 的
              `queue` 快照；run 派发（`run.started`）后隐藏）。`data-position` /
              `data-limit` / `data-wait-reason` 供断言。 */}
          {queueNotice ? (
            <p
              className="queue-position"
              data-testid="queue-position"
              data-position={queueNotice.position}
              data-limit={queueNotice.limit}
              data-wait-reason="concurrency_gate"
              role="status"
            >
              {t("session.queued_position")} {queueNotice.position} {t("session.concurrency_limit")} {queueNotice.limit}{t("app.punct.close_paren")}
              {" · "}
              {t("session.queue_wait_reason", {
                p0: t("session.wait_reason.concurrency_gate"),
              })}
            </p>
          ) : null}

          {/* M7-03/ADR-017：paused 门禁提示（状态条提示 + 常驻语义声明；UI-UX §5/§2.4）。 */}
          {activeSession?.status === "paused" ? (
            <p className="session-paused-notice" data-testid="paused-notice" role="status">
              {t(PAUSED_STATUS_HINT)}{t("app.punct.semicolon")}{t(PAUSE_SEMANTICS_NOTICE)}
            </p>
          ) : null}

          {/* 原型：权限请求以卡片形式出现在会话流中（常驻挂载以同步 pending 计数）。 */}
          <div
            className="permission-inline"
            data-empty={String(!activeSessionId || pendingPermissionCount === 0)}
          >
            <PermissionPanel
              ipc={permissionIpc}
              sessionId={activeSessionId}
              events={eventsState.events}
              onPendingCount={setPendingPermissionCount}
            />
          </div>

          {/* DSH 新会话首屏：发送第一条消息前只展示品牌、工作区/模式与输入框。 */}
          {isNewSessionHero ? (
            <div className="new-session-hero" data-testid="new-session-hero">
              <div className="new-session-hero-brand">
                <span className="new-session-hero-mark" aria-hidden="true">
                  <svg viewBox="0 0 24 24">
                    <path d="M4 12a8 8 0 1 1 8 8c-1.4 0-2.7-.3-3.8-.9L4 20l1.2-4.1A7.9 7.9 0 0 1 4 12z" />
                    <path d="M8.5 11.2h.01M12 11.2h.01M15.5 11.2h.01" />
                  </svg>
                </span>
                <h1>{t("session.hero.title")}</h1>
                <span className="new-session-hero-badge">
                  {t("session.hero.preview_badge")}
                </span>
              </div>
              <div className="new-session-hero-meta">
                <div className="new-session-workspace-picker">
                  <button
                    type="button"
                    className="new-session-hero-meta-item hero-meta-button"
                    data-testid="new-session-workspace-picker"
                    aria-expanded={heroWorkspaceMenuOpen}
                    disabled={heroWorkspaceBusy}
                    onClick={(event) => {
                      event.stopPropagation();
                      if (!heroWorkspaceMenuOpen) {
                        setHeroWorkspacesVersion((value) => value + 1);
                      }
                      setHeroWorkspaceMenuOpen((open) => !open);
                    }}
                  >
                    <svg viewBox="0 0 16 16" aria-hidden="true">
                      <path d="M1.8 3.8h4l1.3 1.4h7.1v7H1.8v-8.4z" />
                    </svg>
                    <span>{heroWorkspaceLabel}</span>
                    <span
                      className="workspace-transport-badge workspace-option-badge"
                      data-testid="hero-workspace-badge"
                      data-transport={heroWorkspaceBadge === t("workspace.local_badge") ? "local" : "ssh"}
                    >
                      {heroWorkspaceBadge}
                    </span>
                    <svg viewBox="0 0 16 16" aria-hidden="true" className="hero-chevron">
                      <path d={heroWorkspaceMenuOpen ? "M4 10l4-4 4 4" : "M4 6l4 4 4-4"} />
                    </svg>
                  </button>
                  {heroWorkspaceMenuOpen ? (
                    <div
                      className="new-session-workspace-menu"
                      data-testid="new-session-workspace-menu"
                      onClick={(event) => event.stopPropagation()}
                    >
                      <div className="new-session-workspace-head">
                        {t("session.hero.choose_workspace")}
                      </div>
                      {heroWorkspaceId ? null : (
                        <button
                          type="button"
                          className="new-session-workspace-option on"
                          aria-pressed="true"
                          onClick={() => setHeroWorkspaceMenuOpen(false)}
                        >
                          <span className="nm">{t(DEFAULT_WORKSPACE_LABEL_KEY)}</span>
                          <span
                            className="workspace-transport-badge workspace-option-badge"
                            data-transport="local"
                          >
                            {t("workspace.local_badge")}
                          </span>
                          <span className="ck">✓</span>
                        </button>
                      )}
                      {heroWorkspaces.map((workspace) => {
                        const current =
                          workspace.workspace_id === heroWorkspaceId;
                        const sshEndpoint =
                          workspace.transport === "ssh" && workspace.ssh_host
                            ? `${workspace.ssh_username ?? ""}@${workspace.ssh_host}${
                                 workspace.ssh_port && workspace.ssh_port !== 22
                                   ? `:${workspace.ssh_port}`
                                   : ""
                              }`
                            : null;
                        const badgeLabel =
                          sshEndpoint ?? t("workspace.local_badge");
                        return (
                          <button
                            key={workspace.workspace_id}
                            type="button"
                            className={
                              current
                                ? "new-session-workspace-option on"
                                : "new-session-workspace-option"
                            }
                            data-transport={workspace.transport ?? "local"}
                            aria-pressed={current}
                            disabled={heroWorkspaceBusy}
                            onClick={() => void onSelectHeroWorkspace(workspace)}
                          >
                            <span className="nm">{workspace.name}</span>
                            <span
                              className="workspace-transport-badge workspace-option-badge"
                              data-transport={sshEndpoint ? "ssh" : "local"}
                            >
                              {badgeLabel}
                            </span>
                            <span className="path" title={workspace.root_path}>
                              {workspace.root_path}
                            </span>
                            {current ? <span className="ck">✓</span> : null}
                          </button>
                        );
                      })}
                      {heroWorkspaces.length === 0 && heroWorkspaceId ? (
                        <p className="new-session-workspace-empty">
                          {t("session.hero.no_other_workspaces")}
                        </p>
                      ) : null}
                    </div>
                  ) : null}
                </div>
                <button
                  type="button"
                  className="new-session-hero-meta-item hero-meta-disabled"
                  data-tooltip={t("session.hero.mode_unavailable")}
                  title={t("session.hero.mode_unavailable")}
                  aria-disabled="true"
                  onClick={(event) => event.preventDefault()}
                >
                  <svg viewBox="0 0 16 16" aria-hidden="true">
                    <circle cx="8" cy="8" r="5.5" />
                    <path d="M8 2.5v11M2.5 8h11" />
                  </svg>
                  <span>{t("session.hero.standard_mode")}</span>
                  <svg viewBox="0 0 16 16" aria-hidden="true" className="hero-chevron">
                    <path d="M4 6l4 4 4-4" />
                  </svg>
                </button>
              </div>
            </div>
          ) : null}

          <div className="input-area">
          <div
            className="composer input-box"
            data-testid="composer"
            data-session-active={String(activeSessionId !== null)}
            ref={composerRef}
            onDragOver={onComposerDragOver}
            onDrop={onComposerDrop}
          >
            {/* M10-05/ADR-035：附件条（只展示缩略图；renderer 不解码原图）。
                能力门：运行时未声明 `multimodal` → 入口置灰 + 原因（不静默丢弃）。
                无会话时整条隐藏：入口本就不可用，不以「能力缺失」误导用户。 */}
            {activeSessionId === null ? null : (
            <div
              className="composer-attachments"
              data-testid="attachment-picker"
              data-count={pendingAttachments.length}
              data-enabled={String(attachmentEntryEnabled)}
              data-warning={
                multimodalWarning ? MULTIMODAL_MODEL_UNVERIFIED : undefined
              }
            >
              {pendingAttachments.length === 0 ? (
                <span className="composer-attachments-hint">
                  {attachmentEntryEnabled
                    ? t("session.attachments_drag_paste_images_or")
                    : t("session.the_current_runtime_does_not_4")}
                </span>
              ) : (
                <ul className="composer-attachment-list">
                  {pendingAttachments.map((item) => (
                    <li
                      key={item.key}
                      className="composer-attachment"
                      data-testid="attachment-item"
                      data-attachment-id={
                        item.summary?.attachment_id ?? item.key
                      }
                      data-kind="image"
                      data-state={item.state}
                      data-error-code={item.errorCode}
                    >
                      {item.summary ? (
                        <img
                          data-testid="attachment-preview"
                          className="composer-attachment-thumb"
                          src={attachmentThumbUrl(item.summary.sha256)}
                          alt={attachmentDisplayName(item.sourcePath)}
                          loading="lazy"
                          draggable={false}
                        />
                      ) : (
                        <span
                          className="composer-attachment-placeholder"
                          aria-hidden="true"
                        >
                          {item.state === "failed" ? "!" : "…"}
                        </span>
                      )}
                      <span
                        className="composer-attachment-name"
                        title={attachmentDisplayName(item.sourcePath)}
                      >
                        {attachmentDisplayName(item.sourcePath)}
                      </span>
                      {item.summary ? (
                        <span className="composer-attachment-size">
                          {formatAttachmentBytes(item.summary.size_bytes)}
                        </span>
                      ) : null}
                      {item.state === "failed" ? (
                        <span
                          className="composer-attachment-error"
                          title={attachmentFailureHint(item.errorCode)}
                        >
                          {attachmentFailureHint(item.errorCode)}
                        </span>
                      ) : null}
                      {item.state === "failed" ? (
                        <button
                          type="button"
                          data-action="retry"
                          disabled={sending}
                          onClick={() => retryAttachment(item)}
                        >
                          {t("app.action.retry")}
                        </button>
                      ) : null}
                      <button
                        type="button"
                        data-action="remove"
                        disabled={sending}
                        onClick={() => removeAttachment(item)}
                        aria-label={t("session.remove_attachment", { p0: attachmentDisplayName(item.sourcePath) })}
                      >
                        <svg viewBox="0 0 16 16" aria-hidden="true" className="icon-x">
                          <path d="M4 4l8 8M12 4l-8 8" />
                        </svg>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
            )}
            {/* ADR-047 T4-3：仅单 Bot 会话可能存在 Agent 记忆写入确认；普通助手会话不轮询。 */}
            {activeSessionId &&
            (activeSession?.session_type === "single_bot" || activeSession?.bot_id) ? (
              <MemoryWriteConfirm sessionId={activeSessionId} />
            ) : null}
            {/* M7-06/ADR-024 A-3：随消息附带的文件引用（拖拽 / `@` 入口；锚点
                `file-reference`）。**引用 ≠ 预授权**：Agent 读取仍走 fs.read 权限门。 */}
            <div
              className="composer-references"
              data-testid="file-reference"
              data-count={pendingReferences.length}
            >
              {pendingReferences.length === 0 ? (
                <span className="composer-references-hint">
                  {t("session.references_drag_files_in_or")}
                </span>
              ) : (
                <ul className="composer-reference-list">
                  {pendingReferences.map((reference) => (
                    <li
                      key={reference.path}
                      className="composer-reference-chip"
                      data-testid="file-reference-chip"
                      data-path={reference.path}
                      data-kind={reference.kind}
                    >
                      <span className="composer-reference-name">
                        {reference.path.split(/[\\/]/).pop() ?? reference.path}
                      </span>
                      <button
                        type="button"
                        data-testid="file-reference-remove"
                        data-path={reference.path}
                        disabled={sending}
                        onClick={() => removeReference(reference.path)}
                        aria-label={t("session.remove_reference", { p0: reference.path })}
                      >
                        <svg viewBox="0 0 16 16" aria-hidden="true" className="icon-x">
                          <path d="M4 4l8 8M12 4l-8 8" />
                        </svg>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <textarea
              data-testid="composer-input"
              aria-label={t("session.placeholder_default")}
              placeholder={t("session.placeholder_default")}
              value={draft}
              // M7-03/ADR-017：paused 态发送被拒（session_paused，草稿保留；UI-UX §3.3）。
              disabled={
                writesBlocked ||
                activeSession?.status === "paused" ||
                (!activeSessionId && !isNewSessionHero)
              }
              aria-haspopup="listbox"
              aria-expanded={mentionOpen}
              aria-controls={mentionOpen ? "composer-mention-menu" : undefined}
              aria-activedescendant={
                mentionOpen && mentionItems[mentionIndex]
                  ? `composer-mention-${mentionItems[mentionIndex].key}`
                  : undefined
              }
              onChange={(event) => {
                const next = event.target.value;
                if (draft.length === 0 && next === "@") {
                  openMentionMenu();
                  return;
                }
                setDraft(next);
                if (mentionOpen) {
                  setMentionOpen(false);
                }
              }}
              onPaste={onComposerPaste}
              onKeyDown={(event) => {
                if (mentionOpen && !event.nativeEvent.isComposing) {
                  if (event.key === "ArrowDown") {
                    event.preventDefault();
                    setMentionIndex((current) =>
                      mentionItems.length === 0 ? 0 : (current + 1) % mentionItems.length,
                    );
                    return;
                  }
                  if (event.key === "ArrowUp") {
                    event.preventDefault();
                    setMentionIndex((current) =>
                      mentionItems.length === 0
                        ? 0
                        : (current - 1 + mentionItems.length) % mentionItems.length,
                    );
                    return;
                  }
                  if (event.key === "Home") {
                    event.preventDefault();
                    setMentionIndex(0);
                    return;
                  }
                  if (event.key === "End") {
                    event.preventDefault();
                    setMentionIndex(Math.max(0, mentionItems.length - 1));
                    return;
                  }
                  if (event.key === "Enter" || event.key === "Tab") {
                    event.preventDefault();
                    activateMentionItem(mentionItems[mentionIndex]);
                    return;
                  }
                  if (event.key === "Escape") {
                    event.preventDefault();
                    setMentionOpen(false);
                    return;
                  }
                }
                // DSH：Enter 发送，Shift+Enter 换行，Ctrl/Cmd+Enter 同样发送。
                if (
                  event.key === "Enter" &&
                  !event.shiftKey &&
                  !event.nativeEvent.isComposing
                ) {
                  event.preventDefault();
                  void onSend();
                  return;
                }
                // ADR-047 T4-2：空输入框 `@` 打开提及菜单（文件引用 / Bot）。
                if (event.key === "@" && draft.length === 0 && !event.ctrlKey && !event.metaKey) {
                  event.preventDefault();
                  openMentionMenu();
                  return;
                }
                if (event.key === "Escape") {
                  setMentionOpen(false);
                }
              }}
            />
            {mentionOpen ? (
              <div
                className="composer-mention-menu"
                data-testid="composer-mention-menu"
                id="composer-mention-menu"
                role="listbox"
                aria-label={t("session.mention_menu_title")}
                ref={mentionMenuRef}
              >
                <div className="composer-mention-head" aria-hidden="true">
                  <span>{t("session.mention_menu_title")}</span>
                  <span className="composer-mention-keys">
                    {t("session.mention_menu_keys")}
                  </span>
                </div>
                {mentionItems.map((item, index) => {
                  const active = index === mentionIndex;
                  return (
                    <button
                      key={item.key}
                      id={`composer-mention-${item.key}`}
                      type="button"
                      role="option"
                      aria-selected={active}
                      tabIndex={-1}
                      className={
                        active
                          ? "composer-mention-item active"
                          : "composer-mention-item"
                      }
                      data-testid={item.kind === "file" ? "mention-file" : "mention-bot"}
                      data-bot-id={item.kind === "bot" ? item.bot.id : undefined}
                      data-active={String(active)}
                      onMouseEnter={() => setMentionIndex(index)}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => activateMentionItem(item)}
                    >
                      {item.kind === "file" ? (
                        <span className="composer-mention-icon" aria-hidden="true">
                          @
                        </span>
                      ) : (
                        <BotAvatar
                          bot={item.bot}
                          size="xs"
                          animated={false}
                          state={item.bot.availability.available ? "idle" : "unavailable"}
                        />
                      )}
                      <span className="composer-mention-copy">
                        <span className="composer-mention-title">
                          {item.kind === "file"
                            ? t("session.mention_file")
                            : t("session.mention_bot", { p0: item.bot.name })}
                        </span>
                        {item.kind === "bot" && item.bot.description.trim().length > 0 ? (
                          <span className="composer-mention-meta">
                            {item.bot.description}
                          </span>
                        ) : null}
                      </span>
                      <span className="composer-mention-enter" aria-hidden="true">
                        ↵
                      </span>
                    </button>
                  );
                })}
              </div>
            ) : null}
            <div className="input-bar composer-toolbar">
              {/* M3-10/ADR-010：思考深度 5 档滑块（关闭/低/高/极高/最高，默认高）；
                  运行时未声明 `thinking_depth` 能力时滑块置灰 + tooltip。 */}
              <div className="thinking-control">
                <button
                  type="button"
                  className={thinkingSupported ? "thinking-toggle ic think-on" : "thinking-toggle ic"}
                  data-testid="thinking-toggle"
                  data-value={effectiveThinkingDepth}
                  data-enabled={thinkingSupported}
                  title={thinkingSupported ? t("session.thinking_depth") : t(THINKING_DEPTH_UNSUPPORTED_HINT)}
                  aria-label={t("session.thinking_depth")}
                  aria-expanded={thinkingOpen}
                  onClick={() => setThinkingOpen((open) => !open)}
                >
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M9.5 2A2.5 2.5 0 0112 4.5v15a2.5 2.5 0 01-4.96.44 2.5 2.5 0 01-2.96-3.08 3 3 0 01-.34-5.58 2.5 2.5 0 011.32-4.24 2.5 2.5 0 011.98-3A2.5 2.5 0 019.5 2z" />
                    <path d="M14.5 2A2.5 2.5 0 0012 4.5v15a2.5 2.5 0 004.96.44 2.5 2.5 0 002.96-3.08 3 3 0 00.34-5.58 2.5 2.5 0 00-1.32-4.24 2.5 2.5 0 00-1.98-3A2.5 2.5 0 0014.5 2z" />
                  </svg>
                  <span className="ic-label" data-testid="thinking-current">
                    {t(THINKING_DEPTH_LABELS[effectiveThinkingDepth] ?? 'session.high')}
                  </span>
                </button>
                {!thinkingSupported ? (
                  <p
                    className="thinking-disabled-hint"
                    data-testid="thinking-disabled-hint"
                    data-enabled="false"
                    role="note"
                  >
                    {t(THINKING_DEPTH_UNSUPPORTED_HINT)}
                  </p>
                ) : null}
                {thinkingOpen ? (
                  <div
                    className="thinking-popover ipop ipop-think"
                    data-testid="thinking-popover"
                    data-enabled={thinkingSupported}
                  >
                    <div className="thinking-head">
                      <span>{t("session.thinking_depth")}</span>
                      <span className="thinking-value">
                        {t(THINKING_DEPTH_LABELS[effectiveThinkingDepth] ?? 'session.high')}
                      </span>
                    </div>
                    <div className="thinking-range">
                      <div
                        className="thinking-bubble"
                        style={{
                          left: `calc(${thinkingPercent}% + ${(50 - thinkingPercent) * 0.16}px)`,
                        }}
                        aria-hidden="true"
                      >
                        {t(THINKING_DEPTH_LABELS[effectiveThinkingDepth] ?? 'session.high')}
                      </div>
                      <input
                        type="range"
                        min={THINKING_DEPTH_MIN}
                        max={THINKING_DEPTH_MAX}
                        step={1}
                        value={effectiveThinkingDepth}
                        data-testid="thinking-slider"
                        data-value={effectiveThinkingDepth}
                        data-enabled={thinkingSupported}
                        disabled={!thinkingSupported}
                        aria-label={t("session.thinking_depth")}
                        aria-valuetext={t(THINKING_DEPTH_LABELS[effectiveThinkingDepth] ?? 'session.high')}
                        style={{
                          background: `linear-gradient(to right, var(--ac) ${thinkingPercent}%, var(--bd2) ${thinkingPercent}%)`,
                        }}
                        onChange={(event) => onThinkingDepthChange(Number(event.target.value))}
                      />
                    </div>
                    <div className="thinking-ticks">
                      {THINKING_DEPTH_TICKS.map((value) => (
                        <button
                          key={value}
                          type="button"
                          data-value={value}
                          data-active={value === effectiveThinkingDepth}
                          disabled={!thinkingSupported}
                          onClick={() => onThinkingDepthChange(value)}
                        >
                          {t(THINKING_DEPTH_LABELS[value] ?? 'session.high')}
                        </button>
                      ))}
                    </div>
                  </div>
                ) : null}
              </div>
              {/* ADR-048 D-048-5：隐藏 selector，按实际档位显示徽标。 */}
              <span
                className="permission-mode-badge"
                data-testid="permission-mode-boundary"
                data-mode={permissionMode}
                role="status"
              >
                {permissionMode === "danger_full_access"
                  ? t("permissions.mode.full_access_short")
                  : t("permissions.mode.restricted_short")}
              </span>
              <button
                type="button"
                className="ic"
                data-testid="composer-attach"
                title={
                  activeSessionId === null
                    ? t("session.select_or_create_a_session")
                    : attachmentEntryEnabled
                      ? t("session.add_image_attachment_png_jpeg")
                      : t("session.the_current_runtime_does_not_4")
                }
                aria-label={t("session.add_image_attachment")}
                disabled={!attachmentEntryEnabled || writesBlocked}
                onClick={() => void onPickAttachment()}
              >
                <svg viewBox="0 0 24 24">
                  <path d="M21 11l-9 9a6 6 0 01-8.5-8.5l9-9a4 4 0 015.5 5.5l-9 9a2 2 0 01-2.8-2.8l8-8" />
                </svg>
              </button>
              <div className="input-spacer" />
              {/* 原型 agent picker：运行时选择 + 运行时状态管理（常驻 DOM，未展开时隐藏）。 */}
              <div
                ref={agentPickerRef}
                className="picker agent-picker"
                data-testid="agent-picker"
              >
                <button
                  type="button"
                  className="picker-btn"
                  data-testid="agent-picker-toggle"
                  aria-expanded={agentPickerOpen}
                  data-readonly={String(!draftPickers)}
                  title={
                    draftPickers
                      ? t("session.select_agent_runtime")
                      : t("session.agent_readonly_hint")
                  }
                  onClick={() => setAgentPickerOpen((open) => !open)}
                >
                  <span
                    className="picker-mi"
                    style={{
                      background: displayAutoRoute
                        ? "var(--ac)"
                        : runtimeAccentOf(displayRuntimeInfo),
                    }}
                  >
                    {displayAutoRoute ? "A" : runtimeAbbrOf(displayRuntimeInfo)}
                  </span>
                  <span className="agent-picker-label">
                    {displayAutoRoute
                      ? t("session.automatic_routing")
                      : displayRuntimeInfo?.name ?? t("session.select_agent")}
                  </span>
                  <span className="ar">▾</span>
                </button>
                <div
                  className={agentPickerOpen ? "dropdown agent-dd show" : "dropdown agent-dd"}
                  data-testid="agent-picker-menu"
                >
                  <div className="agent-dd-head">{t("session.agent_runtime")}</div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={displayAutoRoute}
                    className={displayAutoRoute ? "agent-auto-route on" : "agent-auto-route"}
                    data-testid="runtime-auto-route"
                    data-auto={String(displayAutoRoute)}
                    disabled={!draftPickers}
                    onClick={() => {
                      if (draftPickers) {
                        setAutoRoute((value) => !value);
                      }
                    }}
                  >
                    <span>{t("session.automatic_routing_fixed_priority")}</span>
                    {displayAutoRoute ? <span className="agent-check">✓</span> : null}
                  </button>
                  <div
                    className="runtime-selector agent-list"
                    data-testid="runtime-selector"
                    role="radiogroup"
                  >
                    {runtimes.map((runtime) => (
                      <button
                        key={runtime.id}
                        type="button"
                        role="radio"
                        aria-checked={!displayAutoRoute && runtime.id === displayRuntimeId}
                        data-testid="runtime-option"
                        data-runtime-id={runtime.id}
                        data-status={runtime.status}
                        data-selected={String(
                          !displayAutoRoute && runtime.id === displayRuntimeId,
                        )}
                        disabled={!draftPickers || runtime.status === "disabled"}
                        className={
                          runtime.id === displayRuntimeId && !displayAutoRoute
                            ? "runtime-option agent-option selected"
                            : "runtime-option agent-option"
                        }
                        onClick={() => {
                          if (!draftPickers) {
                            return;
                          }
                          setAutoRoute(false);
                          setSelectedRuntime(runtime.id);
                          setAgentPickerOpen(false);
                        }}
                      >
                        <span
                          className="picker-mi"
                          style={{ background: runtimeAccentOf(runtime) }}
                        >
                          {runtimeAbbrOf(runtime)}
                        </span>
                        <span className="runtime-name">{runtime.name}</span>
                        <span className="runtime-status">
                          {t(RUNTIME_STATUS_LABELS[runtime.status])}
                        </span>
                        {runtime.status_reason ? (
                          <span className="runtime-reason" data-testid="runtime-reason">
                            {runtime.status_reason}
                          </span>
                        ) : null}
                        {runtime.id === displayRuntimeId && !displayAutoRoute ? (
                          <span className="agent-check">✓</span>
                        ) : null}
                        <span
                          className="runtime-capabilities"
                          data-testid="runtime-capabilities"
                        >
                          {runtime.capabilities.map((capability) => (
                            <span
                              key={capability}
                              className="capability-badge"
                              data-testid="capability-badge"
                            >
                              {capability}
                            </span>
                          ))}
                        </span>
                      </button>
                    ))}
                    {runtimes.length === 0 ? (
                      <p className="runtime-empty" data-testid="runtime-list-empty">
                        {t("session.no_available_runtimes_adapter_registration")}
                      </p>
                    ) : null}
                  </div>
                  <hr />
                  <details className="agent-runtime-details">
                    <summary>{t("session.runtime_status")}</summary>
                    <RuntimePanel
                      runtimes={runtimes}
                      ipc={permissionIpc}
                      onRefresh={refreshRuntimes}
                    />
                  </details>
                </div>
              </div>
              {/* M3-11：输入区模型选择器——活动会话只读展示各自模型；无会话时作为
                  新建会话草稿（Agent/模型作用于 `session_create`）。
                  ADR-046：Grok Build 复用同一 ModelSelector，数据源为账号登录下发的
                  内部模型清单（external source），交互与其他运行时一致。 */}
              <ModelSelector
                ipc={providersIpcProp}
                value={displayModelId}
                onChange={onSelectModel}
                onProviderChange={onModelProviderChange}
                providerValue={displayProviderId}
                sessionModel={draftPickers ? null : activeSession?.model ?? null}
                disabled={writesBlocked || !draftPickers}
                thinkingDepth={effectiveThinkingDepth}
                onThinkingDepthChange={onThinkingDepthChange}
                thinkingSupported={thinkingSupported}
                external={grokExternalSource}
              />
              {interruptible && !composerPrimaryStops ? (
                <button
                  type="button"
                  className="composer-stop ic"
                  data-testid="composer-stop"
                  aria-label={t("session.stop_generating")}
                  title={t("session.stop_generating")}
                  onClick={() => void onInterrupt()}
                >
                  <svg viewBox="0 0 16 16" aria-hidden="true">
                    <rect x="3.5" y="3.5" width="9" height="9" rx="2.4" />
                  </svg>
                </button>
              ) : null}
              <button
                type="button"
                className={composerPrimaryStops ? "send stop" : "send"}
                data-testid="composer-send"
                aria-label={composerPrimaryLabel}
                title={composerPrimaryLabel}
                disabled={
                  composerPrimaryStops
                    ? false
                    : (!activeSessionId && !isNewSessionHero) ||
                      writesBlocked ||
                      sending ||
                      !hasSendableContent ||
                      pendingAttachments.some((item) => item.state === "uploading") ||
                      activeSession?.status === "paused" ||
                      (activeRequiresProvider && activeProviderState === "invalid") ||
                      (activeRequiresProvider &&
                        !activeSession?.provider_id &&
                        !reselectProviderId) ||
                      (activeRequiresProvider &&
                        activeSession?.provider_id !== undefined &&
                        activeModelState !== "active" &&
                        !reselectModelId) ||
                      (selectionRunInFlight &&
                        !activeSession?.provider_id &&
                        reselectProviderId !== null)
                }
                onClick={() =>
                  composerPrimaryStops ? void onInterrupt() : void onSend()
                }
              >
                {composerPrimaryStops ? (
                  <svg viewBox="0 0 16 16" aria-hidden="true">
                    <rect x="3.5" y="3.5" width="9" height="9" rx="2.4" />
                  </svg>
                ) : (
                  <svg viewBox="0 0 16 16" aria-hidden="true">
                    <path d="M8 13.2V3.2M3.6 7.6 8 3.2l4.4 4.4" />
                  </svg>
                )}
              </button>
            </div>
            {multimodalWarning ? (
              <p
                className="composer-warning"
                data-testid="multimodal-warning"
                data-warning={MULTIMODAL_MODEL_UNVERIFIED}
                role="note"
              >
                {multimodalWarning}
              </p>
            ) : null}
            {thinkingWarning ? (
              <p
                className="thinking-warning"
                data-testid="thinking-warning"
                role="status"
              >
                {thinkingWarning}
              </p>
            ) : null}
            {degraded ? (
              // M3-06：降级（只读）期发送入口禁用；恢复走 app_restart（D4 无热恢复）。
              <p
                className="composer-degraded-hint"
                data-testid="composer-degraded-hint"
                role="alert"
              >
                {t("session.storage_degraded_read_only_sending")}
              </p>
            ) : null}
            {maintenance && !degraded ? (
              // M10-10：维护态不是降级；仅提示写入暂不可用（S-06）。
              <p
                className="composer-degraded-hint"
                data-testid="composer-maintenance-hint"
                role="status"
              >
                {t("session.maintenance_writes_paused")}
              </p>
            ) : null}
          </div>
          </div>

          {error ? (
            <p
              className="workbench-error"
              data-testid="workbench-error"
              data-code={errorCode ?? ""}
              data-business-code={errorBusinessCode ?? ""}
              role="alert"
            >
              {error}
            </p>
          ) : null}
          </div>

          {/* M7-04：分屏第二窗格（UI-01 完整；EventStore 按会话隔离订阅）。 */}
          {splitSession ? (
            <SplitPane
              store={store}
              ipc={ipc}
              session={splitSession}
              historyLimit={historyLimit}
              streamItemHeight={streamItemHeight}
              streamHeight={streamHeight}
              degraded={writesBlocked}
              onError={reportError}
              onRefreshSessions={refreshSessions}
            />
          ) : null}
        </div>
      </div>

      {/* ===== 右栏（原型 .right：文件 / 改动；折叠按钮浮于右上） ===== */}
      <aside
        className={rightOpen ? "right" : "right collapsed"}
        data-testid="right-panel"
        data-open={String(rightOpen)}
      >
        <div className="right-inner">
          <div className="r-head">
            <div className="r-tabs" role="tablist" aria-label={t("session.right_pane_sections")}>
              <button
                type="button"
                role="tab"
                aria-selected={rightTab === "files"}
                className={rightTab === "files" ? "r-tab on" : "r-tab"}
                data-testid="right-tab-files"
                onClick={() => setRightTab("files")}
              >
                <svg viewBox="0 0 24 24">
                  <path d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2V7z" />
                </svg>
                {t("session.files")}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={rightTab === "changes"}
                className={rightTab === "changes" ? "r-tab on" : "r-tab"}
                data-testid="right-tab-changes"
                onClick={() => setRightTab("changes")}
              >
                <svg viewBox="0 0 24 24">
                  <path d="M14 3H7a2 2 0 00-2 2v14a2 2 0 002 2h10a2 2 0 002-2V8z" />
                  <path d="M14 3v5h5" />
                </svg>
                {t("session.changes")}
              </button>
            </div>
          </div>

          <div className="r-pane" hidden={rightTab !== "files"}>
            {/* M3-09 S-11：文件引用面板（只读；会话文件/项目文件；ADR-010 决策 1）。 */}
            <FilePanel
              ipc={artifactsIpcProp}
              sessionId={activeSessionId}
              workspaceRoot={activeSession?.workspace_root ?? null}
            />
          </div>

          <div className="r-pane" hidden={rightTab !== "changes"}>
            <div className="r-body">
              {/* 改动视图尚未实现（P1/P4）；空态比 P1 占位文案更贴近当前行为。 */}
              <p className="r-empty">{t("session.changes_empty")}</p>
            </div>
          </div>
        </div>
      </aside>

      {/* 原型 .panel-toggle：固定在右上角，折叠/展开右栏时位置不漂移。 */}
      <button
        type="button"
        className="panel-toggle"
        data-testid="right-panel-toggle"
        aria-expanded={rightOpen}
        aria-label={rightOpen ? t("session.collapse_right_panel") : t("session.expand_right_panel")}
        title={rightOpen ? t("session.collapse_right_panel") : t("session.expand_right_panel")}
        onClick={() => setRightOpen((open) => !open)}
      >
        <svg viewBox="0 0 24 24">
          <rect x="3" y="4" width="18" height="16" rx="2" />
          <path d="M15 4v16" />
        </svg>
      </button>
        </>
      )}
    </section>
  );
}
