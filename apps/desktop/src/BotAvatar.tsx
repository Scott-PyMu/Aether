/**
 * Bot 头像（ADR-047 T4-1/T4-2/T4-3，希腊众神 2D 立绘）：
 *
 * - 12 位奥林匹斯主神的立绘直接取自设计参考图，透明 PNG 资源，1:1 保留原画细节；
 * - `avatar_ref` 保存 `icon://robot/<god>/<rrggbb>` 选择神明，颜色用于光环与状态角标；
 * - 状态动效基于立绘实现：站立呼吸 / 奔跑挥砍 / 等待玩耍 / 睡觉休息 / 冲刺登场 / 离线垂首；
 * - prefers-reduced-motion 下停止循环，保留静态状态色与环。
 */
import type { CSSProperties } from "react";

import aphroditeSprite from "./assets/gods/aphrodite.png";
import apolloSprite from "./assets/gods/apollo.png";
import aresSprite from "./assets/gods/ares.png";
import artemisSprite from "./assets/gods/artemis.png";
import athenaSprite from "./assets/gods/athena.png";
import demeterSprite from "./assets/gods/demeter.png";
import dionysusSprite from "./assets/gods/dionysus.png";
import hephaestusSprite from "./assets/gods/hephaestus.png";
import heraSprite from "./assets/gods/hera.png";
import hermesSprite from "./assets/gods/hermes.png";
import poseidonSprite from "./assets/gods/poseidon.png";
import zeusSprite from "./assets/gods/zeus.png";

export type BotIconKind = "assistant" | "code" | "review" | "plan" | "research";

export type BotAvatarShape =
  | "zeus"
  | "hera"
  | "poseidon"
  | "demeter"
  | "athena"
  | "apollo"
  | "artemis"
  | "ares"
  | "aphrodite"
  | "hephaestus"
  | "hermes"
  | "dionysus";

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
  style: BotAvatarShape;
  color: string | null;
  /** 是否带有可解析的 `icon://robot/...` 自定义配置。 */
  custom: boolean;
}

export interface BotAvatarColorOption {
  name: string;
  value: string;
}

export interface BotAvatarProps {
  bot: BotIdentity;
  state?: BotAvatarState;
  size?: "xs" | "sm" | "md" | "lg";
  animated?: boolean;
  className?: string;
}

export const BOT_AVATAR_REF_PREFIX = "icon://robot/";
export const DEFAULT_BOT_AVATAR_SHAPE: BotAvatarShape = "zeus";

/** 12 位奥林匹斯主神。 */
export const BOT_AVATAR_SHAPES: readonly BotAvatarShape[] = [
  "zeus",
  "hera",
  "poseidon",
  "demeter",
  "athena",
  "apollo",
  "artemis",
  "ares",
  "aphrodite",
  "hephaestus",
  "hermes",
  "dionysus",
];

const GOD_SPRITES: Record<BotAvatarShape, string> = {
  zeus: zeusSprite,
  hera: heraSprite,
  poseidon: poseidonSprite,
  demeter: demeterSprite,
  athena: athenaSprite,
  apollo: apolloSprite,
  artemis: artemisSprite,
  ares: aresSprite,
  aphrodite: aphroditeSprite,
  hephaestus: hephaestusSprite,
  hermes: hermesSprite,
  dionysus: dionysusSprite,
};

/** 默认选择器中的 12 个 Aether 预设颜色。 */
export const BOT_AVATAR_PICKER_COLORS: readonly BotAvatarColorOption[] = [
  { name: "graphite", value: "#1f2937" },
  { name: "cobalt", value: "#2563eb" },
  { name: "indigo", value: "#4f46e5" },
  { name: "violet", value: "#7c3aed" },
  { name: "plum", value: "#9333ea" },
  { name: "berry", value: "#be185d" },
  { name: "rose", value: "#e11d48" },
  { name: "ember", value: "#ea580c" },
  { name: "amber", value: "#d97706" },
  { name: "moss", value: "#4d7c0f" },
  { name: "emerald", value: "#059669" },
  { name: "teal", value: "#0d9488" },
];

/** “更多颜色”中的 8 个扩展颜色。 */
export const BOT_AVATAR_EXTRA_COLORS: readonly BotAvatarColorOption[] = [
  { name: "slate", value: "#64748b" },
  { name: "azure", value: "#0284c7" },
  { name: "cyan", value: "#0891b2" },
  { name: "jade", value: "#10b981" },
  { name: "olive", value: "#84cc16" },
  { name: "gold", value: "#eab308" },
  { name: "clay", value: "#c2410c" },
  { name: "frost", value: "#94a3b8" },
];

export const BOT_AVATAR_COLORS: readonly BotAvatarColorOption[] = [
  ...BOT_AVATAR_PICKER_COLORS,
  ...BOT_AVATAR_EXTRA_COLORS,
];

/** 兼容旧版已保存的 `icon://robot/<style>/...` 形状名。 */
const LEGACY_SHAPE_ALIASES: Record<string, BotAvatarShape> = {
  squircle: "zeus",
  circle: "apollo",
  hexagon: "athena",
  diamond: "artemis",
  triangle: "ares",
  pentagon: "hera",
  octagon: "poseidon",
  shield: "athena",
  burst: "zeus",
  star: "apollo",
  leaf: "demeter",
  drop: "poseidon",
  puff: "hera",
  cat: "artemis",
  bunny: "artemis",
  bear: "ares",
  pear: "demeter",
  mushroom: "dionysus",
  gem: "aphrodite",
  kite: "hermes",
  candy: "dionysus",
  bean: "demeter",
  classic: "zeus",
  cloud: "zeus",
  clover: "demeter",
  pebble: "demeter",
  flower: "demeter",
  pill: "hera",
  gear: "hephaestus",
  egg: "aphrodite",
  heart: "aphrodite",
  ghost: "hermes",
  blob: "dionysus",
  sparkle: "apollo",
  visor: "athena",
  ring: "hera",
  bolt: "zeus",
  arch: "poseidon",
  cross: "ares",
  tiles: "hephaestus",
  arrow: "artemis",
  comet: "hermes",
  wave: "poseidon",
  sprout: "demeter",
  bell: "hera",
};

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
  assistant: "#4f46e5",
  code: "#2563eb",
  review: "#059669",
  plan: "#d97706",
  research: "#7c3aed",
};

/** 参考原始形象为每位神明设置默认光环/角标主题色。 */
const DEFAULT_COLOR_BY_SHAPE: Record<BotAvatarShape, string> = {
  zeus: "#d97706",
  hera: "#9333ea",
  poseidon: "#0d9488",
  demeter: "#4d7c0f",
  athena: "#d97706",
  apollo: "#eab308",
  artemis: "#059669",
  ares: "#e11d48",
  aphrodite: "#be185d",
  hephaestus: "#8a5a3c",
  hermes: "#d97706",
  dionysus: "#7c3aed",
};

const DEFAULT_SHAPE_BY_KIND: Record<BotIconKind, BotAvatarShape> = {
  assistant: "zeus",
  code: "hephaestus",
  review: "athena",
  plan: "apollo",
  research: "hermes",
};

function matches(text: string, pattern: RegExp): boolean {
  return pattern.test(text);
}

/** 依据内置 Bot、名称与职责描述确定默认角色（也决定默认神明与颜色）。 */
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

export function defaultBotAvatarColorForShape(shape: BotAvatarShape): string {
  const key = parseAvatarShape(shape) ?? DEFAULT_BOT_AVATAR_SHAPE;
  return DEFAULT_COLOR_BY_SHAPE[key];
}

export function defaultBotAvatarShape(kind: BotIconKind): BotAvatarShape {
  return DEFAULT_SHAPE_BY_KIND[kind];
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

/** 角标墨色：高亮度底色用深色，其余用白色。 */
export function botAvatarInkColor(color: string): string {
  const normalized = normalizeBotAvatarColor(color) ?? "#1f2937";
  const red = Number.parseInt(normalized.slice(1, 3), 16);
  const green = Number.parseInt(normalized.slice(3, 5), 16);
  const blue = Number.parseInt(normalized.slice(5, 7), 16);
  const luminance = (0.299 * red + 0.587 * green + 0.114 * blue) / 255;
  return luminance > 0.58 ? "#1f2937" : "#ffffff";
}

function parseAvatarShape(value: string | undefined): BotAvatarShape | undefined {
  if (value === undefined) return undefined;
  const key = value.trim().toLowerCase();
  if ((BOT_AVATAR_SHAPES as readonly string[]).includes(key)) {
    return key as BotAvatarShape;
  }
  return LEGACY_SHAPE_ALIASES[key];
}

/** 解析 `avatar_ref`：旧文件路径或空值回退默认神明，并由调用方套用角色默认神明/颜色。 */
export function parseBotAvatarConfig(avatarRef: string | null | undefined): BotAvatarConfig {
  const raw = (avatarRef ?? "").trim();
  if (!raw.toLowerCase().startsWith(BOT_AVATAR_REF_PREFIX)) {
    return { style: DEFAULT_BOT_AVATAR_SHAPE, color: null, custom: false };
  }
  const segments = raw
    .slice(BOT_AVATAR_REF_PREFIX.length)
    .split("/")
    .filter((segment) => segment.length > 0);
  const shape = parseAvatarShape(segments[0]);
  if (shape === undefined) {
    return { style: DEFAULT_BOT_AVATAR_SHAPE, color: null, custom: false };
  }
  return {
    style: shape,
    color: normalizeBotAvatarColor(segments[1]),
    custom: true,
  };
}

export function encodeBotAvatarConfig(config: {
  style: BotAvatarShape;
  color: string | null;
}): string {
  const shape = parseAvatarShape(config.style) ?? DEFAULT_BOT_AVATAR_SHAPE;
  const color = normalizeBotAvatarColor(config.color);
  return `${BOT_AVATAR_REF_PREFIX}${shape}${color ? `/${color.slice(1)}` : ""}`;
}

/** 设置页神明选择器里的小图标（使用同一份 1:1 立绘资源，无动画）。 */
export function BotShapeIcon({
  shape,
  className,
}: {
  shape: BotAvatarShape;
  className?: string;
}) {
  const resolved = parseAvatarShape(shape) ?? DEFAULT_BOT_AVATAR_SHAPE;
  return (
    <svg
      className={className ? `bot-shape-icon ${className}` : "bot-shape-icon"}
      viewBox="-1.1 -1.1 2.2 2.2"
      aria-hidden="true"
    >
      <image
        href={GOD_SPRITES[resolved]}
        x="-1.06"
        y="-1.06"
        width="2.12"
        height="2.12"
        preserveAspectRatio="xMidYMid meet"
      />
    </svg>
  );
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
  const shape = config.custom ? config.style : defaultBotAvatarShape(kind);
  const color = config.color ?? defaultBotAvatarColorForShape(shape);
  const inkColor = botAvatarInkColor(color);
  const style = {
    "--bot-avatar-accent": color,
    "--bot-avatar-ink": inkColor,
  } as CSSProperties;
  const alert = state === "waiting_permission";
  const paused = state === "paused";
  return (
    <span
      className={className ? `bot-avatar ${className}` : "bot-avatar"}
      style={style}
      data-testid="bot-avatar"
      data-icon={kind}
      data-style={shape}
      data-color={config.color ?? "auto"}
      data-state={state}
      data-size={size}
      data-animated={String(animated)}
      aria-hidden="true"
    >
      <span className="bot-avatar-halo" />
      <span className="bot-avatar-ring" />
      <svg className="bot-avatar-glyph" viewBox="-1.1 -1.1 2.2 2.2">
        <ellipse className="bot-char-shadow" cx="0.02" cy="0.98" rx="0.5" ry="0.08" />
        <g className="bot-char-speed">
          <path d="M-0.82 -0.2 L-0.5 -0.2" />
          <path d="M-0.92 0.12 L-0.54 0.12" />
          <path d="M-0.78 0.44 L-0.46 0.44" />
        </g>
        <g className="bot-char-pose">
          <g className="bot-char">
            <g className="bot-god-fx">
              <image
                className="bot-char-sprite"
                href={GOD_SPRITES[shape]}
                x="-1.06"
                y="-1.06"
                width="2.12"
                height="2.12"
                preserveAspectRatio="xMidYMid meet"
              />
            </g>
          </g>
        </g>
        <g className="bot-char-zzz">
          <path d="M0.46 -0.74 h0.16 l-0.16 0.2 h0.16" />
          <path d="M0.68 -0.96 h0.12 l-0.12 0.15 h0.12" />
        </g>
        {alert ? (
          <g transform="translate(-0.78 -0.78)">
            <g className="bot-avatar-alert">
              <circle
                r="0.26"
                fill="var(--bot-avatar-accent)"
                stroke="var(--bot-avatar-ink)"
                strokeWidth="0.055"
              />
              <rect
                x="-0.045"
                y="-0.14"
                width="0.09"
                height="0.18"
                rx="0.045"
                fill="var(--bot-avatar-ink)"
              />
              <circle cy="0.1" r="0.048" fill="var(--bot-avatar-ink)" />
            </g>
          </g>
        ) : null}
        {paused ? (
          <g transform="translate(-0.78 -0.78)">
            <g className="bot-avatar-pause">
              <circle
                r="0.26"
                fill="var(--bot-avatar-accent)"
                stroke="var(--bot-avatar-ink)"
                strokeWidth="0.055"
              />
              <rect
                x="-0.11"
                y="-0.1"
                width="0.07"
                height="0.2"
                rx="0.035"
                fill="var(--bot-avatar-ink)"
              />
              <rect
                x="0.04"
                y="-0.1"
                width="0.07"
                height="0.2"
                rx="0.035"
                fill="var(--bot-avatar-ink)"
              />
            </g>
          </g>
        ) : null}
      </svg>
    </span>
  );
}
