# 核心与协议

[启动装配](../../crates/aether-app/src/boot.rs) 将存储、适配器、权限和会话服务接入后端。启动期间收到 `core_not_ready` 时，先核对 daemon 初始化和后端安装时序。

## 从命令追到执行

1. 在 [命令分派表](../../crates/aether-app/src/ipc/dispatch.rs) 找到命令名，再看 [请求类型](../../crates/aether-app/src/ipc/dto.rs) 和 [处理函数](../../crates/aether-app/src/ipc/handlers.rs)。
2. [会话后端](../../crates/aether-app/src/session_backend.rs) 解析工作区、运行时、权限和 Bot 配置。会话创建时确定会话类型和扩展快照。
3. [会话生命周期](../../crates/aether-control/src/lifecycle.rs) 管理执行、排队和中断。[执行器](../../crates/aether-app/src/adapter_executor.rs) 将请求交给目标适配器。

## 协议核对

命令分组见 [生成清单](../../packages/protocol/src/command-manifest.json)。[IPC 错误](../../crates/aether-app/src/ipc/error.rs) 和 [业务错误](../../crates/aether-app/src/ipc/business.rs) 分开定义。[错误码生成器](../../scripts/ci/error-codes.mjs) 维护来源编号，修改后运行 `pnpm verify:error-codes`。

决策沿革见 ADR-003、004、006、007、009、018、029。
