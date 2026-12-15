/**
 * Bot 图标头像（ADR-047 T4-1/T4-2/T4-3）：
 *
 * - 设置页与 Bot 界面统一使用角色图标，不读取 avatar_ref 文件；
 * - Bot 界面按工作状态播放对应的 CSS 动效（transform/opacity）；
 * - prefers-reduced-motion 下仅保留静态状态色，不循环运动。
 */
export type BotIconKind = "assistant" | "code" | "review" | "plan" | "research";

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
}

export interface BotAvatarProps {
  bot: BotIdentity;
  state?: BotAvatarState;
  size?: "xs" | "sm" | "md" | "lg";
  animated?: boolean;
  className?: string;
}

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

function matches(text: string, pattern: RegExp): boolean {
  return pattern.test(text);
}

/** 依据内置 Bot、名称与职责描述确定角色图标；自定义 Bot 使用稳定哈希回退。 */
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
  for (const char of `${id}:${bot.name ?? ""}`) {
    hash = (hash * 31 + (char.codePointAt(0) ?? 0)) >>> 0;
  }
  return FALLBACK_ICONS[hash % FALLBACK_ICONS.length] ?? "assistant";
}

function glyphFor(kind: BotIconKind) {
  switch (kind) {
    case "assistant":
      return (
        <>
          <path d="M12 3.2l1.7 5.1 5.1 1.7-5.1 1.7L12 16.8l-1.7-5.1L5.2 10l5.1-1.7L12 3.2z" />
          <path d="M18.8 15.4l.7 2.1 2.1.7-2.1.7-.7 2.1-.7-2.1-2.1-.7 2.1-.7.7-2.1z" />
        </>
      );
    case "code":
      return (
        <>
          <path d="M8.2 7.8L4.5 12l3.7 4.2M15.8 7.8L19.5 12l-3.7 4.2M13.4 6.4l-2.8 11.2" />
        </>
      );
    case "review":
      return (
        <>
          <path d="M12 3l7 2.5v5.2c0 4.3-2.8 7.6-7 9.3-4.2-1.7-7-5-7-9.3V5.5L12 3z" />
          <path d="M8.8 11.8l2.2 2.2 4.2-4.4" />
        </>
      );
    case "plan":
      return (
        <>
          <circle cx="12" cy="12" r="8.5" />
          <path d="M15.5 8.5l-2 5-5 2 2-5 5-2z" />
        </>
      );
    case "research":
      return (
        <>
          <circle cx="10.6" cy="10.6" r="5.4" />
          <path d="M14.7 14.7L19.8 19.8M18.4 4.2l.6 1.6 1.6.6-1.6.6-.6 1.6-.6-1.6-1.6-.6 1.6-.6.6-1.6z" />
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
  return (
    <span
      className={className ? `bot-avatar ${className}` : "bot-avatar"}
      data-testid="bot-avatar"
      data-icon={kind}
      data-state={state}
      data-size={size}
      data-animated={String(animated)}
      aria-hidden="true"
    >
      <span className="bot-avatar-halo" />
      <span className="bot-avatar-ring" />
      <svg className="bot-avatar-glyph" viewBox="0 0 24 24">
        {glyphFor(kind)}
      </svg>
    </span>
  );
}
