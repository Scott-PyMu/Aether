-- 0021_bot_extension_bindings.sql —— 扩展绑定归属 Bot（而非 Agent/runtime）。
--
-- 插件 / Skill / MCP 的用户开关绑定到 Bot：Bot 自身持有 runtime_id 与
-- local/server 执行位置；分发时再按 Bot 实际执行的 Agent（及所在服务器）投递。
-- 旧表按 runtime_id 维度的绑定迁移为：同一运行时上的所有 Bot 继承该绑定。

DROP TRIGGER IF EXISTS trg_skill_bindings_standalone_ins;
DROP TRIGGER IF EXISTS trg_skill_bindings_standalone_upd;
DROP TRIGGER IF EXISTS trg_mcp_bindings_standalone_ins;
DROP TRIGGER IF EXISTS trg_mcp_bindings_standalone_upd;

ALTER TABLE plugin_bindings RENAME TO plugin_bindings_legacy;
CREATE TABLE plugin_bindings (
  plugin_id   TEXT NOT NULL REFERENCES plugins(id) ON DELETE CASCADE,
  bot_id      TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  enabled     INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0,1)),
  sync_status TEXT NOT NULL DEFAULT 'pending' CHECK (sync_status IN ('pending','synced','error','unsupported','conflict')),
  sync_error  TEXT,
  updated_at  INTEGER NOT NULL,
  PRIMARY KEY (plugin_id, bot_id)
);
INSERT INTO plugin_bindings (plugin_id, bot_id, enabled, sync_status, sync_error, updated_at)
SELECT legacy.plugin_id, bots.id, legacy.enabled, legacy.sync_status, legacy.sync_error, legacy.updated_at
  FROM plugin_bindings_legacy AS legacy
  JOIN bots ON bots.runtime_id = legacy.runtime_id;
DROP TABLE plugin_bindings_legacy;
CREATE INDEX idx_plugin_bindings_bot ON plugin_bindings(bot_id);

ALTER TABLE skill_bindings RENAME TO skill_bindings_legacy;
CREATE TABLE skill_bindings (
  skill_id     TEXT NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
  bot_id       TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  enabled      INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0,1)),
  sync_status  TEXT NOT NULL DEFAULT 'pending' CHECK (sync_status IN ('pending','synced','error','unsupported','conflict')),
  sync_error   TEXT,
  updated_at   INTEGER NOT NULL,
  PRIMARY KEY (skill_id, bot_id)
);
INSERT INTO skill_bindings (skill_id, bot_id, enabled, sync_status, sync_error, updated_at)
SELECT legacy.skill_id, bots.id, legacy.enabled, legacy.sync_status, legacy.sync_error, legacy.updated_at
  FROM skill_bindings_legacy AS legacy
  JOIN bots ON bots.runtime_id = legacy.runtime_id;
DROP TABLE skill_bindings_legacy;
CREATE INDEX idx_skill_bindings_bot ON skill_bindings(bot_id);

ALTER TABLE mcp_bindings RENAME TO mcp_bindings_legacy;
CREATE TABLE mcp_bindings (
  server_id   TEXT NOT NULL REFERENCES mcp_servers(id) ON DELETE CASCADE,
  bot_id      TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  enabled     INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0,1)),
  sync_status TEXT NOT NULL DEFAULT 'pending' CHECK (sync_status IN ('pending','synced','error','unsupported','conflict')),
  config_path TEXT,
  sync_error  TEXT,
  updated_at  INTEGER NOT NULL,
  PRIMARY KEY (server_id, bot_id)
);
INSERT INTO mcp_bindings (server_id, bot_id, enabled, sync_status, config_path, sync_error, updated_at)
SELECT legacy.server_id, bots.id, legacy.enabled, legacy.sync_status, legacy.config_path,
       legacy.sync_error, legacy.updated_at
  FROM mcp_bindings_legacy AS legacy
  JOIN bots ON bots.runtime_id = legacy.runtime_id;
DROP TABLE mcp_bindings_legacy;
CREATE INDEX idx_mcp_bindings_bot ON mcp_bindings(bot_id);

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
