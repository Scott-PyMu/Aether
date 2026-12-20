/**
 * Bot 头像（ADR-047 T4-1/T4-2/T4-3，Aether 星灵）：
 *
 * - 设置页、@ 菜单、Bot 侧栏与主界面统一使用原创拟人小精灵头像，不读取头像文件；
 * - 22 种原创轮廓（14 个默认 + 8 个扩展），搭配 20 个原创预设颜色；
 * - `avatar_ref` 保存 `icon://robot/<shape>/<rrggbb>` 自定义形状与颜色；
 * - 等待批准 / 暂停时切换表情与角标；Bot 界面按状态播放 CSS 动效（仅 transform/opacity）；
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
  | "puff"
  | "cat"
  | "bunny"
  | "bear"
  | "pear"
  | "mushroom"
  | "gem"
  | "kite"
  | "candy"
  | "bean";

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

/** 默认选择器中的 14 种星灵轮廓。 */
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
  "puff",
  "cat",
];

/** “更多形状”中的 8 种扩展轮廓。 */
export const BOT_AVATAR_EXTRA_SHAPES: readonly BotAvatarShape[] = [
  "bunny",
  "bear",
  "pear",
  "mushroom",
  "gem",
  "kite",
  "candy",
  "bean",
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
  cloud: "puff",
  clover: "candy",
  pebble: "bean",
  flower: "leaf",
  pill: "squircle",
  gear: "burst",
  egg: "drop",
  heart: "drop",
  ghost: "puff",
  blob: "squircle",
  sparkle: "burst",
  visor: "shield",
  ring: "circle",
  bolt: "puff",
  arch: "mushroom",
  cross: "star",
  tiles: "squircle",
  arrow: "puff",
  comet: "candy",
  wave: "bean",
  sprout: "leaf",
  bell: "mushroom",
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

/** 表情墨色：高亮度底色用深色，其余用白色。 */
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
/* Aether 星灵轮廓：在 [-1, 1] 坐标系内定义 22 种原创几何路径           */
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
  puff: "M-0.6 0.5 C-0.92 0.5 -0.98 0.12 -0.7 0.04 C-0.78 -0.3 -0.4 -0.48 -0.14 -0.26 C0 -0.68 0.52 -0.68 0.56 -0.24 C0.88 -0.32 0.98 0.04 0.7 0.14 C0.92 0.42 0.6 0.62 0.38 0.46 C0.12 0.58 -0.34 0.58 -0.6 0.5 Z",
  cat: "M-0.6 -0.88 L-0.16 -0.5 C-0.06 -0.52 0.06 -0.52 0.16 -0.5 L0.6 -0.88 L0.76 -0.32 C0.88 -0.1 0.9 0.12 0.86 0.28 C0.78 0.68 0.42 0.88 0 0.88 C-0.42 0.88 -0.78 0.68 -0.86 0.28 C-0.9 0.12 -0.88 -0.1 -0.76 -0.32 Z",
  bunny:
    "M-0.32 -0.16 C-0.58 -0.42 -0.66 -0.92 -0.4 -0.98 C-0.18 -1.02 -0.1 -0.6 -0.08 -0.3 C-0.04 -0.26 0.04 -0.26 0.08 -0.3 C0.1 -0.6 0.18 -1.02 0.4 -0.98 C0.66 -0.92 0.58 -0.42 0.32 -0.16 C0.64 0.02 0.8 0.32 0.76 0.52 C0.7 0.78 0.38 0.9 0 0.9 C-0.38 0.9 -0.7 0.78 -0.76 0.52 C-0.8 0.32 -0.64 0.02 -0.32 -0.16 Z",
  bear: "M-0.7 -0.34 C-0.96 -0.42 -0.98 -0.82 -0.68 -0.9 C-0.48 -0.96 -0.28 -0.82 -0.18 -0.62 C-0.06 -0.64 0.06 -0.64 0.18 -0.62 C0.28 -0.82 0.48 -0.96 0.68 -0.9 C0.98 -0.82 0.96 -0.42 0.7 -0.34 C0.88 -0.1 0.9 0.32 0.74 0.54 C0.56 0.8 0.28 0.9 0 0.9 C-0.28 0.9 -0.56 0.8 -0.74 0.54 C-0.9 0.32 -0.88 -0.1 -0.7 -0.34 Z",
  pear: "M0 -0.9 C0.3 -0.9 0.42 -0.58 0.42 -0.36 C0.76 -0.1 0.84 0.28 0.72 0.54 C0.6 0.8 0.3 0.9 0 0.9 C-0.3 0.9 -0.6 0.8 -0.72 0.54 C-0.84 0.28 -0.76 -0.1 -0.42 -0.36 C-0.42 -0.58 -0.3 -0.9 0 -0.9 Z",
  mushroom:
    "M-0.86 0.1 C-0.86 -0.54 -0.46 -0.9 0 -0.9 C0.46 -0.9 0.86 -0.54 0.86 0.1 C0.86 0.24 0.76 0.3 0.6 0.3 L0.32 0.3 L0.32 0.58 C0.32 0.76 0.2 0.88 0 0.88 C-0.2 0.88 -0.32 0.76 -0.32 0.58 L-0.32 0.3 L-0.6 0.3 C-0.76 0.3 -0.86 0.24 -0.86 0.1 Z",
  gem: polygonPath([
    [-0.42, -0.86],
    [0.42, -0.86],
    [0.86, -0.24],
    [0, 0.9],
    [-0.86, -0.24],
  ]),
  kite: polygonPath([
    [0, -0.94],
    [0.64, 0.1],
    [0, 0.9],
    [-0.64, 0.1],
  ]),
  candy:
    "M-0.5 -0.52 C-0.72 -0.72 -0.94 -0.7 -0.94 -0.44 C-0.94 -0.22 -0.84 -0.06 -0.76 0 C-0.84 0.06 -0.94 0.22 -0.94 0.44 C-0.94 0.7 -0.72 0.72 -0.5 0.52 C-0.34 0.74 -0.1 0.8 0 0.8 C0.1 0.8 0.34 0.74 0.5 0.52 C0.72 0.72 0.94 0.7 0.94 0.44 C0.94 0.22 0.84 0.06 0.76 0 C0.84 -0.06 0.94 -0.22 0.94 -0.44 C0.94 -0.7 0.72 -0.72 0.5 -0.52 C0.34 -0.74 0.1 -0.8 0 -0.8 C-0.1 -0.8 -0.34 -0.74 -0.5 -0.52 Z",
  bean: "M0 -0.78 C0.46 -0.9 0.86 -0.56 0.82 -0.14 C0.78 0.34 0.42 0.86 -0.08 0.84 C-0.52 0.82 -0.86 0.42 -0.8 -0.04 C-0.76 -0.38 -0.46 -0.68 0 -0.78 Z",
};

/** 每种轮廓的表情锚点 [x, y, scale]。 */
const SHAPE_FACES: Record<BotAvatarShape, readonly [number, number, number]> = {
  squircle: [0, 0.04, 0.92],
  circle: [0, 0.04, 0.92],
  hexagon: [0, 0.04, 0.9],
  diamond: [0, 0.02, 0.8],
  triangle: [0, 0.18, 0.78],
  pentagon: [0, 0.08, 0.86],
  octagon: [0, 0.04, 0.9],
  shield: [0, 0.02, 0.88],
  burst: [0, 0.04, 0.82],
  star: [0, 0.04, 0.68],
  leaf: [0, 0.03, 0.82],
  drop: [0, 0.2, 0.82],
  puff: [0, 0.08, 0.8],
  cat: [0, 0.14, 0.84],
  bunny: [0, 0.2, 0.82],
  bear: [0, 0.1, 0.86],
  pear: [0, 0.2, 0.8],
  mushroom: [0, -0.14, 0.78],
  gem: [0, 0.02, 0.82],
  kite: [0, 0.08, 0.72],
  candy: [0, 0.02, 0.72],
  bean: [0, 0.04, 0.82],
};

const shapePathCache = new Map<BotAvatarShape, string>();

/** 生成星灵轮廓的 SVG path（按需缓存）。 */
export function botShapePath(shape: BotAvatarShape): string {
  const key = parseAvatarShape(shape) ?? DEFAULT_BOT_AVATAR_SHAPE;
  const cached = shapePathCache.get(key);
  if (cached !== undefined) return cached;
  const path = SHAPE_PATHS[key];
  shapePathCache.set(key, path);
  return path;
}

type FaceMood = "normal" | "alert" | "paused";

/** 拟人表情：圆眼、腮红与嘴；等待批准 / 暂停时切换表情。 */
function AvatarFace({ shape, mood }: { shape: BotAvatarShape; mood: FaceMood }) {
  const [ax, ay, scale] = SHAPE_FACES[shape];
  const eyeX = 0.285;
  const eyeY = -0.04;
  const alert = mood === "alert";
  const paused = mood === "paused";
  const pupilDx = alert ? 0 : 0.015;
  const pupilDy = alert ? -0.035 : 0.015;
  return (
    <g
      className="bot-avatar-face"
      transform={`translate(${round(ax)} ${round(ay)}) scale(${round(scale)})`}
    >
      <ellipse className="bot-avatar-blush" cx="-0.46" cy="0.13" rx="0.12" ry="0.07" />
      <ellipse className="bot-avatar-blush" cx="0.46" cy="0.13" rx="0.12" ry="0.07" />
      {paused ? (
        <g className="bot-avatar-lids">
          <path
            className="bot-avatar-lid"
            d={`M${round(-eyeX - 0.09)} ${round(eyeY)} Q${round(-eyeX)} ${round(eyeY + 0.09)} ${round(-eyeX + 0.09)} ${round(eyeY)}`}
            strokeWidth="0.055"
          />
          <path
            className="bot-avatar-lid"
            d={`M${round(eyeX - 0.09)} ${round(eyeY)} Q${round(eyeX)} ${round(eyeY + 0.09)} ${round(eyeX + 0.09)} ${round(eyeY)}`}
            strokeWidth="0.055"
          />
        </g>
      ) : (
        <g className="bot-avatar-eyes-blink">
          {[-eyeX, eyeX].map((cx) => (
            <g key={cx}>
              <circle className="bot-avatar-eye" cx={round(cx)} cy={round(eyeY)} r="0.2" />
              <circle
                className="bot-avatar-pupil"
                cx={round(cx + pupilDx)}
                cy={round(eyeY + pupilDy)}
                r="0.11"
              />
              <circle
                className="bot-avatar-shine"
                cx={round(cx + pupilDx - 0.04)}
                cy={round(eyeY + pupilDy - 0.045)}
                r="0.038"
              />
            </g>
          ))}
        </g>
      )}
      {alert ? (
        <ellipse className="bot-avatar-mouth-open" cx="0" cy="0.23" rx="0.07" ry="0.09" />
      ) : (
        <path
          className="bot-avatar-mouth"
          d={
            paused
              ? "M-0.08 0.22 Q0 0.25 0.08 0.22"
              : "M-0.12 0.18 Q0 0.31 0.12 0.18"
          }
          strokeWidth="0.055"
        />
      )}
    </g>
  );
}

/** 设置页形状选择器里的小图标（轮廓 + 表情，无动画）。 */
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
        className="bot-avatar-shape"
        d={botShapePath(resolved)}
        fillRule="evenodd"
      />
      <AvatarFace shape={resolved} mood="normal" />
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
        <path
          className="bot-avatar-shape"
          d={botShapePath(shape)}
          fillRule="evenodd"
        />
        <AvatarFace shape={shape} mood={mood} />
        {!alert && !paused ? (
          <g transform="translate(0.82 -0.78)">
            <path
              className="bot-avatar-spark"
              d="M0 -0.13 L0.035 -0.035 L0.13 0 L0.035 0.035 L0 0.13 L-0.035 0.035 L-0.13 0 L-0.035 -0.035 Z"
              fill="currentColor"
            />
          </g>
        ) : null}
        {alert ? (
          <g transform="translate(0.7 -0.7)">
            <g className="bot-avatar-alert">
              <circle
                r="0.3"
                fill="var(--bot-avatar-accent)"
                stroke="var(--bot-avatar-ink)"
                strokeWidth="0.06"
              />
              <rect
                x="-0.05"
                y="-0.16"
                width="0.1"
                height="0.2"
                rx="0.05"
                fill="var(--bot-avatar-ink)"
              />
              <circle cy="0.12" r="0.055" fill="var(--bot-avatar-ink)" />
            </g>
          </g>
        ) : null}
        {paused ? (
          <g transform="translate(0.7 -0.7)">
            <g className="bot-avatar-pause">
              <circle
                r="0.3"
                fill="var(--bot-avatar-accent)"
                stroke="var(--bot-avatar-ink)"
                strokeWidth="0.06"
              />
              <rect
                x="-0.13"
                y="-0.12"
                width="0.08"
                height="0.24"
                rx="0.04"
                fill="var(--bot-avatar-ink)"
              />
              <rect
                x="0.05"
                y="-0.12"
                width="0.08"
                height="0.24"
                rx="0.04"
                fill="var(--bot-avatar-ink)"
              />
            </g>
          </g>
        ) : null}
      </svg>
    </span>
  );
}
