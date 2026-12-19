/**
 * ADR-048 扩展中心管理面。
 */
import { useCallback, useEffect, useMemo, useState } from "react";

import { BotAvatar } from "./BotAvatar";
import {
  extensionsIpc as productionExtensionsIpc,
  type ExtensionAsset,
  type ExtensionBinding,
  type ExtensionBot,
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

function botSupport(
  asset: ExtensionAsset,
  bot: ExtensionBot,
): ExtensionAsset["support"][number] {
  const support = asset.support.find((item) => item.runtime_id === bot.runtime_id);
  if (support) return support;
  if (asset.support.length === 0) {
    return { runtime_id: bot.runtime_id, supported: true, reason: null };
  }
  return {
    runtime_id: bot.runtime_id,
    supported: false,
    reason: "unsupported_runtime",
  };
}

function supportIssue(support: ExtensionAsset["support"][number]): string | null {
  if (support.supported) return null;
  switch (support.reason) {
    case "unverified_runtime":
      return t("extensions.issue_unverified_runtime");
    case "unsupported_runtime":
      return t("extensions.issue_unsupported_runtime");
    default:
      return t("extensions.issue_unsupported_generic");
  }
}

function bindingIssue(binding: ExtensionBinding | undefined): string | null {
  if (!binding) return null;
  if (
    binding.sync_status !== "error" &&
    binding.sync_status !== "conflict" &&
    !binding.sync_error
  ) {
    return null;
  }
  const raw = binding.sync_error ?? binding.sync_status;
  if (raw.startsWith("view_path_conflict")) {
    return t("extensions.issue_view_path_conflict");
  }
  if (
    raw.startsWith("link_conflict") ||
    raw === "conflict" ||
    raw.startsWith("old_temp_conflict")
  ) {
    return t("extensions.issue_link_conflict");
  }
  if (raw === "link_target_missing") {
    return t("extensions.issue_link_target_missing");
  }
  if (raw === "trust_stale" || raw === "trust_required") {
    return t("extensions.issue_trust_stale");
  }
  if (raw === "unsupported_runtime") {
    return t("extensions.issue_unsupported_runtime");
  }
  if (raw === "unverified_runtime") {
    return t("extensions.issue_unverified_runtime");
  }
  return t("extensions.issue_sync_failed");
}

function botIssue(
  support: ExtensionAsset["support"][number],
  binding: ExtensionBinding | undefined,
): string | null {
  return supportIssue(support) ?? bindingIssue(binding);
}

function botIconTitle(
  bot: ExtensionBot,
  support: ExtensionAsset["support"][number],
  binding: ExtensionBinding | undefined,
): string {
  const meta = runtimeMeta(bot.runtime_id);
  const issue = botIssue(support, binding);
  if (issue) return `${bot.name} · ${meta.label} · ${issue}`;
  return `${bot.name} · ${meta.label}`;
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
  const [gitSubdir, setGitSubdir] = useState("");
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
    (asset: ExtensionAsset, botId: string): ExtensionBinding | undefined =>
      snapshot?.bindings.find(
        (binding) =>
          binding.kind === asset.kind &&
          binding.asset_id === asset.id &&
          binding.bot_id === botId,
      ),
    [snapshot],
  );

  const bots = useMemo(() => snapshot?.bots ?? [], [snapshot]);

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

  const kindCounts = useMemo(() => {
    const counts = { all: 0, plugin: 0, skill: 0, mcp: 0 };
    for (const asset of snapshot?.assets ?? []) {
      counts.all += 1;
      counts[asset.kind] += 1;
    }
    return counts;
  }, [snapshot]);

  const installRequestBase = useMemo(
    () => ({
      source,
      path:
        source === "local" || source === "zip"
          ? sourcePath.trim()
          : source === "git" && dialog === "skill" && gitSubdir.trim()
            ? gitSubdir.trim()
            : undefined,
      git_url: source === "git" ? gitUrl.trim() : undefined,
      branch: source === "git" && branch.trim() ? branch.trim() : undefined,
      catalog_id: source === "catalog" ? catalogId.trim() : undefined,
    }),
    [branch, catalogId, dialog, gitSubdir, gitUrl, source, sourcePath],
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
    (asset: ExtensionAsset, botId: string, enable: boolean) => {
      if (asset.kind === "plugin") {
        if (enable) {
          return runAction(
            () =>
              ipc.pluginEnable({
                plugin_id: asset.id,
                bot_id: botId,
                expected_trust_epoch: asset.trust_epoch,
              }),
            "extensions.notice_enabled",
          );
        }
        return runAction(
          () => ipc.pluginDisable({ plugin_id: asset.id, bot_id: botId }),
          "extensions.notice_disabled",
        );
      }
      if (asset.kind === "skill") {
        if (enable) {
          return runAction(
            () =>
              ipc.skillEnable({
                skill_id: asset.id,
                bot_id: botId,
                expected_trust_epoch: asset.trust_epoch,
              }),
            "extensions.notice_enabled",
          );
        }
        return runAction(
          () => ipc.skillDisable({ skill_id: asset.id, bot_id: botId }),
          "extensions.notice_disabled",
        );
      }
      if (enable) {
        return runAction(
          () =>
            ipc.mcpEnable({
              server_id: asset.id,
              bot_id: botId,
              expected_trust_epoch: asset.trust_epoch,
            }),
          "extensions.notice_enabled",
        );
      }
      return runAction(
        () => ipc.mcpDisable({ server_id: asset.id, bot_id: botId }),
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
          <div className="extensions-header-main">
            <button
              type="button"
              className="extensions-back"
              data-testid="extensions-back"
              onClick={onBack}
            >
              <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
                <path
                  d="M9.5 3.5 5 8l4.5 4.5"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.6"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
              {t("extensions.back")}
            </button>
            <h1>{t("extensions.title")}</h1>
          </div>
          <div className="extensions-header-actions">
            <button
              type="button"
              className="extensions-refresh"
              data-testid="extensions-refresh"
              disabled={busy}
              onClick={() => void reload()}
            >
              <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
                <path
                  d="M13 8a5 5 0 1 1-1.46-3.54M13 3v3.2H9.8"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.4"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
              {t("extensions.refresh")}
            </button>
          </div>
        </header>

        {error ? (
          <p
            className="extensions-error"
            data-testid="extension-error"
            data-error-code={errorCode ?? ""}
            role="alert"
          >
            {error}
          </p>
        ) : null}
        {notice ? (
          <p className="extensions-notice" data-testid="extension-notice" role="status">
            {notice}
          </p>
        ) : null}

        <div className="extensions-toolbar">
          <div className="extensions-search-field">
            <svg
              className="extensions-search-icon"
              viewBox="0 0 16 16"
              width="14"
              height="14"
              aria-hidden="true"
            >
              <circle cx="7" cy="7" r="4.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
              <path
                d="m10.5 10.5 3 3"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
              />
            </svg>
            <input
              type="search"
              data-testid="extensions-search"
              placeholder={t("extensions.search")}
              aria-label={t("extensions.search")}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </div>
          <div className="extensions-filters">
            {(["all", "plugin", "skill", "mcp"] as const).map((kind) => (
              <button
                key={kind}
                type="button"
                className="extensions-filter"
                data-testid={`extensions-filter-${kind}`}
                data-active={String(filter === kind)}
                aria-pressed={filter === kind}
                onClick={() => setFilter(kind)}
              >
                <span>{kind === "all" ? t("extensions.filter_all") : kindLabel(kind)}</span>
                <span className="extensions-filter-count">{kindCounts[kind]}</span>
              </button>
            ))}
          </div>
          <div className="extensions-toolbar-actions">
            <button
              type="button"
              className="extensions-catalog-refresh"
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
          </div>
        </div>
        {snapshot?.catalog.source_url ? (
          <p
            className="extensions-catalog-state"
            data-testid="extensions-catalog-state"
            title={`${snapshot.catalog.source_url} (${snapshot.catalog.entries})`}
          >
            <span className="extensions-catalog-url">{snapshot.catalog.source_url}</span>
            <span className="extensions-catalog-count">({snapshot.catalog.entries})</span>
          </p>
        ) : null}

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
            {loading ? (
              <div className="extensions-state extensions-loading" role="status">
                <span className="extensions-spinner" aria-hidden="true" />
                <p>{t("extensions.loading")}</p>
              </div>
            ) : null}
            {!loading && assets.length === 0 ? (
              <div className="extensions-state extensions-empty" data-testid="extensions-empty">
                <svg viewBox="0 0 24 24" width="28" height="28" aria-hidden="true">
                  <path
                    d="M4 8.5 12 4l8 4.5v7L12 20l-8-4.5z"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.4"
                    strokeLinejoin="round"
                  />
                  <path
                    d="M4 8.5 12 13l8-4.5M12 13v7"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.4"
                    strokeLinejoin="round"
                  />
                </svg>
                <p>{t("extensions.empty")}</p>
                {snapshot && snapshot.assets.length === 0 && filter === "all" && !query.trim() ? (
                  <button
                    type="button"
                    className="extensions-btn extensions-btn-primary"
                    disabled={busy}
                    onClick={() => openDialog("plugin")}
                  >
                    {t("extensions.install_plugin")}
                  </button>
                ) : null}
              </div>
            ) : null}
            {assets.map((asset) => {
              const inherited =
                asset.kind !== "plugin" && Boolean(asset.owner_plugin_id) && Boolean(asset.inherited_trust);
              const botEntries = bots.slice(0, 5).map((bot) => {
                const support = botSupport(asset, bot);
                return {
                  bot,
                  support,
                  binding: bindingFor(asset, bot.id),
                };
              });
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
                    <header className="extension-card-head">
                      <div className="extension-card-title">
                        <strong className="extension-card-name">{asset.name}</strong>
                        {asset.version ? (
                          <span className="extension-card-version">
                            {t("extensions.version_label", { p0: asset.version })}
                          </span>
                        ) : null}
                      </div>
                      <span className="extension-kind-badge" data-kind={asset.kind}>
                        {kindLabel(asset.kind)}
                      </span>
                    </header>
                    <div className="extension-card-footer">
                      <span
                        className="extension-trust-badge"
                        data-testid="extension-trust-state"
                        data-trust={inherited ? "inherited" : asset.trust_state}
                      >
                        {inherited ? t("extensions.inherited_trust") : trustLabel(asset.trust_state)}
                      </span>
                      <div className="extension-agents" data-testid="extension-bot-icons">
                        {botEntries.map(({ bot, support, binding }) => {
                          const title = botIconTitle(bot, support, binding);
                          const issue = botIssue(support, binding);
                          return (
                            <span
                              key={bot.id}
                              className="extension-bot-avatar-chip"
                              data-testid="extension-bot-icon"
                              data-bot-id={bot.id}
                              data-runtime-id={bot.runtime_id}
                              data-execution-target={bot.execution_target}
                              data-supported={String(support.supported)}
                              data-enabled={String(Boolean(binding?.enabled))}
                              title={title}
                              aria-label={title}
                              role="img"
                            >
                              <BotAvatar
                                bot={bot}
                                size="xs"
                                animated={false}
                                state={issue ? "unavailable" : "idle"}
                              />
                            </span>
                          );
                        })}
                      </div>
                    </div>
                  </button>
                </article>
              );
            })}
          </div>

          {hasSideContent ? (
            <aside className="extensions-side">
              {snapshot && snapshot.candidates.length > 0 ? (
                <section className="extensions-side-section" data-testid="extensions-updates">
                  <h2>{t("extensions.updates_title")}</h2>
                  {snapshot.candidates.map((candidate) => (
                    <div
                      key={candidate.candidate_id}
                      className="extension-update-row"
                      data-testid="extension-update-candidate"
                    >
                      <p className="extension-update-title">
                        {candidate.plugin_name ?? candidate.plugin_id} →{" "}
                        {String(candidate.version ?? "")} ({candidate.stage})
                      </p>
                      <p className="extension-hash">{candidate.new_hash}</p>
                      <div className="extension-actions">
                        <button
                          type="button"
                          className="extensions-btn extensions-btn-primary extensions-btn-sm"
                          data-testid="extension-update"
                          disabled={busy || candidate.stage !== "staged"}
                          onClick={() => void commitUpdate(candidate)}
                        >
                          {t("extensions.commit_update")}
                        </button>
                        <button
                          type="button"
                          className="extensions-btn extensions-btn-sm"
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
                <section className="extensions-side-section" data-testid="mcp-tools-result">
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
          const botEntries = bots.map((bot) => {
            const support = botSupport(asset, bot);
            return {
              bot,
              support,
              binding: bindingFor(asset, bot.id),
            };
          });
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
                    className="extensions-modal-close"
                    data-testid="extension-detail-close"
                    aria-label={t("extensions.close")}
                    disabled={busy}
                    onClick={() => setDetailKey(null)}
                  >
                    ×
                  </button>
                </header>

                <div className="extensions-modal-body extension-detail-body">
                  <div className="extension-detail-meta">
                    <p className="extension-detail-meta-row">
                      <span
                        className="extension-trust-badge"
                        data-testid="extension-trust-state"
                        data-trust={inherited ? "inherited" : asset.trust_state}
                      >
                        {inherited ? t("extensions.inherited_trust") : trustLabel(asset.trust_state)}
                      </span>
                      {asset.version ? (
                        <span className="extension-detail-version">
                          {t("extensions.version_label", { p0: asset.version })}
                        </span>
                      ) : null}
                    </p>
                    <p className="extension-hash">{asset.hash}</p>
                    {asset.source ? (
                      <p className="extension-detail-meta-row">
                        <span className="extension-meta-label">{t("extensions.source")}</span>
                        <span
                          className="extension-meta-value"
                          title={asset.source_ref ?? undefined}
                        >
                          {asset.source}
                        </span>
                      </p>
                    ) : null}
                    {asset.transport ? (
                      <p className="extension-detail-meta-row">
                        <span className="extension-meta-label">{t("extensions.transport")}</span>
                        <span className="extension-meta-value">{asset.transport}</span>
                      </p>
                    ) : null}
                  </div>

                  <div className="extension-actions">
                    {!inherited && asset.trust_state !== "trusted" ? (
                      <button
                        type="button"
                        className="extensions-btn extensions-btn-primary"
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
                        className="extensions-btn"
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
                        className="extensions-btn"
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
                          className="extensions-btn"
                          data-testid="mcp-test"
                          disabled={busy}
                          onClick={() => testMcp(asset.id, false)}
                        >
                          {t("extensions.mcp_test")}
                        </button>
                        <button
                          type="button"
                          className="extensions-btn"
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
                        className="extensions-btn extensions-btn-danger"
                        data-testid="extension-remove"
                        disabled={busy}
                        onClick={() => void removeAsset(asset)}
                      >
                        {t("extensions.remove")}
                      </button>
                    ) : null}
                  </div>

                  <section className="extension-detail-section">
                    <h3>{t("extensions.bots")}</h3>
                    {botEntries.length === 0 ? (
                      <p className="extension-detail-bindings" data-testid="extensions-no-bots">
                        {t("extensions.no_bots")}
                      </p>
                    ) : (
                      <div className="extension-agent-list" data-testid="extension-bot-list">
                        {botEntries.map(({ bot, support, binding }) => {
                          const meta = runtimeMeta(bot.runtime_id);
                          const location =
                            bot.execution_target === "server"
                              ? `${t("extensions.location_server")}${
                                  bot.execution_server_id ? `:${bot.execution_server_id}` : ""
                                }`
                              : t("extensions.location_local");
                          const issue = botIssue(support, binding);
                          return (
                            <div
                              key={bot.id}
                              className="extension-agent-row"
                              data-testid="extension-bot-row"
                              data-bot-id={bot.id}
                              data-runtime-id={bot.runtime_id}
                              data-execution-target={bot.execution_target}
                              data-status={issue ? "error" : "ok"}
                            >
                              <span
                                className="extension-bot-avatar"
                                data-testid="extension-bot-avatar"
                                data-bot-id={bot.id}
                              >
                                <BotAvatar
                                  bot={bot}
                                  size="sm"
                                  animated={false}
                                  state={issue ? "unavailable" : "idle"}
                                />
                              </span>
                              <span className="extension-agent-name" data-testid="extension-bot-name">
                                {bot.name}
                              </span>
                              <span className="extension-agent-meta">
                                {meta.label} · {location}
                              </span>
                              <span
                                className="extension-bot-status"
                                data-testid="extension-bot-status"
                                data-state={issue ? "error" : "ok"}
                              >
                                <span
                                  className="extension-status-light"
                                  data-testid="extension-bot-status-light"
                                  data-state={issue ? "error" : "ok"}
                                  title={issue ?? t("extensions.status_ok")}
                                  aria-label={issue ?? t("extensions.status_ok")}
                                  role="img"
                                />
                                {issue ? (
                                  <span
                                    className="extension-bot-issue"
                                    data-testid="extension-bot-issue"
                                  >
                                    {issue}
                                  </span>
                                ) : null}
                              </span>
                              {!inherited &&
                              asset.trust_state === "trusted" &&
                              support.supported ? (
                                <button
                                  type="button"
                                  className="extensions-btn extensions-btn-sm extension-binding-toggle"
                                  data-testid="extension-binding-toggle"
                                  data-bot-id={bot.id}
                                  data-runtime-id={bot.runtime_id}
                                  data-action={binding?.enabled ? "disable" : "enable"}
                                  disabled={busy}
                                  onClick={() =>
                                    void toggleBinding(asset, bot.id, !binding?.enabled)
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
                    )}
                  </section>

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
                  className="extensions-modal-close"
                  data-testid="extension-dialog-close"
                  aria-label={t("extensions.close")}
                  disabled={busy}
                  onClick={() => setDialog(null)}
                >
                  ×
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
                      {dialog === "skill" ? (
                        <label>
                          {t("extensions.git_subdir")}
                          <input
                            data-testid="extension-install-subdir"
                            placeholder=".claude/skills/<name>"
                            value={gitSubdir}
                            disabled={busy}
                            onChange={(event) => setGitSubdir(event.target.value)}
                          />
                        </label>
                      ) : null}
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
                      className="extensions-btn"
                      data-testid="extension-dialog-cancel"
                      disabled={busy}
                      onClick={() => setDialog(null)}
                    >
                      {t("extensions.cancel")}
                    </button>
                    {dialog === "plugin" ? (
                      <button
                        type="button"
                        className="extensions-btn extensions-btn-primary"
                        data-testid="extension-install-submit"
                        disabled={busy}
                        onClick={() => void installPlugin()}
                      >
                        {t("extensions.install_plugin")}
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="extensions-btn extensions-btn-primary"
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
                      className="extensions-btn"
                      data-testid="extension-dialog-cancel"
                      disabled={busy}
                      onClick={() => setDialog(null)}
                    >
                      {t("extensions.cancel")}
                    </button>
                    <button
                      type="button"
                      className="extensions-btn extensions-btn-primary"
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
