CREATE TABLE companion_devices (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    token_digest BLOB NOT NULL UNIQUE CHECK(length(token_digest) = 32)
);
