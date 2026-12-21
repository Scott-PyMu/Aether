/**
 * 左侧栏宽度（原型版式；拖拽调整）。
 *
 * - 默认 200px（主界面紧凑左栏；允许拖拽放大到 480px）；
 * - 允许 180–480px：下限保证折叠按钮与导航可读，上限避免挤压中栏；
 * - 仅内存状态（与 `sideCollapsed` 一致，不写入 settings/ui.layout）；
 * - 非有限数值回退默认宽度，避免拖拽/测试注入 NaN 造成布局不可用。
 */
export const SIDEBAR_WIDTH_DEFAULT = 200;
export const SIDEBAR_WIDTH_MIN = 180;
export const SIDEBAR_WIDTH_MAX = 480;
export const SIDEBAR_WIDTH_STEP = 16;

export function clampSidebarWidth(width: number): number {
  if (!Number.isFinite(width)) {
    return SIDEBAR_WIDTH_DEFAULT;
  }
  return Math.min(SIDEBAR_WIDTH_MAX, Math.max(SIDEBAR_WIDTH_MIN, Math.round(width)));
}
