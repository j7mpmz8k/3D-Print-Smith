-- 008_cad_asset_thumbnails.sql: dedicated PNG thumbnail storage for CAD assets.

ALTER TABLE cad_assets ADD COLUMN IF NOT EXISTS thumbnail bytea;
