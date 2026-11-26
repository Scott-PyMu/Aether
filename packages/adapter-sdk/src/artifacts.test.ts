import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  ARTIFACT_MAX_BYTES,
  ARTIFACT_PREVIEW_BYTES,
  artifactStagingDir,
  stringifyToolOutput,
  writeStagedArtifact,
} from "./artifacts";

const cleanups: string[] = [];

afterEach(() => {
  while (cleanups.length > 0) {
    const directory = cleanups.pop();
    if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
  }
});

describe("artifact staging (ADR-043)", () => {
  it("未配置 staging 目录 → null（能力降级）", () => {
    expect(artifactStagingDir({})).toBeUndefined();
    expect(writeStagedArtifact("tool_1", "hello", {})).toBeNull();
  });

  it("写入 staging 并返回安全引用/字节/尾部预览", () => {
    const directory = mkdtempSync(join(tmpdir(), "aether-artifacts-"));
    cleanups.push(directory);
    const env = { AETHER_ARTIFACT_STAGING_DIR: directory };
    const text = `${"a".repeat(ARTIFACT_PREVIEW_BYTES)}tail`;
    const staged = writeStagedArtifact("../tool/1", text, env);
    expect(staged).not.toBeNull();
    expect(staged?.ref).toBe("staging:___tool_1");
    expect(staged?.bytes).toBe(Buffer.byteLength(text));
    expect(staged?.preview.endsWith("tail")).toBe(true);
    expect(readFileSync(join(directory, "___tool_1"), "utf8")).toBe(text);
  });

  it("超过 64MB 保留最后 64MB（环形）", () => {
    const directory = mkdtempSync(join(tmpdir(), "aether-artifacts-ring-"));
    cleanups.push(directory);
    const env = { AETHER_ARTIFACT_STAGING_DIR: directory };
    const text = `${"x".repeat(ARTIFACT_MAX_BYTES)}END`;
    const staged = writeStagedArtifact("big", text, env);
    expect(staged?.bytes).toBe(ARTIFACT_MAX_BYTES);
    expect(staged?.preview.endsWith("END")).toBe(true);
  });

  it("结构化输出序列化", () => {
    expect(stringifyToolOutput({ a: 1 })).toBe('{"a":1}');
    expect(stringifyToolOutput("text")).toBe("text");
    expect(stringifyToolOutput(undefined)).toBe("");
  });
});
