CREATE TABLE jellyfin_source_aliases (
  legacy_namespace TEXT PRIMARY KEY
    CHECK (LENGTH(legacy_namespace) = 16 AND legacy_namespace NOT GLOB '*[^0-9a-f]*'),
  account_key TEXT NOT NULL
    CHECK (LENGTH(account_key) = 32 AND account_key NOT GLOB '*[^0-9a-f]*')
) STRICT;

CREATE INDEX jellyfin_source_aliases_by_account
  ON jellyfin_source_aliases (account_key, legacy_namespace);
