/**
 * M10-06：测试基线语言固定为 zh-CN（P0/P1 既有断言以中文文案为基线）。
 * 系统语言检测本身由 `i18n.test.tsx` 覆盖；外观切换用例显式设置语言。
 */
import { beforeEach } from "vitest";

import { resetAppearanceForTest } from "./appearance";
import { setActiveLocale } from "./i18n";

// P0/P1 既有断言以中文为基线；同时验证 `system` 在 zh-CN OS locale 下的解析。
Object.defineProperty(window.navigator, "language", {
  value: "zh-CN",
  configurable: true,
});

// jsdom 不实现 PointerEvent；用 MouseEvent 补齐 clientX/button 并保留 pointerId，
// 供拖拽类交互（如左栏宽度调整）在单测中驱动。
if (typeof window.PointerEvent === "undefined") {
  class PointerEventPolyfill extends MouseEvent {
    readonly pointerId: number;
    readonly pointerType: string;
    readonly isPrimary: boolean;

    constructor(type: string, init: PointerEventInit = {}) {
      super(type, init);
      this.pointerId = init.pointerId ?? 0;
      this.pointerType = init.pointerType ?? "mouse";
      this.isPrimary = init.isPrimary ?? true;
    }
  }
  Object.defineProperty(window, "PointerEvent", {
    value: PointerEventPolyfill,
    configurable: true,
    writable: true,
  });
}

beforeEach(() => {
  resetAppearanceForTest();
  setActiveLocale("zh-CN");
  // 会话级 UI 覆盖（思考深度）使用 localStorage；测试用例间隔离。
  window.localStorage.clear();
});
