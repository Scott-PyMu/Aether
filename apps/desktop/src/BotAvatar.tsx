/**
 * Bot 头像（ADR-047 T4-1/T4-2/T4-3，Grok Bot 风格）：
 *
 * - 设置页、@ 菜单、Bot 侧栏与主界面统一使用彩色变形团子 + 眼睛的图标，不读取头像文件；
 * - 形状由 SDF 采样生成（22 种圆润形状），颜色沿用 Grok Bot 调色板；
 * - `avatar_ref` 可保存 `icon://robot/<shape>/<rrggbb>` 自定义形状与颜色；
 * - 等待批准时切换为 “!” 形态；Bot 界面按状态播放 CSS 动效（仅 transform/opacity）；
 * - prefers-reduced-motion 下停止循环，保留静态状态色与环。
 */
import type { CSSProperties } from "react";

export type BotIconKind = "assistant" | "code" | "review" | "plan" | "research";

export type BotAvatarShape =
  | "circle"
  | "cloud"
  | "diamond"
  | "sparkle"
  | "clover"
  | "pebble"
  | "flower"
  | "drop"
  | "pill"
  | "triangle"
  | "pentagon"
  | "gear"
  | "hexagon"
  | "egg"
  | "squircle"
  | "octagon"
  | "star"
  | "heart"
  | "ghost"
  | "blob"
  | "shield"
  | "leaf";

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
export const DEFAULT_BOT_AVATAR_SHAPE: BotAvatarShape = "circle";

/** Grok Bot 新建 Bot 弹窗中的 13 种形状（默认选择器）。 */
export const BOT_AVATAR_PICKER_SHAPES: readonly BotAvatarShape[] = [
  "circle",
  "cloud",
  "diamond",
  "sparkle",
  "clover",
  "pebble",
  "flower",
  "drop",
  "pill",
  "triangle",
  "pentagon",
  "gear",
  "hexagon",
];

/** “更多形状”中的 9 种扩展形状。 */
export const BOT_AVATAR_EXTRA_SHAPES: readonly BotAvatarShape[] = [
  "egg",
  "squircle",
  "octagon",
  "star",
  "heart",
  "ghost",
  "blob",
  "shield",
  "leaf",
];

export const BOT_AVATAR_SHAPES: readonly BotAvatarShape[] = [
  ...BOT_AVATAR_PICKER_SHAPES,
  ...BOT_AVATAR_EXTRA_SHAPES,
];

/** Grok Bot 新建 Bot 弹窗中的 11 个颜色。 */
export const BOT_AVATAR_PICKER_COLORS: readonly BotAvatarColorOption[] = [
  { name: "black", value: "#111111" },
  { name: "brown", value: "#8e5b34" },
  { name: "red", value: "#ff263c" },
  { name: "tangerine", value: "#ff6a00" },
  { name: "orange", value: "#ff9800" },
  { name: "green", value: "#00c972" },
  { name: "teal", value: "#00b5a6" },
  { name: "blue", value: "#1084fe" },
  { name: "purple", value: "#9159fe" },
  { name: "pink", value: "#ff2f9a" },
  { name: "gray", value: "#7a7a7a" },
];

/** “更多颜色”中的 9 个扩展颜色。 */
export const BOT_AVATAR_EXTRA_COLORS: readonly BotAvatarColorOption[] = [
  { name: "yellow", value: "#ffc700" },
  { name: "lime", value: "#7ed321" },
  { name: "sky", value: "#2bb5f0" },
  { name: "indigo", value: "#5e5ce6" },
  { name: "coral", value: "#ff6b5e" },
  { name: "mint", value: "#3ddcb0" },
  { name: "lavender", value: "#b98cff" },
  { name: "navy", value: "#1f3a93" },
  { name: "white", value: "#f4f4f4" },
];

export const BOT_AVATAR_COLORS: readonly BotAvatarColorOption[] = [
  ...BOT_AVATAR_PICKER_COLORS,
  ...BOT_AVATAR_EXTRA_COLORS,
];

/** 兼容旧版已保存的 `icon://robot/<style>/...` 机器人样式名。 */
const LEGACY_SHAPE_ALIASES: Record<string, BotAvatarShape> = {
  classic: "circle",
  visor: "hexagon",
  bolt: "gear",
  mini: "cloud",
  burst: "gear",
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
  assistant: "#ff263c",
  code: "#1084fe",
  review: "#00c972",
  plan: "#ff9800",
  research: "#9159fe",
};

const DEFAULT_SHAPE_BY_KIND: Record<BotIconKind, BotAvatarShape> = {
  assistant: "circle",
  code: "hexagon",
  review: "sparkle",
  plan: "diamond",
  research: "drop",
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

/** Grok Bot 眼睛配色：高亮度底色用深色眼睛，其余用白色眼睛。 */
export function botAvatarEyeColor(color: string): string {
  const normalized = normalizeBotAvatarColor(color) ?? "#111111";
  const red = Number.parseInt(normalized.slice(1, 3), 16);
  const green = Number.parseInt(normalized.slice(3, 5), 16);
  const blue = Number.parseInt(normalized.slice(5, 7), 16);
  const luminance = (0.299 * red + 0.587 * green + 0.114 * blue) / 255;
  return luminance > 0.82 ? "#1a1a1a" : "#ffffff";
}

function parseAvatarShape(value: string | undefined): BotAvatarShape | undefined {
  if (value === undefined) return undefined;
  const key = value.trim().toLowerCase();
  if ((BOT_AVATAR_SHAPES as readonly string[]).includes(key)) {
    return key as BotAvatarShape;
  }
  return LEGACY_SHAPE_ALIASES[key];
}

/** 解析 `avatar_ref`：旧文件路径或空值回退默认圆形，并由调用方套用角色默认形状/颜色。 */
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
/* Grok Bot 形状 SDF（采样为归一化轮廓点，再转 Catmull-Rom 贝塞尔路径）   */
/* ------------------------------------------------------------------ */

type Sdf = (x: number, y: number) => number;

interface BotAvatarShapeDef {
  sdf: Sdf;
  /** 眼睛在形状中的锚点 [x, y, scale]。 */
  eye?: readonly [number, number, number];
}

const POINT_COUNT = 48;
const TAU = Math.PI * 2;
const DEG = Math.PI / 180;

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

function length(x: number, y: number): number {
  return Math.sqrt(x * x + y * y);
}

function smoothMin(a: number, b: number, k: number): number {
  const h = Math.max(k - Math.abs(a - b), 0) / k;
  return Math.min(a, b) - h * h * k * 0.25;
}

const circleSdf =
  (cx: number, cy: number, r: number): Sdf =>
  (x, y) =>
    length(x - cx, y - cy) - r;

const rotateSdf = (f: Sdf, angle: number): Sdf => {
  const c = Math.cos(-angle * DEG);
  const s = Math.sin(-angle * DEG);
  return (x, y) => f(x * c - y * s, x * s + y * c);
};

const roundSdf =
  (f: Sdf, r: number): Sdf =>
  (x, y) =>
    f(x, y) - r;

const unionSdf =
  (k: number, ...fs: Sdf[]): Sdf =>
  (x, y) => {
    let d = fs[0]!(x, y);
    for (let i = 1; i < fs.length; i++) {
      d = smoothMin(d, fs[i]!(x, y), k);
    }
    return d;
  };

function polygonSdf(v: readonly (readonly [number, number])[]): Sdf {
  const n = v.length;
  return (px, py) => {
    let d = (px - v[0]![0]) ** 2 + (py - v[0]![1]) ** 2;
    let s = 1;
    for (let i = 0, j = n - 1; i < n; j = i, i++) {
      const ex = v[j]![0] - v[i]![0];
      const ey = v[j]![1] - v[i]![1];
      const wx = px - v[i]![0];
      const wy = py - v[i]![1];
      const t = clamp((wx * ex + wy * ey) / (ex * ex + ey * ey), 0, 1);
      const bx = wx - ex * t;
      const by = wy - ey * t;
      d = Math.min(d, bx * bx + by * by);
      const c1 = py >= v[i]![1];
      const c2 = py < v[j]![1];
      const c3 = ex * wy > ey * wx;
      if ((c1 && c2 && c3) || (!c1 && !c2 && !c3)) s = -s;
    }
    return s * Math.sqrt(d);
  };
}

function ngonSdf(n: number, rot: number, rounding: number, inner?: number): Sdf {
  const pts: [number, number][] = [];
  const steps = inner ? n * 2 : n;
  for (let i = 0; i < steps; i++) {
    const a = (rot - 90) * DEG + (TAU * i) / steps;
    const r = inner && i % 2 ? inner : 1;
    pts.push([Math.cos(a) * (r - rounding), Math.sin(a) * (r - rounding)]);
  }
  return roundSdf(polygonSdf(pts), rounding);
}

function segmentSdf(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  r: number,
): Sdf {
  return (x, y) => {
    const pax = x - ax;
    const pay = y - ay;
    const bax = bx - ax;
    const bay = by - ay;
    const h = clamp((pax * bax + pay * bay) / (bax * bax + bay * bay), 0, 1);
    return length(pax - bax * h, pay - bay * h) - r;
  };
}

/** 两个不同半径圆的凸包（卵石形）。 */
function unevenCapsuleSdf(r1: number, r2: number, h: number): Sdf {
  return (xIn, yIn) => {
    const x = Math.abs(xIn);
    const y = -yIn;
    const b = (r1 - r2) / h;
    const a = Math.sqrt(1 - b * b);
    const k = -b * x + a * y;
    if (k < 0) return length(x, y) - r1;
    if (k > a * h) return length(x, y - h) - r2;
    return a * x + b * y - r1;
  };
}

function heartRawSdf(x: number, yIn: number): number {
  const xAbs = Math.abs(x);
  if (yIn + xAbs > 1) {
    return length(xAbs - 0.25, yIn - 0.75) - Math.SQRT2 / 4;
  }
  const m = 0.5 * Math.max(xAbs + yIn, 0);
  return (
    Math.sqrt(
      Math.min(
        xAbs * xAbs + (yIn - 1) ** 2,
        (xAbs - m) ** 2 + (yIn - m) ** 2,
      ),
    ) * Math.sign(xAbs - yIn)
  );
}

function heartSdf(): Sdf {
  return roundSdf(
    (x, y) => heartRawSdf(x * 0.95, 0.42 - y * 0.95),
    0.06,
  );
}

const SHAPE_DEFS: Record<BotAvatarShape, BotAvatarShapeDef> = {
  circle: { sdf: circleSdf(0, 0, 1) },
  cloud: {
    sdf: unionSdf(
      0.08,
      circleSdf(-0.5, 0.12, 0.42),
      circleSdf(-0.08, -0.26, 0.5),
      circleSdf(0.44, -0.1, 0.45),
      circleSdf(0.36, 0.36, 0.4),
      circleSdf(-0.12, 0.36, 0.42),
      circleSdf(0, 0, 0.5),
    ),
  },
  diamond: { sdf: rotateSdf(ngonSdf(4, 45, 0.32), 14) },
  sparkle: { sdf: ngonSdf(4, 0, 0.22, 0.52), eye: [0, -0.02, 0.75] },
  clover: {
    sdf: unionSdf(
      0.18,
      circleSdf(0, -0.5, 0.48),
      circleSdf(0.5, 0, 0.48),
      circleSdf(0, 0.5, 0.48),
      circleSdf(-0.5, 0, 0.48),
      circleSdf(0, 0, 0.5),
    ),
  },
  pebble: {
    sdf: rotateSdf(unevenCapsuleSdf(0.66, 0.36, 0.5), -112),
    eye: [0.18, -0.08, 1],
  },
  flower: {
    sdf: unionSdf(
      0.05,
      circleSdf(0, 0, 0.62),
      ...Array.from({ length: 8 }, (_, i) =>
        circleSdf(
          Math.cos((i * TAU) / 8 + 0.2) * 0.64,
          Math.sin((i * TAU) / 8 + 0.2) * 0.64,
          0.33,
        ),
      ),
    ),
  },
  drop: {
    sdf: unionSdf(0.75, circleSdf(0.12, 0.14, 0.72), circleSdf(-0.56, -0.62, 0.12)),
    eye: [0.18, -0.02, 1],
  },
  pill: {
    sdf: rotateSdf(segmentSdf(-0.48, 0, 0.48, 0, 0.5), -16),
    eye: [0.18, -0.12, 0.95],
  },
  triangle: {
    sdf: rotateSdf(ngonSdf(3, 90, 0.3), -8),
    eye: [0.02, -0.08, 0.85],
  },
  pentagon: { sdf: rotateSdf(ngonSdf(5, 0, 0.26), -10) },
  gear: { sdf: ngonSdf(8, 0, 0.14, 0.74), eye: [0.08, -0.12, 0.9] },
  hexagon: { sdf: rotateSdf(ngonSdf(6, 0, 0.26), 8) },
  egg: {
    sdf: unionSdf(0.6, circleSdf(0, 0.14, 0.8), circleSdf(0, -0.3, 0.56)),
    eye: [0.14, -0.22, 1],
  },
  squircle: { sdf: ngonSdf(4, 45, 0.42) },
  octagon: { sdf: ngonSdf(8, 22.5, 0.2) },
  star: { sdf: ngonSdf(5, 0, 0.16, 0.55), eye: [0, 0.02, 0.78] },
  heart: { sdf: heartSdf(), eye: [0.04, -0.06, 0.9] },
  ghost: {
    sdf: unionSdf(
      0.12,
      segmentSdf(0, -0.2, 0, 0.35, 0.72),
      circleSdf(-0.5, 0.72, 0.24),
      circleSdf(0, 0.74, 0.24),
      circleSdf(0.5, 0.72, 0.24),
    ),
    eye: [0.1, -0.3, 1],
  },
  blob: {
    sdf: unionSdf(
      0.5,
      circleSdf(-0.3, 0.15, 0.65),
      circleSdf(0.3, -0.1, 0.62),
      circleSdf(0.15, 0.35, 0.5),
    ),
  },
  shield: {
    sdf: roundSdf(
      polygonSdf([
        [-0.7, -0.68],
        [0.7, -0.68],
        [0.7, 0.1],
        [0, 0.72],
        [-0.7, 0.1],
      ]),
      0.26,
    ),
    eye: [0.1, -0.18, 1],
  },
  leaf: {
    sdf: rotateSdf(
      (x, y) => Math.max(length(x - 0.55, y) - 1.05, length(x + 0.55, y) - 1.05),
      35,
    ),
  },
};

function sampleSdf(f: Sdf): number[] {
  const pts = new Array<number>(POINT_COUNT * 2).fill(0);
  for (let i = 0; i < POINT_COUNT; i++) {
    const a = -Math.PI / 2 + (TAU * i) / POINT_COUNT;
    const dx = Math.cos(a);
    const dy = Math.sin(a);
    let t = 0;
    while (t < 3 && f(dx * t, dy * t) < 0) t += 0.02;
    let lo = Math.max(0, t - 0.02);
    let hi = t;
    for (let k = 0; k < 14; k++) {
      const m = (lo + hi) / 2;
      if (f(dx * m, dy * m) < 0) lo = m;
      else hi = m;
    }
    pts[i * 2] = dx * hi;
    pts[i * 2 + 1] = dy * hi;
  }
  return pts;
}

function normalizePoints(pts: number[]): number[] {
  let x0 = Number.POSITIVE_INFINITY;
  let x1 = Number.NEGATIVE_INFINITY;
  let y0 = Number.POSITIVE_INFINITY;
  let y1 = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < POINT_COUNT; i++) {
    const x = pts[i * 2]!;
    const y = pts[i * 2 + 1]!;
    x0 = Math.min(x0, x);
    x1 = Math.max(x1, x);
    y0 = Math.min(y0, y);
    y1 = Math.max(y1, y);
  }
  const cx = (x0 + x1) / 2;
  const cy = (y0 + y1) / 2;
  const scale = 1 / Math.max((x1 - x0) / 2, (y1 - y0) / 2);
  const out = new Array<number>(POINT_COUNT * 2);
  for (let i = 0; i < POINT_COUNT; i++) {
    out[i * 2] = (pts[i * 2]! - cx) * scale;
    out[i * 2 + 1] = (pts[i * 2 + 1]! - cy) * scale;
  }
  return out;
}

function pathFromPoints(p: number[]): string {
  const x = (i: number) => p[((i + POINT_COUNT) % POINT_COUNT) * 2]!;
  const y = (i: number) => p[((i + POINT_COUNT) % POINT_COUNT) * 2 + 1]!;
  let d = `M${x(0).toFixed(3)} ${y(0).toFixed(3)}`;
  for (let i = 0; i < POINT_COUNT; i++) {
    const c1x = x(i) + (x(i + 1) - x(i - 1)) / 6;
    const c1y = y(i) + (y(i + 1) - y(i - 1)) / 6;
    const c2x = x(i + 1) - (x(i + 2) - x(i)) / 6;
    const c2y = y(i + 1) - (y(i + 2) - y(i)) / 6;
    d += `C${c1x.toFixed(3)} ${c1y.toFixed(3)} ${c2x.toFixed(3)} ${c2y.toFixed(3)} ${x(i + 1).toFixed(3)} ${y(i + 1).toFixed(3)}`;
  }
  return d + "Z";
}

const shapePathCache = new Map<BotAvatarShape, string>();

/** 生成形状的 SVG path（按需采样并缓存）。 */
export function botShapePath(shape: BotAvatarShape): string {
  const key = parseAvatarShape(shape) ?? DEFAULT_BOT_AVATAR_SHAPE;
  const cached = shapePathCache.get(key);
  if (cached !== undefined) return cached;
  const path = pathFromPoints(normalizePoints(sampleSdf(SHAPE_DEFS[key].sdf)));
  shapePathCache.set(key, path);
  return path;
}

function shapeEye(shape: BotAvatarShape): readonly [number, number, number] {
  return SHAPE_DEFS[shape].eye ?? [0.12, -0.16, 1];
}

function eyeGeometry(eye: readonly [number, number, number]) {
  const [anchorX, anchorY, eyeScale] = eye;
  const width = 0.15 * eyeScale;
  const height = 0.4 * eyeScale;
  const gap = 0.36 * eyeScale;
  return {
    width,
    height,
    gap,
    cx: anchorX + 0.35 * 0.34 * eyeScale,
    cy: anchorY - 0.35 * 0.34 * eyeScale,
  };
}

/** 设置页形状选择器里的小图标（轮廓 + 眼睛，无动画）。 */
export function BotShapeIcon({
  shape,
  className,
}: {
  shape: BotAvatarShape;
  className?: string;
}) {
  const resolved = parseAvatarShape(shape) ?? DEFAULT_BOT_AVATAR_SHAPE;
  const eye = eyeGeometry(shapeEye(resolved));
  return (
    <svg
      className={className ? `bot-shape-icon ${className}` : "bot-shape-icon"}
      viewBox="-1.12 -1.12 2.24 2.24"
      aria-hidden="true"
    >
      <path d={botShapePath(resolved)} />
      <g
        className="bot-shape-icon-eyes"
        transform={`translate(${eye.cx.toFixed(3)} ${eye.cy.toFixed(3)}) rotate(-18)`}
      >
        <rect
          className="bot-shape-icon-eye"
          x={(-eye.gap / 2 - eye.width / 2).toFixed(3)}
          y={(-eye.height / 2).toFixed(3)}
          width={eye.width.toFixed(3)}
          height={eye.height.toFixed(3)}
          rx={(eye.width / 2).toFixed(3)}
        />
        <rect
          className="bot-shape-icon-eye"
          x={(eye.gap / 2 - eye.width / 2).toFixed(3)}
          y={(-eye.height / 2).toFixed(3)}
          width={eye.width.toFixed(3)}
          height={eye.height.toFixed(3)}
          rx={(eye.width / 2).toFixed(3)}
        />
      </g>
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
  const eyeColor = botAvatarEyeColor(color);
  const style = {
    "--bot-avatar-accent": color,
    "--bot-avatar-eye": eyeColor,
  } as CSSProperties;
  const eye = eyeGeometry(shapeEye(shape));
  const alert = state === "waiting_permission";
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
      <svg className="bot-avatar-glyph" viewBox="-1.12 -1.12 2.24 2.24">
        {alert ? (
          <g className="bot-avatar-exclamation">
            <line
              x1="0.14"
              y1="-0.95"
              x2="0"
              y2="0.22"
              stroke="currentColor"
              strokeWidth="0.38"
              strokeLinecap="round"
            />
            <circle cx="-0.03" cy="0.62" r="0.19" fill="currentColor" />
          </g>
        ) : (
          <>
            <path className="bot-avatar-shape" d={botShapePath(shape)} />
            <g
              className="bot-avatar-eyes"
              transform={`translate(${eye.cx.toFixed(3)} ${eye.cy.toFixed(3)}) rotate(-18)`}
              fill="var(--bot-avatar-eye)"
            >
              <rect
                className="bot-eye"
                x={(-eye.gap / 2 - eye.width / 2).toFixed(3)}
                y={(-eye.height / 2).toFixed(3)}
                width={eye.width.toFixed(3)}
                height={eye.height.toFixed(3)}
                rx={(eye.width / 2).toFixed(3)}
              />
              <rect
                className="bot-eye"
                x={(eye.gap / 2 - eye.width / 2).toFixed(3)}
                y={(-eye.height / 2).toFixed(3)}
                width={eye.width.toFixed(3)}
                height={eye.height.toFixed(3)}
                rx={(eye.width / 2).toFixed(3)}
              />
            </g>
          </>
        )}
      </svg>
    </span>
  );
}
