ALTER TABLE play_history ADD COLUMN catalog_source_id TEXT NOT NULL DEFAULT 'local'
  CHECK (length(catalog_source_id) BETWEEN 1 AND 100);

CREATE TABLE jellyfin_track_ratings (
  track_id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL CHECK (length(source_id) BETWEEN 1 AND 100),
  rating INTEGER NOT NULL CHECK (rating IN (1, 2))
) STRICT;

CREATE INDEX idx_songs_rated_available
  ON songs (favorRating DESC, id DESC) WHERE favorRating > 0 AND availability = 'available';
CREATE INDEX idx_jellyfin_track_ratings_order
  ON jellyfin_track_ratings (rating DESC, track_id DESC);

ALTER TABLE catalog_meta ADD COLUMN jellyfin_ratings_revision INTEGER NOT NULL DEFAULT 0;

-- A verified previous session and its current account share one listening history.
CREATE VIEW source_play_history AS
SELECT history.*,
       CASE WHEN aliases.account_key IS NULL THEN history.track_id
            ELSE 'jf_' || aliases.account_key || SUBSTR(history.track_id, 20)
        END AS collection_track_id,
       CASE WHEN aliases.account_key IS NULL THEN history.catalog_source_id
            ELSE 'jf_' || aliases.account_key || SUBSTR(history.catalog_source_id, 20)
        END AS collection_source_id
FROM play_history AS history
LEFT JOIN jellyfin_source_aliases AS aliases
  ON history.catalog_source_id <> 'local'
 AND SUBSTR(history.catalog_source_id, 20, 1) = '_'
 AND aliases.legacy_namespace = SUBSTR(history.catalog_source_id, 4, 16);
