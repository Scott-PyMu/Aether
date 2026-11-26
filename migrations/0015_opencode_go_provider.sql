-- 0015（M11-01 / ADR-041 v1.0）：内置供应商 OpenCode Go。
--   * 只新增 1 行；0001–0014 不修改（AGENTS §2.4：已发布迁移不可改）。
--   * 播种风格与 0003 一致：固定 ULID、enabled=0、is_builtin=1、无密钥/模型。
--   * 端点在创建/更新时按类型模板固化；本行预置默认派生值（根 URL = https://opencode.ai/inference/go）。
--   * `dsh` 为 DSH 适配器的传输绑定（openai-completions），不是厂商协议（ADR-041 D-041-9）。

INSERT INTO providers (id, name, type, base_url, endpoints, api_key_ref, enabled, is_builtin, created_at, updated_at) VALUES
  ('01J00000000000000000000B05', 'OpenCode Go', 'opencode', 'https://opencode.ai/inference/go',
   '{"anthropic":"https://opencode.ai/inference/go/anthropic","openai":"https://opencode.ai/inference/go/openai/v1","google":"https://opencode.ai/inference/go/google/v1beta","dsh":"https://opencode.ai/inference/go/openai/v1"}',
   NULL, 0, 1, CAST(strftime('%s','now') AS INTEGER) * 1000, CAST(strftime('%s','now') AS INTEGER) * 1000);
