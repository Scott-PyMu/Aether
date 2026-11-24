import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { t } from "./i18n";
import { applyWindowControlsOverlay, readWindowControlsOverlay } from "./windowChrome";
import "./styles.css";

const container = document.getElementById("root");
if (container === null) {
  throw new Error(t("app.root_container_missing_cannot_mount"));
}

// Windows WCO：首帧前给根节点打标，标题区与内容同面渲染（无系统标题栏色差）。
applyWindowControlsOverlay(document.documentElement, readWindowControlsOverlay());

// 前端骨架（M3-01）：TanStack Query 客户端（会话/命令查询随 M3-02 接入）。
const queryClient = new QueryClient();

createRoot(container).render(
  <React.StrictMode>
    <QueryClientProvider client={queryClient}>
      <App />
    </QueryClientProvider>
  </React.StrictMode>,
);
