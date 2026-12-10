import { spawnSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export function captureCommand(command, args, cwd) {
  const scratch = mkdtempSync(path.join(tmpdir(), "aether-command-"));
  const stdoutPath = path.join(scratch, "stdout");
  const stderrPath = path.join(scratch, "stderr");
  let stdoutFd;
  let stderrFd;
  try {
    stdoutFd = openSync(stdoutPath, "w");
    stderrFd = openSync(stderrPath, "w");
    // Regular file descriptors also work where libuv's socket pairs are denied.
    const result = spawnSync(command, args, { cwd, stdio: ["ignore", stdoutFd, stderrFd] });
    if (result.error) throw result.error;
    if (result.status !== 0) {
      const outcome = result.signal ? `signal ${result.signal}` : `exit ${result.status}`;
      const stderr = readFileSync(stderrPath, "utf8").trim();
      const detail = stderr ? `\n${stderr}` : "";
      throw new Error(`${command} ${args.join(" ")}: ${outcome}${detail}`);
    }
    return readFileSync(stdoutPath, "utf8");
  } finally {
    if (stdoutFd !== undefined) closeSync(stdoutFd);
    if (stderrFd !== undefined) closeSync(stderrFd);
    rmSync(scratch, { recursive: true, force: true });
  }
}
