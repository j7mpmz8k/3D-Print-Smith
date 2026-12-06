-- 004_defer_asset_fks.sql: defer asset FK checks on version_cad_assets and
-- version_images until commit so cascading DELETE FROM projects succeeds
-- regardless of PostgreSQL RI trigger lexicographical OID ordering while
-- standalone deletion of a referenced asset remains blocked.

ALTER TABLE version_cad_assets
  ALTER CONSTRAINT version_cad_assets_cad_asset_id_fkey DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE version_images
  ALTER CONSTRAINT version_images_image_id_fkey DEFERRABLE INITIALLY DEFERRED;
