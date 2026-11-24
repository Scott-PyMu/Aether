import { describe, expect, it } from "vitest";

import {
  clampSidebarWidth,
  SIDEBAR_WIDTH_DEFAULT,
  SIDEBAR_WIDTH_MAX,
  SIDEBAR_WIDTH_MIN,
} from "./sidebarWidth";

describe("clampSidebarWidth", () => {
  it("保留区间内宽度并取整", () => {
    expect(clampSidebarWidth(280)).toBe(280);
    expect(clampSidebarWidth(280.4)).toBe(280);
    expect(clampSidebarWidth(280.6)).toBe(281);
  });

  it("夹到最小/最大宽度", () => {
    expect(clampSidebarWidth(0)).toBe(SIDEBAR_WIDTH_MIN);
    expect(clampSidebarWidth(-100)).toBe(SIDEBAR_WIDTH_MIN);
    expect(clampSidebarWidth(10_000)).toBe(SIDEBAR_WIDTH_MAX);
  });

  it("非有限数值回退默认宽度", () => {
    expect(clampSidebarWidth(Number.NaN)).toBe(SIDEBAR_WIDTH_DEFAULT);
    expect(clampSidebarWidth(Number.POSITIVE_INFINITY)).toBe(SIDEBAR_WIDTH_DEFAULT);
  });
});
