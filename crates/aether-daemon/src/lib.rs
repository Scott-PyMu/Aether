//! # aether-daemon — `aetherd`（ADR-029 D-029-2/D-029-3）
//!
//! 职责（M9-03）：
//! - **预 `initialize` 致命启动检查**（[`bootstrap`]）：数据目录解析 → A4 检测 →
//!   OS 独占锁 `<data_dir>/.aetherd.lock` → S 升级检测/执行（ADR-042）→
//!   DB 严格预检（主库 + 8 分片 schema == program + checksum）；
//! - **stdio 传输**（[`serve`]）：JSON-RPC 2.0 over JSONL；stdout 只允许 JSONL，
//!   stderr 只放日志；`initialize` 首个请求；`shutdown` 干净退出；stdin EOF 优雅关闭；
//! - **请求路由**：59 条 daemon 命令 → `aether-app::dispatch`（业务/校验/错误映射全部在
//!   应用层；本 crate 不做业务判断）；4 条壳本地命令按 `method_not_found` 拒绝。
//!
//! 硬约束（AGENTS §2.1 / ADR-029 §3.3）：**不得**依赖 `aether-tauri`；不依赖
//! Electron/Node/窗口实现；核心 crate 禁 `unwrap/expect/panic`（AGENTS §2.2）。
//!
//! 退出码（ADR-029 §4.3；ADR-042 §5.3）：`0` 正常；`10` 参数/协议初始化失败；`20`
//! `data_dir_locked`；`21` A4 同步盘（`sync_dir_blocked`）；`22` DB 无法打开 / checksum
//! 不符 / schema 不兼容；`23` 迁移/升级执行失败（`migration_failed`）；`24` 内部错误。

#![cfg_attr(test, allow(clippy::unwrap_used, clippy::expect_used, clippy::panic))]

pub mod api;
pub mod bootstrap;
pub mod cli;
pub mod lock;
pub mod maintenance;
pub mod serve;
pub mod ssh_exec;

use aether_app::{core_version, version};

pub use bootstrap::{
    Bootstrap, BootstrapError, EXIT_DATA_DIR_LOCKED, EXIT_DB_OPEN_FAILED, EXIT_INTERNAL,
    EXIT_MIGRATION_FAILED, EXIT_OK, EXIT_SYNC_DIR_BLOCKED, EXIT_USAGE,
};

/// 守护进程名（打包产物名；ADR-029 §5）。
pub const DAEMON_NAME: &str = "aetherd";

/// `--help` 文本（stdout；不进 JSONL 通道）。
pub const HELP: &str = "\
aetherd — Aether 核心守护进程（JSON-RPC 2.0 over JSONL stdio；M10-03 HTTP/WS/CLI）

用法：
  aetherd --stdio            以 stdin/stdout 的 JSONL 传输运行核心（Electron main 使用）
  aetherd --stdio --retry-upgrade
                             升级失败后重置 attempt 并重试（ADR-042 §4.8）
  aetherd --stdio --http     在 stdio 之外并行开启本地 HTTP/WS API（默认关闭）
  aetherd --stdio --no-http  显式关闭 HTTP（覆盖 AETHERD_HTTP=1）
  aetherd --http-only        仅运行 HTTP/WS API（headless/CLI/外部消费者）
  aetherd --cli <subcommand> 以 headless CLI 调用同一业务核心
  aetherd --rollback-generation <id>
                             数据回退到旧 generation（维护模式；ADR-042 §5.5）
  aetherd --release-rollback 清除 rollback marker（维护模式）
  aetherd --version          打印版本并退出
  aetherd --help             打印本帮助并退出

HTTP/WS 环境变量：
  AETHERD_HTTP=0|1               HTTP 开关（--stdio 默认 0；--http-only 强制 1）
  AETHERD_HTTP_REQUIRED=1        listener 失败致命（--stdio --http 时）
  AETHERD_HTTP_BIND=127.0.0.1    仅允许 loopback（::1 需显式；远程绑定需另立 ADR）
  AETHERD_HTTP_PORT=0            0 = 随机空闲端口；固定端口占用明确报错
  AETHERD_HTTP_CORS_ORIGIN       仅测试用单一来源（生产默认拒绝 CORS）
  AETHERD_API_TOKEN              CLI/CI token（优先于发现文件）

环境变量：
  AETHER_DATA_DIR                数据目录覆盖（必须绝对路径；仍受 A4 同步盘检测约束）
  AETHER_DATA_LOCATION_FILE      数据目录指针文件覆盖（测试/E2E 隔离）
  AETHER_RUNTIME_BUNDLE_DIR      运行时注册清单目录覆盖（默认：可执行文件同目录/runtime-bundle）

退出码：
  0 正常   10 参数/协议初始化失败   20 数据目录锁被占用（data_dir_locked）
  21 A4 同步盘/数据目录不可用（sync_dir_blocked）
  22 DB 无法打开 / 已应用迁移 checksum 不符 / schema 布局不兼容
  23 迁移/升级执行失败（migration_failed；ADR-042）
  24 内部错误   25 HTTP listener 失败（--http-only 或 AETHERD_HTTP_REQUIRED=1）
";

/// 命令行解析结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Cli {
    /// 运行 stdio 服务（可选并行 HTTP；ADR-042 `--retry-upgrade`）。
    Stdio {
        http: api::HttpMode,
        retry_upgrade: bool,
    },
    /// 仅运行 HTTP/WS API（headless）。
    HttpOnly,
    /// 数据回退到指定旧 generation（ADR-042 §5.5）。
    RollbackGeneration(String),
    /// 清除 rollback marker（ADR-042 §5.5）。
    ReleaseRollback,
    /// headless CLI（后续参数原样交给 `cli::run`）。
    Cli(Vec<String>),
    /// 打印版本后退出。
    Version,
    /// 打印帮助后退出。
    Help,
}

/// 解析命令行（跳过 argv[0]）。
///
/// 模式：`--stdio` / `--http-only` / `--cli` / `--version` / `--help`；`--stdio` 可附加
/// `--http` / `--no-http`（或由 `AETHERD_HTTP` 决定）。其余参数 → `Err`（退出码 10）。
pub fn parse_args<I, S>(args: I) -> Result<Cli, String>
where
    I: IntoIterator<Item = S>,
    S: AsRef<std::ffi::OsStr>,
{
    let mut stdio = false;
    let mut http_only = false;
    let mut http = api::HttpMode::Default;
    let mut retry_upgrade = false;
    let mut rollback_generation: Option<String> = None;
    let mut release_rollback = false;
    let mut version = false;
    let mut help = false;
    let mut cli_args: Option<Vec<String>> = None;
    let mut args = args.into_iter().skip(1);

    while let Some(arg) = args.next() {
        let text = arg.as_ref().to_string_lossy().into_owned();
        match text.as_str() {
            "--stdio" => stdio = true,
            "--http" => http = api::HttpMode::Enabled,
            "--no-http" => http = api::HttpMode::Disabled,
            "--http-only" => http_only = true,
            "--retry-upgrade" => retry_upgrade = true,
            "--rollback-generation" => {
                if rollback_generation.is_some() {
                    return Err("--rollback-generation 只能出现一次".to_owned());
                }
                let value = args
                    .next()
                    .map(|value| value.as_ref().to_string_lossy().into_owned())
                    .ok_or_else(|| "--rollback-generation 缺少 generation id".to_owned())?;
                if value.is_empty() || value.starts_with("--") {
                    return Err("--rollback-generation 缺少合法 generation id".to_owned());
                }
                rollback_generation = Some(value);
            }
            "--release-rollback" => release_rollback = true,
            "--version" | "-V" => version = true,
            "--help" | "-h" => help = true,
            "--cli" => {
                let rest: Vec<String> = args
                    .by_ref()
                    .map(|value| value.as_ref().to_string_lossy().into_owned())
                    .collect();
                cli_args = Some(rest);
                break;
            }
            _ => return Err(format!("未知参数：{text}")),
        }
    }

    let modes = [
        stdio,
        http_only,
        version,
        help,
        cli_args.is_some(),
        rollback_generation.is_some(),
        release_rollback,
    ]
    .into_iter()
    .filter(|value| *value)
    .count();
    if modes > 1 {
        return Err(
            "模式参数冲突：--stdio / --http-only / --cli / --rollback-generation / --release-rollback / --version / --help 不能同时使用"
                .to_owned(),
        );
    }
    if retry_upgrade && !stdio && !http_only {
        return Err("--retry-upgrade 只能与 --stdio/--http-only 一起使用".to_owned());
    }
    if rollback_generation.is_some() && release_rollback {
        return Err("--rollback-generation 与 --release-rollback 不能同时使用".to_owned());
    }
    if (rollback_generation.is_some() || release_rollback)
        && (http != api::HttpMode::Default || retry_upgrade)
    {
        return Err("维护开关不能与 --http/--no-http/--retry-upgrade 同时使用".to_owned());
    }
    if http_only && http == api::HttpMode::Disabled {
        return Err("--http-only 不能与 --no-http 同时使用".to_owned());
    }
    if !stdio && http != api::HttpMode::Default {
        return Err(
            "--http/--no-http 只能与 --stdio 一起使用（headless 用 --http-only）".to_owned(),
        );
    }
    if let Some(rest) = cli_args {
        return Ok(Cli::Cli(rest));
    }
    if let Some(generation) = rollback_generation {
        return Ok(Cli::RollbackGeneration(generation));
    }
    if release_rollback {
        return Ok(Cli::ReleaseRollback);
    }
    if version {
        return Ok(Cli::Version);
    }
    if help {
        return Ok(Cli::Help);
    }
    if http_only {
        if retry_upgrade {
            return Err("--retry-upgrade 仅支持 --stdio（ADR-042 §4.8）".to_owned());
        }
        return Ok(Cli::HttpOnly);
    }
    if stdio {
        return Ok(Cli::Stdio {
            http,
            retry_upgrade,
        });
    }
    Err("缺少运行模式：请使用 --stdio / --http-only / --cli（或 --version/--help）".to_owned())
}

/// 进程入口（返回退出码；`main` 只做 `ExitCode` 转换）。
pub fn run<I, S>(args: I) -> u8
where
    I: IntoIterator<Item = S>,
    S: AsRef<std::ffi::OsStr>,
{
    let collected: Vec<String> = args
        .into_iter()
        .map(|value| value.as_ref().to_string_lossy().into_owned())
        .collect();
    // ADR-045：隐藏模式 `aetherd ssh-exec --config <path>`（不属于 JSON-RPC 命令面）。
    if collected.get(1).map(String::as_str) == Some("ssh-exec") {
        return ssh_exec::run(&collected[2..]);
    }
    match parse_args(collected) {
        Ok(Cli::Version) => {
            println!("{DAEMON_NAME} {} (core {})", version(), core_version());
            EXIT_OK
        }
        Ok(Cli::Help) => {
            print!("{HELP}");
            EXIT_OK
        }
        Ok(Cli::Cli(args)) => cli::run(&args),
        Ok(Cli::RollbackGeneration(generation)) => {
            maintenance::run_rollback_generation(&generation)
        }
        Ok(Cli::ReleaseRollback) => maintenance::run_release_rollback(),
        Ok(Cli::Stdio {
            http,
            retry_upgrade,
        }) => match bootstrap::bootstrap_with_options(retry_upgrade) {
            Ok(context) => serve::run_stdio(context, http),
            Err((error, log_path)) => {
                // 致命启动失败：唯一首帧 `id:null` error + 退出码（ADR-029 §4.2/§4.3）。
                let exit = serve::bootstrap_failure_exit(&error, &log_path);
                eprintln!(
                    "[aetherd] 启动失败（退出码 {exit}）：{}；日志 {}",
                    error.message(),
                    log_path.display()
                );
                exit
            }
        },
        Ok(Cli::HttpOnly) => match bootstrap::bootstrap() {
            Ok(context) => serve::run_http_only(context),
            Err((error, log_path)) => {
                let exit = serve::bootstrap_failure_exit(&error, &log_path);
                eprintln!(
                    "[aetherd] 启动失败（退出码 {exit}）：{}；日志 {}",
                    error.message(),
                    log_path.display()
                );
                exit
            }
        },
        Err(message) => {
            eprintln!("[aetherd] {message}");
            eprintln!("{HELP}");
            EXIT_USAGE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cli_parses_frozen_modes() {
        assert_eq!(
            parse_args(["aetherd", "--stdio"]),
            Ok(Cli::Stdio {
                http: api::HttpMode::Default,
                retry_upgrade: false,
            })
        );
        assert_eq!(
            parse_args(["aetherd", "--stdio", "--http"]),
            Ok(Cli::Stdio {
                http: api::HttpMode::Enabled,
                retry_upgrade: false,
            })
        );
        assert_eq!(
            parse_args(["aetherd", "--http", "--stdio"]),
            Ok(Cli::Stdio {
                http: api::HttpMode::Enabled,
                retry_upgrade: false,
            })
        );
        assert_eq!(
            parse_args(["aetherd", "--stdio", "--retry-upgrade"]),
            Ok(Cli::Stdio {
                http: api::HttpMode::Default,
                retry_upgrade: true,
            })
        );
        assert_eq!(
            parse_args([
                "aetherd",
                "--rollback-generation",
                "gen-01J8ZQ00000000000000000001"
            ]),
            Ok(Cli::RollbackGeneration(
                "gen-01J8ZQ00000000000000000001".to_owned()
            ))
        );
        assert_eq!(
            parse_args(["aetherd", "--release-rollback"]),
            Ok(Cli::ReleaseRollback)
        );
        assert_eq!(parse_args(["aetherd", "--http-only"]), Ok(Cli::HttpOnly));
        assert_eq!(
            parse_args(["aetherd", "--cli", "health"]),
            Ok(Cli::Cli(vec!["health".to_owned()]))
        );
        assert_eq!(parse_args(["aetherd", "--version"]), Ok(Cli::Version));
        assert_eq!(parse_args(["aetherd", "-V"]), Ok(Cli::Version));
        assert_eq!(parse_args(["aetherd", "--help"]), Ok(Cli::Help));
        assert_eq!(parse_args(["aetherd", "-h"]), Ok(Cli::Help));
    }

    #[test]
    fn cli_rejects_missing_unknown_and_conflicting_modes() {
        assert!(parse_args(["aetherd"]).is_err());
        assert!(parse_args(["aetherd", "--bogus"]).is_err());
        assert!(parse_args(["aetherd", "--retry-upgrade"]).is_err());
        assert!(parse_args(["aetherd", "--http-only", "--retry-upgrade"]).is_err());
        assert!(parse_args(["aetherd", "--rollback-generation"]).is_err());
        assert!(parse_args(["aetherd", "--rollback-generation", "--stdio"]).is_err());
        assert!(parse_args([
            "aetherd",
            "--rollback-generation",
            "a",
            "--release-rollback"
        ])
        .is_err());
        assert!(parse_args(["aetherd", "--stdio", "--version"]).is_err());
        assert!(parse_args(["aetherd", "--http-only", "--no-http"]).is_err());
        assert!(parse_args(["aetherd", "--http"]).is_err());
        assert_eq!(
            parse_args(["aetherd", "--cli", "health", "--stdio"]),
            Ok(Cli::Cli(vec!["health".to_owned(), "--stdio".to_owned()]))
        );
    }

    #[test]
    fn help_lists_exit_codes_and_env_hooks() {
        for needle in [
            "--stdio",
            "--http-only",
            "--no-http",
            "--retry-upgrade",
            "--rollback-generation",
            "--release-rollback",
            "--cli",
            "AETHER_DATA_DIR",
            "AETHER_RUNTIME_BUNDLE_DIR",
            "AETHERD_HTTP_BIND",
            "AETHERD_API_TOKEN",
            "20",
            "21",
            "22",
            "24",
            "25",
        ] {
            assert!(HELP.contains(needle), "帮助缺少 {needle}");
        }
    }
}
