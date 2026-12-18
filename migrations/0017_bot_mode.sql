-- 0017_bot_mode.sql —— ADR-047 / Bot 模式（V1）。
--
-- 原地演进（不新建平行概念）：
--   1. `presets` → `bots`，补齐身份/运行时/模型/权限/工具白名单/记忆/限额列；
--   2. `sessions.preset_id` → `sessions.bot_id`（`ON DELETE SET NULL` 语义保留）；
--   3. `sessions` 增加显式会话形态（`general` / `single_bot`）、Bot 名称快照、
--      可派遣名册与调用计数，禁止再用 `bot_id IS NULL` 推断会话形态。
--
-- 契约（同 0001–0016）：不含 PRAGMA、不含事务控制（迁移框架包裹单事务）、
-- 不写 schema_migrations。时间戳列保持既有毫秒口径。
--
-- 后置填充（应用层职责之外的 SQL 幂等部分）：
--   * `runtime_id` 优先取本机已登记的运行时（按 enabled DESC / id ASC），
--     未安装任何运行时则保持空串（列表标记「配置不可用」，不静默篡改）；
--   * 3 个内置 Bot 初始化为开箱可派遣/可编排的默认白名单。

ALTER TABLE presets RENAME TO bots;

ALTER TABLE bots ADD COLUMN description TEXT NOT NULL DEFAULT '';
ALTER TABLE bots ADD COLUMN avatar_ref TEXT;
ALTER TABLE bots ADD COLUMN runtime_id TEXT NOT NULL DEFAULT '';
ALTER TABLE bots ADD COLUMN model_id TEXT;
ALTER TABLE bots ADD COLUMN thinking_depth TEXT;
ALTER TABLE bots ADD COLUMN model_fallback_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE bots ADD COLUMN permission_json TEXT NOT NULL DEFAULT '{}';
ALTER TABLE bots ADD COLUMN tool_allowlist_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE bots ADD COLUMN delegate_limit INTEGER NOT NULL DEFAULT 5;
ALTER TABLE bots ADD COLUMN accepts_from_json TEXT NOT NULL DEFAULT '["general_assistant", "workflow"]';
ALTER TABLE bots ADD COLUMN can_delegate_to_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE bots ADD COLUMN memory_enabled INTEGER NOT NULL DEFAULT 1;
ALTER TABLE bots ADD COLUMN archived_at INTEGER;

-- 存量运行时绑定（动态读取本机注册表；空注册表时保持空串，由 UI 标记不可用）。
UPDATE bots
   SET runtime_id = COALESCE(
         (SELECT id FROM runtimes ORDER BY enabled DESC, id ASC LIMIT 1),
         ''
       )
 WHERE runtime_id = '';

-- 3 个存量内置预设在 Bot 模式下开箱即可派遣/编排。
UPDATE bots
   SET description = CASE id
         WHEN '01J00000000000000000000P01' THEN '通用任务助手，适合日常工程协作'
         WHEN '01J00000000000000000000P02' THEN '代码实现、重构与调试'
         WHEN '01J00000000000000000000P03' THEN '对抗式代码审查与风险发现'
         ELSE description END,
       tool_allowlist_json = CASE id
         WHEN '01J00000000000000000000P03' THEN '["fs.read"]'
         WHEN '01J00000000000000000000P01' THEN '["fs.read","fs.write","exec","net"]'
         WHEN '01J00000000000000000000P02' THEN '["fs.read","fs.write","exec","net"]'
         ELSE tool_allowlist_json END,
       accepts_from_json = '["general_assistant", "workflow"]'
 WHERE id IN ('01J00000000000000000000P01', '01J00000000000000000000P02', '01J00000000000000000000P03');

ALTER TABLE sessions RENAME COLUMN preset_id TO bot_id;

ALTER TABLE sessions ADD COLUMN session_type TEXT NOT NULL DEFAULT 'general'
  CHECK (session_type IN ('general', 'single_bot'));
ALTER TABLE sessions ADD COLUMN bot_name_snapshot TEXT;
ALTER TABLE sessions ADD COLUMN allowed_bots_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE sessions ADD COLUMN bot_delegation_counts_json TEXT NOT NULL DEFAULT '{}';

-- 历史单 Bot 会话回填显式形态与名称快照（Bot 已被删除的行保持 NULL 名称，
-- 但 session_type 仍锁定为 single_bot，杜绝隐式退化）。
UPDATE sessions
   SET session_type = 'single_bot',
       bot_name_snapshot = COALESCE(
         (SELECT name FROM bots WHERE bots.id = sessions.bot_id),
         bot_name_snapshot
       )
 WHERE bot_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_bots_archived_at ON bots(archived_at);
CREATE INDEX IF NOT EXISTS idx_bots_runtime_id ON bots(runtime_id);
CREATE INDEX IF NOT EXISTS idx_sessions_bot_id ON sessions(bot_id);
