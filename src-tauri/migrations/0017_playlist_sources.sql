ALTER TABLE playlist_entries ADD COLUMN source_id TEXT NOT NULL DEFAULT 'local'
  CHECK (length(source_id) BETWEEN 1 AND 100);

CREATE INDEX idx_playlist_entries_source
  ON playlist_entries (playlist_id, source_id);
