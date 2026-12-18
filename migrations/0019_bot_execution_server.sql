-- 0019_bot_execution_server.sql —— Bot 运行位置按本机/服务器绑定（替代 0018 的工作区绑定）。
--
-- - 新增 `execution_location`（`local` / `server`）与 `execution_server_id`；
--   保留 0018 旧列不删除，读取/写入以新列为准。
-- - 旧 `execution_target = 'workspace'` 若能在 `ssh.servers` 找到对应服务器
--   （按工作区 ssh_host/ssh_port/ssh_username 匹配），迁移为 `server` + server_id；
--   其余旧目标（`follow_session` / 无法映射的 `workspace`）回落到 `local`。

ALTER TABLE bots ADD COLUMN execution_location TEXT NOT NULL DEFAULT 'local'
  CHECK (execution_location IN ('local', 'server'));
ALTER TABLE bots ADD COLUMN execution_server_id TEXT;

UPDATE bots
   SET execution_server_id = (
         SELECT json_extract(server.value, '$.server_id')
           FROM settings, json_each(settings.value) AS server
          WHERE settings.key = 'ssh.servers'
            AND json_extract(server.value, '$.host') = (
                  SELECT ssh_host FROM workspaces WHERE id = bots.execution_workspace_id
                )
            AND CAST(json_extract(server.value, '$.port') AS INTEGER) = COALESCE(
                  (SELECT ssh_port FROM workspaces WHERE id = bots.execution_workspace_id),
                  22
                )
            AND json_extract(server.value, '$.username') = (
                  SELECT ssh_username FROM workspaces WHERE id = bots.execution_workspace_id
                )
          LIMIT 1
       )
 WHERE execution_target = 'workspace';

UPDATE bots
   SET execution_location = 'server'
 WHERE execution_server_id IS NOT NULL;
