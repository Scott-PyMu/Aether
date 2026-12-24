/**
 * 会话工作台 IPC 契约（M3-02；设计 D7、UI-01/02/05）。
 *
 * 与 Rust 侧 `session_backend.rs` 的 JSON 形状一致（snake_case）；M9-08 起经
 * `@aether/protocol` typed client 调用（命令名与 DTO 字段与生成物一致）。
 */
import { client } from "@aether/protocol";
import type { AetherEvent } from "@aether/protocol";

/** 会话状态（与附录 C `sessions.status` CHECK 枚举一一对应）。 */
export type SessionStatus =
  | "creating"
  | "idle"
  | "running"
  | "paused"
  | "waiting_permission"
  | "completed"
  | "failed"
  | "cancelled";

/** M6-01/ADR-014 决策 3：会话级权限模式（三档；与运行时同名同序）。 */
export type PermissionMode = "read_only" | "workspace_write" | "danger_full_access";

/** 权限模式缺省值（ADR-014 附录 B：`workspace_write`）。 */
export const PERMISSION_MODE_DEFAULT: PermissionMode = "workspace_write";

/** 权限模式取值判定（非法/缺失返回 `null`；不抛错）。 */
export function asPermissionMode(value: unknown): PermissionMode | null {
  return value === "read_only" || value === "workspace_write" || value === "danger_full_access"
    ? value
    : null;
}

/** 权限模式回显归一（非法值回退缺省 `workspace_write`；ADR-014 决策 3）。 */
export function normalizePermissionMode(value: unknown): PermissionMode {
  return asPermissionMode(value) ?? PERMISSION_MODE_DEFAULT;
}

/** 运行时状态（D5 监督状态机）。 */
export type RuntimeStatus =
  | "cold"
  | "starting"
  | "ready"
  | "degraded"
  | "disabled";

/** `runtimes_list` 条目（含 hello 上报的能力清单，UI-02 能力徽标）。 */
export interface RuntimeInfo {
  id: string;
  name: string;
  kind: string;
  version: string;
  protocol: string;
  capabilities: string[];
  /** M7-01/ADR-015：用户启停偏好（`runtimes.enabled` 持久化值；非静态字段）。 */
  enabled: boolean;
  status: RuntimeStatus;
  status_reason?: string | null;
  /** M7-01/ADR-015：在途会话/run 计数（禁用二次确认 `data-count` 依据；0 为合法值）。 */
  active_sessions?: number;
  /** ADR-046：Grok Build 登录态（仅 `grok-build` 行返回）。 */
  auth_state?: RuntimeAuthState;
}

/** ADR-046：Grok Build 登录态。 */
export type RuntimeAuthState = "authenticated" | "unauthenticated" | "cli_missing" | "unknown";

/** ADR-046：运行时模型条目。 */
export interface RuntimeModel {
  id: string;
  display_name: string;
  default: boolean;
}

/** ADR-046：`runtime_models_fetch` 响应。 */
export interface RuntimeModelsResult {
  models: RuntimeModel[];
  source: string;
  fetched_at: number;
}

/** ADR-046：`runtime_auth_login` 响应。 */
export interface RuntimeAuthResult {
  state: RuntimeAuthState | "pending";
  account?: string;
  login_url?: string;
  device_code?: string;
  expires_at?: number;
  detail?: string;
}

/** 思考深度档位缺省值（ADR-010 决策 2：默认「高」= 2）。 */
export const THINKING_DEPTH_DEFAULT = 2;
/** 思考深度档位范围（0–4）。 */
export const THINKING_DEPTH_MIN = 0;
export const THINKING_DEPTH_MAX = 4;
/** 思考深度能力项（D6/ADR-010：`runtime.capabilities` 字符串项，存在即支持）。 */
export const THINKING_DEPTH_CAPABILITY = "thinking_depth";
/** 暂停/恢复能力项（D6/ADR-017：`runtime.capabilities` 字符串项，存在即支持；
 * 未声明或连接未就绪 → 置灰 + `pause_unsupported`）。 */
export const PAUSE_RESUME_CAPABILITY = "pause_resume";
/** 暂停能力置灰 tooltip（UI-UX §5 文案；`pause_unsupported` 行）。 */
export const PAUSE_UNSUPPORTED_HINT = "session.the_current_runtime_does_not";
/** 暂停/恢复语义常驻声明（UI-UX §2.4；ADR-017 附录 A-8）。 */
export const PAUSE_SEMANTICS_NOTICE = "session.pause_interrupt_the_current_reply";
/** `paused` 状态行文案（UI-UX §5；ADR-017 附录 A-8）。 */
export const PAUSED_STATUS_HINT = "session.paused_the_current_reply_was";
/** 档位显示文案（ADR-010 与原型一致：关闭/低/高/极高/最大）。 */
export const THINKING_DEPTH_LABELS: Record<number, string> = {
  0: "session.off",
  1: "session.low",
  2: "session.high",
  3: "session.very_high",
  4: "session.maximum",
};
/** 能力置灰 tooltip（UI-UX §2.4/§5 文案）。 */
export const THINKING_DEPTH_UNSUPPORTED_HINT = "session.the_current_runtime_does_not_2";
/** 警告码：运行时未声明能力、按缺省 2 应用（ADR-006 附录 B「警告码」子表首项）。 */
export const THINKING_DEPTH_UNSUPPORTED_CODE = "thinking_depth_unsupported";

/**
 * 非阻断警告条目（ADR-010 决策 4：`warnings[].code` 独立命名空间；
 * 首项 `thinking_depth_unsupported`，同步判定路径随响应返回）。
 */
export interface SessionWarning {
  code: string;
  field: string;
  runtime_id: string;
  message: string;
}

/**
 * `session_list` / `session_create` 条目（ADR-010 附录 B.4 的 `SessionSummary` DTO；
 * M3-09 引入，含可选 `workspace_root`；M3-10 追加 `thinking_depth` 与可选警告）。
 */
export interface SessionSummary {
  id: string;
  runtime_id: string;
  workspace_id?: string | null;
  parent_session_id?: string | null;
  title: string;
  status: SessionStatus;
  model?: string | null;
  /** ADR-028 v0.9：会话级供应商回显（未选省略）。 */
  provider_id?: string | null;
  /** ADR-028 v0.9：供应商名称（已删除时省略）。 */
  provider_name?: string | null;
  /** ADR-028 v0.9：供应商状态（active|invalid|missing）。 */
  provider_state?: "active" | "invalid" | "missing";
  /** ADR-028 v0.9：模型状态（active|invalid|missing）。 */
  model_state?: "active" | "invalid" | "missing";
  /** M3-10：会话级思考深度（0–4；`session_create` 生效值回显）。 */
  thinking_depth?: number | null;
  /** M6-01/ADR-014：会话级权限模式（缺省 `workspace_write`；`session_list` 回显）。 */
  permission_mode?: string | null;
  /** M7-09/ADR-026：预设生效来源（未选预设省略）。 */
  preset_id?: string | null;
  /** M7-09/ADR-026：预设名称回显（来源为自定义预设时缺失名称，`preset_id` 亦为空）。 */
  preset_name?: string | null;
  /** ADR-047：Bot 生效来源（单 Bot 会话）。 */
  bot_id?: string | null;
  /** ADR-047：Bot 名称（优先创建时快照）。 */
  bot_name?: string | null;
  /** ADR-047：显式会话形态（`general` / `single_bot`）。 */
  session_type?: "general" | "single_bot";
  /** ADR-047：普通助手会话可派遣的 Bot 名册。 */
  allowed_bots?: string[];
  /** ADR-047：Bot 会话是否命中降级链（会话头部常驻徽标）。 */
  bot_degraded?: boolean;
  created_at: number;
  updated_at: number;
  closed_at?: number | null;
  /** M3-09：绑定工作区的 canonical 根路径（未绑定省略）；文件面板「项目文件」展示。 */
  workspace_root?: string | null;
  /** M3-10：`session_create` 同步能力门警告（无警告省略；非阻断）。 */
  warnings?: SessionWarning[];
  /** M10-02/ADR-032：是否有子会话（父删除按钮置灰）。 */
  has_children?: boolean;
  /** 设计 v1.1：工作流会话归属（锚点/节点子会话标记于 `config.aether.workflow`）。 */
  config?: SessionConfig | null;
}

/** 会话私有配置中与 UI 分组相关的可选元数据。 */
export interface SessionConfig {
  aether?: {
    workflow?: {
      workflow_id?: string;
      workflow_run_id?: string;
      node_id?: string | null;
    } | null;
  } | null;
}

/** 运行时是否声明思考深度能力（存在即支持；ADR-010）。 */
export function supportsThinkingDepth(runtime: RuntimeInfo | null | undefined): boolean {
  return runtime?.capabilities.includes(THINKING_DEPTH_CAPABILITY) ?? false;
}

/** 运行时是否声明暂停/恢复能力（存在即支持；ADR-017：未声明 → 置灰 + `pause_unsupported`）。 */
export function supportsPauseResume(runtime: RuntimeInfo | null | undefined): boolean {
  return runtime?.capabilities.includes(PAUSE_RESUME_CAPABILITY) ?? false;
}

/**
 * 闸门排队位置（M7-02/ADR-022 附录 A-5：`session_send` 响应可选 `queue`）。
 *
 * `position` 仅指**全局 FIFO** 内位置（从 1 计）；`limit` = 当前闸门上限
 * （`clamp(floor(free_ram_gb / 1.5), 2, 10)`）。超闸门排队时出现（`queued` 字段
 * 仍表示会话等待槽，二者语义正交）。
 */
export interface RunQueuePosition {
  position: number;
  limit: number;
}

/** `session_send` ack（快路径：消息与 run 行提交后返回，不等模型）。 */
export interface SessionSendResult {
  session_id: string;
  message_id: string;
  run_id: string;
  queued: boolean;
  duplicate: boolean;
  /** M7-02/ADR-022：超闸门进入全局 FIFO 时的排队位置（否则省略）。 */
  queue?: RunQueuePosition;
  /** M3-10：同步能力门警告（无警告省略；非阻断）。 */
  warnings?: SessionWarning[];
}

/** `session_interrupt` 回执。 */
export interface SessionInterruptReport {
  session_id: string;
  interrupted_run?: string | null;
  cancelled_waiting_run?: string | null;
}

/** `session_pause` 回执（M7-03/ADR-017 附录 A-1）。 */
export interface SessionPauseResult {
  session_id: string;
  status: "paused";
  /** 转移前状态（idle / running / waiting_permission）。 */
  from: SessionStatus;
  interrupted_run?: string | null;
  waiting_kept?: string | null;
}

/** `session_resume` 回执（M7-03/ADR-017 附录 A-1）。 */
export interface SessionResumeResult {
  session_id: string;
  status: "running" | "idle";
  from: SessionStatus;
  /** 重放 run（仅 running 分支）。 */
  run_id?: string | null;
}

/** `messages_page` 中的消息行（`messages` 表投影；工作台消息基线）。 */
export interface MessageRow {
  id: string;
  session_id: string;
  run_id?: string | null;
  client_msg_id?: string | null;
  role: "user" | "assistant" | "system" | "tool";
  content: string;
  /** M10-05/ADR-035：附件引用（`messages.content_parts`；不含二进制）。 */
  content_parts?: MessageContentPart[] | null;
  seq: number;
  created_at: number;
}

/** `messages.content_parts` 附件引用（ADR-035 D-035-2）。 */
export interface MessageContentPart {
  kind: "image" | string;
  attachment_id: string;
  mime: string;
  width?: number | null;
  height?: number | null;
}

/** `run_retry` 回执（M3-06：一键重放产生的新 run；旧 run 保留审计）。 */
export interface RunRetryResult {
  session_id: string;
  run_id: string;
  input_message_id: string;
  queued: boolean;
}

/** `messages_page` 响应（事件补读 + 最近一页消息历史）。 */
export interface MessagesPageResult {
  session_id: string;
  last_seq?: number | null;
  max_seq: number | null;
  events: AetherEvent[];
  /** 仅最近一页（`last_seq` 缺省）返回。 */
  messages?: MessageRow[];
  complete: boolean;
}

export interface SessionCreateInput {
  /** M7-02/ADR-022：缺省 = 自动路由（固定优先级）；显式 = 手动指定（优先，不参与打分）。 */
  runtime_id?: string;
  title: string;
  workspace_id?: string;
  model?: string;
  /** ADR-028：会话级供应商 id（可选；显式指定后核心校验模型归属/协议端点）。 */
  provider_id?: string;
  /** M3-10/ADR-010：会话级思考深度（0–4；缺省 2）。 */
  thinking_depth?: number;
  /** M6-01/ADR-014 决策 3：会话级权限模式（缺省 `workspace_write`）。 */
  permission_mode?: PermissionMode;
  /** M7-09/ADR-026：Agent 预设（可选；合成提示词由核心完成；查无 → `preset_not_found`）。 */
  preset_id?: string;
  /** 未填标题时置 `true`：首条用户消息后由核心自动生成会话标题。 */
  auto_title?: boolean;
}

export interface SessionListFilter {
  runtime_id?: string;
  status?: SessionStatus;
  limit?: number;
  /** M10-02/ADR-032：包含子会话（默认 `false`）。 */
  include_children?: boolean;
  /** 设计 v1.1：包含工作流锚点/节点子会话（默认 `false`，普通列表排除）。 */
  include_workflow?: boolean;
}

/** M7-07/ADR-025 §2.1-2：会话搜索入参（query ≤256；limit ≤100 缺省 20）。 */
export interface SessionSearchInput {
  query: string;
  limit?: number;
  offset?: number;
}

/** M7-07/ADR-025 §2.1-2：搜索命中（会话摘要 + snippet + 命中来源）。 */
export interface SessionSearchHit extends SessionSummary {
  snippet: string;
  source: "title" | "message";
}

/** M7-07/ADR-025 §2.1-3：改名回执。 */
export interface SessionRenameResult {
  session_id: string;
  title: string;
  updated_at: number;
}

/** M7-07/ADR-025 §2.1-4：硬删除回执。 */
export interface SessionDeleteResult {
  session_id: string;
  deleted: boolean;
}

export interface MessagesPageInput {
  session_id: string;
  last_seq?: number;
  limit?: number;
}

/** 随消息附带的文件引用（M7-06/ADR-024：D6 `session.send.references` 载荷形态）。 */
export interface SessionReference {
  path: string;
  kind: "file" | "directory";
}

/**
 * 工作台使用的会话命令面（可注入替身；生产 = `@aether/protocol` typed client）。
 *
 * 生产监听/命令名与 typed client 一致（`runtimes_list` / `session_list` / `session_create` /
 * `session_send` / `session_interrupt` / `session_dispose` / `messages_page`）。
 */
export interface SessionIpc {
  /**
   * `runtimes_list`：缺省/本地工作区返回本机快照；SSH 工作区按服务器探测远端运行时。
   */
  listRuntimes(workspaceId?: string | null): Promise<RuntimeInfo[]>;
  /** ADR-046：Grok Build 账号模型清单（本地/SSH 工作区）。 */
  fetchRuntimeModels?(input: {
    runtime_id: string;
    workspace_id?: string;
  }): Promise<RuntimeModelsResult>;
  /** ADR-046：Grok Build 设备码登录（本地/SSH 工作区）。 */
  loginRuntime?(input: {
    runtime_id: string;
    workspace_id?: string;
  }): Promise<RuntimeAuthResult>;
  listSessions(filter?: SessionListFilter): Promise<SessionSummary[]>;
  /** M7-07/ADR-025：会话全文检索（标题 + 消息正文）。 */
  searchSessions(input: SessionSearchInput): Promise<SessionSearchHit[]>;
  /** M7-07/ADR-025：会话改名（单写队列；`session.updated`）。 */
  renameSession(sessionId: string, title: string): Promise<SessionRenameResult>;
  /** M7-07/ADR-025：硬删除会话（不可恢复；在途/待审批 → `session_busy`）。 */
  deleteSession(sessionId: string): Promise<SessionDeleteResult>;
  createSession(input: SessionCreateInput): Promise<SessionSummary>;
  sendMessage(input: {
    session_id: string;
    text: string;
    client_msg_id: string;
    /** M3-10/ADR-010：本次 run 思考深度覆盖（0–4；缺省 = 会话级值）。 */
    thinking_depth?: number;
    /** M7-06/ADR-024：随消息附带的文件引用（≤32；引用 ≠ 预授权）。 */
    references?: SessionReference[];
    /** M10-05/ADR-035：随消息发送的附件 id（≤8；能力门/归属在核心复核）。 */
    attachments?: string[];
    /** ADR-028 v0.9：旧会话补选供应商（仅 provider_id 为空时允许）。 */
    provider_id?: string;
    /** ADR-028 v0.9：旧会话一次性补选模型（model 空/失效/不属于时允许）。 */
    model?: string;
  }): Promise<SessionSendResult>;
  interruptSession(sessionId: string): Promise<SessionInterruptReport>;
  /** M7-03/ADR-017：暂停会话（受控中断 + `paused`；`pause_resume` 能力门）。 */
  pauseSession(sessionId: string): Promise<SessionPauseResult>;
  /** M7-03/ADR-017：恢复会话（有暂停标记 → 重放 `paused → running`；否则 `idle`）。 */
  resumeSession(sessionId: string): Promise<SessionResumeResult>;
  disposeSession(sessionId: string): Promise<{ session_id: string; status: SessionStatus }>;
  messagesPage(input: MessagesPageInput): Promise<MessagesPageResult>;
  /** M3-06：仅终态（failed/timeout/cancelled）run 可重试（ADR-004）。 */
  retryRun(runId: string): Promise<RunRetryResult>;
  /** M6-01/ADR-014 决策 3：设置会话级权限模式（仅影响后续工具调用决策）。 */
  setPermissionMode(
    sessionId: string,
    mode: PermissionMode,
  ): Promise<{
    session_id: string;
    permission_mode: string;
    previous_permission_mode: string;
  }>;
}

/** 生产实现（typed client；命令入参为内层 DTO，不再包 `payload`）。 */
export const sessionIpc: SessionIpc = {
  async listRuntimes(workspaceId) {
    return client.runtimesList<RuntimeInfo[]>(
      workspaceId ? { workspace_id: workspaceId } : undefined,
    );
  },
  async fetchRuntimeModels(input) {
    return client.runtimeModelsFetch<RuntimeModelsResult>(input);
  },
  async loginRuntime(input) {
    return client.runtimeAuthLogin<RuntimeAuthResult>(input);
  },
  async listSessions(filter = {}) {
    return client.sessionList<SessionSummary[]>(filter);
  },
  async searchSessions(input) {
    return client.sessionSearch<SessionSearchHit[]>(input);
  },
  async renameSession(sessionId, title) {
    return client.sessionRename<SessionRenameResult>({
      session_id: sessionId,
      title,
    });
  },
  async deleteSession(sessionId) {
    return client.sessionDelete<SessionDeleteResult>({ session_id: sessionId });
  },
  async createSession(input) {
    return client.sessionCreate<SessionSummary>(input);
  },
  async sendMessage(input) {
    return client.sessionSend<SessionSendResult>(input);
  },
  async interruptSession(sessionId) {
    return client.sessionInterrupt<SessionInterruptReport>({
      session_id: sessionId,
    });
  },
  async pauseSession(sessionId) {
    return client.sessionPause<SessionPauseResult>({ session_id: sessionId });
  },
  async resumeSession(sessionId) {
    return client.sessionResume<SessionResumeResult>({ session_id: sessionId });
  },
  async disposeSession(sessionId) {
    return client.sessionDispose<{ session_id: string; status: SessionStatus }>({
      session_id: sessionId,
    });
  },
  async messagesPage(input) {
    return client.messagesPage<MessagesPageResult>(input);
  },
  async retryRun(runId) {
    return client.runRetry<RunRetryResult>({ run_id: runId });
  },
  async setPermissionMode(sessionId, mode) {
    return client.sessionPermissionModeSet<{
      session_id: string;
      permission_mode: string;
      previous_permission_mode: string;
    }>({
      session_id: sessionId,
      permission_mode: mode,
    });
  },
};

/** 会话状态展示文案。 */
export const SESSION_STATUS_LABELS: Record<SessionStatus, string> = {
  creating: "session.creating",
  idle: "session.idle",
  running: "app.common.running",
  paused: "session.paused",
  waiting_permission: "app.common.awaiting_approval",
  completed: "app.common.completed",
  failed: "app.common.failed",
  cancelled: "app.common.cancelled",
};

/** 运行时状态展示文案。 */
export const RUNTIME_STATUS_LABELS: Record<RuntimeStatus, string> = {
  cold: "session.not_started",
  starting: "session.starting",
  ready: "session.ready",
  degraded: "app.common.degraded",
  disabled: "app.common.disabled_2",
};

/**
 * 运行时 `status_reason` 展示文案（M3-03；UI-UX §3.2/§5，D5 五种 + 握手超时 +
 * ADR-015 `user_disabled`）。
 *
 * 未知 reason 原样展示（不隐藏诊断信息）。
 */
export const RUNTIME_REASON_LABELS: Record<string, string> = {
  start_failed: "app.common.start_failed",
  handshake_timeout: "session.handshake_timeout",
  crash_loop: "session.crash_loop",
  version_mismatch: "session.version_mismatch",
  untrusted: "session.untrusted_not_on_the_official",
  storage_backpressure: "session.storage_backpressure_isolated",
  // ADR-015 附录 E-2/E-3：用户显式禁用（非故障；灰点语义由 RuntimePanel 承接）。
  user_disabled: "session.manually_disabled_by_the_user",
};
