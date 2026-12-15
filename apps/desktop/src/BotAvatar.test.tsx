import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import {
  BotAvatar,
  botIconKind,
  encodeBotAvatarConfig,
  parseBotAvatarConfig,
} from "./BotAvatar";

afterEach(() => {
  cleanup();
});

describe("BotAvatar（ADR-047 角色图标头像）", () => {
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

  it("渲染圆形机器人与状态属性，不依赖 avatar_ref 图片", () => {
    const { container, rerender } = render(
      <BotAvatar
        bot={{ id: "custom", name: "代码专家", description: "实现功能" }}
        state="working"
        size="lg"
      />,
    );
    const avatar = screen.getByTestId("bot-avatar");
    expect(avatar.getAttribute("data-icon")).toBe("code");
    expect(avatar.getAttribute("data-style")).toBe("classic");
    expect(avatar.getAttribute("data-color")).toBe("auto");
    expect(avatar.getAttribute("data-state")).toBe("working");
    expect(avatar.getAttribute("data-size")).toBe("lg");
    expect(avatar.getAttribute("data-animated")).toBe("true");
    expect(container.querySelector("img")).toBeNull();
    expect(avatar.querySelector(".bot-robot-head")).toBeTruthy();
    expect(avatar.querySelector(".bot-robot-eye")).toBeTruthy();

    rerender(
      <BotAvatar
        bot={{
          id: "custom",
          name: "代码专家",
          description: "实现功能",
          avatar_ref: "icon://robot/visor/2f6fbf",
        }}
        state="idle"
        size="sm"
        animated={false}
      />,
    );
    expect(screen.getByTestId("bot-avatar").getAttribute("data-style")).toBe("visor");
    expect(screen.getByTestId("bot-avatar").getAttribute("data-color")).toBe("#2f6fbf");
    expect(screen.getByTestId("bot-avatar").getAttribute("data-animated")).toBe("false");
    expect(screen.getByTestId("bot-avatar").querySelector(".bot-robot-visor")).toBeTruthy();
  });

  it("解析与编码机器人样式和颜色，旧文件路径回退默认圆润样式", () => {
    expect(parseBotAvatarConfig("C:/avatars/a.png")).toEqual({
      style: "classic",
      color: null,
    });
    expect(parseBotAvatarConfig("icon://robot/bolt")).toEqual({
      style: "bolt",
      color: null,
    });
    expect(parseBotAvatarConfig("icon://robot/mini/d97706")).toEqual({
      style: "mini",
      color: "#d97706",
    });
    expect(encodeBotAvatarConfig({ style: "visor", color: "#2F6FBF" })).toBe(
      "icon://robot/visor/2f6fbf",
    );
    expect(encodeBotAvatarConfig({ style: "classic", color: null })).toBe(
      "icon://robot/classic",
    );
  });
});
