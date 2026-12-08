-- 009_ai_request_kind.sql: distinguish OpenSCAD LLM and Organic 3D mesh requests in ai_requests.

ALTER TABLE ai_requests
  ADD COLUMN IF NOT EXISTS request_kind text NOT NULL DEFAULT 'llm'
  CHECK (request_kind IN ('llm', 'mesh'));

CREATE INDEX IF NOT EXISTS idx_ai_requests_user_kind_created
  ON ai_requests (user_id, request_kind, created_at DESC, ai_request_id DESC);
