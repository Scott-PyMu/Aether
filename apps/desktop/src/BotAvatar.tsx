/**
 * Bot 头像（ADR-047 T4-1/T4-2/T4-3，2D 侧面 Q 版希腊众神）：
 *
 * - 设置页、@ 菜单、Bot 侧栏与主界面统一使用原创 2D 侧面立绘，不读取头像文件；
 * - 12 位奥林匹斯主神：宙斯、赫拉、波塞冬、得墨忒耳、雅典娜、阿波罗、
 *   阿尔忒弥斯、阿瑞斯、阿佛洛狄忒、赫淮斯托斯、赫尔墨斯、狄俄尼索斯；
 * - `avatar_ref` 保存 `icon://robot/<god>/<rrggbb>` 自定义神明与服饰主题色；
 * - 状态动作：空闲站立 / 工作奔跑挥砍 / 等待玩耍 / 暂停睡觉休息 / 启动冲刺 / 离线垂首；
 * - prefers-reduced-motion 下停止循环，保留静态状态色与环。
 */
import type { CSSProperties, ReactNode } from "react";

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

/** 参考原始形象为每位神明设置默认主题色（仍可在编辑器中自定义）。 */
const DEFAULT_COLOR_BY_SHAPE: Record<BotAvatarShape, string> = {
  zeus: "#f4f4f4",
  hera: "#7c3aed",
  poseidon: "#0d9488",
  demeter: "#4d7c0f",
  athena: "#f4f4f4",
  apollo: "#f4f4f4",
  artemis: "#059669",
  ares: "#c98a4b",
  aphrodite: "#f472b6",
  hephaestus: "#8a5a3c",
  hermes: "#f4f4f4",
  dionysus: "#7c3aed",
};

/** 参考图中披风与主体配色不同的神明。 */
const CAPE_COLORS: Partial<Record<BotAvatarShape, string>> = {
  ares: "#e11d48",
  hermes: "#ea580c",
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

/* ------------------------------------------------------------------ */
/* 2D 侧面 Q 版希腊众神立绘：站姿骨架、侧面头雕与武器                    */
/* ------------------------------------------------------------------ */

function round(value: number): string {
  const rounded = Math.round(value * 1000) / 1000;
  return Math.abs(rounded) < 1e-9 ? "0" : String(rounded);
}

const HEAD_PATHS: Record<BotAvatarShape, string> = {
  zeus:
    "M-0.22 -0.66 C-0.06 -0.86 0.2 -0.86 0.34 -0.7 C0.4 -0.63 0.42 -0.56 0.45 -0.5 C0.5 -0.43 0.48 -0.39 0.42 -0.39 L0.36 -0.39 C0.36 -0.32 0.32 -0.23 0.24 -0.17 L0.2 -0.13 L0.1 -0.14 C0.02 -0.1 -0.14 -0.12 -0.24 -0.22 C-0.34 -0.34 -0.36 -0.52 -0.22 -0.66 Z",
  hera:
    "M-0.2 -0.64 C-0.04 -0.84 0.22 -0.84 0.35 -0.68 C0.38 -0.62 0.39 -0.57 0.4 -0.52 C0.43 -0.47 0.42 -0.43 0.38 -0.43 L0.33 -0.43 C0.33 -0.34 0.27 -0.24 0.17 -0.18 C0.06 -0.12 -0.1 -0.14 -0.21 -0.24 C-0.31 -0.34 -0.33 -0.52 -0.2 -0.64 Z",
  poseidon:
    "M-0.24 -0.66 C-0.06 -0.86 0.22 -0.86 0.36 -0.68 C0.42 -0.62 0.44 -0.56 0.47 -0.5 C0.53 -0.42 0.5 -0.38 0.44 -0.38 L0.38 -0.38 C0.38 -0.3 0.33 -0.22 0.25 -0.16 L0.18 -0.12 C0.08 -0.08 -0.14 -0.12 -0.26 -0.24 C-0.36 -0.36 -0.36 -0.52 -0.24 -0.66 Z",
  demeter:
    "M-0.18 -0.62 C-0.02 -0.84 0.22 -0.84 0.34 -0.68 C0.38 -0.62 0.38 -0.57 0.39 -0.53 C0.42 -0.48 0.41 -0.44 0.37 -0.44 L0.32 -0.44 C0.34 -0.34 0.3 -0.22 0.18 -0.17 C0.08 -0.13 -0.08 -0.14 -0.2 -0.24 C-0.32 -0.34 -0.32 -0.5 -0.18 -0.62 Z",
  athena:
    "M-0.2 -0.66 C-0.04 -0.85 0.22 -0.85 0.35 -0.68 C0.39 -0.62 0.4 -0.56 0.41 -0.51 C0.44 -0.46 0.43 -0.42 0.38 -0.42 L0.33 -0.42 C0.33 -0.32 0.28 -0.21 0.2 -0.15 L0.14 -0.13 C0.02 -0.1 -0.12 -0.14 -0.22 -0.24 C-0.32 -0.34 -0.34 -0.52 -0.2 -0.66 Z",
  apollo:
    "M-0.19 -0.66 C-0.04 -0.85 0.22 -0.85 0.35 -0.69 C0.39 -0.63 0.4 -0.57 0.41 -0.51 C0.44 -0.46 0.43 -0.42 0.38 -0.42 L0.33 -0.42 C0.33 -0.32 0.28 -0.22 0.19 -0.16 L0.13 -0.14 C0.03 -0.1 -0.12 -0.13 -0.21 -0.23 C-0.31 -0.33 -0.33 -0.52 -0.19 -0.66 Z",
  artemis:
    "M-0.19 -0.64 C-0.04 -0.84 0.22 -0.84 0.34 -0.68 C0.37 -0.63 0.38 -0.58 0.39 -0.53 C0.41 -0.48 0.4 -0.45 0.36 -0.45 L0.32 -0.45 C0.31 -0.34 0.25 -0.22 0.15 -0.15 C0.05 -0.1 -0.1 -0.13 -0.2 -0.23 C-0.3 -0.34 -0.32 -0.52 -0.19 -0.64 Z",
  ares:
    "M-0.24 -0.64 C-0.08 -0.84 0.2 -0.86 0.36 -0.7 C0.42 -0.64 0.43 -0.57 0.46 -0.5 C0.52 -0.43 0.5 -0.39 0.44 -0.39 L0.38 -0.39 C0.38 -0.3 0.34 -0.21 0.26 -0.15 L0.22 -0.11 L0.08 -0.12 C-0.02 -0.08 -0.16 -0.12 -0.26 -0.22 C-0.36 -0.34 -0.36 -0.5 -0.24 -0.64 Z",
  aphrodite:
    "M-0.18 -0.62 C-0.02 -0.84 0.22 -0.84 0.34 -0.68 C0.37 -0.63 0.37 -0.58 0.38 -0.54 C0.4 -0.49 0.39 -0.46 0.35 -0.46 L0.31 -0.46 C0.31 -0.36 0.26 -0.25 0.16 -0.19 C0.06 -0.13 -0.08 -0.14 -0.2 -0.24 C-0.32 -0.34 -0.32 -0.5 -0.18 -0.62 Z",
  hephaestus:
    "M-0.26 -0.64 C-0.08 -0.84 0.22 -0.86 0.36 -0.68 C0.42 -0.62 0.46 -0.55 0.5 -0.47 C0.54 -0.41 0.51 -0.37 0.45 -0.37 L0.4 -0.37 C0.4 -0.28 0.36 -0.2 0.28 -0.15 L0.2 -0.11 C0.08 -0.07 -0.16 -0.12 -0.28 -0.24 C-0.38 -0.36 -0.38 -0.52 -0.26 -0.64 Z",
  hermes:
    "M-0.18 -0.66 C-0.02 -0.85 0.22 -0.84 0.34 -0.68 C0.37 -0.63 0.38 -0.57 0.4 -0.52 C0.43 -0.47 0.42 -0.44 0.37 -0.44 L0.32 -0.44 C0.31 -0.34 0.25 -0.22 0.16 -0.14 L0.11 -0.12 C0.02 -0.1 -0.12 -0.14 -0.22 -0.24 C-0.32 -0.34 -0.32 -0.52 -0.18 -0.66 Z",
  dionysus:
    "M-0.18 -0.62 C-0.02 -0.84 0.22 -0.84 0.34 -0.68 C0.37 -0.63 0.38 -0.58 0.39 -0.53 C0.42 -0.48 0.41 -0.44 0.37 -0.44 L0.32 -0.44 C0.33 -0.34 0.29 -0.22 0.19 -0.16 C0.08 -0.11 -0.08 -0.13 -0.2 -0.23 C-0.32 -0.34 -0.32 -0.5 -0.18 -0.62 Z",
};

const shapePathCache = new Map<BotAvatarShape, string>();

/** 生成神明头部轮廓的 SVG path（按需缓存）。 */
export function botShapePath(shape: BotAvatarShape): string {
  const key = parseAvatarShape(shape) ?? DEFAULT_BOT_AVATAR_SHAPE;
  const cached = shapePathCache.get(key);
  if (cached !== undefined) return cached;
  const path = HEAD_PATHS[key];
  shapePathCache.set(key, path);
  return path;
}

const C = {
  skin: "#ffd9b3",
  skinDark: "#c99366",
  mouth: "#8a4b32",
  brow: "#4a2f22",
  dark: "#2b2530",
  pants: "#43343a",
  bootBack: "#7a4b2a",
  bootFront: "#b07a3c",
  gold: "#f6c445",
  goldDark: "#d99a1e",
  cream: "#fff4dc",
  creamDark: "#d8c39a",
  brown: "#8a5a3c",
  brownDark: "#5f3b24",
  seaFoam: "#e8fbf7",
  seaDark: "#7fb8b1",
  seaHair: "#49b3c4",
  seaHairDark: "#1f7285",
  blonde: "#f0c96a",
  blondeDark: "#bf9536",
  ice: "#c7ddf2",
  iceDark: "#7fa3c4",
  purpleHair: "#8b6cf0",
  purpleHairDark: "#5533b8",
  leaf: "#4ade80",
  leafDark: "#16a34a",
  silver: "#e2e8f0",
  silverDark: "#94a3b8",
  slate: "#cbd5e1",
  slateDark: "#64748b",
  bronze: "#c98a4b",
  bronzeDark: "#8a5a2b",
  teal: "#14b8a6",
  tealDark: "#0f766e",
  sky: "#38bdf8",
  skyDark: "#0284c7",
  red: "#ef4444",
  redDark: "#b91c1c",
  pink: "#fb7185",
  pinkDark: "#e11d48",
  rose: "#f9a8d4",
  roseDark: "#db2777",
  purple: "#a855f7",
  purpleDark: "#7e22ce",
  orange: "#fb923c",
  white: "#ffffff",
  ink: "#1f2937",
} as const;

interface SkinTone {
  fill: string;
  stroke: string;
}

const SKIN_TONES: Record<BotAvatarShape, SkinTone> = {
  zeus: { fill: "#f6d0a8", stroke: "#c9976b" },
  hera: { fill: "#ffe0c2", stroke: "#d3a27c" },
  poseidon: { fill: "#efc59d", stroke: "#c08f65" },
  demeter: { fill: "#f8d2aa", stroke: "#c9996d" },
  athena: { fill: "#f2d2ad", stroke: "#c69a72" },
  apollo: { fill: "#fbd6a8", stroke: "#d1a06e" },
  artemis: { fill: "#ffe0c4", stroke: "#d3a27c" },
  ares: { fill: "#e8b98c", stroke: "#b8855c" },
  aphrodite: { fill: "#ffe3c9", stroke: "#d6a886" },
  hephaestus: { fill: "#e3b488", stroke: "#b27f57" },
  hermes: { fill: "#fad4ad", stroke: "#cfa078" },
  dionysus: { fill: "#f9d7b6", stroke: "#cfa07d" },
};

type FaceMood = "normal" | "alert" | "paused";

const TORSO_D =
  "M-0.22 -0.16 C-0.28 0 -0.26 0.16 -0.22 0.3 L0.22 0.3 C0.3 0.16 0.32 0 0.24 -0.16 C0.1 -0.24 -0.1 -0.24 -0.22 -0.16 Z";
const SKIRT_D =
  "M-0.24 0.3 L-0.31 0.5 L-0.19 0.45 L-0.12 0.55 L0 0.46 L0.12 0.55 L0.19 0.45 L0.31 0.5 L0.24 0.3 Z";
const CAPE_D =
  "M-0.16 -0.16 C-0.44 -0.1 -0.62 0.2 -0.68 0.6 C-0.5 0.48 -0.36 0.44 -0.2 0.46 C-0.22 0.24 -0.18 0.04 -0.1 -0.1 Z";

function SideLegs({ wingedSandals = false }: { wingedSandals?: boolean }) {
  return (
    <>
      <g className="bot-char-leg bot-char-leg-back">
        <path
          d="M-0.08 0.22 L-0.16 0.54 L-0.22 0.84"
          fill="none"
          stroke={C.dark}
          strokeWidth="0.19"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path
          d="M-0.08 0.22 L-0.16 0.54 L-0.22 0.84"
          fill="none"
          stroke={C.pants}
          strokeWidth="0.15"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path
          d="M-0.32 0.82 L-0.08 0.82 L0 0.9 L-0.34 0.92 Z"
          fill={C.bootBack}
          stroke={C.dark}
          strokeWidth="0.03"
          strokeLinejoin="round"
        />
        <circle cx="-0.16" cy="0.54" r="0.045" fill={C.gold} stroke={C.goldDark} strokeWidth="0.02" />
        {wingedSandals ? (
          <path
            d="M-0.28 0.8 C-0.42 0.76 -0.46 0.68 -0.4 0.66 C-0.34 0.64 -0.28 0.72 -0.26 0.78 Z"
            fill={C.white}
            stroke={C.slate}
            strokeWidth="0.02"
          />
        ) : null}
      </g>
      <g className="bot-char-leg bot-char-leg-front">
        <path
          d="M0.08 0.22 L0.16 0.54 L0.22 0.84"
          fill="none"
          stroke={C.dark}
          strokeWidth="0.19"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path
          d="M0.08 0.22 L0.16 0.54 L0.22 0.84"
          fill="none"
          stroke={C.pants}
          strokeWidth="0.15"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path
          d="M0.08 0.82 L0.32 0.82 L0.42 0.9 L0.06 0.92 Z"
          fill={C.bootFront}
          stroke={C.dark}
          strokeWidth="0.03"
          strokeLinejoin="round"
        />
        <circle cx="0.16" cy="0.54" r="0.045" fill={C.gold} stroke={C.goldDark} strokeWidth="0.02" />
        {wingedSandals ? (
          <path
            d="M0.32 0.8 C0.46 0.76 0.5 0.68 0.44 0.66 C0.38 0.64 0.32 0.72 0.3 0.78 Z"
            fill={C.white}
            stroke={C.slate}
            strokeWidth="0.02"
          />
        ) : null}
      </g>
    </>
  );
}

function SideBody({
  wingedSandals = false,
  shield,
  skin = SKIN_TONES.zeus,
  capeColor,
}: {
  wingedSandals?: boolean;
  shield?: ReactNode;
  skin?: SkinTone;
  capeColor?: string;
}) {
  return (
    <>
      <g className="bot-char-cape">
        <path
          d={CAPE_D}
          fill={capeColor ?? "currentColor"}
          opacity="0.72"
          stroke={C.dark}
          strokeWidth="0.03"
          strokeLinejoin="round"
        />
        <path
          d="M-0.6 0.48 C-0.46 0.4 -0.34 0.37 -0.22 0.38"
          fill="none"
          stroke={C.gold}
          strokeWidth="0.028"
          strokeLinecap="round"
        />
      </g>
      <g className="bot-char-arm-back">
        <path
          d="M-0.14 -0.08 C-0.28 0.02 -0.34 0.14 -0.32 0.24"
          fill="none"
          stroke={C.dark}
          strokeWidth="0.14"
          strokeLinecap="round"
        />
        <path
          d="M-0.14 -0.08 C-0.28 0.02 -0.34 0.14 -0.32 0.24"
          fill="none"
          stroke={skin.fill}
          strokeWidth="0.1"
          strokeLinecap="round"
        />
        <circle cx="-0.32" cy="0.26" r="0.055" fill={skin.fill} stroke={skin.stroke} strokeWidth="0.02" />
      </g>
      {shield}
      <SideLegs wingedSandals={wingedSandals} />
      <g className="bot-char-torso">
        <path className="bot-god-tunic" d={TORSO_D} />
        <path className="bot-god-tunic" d={SKIRT_D} />
        <path
          d="M-0.16 -0.1 Q0.04 0.02 0.24 -0.04"
          fill="none"
          stroke={C.gold}
          strokeWidth="0.04"
          strokeLinecap="round"
        />
        <path
          d="M-0.24 0.29 L0.24 0.29"
          fill="none"
          stroke={C.gold}
          strokeWidth="0.055"
          strokeLinecap="round"
        />
        <path
          d="M-0.3 0.5 L-0.19 0.45 M0.3 0.5 L0.19 0.45"
          fill="none"
          stroke={C.goldDark}
          strokeWidth="0.025"
          strokeLinecap="round"
        />
        <path
          d="M0.02 -0.2 C0.16 -0.24 0.3 -0.16 0.32 -0.04 C0.2 -0.02 0.08 -0.08 0.02 -0.2 Z"
          fill={C.gold}
          stroke={C.goldDark}
          strokeWidth="0.025"
          strokeLinejoin="round"
        />
      </g>
      <g className="bot-char-arm-front">
        <path
          d="M0.14 -0.1 L0.3 0.03 L0.42 0.1"
          fill="none"
          stroke={C.dark}
          strokeWidth="0.15"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path
          d="M0.14 -0.1 L0.3 0.03 L0.42 0.1"
          fill="none"
          stroke="currentColor"
          strokeWidth="0.115"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path
          d="M0.3 0.03 L0.42 0.1"
          fill="none"
          stroke={C.bronze}
          strokeWidth="0.1"
          strokeLinecap="round"
        />
        <circle cx="0.42" cy="0.12" r="0.062" fill={skin.fill} stroke={skin.stroke} strokeWidth="0.02" />
      </g>
    </>
  );
}

interface FaceSpec {
  iris: string;
  eyeRx: number;
  eyeRy: number;
  browY: number;
  browArch: number;
  browSlant: number;
  browColor: string;
  browWidth: number;
  mouth: string;
  mouthColor: string;
  mouthWidth: number;
  lashes?: boolean;
  blush?: number;
  extra?: "scar" | "soot" | "flush" | "age";
}

const FACE_SPECS: Record<BotAvatarShape, FaceSpec> = {
  zeus: {
    iris: "#3b82f6",
    eyeRx: 0.075,
    eyeRy: 0.078,
    browY: -0.675,
    browArch: 0.015,
    browSlant: 0.012,
    browColor: "#d8c9ad",
    browWidth: 0.055,
    mouth: "M0.2 -0.3 Q0.27 -0.31 0.34 -0.33",
    mouthColor: "#7a4b32",
    mouthWidth: 0.035,
    blush: 0.22,
    extra: "age",
  },
  hera: {
    iris: "#8b5cf6",
    eyeRx: 0.082,
    eyeRy: 0.094,
    browY: -0.675,
    browArch: 0.04,
    browSlant: -0.012,
    browColor: "#5f3b24",
    browWidth: 0.026,
    mouth: "M0.22 -0.3 Q0.27 -0.25 0.32 -0.3",
    mouthColor: "#a8495f",
    mouthWidth: 0.036,
    lashes: true,
    blush: 0.42,
  },
  poseidon: {
    iris: "#0d9488",
    eyeRx: 0.074,
    eyeRy: 0.078,
    browY: -0.67,
    browArch: 0.01,
    browSlant: 0.012,
    browColor: "#cfe3df",
    browWidth: 0.05,
    mouth: "M0.2 -0.3 Q0.27 -0.29 0.33 -0.32",
    mouthColor: "#7a4b32",
    mouthWidth: 0.035,
    blush: 0.2,
    extra: "age",
  },
  demeter: {
    iris: "#65a30d",
    eyeRx: 0.082,
    eyeRy: 0.094,
    browY: -0.67,
    browArch: 0.035,
    browSlant: -0.01,
    browColor: "#7a4b2a",
    browWidth: 0.026,
    mouth: "M0.21 -0.3 Q0.27 -0.24 0.33 -0.29",
    mouthColor: "#a8495f",
    mouthWidth: 0.036,
    lashes: true,
    blush: 0.42,
  },
  athena: {
    iris: "#64748b",
    eyeRx: 0.08,
    eyeRy: 0.09,
    browY: -0.67,
    browArch: 0.022,
    browSlant: 0,
    browColor: "#3f2f24",
    browWidth: 0.03,
    mouth: "M0.22 -0.3 L0.32 -0.31",
    mouthColor: "#8a4b32",
    mouthWidth: 0.034,
    lashes: true,
    blush: 0.28,
  },
  apollo: {
    iris: "#eab308",
    eyeRx: 0.084,
    eyeRy: 0.096,
    browY: -0.68,
    browArch: 0.035,
    browSlant: -0.008,
    browColor: "#a86f14",
    browWidth: 0.03,
    mouth: "M0.21 -0.3 Q0.27 -0.25 0.34 -0.31",
    mouthColor: "#8a4b32",
    mouthWidth: 0.034,
    blush: 0.3,
  },
  artemis: {
    iris: "#94a3b8",
    eyeRx: 0.08,
    eyeRy: 0.09,
    browY: -0.67,
    browArch: 0.02,
    browSlant: 0,
    browColor: "#5b6470",
    browWidth: 0.026,
    mouth: "M0.22 -0.3 L0.32 -0.31",
    mouthColor: "#a8495f",
    mouthWidth: 0.032,
    lashes: true,
    blush: 0.32,
  },
  ares: {
    iris: "#dc2626",
    eyeRx: 0.076,
    eyeRy: 0.074,
    browY: -0.685,
    browArch: 0.006,
    browSlant: 0.04,
    browColor: "#3b2a22",
    browWidth: 0.055,
    mouth: "M0.21 -0.27 Q0.27 -0.31 0.34 -0.27",
    mouthColor: "#6f3b2a",
    mouthWidth: 0.04,
    blush: 0.18,
    extra: "scar",
  },
  aphrodite: {
    iris: "#ec4899",
    eyeRx: 0.084,
    eyeRy: 0.098,
    browY: -0.68,
    browArch: 0.04,
    browSlant: -0.012,
    browColor: "#7e3f5a",
    browWidth: 0.024,
    mouth: "M0.22 -0.3 Q0.27 -0.245 0.32 -0.3",
    mouthColor: "#c2415f",
    mouthWidth: 0.038,
    lashes: true,
    blush: 0.45,
  },
  hephaestus: {
    iris: "#b45309",
    eyeRx: 0.074,
    eyeRy: 0.078,
    browY: -0.665,
    browArch: 0.018,
    browSlant: 0.006,
    browColor: "#5f3b24",
    browWidth: 0.06,
    mouth: "M0.21 -0.29 Q0.27 -0.25 0.33 -0.29",
    mouthColor: "#7a4b32",
    mouthWidth: 0.035,
    blush: 0.2,
    extra: "soot",
  },
  hermes: {
    iris: "#06b6d4",
    eyeRx: 0.084,
    eyeRy: 0.094,
    browY: -0.69,
    browArch: 0.045,
    browSlant: -0.015,
    browColor: "#5f3b24",
    browWidth: 0.028,
    mouth: "M0.2 -0.29 Q0.27 -0.25 0.34 -0.32",
    mouthColor: "#8a4b32",
    mouthWidth: 0.034,
    blush: 0.32,
  },
  dionysus: {
    iris: "#9333ea",
    eyeRx: 0.08,
    eyeRy: 0.086,
    browY: -0.665,
    browArch: 0.03,
    browSlant: -0.005,
    browColor: "#6b4a2f",
    browWidth: 0.03,
    mouth: "M0.21 -0.29 Q0.27 -0.23 0.33 -0.29",
    mouthColor: "#8a4b32",
    mouthWidth: 0.034,
    blush: 0.4,
    extra: "flush",
  },
};

function GodFace({ god, mood }: { god: BotAvatarShape; mood: FaceMood }) {
  const spec = FACE_SPECS[god];
  const alert = mood === "alert";
  const paused = mood === "paused";
  const farX = 0.02;
  const nearX = 0.235;
  const eyeY = -0.55;
  const farScale = 0.88;
  const browY = alert ? spec.browY - 0.012 : spec.browY;
  const browArch = alert ? spec.browArch + 0.008 : spec.browArch;
  const farBrow = `M${round(-0.09)} ${round(browY - spec.browSlant)} Q${round(0.01)} ${round(browY - browArch)} ${round(0.11)} ${round(browY + spec.browSlant)}`;
  const nearBrow = `M${round(0.15)} ${round(browY + spec.browSlant)} Q${round(0.25)} ${round(browY - browArch)} ${round(0.37)} ${round(browY - spec.browSlant)}`;
  const eyeBoost = alert ? 1.12 : 1;
  const eyes = [
    { x: farX, scale: farScale, shift: 0.008, key: "far" },
    { x: nearX, scale: 1, shift: 0.012, key: "near" },
  ] as const;
  return (
    <g className="bot-avatar-face">
      {spec.extra === "scar" ? (
        <path
          className="bot-god-scar"
          d="M0.28 -0.43 L0.35 -0.5 M0.3 -0.46 L0.33 -0.44"
          fill="none"
          stroke="#a14a32"
          strokeWidth="0.018"
          strokeLinecap="round"
        />
      ) : null}
      {spec.extra === "soot" ? (
        <ellipse
          className="bot-god-soot"
          cx="0.3"
          cy="-0.36"
          rx="0.05"
          ry="0.025"
          transform="rotate(-20 0.3 -0.36)"
          fill="#5b4636"
          opacity="0.35"
        />
      ) : null}
      {spec.extra === "flush" ? (
        <ellipse
          className="bot-god-flush"
          cx="0.29"
          cy="-0.33"
          rx="0.05"
          ry="0.03"
          fill="#e88a9a"
          opacity="0.35"
        />
      ) : null}
      {spec.extra === "age" ? (
        <path
          className="bot-god-age"
          d="M-0.06 -0.56 L-0.1 -0.55 M-0.05 -0.53 L-0.09 -0.51"
          fill="none"
          stroke={spec.browColor}
          strokeWidth="0.016"
          strokeLinecap="round"
          opacity="0.55"
        />
      ) : null}
      <ellipse
        className="bot-god-blush"
        cx="0.3"
        cy="-0.34"
        rx="0.055"
        ry="0.032"
        fill="#ff8fab"
        opacity={spec.blush ?? 0.28}
      />
      {paused ? (
        <g className="bot-avatar-lids">
          <path
            className="bot-avatar-lid"
            d={`M${round(farX - 0.065)} ${eyeY} Q${round(farX)} ${round(eyeY + 0.065)} ${round(farX + 0.065)} ${eyeY}`}
            fill="none"
            stroke={spec.browColor}
            strokeWidth="0.028"
            strokeLinecap="round"
          />
          <path
            className="bot-avatar-lid"
            d={`M${round(nearX - 0.075)} ${eyeY} Q${round(nearX)} ${round(eyeY + 0.075)} ${round(nearX + 0.075)} ${eyeY}`}
            fill="none"
            stroke={spec.browColor}
            strokeWidth="0.03"
            strokeLinecap="round"
          />
        </g>
      ) : (
        <g className="bot-avatar-eyes-blink">
          {eyes.map(({ x, scale, shift, key }) => {
            const rx = spec.eyeRx * scale;
            const ry = spec.eyeRy * scale * eyeBoost;
            const irisRx = rx * 0.62;
            const irisRy = ry * 0.72;
            const pupilRx = rx * 0.28;
            const pupilRy = ry * 0.36;
            const irisCx = x + shift;
            const irisCy = eyeY + (alert ? -0.022 : 0.004);
            return (
              <g key={key}>
                <ellipse
                  className="bot-avatar-eye"
                  cx={round(x)}
                  cy={round(eyeY)}
                  rx={round(rx)}
                  ry={round(ry)}
                  fill="#ffffff"
                  stroke="#3b2a22"
                  strokeWidth="0.018"
                />
                <ellipse
                  className="bot-avatar-iris"
                  cx={round(irisCx)}
                  cy={round(irisCy)}
                  rx={round(irisRx)}
                  ry={round(irisRy)}
                  fill={spec.iris}
                />
                <ellipse
                  className="bot-avatar-pupil"
                  cx={round(irisCx)}
                  cy={round(irisCy)}
                  rx={round(pupilRx)}
                  ry={round(pupilRy)}
                />
                <circle
                  className="bot-avatar-shine"
                  cx={round(irisCx - irisRx * 0.35)}
                  cy={round(irisCy - irisRy * 0.35)}
                  r={round(rx * 0.16)}
                  fill="#ffffff"
                />
              </g>
            );
          })}
          {spec.lashes ? (
            <>
              <path
                className="bot-avatar-lash"
                d={`M${round(nearX + spec.eyeRx * 0.75)} ${round(eyeY - 0.04)} L${round(nearX + spec.eyeRx + 0.045)} ${round(eyeY - 0.075)}`}
                fill="none"
                stroke={spec.browColor}
                strokeWidth="0.022"
                strokeLinecap="round"
              />
              <path
                className="bot-avatar-lash"
                d={`M${round(farX - spec.eyeRx * farScale * 0.75)} ${round(eyeY - 0.04)} L${round(farX - spec.eyeRx * farScale - 0.03)} ${round(eyeY - 0.07)}`}
                fill="none"
                stroke={spec.browColor}
                strokeWidth="0.02"
                strokeLinecap="round"
              />
            </>
          ) : null}
        </g>
      )}
      <path
        d={farBrow}
        fill="none"
        stroke={spec.browColor}
        strokeWidth={alert ? round(spec.browWidth + 0.006) : spec.browWidth}
        strokeLinecap="round"
      />
      <path
        d={nearBrow}
        fill="none"
        stroke={spec.browColor}
        strokeWidth={alert ? round(spec.browWidth + 0.006) : spec.browWidth}
        strokeLinecap="round"
      />
      {alert ? (
        <ellipse
          className="bot-avatar-mouth-open"
          cx="0.26"
          cy="-0.29"
          rx="0.032"
          ry="0.04"
          style={{ fill: spec.mouthColor }}
        />
      ) : (
        <path
          className="bot-avatar-mouth"
          d={paused ? "M0.21 -0.29 Q0.26 -0.27 0.31 -0.3" : spec.mouth}
          fill="none"
          stroke={spec.mouthColor}
          strokeWidth={spec.mouthWidth}
          strokeLinecap="round"
        />
      )}
    </g>
  );
}

function SideHead({ god, mood }: { god: BotAvatarShape; mood: FaceMood }) {
  const tone = SKIN_TONES[god];
  const face = <GodFace god={god} mood={mood} />;
  const neck = (
    <rect
      x="-0.02"
      y="-0.24"
      width="0.16"
      height="0.18"
      rx="0.05"
      fill={tone.fill}
      stroke={tone.stroke}
      strokeWidth="0.02"
    />
  );
  const head = (
    <path
      className="bot-avatar-shape"
      d={botShapePath(god)}
      fillRule="evenodd"
      style={{ fill: tone.fill, stroke: tone.stroke }}
    />
  );
  switch (god) {
    case "zeus":
      return (
        <g className="bot-char-head">
          {neck}
          <path
            d="M0.26 -0.84 C0.14 -0.98 -0.1 -0.98 -0.24 -0.9 C-0.4 -0.92 -0.52 -0.8 -0.5 -0.66 C-0.62 -0.58 -0.62 -0.42 -0.5 -0.34 C-0.56 -0.22 -0.46 -0.1 -0.32 -0.14 C-0.34 -0.34 -0.22 -0.54 -0.04 -0.66 C0.04 -0.76 0.14 -0.82 0.26 -0.84 Z"
            fill={C.cream}
            stroke={C.creamDark}
            strokeWidth="0.03"
            strokeLinejoin="round"
          />
          {head}
          <path
            d="M0.18 -0.3 C0.28 -0.22 0.38 -0.2 0.46 -0.24 C0.48 -0.06 0.38 0.1 0.24 0.18 C0.14 0.24 0 0.2 -0.08 0.12 C-0.2 0.1 -0.28 0 -0.28 -0.12 C-0.1 -0.06 0.06 -0.14 0.18 -0.3 Z"
            fill={C.cream}
            stroke={C.creamDark}
            strokeWidth="0.03"
          />
          <path
            d="M0.1 -0.82 C0.28 -0.86 0.4 -0.72 0.38 -0.58 C0.3 -0.68 0.18 -0.7 0.08 -0.66 Z"
            fill={C.cream}
            stroke={C.creamDark}
            strokeWidth="0.03"
          />
          <path
            d="M-0.24 -0.68 Q0.04 -0.78 0.36 -0.66"
            fill="none"
            stroke={C.gold}
            strokeWidth="0.045"
            strokeLinecap="round"
          />
          <ellipse cx="-0.26" cy="-0.68" rx="0.075" ry="0.035" transform="rotate(-40 -0.26 -0.68)" fill={C.gold} stroke={C.goldDark} strokeWidth="0.02" />
          <ellipse cx="-0.14" cy="-0.76" rx="0.075" ry="0.035" transform="rotate(-22 -0.14 -0.76)" fill={C.gold} stroke={C.goldDark} strokeWidth="0.02" />
          <ellipse cx="0" cy="-0.8" rx="0.075" ry="0.035" transform="rotate(-4 0 -0.8)" fill={C.gold} stroke={C.goldDark} strokeWidth="0.02" />
          <ellipse cx="0.14" cy="-0.78" rx="0.075" ry="0.035" transform="rotate(16 0.14 -0.78)" fill={C.gold} stroke={C.goldDark} strokeWidth="0.02" />
          <ellipse cx="0.27" cy="-0.72" rx="0.075" ry="0.035" transform="rotate(36 0.27 -0.72)" fill={C.gold} stroke={C.goldDark} strokeWidth="0.02" />
          <path
            className="bot-god-mustache"
            d="M0.18 -0.34 C0.25 -0.38 0.34 -0.37 0.41 -0.31 C0.34 -0.31 0.28 -0.29 0.21 -0.27 Z"
            fill={C.cream}
            stroke={C.creamDark}
            strokeWidth="0.02"
          />
          {face}
        </g>
      );
    case "hera":
      return (
        <g className="bot-char-head">
          {neck}
          <path
            d="M0.16 -0.86 C-0.08 -0.94 -0.34 -0.82 -0.4 -0.56 C-0.46 -0.34 -0.42 -0.08 -0.5 0.14 C-0.34 0.06 -0.28 -0.08 -0.26 -0.24 C-0.24 -0.42 -0.2 -0.56 -0.06 -0.64 C0.02 -0.72 0.08 -0.78 0.16 -0.86 Z"
            fill={C.brown}
            stroke={C.brownDark}
            strokeWidth="0.03"
            strokeLinejoin="round"
          />
          {head}
          <path
            d="M0.04 -0.82 C0.24 -0.84 0.38 -0.72 0.36 -0.58 C0.28 -0.68 0.16 -0.7 0.04 -0.66 Z"
            fill={C.brown}
            stroke={C.brownDark}
            strokeWidth="0.03"
          />
          <path
            d="M-0.14 -0.82 L-0.08 -0.98 L0.04 -0.88 L0.16 -1 L0.22 -0.82 Z"
            fill={C.gold}
            stroke={C.goldDark}
            strokeWidth="0.025"
            strokeLinejoin="round"
          />
          <path
            d="M0.04 -0.94 L0.09 -0.87 L0.04 -0.8 L-0.01 -0.87 Z"
            fill={C.leaf}
            stroke={C.leafDark}
            strokeWidth="0.015"
          />
          <circle cx="0" cy="-0.34" r="0.03" fill={C.gold} stroke={C.goldDark} strokeWidth="0.015" />
          {face}
        </g>
      );
    case "poseidon":
      return (
        <g className="bot-char-head">
          {neck}
          <path
            d="M0.26 -0.84 C0.14 -0.98 -0.08 -0.98 -0.22 -0.9 C-0.36 -0.92 -0.48 -0.82 -0.48 -0.68 C-0.58 -0.62 -0.6 -0.48 -0.5 -0.4 C-0.56 -0.28 -0.48 -0.16 -0.34 -0.16 C-0.34 -0.34 -0.22 -0.52 -0.04 -0.64 C0.04 -0.74 0.14 -0.8 0.26 -0.84 Z"
            fill={C.seaHair}
            stroke={C.seaHairDark}
            strokeWidth="0.03"
            strokeLinejoin="round"
          />
          <path
            d="M-0.38 -0.6 C-0.52 -0.48 -0.54 -0.3 -0.44 -0.14 C-0.38 -0.28 -0.32 -0.42 -0.28 -0.56 Z"
            fill={C.seaHair}
            stroke={C.seaHairDark}
            strokeWidth="0.03"
          />
          {head}
          <path
            d="M0.18 -0.3 C0.28 -0.22 0.38 -0.2 0.46 -0.24 C0.48 -0.08 0.42 0.08 0.3 0.18 C0.2 0.26 0.04 0.22 -0.06 0.14 C-0.18 0.12 -0.26 0.02 -0.28 -0.1 C-0.1 -0.06 0.06 -0.14 0.18 -0.3 Z"
            fill={C.seaHair}
            stroke={C.seaHairDark}
            strokeWidth="0.03"
          />
          <path
            d="M0.1 -0.82 C0.28 -0.86 0.4 -0.72 0.38 -0.58 C0.3 -0.68 0.18 -0.7 0.08 -0.66 Z"
            fill={C.seaHair}
            stroke={C.seaHairDark}
            strokeWidth="0.03"
          />
          <path
            d="M-0.24 -0.7 Q0.04 -0.8 0.34 -0.68"
            fill="none"
            stroke={C.gold}
            strokeWidth="0.04"
            strokeLinecap="round"
          />
          <path
            className="bot-god-mustache"
            d="M0.18 -0.34 C0.25 -0.38 0.34 -0.37 0.41 -0.31 C0.34 -0.31 0.28 -0.29 0.21 -0.27 Z"
            fill={C.seaHair}
            stroke={C.seaHairDark}
            strokeWidth="0.02"
          />
          {face}
        </g>
      );
    case "demeter":
      return (
        <g className="bot-char-head">
          {neck}
          <path
            d="M0.14 -0.86 C-0.1 -0.94 -0.36 -0.82 -0.42 -0.54 C-0.48 -0.32 -0.46 -0.06 -0.56 0.16 C-0.4 0.06 -0.3 -0.08 -0.28 -0.26 C-0.26 -0.44 -0.2 -0.56 -0.06 -0.64 C0.02 -0.72 0.08 -0.78 0.14 -0.86 Z"
            fill={C.blonde}
            stroke={C.blondeDark}
            strokeWidth="0.03"
            strokeLinejoin="round"
          />
          {head}
          <path
            d="M0.04 -0.82 C0.24 -0.84 0.38 -0.72 0.36 -0.58 C0.28 -0.68 0.16 -0.7 0.04 -0.66 Z"
            fill={C.blonde}
            stroke={C.blondeDark}
            strokeWidth="0.03"
          />
          <circle cx="-0.34" cy="-0.34" r="0.065" fill={C.blonde} stroke={C.blondeDark} strokeWidth="0.025" />
          <circle cx="-0.42" cy="-0.2" r="0.06" fill={C.blonde} stroke={C.blondeDark} strokeWidth="0.025" />
          <circle cx="-0.48" cy="-0.06" r="0.055" fill={C.blonde} stroke={C.blondeDark} strokeWidth="0.025" />
          <path
            d="M-0.2 -0.76 C-0.06 -0.92 0.16 -0.94 0.32 -0.82 C0.16 -0.82 0.04 -0.76 -0.04 -0.66 C-0.1 -0.72 -0.14 -0.76 -0.2 -0.76 Z"
            fill={C.leaf}
            stroke={C.leafDark}
            strokeWidth="0.025"
          />
          <ellipse cx="-0.04" cy="-0.88" rx="0.045" ry="0.08" transform="rotate(-28 -0.04 -0.88)" fill={C.gold} stroke={C.goldDark} strokeWidth="0.02" />
          <ellipse cx="0.14" cy="-0.88" rx="0.045" ry="0.08" transform="rotate(28 0.14 -0.88)" fill={C.gold} stroke={C.goldDark} strokeWidth="0.02" />
          <g transform="translate(-0.17 -0.8)">
            <circle cx="0" cy="-0.035" r="0.028" fill={C.red} stroke={C.redDark} strokeWidth="0.012" />
            <circle cx="0.034" cy="0" r="0.028" fill={C.red} stroke={C.redDark} strokeWidth="0.012" />
            <circle cx="0" cy="0.035" r="0.028" fill={C.red} stroke={C.redDark} strokeWidth="0.012" />
            <circle cx="-0.034" cy="0" r="0.028" fill={C.red} stroke={C.redDark} strokeWidth="0.012" />
            <circle cx="0" cy="0" r="0.022" fill={C.gold} />
          </g>
          {face}
        </g>
      );
    case "athena":
      return (
        <g className="bot-char-head">
          {neck}
          <path
            d="M-0.24 -0.6 C-0.4 -0.48 -0.42 -0.26 -0.3 -0.14 C-0.24 -0.28 -0.2 -0.42 -0.16 -0.54 Z"
            fill={C.brown}
            stroke={C.brownDark}
            strokeWidth="0.03"
          />
          {head}
          <g className="bot-god-crest">
            <path
              d="M0.06 -0.9 C-0.02 -1.08 -0.42 -1.08 -0.62 -0.88 C-0.42 -0.92 -0.24 -0.88 -0.12 -0.76 C-0.06 -0.84 0 -0.88 0.06 -0.9 Z"
              fill={C.gold}
              stroke={C.goldDark}
              strokeWidth="0.03"
            />
          </g>
          <path
            d="M-0.3 -0.5 C-0.32 -0.8 0 -0.96 0.26 -0.82 C0.36 -0.76 0.4 -0.66 0.38 -0.58 C0.24 -0.68 0.08 -0.68 -0.06 -0.6 L-0.08 -0.34 L-0.24 -0.36 Z"
            fill={C.gold}
            stroke={C.goldDark}
            strokeWidth="0.03"
            strokeLinejoin="round"
          />
          <path d="M-0.06 -0.6 Q0.12 -0.7 0.36 -0.6" fill="none" stroke={C.goldDark} strokeWidth="0.028" strokeLinecap="round" />
          {face}
        </g>
      );
    case "apollo":
      return (
        <g className="bot-char-head">
          {neck}
          <g className="bot-god-crown">
            {[-150, -120, -90, -60, -30].map((angle) => (
              <path
                key={angle}
                d="M-0.065 -0.76 L0 -1.09 L0.065 -0.76 Z"
                fill="#fde68a"
                stroke={C.goldDark}
                strokeWidth="0.025"
                transform={`rotate(${angle} 0 -0.42)`}
              />
            ))}
          </g>
          <path
            d="M0.26 -0.84 C0.14 -0.98 -0.1 -0.98 -0.24 -0.9 C-0.4 -0.92 -0.52 -0.8 -0.5 -0.66 C-0.62 -0.58 -0.62 -0.42 -0.5 -0.34 C-0.56 -0.22 -0.46 -0.1 -0.32 -0.14 C-0.34 -0.34 -0.22 -0.54 -0.04 -0.66 C0.04 -0.76 0.14 -0.82 0.26 -0.84 Z"
            fill={C.gold}
            stroke={C.goldDark}
            strokeWidth="0.03"
            strokeLinejoin="round"
          />
          {head}
          <path
            d="M0.1 -0.82 C0.28 -0.86 0.4 -0.72 0.38 -0.58 C0.3 -0.68 0.18 -0.7 0.08 -0.66 Z"
            fill={C.gold}
            stroke={C.goldDark}
            strokeWidth="0.03"
          />
          <ellipse cx="-0.28" cy="-0.64" rx="0.075" ry="0.035" transform="rotate(-40 -0.28 -0.64)" fill={C.gold} stroke={C.goldDark} strokeWidth="0.02" />
          <ellipse cx="-0.14" cy="-0.74" rx="0.075" ry="0.035" transform="rotate(-20 -0.14 -0.74)" fill={C.gold} stroke={C.goldDark} strokeWidth="0.02" />
          <ellipse cx="0.02" cy="-0.8" rx="0.075" ry="0.035" transform="rotate(-5 0.02 -0.8)" fill={C.gold} stroke={C.goldDark} strokeWidth="0.02" />
          {face}
        </g>
      );
    case "artemis":
      return (
        <g className="bot-char-head">
          {neck}
          <path
            d="M0.12 -0.84 C-0.08 -0.94 -0.34 -0.86 -0.4 -0.64 C-0.44 -0.5 -0.4 -0.34 -0.32 -0.24 C-0.26 -0.36 -0.2 -0.48 -0.12 -0.58 C-0.04 -0.68 0.04 -0.76 0.12 -0.84 Z"
            fill={C.ice}
            stroke={C.iceDark}
            strokeWidth="0.03"
            strokeLinejoin="round"
          />
          <circle cx="-0.4" cy="-0.56" r="0.13" fill={C.ice} stroke={C.iceDark} strokeWidth="0.03" />
          {head}
          <path
            d="M0.04 -0.82 C0.24 -0.84 0.38 -0.72 0.36 -0.58 C0.28 -0.68 0.16 -0.7 0.04 -0.66 Z"
            fill={C.ice}
            stroke={C.iceDark}
            strokeWidth="0.03"
          />
          <g transform="translate(0.02 -0.84) rotate(-20)">
            <path
              d="M0.08 -0.16 A0.2 0.2 0 1 0 0.08 0.16 A0.14 0.14 0 1 1 0.08 -0.16 Z"
              fill={C.silver}
              stroke={C.silverDark}
              strokeWidth="0.025"
            />
          </g>
          {face}
        </g>
      );
    case "ares":
      return (
        <g className="bot-char-head">
          {neck}
          <path
            d="M-0.24 -0.6 C-0.4 -0.48 -0.42 -0.26 -0.3 -0.14 C-0.24 -0.28 -0.2 -0.42 -0.16 -0.54 Z"
            fill={C.brown}
            stroke={C.brownDark}
            strokeWidth="0.03"
          />
          {head}
          <g className="bot-god-crest">
            <path
              d="M0.02 -0.9 C-0.08 -1.06 -0.42 -1.04 -0.58 -0.84 C-0.4 -0.9 -0.22 -0.86 -0.12 -0.76 C-0.06 -0.84 -0.02 -0.88 0.02 -0.9 Z"
              fill={C.red}
              stroke={C.redDark}
              strokeWidth="0.03"
            />
          </g>
          <path
            d="M-0.3 -0.5 C-0.32 -0.8 0 -0.96 0.26 -0.82 C0.36 -0.76 0.4 -0.66 0.38 -0.58 C0.24 -0.68 0.08 -0.68 -0.06 -0.6 L-0.08 -0.34 L-0.24 -0.36 Z"
            fill={C.bronze}
            stroke={C.bronzeDark}
            strokeWidth="0.03"
            strokeLinejoin="round"
          />
          <path d="M-0.06 -0.6 Q0.12 -0.7 0.36 -0.6" fill="none" stroke={C.gold} strokeWidth="0.028" strokeLinecap="round" />
          {face}
        </g>
      );
    case "aphrodite":
      return (
        <g className="bot-char-head">
          {neck}
          <path
            d="M0.14 -0.86 C-0.1 -0.94 -0.38 -0.82 -0.44 -0.54 C-0.5 -0.32 -0.44 -0.08 -0.54 0.16 C-0.38 0.06 -0.3 -0.08 -0.28 -0.26 C-0.26 -0.44 -0.2 -0.56 -0.04 -0.64 C0.02 -0.72 0.08 -0.78 0.14 -0.86 Z"
            fill={C.rose}
            stroke={C.roseDark}
            strokeWidth="0.03"
            strokeLinejoin="round"
          />
          {head}
          <path
            d="M0.04 -0.82 C0.24 -0.84 0.38 -0.72 0.36 -0.58 C0.28 -0.68 0.16 -0.7 0.04 -0.66 Z"
            fill={C.rose}
            stroke={C.roseDark}
            strokeWidth="0.03"
          />
          <path
            d="M-0.12 -0.82 Q0.08 -0.9 0.3 -0.78"
            fill="none"
            stroke={C.gold}
            strokeWidth="0.05"
            strokeLinecap="round"
          />
          <path
            d="M0.06 -0.88 C0.01 -0.95 -0.07 -0.91 -0.03 -0.85 L0.06 -0.78 L0.15 -0.85 C0.19 -0.91 0.11 -0.95 0.06 -0.88 Z"
            fill={C.pink}
            stroke={C.pinkDark}
            strokeWidth="0.018"
          />
          <circle cx="0" cy="-0.34" r="0.03" fill={C.gold} stroke={C.goldDark} strokeWidth="0.015" />
          {face}
        </g>
      );
    case "hephaestus":
      return (
        <g className="bot-char-head">
          {neck}
          <path
            d="M0.26 -0.84 C0.14 -0.98 -0.1 -0.98 -0.24 -0.9 C-0.4 -0.92 -0.52 -0.8 -0.5 -0.66 C-0.62 -0.58 -0.62 -0.42 -0.5 -0.34 C-0.56 -0.22 -0.46 -0.1 -0.32 -0.14 C-0.34 -0.34 -0.22 -0.54 -0.04 -0.66 C0.04 -0.76 0.14 -0.82 0.26 -0.84 Z"
            fill={C.brown}
            stroke={C.brownDark}
            strokeWidth="0.03"
            strokeLinejoin="round"
          />
          {head}
          <path
            d="M0.18 -0.3 C0.28 -0.22 0.38 -0.2 0.46 -0.24 C0.48 -0.06 0.38 0.1 0.24 0.18 C0.14 0.24 0 0.2 -0.08 0.12 C-0.2 0.1 -0.28 0 -0.28 -0.12 C-0.1 -0.06 0.06 -0.14 0.18 -0.3 Z"
            fill={C.brown}
            stroke={C.brownDark}
            strokeWidth="0.03"
          />
          <path
            d="M0.1 -0.82 C0.28 -0.86 0.4 -0.72 0.38 -0.58 C0.3 -0.68 0.18 -0.7 0.08 -0.66 Z"
            fill={C.brown}
            stroke={C.brownDark}
            strokeWidth="0.03"
          />
          <path
            className="bot-god-mustache"
            d="M0.18 -0.34 C0.25 -0.38 0.34 -0.37 0.41 -0.31 C0.34 -0.31 0.28 -0.29 0.21 -0.27 Z"
            fill={C.brown}
            stroke={C.brownDark}
            strokeWidth="0.02"
          />
          {face}
        </g>
      );
    case "hermes":
      return (
        <g className="bot-char-head">
          {neck}
          <path
            d="M-0.2 -0.58 C-0.38 -0.46 -0.4 -0.24 -0.28 -0.12 C-0.22 -0.26 -0.18 -0.4 -0.14 -0.52 Z"
            fill={C.brown}
            stroke={C.brownDark}
            strokeWidth="0.03"
          />
          {head}
          <path
            d="M0.04 -0.82 C0.24 -0.84 0.38 -0.72 0.36 -0.58 C0.28 -0.68 0.16 -0.7 0.04 -0.66 Z"
            fill={C.brown}
            stroke={C.brownDark}
            strokeWidth="0.03"
          />
          <path
            d="M-0.26 -0.62 C-0.24 -0.84 0 -0.94 0.24 -0.84 C0.32 -0.8 0.36 -0.72 0.34 -0.66 C0.2 -0.74 0.02 -0.74 -0.12 -0.64 Z"
            fill={C.gold}
            stroke={C.goldDark}
            strokeWidth="0.03"
            strokeLinejoin="round"
          />
          <g className="bot-god-crest">
            <path
              d="M-0.16 -0.74 C-0.36 -0.84 -0.54 -0.78 -0.62 -0.64 C-0.46 -0.66 -0.34 -0.62 -0.26 -0.54 C-0.22 -0.64 -0.2 -0.7 -0.16 -0.74 Z"
              fill={C.white}
              stroke={C.slate}
              strokeWidth="0.025"
            />
          </g>
          {face}
        </g>
      );
    case "dionysus":
      return (
        <g className="bot-char-head">
          {neck}
          <path
            d="M0.14 -0.86 C-0.1 -0.94 -0.36 -0.82 -0.42 -0.56 C-0.48 -0.34 -0.44 -0.1 -0.52 0.12 C-0.36 0.04 -0.28 -0.08 -0.26 -0.26 C-0.24 -0.44 -0.18 -0.56 -0.04 -0.64 C0.02 -0.72 0.08 -0.78 0.14 -0.86 Z"
            fill={C.purpleHair}
            stroke={C.purpleHairDark}
            strokeWidth="0.03"
            strokeLinejoin="round"
          />
          {head}
          <path
            d="M0.04 -0.82 C0.24 -0.84 0.38 -0.72 0.36 -0.58 C0.28 -0.68 0.16 -0.7 0.04 -0.66 Z"
            fill={C.purpleHair}
            stroke={C.purpleHairDark}
            strokeWidth="0.03"
          />
          <ellipse cx="-0.26" cy="-0.66" rx="0.11" ry="0.055" transform="rotate(-35 -0.26 -0.66)" fill={C.leaf} stroke={C.leafDark} strokeWidth="0.025" />
          <ellipse cx="0.2" cy="-0.8" rx="0.1" ry="0.05" transform="rotate(25 0.2 -0.8)" fill={C.leaf} stroke={C.leafDark} strokeWidth="0.025" />
          <circle cx="0" cy="-0.82" r="0.06" fill={C.purple} stroke={C.purpleDark} strokeWidth="0.025" />
          <circle cx="-0.09" cy="-0.72" r="0.055" fill={C.purple} stroke={C.purpleDark} strokeWidth="0.025" />
          <circle cx="0.09" cy="-0.72" r="0.055" fill={C.purple} stroke={C.purpleDark} strokeWidth="0.025" />
          <circle cx="0" cy="-0.64" r="0.05" fill={C.purple} stroke={C.purpleDark} strokeWidth="0.025" />
          {face}
        </g>
      );
  }
}

function WeaponArt({ god }: { god: BotAvatarShape }) {
  switch (god) {
    case "zeus":
      return (
        <>
          <rect x="-0.035" y="-0.06" width="0.07" height="0.22" rx="0.03" fill={C.brownDark} stroke={C.dark} strokeWidth="0.02" />
          <path
            d="M0.02 -0.74 L-0.16 -0.28 L0 -0.28 L-0.1 0.04 L0.22 -0.38 L0.05 -0.38 L0.18 -0.74 Z"
            fill={C.gold}
            stroke={C.goldDark}
            strokeWidth="0.035"
            strokeLinejoin="round"
          />
          <path d="M0.08 -0.5 L-0.04 -0.34" fill="none" stroke={C.white} strokeWidth="0.025" strokeLinecap="round" />
        </>
      );
    case "hera":
      return (
        <>
          <path d="M0 0.44 L0 -0.5" fill="none" stroke={C.gold} strokeWidth="0.055" strokeLinecap="round" />
          <path d="M0 -0.76 C-0.12 -0.72 -0.16 -0.62 -0.12 -0.54 C-0.04 -0.6 0 -0.68 0 -0.76 Z" fill={C.gold} stroke={C.goldDark} strokeWidth="0.02" />
          <path d="M0 -0.76 C0.12 -0.72 0.16 -0.62 0.12 -0.54 C0.04 -0.6 0 -0.68 0 -0.76 Z" fill={C.gold} stroke={C.goldDark} strokeWidth="0.02" />
          <circle cx="0" cy="-0.62" r="0.11" fill={C.teal} stroke={C.tealDark} strokeWidth="0.03" />
          <circle cx="0" cy="-0.62" r="0.055" fill={C.gold} />
          <circle cx="0" cy="-0.62" r="0.025" fill={C.ink} />
          <path d="M-0.1 -0.74 L-0.06 -0.86 L0 -0.78 L0.06 -0.86 L0.1 -0.74" fill="none" stroke={C.gold} strokeWidth="0.03" strokeLinecap="round" strokeLinejoin="round" />
          <path d="M0.02 -0.5 C0.12 -0.42 0.14 -0.3 0.06 -0.2" fill="none" stroke={C.teal} strokeWidth="0.035" strokeLinecap="round" />
        </>
      );
    case "poseidon":
      return (
        <>
          <path d="M0 0.5 L0 -0.55" fill="none" stroke={C.gold} strokeWidth="0.05" strokeLinecap="round" />
          <path
            d="M-0.2 -0.42 L-0.2 -0.72 L0 -0.56 L0.2 -0.72 L0.2 -0.42 M0 -0.55 L0 -0.8"
            fill="none"
            stroke={C.gold}
            strokeWidth="0.045"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path d="M-0.03 0.06 L0.03 0.18" fill="none" stroke={C.teal} strokeWidth="0.04" strokeLinecap="round" />
        </>
      );
    case "demeter":
      return (
        <>
          <path d="M0 0.34 C0 0.12 -0.02 -0.08 0.02 -0.26" fill="none" stroke={C.blondeDark} strokeWidth="0.045" strokeLinecap="round" />
          <path d="M0 0.2 C-0.1 0.02 -0.18 -0.18 -0.22 -0.4" fill="none" stroke={C.goldDark} strokeWidth="0.032" strokeLinecap="round" />
          <path d="M0 0.2 C0.04 0 -0.02 -0.24 -0.02 -0.46" fill="none" stroke={C.goldDark} strokeWidth="0.032" strokeLinecap="round" />
          <path d="M0 0.2 C0.1 0 0.16 -0.2 0.2 -0.42" fill="none" stroke={C.goldDark} strokeWidth="0.032" strokeLinecap="round" />
          <ellipse cx="-0.23" cy="-0.44" rx="0.05" ry="0.1" transform="rotate(-18 -0.23 -0.44)" fill={C.gold} stroke={C.goldDark} strokeWidth="0.018" />
          <ellipse cx="-0.15" cy="-0.28" rx="0.045" ry="0.09" transform="rotate(-28 -0.15 -0.28)" fill={C.gold} stroke={C.goldDark} strokeWidth="0.018" />
          <ellipse cx="-0.02" cy="-0.5" rx="0.05" ry="0.1" fill={C.gold} stroke={C.goldDark} strokeWidth="0.018" />
          <ellipse cx="-0.04" cy="-0.32" rx="0.045" ry="0.09" transform="rotate(-10 -0.04 -0.32)" fill={C.gold} stroke={C.goldDark} strokeWidth="0.018" />
          <ellipse cx="0.21" cy="-0.46" rx="0.05" ry="0.1" transform="rotate(18 0.21 -0.46)" fill={C.gold} stroke={C.goldDark} strokeWidth="0.018" />
          <ellipse cx="0.13" cy="-0.3" rx="0.045" ry="0.09" transform="rotate(28 0.13 -0.3)" fill={C.gold} stroke={C.goldDark} strokeWidth="0.018" />
          <path d="M-0.12 0.18 Q0 0.24 0.12 0.18" fill="none" stroke={C.leafDark} strokeWidth="0.045" strokeLinecap="round" />
          <path d="M0.02 0.22 C0.1 0.28 0.14 0.34 0.12 0.4" fill="none" stroke={C.leafDark} strokeWidth="0.035" strokeLinecap="round" />
        </>
      );
    case "athena":
      return (
        <>
          <path d="M0 0.52 L0 -0.62" fill="none" stroke={C.bronzeDark} strokeWidth="0.05" strokeLinecap="round" />
          <path
            d="M0 -0.88 L0.14 -0.58 L0 -0.66 L-0.14 -0.58 Z"
            fill={C.silver}
            stroke={C.silverDark}
            strokeWidth="0.03"
            strokeLinejoin="round"
          />
          <circle cx="0" cy="-0.56" r="0.035" fill={C.gold} />
          <path d="M0 -0.54 C-0.14 -0.46 -0.14 -0.34 -0.04 -0.26" fill="none" stroke={C.sky} strokeWidth="0.045" strokeLinecap="round" />
        </>
      );
    case "apollo":
      return (
        <>
          <path d="M-0.16 -0.2 C-0.24 -0.48 -0.12 -0.72 0 -0.74 C0.12 -0.72 0.24 -0.48 0.16 -0.2" fill="none" stroke={C.gold} strokeWidth="0.06" strokeLinecap="round" />
          <path d="M-0.16 -0.2 L0.16 -0.2" fill="none" stroke={C.gold} strokeWidth="0.07" strokeLinecap="round" />
          <path d="M-0.16 -0.2 L-0.1 0.06 L0.1 0.06 L0.16 -0.2" fill="none" stroke={C.goldDark} strokeWidth="0.05" strokeLinejoin="round" />
          <path d="M-0.07 -0.62 L-0.04 -0.2 M0 -0.68 L0 -0.2 M0.07 -0.62 L0.04 -0.2" fill="none" stroke={C.white} strokeWidth="0.02" />
          <circle cx="0" cy="0.12" r="0.08" fill={C.gold} stroke={C.goldDark} strokeWidth="0.025" />
          <path d="M0 0.01 L0 -0.04 M0.07 0.05 L0.11 0.02 M-0.07 0.05 L-0.11 0.02 M0.07 0.19 L0.11 0.22 M-0.07 0.19 L-0.11 0.22" fill="none" stroke={C.gold} strokeWidth="0.025" strokeLinecap="round" />
        </>
      );
    case "artemis":
      return (
        <>
          <path
            d="M-0.06 -0.64 C0.26 -0.44 0.26 0.16 -0.06 0.42"
            fill="none"
            stroke={C.silver}
            strokeWidth="0.06"
            strokeLinecap="round"
          />
          <path d="M-0.06 -0.64 L-0.06 0.42" fill="none" stroke={C.white} strokeWidth="0.022" />
          <path d="M-0.06 -0.02 L0.32 -0.02" fill="none" stroke={C.gold} strokeWidth="0.035" strokeLinecap="round" />
          <path d="M0.38 -0.02 L0.26 -0.07 L0.26 0.03 Z" fill={C.gold} stroke={C.goldDark} strokeWidth="0.015" />
          <circle cx="-0.06" cy="-0.1" r="0.055" fill={C.gold} stroke={C.goldDark} strokeWidth="0.02" />
        </>
      );
    case "ares":
      return (
        <>
          <rect x="-0.035" y="-0.02" width="0.07" height="0.24" rx="0.03" fill={C.brownDark} stroke={C.dark} strokeWidth="0.02" />
          <path
            d="M0 -0.78 L0.13 -0.22 L0.06 -0.08 L-0.06 -0.08 L-0.13 -0.22 Z"
            fill={C.silver}
            stroke={C.silverDark}
            strokeWidth="0.03"
            strokeLinejoin="round"
          />
          <path d="M0 -0.68 L0 -0.14" fill="none" stroke={C.white} strokeWidth="0.025" strokeLinecap="round" />
          <path d="M-0.14 -0.08 L0.14 -0.08" fill="none" stroke={C.gold} strokeWidth="0.055" strokeLinecap="round" />
          <circle cx="0" cy="0.02" r="0.05" fill={C.gold} stroke={C.goldDark} strokeWidth="0.02" />
        </>
      );
    case "aphrodite":
      return (
        <>
          <path d="M0 0.02 L0 0.3" fill="none" stroke={C.gold} strokeWidth="0.065" strokeLinecap="round" />
          <circle cx="0" cy="-0.34" r="0.22" fill={C.gold} stroke={C.goldDark} strokeWidth="0.035" />
          <circle cx="0" cy="-0.34" r="0.16" fill="#dbeafe" stroke={C.goldDark} strokeWidth="0.02" />
          <path d="M-0.09 -0.42 Q-0.02 -0.48 0.06 -0.42" fill="none" stroke={C.white} strokeWidth="0.03" strokeLinecap="round" />
          <path d="M0 -0.47 C-0.03 -0.52 -0.08 -0.49 -0.05 -0.45 L0 -0.41 L0.05 -0.45 C0.08 -0.49 0.03 -0.52 0 -0.47 Z" fill={C.pink} stroke={C.pinkDark} strokeWidth="0.015" />
          <circle cx="0" cy="0.3" r="0.05" fill={C.pink} stroke={C.pinkDark} strokeWidth="0.02" />
        </>
      );
    case "hephaestus":
      return (
        <>
          <path d="M0 0.5 L0 -0.12" fill="none" stroke={C.brownDark} strokeWidth="0.07" strokeLinecap="round" />
          <rect x="-0.26" y="-0.48" width="0.52" height="0.3" rx="0.07" fill={C.slateDark} stroke={C.dark} strokeWidth="0.035" />
          <rect x="-0.26" y="-0.48" width="0.1" height="0.3" rx="0.04" fill={C.bronze} />
          <rect x="0.16" y="-0.48" width="0.1" height="0.3" rx="0.04" fill={C.bronze} />
          <path d="M-0.1 -0.4 L0.12 -0.4" fill="none" stroke={C.silver} strokeWidth="0.03" strokeLinecap="round" />
          <circle cx="-0.3" cy="-0.54" r="0.045" fill={C.orange} />
          <circle cx="0.3" cy="-0.56" r="0.035" fill={C.gold} />
          <circle cx="0.24" cy="0.38" r="0.035" fill={C.orange} />
        </>
      );
    case "hermes":
      return (
        <>
          <path d="M0 0.5 L0 -0.55" fill="none" stroke={C.gold} strokeWidth="0.05" strokeLinecap="round" />
          <path
            d="M-0.1 -0.26 C0.14 -0.4 0.14 -0.1 -0.08 -0.02 C0.14 0.06 0.14 0.26 -0.06 0.24"
            fill="none"
            stroke={C.silver}
            strokeWidth="0.04"
            strokeLinecap="round"
          />
          <path
            d="M0.1 -0.26 C-0.14 -0.4 -0.14 -0.1 0.08 -0.02 C-0.14 0.06 -0.14 0.26 0.06 0.24"
            fill="none"
            stroke={C.teal}
            strokeWidth="0.04"
            strokeLinecap="round"
          />
          <circle cx="0" cy="-0.58" r="0.065" fill={C.gold} />
          <path d="M0 -0.58 C-0.18 -0.66 -0.3 -0.64 -0.36 -0.54 C-0.24 -0.56 -0.14 -0.52 -0.08 -0.46 Z" fill={C.white} stroke={C.slate} strokeWidth="0.02" />
          <path d="M0 -0.58 C0.18 -0.66 0.3 -0.64 0.36 -0.54 C0.24 -0.56 0.14 -0.52 0.08 -0.46 Z" fill={C.white} stroke={C.slate} strokeWidth="0.02" />
        </>
      );
    case "dionysus":
      return (
        <>
          <path d="M0 0.5 L0 -0.45" fill="none" stroke={C.brownDark} strokeWidth="0.05" strokeLinecap="round" />
          <ellipse cx="0" cy="-0.6" rx="0.11" ry="0.16" fill={C.purple} stroke={C.purpleDark} strokeWidth="0.03" />
          <path d="M-0.07 -0.66 Q0 -0.6 0.07 -0.66 M-0.08 -0.58 Q0 -0.52 0.08 -0.58 M-0.06 -0.5 Q0 -0.45 0.06 -0.5" fill="none" stroke={C.gold} strokeWidth="0.025" strokeLinecap="round" />
          <circle cx="-0.12" cy="-0.34" r="0.045" fill={C.purple} stroke={C.purpleDark} strokeWidth="0.02" />
          <circle cx="-0.02" cy="-0.28" r="0.04" fill={C.purple} stroke={C.purpleDark} strokeWidth="0.02" />
          <circle cx="-0.1" cy="-0.22" r="0.038" fill={C.purple} stroke={C.purpleDark} strokeWidth="0.02" />
          <ellipse cx="-0.12" cy="-0.24" rx="0.1" ry="0.05" transform="rotate(-35 -0.12 -0.24)" fill={C.leaf} stroke={C.leafDark} strokeWidth="0.02" />
          <ellipse cx="0.1" cy="-0.12" rx="0.1" ry="0.05" transform="rotate(25 0.1 -0.12)" fill={C.leaf} stroke={C.leafDark} strokeWidth="0.02" />
        </>
      );
  }
}

function GodArt({ god, mood }: { god: BotAvatarShape; mood: FaceMood }) {
  const wingedSandals = god === "hermes";
  let shield: ReactNode = null;
  if (god === "athena") {
    shield = (
      <g className="bot-char-shield" transform="translate(-0.36 0.22)">
        <circle r="0.25" fill={C.bronze} stroke={C.gold} strokeWidth="0.05" />
        <circle r="0.18" fill="currentColor" stroke={C.goldDark} strokeWidth="0.025" />
        <circle cx="-0.06" cy="-0.02" r="0.045" fill={C.white} />
        <circle cx="0.06" cy="-0.02" r="0.045" fill={C.white} />
        <circle cx="-0.06" cy="-0.02" r="0.022" fill={C.ink} />
        <circle cx="0.06" cy="-0.02" r="0.022" fill={C.ink} />
        <path d="M-0.025 0.04 L0 0.08 L0.025 0.04 Z" fill={C.gold} />
      </g>
    );
  } else if (god === "ares") {
    shield = (
      <g className="bot-char-shield" transform="translate(-0.36 0.22)">
        <circle r="0.25" fill={C.bronze} stroke={C.goldDark} strokeWidth="0.05" />
        <circle r="0.17" fill={C.red} stroke={C.redDark} strokeWidth="0.025" />
        <path
          d="M0 -0.12 L0.1 0.08 L0.03 0.06 L0 0.13 L-0.03 0.06 L-0.1 0.08 Z"
          fill={C.gold}
          stroke={C.goldDark}
          strokeWidth="0.02"
        />
      </g>
    );
  }
  return (
    <>
      <ellipse className="bot-char-shadow" cx="0.02" cy="0.94" rx="0.52" ry="0.09" />
      <g className="bot-char-speed">
        <path d="M-0.74 -0.2 L-0.44 -0.2" />
        <path d="M-0.84 0.12 L-0.48 0.12" />
        <path d="M-0.7 0.44 L-0.4 0.44" />
      </g>
      <g className="bot-char-pose">
        <g className="bot-char">
          {god === "hera" ? (
            <g className="bot-char-peacock" transform="translate(-0.34 -0.02)">
              {[
                { dx: -0.22, dy: -0.16, rot: -28 },
                { dx: -0.12, dy: -0.24, rot: -10 },
                { dx: 0, dy: -0.18, rot: 8 },
              ].map((feather) => (
                <g key={feather.dx} transform={`translate(${feather.dx} ${feather.dy}) rotate(${feather.rot})`}>
                  <ellipse cx="0" cy="0" rx="0.085" ry="0.15" fill={C.teal} stroke={C.tealDark} strokeWidth="0.02" />
                  <ellipse cx="0" cy="0" rx="0.045" ry="0.085" fill={C.gold} />
                  <circle cx="0" cy="0" r="0.022" fill={C.ink} />
                </g>
              ))}
            </g>
          ) : null}
          {god === "artemis" ? (
            <g className="bot-char-quiver" transform="translate(-0.3 -0.06) rotate(-18)">
              <rect x="-0.07" y="-0.16" width="0.14" height="0.38" rx="0.045" fill={C.bronze} stroke={C.bronzeDark} strokeWidth="0.025" />
              <path d="M-0.03 -0.16 L-0.03 -0.32 M0.03 -0.16 L0.03 -0.32" fill="none" stroke={C.silver} strokeWidth="0.02" />
              <path d="M-0.06 -0.32 L-0.03 -0.38 L0 -0.32 M0 -0.32 L0.03 -0.38 L0.06 -0.32" fill={C.silver} />
            </g>
          ) : null}
          <SideBody
            wingedSandals={wingedSandals}
            shield={shield}
            skin={SKIN_TONES[god]}
            capeColor={CAPE_COLORS[god]}
          />
          {god === "artemis" ? (
            <g className="bot-char-fawn" transform="translate(-0.46 0.46)">
              <ellipse cx="0" cy="0.1" rx="0.15" ry="0.11" fill="#d9a066" stroke="#a06a34" strokeWidth="0.02" />
              <circle cx="0.12" cy="-0.04" r="0.085" fill="#d9a066" stroke="#a06a34" strokeWidth="0.02" />
              <ellipse cx="0.06" cy="-0.15" rx="0.03" ry="0.065" transform="rotate(-20 0.06 -0.15)" fill="#d9a066" stroke="#a06a34" strokeWidth="0.018" />
              <ellipse cx="0.16" cy="-0.17" rx="0.028" ry="0.06" transform="rotate(18 0.16 -0.17)" fill="#d9a066" stroke="#a06a34" strokeWidth="0.018" />
              <circle cx="0.15" cy="-0.05" r="0.014" fill={C.ink} />
              <circle cx="0.02" cy="0.02" r="0.022" fill={C.cream} />
              <circle cx="-0.06" cy="0.08" r="0.018" fill={C.cream} />
              <path d="M-0.1 0.18 L-0.1 0.28 M-0.02 0.2 L-0.02 0.28 M0.06 0.2 L0.06 0.28" fill="none" stroke="#a06a34" strokeWidth="0.025" strokeLinecap="round" />
            </g>
          ) : null}
          {god === "zeus" ? (
            <g className="bot-char-eagle" transform="translate(-0.46 0.02)">
              <ellipse cx="0" cy="0.08" rx="0.14" ry="0.18" fill={C.brown} stroke={C.brownDark} strokeWidth="0.025" />
              <path d="M-0.14 0.02 C-0.26 -0.08 -0.3 0.04 -0.18 0.12 Z" fill="#6b4423" stroke={C.brownDark} strokeWidth="0.02" />
              <circle cx="0.03" cy="-0.12" r="0.09" fill={C.cream} stroke={C.creamDark} strokeWidth="0.025" />
              <path d="M0.1 -0.12 L0.2 -0.08 L0.1 -0.04 Z" fill={C.gold} stroke={C.goldDark} strokeWidth="0.015" />
              <circle cx="0.05" cy="-0.14" r="0.018" fill={C.ink} />
            </g>
          ) : null}
          {god === "poseidon" ? (
            <g className="bot-char-dolphin" transform="translate(-0.5 0.5)">
              <path d="M-0.14 0.06 C-0.04 -0.14 0.14 -0.12 0.22 0.02 C0.16 0 0.1 0.02 0.06 0.08 C0.1 0.16 0.08 0.22 0.02 0.24 C-0.02 0.18 -0.06 0.14 -0.12 0.14 Z" fill="#38bdf8" stroke={C.skyDark} strokeWidth="0.02" strokeLinejoin="round" />
              <circle cx="0.06" cy="0.02" r="0.018" fill={C.ink} />
            </g>
          ) : null}
          {god === "aphrodite" ? (
            <g className="bot-char-dove" transform="translate(-0.42 -0.72)">
              <path d="M-0.12 0.02 C-0.22 -0.06 -0.24 -0.16 -0.14 -0.18 C-0.04 -0.2 0.02 -0.12 0.04 -0.04 C0.1 -0.12 0.18 -0.14 0.22 -0.08 C0.26 0 0.14 0.08 0.04 0.06 C-0.02 0.12 -0.1 0.1 -0.12 0.02 Z" fill={C.white} stroke={C.slate} strokeWidth="0.02" strokeLinejoin="round" />
              <path d="M0.22 -0.08 L0.3 -0.06 L0.23 -0.03 Z" fill={C.gold} />
              <circle cx="0.17" cy="-0.07" r="0.012" fill={C.ink} />
            </g>
          ) : null}
          {god === "hephaestus" ? (
            <g className="bot-char-anvil" transform="translate(-0.5 0.6)">
              <path d="M-0.2 0.02 L0.16 0.02 L0.1 -0.06 L0.24 -0.06 L0.2 -0.14 L-0.14 -0.14 L-0.18 -0.06 L-0.06 -0.06 L-0.08 0.08 L-0.18 0.08 Z" fill={C.slateDark} stroke={C.dark} strokeWidth="0.02" strokeLinejoin="round" />
              <path d="M-0.16 0.08 L0.08 0.08" fill="none" stroke={C.dark} strokeWidth="0.025" />
            </g>
          ) : null}
          {god === "dionysus" ? (
            <g className="bot-char-cup" transform="translate(-0.38 0.18)">
              <path d="M-0.08 -0.12 L0.08 -0.12 C0.08 0 0.04 0.06 0 0.08 C-0.04 0.06 -0.08 0 -0.08 -0.12 Z" fill={C.gold} stroke={C.goldDark} strokeWidth="0.025" />
              <path d="M-0.055 -0.1 L0.055 -0.1 C0.05 0 0.02 0.03 0 0.04 C-0.02 0.03 -0.05 0 -0.055 -0.1 Z" fill={C.purple} />
              <path d="M0 0.08 L0 0.18 M-0.06 0.2 L0.06 0.2" fill="none" stroke={C.gold} strokeWidth="0.035" strokeLinecap="round" />
            </g>
          ) : null}
          <SideHead god={god} mood={mood} />
          <g transform="translate(0.42 0.12)">
            <g className="bot-god-fx">
              <WeaponArt god={god} />
            </g>
          </g>
        </g>
      </g>
      <g className="bot-char-zzz">
        <path d="M0.46 -0.74 h0.16 l-0.16 0.2 h0.16" />
        <path d="M0.68 -0.96 h0.12 l-0.12 0.15 h0.12" />
      </g>
    </>
  );
}

/** 设置页神明选择器里的小图标（完整 2D 侧面立绘，无动画）。 */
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
      <GodArt god={resolved} mood="normal" />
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
  const mood: FaceMood = alert ? "alert" : paused ? "paused" : "normal";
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
        <GodArt god={shape} mood={mood} />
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
