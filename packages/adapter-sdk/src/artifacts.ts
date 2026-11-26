/**
 * ADR-043 v0.2：工具输出/思考 staging 写入（adapter → core artifact store）。
 *
 * 约束：
 * - 单 artifact 64MB 环形（保留最后 64MB）；数据体不过线，仅上报 `staging:<token>`；
 * - 由 core ingest 脱敏后提交；adapter 侧不做可信脱敏；
 * - 未注入 `AETHER_ARTIFACT_STAGING_DIR` 时返回 `null`（能力降级：只报 preview）。
 */

import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const ARTIFACT_STAGING_ENV = "AETHER_ARTIFACT_STAGING_DIR";
export const ARTIFACT_MAX_BYTES = 64 * 1024 * 1024;
export const ARTIFACT_PREVIEW_BYTES = 4 * 1024;
export const STAGING_REF_PREFIX = "staging:";

export interface StagedArtifact {
  /** 事件 `output_ref` / `reasoning_ref` 值。 */
  ref: string;
  /** 写入字节（≤64MB）。 */
  bytes: number;
  /** 尾部预览（≤4KiB）。 */
  preview: string;
}

/** staging 根目录（未配置 → `undefined`）。 */
export function artifactStagingDir(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const value = env[ARTIFACT_STAGING_ENV];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** 工具调用/推理块 id → 安全文件名 token。 */
function safeToken(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/g, "_");
}

/**
 * 写入完整输出（文本/结构化序列化后的文本）到 staging；返回事件引用。
 * 同名写入覆盖（同一 tool call 的完整输出以最后一次为准）。
 */
export function writeStagedArtifact(
  token: string,
  text: string,
  env: NodeJS.ProcessEnv = process.env,
): StagedArtifact | null {
  const directory = artifactStagingDir(env);
  if (directory === undefined) return null;
  let buffer = Buffer.from(text, "utf8");
  if (buffer.byteLength > ARTIFACT_MAX_BYTES) {
    buffer = buffer.subarray(buffer.byteLength - ARTIFACT_MAX_BYTES);
  }
  const name = safeToken(token);
  const target = join(directory, name);
  const temp = join(directory, `.${name}.tmp`);
  try {
    mkdirSync(directory, { recursive: true });
    writeFileSync(temp, buffer);
    renameSync(temp, target);
  } catch {
    try {
      rmSync(temp, { force: true });
    } catch {
      /* 忽略清理失败 */
    }
    return null;
  }
  const previewStart = Math.max(0, buffer.byteLength - ARTIFACT_PREVIEW_BYTES);
  return {
    ref: `${STAGING_REF_PREFIX}${name}`,
    bytes: buffer.byteLength,
    preview: buffer.subarray(previewStart).toString("utf8"),
  };
}

/** 结构化工具结果 → 可读文本（对象/数组 JSON；字符串原样）。 */
export function stringifyToolOutput(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined || value === null) return "";
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}
