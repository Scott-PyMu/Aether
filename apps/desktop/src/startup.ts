/**
 * 启动门 IPC 接口（M1-06 / A4）。
 *
 * 与 Rust 侧 `StartupSnapshot` / `DetectionReport` 的 JSON 形状一致（snake_case）；
 * M9-08 起经 `@aether/protocol` typed client 调用。
 */
import { aetherErrorCode, client, tryAetherError } from "@aether/protocol";

import { localizeError } from "./i18n";

export type StartupPhase = "ready" | "blocked_sync_dir" | "blocked_error";

export type DataDirSource = "env_override" | "pointer" | "default" | "migrated";

export interface DetectionCheck {
  id: string;
  label: string;
  hit: boolean;
  detail: string;
  precision: "exact" | "path_prefix";
}

export interface DetectionReport {
  platform: "windows" | "macos" | "other";
  candidate: string;
  resolved: string;
  verdict: "allow" | "reject";
  checks: DetectionCheck[];
  reasons: string[];
  note?: string;
}

export interface MigrationEntry {
  relative: string;
  sha256: string;
  bytes: number;
}

export interface MigrationOutcome {
  source: string;
  target: string;
  entries: MigrationEntry[];
  total_bytes: number;
}

export type MigrationPhase = "copying" | "verified" | "pointer_written" | "done";

/** 未完成迁移（指针写入失败窗口）：UI 提供「完成迁移」入口。 */
export interface PendingMigration {
  migration_id: string;
  target: string;
  phase: MigrationPhase;
  started_at: number;
}

export interface StartupSnapshot {
  phase: StartupPhase;
  data_dir: string;
  data_dir_source: DataDirSource;
  detection?: DetectionReport;
  message?: string;
  migration?: MigrationOutcome;
  pending_migration?: PendingMigration;
  /** M3-05：安全级别（A3 凭据库自检结果；缺省 = 未探测）。 */
  security_level?: { level: "os" | "degraded"; detail: string };
}

export async function fetchStartup(): Promise<StartupSnapshot> {
  return client.startupGet<StartupSnapshot>();
}

export async function migrateDataDir(
  targetDir: string,
): Promise<StartupSnapshot> {
  return client.startupMigrate<StartupSnapshot>({ target_dir: targetDir });
}

export async function pickMigrationTarget(): Promise<string | null> {
  const result = await client.startupPickTarget<{ target_dir: string | null }>();
  return result.target_dir ?? null;
}

/**
 * 退出应用（ADR-006 v0.3：显式 `confirm:true`，与 `app_restart` 的 confirm 约定一致）。
 */
export async function exitApp(): Promise<void> {
  await client.appExit({ confirm: true });
}

/**
 * 将 IPC 结构化错误转为可展示文本（M10-06/ADR-036）。
 *
 * - 已登记 `business_code`：按当前语言本地化（`session_busy` 例外：ADR-028 v0.9
 *   要求补选场景直接展示后端上下文文案，避免丢失“当前任务仍在运行”的上下文）；
 * - 无 `business_code`（或未登记）：保留后端 `message` 作为诊断兜底（P1 的
 *   `invalid_value`/`path_rejected` 等把具体原因放在 message 中，不可丢弃）。
 */
export function describeIpcError(error: unknown): string {
  const structured = tryAetherError(error);
  const localized = localizeError(error);
  const details =
    typeof structured?.details === "object" && structured.details !== null
      ? (structured.details as Record<string, unknown>)
      : null;
  const hasProviderKind = typeof details?.provider_error_kind === "string";
  if (
    localized.known &&
    ((structured?.business_code && structured.business_code !== "session_busy") ||
      hasProviderKind)
  ) {
    return localized.message;
  }
  return structured?.message ?? String(error);
}

/**
 * 提取 IPC 结构化错误码（`business_code` 优先，其次 `aether_code`；无结构化错误返回 `null`）。
 *
 * M3-06：`health` 的启动序列过渡窗口返回 `core_not_ready`（ADR-007 增量 2）——
 * UI 按结构化错误码判别 `core-not-ready-banner`，不做文案匹配。
 */
export function ipcErrorCode(error: unknown): string | null {
  return aetherErrorCode(error);
}

/**
 * IPC 错误的业务码（`business_code`；不存在时 `null`）。
 *
 * UI 判定顺序为 `business_code` → `aether_code`；`attachment_*` 的友好文案
 * 依赖本函数，避免把 `internal`/`invalid_value` 当作最终提示。
 */
export function ipcBusinessCode(error: unknown): string | null {
  return tryAetherError(error)?.business_code ?? null;
}
