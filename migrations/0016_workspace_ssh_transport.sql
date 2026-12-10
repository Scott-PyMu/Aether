-- 0016（ADR-045 v0.2）：工作区 SSH 传输维度。
--   * 只增列/索引；0001–0015 不修改（AGENTS §2.4：已发布迁移不可改）。
--   * 既有行 transport 默认 'local'，行为与 ADR-026 完全一致。
--   * SSH 工作区的 root_path 为远端 POSIX 绝对路径；本地路径守卫只用于 local。
--   * 凭据只存 keychain 引用（ssh_credential_ref），不存明文。
--   * 约束（transport 取值、auth_kind 取值、按 (transport, root_path) 判重）由应用层校验；
--     SQLite ALTER 不追加 CHECK，避免对既有行做全表校验失败。

ALTER TABLE workspaces ADD COLUMN transport TEXT NOT NULL DEFAULT 'local';
ALTER TABLE workspaces ADD COLUMN ssh_host TEXT;
ALTER TABLE workspaces ADD COLUMN ssh_port INTEGER;
ALTER TABLE workspaces ADD COLUMN ssh_username TEXT;
ALTER TABLE workspaces ADD COLUMN ssh_auth_kind TEXT;
ALTER TABLE workspaces ADD COLUMN ssh_credential_ref TEXT;
ALTER TABLE workspaces ADD COLUMN ssh_key_path TEXT;
ALTER TABLE workspaces ADD COLUMN ssh_host_key_fingerprint TEXT;
ALTER TABLE workspaces ADD COLUMN remote_os TEXT;
ALTER TABLE workspaces ADD COLUMN remote_arch TEXT;
ALTER TABLE workspaces ADD COLUMN remote_runtime_version TEXT;
ALTER TABLE workspaces ADD COLUMN ssh_last_status TEXT;
ALTER TABLE workspaces ADD COLUMN ssh_last_error TEXT;

CREATE INDEX idx_workspaces_transport_root ON workspaces(transport, root_path);
