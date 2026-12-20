/**
 * Bot 头像（ADR-047 T4-1/T4-2/T4-3，Aether 徽记）：
 *
 * - 设置页、@ 菜单、Bot 侧栏与主界面统一使用几何徽记图标，不读取头像文件；
 * - 22 种原创几何轮廓（14 个默认 + 8 个扩展），搭配 20 个原创预设颜色；
 * - `avatar_ref` 保存 `icon://robot/<shape>/<rrggbb>` 自定义形状与颜色；
 * - 等待批准 / 暂停时切换核心符号；Bot 界面按状态播放 CSS 动效（仅 transform/opacity）；
 * - prefers-reduced-motion 下停止循环，保留静态状态色与环。
 */
import type { CSSProperties } from "react";

export type BotIconKind = "assistant" | "code" | "review" | "plan" | "research";

export type BotAvatarShape =
  | "squircle"
  | "circle"
  | "hexagon"
  | "diamond"
  | "triangle"
  | "pentagon"
  | "octagon"
  | "shield"
  | "burst"
  | "star"
  | "leaf"
  | "drop"
  | "ring"
  | "bolt"
  | "arch"
  | "gem"
  | "cross"
  | "tiles"
  | "arrow"
  | "comet"
  | "kite"
  | "wave";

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
export const DEFAULT_BOT_AVATAR_SHAPE: BotAvatarShape = "squircle";

/** 默认选择器中的 14 种徽记轮廓。 */
export const BOT_AVATAR_PICKER_SHAPES: readonly BotAvatarShape[] = [
  "squircle",
  "circle",
  "hexagon",
  "diamond",
  "triangle",
  "pentagon",
  "octagon",
  "shield",
  "burst",
  "star",
  "leaf",
  "drop",
  "ring",
  "bolt",
];

/** “更多形状”中的 8 种扩展轮廓。 */
export const BOT_AVATAR_EXTRA_SHAPES: readonly BotAvatarShape[] = [
  "arch",
  "gem",
  "cross",
  "tiles",
  "arrow",
  "comet",
  "kite",
  "wave",
];

export const BOT_AVATAR_SHAPES: readonly BotAvatarShape[] = [
  ...BOT_AVATAR_PICKER_SHAPES,
  ...BOT_AVATAR_EXTRA_SHAPES,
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
  classic: "squircle",
  cloud: "squircle",
  clover: "gem",
  pebble: "squircle",
  flower: "leaf",
  pill: "squircle",
  gear: "burst",
  egg: "drop",
  heart: "drop",
  ghost: "arch",
  blob: "squircle",
  sparkle: "burst",
  visor: "shield",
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

const DEFAULT_SHAPE_BY_KIND: Record<BotIconKind, BotAvatarShape> = {
  assistant: "squircle",
  code: "hexagon",
  review: "shield",
  plan: "diamond",
  research: "leaf",
};

function matches(text: string, pattern: RegExp): boolean {
  return pattern.test(text);
}

/** 依据内置 Bot、名称与职责描述确定默认角色（也决定默认形状与颜色）。 */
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

/** 核心符号配色：高亮度底色用深色核心，其余用白色核心。 */
export function botAvatarCoreColor(color: string): string {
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

/** 解析 `avatar_ref`：旧文件路径或空值回退默认形状，并由调用方套用角色默认形状/颜色。 */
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
/* Aether 徽记轮廓：在 [-1, 1] 坐标系内定义 22 种几何路径               */
/* ------------------------------------------------------------------ */

function round(value: number): string {
  const rounded = Math.round(value * 1000) / 1000;
  return Math.abs(rounded) < 1e-9 ? "0" : String(rounded);
}

function polygonPath(points: readonly (readonly [number, number])[]): string {
  const body = points
    .map(([x, y], index) => `${index === 0 ? "M" : "L"}${round(x)} ${round(y)}`)
    .join(" ");
  return `${body} Z`;
}

function regularPolygonPath(sides: number, radius: number, rotationDeg = -90): string {
  const points = Array.from({ length: sides }, (_, index) => {
    const angle = ((rotationDeg + (360 * index) / sides) * Math.PI) / 180;
    return [Math.cos(angle) * radius, Math.sin(angle) * radius] as const;
  });
  return polygonPath(points);
}

function starPath(points: number, outer: number, inner: number, rotationDeg = -90): string {
  const vertices: [number, number][] = [];
  for (let index = 0; index < points * 2; index += 1) {
    const radius = index % 2 === 0 ? outer : inner;
    const angle = ((rotationDeg + (180 * index) / points) * Math.PI) / 180;
    vertices.push([Math.cos(angle) * radius, Math.sin(angle) * radius]);
  }
  return polygonPath(vertices);
}

function circlePath(cx: number, cy: number, radius: number): string {
  return `M${round(cx - radius)} ${round(cy)} A${round(radius)} ${round(radius)} 0 1 0 ${round(cx + radius)} ${round(cy)} A${round(radius)} ${round(radius)} 0 1 0 ${round(cx - radius)} ${round(cy)} Z`;
}

function squarePath(x: number, y: number, size: number): string {
  return `M${round(x)} ${round(y)} h${round(size)} v${round(size)} h${round(-size)} Z`;
}

const SHAPE_PATHS: Record<BotAvatarShape, string> = {
  squircle:
    "M-0.62 -0.84 H0.62 Q0.84 -0.84 0.84 -0.62 V0.62 Q0.84 0.84 0.62 0.84 H-0.62 Q-0.84 0.84 -0.84 0.62 V-0.62 Q-0.84 -0.84 -0.62 -0.84 Z",
  circle: circlePath(0, 0, 0.84),
  hexagon: regularPolygonPath(6, 0.9, -90),
  diamond: polygonPath([
    [0, -0.92],
    [0.82, 0],
    [0, 0.92],
    [-0.82, 0],
  ]),
  triangle: regularPolygonPath(3, 0.95, -90),
  pentagon: regularPolygonPath(5, 0.92, -90),
  octagon: regularPolygonPath(8, 0.9, -67.5),
  shield:
    "M0 -0.88 L0.74 -0.58 L0.74 0.04 C0.74 0.48 0.4 0.78 0 0.9 C-0.4 0.78 -0.74 0.48 -0.74 0.04 L-0.74 -0.58 Z",
  burst: starPath(8, 0.94, 0.6, -90),
  star: starPath(5, 0.95, 0.44, -90),
  leaf: "M0 -0.88 C0.62 -0.58 0.84 -0.04 0 0.88 C-0.84 -0.04 -0.62 -0.58 0 -0.88 Z",
  drop: "M0 -0.94 C0.36 -0.4 0.72 0 0.72 0.28 A0.72 0.72 0 0 1 -0.72 0.28 C-0.72 0 -0.36 -0.4 0 -0.94 Z",
  ring: `${circlePath(0, 0, 0.86)} ${circlePath(0, 0, 0.46)}`,
  bolt: polygonPath([
    [0.18, -0.92],
    [-0.62, 0.12],
    [-0.12, 0.12],
    [-0.28, 0.92],
    [0.62, -0.16],
    [0.1, -0.16],
  ]),
  arch: "M-0.72 0.84 V-0.1 C-0.72 -0.62 -0.4 -0.9 0 -0.9 C0.4 -0.9 0.72 -0.62 0.72 -0.1 V0.84 H0.32 V-0.1 C0.32 -0.4 0.18 -0.54 0 -0.54 C-0.18 -0.54 -0.32 -0.4 -0.32 -0.1 V0.84 Z",
  gem: polygonPath([
    [-0.42, -0.86],
    [0.42, -0.86],
    [0.86, -0.24],
    [0, 0.9],
    [-0.86, -0.24],
  ]),
  cross: polygonPath([
    [-0.28, -0.86],
    [0.28, -0.86],
    [0.28, -0.28],
    [0.86, -0.28],
    [0.86, 0.28],
    [0.28, 0.28],
    [0.28, 0.86],
    [-0.28, 0.86],
    [-0.28, 0.28],
    [-0.86, 0.28],
    [-0.86, -0.28],
    [-0.28, -0.28],
  ]),
  tiles: [
    squarePath(-0.68, -0.68, 0.5),
    squarePath(0.18, -0.68, 0.5),
    squarePath(-0.68, 0.18, 0.5),
    squarePath(0.18, 0.18, 0.5),
  ].join(" "),
  arrow: polygonPath([
    [-0.74, -0.62],
    [0.12, -0.62],
    [0.84, 0],
    [0.12, 0.62],
    [-0.74, 0.62],
    [-0.04, 0],
  ]),
  comet: `${circlePath(0.22, -0.22, 0.58)} ${polygonPath([
    [-0.12, 0.34],
    [-0.9, 0.9],
    [-0.3, -0.1],
  ])}`,
  kite: polygonPath([
    [0, -0.94],
    [0.64, 0.1],
    [0, 0.9],
    [-0.64, 0.1],
  ]),
  wave: "M-0.86 -0.2 C-0.56 -0.9 -0.24 -0.9 0 -0.32 C0.24 0.26 0.56 0.26 0.86 -0.44 L0.86 0.04 C0.56 0.74 0.24 0.74 0 0.16 C-0.24 -0.42 -0.56 -0.42 -0.86 0.28 Z",
};

const shapePathCache = new Map<BotAvatarShape, string>();

/** 生成徽记轮廓的 SVG path（按需缓存）。 */
export function botShapePath(shape: BotAvatarShape): string {
  const key = parseAvatarShape(shape) ?? DEFAULT_BOT_AVATAR_SHAPE;
  const cached = shapePathCache.get(key);
  if (cached !== undefined) return cached;
  const path = SHAPE_PATHS[key];
  shapePathCache.set(key, path);
  return path;
}

/** 设置页形状选择器里的小图标（轮廓 + 核心圆点，无动画）。 */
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
      <path
        className="bot-shape-icon-shape"
        d={botShapePath(resolved)}
        fillRule="evenodd"
      />
      <circle className="bot-shape-icon-core" cx="0" cy="0" r="0.18" />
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
  const color = config.color ?? defaultBotAvatarColor(kind);
  const coreColor = botAvatarCoreColor(color);
  const style = {
    "--bot-avatar-accent": color,
    "--bot-avatar-core": coreColor,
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
        <path
          className="bot-avatar-shape"
          d={botShapePath(shape)}
          fillRule="evenodd"
        />
        {alert ? (
          <g className="bot-avatar-alert" fill="var(--bot-avatar-core)">
            <rect x="-0.1" y="-0.46" width="0.2" height="0.56" rx="0.1" />
            <circle cx="0" cy="0.34" r="0.11" />
          </g>
        ) : paused ? (
          <g className="bot-avatar-pause" fill="var(--bot-avatar-core)">
            <rect x="-0.25" y="-0.27" width="0.17" height="0.54" rx="0.085" />
            <rect x="0.08" y="-0.27" width="0.17" height="0.54" rx="0.085" />
          </g>
        ) : (
          <g className="bot-avatar-core" fill="none" stroke="var(--bot-avatar-core)">
            <circle cx="0" cy="0" r="0.3" strokeWidth="0.09" />
            <circle cx="0" cy="0" r="0.1" fill="var(--bot-avatar-core)" stroke="none" />
          </g>
        )}
      </svg>
    </span>
  );
}
