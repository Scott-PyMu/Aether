import { APP_VERSION, PROTOCOL_VERSION } from "@aether/protocol";
import { useCallback, useEffect, useState } from "react";

import { AboutPage } from "./AboutPage";
import { appEventStore } from "./aetherStore";
import { ApprovalCenter } from "./ApprovalCenter";
import { DelegationConfirm } from "./DelegationConfirm";
import { initAppearance, useAppearance } from "./appearance";
import { AuditPage } from "./AuditPage";
import { BackupPage } from "./BackupPage";
import { DiagnosticsPage } from "./DiagnosticsPage";
import { EventBridgeIndicator } from "./EventBridgeIndicator";
import { ExtensionsPage } from "./ExtensionsPage";
import { useAetherEventBridge } from "./eventBridge";
import { HealthMonitor } from "./HealthMonitor";
import { useStorageHealth } from "./healthBus";
import { SessionWorkbench } from "./SessionWorkbench";
import { SettingsPage } from "./SettingsPage";
import { fetchStartup, type StartupSnapshot } from "./startup";
import { TaskBoard } from "./TaskBoard";
import { WorkflowsPage } from "./WorkflowsPage";

/** 单窗口覆盖层视图（M3-04/M3-05；M10-01 工作流；任务列表；UI-UX §1.1：不使用 URL 路由）。 */
type AppView =
  | "workbench"
  | "tasks"
  | "backup"
  | "diagnostics"
  | "settings"
  | "about"
  | "audit"
  | "workflows"
  | "extensions";

/**
 * 主界面（M9-08；ADR-029 §7）。
 *
 * M9 起启动门由 Electron main 的 S-00/S-12 承接：main 在 `runStartupSequence`
 * 成功后才加载本 renderer（`loadMainRenderer`），renderer **不以启动快照为门**
 * （不渲染 S-01/S-01a）；启动快照仅用于数据目录/安全级别的只读展示，
 * 失败时主界面照常渲染。
 */
export function App() {
  const [startup, setStartup] = useState<StartupSnapshot | null>(null);
  const [view, setView] = useState<AppView>("workbench");
  /** M10-10/ADR-039：备份/恢复维护态由健康轮询总线共享（S-06 展示）。 */
  const storageHealth = useStorageHealth();
  /** M10-06/ADR-036：订阅外观状态；语言/主题切换触发整棵 UI 重渲染（不重载数据）。 */
  const { locale: activeLocale, theme: activeTheme } = useAppearance();
  /**
   * M3-01/D7：事件监听全应用只注册一次（App 常驻），状态传给侧栏/诊断页展示。
   * 指示器本身不再持钩子——避免挪到诊断页后工作台收不到事件。
   */
  const eventBridgeStatus = useAetherEventBridge(appEventStore);
  /**
   * M7-09/ADR-026：新建会话入口当前选中的 Agent 预设（提升到 `App` 以便设置页
   * 「使用中」标记与工作台新建入口共享同一选择；`null` = 不使用预设）。
   */
  const [activePresetId, setActivePresetId] = useState<string | null>(null);
  /** M7-09/ADR-026：预设清单版本（设置页增改删后递增 → 工作台重新拉取清单）。 */
  const [presetsVersion, setPresetsVersion] = useState(0);
  const [workspaceRefreshSignal, setWorkspaceRefreshSignal] = useState(0);
  /** 打开设置时记录当前会话/草稿所属工作区，供 Bot 设置按其 SSH 远端探测运行时。 */
  const [settingsWorkspaceId, setSettingsWorkspaceId] = useState<string | null>(null);
  /** 工作流运行视图“打开完整会话”：切回工作台并请求 Workbench 打开指定会话标签。 */
  const [workbenchOpenSession, setWorkbenchOpenSession] = useState<{
    sessionId: string;
    nonce: number;
  } | null>(null);

  useEffect(() => {
    void initAppearance();
  }, []);

  useEffect(() => {
    let active = true;
    fetchStartup()
      .then((snapshot) => {
        if (active) {
          setStartup(snapshot);
        }
      })
      .catch(() => {
        /* M9：启动快照失败不阻断主界面（S-12 由 main 独立 renderer 承接）。 */
      });
    return () => {
      active = false;
    };
  }, []);

  const onPresetsChanged = useCallback(() => {
    setPresetsVersion((value) => value + 1);
  }, []);

  useEffect(() => {
    if (view === "workbench") {
      setWorkspaceRefreshSignal((value) => value + 1);
    }
  }, [view]);

  useEffect(() => {
    if (view === "workbench") {
      return undefined;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setView("workbench");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [view]);

  return (
    <main className="app" data-locale={activeLocale} data-theme={activeTheme}>
      {/* Windows WCO：标题区品牌与窗口拖动区；背景由下方各栏自身绘制，与内容同面。 */}
      <div className="app-titlebar" aria-hidden="true">
        <span className="app-titlebar-mark">A</span>
        <span className="app-titlebar-name">Aether</span>
      </div>
      <div className="app-titlebar-drag" aria-hidden="true" />
      <div className="app-main">
        <SessionWorkbench
          onOpenDiagnostics={() => setView("diagnostics")}
          activePresetId={activePresetId}
          onActivePresetChange={setActivePresetId}
          presetsVersion={presetsVersion}
          onOpenSettings={(workspaceId) => {
            setSettingsWorkspaceId(workspaceId ?? null);
            setView("settings");
          }}
          onOpenBackup={() => setView("backup")}
          onOpenAudit={() => setView("audit")}
          onOpenWorkflows={() => setView("workflows")}
          onOpenExtensions={() => setView("extensions")}
          onOpenAbout={() => setView("about")}
          onOpenTasks={() => setView("tasks")}
          tasksOpen={view === "tasks"}
          onCloseTasks={() => setView("workbench")}
          taskBoardSlot={<TaskBoard />}
          workspaceRefreshSignal={workspaceRefreshSignal}
          openSessionRequest={workbenchOpenSession}
          appVersion={APP_VERSION}
          protocolVersion={PROTOCOL_VERSION}
          dataDir={startup?.data_dir}
          statusSlot={
            <>
              <HealthMonitor onOpenDiagnostics={() => setView("diagnostics")} />
              <EventBridgeIndicator status={eventBridgeStatus} />
            </>
          }
          approvalSlot={<ApprovalCenter />}
        />
        {view === "backup" ? (
          <BackupPage
            maintenance={storageHealth.report?.maintenance ?? null}
            onBack={() => setView("workbench")}
          />
        ) : null}
        {view === "diagnostics" ? (
          <DiagnosticsPage
            onBack={() => setView("workbench")}
            eventBridgeStatus={eventBridgeStatus}
          />
        ) : null}
        {view === "audit" ? (
          <AuditPage onBack={() => setView("workbench")} />
        ) : null}
        {view === "workflows" ? (
          <WorkflowsPage
            onBack={() => setView("workbench")}
            onOpenSession={(sessionId) => {
              setWorkbenchOpenSession((previous) => ({
                sessionId,
                nonce: (previous?.nonce ?? 0) + 1,
              }));
              setView("workbench");
            }}
          />
        ) : null}
        {view === "extensions" ? (
          <ExtensionsPage onBack={() => setView("workbench")} />
        ) : null}
        {view === "settings" ? (
          <SettingsPage
            dataDir={startup?.data_dir}
            securityLevel={startup?.security_level ?? null}
            activePresetId={activePresetId}
            workspaceId={settingsWorkspaceId}
            onActivePresetChange={setActivePresetId}
            onPresetsChanged={onPresetsChanged}
            onBack={() => setView("workbench")}
            onOpenBackup={() => setView("backup")}
            onOpenDiagnostics={() => setView("diagnostics")}
            onOpenAbout={() => setView("about")}
          />
        ) : null}
        {view === "about" ? (
          <AboutPage
            dataDir={startup?.data_dir}
            onBack={() => setView("workbench")}
            onOpenDiagnostics={() => setView("diagnostics")}
          />
        ) : null}
        <DelegationConfirm />
      </div>
    </main>
  );
}
