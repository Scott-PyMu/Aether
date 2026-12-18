/**
 * SSH 服务器管理 IPC 封装。
 *
 * 服务器以 `(host, port, username)` 唯一标识；密码/私钥口令只写 keychain，
 * 工作区通过相同连接三元组归属到服务器。
 */
import { client } from "@aether/protocol";

import type { WorkspaceSummary } from "./workspace";

export type SshServerAuthKind = "password" | "private_key" | "agent";

export interface SshServerSummary {
  server_id: string;
  name: string;
  host: string;
  port: number;
  username: string;
  auth_kind: SshServerAuthKind;
  host_key_policy: string;
  host_key_fingerprint?: string | null;
  remote_os?: string | null;
  remote_arch?: string | null;
  runtime_version?: string | null;
  last_status?: string | null;
  last_error?: string | null;
  created_at: number;
  updated_at: number;
}

export interface SshServerAuthInput {
  kind: SshServerAuthKind;
  password?: string | null;
  key_path?: string | null;
  passphrase?: string | null;
}

export interface SshServerSaveInput {
  server_id?: string;
  name: string;
  host: string;
  port?: number;
  username: string;
  auth: SshServerAuthInput;
  host_key_policy?: "tofu" | "strict";
}

export interface SshServerListResult {
  servers: SshServerSummary[];
}

export interface SshServerDirEntry {
  name: string;
  path: string;
  is_dir?: boolean;
}

export interface SshServerDirectoryResult {
  path: string;
  home: string;
  parent: string | null;
  entries: SshServerDirEntry[];
}

export interface SshServerIpc {
  list(): Promise<SshServerListResult>;
  save(input: SshServerSaveInput): Promise<SshServerSummary>;
  remove(serverId: string): Promise<{ server_id: string; deleted: boolean }>;
  addWorkspace(input: {
    server_id: string;
    name: string;
    root_path: string;
  }): Promise<WorkspaceSummary>;
  listDir(input: {
    server_id: string;
    path?: string;
  }): Promise<SshServerDirectoryResult>;
}

export const sshServersIpc: SshServerIpc = {
  async list() {
    return client.sshServerList<SshServerListResult>({});
  },
  async save(input) {
    return client.sshServerSave<SshServerSummary>(input);
  },
  async remove(serverId) {
    return client.sshServerDelete<{ server_id: string; deleted: boolean }>({
      server_id: serverId,
    });
  },
  async addWorkspace(input) {
    return client.sshServerWorkspaceAdd<WorkspaceSummary>(input);
  },
  async listDir(input) {
    return client.sshServerListDir<SshServerDirectoryResult>(input);
  },
};

export function sshServerEndpoint(server: SshServerSummary): string {
  const port = server.port && server.port !== 22 ? `:${server.port}` : "";
  return `${server.username}@${server.host}${port}`;
}

export function workspaceMatchesServer(
  workspace: WorkspaceSummary,
  server: SshServerSummary,
): boolean {
  return (
    workspace.transport === "ssh" &&
    workspace.ssh_host === server.host &&
    (workspace.ssh_port ?? 22) === (server.port ?? 22) &&
    workspace.ssh_username === server.username
  );
}

export function serverWorkspaces(
  workspaces: WorkspaceSummary[],
  server: SshServerSummary,
): WorkspaceSummary[] {
  return workspaces.filter((workspace) => workspaceMatchesServer(workspace, server));
}
