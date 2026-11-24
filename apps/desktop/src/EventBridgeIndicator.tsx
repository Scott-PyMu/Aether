/**
 * 事件通道状态指示（M3-01 / D7）：`aether://event` 监听注册状态。
 *
 * 监听注册由 App 统一持有一个实例（`useAetherEventBridge`），本组件只负责展示：
 * - 工作台侧栏仅在异常/连接中时提示（已连接不占用界面；UI-UX §7.2）；
 * - 诊断页通过 `showConnected` 展示完整状态。
 */
import type { EventBridgeStatus } from "./eventBridge";
import { t, tKeyOrRaw } from "./i18n";

const STATUS_TEXT: Record<string, string> = {
  connecting: "app.event.connecting",
  listening: "app.event.connected_aether_event",
  unavailable: "app.event.unavailable",
};

export function EventBridgeIndicator({
  status,
  showConnected = false,
}: {
  status: EventBridgeStatus;
  /** 诊断页展示「已连接」；工作台侧栏缺省隐藏正常态。 */
  showConnected?: boolean;
}) {
  if (!showConnected && status === "listening") {
    return null;
  }
  return (
    <p className="event-bridge" data-testid="event-bridge-status" data-status={status}>
      {t("app.event.event_channel")}{tKeyOrRaw(STATUS_TEXT[status] ?? status)}
    </p>
  );
}
