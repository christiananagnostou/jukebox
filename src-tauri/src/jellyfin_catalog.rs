//! SQLite snapshots of authorized music metadata, independent of Jellyfin's search API.
use super::{JellyfinError, MusicItem, MusicPage, MusicQuery};
use crate::library::{fts_expression, LibraryState};
use sqlx::{QueryBuilder, Sqlite, SqlitePool};
use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};
use tokio::sync::Mutex;

pub(super) const METADATA_VERSION: i64 = 2;

#[derive(Default)]
pub(super) struct PlaylistSearch {
    pub matches: HashMap<String, String>,
    pub missing: Vec<String>,
}

#[derive(Clone)]
pub(super) struct Catalog {
    pool: SqlitePool,
    library: Arc<LibraryState>,
    pub sync: Arc<Mutex<()>>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, sqlx::FromRow)]
pub(super) struct Snapshot {
    pub id: i64,
    pub refreshed_at: i64,
    pub metadata_version: i64,
}

pub(super) struct IndexedItem {
    pub item: MusicItem,
    pub disc_number: u32,
}

#[derive(Clone, Copy)]
pub(super) struct Scope<'a> {
    pub source: &'a str,
    pub album: Option<&'a str>,
    pub artist: Option<&'a str>,
}

fn storage_error(_: sqlx::Error) -> JellyfinError {
    JellyfinError::new(
        "catalog_storage",
        "Jukebox could not access the Jellyfin music index.",
    )
}

impl Catalog {
    pub fn new(library: LibraryState) -> Self {
        Self {
            pool: library.pool(),
            library: Arc::new(library),
            sync: Arc::default(),
        }
    }

    pub async fn ensure_initialized(&self) -> Result<(), JellyfinError> {
        self.library.ensure_initialized().await.map_err(|_| {
            JellyfinError::new(
                "catalog_storage",
                "Jukebox could not initialize the music library.",
            )
        })
    }

    pub(super) async fn install_id(&self, candidate: &str) -> Result<String, JellyfinError> {
        self.ensure_initialized().await?;
        sqlx::query("INSERT INTO desktop_device(id,jellyfin_device_id) VALUES(1,?) ON CONFLICT(id) DO NOTHING")
            .bind(candidate).execute(&self.pool).await.map_err(storage_error)?;
        sqlx::query_scalar("SELECT jellyfin_device_id FROM desktop_device WHERE id=1")
            .fetch_one(&self.pool)
            .await
            .map_err(storage_error)
    }

    pub async fn snapshot(&self, source: &str) -> Result<Option<Snapshot>, JellyfinError> {
        self.ensure_initialized().await?;
        sqlx::query_as(
            "SELECT id, refreshed_at, metadata_version FROM jellyfin_catalog_snapshots
             WHERE source_id = ? AND active = 1",
        )
        .bind(source)
        .fetch_optional(&self.pool)
        .await
        .map_err(storage_error)
    }

    pub async fn playlist_search(
        &self,
        sources: &[&str],
        ids: &HashSet<&str>,
        q: &str,
    ) -> Result<PlaylistSearch, JellyfinError> {
        if ids.is_empty() {
            return Ok(PlaylistSearch::default());
        }
        self.ensure_initialized().await?;
        let rows: Vec<(String, Option<String>)> = sqlx::query_as(
            "WITH roots AS MATERIALIZED (
               SELECT id, source_id FROM jellyfin_catalog_snapshots
               WHERE active = 1 AND source_id IN (SELECT value FROM json_each(?3))
             ), wanted(raw) AS MATERIALIZED (SELECT value FROM json_each(?2)),
             hits AS (
               SELECT substr(i.item_id, length(s.source_id) + 2) AS raw, i.item_id
               FROM jellyfin_catalog_fts
               CROSS JOIN jellyfin_catalog_documents d ON d.rowid = jellyfin_catalog_fts.rowid
               CROSS JOIN jellyfin_catalog_items i ON i.rowid = d.item_rowid
               JOIN roots s ON s.id = i.snapshot_id
               WHERE jellyfin_catalog_fts MATCH ?1 AND d.artist_id IS NULL AND i.kind = 'tracks'
             )
             SELECT raw, MIN(item_id) FROM hits WHERE raw IN (SELECT raw FROM wanted) GROUP BY raw
             UNION ALL
             SELECT w.raw, NULL FROM wanted w WHERE NOT EXISTS (
               SELECT 1 FROM roots s CROSS JOIN jellyfin_catalog_items i
               WHERE i.snapshot_id = s.id AND i.item_id = s.source_id || '_' || w.raw AND i.kind = 'tracks'
             )",
        ).bind(fts_expression(q).unwrap_or_else(|| "\"\"".into()))
         .bind(serde_json::json!(ids).to_string()).bind(serde_json::json!(sources).to_string())
         .fetch_all(&self.pool).await.map_err(storage_error)?;
        let mut result = PlaylistSearch::default();
        for (raw, id) in rows {
            if let Some(id) = id {
                result.matches.insert(raw, id);
            } else {
                result.missing.push(raw);
            }
        }
        Ok(result)
    }

    pub async fn playlist_tracks(
        &self,
        sources: &[&str],
        ids: &HashSet<&str>,
        with_metadata: bool,
    ) -> Result<HashMap<String, super::playlists::ResolvedTrack>, JellyfinError> {
        self.ensure_initialized().await?;
        let rows: Vec<(String, String, Option<String>)> = sqlx::query_as(
            "SELECT wanted.value, i.item_id, CASE WHEN ? THEN i.metadata END
             FROM jellyfin_catalog_snapshots AS s
             CROSS JOIN json_each(?) AS wanted CROSS JOIN jellyfin_catalog_items AS i
             WHERE s.active = 1 AND s.source_id IN (SELECT value FROM json_each(?))
               AND i.snapshot_id = s.id AND i.item_id = s.source_id || '_' || wanted.value
               AND i.kind = 'tracks' ORDER BY s.source_id",
        )
        .bind(with_metadata)
        .bind(serde_json::to_string(ids).map_err(|_| JellyfinError::invalid())?)
        .bind(serde_json::to_string(sources).map_err(|_| JellyfinError::invalid())?)
        .fetch_all(&self.pool)
        .await
        .map_err(storage_error)?;
        rows.into_iter()
            .map(|(raw, id, data)| {
                Ok((
                    raw,
                    super::playlists::ResolvedTrack {
                        id,
                        song: data.map(|json| decode_item(&json)).transpose()?,
                    },
                ))
            })
            .collect()
    }

    pub async fn begin(&self, source: &str) -> Result<i64, JellyfinError> {
        self.ensure_initialized().await?;
        sqlx::query_scalar(
            "INSERT INTO jellyfin_catalog_snapshots (source_id) VALUES (?) RETURNING id",
        )
        .bind(source)
        .fetch_one(&self.pool)
        .await
        .map_err(storage_error)
    }

    pub async fn stage(&self, snapshot: i64, page: &[IndexedItem]) -> Result<(), JellyfinError> {
        if page.is_empty() {
            return Ok(());
        }
        let metadata = page
            .iter()
            .map(|entry| serde_json::to_string(&entry.item).map_err(|_| JellyfinError::invalid()))
            .collect::<Result<Vec<_>, _>>()?;
        let mut transaction = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(storage_error)?;
        let staging: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM jellyfin_catalog_snapshots WHERE id = ? AND refreshed_at IS NULL)",
        )
        .bind(snapshot)
        .fetch_one(&mut *transaction)
        .await
        .map_err(storage_error)?;
        if !staging {
            return Err(JellyfinError::invalid());
        }
        let album_ids = page
            .iter()
            .filter_map(|entry| entry.item.album_id.as_deref())
            .collect::<HashSet<_>>();
        let mut albums = HashMap::<String, String>::new();
        if !album_ids.is_empty() {
            let mut lookup = QueryBuilder::<Sqlite>::new(
                "SELECT item_id, title FROM jellyfin_catalog_items
                 WHERE kind = 'albums' AND snapshot_id = ",
            );
            lookup.push_bind(snapshot).push(" AND item_id IN (");
            let mut ids = lookup.separated(", ");
            for id in album_ids {
                ids.push_bind(id);
            }
            ids.push_unseparated(")");
            albums = lookup
                .build_query_as()
                .fetch_all(&mut *transaction)
                .await
                .map_err(storage_error)?
                .into_iter()
                .collect();
        }
        let mut rows = QueryBuilder::<Sqlite>::new(
            "INSERT INTO jellyfin_catalog_items
             (snapshot_id, item_id, kind, title, album_id, disc_number, track_number, metadata) ",
        );
        rows.push_values(page.iter().zip(&metadata), |mut row, (entry, metadata)| {
            let item = &entry.item;
            row.push_bind(snapshot)
                .push_bind(&item.id)
                .push_bind(&item.kind)
                .push_bind(&item.name)
                .push_bind(item.album_id.as_deref())
                .push_bind(i64::from(entry.disc_number))
                .push_bind(i64::from(item.track_number))
                .push_bind(metadata);
        })
        .push(" RETURNING item_id, rowid");
        let rowids: HashMap<String, i64> = rows
            .build_query_as()
            .fetch_all(&mut *transaction)
            .await
            .map_err(storage_error)?
            .into_iter()
            .collect();
        let mut documents = Vec::with_capacity(page.len() * 2);
        for entry in page {
            let item = &entry.item;
            let rowid = rowids
                .get(&item.id)
                .copied()
                .ok_or_else(JellyfinError::invalid)?;
            let artist_text = if item.artists.is_empty() {
                item.artist.clone()
            } else {
                item.artists
                    .iter()
                    .map(|credit| credit.name.as_str())
                    .collect::<Vec<_>>()
                    .join(" ")
            };
            // Keep both labels searchable when Jellyfin's album and track tags differ.
            let canonical = item
                .album_id
                .as_ref()
                .and_then(|id| albums.get(id).map(String::as_str))
                .filter(|name| !name.is_empty());
            let album = if item.album.is_empty() {
                canonical.unwrap_or_default()
            } else {
                item.album.as_str()
            };
            for album in std::iter::once(album).chain(canonical.filter(|name| *name != album)) {
                documents.push((rowid, None, item, artist_text.clone(), album));
                for credit in &item.artists {
                    // Only a particular credit's own name can make that credit match.
                    documents.push((
                        rowid,
                        Some(credit.id.as_str()),
                        item,
                        credit.name.clone(),
                        album,
                    ));
                }
            }
        }
        for batch in documents.chunks(200) {
            let mut rows = QueryBuilder::<Sqlite>::new(
                "INSERT INTO jellyfin_catalog_documents (item_rowid, artist_id, title, artist, album) ",
            );
            rows.push_values(batch, |mut row, (rowid, artist_id, item, artist, album)| {
                row.push_bind(*rowid)
                    .push_bind(*artist_id)
                    .push_bind(&item.name)
                    .push_bind(artist)
                    .push_bind(*album);
            });
            rows.build()
                .execute(&mut *transaction)
                .await
                .map_err(storage_error)?;
        }
        transaction.commit().await.map_err(storage_error)
    }

    pub async fn publish(&self, source: &str, draft: i64) -> Result<(), JellyfinError> {
        let mut transaction = self.pool.begin().await.map_err(storage_error)?;
        sqlx::query(
            "UPDATE jellyfin_catalog_snapshots SET active = 0 WHERE source_id = ? AND active = 1",
        )
        .bind(source)
        .execute(&mut *transaction)
        .await
        .map_err(storage_error)?;
        let changed = sqlx::query(
            "UPDATE jellyfin_catalog_snapshots SET active = 1, refreshed_at = unixepoch(), metadata_version = ?
             WHERE id = ? AND source_id = ? AND refreshed_at IS NULL",
        )
        .bind(METADATA_VERSION)
        .bind(draft)
        .bind(source)
        .execute(&mut *transaction)
        .await
        .map_err(storage_error)?;
        if changed.rows_affected() != 1 {
            return Err(JellyfinError::invalid());
        }
        transaction.commit().await.map_err(storage_error)
    }

    pub async fn discard_inactive(&self, source: &str) -> Result<(), JellyfinError> {
        // A large cascade can block concurrent reads while SQLite spills dirty pages.
        const CLEANUP_BATCH: u32 = 256;
        loop {
            let deleted = sqlx::query(
                "DELETE FROM jellyfin_catalog_items WHERE rowid IN (
                    SELECT item.rowid FROM jellyfin_catalog_snapshots AS snapshot
                    JOIN jellyfin_catalog_items AS item ON item.snapshot_id = snapshot.id
                    WHERE snapshot.source_id = ? AND snapshot.active = 0 LIMIT ?
                )",
            )
            .bind(source)
            .bind(CLEANUP_BATCH)
            .execute(&self.pool)
            .await
            .map_err(storage_error)?;
            if deleted.rows_affected() < u64::from(CLEANUP_BATCH) {
                break;
            }
        }
        sqlx::query("DELETE FROM jellyfin_catalog_snapshots WHERE source_id = ? AND active = 0")
            .bind(source)
            .execute(&self.pool)
            .await
            .map_err(storage_error)?;
        Ok(())
    }

    pub async fn item(
        &self,
        source: &str,
        item_id: &str,
        kind: &str,
    ) -> Result<Option<MusicItem>, JellyfinError> {
        self.ensure_initialized().await?;
        let metadata: Option<String> = sqlx::query_scalar(
            "SELECT item.metadata FROM jellyfin_catalog_snapshots AS snapshot
             JOIN jellyfin_catalog_items AS item ON item.snapshot_id = snapshot.id
             WHERE snapshot.source_id = ? AND snapshot.active = 1 AND item.item_id = ? AND item.kind = ?",
        )
        .bind(source)
        .bind(item_id)
        .bind(kind)
        .fetch_optional(&self.pool)
        .await
        .map_err(storage_error)?;
        metadata.map(|value| decode_item(&value)).transpose()
    }

    pub async fn page(
        &self,
        scope: Scope<'_>,
        query: &MusicQuery,
    ) -> Result<Option<MusicPage>, JellyfinError> {
        self.ensure_initialized().await?;
        let mut transaction = self.pool.begin().await.map_err(storage_error)?;
        let snapshot: Option<i64> = sqlx::query_scalar(
            "SELECT id FROM jellyfin_catalog_snapshots WHERE source_id = ? AND active = 1",
        )
        .bind(scope.source)
        .fetch_optional(&mut *transaction)
        .await
        .map_err(storage_error)?;
        let Some(snapshot) = snapshot else {
            return Ok(None);
        };
        let mut sql = QueryBuilder::<Sqlite>::new("WITH ");
        let expression = fts_expression(&query.search);
        if let Some(expression) = expression.as_deref() {
            search_candidates(
                &mut sql,
                snapshot,
                &query.kind,
                expression,
                scope.album.is_some(),
            );
        }
        sql.push(
            "matches AS NOT MATERIALIZED (
                    SELECT item.rowid, item.item_id, item.title, item.disc_number, item.track_number
                    FROM jellyfin_catalog_items AS item
                    WHERE item.snapshot_id = ",
        )
        .push_bind(snapshot)
        .push(" AND item.kind = ")
        .push_bind(&query.kind);
        if expression.is_some() {
            sql.push(" AND item.rowid IN (SELECT rowid FROM candidates)");
        }
        if let Some(album) = scope.album {
            sql.push(" AND item.album_id = ").push_bind(album);
        }
        if let Some(artist) = scope.artist {
            sql.push(
                " AND (EXISTS (
                    SELECT 1 FROM jellyfin_catalog_documents AS credit
                    WHERE credit.item_rowid = item.rowid AND credit.artist_id = ",
            )
            .push_bind(artist)
            .push(")");
            if query.kind == "albums" {
                sql.push(
                    " OR EXISTS (SELECT 1 FROM jellyfin_catalog_items AS track
                        JOIN jellyfin_catalog_documents AS credit ON credit.item_rowid = track.rowid
                        WHERE track.snapshot_id = item.snapshot_id AND track.album_id = item.item_id
                        AND credit.artist_id = ",
                )
                .push_bind(artist)
                .push(")");
            }
            sql.push(")");
        }
        let order = if scope.album.is_some() {
            "result.disc_number, result.track_number, result.title COLLATE NOCASE, result.item_id"
        } else if query.descending {
            "result.title COLLATE NOCASE DESC, result.item_id DESC"
        } else {
            "result.title COLLATE NOCASE, result.item_id"
        };
        let count_from = if expression.is_some() && scope.album.is_none() && scope.artist.is_none()
        {
            "candidates"
        } else {
            "matches"
        };
        sql.push("), page AS (SELECT * FROM matches AS result ORDER BY ")
            .push(order)
            .push(" LIMIT ")
            .push_bind(i64::from(query.limit))
            .push(" OFFSET ")
            .push_bind(i64::from(query.offset))
            .push(") SELECT (SELECT COUNT(*) FROM ")
            .push(count_from)
            .push(
                "), item.metadata
                   FROM (SELECT 1) LEFT JOIN page AS result ON TRUE
                   LEFT JOIN jellyfin_catalog_items AS item ON item.rowid = result.rowid
                   ORDER BY ",
            )
            .push(order);
        let rows: Vec<(i64, Option<String>)> = sql
            .build_query_as()
            .fetch_all(&mut *transaction)
            .await
            .map_err(storage_error)?;
        transaction.commit().await.map_err(storage_error)?;
        let total = rows.first().map_or(0, |(total, _)| *total as u64);
        let items = rows
            .into_iter()
            .filter_map(|(_, metadata)| metadata)
            .map(|metadata| decode_item(&metadata))
            .collect::<Result<Vec<_>, _>>()?;
        Ok(Some(MusicPage {
            items,
            total,
            revision: Some(snapshot),
            indexing: false,
        }))
    }
}

fn decode_item(metadata: &str) -> Result<MusicItem, JellyfinError> {
    MusicItem::from_catalog(metadata).map_err(|_| {
        JellyfinError::new(
            "catalog_storage",
            "Jukebox could not read the Jellyfin music index.",
        )
    })
}

fn search_candidates(
    sql: &mut QueryBuilder<Sqlite>,
    snapshot: i64,
    kind: &str,
    expression: &str,
    inside_album: bool,
) {
    sql.push("candidates(rowid) AS MATERIALIZED (");
    if kind != "tracks" {
        sql.push("SELECT target.rowid FROM jellyfin_catalog_items AS target JOIN (");
    }
    let projection = match kind {
        "tracks" => "item.rowid",
        "albums" => "CASE WHEN item.kind = 'albums' THEN item.item_id ELSE item.album_id END",
        _ => "CASE WHEN item.kind = 'artists' THEN item.item_id ELSE document.artist_id END",
    };
    sql.push("SELECT DISTINCT ")
        .push(projection)
        .push(
            " AS hit FROM jellyfin_catalog_fts
           JOIN jellyfin_catalog_documents AS document ON document.rowid = jellyfin_catalog_fts.rowid
           JOIN jellyfin_catalog_items AS item ON item.rowid = document.item_rowid
           WHERE jellyfin_catalog_fts MATCH ",
        )
        .push_bind(if inside_album {
            format!("{{title artist}} : ({expression})")
        } else {
            expression.to_owned()
        })
        .push(" AND item.snapshot_id = ")
        .push_bind(snapshot);
    match kind {
        "tracks" => sql.push(" AND item.kind = 'tracks' AND document.artist_id IS NULL"),
        "albums" => {
            sql.push(" AND item.kind IN ('albums', 'tracks') AND document.artist_id IS NULL")
        }
        _ => sql.push(" AND (item.kind = 'artists' OR document.artist_id IS NOT NULL)"),
    };
    if kind != "tracks" {
        sql.push(") AS matched ON matched.hit = target.item_id WHERE target.snapshot_id = ")
            .push_bind(snapshot)
            .push(" AND target.kind = ")
            .push_bind(kind.to_owned());
    }
    sql.push("), ");
}
