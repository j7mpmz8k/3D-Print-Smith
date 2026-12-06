-- 003_cad_assets.sql: multi-format CAD asset storage, version links, and
-- cad_import version source (ARCHITECTURE.md section 12).

CREATE TABLE cad_assets (
  cad_asset_id      serial PRIMARY KEY,
  project_id        integer NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
  original_filename text NOT NULL,
  source_format     text NOT NULL,
  stored_format     text NOT NULL CHECK (stored_format IN ('stl', 'svg', 'dxf', 'off')),
  mime_type         text NOT NULL,
  triangle_count    integer NOT NULL,
  bbox_min_x        double precision NOT NULL,
  bbox_min_y        double precision NOT NULL,
  bbox_min_z        double precision NOT NULL,
  bbox_max_x        double precision NOT NULL,
  bbox_max_y        double precision NOT NULL,
  bbox_max_z        double precision NOT NULL,
  size_x            double precision NOT NULL,
  size_y            double precision NOT NULL,
  size_z            double precision NOT NULL,
  data              bytea NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now()
);

-- cad_asset_id uses default NO ACTION (mirroring version_images.image_id) so
-- deleting a project cascades cleanly while standalone deletion of a referenced
-- CAD asset is still blocked.
CREATE TABLE version_cad_assets (
  version_id   integer NOT NULL REFERENCES versions(version_id) ON DELETE CASCADE,
  cad_asset_id integer NOT NULL REFERENCES cad_assets(cad_asset_id),
  PRIMARY KEY (version_id, cad_asset_id)
);

CREATE INDEX IF NOT EXISTS idx_cad_assets_project ON cad_assets (project_id);
CREATE INDEX IF NOT EXISTS idx_version_cad_assets_asset ON version_cad_assets (cad_asset_id);

ALTER TABLE versions DROP CONSTRAINT IF EXISTS versions_source_check;
ALTER TABLE versions ADD CONSTRAINT versions_source_check
  CHECK (source IN ('lithophane', 'ai', 'manual', 'restore', 'remix', 'image_edit', 'blank', 'cad_import'));
