import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  server: {
    port: 5173,
    strictPort: true,
  },
  build: {
    target: "es2021",
    outDir: "dist",
    emptyOutDir: true,
    rollupOptions: {
      output: {
        // Windows 下 esbuild 0.21.5 处理 >1MiB 输入时会因临时文件锁失败；
        // 拆分第三方依赖、语言包与工作流模块，保持每个 chunk 的未压缩输入低于阈值。
        manualChunks(id) {
          const normalized = id.replace(/\\/g, "/");
          if (normalized.includes("/node_modules/")) {
            return "vendor";
          }
          if (normalized.includes("/src/i18n/locales/")) {
            return "i18n-locales";
          }
          if (normalized.includes("/src/workflow/")) {
            return "workflow";
          }
          return undefined;
        },
      },
    },
  },
});
