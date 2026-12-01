CREATE TABLE jellyfin_catalog_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id TEXT NOT NULL,
  refreshed_at INTEGER,
  active INTEGER NOT NULL DEFAULT 0 CHECK (active IN (0, 1))
) STRICT;

CREATE UNIQUE INDEX idx_jellyfin_catalog_active
  ON jellyfin_catalog_snapshots (source_id) WHERE active = 1;
CREATE INDEX idx_jellyfin_catalog_snapshots
  ON jellyfin_catalog_snapshots (source_id, id);

CREATE TABLE jellyfin_catalog_items (
  rowid INTEGER PRIMARY KEY,
  snapshot_id INTEGER NOT NULL REFERENCES jellyfin_catalog_snapshots (id) ON DELETE CASCADE,
  item_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('tracks', 'albums', 'artists')),
  title TEXT NOT NULL,
  album_id TEXT,
  disc_number INTEGER NOT NULL,
  track_number INTEGER NOT NULL,
  metadata TEXT NOT NULL,
  UNIQUE (snapshot_id, item_id)
) STRICT;

CREATE INDEX idx_jellyfin_catalog_order
  ON jellyfin_catalog_items (snapshot_id, kind, title COLLATE NOCASE, item_id);
CREATE INDEX idx_jellyfin_catalog_album_order
  ON jellyfin_catalog_items (snapshot_id, album_id, disc_number, track_number, title COLLATE NOCASE, item_id);

CREATE TABLE jellyfin_catalog_documents (
  rowid INTEGER PRIMARY KEY,
  item_rowid INTEGER NOT NULL REFERENCES jellyfin_catalog_items (rowid) ON DELETE CASCADE,
  artist_id TEXT,
  title TEXT NOT NULL,
  artist TEXT NOT NULL,
  album TEXT NOT NULL
) STRICT;

CREATE INDEX idx_jellyfin_catalog_item_credit
  ON jellyfin_catalog_documents (item_rowid, artist_id);
CREATE INDEX idx_jellyfin_catalog_artist_credit
  ON jellyfin_catalog_documents (artist_id, item_rowid) WHERE artist_id IS NOT NULL;

CREATE VIRTUAL TABLE jellyfin_catalog_fts USING fts5(
  title, artist, album,
  content = 'jellyfin_catalog_documents',
  content_rowid = 'rowid',
  tokenize = 'unicode61 remove_diacritics 2'
);

CREATE TRIGGER jellyfin_catalog_fts_insert AFTER INSERT ON jellyfin_catalog_documents BEGIN
  INSERT INTO jellyfin_catalog_fts (rowid, title, artist, album)
  VALUES (new.rowid, new.title, new.artist, new.album);
END;

CREATE TRIGGER jellyfin_catalog_fts_delete AFTER DELETE ON jellyfin_catalog_documents BEGIN
  INSERT INTO jellyfin_catalog_fts (jellyfin_catalog_fts, rowid, title, artist, album)
  VALUES ('delete', old.rowid, old.title, old.artist, old.album);
END;
