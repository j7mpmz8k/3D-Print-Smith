-- 006_drop_duplicate_indexes.sql: remove duplicate B-tree indexes from 001_init.sql
-- whose exact column definitions are already indexed by 002_indexes.sql.

DROP INDEX IF EXISTS idx_versions_project_id_version_number;
DROP INDEX IF EXISTS idx_images_project_id;
DROP INDEX IF EXISTS idx_ai_requests_project_id;
