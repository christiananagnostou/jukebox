//! SQLite snapshots of authorized music metadata, independent of Jellyfin's search API.
use super::{JellyfinError, MusicItem, MusicPage, MusicQuery};
use crate::library::fts_expression;
use sqlx::{QueryBuilder, Sqlite, SqlitePool};
use std::{collections::HashMap, sync::Arc};
use tokio::sync::Mutex;

#[derive(Clone)]
pub(super) struct Catalog {
    pool: SqlitePool,
    pub sync: Arc<Mutex<()>>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, sqlx::FromRow)]
pub(super) struct Snapshot {
    pub id: i64,
    pub refreshed_at: i64,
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
    pub fn new(pool: SqlitePool) -> Self {
        Self {
            pool,
            sync: Arc::default(),
        }
    }

    pub async fn snapshot(&self, source: &str) -> Result<Option<Snapshot>, JellyfinError> {
        sqlx::query_as(
            "SELECT id, refreshed_at FROM jellyfin_catalog_snapshots
             WHERE source_id = ? AND active = 1",
        )
        .bind(source)
        .fetch_optional(&self.pool)
        .await
        .map_err(storage_error)
    }

    pub async fn begin(&self, source: &str) -> Result<i64, JellyfinError> {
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
        let mut transaction = self.pool.begin().await.map_err(storage_error)?;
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
            documents.push((rowid, None, item, artist_text));
            for credit in &item.artists {
                // Only a particular credit's own name can make that credit match.
                documents.push((rowid, Some(credit.id.as_str()), item, credit.name.clone()));
            }
        }
        for batch in documents.chunks(200) {
            let mut rows = QueryBuilder::<Sqlite>::new(
                "INSERT INTO jellyfin_catalog_documents (item_rowid, artist_id, title, artist, album) ",
            );
            rows.push_values(batch, |mut row, (rowid, artist_id, item, artist)| {
                row.push_bind(*rowid)
                    .push_bind(*artist_id)
                    .push_bind(&item.name)
                    .push_bind(artist)
                    .push_bind(&item.album);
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
            "UPDATE jellyfin_catalog_snapshots SET active = 1, refreshed_at = unixepoch()
             WHERE id = ? AND source_id = ? AND refreshed_at IS NULL",
        )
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
            "matches AS MATERIALIZED (
                    SELECT item.rowid, item.item_id, item.title, item.disc_number, item.track_number
                    FROM jellyfin_catalog_items AS item
                    WHERE item.snapshot_id = ",
        )
        .push_bind(snapshot)
        .push(" AND item.kind = ")
        .push_bind(&query.kind);
        if expression.is_some() {
            sql.push(" AND item.item_id IN (SELECT id FROM candidates)");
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
        sql.push("), page AS (SELECT * FROM matches AS result ORDER BY ")
            .push(order)
            .push(" LIMIT ")
            .push_bind(i64::from(query.limit))
            .push(" OFFSET ")
            .push_bind(i64::from(query.offset))
            .push(
                ") SELECT (SELECT COUNT(*) FROM matches), item.metadata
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
    serde_json::from_str(metadata).map_err(|_| {
        JellyfinError::new(
            "catalog_storage",
            "Jukebox could not read the Jellyfin music index.",
        )
    })
}

fn search_candidates(
    sql: &mut QueryBuilder<'_, Sqlite>,
    snapshot: i64,
    kind: &str,
    expression: &str,
    inside_album: bool,
) {
    sql.push(
        "hits AS MATERIALIZED (
           SELECT item.item_id, item.kind, item.album_id, document.artist_id
           FROM jellyfin_catalog_fts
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
    .push_bind(snapshot)
    .push("), ");

    // Only an album's title can lift all its tracks. An artist on one track
    // must not make the rest of a compilation match.
    if !inside_album && kind != "albums" {
        sql.push(
            "album_hits AS MATERIALIZED (
               SELECT DISTINCT item.item_id FROM jellyfin_catalog_fts
               JOIN jellyfin_catalog_documents AS document ON document.rowid = jellyfin_catalog_fts.rowid
               JOIN jellyfin_catalog_items AS item ON item.rowid = document.item_rowid
               WHERE item.kind = 'albums' AND document.artist_id IS NULL
               AND jellyfin_catalog_fts MATCH ",
        )
        .push_bind(format!("title : ({expression})"))
        .push(" AND item.snapshot_id = ")
        .push_bind(snapshot)
        .push("), ");
    }

    sql.push("candidates(id) AS (SELECT item_id FROM hits WHERE kind = ")
        .push_bind(kind.to_owned());
    match kind {
        "albums" => {
            sql.push(" UNION SELECT album_id FROM hits WHERE kind = 'tracks'");
        }
        "artists" => {
            sql.push(" UNION SELECT artist_id FROM hits WHERE artist_id IS NOT NULL");
            if !inside_album {
                sql.push(
                    " UNION SELECT credit.artist_id FROM jellyfin_catalog_items AS track
                      JOIN jellyfin_catalog_documents AS credit ON credit.item_rowid = track.rowid
                      WHERE track.kind = 'tracks' AND credit.artist_id IS NOT NULL AND track.snapshot_id = ",
                )
                .push_bind(snapshot)
                .push(" AND track.album_id IN (SELECT item_id FROM album_hits)");
            }
        }
        _ if !inside_album => {
            sql.push(
                " UNION SELECT item_id FROM jellyfin_catalog_items
                  WHERE kind = 'tracks' AND album_id IN (SELECT item_id FROM album_hits) AND snapshot_id = ",
            )
            .push_bind(snapshot);
        }
        _ => {}
    }
    sql.push("), ");
}
