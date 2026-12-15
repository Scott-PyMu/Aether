import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import {
  BOT_AVATAR_SHAPES,
  BotAvatar,
  botIconKind,
  botShapePath,
  encodeBotAvatarConfig,
  parseBotAvatarConfig,
} from "./BotAvatar";

afterEach(() => {
  cleanup();
});

describe("BotAvatar（ADR-047 Grok Bot 风格团子头像）", () => {
  it("按内置 Bot 与职责描述映射对应图标", () => {
    expect(
      botIconKind({
        id: "01J00000000000000000000P01",
        name: "默认助手",
        description: "通用任务助手",
      }),
    ).toBe("assistant");
    expect(
      botIconKind({
        id: "01J00000000000000000000P02",
        name: "代码专家",
        description: "代码实现",
      }),
    ).toBe("code");
    expect(
      botIconKind({
        id: "01J00000000000000000000P03",
        name: "代码审查",
        description: "风险发现",
      }),
    ).toBe("review");
    expect(botIconKind({ id: "custom-1", name: "架构设计", description: "方案规划" })).toBe(
      "plan",
    );
    expect(botIconKind({ id: "custom-2", name: "数据分析", description: "检索调研" })).toBe(
      "research",
    );
  });

  it("自定义 Bot 无关键词时使用稳定的哈希回退", () => {
    const first = botIconKind({ id: "custom-x", name: "小助手", description: "" });
    const second = botIconKind({ id: "custom-x", name: "小助手", description: "" });
    expect(first).toBe(second);
  });

  it("渲染彩色团子与眼睛，不依赖 avatar_ref 图片", () => {
    const { container, rerender } = render(
      <BotAvatar
        bot={{ id: "custom", name: "代码专家", description: "实现功能" }}
        state="working"
        size="lg"
      />,
    );
    const avatar = screen.getByTestId("bot-avatar");
    expect(avatar.getAttribute("data-icon")).toBe("code");
    expect(avatar.getAttribute("data-style")).toBe("hexagon");
    expect(avatar.getAttribute("data-color")).toBe("auto");
    expect(avatar.getAttribute("data-state")).toBe("working");
    expect(avatar.getAttribute("data-size")).toBe("lg");
    expect(avatar.getAttribute("data-animated")).toBe("true");
    expect(avatar.style.getPropertyValue("--bot-avatar-accent")).toBe("#1084fe");
    expect(container.querySelector("img")).toBeNull();
    expect(avatar.querySelector(".bot-avatar-shape")?.getAttribute("d")).toBe(
      botShapePath("hexagon"),
    );
    expect(avatar.querySelectorAll(".bot-eye")).toHaveLength(2);
    expect(avatar.querySelector(".bot-avatar-exclamation")).toBeNull();

    rerender(
      <BotAvatar
        bot={{
          id: "custom",
          name: "代码专家",
          description: "实现功能",
          avatar_ref: "icon://robot/triangle/ff263c",
        }}
        state="idle"
        size="sm"
        animated={false}
      />,
    );
    const custom = screen.getByTestId("bot-avatar");
    expect(custom.getAttribute("data-style")).toBe("triangle");
    expect(custom.getAttribute("data-color")).toBe("#ff263c");
    expect(custom.getAttribute("data-animated")).toBe("false");
    expect(custom.style.getPropertyValue("--bot-avatar-accent")).toBe("#ff263c");
    expect(custom.style.getPropertyValue("--bot-avatar-eye")).toBe("#ffffff");
    expect(custom.querySelector(".bot-avatar-shape")?.getAttribute("d")).toBe(
      botShapePath("triangle"),
    );
  });

  it("等待批准时切换为 ! 形态，浅色底使用深色眼睛", () => {
    const { rerender } = render(
      <BotAvatar
        bot={{ id: "custom", name: "审查", description: "风险审查", avatar_ref: "icon://robot/star/f4f4f4" }}
        state="waiting_permission"
        size="md"
      />,
    );
    const avatar = screen.getByTestId("bot-avatar");
    expect(avatar.getAttribute("data-style")).toBe("star");
    expect(avatar.style.getPropertyValue("--bot-avatar-eye")).toBe("#1a1a1a");
    expect(avatar.querySelector(".bot-avatar-exclamation")).toBeTruthy();
    expect(avatar.querySelector(".bot-eye")).toBeNull();

    rerender(
      <BotAvatar
        bot={{ id: "custom", name: "审查", description: "风险审查" }}
        state="idle"
        size="md"
      />,
    );
    expect(screen.getByTestId("bot-avatar").querySelectorAll(".bot-eye")).toHaveLength(2);
  });

  it("解析与编码形状和颜色，旧文件路径与旧样式名兼容", () => {
    expect(parseBotAvatarConfig("C:/avatars/a.png")).toEqual({
      style: "circle",
      color: null,
      custom: false,
    });
    expect(parseBotAvatarConfig("icon://robot/visor/2f6fbf")).toEqual({
      style: "hexagon",
      color: "#2f6fbf",
      custom: true,
    });
    expect(parseBotAvatarConfig("icon://robot/gear")).toEqual({
      style: "gear",
      color: null,
      custom: true,
    });
    expect(parseBotAvatarConfig("icon://robot/flower/d97706")).toEqual({
      style: "flower",
      color: "#d97706",
      custom: true,
    });
    expect(parseBotAvatarConfig("icon://robot/unknown/123456")).toEqual({
      style: "circle",
      color: null,
      custom: false,
    });
    expect(encodeBotAvatarConfig({ style: "triangle", color: "#FF263C" })).toBe(
      "icon://robot/triangle/ff263c",
    );
    expect(encodeBotAvatarConfig({ style: "circle", color: null })).toBe(
      "icon://robot/circle",
    );
  });

  it("22 种 Grok Bot 形状都能生成不同轮廓", () => {
    expect(BOT_AVATAR_SHAPES).toHaveLength(22);
    const paths = BOT_AVATAR_SHAPES.map((shape) => botShapePath(shape));
    expect(
      paths.every((d) => d.startsWith("M") && d.endsWith("Z") && d.length > 1000),
    ).toBe(true);
    expect(new Set(paths).size).toBe(BOT_AVATAR_SHAPES.length);
  });
});
