import { describe, expect, it } from "vitest";

import { classifyProviderError, type ProviderErrorKind } from "./providerErrors";

const CASES: Array<[ProviderErrorKind | null, unknown]> = [
  ["auth", { code: "provider_auth_failed", message: "HTTP 401 Unauthorized" }],
  ["auth", { message: '{"type":"authentication_error","message":"Invalid credential"}' }],
  ["rate_limit", { code: "provider_error", message: "HTTP 429 rate limit" }],
  ["quota", { message: "QUOTA: quota exhausted" }],
  ["context_window_exceeded", { message: "CONTEXT_WINDOW_EXCEEDED" }],
  ["model_deprecated", { message: "MODEL_DEPRECATED: model retired" }],
  [
    "model_unavailable",
    { message: "Model gpt-5.4 isn't included in OpenCode Go." },
  ],
  [
    "region",
    {
      message:
        '{"type":"error","error":{"type":"RegionError","message":"This model is not available in your country"}}',
    },
  ],
  ["entitlement", { message: "EntitlementError: no Go subscription" }],
  ["endpoint_unavailable", { message: "Endpoint is unavailable" }],
  [null, { message: "unknown provider failure" }],
];

describe("M11-01 providerErrors", () => {
  it.each(CASES)("classifies %s", (expected, input) => {
    expect(classifyProviderError(input)).toBe(expected);
  });

  it("details.provider_error_kind 优先于消息文本", () => {
    expect(
      classifyProviderError({
        code: "provider_error",
        message: "401 unauthorized",
        details: { provider_error_kind: "region" },
      }),
    ).toBe("region");
  });

  it("忽略未知 details kind 并回退消息匹配", () => {
    expect(
      classifyProviderError({
        message: "Quota exhausted",
        details: { provider_error_kind: "not_a_kind" },
      }),
    ).toBe("quota");
  });

  it("空值返回 null", () => {
    expect(classifyProviderError(undefined)).toBeNull();
    expect(classifyProviderError(null)).toBeNull();
    expect(classifyProviderError({})).toBeNull();
  });
});
