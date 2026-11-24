/**
 * daemon 可执行文件解析（M9-07）：开发模式优先 debug、打包模式优先 resources。
 *
 * 回归背景：`pnpm dev:desktop` 只构建 `target/debug/aetherd` 并以运行时包作为
 * 信任锚；若解析先命中旧的 `target/release/aetherd`，注册表会被 fail-closed
 * 拒绝为空，Agent 选择器无可用运行时。
 */
import path from "node:path";

import { describe, expect, it } from "vitest";

import { resolveDaemonBinary } from "./daemonPaths";

const appPath = path.resolve("repo");
const resourcesPath = path.join(appPath, "resources");
const debugBinary = path.join(appPath, "target", "debug", "aetherd.exe");
const releaseBinary = path.join(appPath, "target", "release", "aetherd.exe");
const resourcesBinary = path.join(resourcesPath, "bin", "aetherd.exe");

function existing(files: string[]) {
  return (file: string) => files.includes(file);
}

describe("resolveDaemonBinary（dev/打包解析顺序）", () => {
  it("开发模式优先 target/debug，即使 release 也存在", () => {
    const binary = resolveDaemonBinary({
      env: {},
      platform: "win32",
      appPath,
      resourcesPath,
      isPackaged: false,
      exists: existing([debugBinary, releaseBinary]),
    });
    expect(binary).toBe(debugBinary);
  });

  it("打包模式优先 resources/bin（extraResources）", () => {
    const binary = resolveDaemonBinary({
      env: {},
      platform: "win32",
      appPath,
      resourcesPath,
      isPackaged: true,
      exists: existing([resourcesBinary, debugBinary, releaseBinary]),
    });
    expect(binary).toBe(resourcesBinary);
  });

  it("AETHERD_BIN 覆盖一切", () => {
    const override = path.join(appPath, "custom", "aetherd.exe");
    const binary = resolveDaemonBinary({
      env: { AETHERD_BIN: override },
      platform: "win32",
      appPath,
      resourcesPath,
      isPackaged: false,
      exists: existing([resourcesBinary, debugBinary, releaseBinary]),
    });
    expect(binary).toBe(path.resolve(override));
  });

  it("开发模式 debug 缺失时回退 release；全部缺失时返回 debug 候选", () => {
    expect(
      resolveDaemonBinary({
        env: {},
        platform: "win32",
        appPath,
        isPackaged: false,
        exists: existing([releaseBinary]),
      }),
    ).toBe(releaseBinary);
    expect(
      resolveDaemonBinary({
        env: {},
        platform: "win32",
        appPath,
        isPackaged: false,
        exists: () => false,
      }),
    ).toBe(debugBinary);
  });
});
