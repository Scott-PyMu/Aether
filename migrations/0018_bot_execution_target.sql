-- 0018_bot_execution_target.sql：Bot 运行位置（会话工作区 / 本机 / 指定工作区）。
--
-- - `execution_target`：`follow_session`（默认，兼容既有 Bot）/ `local` / `workspace`；
-- - `execution_workspace_id`：仅 `workspace` 目标使用（workspaces.id；ULID；应用层校验存在性）。
-- 既有 Bot 自动回填为 `follow_session`，保持原行为。

ALTER TABLE bots ADD COLUMN execution_target TEXT NOT NULL DEFAULT 'follow_session'
  CHECK (execution_target IN ('follow_session', 'local', 'workspace'));
ALTER TABLE bots ADD COLUMN execution_workspace_id TEXT;
