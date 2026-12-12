/**
 * ADR-047 T4-3：对话流内 Agent 记忆写入确认 IPC 客户端。
 */
import { client } from "@aether/protocol";

export interface MemoryWritePendingEntry {
  request_id: string;
  session_id: string;
  bot_id: string;
  bot_name: string;
  tool: "memory.write" | "memory.append";
  before: string;
  after: string;
  base_hash: string;
  waiting_ms: number;
}

export interface MemoryWritePendingList {
  items: MemoryWritePendingEntry[];
  count: number;
}

export interface MemoryWriteConfirmResult {
  request_id: string;
  allowed: boolean;
  conflict: boolean;
  current?: string;
  hash?: string;
}

export interface MemoryWriteIpc {
  listPending(sessionId?: string): Promise<MemoryWritePendingList>;
  confirm(requestId: string, allow: boolean): Promise<MemoryWriteConfirmResult>;
  undo(botId: string): Promise<{ content: string; archive: string; bytes: number; hash: string }>;
}

export const memoryWriteIpc: MemoryWriteIpc = {
  async listPending(sessionId) {
    return client.botMemoryWritePending<MemoryWritePendingList>(
      sessionId ? { session_id: sessionId } : {},
    );
  },
  async confirm(requestId, allow) {
    return client.botMemoryWriteConfirm<MemoryWriteConfirmResult>({
      request_id: requestId,
      allow,
    });
  },
  async undo(botId) {
    return client.botMemoryUndo<{
      content: string;
      archive: string;
      bytes: number;
      hash: string;
    }>({ bot_id: botId });
  },
};
