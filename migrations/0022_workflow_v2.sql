-- 0022_workflow_v2: 新版显式工作流图运行引擎、触发队列、任务看板与工作树管理。
-- 旧表 workflows / workflow_runs / node_runs / tasks 保留现有列与读取路径；旧版
-- 工作流定义、运行记录、节点台账和内部任务在升级迁移中永久清除，无关任务、
-- 会话、BOT 与工作区保留。新版运行与派生索引写入独立表。

DELETE FROM tasks WHERE workflow_run_id IS NOT NULL;
DROP INDEX IF EXISTS idx_tasks_workflow_node;
DROP TABLE IF EXISTS node_runs;
DROP TABLE IF EXISTS workflow_runs;
DROP TABLE IF EXISTS workflows;

-- 新版规范定义表（硬删除；不含旧软删列）。旧版 v1 定义/运行/节点台账已删除。
CREATE TABLE workflows (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  description TEXT,
  version     INTEGER NOT NULL DEFAULT 1,
  definition  TEXT NOT NULL,
  is_template INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS workflow_triggers_v2 (
  workflow_id  TEXT NOT NULL,
  node_id      TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN ('schedule','task','event','pending')),
  config_json  TEXT NOT NULL,
  next_due_at  INTEGER,
  tz_key       TEXT,
  enabled      INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0,1)),
  updated_at   INTEGER NOT NULL,
  PRIMARY KEY (workflow_id, node_id)
);
CREATE INDEX IF NOT EXISTS idx_workflow_triggers_v2_due
  ON workflow_triggers_v2(enabled, next_due_at);
CREATE INDEX IF NOT EXISTS idx_workflow_triggers_v2_kind
  ON workflow_triggers_v2(kind, workflow_id);

CREATE TABLE IF NOT EXISTS workflow_runs_v2 (
  id                 TEXT PRIMARY KEY,
  workflow_id        TEXT NOT NULL,
  definition_version INTEGER NOT NULL,
  snapshot_json      TEXT NOT NULL,
  source_kind        TEXT NOT NULL CHECK (source_kind IN ('schedule','task','event','test')),
  source_id          TEXT,
  source_key         TEXT,
  entry_node_id      TEXT,
  queue_seq          INTEGER NOT NULL DEFAULT 0,
  status             TEXT NOT NULL,
  run_kind           TEXT NOT NULL DEFAULT 'formal' CHECK (run_kind IN ('formal','test')),
  concurrency_mode   TEXT NOT NULL DEFAULT 'serial',
  session_id         TEXT,
  workspace_id       TEXT,
  workspace_root     TEXT,
  task_id            TEXT,
  task_enqueue_seq   INTEGER,
  input_json         TEXT,
  error              TEXT,
  result_json        TEXT,
  created_at         INTEGER NOT NULL,
  started_at         INTEGER,
  finished_at        INTEGER,
  cancel_requested_at INTEGER,
  base_branch        TEXT,
  base_commit        TEXT,
  run_branch         TEXT,
  worktree_path      TEXT,
  cleanup_state      TEXT NOT NULL DEFAULT 'none',
  changes_json       TEXT
);
CREATE INDEX IF NOT EXISTS idx_workflow_runs_v2_wf_status
  ON workflow_runs_v2(workflow_id, status, queue_seq);
CREATE INDEX IF NOT EXISTS idx_workflow_runs_v2_status
  ON workflow_runs_v2(status, created_at);

CREATE TABLE IF NOT EXISTS workflow_node_exec_v2 (
  id              TEXT PRIMARY KEY,
  run_id          TEXT NOT NULL REFERENCES workflow_runs_v2(id) ON DELETE CASCADE,
  node_id         TEXT NOT NULL,
  execution_key   TEXT NOT NULL,
  attempt         INTEGER NOT NULL DEFAULT 1,
  status          TEXT NOT NULL,
  session_id      TEXT,
  input_json      TEXT,
  output_json     TEXT,
  error           TEXT,
  started_at      INTEGER,
  finished_at     INTEGER,
  next_attempt_at INTEGER,
  UNIQUE (run_id, execution_key, attempt)
);
CREATE INDEX IF NOT EXISTS idx_workflow_node_exec_v2_run
  ON workflow_node_exec_v2(run_id, node_id);

CREATE TABLE IF NOT EXISTS workflow_trigger_log_v2 (
  id              TEXT PRIMARY KEY,
  workflow_id     TEXT NOT NULL,
  entry_node_id   TEXT NOT NULL,
  source_kind     TEXT NOT NULL,
  source_key      TEXT NOT NULL,
  task_dedupe_key TEXT,
  status          TEXT NOT NULL CHECK (status IN ('enqueued','missed','blocked','duplicate')),
  run_id          TEXT,
  reason          TEXT,
  created_at      INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_workflow_trigger_log_v2_source
  ON workflow_trigger_log_v2(workflow_id, entry_node_id, source_kind, source_key);
CREATE UNIQUE INDEX IF NOT EXISTS idx_workflow_trigger_log_v2_task
  ON workflow_trigger_log_v2(workflow_id, task_dedupe_key)
  WHERE task_dedupe_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_workflow_trigger_log_v2_wf
  ON workflow_trigger_log_v2(workflow_id, created_at);

CREATE TABLE IF NOT EXISTS workflow_approvals_v2 (
  id            TEXT PRIMARY KEY,
  run_id        TEXT NOT NULL REFERENCES workflow_runs_v2(id) ON DELETE CASCADE,
  node_id       TEXT NOT NULL,
  execution_key TEXT NOT NULL,
  status        TEXT NOT NULL CHECK (status IN ('pending','approved','reworked','rejected','expired')),
  version       INTEGER NOT NULL DEFAULT 1,
  requested_at  INTEGER NOT NULL,
  decided_at    INTEGER,
  decision      TEXT,
  note          TEXT,
  rework_target TEXT
);
CREATE INDEX IF NOT EXISTS idx_workflow_approvals_v2_run
  ON workflow_approvals_v2(run_id, status);

CREATE TABLE IF NOT EXISTS workflow_artifacts_v2 (
  id            TEXT PRIMARY KEY,
  run_id        TEXT NOT NULL REFERENCES workflow_runs_v2(id) ON DELETE CASCADE,
  node_exec_id  TEXT,
  name          TEXT NOT NULL,
  kind          TEXT NOT NULL DEFAULT 'file',
  relative_path TEXT,
  size_bytes    INTEGER,
  is_final      INTEGER NOT NULL DEFAULT 0 CHECK (is_final IN (0,1)),
  meta_json     TEXT,
  created_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_workflow_artifacts_v2_run
  ON workflow_artifacts_v2(run_id);

CREATE TABLE IF NOT EXISTS board_tasks (
  id                     TEXT PRIMARY KEY,
  title                  TEXT NOT NULL,
  content                TEXT NOT NULL DEFAULT '',
  project                TEXT NOT NULL DEFAULT '',
  start_at               TEXT,
  end_at                 TEXT,
  binding_kind           TEXT,
  binding_id             TEXT,
  binding_name           TEXT,
  binding_entry_node_id  TEXT,
  status                 TEXT NOT NULL CHECK (status IN ('unscheduled','queued','in_progress','done','failed')),
  version                INTEGER NOT NULL DEFAULT 1,
  enqueue_seq            INTEGER NOT NULL DEFAULT 0,
  current_run_id         TEXT,
  last_run_id            TEXT,
  last_result            TEXT,
  failure_reason         TEXT,
  source                 TEXT NOT NULL DEFAULT 'user',
  external_id            TEXT,
  created_at             INTEGER NOT NULL,
  updated_at             INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_board_tasks_external
  ON board_tasks(source, external_id)
  WHERE external_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_board_tasks_status_start
  ON board_tasks(status, start_at);
CREATE INDEX IF NOT EXISTS idx_board_tasks_run
  ON board_tasks(current_run_id);
