-- 007_mesh_ai_settings.sql: per-user organic 3D mesh generation provider settings.

CREATE TABLE IF NOT EXISTS user_mesh_ai_settings (
  user_id integer PRIMARY KEY REFERENCES users(user_id) ON DELETE CASCADE,
  provider text NOT NULL CHECK (provider IN ('meshy', 'tripo', 'self_hosted')),
  base_url text NOT NULL,
  encrypted_api_key text,
  api_key_last4 text,
  updated_at timestamptz NOT NULL DEFAULT now()
);
