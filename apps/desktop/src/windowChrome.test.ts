/**
 * Windows WCO 标题区检测单测（窗口壳层视觉：标题栏与内容同面渲染）。
 */
import { describe, expect, it } from "vitest";

import {
  applyWindowControlsOverlay,
  readWindowControlsOverlay,
  type WindowControlsOverlayLike,
} from "./windowChrome";

function fakeOverlay(visible: boolean): WindowControlsOverlayLike & {
  fire: () => void;
} {
  const listeners: Array<() => void> = [];
  const overlay = {
    visible,
    addEventListener: (type: "geometrychange", listener: () => void): void => {
      expect(type).toBe("geometrychange");
      listeners.push(listener);
    },
    fire: (): void => {
      for (const listener of listeners) {
        listener();
      }
    },
  };
  return overlay;
}

describe("windowChrome.ts（WCO）", () => {
  it("读取 navigator.windowControlsOverlay；缺失或形状非法时返回 null", () => {
    expect(readWindowControlsOverlay(null)).toBeNull();
    expect(readWindowControlsOverlay(undefined)).toBeNull();
    expect(readWindowControlsOverlay({} as Navigator)).toBeNull();
    expect(
      readWindowControlsOverlay({
        windowControlsOverlay: { visible: "yes" },
      } as unknown as Navigator),
    ).toBeNull();

    const overlay = fakeOverlay(true);
    expect(
      readWindowControlsOverlay({ windowControlsOverlay: overlay } as unknown as Navigator),
    ).toBe(overlay);
  });

  it("WCO 可见时打标，不可用时移除标记", () => {
    const root = document.createElement("div");
    applyWindowControlsOverlay(root, fakeOverlay(true));
    expect(root.dataset.wco).toBe("true");

    applyWindowControlsOverlay(root, fakeOverlay(false));
    expect(root.dataset.wco).toBeUndefined();

    applyWindowControlsOverlay(root, null);
    expect(root.dataset.wco).toBeUndefined();
  });

  it("geometrychange（进出全屏）后重新同步 visible", () => {
    const root = document.createElement("div");
    const overlay = fakeOverlay(true);
    applyWindowControlsOverlay(root, overlay);
    expect(root.dataset.wco).toBe("true");

    (overlay as { visible: boolean }).visible = false;
    overlay.fire();
    expect(root.dataset.wco).toBeUndefined();

    (overlay as { visible: boolean }).visible = true;
    overlay.fire();
    expect(root.dataset.wco).toBe("true");
  });

  it("根节点缺失时不抛错（启动早期/测试环境）", () => {
    expect(() => applyWindowControlsOverlay(null, fakeOverlay(true))).not.toThrow();
  });
});
