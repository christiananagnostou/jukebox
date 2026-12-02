ALTER TABLE songs ADD COLUMN music_identity TEXT NOT NULL DEFAULT '{}';
ALTER TABLE library_scan_metadata ADD COLUMN music_identity TEXT NOT NULL DEFAULT '{}';
ALTER TABLE jellyfin_catalog_snapshots ADD COLUMN metadata_version INTEGER NOT NULL DEFAULT 1;

CREATE TRIGGER songs_group_revision_update
AFTER UPDATE OF music_identity, root_id ON songs
WHEN old.music_identity IS NOT new.music_identity OR old.root_id IS NOT new.root_id
BEGIN
  UPDATE catalog_meta SET revision = revision + 1 WHERE id = 1;
END;

CREATE TRIGGER library_roots_group_revision_update
AFTER UPDATE OF enabled ON library_roots
WHEN old.enabled IS NOT new.enabled
BEGIN
  UPDATE catalog_meta SET revision = revision + 1 WHERE id = 1;
END;
