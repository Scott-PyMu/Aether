/**
 * DSH 适配器 CLI（M2-11）。
 *
 * CLI：
 * - `--launch-token=<ULID>`（D5：核心 spawn 注入）
 * - `--dsh-bin <path>`（可选；缺省自动探测 `@deepseek-ai/dsh/lib/bin.js`）
 * - `--dsh-node <path>`（Node 可执行文件；默认当前进程）
 * - `--dsh-home <dir>`（可选；缺省 `~/.aether/dsh`）
 * - `--dsh-profile <name>`（默认 acp）
 * - `--dsh-provider <name>` / `--dsh-model <name>`（overlay 覆写）
 * - `--dsh-version <ver>`（显式版本；缺省从 dsh-bin 向上解析 package.json）
 * - `--dsh-version-pin <ver>`（默认 0.2.1-rc.2）
 * - `--dsh-provider-config <inline-json|file>`（`llm-pi-ai` composition base；核心传入）
 * - `--dsh-arg <arg>`（可重复；追加启动参数）
 * - `--dsh-patch <path>`（overlay 路径；缺省生成到 DSH_HOME）
 * - `--delta-dir <dir>`（带外通道目录；默认 `<DSH_HOME>/aether-bridge`）
 * - `--hello-timeout-ms <n>`（插件契约帧等待上限）
 * - `--workspace <dir>`（ACP session cwd）
 * - `--run-timeout-ms <n>` / `--permission-timeout-ms <n>`
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";

import { isUlid, type LineWriter } from "@aether/adapter-sdk";
import { fetchProviderCatalog } from "@aether/adapter-sdk";

import { DEFAULT_DSH_VERSION_PIN, validateProviderConfig } from "./dsh-plugin";
import { DshAdapter, DEFAULT_RUN_TIMEOUT_MS, type DshCliConfig } from "./dsh-adapter";

export const LAUNCH_TOKEN_FLAG = "--launch-token=";

/** `@deepseek-ai/dsh/lib/bin.js` 相对包的路径（全局/本地 node_modules 通用）。 */
const DSH_PACKAGE_ENTRY = join("@deepseek-ai", "dsh", "lib", "bin.js");

/** 自动探测候选（顺序即优先级；环境变量优先）。 */
export function dshBinCandidates(
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const candidates: string[] = [];
  if (typeof env.AETHER_DSH_BIN === "string" && env.AETHER_DSH_BIN.length > 0) {
    candidates.push(env.AETHER_DSH_BIN);
  }
  // 当前工作目录及其祖先的本地 node_modules（仓库开发/内置安装）。
  let dir = process.cwd();
  for (let depth = 0; depth < 6; depth += 1) {
    candidates.push(join(dir, "node_modules", DSH_PACKAGE_ENTRY));
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  // PATH 中的全局安装：
  // - Windows npm 全局：<prefix>\node_modules\@deepseek-ai\dsh\lib\bin.js
  // - Unix npm 全局：<prefix>/lib/node_modules/@deepseek-ai/dsh/lib/bin.js
  const pathValue = env.PATH ?? env.Path ?? "";
  for (const pathDir of pathValue.split(delimiter)) {
    if (pathDir.length === 0) continue;
    candidates.push(join(pathDir, "node_modules", DSH_PACKAGE_ENTRY));
    candidates.push(join(dirname(pathDir), "lib", "node_modules", DSH_PACKAGE_ENTRY));
  }
  const appData = env.APPDATA ?? join(homedir(), "AppData", "Roaming");
  candidates.push(join(appData, "npm", "node_modules", DSH_PACKAGE_ENTRY));
  candidates.push(join("/usr/local/lib/node_modules", DSH_PACKAGE_ENTRY));
  candidates.push(join("/usr/lib/node_modules", DSH_PACKAGE_ENTRY));
  candidates.push(join(homedir(), ".npm-global", "lib", "node_modules", DSH_PACKAGE_ENTRY));
  candidates.push(join(homedir(), ".bun", "install", "global", "node_modules", DSH_PACKAGE_ENTRY));
  return [...new Set(candidates)];
}

/** 自动探测 `lib/bin.js`；未命中返回 `null`。 */
export function discoverDshBin(
  env: NodeJS.ProcessEnv = process.env,
  exists: (path: string) => boolean = existsSync,
): string | null {
  for (const candidate of dshBinCandidates(env)) {
    if (exists(candidate)) return candidate;
  }
  return null;
}

/** 缺省隔离 DSH_HOME（`AETHER_DSH_HOME` 可覆盖）。 */
export function defaultDshHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.AETHER_DSH_HOME ?? join(homedir(), ".aether", "dsh");
}

/**
 * 自动探测 Node 可执行文件。
 *
 * 适配器宿主是 Bun 编译产物，`process.execPath` 指向宿主自身而非 Node；
 * DSH 的 `lib/bin.js` 必须由 Node 启动，因此缺省 `--dsh-node` 时按 PATH 探测。
 */
export function discoverNodeBin(
  env: NodeJS.ProcessEnv = process.env,
  exists: (path: string) => boolean = existsSync,
): string | null {
  if (typeof env.AETHER_DSH_NODE === "string" && env.AETHER_DSH_NODE.length > 0) {
    return env.AETHER_DSH_NODE;
  }
  const names =
    process.platform === "win32" ? ["node.exe", "node"] : ["node", "nodejs"];
  const pathValue = env.PATH ?? env.Path ?? "";
  for (const pathDir of pathValue.split(delimiter)) {
    if (pathDir.length === 0) continue;
    for (const name of names) {
      const candidate = join(pathDir, name);
      if (exists(candidate)) return candidate;
    }
  }
  const programFiles = env.ProgramFiles ?? "C:\\Program Files";
  const fallback = join(programFiles, "nodejs", "node.exe");
  return exists(fallback) ? fallback : null;
}

/**
 * 补齐可选路径参数：显式 `--dsh-bin`/`--dsh-home` 优先；缺省自动探测。
 * 未探测到 DSH 时保持缺省（由 {@link parseArgs} 给出带指引的错误）。
 */
export function withDiscoveredArgs(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
  exists: (path: string) => boolean = existsSync,
): string[] {
  const has = (flag: string) => argv.some((arg) => arg === flag || arg.startsWith(`${flag}=`));
  const injected: string[] = [];
  if (!has("--dsh-bin")) {
    const bin = discoverDshBin(env, exists);
    if (bin !== null) injected.push("--dsh-bin", bin);
  }
  if (!has("--dsh-home")) {
    injected.push("--dsh-home", defaultDshHome(env));
  }
  if (!has("--dsh-node")) {
    const node = discoverNodeBin(env, exists);
    if (node !== null) injected.push("--dsh-node", node);
  }
  return injected.length > 0 ? [...injected, ...argv] : argv;
}

export interface CliOptions {
  cli: DshCliConfig;
  runTimeoutMs?: number;
  permissionTimeoutMs?: number;
  launchToken?: string;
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

export function parseLaunchToken(flag: string, warn: (line: string) => void): string | undefined {
  const value = flag.slice(LAUNCH_TOKEN_FLAG.length);
  if (isUlid(value)) return value;
  warn("忽略非法 --launch-token（期望 26 位 Crockford ULID）");
  return undefined;
}

/** 解析 CLI 参数；未知参数/缺值抛错。 */
export function parseArgs(argv: string[], warn: (line: string) => void): CliOptions {
  const cli: Partial<DshCliConfig> & { extraArgs: string[]; profile: string; versionPin: string } = {
    extraArgs: [],
    profile: "acp",
    versionPin: DEFAULT_DSH_VERSION_PIN,
  } as Partial<DshCliConfig> & { extraArgs: string[]; profile: string; versionPin: string };
  const options: CliOptions = { cli: cli as DshCliConfig };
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
      case "--dsh-bin":
        cli.bin = requireValue(argv, ++index, flag);
        break;
      case "--dsh-node":
        cli.nodeBin = requireValue(argv, ++index, flag);
        break;
      case "--dsh-home":
        cli.home = requireValue(argv, ++index, flag);
        break;
      case "--dsh-profile":
        cli.profile = requireValue(argv, ++index, flag);
        break;
      case "--dsh-provider":
        cli.provider = requireValue(argv, ++index, flag);
        break;
      case "--dsh-model":
        cli.model = requireValue(argv, ++index, flag);
        break;
      case "--dsh-version":
        cli.dshVersion = requireValue(argv, ++index, flag);
        break;
      case "--dsh-provider-config": {
        const raw = requireValue(argv, ++index, flag).trim();
        let parsed: unknown;
        try {
          // 容忍 Windows PowerShell 写入的 UTF-8 BOM（spike 已知坑 19② 同类）。
          const text = (raw.startsWith("{") ? raw : readFileSync(raw, "utf8")).replace(
            /^\uFEFF/,
            "",
          );
          parsed = JSON.parse(text);
        } catch (error) {
          throw new Error(
            `--dsh-provider-config 不是合法 JSON 或文件不可读：${error instanceof Error ? error.message : String(error)}`,
          );
        }
        cli.providerConfig = validateProviderConfig(parsed);
        break;
      }
      case "--dsh-version-pin":
        cli.versionPin = requireValue(argv, ++index, flag);
        break;
      case "--dsh-arg":
        cli.extraArgs.push(requireValue(argv, ++index, flag));
        break;
      case "--dsh-patch":
        cli.patchPath = requireValue(argv, ++index, flag);
        break;
      case "--delta-dir":
        cli.deltaDir = requireValue(argv, ++index, flag);
        break;
      case "--hello-timeout-ms":
        cli.helloTimeoutMs = requireNumber(argv, ++index, flag);
        break;
      case "--workspace":
        cli.workspace = requireValue(argv, ++index, flag);
        break;
      case "--run-timeout-ms":
        options.runTimeoutMs = requireNumber(argv, ++index, flag);
        break;
      case "--permission-timeout-ms":
        options.permissionTimeoutMs = requireNumber(argv, ++index, flag);
        break;
      default:
        throw new Error(`未知参数: ${flag || "<empty>"}`);
    }
  }
  if (!cli.bin) {
    throw new Error(
      "缺少 --dsh-bin（@deepseek-ai/dsh/lib/bin.js）；自动探测未命中，请安装 DSH 或设置 AETHER_DSH_BIN",
    );
  }
  if (!cli.home) throw new Error("缺少 --dsh-home（隔离 DSH_HOME）");
  if (!cli.workspace) cli.workspace = process.cwd();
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
    streams.stderr(`参数错误: ${error instanceof Error ? error.message : String(error)}`);
    streams.exit(2);
    return;
  }
  if (options.launchToken !== undefined) {
    streams.stderr(`launch-token=${options.launchToken}`);
  }
  const adapter = new DshAdapter({
    lines: streams.lines,
    writeLine: streams.writeLine,
    stderr: streams.stderr,
    exit: (code) => streams.exit(code),
    cli: options.cli,
    ...(options.runTimeoutMs !== undefined ? { runTimeoutMs: options.runTimeoutMs } : {}),
    ...(options.permissionTimeoutMs !== undefined
      ? { permissionTimeoutMs: options.permissionTimeoutMs }
      : {}),
    catalogClientFactory: (peer) => ({
      fetch: () => fetchProviderCatalog(peer),
    }),
  });
  try {
    await adapter.run();
  } catch (error) {
    streams.stderr(`运行失败: ${error instanceof Error ? error.message : String(error)}`);
    streams.exit(1);
  }
}

export { DEFAULT_RUN_TIMEOUT_MS };
