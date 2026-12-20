import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import {
  BOT_AVATAR_COLORS,
  BOT_AVATAR_PICKER_COLORS,
  BOT_AVATAR_SHAPES,
  BotAvatar,
  botAvatarInkColor,
  botIconKind,
  botShapePath,
  encodeBotAvatarConfig,
  parseBotAvatarConfig,
} from "./BotAvatar";

afterEach(() => {
  cleanup();
});

describe("BotAvatar（ADR-047 希腊众神卡通立绘）", () => {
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

  it("渲染 Q 版神明表情与标志道具，不依赖 avatar_ref 图片", () => {
    const { container, rerender } = render(
      <BotAvatar
        bot={{ id: "custom", name: "代码专家", description: "实现功能" }}
        state="working"
        size="lg"
      />,
    );
    const avatar = screen.getByTestId("bot-avatar");
    expect(avatar.getAttribute("data-icon")).toBe("code");
    expect(avatar.getAttribute("data-style")).toBe("hephaestus");
    expect(avatar.getAttribute("data-color")).toBe("auto");
    expect(avatar.getAttribute("data-state")).toBe("working");
    expect(avatar.getAttribute("data-size")).toBe("lg");
    expect(avatar.getAttribute("data-animated")).toBe("true");
    expect(avatar.style.getPropertyValue("--bot-avatar-accent")).toBe("#8a5a3c");
    expect(avatar.style.getPropertyValue("--bot-avatar-ink")).toBe("#ffffff");
    expect(container.querySelector("img")).toBeNull();
    expect(avatar.querySelector(".bot-avatar-shape")?.getAttribute("d")).toBe(
      botShapePath("hephaestus"),
    );
    expect(avatar.querySelector(".bot-avatar-face")).toBeTruthy();
    expect(avatar.querySelectorAll(".bot-avatar-eye")).toHaveLength(2);
    expect(avatar.querySelectorAll(".bot-avatar-pupil")).toHaveLength(2);
    expect(avatar.querySelectorAll(".bot-avatar-iris")).toHaveLength(2);
    expect(avatar.querySelectorAll(".bot-avatar-blush")).toHaveLength(0);
    expect(avatar.querySelector(".bot-avatar-mouth")).toBeTruthy();
    expect(avatar.querySelector(".bot-char-pose")).toBeTruthy();
    expect(avatar.querySelectorAll(".bot-char-leg")).toHaveLength(2);
    expect(avatar.querySelector(".bot-god-fx")).toBeTruthy();
    expect(avatar.querySelector(".bot-avatar-alert")).toBeNull();

    rerender(
      <BotAvatar
        bot={{
          id: "custom",
          name: "代码专家",
          description: "实现功能",
          avatar_ref: "icon://robot/ares/e11d48",
        }}
        state="idle"
        size="sm"
        animated={false}
      />,
    );
    const custom = screen.getByTestId("bot-avatar");
    expect(custom.getAttribute("data-style")).toBe("ares");
    expect(custom.getAttribute("data-color")).toBe("#e11d48");
    expect(custom.getAttribute("data-animated")).toBe("false");
    expect(custom.style.getPropertyValue("--bot-avatar-accent")).toBe("#e11d48");
    expect(custom.style.getPropertyValue("--bot-avatar-ink")).toBe("#ffffff");
    expect(custom.querySelector(".bot-avatar-shape")?.getAttribute("d")).toBe(
      botShapePath("ares"),
    );
    expect(custom.querySelector(".bot-god-crest")).toBeTruthy();
    expect(custom.querySelectorAll(".bot-god-fx").length).toBeGreaterThanOrEqual(1);
  });

  it("等待批准与暂停时切换表情和角标，浅色底使用深色墨线", () => {
    const { rerender } = render(
      <BotAvatar
        bot={{
          id: "custom",
          name: "审查",
          description: "风险审查",
          avatar_ref: "icon://robot/artemis/f4f4f4",
        }}
        state="waiting_permission"
        size="md"
      />,
    );
    const avatar = screen.getByTestId("bot-avatar");
    expect(avatar.getAttribute("data-style")).toBe("artemis");
    expect(avatar.style.getPropertyValue("--bot-avatar-ink")).toBe("#1f2937");
    expect(avatar.querySelector(".bot-avatar-alert")).toBeTruthy();
    expect(avatar.querySelector(".bot-avatar-mouth-open")).toBeTruthy();
    expect(avatar.querySelector(".bot-avatar-mouth")).toBeNull();
    expect(avatar.querySelector(".bot-god-fx")).toBeTruthy();
    expect(botAvatarInkColor("#f4f4f4")).toBe("#1f2937");
    expect(botAvatarInkColor("#1f2937")).toBe("#ffffff");

    rerender(
      <BotAvatar
        bot={{ id: "custom", name: "审查", description: "风险审查" }}
        state="paused"
        size="md"
      />,
    );
    const paused = screen.getByTestId("bot-avatar");
    expect(paused.querySelector(".bot-avatar-pause")).toBeTruthy();
    expect(paused.querySelector(".bot-avatar-lids")).toBeTruthy();
    expect(paused.querySelector(".bot-avatar-eyes-blink")).toBeNull();

    rerender(
      <BotAvatar
        bot={{ id: "custom", name: "审查", description: "风险审查" }}
        state="idle"
        size="md"
      />,
    );
    const idle = screen.getByTestId("bot-avatar");
    expect(idle.querySelector(".bot-avatar-eyes-blink")).toBeTruthy();
    expect(idle.querySelector(".bot-avatar-pause")).toBeNull();
  });

  it("12 位神明拥有独立瞳色与性别/形象特征", () => {
    const colors = new Set<string>();
    for (const god of BOT_AVATAR_SHAPES) {
      const { container, unmount } = render(
        <BotAvatar bot={{ name: "神", avatar_ref: `icon://robot/${god}/4f46e5` }} />,
      );
      const iris = container.querySelector(".bot-avatar-iris");
      expect(iris).toBeTruthy();
      colors.add(iris?.getAttribute("fill") ?? "");
      unmount();
    }
    expect(colors.size).toBe(12);

    for (const god of ["hera", "demeter", "athena", "artemis", "aphrodite"] as const) {
      const { container, unmount } = render(
        <BotAvatar bot={{ name: "神", avatar_ref: `icon://robot/${god}/4f46e5` }} />,
      );
      expect(container.querySelector(".bot-avatar-lash")).toBeTruthy();
      unmount();
    }
    for (const god of ["zeus", "poseidon", "hephaestus"] as const) {
      const { container, unmount } = render(
        <BotAvatar bot={{ name: "神", avatar_ref: `icon://robot/${god}/4f46e5` }} />,
      );
      expect(container.querySelector(".bot-god-mustache")).toBeTruthy();
      unmount();
    }
    const ares = render(
      <BotAvatar bot={{ name: "神", avatar_ref: "icon://robot/ares/e11d48" }} />,
    );
    expect(ares.container.querySelector(".bot-god-scar")).toBeTruthy();
    ares.unmount();
    const hephaestus = render(
      <BotAvatar bot={{ name: "神", avatar_ref: "icon://robot/hephaestus/ea580c" }} />,
    );
    expect(hephaestus.container.querySelector(".bot-god-soot")).toBeTruthy();
    hephaestus.unmount();
  });

  it("解析与编码神明和颜色，旧文件路径与旧样式名兼容", () => {
    expect(parseBotAvatarConfig("C:/avatars/a.png")).toEqual({
      style: "zeus",
      color: null,
      custom: false,
    });
    expect(parseBotAvatarConfig("icon://robot/visor/2f6fbf")).toEqual({
      style: "athena",
      color: "#2f6fbf",
      custom: true,
    });
    expect(parseBotAvatarConfig("icon://robot/gear")).toEqual({
      style: "hephaestus",
      color: null,
      custom: true,
    });
    expect(parseBotAvatarConfig("icon://robot/leaf/d97706")).toEqual({
      style: "demeter",
      color: "#d97706",
      custom: true,
    });
    expect(parseBotAvatarConfig("icon://robot/unknown/123456")).toEqual({
      style: "zeus",
      color: null,
      custom: false,
    });
    expect(encodeBotAvatarConfig({ style: "hera", color: "#E11D48" })).toBe(
      "icon://robot/hera/e11d48",
    );
    expect(encodeBotAvatarConfig({ style: "zeus", color: null })).toBe(
      "icon://robot/zeus",
    );
  });

  it("12 位希腊主神轮廓与 20 个预设颜色均唯一", () => {
    expect(BOT_AVATAR_SHAPES).toEqual([
      "zeus",
      "hera",
      "poseidon",
      "demeter",
      "athena",
      "apollo",
      "artemis",
      "ares",
      "aphrodite",
      "hephaestus",
      "hermes",
      "dionysus",
    ]);
    expect(BOT_AVATAR_COLORS).toHaveLength(20);
    expect(BOT_AVATAR_PICKER_COLORS).toHaveLength(12);
    expect(new Set(BOT_AVATAR_COLORS.map((option) => option.value)).size).toBe(20);
    const paths = BOT_AVATAR_SHAPES.map((shape) => botShapePath(shape));
    expect(
      paths.every((d) => d.startsWith("M") && d.endsWith("Z") && d.length > 20),
    ).toBe(true);
    expect(new Set(paths).size).toBe(BOT_AVATAR_SHAPES.length);
  });
});
