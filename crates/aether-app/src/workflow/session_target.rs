//! 工作流运行会话目标解析。
//!
//! 官方多供应商运行时（Claude Code / Codex / DeepSeek Harness）创建会话时必须显式
//! 指定 `provider_id + model`；BOT 只保存 `runtime_id + model_id`，因此由这里按
//! BOT 配置与当前启用的供应商目录解析出可直接用于 `session_create` 的三元组。

use aether_core::Bot;
use aether_store::ReadPool;

#[derive(Debug, Clone)]
pub(crate) struct ResolvedAgentTarget {
    pub runtime_id: String,
    pub provider_id: Option<String>,
    pub model: Option<String>,
}

/// 依据 BOT 配置（以及节点模型覆盖）解析运行会话所需的 runtime/provider/model。
///
/// 非多供应商运行时（如 mock）不需要供应商，保持 `provider_id = None`。
pub(crate) async fn resolve_target_for_bot(
    reads: &ReadPool,
    bot: &Bot,
    model_override: Option<&str>,
) -> Result<ResolvedAgentTarget, String> {
    let runtime_id = bot.runtime_id.trim();
    if runtime_id.is_empty() {
        return Err(format!("BOT「{}」未配置可用运行时", bot.name));
    }
    // ADR-047：单 Bot 会话的模型由 Bot 配置锁定；仅当 Bot 未配置模型时，节点模型
    // 覆盖才参与解析。
    let effective_model = bot
        .model_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .or_else(|| {
            model_override
                .map(str::trim)
                .filter(|value| !value.is_empty())
        })
        .map(str::to_owned);
    if !aether_core::supports_multi_provider(runtime_id) {
        return Ok(ResolvedAgentTarget {
            runtime_id: runtime_id.to_owned(),
            provider_id: None,
            model: effective_model,
        });
    }
    let providers = reads
        .providers()
        .await
        .map_err(|error| format!("读取供应商目录失败：{error}"))?;
    let models = reads
        .provider_models()
        .await
        .map_err(|error| format!("读取供应商模型目录失败：{error}"))?;
    let mut eligible: Vec<&aether_store::ProviderRecord> = providers
        .iter()
        .filter(|provider| {
            provider.enabled
                && crate::provider_env::provider_supports_protocol(provider, runtime_id)
        })
        .collect();
    eligible.sort_by(|left, right| {
        (right.updated_at, right.id.as_str()).cmp(&(left.updated_at, left.id.as_str()))
    });
    if let Some(model) = effective_model {
        let provider = eligible
            .iter()
            .copied()
            .find(|provider| {
                models.iter().any(|entry| {
                    entry.provider_id == provider.id && entry.model_id == model && entry.enabled
                })
            })
            .ok_or_else(|| {
                format!("未找到提供模型「{model}」且支持运行时 {runtime_id} 的启用供应商")
            })?;
        return Ok(ResolvedAgentTarget {
            runtime_id: runtime_id.to_owned(),
            provider_id: Some(provider.id.clone()),
            model: Some(model),
        });
    }
    let provider = eligible
        .iter()
        .copied()
        .find(|provider| {
            models
                .iter()
                .any(|entry| entry.provider_id == provider.id && entry.enabled)
        })
        .ok_or_else(|| format!("未找到支持运行时 {runtime_id} 的启用供应商或启用模型"))?;
    let model = models
        .iter()
        .filter(|entry| entry.provider_id == provider.id && entry.enabled)
        .max_by(|left, right| {
            (left.created_at, left.id.as_str()).cmp(&(right.created_at, right.id.as_str()))
        })
        .map(|entry| entry.model_id.clone())
        .ok_or_else(|| format!("供应商 {} 没有启用的模型", provider.id))?;
    Ok(ResolvedAgentTarget {
        runtime_id: runtime_id.to_owned(),
        provider_id: Some(provider.id.clone()),
        model: Some(model),
    })
}
