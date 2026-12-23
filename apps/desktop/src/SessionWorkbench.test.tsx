/**
 * 会话工作台集成测试（M3-02 DoD1/DoD2/DoD3）：
 * - DoD1：创建 → 发送 → 流式渲染 → 中断 → 状态正确（事件流驱动，React 真实订阅）；
 * - DoD2：运行时选择器展示 cold/ready/degraded/disabled+reason 与能力徽标；
 * - DoD3：会话级模型覆盖透传（`session.create` 参数断言）。
 */
import type { AetherEvent } from "@aether/protocol";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { BotEntry, BotsIpc } from "./bots";
import { EventStore } from "./eventStore";
import { fetchHealth } from "./health";
import { publishHealthState, resetHealthBusForTests } from "./healthBus";
import { SessionWorkbench } from "./SessionWorkbench";

vi.mock("./health", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./health")>();
  return { ...actual, fetchHealth: vi.fn() };
});

const fetchHealthMock = vi.mocked(fetchHealth);
import { subagentIpc } from "./subagents";
import type {
  MessagesPageResult,
  PermissionMode,
  RuntimeInfo,
  SessionIpc,
  SessionStatus,
  SessionSummary,
} from "./session";
import type { WorkspacesIpc } from "./workspace";
import type { SshServerIpc } from "./sshServers";

const SESSION = "01J8ZQ5R0N7W9Y8X6V4T2S0K1A";
const RUN_1 = "01J8ZQ5R0N7W9Y8X6V4T2S0K1R";
const RUN_2 = "01J8ZQ5R0N7W9Y8X6V4T2S0K1S";

let idCounter = 0;

function event(
  seq: number,
  type: string,
  payload: unknown,
  runId: string | null,
): AetherEvent {
  idCounter += 1;
  return {
    v: 1,
    id: `01J${String(idCounter).padStart(23, "0")}`,
    session_id: SESSION,
    run_id: runId,
    runtime_id: "mock",
    seq,
    ts: Date.now() + seq,
    type,
    payload,
  };
}

function runtime(overrides: Partial<RuntimeInfo>): RuntimeInfo {
  return {
    id: "mock",
    name: "Mock",
    kind: "mock",
    version: "0.1.0",
    protocol: "1.0",
    capabilities: [],
    enabled: true,
    status: "cold",
    status_reason: null,
    ...overrides,
  };
}

function sessionSummary(
  status: SessionStatus,
  overrides: Partial<SessionSummary> = {},
): SessionSummary {
  return {
    id: SESSION,
    runtime_id: "mock",
    workspace_id: null,
    parent_session_id: null,
    title: "工作台会话",
    status,
    model: null,
    created_at: 1,
    updated_at: 1,
    closed_at: null,
    ...overrides,
  };
}

function emptyPage(): MessagesPageResult {
  return {
    session_id: SESSION,
    max_seq: null,
    events: [],
    messages: [],
    complete: true,
  };
}

function fakeIpc(overrides: Partial<SessionIpc> = {}): SessionIpc {
  return {
    listRuntimes: vi.fn(async () => []),
    searchSessions: vi.fn(async () => []),
    renameSession: vi.fn(async (sessionId: string, title: string) => ({
      session_id: sessionId,
      title,
      updated_at: 0,
    })),
    deleteSession: vi.fn(async (sessionId: string) => ({ session_id: sessionId, deleted: true })),
    listSessions: vi.fn(async () => []),
    createSession: vi.fn(async (input) => sessionSummary("idle", {
      runtime_id: input.runtime_id,
      title: input.title,
      model: input.model ?? null,
    })),
    sendMessage: vi.fn(async (input) => ({
      session_id: input.session_id,
      message_id: "01J8ZQ5R0N7W9Y8X6V4T2S0K1M",
      run_id: RUN_1,
      queued: false,
      duplicate: false,
    })),
    interruptSession: vi.fn(async (sessionId) => ({
      session_id: sessionId,
      interrupted_run: RUN_2,
    })),
    pauseSession: vi.fn(),
    resumeSession: vi.fn(),
    disposeSession: vi.fn(async (sessionId) => ({
      session_id: sessionId,
      status: "completed" as SessionStatus,
    })),
    messagesPage: vi.fn(async () => emptyPage()),
    // M3-06：一键重放命令面（本文件不消费；缺省替身保持接口完整）。
    retryRun: vi.fn(async () => ({
      session_id: SESSION,
      run_id: RUN_1,
      input_message_id: "01J8ZQ5R0N7W9Y8X6V4T2S0K1M",
      queued: false,
    })),
    // M6-01/ADR-014：权限模式命令面（本文件不消费；缺省替身保持接口完整）。
    setPermissionMode: vi.fn(async (sessionId: string, mode: PermissionMode) => ({
      session_id: sessionId,
      permission_mode: mode,
      previous_permission_mode: "workspace_write",
    })),
    ...overrides,
  };
}

const stores: EventStore[] = [];

function newStore(): EventStore {
  const store = new EventStore();
  stores.push(store);
  return store;
}

afterEach(() => {
  cleanup();
  resetHealthBusForTests();
  fetchHealthMock.mockReset();
  for (const store of stores.splice(0)) {
    store.dispose();
  }
  vi.restoreAllMocks();
});

describe("SessionWorkbench（M3-02）", () => {
  it("DoD2：运行时选择器展示状态、原因与能力徽标", async () => {
    const ipc = fakeIpc({
      listRuntimes: async () => [
        runtime({ id: "codex", name: "Codex", status: "ready", capabilities: ["session.send", "tools.list"] }),
        runtime({ id: "claude-code", name: "Claude Code", status: "degraded", status_reason: "crash_loop" }),
        runtime({ id: "deepseek-harness", name: "DSH", status: "cold" }),
        runtime({ id: "mock", name: "Mock", status: "disabled", status_reason: "untrusted" }),
      ],
    });
    render(<SessionWorkbench store={newStore()} ipc={ipc} />);

    const options = await screen.findAllByTestId("runtime-option");
    expect(options).toHaveLength(4);
    expect(options.map((option) => option.getAttribute("data-status"))).toEqual([
      "ready",
      "degraded",
      "cold",
      "disabled",
    ]);
    const reasons = screen.getAllByTestId("runtime-reason").map((node) => node.textContent);
    expect(reasons).toEqual(["crash_loop", "untrusted"]);
    const badges = screen.getAllByTestId("capability-badge").map((node) => node.textContent);
    expect(badges).toEqual(["session.send", "tools.list"]);
    // 默认选中第一个 ready 运行时。
    expect(options[0]?.getAttribute("data-selected")).toBe("true");
  });

  it("底部用户菜单打开设置时携带当前会话工作区；顶部不再渲染「更多」入口", async () => {
    const workspaceId = "01J0000000000000000000WSSH";
    const listRuntimes = vi.fn(async () => [
      runtime({ id: "grok-build", name: "Grok Build", status: "ready" }),
    ]);
    const ipc = fakeIpc({
      listRuntimes,
      listSessions: async () => [
        sessionSummary("idle", { workspace_id: workspaceId, title: "远程会话" }),
      ],
    });
    const onOpenSettings = vi.fn();
    render(
      <SessionWorkbench
        store={newStore()}
        ipc={ipc}
        onOpenSettings={onOpenSettings}
      />,
    );
    await waitFor(() => expect(listRuntimes).toHaveBeenCalledWith(workspaceId));
    expect(screen.queryByTestId("side-more")).toBeNull();
    fireEvent.click(screen.getByTestId("user-menu-toggle"));
    fireEvent.click(screen.getByTestId("settings-open"));
    expect(onOpenSettings).toHaveBeenCalledWith(workspaceId);
  });

  it("marks Bot agents unavailable in Bot mode when the active workspace runtime is disconnected", async () => {
    const botEntry: BotEntry = {
      id: "01J00000000000000000000B01",
      name: "代码审查",
      description: "对抗式审查",
      avatar_ref: null,
      runtime_id: "claude-code",
      execution_target: "local",
      execution_server_id: null,
      model_id: null,
      thinking_depth: null,
      model_fallback: [],
      system_prompt: "",
      permission: { full_access: false, rules: {} },
      tool_allowlist: [],
      delegate_limit: 5,
      accepts_from: ["general_assistant"],
      can_delegate_to: [],
      memory_enabled: true,
      is_builtin: false,
      created_at: 1,
      updated_at: 1,
      availability: {
        available: true,
        missing_dependencies: [],
        isolation_level: "prompt_only",
      },
    };
    const botsIpc = {
      listBots: vi.fn(async () => [botEntry]),
    } as unknown as BotsIpc;
    const ipc = fakeIpc({
      listRuntimes: async () => [
        runtime({
          id: "claude-code",
          name: "Claude Code",
          status: "degraded",
          status_reason: "heartbeat_failed",
        }),
      ],
    });
    render(<SessionWorkbench store={newStore()} ipc={ipc} botsIpc={botsIpc} />);
    fireEvent.click(await screen.findByTestId("mode-bot"));
    const card = await screen.findByTestId("bot-status-card");
    await waitFor(() => expect(card.getAttribute("data-status")).toBe("unavailable"));
    expect(screen.getByTestId("bot-status-missing").textContent).toContain(
      "运行时不可用: claude-code",
    );
  });

  it("Bots 主界面：新建/编辑/导入以抽屉打开，关闭后仍停留在状态看板", async () => {
    const botEntry: BotEntry = {
      id: "01J00000000000000000000B01",
      name: "代码审查",
      description: "对抗式审查",
      avatar_ref: null,
      runtime_id: "claude-code",
      execution_target: "local",
      execution_server_id: null,
      model_id: null,
      thinking_depth: null,
      model_fallback: [],
      system_prompt: "",
      permission: { full_access: false, rules: {} },
      tool_allowlist: [],
      delegate_limit: 5,
      accepts_from: ["general_assistant"],
      can_delegate_to: [],
      memory_enabled: true,
      is_builtin: false,
      created_at: 1,
      updated_at: 1,
      availability: { available: true, missing_dependencies: [], isolation_level: "prompt_only" },
    };
    const botsIpc = {
      listBots: vi.fn(async () => [botEntry]),
      listRuntimes: vi.fn(async () => [
        runtime({ id: "claude-code", name: "Claude Code", status: "ready" }),
      ]),
      listProviders: vi.fn(async () => []),
      getMemory: vi.fn(async () => ({ content: "", archive: "", bytes: 0, hash: "h1" })),
    } as unknown as BotsIpc;
    const sshServersIpc = {
      list: vi.fn(async () => ({ servers: [] })),
    } as unknown as SshServerIpc;
    const ipc = fakeIpc({
      listSessions: async () => [
        sessionSummary("idle", { bot_id: botEntry.id, title: "代码审查会话" }),
      ],
    });
    render(
      <SessionWorkbench
        store={newStore()}
        ipc={ipc}
        botsIpc={botsIpc}
        sshServersIpc={sshServersIpc}
      />,
    );
    fireEvent.click(await screen.findByTestId("mode-bot"));
    expect(await screen.findByTestId("bot-side-create")).toBeTruthy();
    expect(screen.getByTestId("bot-side-import")).toBeTruthy();
    expect(screen.queryByTestId("bot-toggle-archived")).toBeNull();
    expect(screen.queryByTestId("bot-dialog")).toBeNull();

    // 状态列「+」→ 直接打开新建抽屉；点击遮罩不关闭。
    fireEvent.click(screen.getByTestId("bot-side-create"));
    const createDialog = await screen.findByTestId("bot-dialog");
    expect(createDialog.getAttribute("data-mode")).toBe("create");
    expect((screen.getByTestId("bot-edit-name") as HTMLInputElement).value).toBe("");
    fireEvent.mouseDown(screen.getByTestId("bot-dialog-overlay"));
    expect(screen.getByTestId("bot-dialog")).toBeTruthy();

    // 关闭抽屉后回到 Bots 状态看板（不再停留在“职责单元”管理页）。
    fireEvent.click(screen.getByTestId("bot-dialog-close"));
    expect(screen.queryByTestId("bot-dialog")).toBeNull();
    expect(screen.getByTestId("bot-board-layout")).toBeTruthy();
    expect(screen.queryByTestId("bot-manager")).toBeNull();

    // 过程面板「编辑 Bot」→ 抽屉内定位当前 Bot，并提供配置/记忆/更多操作。
    fireEvent.click(await screen.findByTestId("bot-process-edit"));
    const editDialog = await screen.findByTestId("bot-dialog");
    expect(editDialog.getAttribute("data-mode")).toBe("edit");
    expect((screen.getByTestId("bot-edit-name") as HTMLInputElement).value).toBe("代码审查");
    expect(screen.getByTestId("bot-dialog-tab-config")).toBeTruthy();
    expect(screen.getByTestId("bot-dialog-tab-memory")).toBeTruthy();
    expect(screen.getByTestId("bot-dialog-tab-more")).toBeTruthy();
    expect(screen.getByTestId("bot-dialog-tab-extensions")).toBeTruthy();
    fireEvent.click(screen.getByTestId("bot-dialog-tab-more"));
    expect(screen.getByTestId("bot-more-duplicate")).toBeTruthy();
    expect(screen.getByTestId("bot-more-export")).toBeTruthy();
    expect(screen.queryByTestId("bot-more-archive")).toBeNull();
    expect(screen.getByTestId("bot-more-delete")).toBeTruthy();
    fireEvent.click(screen.getByTestId("bot-dialog-close"));
    expect(screen.queryByTestId("bot-dialog")).toBeNull();
    expect(screen.getByTestId("bot-board-layout")).toBeTruthy();

    // 状态列导入入口 → 导入抽屉。
    fireEvent.click(screen.getByTestId("bot-side-import"));
    const importDialog = await screen.findByTestId("bot-dialog");
    expect(importDialog.getAttribute("data-mode")).toBe("import");
    expect(screen.getByTestId("bot-import")).toBeTruthy();
    fireEvent.click(screen.getByTestId("bot-dialog-close"));
    expect(screen.queryByTestId("bot-dialog")).toBeNull();
  });

  it("选择固定服务器 Bot 时自动切换新建会话草稿工作区并按该服务器工作区创建", async () => {
    const serverId = "01J0000000000000000000S01";
    const remoteId = "01J0000000000000000000WS1";
    const listRuntimes = vi.fn(async () => [
      runtime({ id: "mock", name: "Mock", status: "ready" }),
    ]);
    const createSession = vi.fn(async (input: Parameters<SessionIpc["createSession"]>[0]) =>
      sessionSummary("idle", {
        runtime_id: input.runtime_id ?? "mock",
        workspace_id: input.workspace_id ?? null,
        title: input.title,
      }),
    );
    const ipc = fakeIpc({
      listRuntimes,
      listSessions: async () => [],
      createSession,
    });
    const botEntry: BotEntry = {
      id: "01J00000000000000000000B02",
      name: "固定远端",
      description: "",
      avatar_ref: null,
      runtime_id: "mock",
      execution_target: "server",
      execution_server_id: serverId,
      model_id: null,
      thinking_depth: null,
      model_fallback: [],
      system_prompt: "",
      permission: { full_access: false, rules: {} },
      tool_allowlist: [],
      delegate_limit: 5,
      accepts_from: ["general_assistant"],
      can_delegate_to: [],
      memory_enabled: true,
      is_builtin: false,
      created_at: 1,
      updated_at: 1,
      availability: {
        available: true,
        missing_dependencies: [],
        isolation_level: "prompt_only",
      },
    };
    const botsIpc = {
      listBots: vi.fn(async () => [botEntry]),
    } as unknown as BotsIpc;
    const workspacesIpc: WorkspacesIpc = {
      list: vi.fn(async () => ({
        workspaces: [
          {
            workspace_id: remoteId,
            name: "远端工作区",
            root_path: "/srv/code",
            memory_files: [],
            transport: "ssh" as const,
            ssh_host: "10.0.0.1",
            ssh_port: 22,
            ssh_username: "dev",
            active_sessions: 0,
            total_sessions: 0,
            created_at: 1,
            updated_at: 1,
          },
        ],
        unassigned: {
          name: "default",
          root_path: "C:\\Local\\Aether",
          active_sessions: 0,
          total_sessions: 0,
        },
      })),
      create: vi.fn(),
      update: vi.fn(),
      remove: vi.fn(),
      assignSession: vi.fn(),
      pickDirectory: vi.fn(async () => null),
    };
    const sshServersIpc = {
      list: vi.fn(async () => ({
        servers: [
          {
            server_id: serverId,
            name: "remote",
            host: "10.0.0.1",
            port: 22,
            username: "dev",
            auth_kind: "password" as const,
            host_key_policy: "tofu",
            created_at: 1,
            updated_at: 1,
          },
        ],
      })),
    } as unknown as SshServerIpc;
    render(
      <SessionWorkbench
        store={newStore()}
        ipc={ipc}
        botsIpc={botsIpc}
        sshServersIpc={sshServersIpc}
        workspacesIpc={workspacesIpc}
      />,
    );
    fireEvent.click(await screen.findByTestId("new-session-open"));
    await waitFor(() =>
      expect(screen.getByTestId("session-create-form").getAttribute("data-open")).toBe("true"),
    );
    await screen.findByRole("option", { name: "固定远端" });
    fireEvent.change(screen.getByTestId("session-bot-select"), {
      target: { value: botEntry.id },
    });
    await waitFor(() => expect(listRuntimes).toHaveBeenCalledWith(remoteId));
    fireEvent.click(screen.getByTestId("session-create-submit"));
    await waitFor(() => expect(createSession).toHaveBeenCalledTimes(1));
    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        bot_id: botEntry.id,
        workspace_id: remoteId,
      }),
    );
  });

  it("uses Grok Build internal models in the main composer after selecting the runtime", async () => {
    const fetchRuntimeModels = vi.fn(async () => ({
      models: [
        { id: "auto", display_name: "Auto", default: true },
        { id: "grok-4.7", display_name: "Grok 4.7", default: false },
      ],
      source: "acp session/new",
      fetched_at: 1,
    }));
    const createSession = vi.fn(async (input: Parameters<SessionIpc["createSession"]>[0]) =>
      sessionSummary("idle", {
        runtime_id: input.runtime_id ?? "mock",
        title: input.title,
        model: input.model ?? null,
      }),
    );
    const ipc = fakeIpc({
      listRuntimes: async () => [
        runtime({ id: "mock", name: "Mock", status: "ready" }),
        runtime({ id: "grok-build", name: "Grok Build", status: "ready" }),
      ],
      fetchRuntimeModels,
      createSession,
    });
    const { container } = render(<SessionWorkbench store={newStore()} ipc={ipc} />);
    fireEvent.click(await screen.findByTestId("agent-picker-toggle"));
    fireEvent.click(await screen.findByRole("radio", { name: /Grok Build/ }));
    const composer = container.querySelector(".composer-toolbar") as HTMLElement;
    await waitFor(() =>
      expect(
        within(composer).getByTestId("model-selector").getAttribute("data-value"),
      ).toBe("auto"),
    );
    expect(within(composer).queryByTestId("grok-model-picker")).toBeNull();
    fireEvent.click(within(composer).getByTestId("model-selector-toggle"));
    fireEvent.click(within(composer).getByTestId("model-menu-model"));
    const items = await within(composer).findAllByTestId("model-selector-item");
    expect(items.map((item) => item.getAttribute("data-model-id"))).toEqual([
      "auto",
      "grok-4.7",
    ]);
    expect(within(composer).queryByTestId("model-selector-empty")).toBeNull();
    fireEvent.click(
      items.find((item) => item.getAttribute("data-model-id") === "grok-4.7") as HTMLElement,
    );
    await waitFor(() =>
      expect(
        within(composer).getByTestId("model-selector").getAttribute("data-value"),
      ).toBe("grok-4.7"),
    );
    expect(within(composer).getByTestId("model-selector-toggle").textContent).toContain(
      "Grok 4.7",
    );
    fireEvent.click(screen.getByTestId("session-create-submit"));
    await waitFor(() => expect(createSession).toHaveBeenCalledTimes(1));
    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({ runtime_id: "grok-build", model: "grok-4.7" }),
    );
  });

  it("DoD3：会话级模型覆盖透传（session.create 参数断言）", async () => {
    const created: SessionSummary[] = [];
    const createSession = vi.fn(async (input) => {
      const session = sessionSummary("idle", {
        runtime_id: input.runtime_id,
        title: input.title,
        model: input.model ?? null,
      });
      created.push(session);
      return session;
    });
    const ipc = fakeIpc({
      listRuntimes: async () => [runtime({ status: "ready" })],
      // 返回新数组（不返回被原地 push 的同一引用）：`sessions` 状态按不可变语义更新，
      // M3-12 分组 useMemo 才会按依赖变化重算。
      listSessions: async () => [...created],
      createSession,
    });
    render(<SessionWorkbench store={newStore()} ipc={ipc} />);
    await screen.findAllByTestId("runtime-option");

    fireEvent.change(screen.getByTestId("session-model-input"), {
      target: { value: "deepseek-v4-pro" },
    });
    fireEvent.click(screen.getByTestId("session-create-submit"));

    await waitFor(() => expect(createSession).toHaveBeenCalledTimes(1));
    expect(createSession).toHaveBeenCalledWith({
      runtime_id: "mock",
      title: expect.any(String),
      model: "deepseek-v4-pro",
      // M3-10/ADR-010：会话级思考深度随 `session_create` 透传（本次未调整 → 缺省 2）。
      thinking_depth: 2,
      // ADR-048 D-048-5：新建会话省略 permission_mode，由核心默认 danger_full_access。
      // 已手填标题：不请求自动标题。
      // 新建会话标题始终由核心在首条用户消息后生成。
      auto_title: true,
    });
    const item = await screen.findByTestId("session-item");
    expect(item.getAttribute("data-active")).toBe("true");
    expect(screen.getByTestId("session-item-model").textContent).toBe(
      "deepseek-v4-pro",
    );
    // T1 埋点：创建耗时锚点已记录（数值由 M4-04 基准读取）。
    const latency = await screen.findByTestId("create-latency-ms");
    expect(latency.getAttribute("data-ms")).toMatch(/^\d+$/);
  });

  it("新建会话无标题输入 → session_create 始终携带 auto_title=true（首条消息后由核心生成标题）", async () => {
    const createSession = vi.fn(async (input) =>
      sessionSummary("idle", {
        runtime_id: input.runtime_id,
        title: input.title,
      }),
    );
    const ipc = fakeIpc({
      listRuntimes: async () => [runtime({ status: "ready" })],
      listSessions: async () => [],
      createSession,
    });
    render(<SessionWorkbench store={newStore()} ipc={ipc} />);
    await screen.findAllByTestId("runtime-option");

    fireEvent.click(screen.getByTestId("session-create-submit"));
    await waitFor(() => expect(createSession).toHaveBeenCalledTimes(1));
    const input = createSession.mock.calls[0]?.[0] as {
      title?: string;
      auto_title?: boolean;
    };
    expect(input.auto_title).toBe(true);
    // 占位标题仍为非空，满足后端既有标题校验；首条消息后会被自动标题覆盖。
    expect(input.title).toBeTruthy();
  });

  it("新建会话面板打开后 Agent/模型/思考深度均可编辑并用于创建", async () => {
    const createSession = vi.fn(async (input) =>
      sessionSummary("idle", {
        runtime_id: input.runtime_id,
        title: input.title,
        model: input.model ?? null,
        thinking_depth: input.thinking_depth ?? 2,
      }),
    );
    const ipc = fakeIpc({
      listRuntimes: async () => [
        runtime({
          id: "mock",
          name: "Mock",
          status: "ready",
          capabilities: ["session.create", "session.send", "thinking_depth"],
        }),
      ],
      listSessions: async () => [
        sessionSummary("idle", { runtime_id: "mock", model: "old-model" }),
      ],
      createSession,
    });
    render(<SessionWorkbench store={newStore()} ipc={ipc} />);
    await screen.findByTestId("session-item");

    fireEvent.click(screen.getByTestId("new-session-open"));
    const form = await screen.findByTestId("session-create-form");
    await waitFor(() => expect(form.getAttribute("data-open")).toBe("true"));

    const runtimeSelect = screen.getByTestId("session-runtime-select") as HTMLSelectElement;
    const modelInput = screen.getByTestId("session-model-input") as HTMLInputElement;
    const depthSelect = screen.getByTestId("session-thinking-depth") as HTMLSelectElement;
    expect(runtimeSelect.disabled).toBe(false);
    expect(modelInput.disabled).toBe(false);
    expect(depthSelect.disabled).toBe(false);
    // 面板打开期间输入区的 Agent/模型也切换到新建草稿，可编辑。
    expect(
      (screen.getByTestId("model-selector-toggle") as HTMLButtonElement).disabled,
    ).toBe(false);
    expect(
      (screen.getByTestId("runtime-auto-route") as HTMLButtonElement).disabled,
    ).toBe(false);

    fireEvent.change(runtimeSelect, { target: { value: "mock" } });
    fireEvent.change(modelInput, { target: { value: "new-model" } });
    fireEvent.change(depthSelect, { target: { value: "4" } });
    fireEvent.click(screen.getByTestId("session-create-submit"));
    await waitFor(() => expect(createSession).toHaveBeenCalledTimes(1));
    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        runtime_id: "mock",
        model: "new-model",
        thinking_depth: 4,
      }),
    );
  });

  it("新建会话首屏点击已有会话 → 退出首屏并切换到目标会话", async () => {
    const SESSION_A = "01J8ZQ5R0N7W9Y8X6V4T2S0K2A";
    const SESSION_B = "01J8ZQ5R0N7W9Y8X6V4T2S0K2B";
    const ipc = fakeIpc({
      listSessions: async () => [
        sessionSummary("idle", { id: SESSION_A, title: "会话 A" }),
        sessionSummary("idle", { id: SESSION_B, title: "会话 B" }),
      ],
    });
    render(<SessionWorkbench store={newStore()} ipc={ipc} />);
    await screen.findAllByTestId("session-item");

    // 打开「新建会话」→ 主窗格进入首屏（data-new-session=true）。
    fireEvent.click(screen.getByTestId("new-session-open"));
    const pane = screen.getByTestId("pane-primary");
    await waitFor(() => expect(pane.getAttribute("data-new-session")).toBe("true"));

    // 在首屏点击左栏已有会话：必须退出首屏并切到该会话。
    const target = screen
      .getAllByTestId("session-item")
      .find((item) => item.getAttribute("data-session-id") === SESSION_B);
    expect(target).toBeTruthy();
    fireEvent.click(target as HTMLElement);
    await waitFor(() => expect(pane.getAttribute("data-session-id")).toBe(SESSION_B));
    expect(pane.getAttribute("data-new-session")).toBe("false");
    expect(screen.queryByTestId("new-session-hero")).toBeNull();
    await waitFor(() =>
      expect(screen.getByTestId("session-create-form").getAttribute("data-open")).toBe(
        "false",
      ),
    );
  });

  it("Agent/模型/推理强度按会话独立展示与回显", async () => {
    const SESSION_A = "01J8ZQ5R0N7W9Y8X6V4T2S0K2A";
    const SESSION_B = "01J8ZQ5R0N7W9Y8X6V4T2S0K2B";
    const ipc = fakeIpc({
      listRuntimes: async () => [
        runtime({
          id: "mock",
          name: "Mock",
          status: "ready",
          capabilities: ["session.create", "session.send", "thinking_depth"],
        }),
        runtime({
          id: "codex",
          name: "Codex",
          status: "ready",
          capabilities: ["session.create", "session.send", "thinking_depth"],
        }),
      ],
      listSessions: async () => [
        sessionSummary("idle", {
          id: SESSION_A,
          title: "会话 A",
          runtime_id: "mock",
          provider_id: "01J8ZQ5R0N7W9Y8X6V4T2S0P0A",
          model: "model-a",
          thinking_depth: 1,
        }),
        sessionSummary("idle", {
          id: SESSION_B,
          title: "会话 B",
          runtime_id: "codex",
          provider_id: "01J8ZQ5R0N7W9Y8X6V4T2S0P0B",
          model: "model-b",
          thinking_depth: 4,
        }),
      ],
    });
    render(<SessionWorkbench store={newStore()} ipc={ipc} />);

    const open = async (id: string) => {
      const item = (await screen.findAllByTestId("session-item")).find(
        (candidate) => candidate.getAttribute("data-session-id") === id,
      );
      expect(item, `会话 ${id} 未渲染`).toBeTruthy();
      fireEvent.click(item as HTMLElement);
    };

    await open(SESSION_A);
    await waitFor(() => {
      expect(screen.getByTestId("thinking-toggle").getAttribute("data-value")).toBe("1");
    });
    expect(screen.getByTestId("agent-picker-toggle").textContent).toContain("Mock");
    expect(screen.getByTestId("model-selector").getAttribute("data-value")).toBe("model-a");

    await open(SESSION_B);
    await waitFor(() => {
      expect(screen.getByTestId("thinking-toggle").getAttribute("data-value")).toBe("4");
    });
    expect(screen.getByTestId("agent-picker-toggle").textContent).toContain("Codex");
    expect(screen.getByTestId("model-selector").getAttribute("data-value")).toBe("model-b");

    // 会话 B 调整推理强度 0 → 切回 A 仍为 1，再切 B 保持 0（不串会话）。
    fireEvent.click(screen.getByTestId("thinking-toggle"));
    const slider = await screen.findByTestId("thinking-slider");
    fireEvent.change(slider, { target: { value: "0" } });
    await open(SESSION_A);
    await waitFor(() => {
      expect(screen.getByTestId("thinking-toggle").getAttribute("data-value")).toBe("1");
    });
    await open(SESSION_B);
    await waitFor(() => {
      expect(screen.getByTestId("thinking-toggle").getAttribute("data-value")).toBe("0");
    });
  });

  it("DoD1：创建 → 发送 → 流式渲染 → 中断 → 状态正确", async () => {
    let sessionStatus: SessionStatus = "idle";
    const sendMessage = vi
      .fn()
      .mockResolvedValueOnce({
        session_id: SESSION,
        message_id: "01J8ZQ5R0N7W9Y8X6V4T2S0K1M",
        run_id: RUN_1,
        queued: false,
        duplicate: false,
      })
      .mockResolvedValueOnce({
        session_id: SESSION,
        message_id: "01J8ZQ5R0N7W9Y8X6V4T2S0K1N",
        run_id: RUN_2,
        queued: false,
        duplicate: false,
      });
    const interruptSession = vi.fn(async () => {
      sessionStatus = "idle";
      return { session_id: SESSION, interrupted_run: RUN_2 };
    });
    const ipc = fakeIpc({
      listRuntimes: async () => [runtime({ status: "ready" })],
      listSessions: async () => [sessionSummary(sessionStatus)],
      sendMessage,
      interruptSession,
    });
    const store = newStore();
    render(<SessionWorkbench store={store} ipc={ipc} />);

    // 创建/选择：会话列表出现后激活。
    fireEvent.click(await screen.findByTestId("session-item"));
    await screen.findByTestId("composer-input");

    // 发送：ack 快路径 → 乐观用户气泡 + 幂等键（ULID 26 位）。
    fireEvent.change(screen.getByTestId("composer-input"), {
      target: { value: "第一条消息" },
    });
    fireEvent.click(screen.getByTestId("composer-send"));
    await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1));
    const payload = sendMessage.mock.calls[0]?.[0] as {
      text: string;
      client_msg_id: string;
    };
    expect(payload.text).toBe("第一条消息");
    expect(payload.client_msg_id).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);

    // 流式渲染：run.started → delta → 终稿。
    act(() => {
      store.ingest(event(1, "run.started", { run_id: RUN_1 }, RUN_1));
      store.flush();
    });
    act(() => {
      store.ingest(event(2, "message.delta", { message_id: "m-1", text: "流式" }, RUN_1));
      store.ingest(event(3, "message.delta", { message_id: "m-1", text: "回答" }, RUN_1));
      store.flush();
    });
    const streamingBubble = await screen.findByText("流式回答");
    expect(streamingBubble).toBeTruthy();
    const assistantBubble = screen
      .getAllByTestId("message-bubble")
      .find((bubble) => bubble.getAttribute("data-role") === "assistant");
    expect(assistantBubble?.getAttribute("data-streaming")).toBe("true");
    expect(screen.getByTestId("streaming-indicator")).toBeTruthy();
    expect(screen.getByTestId("run-status").textContent).toContain("run 运行中");

    act(() => {
      store.ingest(
        event(
          4,
          "message.completed",
          {
            message: {
              id: "m-1",
              session_id: SESSION,
              run_id: RUN_1,
              role: "assistant",
              content: "流式回答",
              created_at: 1,
            },
            usage: null,
          },
          RUN_1,
        ),
      );
      store.ingest(event(5, "run.completed", { run_id: RUN_1, usage: null }, RUN_1));
      store.flush();
    });
    await waitFor(() => {
      const bubble = screen
        .getAllByTestId("message-bubble")
        .find((node) => node.getAttribute("data-role") === "assistant");
      expect(bubble?.getAttribute("data-streaming")).toBe("false");
    });
    expect(screen.queryByTestId("streaming-indicator")).toBeNull();

    // 第二次发送 → 中断：run.cancelled + 状态条回 idle/cancelled。
    fireEvent.change(screen.getByTestId("composer-input"), {
      target: { value: "第二条消息" },
    });
    fireEvent.click(screen.getByTestId("composer-send"));
    await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(2));
    act(() => {
      store.ingest(event(6, "run.started", { run_id: RUN_2 }, RUN_2));
      store.ingest(event(7, "message.delta", { message_id: "m-2", text: "半截" }, RUN_2));
      store.flush();
    });
    expect(screen.getByTestId("run-status").textContent).toContain("run 运行中");

    fireEvent.click(screen.getByTestId("interrupt"));
    await waitFor(() => expect(interruptSession).toHaveBeenCalledWith(SESSION));
    act(() => {
      store.ingest(
        event(8, "run.cancelled", { run_id: RUN_2, reason: "user_interrupt" }, RUN_2),
      );
      store.flush();
    });
    await waitFor(() => {
      expect(screen.getByTestId("session-status").textContent).toBe("空闲");
      expect(screen.getByTestId("run-status").textContent).toBe("cancelled");
    });
    expect((screen.getByTestId("interrupt") as HTMLButtonElement).disabled).toBe(true);
  });

  it("发送后首 token 前：左对齐「思考中」紧随用户消息（不排到上一轮回复下）", async () => {
    const ipc = fakeIpc({
      listRuntimes: async () => [runtime({ status: "ready" })],
      listSessions: async () => [sessionSummary("idle")],
    });
    const store = newStore();
    render(<SessionWorkbench store={store} ipc={ipc} />);
    fireEvent.click(await screen.findByTestId("session-item"));
    fireEvent.change(screen.getByTestId("composer-input"), {
      target: { value: "你好" },
    });
    fireEvent.click(screen.getByTestId("composer-send"));
    // 乐观用户气泡已落地（其 created_at 为本地时间，晚于 run.started 事件时钟）。
    await screen.findByText("你好");

    act(() => {
      store.ingest(event(1, "run.started", { run_id: RUN_1 }, RUN_1));
      store.flush();
    });

    const thinking = await screen.findByTestId("streaming-indicator");
    expect(thinking.getAttribute("data-state")).toBe("thinking");
    expect(thinking.textContent).toBe("思考中…");
    expect(thinking.closest('[data-role="assistant"]')).toBeTruthy();
    // 气泡顺序：用户消息在前，助手占位（思考中）紧随其后。
    const roles = screen
      .getAllByTestId("message-bubble")
      .map((bubble) => bubble.getAttribute("data-role"));
    expect(roles.slice(-2)).toEqual(["user", "assistant"]);

    // 首 token 到达后切换为「生成中」指示（文字流已可见）。
    act(() => {
      store.ingest(event(2, "message.delta", { message_id: "m-1", text: "答" }, RUN_1));
      store.flush();
    });
    const generating = await screen.findByTestId("streaming-indicator");
    expect(generating.getAttribute("data-state")).toBe("generating");
    expect(generating.textContent).toBe("生成中…");
  });

  it("无运行时/无会话时给出空态提示且发送禁用", async () => {
    const ipc = fakeIpc();
    render(<SessionWorkbench store={newStore()} ipc={ipc} />);
    expect(await screen.findByTestId("runtime-list-empty")).toBeTruthy();
    expect(screen.getByTestId("session-list-empty")).toBeTruthy();
    expect((screen.getByTestId("composer-send") as HTMLButtonElement).disabled).toBe(true);
  });

  it("IPC 失败展示结构化错误（不崩溃）", async () => {
    const ipc = fakeIpc({
      listRuntimes: async () => {
        throw { code: "internal", message: "监督器未接线" };
      },
    });
    render(<SessionWorkbench store={newStore()} ipc={ipc} />);
    const error = await screen.findByTestId("workbench-error");
    expect(error.textContent).toContain("监督器未接线");
  });

  it("M9-09：健康恢复后重新拉 session_list / messages_page", async () => {
    resetHealthBusForTests();
    publishHealthState({
      status: "normal",
      report: null,
      error: null,
      errorCode: null,
    });
    const listSessions = vi.fn(async () => [sessionSummary("idle")]);
    const messagesPage = vi.fn(async () => emptyPage());
    const ipc = fakeIpc({ listSessions, messagesPage });
    render(<SessionWorkbench store={newStore()} ipc={ipc} />);
    await waitFor(() => expect(listSessions).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(messagesPage).toHaveBeenCalled());

    act(() => {
      publishHealthState({
        status: "normal",
        report: null,
        error: "核心未连接",
        errorCode: "core_not_ready",
      });
    });
    act(() => {
      publishHealthState({
        status: "normal",
        report: null,
        error: null,
        errorCode: null,
      });
    });
    await waitFor(() => expect(listSessions).toHaveBeenCalledTimes(2));
    expect(messagesPage.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("M9-09：发送遇 core_not_ready → 等待核心 ready 后同 client_msg_id 自动重试", async () => {
    // 首发生命周期窗口：daemon 预热中；健康查询成功后重试发送。
    fetchHealthMock.mockResolvedValue({
      storage_state: "normal",
      ts: 1,
    } as Awaited<ReturnType<typeof fetchHealth>>);
    const sendMessage = vi
      .fn()
      .mockRejectedValueOnce({
        code: "core_not_ready",
        message: "核心后端未就绪：启动序列尚未完成（存储/管线注入前）",
      })
      .mockResolvedValueOnce({
        session_id: SESSION,
        message_id: "01J8ZQ5R0N7W9Y8X6V4T2S0K1M",
        run_id: RUN_1,
        queued: false,
        duplicate: false,
      });
    const ipc = fakeIpc({
      listRuntimes: async () => [runtime({ status: "ready" })],
      listSessions: async () => [sessionSummary("idle")],
      sendMessage,
    });
    render(<SessionWorkbench store={newStore()} ipc={ipc} />);
    fireEvent.click(await screen.findByTestId("session-item"));
    fireEvent.change(screen.getByTestId("composer-input"), {
      target: { value: "启动窗口发送" },
    });
    fireEvent.click(screen.getByTestId("composer-send"));

    await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(2), { timeout: 5000 });
    const first = sendMessage.mock.calls[0]?.[0] as { client_msg_id: string };
    const second = sendMessage.mock.calls[1]?.[0] as { client_msg_id: string };
    expect(second.client_msg_id).toBe(first.client_msg_id);
    await waitFor(() =>
      expect((screen.getByTestId("composer-input") as HTMLTextAreaElement).value).toBe(""),
    );
    expect(screen.queryByTestId("workbench-error")).toBeNull();
  });

  it("M10-02:点击子会话节点将其加入父树并打开标签", async () => {
    const CHILD_SESSION = "01J8ZQ5R0N7W9Y8X6V4T2S0K1B";
    const parent = sessionSummary("idle");
    const child = sessionSummary("completed", {
      id: CHILD_SESSION,
      parent_session_id: SESSION,
      title: "子会话",
    });
    const listSessions = vi.fn(
      async (query?: { include_children?: boolean }) =>
        query?.include_children ? [parent, child] : [parent],
    );
    const ipc = fakeIpc({ listSessions });
    vi.spyOn(subagentIpc, "list").mockResolvedValue({
      items: [
        {
          child_session_id: CHILD_SESSION,
          parent_session_id: SESSION,
          title: "子 Agent 节点",
          role: "review",
          mode: "review",
          depth: 1,
          status: "completed",
          verdict: "approve",
          result_summary: "通过",
          summary_truncated: false,
          result_ref: `subagent:${CHILD_SESSION}`,
          injection_state: "injected",
          delivery_mode: "message_append",
          has_more_details: false,
          created_at: 1,
        },
      ],
    });

    render(<SessionWorkbench store={newStore()} ipc={ipc} />);
    fireEvent.click(await screen.findByTestId("session-item"));
    await screen.findByTestId("subagent-node");
    fireEvent.click(screen.getByText("子 Agent 节点"));

    await waitFor(() =>
      expect(listSessions).toHaveBeenCalledWith({
        include_children: true,
        limit: 500,
      }),
    );
    await waitFor(() =>
      expect(screen.getAllByTestId("session-item").length).toBeGreaterThan(1),
    );
  });
  it("工作区选择器：名称后标记 Local 或服务器地址", async () => {
    const listRuntimes = vi.fn(async () => [runtime({ status: "ready" })]);
    const ipc = fakeIpc({
      listRuntimes,
      listSessions: async () => [],
    });
    const workspacesIpc: WorkspacesIpc = {
      list: vi.fn(async () => ({
        workspaces: [
          {
            workspace_id: "01J0000000000000000000W01",
            name: "Local App",
            root_path: "C:\\work\\app",
            memory_files: [],
            transport: "local" as const,
            active_sessions: 0,
            total_sessions: 0,
            created_at: 1,
            updated_at: 2,
          },
          {
            workspace_id: "01J0000000000000000000W02",
            name: "Remote API",
            root_path: "/srv/api",
            memory_files: [],
            transport: "ssh" as const,
            ssh_host: "203.0.113.7",
            ssh_port: 2222,
            ssh_username: "deploy",
            active_sessions: 0,
            total_sessions: 0,
            created_at: 1,
            updated_at: 1,
          },
        ],
        unassigned: {
          name: "default",
          root_path: "C:\\Local\\Aether",
          active_sessions: 0,
          total_sessions: 0,
        },
      })),
      create: vi.fn(),
      update: vi.fn(),
      remove: vi.fn(),
      assignSession: vi.fn(),
      pickDirectory: vi.fn(async () => null),
    };
    render(
      <SessionWorkbench
        store={newStore()}
        ipc={ipc}
        workspacesIpc={workspacesIpc}
      />,
    );
    await screen.findByTestId("new-session-hero", {}, { timeout: 5000 });
    expect(screen.getByTestId("hero-workspace-badge").textContent).toBe("Local");

    fireEvent.click(screen.getByTestId("new-session-workspace-picker"));
    const menu = await screen.findByTestId("new-session-workspace-menu", {}, { timeout: 5000 });
    const localOption = within(menu).getByText("Local App").closest("button");
    const remoteOption = within(menu).getByText("Remote API").closest("button");
    expect(localOption?.textContent).toContain("Local");
    expect(remoteOption?.textContent).toContain("deploy@203.0.113.7:2222");
    expect(remoteOption?.textContent).toContain("/srv/api");

    fireEvent.click(remoteOption as HTMLElement);
    await waitFor(() => {
      expect(screen.getByTestId("hero-workspace-badge").textContent).toContain(
        "deploy@203.0.113.7:2222",
      );
    });
    // 进入远端工作区后按该 SSH 工作区探测运行时（后端按服务器派生远端监督器）。
    await waitFor(() =>
      expect(ipc.listRuntimes).toHaveBeenCalledWith("01J0000000000000000000W02"),
    );
  });

  it("工作流会话可由运行页入口打开，但普通会话列表保持隔离", async () => {
    const WORKFLOW_SESSION = "01J8ZQ5R0N7W9Y8X6V4T2S0K1W";
    const normal = sessionSummary("idle", { title: "普通会话" });
    const workflow = sessionSummary("completed", {
      id: WORKFLOW_SESSION,
      title: "工作流运行 · 周报",
    });
    const listSessions = vi.fn(
      async (query?: { include_children?: boolean; include_workflow?: boolean }) =>
        query?.include_workflow ? [normal, workflow] : [normal],
    );
    const messagesPage = vi.fn(async () => emptyPage());
    const ipc = fakeIpc({
      listRuntimes: async () => [runtime({ status: "ready" })],
      listSessions,
      messagesPage,
    });
    const store = newStore();
    const view = render(
      <SessionWorkbench store={store} ipc={ipc} openSessionRequest={null} />,
    );
    await screen.findByTestId("session-item");
    view.rerender(
      <SessionWorkbench
        store={store}
        ipc={ipc}
        openSessionRequest={{ sessionId: WORKFLOW_SESSION, nonce: 1 }}
      />,
    );
    await waitFor(() =>
      expect(listSessions).toHaveBeenCalledWith({
        include_children: true,
        include_workflow: true,
        limit: 500,
      }),
    );
    await waitFor(() =>
      expect(messagesPage).toHaveBeenCalledWith(
        expect.objectContaining({ session_id: WORKFLOW_SESSION }),
      ),
    );
    await waitFor(() =>
      expect(screen.getAllByTestId("session-item")).toHaveLength(1),
    );
    expect(screen.getByTestId("session-item").textContent).toContain("普通会话");
    expect(document.querySelector(`[data-session-id="${WORKFLOW_SESSION}"]`)).not.toBeNull();
  });

  it("工作流会话树按工作流折叠、按运行展开并可打开锚点/节点子会话", async () => {
    const WORKFLOW_ANCHOR = "01J8ZQ5R0N7W9Y8X6V4T2S0K1X";
    const WORKFLOW_CHILD = "01J8ZQ5R0N7W9Y8X6V4T2S0K1Y";
    const normal = sessionSummary("idle", { title: "普通会话" });
    const anchor = sessionSummary("completed", {
      id: WORKFLOW_ANCHOR,
      title: "工作流运行 · 周报",
      config: {
        aether: {
          workflow: { workflow_id: "wf-weekly", workflow_run_id: "run-01", node_id: null },
        },
      },
    });
    const child = sessionSummary("completed", {
      id: WORKFLOW_CHILD,
      parent_session_id: WORKFLOW_ANCHOR,
      title: "写作 BOT 子会话",
      config: {
        aether: {
          workflow: { workflow_id: "wf-weekly", workflow_run_id: "run-01", node_id: "write" },
        },
      },
    });
    const listSessions = vi.fn(
      async (query?: { include_children?: boolean; include_workflow?: boolean }) =>
        query?.include_workflow ? [normal, anchor, child] : [normal],
    );
    const messagesPage = vi.fn(async () => emptyPage());
    const ipc = fakeIpc({
      listRuntimes: async () => [runtime({ status: "ready" })],
      listSessions,
      messagesPage,
    });
    render(<SessionWorkbench store={newStore()} ipc={ipc} />);
    await screen.findByTestId("session-item");
    expect(screen.queryByTestId("workflow-session-tree")).toBeNull();

    fireEvent.click(screen.getByTestId("workflow-session-toggle"));
    await screen.findByTestId("workflow-session-tree");
    expect(listSessions).toHaveBeenCalledWith({
      include_children: true,
      include_workflow: true,
      limit: 500,
    });
    // 工作流默认折叠：运行分组不可见。
    expect(screen.queryByTestId("workflow-run-group")).toBeNull();
    fireEvent.click(screen.getByTestId("workflow-session-group-toggle"));
    const runs = await screen.findAllByTestId("workflow-run-group");
    expect(runs).toHaveLength(1);
    expect(runs[0]?.getAttribute("data-run-id")).toBe("run-01");
    const items = screen.getAllByTestId("workflow-session-item");
    expect(items).toHaveLength(2);
    expect(items[0]?.textContent).toContain("工作流运行 · 周报");

    fireEvent.click(items[1]!);
    await waitFor(() =>
      expect(messagesPage).toHaveBeenCalledWith(
        expect.objectContaining({ session_id: WORKFLOW_CHILD }),
      ),
    );
    await waitFor(() =>
      expect(
        document.querySelector(
          `[data-testid="session-tab"][data-session-id="${WORKFLOW_CHILD}"]`,
        ),
      ).not.toBeNull(),
    );
    // 普通会话列表仍隔离：只包含普通会话（工作流会话仅在独立树中）。
    expect(screen.getAllByTestId("session-item")).toHaveLength(1);
    expect(screen.getByTestId("session-item").textContent).toContain("普通会话");
  });
});
