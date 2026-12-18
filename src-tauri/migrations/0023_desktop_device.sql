CREATE TABLE desktop_device (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    jellyfin_device_id TEXT NOT NULL
);
