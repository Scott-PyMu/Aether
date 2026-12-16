/**
 * Grok Build 模型选择器（ADR-046）。
 *
 * - 运行时级模型清单（`runtime_models_fetch`），`Auto` 置顶；
 * - 未登录时展示 `runtime_auth_login` 设备码/URL；
 * - 获取失败保留手动输入（父组件输入框仍是最终来源）。
 */
import { useCallback, useEffect, useRef, useState } from "react";

import { describeIpcError, ipcErrorCode } from "./startup";
import type {
  RuntimeAuthResult,
  RuntimeModel,
  RuntimeModelsResult,
  SessionIpc,
} from "./session";

interface RuntimeModelCacheState {
  entries: Map<string, RuntimeModelsResult>;
  inflight: Map<string, Promise<RuntimeModelsResult>>;
}

/** 按 IPC 实例隔离的模型清单缓存：侧栏/主输入区/重挂载共享，避免重复实时拉取。 */
const runtimeModelCaches = new WeakMap<SessionIpc, RuntimeModelCacheState>();

function runtimeModelCache(ipc: SessionIpc): RuntimeModelCacheState {
  let cache = runtimeModelCaches.get(ipc);
  if (!cache) {
    cache = { entries: new Map(), inflight: new Map() };
    runtimeModelCaches.set(ipc, cache);
  }
  return cache;
}

function runtimeModelKey(workspaceId: string | null): string {
  return `grok-build::${workspaceId ?? ""}`;
}

function cachedRuntimeModels(
  ipc: SessionIpc,
  workspaceId: string | null,
): RuntimeModelsResult | null {
  return runtimeModelCache(ipc).entries.get(runtimeModelKey(workspaceId)) ?? null;
}

function clearRuntimeModelsCache(ipc: SessionIpc, workspaceId: string | null): void {
  const cache = runtimeModelCache(ipc);
  const key = runtimeModelKey(workspaceId);
  cache.entries.delete(key);
  cache.inflight.delete(key);
}

function loadRuntimeModels(
  ipc: SessionIpc,
  workspaceId: string | null,
  force: boolean,
): Promise<RuntimeModelsResult> {
  const fetchModels = ipc.fetchRuntimeModels;
  if (fetchModels === undefined) {
    return Promise.reject(new Error("runtime_models_fetch 不可用"));
  }
  const cache = runtimeModelCache(ipc);
  const key = runtimeModelKey(workspaceId);
  if (!force) {
    const cached = cache.entries.get(key);
    if (cached) return Promise.resolve(cached);
    const pending = cache.inflight.get(key);
    if (pending) return pending;
  }
  let request: Promise<RuntimeModelsResult>;
  request = fetchModels({
    runtime_id: "grok-build",
    ...(workspaceId !== null ? { workspace_id: workspaceId } : {}),
  }).then(
    (result) => {
      cache.entries.set(key, result);
      if (cache.inflight.get(key) === request) cache.inflight.delete(key);
      return result;
    },
    (error) => {
      if (cache.inflight.get(key) === request) cache.inflight.delete(key);
      throw error;
    },
  );
  cache.inflight.set(key, request);
  return request;
}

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

  const applyResult = useCallback((result: RuntimeModelsResult) => {
    setModels(result.models);
    const ids = new Set(result.models.map((model) => model.id));
    const current = valueRef.current;
    if (current.length === 0 || !ids.has(current)) {
      const hasAuto = ids.has("auto");
      onChangeRef.current(hasAuto ? "auto" : (result.models[0]?.id ?? ""));
    }
  }, []);

  const refresh = useCallback(
    async (force = false) => {
      if (ipc.fetchRuntimeModels === undefined) return;
      if (!force) {
        const cached = cachedRuntimeModels(ipc, workspaceId);
        if (cached !== null) {
          setError(null);
          setErrorCode(null);
          setLoading(false);
          applyResult(cached);
          return;
        }
      }
      setLoading(true);
      setError(null);
      setErrorCode(null);
      try {
        const result = await loadRuntimeModels(ipc, workspaceId, force);
        applyResult(result);
      } catch (failure) {
        setError(describeIpcError(failure));
        setErrorCode(ipcErrorCode(failure));
      } finally {
        setLoading(false);
      }
    },
    [applyResult, ipc, workspaceId],
  );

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
        clearRuntimeModelsCache(ipc, workspaceId);
        void refresh(true);
      }
    } catch (failure) {
      setError(describeIpcError(failure));
      setErrorCode(ipcErrorCode(failure));
    } finally {
      setLoginBusy(false);
    }
  }, [ipc, refresh, workspaceId]);

  const authRequired =
    errorCode === "runtime_auth_required" || auth?.state === "unauthenticated";

  return (
    <div className="grok-model-picker" data-testid="grok-model-picker">
      <div className="grok-model-row">
        <select
          data-testid="grok-model-select"
          aria-label="Grok Build 模型"
          value={value}
          disabled={loading}
          onChange={(event) => onChange(event.target.value)}
        >
          <option value="auto">Auto</option>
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
          onClick={() => void refresh(true)}
        >
          {loading ? "刷新中…" : "刷新模型"}
        </button>
        {authRequired ? (
          <button
            type="button"
            data-testid="grok-auth-login"
            disabled={loginBusy}
            onClick={() => void login()}
          >
            {loginBusy ? "登录中…" : "登录 Grok Build"}
          </button>
        ) : null}
      </div>
      {auth?.login_url !== undefined ? (
        <p className="grok-auth-hint" data-testid="grok-auth-hint">
          打开 {auth.login_url}
          {auth.device_code !== undefined ? `，输入设备码 ${auth.device_code}` : ""}
          ；完成后再点“刷新模型”。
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
