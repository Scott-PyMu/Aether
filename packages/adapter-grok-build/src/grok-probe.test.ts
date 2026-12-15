import { describe, expect, it } from "vitest";

import {
  GROK_ENV_STRIP,
  GrokProbeError,
  parseAuthJson,
  parseAuthText,
  parseLoginOutput,
  parseModelsOutput,
  parseVersionOutput,
  resolveBinary,
  resolveGrokBinary,
  sanitizeGrokEnv,
  stripAnsi,
} from "./grok-probe";

describe("Grok 探测解析（ADR-046）", () => {
  it("解析 grok models 纯文本并置顶 Auto", () => {
    const output = `
Available models

gpt-5 - GPT-5
auto - Auto
composer-2-fast - Composer 2 Fast (current, default)
sonnet-4-thinking - Claude Sonnet 4 Thinking
Tip: use --model <id>
`;
    const models = parseModelsOutput(output);
    expect(models[0]).toEqual({ id: "auto", display_name: "Auto", default: true });
    expect(models.map((entry) => entry.id)).toEqual([
      "auto",
      "gpt-5",
      "composer-2-fast",
      "sonnet-4-thinking",
    ]);
    expect(models.find((entry) => entry.id === "composer-2-fast")?.display_name).toBe(
      "Composer 2 Fast",
    );
  });

  it("无 auto 时补 Auto；忽略头部/Tip/空行/坏行", () => {
    const models = parseModelsOutput(
      "Available models\n\nfoo - Foo\nnot a model line\nbar-baz - Bar Baz\n",
    );
    expect(models.map((entry) => entry.id)).toEqual(["auto", "foo", "bar-baz"]);
  });

  it("去 ANSI 并解析版本", () => {
    expect(stripAnsi("\u001b[32mgrok 2.0.13\u001b[0m")).toBe("grok 2.0.13");
    expect(parseVersionOutput("\u001b[32mgrok 2.0.13\u001b[0m\n")).toBe("2.0.13");
  });

  it("解析 about/whoami JSON 登录态", () => {
    expect(parseAuthJson('{"isAuthenticated":true,"email":"a@b.com"}')).toEqual({
      authenticated: true,
      account: "a@b.com",
    });
    expect(parseAuthJson('{"authenticated":false}')).toEqual({ authenticated: false });
    expect(parseAuthJson('{"user":{"email":"u@example.com"}}')).toEqual({
      authenticated: true,
      account: "u@example.com",
    });
    expect(parseAuthJson('{"status":"authenticated","email":"s@b.com"}')).toEqual({
      authenticated: true,
      account: "s@b.com",
    });
    expect(parseAuthJson('{"status":"not_logged_in"}')).toEqual({
      authenticated: false,
    });
    expect(parseAuthJson("not json")).toBeNull();
  });

  it("文本登录态判定", () => {
    expect(parseAuthText("Not logged in. Run grok login")).toEqual({ authenticated: false });
    expect(parseAuthText("Logged in as a@b.com")).toEqual({
      authenticated: true,
      account: "a@b.com",
    });
  });

  it("解析设备码/URL", () => {
    const parsed = parseLoginOutput(
      "Open https://grok.com/device?code=ABCD-1234 and enter code: ABCD-1234\n",
    );
    expect(parsed.loginUrl).toBe("https://grok.com/device?code=ABCD-1234");
    expect(parsed.deviceCode).toBe("ABCD-1234");
  });

  it("剥离 API key / broker 环境变量", () => {
    const env = {
      PATH: "/bin",
      XAI_API_KEY: "x",
      CURSOR_API_KEY: "c",
      CURSOR_AUTH_TOKEN: "t",
      AETHER_CREDENTIAL_BROKER: "broker",
      KEEP: "1",
    };
    const sanitized = sanitizeGrokEnv(env);
    for (const key of GROK_ENV_STRIP) expect(sanitized[key]).toBeUndefined();
    expect(sanitized.PATH).toBe("/bin");
    expect(sanitized.KEEP).toBe("1");
  });

  it("解析二进制：显式 env 优先，grok 先于 cursor-agent", () => {
    const existing = new Set(["C:\\bin\\grok.exe", "C:\\bin\\cursor-agent.exe"]);
    const exists = (path: string) => existing.has(path);
    expect(
      resolveBinary("grok", { PATH: "C:\\bin", PATHEXT: ".EXE;.CMD" }, exists),
    ).toBe("C:\\bin\\grok.exe");
    expect(
      resolveGrokBinary(
        { PATH: "C:\\bin", PATHEXT: ".EXE;.CMD", AETHER_GROK_BIN: "C:\\bin\\grok.exe" },
        exists,
      ),
    ).toBe("C:\\bin\\grok.exe");
  });

  it("GrokProbeError 携带业务码", () => {
    const error = new GrokProbeError("未登录", "runtime_auth_required");
    expect(error.businessCode).toBe("runtime_auth_required");
  });
});
