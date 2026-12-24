/**
 * 五段 cron（本机时区）解析、校验与预设转换。
 *
 * 只支持秒以下的标准五段：分 时 日 月 周（0/7 = 周日）。所有时间均以运行环境
 * 本地时区解释；预览与预设转换共用同一份匹配逻辑，避免界面说一套、后端算一套。
 */
import { t } from "../i18n";

export interface CronPreset {
  kind: "minutes" | "hours" | "daily" | "weekly";
  interval?: number;
  hour?: number;
  minute?: number;
  weekdays?: number[];
}

export interface CronValidation {
  valid: boolean;
  error?: string;
  fields?: {
    minute: Set<number>;
    hour: Set<number>;
    dom: Set<number>;
    month: Set<number>;
    dow: Set<number>;
  };
}

const FIELD_RANGES: Array<{ nameKey: string; min: number; max: number }> = [
  { nameKey: "wf.cron.i18n.1", min: 0, max: 59 },
  { nameKey: "wf.cron.i18n.2", min: 0, max: 23 },
  { nameKey: "wf.cron.i18n.3", min: 1, max: 31 },
  { nameKey: "wf.cron.i18n.4", min: 1, max: 12 },
  { nameKey: "wf.cron.i18n.5", min: 0, max: 7 },
];

function parseField(raw: string, min: number, max: number): Set<number> | string {
  const values = new Set<number>();
  if (raw.length === 0) {
    return t("wf.cron.i18n.6");
  }
  for (const part of raw.split(",")) {
    if (part.length === 0) {
      return t("wf.cron.i18n.7");
    }
    const [rangePart = "", stepPart, extra] = part.split("/");
    if (extra !== undefined) {
      return t("wf.cron.i18n.8");
    }
    let step = 1;
    if (stepPart !== undefined) {
      if (!/^\d+$/.test(stepPart)) {
        return t("wf.cron.i18n.9", { p0: (stepPart) });
      }
      step = Number(stepPart);
      if (step < 1 || step > max - min + 1) {
        return t("wf.cron.i18n.10", { p0: (stepPart) });
      }
    }
    let start = min;
    let end = max;
    if (rangePart !== "*") {
      if (rangePart.includes("-")) {
        const [fromRaw, toRaw, more] = rangePart.split("-");
        if (more !== undefined || !/^\d+$/.test(fromRaw ?? "") || !/^\d+$/.test(toRaw ?? "")) {
          return t("wf.cron.i18n.11", { p0: (rangePart) });
        }
        start = Number(fromRaw ?? "");
        end = Number(toRaw ?? "");
        if (start > end) {
          return t("wf.cron.i18n.12", { p0: (rangePart) });
        }
      } else {
        if (!/^\d+$/.test(rangePart)) {
          return t("wf.cron.i18n.13", { p0: (rangePart) });
        }
        start = Number(rangePart);
        end = stepPart !== undefined ? max : start;
      }
      if (start < min || end > max) {
        return t("wf.cron.i18n.14", { p0: (rangePart), p1: (min), p2: (max) });
      }
    }
    for (let value = start; value <= end; value += step) {
      values.add(value);
    }
  }
  return values;
}

export function validateCron(expression: string): CronValidation {
  const trimmed = expression.trim();
  if (trimmed.length === 0) {
    return { valid: false, error: t("wf.cron.i18n.15") };
  }
  const fields = trimmed.split(/\s+/);
  if (fields.length !== 5) {
    return { valid: false, error: t("wf.cron.i18n.16") };
  }
  const parsed: Array<Set<number>> = [];
  for (let index = 0; index < 5; index += 1) {
    const range = FIELD_RANGES[index]!;
    const result = parseField(fields[index]!, range.min, range.max);
    if (typeof result === "string") {
      return { valid: false, error: t("wf.cron.i18n.17", { p0: (t(range.nameKey)), p1: (result) }) };
    }
    parsed.push(result);
  }
  const minute = parsed[0]!;
  const hour = parsed[1]!;
  const dom = parsed[2]!;
  const month = parsed[3]!;
  const dowRaw = parsed[4]!;
  const dow = new Set<number>();
  for (const day of dowRaw) {
    dow.add(day === 7 ? 0 : day);
  }
  const next = nextCronRuns(trimmed, nowMs(), 1);
  if (next.length === 0) {
    return { valid: false, error: t("wf.cron.i18n.18") };
  }
  return { valid: true, fields: { minute, hour, dom, month, dow } };
}

function nowMs(): number {
  return Date.now();
}

function matchesCron(
  expression: string,
  date: Date,
): boolean {
  const fields = expression.trim().split(/\s+/);
  const parsed = fields.map((field, index) =>
    parseField(field, FIELD_RANGES[index]!.min, FIELD_RANGES[index]!.max),
  );
  if (parsed.some((item) => typeof item === "string")) {
    return false;
  }
  const [minute, hour, dom, month, dowSet] = parsed as Array<Set<number>>;
  const dow = date.getDay();
  const domMatch = dom!.has(date.getDate());
  const dowMatch = dowSet!.has(dow);
  const domWildcard = fields[2] === "*";
  const dowWildcard = fields[4] === "*";
  const dayMatch =
    domWildcard && dowWildcard
      ? true
      : domWildcard
        ? dowMatch
        : dowWildcard
          ? domMatch
          : domMatch || dowMatch;
  return (
    minute!.has(date.getMinutes()) &&
    hour!.has(date.getHours()) &&
    month!.has(date.getMonth() + 1) &&
    dayMatch
  );
}

/** 返回接下来的 count 个本地触发时间（毫秒）。无效表达式返回空数组。 */
export function nextCronRuns(expression: string, fromMs = Date.now(), count = 3): number[] {
  const trimmed = expression.trim();
  if (trimmed.split(/\s+/).length !== 5) {
    return [];
  }
  const fields = trimmed.split(/\s+/);
  for (let index = 0; index < 5; index += 1) {
    const range = FIELD_RANGES[index]!;
    const parsed = parseField(fields[index]!, range.min, range.max);
    if (typeof parsed === "string") {
      return [];
    }
  }
  // 下一分钟游标只需展示本地时间；跨夏令时回拨时，同一本地分钟只触发一次。
  const results: number[] = [];
  const seenLocalMinutes = new Set<string>();
  const cursor = new Date(fromMs);
  cursor.setSeconds(0, 0);
  cursor.setMinutes(cursor.getMinutes() + 1);
  // 最多检查约 366 天；对按日/周规则足够，避免昂贵搜索拖慢界面。
  const limit = 60 * 24 * 366;
  let checked = 0;
  while (checked < limit && results.length < count) {
    if (matchesCron(trimmed, cursor)) {
      const localKey = `${cursor.getFullYear()}-${cursor.getMonth() + 1}-${cursor.getDate()} ${cursor.getHours()}:${cursor.getMinutes()}`;
      if (!seenLocalMinutes.has(localKey)) {
        seenLocalMinutes.add(localKey);
        results.push(cursor.getTime());
      }
    }
    cursor.setMinutes(cursor.getMinutes() + 1);
    checked += 1;
  }
  return results;
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

export function formatLocalDateTime(ms: number, locale = "zh-CN"): string {
  try {
    return new Intl.DateTimeFormat(locale, {
      month: "2-digit",
      day: "2-digit",
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(new Date(ms));
  } catch {
    const date = new Date(ms);
    return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }
}

export interface PresetResult {
  ok: boolean;
  expression?: string;
  error?: string;
}

/** 预设 → 五段 cron；无法精确表达的间隔直接拒绝并说明。 */
export function presetToCron(preset: CronPreset): PresetResult {
  const hour = clampInt(preset.hour ?? 9, 0, 23);
  const minute = clampInt(preset.minute ?? 0, 0, 59);
  switch (preset.kind) {
    case "minutes": {
      const interval = preset.interval ?? 15;
      if (!Number.isInteger(interval) || interval < 1 || interval > 59) {
        return { ok: false, error: t("wf.cron.i18n.19") };
      }
      if (60 % interval !== 0) {
        return {
          ok: false,
          error: t("wf.cron.i18n.20", { p0: (interval) }),
        };
      }
      return { ok: true, expression: `*/${interval} * * * *` };
    }
    case "hours": {
      const interval = preset.interval ?? 1;
      if (!Number.isInteger(interval) || interval < 1 || interval > 23) {
        return { ok: false, error: t("wf.cron.i18n.21") };
      }
      if (24 % interval !== 0) {
        return {
          ok: false,
          error: t("wf.cron.i18n.22", { p0: (interval) }),
        };
      }
      return { ok: true, expression: `${minute} */${interval} * * *` };
    }
    case "daily":
      return { ok: true, expression: `${minute} ${hour} * * *` };
    case "weekly": {
      const weekdays = [...new Set(preset.weekdays ?? [])].filter(
        (day) => Number.isInteger(day) && day >= 0 && day <= 6,
      );
      if (weekdays.length === 0) {
        return { ok: false, error: t("wf.cron.i18n.23") };
      }
      return {
        ok: true,
        expression: `${minute} ${hour} * * ${weekdays.sort((a, b) => a - b).join(",")}`,
      };
    }
    default:
      return { ok: false, error: t("wf.cron.i18n.24") };
  }
}

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) {
    return min;
  }
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

/** 把规则转成一句人话摘要，供画布与条件面板展示。 */
export function describeCron(expression: string): string {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) {
    return expression.trim() || t("wf.cron.i18n.25");
  }
  const [minute, hour, dom, month, dow] = fields as [string, string, string, string, string];
  const weekNames = [t("wf.cron.i18n.26"), t("wf.cron.i18n.27"), t("wf.cron.i18n.28"), t("wf.cron.i18n.29"), t("wf.cron.i18n.30"), t("wf.cron.i18n.31"), t("wf.cron.i18n.32")];
  if (minute.startsWith("*/") && hour === "*" && dom === "*" && month === "*" && dow === "*") {
    return t("wf.cron.i18n.33", { p0: (minute.slice(2)) });
  }
  if (minute === "0" && hour.startsWith("*/") && dom === "*" && month === "*" && dow === "*") {
    return t("wf.cron.i18n.34", { p0: (hour.slice(2)) });
  }
  const time =
    /^\d+$/.test(hour) && /^\d+$/.test(minute)
      ? `${pad(Number(hour))}:${pad(Number(minute))}`
      : null;
  if (time && dom === "*" && month === "*" && dow === "*") {
    return t("wf.cron.i18n.35", { p0: (time) });
  }
  if (time && dom === "*" && month === "*" && /^[0-7](,[0-7])*$/.test(dow)) {
    const days = dow
      .split(",")
      .map((value) => weekNames[Number(value) === 7 ? 0 : Number(value)] ?? value)
      .join(t("wf.cron.i18n.36"));
    return t("wf.cron.i18n.37", { p0: (days), p1: (time) });
  }
  return t("wf.cron.i18n.38", { p0: (expression.trim()) });
}

export function describeWeekday(day: number): string {
  return [t("wf.cron.i18n.26"), t("wf.cron.i18n.27"), t("wf.cron.i18n.28"), t("wf.cron.i18n.29"), t("wf.cron.i18n.30"), t("wf.cron.i18n.31"), t("wf.cron.i18n.32")][day] ?? String(day);
}
