/**
 * Windows 一体化标题区（WCO）检测。
 *
 * 主进程在 Windows 上创建窗口时使用 `titleBarStyle: "hidden"` + `titleBarOverlay`
 * （透明底色）：系统标题栏不再单独绘制，renderer 把内容背景画到窗口顶边，
 * 顶部 32px 仅作为拖动区与原生窗口按钮的承载区。
 *
 * - 启用 WCO 时给 `<html>` 打 `data-wco="true"`，CSS 据此预留标题区并调整
 *   侧栏/中栏/右栏的内边距，避免深色模式下出现「标题栏 vs 内容」色差；
 * - 非 Windows / 未启用 WCO / jsdom 测试环境下接口不存在，属性保持缺失，
 *   布局与原生标题栏行为不变。
 */

/** WCO 接口的最小形状（TS lib.dom 未声明 `navigator.windowControlsOverlay`）。 */
export interface WindowControlsOverlayLike {
  readonly visible: boolean;
  addEventListener?: (type: "geometrychange", listener: () => void) => void;
}

/** 读取运行时暴露的 WCO 接口；不可用时返回 `null`。 */
export function readWindowControlsOverlay(
  nav: Navigator | null | undefined = typeof navigator === "undefined" ? null : navigator,
): WindowControlsOverlayLike | null {
  if (nav === null || nav === undefined) {
    return null;
  }
  const candidate = (nav as Navigator & { windowControlsOverlay?: unknown })
    .windowControlsOverlay;
  if (candidate === null || typeof candidate !== "object") {
    return null;
  }
  const overlay = candidate as WindowControlsOverlayLike;
  return typeof overlay.visible === "boolean" ? overlay : null;
}

/**
 * 同步根节点 `data-wco`；并在覆盖层几何变化时重新同步。
 *
 * 进出全屏会改变 WCO 可见性（`visible=false`），此时移除标题区占位，
 * 全屏内容仍填满窗口。
 */
export function applyWindowControlsOverlay(
  root: HTMLElement | null,
  overlay: WindowControlsOverlayLike | null,
): void {
  if (root === null) {
    return;
  }
  const sync = (): void => {
    if (overlay !== null && overlay.visible) {
      root.dataset.wco = "true";
    } else {
      delete root.dataset.wco;
    }
  };
  sync();
  overlay?.addEventListener?.("geometrychange", sync);
}
