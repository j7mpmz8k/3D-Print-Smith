-- 002_indexes.sql: performance indexes for project dashboard, public explore,
-- remix attribution/counts, version lookup, image lookup, and AI request logs.

CREATE INDEX IF NOT EXISTS idx_projects_owner_updated ON projects (owner_user_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_projects_public_explore ON projects (visibility, published_at DESC, project_id DESC);
CREATE INDEX IF NOT EXISTS idx_projects_remixed_from ON projects (remixed_from_version_id);
CREATE INDEX IF NOT EXISTS idx_versions_project_number ON versions (project_id, version_number DESC);
CREATE INDEX IF NOT EXISTS idx_images_project ON images (project_id);
CREATE INDEX IF NOT EXISTS idx_version_images_image ON version_images (image_id);
CREATE INDEX IF NOT EXISTS idx_ai_requests_project ON ai_requests (project_id);
