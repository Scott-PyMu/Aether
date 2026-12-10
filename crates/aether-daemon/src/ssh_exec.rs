//! `aetherd ssh-exec`：本地适配器监督器到远端适配器宿主的 stdio 桥（ADR-045）。
//!
//! 隐藏模式，不属于 JSON-RPC 命令面；由 `aether-app` 为 SSH 工作区派生运行时生成
//! 一次性配置后 spawn。

use std::path::PathBuf;

use aether_ssh::BridgeConfig;

/// 退出码：参数/配置错误复用 daemon 的 10；桥运行失败用 24（内部错误）。
const EXIT_USAGE: u8 = 10;
const EXIT_INTERNAL: u8 = 24;

/// 运行桥（参数：`--config <path> [远端附加参数...]`）。
pub fn run(args: &[String]) -> u8 {
    let mut config_path: Option<PathBuf> = None;
    let mut extra_args = Vec::new();
    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        if arg == "--config" {
            match iter.next() {
                Some(path) => config_path = Some(PathBuf::from(path)),
                None => {
                    eprintln!("[aetherd ssh-exec] --config 缺少路径");
                    return EXIT_USAGE;
                }
            }
        } else {
            extra_args.push(arg.clone());
        }
    }
    let Some(config_path) = config_path else {
        eprintln!("[aetherd ssh-exec] 缺少 --config <path>");
        return EXIT_USAGE;
    };
    let text = match std::fs::read_to_string(&config_path) {
        Ok(text) => text,
        Err(error) => {
            eprintln!(
                "[aetherd ssh-exec] 无法读取配置 {}：{error}",
                config_path.display()
            );
            return EXIT_USAGE;
        }
    };
    // MVP：配置保留在数据目录（Unix 0600）以支持监督器重启后重新 spawn；
    // 后续改为 keychain 引用后可恢复「读后删除」。
    let mut config: BridgeConfig = match serde_json::from_str(&text) {
        Ok(config) => config,
        Err(error) => {
            eprintln!("[aetherd ssh-exec] 配置无法解析：{error}");
            return EXIT_USAGE;
        }
    };
    // 监督器把 `--launch-token=...` 追加在本地参数尾部，原样转发到远端宿主。
    config.args.extend(extra_args);

    let runtime = match tokio::runtime::Builder::new_multi_thread()
        .worker_threads(1)
        .enable_all()
        .build()
    {
        Ok(runtime) => runtime,
        Err(error) => {
            eprintln!("[aetherd ssh-exec] 运行时创建失败：{error}");
            return EXIT_INTERNAL;
        }
    };
    match runtime.block_on(aether_ssh::run_stdio_bridge_from_config(config)) {
        Ok(code) => code,
        Err(error) => {
            eprintln!("[aetherd ssh-exec] {error}");
            EXIT_INTERNAL
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_config_is_usage_error() {
        assert_eq!(run(&[]), EXIT_USAGE);
        assert_eq!(run(&["--config".to_owned()]), EXIT_USAGE);
    }

    #[test]
    fn malformed_config_is_usage_error() {
        let path = std::env::temp_dir().join(format!(
            "aether-ssh-exec-invalid-{}.json",
            std::process::id()
        ));
        std::fs::write(&path, "{not-json").expect("写入临时配置");
        let code = run(&[
            "--config".to_owned(),
            path.to_string_lossy().into_owned(),
        ]);
        let _ = std::fs::remove_file(&path);
        assert_eq!(code, EXIT_USAGE);
    }
}
