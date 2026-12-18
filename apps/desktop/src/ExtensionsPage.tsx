/**
 * ADR-047 æ‰©å±•ä¸­å¿ƒç®¡ç†é¢ã€‚
 */
import { useCallback, useEffect, useMemo, useState } from "react";

import {
  EXTENSION_RUNTIMES,
  extensionsIpc as productionExtensionsIpc,
  type ExtensionAsset,
  type ExtensionBinding,
  type ExtensionCandidate,
  type ExtensionsIpc,
  type ExtensionsSnapshot,
} from "./extensions";
import { t } from "./i18n";
import { describeIpcError, ipcErrorCode } from "./startup";

export interface ExtensionsPageProps {
  ipc?: ExtensionsIpc;
  onBack: () => void;
}

type InstallSource = "local" | "zip" | "git" | "catalog";
type ExtensionDialog = "plugin" | "skill" | "mcp" | null;

const RUNTIME_META: Record<
  string,
  { label: string; short: string; tone: string }
> = {
  "claude-code": {
    label: "Claude Code",
    short: "Cl",
    tone: "var(--brand-claude)",
  },
  codex: { label: "Codex", short: "Cx", tone: "var(--brand-codex)" },
  "deepseek-harness": {
    label: "DeepSeek Harness",
    short: "Ds",
    tone: "var(--brand-dsh)",
  },
  "grok-build": {
    label: "Grok Build",
    short: "Gk",
    tone: "var(--brand-fallback)",
  },
};

function runtimeMeta(runtimeId: string): { label: string; short: string; tone: string } {
  return (
    RUNTIME_META[runtimeId] ?? {
      label: runtimeId,
      short: runtimeId.slice(0, 2),
      tone: "var(--brand-fallback)",
    }
  );
}

function agentIconTitle(
  runtimeId: string,
  support: ExtensionAsset["support"][number] | undefined,
  binding: ExtensionBinding | undefined,
): string {
  const meta = runtimeMeta(runtimeId);
  if (support && !support.supported) {
    return `${meta.label} Â· ${t("extensions.not_available")}${support.reason ? ` (${support.reason})` : ""}`;
  }
  if (binding?.enabled) {
    return `${meta.label} Â· ${t("extensions.enabled")} Â· ${binding.sync_status}`;
  }
  return `${meta.label} Â· ${t("extensions.disabled")}`;
}

function kindLabel(kind: ExtensionAsset["kind"]): string {
  switch (kind) {
    case "plugin":
      return t("extensions.kind_plugin");
    case "skill":
      return t("extensions.kind_skill");
    case "mcp":
      return t("extensions.kind_mcp");
    default:
      return kind;
  }
}

function trustLabel(state: ExtensionAsset["trust_state"]): string {
  switch (state) {
    case "trusted":
      return t("extensions.trusted");
    case "changed":
      return t("extensions.changed");
    default:
      return t("extensions.untrusted");
  }
}

export function ExtensionsPage({
  ipc = productionExtensionsIpc,
  onBack,
}: ExtensionsPageProps) {
  const [snapshot, setSnapshot] = useState<ExtensionsSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [filter, setFilter] = useState<"all" | ExtensionAsset["kind"]>("all");
  const [query, setQuery] = useState("");
  const [dialog, setDialog] = useState<ExtensionDialog>(null);
  const [detailKey, setDetailKey] = useState<string | null>(null);
  const [source, setSource] = useState<InstallSource>("local");
  const [sourcePath, setSourcePath] = useState("");
  const [gitUrl, setGitUrl] = useState("");
  const [branch, setBranch] = useState("");
  const [catalogId, setCatalogId] = useState("");
  const [mcpName, setMcpName] = useState("");
  const [mcpTransport, setMcpTransport] = useState<"stdio" | "streamable_http">("stdio");
  const [mcpCommand, setMcpCommand] = useState("");
  const [mcpArgs, setMcpArgs] = useState("");
  const [mcpEnv, setMcpEnv] = useState("");
  const [mcpUrl, setMcpUrl] = useState("");
  const [mcpHeaders, setMcpHeaders] = useState("");
  const [mcpToolsResult, setMcpToolsResult] = useState<Record<string, unknown> | null>(null);

  const reportError = useCallback((failure: unknown) => {
    setError(describeIpcError(failure));
    setErrorCode(ipcErrorCode(failure));
  }, []);
  const clearMessages = useCallback(() => {
    setError(null);
    setErrorCode(null);
    setNotice(null);
  }, []);

  const reload = useCallback(async () => {
    setLoading(true);
    try {
      const next = await ipc.snapshot({});
      setSnapshot(next);
    } catch (failure) {
      reportError(failure);
    } finally {
      setLoading(false);
    }
  }, [ipc, reportError]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const runAction = useCallback(
    async (action: () => Promise<unknown>, successKey: string): Promise<boolean> => {
      clearMessages();
      setBusy(true);
      try {
        await action();
        setNotice(t(successKey));
        await reload();
        return true;
      } catch (failure) {
        reportError(failure);
        return false;
      } finally {
        setBusy(false);
      }
    },
    [clearMessages, reload, reportError],
  );

  const openDialog = useCallback(
    (kind: Exclude<ExtensionDialog, null>) => {
      clearMessages();
      setDialog(kind);
    },
    [clearMessages],
  );

  const bindingFor = useCallback(
    (asset: ExtensionAsset, runtimeId: string): ExtensionBinding | undefined =>
      snapshot?.bindings.find(
        (binding) =>
          binding.kind === asset.kind &&
          binding.asset_id === asset.id &&
          binding.runtime_id === runtimeId,
      ),
    [snapshot],
  );

  const bindingsFor = useCallback(
    (asset: ExtensionAsset): ExtensionBinding[] =>
      (snapshot?.bindings ?? []).filter(
        (binding) => binding.kind === asset.kind && binding.asset_id === asset.id,
      ),
    [snapshot],
  );

  const assets = useMemo(() => {
    const list = snapshot?.assets ?? [];
    const normalized = query.trim().toLowerCase();
    return list.filter((asset) => {
      if (filter !== "all" && asset.kind !== filter) return false;
      if (normalized && !asset.name.toLowerCase().includes(normalized)) return false;
      return true;
    });
  }, [filter, query, snapshot]);

  const detailAsset = useMemo(
    () =>
      detailKey === null
        ? null
        : snapshot?.assets.find((asset) => `${asset.kind}:${asset.id}` === detailKey) ?? null,
    [detailKey, snapshot],
  );

  const installRequestBase = useMemo(
    () => ({
      source,
      path: source === "local" || source === "zip" ? sourcePath.trim() : undefined,
      git_url: source === "git" ? gitUrl.trim() : undefined,
      branch: source === "git" && branch.trim() ? branch.trim() : undefined,
      catalog_id: source === "catalog" ? catalogId.trim() : undefined,
    }),
    [branch, catalogId, gitUrl, source, sourcePath],
  );

  const trustAsset = useCallback(
    (asset: ExtensionAsset) => {
      const payload = {
        expected_hash: asset.hash,
        expected_trust_epoch: asset.trust_epoch,
      };
      if (asset.kind === "plugin") {
        return runAction(
          () => ipc.pluginTrust({ plugin_id: asset.id, ...payload }),
          "extensions.notice_trusted",
        );
      }
      if (asset.kind === "skill") {
        return runAction(
          () => ipc.skillTrust({ skill_id: asset.id, ...payload }),
          "extensions.notice_trusted",
        );
      }
      return runAction(
        () => ipc.mcpTrust({ server_id: asset.id, ...payload }),
        "extensions.notice_trusted",
      );
    },
    [ipc, runAction],
  );

  const untrustAsset = useCallback(
    (asset: ExtensionAsset) => {
      const payload = { expected_trust_epoch: asset.trust_epoch };
      if (asset.kind === "plugin") {
        return runAction(
          () => ipc.pluginUntrust({ plugin_id: asset.id, ...payload }),
          "extensions.notice_untrusted",
        );
      }
      if (asset.kind === "skill") {
        return runAction(
          () => ipc.skillUntrust({ skill_id: asset.id, ...payload }),
          "extensions.notice_untrusted",
        );
      }
      return runAction(
        () => ipc.mcpUntrust({ server_id: asset.id, ...payload }),
        "extensions.notice_untrusted",
      );
    },
    [ipc, runAction],
  );

  const toggleBinding = useCallback(
    (asset: ExtensionAsset, runtimeId: string, enable: boolean) => {
      if (asset.kind === "plugin") {
        if (enable) {
          return runAction(
            () =>
              ipc.pluginEnable({
                plugin_id: asset.id,
                runtime_id: runtimeId,
                expected_trust_epoch: asset.trust_epoch,
              }),
            "extensions.notice_enabled",
          );
        }
        return runAction(
          () => ipc.pluginDisable({ plugin_id: asset.id, runtime_id: runtimeId }),
          "extensions.notice_disabled",
        );
      }
      if (asset.kind === "skill") {
        if (enable) {
          return runAction(
            () =>
              ipc.skillEnable({
                skill_id: asset.id,
                runtime_id: runtimeId,
                expected_trust_epoch: asset.trust_epoch,
              }),
            "extensions.notice_enabled",
          );
        }
        return runAction(
          () => ipc.skillDisable({ skill_id: asset.id, runtime_id: runtimeId }),
          "extensions.notice_disabled",
        );
      }
      if (enable) {
        return runAction(
          () =>
            ipc.mcpEnable({
              server_id: asset.id,
              runtime_id: runtimeId,
              expected_trust_epoch: asset.trust_epoch,
            }),
          "extensions.notice_enabled",
        );
      }
      return runAction(
        () => ipc.mcpDisable({ server_id: asset.id, runtime_id: runtimeId }),
        "extensions.notice_disabled",
      );
    },
    [ipc, runAction],
  );

  const removeAsset = useCallback(
    (asset: ExtensionAsset) => {
      if (asset.kind === "plugin") {
        return runAction(
          () => ipc.pluginRemove({ plugin_id: asset.id }),
          "extensions.notice_removed",
        );
      }
      if (asset.kind === "skill") {
        return runAction(
          () => ipc.skillRemove({ skill_id: asset.id }),
          "extensions.notice_removed",
        );
      }
      return runAction(
        () => ipc.mcpRemove({ server_id: asset.id }),
        "extensions.notice_removed",
      );
    },
    [ipc, runAction],
  );

  const installPlugin = useCallback(async () => {
    const ok = await runAction(
      () => ipc.pluginInstall(installRequestBase),
      "extensions.notice_installed",
    );
    if (ok) setDialog(null);
  }, [installRequestBase, ipc, runAction]);

  const importSkill = useCallback(async () => {
    const ok = await runAction(
      () => ipc.skillImport(installRequestBase),
      "extensions.notice_imported",
    );
    if (ok) setDialog(null);
  }, [installRequestBase, ipc, runAction]);

  const addMcp = useCallback(async () => {
    let args: string[] | undefined;
    if (mcpTransport === "stdio" && mcpArgs.trim()) {
      try {
        const parsed = JSON.parse(mcpArgs);
        if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== "string")) {
          throw new Error("args must be string[]");
        }
        args = parsed;
      } catch {
        setError(t("extensions.error_args_json"));
        setErrorCode("invalid_json");
        return;
      }
    }
    let env: Record<string, string> | undefined;
    if (mcpTransport === "stdio" && mcpEnv.trim()) {
      try {
        const parsed = JSON.parse(mcpEnv);
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("env must be object");
        }
        const entries = Object.entries(parsed as Record<string, unknown>);
        if (entries.some(([, value]) => typeof value !== "string")) {
          throw new Error("env values must be strings");
        }
        env = Object.fromEntries(entries.map(([key, value]) => [key, value as string]));
      } catch {
        setError(t("extensions.error_env_json"));
        setErrorCode("invalid_json");
        return;
      }
    }
    let headers: Record<string, string> | undefined;
    if (mcpTransport === "streamable_http" && mcpHeaders.trim()) {
      try {
        const parsed = JSON.parse(mcpHeaders);
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("headers must be object");
        }
        headers = Object.fromEntries(
          Object.entries(parsed as Record<string, unknown>).map(([key, value]) => [key, String(value)]),
        );
      } catch {
        setError(t("extensions.error_headers_json"));
        setErrorCode("invalid_json");
        return;
      }
    }
    const ok = await runAction(
      () =>
        ipc.mcpAdd({
          name: mcpName.trim(),
          transport: mcpTransport,
          command: mcpTransport === "stdio" ? mcpCommand.trim() : undefined,
          args: mcpTransport === "stdio" ? args ?? [] : undefined,
          env: mcpTransport === "stdio" ? env ?? {} : undefined,
          url: mcpTransport === "streamable_http" ? mcpUrl.trim() : undefined,
          headers: mcpTransport === "streamable_http" ? headers ?? {} : undefined,
        }),
      "extensions.notice_mcp_added",
    );
    if (ok) setDialog(null);
  }, [ipc, mcpArgs, mcpCommand, mcpEnv, mcpHeaders, mcpName, mcpTransport, mcpUrl, runAction]);

  const prepareUpdate = useCallback(
    (plugin: ExtensionAsset) =>
      runAction(
        () => ipc.pluginUpdatePrepare({ plugin_id: plugin.id }),
        "extensions.notice_prepare",
      ),
    [ipc, runAction],
  );

  const commitUpdate = useCallback(
    (candidate: ExtensionCandidate) =>
      runAction(
        () =>
          ipc.pluginUpdateCommit({
            plugin_id: candidate.plugin_id,
            expected_candidate_id: candidate.candidate_id,
            expected_hash: candidate.new_hash,
          }),
        "extensions.notice_committed",
      ),
    [ipc, runAction],
  );

  const discardUpdate = useCallback(
    (candidate: ExtensionCandidate) =>
      runAction(
        () =>
          ipc.pluginUpdateDiscard({
            plugin_id: candidate.plugin_id,
            expected_candidate_id: candidate.candidate_id,
            expected_hash: candidate.new_hash,
          }),
        "extensions.notice_discarded",
      ),
    [ipc, runAction],
  );

  const testMcp = useCallback(
    (serverId: string, toolsOnly: boolean) => {
      clearMessages();
      setBusy(true);
      const action = toolsOnly
        ? ipc.mcpTools({ server_id: serverId })
        : ipc.mcpTest({ server_id: serverId });
      void action
        .then((result) => {
          setMcpToolsResult(result);
          setNotice(t("extensions.notice_mcp_tested"));
          return reload();
        })
        .catch((failure) => reportError(failure))
        .finally(() => setBusy(false));
    },
    [clearMessages, ipc, reload, reportError],
  );

  const hasSideContent = Boolean(mcpToolsResult) || (snapshot?.candidates.length ?? 0) > 0;
  const dialogTitle =
    dialog === "mcp"
      ? t("extensions.mcp_add_title")
      : dialog === "skill"
        ? t("extensions.import_skill")
        : t("extensions.install_plugin");

  return (
    <div className="overlay" data-testid="overlay-extensions">
      <section
        className="extensions-page"
        data-testid="extensions-hub"
        role="dialog"
        aria-modal="true"
      >
        <header className="extensions-header">
          <button type="button" data-testid="extensions-back" onClick={onBack}>
            {t("extensions.back")}
          </button>
          <h1>{t("extensions.title")}</h1>
          <div className="extensions-header-actions">
            <button
              type="button"
              data-testid="extensions-refresh"
              disabled={busy}
              onClick={() => void reload()}
            >
              {t("extensions.refresh")}
            </button>
          </div>
        </header>

        {error ? (
          <p
            className="extensions-error"
            data-testid="extension-error"
            data-error-code={errorCode ?? ""}
          >
            {error}
          </p>
        ) : null}
        {notice ? (
          <p className="extensions-notice" data-testid="extension-notice">
            {notice}
          </p>
        ) : null}

        <div className="extensions-toolbar">
          <input
            data-testid="extensions-search"
            placeholder={t("extensions.search")}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          {(["all", "plugin", "skill", "mcp"] as const).map((kind) => (
            <button
              key={kind}
              type="button"
              data-testid={`extensions-filter-${kind}`}
              data-active={String(filter === kind)}
              onClick={() => setFilter(kind)}
            >
              {kind === "all" ? t("extensions.filter_all") : kindLabel(kind)}
            </button>
          ))}
          {filter === "plugin" ? (
            <button
              type="button"
              className="extensions-entry-action"
              data-testid="extensions-install-entry"
              title={t("extensions.install_plugin")}
              aria-label={t("extensions.install_plugin")}
              disabled={busy}
              onClick={() => openDialog("plugin")}
            >
              +
            </button>
          ) : null}
          {filter === "skill" ? (
            <button
              type="button"
              className="extensions-entry-action"
              data-testid="extensions-skill-entry"
              title={t("extensions.import_skill")}
              aria-label={t("extensions.import_skill")}
              disabled={busy}
              onClick={() => openDialog("skill")}
            >
              +
            </button>
          ) : null}
          {filter === "mcp" ? (
            <button
              type="button"
              className="extensions-entry-action"
              data-testid="extensions-mcp-entry"
              title={t("extensions.mcp_add")}
              aria-label={t("extensions.mcp_add")}
              disabled={busy}
              onClick={() => openDialog("mcp")}
            >
              +
            </button>
          ) : null}
          <button
            type="button"
            data-testid="extensions-catalog"
            disabled={busy}
            onClick={() =>
              void runAction(
                () => ipc.catalogRefresh({}),
                "extensions.notice_catalog",
              )
            }
          >
            {t("extensions.catalog_refresh")}
          </button>
          {snapshot?.catalog.source_url ? (
            <span data-testid="extensions-catalog-state">
              {snapshot.catalog.source_url} ({snapshot.catalog.entries})
            </span>
          ) : null}
        </div>

        {snapshot && snapshot.notices.length > 0 ? (
          <section className="extensions-notices" data-testid="extension-snapshot-stale">
            <h2>{t("extensions.notices")}</h2>
            <ul>
              {snapshot.notices.slice(0, 5).map((item) => (
                <li key={item.id} data-kind={item.kind}>
                  {item.kind}: {item.reasons.join(", ")}
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        <div
          className={hasSideContent ? "extensions-layout has-side" : "extensions-layout"}
        >
          <div className="extensions-list" data-testid="extensions-list">
            {loading ? <p>{t("extensions.loading")}</p> : null}
            {!loading && assets.length === 0 ? (
              <p data-testid="extensions-empty">{t("extensions.empty")}</p>
            ) : null}
            {assets.map((asset) => {
              const inherited =
                asset.kind !== "plugin" && Boolean(asset.owner_plugin_id) && Boolean(asset.inherited_trust);
              const supports = (
                asset.support.length > 0
                  ? asset.support
                  : EXTENSION_RUNTIMES.map((runtimeId) => ({
                      runtime_id: runtimeId,
                      supported: true,
                      reason: null,
                    }))
              ).slice(0, 5);
              return (
                <article
                  key={`${asset.kind}:${asset.id}`}
                  className="extension-card"
                  data-testid="extension-detail"
                  data-kind={asset.kind}
                  data-asset-id={asset.id}
                  data-trust-state={asset.trust_state}
                >
                  <button
                    type="button"
                    className="extension-card-main"
                    data-testid="extension-open-detail"
                    aria-label={`${asset.name} ${t("extensions.detail_title")}`}
                    onClick={() => {
                      clearMessages();
                      setDetailKey(`${asset.kind}:${asset.id}`);
                    }}
                  >
                    <header>
                      <strong>{asset.name}</strong>
                      <span>{kindLabel(asset.kind)}</span>
                      {asset.version ? (
                        <span>{t("extensions.version_label", { p0: asset.version })}</span>
                      ) : null}
                      <span data-testid="extension-trust-state">
                        {inherited ? t("extensions.inherited_trust") : trustLabel(asset.trust_state)}
                      </span>
                    </header>
                    <div className="extension-agents" data-testid="extension-agent-icons">
                      {supports.map((support) => {
                        const meta = runtimeMeta(support.runtime_id);
                        const binding = bindingFor(asset, support.runtime_id);
                        const title = agentIconTitle(support.runtime_id, support, binding);
                        return (
                          <span
                            key={support.runtime_id}
                            className="extension-agent-icon"
                            data-testid="extension-agent-icon"
                            data-runtime-id={support.runtime_id}
                            data-supported={String(support.supported)}
                            data-enabled={String(Boolean(binding?.enabled))}
                            title={title}
                            aria-label={title}
                            style={{ color: support.supported ? meta.tone : undefined }}
                          >
                            <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
                              <circle cx="8" cy="5" r="2.5" fill="currentColor" />
                              <path
                                d="M3.5 13.5c.6-3 2.4-4.5 4.5-4.5s3.9 1.5 4.5 4.5"
                                fill="none"
                                stroke="currentColor"
                                strokeWidth="1.6"
                                strokeLinecap="round"
                              />
                            </svg>
                            <span>{meta.short}</span>
                          </span>
                        );
                      })}
                    </div>
                  </button>
                </article>
              );
            })}
          </div>

          {hasSideContent ? (
            <aside className="extensions-side">
              {snapshot && snapshot.candidates.length > 0 ? (
              <section data-testid="extensions-updates">
                <h2>{t("extensions.updates_title")}</h2>
                {snapshot.candidates.map((candidate) => (
                  <div key={candidate.candidate_id} data-testid="extension-update-candidate">
                    <p>
                      {candidate.plugin_name ?? candidate.plugin_id} â†’ {String(candidate.version ?? "")} (
                      {candidate.stage})
                    </p>
                    <p className="extension-hash">{candidate.new_hash}</p>
                    <div className="extension-actions">
                      <button
                        type="button"
                        data-testid="extension-update"
                        disabled={busy || candidate.stage !== "staged"}
                        onClick={() => void commitUpdate(candidate)}
                      >
                        {t("extensions.commit_update")}
                      </button>
                      <button
                        type="button"
                        data-testid="extension-discard"
                        disabled={busy || !["staged", "discarding"].includes(candidate.stage)}
                        onClick={() => void discardUpdate(candidate)}
                      >
                        {t("extensions.discard_update")}
                      </button>
                    </div>
                  </div>
                ))}
              </section>
              ) : null}

              {mcpToolsResult ? (
                <section data-testid="mcp-tools-result">
                  <h2>{t("extensions.mcp_tools_result")}</h2>
                  <pre>{JSON.stringify(mcpToolsResult, null, 2)}</pre>
                </section>
              ) : null}
            </aside>
          ) : null}
        </div>

        {detailAsset ? (() => {
          const asset = detailAsset;
          const inherited =
            asset.kind !== "plugin" &&
            Boolean(asset.owner_plugin_id) &&
            Boolean(asset.inherited_trust);
          const supports =
            asset.support.length > 0
              ? asset.support
              : EXTENSION_RUNTIMES.map((runtimeId) => ({
                  runtime_id: runtimeId,
                  supported: true,
                  reason: null,
                }));
          const bindings = bindingsFor(asset);
          const viewEntries = (snapshot?.view_entries ?? []).filter(
            (entry) =>
              entry.skill_id === asset.id ||
              entry.plugin_id === asset.id ||
              (asset.owner_plugin_id !== undefined &&
                asset.owner_plugin_id !== null &&
                entry.plugin_id === asset.owner_plugin_id),
          );
          return (
            <div
              className="extensions-modal-backdrop"
              data-testid="extension-detail-backdrop"
              onClick={() => {
                if (!busy) setDetailKey(null);
              }}
            >
              <div
                className="extensions-modal extension-detail-modal"
                role="dialog"
                aria-modal="true"
                aria-label={`${asset.name} ${t("extensions.detail_title")}`}
                data-testid="extension-detail-dialog"
                onClick={(event) => event.stopPropagation()}
              >
                <header className="extensions-modal-head">
                  <h2>
                    {asset.name}
                    <span className="extension-detail-kind">{kindLabel(asset.kind)}</span>
                  </h2>
                  <button
                    type="button"
                    data-testid="extension-detail-close"
                    aria-label={t("extensions.close")}
                    disabled={busy}
                    onClick={() => setDetailKey(null)}
                  >
                    Ã—
                  </button>
                </header>

                <div className="extension-detail-meta">
                  <p>
                    <span data-testid="extension-trust-state">
                      {inherited ? t("extensions.inherited_trust") : trustLabel(asset.trust_state)}
                    </span>
                    {asset.version ? ` Â· ${t("extensions.version_label", { p0: asset.version })}` : ""}
                  </p>
                  <p className="extension-hash">{asset.hash}</p>
                  {asset.source ? (
                    <p>
                      {t("extensions.source")}: {asset.source}
                    </p>
                  ) : null}
                  {asset.transport ? (
                    <p>
                      {t("extensions.transport")}: {asset.transport}
                    </p>
                  ) : null}
                </div>

                <div className="extension-actions">
                  {!inherited && asset.trust_state !== "trusted" ? (
                    <button
                      type="button"
                      data-testid="extension-trust"
                      disabled={busy}
                      onClick={() => void trustAsset(asset)}
                    >
                      {t("extensions.trust")}
                    </button>
                  ) : null}
                  {!inherited && asset.trust_state === "trusted" ? (
                    <button
                      type="button"
                      data-testid="extension-untrust"
                      disabled={busy}
                      onClick={() => void untrustAsset(asset)}
                    >
                      {t("extensions.untrust")}
                    </button>
                  ) : null}
                  {asset.kind === "plugin" && !inherited ? (
                    <button
                      type="button"
                      data-testid="extension-prepare"
                      disabled={busy}
                      onClick={() => void prepareUpdate(asset)}
                    >
                      {t("extensions.check_update")}
                    </button>
                  ) : null}
                  {asset.kind === "mcp" && asset.trust_state === "trusted" ? (
                    <>
                      <button
                        type="button"
                        data-testid="mcp-test"
                        disabled={busy}
                        onClick={() => testMcp(asset.id, false)}
                      >
                        {t("extensions.mcp_test")}
                      </button>
                      <button
                        type="button"
                        data-testid="mcp-tools"
                        disabled={busy}
                        onClick={() => testMcp(asset.id, true)}
                      >
                        {t("extensions.mcp_tools")}
                      </button>
                    </>
                  ) : null}
                  {!inherited ? (
                    <button
                      type="button"
                      data-testid="extension-remove"
                      disabled={busy}
                      onClick={() => void removeAsset(asset)}
                    >
                      {t("extensions.remove")}
                    </button>
                  ) : null}
                </div>

                <section className="extension-detail-section">
                  <h3>{t("extensions.agents")}</h3>
                  <div className="extension-agent-list">
                    {supports.map((support) => {
                      const binding = bindingFor(asset, support.runtime_id);
                      const meta = runtimeMeta(support.runtime_id);
                      return (
                        <div
                          key={support.runtime_id}
                          className="extension-agent-row"
                          data-testid="extension-agent-row"
                          data-runtime-id={support.runtime_id}
                        >
                          <span
                            className="extension-agent-icon"
                            data-supported={String(support.supported)}
                            data-enabled={String(Boolean(binding?.enabled))}
                            style={{ color: support.supported ? meta.tone : undefined }}
                            title={agentIconTitle(support.runtime_id, support, binding)}
                          >
                            <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
                              <circle cx="8" cy="5" r="2.5" fill="currentColor" />
                              <path
                                d="M3.5 13.5c.6-3 2.4-4.5 4.5-4.5s3.9 1.5 4.5 4.5"
                                fill="none"
                                stroke="currentColor"
                                strokeWidth="1.6"
                                strokeLinecap="round"
                              />
                            </svg>
                            <span>{meta.short}</span>
                          </span>
                          <span className="extension-agent-name">{meta.label}</span>
                          <span className="extension-agent-state">
                            {support.supported
                              ? t("extensions.supported")
                              : `${t("extensions.not_available")}${
                                  support.reason ? ` (${support.reason})` : ""
                                }`}
                            {binding
                              ? ` Â· ${
                                  binding.enabled ? t("extensions.enabled") : t("extensions.disabled")
                                } Â· ${binding.sync_status}${
                                  binding.sync_error ? ` (${binding.sync_error})` : ""
                                }`
                              : ""}
                          </span>
                          {!inherited &&
                          asset.trust_state === "trusted" &&
                          support.supported ? (
                            <button
                              type="button"
                              data-testid="extension-binding-toggle"
                              data-runtime-id={support.runtime_id}
                              data-action={binding?.enabled ? "disable" : "enable"}
                              disabled={busy}
                              onClick={() =>
                                void toggleBinding(asset, support.runtime_id, !binding?.enabled)
                              }
                            >
                              {binding?.enabled
                                ? t("extensions.disable")
                                : t("extensions.enable")}
                            </button>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                </section>

                {bindings.length > 0 ? (
                  <p className="extension-detail-bindings">
                    {t("extensions.binding_status")}:{" "}
                    {bindings
                      .map((binding) => `${binding.runtime_id}=${binding.sync_status}`)
                      .join(" Â· ")}
                  </p>
                ) : null}

                {viewEntries.length > 0 ? (
                  <section className="extension-detail-section">
                    <h3>{t("extensions.view_entries")}</h3>
                    <ul>
                      {viewEntries.map((entry) => (
                        <li key={entry.id}>
                          {entry.runtime_id} Â· {entry.sync_status} Â· {entry.view_path}
                        </li>
                      ))}
                    </ul>
                  </section>
                ) : null}

                {asset.manifest !== undefined && asset.manifest !== null ? (
                  <section className="extension-detail-section">
                    <h3>{t("extensions.manifest")}</h3>
                    <pre className="extension-json">{JSON.stringify(asset.manifest, null, 2)}</pre>
                  </section>
                ) : null}

                {asset.config !== undefined && asset.config !== null ? (
                  <section className="extension-detail-section">
                    <h3>{t("extensions.config")}</h3>
                    <pre className="extension-json">{JSON.stringify(asset.config, null, 2)}</pre>
                  </section>
                ) : null}

                {asset.secret_states && Object.keys(asset.secret_states).length > 0 ? (
                  <section className="extension-detail-section">
                    <h3>{t("extensions.credentials")}</h3>
                    <pre className="extension-json">{JSON.stringify(asset.secret_states, null, 2)}</pre>
                  </section>
                ) : null}
              </div>
            </div>
          );
        })() : null}

        {dialog ? (
          <div
            className="extensions-modal-backdrop"
            data-testid="extension-dialog-backdrop"
            onClick={() => {
              if (!busy) setDialog(null);
            }}
          >
            <div
              className="extensions-modal"
              role="dialog"
              aria-modal="true"
              aria-label={dialogTitle}
              data-testid="extension-dialog"
              data-dialog={dialog}
              onClick={(event) => event.stopPropagation()}
            >
              <header className="extensions-modal-head">
                <h2>{dialogTitle}</h2>
                <button
                  type="button"
                  data-testid="extension-dialog-close"
                  aria-label={t("extensions.close")}
                  disabled={busy}
                  onClick={() => setDialog(null)}
                >
                  Ã—
                </button>
              </header>

              {dialog === "plugin" || dialog === "skill" ? (
                <section className="extensions-modal-body" data-testid="extension-install">
                  <p className="settings-note">{t("extensions.install_intro")}</p>
                  <label>
                    {t("extensions.source_type")}
                    <select
                      data-testid="extension-install-source"
                      value={source}
                      disabled={busy}
                      onChange={(event) => setSource(event.target.value as InstallSource)}
                    >
                      <option value="local">{t("extensions.source_local")}</option>
                      <option value="zip">{t("extensions.source_zip")}</option>
                      <option value="git">{t("extensions.source_git")}</option>
                      <option value="catalog">{t("extensions.source_catalog")}</option>
                    </select>
                  </label>
                  {source === "local" || source === "zip" ? (
                    <label>
                      {t("extensions.path")}
                      <input
                        data-testid="extension-install-path"
                        value={sourcePath}
                        disabled={busy}
                        onChange={(event) => setSourcePath(event.target.value)}
                      />
                    </label>
                  ) : null}
                  {source === "git" ? (
                    <>
                      <label>
                        {t("extensions.git_url")}
                        <input
                          data-testid="extension-install-git-url"
                          value={gitUrl}
                          disabled={busy}
                          onChange={(event) => setGitUrl(event.target.value)}
                        />
                      </label>
                      <label>
                        {t("extensions.branch")}
                        <input
                          data-testid="extension-install-branch"
                          value={branch}
                          disabled={busy}
                          onChange={(event) => setBranch(event.target.value)}
                        />
                      </label>
                    </>
                  ) : null}
                  {source === "catalog" ? (
                    <label>
                      {t("extensions.catalog_id")}
                      <input
                        data-testid="extension-install-catalog"
                        value={catalogId}
                        disabled={busy}
                        onChange={(event) => setCatalogId(event.target.value)}
                      />
                    </label>
                  ) : null}
                  <div className="extension-actions">
                    <button
                      type="button"
                      data-testid="extension-dialog-cancel"
                      disabled={busy}
                      onClick={() => setDialog(null)}
                    >
                      {t("extensions.cancel")}
                    </button>
                    {dialog === "plugin" ? (
                      <button
                        type="button"
                        data-testid="extension-install-submit"
                        disabled={busy}
                        onClick={() => void installPlugin()}
                      >
                        {t("extensions.install_plugin")}
                      </button>
                    ) : (
                      <button
                        type="button"
                        data-testid="extension-skill-import"
                        disabled={busy}
                        onClick={() => void importSkill()}
                      >
                        {t("extensions.import_skill")}
                      </button>
                    )}
                  </div>
                </section>
              ) : (
                <section className="extensions-modal-body" data-testid="extension-mcp-add">
                  <label>
                    {t("extensions.name")}
                    <input
                      data-testid="mcp-add-name"
                      value={mcpName}
                      disabled={busy}
                      onChange={(event) => setMcpName(event.target.value)}
                    />
                  </label>
                  <label>
                    {t("extensions.transport")}
                    <select
                      data-testid="mcp-add-transport"
                      value={mcpTransport}
                      disabled={busy}
                      onChange={(event) =>
                        setMcpTransport(event.target.value as "stdio" | "streamable_http")
                      }
                    >
                      <option value="stdio">{t("extensions.transport_stdio")}</option>
                      <option value="streamable_http">
                        {t("extensions.transport_streamable_http")}
                      </option>
                    </select>
                  </label>
                  {mcpTransport === "stdio" ? (
                    <>
                      <label>
                        {t("extensions.mcp_command")}
                        <input
                          data-testid="mcp-add-command"
                          value={mcpCommand}
                          disabled={busy}
                          onChange={(event) => setMcpCommand(event.target.value)}
                        />
                      </label>
                      <label>
                        {t("extensions.mcp_args_json")}
                        <input
                          data-testid="mcp-add-args"
                          value={mcpArgs}
                          disabled={busy}
                          onChange={(event) => setMcpArgs(event.target.value)}
                        />
                      </label>
                      <label>
                        {t("extensions.mcp_env_json")}
                        <input
                          data-testid="mcp-add-env"
                          value={mcpEnv}
                          disabled={busy}
                          onChange={(event) => setMcpEnv(event.target.value)}
                        />
                      </label>
                    </>
                  ) : (
                    <>
                      <label>
                        {t("extensions.mcp_url")}
                        <input
                          data-testid="mcp-add-url"
                          value={mcpUrl}
                          disabled={busy}
                          onChange={(event) => setMcpUrl(event.target.value)}
                        />
                      </label>
                      <label>
                        {t("extensions.mcp_headers_json")}
                        <input
                          data-testid="mcp-add-headers"
                          value={mcpHeaders}
                          disabled={busy}
                          onChange={(event) => setMcpHeaders(event.target.value)}
                        />
                      </label>
                    </>
                  )}
                  <div className="extension-actions">
                    <button
                      type="button"
                      data-testid="extension-dialog-cancel"
                      disabled={busy}
                      onClick={() => setDialog(null)}
                    >
                      {t("extensions.cancel")}
                    </button>
                    <button
                      type="button"
                      data-testid="mcp-add-submit"
                      disabled={busy}
                      onClick={() => void addMcp()}
                    >
                      {t("extensions.mcp_add")}
                    </button>
                  </div>
                </section>
              )}
            </div>
          </div>
        ) : null}
      </section>
    </div>
  );
}
