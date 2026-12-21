ALTER TABLE companion_devices ADD COLUMN listening_synced_at INTEGER;
ALTER TABLE companion_devices ADD COLUMN rankings_enabled INTEGER NOT NULL DEFAULT 0 CHECK(rankings_enabled IN (0,1));
ALTER TABLE companion_devices ADD COLUMN rankings_shared INTEGER NOT NULL DEFAULT 0 CHECK(rankings_shared IN (0,1));
ALTER TABLE companion_devices ADD COLUMN rankings_partial INTEGER NOT NULL DEFAULT 0 CHECK(rankings_partial IN (0,1));

CREATE TABLE companion_listening_items (
    pairing TEXT NOT NULL REFERENCES companion_devices(id) ON DELETE CASCADE,
    day TEXT NOT NULL,
    item_id TEXT NOT NULL CHECK(length(item_id)=32 AND item_id NOT GLOB '*[^a-f0-9]*'),
    listened_ms INTEGER NOT NULL CHECK(listened_ms BETWEEN 0 AND 90000000),
    plays INTEGER NOT NULL CHECK(plays BETWEEN 0 AND 10000),
    PRIMARY KEY(pairing,day,item_id),
    CHECK(plays > 0 OR listened_ms > 0)
) STRICT, WITHOUT ROWID;

CREATE TRIGGER clear_listening_items AFTER UPDATE OF rankings_shared ON companion_devices
WHEN NEW.rankings_shared = 0
BEGIN
    DELETE FROM companion_listening_items WHERE pairing=NEW.id;
END;

-- Use the same play threshold for the desktop chart and the paired response.
CREATE VIEW listening_plays AS
SELECT id, collection_source_id, collection_track_id, started_at, listened_ms,
       listened_ms >= 30000 OR (duration_ms > 0 AND listened_ms * 2 >= duration_ms) AS qualified
FROM source_play_history
WHERE listened_ms > 0;
