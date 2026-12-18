/**
 * Claude Code CLI 驱动（M2-02）：参数构造、进程启动、stdout 行解析、进程树中断。
 *
 * 依据 `docs/spike/M1-11-接入笔记.md`：
 * - 首轮 `--session-id <uuid>` 显式建会话，后续/恢复用 `--resume <native_id>`（Mode R）；
 * - `-p --output-format stream-json --include-partial-messages --verbose` 逐 token 流式；
 * - 鉴权经隔离 settings（`--setting-sources local --settings <file>`）+ `--strict-mcp-config`
 *   注入（D10：密钥由核心从 Keychain 物化为临时 settings，不进仓库/日志）；
 * - Windows 下 `claude` 为 .cmd/.ps1 shim：经 `cmd.exe /d /s /c` 兜底（已知坑 7）。
 */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { stripBrokerEnv } from "@aether/adapter-sdk";

/** 适配器 CLI 配置（`--claude-bin` 等，见 `cli.ts`）。 */
export interface ClaudeCliConfig {
  /** 可执行文件（默认 `claude`；测试指向 node/fake-cli）。 */
  bin: string;
  /** 追加在业务参数之前的额外参数（测试注入脚本路径等）。 */
  extraArgs: string[];
  /** 隔离 settings 文件（可选；核心从 keychain 物化）。 */
  settingsFile?: string;
  /** 工作目录（CLI cwd）。 */
  workspace: string;
  /** 会话级模型覆盖（`--model`）。 */
  model?: string;
  /** 工具策略：`none` → `--tools ""`；其它值原样透传；缺省不透传。 */
  tools?: string;
  /** ADR-047 T2-3：自动放行的记忆 MCP 工具（`mcp__aether-memory__*`）。 */
  allowedTools?: string;
  /**
   * ADR-047 T0-1：空/会话级 MCP 配置路径。与 `--strict-mcp-config` 组合时移除
   * 用户/项目 MCP 工具，仅保留 Aether 注入的记忆 MCP 服务。
   */
  mcpConfigFile?: string;
  /** 权限模式（透传 `--permission-mode`；缺省 `default`）。 */
  permissionMode?: string;
  /** `--max-turns`（可选；不设则用 CLI 默认）。 */
  maxTurns?: number;
}

/** 单次 run 的 CLI 调用规格。 */
export interface ClaudeRunSpec {
  /** 原生会话 id（Claude `--session-id`/`--resume` 的 UUID）。 */
  nativeId: string;
  /** true = `--resume`（Mode R 恢复/续聊）；false = `--session-id`（首轮创建）。 */
  resume: boolean;
  prompt: string;
  /** 适配器侧硬超时（兜底；核心 120s 断流看门狗优先）。 */
  timeoutMs: number;
  /**
   * M3-10/ADR-010：思考深度生效值映射的 token 预算（`MAX_THINKING_TOKENS`）；
   * `undefined` = 不注入（使用 CLI 默认）。
   */
  thinkingBudget?: number;
  /**
   * M7-09/ADR-026：`session.create.system_prompt` 物化文件（`--append-system-prompt-file`）。
   *
   * 用文件而非内联参数：预设 + 记忆注入合成后可达 64KiB，超过 Windows 命令行长度上限，
   * 且避免引号/换行转义问题（CLI 原生支持 `-file` 变体，实测 `claude.exe` 接受该参数）。
   */
  appendSystemPromptFile?: string;
  /** ADR-047：会话级 `--mcp-config` 文件路径（缺省不传）。 */
  mcpConfigFile?: string;
}

/**
 * 思考深度档位 → `MAX_THINKING_TOKENS` 预算（M3-10/ADR-010 决策 2；档位映射表在
 * `docs/M3-10-证据.md` 登记）。0 = 关闭（注入 0），其余按档递增；超出 0–4 返回
 * `undefined`（不注入，适配器对未知档位保持宽容）。
 */
export const CLAUDE_THINKING_TOKEN_BUDGET: readonly number[] = [
  0,
  1024,
  8192,
  16384,
  32768,
];

/** 档位 → token 预算（越界/非整数 → `undefined`）。 */
export function thinkingBudgetForDepth(depth: unknown): number | undefined {
  if (typeof depth !== "number" || !Number.isInteger(depth)) return undefined;
  if (depth < 0 || depth >= CLAUDE_THINKING_TOKEN_BUDGET.length) return undefined;
  return CLAUDE_THINKING_TOKEN_BUDGET[depth];
}

/**
 * 档位投影表（M7-06/ADR-024 附录 A-4；ADR-014 附录 C-3）。
 *
 * `read_only` → `--permission-mode plan`；`workspace_write` → `acceptEdits`；
 * `danger_full_access` → `bypassPermissions`。未知档位 → `undefined`（不覆盖 CLI 缺省）。
 */
export const CLAUDE_PERMISSION_MODE_BY_AETHER: Readonly<Record<string, string>> = {
  read_only: "plan",
  workspace_write: "acceptEdits",
  danger_full_access: "bypassPermissions",
};

/** Aether 档位 → Claude `--permission-mode`（未知/非字符串 → `undefined`）。 */
export function claudePermissionMode(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  return CLAUDE_PERMISSION_MODE_BY_AETHER[value];
}

/**
 * ADR-047 T0-1：规范化工具 ID → Claude 内置工具名（`--tools` 硬移除名单外工具）。
 *
 * 只列 Claude Code 2.x 的内置工具；未知 canonical id / `memory.*` 忽略。
 */
export const CLAUDE_NATIVE_TOOLS: Readonly<Record<string, readonly string[]>> = {
  "fs.read": ["Read", "Glob", "Grep"],
  "fs.write": ["Write", "Edit"],
  exec: ["Bash"],
  net: ["WebFetch", "WebSearch"],
};

/** 白名单 → `--tools` 参数值；空白名单返回 `none`（移除全部工具）。 */
export function claudeToolsForAllowlist(allowlist: readonly string[]): string {
  const names = new Set<string>();
  for (const canonical of allowlist) {
    for (const name of CLAUDE_NATIVE_TOOLS[canonical] ?? []) names.add(name);
  }
  return names.size === 0 ? "none" : [...names].join(",");
}

/**
 * 物化 MCP 配置（ADR-047 T0-1/T2-3）：配合 `--strict-mcp-config` 只保留显式服务。
 *
 * 每个 Bot 会话独占临时文件；会话销毁时由 [`cleanupMcpConfigFile`] 清理。
 */
export function materializeMcpConfig(servers: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), "aether-claude-mcp-"));
  const file = join(dir, "mcp.json");
  writeFileSync(file, `${JSON.stringify({ mcpServers: servers })}\n`, "utf8");
  return file;
}

/** 空 MCP 配置（移除全部 MCP 工具）。 */
export function materializeEmptyMcpConfig(): string {
  return materializeMcpConfig({});
}

/** 清理空 MCP 配置（尽力而为）。 */
export function cleanupMcpConfigFile(file: string | undefined): void {
  if (!file) return;
  try {
    rmSync(file, { force: true });
    rmSync(join(file, ".."), { recursive: true, force: true });
  } catch {
    // 临时目录由系统回收。
  }
}

/**
 * 消费映射生效时确保隔离 settings（M7-06/ADR-024；M2-02 spike 机制）：
 * 用户级 `~/.claude/settings.json` 的 `env`（ANTHROPIC_BASE_URL/AUTH_TOKEN 等）
 * **优先于进程环境变量**，会覆盖核心注入的消费映射。检测到核心注入
 * （`AETHER_PROVIDER_BASE_URL` 或 `ANTHROPIC_BASE_URL`）且未显式配置 `--settings-file`
 * 时，物化一份**空** settings 文件并经 `--setting-sources local --settings` 隔离
 * （不含任何密钥；密钥仍只经 env）。
 *
 * 返回物化文件路径（未触发隔离 → `undefined`）。
 */
export function ensureIsolatedSettings(
  cli: string | { settingsFile?: string },
  env: Record<string, string | undefined>,
): string | undefined {
  const config = typeof cli === "string" ? null : cli;
  if (config?.settingsFile !== undefined) {
    return undefined;
  }
  const consumptionActive =
    (env["AETHER_PROVIDER_BASE_URL"] ?? "").length > 0 ||
    (env["ANTHROPIC_BASE_URL"] ?? "").length > 0;
  if (!consumptionActive) {
    return undefined;
  }
  const dir = mkdtempSync(join(tmpdir(), "aether-claude-settings-"));
  const file = join(dir, "settings.json");
  writeFileSync(file, "{}\n", "utf8");
  return file;
}

/** 依据接入笔记固定参数形状构造 CLI 参数。 */
export function buildClaudeArgs(config: ClaudeCliConfig, spec: ClaudeRunSpec): string[] {
  // extraArgs 前置：测试以 `--claude-bin node --claude-arg <fake.mjs>` 注入替身时，
  // 脚本路径必须紧跟 node 可执行文件（node 选项解析顺序）；真实 CLI 的附加参数
  // 顺序不敏感，前置与后置等价。
  const args: string[] = [...config.extraArgs];
  if (config.settingsFile) {
    args.push("--setting-sources", "local", "--settings", config.settingsFile);
  }
  if (config.mcpConfigFile) {
    args.push("--mcp-config", config.mcpConfigFile);
  }
  args.push("--strict-mcp-config");
  if (config.allowedTools) {
    args.push("--allowedTools", config.allowedTools);
  }
  args.push("--permission-mode", config.permissionMode ?? "default");
  if (config.tools === "none") {
    args.push("--tools", "");
  } else if (config.tools !== undefined) {
    args.push("--tools", config.tools);
  }
  if (config.maxTurns !== undefined) {
    args.push("--max-turns", String(config.maxTurns));
  }
  if (config.model) {
    args.push("--model", config.model);
  }
  // M7-09/ADR-026：合成系统提示词（预设块 + 工作区约定块）随会话创建下发后，
  // 由适配器物化为 CLI 原生 `--append-system-prompt-file`（仅该参数，不改用户 settings）。
  if (spec.appendSystemPromptFile) {
    args.push("--append-system-prompt-file", spec.appendSystemPromptFile);
  }
  if (spec.mcpConfigFile) {
    args.push("--mcp-config", spec.mcpConfigFile);
  }
  args.push(spec.resume ? "--resume" : "--session-id", spec.nativeId);
  args.push("-p", "--output-format", "stream-json", "--include-partial-messages", "--verbose");
  return args;
}

/**
 * 物化会话系统提示词文件（M7-09/ADR-026；`--append-system-prompt-file`）。
 *
 * 每次调用独占临时目录（会话间隔离；不在用户工作区落盘），内容原样写入。
 * 返回文件路径；生命周期由调用方在会话销毁/适配器退出时清理。
 */
export function materializeSystemPromptFile(content: string): string {
  const dir = mkdtempSync(join(tmpdir(), "aether-claude-prompt-"));
  const file = join(dir, "system-prompt.md");
  writeFileSync(file, content, "utf8");
  return file;
}

/** 清理系统提示词临时文件（尽力而为：文件/目录不存在时忽略）。 */
/** ADR-047：把会话 MCP 配置写为 Claude `--mcp-config` 私有临时文件（0600 目录）。 */
export function materializeMcpConfigFile(servers: unknown): string | undefined {
  if (!Array.isArray(servers) || servers.length === 0) return undefined;
  const mcpServers: Record<string, unknown> = {};
  for (const raw of servers) {
    if (raw === null || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    const name = typeof item.name === "string" ? item.name : "";
    if (name.length === 0) continue;
    const transport = typeof item.transport === "string" ? item.transport : "stdio";
    if (transport === "streamable_http") {
      const headers: Record<string, string> = {};
      if (item.headers && typeof item.headers === "object") {
        for (const [key, value] of Object.entries(item.headers as Record<string, unknown>)) {
          if (typeof value === "string") headers[key] = value;
        }
      }
      mcpServers[name] = {
        type: "http",
        url: typeof item.url === "string" ? item.url : "",
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
      };
    } else {
      const env: Record<string, string> = {};
      if (item.env && typeof item.env === "object") {
        for (const [key, value] of Object.entries(item.env as Record<string, unknown>)) {
          if (typeof value === "string") env[key] = value;
        }
      }
      mcpServers[name] = {
        command: typeof item.command === "string" ? item.command : "",
        args: Array.isArray(item.args) ? item.args.filter((value): value is string => typeof value === "string") : [],
        ...(Object.keys(env).length > 0 ? { env } : {}),
      };
    }
  }
  if (Object.keys(mcpServers).length === 0) return undefined;
  const dir = mkdtempSync(join(tmpdir(), "aether-claude-mcp-"));
  const file = join(dir, "mcp-config.json");
  writeFileSync(file, JSON.stringify({ mcpServers }), { encoding: "utf8", mode: 0o600 });
  return file;
}

export function cleanupSystemPromptFile(file: string | undefined): void {
  if (!file) return;
  const dir = join(file, "..");
  try {
    rmSync(file, { force: true });
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // 临时目录清理失败不影响功能（OS 临时目录由系统回收）。
  }
}

/**
 * Windows shim 归一化：`claude`（npm .cmd/.ps1 包装）经 `cmd.exe /d /s /c` 执行。
 *
 * 已知坑 7：直接 spawn `claude` 在 Windows 上会经过 cmd 二次解析；显式 `.exe` 路径
 * 或非 Windows 平台不受影响。测试固定传 `--claude-bin <node>`，不触发本分支。
 */
export function normalizeCommand(
  bin: string,
  args: string[],
  platform: string = process.platform,
  comspec: string | undefined = process.env.ComSpec,
): { command: string; args: string[] } {
  if (platform === "win32" && (bin === "claude" || /\.(cmd|bat)$/i.test(bin))) {
    return { command: comspec ?? "cmd.exe", args: ["/d", "/s", "/c", bin, ...args] };
  }
  return { command: bin, args };
}

/** 子进程 spawn 抽象（测试可注入；默认 `node:child_process.spawn`）。 */
export type SpawnFn = (
  command: string,
  args: string[],
  options: {
    cwd: string;
    detached: boolean;
    windowsHide: boolean;
    /** M3-10：思考预算注入（显式提供时整体替换子进程环境，由调用方合并 process.env）。 */
    env?: NodeJS.ProcessEnv;
  },
) => ChildProcessWithoutNullStreams;

/** 进程树中断抽象（默认见 `interruptProcessTree`）。 */
export type KillTreeFn = (pid: number) => Promise<void>;

/** 默认 spawn：Unix 使用独立进程组（`detached`），保证整树回收（D5）。 */
export const defaultSpawn: SpawnFn = (command, args, options) =>
  spawn(command, args, {
    cwd: options.cwd,
    detached: options.detached,
    windowsHide: options.windowsHide,
    ...(options.env !== undefined ? { env: options.env } : {}),
    stdio: ["pipe", "pipe", "pipe"],
  });

/**
 * 进程树中断（D5：裸 kill 单 PID 禁止）。
 *
 * - Windows：`taskkill /PID <pid> /T /F`（整树回收）；
 * - POSIX：`process.kill(-pid, SIGTERM)` →（2s 宽限）`SIGKILL`（依赖 detached 进程组）。
 */
export async function interruptProcessTree(
  pid: number,
  platform: string = process.platform,
): Promise<void> {
  if (platform === "win32") {
    await new Promise<void>((resolve) => {
      const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      });
      killer.once("error", () => resolve());
      killer.once("close", () => resolve());
    });
    return;
  }
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      return;
    }
  }
  await new Promise((resolve) => setTimeout(resolve, 2000));
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* 已退出 */
    }
  }
}

/** 进程退出结果。 */
export interface ClaudeExit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

export interface ClaudeCliRunOptions {
  config: ClaudeCliConfig;
  spec: ClaudeRunSpec;
  /** 每解析出一条 JSON 事件回调（乱序/时序由调用方保证）。 */
  onEvent: (event: unknown) => void;
  /** 无法解析的 stdout 行（诊断计数；不崩溃）。 */
  onMalformedLine: (line: string) => void;
  /** stderr 行（诊断；绝不进 stdout）。 */
  onStderrLine: (line: string) => void;
  spawnFn?: SpawnFn;
  killTreeFn?: KillTreeFn;
  /** ADR-028：当前 run 的 provider env 覆盖（只传给该 CLI 子进程）。 */
  env?: NodeJS.ProcessEnv;
}

/**
 * 单次 run 的 Claude CLI 进程封装：spawn → 行解析 → 超时回收 → 等待退出。
 *
 * 生命周期约定：`start()` 后必须 `waitExit()`（或外部 interrupt）收口。
 */
export class ClaudeCliRun {
  private child: ChildProcessWithoutNullStreams | null = null;
  private exited = false;
  private exit: ClaudeExit | null = null;
  private spawnError: string | null = null;
  private interrupted = false;
  private timedOut = false;
  private exitWaiters: Array<() => void> = [];
  private timeoutTimer: NodeJS.Timeout | null = null;
  private stdoutBuffer = "";

  private readonly spawnFn: SpawnFn;
  private readonly killTreeFn: KillTreeFn;

  constructor(private readonly options: ClaudeCliRunOptions) {
    this.spawnFn = options.spawnFn ?? defaultSpawn;
    this.killTreeFn = options.killTreeFn ?? interruptProcessTree;
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  get wasInterrupted(): boolean {
    return this.interrupted;
  }

  get wasTimedOut(): boolean {
    return this.timedOut;
  }

  /** 启动进程；spawn 失败不抛出（记录 `spawnError`，由 `waitExit` 呈现）。 */
  start(): void {
    const { config, spec } = this.options;
    const built = buildClaudeArgs(config, spec);
    const normalized = normalizeCommand(config.bin, built);
    // M3-10/ADR-010：思考预算经 `MAX_THINKING_TOKENS` 环境变量注入。
    // ADR-028：provider env 只覆盖本次 CLI 子进程；broker token 不得继承给 CLI，
    // 否则 CLI 可绕过适配器直接向 broker 请求任意 provider 凭据（共享 `stripBrokerEnv`）。
    const env: NodeJS.ProcessEnv = stripBrokerEnv({
      ...process.env,
      ...(this.options.env ?? {}),
      ...(spec.thinkingBudget !== undefined
        ? { MAX_THINKING_TOKENS: String(spec.thinkingBudget) }
        : {}),
    });
    delete env.AETHER_CREDENTIAL_BROKER;
    let child: ChildProcessWithoutNullStreams;
    try {
      child = this.spawnFn(normalized.command, normalized.args, {
        cwd: config.workspace,
        detached: process.platform !== "win32",
        windowsHide: true,
        ...(env !== undefined ? { env } : {}),
      });
    } catch (error) {
      this.spawnError = error instanceof Error ? error.message : String(error);
      this.markExited();
      return;
    }
    this.child = child;
    child.once("error", (error) => {
      this.spawnError = error.message;
      this.markExited();
    });
    child.once("close", (code, signal) => {
      this.flushStdout();
      this.exit = { code, signal };
      this.markExited();
    });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.onStdoutChunk(chunk));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => this.onStderrChunk(chunk));

    // ADR-043：`timeoutMs=0` = 不设适配器侧 run 超时（仅传输层兜底用大值）。
    if (spec.timeoutMs > 0) {
      this.timeoutTimer = setTimeout(() => {
        this.timedOut = true;
        void this.killTree();
      }, spec.timeoutMs);
      if (typeof this.timeoutTimer.unref === "function") this.timeoutTimer.unref();
    }

    child.stdin.write(`${spec.prompt}\n`);
    child.stdin.end();
  }

  /** 中断：标记 + 进程树回收（幂等）。 */
  async interrupt(): Promise<void> {
    if (this.exited) return;
    this.interrupted = true;
    await this.killTree();
  }

  /** 适配器侧超时触发（外部诊断用；实际由内部定时器触发）。 */
  async timeout(): Promise<void> {
    if (this.exited) return;
    this.timedOut = true;
    await this.killTree();
  }

  /** 等待进程退出（含 spawn 失败）；超时返回 false。 */
  async waitExit(timeoutMs: number): Promise<boolean> {
    if (this.exited) return true;
    return new Promise<boolean>((resolve) => {
      // ADR-043：<=0 = 无限等待（run 活性由核心 30min 空闲规则判定）。
      const timer =
        timeoutMs > 0 ? setTimeout(() => resolve(false), timeoutMs) : null;
      this.exitWaiters.push(() => {
        if (timer !== null) clearTimeout(timer);
        resolve(true);
      });
    });
  }

  get exitInfo(): ClaudeExit | null {
    return this.exit;
  }

  get spawnFailure(): string | null {
    return this.spawnError;
  }

  private async killTree(): Promise<void> {
    const pid = this.pid;
    if (pid === undefined) return;
    await this.killTreeFn(pid);
  }

  private markExited(): void {
    if (this.exited) return;
    this.exited = true;
    if (this.timeoutTimer) {
      clearTimeout(this.timeoutTimer);
      this.timeoutTimer = null;
    }
    for (const waiter of this.exitWaiters.splice(0)) waiter();
  }

  private onStdoutChunk(chunk: string): void {
    this.stdoutBuffer += chunk;
    let index = this.stdoutBuffer.indexOf("\n");
    while (index >= 0) {
      const line = this.stdoutBuffer.slice(0, index).replace(/\r$/, "");
      this.stdoutBuffer = this.stdoutBuffer.slice(index + 1);
      if (line.trim().length > 0) this.handleLine(line);
      index = this.stdoutBuffer.indexOf("\n");
    }
  }

  private flushStdout(): void {
    const line = this.stdoutBuffer.replace(/\r$/, "");
    this.stdoutBuffer = "";
    if (line.trim().length > 0) this.handleLine(line);
  }

  private handleLine(line: string): void {
    try {
      this.options.onEvent(JSON.parse(line));
    } catch {
      this.options.onMalformedLine(line);
    }
  }

  private onStderrChunk(chunk: string): void {
    for (const line of chunk.split(/\r?\n/)) {
      if (line.length > 0) this.options.onStderrLine(line);
    }
  }
}
