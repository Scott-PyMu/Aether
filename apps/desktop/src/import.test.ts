import { describe, expect, it, vi } from "vitest";

const { client } = vi.hoisted(() => ({
  client: {
    sessionImport: vi.fn(),
    archiveImport: vi.fn(),
    importStatus: vi.fn(),
    importCancel: vi.fn(),
    refPick: vi.fn(),
    appRestart: vi.fn(),
  },
}));

vi.mock("@aether/protocol", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@aether/protocol")>();
  return { ...actual, client };
});

import { importIpc, importIsCancellable, importIsTerminal } from "./import";

describe("import helpers", () => {
  it("终态/可取消矩阵", () => {
    for (const status of ["completed", "failed", "cancelled", "awaiting_restart"] as const) {
      expect(importIsTerminal(status)).toBe(true);
    }
    for (const status of ["staging", "validating", "applying"] as const) {
      expect(importIsTerminal(status)).toBe(false);
      expect(importIsCancellable(status)).toBe(true);
    }
    expect(importIsCancellable("completed")).toBe(false);
  });

  it("IPC 映射与默认参数", async () => {
    client.sessionImport.mockResolvedValueOnce({ job_id: "j1", status: "staging" });
    await expect(importIpc.startSession("C:\\a.json")).resolves.toEqual({
      job_id: "j1",
      status: "staging",
    });
    expect(client.sessionImport).toHaveBeenCalledWith({
      source_path: "C:\\a.json",
      mode: "remap",
      dry_run: false,
    });

    client.archiveImport.mockResolvedValueOnce({ job_id: "j2", status: "staging" });
    await importIpc.startArchive("C:\\b.zip", "preserve", true);
    expect(client.archiveImport).toHaveBeenCalledWith({
      source_path: "C:\\b.zip",
      mode: "preserve",
      dry_run: true,
    });

    client.importStatus.mockResolvedValueOnce({ job_id: "j1" });
    await importIpc.status("j1");
    expect(client.importStatus).toHaveBeenCalledWith({
      job_id: "j1",
      include_warnings: true,
    });
    client.importStatus.mockResolvedValueOnce({ job_id: "j1" });
    await importIpc.status("j1", false);
    expect(client.importStatus).toHaveBeenLastCalledWith({
      job_id: "j1",
      include_warnings: false,
    });

    client.importCancel.mockResolvedValueOnce({ status: "cancelled" });
    await expect(importIpc.cancel("j1")).resolves.toEqual({ status: "cancelled" });
    expect(client.importCancel).toHaveBeenCalledWith({ job_id: "j1" });

    client.refPick.mockResolvedValueOnce({ path: "C:\\a.json" });
    await expect(importIpc.pickFile()).resolves.toBe("C:\\a.json");
    client.refPick.mockResolvedValueOnce({ path: null });
    await expect(importIpc.pickFile()).resolves.toBeNull();

    client.appRestart.mockResolvedValueOnce(undefined);
    await importIpc.restart();
    expect(client.appRestart).toHaveBeenCalledWith({ confirm: true });
  });
});
