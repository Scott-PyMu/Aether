/**
 * 输入区模型选择器（M3-11；ADR-010 决策 3；UI-UX §2.4/§7.3 + M3-11 前置登记）。
 *
 * - 从**启用供应商的启用模型**派生（分组 + 搜索）；作用于新建会话
 *   （`session.create.model`，UI-05 既有透传路径）；
 * - 与新建表单手动输入共存（M3-11 前置登记：选择结果写入同一草稿字段）；
 * - 空态：无可派生模型时展示原型文案（不阻断手动输入）；
 * - 失效回退：已选模型随供应商/模型停用消失时回退到首个可用模型（无则清空）；
 * - 运行期无切换入口（无 update 命令；会话级模型只读展示）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
  deriveModelGroups,
  ensureSelectedModelValid,
  findModelProvider,
  providersIpc as productionProvidersIpc,
  type ModelGroup,
  type ProviderEntry,
  type ProvidersIpc,
} from "./providers";
import { describeIpcError } from "./startup";
import { t } from "./i18n";

export interface ModelSelectorProps {
  /** 供应商 IPC（测试/E2E 注入替身；缺省 = 生产 Tauri 实现）。 */
  ipc?: ProvidersIpc;
  /** 当前选择（作用于新建会话；`null` = 未选择）。 */
  value: string | null;
  /** 选择回调（`null` = 清空/回退到无选择）。 */
  onChange: (modelId: string | null) => void;
  /** ADR-028：选中模型所属 provider（`null` = 无/已失效；新建会话透传）。 */
  onProviderChange?: (providerId: string | null) => void;
  /** ADR-028：由调用方持有的 provider 选择（同一模型多 provider 时用于回显）。 */
  providerValue?: string | null;
  /** 激活会话的会话级模型（只读展示；不提供修改入口）。 */
  sessionModel?: string | null;
  disabled?: boolean;
  /** DSH 口径：推理等级（思考深度）并入模型菜单。 */
  thinkingDepth?: number;
  onThinkingDepthChange?: (value: number) => void;
  thinkingSupported?: boolean;
}

/** DSH 推理等级（Off / Low / High / Max）→ Aether thinking_depth。 */
const EFFORT_OPTIONS: ReadonlyArray<{ label: string; depth: number }> = [
  { label: "Off", depth: 0 },
  { label: "Low", depth: 1 },
  { label: "High", depth: 2 },
  { label: "Max", depth: 4 },
];

function effortLabelForDepth(depth: number | undefined): string {
  if (depth === 0) return "Off";
  if (depth === 1) return "Low";
  if (depth === 4) return "Max";
  return "High";
}

export function ModelSelector({
  ipc = productionProvidersIpc,
  value,
  onChange,
  onProviderChange,
  providerValue = null,
  sessionModel = null,
  disabled = false,
  thinkingDepth,
  onThinkingDepthChange,
  thinkingSupported = false,
}: ModelSelectorProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [pane, setPane] = useState<"root" | "model" | "effort">("root");
  const [providers, setProviders] = useState<ProviderEntry[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [search, setSearch] = useState("");
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const list = await ipc.list();
      setProviders(list);
      setError(null);
      return list;
    } catch (failure) {
      setProviders([]);
      setError(describeIpcError(failure));
      return [];
    } finally {
      setLoaded(true);
    }
  }, [ipc]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // 点击弹层外部自动关闭（与原生菜单一致）。
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const root = rootRef.current;
      if (root !== null && !root.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [open]);

  const groups = useMemo(() => deriveModelGroups(providers), [providers]);

  // 选中失效回退（UI-UX §2.4 M3-11 前置登记：已选择但已失效 → 首个可用模型；
  // 此前未选择 → 保持空选择，不自动为新建会话预选模型）。
  useEffect(() => {
    if (disabled || !loaded || value === null) {
      return;
    }
    const selection = findModelProvider(providers, value);
    if (selection === null) {
      // 已选模型已知但供应商/模型被停用 → 回退到首个可用模型；
      // 完全未知的手动输入 → 清空选择态（不擅自改写用户输入）。
      const known = providers.some((provider) =>
        provider.models.some((model) => model.model_id === value),
      );
      const firstGroup = groups[0];
      const firstModel = firstGroup?.models[0];
      if (known && firstGroup && firstModel) {
        onChange(firstModel.model_id);
        onProviderChange?.(firstGroup.id);
      } else {
        onChange(null);
        onProviderChange?.(null);
      }
      return;
    }
    const next = ensureSelectedModelValid(
      { providerId: selection.id, modelId: value },
      groups,
    );
    if (next === null) {
      onChange(null);
      onProviderChange?.(null);
    } else if (next.modelId !== value) {
      onChange(next.modelId);
      onProviderChange?.(next.providerId);
    } else {
      onProviderChange?.(next.providerId);
    }
  }, [disabled, groups, loaded, onChange, onProviderChange, providers, value]);

  const toggle = useCallback(async () => {
    const next = !open;
    setOpen(next);
    if (next) {
      setPane("root");
      setSearch("");
      await refresh();
    }
  }, [open, refresh]);

  const selectedProvider = value
    ? (providerValue
        ? providers.find(
            (provider) =>
              provider.id === providerValue &&
              provider.models.some((model) => model.model_id === value),
          ) ?? findModelProvider(providers, value)
        : findModelProvider(providers, value))
    : null;
  const selectedModel = selectedProvider?.models.find((model) => model.model_id === value);
  // 输入区仅展示模型（DSH 口径：供应商由模型选择隐式确定，不占对话区文案）。
  const label = selectedModel
    ? selectedModel.display_name
    : value !== null
      ? value
      : t("provider.models.select_model");

  const keyword = search.trim().toLowerCase();
  const filtered: ModelGroup[] = groups
    .map((group) => ({
      ...group,
      models: group.models.filter(
        (model) =>
          keyword.length === 0 ||
          model.display_name.toLowerCase().includes(keyword) ||
          model.model_id.toLowerCase().includes(keyword) ||
          group.name.toLowerCase().includes(keyword),
      ),
    }))
    .filter((group) => group.models.length > 0);

  return (
    <div
      ref={rootRef}
      className="model-selector picker"
      data-testid="model-selector"
      data-value={value ?? ""}
    >
      <button
        type="button"
        className={value ? "model-selector-btn picker-btn" : "model-selector-btn picker-btn empty"}
        data-testid="model-selector-toggle"
        aria-expanded={open}
        disabled={disabled}
        title={
          sessionModel
            ? t("provider.models.current_session_model_read_only", { p0: sessionModel })
            : t("provider.models.model_selection_applies_to_new")
        }
        onClick={() => void toggle()}
      >
        <span className="model-selector-label">{label}</span>
        {value !== null && thinkingSupported ? (
          <span className="model-selector-effort" data-testid="model-selector-effort">
            {effortLabelForDepth(thinkingDepth)}
          </span>
        ) : null}
        <span className="ar">▾</span>
      </button>

      {open ? (
        <div
          className="model-selector-list dropdown model-dd"
          data-testid="model-selector-list"
        >
          <div className="model-menu-root" hidden={pane !== "root"}>
            <button
              type="button"
              className="model-menu-row"
              data-testid="model-menu-model"
              onClick={() => setPane("model")}
            >
              <span className="model-menu-label">{t("provider.models.model")}</span>
              <span className="model-menu-value">
                {selectedModel?.display_name ?? value ?? t("provider.models.select_model")}
                <svg viewBox="0 0 16 16" aria-hidden="true">
                  <path d="M6 3.5L10.5 8 6 12.5" />
                </svg>
              </span>
            </button>
            {thinkingSupported && onThinkingDepthChange ? (
              <button
                type="button"
                className="model-menu-row"
                data-testid="model-menu-effort"
                onClick={() => setPane("effort")}
              >
                <span className="model-menu-label">
                  {t("provider.models.reasoning_level")}
                </span>
                <span className="model-menu-value">
                  {effortLabelForDepth(thinkingDepth)}
                  <svg viewBox="0 0 16 16" aria-hidden="true">
                    <path d="M6 3.5L10.5 8 6 12.5" />
                  </svg>
                </span>
              </button>
            ) : null}
            <div
              className="model-menu-row model-menu-team"
              title={t("provider.models.agent_team_unavailable")}
            >
              <span className="model-menu-label">
                {t("provider.models.enable_agent_team")}
                <svg viewBox="0 0 16 16" aria-hidden="true" className="model-menu-info">
                  <circle cx="8" cy="8" r="6" />
                  <path d="M8 7.2v3.2M8 5.2v.1" />
                </svg>
              </span>
              <span className="model-menu-switch" aria-hidden="true" />
            </div>
          </div>

          <div className="model-menu-pane" hidden={pane !== "model"}>
            <div className="model-menu-head">
              <button
                type="button"
                className="model-menu-back"
                aria-label={t("provider.models.model")}
                onClick={() => setPane("root")}
              >
                <svg viewBox="0 0 16 16" aria-hidden="true">
                  <path d="M10 3.5L5.5 8 10 12.5" />
                </svg>
              </button>
              <span>{t("provider.models.model")}</span>
            </div>
            <div className="model-search">
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <circle cx="11" cy="11" r="7" />
                <path d="M21 21l-4.35-4.35" />
              </svg>
              <input
                type="search"
                className="model-selector-search"
                data-testid="model-selector-search"
                placeholder={t("provider.models.search_models")}
                value={search}
                onChange={(event) => setSearch(event.target.value)}
              />
            </div>
            <div className="model-list">
              {error ? <p className="model-selector-error">{error}</p> : null}
              {filtered.length === 0 ? (
                <p
                  className="model-selector-empty model-empty"
                  data-testid="model-selector-empty"
                >
                  {keyword.length > 0
                    ? t("provider.models.no_matching_models")
                    : t("provider.models.no_available_models_enable_providers")}
                </p>
              ) : (
                filtered.map((group) => (
                  <div
                    className="model-group"
                    key={group.id}
                    data-testid="model-provider-group"
                    data-provider-id={group.id}
                  >
                    <div className="model-group-head model-group-label">{group.name}</div>
                    {group.models.map((model) => {
                      const selected = model.model_id === value;
                      return (
                        <button
                          key={`${group.id}:${model.id}`}
                          type="button"
                          className={
                            selected
                              ? "model-selector-item model-item on"
                              : "model-selector-item model-item"
                          }
                          data-testid="model-selector-item"
                          data-provider-id={group.id}
                          data-model-id={model.model_id}
                          data-enabled={String(model.enabled)}
                          onClick={() => {
                            onChange(model.model_id);
                            onProviderChange?.(group.id);
                            setOpen(false);
                          }}
                        >
                          <span className="model-selector-item-name nm">
                            {model.display_name}
                          </span>
                          <span className="model-selector-item-id">{model.model_id}</span>
                          {selected ? (
                            <span className="model-selector-check ck">✓</span>
                          ) : null}
                        </button>
                      );
                    })}
                  </div>
                ))
              )}
            </div>
          </div>

          <div className="model-menu-pane" hidden={pane !== "effort"}>
            <div className="model-menu-head">
              <button
                type="button"
                className="model-menu-back"
                aria-label={t("provider.models.reasoning_level")}
                onClick={() => setPane("root")}
              >
                <svg viewBox="0 0 16 16" aria-hidden="true">
                  <path d="M10 3.5L5.5 8 10 12.5" />
                </svg>
              </button>
              <span>{t("provider.models.reasoning_level")}</span>
            </div>
            <div className="model-effort-list" role="radiogroup">
              {EFFORT_OPTIONS.map((option) => {
                const selected =
                  effortLabelForDepth(thinkingDepth) === option.label;
                return (
                  <button
                    key={option.label}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    className={
                      selected
                        ? "model-effort-item on"
                        : "model-effort-item"
                    }
                    data-testid="model-effort-option"
                    data-depth={option.depth}
                    onClick={() => {
                      onThinkingDepthChange?.(option.depth);
                      setOpen(false);
                    }}
                  >
                    <span>{option.label}</span>
                    {selected ? <span className="model-effort-check">✓</span> : null}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
