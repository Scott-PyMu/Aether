/**
 * ADR-042 v0.7 §4.7–§4.9：daemon 维护状态读取与 S-00 维护页更新（M13-03）。
 *
 * daemon 是 `upgrade-status.json` 唯一写者；Electron 只读。rollback marker 存在时
 * 优先显示回退态。普通启动无状态文件时仍使用 10s 硬超时；维护态不按 10s 杀 daemon。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { BrowserWindow } from "electron";

export const STATUS_HEARTBEAT_MS = 30_000;
export const STATUS_STALE_MS = 300_000;
export const STATUS_GRACE_MS = 10_000;
/** 维护态等待上限（约 24h；不引入升级墙钟超时，仅防止无限挂起）。 */
export const MAINTENANCE_HARD_TIMEOUT_MS = 24 * 60 * 60 * 1000;

export type MaintenanceOperation = "upgrade" | "restore" | "import" | "rollback";

export interface MaintenanceState {
  operation: MaintenanceOperation;
  phase: string;
  dbIndex: number;
  dbTotal: number;
  active: boolean;
  stale: boolean;
  marker: boolean;
  updatedAt?: number;
}

interface StatusFile {
  operation?: unknown;
  phase?: unknown;
  db_index?: unknown;
  total_dbs?: unknown;
  updated_at?: unknown;
}

interface MarkerFile {
  phase?: unknown;
}

function asOperation(value: unknown): MaintenanceOperation | null {
  return value === "upgrade" || value === "restore" || value === "import" || value === "rollback"
    ? value
    : null;
}

function asNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/**
 * 读取维护状态；`null` = 无状态文件（普通启动 10s）。
 *
 * - rollback marker 存在：`operation=rollback`、`active=true`（含 committed）。
 * - upgrade/restore/import status：终态 done/failed 不活跃；活跃 phase 按 stale 标记。
 * - 状态损坏但文件存在：返回 active/stale（fail-safe 不自动杀 daemon）。
 */
export function readMaintenanceState(
  dataDir: string,
  now: number = Date.now(),
): MaintenanceState | null {
  const markerPath = join(dataDir, "rollback-marker.json");
  try {
    const raw = readFileSync(markerPath, "utf8");
    const marker = JSON.parse(raw) as MarkerFile;
    return {
      operation: "rollback",
      phase: typeof marker.phase === "string" ? marker.phase : "unknown",
      dbIndex: 0,
      dbTotal: 0,
      active: true,
      stale: false,
      marker: true,
    };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      return {
        operation: "rollback",
        phase: "unknown",
        dbIndex: 0,
        dbTotal: 0,
        active: true,
        stale: false,
        marker: true,
      };
    }
  }

  const statusPath = join(dataDir, "upgrade-status.json");
  let raw: string;
  try {
    raw = readFileSync(statusPath, "utf8");
  } catch {
    return null;
  }
  let status: StatusFile;
  try {
    status = JSON.parse(raw) as StatusFile;
  } catch {
    return {
      operation: "upgrade",
      phase: "unknown",
      dbIndex: 0,
      dbTotal: 0,
      active: true,
      stale: false,
      marker: false,
    };
  }
  const operation = asOperation(status.operation);
  if (operation === null) {
    return null;
  }
  const phase = typeof status.phase === "string" ? status.phase : "unknown";
  const terminal = phase === "done" || phase === "failed";
  const updatedAt = typeof status.updated_at === "number" ? status.updated_at : undefined;
  const stale =
    updatedAt !== undefined && now - updatedAt > STATUS_STALE_MS;
  return {
    operation,
    phase,
    dbIndex: asNumber(status.db_index, 0),
    dbTotal: asNumber(status.total_dbs, 9),
    active: !terminal,
    stale,
    marker: false,
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  };
}

/** 生成 S-00 维护页 DOM 更新脚本（startup.html 无脚本，由 main 执行）。 */
export function maintenancePageScript(state: MaintenanceState): string {
  const payload = JSON.stringify({
    operation: state.operation,
    phase: state.phase,
    dbIndex: state.dbIndex,
    dbTotal: state.dbTotal,
    stale: state.stale,
    marker: state.marker,
  });
  return `(() => {
    const state = ${payload};
    const root = document.querySelector('[data-testid="startup-loading"]');
    if (root) {
      root.dataset.status = state.stale ? 'stale' : 'maintenance';
      root.dataset.operation = state.operation;
      root.dataset.phase = state.phase;
      root.dataset.dbIndex = String(state.dbIndex);
      root.dataset.dbTotal = String(state.dbTotal);
    }
    const hint = document.querySelector('.startup-hint');
    if (hint) {
      hint.textContent = state.stale
        ? '升级/恢复无响应（超过 5 分钟）；请查看日志、重试或退出。'
        : state.marker
          ? '数据已回退到旧 generation；请安装旧版本或使用 --release-rollback。'
          : '正在执行' + (state.operation === 'upgrade' ? '数据升级' : state.operation === 'restore' ? '数据恢复' : '数据导入') + '：' + state.phase + '（' + state.dbIndex + '/' + state.dbTotal + '）';
    }
  })();`;
}

/** 启动页维护态轮询；返回停止函数。窗口销毁/页面导航时安全忽略异常。 */
export function startMaintenancePolling(
  win: BrowserWindow,
  dataDir: string,
  intervalMs = 1_000,
): () => void {
  let stopped = false;
  let lastSignature = "";
  const tick = (): void => {
    if (stopped) return;
    if (win.isDestroyed()) {
      stopped = true;
      return;
    }
    const state = readMaintenanceState(dataDir);
    if (state === null) return;
    const signature = `${state.operation}:${state.phase}:${state.dbIndex}:${state.stale}`;
    if (signature === lastSignature) return;
    lastSignature = signature;
    void win.webContents
      .executeJavaScript(maintenancePageScript(state), true)
      .catch(() => {
        // 页面已导航/销毁：停止轮询。
        stopped = true;
      });
  };
  tick();
  const timer = setInterval(tick, Math.max(250, intervalMs));
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
