/**
 * Grok Build 适配器 CLI（ADR-046）。
 *
 * - `--launch-token=<ULID>`（D5 注入）
 * - `--grok-bin <path>`（缺省自动探测 `grok` → `cursor-agent`）
 * - `--workspace <dir>`（缺省适配器进程 cwd）
 * - `--model <id>`（适配器级缺省模型）
 * - `--grok-arg <arg>`（可重复；追加全局参数）
 * - `--run-timeout-ms <n>` / `--permission-timeout-ms <n>`
 * - `--grok-skip-probe`（仅测试：跳过版本/登录/帮助探测）
 */

import { existsSync } from "node:fs";

import { isUlid, type LineWriter } from "@aether/adapter-sdk";

import { GrokBuildAdapter, DEFAULT_PERMISSION_TIMEOUT_MS, DEFAULT_RUN_TIMEOUT_MS } from "./grok-adapter";
import { resolveGrokBinary } from "./grok-probe";

export const LAUNCH_TOKEN_FLAG = "--launch-token=";

export interface CliOptions {
  bin: string;
  workspace: string;
  model?: string;
  extraArgs: string[];
  runTimeoutMs?: number;
  permissionTimeoutMs?: number;
  launchToken?: string;
  skipProbe: boolean;
}

function requireValue(argv: string[], index: number, flag: string): string {
  const value = argv[index];
  if (value === undefined) throw new Error(`参数 ${flag} 缺少值`);
  return value;
}

function requireNumber(argv: string[], index: number, flag: string): number {
  const value = Number(requireValue(argv, index, flag));
  if (!Number.isFinite(value) || value < 0) throw new Error(`参数 ${flag} 需要非负数字`);
  return value;
}

/** 自动补齐 `--grok-bin`（未显式提供时）。 */
export function withDiscoveredArgs(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
  exists: (path: string) => boolean = existsSync,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const has = (flag: string) => argv.some((arg) => arg === flag || arg.startsWith(`${flag}=`));
  if (has("--grok-bin")) return argv;
  const bin = resolveGrokBinary(env, exists, platform);
  return bin !== null ? ["--grok-bin", bin, ...argv] : argv;
}

export function parseLaunchToken(flag: string, warn: (line: string) => void): string | undefined {
  const value = flag.slice(LAUNCH_TOKEN_FLAG.length);
  if (isUlid(value)) return value;
  warn("忽略非法 --launch-token（期望 26 位 Crockford ULID）");
  return undefined;
}

/** 解析 CLI 参数；未知参数/缺值抛错。 */
export function parseArgs(argv: string[], warn: (line: string) => void): CliOptions {
  const extraArgs: string[] = [];
  const options: CliOptions = {
    bin: "",
    workspace: process.cwd(),
    extraArgs,
    skipProbe: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index] ?? "";
    if (flag.startsWith(LAUNCH_TOKEN_FLAG)) {
      const token = parseLaunchToken(flag, warn);
      if (token !== undefined) options.launchToken = token;
      continue;
    }
    if (flag === "--launch-token") {
      warn("忽略非法 --launch-token（缺少 =<ULID> 值）");
      continue;
    }
    switch (flag) {
      case "--grok-bin":
        options.bin = requireValue(argv, ++index, flag);
        break;
      case "--workspace":
        options.workspace = requireValue(argv, ++index, flag);
        break;
      case "--model":
        options.model = requireValue(argv, ++index, flag);
        break;
      case "--grok-arg":
        extraArgs.push(requireValue(argv, ++index, flag));
        break;
      case "--run-timeout-ms":
        options.runTimeoutMs = requireNumber(argv, ++index, flag);
        break;
      case "--permission-timeout-ms":
        options.permissionTimeoutMs = requireNumber(argv, ++index, flag);
        break;
      case "--grok-skip-probe":
        options.skipProbe = true;
        break;
      default:
        throw new Error(`未知参数: ${flag || "<empty>"}`);
    }
  }
  if (options.bin.length === 0) {
    throw new Error(
      "未找到 Grok Build CLI：请安装 `grok`（或兼容的 `cursor-agent`），" +
        "或设置 AETHER_GROK_BIN / --grok-bin。安装文档：https://docs.grok.com/build/overview#install",
    );
  }
  return options;
}

export interface CliStreams {
  argv: string[];
  lines: AsyncIterable<string>;
  writeLine: LineWriter["writeLine"];
  stderr: (line: string) => void;
  exit: (code: number) => void;
}

export async function runCli(streams: CliStreams): Promise<void> {
  let options: CliOptions;
  try {
    options = parseArgs(withDiscoveredArgs(streams.argv), streams.stderr);
  } catch (error) {
    streams.stderr(
      `参数错误: ${error instanceof Error ? error.message : String(error)}；本轮不自动安装 CLI`,
    );
    streams.exit(2);
    return;
  }
  if (options.launchToken !== undefined) {
    streams.stderr(`launch-token=${options.launchToken}`);
  }
  const adapter = new GrokBuildAdapter({
    lines: streams.lines,
    writeLine: streams.writeLine,
    stderr: streams.stderr,
    exit: (code) => streams.exit(code),
    cli: {
      bin: options.bin,
      workspace: options.workspace,
      ...(options.model !== undefined ? { model: options.model } : {}),
      ...(options.extraArgs.length > 0 ? { extraArgs: options.extraArgs } : {}),
    },
    ...(options.runTimeoutMs !== undefined ? { runTimeoutMs: options.runTimeoutMs } : {}),
    ...(options.permissionTimeoutMs !== undefined
      ? { permissionTimeoutMs: options.permissionTimeoutMs }
      : {}),
    skipProbe: options.skipProbe,
  });
  try {
    await adapter.run();
  } catch (error) {
    streams.stderr(`运行失败: ${error instanceof Error ? error.message : String(error)}`);
    streams.exit(1);
  }
}

export { DEFAULT_RUN_TIMEOUT_MS, DEFAULT_PERMISSION_TIMEOUT_MS };
