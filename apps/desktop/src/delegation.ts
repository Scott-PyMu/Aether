/**
 * ADR-047：Bot 首次派遣确认 IPC 客户端。
 */
import { client } from "@aether/protocol";

export interface DelegationPendingEntry {
  request_id: string;
  session_id: string;
  bot_id: string;
  bot_name: string;
  intent: string;
  waiting_ms: number;
}

export interface DelegationPendingList {
  items: DelegationPendingEntry[];
  count: number;
}

export interface DelegationIpc {
  listPending(): Promise<DelegationPendingList>;
  confirm(requestId: string, allow: boolean, remember: boolean): Promise<{ allow: boolean }>;
}

export const delegationIpc: DelegationIpc = {
  async listPending() {
    return client.botDelegationPending<DelegationPendingList>({});
  },
  async confirm(requestId, allow, remember) {
    return client.botDelegationConfirm<{ allow: boolean }>({
      request_id: requestId,
      allow,
      remember,
    });
  },
};
