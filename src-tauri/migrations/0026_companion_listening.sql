ALTER TABLE companion_devices ADD COLUMN listening_id TEXT
    CHECK (listening_id IS NULL OR (length(listening_id) = 32 AND listening_id NOT GLOB '*[^a-f0-9]*'));
CREATE UNIQUE INDEX companion_listening_identity
    ON companion_devices(transfer_account, listening_id) WHERE listening_id IS NOT NULL;

CREATE TABLE companion_listening_days (
    pairing TEXT NOT NULL REFERENCES companion_devices(id) ON DELETE CASCADE,
    day TEXT NOT NULL,
    listened_ms INTEGER NOT NULL CHECK (listened_ms BETWEEN 1 AND 90000000),
    PRIMARY KEY (pairing, day)
) STRICT, WITHOUT ROWID;
