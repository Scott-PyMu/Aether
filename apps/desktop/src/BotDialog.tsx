/**
 * 主界面 Bots 视图的 Bot 配置抽屉（新建 / 编辑 / 导入）。
 *
 * 新的操作路径：Bots 状态看板 → 抽屉内完成配置/记忆/生命周期操作 → 关闭或保存后回到状态看板。
 * 复用 BotsPage 导出的字段组件与校验/序列化逻辑，功能不丢失：
 * 新建、编辑、复制、导出、归档/恢复、永久删除、记忆维护、两阶段导入。
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type ReactNode,
} from "react";

import { describeIpcError } from "./startup";
import {
  BOT_MEMORY_MAX_BYTES,
  loadBotModelOptions,
  memoryTooLarge,
  peekBotModelOptions,
  usesAccountLoginRuntime,
  withRuntimeAvailabilityForBots,
  type BotEntry,
  type BotImportPreview,
  type BotModelOption,
  type BotsIpc,
} from "./bots";
import { defaultAetherEventListener, type AetherEventListener } from "./eventBridge";
import {
  extensionsIpc as productionExtensionsIpc,
  type ExtensionAsset,
  type ExtensionBinding,
  type ExtensionsIpc,
  type ExtensionsSnapshot,
} from "./extensions";
import {
  BotEditorFields,
  EMPTY_EDITOR,
  buildBotSaveInput,
  editorFromBot,
  makeEditorBotIdentity,
  validateBotEditor,
  type EditorState,
} from "./BotsPage";
import { BotAvatar } from "./BotAvatar";
import { localizeError, t } from "./i18n";
import { memoryDiffLines } from "./memoryDiff";
import type { ProviderEntry } from "./providers";
import type { RuntimeInfo } from "./session";
import type { SshServerIpc, SshServerSummary } from "./sshServers";

export type BotDialogState =
  | { mode: "create" }
  | { mode: "edit"; botId: string }
  | { mode: "import" };

export interface BotDialogProps {
  state: BotDialogState;
  /** 编辑模式对应的 Bot（由 Bots 视图实时传入）。 */
  bot: BotEntry | null;
  ipc: BotsIpc;
  sshServersIpc: SshServerIpc;
  /** 扩展中心 IPC（Bot 级插件 / Skill / MCP 绑定；缺省 = 生产实现）。 */
  extensionsIpc?: ExtensionsIpc;
  eventListener?: AetherEventListener;
  /** 显式关闭（取消/关闭按钮/Esc）：不保存，直接回到 Bots 状态看板。 */
  onClose: () => void;
  /** 完成创建/保存/复制/导入/归档/恢复/删除后通知父级刷新并关闭。 */
  onDone: (preferBotId?: string) => void;
}

type DialogTab = "config" | "extensions" | "memory" | "more";

const CLOSE_ICON = (
  <svg viewBox="0 0 24 24" aria-hidden="true">
    <path d="M6 6l12 12M18 6L6 18" />
  </svg>
);

function DialogButton({
  children,
  variant = "default",
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: "default" | "primary" | "danger" | "ghost";
}) {
  return (
    <button
      type="button"
      {...rest}
      className={`bot-dialog-btn${variant === "default" ? "" : ` is-${variant}`}${
        rest.className ? ` ${rest.className}` : ""
      }`}
    >
      {children}
    </button>
  );
}

function friendlyDialogError(failure: unknown): string {
  const localized = localizeError(failure);
  return localized.known ? localized.message : t("bot_dialog.generic_error");
}

function extensionSupportForRuntime(
  asset: ExtensionAsset,
  runtimeId: string,
): { supported: boolean; reason: string | null } {
  const support = asset.support.find((item) => item.runtime_id === runtimeId);
  if (support) {
    return support;
  }
  if (asset.support.length === 0) {
    return { supported: true, reason: null };
  }
  return { supported: false, reason: "unsupported_runtime" };
}

function extensionKey(kind: ExtensionAsset["kind"], id: string): string {
  return `${kind}:${id}`;
}

function visibleExtensionAssets(
  assets: ExtensionAsset[],
  runtimeId: string,
): ExtensionAsset[] {
  const runtime = runtimeId.trim();
  if (!runtime) {
    return [];
  }
  return assets.filter(
    (asset) =>
      (asset.owner_plugin_id === null || asset.owner_plugin_id === undefined) &&
      extensionSupportForRuntime(asset, runtime).supported,
  );
}

function selectedCreateExtensions(
  snapshot: ExtensionsSnapshot | null,
  runtimeId: string,
  selectedKeys: string[],
): ExtensionAsset[] {
  if (!snapshot || selectedKeys.length === 0) {
    return [];
  }
  const selected = new Set(selectedKeys);
  return visibleExtensionAssets(snapshot.assets, runtimeId).filter(
    (asset) => asset.trust_state === "trusted" && selected.has(extensionKey(asset.kind, asset.id)),
  );
}

async function enableExtensionForBot(
  extensionsIpc: ExtensionsIpc,
  botId: string,
  asset: ExtensionAsset,
): Promise<void> {
  if (asset.kind === "plugin") {
    await extensionsIpc.pluginEnable({
      plugin_id: asset.id,
      bot_id: botId,
      expected_trust_epoch: asset.trust_epoch,
    });
  } else if (asset.kind === "skill") {
    await extensionsIpc.skillEnable({
      skill_id: asset.id,
      bot_id: botId,
      expected_trust_epoch: asset.trust_epoch,
    });
  } else {
    await extensionsIpc.mcpEnable({
      server_id: asset.id,
      bot_id: botId,
      expected_trust_epoch: asset.trust_epoch,
    });
  }
}

function extensionBindingIssue(binding: ExtensionBinding | undefined): string | null {
  if (!binding) return null;
  if (
    binding.sync_status !== "error" &&
    binding.sync_status !== "conflict" &&
    !binding.sync_error
  ) {
    return null;
  }
  const raw = binding.sync_error ?? binding.sync_status;
  if (raw.startsWith("view_path_conflict")) return t("extensions.issue_view_path_conflict");
  if (
    raw.startsWith("link_conflict") ||
    raw === "conflict" ||
    raw.startsWith("old_temp_conflict")
  ) {
    return t("extensions.issue_link_conflict");
  }
  if (raw === "link_target_missing") return t("extensions.issue_link_target_missing");
  if (raw === "trust_stale" || raw === "trust_required") {
    return t("extensions.issue_trust_stale");
  }
  if (raw === "unsupported_runtime") return t("extensions.issue_unsupported_runtime");
  if (raw === "unverified_runtime") return t("extensions.issue_unverified_runtime");
  return t("extensions.issue_sync_failed");
}

function AsciiDiff({ before, after }: { before: string; after: string }) {
  return (
    <pre className="bot-dialog-diff">
      {memoryDiffLines(before, after)
        .filter((line) => line.kind !== "same")
        .slice(0, 240)
        .map((line, index) => (
          <div
            key={`${line.kind}-${index}`}
            data-kind={line.kind}
            className={`bot-memory-diff-line ${line.kind}`}
          >
            {line.kind === "added" ? "+ " : "- "}
            {line.text}
          </div>
        ))}
    </pre>
  );
}

export function BotDialog({
  state,
  bot,
  ipc,
  sshServersIpc,
  extensionsIpc = productionExtensionsIpc,
  eventListener = defaultAetherEventListener,
  onClose,
  onDone,
}: BotDialogProps) {
  const mode = state.mode;
  const [editor, setEditor] = useState<EditorState>(() =>
    mode === "edit" && bot ? editorFromBot(bot) : { ...EMPTY_EDITOR },
  );
  const [tab, setTab] = useState<DialogTab>("config");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [runtimes, setRuntimes] = useState<RuntimeInfo[] | null>(null);
  const [runtimesError, setRuntimesError] = useState<string | null>(null);
  const [providers, setProviders] = useState<ProviderEntry[] | null>(null);
  const [providersError, setProvidersError] = useState<string | null>(null);
  const [modelOptions, setModelOptions] = useState<BotModelOption[]>([]);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [modelsError, setModelsError] = useState<string | null>(null);
  const [servers, setServers] = useState<SshServerSummary[] | null>(null);
  const [serversLoading, setServersLoading] = useState(false);
  const [serversError, setServersError] = useState<string | null>(null);
  // 记忆编辑（仅编辑模式）
  const [memory, setMemory] = useState("");
  const [archive, setArchive] = useState("");
  const [memoryHash, setMemoryHash] = useState<string | null>(null);
  const [memoryBytes, setMemoryBytes] = useState(0);
  const [memoryBaseline, setMemoryBaseline] = useState("");
  const [archiveBaseline, setArchiveBaseline] = useState("");
  const [memoryDiff, setMemoryDiff] = useState<{ before: string; after: string } | null>(
    null,
  );
  // 生命周期（仅编辑模式）
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmName, setConfirmName] = useState("");
  // 导入模式
  const [importPath, setImportPath] = useState("");
  const [preview, setPreview] = useState<BotImportPreview | null>(null);
  // 扩展配置（编辑：当前 Bot 绑定；新建：保存后按所选绑定）
  const [extensionsSnapshot, setExtensionsSnapshot] = useState<ExtensionsSnapshot | null>(null);
  const [extensionsLoading, setExtensionsLoading] = useState(false);
  const [extensionsBusy, setExtensionsBusy] = useState(false);
  const [extensionsError, setExtensionsError] = useState<string | null>(null);
  const [extensionsNotice, setExtensionsNotice] = useState<string | null>(null);
  const [selectedExtensions, setSelectedExtensions] = useState<string[]>([]);
  const dialogRef = useRef<HTMLDivElement | null>(null);

  const editBotId = mode === "edit" ? state.botId : null;
  const activeRuntimeId = editor.runtimeId.trim();
  const probeServerId =
    editor.executionTarget === "server"
      ? editor.executionServerId.trim() || null
      : null;
  const probeReady =
    editor.executionTarget === "local" || probeServerId !== null;
  const availabilityScope = useMemo(
    () => ({
      serverId: probeReady ? probeServerId : null,
      transport: (editor.executionTarget === "server" ? "ssh" : "local") as
        | "ssh"
        | "local",
    }),
    [editor.executionTarget, probeReady, probeServerId],
  );
  const selectedBot = useMemo(() => {
    if (!bot) {
      return null;
    }
    return withRuntimeAvailabilityForBots([bot], runtimes, availabilityScope)[0] ?? bot;
  }, [availabilityScope, bot, runtimes]);
  const identity = useMemo(
    () => makeEditorBotIdentity(editor, selectedBot),
    [editor, selectedBot],
  );

  const report = useCallback((failure: unknown) => {
    setError(friendlyDialogError(failure));
    setNotice(null);
  }, []);

  // 焦点进入抽屉，避免焦点停留在被遮罩的背景上。
  useEffect(() => {
    dialogRef.current?.focus();
  }, []);

  // Esc：删除确认优先取消；否则关闭（忙碌中不关闭，避免请求悬挂）。
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || busy || extensionsBusy) {
        return;
      }
      if (confirmDelete) {
        setConfirmDelete(false);
        setConfirmName("");
        return;
      }
      onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [busy, confirmDelete, extensionsBusy, onClose]);

  useEffect(() => {
    if (mode === "import") {
      return undefined;
    }
    let cancelled = false;
    setServersLoading(true);
    sshServersIpc
      .list()
      .then((result) => {
        if (cancelled) return;
        setServers(result.servers ?? []);
        setServersError(null);
      })
      .catch((failure) => {
        if (cancelled) return;
        setServers([]);
        setServersError(describeIpcError(failure));
      })
      .finally(() => {
        if (!cancelled) setServersLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [mode, sshServersIpc]);

  useEffect(() => {
    if (mode === "import") {
      return undefined;
    }
    let cancelled = false;
    if (!probeReady) {
      setRuntimes([]);
      setRuntimesError(null);
      return undefined;
    }
    ipc
      .listRuntimes(probeServerId)
      .then((list) => {
        if (cancelled) return;
        setRuntimes(list);
        setRuntimesError(null);
      })
      .catch((failure) => {
        if (cancelled) return;
        setRuntimes([]);
        setRuntimesError(describeIpcError(failure));
      });
    return () => {
      cancelled = true;
    };
  }, [ipc, mode, probeReady, probeServerId]);

  useEffect(() => {
    if (mode === "import") {
      return undefined;
    }
    let active = true;
    let unlisten: (() => void) | null = null;
    void eventListener((event) => {
      if (event.type !== "runtime.status_changed" || !probeReady) return;
      void ipc
        .listRuntimes(probeServerId)
        .then((list) => {
          if (!active) return;
          setRuntimes(list);
          setRuntimesError(null);
        })
        .catch((failure) => {
          if (!active) return;
          setRuntimesError(describeIpcError(failure));
        });
    })
      .then((dispose) => {
        if (active) unlisten = dispose;
        else dispose();
      })
      .catch(() => {
        /* 事件通道不可用：保留首次快照 */
      });
    return () => {
      active = false;
      if (unlisten) unlisten();
    };
  }, [eventListener, ipc, mode, probeReady, probeServerId]);

  useEffect(() => {
    if (mode === "import") {
      return undefined;
    }
    let cancelled = false;
    ipc
      .listProviders()
      .then((list) => {
        if (cancelled) return;
        setProviders(list);
        setProvidersError(null);
      })
      .catch((failure) => {
        if (cancelled) return;
        setProviders([]);
        setProvidersError(describeIpcError(failure));
      });
    return () => {
      cancelled = true;
    };
  }, [ipc, mode]);

  useEffect(() => {
    if (mode === "import") {
      return undefined;
    }
    if (!probeReady || !RUNTIMES_READY_FOR_WARMUP(runtimes)) {
      return undefined;
    }
    for (const runtime of runtimes ?? []) {
      if (!usesAccountLoginRuntime(runtime.id) || runtime.status !== "ready") continue;
      void loadBotModelOptions(ipc, runtime.id, probeServerId).catch(() => {
        /* 预热失败不打断当前编辑 */
      });
    }
    return undefined;
  }, [ipc, mode, probeReady, probeServerId, runtimes]);

  useEffect(() => {
    if (mode === "import") {
      return undefined;
    }
    if (!probeReady || !usesAccountLoginRuntime(activeRuntimeId)) {
      setModelOptions([]);
      setModelsLoading(false);
      setModelsError(null);
      return undefined;
    }
    let cancelled = false;
    setModelsError(null);
    const cached = peekBotModelOptions(ipc, activeRuntimeId, probeServerId);
    if (cached) {
      setModelOptions(cached);
      setModelsLoading(false);
      return undefined;
    }
    setModelOptions([]);
    setModelsLoading(true);
    void loadBotModelOptions(ipc, activeRuntimeId, probeServerId)
      .then((options) => {
        if (cancelled) return;
        setModelOptions(options);
        setModelsLoading(false);
      })
      .catch((failure) => {
        if (cancelled) return;
        setModelOptions([]);
        setModelsLoading(false);
        setModelsError(describeIpcError(failure));
      });
    return () => {
      cancelled = true;
    };
  }, [activeRuntimeId, ipc, mode, probeReady, probeServerId]);

  const loadMemory = useCallback(
    async (botId: string) => {
      try {
        const snapshot = await ipc.getMemory(botId);
        setMemory(snapshot.content);
        setArchive(snapshot.archive);
        setMemoryHash(snapshot.hash);
        setMemoryBytes(snapshot.bytes);
        setMemoryBaseline(snapshot.content);
        setArchiveBaseline(snapshot.archive);
        setMemoryDiff(null);
      } catch (failure) {
        report(failure);
      }
    },
    [ipc, report],
  );

  useEffect(() => {
    if (mode === "edit" && editBotId) {
      void loadMemory(editBotId);
    }
  }, [editBotId, loadMemory, mode]);

  const memoryDirty = memory !== memoryBaseline || archive !== archiveBaseline;

  const handleSaveBot = useCallback(async () => {
    const validation = validateBotEditor(editor, runtimes);
    if (validation !== null) {
      setError(validation);
      setTab("config");
      return;
    }
    setBusy(true);
    try {
      const saved = await ipc.saveBot(buildBotSaveInput(editor));
      if (mode === "create") {
        const chosen = selectedCreateExtensions(
          extensionsSnapshot,
          editor.runtimeId,
          selectedExtensions,
        );
        if (chosen.length > 0) {
          try {
            for (const asset of chosen) {
              await enableExtensionForBot(extensionsIpc, saved.id, asset);
            }
          } catch (failure) {
            let archived = false;
            let rollbackFailed = false;
            try {
              // 扩展绑定失败时清理刚创建的 Bot；物理删除要求先归档。
              await ipc.archiveBot(saved.id);
              archived = true;
              await ipc.deleteBot(saved.id, saved.name);
            } catch {
              rollbackFailed = true;
              if (archived) {
                // 删除失败时尽量恢复，避免新建的 Bot 从默认列表消失。
                try {
                  await ipc.restoreBot(saved.id);
                } catch {
                  /* 保留归档状态 */
                }
              }
            }
            if (rollbackFailed) {
              // 无法自动清理时 Bot 已实际存在，关闭抽屉避免重复创建。
              onDone(saved.id);
              return;
            }
            setTab("extensions");
            report(failure);
            return;
          }
        }
      }
      onDone(saved.id);
    } catch (failure) {
      report(failure);
    } finally {
      setBusy(false);
    }
  }, [
    editor,
    extensionsIpc,
    extensionsSnapshot,
    ipc,
    mode,
    onDone,
    report,
    runtimes,
    selectedExtensions,
  ]);

  const handleDuplicate = useCallback(async () => {
    if (!editBotId) return;
    setBusy(true);
    try {
      const copy = await ipc.duplicateBot(editBotId);
      onDone(copy.id);
    } catch (failure) {
      report(failure);
    } finally {
      setBusy(false);
    }
  }, [editBotId, ipc, onDone, report]);

  const handleExport = useCallback(async () => {
    if (!editBotId) return;
    setBusy(true);
    try {
      const result = await ipc.exportBot(editBotId);
      setNotice(t("bots.exported", { p0: result.file_path }));
      setError(null);
    } catch (failure) {
      report(failure);
    } finally {
      setBusy(false);
    }
  }, [editBotId, ipc, report]);

  const handleArchiveToggle = useCallback(async () => {
    if (!bot || !editBotId) return;
    setBusy(true);
    try {
      if (bot.archived_at === null) {
        await ipc.archiveBot(editBotId);
        onDone(editBotId);
      } else {
        await ipc.restoreBot(editBotId);
        onDone(editBotId);
      }
    } catch (failure) {
      report(failure);
      setBusy(false);
    }
  }, [bot, editBotId, ipc, onDone, report]);

  const handleDelete = useCallback(async () => {
    if (!editBotId) return;
    setBusy(true);
    try {
      await ipc.deleteBot(editBotId, confirmName);
      onDone();
    } catch (failure) {
      report(failure);
      setBusy(false);
    }
  }, [confirmName, editBotId, ipc, onDone, report]);

  const handleSaveMemory = useCallback(async () => {
    if (!editBotId) return;
    if (memoryTooLarge(memory)) {
      setError(t("bots.memory_too_large"));
      return;
    }
    if (memoryDiff === null && memoryDirty) {
      setMemoryDiff({ before: memoryBaseline, after: memory });
      return;
    }
    setBusy(true);
    try {
      const saved = await ipc.updateMemory(editBotId, memory, archive, memoryHash);
      setMemoryHash(saved.hash);
      setMemoryBytes(saved.bytes);
      setMemoryBaseline(memory);
      setArchiveBaseline(archive);
      setMemoryDiff(null);
      setNotice(t("bots.memory_saved"));
      setError(null);
    } catch (failure) {
      const message = describeIpcError(failure);
      if (message.toLowerCase().includes("memory_conflict")) {
        await loadMemory(editBotId);
        setError(t("bots.memory_conflict_refresh"));
      } else {
        report(failure);
      }
    } finally {
      setBusy(false);
    }
  }, [
    archive,
    editBotId,
    ipc,
    loadMemory,
    memory,
    memoryBaseline,
    memoryDiff,
    memoryDirty,
    memoryHash,
    report,
  ]);

  const handleUndoMemory = useCallback(async () => {
    if (!editBotId) return;
    setBusy(true);
    try {
      const snapshot = await ipc.undoMemory(editBotId);
      setMemory(snapshot.content);
      setArchive(snapshot.archive);
      setMemoryHash(snapshot.hash);
      setMemoryBytes(snapshot.bytes);
      setMemoryBaseline(snapshot.content);
      setArchiveBaseline(snapshot.archive);
      setMemoryDiff(null);
      setNotice(t("bots.memory_undone"));
      setError(null);
    } catch (failure) {
      report(failure);
    } finally {
      setBusy(false);
    }
  }, [editBotId, ipc, report]);

  const handlePreviewImport = useCallback(async () => {
    const path = importPath.trim();
    if (!path) return;
    setBusy(true);
    try {
      const result = await ipc.previewImport(path);
      setPreview(result);
      setError(null);
    } catch (failure) {
      setPreview(null);
      report(failure);
    } finally {
      setBusy(false);
    }
  }, [importPath, ipc, report]);

  const handleConfirmImport = useCallback(async () => {
    if (!preview) return;
    setBusy(true);
    try {
      const result = await ipc.confirmImport(importPath.trim());
      onDone(result.bot.id);
    } catch (failure) {
      report(failure);
      setBusy(false);
    }
  }, [importPath, ipc, onDone, preview, report]);

  const loadExtensions = useCallback(async () => {
    if (mode === "import") return;
    if (mode === "edit" && !editBotId) return;
    setExtensionsLoading(true);
    setExtensionsNotice(null);
    try {
      const snapshot = await extensionsIpc.snapshot(
        mode === "edit" && editBotId ? { bot_id: editBotId } : {},
      );
      setExtensionsSnapshot(snapshot);
      setExtensionsError(null);
    } catch (failure) {
      setExtensionsError(friendlyDialogError(failure));
    } finally {
      setExtensionsLoading(false);
    }
  }, [editBotId, extensionsIpc, mode]);

  useEffect(() => {
    if (mode === "import" || tab !== "extensions") {
      return;
    }
    if (mode === "edit" && !editBotId) {
      return;
    }
    void loadExtensions();
  }, [editBotId, loadExtensions, mode, tab]);

  const extensionRuntime =
    mode === "create" ? editor.runtimeId.trim() : (bot?.runtime_id ?? "");

  // 新建模式切换运行时后，移除当前运行时不支持的待选扩展。
  useEffect(() => {
    if (mode !== "create" || extensionsSnapshot === null) return;
    const allowed = new Set(
      visibleExtensionAssets(extensionsSnapshot.assets, extensionRuntime).map((asset) =>
        extensionKey(asset.kind, asset.id),
      ),
    );
    setSelectedExtensions((previous) => {
      const next = previous.filter((key) => allowed.has(key));
      return next.length === previous.length ? previous : next;
    });
  }, [extensionRuntime, extensionsSnapshot, mode]);

  const toggleExtension = useCallback(
    async (asset: ExtensionAsset, enable: boolean) => {
      if (mode === "create") {
        const key = extensionKey(asset.kind, asset.id);
        setSelectedExtensions((previous) =>
          enable
            ? previous.includes(key)
              ? previous
              : [...previous, key]
            : previous.filter((item) => item !== key),
        );
        return;
      }
      if (!editBotId) return;
      setExtensionsBusy(true);
      setExtensionsNotice(null);
      setExtensionsError(null);
      try {
        if (asset.kind === "plugin") {
          if (enable) {
            await extensionsIpc.pluginEnable({
              plugin_id: asset.id,
              bot_id: editBotId,
              expected_trust_epoch: asset.trust_epoch,
            });
          } else {
            await extensionsIpc.pluginDisable({ plugin_id: asset.id, bot_id: editBotId });
          }
        } else if (asset.kind === "skill") {
          if (enable) {
            await extensionsIpc.skillEnable({
              skill_id: asset.id,
              bot_id: editBotId,
              expected_trust_epoch: asset.trust_epoch,
            });
          } else {
            await extensionsIpc.skillDisable({ skill_id: asset.id, bot_id: editBotId });
          }
        } else if (enable) {
          await extensionsIpc.mcpEnable({
            server_id: asset.id,
            bot_id: editBotId,
            expected_trust_epoch: asset.trust_epoch,
          });
        } else {
          await extensionsIpc.mcpDisable({ server_id: asset.id, bot_id: editBotId });
        }
        const snapshot = await extensionsIpc.snapshot({ bot_id: editBotId });
        setExtensionsSnapshot(snapshot);
        setExtensionsNotice(
          t(enable ? "bot_dialog.extension_enabled" : "bot_dialog.extension_disabled", {
            p0: asset.name,
          }),
        );
      } catch (failure) {
        setExtensionsError(friendlyDialogError(failure));
      } finally {
        setExtensionsBusy(false);
      }
    },
    [editBotId, extensionsIpc, mode],
  );

  const runtimeOrLocationChanged =
    mode === "edit" &&
    bot !== null &&
    (editor.runtimeId.trim() !== bot.runtime_id ||
      editor.executionTarget !== (bot.execution_target ?? "local") ||
      (editor.executionTarget === "server" &&
        editor.executionServerId.trim() !== (bot.execution_server_id?.trim() ?? "")));

  const extensionGroups = useMemo(() => {
    const assets = visibleExtensionAssets(
      extensionsSnapshot?.assets ?? [],
      extensionRuntime,
    );
    const enabledKeys =
      mode === "create"
        ? new Set(selectedExtensions)
        : new Set(
            (extensionsSnapshot?.bindings ?? [])
              .filter((binding) => binding.bot_id === editBotId && binding.enabled)
              .map((binding) => extensionKey(binding.kind, binding.asset_id)),
          );
    return (["plugin", "skill", "mcp"] as const).map((kind) => {
      const kindAssets = assets.filter((asset) => asset.kind === kind);
      return {
        kind,
        assets: kindAssets,
        enabled: kindAssets.filter((asset) =>
          enabledKeys.has(extensionKey(asset.kind, asset.id)),
        ).length,
      };
    });
  }, [editBotId, extensionRuntime, extensionsSnapshot, mode, selectedExtensions]);

  const enabledExtensions = extensionGroups.reduce((sum, group) => sum + group.enabled, 0);
  const availableExtensions = extensionGroups.reduce((sum, group) => sum + group.assets.length, 0);

  const title =
    mode === "create"
      ? t("bots.create")
      : mode === "import"
        ? t("bots.import_title")
        : bot && editor.name.trim().length > 0
          ? editor.name.trim()
          : t("bots.edit");
  const subtitle =
    mode === "create"
      ? t("bot_dialog.create_subtitle")
      : mode === "import"
        ? t("bots.import_hint")
        : t("bot_dialog.edit_subtitle");

  const tabEntries =
    mode === "create"
      ? ([
          ["config", "bot_dialog.tab_config"],
          ["extensions", "bot_dialog.tab_extensions"],
        ] as const)
      : mode === "edit"
        ? ([
            ["config", "bot_dialog.tab_config"],
            ["extensions", "bot_dialog.tab_extensions"],
            ["memory", "bot_dialog.tab_memory"],
            ["more", "bot_dialog.tab_more"],
          ] as const)
        : [];

  let footer: ReactNode;
  if (mode === "create") {
    footer = (
      <>
        <DialogButton onClick={onClose} disabled={busy} data-testid="bot-dialog-cancel">
          {t("app.action.cancel")}
        </DialogButton>
        <DialogButton
          variant="primary"
          onClick={() => void handleSaveBot()}
          disabled={busy}
          data-testid="bot-save"
        >
          {t("bot_dialog.create_submit")}
        </DialogButton>
      </>
    );
  } else if (mode === "import") {
    footer = (
      <>
        <DialogButton onClick={onClose} disabled={busy} data-testid="bot-dialog-cancel">
          {t("app.action.cancel")}
        </DialogButton>
        <DialogButton
          variant="primary"
          onClick={() => void handleConfirmImport()}
          disabled={busy || preview === null}
          data-testid="bot-import-confirm"
        >
          {t("bots.import_confirm")}
        </DialogButton>
      </>
    );
  } else if (tab === "config") {
    footer = (
      <>
        <DialogButton onClick={onClose} disabled={busy} data-testid="bot-dialog-cancel">
          {t("app.action.cancel")}
        </DialogButton>
        <DialogButton
          variant="primary"
          onClick={() => void handleSaveBot()}
          disabled={busy}
          data-testid="bot-save"
        >
          {t("bot_dialog.save_changes")}
        </DialogButton>
      </>
    );
  } else {
    footer = (
      <DialogButton
        onClick={onClose}
        disabled={busy || extensionsBusy}
        data-testid="bot-dialog-done"
      >
        {t("app.action.close")}
      </DialogButton>
    );
  }

  return (
    <div className="bot-dialog-overlay" data-testid="bot-dialog-overlay">
      <section
        ref={dialogRef}
        className="bot-dialog"
        data-testid="bot-dialog"
        data-mode={mode}
        role="dialog"
        aria-modal="true"
        aria-labelledby="bot-dialog-title"
        tabIndex={-1}
      >
        <header className="bot-dialog-head">
          <div className="bot-dialog-identity">
            <span className="bot-dialog-avatar" aria-hidden="true">
              <BotAvatar bot={identity} size="md" animated={false} state="idle" />
            </span>
            <div className="bot-dialog-heading">
              <span className="bot-dialog-kicker">{t("bot_dialog.kicker")}</span>
              <h2 id="bot-dialog-title">{title}</h2>
              <p>{subtitle}</p>
            </div>
          </div>
          <button
            type="button"
            className="bot-dialog-close"
            data-testid="bot-dialog-close"
            aria-label={t("app.action.close")}
            title={t("app.action.close")}
            disabled={busy || extensionsBusy}
            onClick={onClose}
          >
            {CLOSE_ICON}
          </button>
        </header>

        {tabEntries.length > 0 ? (
          <nav className="bot-dialog-tabs" role="tablist" aria-label={t("bot_dialog.kicker")}>
            {tabEntries.map(([key, labelKey]) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={tab === key}
                className={tab === key ? "bot-dialog-tab is-active" : "bot-dialog-tab"}
                data-testid={`bot-dialog-tab-${key}`}
                onClick={() => {
                  setTab(key);
                  setError(null);
                }}
              >
                {t(labelKey)}
              </button>
            ))}
          </nav>
        ) : null}

        {notice || error ? (
          <div className="bot-dialog-banners">
            {notice ? (
              <p
                className="bot-dialog-banner is-notice"
                data-testid="bot-dialog-notice"
                role="status"
              >
                {notice}
              </p>
            ) : null}
            {error ? (
              <p
                className="bot-dialog-banner is-error"
                data-testid="bot-dialog-error"
                role="alert"
              >
                {error}
              </p>
            ) : null}
          </div>
        ) : null}

        <div className="bot-dialog-body">
          {mode === "edit" && !bot ? (
            <div className="bot-dialog-missing" data-testid="bot-dialog-missing">
              <p>{t("bot_dialog.missing")}</p>
              <DialogButton onClick={onClose}>{t("app.action.close")}</DialogButton>
            </div>
          ) : mode === "import" ? (
            <div className="bot-import-panel" data-testid="bot-import">
              <div className="bot-dialog-import-row">
                <input
                  type="text"
                  className="bot-dialog-input"
                  data-testid="bot-import-path"
                  aria-label={t("bots.import_title")}
                  value={importPath}
                  placeholder="C:\\path\\review.bot.json"
                  disabled={busy}
                  onChange={(event) => {
                    setImportPath(event.target.value);
                    setPreview(null);
                    setError(null);
                  }}
                />
                <DialogButton
                  onClick={() => void handlePreviewImport()}
                  disabled={busy || importPath.trim().length === 0}
                  data-testid="bot-import-preview"
                >
                  {t("bots.import_preview")}
                </DialogButton>
              </div>
              {preview ? (
                <div className="bot-dialog-import-preview" data-testid="bot-import-preview-panel">
                  <div className="bot-dialog-import-name" data-testid="bot-import-name">
                    <span>{preview.bot.name}</span>
                    <span aria-hidden="true">→</span>
                    <strong>{preview.suggested_name}</strong>
                  </div>
                  <p data-testid="bot-import-dependency">
                    {preview.dependencies.missing.length === 0
                      ? t("bots.dependencies_ok")
                      : preview.dependencies.missing.join("; ")}
                  </p>
                  {preview.dependencies.missing.length > 0 ? (
                    <p className="bot-dialog-hint">{t("bots.import_unavailable_allowed")}</p>
                  ) : null}
                  {preview.high_risk.has_warning ? (
                    <p
                      className="bot-dialog-banner is-error"
                      data-testid="bot-import-high-risk"
                      data-risk={String(preview.high_risk.full_access)}
                    >
                      {t("bots.import_high_risk", {
                        p0: [
                          preview.high_risk.full_access ? "full_access" : "",
                          ...preview.high_risk.tools,
                        ]
                          .filter(Boolean)
                          .join(", "),
                      })}
                    </p>
                  ) : null}
                </div>
              ) : (
                <p className="bot-dialog-hint">{t("bot_dialog.import_placeholder")}</p>
              )}
            </div>
          ) : tab === "config" ? (
            <div className="bot-dialog-form">
              <BotEditorFields
                editor={editor}
                onChange={setEditor}
                busy={busy}
                selected={mode === "edit" ? selectedBot : null}
                servers={servers}
                serversLoading={serversLoading}
                serversError={serversError}
                runtimes={runtimes}
                runtimesError={runtimesError}
                providers={providers}
                providersError={providersError}
                modelOptions={modelOptions}
                modelsLoading={modelsLoading}
                modelsError={modelsError}
                compact
              />
            </div>
          ) : tab === "extensions" ? (
            <div className="bot-dialog-extensions" data-testid="bot-extensions">
              <div className="bot-dialog-section-head">
                <div>
                  <h3>{t("bot_dialog.extensions_title")}</h3>
                  <p>{t("bot_dialog.extensions_hint")}</p>
                </div>
                <span className="bot-dialog-memory-bytes" data-testid="bot-extensions-count">
                  {t(
                    mode === "create"
                      ? "bot_dialog.extensions_selected_count"
                      : "bot_dialog.extensions_count",
                    {
                      p0: enabledExtensions,
                      p1: availableExtensions,
                    },
                  )}
                </span>
              </div>
              {mode === "create" && extensionRuntime.length === 0 ? (
                <p className="bot-ext-empty" data-testid="bot-extensions-pick-runtime">
                  {t("bot_dialog.extensions_pick_runtime")}
                </p>
              ) : null}
              {runtimeOrLocationChanged ? (
                <p
                  className="bot-dialog-banner is-notice"
                  data-testid="bot-extensions-runtime-changed"
                >
                  {t("bot_dialog.extensions_runtime_changed")}
                </p>
              ) : null}
              {extensionsNotice ? (
                <p
                  className="bot-dialog-banner is-notice"
                  data-testid="bot-extensions-notice"
                  role="status"
                >
                  {extensionsNotice}
                </p>
              ) : null}
              {extensionsError ? (
                <p
                  className="bot-dialog-banner is-error"
                  data-testid="bot-extensions-error"
                  role="alert"
                >
                  {extensionsError}
                </p>
              ) : null}
              {extensionsError && extensionsSnapshot === null ? (
                <div className="bot-dialog-inline-actions">
                  <DialogButton
                    data-testid="bot-extensions-retry"
                    onClick={() => void loadExtensions()}
                    disabled={extensionsLoading}
                  >
                    {t("app.action.retry")}
                  </DialogButton>
                </div>
              ) : null}
              {extensionsLoading && extensionsSnapshot === null ? (
                <p className="bot-ext-empty" data-testid="bot-extensions-loading">
                  {t("bot_dialog.extensions_loading")}
                </p>
              ) : null}
              {extensionsSnapshot !== null && extensionRuntime.length > 0
                ? extensionGroups.map((group) => {
                    const kindLabel = t(`extensions.kind_${group.kind}`);
                    return (
                      <section
                        key={group.kind}
                        className="bot-ext-group"
                        data-testid={`bot-ext-group-${group.kind}`}
                      >
                        <header className="bot-ext-group-head">
                          <h4>{kindLabel}</h4>
                          <span>
                            {t(
                              mode === "create"
                                ? "bot_dialog.extensions_selected_group_count"
                                : "bot_dialog.extensions_group_count",
                              {
                                p0: group.enabled,
                                p1: group.assets.length,
                              },
                            )}
                          </span>
                        </header>
                        {group.assets.length === 0 ? (
                          <p className="bot-ext-empty">
                            {t("bot_dialog.extensions_empty", { p0: kindLabel })}
                          </p>
                        ) : (
                          <ul className="bot-ext-list">
                            {group.assets.map((asset) => {
                              const key = extensionKey(asset.kind, asset.id);
                              const binding = extensionsSnapshot.bindings.find(
                                (candidate) =>
                                  candidate.kind === asset.kind &&
                                  candidate.asset_id === asset.id &&
                                  candidate.bot_id === editBotId,
                              );
                              const trusted = asset.trust_state === "trusted";
                              const enabled =
                                mode === "create"
                                  ? selectedExtensions.includes(key)
                                  : binding?.enabled === true;
                              const issue =
                                mode === "create" ? null : extensionBindingIssue(binding);
                              const canToggle =
                                trusted && !runtimeOrLocationChanged && !extensionsBusy;
                              return (
                                <li
                                  key={key}
                                  className="bot-ext-row"
                                  data-testid="bot-ext-row"
                                  data-kind={asset.kind}
                                  data-asset-id={asset.id}
                                  data-enabled={String(enabled)}
                                  data-trusted={String(trusted)}
                                >
                                  <div className="bot-ext-copy">
                                    <span className="bot-ext-name">{asset.name}</span>
                                    <span className="bot-ext-meta">
                                      {asset.version ? (
                                        <span className="bot-ext-version">v{asset.version}</span>
                                      ) : null}
                                      {!trusted ? (
                                        <span className="bot-ext-badge" data-state="warn">
                                          {asset.trust_state === "changed"
                                            ? t("extensions.changed")
                                            : t("extensions.untrusted")}
                                        </span>
                                      ) : null}
                                      {issue ? (
                                        <span className="bot-ext-badge" data-state="warn">
                                          {issue}
                                        </span>
                                      ) : null}
                                    </span>
                                  </div>
                                  <button
                                    type="button"
                                    role="switch"
                                    aria-checked={enabled}
                                    aria-label={t("bot_dialog.extension_toggle_aria", {
                                      p0: asset.name,
                                    })}
                                    title={
                                      !trusted
                                        ? t("bot_dialog.extensions_need_trust")
                                        : runtimeOrLocationChanged
                                          ? t("bot_dialog.extensions_runtime_changed")
                                          : t("bot_dialog.extension_toggle_aria", {
                                              p0: asset.name,
                                            })
                                    }
                                    className={`bot-ext-switch${enabled ? " is-on" : ""}`}
                                    data-testid="bot-ext-toggle"
                                    disabled={!canToggle}
                                    onClick={() => void toggleExtension(asset, !enabled)}
                                  >
                                    <span className="bot-ext-switch-thumb" aria-hidden="true" />
                                  </button>
                                </li>
                              );
                            })}
                          </ul>
                        )}
                      </section>
                    );
                  })
                : null}
            </div>
          ) : tab === "memory" ? (
            <div className="bot-dialog-memory" data-testid="bot-memory">
              <div className="bot-dialog-section-head">
                <div>
                  <h3>{t("bots.memory_title")}</h3>
                  <p>{t("bot_dialog.memory_hint")}</p>
                </div>
                <span className="bot-dialog-memory-bytes">
                  {t("bots.memory_bytes", {
                    p0: String(memoryBytes),
                    p1: String(BOT_MEMORY_MAX_BYTES),
                  })}
                </span>
              </div>
              <label className="bot-dialog-textarea-field">
                <span>memory.md</span>
                <textarea
                  data-testid="bot-memory-content"
                  rows={10}
                  value={memory}
                  disabled={busy}
                  onChange={(event) => {
                    setMemory(event.target.value);
                    setMemoryBytes(new TextEncoder().encode(event.target.value).length);
                  }}
                />
              </label>
              <label className="bot-dialog-textarea-field">
                <span>archive.md</span>
                <textarea
                  data-testid="bot-memory-archive"
                  rows={5}
                  value={archive}
                  disabled={busy}
                  onChange={(event) => setArchive(event.target.value)}
                />
              </label>
              <div className="bot-dialog-inline-actions">
                <DialogButton
                  variant="primary"
                  onClick={() => void handleSaveMemory()}
                  disabled={busy || memoryTooLarge(memory) || !memoryDirty}
                  data-testid="bot-memory-save"
                >
                  {t("bot_dialog.save_memory")}
                </DialogButton>
                <DialogButton
                  onClick={() => void handleUndoMemory()}
                  disabled={busy}
                  data-testid="bot-memory-undo"
                >
                  {t("bots.memory_undo")}
                </DialogButton>
              </div>
              {memoryDiff ? (
                <div className="bot-dialog-diff-card" data-testid="bot-memory-diff">
                  <h4>{t("bots.memory_diff_title")}</h4>
                  <AsciiDiff before={memoryDiff.before} after={memoryDiff.after} />
                  <div className="bot-dialog-inline-actions">
                    <DialogButton
                      variant="primary"
                      onClick={() => void handleSaveMemory()}
                      disabled={busy}
                      data-testid="bot-memory-diff-confirm"
                    >
                      {t("bots.memory_diff_confirm")}
                    </DialogButton>
                    <DialogButton
                      onClick={() => setMemoryDiff(null)}
                      disabled={busy}
                      data-testid="bot-memory-diff-cancel"
                    >
                      {t("bots.cancel")}
                    </DialogButton>
                  </div>
                </div>
              ) : null}
            </div>
          ) : (
            <div className="bot-dialog-more">
              <section className="bot-dialog-section">
                <div className="bot-dialog-section-head">
                  <h3>{t("bot_dialog.lifecycle_title")}</h3>
                </div>
                <div className="bot-dialog-action-grid">
                  <button
                    type="button"
                    className="bot-dialog-action-card"
                    data-testid="bot-more-duplicate"
                    disabled={busy}
                    onClick={() => void handleDuplicate()}
                  >
                    <strong>{t("bots.duplicate")}</strong>
                  </button>
                  <button
                    type="button"
                    className="bot-dialog-action-card"
                    data-testid="bot-more-export"
                    disabled={busy}
                    onClick={() => void handleExport()}
                  >
                    <strong>{t("bots.export")}</strong>
                  </button>
                  {bot && !bot.is_builtin ? (
                    <button
                      type="button"
                      className="bot-dialog-action-card"
                      data-testid="bot-more-archive"
                      disabled={busy}
                      onClick={() => void handleArchiveToggle()}
                    >
                      <strong>
                        {bot.archived_at === null ? t("bots.archive") : t("bots.restore")}
                      </strong>
                    </button>
                  ) : null}
                </div>
              </section>

              {bot && !bot.is_builtin && bot.archived_at !== null ? (
                <section className="bot-dialog-section is-danger">
                  <div className="bot-dialog-section-head">
                    <h3>{t("bot_dialog.delete_title")}</h3>
                    <p>{t("bot_dialog.delete_hint")}</p>
                  </div>
                  {confirmDelete ? (
                    <div className="bot-dialog-delete-confirm" data-testid="bot-delete-confirm">
                      <label className="bot-dialog-textarea-field">
                        <span>{t("bot_dialog.delete_confirm_label", { p0: bot.name })}</span>
                        <input
                          type="text"
                          className="bot-dialog-input"
                          data-testid="bot-delete-confirm-name"
                          value={confirmName}
                          placeholder={bot.name}
                          disabled={busy}
                          onChange={(event) => setConfirmName(event.target.value)}
                        />
                      </label>
                      <div className="bot-dialog-inline-actions">
                        <DialogButton
                          variant="danger"
                          data-testid="bot-delete-confirm-submit"
                          disabled={busy || confirmName.trim().length === 0}
                          onClick={() => void handleDelete()}
                        >
                          {t("bots.delete")}
                        </DialogButton>
                        <DialogButton
                          data-testid="bot-delete-confirm-cancel"
                          disabled={busy}
                          onClick={() => {
                            setConfirmDelete(false);
                            setConfirmName("");
                          }}
                        >
                          {t("bots.cancel")}
                        </DialogButton>
                      </div>
                    </div>
                  ) : (
                    <DialogButton
                      variant="danger"
                      data-testid="bot-more-delete"
                      disabled={busy}
                      onClick={() => setConfirmDelete(true)}
                    >
                      {t("bots.delete")}
                    </DialogButton>
                  )}
                </section>
              ) : null}
            </div>
          )}
        </div>

        <footer className="bot-dialog-foot">
          <span className="bot-dialog-foot-note">
            {mode === "edit" && bot?.is_builtin ? t("bot_dialog.builtin_note") : null}
          </span>
          <div className="bot-dialog-foot-actions">{footer}</div>
        </footer>
      </section>
    </div>
  );
}

function RUNTIMES_READY_FOR_WARMUP(runtimes: RuntimeInfo[] | null): boolean {
  return runtimes !== null && runtimes.length > 0;
}
