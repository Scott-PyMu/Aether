//! ADR-048：SSH 远端工作区的受信任 Skill 投递。
//!
//! 授权由本机控制面按 Bot 绑定（trust hash / trust epoch + Bot binding）决定；
//! 在 Bot 的远端 SSH 执行会话创建时，按实际执行的 Agent 将该 Bot 绑定的 Skill：
//! - 校验 canonical tree hash 与 `skills.hash`（及可信 hash）一致；
//! - 经 SSH 原子替换到远端 `$HOME/.aether/extensions/bots/<bot_id>/<runtime_id>/skills/<skill>`；
//! - Claude：在远端 `~/.claude/skills/<skill>` 建立受管符号链接（不覆盖用户内容）；
//! - Codex：由远端适配器按会话把远端目录链接到 `$CODEX_HOME/skills`；
//! - DSH：远端 profile patch 的 `customSkillDirs` 指向该受管根目录；
//! - 通过远端清单清理已禁用/移除的受管副本。

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use aether_core::{Workspace, WorkspaceSshAuthKind, WorkspaceTransport};
use aether_security::{KeychainRef, SecretStore};
use aether_ssh::{
    shell_quote, validate_remote_path, FileKnownHosts, HostKeyPolicy, SshAuth, SshSession,
    SshTarget,
};
use aether_store::ReadPool;

use super::packages;

const MAX_REMOTE_SKILL_FILES: usize = 10_000;
const MAX_REMOTE_SKILL_BYTES: u64 = 256 * 1024 * 1024;
const MAX_REMOTE_MANIFEST_BYTES: usize = 64 * 1024;
const SSH_SYNC_TIMEOUT: Duration = Duration::from_secs(120);
const MANIFEST_FILE_NAME: &str = ".aether-managed.json";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RemoteSkillDelivery {
    /// 远端受管根目录：`$HOME/.aether/extensions/skills/<runtime_id>`。
    pub remote_root: String,
    /// 远端已投递的每个 Skill 目录（Codex 使用该列表）。
    pub skill_dirs: Vec<String>,
    /// 投递的 Skill 数量。
    pub skill_count: usize,
}

#[derive(Debug, Clone)]
pub struct VerifiedSkill {
    pub name: String,
    pub files: Vec<(String, Vec<u8>)>,
}

fn validate_remote_component(value: &str, label: &str) -> Result<(), String> {
    if value.is_empty() || value.len() > 128 {
        return Err(format!("{label} 长度非法：{value:?}"));
    }
    if !value
        .chars()
        .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.'))
        || value == "."
        || value == ".."
    {
        return Err(format!("{label} 含非法字符：{value:?}"));
    }
    Ok(())
}

pub fn remote_skills_root(home: &str, bot_id: &str, runtime_id: &str) -> Result<String, String> {
    validate_remote_component(bot_id, "bot_id")?;
    validate_remote_component(runtime_id, "runtime_id")?;
    let home = home.trim_end_matches('/');
    if home.is_empty() {
        return Err("远端 HOME 为空".to_owned());
    }
    let root = format!("{home}/.aether/extensions/bots/{bot_id}/{runtime_id}/skills");
    validate_remote_path(&root).map_err(|error| format!("远端 Skill 路径非法：{error}"))?;
    Ok(root)
}

fn collect_skill_files(root: &Path) -> Result<Vec<(String, Vec<u8>)>, String> {
    let mut entries = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    let mut count = 0usize;
    let mut total_bytes = 0u64;
    while let Some(dir) = stack.pop() {
        let read_dir = std::fs::read_dir(&dir)
            .map_err(|error| format!("读取 Skill 目录失败 {}：{error}", dir.display()))?;
        for entry in read_dir {
            let entry = entry.map_err(|error| format!("读取 Skill 条目失败：{error}"))?;
            let path = entry.path();
            let meta = std::fs::symlink_metadata(&path)
                .map_err(|error| format!("读取 Skill 文件元数据失败：{error}"))?;
            if meta.file_type().is_symlink() {
                return Err(format!("Skill 内不允许符号链接：{}", path.display()));
            }
            let relative = path
                .strip_prefix(root)
                .map_err(|_| "Skill 路径前缀错误".to_owned())?;
            let relative = relative
                .to_str()
                .ok_or_else(|| "Skill 内存在非 UTF-8 路径".to_owned())?
                .replace('\\', "/");
            if relative == ".git" || relative.starts_with(".git/") {
                continue;
            }
            count += 1;
            if count > MAX_REMOTE_SKILL_FILES {
                return Err(format!("Skill 条目超过上限 {MAX_REMOTE_SKILL_FILES}"));
            }
            if meta.is_dir() {
                stack.push(path);
            } else if meta.is_file() {
                total_bytes = total_bytes.saturating_add(meta.len());
                if total_bytes > MAX_REMOTE_SKILL_BYTES {
                    return Err(format!("Skill 体积超过上限 {MAX_REMOTE_SKILL_BYTES} 字节"));
                }
                let bytes = std::fs::read(&path)
                    .map_err(|error| format!("读取 Skill 文件失败 {relative}：{error}"))?;
                entries.push((relative, bytes));
            } else {
                return Err(format!("Skill 内存在不支持的条目：{}", path.display()));
            }
        }
    }
    entries.sort_by(|left, right| left.0.cmp(&right.0));
    Ok(entries)
}

/// 选出 Bot 已绑定、实际执行 Agent 支持且通过信任/hash 校验的 Skill 文件集。
pub async fn verified_enabled_skills(
    reads: &ReadPool,
    bot_id: &str,
    runtime_id: &str,
) -> Result<Vec<VerifiedSkill>, String> {
    let assets = super::service::enabled_bot_skills(reads, bot_id, runtime_id).await?;
    let mut verified = Vec::with_capacity(assets.len());
    let mut seen_names = BTreeSet::new();
    for asset in assets {
        validate_remote_component(&asset.name, "skill name")?;
        if !seen_names.insert(asset.name.clone()) {
            return Err(format!("远端投递存在重名 Skill：{}", asset.name));
        }
        let source = Path::new(&asset.path);
        verified.push(VerifiedSkill {
            name: asset.name,
            files: collect_skill_files(source)?,
        });
    }
    verified.sort_by(|left, right| left.name.cmp(&right.name));
    Ok(verified)
}

fn ssh_secret(
    workspace: &Workspace,
    secrets: Option<&Arc<dyn SecretStore>>,
) -> Result<Option<String>, String> {
    let ssh = workspace
        .ssh
        .as_ref()
        .ok_or_else(|| "SSH 工作区缺少连接配置".to_owned())?;
    let Some(reference) = ssh.credential_ref.as_deref() else {
        return Ok(None);
    };
    let store = secrets.ok_or_else(|| "SSH 凭据不可用（缺少密钥存储）".to_owned())?;
    let reference = KeychainRef::parse(reference).map_err(|error| format!("SSH 凭据引用非法：{error}"))?;
    store
        .get(&reference)
        .map(|value| Some(value.expose().to_owned()))
        .map_err(|error| format!("SSH 凭据读取失败：{error}"))
}

async fn connect_ssh(
    workspace: &Workspace,
    data_dir: &Path,
    secrets: Option<&Arc<dyn SecretStore>>,
) -> Result<SshSession, String> {
    let ssh = workspace
        .ssh
        .as_ref()
        .ok_or_else(|| "SSH 工作区缺少连接配置".to_owned())?;
    let secret = ssh_secret(workspace, secrets)?;
    let auth = match ssh.auth_kind {
        WorkspaceSshAuthKind::Password => {
            SshAuth::Password(secret.unwrap_or_default())
        }
        WorkspaceSshAuthKind::PrivateKey => SshAuth::PrivateKey {
            path: PathBuf::from(ssh.key_path.clone().unwrap_or_default()),
            passphrase: secret,
        },
        WorkspaceSshAuthKind::Agent => SshAuth::Agent,
    };
    let policy = if ssh.host_key_fingerprint.is_some() {
        HostKeyPolicy::Strict
    } else {
        HostKeyPolicy::Tofu
    };
    let ssh_dir = data_dir.join("ssh");
    std::fs::create_dir_all(&ssh_dir)
        .map_err(|error| format!("创建远端 Skill 同步目录失败：{error}"))?;
    let known_hosts_path = ssh_dir.join("known_hosts");
    let store = FileKnownHosts::open(known_hosts_path, policy)
        .map_err(|error| format!("打开 known_hosts 失败：{error}"))?;
    let target = SshTarget::new(
        ssh.host.clone(),
        ssh.port,
        ssh.username.clone(),
        auth,
    );
    let session = SshSession::connect(target, Arc::new(store))
        .await
        .map_err(|error| format!("SSH 远端 Skill 同步连接失败：{error}"))?;
    session
        .require_supported_platform()
        .await
        .map_err(|error| format!("SSH 远端平台不支持 Skill 同步：{error}"))?;
    Ok(session)
}

async fn run_remote_checked(
    session: &SshSession,
    script: &str,
    action: &str,
) -> Result<(), String> {
    let output = session
        .exec_script_with_timeout(script, SSH_SYNC_TIMEOUT, 64 * 1024)
        .await
        .map_err(|error| format!("{action}失败：{error}"))?;
    if !output.success() {
        return Err(format!(
            "{action}失败（exit={:?}）：{}",
            output.exit_code,
            output.stderr_text().trim()
        ));
    }
    Ok(())
}

async fn read_remote_manifest(session: &SshSession, path: &str) -> Vec<String> {
    match session
        .read_file(path, MAX_REMOTE_MANIFEST_BYTES)
        .await
    {
        Ok(bytes) => serde_json::from_slice::<Vec<String>>(&bytes).unwrap_or_default(),
        Err(_) => Vec::new(),
    }
}

fn claude_link_path(home: &str, skill_name: &str) -> String {
    format!("{}/.claude/skills/{skill_name}", home.trim_end_matches('/'))
}

async fn ensure_claude_remote_link(
    session: &SshSession,
    link: &str,
    target: &str,
) -> Result<(), String> {
    // 已有同名的非受管路径（用户目录/指向其他目标的链接）时拒绝覆盖。
    let script = format!(
        "if [ -e {link} ] || [ -L {link} ]; then \
           if [ -L {link} ] && [ \"$(readlink {link})\" = {target} ]; then rm -f {link}; \
           else echo 'claude skill path conflict' >&2; exit 42; fi; \
         fi; \
         mkdir -p {parent} && ln -s {target} {link}",
        link = shell_quote(link),
        target = shell_quote(target),
        parent = shell_quote(
            link.rsplit_once('/')
                .map(|(parent, _)| if parent.is_empty() { "/" } else { parent })
                .unwrap_or("/")
        ),
    );
    let output = session
        .exec_script_with_timeout(&script, SSH_SYNC_TIMEOUT, 64 * 1024)
        .await
        .map_err(|error| format!("创建远端 Claude Skill 链接失败：{error}"))?;
    if !output.success() {
        if output.exit_code == Some(42) {
            return Err(format!(
                "远端 Claude Skill 目录存在同名非受管内容：{link}"
            ));
        }
        return Err(format!(
            "创建远端 Claude Skill 链接失败（exit={:?}）：{}",
            output.exit_code,
            output.stderr_text().trim()
        ));
    }
    Ok(())
}

async fn sync_with_session(
    session: &SshSession,
    bot_id: &str,
    runtime_id: &str,
    verified: &[VerifiedSkill],
) -> Result<RemoteSkillDelivery, String> {
    let home = session
        .home_dir()
        .await
        .map_err(|error| format!("读取远端 HOME 失败：{error}"))?;
    let root = remote_skills_root(&home, bot_id, runtime_id)?;
    session
        .mkdir_all(&root)
        .await
        .map_err(|error| format!("创建远端 Skill 根目录失败：{error}"))?;
    let manifest_path = format!("{root}/{MANIFEST_FILE_NAME}");
    let old_manifest = if session
        .remote_file_exists(&manifest_path)
        .await
        .unwrap_or(false)
    {
        read_remote_manifest(session, &manifest_path).await
    } else {
        Vec::new()
    };
    let desired_names: BTreeSet<&str> = verified.iter().map(|skill| skill.name.as_str()).collect();

    // 清理上次投递但本次不再启用/存在的受管副本与链接。
    for old_name in &old_manifest {
        if desired_names.contains(old_name.as_str()) {
            continue;
        }
        if validate_remote_component(old_name, "manifest skill").is_err() {
            continue;
        }
        let managed_dir = format!("{root}/{old_name}");
        let mut script = format!("rm -rf {}", shell_quote(&managed_dir));
        if runtime_id == "claude-code" {
            let link = claude_link_path(&home, old_name);
            script.push_str(&format!(
                "; if [ -L {link} ] && [ \"$(readlink {link})\" = {target} ]; then rm -f {link}; fi",
                link = shell_quote(&link),
                target = shell_quote(&managed_dir)
            ));
        }
        run_remote_checked(session, &script, "清理远端旧 Skill").await?;
    }

    let mut skill_dirs = Vec::with_capacity(verified.len());
    for skill in verified {
        let staging = format!(
            "{root}/.aether-tmp-{}-{}",
            skill.name,
            packages::now_ulid()
        );
        let final_dir = format!("{root}/{}", skill.name);
        run_remote_checked(
            session,
            &format!(
                "rm -rf {staging} && mkdir -p {staging}",
                staging = shell_quote(&staging)
            ),
            "准备远端 Skill 暂存目录",
        )
        .await?;
        for (relative, bytes) in &skill.files {
            let target = format!("{staging}/{relative}");
            session
                .upload_file_with_timeout(&target, bytes, SSH_SYNC_TIMEOUT)
                .await
                .map_err(|error| format!("上传远端 Skill 文件失败 {relative}：{error}"))?;
        }
        run_remote_checked(
            session,
            &format!(
                "test -f {skill_md} && rm -rf {final_dir} && mv {staging} {final_dir}",
                skill_md = shell_quote(&format!("{staging}/SKILL.md")),
                staging = shell_quote(&staging),
                final_dir = shell_quote(&final_dir),
            ),
            "切换远端 Skill 目录",
        )
        .await?;
        skill_dirs.push(final_dir);
    }

    if runtime_id == "claude-code" {
        let claude_root = format!("{}/.claude/skills", home.trim_end_matches('/'));
        session
            .mkdir_all(&claude_root)
            .await
            .map_err(|error| format!("创建远端 Claude Skill 目录失败：{error}"))?;
        for skill in verified {
            let link = claude_link_path(&home, &skill.name);
            let target = format!("{root}/{}", skill.name);
            ensure_claude_remote_link(session, &link, &target).await?;
        }
    }

    let manifest = serde_json::to_string(&desired_names.into_iter().collect::<Vec<_>>())
        .map_err(|error| format!("序列化远端 Skill 清单失败：{error}"))?;
    session
        .upload_file_with_timeout(&manifest_path, manifest.as_bytes(), SSH_SYNC_TIMEOUT)
        .await
        .map_err(|error| format!("写入远端 Skill 清单失败：{error}"))?;
    Ok(RemoteSkillDelivery {
        remote_root: root,
        skill_count: verified.len(),
        skill_dirs,
    })
}

/// 在 Bot 的远端执行会话创建前，将该 Bot 绑定且校验通过的 Skill 投递到远端实际 Agent。
pub async fn sync_remote_session_skills(
    reads: &ReadPool,
    data_dir: Option<&Path>,
    secrets: Option<&Arc<dyn SecretStore>>,
    workspace: &Workspace,
    bot_id: &str,
    runtime_id: &str,
) -> Result<RemoteSkillDelivery, String> {
    if workspace.transport != WorkspaceTransport::Ssh {
        return Err("非 SSH 工作区不执行远端 Skill 投递".to_owned());
    }
    validate_remote_component(bot_id, "bot_id")?;
    validate_remote_component(runtime_id, "runtime_id")?;
    let data_dir = data_dir.ok_or_else(|| "缺少数据目录，无法同步远端 Skill".to_owned())?;
    let verified = verified_enabled_skills(reads, bot_id, runtime_id).await?;
    let session = connect_ssh(workspace, data_dir, secrets).await?;
    let result = sync_with_session(&session, bot_id, runtime_id, &verified).await;
    let _ = session.close().await;
    result
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

    use super::*;

    #[test]
    fn remote_skills_root_is_scoped_per_bot_and_runtime_and_rejects_invalid_components() {
        assert_eq!(
            remote_skills_root(
                "/home/demo",
                "01J00000000000000000000B01",
                "deepseek-harness"
            )
            .unwrap(),
            "/home/demo/.aether/extensions/bots/01J00000000000000000000B01/deepseek-harness/skills"
        );
        assert!(remote_skills_root("/home/demo", "../escape", "claude-code").is_err());
        assert!(remote_skills_root("/home/demo", "bot", "a/b").is_err());
    }

    #[test]
    fn remote_shell_link_script_uses_quoted_paths() {
        assert_eq!(
            claude_link_path("/home/a b", "demo"),
            "/home/a b/.claude/skills/demo"
        );
        assert_eq!(claude_link_path("/home/demo/", "demo"), "/home/demo/.claude/skills/demo");
        assert_eq!(shell_quote("/home/a b/x"), "'/home/a b/x'");
    }

    #[test]
    fn remote_skills_root_validates_home_and_components() {
        assert!(remote_skills_root("   ", "bot", "codex").is_err());
        assert!(remote_skills_root("", "bot", "codex").is_err());
        assert!(remote_skills_root("/home/demo/", "bot", "codex").unwrap().starts_with("/home/demo/.aether/"));
        assert!(remote_skills_root("/home/demo", "", "codex").is_err());
        assert!(remote_skills_root("/home/demo", "bot", "").is_err());
        assert!(remote_skills_root("/home/demo", "bot", "a".repeat(129).as_str()).is_err());
        assert!(remote_skills_root("/home/demo", ".", "codex").is_err());
        assert!(remote_skills_root("/home/demo", "bot", "..").is_err());
        assert!(remote_skills_root("/home/demo", "bad bot", "codex").is_err());
        assert!(remote_skills_root("/home/demo", "bot", "bad/name").is_err());
    }

    #[test]
    fn collect_skill_files_collects_sorted_nested_files_and_skips_git() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("skill");
        std::fs::create_dir_all(root.join("nested")).unwrap();
        std::fs::create_dir_all(root.join(".git")).unwrap();
        std::fs::write(root.join("SKILL.md"), "body").unwrap();
        std::fs::write(root.join("nested").join("b.txt"), "b").unwrap();
        std::fs::write(root.join("nested").join("a.txt"), "a").unwrap();
        std::fs::write(root.join(".git").join("HEAD"), "ref").unwrap();

        let files = collect_skill_files(&root).unwrap();
        let names: Vec<&str> = files.iter().map(|(name, _)| name.as_str()).collect();
        assert_eq!(names, vec!["SKILL.md", "nested/a.txt", "nested/b.txt"]);
        assert_eq!(files[0].1, b"body");

        assert!(collect_skill_files(&dir.path().join("missing")).is_err());
        std::fs::write(dir.path().join("plain-file"), "x").unwrap();
        assert!(collect_skill_files(&dir.path().join("plain-file")).is_err());
    }
}
