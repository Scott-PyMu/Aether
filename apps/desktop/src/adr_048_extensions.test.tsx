/**
 * ADR-048 扩展中心桌面入口基础交互回归（扩展页信任/设置页目录源）。
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ExtensionsPage } from "./ExtensionsPage";
import type { ExtensionsIpc, ExtensionsSnapshot } from "./extensions";
import { SettingsPage } from "./SettingsPage";
import type { SettingsIpc } from "./settings";

afterEach(cleanup);

const PLUGIN_ID = "01J8ZQ5R0N7W9Y8X6V4T2S0K9A";
const BOT_CLAUDE = "01J8ZQ5R0N7W9Y8X6V4T2S0K9G";
const BOT_DSH = "01J8ZQ5R0N7W9Y8X6V4T2S0K9H";
const BOT_CODEX = "01J8ZQ5R0N7W9Y8X6V4T2S0K9I";
const WAIT = { timeout: 5000 };

function expectEnabled(node: HTMLElement): void {
  expect((node as HTMLButtonElement).disabled).toBe(false);
}

function fakeExtensionsIpc(overrides: Partial<ExtensionsIpc> = {}): ExtensionsIpc {
  const snapshot: ExtensionsSnapshot = {
    assets: [
      {
        kind: "plugin",
        id: PLUGIN_ID,
        name: "demo-plugin",
        version: "1.0.0",
        source: "local",
        hash: "a".repeat(64),
        trust_state: "untrusted",
        trust_epoch: 0,
        support: [{ runtime_id: "claude-code", supported: true, reason: null }],
        config: null,
        secret_states: {},
      },
    ],
    bindings: [],
    view_entries: [],
    candidates: [],
    bots: [
      {
        id: BOT_CLAUDE,
        name: "Claude Bot",
        runtime_id: "claude-code",
        execution_target: "local",
        execution_server_id: null,
      },
    ],
    catalog: { source_url: null, updated_at: null, entries: 0, cached: false },
    notices: [],
    bot_id: null,
    runtime_id: "claude-code",
    generated_at: 1,
  };
  const ok = vi.fn(async () => ({}));
  return {
    snapshot: vi.fn(async () => snapshot),
    pluginInstall: ok,
    pluginTrust: vi.fn(async () => ({ trust_state: "trusted" })),
    pluginUntrust: ok,
    pluginEnable: ok,
    pluginDisable: ok,
    pluginUpdatePrepare: ok,
    pluginUpdateCommit: ok,
    pluginUpdateDiscard: ok,
    pluginRemove: ok,
    skillImport: ok,
    skillTrust: ok,
    skillUntrust: ok,
    skillUpdate: ok,
    skillEnable: ok,
    skillDisable: ok,
    skillRemove: ok,
    mcpAdd: ok,
    mcpTrust: ok,
    mcpUntrust: ok,
    mcpUpdate: ok,
    mcpTest: ok,
    mcpTools: ok,
    mcpEnable: ok,
    mcpDisable: ok,
    mcpRemove: ok,
    catalogRefresh: ok,
    ...overrides,
  };
}

function fakeSettingsIpc(): SettingsIpc {
  const defaults: Record<string, unknown> = {
    "backup.reminder": true,
    "backup.auto.enabled": true,
    "backup.auto.frequency": "daily",
    "backup.auto.retention": 10,
    "backup.encryption.enabled": true,
    "events.retention.enabled": false,
    "events.retention.days": 30,
    "ui.layout": "{}",
    "ui.locale": "system",
    "ui.theme": "system",
    "extensions.catalog_url": "",
  };
  return {
    get: vi.fn(async (key: string) => ({ key, value: defaults[key] ?? null })),
    set: vi.fn(async (key: string, value: unknown) => ({ key, value })),
  };
}

describe("ADR-048 扩展中心 UI", () => {
  it("扩展页展示聚合快照并携带 hash/代次执行信任", async () => {
    const ipc = fakeExtensionsIpc();
    render(<ExtensionsPage ipc={ipc} onBack={() => undefined} />);
    const detail = await screen.findByTestId("extension-detail", {}, WAIT);
    expect(detail.getAttribute("data-kind")).toBe("plugin");
    expect(detail.getAttribute("data-trust-state")).toBe("untrusted");
    expect(screen.getByTestId("extensions-hub")).toBeTruthy();
    // 不再显示运行时选择器，卡片下方展示绑定目标 Bot 小图标。
    expect(screen.queryByTestId("extensions-runtime")).toBeNull();
    expect(within(detail).getByTestId("extension-bot-icons")).toBeTruthy();
    const botIcons = within(detail).getAllByTestId("extension-bot-icon");
    expect(botIcons).toHaveLength(1);
    expect(botIcons[0]?.getAttribute("data-bot-id")).toBe(BOT_CLAUDE);

    // 点击卡片进入详情查看完整内容并执行操作。
    fireEvent.click(within(detail).getByTestId("extension-open-detail"));
    const detailDialog = await screen.findByTestId("extension-detail-dialog", {}, WAIT);
    expect(within(detailDialog).getByTestId("extension-trust-state")).toBeTruthy();
    fireEvent.click(within(detailDialog).getByTestId("extension-trust"));
    await waitFor(
      () =>
        expect(ipc.pluginTrust).toHaveBeenCalledWith({
          plugin_id: PLUGIN_ID,
          expected_hash: "a".repeat(64),
          expected_trust_epoch: 0,
        }),
      WAIT,
    );
  });

  it("插件/Skill 选中后出现安装入口，弹窗填写导入参数; MCP 选中后弹窗填写配置", async () => {
    const mcpAdd = vi.fn(async () => ({}));
    const ipc = fakeExtensionsIpc({ mcpAdd });
    render(<ExtensionsPage ipc={ipc} onBack={() => undefined} />);
    await screen.findByTestId("extension-detail", {}, WAIT);

    // 插件：选中类型后出现独立安装入口，点击弹窗显示导入参数。
    expect(screen.queryByTestId("extensions-install-entry")).toBeNull();
    fireEvent.click(screen.getByTestId("extensions-filter-plugin"));
    const installEntry = screen.getByTestId("extensions-install-entry");
    expect(installEntry.textContent).toBe("+");
    expect(installEntry.getAttribute("title")).toBeTruthy();
    fireEvent.click(installEntry);
    const pluginDialog = await screen.findByTestId("extension-dialog", {}, WAIT);
    expect(pluginDialog.getAttribute("data-dialog")).toBe("plugin");
    expect(screen.getByTestId("extension-install-path")).toBeTruthy();
    fireEvent.click(screen.getByTestId("extension-dialog-cancel"));
    expect(screen.queryByTestId("extension-dialog")).toBeNull();

    // Skill 类似。
    fireEvent.click(screen.getByTestId("extensions-filter-skill"));
    fireEvent.click(screen.getByTestId("extensions-skill-entry"));
    const skillDialog = await screen.findByTestId("extension-dialog", {}, WAIT);
    expect(skillDialog.getAttribute("data-dialog")).toBe("skill");
    fireEvent.click(screen.getByTestId("extension-dialog-close"));
    expect(screen.queryByTestId("extension-dialog")).toBeNull();

    // MCP：选中 MCP 后点击添加按钮打开配置弹窗并提交完整配置。
    fireEvent.click(screen.getByTestId("extensions-filter-mcp"));
    fireEvent.click(screen.getByTestId("extensions-mcp-entry"));
    const mcpDialog = await screen.findByTestId("extension-dialog", {}, WAIT);
    expect(mcpDialog.getAttribute("data-dialog")).toBe("mcp");
    fireEvent.change(screen.getByTestId("mcp-add-name"), { target: { value: "demo-mcp" } });
    fireEvent.change(screen.getByTestId("mcp-add-command"), { target: { value: "node" } });
    fireEvent.change(screen.getByTestId("mcp-add-args"), {
      target: { value: '["server.mjs"]' },
    });
    fireEvent.change(screen.getByTestId("mcp-add-env"), {
      target: { value: '{"NODE_ENV":"test"}' },
    });
    fireEvent.click(screen.getByTestId("mcp-add-submit"));
    await waitFor(
      () =>
        expect(mcpAdd).toHaveBeenCalledWith({
          name: "demo-mcp",
          transport: "stdio",
          command: "node",
          args: ["server.mjs"],
          env: { NODE_ENV: "test" },
          url: undefined,
          headers: undefined,
        }),
      WAIT,
    );
    await waitFor(() => expect(screen.queryByTestId("extension-dialog")).toBeNull(), WAIT);
  });

  it("设置页插件 tab 读写 extensions.catalog_url 并触发目录刷新", async () => {
    const settings = fakeSettingsIpc();
    const extensions = fakeExtensionsIpc();
    render(
      <SettingsPage
        dataDir="C:\\data"
        ipc={settings}
        extensionsIpc={extensions}
        onBack={() => undefined}
      />,
    );
    fireEvent.click(screen.getByTestId("settings-tab-extensions"));
    const input = (await screen.findByTestId("extensions-catalog-url", {}, WAIT)) as HTMLInputElement;
    fireEvent.change(input, {
      target: { value: "https://extensions.example.test/index.json" },
    });
    fireEvent.click(screen.getByTestId("extensions-catalog-save"));
    await waitFor(
      () =>
        expect(settings.set).toHaveBeenCalledWith(
          "extensions.catalog_url",
          "https://extensions.example.test/index.json",
        ),
      WAIT,
    );
    fireEvent.click(screen.getByTestId("extensions-catalog-refresh"));
    await waitFor(() => expect(extensions.catalogRefresh).toHaveBeenCalledWith({}), WAIT);
  });

  it("覆盖可信插件/Skill/MCP 详情动作、绑定切换、候选更新与侧栏结果", async () => {
    const pluginId = PLUGIN_ID;
    const skillId = "01J8ZQ5R0N7W9Y8X6V4T2S0K9B";
    const inheritedSkillId = "01J8ZQ5R0N7W9Y8X6V4T2S0K9C";
    const mcpId = "01J8ZQ5R0N7W9Y8X6V4T2S0K9D";
    const snapshot: ExtensionsSnapshot = {
      assets: [
        {
          kind: "plugin",
          id: pluginId,
          name: "trusted-plugin",
          version: "1.0.0",
          source: "local",
          hash: "a".repeat(64),
          trust_state: "trusted",
          trust_epoch: 1,
          support: [
            { runtime_id: "claude-code", supported: true, reason: null },
            { runtime_id: "codex", supported: false, reason: "unverified_runtime" },
            { runtime_id: "deepseek-harness", supported: true, reason: null },
            { runtime_id: "mystery-runtime", supported: true, reason: null },
          ],
          manifest: { name: "trusted-plugin", version: "1.0.0" },
          config: { mode: "readonly" },
          secret_states: { "env.TOKEN": "stored" },
        },
        {
          kind: "skill",
          id: skillId,
          name: "trusted-skill",
          source: "github",
          source_ref: "https://github.com/example/skills.git#HEAD",
          hash: "c".repeat(64),
          trust_state: "trusted",
          trust_epoch: 1,
          support: [
            { runtime_id: "codex", supported: true, reason: null },
            { runtime_id: "claude-code", supported: true, reason: null },
          ],
          manifest: { skill: "trusted-skill" },
          config: { instructions: "demo" },
          secret_states: { "env.SKILL_KEY": "set" },
        },
        {
          kind: "skill",
          id: inheritedSkillId,
          name: "inherited-skill",
          source: "github",
          hash: "d".repeat(64),
          trust_state: "untrusted",
          trust_epoch: 0,
          owner_plugin_id: pluginId,
          inherited_trust: true,
          support: [],
          config: { inherited: true },
        },
        {
          kind: "mcp",
          id: mcpId,
          name: "trusted-mcp",
          source: "standalone",
          hash: "e".repeat(64),
          trust_state: "trusted",
          trust_epoch: 2,
          transport: "stdio",
          support: [
            { runtime_id: "claude-code", supported: true, reason: null },
            { runtime_id: "codex", supported: true, reason: null },
          ],
          config: { command: "node", args: ["server.mjs"] },
          secret_states: { "env.MCP_TOKEN": "set" },
        },
      ],
      bindings: [
        {
          kind: "plugin",
          asset_id: pluginId,
          bot_id: BOT_CLAUDE,
          runtime_id: "claude-code",
          enabled: true,
          sync_status: "synced",
          sync_error: null,
        },
        {
          kind: "plugin",
          asset_id: pluginId,
          bot_id: BOT_DSH,
          runtime_id: "deepseek-harness",
          enabled: false,
          sync_status: "pending",
          sync_error: "not synced",
        },
        {
          kind: "skill",
          asset_id: skillId,
          bot_id: BOT_CODEX,
          runtime_id: "codex",
          enabled: true,
          sync_status: "synced",
          sync_error: null,
        },
        {
          kind: "skill",
          asset_id: skillId,
          bot_id: BOT_CLAUDE,
          runtime_id: "claude-code",
          enabled: false,
          sync_status: "error",
          sync_error: "link_conflict",
        },
        {
          kind: "mcp",
          asset_id: mcpId,
          bot_id: BOT_CLAUDE,
          runtime_id: "claude-code",
          enabled: true,
          sync_status: "synced",
          sync_error: null,
        },
        {
          kind: "mcp",
          asset_id: mcpId,
          bot_id: BOT_CODEX,
          runtime_id: "codex",
          enabled: false,
          sync_status: "pending",
          sync_error: "not synced",
        },
      ],
      bots: [
        {
          id: BOT_CLAUDE,
          name: "Claude Bot",
          runtime_id: "claude-code",
          execution_target: "local",
          execution_server_id: null,
        },
        {
          id: BOT_DSH,
          name: "DeepSeek Bot",
          runtime_id: "deepseek-harness",
          execution_target: "server",
          execution_server_id: "01J8ZQ5R0N7W9Y8X6V4T2S0S01",
        },
        {
          id: BOT_CODEX,
          name: "Codex Bot",
          runtime_id: "codex",
          execution_target: "local",
          execution_server_id: null,
        },
      ],
      view_entries: [
        {
          id: "view-1",
          skill_id: inheritedSkillId,
          plugin_id: pluginId,
          source: "plugin",
          runtime_id: "claude-code",
          view_path: "/views/inherited-skill",
          link_target: "/plugins/trusted-plugin/skills/inherited",
          verified_target: "/plugins/trusted-plugin/skills/inherited",
          link_managed: true,
          sync_status: "synced",
          sync_error: null,
        },
      ],
      candidates: [
        {
          plugin_id: pluginId,
          plugin_name: "trusted-plugin",
          candidate_id: "CAND-1",
          old_hash: "a".repeat(64),
          new_hash: "b".repeat(64),
          stage: "staged",
          version: "1.1.0",
          files: [],
        },
      ],
      catalog: {
        source_url: "https://extensions.example.test/index.json",
        updated_at: 1,
        entries: 4,
        cached: true,
      },
      notices: [
        {
          id: "notice-1",
          kind: "snapshot_stale",
          session_id: "session-1",
          runtime_id: "claude-code",
          asset_id: mcpId,
          plugin_id: null,
          reasons: ["trust_changed"],
          created_at: 1,
          detail: {},
        },
      ],
      bot_id: null,
      runtime_id: "claude-code",
      generated_at: 1,
    };
    const ok = vi.fn(async () => ({}));
    const ipc = fakeExtensionsIpc({
      snapshot: vi.fn(async () => snapshot),
      pluginEnable: ok,
      pluginDisable: ok,
      pluginUpdatePrepare: ok,
      pluginUpdateCommit: ok,
      pluginUpdateDiscard: ok,
      pluginRemove: ok,
      pluginUntrust: ok,
      skillEnable: ok,
      skillDisable: ok,
      skillUntrust: ok,
      skillRemove: ok,
      mcpTrust: ok,
      mcpUntrust: ok,
      mcpEnable: ok,
      mcpDisable: ok,
      mcpRemove: ok,
      mcpTest: vi.fn(async () => ({ tools: [{ name: "ping" }] })),
      mcpTools: vi.fn(async () => ({ tools: [{ name: "ping" }, { name: "pong" }] })),
    });
    const onBack = vi.fn();
    render(<ExtensionsPage ipc={ipc} onBack={onBack} />);
    await screen.findByTestId("extensions-hub", {}, WAIT);
    await waitFor(() => expect(screen.getAllByTestId("extension-detail")).toHaveLength(4), WAIT);

    expect(screen.getByTestId("extension-snapshot-stale")).toBeTruthy();
    expect(screen.getByTestId("extensions-catalog-state").textContent).toContain("(4)");

    const card = (name: string): HTMLElement => {
      const found = screen
        .getAllByTestId("extension-detail")
        .find((item) => within(item).queryByText(name) !== null);
      if (!found) throw new Error(`card not found: ${name}`);
      return found;
    };

    // 搜索/过滤/刷新/目录刷新/返回。
    fireEvent.change(screen.getByTestId("extensions-search"), { target: { value: "no-such" } });
    expect(screen.getByTestId("extensions-empty")).toBeTruthy();
    fireEvent.change(screen.getByTestId("extensions-search"), { target: { value: "trusted" } });
    fireEvent.click(screen.getByTestId("extensions-filter-plugin"));
    fireEvent.click(screen.getByTestId("extensions-filter-skill"));
    fireEvent.click(screen.getByTestId("extensions-filter-mcp"));
    fireEvent.click(screen.getByTestId("extensions-filter-all"));
    fireEvent.change(screen.getByTestId("extensions-search"), { target: { value: "" } });
    fireEvent.click(screen.getByTestId("extensions-refresh"));
    await waitFor(() => expect(ipc.snapshot).toHaveBeenCalledTimes(2), WAIT);
    fireEvent.click(screen.getByTestId("extensions-catalog"));
    await waitFor(() => expect(ipc.catalogRefresh).toHaveBeenCalledWith({}), WAIT);
    fireEvent.click(screen.getByTestId("extensions-back"));
    expect(onBack).toHaveBeenCalledTimes(1);

    // 插件详情：untrust/prepare/绑定启停/更新候选/remove/关闭。
    fireEvent.click(within(card("trusted-plugin")).getByTestId("extension-open-detail"));
    let dialog = await screen.findByTestId("extension-detail-dialog", {}, WAIT);
    expect(within(dialog).getByText("trusted-plugin")).toBeTruthy();
    fireEvent.click(within(dialog).getByTestId("extension-untrust"));
    await waitFor(
      () => expect(ipc.pluginUntrust).toHaveBeenCalledWith({ plugin_id: pluginId, expected_trust_epoch: 1 }),
      WAIT,
    );
    await waitFor(() => expectEnabled(within(dialog).getByTestId("extension-untrust")), WAIT);
    fireEvent.click(within(dialog).getByTestId("extension-prepare"));
    await waitFor(() => expect(ipc.pluginUpdatePrepare).toHaveBeenCalledWith({ plugin_id: pluginId }), WAIT);
    await waitFor(() => expectEnabled(within(dialog).getByTestId("extension-prepare")), WAIT);

    // Bot 行只展示头像与状态灯：异常时红灯 + 可读原因，不直接暴露错误码。
    const botRow = (botId: string) =>
      within(dialog)
        .getAllByTestId("extension-bot-row")
        .find((node) => node.getAttribute("data-bot-id") === botId)!;
    expect(botRow(BOT_CLAUDE).getAttribute("data-status")).toBe("ok");
    expect(within(botRow(BOT_CLAUDE)).getByTestId("extension-bot-status-light").getAttribute("data-state")).toBe("ok");
    expect(botRow(BOT_CLAUDE).textContent).not.toContain("synced");
    expect(botRow(BOT_CLAUDE).textContent).not.toContain("支持");
    // 当前插件不支持 codex：红灯 + 可读原因，不出现 unverified_runtime 原始码。
    expect(botRow(BOT_CODEX).getAttribute("data-status")).toBe("error");
    expect(within(botRow(BOT_CODEX)).getByTestId("extension-bot-status-light").getAttribute("data-state")).toBe("error");
    expect(botRow(BOT_CODEX).textContent).not.toContain("unverified_runtime");
    expect(within(botRow(BOT_CODEX)).getByTestId("extension-bot-issue").textContent?.length).toBeGreaterThan(0);

    const pluginToggle = (botId: string) =>
      within(dialog)
        .getAllByTestId("extension-binding-toggle")
        .find((node) => node.getAttribute("data-bot-id") === botId)!;
    fireEvent.click(pluginToggle(BOT_CLAUDE));
    await waitFor(
      () =>
        expect(ipc.pluginDisable).toHaveBeenCalledWith({
          plugin_id: pluginId,
          bot_id: BOT_CLAUDE,
        }),
      WAIT,
    );
    await waitFor(() => expectEnabled(pluginToggle(BOT_CLAUDE)), WAIT);
    fireEvent.click(pluginToggle(BOT_DSH));
    await waitFor(
      () =>
        expect(ipc.pluginEnable).toHaveBeenCalledWith({
          plugin_id: pluginId,
          bot_id: BOT_DSH,
          expected_trust_epoch: 1,
        }),
      WAIT,
    );
    await waitFor(() => expectEnabled(within(dialog).getByTestId("extension-prepare")), WAIT);

    fireEvent.click(screen.getByTestId("extension-update"));
    await waitFor(
      () =>
        expect(ipc.pluginUpdateCommit).toHaveBeenCalledWith({
          plugin_id: pluginId,
          expected_candidate_id: "CAND-1",
          expected_hash: "b".repeat(64),
        }),
      WAIT,
    );
    await waitFor(() => expectEnabled(screen.getByTestId("extension-update")), WAIT);
    fireEvent.click(screen.getByTestId("extension-discard"));
    await waitFor(
      () =>
        expect(ipc.pluginUpdateDiscard).toHaveBeenCalledWith({
          plugin_id: pluginId,
          expected_candidate_id: "CAND-1",
          expected_hash: "b".repeat(64),
        }),
      WAIT,
    );
    await waitFor(() => expectEnabled(screen.getByTestId("extension-discard")), WAIT);

    fireEvent.click(within(dialog).getByTestId("extension-remove"));
    await waitFor(() => expect(ipc.pluginRemove).toHaveBeenCalledWith({ plugin_id: pluginId }), WAIT);
    await waitFor(() => expectEnabled(within(dialog).getByTestId("extension-remove")), WAIT);
    fireEvent.click(screen.getByTestId("extension-detail-backdrop"));
    expect(screen.queryByTestId("extension-detail-dialog")).toBeNull();

    // MCP 详情：test/tools 结果、toggle、untrust、remove。
    fireEvent.click(within(card("trusted-mcp")).getByTestId("extension-open-detail"));
    dialog = await screen.findByTestId("extension-detail-dialog", {}, WAIT);
    fireEvent.click(within(dialog).getByTestId("mcp-test"));
    await waitFor(() => expect(ipc.mcpTest).toHaveBeenCalledWith({ server_id: mcpId }), WAIT);
    await screen.findByTestId("mcp-tools-result", {}, WAIT);
    await waitFor(() => expectEnabled(within(dialog).getByTestId("mcp-tools")), WAIT);
    fireEvent.click(within(dialog).getByTestId("mcp-tools"));
    await waitFor(() => expect(ipc.mcpTools).toHaveBeenCalledWith({ server_id: mcpId }), WAIT);
    await waitFor(() => expectEnabled(within(dialog).getByTestId("mcp-tools")), WAIT);

    const mcpToggle = (botId: string) =>
      within(dialog)
        .getAllByTestId("extension-binding-toggle")
        .find((node) => node.getAttribute("data-bot-id") === botId)!;
    fireEvent.click(mcpToggle(BOT_CLAUDE));
    await waitFor(
      () =>
        expect(ipc.mcpDisable).toHaveBeenCalledWith({
          server_id: mcpId,
          bot_id: BOT_CLAUDE,
        }),
      WAIT,
    );
    await waitFor(() => expectEnabled(within(dialog).getByTestId("mcp-tools")), WAIT);
    fireEvent.click(mcpToggle(BOT_CODEX));
    await waitFor(
      () =>
        expect(ipc.mcpEnable).toHaveBeenCalledWith({
          server_id: mcpId,
          bot_id: BOT_CODEX,
          expected_trust_epoch: 2,
        }),
      WAIT,
    );
    await waitFor(() => expectEnabled(within(dialog).getByTestId("mcp-tools")), WAIT);
    fireEvent.click(within(dialog).getByTestId("extension-untrust"));
    await waitFor(
      () => expect(ipc.mcpUntrust).toHaveBeenCalledWith({ server_id: mcpId, expected_trust_epoch: 2 }), WAIT);
    await waitFor(() => expectEnabled(within(dialog).getByTestId("extension-untrust")), WAIT);
    fireEvent.click(within(dialog).getByTestId("extension-remove"));
    await waitFor(() => expect(ipc.mcpRemove).toHaveBeenCalledWith({ server_id: mcpId }), WAIT);
    await waitFor(() => expectEnabled(within(dialog).getByTestId("extension-remove")), WAIT);
    fireEvent.click(within(dialog).getByTestId("extension-detail-close"));
    expect(screen.queryByTestId("extension-detail-dialog")).toBeNull();

    // Skill 详情：toggle 启停、untrust、remove。
    fireEvent.click(within(card("trusted-skill")).getByTestId("extension-open-detail"));
    dialog = await screen.findByTestId("extension-detail-dialog", {}, WAIT);
    expect(within(dialog).getByText("github")).toBeTruthy();
    expect(within(dialog).queryByText("standalone")).toBeNull();
    expect(within(dialog).getAllByTestId("extension-bot-avatar")).toHaveLength(3);
    expect(within(dialog).queryByText("Ds")).toBeNull();
    const skillToggle = (botId: string) =>
      within(dialog)
        .getAllByTestId("extension-binding-toggle")
        .find((node) => node.getAttribute("data-bot-id") === botId)!;
    fireEvent.click(skillToggle(BOT_CODEX));
    await waitFor(
      () =>
        expect(ipc.skillDisable).toHaveBeenCalledWith({
          skill_id: skillId,
          bot_id: BOT_CODEX,
        }),
      WAIT,
    );
    await waitFor(() => expectEnabled(skillToggle(BOT_CODEX)), WAIT);
    fireEvent.click(skillToggle(BOT_CLAUDE));
    await waitFor(
      () =>
        expect(ipc.skillEnable).toHaveBeenCalledWith({
          skill_id: skillId,
          bot_id: BOT_CLAUDE,
          expected_trust_epoch: 1,
        }),
      WAIT,
    );
    await waitFor(() => expectEnabled(skillToggle(BOT_CODEX)), WAIT);
    fireEvent.click(within(dialog).getByTestId("extension-untrust"));
    await waitFor(
      () => expect(ipc.skillUntrust).toHaveBeenCalledWith({ skill_id: skillId, expected_trust_epoch: 1 }), WAIT);
    await waitFor(() => expectEnabled(within(dialog).getByTestId("extension-untrust")), WAIT);
    fireEvent.click(within(dialog).getByTestId("extension-remove"));
    await waitFor(() => expect(ipc.skillRemove).toHaveBeenCalledWith({ skill_id: skillId }), WAIT);
    await waitFor(() => expectEnabled(within(dialog).getByTestId("extension-remove")), WAIT);
    fireEvent.click(within(dialog).getByTestId("extension-detail-close"));

    // 继承 Skill 详情：隐藏单独信任/绑定/移除动作，显示继承信任与视图条目。
    fireEvent.click(within(card("inherited-skill")).getByTestId("extension-open-detail"));
    dialog = await screen.findByTestId("extension-detail-dialog", {}, WAIT);
    expect(within(dialog).getByTestId("extension-trust-state").textContent?.length).toBeGreaterThan(0);
    expect(within(dialog).queryByTestId("extension-trust")).toBeNull();
    expect(within(dialog).queryByTestId("extension-untrust")).toBeNull();
    expect(within(dialog).queryByTestId("extension-remove")).toBeNull();
    expect(within(dialog).queryByTestId("extension-binding-toggle")).toBeNull();
    expect(dialog.textContent).not.toContain("/views/inherited-skill");
    fireEvent.click(within(dialog).getByTestId("extension-detail-close"));
  });

  it("覆盖未信任资产信任动作与安装/导入/MCP 表单各来源及校验错误", async () => {
    const skillId = "01J8ZQ5R0N7W9Y8X6V4T2S0K9E";
    const mcpId = "01J8ZQ5R0N7W9Y8X6V4T2S0K9F";
    const snapshot: ExtensionsSnapshot = {
      assets: [
        {
          kind: "plugin",
          id: PLUGIN_ID,
          name: "untrusted-plugin",
          hash: "a".repeat(64),
          trust_state: "untrusted",
          trust_epoch: 0,
          support: [{ runtime_id: "claude-code", supported: true, reason: null }],
          config: null,
          secret_states: {},
        },
        {
          kind: "skill",
          id: skillId,
          name: "untrusted-skill",
          source: "github",
          hash: "b".repeat(64),
          trust_state: "untrusted",
          trust_epoch: 0,
          support: [{ runtime_id: "codex", supported: true, reason: null }],
        },
        {
          kind: "mcp",
          id: mcpId,
          name: "untrusted-mcp",
          hash: "c".repeat(64),
          trust_state: "untrusted",
          trust_epoch: 0,
          transport: "streamable_http",
          support: [{ runtime_id: "claude-code", supported: true, reason: null }],
        },
      ],
      bindings: [],
      view_entries: [],
      candidates: [],
      bots: [
        {
          id: BOT_CLAUDE,
          name: "Claude Bot",
          runtime_id: "claude-code",
          execution_target: "local",
          execution_server_id: null,
        },
      ],
      catalog: { source_url: null, updated_at: null, entries: 0, cached: false },
      notices: [],
      bot_id: null,
      runtime_id: "claude-code",
      generated_at: 1,
    };
    const ok = vi.fn(async () => ({}));
    let failInstall = false;
    const pluginInstall = vi.fn(async () => {
      if (failInstall) throw new Error("install failed");
      return {};
    });
    const snapshotMock = vi.fn(async () => snapshot);
    const ipc = fakeExtensionsIpc({
      snapshot: snapshotMock,
      pluginTrust: ok,
      skillTrust: ok,
      mcpTrust: ok,
      pluginInstall,
      skillImport: ok,
      mcpAdd: ok,
    });
    render(<ExtensionsPage ipc={ipc} onBack={() => undefined} />);
    await screen.findByTestId("extensions-hub", {}, WAIT);
    await waitFor(() => expect(screen.getAllByTestId("extension-detail")).toHaveLength(3), WAIT);

    const card = (name: string): HTMLElement => {
      const found = screen
        .getAllByTestId("extension-detail")
        .find((item) => within(item).queryByText(name) !== null);
      if (!found) throw new Error(`card not found: ${name}`);
      return found;
    };

    // 三类资产均未信任：逐个 trust。
    for (const [name, fn, assertion] of [
      ["untrusted-plugin", ipc.pluginTrust, { plugin_id: PLUGIN_ID, expected_hash: "a".repeat(64), expected_trust_epoch: 0 }],
      ["untrusted-skill", ipc.skillTrust, { skill_id: skillId, expected_hash: "b".repeat(64), expected_trust_epoch: 0 }],
      ["untrusted-mcp", ipc.mcpTrust, { server_id: mcpId, expected_hash: "c".repeat(64), expected_trust_epoch: 0 }],
    ] as const) {
      fireEvent.click(within(card(name)).getByTestId("extension-open-detail"));
      const dialog = await screen.findByTestId("extension-detail-dialog", {}, WAIT);
      expect(within(dialog).queryByTestId("mcp-test")).toBeNull();
      fireEvent.click(within(dialog).getByTestId("extension-trust"));
      await waitFor(() => expect(fn).toHaveBeenCalledWith(assertion), WAIT);
      await waitFor(() => expectEnabled(within(dialog).getByTestId("extension-trust")), WAIT);
      fireEvent.click(within(dialog).getByTestId("extension-detail-close"));
    }

    // 插件安装：local / zip / git / catalog 来源；提交后关闭弹窗。
    fireEvent.click(screen.getByTestId("extensions-filter-plugin"));
    fireEvent.click(screen.getByTestId("extensions-install-entry"));
    let dialog = await screen.findByTestId("extension-dialog", {}, WAIT);
    fireEvent.change(screen.getByTestId("extension-install-source"), { target: { value: "zip" } });
    fireEvent.change(screen.getByTestId("extension-install-path"), { target: { value: "C:\\tmp\\plugin.zip" } });
    fireEvent.click(screen.getByTestId("extension-install-submit"));
    await waitFor(
      () =>
        expect(ipc.pluginInstall).toHaveBeenCalledWith({
          source: "zip",
          path: "C:\\tmp\\plugin.zip",
          git_url: undefined,
          branch: undefined,
          catalog_id: undefined,
        }),
      WAIT,
    );
    await waitFor(() => expect(screen.queryByTestId("extension-dialog")).toBeNull(), WAIT);

    fireEvent.click(screen.getByTestId("extensions-install-entry"));
    await screen.findByTestId("extension-dialog", {}, WAIT);
    fireEvent.change(screen.getByTestId("extension-install-source"), { target: { value: "git" } });
    fireEvent.change(screen.getByTestId("extension-install-git-url"), { target: { value: "https://git.example.test/plugin.git" } });
    fireEvent.change(screen.getByTestId("extension-install-branch"), { target: { value: "main" } });
    fireEvent.click(screen.getByTestId("extension-install-submit"));
    await waitFor(
      () =>
        expect(ipc.pluginInstall).toHaveBeenCalledWith({
          source: "git",
          path: undefined,
          git_url: "https://git.example.test/plugin.git",
          branch: "main",
          catalog_id: undefined,
        }),
      WAIT,
    );
    await waitFor(() => expect(screen.queryByTestId("extension-dialog")).toBeNull(), WAIT);

    fireEvent.click(screen.getByTestId("extensions-install-entry"));
    await screen.findByTestId("extension-dialog", {}, WAIT);
    fireEvent.change(screen.getByTestId("extension-install-source"), { target: { value: "catalog" } });
    fireEvent.change(screen.getByTestId("extension-install-catalog"), { target: { value: "catalog-plugin" } });
    fireEvent.click(screen.getByTestId("extension-install-submit"));
    await waitFor(
      () =>
        expect(ipc.pluginInstall).toHaveBeenCalledWith({
          source: "catalog",
          path: undefined,
          git_url: undefined,
          branch: undefined,
          catalog_id: "catalog-plugin",
        }),
      WAIT,
    );
    await waitFor(() => expect(screen.queryByTestId("extension-dialog")).toBeNull(), WAIT);

    // 安装失败错误展示与遮罩关闭。
    failInstall = true;
    fireEvent.click(screen.getByTestId("extensions-install-entry"));
    dialog = await screen.findByTestId("extension-dialog", {}, WAIT);
    fireEvent.change(screen.getByTestId("extension-install-source"), { target: { value: "local" } });
    fireEvent.change(screen.getByTestId("extension-install-path"), { target: { value: "/tmp/plugin" } });
    fireEvent.click(screen.getByTestId("extension-install-submit"));
    await waitFor(() => expect(screen.getByTestId("extension-error").textContent).toContain("install failed"), WAIT);
    expect(screen.getByTestId("extension-dialog")).toBeTruthy();
    fireEvent.click(screen.getByTestId("extension-dialog-backdrop"));
    expect(screen.queryByTestId("extension-dialog")).toBeNull();

    // Skill 导入：来源选择与提交。
    cleanup();
    failInstall = false;
    render(<ExtensionsPage ipc={ipc} onBack={() => undefined} />);
    await screen.findByTestId("extensions-hub", {}, WAIT);
    await waitFor(() => expect(screen.getAllByTestId("extension-detail")).toHaveLength(3), WAIT);
    fireEvent.click(screen.getByTestId("extensions-filter-skill"));
    fireEvent.click(screen.getByTestId("extensions-skill-entry"));
    dialog = await screen.findByTestId("extension-dialog", {}, WAIT);
    expect(dialog.getAttribute("data-dialog")).toBe("skill");
    fireEvent.change(screen.getByTestId("extension-install-path"), { target: { value: "/tmp/skill" } });
    fireEvent.click(screen.getByTestId("extension-skill-import"));
    await waitFor(
      () =>
        expect(ipc.skillImport).toHaveBeenCalledWith({
          source: "local",
          path: "/tmp/skill",
          git_url: undefined,
          branch: undefined,
          catalog_id: undefined,
        }),
      WAIT,
    );
    await waitFor(() => expect(screen.queryByTestId("extension-dialog")).toBeNull(), WAIT);

    // MCP 添加：streamable_http、stdio 参数/环境/请求头 JSON 校验与失败路径。
    fireEvent.click(screen.getByTestId("extensions-filter-mcp"));
    fireEvent.click(screen.getByTestId("extensions-mcp-entry"));
    dialog = await screen.findByTestId("extension-dialog", {}, WAIT);
    fireEvent.change(screen.getByTestId("mcp-add-name"), { target: { value: "remote-mcp" } });
    fireEvent.change(screen.getByTestId("mcp-add-transport"), { target: { value: "streamable_http" } });
    fireEvent.change(screen.getByTestId("mcp-add-url"), { target: { value: "https://mcp.example.test" } });
    fireEvent.change(screen.getByTestId("mcp-add-headers"), { target: { value: '{"Authorization":"Bearer token"}' } });
    fireEvent.click(screen.getByTestId("mcp-add-submit"));
    await waitFor(
      () =>
        expect(ipc.mcpAdd).toHaveBeenCalledWith({
          name: "remote-mcp",
          transport: "streamable_http",
          command: undefined,
          args: undefined,
          env: undefined,
          url: "https://mcp.example.test",
          headers: { Authorization: "Bearer token" },
        }),
      WAIT,
    );
    await waitFor(() => expect(screen.queryByTestId("extension-dialog")).toBeNull(), WAIT);

    const mcpCallsBefore = (ipc.mcpAdd as ReturnType<typeof vi.fn>).mock.calls.length;
    fireEvent.click(screen.getByTestId("extensions-mcp-entry"));
    dialog = await screen.findByTestId("extension-dialog", {}, WAIT);
    fireEvent.change(screen.getByTestId("mcp-add-name"), { target: { value: "local-mcp" } });
    fireEvent.change(screen.getByTestId("mcp-add-transport"), { target: { value: "stdio" } });
    fireEvent.change(screen.getByTestId("mcp-add-command"), { target: { value: "node" } });
    fireEvent.change(screen.getByTestId("mcp-add-args"), { target: { value: "[invalid" } });
    fireEvent.click(screen.getByTestId("mcp-add-submit"));
    await waitFor(() => expect(screen.getByTestId("extension-error").getAttribute("data-error-code")).toBe("invalid_json"), WAIT);
    expect((ipc.mcpAdd as ReturnType<typeof vi.fn>).mock.calls.length).toBe(mcpCallsBefore);

    fireEvent.change(screen.getByTestId("mcp-add-args"), { target: { value: "[1]" } });
    fireEvent.click(screen.getByTestId("mcp-add-submit"));
    await waitFor(() => expect(screen.getByTestId("extension-error").getAttribute("data-error-code")).toBe("invalid_json"), WAIT);

    fireEvent.change(screen.getByTestId("mcp-add-args"), { target: { value: '["server.mjs"]' } });
    fireEvent.change(screen.getByTestId("mcp-add-env"), { target: { value: '{"PORT":1}' } });
    fireEvent.click(screen.getByTestId("mcp-add-submit"));
    await waitFor(() => expect(screen.getByTestId("extension-error").getAttribute("data-error-code")).toBe("invalid_json"), WAIT);

    fireEvent.change(screen.getByTestId("mcp-add-env"), { target: { value: "[1]" } });
    fireEvent.click(screen.getByTestId("mcp-add-submit"));
    await waitFor(() => expect(screen.getByTestId("extension-error").getAttribute("data-error-code")).toBe("invalid_json"), WAIT);

    fireEvent.change(screen.getByTestId("mcp-add-env"), { target: { value: '{"PORT":"3000"}' } });
    fireEvent.change(screen.getByTestId("mcp-add-transport"), { target: { value: "streamable_http" } });
    fireEvent.change(screen.getByTestId("mcp-add-headers"), { target: { value: "[1]" } });
    fireEvent.click(screen.getByTestId("mcp-add-submit"));
    await waitFor(() => expect(screen.getByTestId("extension-error").getAttribute("data-error-code")).toBe("invalid_json"), WAIT);
    expect((ipc.mcpAdd as ReturnType<typeof vi.fn>).mock.calls.length).toBe(mcpCallsBefore);

    fireEvent.change(screen.getByTestId("mcp-add-headers"), { target: { value: "{\"X-Test\":123}" } });
    fireEvent.change(screen.getByTestId("mcp-add-transport"), { target: { value: "stdio" } });
    fireEvent.click(screen.getByTestId("mcp-add-submit"));
    await waitFor(
      () =>
        expect(ipc.mcpAdd).toHaveBeenLastCalledWith({
          name: "local-mcp",
          transport: "stdio",
          command: "node",
          args: ["server.mjs"],
          env: { PORT: "3000" },
          url: undefined,
          headers: undefined,
        }),
      WAIT,
    );
    await waitFor(() => expect(screen.queryByTestId("extension-dialog")).toBeNull(), WAIT);
  });

  it("覆盖快照加载失败与重试错误展示", async () => {
    const snapshot = vi.fn(async (): Promise<ExtensionsSnapshot> => {
      throw new Error("snapshot unavailable");
    });
    const ipc = fakeExtensionsIpc({ snapshot });
    render(<ExtensionsPage ipc={ipc} onBack={() => undefined} />);
    await waitFor(() => expect(screen.getByTestId("extension-error").textContent).toContain("snapshot unavailable"), WAIT);
    expect(screen.getByTestId("extensions-empty")).toBeTruthy();
  });
});
