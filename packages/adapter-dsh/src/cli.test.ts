import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { parseArgs, defaultDshHome, discoverDshBin, discoverNodeBin, withDiscoveredArgs } from "./cli";
import { DEFAULT_DSH_VERSION_PIN } from "./dsh-plugin";

const baseArgs = ["--dsh-bin", "/opt/dsh/lib/bin.js", "--dsh-home", "/tmp/dsh-home"];

describe("parseArgs（DSH CLI）", () => {
  it("解析 providerConfig（内联 JSON）与默认值", () => {
    const options = parseArgs(
      [
        ...baseArgs,
        "--dsh-provider",
        "streamax",
        "--dsh-model",
        "deepseek-v4-pro",
        "--dsh-version",
        "0.2.1-rc.2",
        "--dsh-provider-config",
        '{"providers":{"streamax":{"api":"openai-completions","baseURL":"https://x/open/v1"}}}',
      ],
      () => {},
    );
    expect(options.cli.versionPin).toBe(DEFAULT_DSH_VERSION_PIN);
    expect(options.cli.provider).toBe("streamax");
    expect(options.cli.providerConfig).toMatchObject({
      providers: { streamax: { api: "openai-completions" } },
    });
  });

  it("解析 providerConfig（JSON 文件路径；容忍 UTF-8 BOM）", () => {
    const dir = mkdtempSync(join(tmpdir(), "dsh-cli-"));
    const file = join(dir, "provider.json");
    writeFileSync(
      file,
      JSON.stringify({ providers: { p: { api: "openai-completions" } } }),
      "utf8",
    );
    const options = parseArgs([...baseArgs, "--dsh-provider-config", file], () => {});
    expect(options.cli.providerConfig).toMatchObject({ providers: { p: {} } });

    const bomFile = join(dir, "provider-bom.json");
    writeFileSync(
      bomFile,
      `\uFEFF${JSON.stringify({ providers: { p: { api: "openai-completions" } } })}`,
      "utf8",
    );
    const bomOptions = parseArgs([...baseArgs, "--dsh-provider-config", bomFile], () => {});
    expect(bomOptions.cli.providerConfig).toMatchObject({ providers: { p: {} } });
  });

  it("拒绝畸形 providerConfig 与缺参", () => {
    expect(() => parseArgs([...baseArgs, "--dsh-provider-config", "not-json"], () => {})).toThrow(
      "不是合法 JSON",
    );
    expect(() =>
      parseArgs([...baseArgs, "--dsh-provider-config", '{"providers":{}}'], () => {}),
    ).toThrow("不得为空");
    expect(() => parseArgs(["--dsh-home", "/tmp/h"], () => {})).toThrow("--dsh-bin");
    expect(() => parseArgs(["--dsh-bin", "/x"], () => {})).toThrow("--dsh-home");
  });

  it("自动探测 DSH 入口：AETHER_DSH_BIN 优先，缺省 home，显式参数不覆盖", () => {
    const env = {
      AETHER_DSH_BIN: "/custom/dsh/lib/bin.js",
      AETHER_DSH_HOME: "/custom/dsh-home",
    } as NodeJS.ProcessEnv;
    const exists = (path: string) => path === "/custom/dsh/lib/bin.js" || path === "/custom/node";
    expect(discoverDshBin(env, exists)).toBe("/custom/dsh/lib/bin.js");
    expect(defaultDshHome(env)).toBe("/custom/dsh-home");
    expect(discoverNodeBin({ AETHER_DSH_NODE: "/custom/node" }, exists)).toBe("/custom/node");
    const args = withDiscoveredArgs([], env, exists);
    expect(args[args.indexOf("--dsh-bin") + 1]).toBe("/custom/dsh/lib/bin.js");
    expect(args[args.indexOf("--dsh-home") + 1]).toBe("/custom/dsh-home");
    expect(
      withDiscoveredArgs(["--dsh-bin", "/x", "--dsh-home", "/y"], env, exists),
    ).toEqual(["--dsh-bin", "/x", "--dsh-home", "/y"]);
  });

  it("自动探测未命中：不注入 --dsh-bin，错误信息给出 AETHER_DSH_BIN 指引", () => {
    const args = withDiscoveredArgs([], {} as NodeJS.ProcessEnv, () => false);
    expect(args).not.toContain("--dsh-bin");
    expect(() => parseArgs(args, () => {})).toThrow("AETHER_DSH_BIN");
  });

  it("launch-token 非法值忽略且不阻塞", () => {
    const warnings: string[] = [];
    const options = parseArgs([...baseArgs, "--launch-token=bad"], (line) => warnings.push(line));
    expect(options.launchToken).toBeUndefined();
    expect(warnings.some((line) => line.includes("忽略非法"))).toBe(true);
  });
});
