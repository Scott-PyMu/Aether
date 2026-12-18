import { describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  cleanupGrokHome,
  prepareGrokHome,
  renderGrokToolPolicy,
} from "./grok-tool-policy";

describe("ADR-047 T0-1：Grok 原生工具策略", () => {
  it("允许 fs.read+exec 时只放行 Read/Grep/Bash，其余类与 MCP 全部拒绝", () => {
    const config = renderGrokToolPolicy(["fs.read", "exec"]);
    expect(config).toContain('permission_mode = "dontAsk"');
    expect(config).toContain('allow = ["Read", "Grep", "Bash"]');
    expect(config).toContain(
      'deny = ["Edit", "WebFetch", "WebSearch", "MCPTool(*)"]',
    );
  });

  it("空白名单 = 全部拒绝（仍拒绝 MCP）", () => {
    const config = renderGrokToolPolicy([]);
    expect(config).toContain("allow = []");
    expect(config).toContain(
      'deny = ["Read", "Grep", "Edit", "Bash", "WebFetch", "WebSearch", "MCPTool(*)"]',
    );
  });

  it("记忆 MCP 开启时仅放行 aether-memory，其余 MCP 仍由 dontAsk 拒绝", () => {
    const config = renderGrokToolPolicy(["fs.read"], true);
    expect(config).toContain('"MCPTool(aether-memory__*)"');
    expect(config).not.toContain('"MCPTool(*)"');
    expect(config).toContain('permission_mode = "dontAsk"');
  });

  it("物化会话 home 时复制登录态与 config.toml，清理只删临时目录", () => {
    const source = mkdtempSync(join(tmpdir(), "aether-grok-source-"));
    writeFileSync(join(source, "auth.json"), '{"token":"unit"}', "utf8");
    const target = join(mkdtempSync(join(tmpdir(), "aether-grok-target-")), "session-home");
    const home = prepareGrokHome(["fs.read"], source, target);
    try {
      expect(home).toBe(target);
      expect(existsSync(join(home, "auth.json"))).toBe(true);
      expect(readFileSync(join(home, "config.toml"), "utf8")).toContain(
        'allow = ["Read", "Grep"]',
      );
      expect(existsSync(join(source, "auth.json"))).toBe(true);
    } finally {
      cleanupGrokHome(home);
      rmSync(source, { recursive: true, force: true });
    }
    expect(existsSync(home)).toBe(false);
  });

  it("登录态缺失时 fail-closed", () => {
    const source = mkdtempSync(join(tmpdir(), "aether-grok-empty-"));
    try {
      expect(() => prepareGrokHome(["fs.read"], source)).toThrow(/auth\.json/);
    } finally {
      rmSync(source, { recursive: true, force: true });
    }
  });
});
