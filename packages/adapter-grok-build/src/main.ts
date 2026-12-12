/**
 * Grok Build 适配器进程入口（ADR-046）：仅做进程流装配。
 */

import { stdinLines, stderrLogger, stdoutWriter } from "@aether/adapter-sdk";

import { runCli } from "./cli";

async function main(): Promise<void> {
  const stderr = stderrLogger("[adapter-grok-build]");
  const writer = stdoutWriter();
  await runCli({
    argv: process.argv.slice(2),
    lines: stdinLines(),
    writeLine: writer.writeLine,
    stderr,
    exit: (code) => {
      setTimeout(() => process.exit(code), 20);
    },
  });
}

void main();
