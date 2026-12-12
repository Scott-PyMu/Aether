/**
 * ADR-047 T4-3：对话流内 Agent 记忆写入 Diff 确认卡。
 *
 * - 轮询 `bot_memory_write_pending`（按会话过滤）；
 * - 展示 before/after 逐行 Diff；
 * - 确认前由后端二次校验 `base_hash`，冲突则拒绝并提示重新读取；
 * - 确认成功后保留「撤销本次写入」入口，调用 `bot_memory_undo`。
 */
import { useCallback, useEffect, useMemo, useState } from "react";

import { t } from "./i18n";
import { memoryDiffLines } from "./memoryDiff";
import {
  memoryWriteIpc as productionMemoryWriteIpc,
  type MemoryWriteIpc,
  type MemoryWritePendingEntry,
} from "./memoryWrite";
import { describeIpcError } from "./startup";

export interface MemoryWriteConfirmProps {
  sessionId: string;
  ipc?: MemoryWriteIpc;
  pollMs?: number;
}

interface LastConfirmed {
  botId: string;
  botName: string;
}

export function MemoryWriteConfirm({
  sessionId,
  ipc = productionMemoryWriteIpc,
  pollMs = 1_500,
}: MemoryWriteConfirmProps) {
  const [pending, setPending] = useState<MemoryWritePendingEntry | null>(null);
  const [lastConfirmed, setLastConfirmed] = useState<LastConfirmed | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [conflictCurrent, setConflictCurrent] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const list = await ipc.listPending(sessionId);
      setPending(list.items[0] ?? null);
      setError(null);
    } catch (failure) {
      setError(describeIpcError(failure));
    }
  }, [ipc, sessionId]);

  useEffect(() => {
    setPending(null);
    setLastConfirmed(null);
    setNotice(null);
    setError(null);
    setConflictCurrent(null);
    let active = true;
    const tick = () => {
      if (active) void refresh();
    };
    tick();
    const timer = window.setInterval(tick, pollMs);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [pollMs, refresh, sessionId]);

  const diff = useMemo(
    () =>
      pending === null
        ? []
        : memoryDiffLines(pending.before, pending.after)
            .filter((line) => line.kind !== "same")
            .slice(0, 200),
    [pending],
  );

  const resolve = useCallback(
    async (allow: boolean) => {
      if (!pending) return;
      setBusy(true);
      try {
        const result = await ipc.confirm(pending.request_id, allow);
        if (result.conflict) {
          setNotice(t("memory_write.conflict"));
          setConflictCurrent(result.current ?? "");
          setLastConfirmed(null);
        } else if (result.allowed) {
          setConflictCurrent(null);
          setLastConfirmed({ botId: pending.bot_id, botName: pending.bot_name });
          setNotice(t("memory_write.confirmed"));
        } else {
          setConflictCurrent(null);
          setNotice(t("memory_write.denied"));
        }
        setPending(null);
        await refresh();
      } catch (failure) {
        setError(describeIpcError(failure));
        await refresh();
      } finally {
        setBusy(false);
      }
    },
    [ipc, pending, refresh],
  );

  const undo = useCallback(async () => {
    if (!lastConfirmed) return;
    setBusy(true);
    try {
      await ipc.undo(lastConfirmed.botId);
      setNotice(t("memory_write.undone"));
      setLastConfirmed(null);
    } catch (failure) {
      setError(describeIpcError(failure));
    } finally {
      setBusy(false);
    }
  }, [ipc, lastConfirmed]);

  if (!pending && !lastConfirmed && !notice && !error) {
    return null;
  }

  return (
    <div className="memory-write-confirm" data-testid="memory-write-confirm">
      <div className="memory-write-confirm-head">
        <strong>
          {pending
            ? t("memory_write.title", { p0: pending.bot_name })
            : lastConfirmed
              ? t("memory_write.undo_title", { p0: lastConfirmed.botName })
              : t("memory_write.result_title")}
        </strong>
        {pending ? (
          <span className="memory-write-confirm-tool">
            {pending.tool === "memory.append"
              ? t("memory_write.append")
              : t("memory_write.write")}
          </span>
        ) : null}
      </div>
      {pending ? (
        <>
          <pre className="memory-write-confirm-diff">
            {diff.length === 0 ? (
              <span>{t("memory_write.no_changes")}</span>
            ) : (
              diff.map((line, index) => (
                <div
                  key={`${line.kind}-${index}`}
                  data-kind={line.kind}
                  className={`bot-memory-diff-line ${line.kind}`}
                >
                  {line.kind === "added" ? "+ " : "- "}
                  {line.text}
                </div>
              ))
            )}
          </pre>
          <div className="memory-write-confirm-actions">
            <button
              type="button"
              data-testid="memory-write-confirm-allow"
              disabled={busy}
              onClick={() => void resolve(true)}
            >
              {t("memory_write.confirm")}
            </button>
            <button
              type="button"
              data-testid="memory-write-confirm-deny"
              disabled={busy}
              onClick={() => void resolve(false)}
            >
              {t("memory_write.deny")}
            </button>
          </div>
        </>
      ) : null}
      {!pending && lastConfirmed ? (
        <div className="memory-write-confirm-actions">
          <button
            type="button"
            data-testid="memory-write-confirm-undo"
            disabled={busy}
            onClick={() => void undo()}
          >
            {t("memory_write.undo")}
          </button>
          <button
            type="button"
            data-testid="memory-write-confirm-dismiss"
            onClick={() => setLastConfirmed(null)}
          >
            {t("memory_write.dismiss")}
          </button>
        </div>
      ) : null}
      {notice ? (
        <p className="memory-write-confirm-notice" data-testid="memory-write-confirm-notice">
          {notice}
        </p>
      ) : null}
      {conflictCurrent !== null ? (
        <pre className="memory-write-confirm-diff" data-testid="memory-write-conflict-current">
          <span>{t("memory_write.conflict_current")}</span>
          {"\n"}
          {conflictCurrent}
        </pre>
      ) : null}
      {error ? (
        <p className="memory-write-confirm-error" data-testid="memory-write-confirm-error">
          {error}
        </p>
      ) : null}
      {!pending && (notice || error) ? (
        <button
          type="button"
          data-testid="memory-write-confirm-close"
          onClick={() => {
            setNotice(null);
            setError(null);
            setConflictCurrent(null);
          }}
        >
          {t("memory_write.dismiss")}
        </button>
      ) : null}
    </div>
  );
}
