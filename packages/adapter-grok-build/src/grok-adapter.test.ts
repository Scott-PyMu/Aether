import { describe, expect, it } from "vitest";

import { parseArgs, withDiscoveredArgs } from "./cli";
import {
  GROK_TOOL_CATALOG,
  normalizeAcpModels,
  permissionResourceFor,
  selectPermissionOption,
  toolDefinitions,
} from "./grok-adapter";

describe("Grok 适配器纯逻辑（ADR-046）", () => {
  it("权限资源映射：shell/write/read/net/未知", () => {
    expect(permissionResourceFor("shell", "Shell", { command: "ls" })).toEqual({
      resource: "exec",
      action: "exec",
      target: "ls",
    });
    expect(permissionResourceFor("edit", "Edit", { path: "a.ts" })).toEqual({
      resource: "fs.write",
      action: "write",
      target: "a.ts",
    });
    expect(permissionResourceFor("read", "Read", { path: "a.ts" })).toEqual({
      resource: "fs.read",
      action: "read",
      target: "a.ts",
    });
    expect(permissionResourceFor("webFetch", "WebFetch", { url: "https://x" })).toEqual({
      resource: "net",
      action: "connect",
      target: "https://x",
    });
    expect(permissionResourceFor("unknown", "Unknown", {})).toEqual({
      resource: "exec",
      action: "exec",
      target: null,
    });
  });

  it("只选 allow-once / reject-once，不选 allow-always", () => {
    const options = [
      { optionId: "allow-always" },
      { optionId: "allow-once" },
      { optionId: "reject-once" },
    ];
    expect(selectPermissionOption(options, "allow")).toBe("allow-once");
    expect(selectPermissionOption(options, "deny")).toBe("reject-once");
    expect(selectPermissionOption([{ optionId: "allow-always" }], "allow")).toBeUndefined();
  });

  it("ACP session/new 模型列表归一化（default[] → auto）", () => {
    const models = normalizeAcpModels({
      models: {
        currentModelId: "default[]",
        availableModels: [
          { modelId: "default[]", name: "Auto" },
          { modelId: "grok-4.7[context=256k,effort=high]", name: "grok-4.7" },
        ],
      },
    });
    expect(models[0]).toEqual({ id: "auto", display_name: "Auto", default: true });
    expect(models[1]?.id).toBe("grok-4.7[context=256k,effort=high]");
  });

  it("工具目录与观察名合并", () => {
    expect(toolDefinitions().length).toBe(GROK_TOOL_CATALOG.length);
    const observed = new Set(["Read", "Custom"]);
    const names = toolDefinitions(observed).map((tool) => tool.name);
    expect(names).toContain("Read");
    expect(names).toContain("Custom");
    expect(names).toHaveLength(GROK_TOOL_CATALOG.length + 1);
  });

  it("CLI 解析：显式 bin 优先，缺 bin 报错，skip-probe", () => {
    const parsed = parseArgs(
      ["--grok-bin", "grok", "--workspace", "E:\\w", "--model", "auto", "--grok-skip-probe"],
      () => {},
    );
    expect(parsed.bin).toBe("grok");
    expect(parsed.workspace).toBe("E:\\w");
    expect(parsed.model).toBe("auto");
    expect(parsed.skipProbe).toBe(true);
    expect(() => parseArgs([], () => {})).toThrow(/未找到 Grok Build CLI/);
  });

  it("自动探测不覆盖显式 --grok-bin", () => {
    const argv = withDiscoveredArgs(
      ["--grok-bin", "custom"],
      { PATH: "C:\\bin", PATHEXT: ".EXE" },
      (path) => path === "C:\\bin\\grok.exe",
    );
    expect(argv).toEqual(["--grok-bin", "custom"]);
  });
});
