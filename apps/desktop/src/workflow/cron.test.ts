import { describe, expect, it } from "vitest";

import { describeCron, nextCronRuns, presetToCron, validateCron } from "./cron";

describe("五段 cron", () => {
  it("预设转换与描述一致：每天 / 每周 / 每 N 分钟 / 每 N 小时", () => {
    expect(presetToCron({ kind: "daily", hour: 9, minute: 5 })).toEqual({
      ok: true,
      expression: "5 9 * * *",
    });
    expect(presetToCron({ kind: "weekly", hour: 9, minute: 0, weekdays: [5, 1, 3] })).toEqual({
      ok: true,
      expression: "0 9 * * 1,3,5",
    });
    expect(presetToCron({ kind: "minutes", interval: 15 })).toEqual({
      ok: true,
      expression: "*/15 * * * *",
    });
    expect(presetToCron({ kind: "hours", interval: 6, minute: 0 })).toEqual({
      ok: true,
      expression: "0 */6 * * *",
    });
    expect(describeCron("0 9 * * 1")).toBe("每周一 09:00");
    expect(describeCron("*/15 * * * *")).toBe("每 15 分钟");
    expect(describeCron("5 9 * * *")).toBe("每天 09:05");
  });

  it("无法精确表达的间隔直接拒绝并说明", () => {
    const minutes = presetToCron({ kind: "minutes", interval: 45 });
    expect(minutes.ok).toBe(false);
    expect(minutes.error).toContain("无法精确表达");
    const hours = presetToCron({ kind: "hours", interval: 5 });
    expect(hours.ok).toBe(false);
    expect(hours.error).toContain("无法精确表达");
    expect(presetToCron({ kind: "weekly", weekdays: [] }).ok).toBe(false);
  });

  it("支持范围、列表、步长并拒绝越界或非法写法", () => {
    expect(validateCron("0 9 * * 1-5").valid).toBe(true);
    expect(validateCron("*/10 8-18 * * 1,3,5").valid).toBe(true);
    expect(validateCron("60 * * * *").error).toContain("分钟");
    expect(validateCron("* 24 * * *").error).toContain("小时");
    expect(validateCron("0 9 * *").error).toContain("五段");
    expect(validateCron("*/0 * * * *").valid).toBe(false);
    expect(validateCron("0 9 1-5-7 * *").valid).toBe(false);
  });

  it("预览后续触发时间（周一 09:00 本地时间）", () => {
    const wednesday = new Date(2026, 11, 23, 10, 0, 0).getTime();
    const runs = nextCronRuns("0 9 * * 1", wednesday, 2);
    expect(runs).toHaveLength(2);
    const first = new Date(runs[0]!);
    expect(first.getDay()).toBe(1);
    expect(first.getHours()).toBe(9);
    expect(first.getMinutes()).toBe(0);
    expect(runs[1]! - runs[0]!).toBe(7 * 24 * 60 * 60 * 1000);
    expect(nextCronRuns("bad cron", wednesday, 2)).toEqual([]);
  });
});
