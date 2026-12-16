/**
 * Bot 模式 IPC 客户端（ADR-047 §6）。
 *
 * 与 Rust `bot_control.rs` 的 JSON 形状一一对应（snake_case）；命令名与
 * `packages/protocol/src/client.ts` 的生成方法保持一致。
 */
import { client } from "@aether/protocol";

import type { ProviderEntry } from "./providers";
import type { RuntimeInfo, RuntimeModelsResult } from "./session";

export type BotCallSource = "general_assistant" | "workflow";
export type BotExecutionTarget = "follow_session" | "local" | "workspace";

export interface BotModelFallbackEntry {
  runtime_id: string;
  model_id?: string | null;
}

export interface BotPermissionEntry {
  full_access: boolean;
  rules: Record<string, "allow" | "ask" | "deny">;
}

export interface BotAvailability {
  available: boolean;
  missing_dependencies: string[];
  isolation_level: "enforced" | "prompt_only";
}

export interface BotEntry {
  id: string;
  name: string;
  description: string;
  avatar_ref: string | null;
  runtime_id: string;
  execution_target: BotExecutionTarget;
  execution_workspace_id: string | null;
  model_id: string | null;
  thinking_depth: number | null;
  model_fallback: BotModelFallbackEntry[];
  system_prompt: string;
  permission: BotPermissionEntry;
  tool_allowlist: string[];
  delegate_limit: number;
  accepts_from: BotCallSource[];
  can_delegate_to: string[];
  memory_enabled: boolean;
  archived_at: number | null;
  is_builtin: boolean;
  created_at: number;
  updated_at: number;
  availability: BotAvailability;
}

export interface BotAvailabilityScope {
  /** 当前运行时快照对应的探测工作区（null/缺省 = 本机）。 */
  workspaceId?: string | null;
  transport?: "local" | "ssh" | null;
  /** 会话（或设置页）当前工作区；仅当其与快照作用域一致时，
   * follow_session Bot 才按该快照判定运行时可用性。 */
  sessionWorkspaceId?: string | null;
}

/**
 * 将当前工作区运行时状态并入 Bot 可用性：运行时断开/重启中/禁用时 Agent 直接不可用。
 * 后端已报告的缺失依赖（运行时未注册 / 模型缺失）原样保留。
 * 固定到其他工作区的 Bot 不用当前工作区运行时快照误判可用性。
 */
export function withRuntimeAvailability(
  bot: BotEntry,
  runtimes: RuntimeInfo[] | null | undefined,
  scope?: BotAvailabilityScope | null,
): BotEntry {
  if (!runtimes || runtimes.length === 0 || !bot.availability.available) {
    return bot;
  }
  if (bot.execution_target === "workspace" && scope !== undefined && scope !== null) {
    if (scope.workspaceId !== bot.execution_workspace_id) {
      return bot;
    }
  } else if (bot.execution_target === "local" && scope?.transport === "ssh") {
    return bot;
  } else if (
    bot.execution_target === "follow_session" &&
    scope !== undefined &&
    scope !== null &&
    scope.sessionWorkspaceId !== undefined &&
    (scope.workspaceId ?? null) !== (scope.sessionWorkspaceId ?? null)
  ) {
    return bot;
  }
  const runtime = runtimes.find((item) => item.id === bot.runtime_id);
  if (!runtime || runtime.status === "ready") {
    return bot;
  }
  const reason =
    runtime.status === "disabled"
      ? `运行时已禁用: ${bot.runtime_id}`
      : runtime.status === "degraded"
        ? `运行时不可用: ${bot.runtime_id}`
        : `运行时未就绪: ${bot.runtime_id}`;
  return {
    ...bot,
    availability: {
      ...bot.availability,
      available: false,
      missing_dependencies: [reason],
    },
  };
}

/** 批量应用当前工作区运行时可用性（保持顺序与引用：全部 ready 时返回原数组）。 */
export function withRuntimeAvailabilityForBots(
  bots: BotEntry[],
  runtimes: RuntimeInfo[] | null | undefined,
  scope?: BotAvailabilityScope | null,
): BotEntry[] {
  if (!runtimes || runtimes.length === 0) return bots;
  let changed = false;
  const next = bots.map((bot) => {
    const effective = withRuntimeAvailability(bot, runtimes, scope);
    if (effective !== bot) changed = true;
    return effective;
  });
  return changed ? next : bots;
}

interface BotModelOptionsCache {
  entries: Map<string, BotModelOption[]>;
  inflight: Map<string, Promise<BotModelOption[]>>;
}

/** 按 IPC 实例隔离的模型清单缓存（同一窗口内不重复实时拉取；换工作区/运行时按 key 区分）。 */
const botModelOptionsCaches = new WeakMap<BotsIpc, BotModelOptionsCache>();

function botModelOptionsCache(ipc: BotsIpc): BotModelOptionsCache {
  let cache = botModelOptionsCaches.get(ipc);
  if (!cache) {
    cache = { entries: new Map(), inflight: new Map() };
    botModelOptionsCaches.set(ipc, cache);
  }
  return cache;
}

function botModelOptionsKey(runtimeId: string, workspaceId?: string | null): string {
  return `${runtimeId}::${workspaceId ?? ""}`;
}

/** 读取已缓存的模型清单（未加载/未预热时返回 null）。 */
export function peekBotModelOptions(
  ipc: BotsIpc,
  runtimeId: string,
  workspaceId?: string | null,
): BotModelOption[] | null {
  return botModelOptionsCache(ipc).entries.get(botModelOptionsKey(runtimeId, workspaceId)) ?? null;
}

/**
 * 读取 Bot 可选模型：优先命中内存缓存；并发调用共享同一请求。
 * 失败不写入缓存，避免一次网络波动永久锁死该运行时。
 */
export function loadBotModelOptions(
  ipc: BotsIpc,
  runtimeId: string,
  workspaceId?: string | null,
  force = false,
): Promise<BotModelOption[]> {
  const cache = botModelOptionsCache(ipc);
  const key = botModelOptionsKey(runtimeId, workspaceId);
  if (!force) {
    const cached = cache.entries.get(key);
    if (cached) return Promise.resolve(cached);
    const pending = cache.inflight.get(key);
    if (pending) return pending;
  }
  let request: Promise<BotModelOption[]>;
  request = ipc.listModelOptions(runtimeId, workspaceId ?? null).then(
    (options) => {
      cache.entries.set(key, options);
      if (cache.inflight.get(key) === request) cache.inflight.delete(key);
      return options;
    },
    (error) => {
      if (cache.inflight.get(key) === request) cache.inflight.delete(key);
      throw error;
    },
  );
  cache.inflight.set(key, request);
  return request;
}

export interface BotSaveInput {
  bot_id?: string;
  name: string;
  description?: string;
  /** `icon://robot/<shape>/<rrggbb>` Grok Bot 风格团子形状与颜色；不读取头像文件。 */
  avatar_ref?: string | null;
  runtime_id: string;
  execution_target?: BotExecutionTarget;
  execution_workspace_id?: string | null;
  model_id?: string | null;
  thinking_depth?: number | null;
  model_fallback?: BotModelFallbackEntry[];
  system_prompt?: string;
  permission?: BotPermissionEntry;
  tool_allowlist?: string[];
  delegate_limit?: number;
  accepts_from?: BotCallSource[];
  memory_enabled?: boolean;
}

export interface BotMemorySnapshot {
  content: string;
  archive: string;
  bytes: number;
  hash: string;
  limit_bytes?: number;
}

export interface BotMemorySaved {
  bytes: number;
  hash: string;
  undo_available: boolean;
}

export interface BotImportPreview {
  schema_version: number;
  bot: {
    name: string;
    description?: string;
    runtime_id: string;
    execution_target?: BotExecutionTarget | null;
    execution_workspace_id?: string | null;
    model_id?: string | null;
    thinking_depth?: number | null;
    system_prompt?: string;
    tool_allowlist?: string[];
    delegate_limit?: number;
    accepts_from?: BotCallSource[];
    memory_enabled?: boolean;
  };
  high_risk: {
    full_access: boolean;
    tools: string[];
    has_warning: boolean;
  };
  dependencies: {
    runtime_installed: boolean;
    runtime_ready: boolean;
    model_available: boolean;
    missing: string[];
  };
  name_conflict: boolean;
  suggested_name: string;
}

export interface RuntimeToolEntry {
  canonical_id: string;
  native_name: string;
  display_name: string;
}

export interface RuntimeTools {
  runtime_id: string;
  tools: RuntimeToolEntry[];
  isolation_level: "enforced" | "prompt_only";
  supports_dynamic_tools: boolean;
  is_cached: boolean;
  installed: boolean;
  ready: boolean;
}

/** Bot 编辑器模型下拉项（来自当前运行时已支持的模型清单）。 */
export interface BotModelOption {
  id: string;
  label: string;
}

export interface BotsIpc {
  listBots(includeArchived?: boolean): Promise<BotEntry[]>;
  /** `runtimes_list`：当前已注册/支持的运行时；SSH 工作区按该工作区探测远端运行时。 */
  listRuntimes(workspaceId?: string | null): Promise<RuntimeInfo[]>;
  /** `providers_list`：全部供应商与模型（Bot 编辑器按供应商选择模型，不跟随运行时）。 */
  listProviders(): Promise<ProviderEntry[]>;
  /** 账号登录型运行时的内部模型（`runtime_models_fetch`，如 Grok Build；SSH 工作区按远端探测）。 */
  listModelOptions(
    runtimeId: string,
    workspaceId?: string | null,
  ): Promise<BotModelOption[]>;
  saveBot(input: BotSaveInput): Promise<BotEntry>;
  duplicateBot(botId: string, newName?: string): Promise<BotEntry>;
  archiveBot(botId: string): Promise<BotEntry>;
  restoreBot(botId: string): Promise<BotEntry>;
  deleteBot(botId: string, confirmName: string): Promise<{ bot_id: string; deleted: boolean }>;
  exportBot(botId: string): Promise<{ file_path: string; schema_version: number }>;
  previewImport(filePath: string): Promise<BotImportPreview>;
  confirmImport(filePath: string): Promise<{ bot: BotEntry; renamed: boolean }>;
  getMemory(botId: string): Promise<BotMemorySnapshot>;
  updateMemory(
    botId: string,
    content: string,
    archive: string,
    expectedHash: string | null,
  ): Promise<BotMemorySaved>;
  undoMemory(botId: string): Promise<BotMemorySnapshot>;
  listRuntimeTools(runtimeId: string, forceRefresh?: boolean): Promise<RuntimeTools>;
}

export const botsIpc: BotsIpc = {
  async listBots(includeArchived = false) {
    const result = await client.botsList<{ bots: BotEntry[] }>({
      include_archived: includeArchived,
    });
    return result.bots;
  },
  async listRuntimes(workspaceId) {
    return client.runtimesList<RuntimeInfo[]>(
      workspaceId ? { workspace_id: workspaceId } : undefined,
    );
  },
  async listProviders() {
    const result = await client.providersList<{ providers: ProviderEntry[] }>();
    return result.providers;
  },
  async listModelOptions(runtimeId, workspaceId) {
    const result = await client.runtimeModelsFetch<RuntimeModelsResult>({
      runtime_id: runtimeId,
      ...(workspaceId ? { workspace_id: workspaceId } : {}),
    });
    return dedupeBotModelOptions(
      result.models.map((model) => ({
        id: model.id,
        label: model.display_name || model.id,
      })),
    );
  },
  async saveBot(input) {
    return client.botSave<BotEntry>(input);
  },
  async duplicateBot(botId, newName) {
    return client.botDuplicate<BotEntry>({
      bot_id: botId,
      ...(newName ? { new_name: newName } : {}),
    });
  },
  async archiveBot(botId) {
    return client.botArchive<BotEntry>({ bot_id: botId });
  },
  async restoreBot(botId) {
    return client.botRestore<BotEntry>({ bot_id: botId });
  },
  async deleteBot(botId, confirmName) {
    return client.botDelete<{ bot_id: string; deleted: boolean }>({
      bot_id: botId,
      confirm_name: confirmName,
    });
  },
  async exportBot(botId) {
    return client.botExport<{ file_path: string; schema_version: number }>({
      bot_id: botId,
    });
  },
  async previewImport(filePath) {
    return client.botImportPreview<BotImportPreview>({ file_path: filePath });
  },
  async confirmImport(filePath) {
    return client.botImportConfirm<{ bot: BotEntry; renamed: boolean }>({
      file_path: filePath,
    });
  },
  async getMemory(botId) {
    return client.botMemoryGet<BotMemorySnapshot>({ bot_id: botId });
  },
  async updateMemory(botId, content, archive, expectedHash) {
    return client.botMemoryUpdate<BotMemorySaved>({
      bot_id: botId,
      content,
      archive,
      ...(expectedHash ? { expected_hash: expectedHash } : {}),
    });
  },
  async undoMemory(botId) {
    return client.botMemoryUndo<BotMemorySnapshot>({ bot_id: botId });
  },
  async listRuntimeTools(runtimeId, forceRefresh = false) {
    return client.runtimeListTools<RuntimeTools>({
      runtime_id: runtimeId,
      force_refresh: forceRefresh,
    });
  },
};

export const BOT_NAME_MAX_CHARS = 64;

/**
 * 账号登录型运行时（Grok Build / 旧 Cursor CLI）：模型只能来自运行时内部获取的清单，
 * 不使用 Aether 供应商目录。其余运行时按供应商选择模型，不跟随运行时。
 */
export function usesAccountLoginRuntime(runtimeId: string | null | undefined): boolean {
  const id = (runtimeId ?? "").trim().toLowerCase();
  return id === "grok-build" || id.startsWith("cursor");
}

/** 模型选项去重（同一模型出现在多个兼容供应商时保留首个）。 */
export function dedupeBotModelOptions(options: BotModelOption[]): BotModelOption[] {
  const seen = new Set<string>();
  const out: BotModelOption[] = [];
  for (const option of options) {
    if (seen.has(option.id)) continue;
    seen.add(option.id);
    out.push(option);
  }
  return out;
}
export const BOT_MEMORY_MAX_BYTES = 8 * 1024;
export const BOT_TOOL_IDS = [
  "fs.read",
  "fs.write",
  "exec",
  "net",
  "memory.read",
  "memory.append",
  "memory.write",
] as const;

export function botNameTooLong(name: string): boolean {
  return [...name].length > BOT_NAME_MAX_CHARS;
}

export function memoryTooLarge(content: string): boolean {
  return new TextEncoder().encode(content).length > BOT_MEMORY_MAX_BYTES;
}

export function hasHighRiskToolAllowlist(tools: readonly string[]): boolean {
  return tools.some((tool) => tool === "exec" || tool === "fs.write" || tool === "net");
}
