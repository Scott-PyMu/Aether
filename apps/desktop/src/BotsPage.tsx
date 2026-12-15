/**
 * Bot 编辑器（ADR-047 / WBS T4-1/T4-3）。
 *
 * - 列表：内置/自定义、归档过滤、可用性（缺失运行时/模型）与隔离等级；
 * - 编辑：名称/描述/运行时/模型/降级链/提示词/工具白名单/权限/记忆/派遣限额；
 * - 记忆：`memory.md` + `archive.md` 双栏、实时字节计数（≤8 KiB）、哈希乐观锁与撤销；
 * - 导入：两阶段预览（高危权限高亮）→ 确认落库。
 */
import { useCallback, useEffect, useMemo, useState, type CSSProperties } from "react";

import {
  BOT_MEMORY_MAX_BYTES,
  BOT_TOOL_IDS,
  botsIpc as productionBotsIpc,
  botNameTooLong,
  hasHighRiskToolAllowlist,
  memoryTooLarge,
  type BotEntry,
  type BotImportPreview,
  type BotsIpc,
} from "./bots";
import {
  BOT_AVATAR_EXTRA_COLORS,
  BOT_AVATAR_EXTRA_SHAPES,
  BOT_AVATAR_PICKER_COLORS,
  BOT_AVATAR_PICKER_SHAPES,
  BotAvatar,
  BotShapeIcon,
  botIconKind,
  defaultBotAvatarColor,
  defaultBotAvatarShape,
  encodeBotAvatarConfig,
  normalizeBotAvatarColor,
  parseBotAvatarConfig,
  type BotAvatarColorOption,
  type BotAvatarShape,
} from "./BotAvatar";
import { describeIpcError } from "./startup";
import { t } from "./i18n";
import { memoryDiffLines } from "./memoryDiff";

export interface BotsPageProps {
  ipc?: BotsIpc;
  onChanged?: () => void;
}

interface EditorState {
  botId: string | null;
  name: string;
  description: string;
  iconStyle: BotAvatarShape;
  iconColor: string;
  runtimeId: string;
  modelId: string;
  thinkingDepth: string;
  systemPrompt: string;
  tools: string[];
  customTool: string;
  fullAccess: boolean;
  permissionRules: Record<string, "allow" | "ask" | "deny">;
  memoryEnabled: boolean;
  delegateLimit: string;
  acceptsGeneral: boolean;
  acceptsWorkflow: boolean;
}

const EMPTY_EDITOR: EditorState = {
  botId: null,
  name: "",
  description: "",
  iconStyle: "circle",
  iconColor: "",
  runtimeId: "",
  modelId: "",
  thinkingDepth: "",
  systemPrompt: "",
  tools: [],
  customTool: "",
  fullAccess: false,
  permissionRules: {},
  memoryEnabled: true,
  delegateLimit: "5",
  acceptsGeneral: true,
  acceptsWorkflow: true,
};

function AvatarShapeOption({
  shape,
  selected,
  disabled,
  onSelect,
}: {
  shape: BotAvatarShape;
  selected: boolean;
  disabled: boolean;
  onSelect: () => void;
}) {
  const label = t(`bots.avatar_style_${shape}`);
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      aria-label={label}
      title={label}
      className="bot-avatar-style-option"
      data-testid={`bot-avatar-style-${shape}`}
      disabled={disabled}
      onClick={onSelect}
    >
      <BotShapeIcon shape={shape} />
    </button>
  );
}

function AvatarColorSwatch({
  option,
  selected,
  disabled,
  onSelect,
}: {
  option: BotAvatarColorOption;
  selected: boolean;
  disabled: boolean;
  onSelect: () => void;
}) {
  const label = t(`bots.avatar_color_${option.name}`);
  return (
    <button
      type="button"
      className="bot-avatar-color-swatch"
      data-testid="bot-avatar-color-preset"
      data-color={option.value}
      aria-label={`${t("bots.avatar_color")} ${label}`}
      title={label}
      aria-pressed={selected}
      disabled={disabled}
      style={{ background: option.value }}
      onClick={onSelect}
    />
  );
}

function editorFromBot(bot: BotEntry): EditorState {
  const avatar = parseBotAvatarConfig(bot.avatar_ref);
  return {
    botId: bot.id,
    name: bot.name,
    description: bot.description,
    iconStyle: avatar.custom ? avatar.style : defaultBotAvatarShape(botIconKind(bot)),
    iconColor: avatar.color ?? "",
    runtimeId: bot.runtime_id,
    modelId: bot.model_id ?? "",
    thinkingDepth: bot.thinking_depth === null ? "" : String(bot.thinking_depth),
    systemPrompt: bot.system_prompt,
    tools: bot.tool_allowlist.filter((tool) => (BOT_TOOL_IDS as readonly string[]).includes(tool)),
    customTool: bot.tool_allowlist
      .filter((tool) => !(BOT_TOOL_IDS as readonly string[]).includes(tool))
      .join(","),
    fullAccess: bot.permission.full_access,
    permissionRules: bot.permission.rules,
    memoryEnabled: bot.memory_enabled,
    delegateLimit: String(bot.delegate_limit),
    acceptsGeneral: bot.accepts_from.includes("general_assistant"),
    acceptsWorkflow: bot.accepts_from.includes("workflow"),
  };
}

export function BotsPage({ ipc = productionBotsIpc, onChanged }: BotsPageProps) {
  const [bots, setBots] = useState<BotEntry[] | null>(null);
  const [includeArchived, setIncludeArchived] = useState(false);
  const [editor, setEditor] = useState<EditorState>(EMPTY_EDITOR);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [memory, setMemory] = useState("");
  const [archive, setArchive] = useState("");
  const [memoryHash, setMemoryHash] = useState<string | null>(null);
  const [memoryBytes, setMemoryBytes] = useState(0);
  const [memoryBaseline, setMemoryBaseline] = useState("");
  const [archiveBaseline, setArchiveBaseline] = useState("");
  const [memoryDiff, setMemoryDiff] = useState<{ before: string; after: string } | null>(null);
  const [importPath, setImportPath] = useState("");
  const [preview, setPreview] = useState<BotImportPreview | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<{ id: string; name: string } | null>(null);
  const [confirmName, setConfirmName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const selected = useMemo(
    () => bots?.find((bot) => bot.id === selectedId) ?? null,
    [bots, selectedId],
  );

  const refresh = useCallback(async () => {
    try {
      const list = await ipc.listBots(includeArchived);
      setBots(list);
      setError(null);
    } catch (failure) {
      setBots([]);
      setError(describeIpcError(failure));
    }
  }, [includeArchived, ipc]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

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
        setError(null);
      } catch (failure) {
        setError(describeIpcError(failure));
      }
    },
    [ipc],
  );

  useEffect(() => {
    if (selectedId) {
      void loadMemory(selectedId);
    } else {
      setMemory("");
      setArchive("");
      setMemoryHash(null);
      setMemoryBytes(0);
      setMemoryBaseline("");
      setArchiveBaseline("");
      setMemoryDiff(null);
    }
  }, [loadMemory, selectedId]);

  const selectBot = useCallback((bot: BotEntry) => {
    setSelectedId(bot.id);
    setEditor(editorFromBot(bot));
    setNotice(null);
    setError(null);
  }, []);

  const startCreate = useCallback(() => {
    setSelectedId(null);
    setEditor({ ...EMPTY_EDITOR });
    setNotice(null);
    setError(null);
  }, []);

  const report = useCallback((failure: unknown) => {
    setError(describeIpcError(failure));
    setNotice(null);
  }, []);

  const onSave = useCallback(async () => {
    if (editor.name.trim().length === 0 || botNameTooLong(editor.name)) {
      setError(t("bots.name_invalid"));
      return;
    }
    if (editor.runtimeId.trim().length === 0) {
      setError(t("bots.runtime_required"));
      return;
    }
    setBusy(true);
    try {
      const customTools = editor.customTool
        .split(",")
        .map((value) => value.trim())
        .filter(Boolean);
      const saved = await ipc.saveBot({
        ...(editor.botId ? { bot_id: editor.botId } : {}),
        name: editor.name.trim(),
        description: editor.description,
        avatar_ref: encodeBotAvatarConfig({
          style: editor.iconStyle,
          color: normalizeBotAvatarColor(editor.iconColor),
        }),
        runtime_id: editor.runtimeId.trim(),
        model_id: editor.modelId.trim() ? editor.modelId.trim() : null,
        thinking_depth: editor.thinkingDepth === "" ? null : Number(editor.thinkingDepth),
        system_prompt: editor.systemPrompt,
        tool_allowlist: [...editor.tools, ...customTools],
        permission: { full_access: editor.fullAccess, rules: editor.permissionRules },
        memory_enabled: editor.memoryEnabled,
        delegate_limit: Number(editor.delegateLimit || "5"),
        accepts_from: [
          ...(editor.acceptsGeneral ? (["general_assistant"] as const) : []),
          ...(editor.acceptsWorkflow ? (["workflow"] as const) : []),
        ],
      });
      setSelectedId(saved.id);
      setEditor(editorFromBot(saved));
      setNotice(t("bots.saved"));
      await refresh();
      onChanged?.();
    } catch (failure) {
      report(failure);
    } finally {
      setBusy(false);
    }
  }, [editor, ipc, onChanged, refresh, report]);

  const onDuplicate = useCallback(async () => {
    if (!selected) {
      return;
    }
    setBusy(true);
    try {
      const copy = await ipc.duplicateBot(selected.id);
      setSelectedId(copy.id);
      setEditor(editorFromBot(copy));
      setNotice(t("bots.duplicated"));
      await refresh();
      onChanged?.();
    } catch (failure) {
      report(failure);
    } finally {
      setBusy(false);
    }
  }, [ipc, onChanged, refresh, report, selected]);

  const onArchiveToggle = useCallback(
    async (bot: BotEntry) => {
      setBusy(true);
      try {
        if (bot.archived_at === null) {
          await ipc.archiveBot(bot.id);
          setNotice(t("bots.archived"));
        } else {
          await ipc.restoreBot(bot.id);
          setNotice(t("bots.restored"));
        }
        await refresh();
        onChanged?.();
      } catch (failure) {
        report(failure);
      } finally {
        setBusy(false);
      }
    },
    [ipc, onChanged, refresh, report],
  );

  const onDelete = useCallback(async () => {
    if (!confirmDelete) {
      return;
    }
    setBusy(true);
    try {
      await ipc.deleteBot(confirmDelete.id, confirmName);
      setConfirmDelete(null);
      setConfirmName("");
      if (selectedId === confirmDelete.id) {
        startCreate();
      }
      setNotice(t("bots.deleted"));
      await refresh();
      onChanged?.();
    } catch (failure) {
      report(failure);
    } finally {
      setBusy(false);
    }
  }, [confirmDelete, confirmName, ipc, onChanged, refresh, report, selectedId, startCreate]);

  const onExport = useCallback(async () => {
    if (!selected) {
      return;
    }
    setBusy(true);
    try {
      const result = await ipc.exportBot(selected.id);
      setNotice(t("bots.exported", { p0: result.file_path }));
    } catch (failure) {
      report(failure);
    } finally {
      setBusy(false);
    }
  }, [ipc, report, selected]);

  const onPreviewImport = useCallback(async () => {
    if (!importPath.trim()) {
      return;
    }
    setBusy(true);
    try {
      const result = await ipc.previewImport(importPath.trim());
      setPreview(result);
      setError(null);
    } catch (failure) {
      setPreview(null);
      report(failure);
    } finally {
      setBusy(false);
    }
  }, [importPath, ipc, report]);

  const onConfirmImport = useCallback(async () => {
    if (!preview) {
      return;
    }
    setBusy(true);
    try {
      const result = await ipc.confirmImport(importPath.trim());
      setPreview(null);
      setImportPath("");
      setNotice(result.renamed ? t("bots.imported_renamed") : t("bots.imported"));
      await refresh();
      onChanged?.();
    } catch (failure) {
      report(failure);
    } finally {
      setBusy(false);
    }
  }, [importPath, ipc, onChanged, preview, refresh, report]);

  const onSaveMemory = useCallback(async () => {
    if (!selectedId) {
      return;
    }
    if (memoryTooLarge(memory)) {
      setError(t("bots.memory_too_large"));
      return;
    }
    if (
      memoryDiff === null &&
      (memory !== memoryBaseline || archive !== archiveBaseline)
    ) {
      setMemoryDiff({ before: memoryBaseline, after: memory });
      return;
    }
    setBusy(true);
    try {
      const saved = await ipc.updateMemory(selectedId, memory, archive, memoryHash);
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
        await loadMemory(selectedId);
        setError(t("bots.memory_conflict_refresh"));
      } else {
        report(failure);
      }
    } finally {
      setBusy(false);
    }
  }, [
    archive,
    archiveBaseline,
    ipc,
    loadMemory,
    memory,
    memoryBaseline,
    memoryDiff,
    memoryHash,
    report,
    selectedId,
  ]);

  const onUndoMemory = useCallback(async () => {
    if (!selectedId) {
      return;
    }
    setBusy(true);
    try {
      const snapshot = await ipc.undoMemory(selectedId);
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
  }, [ipc, report, selectedId]);

  const isolation = selected?.availability.isolation_level ?? "prompt_only";
  const execAndMemory = editor.memoryEnabled && editor.tools.includes("exec");
  const highRisk = hasHighRiskToolAllowlist(editor.tools);
  const editorBotIdentity = {
    id: editor.botId ?? "",
    name: editor.name || selected?.name || t("bots.create"),
    description: editor.description,
    is_builtin: selected?.is_builtin ?? false,
    avatar_ref: encodeBotAvatarConfig({
      style: editor.iconStyle,
      color: normalizeBotAvatarColor(editor.iconColor),
    }),
  };
  const editorSelectedColor =
    normalizeBotAvatarColor(editor.iconColor) ??
    defaultBotAvatarColor(botIconKind(editorBotIdentity));

  const toggleTool = useCallback((tool: string) => {
    setEditor((current) => ({
      ...current,
      tools: current.tools.includes(tool)
        ? current.tools.filter((item) => item !== tool)
        : [...current.tools, tool],
    }));
  }, []);

  return (
    <section className="bots-page" data-testid="bots-page">
      <header className="bots-header">
        <div className="bots-header-copy">
          <h3>{t("bots.title")}</h3>
          <p className="settings-note">{t("bots.description_hint")}</p>
        </div>
        <div className="bots-header-actions">
          <label className="bots-toggle-chip">
            <input
              type="checkbox"
              data-testid="bots-include-archived"
              checked={includeArchived}
              onChange={(event) => setIncludeArchived(event.target.checked)}
            />
            <span>{t("bots.include_archived")}</span>
          </label>
          <button
            type="button"
            className="btn-add bots-create-button"
            data-testid="bot-create"
            onClick={startCreate}
            disabled={busy}
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M8 3v10M3 8h10" />
            </svg>
            <span>{t("bots.create")}</span>
          </button>
        </div>
      </header>

      {notice ? (
        <p className="settings-notice bots-status" data-testid="bots-notice" role="status">
          {notice}
        </p>
      ) : null}
      {error ? (
        <p className="settings-error bots-status" data-testid="bots-error" role="alert">
          {error}
        </p>
      ) : null}

      <section className="bots-panel bots-library">
        <div className="bots-panel-head">
          <h4>{t("bots.list_title")}</h4>
          {bots ? <span className="bots-count">{bots.length}</span> : null}
        </div>
        {bots === null ? <p className="bots-placeholder">{t("bots.loading")}</p> : null}
        {bots && bots.length === 0 ? (
          <p className="bots-placeholder">{t("bots.empty")}</p>
        ) : null}
        {bots && bots.length > 0 ? (
          <ul className="bots-list">
            {bots.map((bot) => (
              <li key={bot.id} className="bots-list-item">
                <button
                  type="button"
                  data-testid="bot-item"
                  data-bot-id={bot.id}
                  data-builtin={String(bot.is_builtin)}
                  data-archived={String(bot.archived_at !== null)}
                  data-active={String(bot.id === selectedId)}
                  className={bot.id === selectedId ? "bot-item on" : "bot-item"}
                  onClick={() => selectBot(bot)}
                >
                  <span className="bot-item-main">
                    <BotAvatar
                      bot={bot}
                      size="sm"
                      animated={false}
                      state={
                        bot.archived_at !== null || !bot.availability.available
                          ? "unavailable"
                          : "idle"
                      }
                    />
                    <span className="bot-item-copy">
                      <span className="bot-item-head">
                        <span className="bot-item-name">{bot.name}</span>
                        <span className="bot-item-badges">
                          {bot.is_builtin ? (
                            <span className="bot-badge">{t("bots.builtin")}</span>
                          ) : null}
                          {bot.archived_at !== null ? (
                            <span className="bot-badge bot-badge-archived">
                              {t("bots.archived_label")}
                            </span>
                          ) : null}
                        </span>
                      </span>
                      <span className="bot-item-description">
                        {bot.description || t("bots.no_description")}
                      </span>
                    </span>
                  </span>
                  <span className="bot-item-meta">
                    <span className="bot-item-runtime">
                      {bot.runtime_id || t("bots.unbound_runtime")}
                    </span>
                    {!bot.availability.available ? (
                      <small className="bot-item-warning" data-testid="bot-missing-dependency">
                        {bot.availability.missing_dependencies.join("; ")}
                      </small>
                    ) : null}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        ) : null}
      </section>

      <section className="bots-panel bots-editor">
        <div className="bots-panel-head bots-editor-head">
          <div className="bots-editor-title">
            <BotAvatar
              bot={editorBotIdentity}
              size="md"
              animated={false}
              state={selected && !selected.availability.available ? "unavailable" : "idle"}
            />
            <h4>{editor.botId ? t("bots.edit") : t("bots.create")}</h4>
          </div>
          {selected ? (
            <span className={`bot-isolation-pill level-${isolation}`}>
              {isolation === "enforced" ? t("bots.enforced_short") : t("bots.prompt_only_short")}
            </span>
          ) : null}
        </div>
        {selected ? (
          <p
            className={`bot-callout ${isolation === "enforced" ? "bot-callout-info" : "bot-callout-warn"}`}
            data-testid="bot-isolation"
            data-level={isolation}
          >
            {isolation === "enforced" ? t("bots.enforced") : t("bots.prompt_only")}
          </p>
        ) : null}
        {execAndMemory ? (
          <p className="bot-callout bot-callout-danger" data-testid="bot-exec-memory-warning">
            {t("bots.exec_memory_warning")}
          </p>
        ) : null}

        <section className="bot-group">
          <h5>{t("bots.section_basic")}</h5>
          <div className="bot-form-grid">
            <label className="bot-field">
              <span className="bot-field-label">{t("bots.name")}</span>
              <input
                data-testid="bot-edit-name"
                value={editor.name}
                maxLength={64}
                disabled={busy}
                onChange={(event) => setEditor({ ...editor, name: event.target.value })}
              />
            </label>
            <label className="bot-field">
              <span className="bot-field-label">{t("bots.runtime")}</span>
              <input
                data-testid="bot-edit-runtime"
                value={editor.runtimeId}
                placeholder="claude-code / codex / deepseek-harness / grok-build"
                disabled={busy}
                onChange={(event) => setEditor({ ...editor, runtimeId: event.target.value })}
              />
            </label>
            <label className="bot-field bot-field-full">
              <span className="bot-field-label">{t("bots.description")}</span>
              <input
                data-testid="bot-edit-description"
                value={editor.description}
                disabled={busy}
                onChange={(event) => setEditor({ ...editor, description: event.target.value })}
              />
            </label>
            <div className="bot-field bot-field-full">
              <span className="bot-field-label">{t("bots.avatar_style")}</span>
              <div
                className="bot-avatar-editor"
                data-testid="bot-edit-avatar"
                style={{ "--bot-option-color": editorSelectedColor } as CSSProperties}
              >
                <div className="bot-avatar-preview" data-testid="bot-avatar-preview">
                  <BotAvatar
                    bot={editorBotIdentity}
                    size="lg"
                    animated={false}
                    state={
                      selected && !selected.availability.available ? "unavailable" : "idle"
                    }
                  />
                </div>
                <div className="bot-avatar-editor-controls">
                  <div
                    className="bot-avatar-style-options"
                    role="radiogroup"
                    aria-label={t("bots.avatar_style")}
                  >
                    {BOT_AVATAR_PICKER_SHAPES.map((shape) => (
                      <AvatarShapeOption
                        key={shape}
                        shape={shape}
                        selected={editor.iconStyle === shape}
                        disabled={busy}
                        onSelect={() => setEditor({ ...editor, iconStyle: shape })}
                      />
                    ))}
                  </div>
                  <details className="bot-avatar-more">
                    <summary>{t("bots.avatar_more_shapes")}</summary>
                    <div
                      className="bot-avatar-style-options"
                      role="radiogroup"
                      aria-label={t("bots.avatar_more_shapes")}
                    >
                      {BOT_AVATAR_EXTRA_SHAPES.map((shape) => (
                        <AvatarShapeOption
                          key={shape}
                          shape={shape}
                          selected={editor.iconStyle === shape}
                          disabled={busy}
                          onSelect={() => setEditor({ ...editor, iconStyle: shape })}
                        />
                      ))}
                    </div>
                  </details>
                  <div className="bot-avatar-color-row">
                    <span className="bot-avatar-editor-label">{t("bots.avatar_color")}</span>
                    <div
                      className="bot-avatar-color-options"
                      role="group"
                      aria-label={t("bots.avatar_color")}
                    >
                      <button
                        type="button"
                        className="bot-avatar-color-auto"
                        data-testid="bot-avatar-color-auto"
                        aria-pressed={editor.iconColor === ""}
                        disabled={busy}
                        onClick={() => setEditor({ ...editor, iconColor: "" })}
                      >
                        {t("bots.avatar_color_auto")}
                      </button>
                      {BOT_AVATAR_PICKER_COLORS.map((option) => (
                        <AvatarColorSwatch
                          key={option.value}
                          option={option}
                          selected={
                            normalizeBotAvatarColor(editor.iconColor) === option.value
                          }
                          disabled={busy}
                          onSelect={() => setEditor({ ...editor, iconColor: option.value })}
                        />
                      ))}
                      <label className="bot-avatar-color-custom">
                        <input
                          type="color"
                          data-testid="bot-edit-avatar-color"
                          value={editorSelectedColor}
                          disabled={busy}
                          onChange={(event) =>
                            setEditor({ ...editor, iconColor: event.target.value })
                          }
                        />
                        <span>{t("bots.avatar_color_custom")}</span>
                      </label>
                    </div>
                    <details className="bot-avatar-more">
                      <summary>{t("bots.avatar_more_colors")}</summary>
                      <div
                        className="bot-avatar-color-options"
                        role="group"
                        aria-label={t("bots.avatar_more_colors")}
                      >
                        {BOT_AVATAR_EXTRA_COLORS.map((option) => (
                          <AvatarColorSwatch
                            key={option.value}
                            option={option}
                            selected={
                              normalizeBotAvatarColor(editor.iconColor) === option.value
                            }
                            disabled={busy}
                            onSelect={() =>
                              setEditor({ ...editor, iconColor: option.value })
                            }
                          />
                        ))}
                      </div>
                    </details>
                  </div>
                </div>
              </div>
            </div>
            <label className="bot-field">
              <span className="bot-field-label">{t("bots.model")}</span>
              <input
                data-testid="bot-edit-model"
                value={editor.modelId}
                disabled={busy}
                onChange={(event) => setEditor({ ...editor, modelId: event.target.value })}
              />
            </label>
            <label className="bot-field">
              <span className="bot-field-label">{t("bots.thinking_depth")}</span>
              <input
                data-testid="bot-edit-depth"
                type="number"
                min={0}
                max={4}
                value={editor.thinkingDepth}
                disabled={busy}
                onChange={(event) => setEditor({ ...editor, thinkingDepth: event.target.value })}
              />
            </label>
            <label className="bot-field bot-field-full">
              <span className="bot-field-label">{t("bots.system_prompt")}</span>
              <textarea
                data-testid="bot-edit-prompt"
                rows={5}
                value={editor.systemPrompt}
                disabled={busy}
                onChange={(event) => setEditor({ ...editor, systemPrompt: event.target.value })}
              />
            </label>
          </div>
        </section>

        <section className="bot-group">
          <h5>{t("bots.section_tools")}</h5>
          <fieldset className="bot-fieldset" data-testid="bot-tools">
            <legend>{t("bots.tools")}</legend>
            <div className="bot-tool-grid">
              {BOT_TOOL_IDS.map((tool) => (
                <label key={tool} className="bot-tool-option">
                  <input
                    type="checkbox"
                    data-tool={tool}
                    checked={editor.tools.includes(tool)}
                    disabled={busy}
                    onChange={() => toggleTool(tool)}
                  />
                  <span>{tool}</span>
                </label>
              ))}
            </div>
          </fieldset>
          <label className="bot-field">
            <span className="bot-field-label">{t("bots.custom_tools")}</span>
            <input
              data-testid="bot-edit-custom-tools"
              value={editor.customTool}
              placeholder="native.tool, another.tool"
              disabled={busy}
              onChange={(event) => setEditor({ ...editor, customTool: event.target.value })}
            />
          </label>
          {highRisk ? (
            <p className="bot-callout bot-callout-danger" data-testid="bot-high-risk-tool">
              {t("bots.high_risk_tools")}
            </p>
          ) : null}
          <div className="bot-option-grid">
            <label className="bot-check-card">
              <input
                type="checkbox"
                data-testid="bot-edit-full-access"
                checked={editor.fullAccess}
                disabled={busy}
                onChange={(event) => setEditor({ ...editor, fullAccess: event.target.checked })}
              />
              <span>{t("bots.full_access")}</span>
            </label>
            <label className="bot-check-card">
              <input
                type="checkbox"
                data-testid="bot-edit-memory"
                checked={editor.memoryEnabled}
                disabled={busy}
                onChange={(event) => setEditor({ ...editor, memoryEnabled: event.target.checked })}
              />
              <span>{t("bots.memory_enabled")}</span>
            </label>
          </div>
        </section>

        <section className="bot-group">
          <h5>{t("bots.section_delegation")}</h5>
          <div className="bot-form-grid">
            <label className="bot-field">
              <span className="bot-field-label">{t("bots.delegate_limit")}</span>
              <input
                data-testid="bot-edit-delegate-limit"
                type="number"
                min={0}
                max={100}
                value={editor.delegateLimit}
                disabled={busy}
                onChange={(event) => setEditor({ ...editor, delegateLimit: event.target.value })}
              />
            </label>
          </div>
          <div className="bot-option-grid">
            <label className="bot-check-card">
              <input
                type="checkbox"
                data-testid="bot-accepts-general"
                checked={editor.acceptsGeneral}
                disabled={busy}
                onChange={(event) =>
                  setEditor({ ...editor, acceptsGeneral: event.target.checked })
                }
              />
              <span>{t("bots.accepts_general")}</span>
            </label>
            <label className="bot-check-card">
              <input
                type="checkbox"
                data-testid="bot-accepts-workflow"
                checked={editor.acceptsWorkflow}
                disabled={busy}
                onChange={(event) =>
                  setEditor({ ...editor, acceptsWorkflow: event.target.checked })
                }
              />
              <span>{t("bots.accepts_workflow")}</span>
            </label>
          </div>
        </section>

        <div className="bots-action-bar">
          <button
            type="button"
            className="btn-primary"
            data-testid="bot-save"
            onClick={() => void onSave()}
            disabled={busy}
          >
            {t("bots.save")}
          </button>
          {selected ? (
            <>
              <button
                type="button"
                data-testid="bot-duplicate"
                onClick={() => void onDuplicate()}
                disabled={busy}
              >
                {t("bots.duplicate")}
              </button>
              <button
                type="button"
                data-testid="bot-export"
                onClick={() => void onExport()}
                disabled={busy}
              >
                {t("bots.export")}
              </button>
              {!selected.is_builtin ? (
                <button
                  type="button"
                  data-testid="bot-archive"
                  onClick={() => void onArchiveToggle(selected)}
                  disabled={busy}
                >
                  {selected.archived_at === null ? t("bots.archive") : t("bots.restore")}
                </button>
              ) : null}
              {!selected.is_builtin && selected.archived_at !== null ? (
                <button
                  type="button"
                  className="bot-danger-button"
                  data-testid="bot-delete"
                  onClick={() => {
                    setConfirmDelete({ id: selected.id, name: selected.name });
                    setConfirmName("");
                  }}
                  disabled={busy}
                >
                  {t("bots.delete")}
                </button>
              ) : null}
            </>
          ) : null}
        </div>

        {confirmDelete ? (
          <div className="bot-callout bot-callout-danger bot-delete-confirm" data-testid="bot-delete-confirm">
            <p>{t("bots.delete_confirm_hint", { p0: confirmDelete.name })}</p>
            <input
              data-testid="bot-delete-confirm-name"
              value={confirmName}
              placeholder={confirmDelete.name}
              onChange={(event) => setConfirmName(event.target.value)}
            />
            <div className="bots-action-row">
              <button
                type="button"
                className="btn-danger"
                onClick={() => void onDelete()}
                disabled={busy}
              >
                {t("bots.delete")}
              </button>
              <button
                type="button"
                onClick={() => setConfirmDelete(null)}
                disabled={busy}
              >
                {t("bots.cancel")}
              </button>
            </div>
          </div>
        ) : null}

        {selectedId ? (
          <section className="bot-group" data-testid="bot-memory">
            <div className="bot-group-head">
              <h5>{t("bots.memory_title")}</h5>
              <span className="bots-memory-bytes">
                {t("bots.memory_bytes", {
                  p0: String(memoryBytes),
                  p1: String(BOT_MEMORY_MAX_BYTES),
                })}
              </span>
            </div>
            <label className="bot-field">
              <span className="bot-field-label">memory.md</span>
              <textarea
                data-testid="bot-memory-content"
                rows={8}
                value={memory}
                disabled={busy}
                onChange={(event) => {
                  setMemory(event.target.value);
                  setMemoryBytes(new TextEncoder().encode(event.target.value).length);
                }}
              />
            </label>
            <label className="bot-field">
              <span className="bot-field-label">archive.md</span>
              <textarea
                data-testid="bot-memory-archive"
                rows={4}
                value={archive}
                disabled={busy}
                onChange={(event) => setArchive(event.target.value)}
              />
            </label>
            <div className="bots-action-row">
              <button
                type="button"
                className="btn-primary"
                data-testid="bot-memory-save"
                onClick={() => void onSaveMemory()}
                disabled={busy || memoryTooLarge(memory)}
              >
                {t("bots.memory_save")}
              </button>
              <button
                type="button"
                data-testid="bot-memory-undo"
                onClick={() => void onUndoMemory()}
                disabled={busy}
              >
                {t("bots.memory_undo")}
              </button>
            </div>
            {memoryDiff ? (
              <div className="bot-memory-diff" data-testid="bot-memory-diff">
                <h5>{t("bots.memory_diff_title")}</h5>
                <pre>
                  {memoryDiffLines(memoryDiff.before, memoryDiff.after)
                    .filter((line) => line.kind !== "same")
                    .slice(0, 200)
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
                <div className="bots-action-row">
                  <button
                    type="button"
                    className="btn-primary"
                    data-testid="bot-memory-diff-confirm"
                    disabled={busy}
                    onClick={() => void onSaveMemory()}
                  >
                    {t("bots.memory_diff_confirm")}
                  </button>
                  <button
                    type="button"
                    data-testid="bot-memory-diff-cancel"
                    disabled={busy}
                    onClick={() => setMemoryDiff(null)}
                  >
                    {t("bots.cancel")}
                  </button>
                </div>
              </div>
            ) : null}
          </section>
        ) : null}
      </section>

      <section className="bots-panel bots-import-panel" data-testid="bot-import">
        <div className="bots-panel-head">
          <h4>{t("bots.import_title")}</h4>
        </div>
        <p className="settings-note">{t("bots.import_hint")}</p>
        <div className="bot-import-row">
          <input
            data-testid="bot-import-path"
            aria-label={t("bots.import_title")}
            value={importPath}
            placeholder="C:\\path\\review.bot.json"
            onChange={(event) => setImportPath(event.target.value)}
          />
          <button
            type="button"
            className="btn-primary"
            data-testid="bot-import-preview"
            onClick={() => void onPreviewImport()}
            disabled={busy || importPath.trim().length === 0}
          >
            {t("bots.import_preview")}
          </button>
        </div>
        {preview ? (
          <div className="bot-import-preview" data-testid="bot-import-preview-panel">
            <p data-testid="bot-import-name">
              {preview.bot.name} → {preview.suggested_name}
            </p>
            <p data-testid="bot-import-dependency">
              {preview.dependencies.missing.length === 0
                ? t("bots.dependencies_ok")
                : preview.dependencies.missing.join("; ")}
            </p>
            {preview.dependencies.missing.length > 0 ? (
              <p className="settings-note">{t("bots.import_unavailable_allowed")}</p>
            ) : null}
            {preview.high_risk.has_warning ? (
              <p
                className="settings-error"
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
            <button
              type="button"
              className="btn-primary"
              data-testid="bot-import-confirm"
              onClick={() => void onConfirmImport()}
              disabled={busy}
            >
              {t("bots.import_confirm")}
            </button>
          </div>
        ) : null}
      </section>
    </section>
  );
}
