-- Existing pairings retain their separate desktop permission.
ALTER TABLE companion_devices ADD COLUMN rankings_managed_by_phone INTEGER
    NOT NULL DEFAULT 0 CHECK(rankings_managed_by_phone IN (0,1));
