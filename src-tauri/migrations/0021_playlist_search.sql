CREATE VIRTUAL TABLE playlist_snapshot_fts USING fts5(
  title_snapshot, artist_snapshot, album_snapshot,
  content = 'playlist_entries', content_rowid = 'rowid',
  tokenize = 'unicode61 remove_diacritics 2'
);
INSERT INTO playlist_snapshot_fts(playlist_snapshot_fts) VALUES ('rebuild');

CREATE TRIGGER playlist_search_insert AFTER INSERT ON playlist_entries BEGIN
  INSERT INTO playlist_snapshot_fts(rowid,title_snapshot,artist_snapshot,album_snapshot)
    VALUES (new.rowid,new.title_snapshot,new.artist_snapshot,new.album_snapshot);
END;
CREATE TRIGGER playlist_search_delete AFTER DELETE ON playlist_entries BEGIN
  INSERT INTO playlist_snapshot_fts(playlist_snapshot_fts,rowid,title_snapshot,artist_snapshot,album_snapshot)
    VALUES ('delete',old.rowid,old.title_snapshot,old.artist_snapshot,old.album_snapshot);
END;
CREATE TRIGGER playlist_search_update AFTER UPDATE OF title_snapshot,artist_snapshot,album_snapshot ON playlist_entries BEGIN
  INSERT INTO playlist_snapshot_fts(playlist_snapshot_fts,rowid,title_snapshot,artist_snapshot,album_snapshot)
    VALUES ('delete',old.rowid,old.title_snapshot,old.artist_snapshot,old.album_snapshot);
  INSERT INTO playlist_snapshot_fts(rowid,title_snapshot,artist_snapshot,album_snapshot)
    VALUES (new.rowid,new.title_snapshot,new.artist_snapshot,new.album_snapshot);
END;
