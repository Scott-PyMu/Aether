/**
 * 本地视觉预览：用虚拟 Bot / 会话 / 事件数据渲染 Bots 状态看板，便于查看正常填充态。
 * 不参与 Electron 应用运行时逻辑。
 */
import type { AetherEvent } from "@aether/protocol";
import React, { useMemo, useState } from "react";
import { createRoot } from "react-dom/client";

import { BotProcessPanel, BotSidebarList } from "./BotStatusBoard";
import type { BotEntry } from "./bots";
import { EventStore } from "./eventStore";
import type { MessageRow, SessionIpc, SessionSummary } from "./session";
import "./styles.css";

const NOW = Date.now();
const ago = (minutes: number) => NOW - minutes * 60_000;

function makeBot(
  input: Pick<BotEntry, "id" | "name" | "description" | "runtime_id" | "model_id"> &
    Partial<BotEntry>,
): BotEntry {
  return {
    avatar_ref: null,
    execution_target: "local",
    execution_server_id: null,
    thinking_depth: 2,
    model_fallback: [],
    system_prompt: "",
    permission: { full_access: false, rules: {} },
    tool_allowlist: ["fs.read", "fs.write", "exec", "net"],
    delegate_limit: 5,
    accepts_from: ["general_assistant", "workflow"],
    can_delegate_to: [],
    memory_enabled: true,
    is_builtin: false,
    created_at: ago(60 * 24 * 30),
    updated_at: ago(60 * 24 * 3),
    availability: {
      available: true,
      missing_dependencies: [],
      isolation_level: "enforced",
    },
    ...input,
  };
}

const demoBots: BotEntry[] = [
  makeBot({
    id: "01JPREVIEWBOT000000000001",
    name: "发布助手",
    description: "负责版本发布检查、变更说明与发布清单",
    runtime_id: "claude-code",
    model_id: "claude-sonnet-4-5",
    avatar_ref: "icon://robot/hermes/d97706",
    tool_allowlist: ["fs.read", "fs.write", "exec", "net", "memory.read", "memory.append"],
  }),
  makeBot({
    id: "01JPREVIEWBOT000000000002",
    name: "代码审查",
    description: "对 PR 做对抗式审查，定位风险、遗漏与回归",
    runtime_id: "deepseek-harness",
    model_id: "deepseek-v4",
    avatar_ref: "icon://robot/athena/d97706",
    availability: {
      available: true,
      missing_dependencies: [],
      isolation_level: "prompt_only",
    },
  }),
  makeBot({
    id: "01JPREVIEWBOT000000000003",
    name: "文档整理",
    description: "整理会议纪要、需求文档并输出可执行待办",
    runtime_id: "codex",
    model_id: "gpt-5.2-codex",
    avatar_ref: "icon://robot/apollo/eab308",
  }),
];

const demoMessages: Record<string, MessageRow[]> = {
  "01JPREVIEWSESSION000000001": [
    {
      id: "01JPREVIEWMSG000000000001",
      session_id: "01JPREVIEWSESSION000000001",
      role: "user",
      content: "整理 v1.4.0 的发布检查清单，核对外部依赖与破坏性变更，并确认安装包校验结果。",
      seq: 1,
      created_at: ago(1),
    },
  ],
  "01JPREVIEWSESSION000000002": [
    {
      id: "01JPREVIEWMSG000000000002",
      session_id: "01JPREVIEWSESSION000000002",
      role: "user",
      content: "核对 package 与 Cargo 依赖锁定是否一致，并检查数据库迁移清单。",
      seq: 1,
      created_at: ago(14),
    },
  ],
  "01JPREVIEWSESSION000000003": [
    {
      id: "01JPREVIEWMSG000000000003",
      session_id: "01JPREVIEWSESSION000000003",
      role: "user",
      content: "审查 PR #128 中流式会话搜索的并发安全与错误边界，重点看取消与超时路径。",
      seq: 1,
      created_at: ago(3),
    },
  ],
  "01JPREVIEWSESSION000000004": [
    {
      id: "01JPREVIEWMSG000000000004",
      session_id: "01JPREVIEWSESSION000000004",
      role: "user",
      content: "整理 12 月需求评审纪要，按负责人拆分后续待办。",
      seq: 1,
      created_at: ago(28),
    },
  ],
  "01JPREVIEWSESSION000000005": [
    {
      id: "01JPREVIEWMSG000000000005",
      session_id: "01JPREVIEWSESSION000000005",
      role: "user",
      content: "根据变更清单起草对外发布公告，并标注升级注意事项与回滚步骤。",
      seq: 1,
      created_at: ago(6),
    },
  ],
};

function event(
  sessionId: string,
  seq: number,
  type: string,
  runId: string | null,
  payload: unknown,
  minutesAgo: number,
): AetherEvent {
  return {
    v: 1,
    id: `${sessionId}-evt-${seq}`,
    session_id: sessionId,
    run_id: runId,
    runtime_id: "claude-code",
    seq,
    ts: ago(minutesAgo),
    type,
    payload,
  };
}

const demoEvents: Record<string, AetherEvent[]> = {
  // 进行中：任务目标 → 模型执行中 → fs.read 完成 → exec 完成 → net 执行中
  "01JPREVIEWSESSION000000001": [
    event("01JPREVIEWSESSION000000001", 1, "run.started", "run-release-1", {}, 1),
    event(
      "01JPREVIEWSESSION000000001",
      2,
      "tool.call_started",
      "run-release-1",
      { tool_call_id: "tool-read-1", tool_name: "fs.read" },
      1,
    ),
    event(
      "01JPREVIEWSESSION000000001",
      3,
      "tool.call_completed",
      "run-release-1",
      { tool_call_id: "tool-read-1", tool_name: "fs.read", duration_ms: 360 },
      1,
    ),
    event(
      "01JPREVIEWSESSION000000001",
      4,
      "tool.call_started",
      "run-release-1",
      { tool_call_id: "tool-exec-1", tool_name: "exec" },
      1,
    ),
    event(
      "01JPREVIEWSESSION000000001",
      5,
      "tool.call_completed",
      "run-release-1",
      { tool_call_id: "tool-exec-1", tool_name: "exec", duration_ms: 1280 },
      1,
    ),
    event(
      "01JPREVIEWSESSION000000001",
      6,
      "tool.call_started",
      "run-release-1",
      { tool_call_id: "tool-net-1", tool_name: "net" },
      1,
    ),
  ],
  // 已完成：任务目标 → 模型执行完成 → 模型输出
  "01JPREVIEWSESSION000000002": [
    event("01JPREVIEWSESSION000000002", 1, "run.started", "run-release-2", {}, 14),
    event(
      "01JPREVIEWSESSION000000002",
      2,
      "message.completed",
      "run-release-2",
      {
        message: {
          id: "01JPREVIEWASST000000000002",
          content: "核对完成：依赖锁定一致，迁移清单与发布说明相符，未发现遗漏。",
        },
      },
      14,
    ),
    event("01JPREVIEWSESSION000000002", 3, "run.completed", "run-release-2", {}, 14),
  ],
  // 等待审批：任务目标 → fs.read 完成 → 等待权限审批
  "01JPREVIEWSESSION000000003": [
    event(
      "01JPREVIEWSESSION000000003",
      1,
      "tool.call_started",
      null,
      { tool_call_id: "tool-review-1", tool_name: "fs.read" },
      3,
    ),
    event(
      "01JPREVIEWSESSION000000003",
      2,
      "tool.call_completed",
      null,
      { tool_call_id: "tool-review-1", tool_name: "fs.read", duration_ms: 520 },
      3,
    ),
  ],
  // 空闲 Bot 的最近一次完成会话
  "01JPREVIEWSESSION000000004": [
    event("01JPREVIEWSESSION000000004", 1, "run.started", "run-docs-1", {}, 28),
    event(
      "01JPREVIEWSESSION000000004",
      2,
      "message.completed",
      "run-docs-1",
      {
        message: {
          id: "01JPREVIEWASST000000000004",
          content: "已整理 12 条评审结论，拆分为 7 项待办并按负责人归档。",
        },
      },
      28,
    ),
    event("01JPREVIEWSESSION000000004", 3, "run.completed", "run-docs-1", {}, 28),
  ],
  // 同一 Bot 的第二个进行中任务（已暂停）
  "01JPREVIEWSESSION000000005": [
    event("01JPREVIEWSESSION000000005", 1, "run.started", "run-release-3", {}, 6),
    event(
      "01JPREVIEWSESSION000000005",
      2,
      "tool.call_started",
      "run-release-3",
      { tool_call_id: "tool-write-1", tool_name: "fs.write" },
      6,
    ),
    event(
      "01JPREVIEWSESSION000000005",
      3,
      "tool.call_completed",
      "run-release-3",
      { tool_call_id: "tool-write-1", tool_name: "fs.write", duration_ms: 430 },
      6,
    ),
  ],
};

const demoStore = new EventStore({ batchMs: 0 });
for (const events of Object.values(demoEvents)) {
  for (const item of events) {
    demoStore.ingest(item);
  }
}
demoStore.flush();

function makeSession(
  input: Pick<SessionSummary, "id" | "title" | "status" | "bot_id" | "bot_name" | "runtime_id" | "model"> &
    Partial<SessionSummary> & { updated_at: number },
): SessionSummary {
  return {
    session_type: "single_bot",
    created_at: input.updated_at - 60_000,
    ...input,
  };
}

const demoBotsById = new Map(demoBots.map((bot) => [bot.id, bot] as const));
const demoSessionSpecs: Array<
  Pick<SessionSummary, "id" | "title" | "status" | "bot_id" | "bot_name" | "runtime_id" | "model"> & {
    updated_at: number;
  }
> = [
  {
    id: "01JPREVIEWSESSION000000001",
    title: "发布 v1.4.0 版本说明与检查",
    status: "running",
    bot_id: "01JPREVIEWBOT000000000001",
    bot_name: "发布助手",
    runtime_id: "claude-code",
    model: "claude-sonnet-4-5",
    updated_at: ago(1),
  },
  {
    id: "01JPREVIEWSESSION000000002",
    title: "核对依赖锁定与迁移清单",
    status: "completed",
    bot_id: "01JPREVIEWBOT000000000001",
    bot_name: "发布助手",
    runtime_id: "claude-code",
    model: "claude-sonnet-4-5",
    updated_at: ago(14),
  },
  {
    id: "01JPREVIEWSESSION000000003",
    title: "审查 PR #128：流式会话搜索",
    status: "waiting_permission",
    bot_id: "01JPREVIEWBOT000000000002",
    bot_name: "代码审查",
    runtime_id: "deepseek-harness",
    model: "deepseek-v4",
    updated_at: ago(3),
  },
  {
    id: "01JPREVIEWSESSION000000004",
    title: "整理 12 月需求评审纪要",
    status: "completed",
    bot_id: "01JPREVIEWBOT000000000003",
    bot_name: "文档整理",
    runtime_id: "codex",
    model: "gpt-5.2-codex",
    updated_at: ago(28),
  },
  {
    id: "01JPREVIEWSESSION000000005",
    title: "整理发布公告草稿与客户通知",
    status: "paused",
    bot_id: "01JPREVIEWBOT000000000001",
    bot_name: "发布助手",
    runtime_id: "claude-code",
    model: "claude-sonnet-4-5",
    updated_at: ago(6),
  },
];
const demoWorkspace = "E:\\projects\\aether";
const demoRuntimeIds: Record<string, string> = {
  "01JPREVIEWSESSION000000001": "claude-code",
  "01JPREVIEWSESSION000000002": "claude-code",
  "01JPREVIEWSESSION000000003": "deepseek-harness",
  "01JPREVIEWSESSION000000004": "codex",
  "01JPREVIEWSESSION000000005": "claude-code",
};
const demoSessions: SessionSummary[] = demoSessionSpecs.map((spec) =>
  makeSession({
    ...spec,
    workspace_root: demoWorkspace,
    bot_degraded: false,
    // 运行时字段由每个会话的规格决定；这里仅补全展示所需字段。
    ...(demoRuntimeIds[spec.id] ? { runtime_id: demoRuntimeIds[spec.id] } : {}),
  }),
);

const demoIpc: Pick<SessionIpc, "messagesPage"> = {
  async messagesPage(input) {
    return {
      session_id: input.session_id,
      last_seq: null,
      max_seq: null,
      events: [],
      messages: demoMessages[input.session_id] ?? [],
      complete: true,
    };
  },
};

function BotBoardPreview() {
  const [selectedBotId, setSelectedBotId] = useState(demoBots[0]!.id);
  const selectedBot = useMemo(
    () => demoBotsById.get(selectedBotId) ?? demoBots[0] ?? null,
    [selectedBotId],
  );
  const noop = () => undefined;

  return (
    <div className="app" data-theme="light">
      <div className="app-main">
        <section
          className="workbench"
          data-testid="workbench"
          data-mode="bot"
          data-view="workbench"
          style={{ width: "100%", height: "100vh" }}
        >
          <div className="center">
            <div className="bot-board-layout">
              <aside className="bot-board-column">
                <BotSidebarList
                  bots={demoBots}
                  sessions={demoSessions}
                  selectedBotId={selectedBotId}
                  onSelectBot={setSelectedBotId}
                  onCreateBot={noop}
                  onImportBot={noop}
                />
              </aside>
              <BotProcessPanel
                bot={selectedBot}
                bots={demoBots}
                sessions={demoSessions}
                store={demoStore}
                ipc={demoIpc}
                onOpenSession={noop}
                onEditBot={noop}
              />
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}

const container = document.getElementById("root");
if (container === null) {
  throw new Error("Preview root container missing");
}
document.documentElement.dataset.theme = "light";
document.documentElement.dataset.themeSource = "explicit";
document.documentElement.lang = "zh-CN";
createRoot(container).render(
  <React.StrictMode>
    <BotBoardPreview />
  </React.StrictMode>,
);
