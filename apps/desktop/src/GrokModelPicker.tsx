/**
 * Grok Build 模型选择器（ADR-046）。
 *
 * - 运行时级模型清单（`runtime_models_fetch`），`Auto` 置顶；
 * - 未登录时展示 `runtime_auth_login` 设备码/URL；
 * - 获取失败保留手动输入（父组件输入框仍是最终来源）。
 */
import { useCallback, useEffect, useRef, useState } from "react";

import { t } from "./i18n";
import { describeIpcError, ipcErrorCode } from "./startup";
import type { RuntimeAuthResult, RuntimeModel, SessionIpc } from "./session";

export interface GrokModelPickerProps {
  ipc: SessionIpc;
  /** SSH 工作区 id；本地缺省。 */
  workspaceId?: string | null;
  /** 当前模型草稿（`""` = Auto/未选择）。 */
  value: string;
  onChange: (modelId: string) => void;
}

export function GrokModelPicker({
  ipc,
  workspaceId = null,
  value,
  onChange,
}: GrokModelPickerProps) {
  const [models, setModels] = useState<RuntimeModel[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [auth, setAuth] = useState<RuntimeAuthResult | null>(null);
  const [loginBusy, setLoginBusy] = useState(false);
  const valueRef = useRef(value);
  const onChangeRef = useRef(onChange);
  useEffect(() => {
    valueRef.current = value;
    onChangeRef.current = onChange;
  }, [onChange, value]);

  const refresh = useCallback(async () => {
    if (ipc.fetchRuntimeModels === undefined) return;
    setLoading(true);
    setError(null);
    setErrorCode(null);
    try {
      const result = await ipc.fetchRuntimeModels({
        runtime_id: "grok-build",
        ...(workspaceId !== null ? { workspace_id: workspaceId } : {}),
      });
      setModels(result.models);
      const hasAuto = result.models.some((model) => model.id === "auto");
      if (valueRef.current.length === 0) {
        onChangeRef.current(hasAuto ? "auto" : (result.models[0]?.id ?? ""));
      }
    } catch (failure) {
      setError(describeIpcError(failure));
      setErrorCode(ipcErrorCode(failure));
    } finally {
      setLoading(false);
    }
  }, [ipc, workspaceId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const login = useCallback(async () => {
    if (ipc.loginRuntime === undefined) return;
    setLoginBusy(true);
    setError(null);
    setErrorCode(null);
    try {
      const result = await ipc.loginRuntime({
        runtime_id: "grok-build",
        ...(workspaceId !== null ? { workspace_id: workspaceId } : {}),
      });
      setAuth(result);
      if (result.state === "authenticated") {
        setError(null);
        setErrorCode(null);
      }
    } catch (failure) {
      setError(describeIpcError(failure));
      setErrorCode(ipcErrorCode(failure));
    } finally {
      setLoginBusy(false);
    }
  }, [ipc, workspaceId]);

  const authRequired =
    errorCode === "runtime_auth_required" || auth?.state === "unauthenticated";

  return (
    <div className="grok-model-picker" data-testid="grok-model-picker">
      <div className="grok-model-row">
        <select
          data-testid="grok-model-select"
          aria-label={t("grok.model.label")}
          value={value}
          disabled={loading}
          onChange={(event) => onChange(event.target.value)}
        >
          <option value="">Auto</option>
          {models
            .filter((model) => model.id !== "auto")
            .map((model) => (
              <option key={model.id} value={model.id}>
                {model.display_name || model.id}
              </option>
            ))}
        </select>
        <button
          type="button"
          data-testid="grok-models-refresh"
          disabled={loading}
          onClick={() => void refresh()}
        >
          {loading ? t("grok.model.refreshing") : t("grok.model.refresh")}
        </button>
        {authRequired ? (
          <button
            type="button"
            data-testid="grok-auth-login"
            disabled={loginBusy}
            onClick={() => void login()}
          >
            {loginBusy ? t("grok.auth.logging_in") : t("grok.auth.login")}
          </button>
        ) : null}
      </div>
      {auth?.login_url !== undefined ? (
        <p className="grok-auth-hint" data-testid="grok-auth-hint">
          {t("grok.auth.url_hint", { p0: auth.login_url })}
          {auth.device_code !== undefined
            ? ` ${t("grok.auth.device_code", { p0: auth.device_code })}`
            : ""}
        </p>
      ) : auth?.detail !== undefined ? (
        <p className="grok-auth-hint" data-testid="grok-auth-hint">
          {auth.detail}
        </p>
      ) : null}
      {error !== null ? (
        <p className="grok-model-error" data-testid="grok-model-error" data-code={errorCode ?? ""}>
          {error}
        </p>
      ) : null}
    </div>
  );
}
