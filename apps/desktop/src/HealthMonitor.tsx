/**
 * 核心健康监控条（M2-07 DoD4/DoD5；D2 UI 健康）。
 *
 * - `unresponsive`：15s 无健康响应 → 「核心未响应」+ 重启入口（app_restart）；
 * - `degraded`：`storage_state=persist_degraded` → 只读横幅（M3-03/M3-06 消费同一状态）；
 * - `normal`：不占用界面（仅保留 E2E 断言锚点，hidden）；
 * - `loading`：首轮健康查询进行中。
 */
import { useCallback, useState } from "react";

import { requestAppRestart } from "./health";
import { describeIpcError } from "./startup";
import { useHealthPolling } from "./useHealthPolling";
import { t } from "./i18n";

export interface HealthMonitorProps {
  /** M3-05：降级横幅「导出诊断」入口（打开 S-07 诊断导出页）。 */
  onOpenDiagnostics?: () => void;
}

export function HealthMonitor({ onOpenDiagnostics }: HealthMonitorProps = {}) {
  const { status, report, error, errorCode } = useHealthPolling();
  const [restartError, setRestartError] = useState<string | null>(null);
  const [restartPending, setRestartPending] = useState(false);

  const onRestart = useCallback(() => {
    setRestartPending(true);
    setRestartError(null);
    requestAppRestart()
      .catch((restartFailure: unknown) => {
        setRestartError(describeIpcError(restartFailure));
      })
      .finally(() => {
        setRestartPending(false);
      });
  }, []);

  if (status === "unresponsive") {
    return (
      <section
        className="health-unresponsive"
        data-testid="core-unresponsive"
        role="alert"
      >
        <p className="health-title">{t("health.core_not_responding")}</p>
        <p className="health-detail">
          {t("health.no_health_response_for_15s")}
          {error ? t("health.last_error", { p0: error }) : ""}
        </p>
        <button
          type="button"
          data-testid="core-restart"
          onClick={onRestart}
          disabled={restartPending}
        >
          {t("health.restart_core")}
        </button>
        {restartError ? (
          <p className="health-error" data-testid="core-restart-error">
            {restartError}
          </p>
        ) : null}
      </section>
    );
  }

  // M10-10 / ADR-039 D-039-5：维护态（备份/恢复）不是降级；S-06 展示维护原因，
  // 不显示 S-08 只读横幅。其他功能由 App/工作台按维护态禁用。
  const maintenance = report?.maintenance;
  if (maintenance) {
    return (
      <section
        className="health-maintenance"
        data-testid="storage-maintenance"
        data-kind={maintenance.kind}
        role="status"
      >
        <p className="health-title">{t("health.storage_maintenance_active")}</p>
        <p className="health-detail">
          {t("health.storage_maintenance_detail", { p0: maintenance.kind })}
        </p>
      </section>
    );
  }

  const storageCheck = report?.storage_check;
  // 检查中优先于降级：校验期间写门 checking 不是 persist_degraded（S-00 进度）。
  if (storageCheck?.state === "checking") {
    const mainState = storageCheck.main_checked
      ? t("health.storage_check_main_done")
      : t("health.storage_check_main_checking");
    // ADR-040 D-040-4 §3：v2 = x/8 + 已跳过 N 个未变化分片；旧 daemon 沿用 x/8，
    // 不显示“已跳过/本次检查”，不得声称全量覆盖。
    const v2 = storageCheck.contract_version === 2;
    const skippedShards =
      v2 && typeof storageCheck.skipped_shards === "number"
        ? storageCheck.skipped_shards
        : null;
    const progressText =
      skippedShards === null
        ? t("health.storage_check_progress", {
            p0: storageCheck.checked_shards,
            p1: storageCheck.total_shards,
            p2: mainState,
          })
        : skippedShards > 0
          ? t("health.storage_check_progress_v2", {
              p0: storageCheck.checked_shards,
              p1: storageCheck.total_shards,
              p2: mainState,
              p3: skippedShards,
            })
          : t("health.storage_check_progress_v2_no_skip", {
              p0: storageCheck.checked_shards,
              p1: storageCheck.total_shards,
              p2: mainState,
            });
    return (
      <section
        className="health-checking"
        data-testid="storage-check-progress"
        data-state={storageCheck.state}
        data-mode={storageCheck.mode}
        data-main-checked={storageCheck.main_checked ? "1" : "0"}
        data-checked-shards={storageCheck.checked_shards}
        data-total-shards={storageCheck.total_shards}
        data-contract-version={storageCheck.contract_version ?? 1}
        data-planned-shards={storageCheck.planned_shards ?? ""}
        data-skipped-shards={storageCheck.skipped_shards ?? ""}
        data-full-coverage={
          storageCheck.full_coverage === undefined
            ? ""
            : storageCheck.full_coverage
              ? "1"
              : "0"
        }
        role="status"
        aria-live="polite"
      >
        <p className="health-title">{t("health.storage_check_in_progress")}</p>
        <p className="health-detail">{progressText}</p>
        <p className="health-detail">{t("health.storage_check_writes_paused")}</p>
      </section>
    );
  }

  // 检查失败才进入 S-08；主库失败使用独立文案（UI-UX v0.20）。
  if (storageCheck?.state === "failed") {
    const title = storageCheck.main_checked
      ? t("health.storage_check_failed")
      : t("health.storage_check_main_failed");
    return (
      <section
        className="health-degraded"
        data-testid="storage-degraded"
        data-source="storage_check"
        data-main-checked={storageCheck.main_checked ? "1" : "0"}
        role="alert"
      >
        <p className="health-title">{title}</p>
        <p className="health-detail">
          {storageCheck.error ?? report?.detail ?? t("health.storage_check_failed")}
        </p>
        <p className="health-recovery-hint" data-testid="storage-degraded-hint">
          {t("health.recovery_fix_the_disk_directory")}
        </p>
        <button
          type="button"
          data-testid="storage-degraded-restart"
          onClick={onRestart}
          disabled={restartPending}
        >
          {t("health.restart_app")}
        </button>
        {onOpenDiagnostics ? (
          <button
            type="button"
            data-testid="storage-degraded-diagnostics"
            onClick={onOpenDiagnostics}
          >
            {t("app.action.export_diagnostics")}
          </button>
        ) : null}
        {restartError ? (
          <p className="health-error" data-testid="storage-degraded-restart-error">
            {restartError}
          </p>
        ) : null}
      </section>
    );
  }

  if (status === "degraded") {
    const trigger = report?.degrade_trigger ?? "unknown";
    return (
      <section
        className="health-degraded"
        data-testid="storage-degraded"
        role="alert"
      >
        <p className="health-title">{t("health.storage_degraded_read_only")}</p>
        <p className="health-detail">
          {t("health.trigger")}{trigger}{t("health.writes_and_new_tasks_are")}
          {report?.detail ? ` ${report.detail}` : ""}
        </p>
        {/* M3-06：恢复引导仅提供 app_restart（修复外部条件 + 重启核心 + 启动自检）；
            不提供任何「一键恢复/热恢复」按钮（D4/ADR-004）。 */}
        <p className="health-recovery-hint" data-testid="storage-degraded-hint">
          {t("health.recovery_fix_the_disk_directory")}
        </p>
        <button
          type="button"
          data-testid="storage-degraded-restart"
          onClick={onRestart}
          disabled={restartPending}
        >
          {t("health.restart_app")}
        </button>
        {/* M3-05：降级期诊断导出入口（D4：读/备份/导出可用）。 */}
        {onOpenDiagnostics ? (
          <button
            type="button"
            data-testid="storage-degraded-diagnostics"
            onClick={onOpenDiagnostics}
          >
            {t("app.action.export_diagnostics")}
          </button>
        ) : null}
        {restartError ? (
          <p className="health-error" data-testid="storage-degraded-restart-error">
            {restartError}
          </p>
        ) : null}
      </section>
    );
  }

  if (status === "normal" && errorCode !== "core_not_ready") {
    // 正常态不占用侧栏：仅保留锚点（E2E/M2-07 断言用），不向用户展示内部
    // `storage_state` 细节；降级/启动过渡等异常态仍按下面分支展示。
    return (
      <p className="health-normal" data-testid="health-normal" hidden>
        {t("health.core_healthy_storage_state_normal")}
      </p>
    );
  }

  // M3-06/M9-09：启动过渡窗口或 daemon 崩溃重启窗口——后端返回
  // `core_not_ready` 时即使上一轮状态为 normal 也显示核心横幅（保留窗口）。
  if (errorCode === "core_not_ready") {
    return (
      <section className="health-starting" data-testid="core-not-ready-banner" role="status">
        <p className="health-title">{t("health.core_starting")}</p>
        <p className="health-detail">
          {t("health.the_startup_sequence_has_not")}
        </p>
      </section>
    );
  }

  return (
    <p className="health-loading" data-testid="health-loading">
      {t("health.fetching_core_health")}
    </p>
  );
}
