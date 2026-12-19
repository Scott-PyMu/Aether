/**
 * ADR-048 扩展中心 IPC 客户端封装。
 */
import { client } from "@aether/protocol";
import type {
  CatalogRefreshRequest,
  ExtensionsSnapshotRequest,
  McpAddRequest,
  McpDisableRequest,
  McpEnableRequest,
  McpRemoveRequest,
  McpTestRequest,
  McpToolsRequest,
  McpTrustRequest,
  McpUntrustRequest,
  McpUpdateRequest,
  PluginDisableRequest,
  PluginEnableRequest,
  PluginInstallRequest,
  PluginRemoveRequest,
  PluginTrustRequest,
  PluginUntrustRequest,
  PluginUpdateCommitRequest,
  PluginUpdateDiscardRequest,
  PluginUpdatePrepareRequest,
  SkillDisableRequest,
  SkillEnableRequest,
  SkillImportRequest,
  SkillRemoveRequest,
  SkillTrustRequest,
  SkillUntrustRequest,
  SkillUpdateRequest,
} from "@aether/protocol";

export interface ExtensionSupportView {
  runtime_id: string;
  supported: boolean;
  reason: string | null;
}

export interface ExtensionAsset {
  kind: "plugin" | "skill" | "mcp";
  id: string;
  name: string;
  version?: string | null;
  source?: string | null;
  source_ref?: string | null;
  commit_hash?: string | null;
  hash: string;
  trust_state: "untrusted" | "trusted" | "changed";
  trust_epoch: number;
  trusted_at?: number | null;
  owner_plugin_id?: string | null;
  inherited_trust?: boolean;
  transport?: string | null;
  support: ExtensionSupportView[];
  manifest?: unknown;
  config?: unknown;
  secret_states?: Record<string, string>;
}

export interface ExtensionBot {
  id: string;
  name: string;
  runtime_id: string;
  execution_target: "local" | "server";
  execution_server_id?: string | null;
  description?: string;
  avatar_ref?: string | null;
}

export interface ExtensionBinding {
  kind: "plugin" | "skill" | "mcp";
  asset_id: string;
  bot_id: string;
  runtime_id: string;
  enabled: boolean;
  sync_status: string;
  sync_error: string | null;
}

export interface ExtensionViewEntry {
  id: string;
  skill_id: string | null;
  plugin_id: string | null;
  source: string;
  runtime_id: string;
  view_path: string;
  link_target: string;
  verified_target: string | null;
  link_managed: boolean;
  sync_status: string;
  sync_error: string | null;
}

export interface ExtensionCandidate {
  plugin_id: string;
  plugin_name?: string | null;
  candidate_id: string;
  old_hash: string | null;
  new_hash: string;
  stage: string;
  version?: string | null;
  commit?: string | null;
  files: Array<{ path: string; size: number; sha256: string }>;
  child_changes?: { added?: string[]; removed?: string[]; changed?: string[] };
}

export interface ExtensionNotice {
  id: string;
  kind: "snapshot_stale" | "link_conflict";
  session_id: string | null;
  runtime_id: string | null;
  asset_id: string | null;
  plugin_id: string | null;
  reasons: string[];
  created_at: number;
  detail: Record<string, unknown>;
}

export interface ExtensionsSnapshot {
  assets: ExtensionAsset[];
  bindings: ExtensionBinding[];
  view_entries: ExtensionViewEntry[];
  candidates: ExtensionCandidate[];
  bots: ExtensionBot[];
  catalog: {
    source_url: string | null;
    updated_at: number | null;
    entries: number;
    cached: boolean;
  };
  notices: ExtensionNotice[];
  bot_id: string | null;
  runtime_id: string | null;
  generated_at: number;
}

export interface ExtensionsIpc {
  snapshot(request: ExtensionsSnapshotRequest): Promise<ExtensionsSnapshot>;
  pluginInstall(request: PluginInstallRequest): Promise<Record<string, unknown>>;
  pluginTrust(request: PluginTrustRequest): Promise<Record<string, unknown>>;
  pluginUntrust(request: PluginUntrustRequest): Promise<Record<string, unknown>>;
  pluginEnable(request: PluginEnableRequest): Promise<Record<string, unknown>>;
  pluginDisable(request: PluginDisableRequest): Promise<Record<string, unknown>>;
  pluginUpdatePrepare(request: PluginUpdatePrepareRequest): Promise<Record<string, unknown>>;
  pluginUpdateCommit(request: PluginUpdateCommitRequest): Promise<Record<string, unknown>>;
  pluginUpdateDiscard(request: PluginUpdateDiscardRequest): Promise<Record<string, unknown>>;
  pluginRemove(request: PluginRemoveRequest): Promise<Record<string, unknown>>;
  skillImport(request: SkillImportRequest): Promise<Record<string, unknown>>;
  skillTrust(request: SkillTrustRequest): Promise<Record<string, unknown>>;
  skillUntrust(request: SkillUntrustRequest): Promise<Record<string, unknown>>;
  skillUpdate(request: SkillUpdateRequest): Promise<Record<string, unknown>>;
  skillEnable(request: SkillEnableRequest): Promise<Record<string, unknown>>;
  skillDisable(request: SkillDisableRequest): Promise<Record<string, unknown>>;
  skillRemove(request: SkillRemoveRequest): Promise<Record<string, unknown>>;
  mcpAdd(request: McpAddRequest): Promise<Record<string, unknown>>;
  mcpTrust(request: McpTrustRequest): Promise<Record<string, unknown>>;
  mcpUntrust(request: McpUntrustRequest): Promise<Record<string, unknown>>;
  mcpUpdate(request: McpUpdateRequest): Promise<Record<string, unknown>>;
  mcpTest(request: McpTestRequest): Promise<Record<string, unknown>>;
  mcpTools(request: McpToolsRequest): Promise<Record<string, unknown>>;
  mcpEnable(request: McpEnableRequest): Promise<Record<string, unknown>>;
  mcpDisable(request: McpDisableRequest): Promise<Record<string, unknown>>;
  mcpRemove(request: McpRemoveRequest): Promise<Record<string, unknown>>;
  catalogRefresh(request: CatalogRefreshRequest): Promise<Record<string, unknown>>;
}

export const extensionsIpc: ExtensionsIpc = {
  snapshot: (request) => client.extensionsSnapshot<ExtensionsSnapshot>(request),
  pluginInstall: (request) => client.pluginInstall<Record<string, unknown>>(request),
  pluginTrust: (request) => client.pluginTrust<Record<string, unknown>>(request),
  pluginUntrust: (request) => client.pluginUntrust<Record<string, unknown>>(request),
  pluginEnable: (request) => client.pluginEnable<Record<string, unknown>>(request),
  pluginDisable: (request) => client.pluginDisable<Record<string, unknown>>(request),
  pluginUpdatePrepare: (request) =>
    client.pluginUpdatePrepare<Record<string, unknown>>(request),
  pluginUpdateCommit: (request) =>
    client.pluginUpdateCommit<Record<string, unknown>>(request),
  pluginUpdateDiscard: (request) =>
    client.pluginUpdateDiscard<Record<string, unknown>>(request),
  pluginRemove: (request) => client.pluginRemove<Record<string, unknown>>(request),
  skillImport: (request) => client.skillImport<Record<string, unknown>>(request),
  skillTrust: (request) => client.skillTrust<Record<string, unknown>>(request),
  skillUntrust: (request) => client.skillUntrust<Record<string, unknown>>(request),
  skillUpdate: (request) => client.skillUpdate<Record<string, unknown>>(request),
  skillEnable: (request) => client.skillEnable<Record<string, unknown>>(request),
  skillDisable: (request) => client.skillDisable<Record<string, unknown>>(request),
  skillRemove: (request) => client.skillRemove<Record<string, unknown>>(request),
  mcpAdd: (request) => client.mcpAdd<Record<string, unknown>>(request),
  mcpTrust: (request) => client.mcpTrust<Record<string, unknown>>(request),
  mcpUntrust: (request) => client.mcpUntrust<Record<string, unknown>>(request),
  mcpUpdate: (request) => client.mcpUpdate<Record<string, unknown>>(request),
  mcpTest: (request) => client.mcpTest<Record<string, unknown>>(request),
  mcpTools: (request) => client.mcpTools<Record<string, unknown>>(request),
  mcpEnable: (request) => client.mcpEnable<Record<string, unknown>>(request),
  mcpDisable: (request) => client.mcpDisable<Record<string, unknown>>(request),
  mcpRemove: (request) => client.mcpRemove<Record<string, unknown>>(request),
  catalogRefresh: (request) => client.catalogRefresh<Record<string, unknown>>(request),
};

export const EXTENSION_RUNTIMES = ["claude-code", "codex", "deepseek-harness", "grok-build"] as const;
