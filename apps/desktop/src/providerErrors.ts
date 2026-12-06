/**
 * M11-01 / ADR-041 D-041-7：OpenCode Go 供应商错误分类。
 *
 * 只做“类别 → i18n key”的纯映射，不引入新的 business_code / IPC 错误码。
 * 优先读取后端 `error.data.details.provider_error_kind`；兼容从消息/run.failed
 * 文本识别（用于适配器 CLI 透传的上游错误）。
 */
export const PROVIDER_ERROR_KINDS = [
  "auth",
  "rate_limit",
  "quota",
  "context_window_exceeded",
  "model_deprecated",
  "model_unavailable",
  "region",
  "entitlement",
  "endpoint_unavailable",
] as const;

export type ProviderErrorKind = (typeof PROVIDER_ERROR_KINDS)[number];

const KIND_SET = new Set<string>(PROVIDER_ERROR_KINDS);

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : null;
}

function textOf(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/**
 * 将供应商错误归一化为九类之一；无法识别返回 `null`（调用方回退通用 provider_error）。
 *
 * 顺序重要：Entitlement/Region/Endpoint 先于 Auth，避免 403 被误判为 401；
 * Region 先于 ModelUnavailable，避免 “not available in your country” 误匹配。
 */
export function classifyProviderError(value: unknown): ProviderErrorKind | null {
  const record = asRecord(value);
  const details = asRecord(record?.details);
  const explicit = textOf(details?.provider_error_kind);
  if (explicit && KIND_SET.has(explicit)) {
    return explicit as ProviderErrorKind;
  }

  const text = [
    textOf(value),
    textOf(record?.code),
    textOf(record?.message),
    textOf(record?.error),
  ]
    .join(" ")
    .toLowerCase();
  if (!text.trim()) return null;

  if (/entitlementerror|no go subscription|\bsubscription\b/.test(text)) {
    return "entitlement";
  }
  if (/regionerror|not available in your country|region policy/.test(text)) {
    return "region";
  }
  if (/endpoint is unavailable|endpoint_unavailable/.test(text)) {
    return "endpoint_unavailable";
  }
  if (/model_deprecated|\bdeprecated\b/.test(text)) {
    return "model_deprecated";
  }
  if (
    /model_unavailable|isn't included in opencode go|is not included in opencode go/.test(text)
  ) {
    return "model_unavailable";
  }
  if (/context_window_exceeded|context window|maximum context/.test(text)) {
    return "context_window_exceeded";
  }
  if (/\bquota\b/.test(text)) {
    return "quota";
  }
  if (/rate_limit|rate limit|too many requests|\b429\b/.test(text)) {
    return "rate_limit";
  }
  if (/invalid credential|authentication_error|\b401\b|unauthorized/.test(text)) {
    return "auth";
  }
  return null;
}

/** 九类错误对应的 i18n 前缀；文案键为 `<prefix>.title` / `<prefix>.message`。 */
export function providerErrorI18nKey(kind: ProviderErrorKind): string {
  return `error.provider_kind.${kind}`;
}
