/**
 * ADR-047：Bot 首次派遣确认弹窗。
 *
 * 只处理 `(会话, Bot)` 首次调用；用户可勾选“本会话不再询问”。
 */
import { useCallback, useEffect, useState } from "react";

import {
  delegationIpc as productionDelegationIpc,
  type DelegationIpc,
  type DelegationPendingEntry,
} from "./delegation";
import { describeIpcError } from "./startup";
import { t } from "./i18n";

export interface DelegationConfirmProps {
  ipc?: DelegationIpc;
  pollMs?: number;
}

export function DelegationConfirm({
  ipc = productionDelegationIpc,
  pollMs = 2_000,
}: DelegationConfirmProps) {
  const [pending, setPending] = useState<DelegationPendingEntry | null>(null);
  const [remember, setRemember] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const list = await ipc.listPending();
      setPending(list.items[0] ?? null);
      setError(null);
    } catch (failure) {
      setError(describeIpcError(failure));
    }
  }, [ipc]);

  useEffect(() => {
    let active = true;
    const tick = () => {
      if (active) {
        void refresh();
      }
    };
    tick();
    const timer = window.setInterval(tick, pollMs);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [pollMs, refresh]);

  const resolve = useCallback(
    async (allow: boolean) => {
      if (!pending) {
        return;
      }
      setBusy(true);
      try {
        await ipc.confirm(pending.request_id, allow, remember);
        setRemember(false);
        await refresh();
      } catch (failure) {
        setError(describeIpcError(failure));
        await refresh();
      } finally {
        setBusy(false);
      }
    },
    [ipc, pending, refresh, remember],
  );

  if (!pending) {
    return null;
  }

  return (
    <div className="delegation-confirm-backdrop" data-testid="delegation-confirm">
      <div className="delegation-confirm" role="dialog" aria-modal="true">
        <h2>{t("delegation.title")}</h2>
        <p>
          {t("delegation.intro", {
            p0: pending.bot_name,
            p1: pending.intent,
          })}
        </p>
        <p className="settings-note">{t("delegation.hint")}</p>
        <label className="delegation-remember">
          <input
            type="checkbox"
            data-testid="delegation-remember"
            checked={remember}
            disabled={busy}
            onChange={(event) => setRemember(event.target.checked)}
          />
          {t("delegation.remember")}
        </label>
        <div className="delegation-actions">
          <button
            type="button"
            data-testid="delegation-allow"
            disabled={busy}
            onClick={() => void resolve(true)}
          >
            {t("delegation.allow")}
          </button>
          <button
            type="button"
            data-testid="delegation-deny"
            disabled={busy}
            onClick={() => void resolve(false)}
          >
            {t("delegation.deny")}
          </button>
        </div>
        {error ? (
          <p className="settings-error" data-testid="delegation-error" role="alert">
            {error}
          </p>
        ) : null}
      </div>
    </div>
  );
}
