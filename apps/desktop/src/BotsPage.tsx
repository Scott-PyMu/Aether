/**
 * Bot 编辑器（ADR-047 / WBS T4-1/T4-3）。
 *
 * - 列表：内置/自定义、归档过滤、可用性（缺失运行时/模型）与隔离等级；
 * - 编辑：名称/描述/运行时/模型/降级链/提示词/工具白名单/权限/记忆/派遣限额；
 * - 记忆：`memory.md` + `archive.md` 双栏、实时字节计数（≤8 KiB）、哈希乐观锁与撤销；
 * - 导入：两阶段预览（高危权限高亮）→ 确认落库。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";

import {
  BOT_MEMORY_MAX_BYTES,
  BOT_TOOL_IDS,
  botsIpc as productionBotsIpc,
  botNameTooLong,
  hasHighRiskToolAllowlist,
  loadBotModelOptions,
  memoryTooLarge,
  peekBotModelOptions,
  usesAccountLoginRuntime,
  withRuntimeAvailabilityForBots,
  type BotEntry,
  type BotExecutionTarget,
  type BotImportPreview,
  type BotModelOption,
  type BotSaveInput,
  type BotsIpc,
} from "./bots";
import { deriveModelGroups, findModelProvider, type ProviderEntry } from "./providers";
import {
  THINKING_DEPTH_LABELS,
  THINKING_DEPTH_MAX,
  THINKING_DEPTH_MIN,
  type RuntimeInfo,
} from "./session";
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
import { defaultAetherEventListener, type AetherEventListener } from "./eventBridge";
import { t } from "./i18n";
import { memoryDiffLines } from "./memoryDiff";
import {
  workspacesIpc as productionWorkspacesIpc,
  type WorkspaceSummary,
  type WorkspacesIpc,
} from "./workspace";

export interface BotsPageProps {
  ipc?: BotsIpc;
  /** 当前工作台工作区（SSH 工作区按其远端探测运行时与模型；缺省 = 本机）。 */
  workspaceId?: string | null;
  /** 工作区列表（Bot 运行位置“指定工作区”选项；缺省 = 生产实现）。 */
  workspacesIpc?: WorkspacesIpc;
  /** 运行时状态事件监听（缺省 = 生产事件桥；测试注入替身）。 */
  eventListener?: AetherEventListener;
  onChanged?: () => void;
}

interface EditorState {
  botId: string | null;
  name: string;
  description: string;
  iconStyle: BotAvatarShape;
  iconColor: string;
  executionTarget: BotExecutionTarget;
  executionWorkspaceId: string;
  runtimeId: string;
  providerId: string;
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
  executionTarget: "follow_session",
  executionWorkspaceId: "",
  runtimeId: "",
  providerId: "",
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
    executionTarget: bot.execution_target ?? "follow_session",
    executionWorkspaceId: bot.execution_workspace_id ?? "",
    runtimeId: bot.runtime_id,
    providerId: "",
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

function makeEditorBotIdentity(editor: EditorState, selected: BotEntry | null) {
  return {
    id: editor.botId ?? "",
    name: editor.name || selected?.name || t("bots.create"),
    description: editor.description,
    is_builtin: selected?.is_builtin ?? false,
    avatar_ref: encodeBotAvatarConfig({
      style: editor.iconStyle,
      color: normalizeBotAvatarColor(editor.iconColor),
    }),
  };
}

function buildBotSaveInput(editor: EditorState): BotSaveInput {
  const customTools = editor.customTool
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  return {
    ...(editor.botId ? { bot_id: editor.botId } : {}),
    name: editor.name.trim(),
    description: editor.description,
    avatar_ref: encodeBotAvatarConfig({
      style: editor.iconStyle,
      color: normalizeBotAvatarColor(editor.iconColor),
    }),
    execution_target: editor.executionTarget,
    execution_workspace_id:
      editor.executionTarget === "workspace" && editor.executionWorkspaceId.trim()
        ? editor.executionWorkspaceId.trim()
        : null,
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
  };
}

function validateBotEditor(
  editor: EditorState,
  runtimes: RuntimeInfo[] | null,
): string | null {
  if (editor.name.trim().length === 0 || botNameTooLong(editor.name)) {
    return t("bots.name_invalid");
  }
  if (editor.runtimeId.trim().length === 0) {
    return t("bots.runtime_required");
  }
  if (editor.executionTarget === "workspace" && editor.executionWorkspaceId.trim().length === 0) {
    return t("bots.target_workspace_required");
  }
  if (
    runtimes !== null &&
    !runtimes.some((runtime) => runtime.id === editor.runtimeId)
  ) {
    return t("bots.runtime_unsupported_selection");
  }
  return null;
}

function workspaceTargetLabel(workspace: WorkspaceSummary): string {
  if (workspace.transport === "ssh") {
    const port = workspace.ssh_port && workspace.ssh_port !== 22 ? `:${workspace.ssh_port}` : "";
    const endpoint = workspace.ssh_host
      ? `${workspace.ssh_username ?? ""}@${workspace.ssh_host}${port}`
      : "SSH";
    return `${workspace.name} (${endpoint})`;
  }
  return `${workspace.name} (${t("bots.target_local")})`;
}

interface BotEditorFieldsProps {
  editor: EditorState;
  onChange: (next: EditorState) => void;
  busy: boolean;
  selected: BotEntry | null;
  currentWorkspaceId: string | null;
  workspaces: WorkspaceSummary[] | null;
  workspacesLoading: boolean;
  workspacesError: string | null;
  runtimes: RuntimeInfo[] | null;
  runtimesError: string | null;
  providers: ProviderEntry[] | null;
  providersError: string | null;
  modelOptions: BotModelOption[];
  modelsLoading: boolean;
  modelsError: string | null;
}

function BotEditorFields({
  editor,
  onChange,
  busy,
  selected,
  currentWorkspaceId,
  workspaces,
  workspacesLoading,
  workspacesError,
  runtimes,
  runtimesError,
  providers,
  providersError,
  modelOptions,
  modelsLoading,
  modelsError,
}: BotEditorFieldsProps) {
  const isolation = selected?.availability.isolation_level ?? "prompt_only";
  const execAndMemory = editor.memoryEnabled && editor.tools.includes("exec");
  const highRisk = hasHighRiskToolAllowlist(editor.tools);
  const identity = makeEditorBotIdentity(editor, selected);
  const editorSelectedColor =
    normalizeBotAvatarColor(editor.iconColor) ??
    defaultBotAvatarColor(botIconKind(identity));
  const runtimeKnown =
    runtimes?.some((runtime) => runtime.id === editor.runtimeId) ?? false;
  const loginRuntime = usesAccountLoginRuntime(editor.runtimeId);
  const providerGroups = deriveModelGroups(providers ?? []);
  const selectedProvider = providers
    ? (providers.find(
        (provider) =>
          provider.id === editor.providerId &&
          provider.enabled &&
          provider.models.some(
            (model) => model.enabled && model.model_id === editor.modelId,
          ),
      ) ?? findModelProvider(providers, editor.modelId))
    : null;
  const providerModels = selectedProvider
    ? selectedProvider.models.filter((model) => model.enabled)
    : [];
  const providerModelKnown = providerModels.some(
    (model) => model.model_id === editor.modelId,
  );
  const runtimeModelKnown = modelOptions.some((option) => option.id === editor.modelId);

  return (
    <>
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
              onChange={(event) => onChange({ ...editor, name: event.target.value })}
            />
          </label>
          <label className="bot-field">
            <span className="bot-field-label">{t("bots.execution_target")}</span>
            <select
              data-testid="bot-edit-target"
              value={editor.executionTarget}
              disabled={busy}
              onChange={(event) => {
                const executionTarget = event.target.value as BotExecutionTarget;
                let executionWorkspaceId = editor.executionWorkspaceId;
                if (executionTarget === "workspace" && executionWorkspaceId.trim() === "") {
                  executionWorkspaceId =
                    workspaces?.find(
                      (workspace) => workspace.workspace_id === currentWorkspaceId,
                    )?.workspace_id ??
                    workspaces?.[0]?.workspace_id ??
                    "";
                }
                onChange({
                  ...editor,
                  executionTarget,
                  executionWorkspaceId:
                    executionTarget === "workspace" ? executionWorkspaceId : "",
                });
              }}
            >
              <option value="follow_session">{t("bots.target_follow_session")}</option>
              <option value="local">{t("bots.target_local")}</option>
              <option value="workspace">{t("bots.target_workspace")}</option>
            </select>
          </label>
          {editor.executionTarget === "workspace" ? (
            <label className="bot-field">
              <span className="bot-field-label">{t("bots.target_workspace_select")}</span>
              <select
                data-testid="bot-edit-target-workspace"
                value={editor.executionWorkspaceId}
                disabled={busy || workspacesLoading || workspaces === null}
                onChange={(event) =>
                  onChange({
                    ...editor,
                    executionWorkspaceId: event.target.value,
                  })
                }
              >
                <option value="">
                  {workspacesLoading || workspaces === null
                    ? t("bots.workspaces_loading")
                    : t("bots.target_workspace_placeholder")}
                </option>
                {workspaces?.map((workspace) => (
                  <option key={workspace.workspace_id} value={workspace.workspace_id}>
                    {workspaceTargetLabel(workspace)}
                  </option>
                ))}
              </select>
              {workspacesError ? (
                <span className="bot-field-hint" data-testid="bot-target-workspaces-error">
                  {t("bots.target_workspace_load_failed", { p0: workspacesError })}
                </span>
              ) : null}
            </label>
          ) : null}
          <label className="bot-field">
            <span className="bot-field-label">{t("bots.runtime")}</span>
            <select
              data-testid="bot-edit-runtime"
              value={editor.runtimeId}
              disabled={busy || runtimes === null}
              onChange={(event) => {
                const runtimeId = event.target.value;
                const modeChanged =
                  usesAccountLoginRuntime(runtimeId) !==
                  usesAccountLoginRuntime(editor.runtimeId);
                onChange({
                  ...editor,
                  runtimeId,
                  ...(modeChanged ? { providerId: "", modelId: "" } : {}),
                });
              }}
            >
              <option value="">
                {runtimes === null
                  ? t("bots.runtime_loading")
                  : t("bots.runtime_placeholder")}
              </option>
              {runtimes?.map((runtime) => (
                <option
                  key={runtime.id}
                  value={runtime.id}
                  disabled={runtime.status === "disabled"}
                >
                  {runtime.name && runtime.name !== runtime.id
                    ? `${runtime.name} (${runtime.id})`
                    : runtime.id}
                </option>
              ))}
              {editor.runtimeId && !runtimeKnown ? (
                <option value={editor.runtimeId}>
                  {runtimes === null
                    ? editor.runtimeId
                    : t("bots.runtime_unsupported", { p0: editor.runtimeId })}
                </option>
              ) : null}
            </select>
            {runtimesError ? (
              <span className="bot-field-hint" data-testid="bot-runtime-error">
                {t("bots.runtime_load_failed", { p0: runtimesError })}
              </span>
            ) : null}
          </label>
          <label className="bot-field bot-field-full">
            <span className="bot-field-label">{t("bots.description")}</span>
            <input
              data-testid="bot-edit-description"
              value={editor.description}
              disabled={busy}
              onChange={(event) => onChange({ ...editor, description: event.target.value })}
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
                  bot={identity}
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
                      onSelect={() => onChange({ ...editor, iconStyle: shape })}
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
                        onSelect={() => onChange({ ...editor, iconStyle: shape })}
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
                      onClick={() => onChange({ ...editor, iconColor: "" })}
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
                        onSelect={() => onChange({ ...editor, iconColor: option.value })}
                      />
                    ))}
                    <label className="bot-avatar-color-custom">
                      <input
                        type="color"
                        data-testid="bot-edit-avatar-color"
                        value={editorSelectedColor}
                        disabled={busy}
                        onChange={(event) =>
                          onChange({ ...editor, iconColor: event.target.value })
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
                            onChange({ ...editor, iconColor: option.value })
                          }
                        />
                      ))}
                    </div>
                  </details>
                </div>
              </div>
            </div>
          </div>
          {loginRuntime ? (
            <label className="bot-field">
              <span className="bot-field-label">{t("bots.model")}</span>
              <select
                data-testid="bot-edit-model"
                value={editor.modelId}
                disabled={busy || modelsLoading}
                onChange={(event) =>
                  onChange({
                    ...editor,
                    providerId: "",
                    modelId: event.target.value,
                  })
                }
              >
                <option value="">
                  {modelsLoading ? t("bots.model_loading") : t("bots.model_default")}
                </option>
                {!modelsLoading
                  ? modelOptions.map((option) => (
                      <option key={option.id} value={option.id}>
                        {option.label}
                      </option>
                    ))
                  : null}
                {editor.modelId !== "" && (modelsLoading || !runtimeModelKnown) ? (
                  <option value={editor.modelId}>
                    {modelsLoading
                      ? editor.modelId
                      : t("bots.model_unsupported", { p0: editor.modelId })}
                  </option>
                ) : null}
              </select>
              {modelsError ? (
                <span className="bot-field-hint" data-testid="bot-model-error">
                  {t("bots.model_load_failed", { p0: modelsError })}
                </span>
              ) : null}
              <span
                className="bot-field-hint bot-field-hint-muted"
                data-testid="bot-login-runtime-hint"
              >
                {t("bots.account_runtime_models_hint")}
              </span>
            </label>
          ) : (
            <>
              <label className="bot-field">
                <span className="bot-field-label">{t("bots.provider")}</span>
                <select
                  data-testid="bot-edit-provider"
                  value={selectedProvider?.id ?? ""}
                  disabled={busy || providers === null || providerGroups.length === 0}
                  onChange={(event) => {
                    const providerId = event.target.value;
                    const group = providerGroups.find((item) => item.id === providerId);
                    onChange({
                      ...editor,
                      providerId,
                      modelId: group?.models[0]?.model_id ?? "",
                    });
                  }}
                >
                  <option value="">
                    {providers === null
                      ? t("bots.provider_loading")
                      : t("bots.provider_placeholder")}
                  </option>
                  {providerGroups.map((group) => (
                    <option key={group.id} value={group.id}>
                      {group.name}
                    </option>
                  ))}
                </select>
                {providersError ? (
                  <span className="bot-field-hint" data-testid="bot-provider-error">
                    {t("bots.provider_load_failed", { p0: providersError })}
                  </span>
                ) : null}
                {providers !== null && !providersError && providerGroups.length === 0 ? (
                  <span
                    className="bot-field-hint bot-field-hint-muted"
                    data-testid="bot-provider-empty"
                  >
                    {t("bots.provider_empty")}
                  </span>
                ) : null}
              </label>
              <label className="bot-field">
                <span className="bot-field-label">{t("bots.model")}</span>
                <select
                  data-testid="bot-edit-model"
                  value={editor.modelId}
                  disabled={
                    busy ||
                    providers === null ||
                    selectedProvider === null ||
                    providerModels.length === 0
                  }
                  onChange={(event) =>
                    onChange({
                      ...editor,
                      modelId: event.target.value,
                      ...(selectedProvider ? { providerId: selectedProvider.id } : {}),
                    })
                  }
                >
                  <option value="">
                    {providers === null
                      ? t("bots.model_loading")
                      : selectedProvider === null
                        ? t("bots.model_choose_provider")
                        : t("bots.model_placeholder")}
                  </option>
                  {providerModels.map((model) => (
                    <option key={model.id} value={model.model_id}>
                      {model.display_name || model.model_id}
                    </option>
                  ))}
                  {editor.modelId !== "" && !providerModelKnown ? (
                    <option value={editor.modelId}>
                      {t("bots.model_unsupported", { p0: editor.modelId })}
                    </option>
                  ) : null}
                </select>
              </label>
            </>
          )}
          <label className="bot-field">
            <span className="bot-field-label">{t("bots.thinking_depth")}</span>
            <select
              data-testid="bot-edit-depth"
              value={editor.thinkingDepth}
              disabled={busy}
              onChange={(event) => onChange({ ...editor, thinkingDepth: event.target.value })}
            >
              <option value="">{t("bots.thinking_depth_default")}</option>
              {Array.from(
                { length: THINKING_DEPTH_MAX - THINKING_DEPTH_MIN + 1 },
                (_, index) => THINKING_DEPTH_MIN + index,
              ).map((depth) => (
                <option key={depth} value={depth}>
                  {t(THINKING_DEPTH_LABELS[depth] ?? "session.high")}
                </option>
              ))}
            </select>
          </label>
          <label className="bot-field bot-field-full">
            <span className="bot-field-label">{t("bots.system_prompt")}</span>
            <textarea
              data-testid="bot-edit-prompt"
              rows={5}
              value={editor.systemPrompt}
              disabled={busy}
              onChange={(event) => onChange({ ...editor, systemPrompt: event.target.value })}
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
                  onChange={() =>
                    onChange({
                      ...editor,
                      tools: editor.tools.includes(tool)
                        ? editor.tools.filter((item) => item !== tool)
                        : [...editor.tools, tool],
                    })
                  }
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
            onChange={(event) => onChange({ ...editor, customTool: event.target.value })}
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
              onChange={(event) =>
                onChange({ ...editor, fullAccess: event.target.checked })
              }
            />
            <span>{t("bots.full_access")}</span>
          </label>
          <label className="bot-check-card">
            <input
              type="checkbox"
              data-testid="bot-edit-memory"
              checked={editor.memoryEnabled}
              disabled={busy}
              onChange={(event) =>
                onChange({ ...editor, memoryEnabled: event.target.checked })
              }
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
              onChange={(event) =>
                onChange({ ...editor, delegateLimit: event.target.value })
              }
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
                onChange({ ...editor, acceptsGeneral: event.target.checked })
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
                onChange({ ...editor, acceptsWorkflow: event.target.checked })
              }
            />
            <span>{t("bots.accepts_workflow")}</span>
          </label>
        </div>
      </section>
    </>
  );
}

export function BotsPage({
  ipc = productionBotsIpc,
  workspaceId = null,
  workspacesIpc = productionWorkspacesIpc,
  eventListener = defaultAetherEventListener,
  onChanged,
}: BotsPageProps) {
  const runtimeWorkspaceId = workspaceId ?? null;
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
  const [createOpen, setCreateOpen] = useState(false);
  const [createEditor, setCreateEditor] = useState<EditorState>(EMPTY_EDITOR);
  const [runtimes, setRuntimes] = useState<RuntimeInfo[] | null>(null);
  const [runtimesError, setRuntimesError] = useState<string | null>(null);
  const [providers, setProviders] = useState<ProviderEntry[] | null>(null);
  const [providersError, setProvidersError] = useState<string | null>(null);
  const [modelOptions, setModelOptions] = useState<BotModelOption[]>([]);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [modelsError, setModelsError] = useState<string | null>(null);
  const [workspaces, setWorkspaces] = useState<WorkspaceSummary[] | null>(null);
  const [workspacesLoading, setWorkspacesLoading] = useState(false);
  const [workspacesError, setWorkspacesError] = useState<string | null>(null);
  const selectedIdRef = useRef<string | null>(null);

  const activeEditor = createOpen ? createEditor : editor;
  const activeRuntimeId = activeEditor.runtimeId.trim();
  // 运行位置决定探测作用域：跟随会话 = 当前设置工作区；本机 = 本地；
  // 指定工作区 = 所选工作区（本地或 SSH）。
  const probeWorkspaceId =
    activeEditor.executionTarget === "local"
      ? null
      : activeEditor.executionTarget === "workspace"
        ? (activeEditor.executionWorkspaceId.trim() || null)
        : runtimeWorkspaceId;
  const probeTransport: "local" | "ssh" | null =
    probeWorkspaceId === null
      ? "local"
      : (workspaces?.find((workspace) => workspace.workspace_id === probeWorkspaceId)
          ?.transport ?? null);
  const availabilityScope = useMemo(
    () => ({
      workspaceId: probeWorkspaceId,
      transport: probeTransport,
      sessionWorkspaceId: runtimeWorkspaceId,
    }),
    [probeTransport, probeWorkspaceId, runtimeWorkspaceId],
  );

  const effectiveBots = useMemo(
    () =>
      bots === null
        ? null
        : withRuntimeAvailabilityForBots(bots, runtimes, availabilityScope),
    [availabilityScope, bots, runtimes],
  );
  const selected = useMemo(
    () => effectiveBots?.find((bot) => bot.id === selectedId) ?? null,
    [effectiveBots, selectedId],
  );

  const selectBotState = useCallback((bot: BotEntry | null) => {
    selectedIdRef.current = bot?.id ?? null;
    setSelectedId(bot?.id ?? null);
    setEditor(bot ? editorFromBot(bot) : { ...EMPTY_EDITOR });
  }, []);

  const refresh = useCallback(
    async (preferId?: string): Promise<BotEntry[]> => {
      try {
        const list = await ipc.listBots(includeArchived);
        setBots(list);
        setError(null);
        const wanted = preferId ?? selectedIdRef.current;
        const target =
          (wanted ? list.find((bot) => bot.id === wanted) : undefined) ??
          list[0] ??
          null;
        selectBotState(target);
        return list;
      } catch (failure) {
        setBots([]);
        setError(describeIpcError(failure));
        selectBotState(null);
        return [];
      }
    },
    [includeArchived, ipc, selectBotState],
  );

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    let cancelled = false;
    setWorkspacesLoading(true);
    workspacesIpc
      .list()
      .then((result) => {
        if (cancelled) return;
        setWorkspaces(result.workspaces);
        setWorkspacesError(null);
      })
      .catch((failure) => {
        if (cancelled) return;
        setWorkspaces([]);
        setWorkspacesError(describeIpcError(failure));
      })
      .finally(() => {
        if (!cancelled) setWorkspacesLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [workspacesIpc]);

  useEffect(() => {
    let cancelled = false;
    ipc
      .listRuntimes(probeWorkspaceId)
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
  }, [ipc, probeWorkspaceId]);

  // 运行时断开/重连事件实时刷新工作区运行时快照，Bot 列表立即显示不可用/恢复。
  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | null = null;
    void eventListener((event) => {
      if (event.type !== "runtime.status_changed") return;
      void ipc
        .listRuntimes(probeWorkspaceId)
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
        // 事件通道不可用（如 jsdom 测试环境）：保留首次加载的运行时快照。
      });
    return () => {
      active = false;
      if (unlisten) unlisten();
    };
  }, [eventListener, ipc, probeWorkspaceId]);

  useEffect(() => {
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
  }, [ipc]);

  // 工作区运行时快照就绪后后台预热账号登录型运行时（Grok Build/Grok/Cursor）的模型清单：
  // 用户随后切换运行时/打开创建弹窗时直接命中缓存，不再等待实时 CLI 探测。
  useEffect(() => {
    if (!runtimes || runtimes.length === 0) return;
    for (const runtime of runtimes) {
      if (!usesAccountLoginRuntime(runtime.id) || runtime.status !== "ready") continue;
      void loadBotModelOptions(ipc, runtime.id, probeWorkspaceId).catch(() => {
        // 预热失败不打扰当前编辑；用户实际选择该运行时后再展示错误。
      });
    }
  }, [ipc, probeWorkspaceId, runtimes]);

  useEffect(() => {
    if (!usesAccountLoginRuntime(activeRuntimeId)) {
      setModelOptions([]);
      setModelsLoading(false);
      setModelsError(null);
      return;
    }
    let cancelled = false;
    setModelsError(null);
    const cached = peekBotModelOptions(ipc, activeRuntimeId, probeWorkspaceId);
    if (cached) {
      setModelOptions(cached);
      setModelsLoading(false);
      return;
    }
    setModelOptions([]);
    setModelsLoading(true);
    void loadBotModelOptions(ipc, activeRuntimeId, probeWorkspaceId)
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
  }, [activeRuntimeId, ipc, probeWorkspaceId]);

  useEffect(() => {
    if (!createOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy) {
        setCreateOpen(false);
        setCreateEditor({ ...EMPTY_EDITOR });
        setError(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [busy, createOpen]);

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

  const selectBot = useCallback(
    (bot: BotEntry) => {
      selectBotState(bot);
      setNotice(null);
      setError(null);
    },
    [selectBotState],
  );

  const startCreate = useCallback(() => {
    setCreateOpen(true);
    setCreateEditor({ ...EMPTY_EDITOR });
    setNotice(null);
    setError(null);
  }, []);

  const cancelCreate = useCallback(() => {
    if (busy) return;
    setCreateOpen(false);
    setCreateEditor({ ...EMPTY_EDITOR });
    setError(null);
  }, [busy]);

  const report = useCallback((failure: unknown) => {
    setError(describeIpcError(failure));
    setNotice(null);
  }, []);

  const onSave = useCallback(async () => {
    const validation = validateBotEditor(editor, runtimes);
    if (validation !== null) {
      setError(validation);
      return;
    }
    setBusy(true);
    try {
      const saved = await ipc.saveBot(buildBotSaveInput(editor));
      selectBotState(saved);
      setNotice(t("bots.saved"));
      await refresh(saved.id);
      onChanged?.();
    } catch (failure) {
      report(failure);
    } finally {
      setBusy(false);
    }
  }, [editor, ipc, onChanged, refresh, report, runtimes, selectBotState]);

  const onCreateSave = useCallback(async () => {
    const validation = validateBotEditor(createEditor, runtimes);
    if (validation !== null) {
      setError(validation);
      return;
    }
    setBusy(true);
    try {
      const saved = await ipc.saveBot(buildBotSaveInput(createEditor));
      setCreateOpen(false);
      setCreateEditor({ ...EMPTY_EDITOR });
      setNotice(t("bots.saved"));
      await refresh(saved.id);
      onChanged?.();
    } catch (failure) {
      report(failure);
    } finally {
      setBusy(false);
    }
  }, [createEditor, ipc, onChanged, refresh, report, runtimes]);

  const onDuplicate = useCallback(async () => {
    if (!selected) {
      return;
    }
    setBusy(true);
    try {
      const copy = await ipc.duplicateBot(selected.id);
      selectBotState(copy);
      setNotice(t("bots.duplicated"));
      await refresh(copy.id);
      onChanged?.();
    } catch (failure) {
      report(failure);
    } finally {
      setBusy(false);
    }
  }, [ipc, onChanged, refresh, report, selectBotState, selected]);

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
      const deletedId = confirmDelete.id;
      await ipc.deleteBot(deletedId, confirmName);
      setConfirmDelete(null);
      setConfirmName("");
      if (selectedIdRef.current === deletedId) {
        selectedIdRef.current = null;
      }
      setNotice(t("bots.deleted"));
      await refresh();
      onChanged?.();
    } catch (failure) {
      report(failure);
    } finally {
      setBusy(false);
    }
  }, [confirmDelete, confirmName, ipc, onChanged, refresh, report]);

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
      await refresh(result.bot.id);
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
  const editorBotIdentity = makeEditorBotIdentity(editor, selected);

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
      {error && !createOpen ? (
        <p className="settings-error bots-status" data-testid="bots-error" role="alert">
          {error}
        </p>
      ) : null}

      <section className="bots-panel bots-library">
        <div className="bots-panel-head">
          <h4>{t("bots.list_title")}</h4>
          {effectiveBots ? <span className="bots-count">{effectiveBots.length}</span> : null}
        </div>
        {effectiveBots === null ? <p className="bots-placeholder">{t("bots.loading")}</p> : null}
        {effectiveBots && effectiveBots.length === 0 ? (
          <p className="bots-placeholder">{t("bots.empty")}</p>
        ) : null}
        {effectiveBots && effectiveBots.length > 0 ? (
          <ul className="bots-list">
            {effectiveBots.map((bot) => (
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

      <section className="bots-panel bots-editor" data-testid="bots-editor">
        {createOpen ? (
          <>
            <div className="bots-panel-head bots-editor-head">
              <div className="bots-editor-title">
                <BotAvatar
                  bot={editorBotIdentity}
                  size="md"
                  animated={false}
                  state={
                    selected && !selected.availability.available ? "unavailable" : "idle"
                  }
                />
                <h4>{t("bots.edit")}</h4>
              </div>
            </div>
            <p className="bots-placeholder">{t("bots.creating_in_dialog")}</p>
          </>
        ) : selected ? (
          <>
            <div className="bots-panel-head bots-editor-head">
              <div className="bots-editor-title">
                <BotAvatar
                  bot={editorBotIdentity}
                  size="md"
                  animated={false}
                  state={!selected.availability.available ? "unavailable" : "idle"}
                />
                <h4>{t("bots.edit")}</h4>
              </div>
              <span className={`bot-isolation-pill level-${isolation}`}>
                {isolation === "enforced"
                  ? t("bots.enforced_short")
                  : t("bots.prompt_only_short")}
              </span>
            </div>

            <BotEditorFields
              editor={editor}
              onChange={setEditor}
              busy={busy}
              selected={selected}
              currentWorkspaceId={runtimeWorkspaceId}
              workspaces={workspaces}
              workspacesLoading={workspacesLoading}
              workspacesError={workspacesError}
              runtimes={runtimes}
              runtimesError={runtimesError}
              providers={providers}
              providersError={providersError}
              modelOptions={modelOptions}
              modelsLoading={modelsLoading}
              modelsError={modelsError}
            />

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
            </div>

            {confirmDelete ? (
              <div
                className="bot-callout bot-callout-danger bot-delete-confirm"
                data-testid="bot-delete-confirm"
              >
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
          </>
        ) : (
          <p className="bots-placeholder" data-testid="bots-editor-empty">
            {bots === null ? t("bots.loading") : t("bots.empty")}
          </p>
        )}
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

      {createOpen ? (
        <div
          className="overlay bot-create-overlay"
          data-testid="bot-create-overlay"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) {
              cancelCreate();
            }
          }}
        >
          <section
            className="modal bot-create-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="bot-create-title"
            data-testid="bot-create-dialog"
          >
            <div className="modal-h">
              <h3 id="bot-create-title">{t("bots.create")}</h3>
              <button
                type="button"
                className="modal-close"
                data-testid="bot-create-close"
                aria-label={t("bots.cancel")}
                onClick={cancelCreate}
                disabled={busy}
              >
                <svg viewBox="0 0 16 16" aria-hidden="true" className="icon-x">
                  <path d="M4 4l8 8M12 4l-8 8" />
                </svg>
              </button>
            </div>
            <div className="bot-create-body">
              {error ? (
                <p
                  className="settings-error bots-status"
                  data-testid="bots-error"
                  role="alert"
                >
                  {error}
                </p>
              ) : null}
              <BotEditorFields
                editor={createEditor}
                onChange={setCreateEditor}
                busy={busy}
                selected={null}
                currentWorkspaceId={runtimeWorkspaceId}
                workspaces={workspaces}
                workspacesLoading={workspacesLoading}
                workspacesError={workspacesError}
                runtimes={runtimes}
                runtimesError={runtimesError}
                providers={providers}
                providersError={providersError}
                modelOptions={modelOptions}
                modelsLoading={modelsLoading}
                modelsError={modelsError}
              />
              <div className="bots-action-bar">
                <button
                  type="button"
                  className="btn-primary"
                  data-testid="bot-save"
                  onClick={() => void onCreateSave()}
                  disabled={busy}
                >
                  {t("bots.save")}
                </button>
                <button
                  type="button"
                  data-testid="bot-create-cancel"
                  onClick={cancelCreate}
                  disabled={busy}
                >
                  {t("bots.cancel")}
                </button>
              </div>
            </div>
          </section>
        </div>
      ) : null}
    </section>
  );
}
