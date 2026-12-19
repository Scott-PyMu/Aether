# 供应商与凭据

[供应商控制层](../../crates/aether-app/src/provider_control.rs) 处理配置操作。[目录查询](../../crates/aether-app/src/provider_catalog.rs) 提供供应商标识、类型、启用状态、端点和模型等公开字段。密钥与凭据引用留在核心侧。

- 某个模型未出现在列表中时，检查目录返回值、供应商启用状态和[连通性测试](../../crates/aether-app/src/provider_connectivity.rs)。
- 运行时选错供应商时，检查 [ProviderEnvHook](../../crates/aether-app/src/provider_env.rs) 在启动前如何解析运行时与供应商的映射。
- 使用[凭据代理](../../crates/aether-app/src/credential_broker.rs) 的适配器通过本机管道或 Unix 套接字按供应商和协议请求凭据。代理按请求解析指定供应商，审计记录标识、协议和结果。

扩展 MCP 服务另有[凭据解析路径](../../crates/aether-app/src/extensions/secrets.rs)。供应商决策沿革见 ADR-024、028、041。
