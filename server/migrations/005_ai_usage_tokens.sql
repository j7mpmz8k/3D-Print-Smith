-- 005_ai_usage_tokens.sql: add nullable token accounting columns and user usage
-- lookup index to ai_requests.

ALTER TABLE ai_requests
  ADD COLUMN IF NOT EXISTS prompt_tokens integer;

ALTER TABLE ai_requests
  ADD COLUMN IF NOT EXISTS completion_tokens integer;

CREATE INDEX IF NOT EXISTS idx_ai_requests_user_created
  ON ai_requests (user_id, created_at DESC, ai_request_id DESC);
