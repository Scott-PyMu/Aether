/**
 * Bot 圆形机器人头像（ADR-047 T4-1/T4-2/T4-3）：
 *
 * - 设置页、@ 菜单、Bot 侧栏与主界面统一使用圆形小机器人图标，不读取头像文件；
 * - `avatar_ref` 可保存 `icon://robot/<style>/<rrggbb>` 自定义机器人样式与颜色；
 * - Bot 界面按工作状态播放 CSS 动效（仅 transform/opacity）；
 * - prefers-reduced-motion 下停止循环，保留静态状态色与环。
 */
import type { CSSProperties } from "react";

export type BotIconKind = "assistant" | "code" | "review" | "plan" | "research";

export type BotRobotStyle = "classic" | "visor" | "bolt" | "mini";

export type BotAvatarState =
  | "working"
  | "waiting_permission"
  | "paused"
  | "starting"
  | "idle"
  | "unavailable";

export interface BotIdentity {
  id?: string;
  name: string;
  description?: string;
  is_builtin?: boolean;
  avatar_ref?: string | null;
}

export interface BotAvatarConfig {
  style: BotRobotStyle;
  color: string | null;
}

export interface BotAvatarProps {
  bot: BotIdentity;
  state?: BotAvatarState;
  size?: "xs" | "sm" | "md" | "lg";
  animated?: boolean;
  className?: string;
}

export const BOT_AVATAR_REF_PREFIX = "icon://robot/";
export const DEFAULT_BOT_ROBOT_STYLE: BotRobotStyle = "classic";
export const BOT_ROBOT_STYLES: readonly BotRobotStyle[] = [
  "classic",
  "visor",
  "bolt",
  "mini",
];
export const BOT_AVATAR_COLOR_PRESETS: readonly string[] = [
  "#b8422e",
  "#d97706",
  "#2e7d32",
  "#2f6fbf",
  "#6d5efc",
  "#0f766e",
];

const BUILTIN_ICON_BY_ID: Record<string, BotIconKind> = {
  "01J00000000000000000000P01": "assistant",
  "01J00000000000000000000P02": "code",
  "01J00000000000000000000P03": "review",
};

const FALLBACK_ICONS: readonly BotIconKind[] = [
  "assistant",
  "code",
  "review",
  "plan",
  "research",
];

const DEFAULT_COLOR_BY_KIND: Record<BotIconKind, string> = {
  assistant: "#b8422e",
  code: "#2f6fbf",
  review: "#2e7d32",
  plan: "#8a5200",
  research: "#6d5efc",
};

function matches(text: string, pattern: RegExp): boolean {
  return pattern.test(text);
}

/** 依据内置 Bot、名称与职责描述确定默认角色（也决定默认颜色）。 */
export function botIconKind(bot: BotIdentity): BotIconKind {
  const id = bot.id ?? "";
  const builtin = BUILTIN_ICON_BY_ID[id];
  if (builtin !== undefined) return builtin;
  const text = `${bot.name} ${bot.description ?? ""}`;
  if (matches(text, /(审查|审核|评审|风险|安全|review|audit|security|critic)/i)) {
    return "review";
  }
  if (matches(text, /(计划|规划|设计|架构|方案|plan|design|architect|strategy)/i)) {
    return "plan";
  }
  if (matches(text, /(研究|分析|调研|检索|搜索|数据|research|analy|search|data|explore)/i)) {
    return "research";
  }
  if (matches(text, /(代码|开发|工程|编程|实现|编写|重构|调试|修复|code|dev|engineer|coder|implement|refactor|debug|fix)/i)) {
    return "code";
  }
  let hash = 0;
  for (const char of `${id}:${bot.name}`) {
    hash = (hash * 31 + (char.codePointAt(0) ?? 0)) >>> 0;
  }
  return FALLBACK_ICONS[hash % FALLBACK_ICONS.length] ?? "assistant";
}

export function defaultBotAvatarColor(kind: BotIconKind): string {
  return DEFAULT_COLOR_BY_KIND[kind];
}

export function normalizeBotAvatarColor(value: string | null | undefined): string | null {
  const trimmed = (value ?? "").trim();
  const long = /^#?([0-9a-f]{6})$/i.exec(trimmed);
  if (long?.[1] !== undefined) {
    return `#${long[1].toLowerCase()}`;
  }
  const short = /^#?([0-9a-f]{3})$/i.exec(trimmed);
  if (short?.[1] !== undefined) {
    const hex = [...short[1]]
      .map((char) => `${char}${char}`)
      .join("")
      .toLowerCase();
    return `#${hex}`;
  }
  return null;
}

function parseRobotStyle(value: string | undefined): BotRobotStyle {
  return BOT_ROBOT_STYLES.includes(value as BotRobotStyle)
    ? (value as BotRobotStyle)
    : DEFAULT_BOT_ROBOT_STYLE;
}

/** 解析 `avatar_ref`：旧文件路径或空值回退默认圆润机器人 + 角色默认色。 */
export function parseBotAvatarConfig(avatarRef: string | null | undefined): BotAvatarConfig {
  const raw = (avatarRef ?? "").trim();
  if (!raw.toLowerCase().startsWith(BOT_AVATAR_REF_PREFIX)) {
    return { style: DEFAULT_BOT_ROBOT_STYLE, color: null };
  }
  const [stylePart, colorPart] = raw
    .slice(BOT_AVATAR_REF_PREFIX.length)
    .split("/")
    .filter((segment) => segment.length > 0);
  return {
    style: parseRobotStyle(stylePart?.toLowerCase()),
    color: normalizeBotAvatarColor(colorPart),
  };
}

export function encodeBotAvatarConfig(config: BotAvatarConfig): string {
  const style = parseRobotStyle(config.style);
  const color = normalizeBotAvatarColor(config.color);
  return `${BOT_AVATAR_REF_PREFIX}${style}${color ? `/${color.slice(1)}` : ""}`;
}

function robotGlyph(style: BotRobotStyle) {
  switch (style) {
    case "classic":
      return (
        <>
          <path d="M12 4.4V2.9" />
          <circle className="bot-robot-fill" cx="12" cy="2.4" r="0.9" />
          <circle className="bot-robot-head" cx="12" cy="12.7" r="7.4" />
          <circle className="bot-robot-eye" cx="9.4" cy="11.9" r="1.1" />
          <circle className="bot-robot-eye" cx="14.6" cy="11.9" r="1.1" />
          <path d="M9.8 15.2c1.2.9 3.2.9 4.4 0" />
        </>
      );
    case "visor":
      return (
        <>
          <circle className="bot-robot-head" cx="12" cy="12.5" r="7.4" />
          <rect className="bot-robot-visor" x="6.1" y="9.8" width="11.8" height="4.5" rx="2.25" />
          <circle className="bot-robot-eye" cx="9.4" cy="12.05" r="0.95" />
          <circle className="bot-robot-eye" cx="14.6" cy="12.05" r="0.95" />
          <path d="M10.4 16.8h3.2" />
        </>
      );
    case "bolt":
      return (
        <>
          <path d="M5.6 8.7L3.4 7.2M18.4 8.7L20.6 7.2" />
          <circle className="bot-robot-fill" cx="3.1" cy="7" r="0.8" />
          <circle className="bot-robot-fill" cx="20.9" cy="7" r="0.8" />
          <circle className="bot-robot-head" cx="12" cy="12.6" r="7.3" />
          <path d="M8.3 10.6l2 .5M15.7 10.6l-2 .5" />
          <circle className="bot-robot-eye" cx="9.5" cy="12.2" r="1.05" />
          <circle className="bot-robot-eye" cx="14.5" cy="12.2" r="1.05" />
          <path d="M10.2 15.4h3.6" />
        </>
      );
    case "mini":
      return (
        <>
          <path d="M12 5.2V3.6" />
          <circle className="bot-robot-fill" cx="12" cy="3.1" r="0.8" />
          <circle className="bot-robot-head" cx="12" cy="12.8" r="6.4" />
          <circle className="bot-robot-eye" cx="9.7" cy="12.1" r="0.95" />
          <circle className="bot-robot-eye" cx="14.3" cy="12.1" r="0.95" />
        </>
      );
  }
}

export function BotAvatar({
  bot,
  state = "idle",
  size = "md",
  animated = true,
  className,
}: BotAvatarProps) {
  const kind = botIconKind(bot);
  const config = parseBotAvatarConfig(bot.avatar_ref);
  const color = config.color ?? defaultBotAvatarColor(kind);
  const style = { "--bot-avatar-accent": color } as CSSProperties;
  return (
    <span
      className={className ? `bot-avatar ${className}` : "bot-avatar"}
      style={style}
      data-testid="bot-avatar"
      data-icon={kind}
      data-style={config.style}
      data-color={config.color ?? "auto"}
      data-state={state}
      data-size={size}
      data-animated={String(animated)}
      aria-hidden="true"
    >
      <span className="bot-avatar-halo" />
      <span className="bot-avatar-ring" />
      <svg className="bot-avatar-glyph" viewBox="0 0 24 24">
        {robotGlyph(config.style)}
      </svg>
    </span>
  );
}
