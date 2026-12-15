/**
 * 设置 → 服务器：先登录保存 SSH 服务器，再在服务器下添加远端工作路径。
 * 工作路径的移除复用 `workspacesIpc.remove`，仍被会话引用的会由核心拒绝。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { t } from "./i18n";
import {
  serverWorkspaces,
  sshServerEndpoint,
  sshServersIpc as productionSshServersIpc,
  type SshServerAuthInput,
  type SshServerAuthKind,
  type SshServerDirEntry,
  type SshServerIpc,
  type SshServerSummary,
} from "./sshServers";
import {
  workspaceErrorOf,
  workspacesIpc as productionWorkspacesIpc,
  type WorkspaceIpcError,
  type WorkspaceSummary,
  type WorkspacesIpc,
} from "./workspace";

export interface ServersPageProps {
  sshServersIpc?: SshServerIpc;
  workspacesIpc?: WorkspacesIpc;
}

function statusKey(status: string | null | undefined): string {
  if (status === "reachable") return "workspace.ssh_status.reachable";
  if (status === "unreachable") return "workspace.ssh_status.unreachable";
  return "workspace.ssh_status.unknown";
}

function authLabel(kind: SshServerAuthKind): string {
  if (kind === "password") return t("servers.auth_password");
  if (kind === "private_key") return t("servers.auth_private_key");
  return t("servers.auth_agent");
}

function basenameOfRemotePath(value: string): string {
  const parts = value.split("/").filter((part) => part.trim().length > 0);
  return parts.at(-1) ?? "workspace";
}

export function ServersPage({
  sshServersIpc: serversIpcProp = productionSshServersIpc,
  workspacesIpc: workspacesIpcProp = productionWorkspacesIpc,
}: ServersPageProps = {}) {
  const [servers, setServers] = useState<SshServerSummary[]>([]);
  const [workspaces, setWorkspaces] = useState<WorkspaceSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<WorkspaceIpcError | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [formOpen, setFormOpen] = useState(false);
  const [name, setName] = useState("");
  const [host, setHost] = useState("");
  const [port, setPort] = useState("22");
  const [username, setUsername] = useState("");
  const [authKind, setAuthKind] = useState<SshServerAuthKind>("password");
  const [password, setPassword] = useState("");
  const [keyPath, setKeyPath] = useState("");
  const [passphrase, setPassphrase] = useState("");
  const [policy, setPolicy] = useState<"tofu" | "strict">("tofu");
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<WorkspaceIpcError | null>(null);

  const [pathServerId, setPathServerId] = useState<string | null>(null);
  const [pathRoot, setPathRoot] = useState("");
  const [pathBusy, setPathBusy] = useState(false);
  const [pathError, setPathError] = useState<WorkspaceIpcError | null>(null);
  const [pathListing, setPathListing] = useState(false);
  const [pathListingError, setPathListingError] = useState<WorkspaceIpcError | null>(null);
  const [pathCurrent, setPathCurrent] = useState<string | null>(null);
  const [pathSelected, setPathSelected] = useState<string | null>(null);
  const [pathHome, setPathHome] = useState<string | null>(null);
  const [pathParent, setPathParent] = useState<string | null>(null);
  const [pathEntries, setPathEntries] = useState<SshServerDirEntry[]>([]);
  const browseSeq = useRef(0);

  const [deleteConfirmId, setDeleteConfirmId] = useState<string | null>(null);
  const [serverBusyId, setServerBusyId] = useState<string | null>(null);
  const [serverError, setServerError] = useState<{
    serverId: string;
    error: WorkspaceIpcError;
  } | null>(null);

  const [workspaceRemoveId, setWorkspaceRemoveId] = useState<string | null>(null);
  const [workspaceBusyId, setWorkspaceBusyId] = useState<string | null>(null);
  const [workspaceError, setWorkspaceError] = useState<{
    workspaceId: string;
    error: WorkspaceIpcError;
  } | null>(null);

  const refresh = useCallback(async () => {
    try {
      const [serverResult, workspaceResult] = await Promise.all([
        serversIpcProp.list(),
        workspacesIpcProp.list(),
      ]);
      setServers(serverResult.servers ?? []);
      setWorkspaces(workspaceResult.workspaces ?? []);
      setError(null);
    } catch (cause) {
      setError(workspaceErrorOf(cause));
    } finally {
      setLoading(false);
    }
  }, [serversIpcProp, workspacesIpcProp]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const resetForm = () => {
    setFormOpen(false);
    setName("");
    setHost("");
    setPort("22");
    setUsername("");
    setAuthKind("password");
    setPassword("");
    setKeyPath("");
    setPassphrase("");
    setPolicy("tofu");
    setFormError(null);
  };

  const authInput = useMemo<SshServerAuthInput>(() => {
    if (authKind === "password") {
      return { kind: "password", password };
    }
    if (authKind === "private_key") {
      return {
        kind: "private_key",
        key_path: keyPath.trim(),
        passphrase: passphrase.trim() || null,
      };
    }
    return { kind: "agent" };
  }, [authKind, keyPath, passphrase, password]);

  const authValid =
    authKind === "password"
      ? password.length > 0
      : authKind === "private_key"
        ? keyPath.trim().length > 0
        : true;
  const parsedPort = Number(port);
  const formValid =
    host.trim().length > 0 &&
    username.trim().length > 0 &&
    authValid &&
    Number.isInteger(parsedPort) &&
    parsedPort > 0 &&
    parsedPort <= 65535;

  const submitServer = async () => {
    if (!formValid || busy) return;
    setBusy(true);
    setFormError(null);
    setError(null);
    setNotice(null);
    try {
      const saved = await serversIpcProp.save({
        name:
          name.trim() ||
          Array.from(`${username.trim()}@${host.trim()}`).slice(0, 64).join(""),
        host: host.trim(),
        port: parsedPort,
        username: username.trim(),
        auth: authInput,
        host_key_policy: policy,
      });
      setServers((previous) => {
        const found = previous.some((item) => item.server_id === saved.server_id);
        return found
          ? previous.map((item) => (item.server_id === saved.server_id ? saved : item))
          : [...previous, saved];
      });
      resetForm();
      setNotice(t("servers.login_success"));
    } catch (cause) {
      setFormError(workspaceErrorOf(cause));
    } finally {
      setBusy(false);
    }
  };

  const browseServerDir = async (serverId: string, path?: string) => {
    const seq = ++browseSeq.current;
    setPathListing(true);
    setPathListingError(null);
    try {
      const result = await serversIpcProp.listDir({
        server_id: serverId,
        ...(path !== undefined ? { path } : {}),
      });
      if (seq !== browseSeq.current) return;
      setPathCurrent(result.path);
      setPathSelected(result.path);
      setPathHome(result.home);
      setPathParent(result.parent ?? null);
      setPathEntries(result.entries ?? []);
      setPathRoot(result.path);
      setPathError(null);
    } catch (cause) {
      if (seq !== browseSeq.current) return;
      setPathListingError(workspaceErrorOf(cause));
    } finally {
      if (seq === browseSeq.current) {
        setPathListing(false);
      }
    }
  };

  const closePathForm = () => {
    browseSeq.current += 1;
    setPathServerId(null);
    setPathRoot("");
    setPathError(null);
    setPathListing(false);
    setPathListingError(null);
    setPathCurrent(null);
    setPathSelected(null);
    setPathHome(null);
    setPathParent(null);
    setPathEntries([]);
  };

  const openPathForm = (server: SshServerSummary) => {
    setPathServerId(server.server_id);
    setPathRoot("");
    setPathError(null);
    setPathListingError(null);
    setPathCurrent(null);
    setPathSelected(null);
    setPathHome(null);
    setPathParent(null);
    setPathEntries([]);
    setDeleteConfirmId(null);
    setNotice(null);
    void browseServerDir(server.server_id);
  };

  const submitPath = async (server: SshServerSummary) => {
    const root = pathRoot.trim();
    if (root.length === 0 || pathBusy) return;
    setPathBusy(true);
    setPathError(null);
    setNotice(null);
    try {
      const workspace = await serversIpcProp.addWorkspace({
        server_id: server.server_id,
        name: basenameOfRemotePath(root),
        root_path: root,
      });
      setWorkspaces((previous) => [
        ...previous.filter((item) => item.workspace_id !== workspace.workspace_id),
        workspace,
      ]);
      closePathForm();
      setNotice(t("servers.workspace_added"));
    } catch (cause) {
      setPathError(workspaceErrorOf(cause));
    } finally {
      setPathBusy(false);
    }
  };

  const deleteServer = async (server: SshServerSummary) => {
    if (serverBusyId !== null) return;
    setServerBusyId(server.server_id);
    setServerError(null);
    setNotice(null);
    try {
      await serversIpcProp.remove(server.server_id);
      setServers((previous) =>
        previous.filter((item) => item.server_id !== server.server_id),
      );
      setDeleteConfirmId(null);
      setNotice(t("servers.deleted"));
    } catch (cause) {
      setServerError({ serverId: server.server_id, error: workspaceErrorOf(cause) });
    } finally {
      setServerBusyId(null);
    }
  };

  const removeWorkspace = async (workspaceId: string) => {
    if (workspaceBusyId !== null) return;
    setWorkspaceBusyId(workspaceId);
    setWorkspaceError(null);
    setNotice(null);
    try {
      await workspacesIpcProp.remove(workspaceId);
      setWorkspaces((previous) =>
        previous.filter((item) => item.workspace_id !== workspaceId),
      );
      setWorkspaceRemoveId(null);
      setNotice(t("servers.workspace_removed"));
    } catch (cause) {
      setWorkspaceError({ workspaceId, error: workspaceErrorOf(cause) });
    } finally {
      setWorkspaceBusyId(null);
    }
  };

  return (
    <section className="servers-page" data-testid="servers-page">
      <div className="mc-head">
        <div>
          <div className="mc-ttl">{t("servers.title")}</div>
          <div className="mc-desc">{t("servers.desc")}</div>
        </div>
        <div className="mc-actions">
          <button
            type="button"
            className="btn-add"
            data-testid="servers-add"
            disabled={busy}
            aria-expanded={formOpen}
            onClick={() => {
              if (formOpen) {
                resetForm();
              } else {
                setFormOpen(true);
                setFormError(null);
                setError(null);
              }
            }}
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M8 3v10M3 8h10" />
            </svg>
            <span>{t("servers.add")}</span>
          </button>
        </div>
      </div>

      {formOpen ? (
        <div className="servers-form" data-testid="servers-form">
          <div className="servers-form-head">
            <h3>{t("servers.form_title")}</h3>
            <button
              type="button"
              className="icon-button"
              aria-label={t("app.action.close")}
              title={t("app.action.close")}
              onClick={resetForm}
            >
              <svg viewBox="0 0 16 16" aria-hidden="true">
                <path d="M4 4l8 8M12 4l-8 8" />
              </svg>
            </button>
          </div>
          <p className="settings-note">{t("workspace.ssh_form_hint")}</p>
          <div className="servers-row">
            <label className="workspace-field servers-field-grow">
              <span className="workspace-field-label">{t("workspace.ssh_name")}</span>
              <input
                data-testid="servers-name"
                placeholder={t("workspace.ssh_name_placeholder")}
                maxLength={64}
                value={name}
                disabled={busy}
                onChange={(event) => setName(event.target.value)}
              />
            </label>
          </div>
          <div className="servers-row">
            <label className="workspace-field servers-field-grow">
              <span className="workspace-field-label">{t("workspace.ssh_host")}</span>
              <input
                data-testid="servers-host"
                placeholder={t("workspace.ssh_host_placeholder")}
                value={host}
                disabled={busy}
                autoFocus
                onChange={(event) => setHost(event.target.value)}
              />
            </label>
            <label className="workspace-field servers-field-port">
              <span className="workspace-field-label">{t("workspace.ssh_port")}</span>
              <input
                data-testid="servers-port"
                inputMode="numeric"
                placeholder={t("workspace.ssh_port_placeholder")}
                value={port}
                disabled={busy}
                onChange={(event) => setPort(event.target.value)}
              />
            </label>
          </div>
          <div className="servers-row">
            <label className="workspace-field servers-field-grow">
              <span className="workspace-field-label">{t("workspace.ssh_username")}</span>
              <input
                data-testid="servers-username"
                placeholder={t("workspace.ssh_username_placeholder")}
                value={username}
                disabled={busy}
                onChange={(event) => setUsername(event.target.value)}
              />
            </label>
            <label className="workspace-field servers-field-grow">
              <span className="workspace-field-label">{t("workspace.ssh_auth")}</span>
              <select
                data-testid="servers-auth"
                value={authKind}
                disabled={busy}
                onChange={(event) => setAuthKind(event.target.value as SshServerAuthKind)}
              >
                <option value="password">{t("workspace.ssh_auth_password")}</option>
                <option value="private_key">{t("workspace.ssh_auth_private_key")}</option>
                <option value="agent">{t("workspace.ssh_auth_agent")}</option>
              </select>
            </label>
          </div>
          {authKind === "password" ? (
            <label className="workspace-field">
              <span className="workspace-field-label">{t("workspace.ssh_password")}</span>
              <input
                data-testid="servers-password"
                type="password"
                placeholder={t("workspace.ssh_password_placeholder")}
                value={password}
                disabled={busy}
                onChange={(event) => setPassword(event.target.value)}
              />
            </label>
          ) : null}
          {authKind === "private_key" ? (
            <>
              <label className="workspace-field">
                <span className="workspace-field-label">{t("workspace.ssh_key_path")}</span>
                <input
                  data-testid="servers-key-path"
                  placeholder={t("workspace.ssh_key_path_placeholder")}
                  value={keyPath}
                  disabled={busy}
                  onChange={(event) => setKeyPath(event.target.value)}
                />
              </label>
              <label className="workspace-field">
                <span className="workspace-field-label">{t("workspace.ssh_passphrase")}</span>
                <input
                  data-testid="servers-passphrase"
                  type="password"
                  placeholder={t("workspace.ssh_passphrase_placeholder")}
                  value={passphrase}
                  disabled={busy}
                  onChange={(event) => setPassphrase(event.target.value)}
                />
              </label>
            </>
          ) : null}
          <label className="workspace-field">
            <span className="workspace-field-label">{t("workspace.ssh_policy")}</span>
            <select
              data-testid="servers-policy"
              value={policy}
              disabled={busy}
              onChange={(event) => setPolicy(event.target.value as "tofu" | "strict")}
            >
              <option value="tofu">{t("workspace.ssh_policy_tofu")}</option>
              <option value="strict">{t("workspace.ssh_policy_strict")}</option>
            </select>
          </label>
          <div className="servers-form-actions">
            <button
              type="button"
              className="btn-primary"
              data-testid="servers-submit"
              disabled={busy || !formValid}
              onClick={() => void submitServer()}
            >
              {busy ? t("servers.logging_in") : t("servers.login")}
            </button>
            <button type="button" data-testid="servers-cancel" disabled={busy} onClick={resetForm}>
              {t("app.action.cancel")}
            </button>
          </div>
          {formError ? (
            <p
              className="settings-error"
              data-testid="servers-form-error"
              data-code={formError.code}
              role="alert"
            >
              {formError.message}
            </p>
          ) : null}
        </div>
      ) : null}

      {error ? (
        <p
          className="settings-error"
          data-testid="servers-error"
          data-code={error.code}
          role="alert"
        >
          {error.message}
        </p>
      ) : null}
      {notice ? (
        <p className="settings-notice" data-testid="servers-notice" role="status">
          {notice}
        </p>
      ) : null}

      {loading ? (
        <p className="servers-loading">{t("workspace.loading_workspaces")}</p>
      ) : servers.length === 0 ? (
        <div className="servers-empty" data-testid="servers-empty">
          <h3>{t("servers.empty")}</h3>
          <p>{t("servers.empty_hint")}</p>
        </div>
      ) : (
        <div className="servers-list">
          {servers.map((server) => {
            const linked = serverWorkspaces(workspaces, server);
            const endpoint = sshServerEndpoint(server);
            const deleting = serverBusyId === server.server_id;
            const platform = [server.remote_os, server.remote_arch]
              .filter((value): value is string => Boolean(value && value.trim()))
              .join(" / ");
            return (
              <article
                key={server.server_id}
                className="server-card"
                data-testid="ssh-server-card"
                data-server-id={server.server_id}
                data-status={server.last_status ?? "unknown"}
              >
                <header className="server-card-head">
                  <div className="server-card-title">
                    <span className="server-mark" aria-hidden="true">
                      <svg viewBox="0 0 16 16">
                        <rect x="2" y="2.2" width="12" height="4.7" rx="1.4" />
                        <rect x="2" y="9.1" width="12" height="4.7" rx="1.4" />
                        <path d="M4.4 4.55h.01M4.4 11.45h.01M8.2 4.55h3.6M8.2 11.45h3.6" />
                      </svg>
                    </span>
                    <div className="server-card-name-wrap">
                      <h3 data-testid="servers-name-label">{server.name}</h3>
                      <span className="server-endpoint" data-testid="servers-endpoint">
                        {endpoint}
                      </span>
                    </div>
                  </div>
                  <span
                    className={`server-status status-${server.last_status ?? "unknown"}`}
                    data-testid="servers-status"
                  >
                    {t(statusKey(server.last_status))}
                  </span>
                </header>
                <div className="server-meta">
                  <span>{authLabel(server.auth_kind)}</span>
                  {platform ? (
                    <span>
                      {t("servers.platform")}
                      {t("app.punct.colon")}
                      {platform}
                    </span>
                  ) : null}
                  {server.runtime_version ? (
                    <span>
                      {t("servers.runtime")} {server.runtime_version}
                    </span>
                  ) : null}
                  <span>{t("servers.workspace_count", { p0: String(linked.length) })}</span>
                </div>
                <div className="server-actions">
                  <button
                    type="button"
                    className="btn-add"
                    data-testid="server-add-workspace"
                    disabled={busy || pathBusy || server.last_status === "unreachable"}
                    onClick={() => openPathForm(server)}
                  >
                    <svg viewBox="0 0 16 16" aria-hidden="true">
                      <path d="M8 3v10M3 8h10" />
                    </svg>
                    <span>{t("servers.add_workspace")}</span>
                  </button>
                  <button
                    type="button"
                    className="server-delete-btn"
                    data-testid="server-delete"
                    disabled={deleting || linked.length > 0}
                    title={linked.length > 0 ? t("servers.delete_blocked") : undefined}
                    onClick={() => {
                      setDeleteConfirmId(
                        deleteConfirmId === server.server_id ? null : server.server_id,
                      );
                      setServerError(null);
                    }}
                  >
                    {deleting ? t("servers.deleting") : t("servers.delete")}
                  </button>
                </div>
                {linked.length > 0 ? (
                  <p className="settings-note server-delete-hint">
                    {t("servers.delete_blocked")}
                  </p>
                ) : null}
                {deleteConfirmId === server.server_id ? (
                  <div className="server-confirm" data-testid="server-delete-confirm-box">
                    <span>{t("servers.delete_confirm")}</span>
                    <button
                      type="button"
                      className="btn-danger"
                      data-testid="server-delete-confirm"
                      disabled={deleting}
                      onClick={() => void deleteServer(server)}
                    >
                      {t("app.action.confirm_delete")}
                    </button>
                    <button
                      type="button"
                      data-testid="server-delete-cancel"
                      disabled={deleting}
                      onClick={() => setDeleteConfirmId(null)}
                    >
                      {t("app.action.cancel")}
                    </button>
                  </div>
                ) : null}
                {serverError?.serverId === server.server_id ? (
                  <p
                    className="settings-error"
                    data-testid="servers-server-error"
                    data-code={serverError.error.code}
                    role="alert"
                  >
                    {serverError.error.message}
                  </p>
                ) : null}

                {pathServerId === server.server_id ? (
                  <div className="server-path-form" data-testid="servers-path-form">
                    <h4>{t("servers.workspace_form_title", { p0: server.name })}</h4>
                    <div className="workspace-field">
                      <span className="workspace-field-label">
                        {t("servers.workspace_root")}
                      </span>
                      <div className="servers-path-input-row">
                        <input
                          data-testid="servers-path-root"
                          placeholder={t("servers.workspace_root_placeholder")}
                          value={pathRoot}
                          disabled={pathBusy || pathListing}
                          autoFocus
                          onChange={(event) => {
                            setPathRoot(event.target.value);
                            setPathSelected(null);
                            setPathError(null);
                          }}
                          onKeyDown={(event) => {
                            if (event.key === "Enter") {
                              event.preventDefault();
                              void browseServerDir(server.server_id, pathRoot.trim() || undefined);
                            }
                          }}
                        />
                        <button
                          type="button"
                          className="servers-path-go"
                          data-testid="servers-path-go"
                          disabled={pathBusy || pathListing}
                          onClick={() =>
                            void browseServerDir(server.server_id, pathRoot.trim() || undefined)
                          }
                        >
                          {t("servers.browse_go")}
                        </button>
                      </div>
                      <span className="servers-path-hint">{t("servers.browse_hint")}</span>
                    </div>
                    <div className="server-path-browser" data-testid="servers-path-browser">
                      <div className="server-path-browser-head">
                        <span className="server-path-browser-title">
                          {t("servers.browse_title")}
                        </span>
                        <div className="server-path-browser-actions">
                          <button
                            type="button"
                            data-testid="servers-path-home"
                            disabled={pathBusy || pathListing || !pathHome}
                            onClick={() => {
                              if (pathHome) void browseServerDir(server.server_id, pathHome);
                            }}
                          >
                            {t("servers.browse_home")}
                          </button>
                          <button
                            type="button"
                            data-testid="servers-path-up"
                            disabled={pathBusy || pathListing || !pathParent}
                            onClick={() => {
                              if (pathParent) void browseServerDir(server.server_id, pathParent);
                            }}
                          >
                            {t("servers.browse_up")}
                          </button>
                          <button
                            type="button"
                            data-testid="servers-path-refresh"
                            disabled={pathBusy || pathListing}
                            onClick={() =>
                              void browseServerDir(
                                server.server_id,
                                pathCurrent ?? (pathRoot.trim() || undefined),
                              )
                            }
                          >
                            {t("servers.browse_refresh")}
                          </button>
                        </div>
                      </div>
                      {pathListing ? (
                        <p className="server-path-browser-status" data-testid="servers-path-loading">
                          {t("servers.browse_loading")}
                        </p>
                      ) : null}
                      {pathListingError ? (
                        <div className="server-path-browser-error">
                          <p
                            className="settings-error"
                            data-testid="servers-path-list-error"
                            data-code={pathListingError.code}
                            role="alert"
                          >
                            {pathListingError.message}
                          </p>
                          <button
                            type="button"
                            data-testid="servers-path-retry"
                            disabled={pathBusy || pathListing}
                            onClick={() =>
                              void browseServerDir(
                                server.server_id,
                                pathCurrent ?? (pathRoot.trim() || undefined),
                              )
                            }
                          >
                            {t("servers.browse_retry")}
                          </button>
                        </div>
                      ) : null}
                      {!pathListing && !pathListingError && pathCurrent && pathEntries.length === 0 ? (
                        <p className="server-path-browser-status" data-testid="servers-path-empty">
                          {t("servers.browse_empty")}
                        </p>
                      ) : null}
                      {pathEntries.length > 0 ? (
                        <ul className="server-path-list" data-testid="servers-path-list">
                          {pathEntries.map((entry) => (
                            <li key={entry.path}>
                              <button
                                type="button"
                                className={
                                  entry.path === pathSelected
                                    ? "server-path-entry selected"
                                    : "server-path-entry"
                                }
                                data-testid="servers-path-entry"
                                data-path={entry.path}
                                data-selected={String(entry.path === pathSelected)}
                                aria-pressed={entry.path === pathSelected}
                                disabled={pathBusy || pathListing}
                                onClick={() => {
                                  setPathSelected(entry.path);
                                  setPathRoot(entry.path);
                                  setPathError(null);
                                }}
                                onDoubleClick={() => void browseServerDir(server.server_id, entry.path)}
                              >
                                <svg viewBox="0 0 16 16" aria-hidden="true">
                                  <path d="M1.8 3.8h4l1.3 1.4h7.1v7H1.8v-8.4z" />
                                </svg>
                                <span className="server-path-entry-name">{entry.name}</span>
                                {entry.path === pathSelected ? (
                                  <span className="server-path-entry-check" aria-hidden="true">
                                    ✓
                                  </span>
                                ) : null}
                              </button>
                            </li>
                          ))}
                        </ul>
                      ) : null}
                      {pathCurrent ? (
                        <div className="server-path-current" data-testid="servers-path-current">
                          <span>{t("servers.browse_current")}</span>
                          <code title={pathCurrent}>{pathCurrent}</code>
                        </div>
                      ) : null}
                    </div>
                    <div className="servers-form-actions">
                      <button
                        type="button"
                        className="btn-primary"
                        data-testid="servers-path-submit"
                        disabled={pathBusy || pathListing || pathRoot.trim().length === 0}
                        onClick={() => void submitPath(server)}
                      >
                        {pathBusy ? t("servers.workspace_adding") : t("servers.workspace_submit")}
                      </button>
                      <button
                        type="button"
                        data-testid="servers-path-cancel"
                        disabled={pathBusy}
                        onClick={closePathForm}
                      >
                        {t("app.action.cancel")}
                      </button>
                    </div>
                    {pathError ? (
                      <p
                        className="settings-error"
                        data-testid="servers-path-error"
                        data-code={pathError.code}
                        role="alert"
                      >
                        {pathError.message}
                      </p>
                    ) : null}
                  </div>
                ) : null}

                <section className="server-workspaces">
                  <h4>{t("servers.workspaces")}</h4>
                  {linked.length === 0 ? (
                    <p className="server-workspace-empty" data-testid="servers-workspace-empty">
                      {t("servers.workspace_empty")}
                    </p>
                  ) : (
                    <ul className="server-workspace-list">
                      {linked.map((workspace) => (
                        <li
                          key={workspace.workspace_id}
                          className="server-workspace-item"
                          data-testid="server-workspace-item"
                          data-workspace-id={workspace.workspace_id}
                        >
                          <div className="server-workspace-info">
                            <span className="server-workspace-name">{workspace.name}</span>
                            <span className="server-workspace-path" title={workspace.root_path}>
                              {workspace.root_path}
                            </span>
                          </div>
                          {workspaceRemoveId === workspace.workspace_id ? (
                            <div className="server-confirm">
                              <span>{t("servers.workspace_remove_confirm")}</span>
                              <button
                                type="button"
                                className="btn-danger"
                                data-testid="server-workspace-remove-confirm"
                                disabled={workspaceBusyId !== null}
                                onClick={() => void removeWorkspace(workspace.workspace_id)}
                              >
                                {t("app.action.confirm_delete")}
                              </button>
                              <button
                                type="button"
                                data-testid="server-workspace-remove-cancel"
                                onClick={() => setWorkspaceRemoveId(null)}
                              >
                                {t("app.action.cancel")}
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              data-testid="server-workspace-remove"
                              disabled={workspaceBusyId !== null}
                              onClick={() => {
                                setWorkspaceRemoveId(workspace.workspace_id);
                                setWorkspaceError(null);
                              }}
                            >
                              {t("servers.workspace_remove")}
                            </button>
                          )}
                          {workspaceError?.workspaceId === workspace.workspace_id ? (
                            <p
                              className="settings-error"
                              data-testid="servers-workspace-error"
                              data-code={workspaceError.error.code}
                              role="alert"
                            >
                              {workspaceError.error.message}
                            </p>
                          ) : null}
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
