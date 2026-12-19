# 桌面端

Electron 从 [main.ts](../../apps/desktop/electron/main.ts) 加载 [app.ts](../../apps/desktop/electron/app.ts)。主进程负责窗口、IPC 入口和后台进程管理。[daemonLifecycle.ts](../../apps/desktop/electron/daemonLifecycle.ts) 管理本地 aetherd 的生命周期。

渲染进程通过 [preload](../../apps/desktop/electron/preload.ts) 提供的 `window.aether` 调用主进程。主进程校验来源和通道，[daemonClient](../../apps/desktop/electron/daemonClient.ts) 通过标准输入输出发送按行分帧的 JSON-RPC 请求。[服务循环](../../crates/aether-daemon/src/serve.rs) 处理请求并返回响应与通知。

排查页面没有更新时，先区分请求响应和事件通知。命令调用检查请求 ID 和业务返回值，状态变化检查 [事件桥](../../apps/desktop/electron/eventBridge.ts) 及页面订阅。打包后的启动问题检查 [可执行文件定位](../../apps/desktop/electron/daemonPaths.ts)。

决策沿革见 ADR-010、016、029、030、036、042。
