/**
 * M13-03：维护状态读取/维护页脚本单测（ADR-042 §4.7–§4.9）。
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  MAINTENANCE_HARD_TIMEOUT_MS,
  maintenancePageScript,
  readMaintenanceState,
  STATUS_STALE_MS,
} from "./maintenance";

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "aether-maintenance-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function writeStatus(dir: string, value: unknown): void {
  writeFileSync(join(dir, "upgrade-status.json"), JSON.stringify(value));
}

describe("maintenance state", () => {
  it("无状态文件 → null（普通启动仍 10s）", () => {
    expect(readMaintenanceState(tempDir(), 1_000)).toBeNull();
    expect(MAINTENANCE_HARD_TIMEOUT_MS).toBeGreaterThan(10_000);
  });

  it("活跃 upgrade/restore/import phase → active；done/failed → 非活跃", () => {
    const dir = tempDir();
    writeStatus(dir, {
      operation: "upgrade",
      phase: "migrating",
      db_index: 3,
      total_dbs: 9,
      updated_at: 1_000,
    });
    const active = readMaintenanceState(dir, 1_000);
    expect(active).toMatchObject({
      operation: "upgrade",
      phase: "migrating",
      dbIndex: 3,
      dbTotal: 9,
      active: true,
      stale: false,
    });
    writeStatus(dir, { operation: "restore", phase: "done", updated_at: 1_000 });
    expect(readMaintenanceState(dir, 1_000)?.active).toBe(false);
    writeStatus(dir, { operation: "import", phase: "failed", updated_at: 1_000 });
    expect(readMaintenanceState(dir, 1_000)?.active).toBe(false);
  });

  it("超过 5 分钟 → stale 但仍不自动杀", () => {
    const dir = tempDir();
    writeStatus(dir, {
      operation: "upgrade",
      phase: "copying",
      updated_at: 1_000,
    });
    const state = readMaintenanceState(dir, 1_000 + STATUS_STALE_MS + 1);
    expect(state).toMatchObject({ active: true, stale: true });
  });

  it("rollback marker 优先，损坏也 fail-safe 显示回退态", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "rollback-marker.json"), JSON.stringify({ phase: "committed" }));
    expect(readMaintenanceState(dir, 1_000)).toMatchObject({
      operation: "rollback",
      marker: true,
      active: true,
    });
    writeFileSync(join(dir, "rollback-marker.json"), "{not-json");
    expect(readMaintenanceState(dir, 1_000)).toMatchObject({
      operation: "rollback",
      phase: "unknown",
      active: true,
    });
  });

  it("维护页脚本写入 data-status/operation/phase/db-index/db-total", () => {
    const script = maintenancePageScript({
      operation: "upgrade",
      phase: "migrating",
      dbIndex: 2,
      dbTotal: 9,
      active: true,
      stale: false,
      marker: false,
    });
    expect(script).toContain("dataset.status");
    expect(script).toContain("dataset.operation");
    expect(script).toContain("dataset.phase");
    expect(script).toContain("dataset.dbIndex");
    expect(script).toContain("dataset.dbTotal");
    expect(script).toContain("数据升级");
  });
});
