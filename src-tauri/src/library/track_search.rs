// Every caller supplies a one-row search_term(expr) CTE. IDs retain their source identity.
pub(crate) const TRACK_HITS: &str = "track_hits(id) AS (
    SELECT song_id FROM songs_fts WHERE songs_fts MATCH (SELECT '{title artist album} : (' || expr || ')' FROM search_term)
    UNION ALL
    SELECT i.item_id FROM jellyfin_catalog_fts
    JOIN jellyfin_catalog_documents d ON d.rowid = jellyfin_catalog_fts.rowid AND d.artist_id IS NULL
    JOIN jellyfin_catalog_items i ON i.rowid = d.item_rowid AND i.kind = 'tracks'
    JOIN jellyfin_catalog_snapshots s ON s.id = i.snapshot_id AND s.active = 1
    WHERE jellyfin_catalog_fts MATCH (SELECT expr FROM search_term)
)";
