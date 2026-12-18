-- ADR-047：扩展中心（Skill / MCP / Plugin）——迁移 0017
-- 语义 DDL 来源：docs/adr/ADR-047-extension-hub.md 附录 B

CREATE TABLE plugins (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  version       TEXT NOT NULL,
  source        TEXT NOT NULL CHECK (source IN ('local','zip','git','catalog')),
  source_ref    TEXT,                         -- branch/ref（如 git）
  commit_hash   TEXT,                         -- 安装/更新时记录
  manifest_json TEXT NOT NULL,
  hash          TEXT NOT NULL,                -- 规范化包树 hash
  install_path  TEXT NOT NULL,
  trusted_at    INTEGER,
  trust_hash    TEXT,                         -- 信任通过的 hash；NULL=untrusted
  trust_epoch   INTEGER NOT NULL DEFAULT 0,   -- 每次 trust/untrust/update commit 递增（R3-P0-01）
  status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','error')),
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  UNIQUE (name)
);
CREATE INDEX idx_plugins_source ON plugins(source);

CREATE TABLE skills (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  source        TEXT NOT NULL CHECK (source IN ('standalone','plugin')),
  plugin_id     TEXT REFERENCES plugins(id) ON DELETE CASCADE,
  path          TEXT NOT NULL,                -- standalone: canonical 目录；plugin: 包内目录
  hash          TEXT NOT NULL,
  metadata_json TEXT,
  trusted_at    INTEGER,
  trust_hash    TEXT,                         -- 仅 standalone 使用；plugin 子项继承父插件
  trust_epoch   INTEGER NOT NULL DEFAULT 0,   -- standalone 使用；plugin 子项看父插件
  status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','error')),
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  CHECK ((source = 'standalone' AND plugin_id IS NULL) OR (source = 'plugin' AND plugin_id IS NOT NULL))
);
CREATE UNIQUE INDEX uq_skills_standalone_name ON skills(name) WHERE plugin_id IS NULL;
CREATE UNIQUE INDEX uq_skills_plugin_name ON skills(plugin_id, name) WHERE plugin_id IS NOT NULL;

CREATE TABLE mcp_servers (
  id               TEXT PRIMARY KEY,
  name             TEXT NOT NULL,
  source           TEXT NOT NULL CHECK (source IN ('standalone','plugin')),
  plugin_id        TEXT REFERENCES plugins(id) ON DELETE CASCADE,
  transport        TEXT NOT NULL CHECK (transport IN ('stdio','streamable_http')),
  config_json      TEXT NOT NULL,             -- 非敏感字段：command/args/env(non-secret)/url/header names+non-secret values
  secret_refs_json TEXT NOT NULL DEFAULT '{}',-- env/header/url secret -> 凭据引用 ID（keychain/credential broker）
  hash             TEXT NOT NULL,             -- 规范化定义 hash（含非敏感 header 值/secret refs ID，不含 secret 值）
  trusted_at       INTEGER,
  trust_hash       TEXT,
  trust_epoch      INTEGER NOT NULL DEFAULT 0, -- standalone 使用；plugin 子项看父插件
  status           TEXT NOT NULL DEFAULT 'configured' CHECK (status IN ('configured','error')),
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL,
  CHECK ((source = 'standalone' AND plugin_id IS NULL) OR (source = 'plugin' AND plugin_id IS NOT NULL))
);
CREATE UNIQUE INDEX uq_mcp_standalone_name ON mcp_servers(name) WHERE plugin_id IS NULL;
CREATE UNIQUE INDEX uq_mcp_plugin_name ON mcp_servers(plugin_id, name) WHERE plugin_id IS NOT NULL;

CREATE TABLE plugin_bindings (
  plugin_id   TEXT NOT NULL REFERENCES plugins(id) ON DELETE CASCADE,
  runtime_id  TEXT NOT NULL,
  enabled     INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0,1)),
  sync_status TEXT NOT NULL DEFAULT 'pending' CHECK (sync_status IN ('pending','synced','error','unsupported','conflict')),
  sync_error  TEXT,
  updated_at  INTEGER NOT NULL,
  PRIMARY KEY (plugin_id, runtime_id)
);
CREATE INDEX idx_plugin_bindings_runtime ON plugin_bindings(runtime_id);

-- 仅 standalone Skill 的用户开关；插件内 Skill 由 plugin_bindings 派生，不写本表
CREATE TABLE skill_bindings (
  skill_id     TEXT NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
  runtime_id   TEXT NOT NULL,
  enabled      INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0,1)),
  sync_status  TEXT NOT NULL DEFAULT 'pending' CHECK (sync_status IN ('pending','synced','error','unsupported','conflict')),
  sync_error   TEXT,
  updated_at   INTEGER NOT NULL,
  PRIMARY KEY (skill_id, runtime_id)
);
CREATE INDEX idx_skill_bindings_runtime ON skill_bindings(runtime_id);
CREATE INDEX idx_skills_plugin ON skills(plugin_id);

-- 仅 standalone MCP 的用户开关；插件内 MCP 由 plugin_bindings 派生，不写本表
CREATE TABLE mcp_bindings (
  server_id   TEXT NOT NULL REFERENCES mcp_servers(id) ON DELETE CASCADE,
  runtime_id  TEXT NOT NULL,
  enabled     INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0,1)),
  sync_status TEXT NOT NULL DEFAULT 'pending' CHECK (sync_status IN ('pending','synced','error','unsupported','conflict')),
  config_path TEXT,                           -- 原生配置文件路径；ACP 按会话注入时为 NULL
  sync_error  TEXT,
  updated_at  INTEGER NOT NULL,
  PRIMARY KEY (server_id, runtime_id)
);
CREATE INDEX idx_mcp_bindings_runtime ON mcp_bindings(runtime_id);
CREATE INDEX idx_mcp_servers_plugin ON mcp_servers(plugin_id);

-- 每条实际 Skill 视图链接的唯一所有权记录（standalone + plugin 子 Skill）
CREATE TABLE skill_view_entries (
  id           TEXT PRIMARY KEY,              -- ULID；每条链接的唯一标识
  skill_id     TEXT REFERENCES skills(id) ON DELETE SET NULL,
  plugin_id    TEXT REFERENCES plugins(id) ON DELETE SET NULL,
  source       TEXT NOT NULL CHECK (source IN ('standalone','plugin')),
  runtime_id   TEXT NOT NULL,
  view_path    TEXT NOT NULL,
  link_target  TEXT NOT NULL,                 -- 本次期望目标（新版本）
  verified_target TEXT,                       -- 上次核验的受管目标（旧版本；尚未创建时为 NULL）
  link_identity TEXT,                         -- 已发布受管链接的文件系统身份（type+卷/设备+file ID；R6-P0-01）
  pending_identity TEXT,                      -- 发布前临时链接身份；发布前必须先持久化
  temp_path    TEXT,                          -- 保留临时路径 <view_path>.aether-tmp-<id>
  link_managed INTEGER NOT NULL DEFAULT 1 CHECK (link_managed IN (0,1)), -- 默认 1=计划管理；0=用户内容/冲突（R5-P1-01）
  sync_status  TEXT NOT NULL DEFAULT 'pending' CHECK (sync_status IN ('pending','synced','pending_remove','error','conflict','unsupported')),
  sync_error   TEXT,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  UNIQUE (runtime_id, view_path),
  CHECK ((source = 'standalone' AND plugin_id IS NULL) OR (source = 'plugin'))
);
CREATE INDEX idx_skill_view_entries_skill ON skill_view_entries(skill_id, runtime_id);
CREATE INDEX idx_skill_view_entries_plugin ON skill_view_entries(plugin_id, runtime_id);
CREATE INDEX idx_skill_view_entries_status ON skill_view_entries(sync_status);

CREATE TABLE mcp_tool_cache (
  server_id       TEXT NOT NULL REFERENCES mcp_servers(id) ON DELETE CASCADE,
  tool_name       TEXT NOT NULL,
  description     TEXT,
  annotations_json TEXT,
  fetched_at      INTEGER NOT NULL,
  PRIMARY KEY (server_id, tool_name)
);

CREATE TABLE plugin_update_journal (
  plugin_id          TEXT PRIMARY KEY REFERENCES plugins(id) ON DELETE CASCADE,
  candidate_id       TEXT NOT NULL,              -- 每次 prepare 生成的唯一候选标识（R4-P1-01）
  old_hash           TEXT,
  new_hash           TEXT NOT NULL,
  old_children_hash  TEXT,
  new_children_hash  TEXT NOT NULL,
  old_path           TEXT,
  new_path           TEXT NOT NULL,
  stage              TEXT NOT NULL CHECK (stage IN ('staged','discarding','switching','committed')), -- discarding 不可提交（R5-P0-01）
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL
);
CREATE UNIQUE INDEX uq_plugin_update_journal_candidate ON plugin_update_journal(candidate_id);

CREATE TABLE session_mcp_snapshots (
  session_id    TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  runtime_id    TEXT NOT NULL,
  servers_json  TEXT NOT NULL,                -- 解析后的非敏感配置 + 凭据引用 + 来源/资产 hash；可含 legacy_baseline
  snapshot_hash TEXT NOT NULL,
  created_at    INTEGER NOT NULL
);
CREATE INDEX idx_session_mcp_snapshots_runtime ON session_mcp_snapshots(runtime_id);

-- R2-P1-04：子资产禁止写入 standalone binding（数据库层防御；store 层同时校验）
CREATE TRIGGER trg_skill_bindings_standalone_ins
BEFORE INSERT ON skill_bindings
FOR EACH ROW
WHEN (SELECT source FROM skills WHERE id = NEW.skill_id) IS NOT 'standalone'
BEGIN
  SELECT RAISE(ABORT, 'skill_bindings_standalone_only');
END;
CREATE TRIGGER trg_skill_bindings_standalone_upd
BEFORE UPDATE OF skill_id ON skill_bindings
FOR EACH ROW
WHEN (SELECT source FROM skills WHERE id = NEW.skill_id) IS NOT 'standalone'
BEGIN
  SELECT RAISE(ABORT, 'skill_bindings_standalone_only');
END;
CREATE TRIGGER trg_mcp_bindings_standalone_ins
BEFORE INSERT ON mcp_bindings
FOR EACH ROW
WHEN (SELECT source FROM mcp_servers WHERE id = NEW.server_id) IS NOT 'standalone'
BEGIN
  SELECT RAISE(ABORT, 'mcp_bindings_standalone_only');
END;
CREATE TRIGGER trg_mcp_bindings_standalone_upd
BEFORE UPDATE OF server_id ON mcp_bindings
FOR EACH ROW
WHEN (SELECT source FROM mcp_servers WHERE id = NEW.server_id) IS NOT 'standalone'
BEGIN
  SELECT RAISE(ABORT, 'mcp_bindings_standalone_only');
END;
