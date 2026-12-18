/**
 * ADR-047 T0-1：Grok Build 原生工具白名单（ACP 模式）。
 *
 * 实测（Grok 2.0.15，Linux）：
 * - `grok acp` 明确拒绝 `--tools` / `--disallowed-tools` / `--deny`；
 * - `grok agent stdio` 接受这些顶层参数，但 `--deny=Bash` 不生效（命令仍执行）；
 * - 会话级 `GROK_HOME/config.toml` 的 `[permission] deny/allow` 在 ACP 下硬生效
 *   （Bash 被拒绝、Read 被拒绝、allow 的 Bash 正常执行）。
 *
 * 因此适配器为每个 Bot 会话物化独立 `GROK_HOME`：复制/硬链接登录态 + 写入
 * `dontAsk` 权限基线 + 按 canonical 白名单生成 allow/deny 规则。临时目录在
 * `session.dispose` / `shutdown` 时清理（认证文件不写入日志）。
 */

import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

/** canonical 工具 ID → Grok 权限规则类（`[permission]` 的 tool 名）。 */
export const GROK_TOOL_CLASSES: Readonly<Record<string, readonly string[]>> = {
  "fs.read": ["Read", "Grep"],
  "fs.write": ["Edit"],
  exec: ["Bash"],
  net: ["WebFetch", "WebSearch"],
};

/** 全量可控制类（用于生成互补的 allow/deny 规则）。 */
const ALL_CLASSES: readonly string[] = ["Read", "Grep", "Edit", "Bash", "WebFetch", "WebSearch"];

function tomlArray(values: readonly string[]): string {
  return `[${values.map((value) => JSON.stringify(value)).join(", ")}]`;
}

/**
 * 渲染会话级 `config.toml`。
 *
 * `dontAsk`：只有显式 allow 的类 + 内置只读工具可执行；其余一律拒绝。
 * `MCPTool(*)` 始终拒绝：Bot canonical 白名单不含 MCP，避免用户 MCP 工具绕过。
 */
export function renderGrokToolPolicy(
  allowlist: readonly string[],
  memoryMcp = false,
): string {
  const allowed = new Set<string>();
  for (const canonical of allowlist) {
    for (const className of GROK_TOOL_CLASSES[canonical] ?? []) allowed.add(className);
  }
  const allow = ALL_CLASSES.filter((className) => allowed.has(className));
  if (memoryMcp) allow.push("MCPTool(aether-memory__*)");
  const deny = ALL_CLASSES.filter((className) => !allowed.has(className));
  if (!memoryMcp) deny.push("MCPTool(*)");
  return [
    "[ui]",
    'permission_mode = "dontAsk"',
    "",
    "[permission]",
    `allow = ${tomlArray(allow)}`,
    `deny = ${tomlArray(deny)}`,
    "",
  ].join("\n");
}

/**
 * 物化会话级 Grok home。
 *
 * - 登录态：优先硬链接 `auth.json`（同卷、零拷贝），失败回退 0600 复制；
 * - `managed_config.toml`（组织策略）存在时一并链接/复制；
 * - 返回目录供子进程 `GROK_HOME` 使用；调用方负责 `cleanupGrokHome`。
 *
 * 找不到登录态时抛出可操作错误（fail-closed：不能把「未隔离」的会话交给 Bot）。
 */
export function prepareGrokHome(
  allowlist: readonly string[],
  sourceHome: string = process.env.GROK_HOME ?? join(homedir(), ".grok"),
  targetDir?: string,
  memoryMcp = false,
): string {
  const authSource = join(sourceHome, "auth.json");
  if (!existsSync(authSource)) {
    throw new Error(
      "Grok 登录态不可用：未找到 auth.json；无法为 Bot 会话建立隔离工具策略（请先登录 grok）",
    );
  }
  let home: string;
  if (targetDir !== undefined) {
    mkdirSync(targetDir, { recursive: true });
    home = targetDir;
  } else {
    home = mkdtempSync(join(tmpdir(), "aether-grok-home-"));
  }
  for (const name of ["auth.json", "managed_config.toml"]) {
    const source = join(sourceHome, name);
    if (!existsSync(source)) continue;
    const target = join(home, name);
    // 刷新登录态：用户重新登录后 auth.json 可能被原子替换（旧硬链接会失效）。
    try {
      rmSync(target, { force: true });
    } catch {
      // 正在被读取时保持旧链接；下次 session.create 再刷新。
    }
    try {
      linkSync(source, target);
    } catch {
      copyFileSync(source, target);
    }
  }
  writeFileSync(join(home, "config.toml"), renderGrokToolPolicy(allowlist, memoryMcp), {
    encoding: "utf8",
    mode: 0o600,
  });
  return home;
}

/** 清理会话级 Grok home（尽力而为；硬链接只删除目录项，不动原认证文件）。 */
export function cleanupGrokHome(home: string | undefined): void {
  if (!home) return;
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    // 临时目录由系统回收。
  }
}
