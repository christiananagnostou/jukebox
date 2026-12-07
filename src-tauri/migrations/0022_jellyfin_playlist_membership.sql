CREATE INDEX idx_jellyfin_playlist_membership
  ON jellyfin_catalog_items (snapshot_id, item_id, kind)
  WHERE kind = 'tracks';
