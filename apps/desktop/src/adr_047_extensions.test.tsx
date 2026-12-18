/**
 * ADR-047 扩展中心桌面入口基础交互回归（扩展页信任/设置页目录源）。
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ExtensionsPage } from "./ExtensionsPage";
import type { ExtensionsIpc, ExtensionsSnapshot } from "./extensions";
import { SettingsPage } from "./SettingsPage";
import type { SettingsIpc } from "./settings";

afterEach(cleanup);

const PLUGIN_ID = "01J8ZQ5R0N7W9Y8X6V4T2S0K9A";
const WAIT = { timeout: 5000 };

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
    catalog: { source_url: null, updated_at: null, entries: 0, cached: false },
    notices: [],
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

describe("ADR-047 扩展中心 UI", () => {
  it("扩展页展示聚合快照并携带 hash/代次执行信任", async () => {
    const ipc = fakeExtensionsIpc();
    render(<ExtensionsPage ipc={ipc} onBack={() => undefined} />);
    const detail = await screen.findByTestId("extension-detail", {}, WAIT);
    expect(detail.getAttribute("data-kind")).toBe("plugin");
    expect(detail.getAttribute("data-trust-state")).toBe("untrusted");
    expect(screen.getByTestId("extensions-hub")).toBeTruthy();
    // 不再显示运行时选择器，卡片下方直接展示对应 agent 小图标。
    expect(screen.queryByTestId("extensions-runtime")).toBeNull();
    expect(within(detail).getByTestId("extension-agent-icons")).toBeTruthy();
    expect(within(detail).getAllByTestId("extension-agent-icon")).toHaveLength(1);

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
});
