use super::query::{LibraryError, MAX_PAGE_SIZE};
use super::{fts_expression, track_search::TRACK_HITS};
use crate::jellyfin::{JellyfinState, MusicItem};
use crate::music_source::JellyfinItemRef;
use crate::playback::MAX_CONTEXT_TRACKS;
use serde::{Deserialize, Serialize};
use sqlx::{QueryBuilder, Row, Sqlite, SqlitePool};
use std::collections::{HashMap, HashSet};
use std::fmt::Write;
use unicode_normalization::UnicodeNormalization;

const ID_RANDOM_BYTES: usize = 16;
const MAX_BATCH_SIZE: usize = 500;
const MAX_NAME_CHARACTERS: usize = 200;
const MAX_SEARCH_CHARACTERS: usize = 256;
const MAX_SOURCE_SELECTION: usize = 500;
const LOCAL_SOURCE: &str = "local";
const MAX_OFFSET: u32 = 100_000;
const MAX_PLAYLIST_ENTRIES: i64 = 100_000;
const MAX_SONG_ID_BYTES: usize = 128;
const MAX_SNAPSHOT_CHARACTERS: usize = 1024;
const PLAYLIST_ID_PREFIX: &str = "playlist_";
const ENTRY_ID_PREFIX: &str = "entry_";

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct PlaylistQuery {
    pub limit: u32,
    pub offset: u32,
    pub q: String,
    pub source_ids: Option<Vec<String>>,
    pub jellyfin_sources: Vec<String>,
}

impl Default for PlaylistQuery {
    fn default() -> Self {
        Self {
            limit: 50,
            offset: 0,
            q: String::new(),
            source_ids: None,
            jellyfin_sources: Vec::new(),
        }
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct PlaylistEntryQuery {
    pub limit: u32,
    pub offset: u32,
    pub q: String,
    pub jellyfin_sources: Vec<String>,
}

impl Default for PlaylistEntryQuery {
    fn default() -> Self {
        Self {
            limit: 100,
            offset: 0,
            q: String::new(),
            jellyfin_sources: Vec::new(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaylistSummary {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub matching_tracks: Option<i64>,
    pub created_at: String,
    pub entry_count: i64,
    pub id: String,
    pub kind: String,
    pub name: String,
    pub updated_at: String,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaylistEntry {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub track_number: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub date: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub date_added: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sample_rate: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub favor_rating: Option<i64>,
    pub duration: String,
    pub added_at: String,
    pub album: String,
    pub artist: String,
    pub availability: String,
    pub id: String,
    pub playlist_id: String,
    pub position: i64,
    pub song_id: String,
    pub source_id: String,
    pub title: String,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaylistPage {
    pub items: Vec<PlaylistSummary>,
    pub total: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metadata: Option<super::collections::BuiltInMatches>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaylistEntryPage {
    pub items: Vec<PlaylistEntry>,
    pub total: i64,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaylistMutation {
    pub affected: u32,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaylistPlayback {
    pub entry_ids: Vec<String>,
    pub track_ids: Vec<String>,
    pub index: usize,
    pub limited: bool,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum PlaylistMoveDirection {
    Up,
    Down,
}

fn normalize_page(limit: u32, offset: u32) -> Result<(u32, u32), LibraryError> {
    if limit == 0 {
        return Err(LibraryError::invalid_query(
            "Playlist page size must be at least one.",
        ));
    }
    if offset > MAX_OFFSET {
        return Err(LibraryError::invalid_query(
            "Playlist page offset is too large.",
        ));
    }
    Ok((limit.min(MAX_PAGE_SIZE), offset))
}

pub(crate) struct NormalizedName {
    pub(crate) display: String,
    pub(crate) key: String,
}

pub(crate) fn normalize_name(name: &str) -> Result<NormalizedName, LibraryError> {
    let name = name.trim();
    if name.is_empty()
        || name.chars().count() > MAX_NAME_CHARACTERS
        || name.chars().any(char::is_control)
    {
        return Err(LibraryError::invalid_query(
            "Playlist names must be present, bounded, and contain no control characters.",
        ));
    }
    let key = name.nfkc().flat_map(char::to_lowercase).collect::<String>();
    if key.chars().count() > MAX_NAME_CHARACTERS * 2 {
        return Err(LibraryError::invalid_query(
            "Playlist names must be present, bounded, and contain no control characters.",
        ));
    }
    Ok(NormalizedName {
        display: name.to_owned(),
        key,
    })
}

fn bounded_snapshot(value: String) -> String {
    value.chars().take(MAX_SNAPSHOT_CHARACTERS).collect()
}

pub(crate) fn generated_playlist_id() -> Result<String, LibraryError> {
    generated_id(PLAYLIST_ID_PREFIX)
}

fn generated_id(prefix: &str) -> Result<String, LibraryError> {
    let mut bytes = [0_u8; ID_RANDOM_BYTES];
    getrandom::fill(&mut bytes).map_err(|_| LibraryError::database())?;
    let mut id = String::with_capacity(prefix.len() + ID_RANDOM_BYTES * 2);
    id.push_str(prefix);
    for byte in bytes {
        write!(&mut id, "{byte:02x}").map_err(|_| LibraryError::database())?;
    }
    Ok(id)
}

fn valid_generated_id(id: &str, prefix: &str) -> bool {
    id.len() == prefix.len() + ID_RANDOM_BYTES * 2
        && id.starts_with(prefix)
        && id[prefix.len()..]
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit())
}

pub(crate) fn validate_playlist_id(id: &str) -> Result<(), LibraryError> {
    if valid_generated_id(id, PLAYLIST_ID_PREFIX) {
        Ok(())
    } else {
        Err(LibraryError::invalid_query(
            "Playlist identifiers must be opaque and bounded.",
        ))
    }
}

fn validate_song_ids(song_ids: &[String]) -> Result<(), LibraryError> {
    if song_ids.is_empty()
        || song_ids.len() > MAX_BATCH_SIZE
        || song_ids.iter().any(|id| {
            JellyfinItemRef::parse(id).is_none()
                && (id.is_empty()
                    || id.len() > MAX_SONG_ID_BYTES
                    || !id
                        .bytes()
                        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_')))
        })
    {
        return Err(LibraryError::invalid_query(
            "Playlist track batches must contain bounded opaque identifiers.",
        ));
    }
    Ok(())
}

fn validate_import_song_ids(song_ids: &[String]) -> Result<(), LibraryError> {
    if song_ids.is_empty()
        || song_ids.len() > MAX_PLAYLIST_ENTRIES as usize
        || song_ids.iter().any(|id| {
            id.is_empty()
                || id.len() > MAX_SONG_ID_BYTES
                || !id
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
        })
    {
        return Err(LibraryError::invalid_query(
            "Imported playlists require between one and 100,000 valid track identifiers.",
        ));
    }
    Ok(())
}

fn validate_entry_ids(entry_ids: &[String]) -> Result<(), LibraryError> {
    if entry_ids.is_empty()
        || entry_ids.len() > MAX_BATCH_SIZE
        || entry_ids
            .iter()
            .any(|id| !valid_generated_id(id, ENTRY_ID_PREFIX))
    {
        return Err(LibraryError::invalid_query(
            "Playlist entry batches must contain bounded opaque identifiers.",
        ));
    }
    Ok(())
}

fn ensure_playlist_capacity(existing: i64, additions: usize) -> Result<(), LibraryError> {
    if !(0..=MAX_PLAYLIST_ENTRIES).contains(&existing)
        || existing.saturating_add(additions as i64) > MAX_PLAYLIST_ENTRIES
    {
        return Err(LibraryError::invalid_query(
            "A playlist can contain at most 100,000 entries.",
        ));
    }
    Ok(())
}

pub(crate) fn playlist_conflict(error: sqlx::Error) -> LibraryError {
    if error.as_database_error().is_some_and(|database| {
        database.is_unique_violation()
            && (database.message().contains("playlists.name_key")
                || database
                    .constraint()
                    .is_some_and(|constraint| constraint.contains("name_key")))
    }) {
        LibraryError::playlist_name_conflict()
    } else {
        LibraryError::database()
    }
}

fn summary_from_row(row: &sqlx::sqlite::SqliteRow) -> Result<PlaylistSummary, LibraryError> {
    Ok(PlaylistSummary {
        matching_tracks: row.try_get("matching_tracks").unwrap_or(None),
        created_at: row
            .try_get("created_at")
            .map_err(|_| LibraryError::database())?,
        entry_count: row
            .try_get("entry_count")
            .map_err(|_| LibraryError::database())?,
        id: row.try_get("id").map_err(|_| LibraryError::database())?,
        kind: row.try_get("kind").map_err(|_| LibraryError::database())?,
        name: row.try_get("name").map_err(|_| LibraryError::database())?,
        updated_at: row
            .try_get("updated_at")
            .map_err(|_| LibraryError::database())?,
    })
}

fn entry_from_row(row: &sqlx::sqlite::SqliteRow) -> Result<PlaylistEntry, LibraryError> {
    Ok(PlaylistEntry {
        track_number: row
            .try_get("trackNumber")
            .map_err(|_| LibraryError::database())?,
        date: row.try_get("date").map_err(|_| LibraryError::database())?,
        date_added: row
            .try_get("dateAdded")
            .map_err(|_| LibraryError::database())?,
        sample_rate: row
            .try_get("sampleRate")
            .map_err(|_| LibraryError::database())?,
        favor_rating: row
            .try_get("favorRating")
            .map_err(|_| LibraryError::database())?,
        duration: row
            .try_get("duration")
            .map_err(|_| LibraryError::database())?,
        added_at: row
            .try_get("added_at")
            .map_err(|_| LibraryError::database())?,
        album: row.try_get("album").map_err(|_| LibraryError::database())?,
        artist: row
            .try_get("artist")
            .map_err(|_| LibraryError::database())?,
        availability: row
            .try_get("availability")
            .map_err(|_| LibraryError::database())?,
        id: row.try_get("id").map_err(|_| LibraryError::database())?,
        playlist_id: row
            .try_get("playlist_id")
            .map_err(|_| LibraryError::database())?,
        position: row
            .try_get("position")
            .map_err(|_| LibraryError::database())?,
        song_id: row
            .try_get("song_id")
            .map_err(|_| LibraryError::database())?,
        source_id: row
            .try_get("source_id")
            .map_err(|_| LibraryError::database())?,
        title: row.try_get("title").map_err(|_| LibraryError::database())?,
    })
}

pub(crate) async fn summary_by_id(
    executor: impl sqlx::Executor<'_, Database = Sqlite>,
    playlist_id: &str,
) -> Result<PlaylistSummary, LibraryError> {
    let row = sqlx::query(
        "SELECT playlists.id, playlists.name, playlists.kind, playlists.created_at,
                playlists.updated_at, COUNT(playlist_entries.id) AS entry_count
         FROM playlists
         LEFT JOIN playlist_entries ON playlist_entries.playlist_id = playlists.id
         WHERE playlists.id = ?
         GROUP BY playlists.id",
    )
    .bind(playlist_id)
    .fetch_optional(executor)
    .await
    .map_err(|_| LibraryError::database())?
    .ok_or_else(LibraryError::playlist_not_found)?;
    summary_from_row(&row)
}

pub(crate) async fn create_playlist(
    pool: &SqlitePool,
    name: String,
) -> Result<PlaylistSummary, LibraryError> {
    let name = normalize_name(&name)?;
    let id = generated_playlist_id()?;
    sqlx::query("INSERT INTO playlists (id, name, name_key, kind) VALUES (?, ?, ?, 'manual')")
        .bind(&id)
        .bind(name.display)
        .bind(name.key)
        .execute(pool)
        .await
        .map_err(playlist_conflict)?;
    summary_by_id(pool, &id).await
}

fn playlist_search(q: &str, sources: &[String]) -> QueryBuilder<'static, Sqlite> {
    let mut sql = QueryBuilder::new("");
    if q.is_empty() {
        return sql;
    }
    sql.push("WITH search_term(expr) AS (VALUES (")
        .push_bind(fts_expression(q).unwrap_or_else(|| "\"\"".into()))
        .push(")), ").push(TRACK_HITS).push(", matching_entries AS (
          SELECT e.rowid AS entry_row, e.playlist_id FROM playlist_entries e
          WHERE e.source_id IN (SELECT value FROM json_each(")
        .push_bind(serde_json::json!(sources).to_string())
        .push(")) AND (e.song_id IN (SELECT id FROM track_hits) OR (
              e.rowid IN (SELECT rowid FROM playlist_snapshot_fts
                          WHERE playlist_snapshot_fts MATCH (SELECT expr FROM search_term))
              AND NOT EXISTS (SELECT 1 FROM songs WHERE id = e.song_id)
              AND NOT EXISTS (SELECT 1 FROM jellyfin_catalog_snapshots s JOIN jellyfin_catalog_items i
                              ON i.snapshot_id = s.id AND i.item_id = e.song_id
                              WHERE s.source_id = e.source_id AND s.active = 1)))) ");
    sql
}

fn playlist_discovery(q: &str, sources: &[String], smart: &str) -> QueryBuilder<'static, Sqlite> {
    let mut sql = playlist_search(q, sources);
    if !q.is_empty() {
        sql.push(", matching_playlists AS (SELECT playlist_id, COUNT(*) AS n FROM matching_entries GROUP BY playlist_id
            UNION ALL SELECT key, value FROM json_each(").push_bind(smart.to_owned()).push(")) ");
    }
    sql
}

fn playlist_filter(builder: &mut QueryBuilder<'_, Sqlite>, q: &str, sources: Option<&[String]>) {
    builder.push(" WHERE 1 = 1");
    if !q.is_empty() {
        builder
            .push(" AND (instr(playlists.name_key, ")
            .push_bind(q.to_owned())
            .push(") > 0 OR playlists.id IN (SELECT playlist_id FROM matching_playlists))");
    }
    if let Some(sources) = sources {
        builder.push(
            " AND ((playlists.kind = 'manual' AND NOT EXISTS (
                       SELECT 1 FROM playlist_entries WHERE playlist_id = playlists.id
                    ))",
        );
        if sources.iter().any(|id| id == LOCAL_SOURCE) {
            builder.push(" OR playlists.kind = 'smart'");
        }
        if !sources.is_empty() {
            builder.push(
                " OR EXISTS (
                SELECT 1 FROM playlist_entries
                WHERE playlist_id = playlists.id AND source_id IN (",
            );
            let mut ids = builder.separated(", ");
            for source in sources {
                ids.push_bind(source.to_owned());
            }
            ids.push_unseparated("))");
        }
        builder.push(")");
    }
}

pub(crate) async fn list_playlists(
    pool: &SqlitePool,
    query: PlaylistQuery,
) -> Result<PlaylistPage, LibraryError> {
    let (limit, offset) = normalize_page(query.limit, query.offset)?;
    let q = query
        .q
        .trim()
        .nfkc()
        .flat_map(char::to_lowercase)
        .collect::<String>();
    let sources = query.source_ids.as_deref();
    if q.chars().count() > MAX_SEARCH_CHARACTERS
        || query.jellyfin_sources.len() > MAX_SOURCE_SELECTION
        || query.jellyfin_sources.iter().any(|id| id.len() > 100)
        || sources.is_some_and(|ids| {
            ids.len() > MAX_SOURCE_SELECTION || ids.iter().any(|id| id.len() > 100)
        })
    {
        return Err(LibraryError::invalid_query(
            "The playlist filter is too large.",
        ));
    }
    let mut transaction = pool.begin().await.map_err(|_| LibraryError::database())?;
    let mut search_sources = query.jellyfin_sources;
    search_sources.push(LOCAL_SOURCE.into());
    if let Some(selected) = sources {
        search_sources.retain(|id| selected.contains(id));
    }
    let smart = if !q.is_empty() && search_sources.iter().any(|s| s == LOCAL_SOURCE) {
        serde_json::json!(super::smart_playlists::smart_search_counts(&mut transaction, &q).await?)
            .to_string()
    } else {
        "{}".into()
    };
    let mut count = playlist_discovery(&q, &search_sources, &smart);
    count.push("SELECT COUNT(*) FROM playlists");
    playlist_filter(&mut count, &q, sources);
    let total = count
        .build_query_scalar()
        .fetch_one(&mut *transaction)
        .await
        .map_err(|_| LibraryError::database())?;

    let mut rows = playlist_discovery(&q, &search_sources, &smart);
    rows.push("SELECT ");
    if !q.is_empty() {
        rows.push("(SELECT n FROM matching_playlists WHERE playlist_id = playlists.id) AS matching_tracks, ");
    }
    rows.push(
        "playlists.id, playlists.name, playlists.kind, playlists.created_at,
                playlists.updated_at, (SELECT COUNT(*) FROM playlist_entries
                  WHERE playlist_id = playlists.id) AS entry_count
         FROM playlists",
    );
    playlist_filter(&mut rows, &q, sources);
    rows.push(
        " ORDER BY playlists.updated_at DESC, playlists.name COLLATE NOCASE,
                  playlists.name COLLATE BINARY, playlists.id LIMIT ",
    )
    .push_bind(i64::from(limit))
    .push(" OFFSET ")
    .push_bind(i64::from(offset));
    let rows = rows
        .build()
        .fetch_all(&mut *transaction)
        .await
        .map_err(|_| LibraryError::database())?;
    let metadata = if offset == 0 && !q.is_empty() {
        Some(super::collections::built_in_matches(&mut transaction, &q, &search_sources).await?)
    } else {
        None
    };
    transaction
        .commit()
        .await
        .map_err(|_| LibraryError::database())?;
    Ok(PlaylistPage {
        metadata,
        items: rows
            .iter()
            .map(summary_from_row)
            .collect::<Result<Vec<_>, _>>()?,
        total,
    })
}

pub(crate) async fn rename_playlist(
    pool: &SqlitePool,
    playlist_id: String,
    name: String,
) -> Result<PlaylistSummary, LibraryError> {
    validate_playlist_id(&playlist_id)?;
    let name = normalize_name(&name)?;
    let result = sqlx::query(
        "UPDATE playlists
         SET name = ?, name_key = ?, updated_at = STRFTIME('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE id = ? AND kind = 'manual'",
    )
    .bind(name.display)
    .bind(name.key)
    .bind(&playlist_id)
    .execute(pool)
    .await
    .map_err(playlist_conflict)?;
    if result.rows_affected() != 1 {
        return Err(LibraryError::playlist_not_found());
    }
    summary_by_id(pool, &playlist_id).await
}

pub(crate) async fn delete_playlist(
    pool: &SqlitePool,
    playlist_id: String,
) -> Result<PlaylistMutation, LibraryError> {
    validate_playlist_id(&playlist_id)?;
    let result = sqlx::query("DELETE FROM playlists WHERE id = ? AND kind = 'manual'")
        .bind(playlist_id)
        .execute(pool)
        .await
        .map_err(|_| LibraryError::database())?;
    if result.rows_affected() != 1 {
        return Err(LibraryError::playlist_not_found());
    }
    Ok(PlaylistMutation { affected: 1 })
}

pub(crate) async fn duplicate_playlist(
    pool: &SqlitePool,
    playlist_id: String,
    name: String,
) -> Result<PlaylistSummary, LibraryError> {
    validate_playlist_id(&playlist_id)?;
    let name = normalize_name(&name)?;
    let duplicated_id = generated_playlist_id()?;
    let mut transaction = pool.begin().await.map_err(|_| LibraryError::database())?;
    ensure_playlist(&mut *transaction, &playlist_id).await?;
    let entry_count: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM playlist_entries WHERE playlist_id = ?")
            .bind(&playlist_id)
            .fetch_one(&mut *transaction)
            .await
            .map_err(|_| LibraryError::database())?;
    ensure_playlist_capacity(entry_count, 0)?;

    sqlx::query("INSERT INTO playlists (id, name, name_key, kind) VALUES (?, ?, ?, 'manual')")
        .bind(&duplicated_id)
        .bind(name.display)
        .bind(name.key)
        .execute(&mut *transaction)
        .await
        .map_err(playlist_conflict)?;

    let mut after_position = -1_i64;
    loop {
        let rows = sqlx::query_as::<_, (String, i64, String, String, String, String, String)>(
            "SELECT song_id, position, title_snapshot, artist_snapshot, album_snapshot, added_at, source_id
             FROM playlist_entries
             WHERE playlist_id = ? AND position > ?
             ORDER BY position, id
             LIMIT ?",
        )
        .bind(&playlist_id)
        .bind(after_position)
        .bind(MAX_BATCH_SIZE as i64)
        .fetch_all(&mut *transaction)
        .await
        .map_err(|_| LibraryError::database())?;
        if rows.is_empty() {
            break;
        }
        after_position = rows.last().map(|row| row.1).unwrap_or(after_position);
        let copies = rows
            .into_iter()
            .map(|row| generated_id(ENTRY_ID_PREFIX).map(|entry_id| (entry_id, row)))
            .collect::<Result<Vec<_>, _>>()?;
        let mut insert = QueryBuilder::<Sqlite>::new(
            "INSERT INTO playlist_entries (
               id, playlist_id, song_id, position, title_snapshot, artist_snapshot,
               album_snapshot, added_at, source_id
             ) ",
        );
        insert.push_values(
            copies,
            |mut values, (entry_id, (song_id, position, title, artist, album, added_at, source_id))| {
                values
                    .push_bind(entry_id)
                    .push_bind(&duplicated_id)
                    .push_bind(song_id)
                    .push_bind(position)
                    .push_bind(title)
                    .push_bind(artist)
                    .push_bind(album)
                    .push_bind(added_at)
                    .push_bind(source_id);
            },
        );
        insert
            .build()
            .execute(&mut *transaction)
            .await
            .map_err(|_| LibraryError::database())?;
    }

    let duplicated = summary_by_id(&mut *transaction, &duplicated_id).await?;
    transaction
        .commit()
        .await
        .map_err(|_| LibraryError::database())?;
    Ok(duplicated)
}

async fn ensure_playlist(
    executor: impl sqlx::Executor<'_, Database = Sqlite>,
    playlist_id: &str,
) -> Result<(), LibraryError> {
    let exists: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM playlists WHERE id = ? AND kind = 'manual'")
            .bind(playlist_id)
            .fetch_one(executor)
            .await
            .map_err(|_| LibraryError::database())?;
    if exists == 1 {
        Ok(())
    } else {
        Err(LibraryError::playlist_not_found())
    }
}

struct TrackSnapshot {
    source_id: String,
    title: String,
    artist: String,
    album: String,
}

impl TrackSnapshot {
    fn jellyfin(source_id: String, track: MusicItem) -> Self {
        Self {
            source_id,
            title: bounded_snapshot(track.name),
            artist: bounded_snapshot(track.artist),
            album: bounded_snapshot(track.album),
        }
    }
}

async fn load_playlist_snapshots(
    transaction: &mut sqlx::Transaction<'_, Sqlite>,
    song_ids: &HashSet<String>,
    available_only: bool,
) -> Result<HashMap<String, TrackSnapshot>, LibraryError> {
    let mut snapshots = HashMap::with_capacity(song_ids.len());
    for chunk in song_ids.iter().collect::<Vec<_>>().chunks(MAX_BATCH_SIZE) {
        let mut query =
            QueryBuilder::<Sqlite>::new("SELECT id, title, artist, album FROM songs WHERE ");
        if available_only {
            query.push("availability = 'available' AND ");
        }
        query.push("id IN (");
        let mut separated = query.separated(", ");
        for song_id in chunk {
            separated.push_bind((*song_id).clone());
        }
        separated.push_unseparated(")");
        for row in query
            .build()
            .fetch_all(&mut **transaction)
            .await
            .map_err(|_| LibraryError::database())?
        {
            let song_id: String = row.try_get("id").map_err(|_| LibraryError::database())?;
            snapshots.insert(
                song_id,
                TrackSnapshot {
                    source_id: LOCAL_SOURCE.to_owned(),
                    title: bounded_snapshot(
                        row.try_get::<String, _>("title")
                            .map_err(|_| LibraryError::database())?,
                    ),
                    artist: bounded_snapshot(
                        row.try_get::<String, _>("artist")
                            .map_err(|_| LibraryError::database())?,
                    ),
                    album: bounded_snapshot(
                        row.try_get::<String, _>("album")
                            .map_err(|_| LibraryError::database())?,
                    ),
                },
            );
        }
    }
    Ok(snapshots)
}

async fn insert_playlist_rows(
    transaction: &mut sqlx::Transaction<'_, Sqlite>,
    playlist_id: &str,
    start: i64,
    song_ids: &[String],
    snapshots: &HashMap<String, TrackSnapshot>,
) -> Result<(), LibraryError> {
    for (chunk_index, chunk) in song_ids.chunks(MAX_BATCH_SIZE).enumerate() {
        let mut rows = Vec::with_capacity(chunk.len());
        for (offset, song_id) in chunk.iter().enumerate() {
            let snapshot = snapshots.get(song_id).ok_or_else(LibraryError::database)?;
            rows.push((
                generated_id(ENTRY_ID_PREFIX)?,
                song_id.clone(),
                start + (chunk_index * MAX_BATCH_SIZE + offset) as i64,
                snapshot,
            ));
        }
        let mut insert = QueryBuilder::<Sqlite>::new(
            "INSERT INTO playlist_entries (
               id, playlist_id, song_id, position, title_snapshot, artist_snapshot, album_snapshot, source_id
             ) ",
        );
        insert.push_values(rows, |mut values, (id, song_id, position, snapshot)| {
            values
                .push_bind(id)
                .push_bind(playlist_id)
                .push_bind(song_id)
                .push_bind(position)
                .push_bind(&snapshot.title)
                .push_bind(&snapshot.artist)
                .push_bind(&snapshot.album)
                .push_bind(&snapshot.source_id);
        });
        insert
            .build()
            .execute(&mut **transaction)
            .await
            .map_err(|_| LibraryError::database())?;
    }
    Ok(())
}

pub(crate) async fn add_playlist_entries(
    pool: &SqlitePool,
    playlist_id: String,
    song_ids: Vec<String>,
    jellyfin: &JellyfinState,
) -> Result<PlaylistMutation, LibraryError> {
    validate_playlist_id(&playlist_id)?;
    validate_song_ids(&song_ids)?;
    let unique: HashSet<_> = song_ids.iter().cloned().collect();
    let (remote, local): (Vec<_>, Vec<_>) = unique
        .into_iter()
        .partition(|id| JellyfinItemRef::parse(id).is_some());

    // Provider I/O occurs before beginning the SQLite write transaction.
    let mut snapshots = jellyfin
        .playlist_tracks(&remote)
        .await?
        .into_iter()
        .map(|(id, (source_id, track))| (id, TrackSnapshot::jellyfin(source_id, track)))
        .collect::<HashMap<_, _>>();
    if snapshots.len() != remote.len() {
        return Err(LibraryError::invalid_query(
            "One or more Jellyfin tracks are no longer available.",
        ));
    }
    append_playlist_entries(
        pool,
        &playlist_id,
        &song_ids,
        &local.into_iter().collect(),
        &mut snapshots,
    )
    .await
}

async fn append_playlist_entries(
    pool: &SqlitePool,
    playlist_id: &str,
    song_ids: &[String],
    local_ids: &HashSet<String>,
    snapshots: &mut HashMap<String, TrackSnapshot>,
) -> Result<PlaylistMutation, LibraryError> {
    let mut transaction = pool.begin().await.map_err(|_| LibraryError::database())?;
    ensure_playlist(&mut *transaction, playlist_id).await?;
    let existing_count: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM playlist_entries WHERE playlist_id = ?")
            .bind(playlist_id)
            .fetch_one(&mut *transaction)
            .await
            .map_err(|_| LibraryError::database())?;
    ensure_playlist_capacity(existing_count, song_ids.len())?;
    let local_snapshots = load_playlist_snapshots(&mut transaction, local_ids, false).await?;
    if local_snapshots.len() != local_ids.len() {
        return Err(LibraryError::invalid_query(
            "Every playlist track must exist in the catalog when it is added.",
        ));
    }

    snapshots.extend(local_snapshots);
    let start: i64 = sqlx::query_scalar(
        "SELECT COALESCE(MAX(position) + 1, 0) FROM playlist_entries WHERE playlist_id = ?",
    )
    .bind(playlist_id)
    .fetch_one(&mut *transaction)
    .await
    .map_err(|_| LibraryError::database())?;
    insert_playlist_rows(&mut transaction, playlist_id, start, song_ids, snapshots).await?;
    sqlx::query(
        "UPDATE playlists SET updated_at = STRFTIME('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE id = ?",
    )
    .bind(playlist_id)
    .execute(&mut *transaction)
    .await
    .map_err(|_| LibraryError::database())?;
    transaction
        .commit()
        .await
        .map_err(|_| LibraryError::database())?;
    Ok(PlaylistMutation {
        affected: song_ids.len() as u32,
    })
}

pub(crate) async fn create_imported_playlist(
    pool: &SqlitePool,
    name: String,
    song_ids: Vec<String>,
) -> Result<PlaylistSummary, LibraryError> {
    validate_import_song_ids(&song_ids)?;
    let name = normalize_name(&name)?;
    let unique_song_ids = song_ids.iter().cloned().collect::<HashSet<_>>();
    let mut transaction = pool.begin().await.map_err(|_| LibraryError::database())?;
    let snapshots = load_playlist_snapshots(&mut transaction, &unique_song_ids, true).await?;
    if snapshots.len() != unique_song_ids.len() {
        return Err(LibraryError::invalid_query(
            "The music library changed after this playlist import was reviewed.",
        ));
    }
    create_playlist_from_snapshots(transaction, name, &song_ids, &snapshots).await
}

pub(crate) async fn create_copied_playlist(
    pool: &SqlitePool,
    name: String,
    song_ids: Vec<String>,
    tracks: HashMap<String, MusicItem>,
) -> Result<PlaylistSummary, LibraryError> {
    if song_ids.is_empty() {
        return Err(LibraryError::invalid_query(
            "There are no playable tracks to copy.",
        ));
    }
    validate_import_song_ids(&song_ids)?;
    let name = normalize_name(&name)?;
    let snapshots = tracks
        .into_iter()
        .map(|(id, track)| {
            let reference = JellyfinItemRef::parse(&id).ok_or_else(LibraryError::database)?;
            let source_id = id[..id.len() - reference.item.len() - 1].to_owned();
            Ok((id, TrackSnapshot::jellyfin(source_id, track)))
        })
        .collect::<Result<HashMap<_, _>, LibraryError>>()?;
    let transaction = pool.begin().await.map_err(|_| LibraryError::database())?;
    create_playlist_from_snapshots(transaction, name, &song_ids, &snapshots).await
}

async fn create_playlist_from_snapshots(
    mut transaction: sqlx::Transaction<'_, Sqlite>,
    name: NormalizedName,
    song_ids: &[String],
    snapshots: &HashMap<String, TrackSnapshot>,
) -> Result<PlaylistSummary, LibraryError> {
    let playlist_id = generated_playlist_id()?;
    sqlx::query("INSERT INTO playlists (id, name, name_key, kind) VALUES (?, ?, ?, 'manual')")
        .bind(&playlist_id)
        .bind(name.display)
        .bind(name.key)
        .execute(&mut *transaction)
        .await
        .map_err(playlist_conflict)?;
    insert_playlist_rows(&mut transaction, &playlist_id, 0, song_ids, snapshots).await?;
    let summary = summary_by_id(&mut *transaction, &playlist_id).await?;
    transaction
        .commit()
        .await
        .map_err(|_| LibraryError::database())?;
    Ok(summary)
}

fn playlist_entry_filter(
    builder: &mut QueryBuilder<'_, Sqlite>,
    playlist_id: &str,
    searching: bool,
) {
    builder
        .push(
            " FROM playlist_entries AS entries
                  LEFT JOIN songs ON entries.source_id = 'local' AND songs.id = entries.song_id
                  WHERE entries.playlist_id = ",
        )
        .push_bind(playlist_id.to_owned());
    if searching {
        builder.push(" AND entries.rowid IN (SELECT entry_row FROM matching_entries)");
    }
}

pub(crate) async fn list_playlist_entries(
    pool: &SqlitePool,
    playlist_id: String,
    query: PlaylistEntryQuery,
) -> Result<PlaylistEntryPage, LibraryError> {
    validate_playlist_id(&playlist_id)?;
    let (limit, offset) = normalize_page(query.limit, query.offset)?;
    let q = query.q.trim().to_lowercase();
    if q.chars().count() > MAX_SEARCH_CHARACTERS
        || query.jellyfin_sources.len() > MAX_SOURCE_SELECTION
        || query.jellyfin_sources.iter().any(|id| id.len() > 100)
    {
        return Err(LibraryError::invalid_query(
            "The playlist search is too large.",
        ));
    }
    let mut transaction = pool.begin().await.map_err(|_| LibraryError::database())?;
    ensure_playlist(&mut *transaction, &playlist_id).await?;
    let mut sources = query.jellyfin_sources;
    sources.push(LOCAL_SOURCE.into());
    let mut count = playlist_search(&q, &sources);
    count.push("SELECT COUNT(*)");
    playlist_entry_filter(&mut count, &playlist_id, !q.is_empty());
    let total = count
        .build_query_scalar()
        .fetch_one(&mut *transaction)
        .await
        .map_err(|_| LibraryError::database())?;
    let mut rows = playlist_search(&q, &sources);
    rows.push(
        "SELECT entries.id, entries.playlist_id, entries.song_id, entries.position,
                entries.added_at, entries.source_id, songs.trackNumber, songs.date, songs.dateAdded, songs.sampleRate, songs.favorRating,
                CASE WHEN entries.source_id = 'local' THEN COALESCE(songs.duration, '') ELSE '' END AS duration,
                CASE WHEN entries.source_id <> 'local' THEN '' ELSE COALESCE(songs.title, entries.title_snapshot) END AS title,
                CASE WHEN entries.source_id <> 'local' THEN '' ELSE COALESCE(songs.artist, entries.artist_snapshot) END AS artist,
                CASE WHEN entries.source_id <> 'local' THEN '' ELSE COALESCE(songs.album, entries.album_snapshot) END AS album,
                CASE WHEN entries.source_id <> 'local' THEN 'unverified'
                     WHEN songs.id IS NULL THEN 'missing' ELSE songs.availability END AS availability"
    );
    playlist_entry_filter(&mut rows, &playlist_id, !q.is_empty());
    rows.push(" ORDER BY entries.position, entries.id LIMIT ")
        .push_bind(i64::from(limit))
        .push(" OFFSET ")
        .push_bind(i64::from(offset));
    let rows = rows
        .build()
        .fetch_all(&mut *transaction)
        .await
        .map_err(|_| LibraryError::database())?;
    transaction
        .commit()
        .await
        .map_err(|_| LibraryError::database())?;
    Ok(PlaylistEntryPage {
        items: rows
            .iter()
            .map(entry_from_row)
            .collect::<Result<Vec<_>, _>>()?,
        total,
    })
}

pub(crate) async fn playlist_playback(
    pool: &SqlitePool,
    playlist_id: String,
    entry_id: String,
) -> Result<PlaylistPlayback, LibraryError> {
    validate_playlist_id(&playlist_id)?;
    validate_entry_ids(std::slice::from_ref(&entry_id))?;
    let mut transaction = pool.begin().await.map_err(|_| LibraryError::database())?;
    ensure_playlist(&mut *transaction, &playlist_id).await?;

    // Jellyfin references remain in order and acquire availability when played.
    const PLAYABLE: &str = " FROM playlist_entries AS entries
        LEFT JOIN songs ON entries.source_id = 'local' AND songs.id = entries.song_id
        WHERE entries.playlist_id = ? AND (entries.source_id <> 'local' OR songs.availability = 'available')";

    let selected = sqlx::query_as::<_, (i64, String)>(&format!(
        "SELECT entries.position, entries.song_id{PLAYABLE} AND entries.id = ?"
    ))
    .bind(&playlist_id)
    .bind(entry_id)
    .fetch_optional(&mut *transaction)
    .await
    .map_err(|_| LibraryError::database())?
    .ok_or_else(|| LibraryError::invalid_query("That playlist entry is no longer available."))?;
    let before: i64 = sqlx::query_scalar(&format!(
        "SELECT COUNT(*){PLAYABLE} AND entries.position < ?"
    ))
    .bind(&playlist_id)
    .bind(selected.0)
    .fetch_one(&mut *transaction)
    .await
    .map_err(|_| LibraryError::database())?;
    let offset = if before as usize >= MAX_CONTEXT_TRACKS {
        before
    } else {
        0
    };
    let index = (before - offset) as usize;
    let mut rows = sqlx::query_as::<_, (String, String)>(&format!(
        "SELECT entries.id, entries.song_id{PLAYABLE}
         ORDER BY entries.position, entries.id LIMIT ? OFFSET ?"
    ))
    .bind(&playlist_id)
    .bind(MAX_CONTEXT_TRACKS as i64 + 1)
    .bind(offset)
    .fetch_all(&mut *transaction)
    .await
    .map_err(|_| LibraryError::database())?;
    let limited = offset > 0 || rows.len() > MAX_CONTEXT_TRACKS;
    rows.truncate(MAX_CONTEXT_TRACKS);
    let (entry_ids, track_ids): (Vec<_>, Vec<_>) = rows.into_iter().unzip();
    if track_ids.get(index) != Some(&selected.1) {
        return Err(LibraryError::database());
    }
    transaction
        .commit()
        .await
        .map_err(|_| LibraryError::database())?;
    Ok(PlaylistPlayback {
        entry_ids,
        track_ids,
        index,
        limited,
    })
}

pub(crate) async fn remove_playlist_entries(
    pool: &SqlitePool,
    playlist_id: String,
    entry_ids: Vec<String>,
) -> Result<PlaylistMutation, LibraryError> {
    validate_playlist_id(&playlist_id)?;
    validate_entry_ids(&entry_ids)?;
    let mut transaction = pool.begin().await.map_err(|_| LibraryError::database())?;
    ensure_playlist(&mut *transaction, &playlist_id).await?;
    let mut query =
        QueryBuilder::<Sqlite>::new("DELETE FROM playlist_entries WHERE playlist_id = ");
    query.push_bind(&playlist_id).push(" AND id IN (");
    let mut separated = query.separated(", ");
    for entry_id in &entry_ids {
        separated.push_bind(entry_id);
    }
    separated.push_unseparated(")");
    let affected = query
        .build()
        .execute(&mut *transaction)
        .await
        .map_err(|_| LibraryError::database())?
        .rows_affected() as u32;
    if affected > 0 {
        sqlx::query(
            "UPDATE playlists SET updated_at = STRFTIME('%Y-%m-%dT%H:%M:%fZ', 'now')
             WHERE id = ?",
        )
        .bind(&playlist_id)
        .execute(&mut *transaction)
        .await
        .map_err(|_| LibraryError::database())?;
    }
    transaction
        .commit()
        .await
        .map_err(|_| LibraryError::database())?;
    Ok(PlaylistMutation { affected })
}

pub(crate) async fn move_playlist_entry(
    pool: &SqlitePool,
    playlist_id: String,
    entry_id: String,
    direction: PlaylistMoveDirection,
) -> Result<PlaylistMutation, LibraryError> {
    validate_playlist_id(&playlist_id)?;
    validate_entry_ids(std::slice::from_ref(&entry_id))?;
    let mut transaction = pool.begin().await.map_err(|_| LibraryError::database())?;
    ensure_playlist(&mut *transaction, &playlist_id).await?;
    let position = sqlx::query_scalar::<_, i64>(
        "SELECT position FROM playlist_entries WHERE playlist_id = ? AND id = ?",
    )
    .bind(&playlist_id)
    .bind(&entry_id)
    .fetch_optional(&mut *transaction)
    .await
    .map_err(|_| LibraryError::database())?
    .ok_or_else(|| LibraryError::invalid_query("That playlist entry does not exist."))?;
    let adjacent_position = match direction {
        PlaylistMoveDirection::Up => sqlx::query_scalar::<_, i64>(
            "SELECT position FROM playlist_entries
             WHERE playlist_id = ? AND position < ?
             ORDER BY position DESC LIMIT 1",
        ),
        PlaylistMoveDirection::Down => sqlx::query_scalar::<_, i64>(
            "SELECT position FROM playlist_entries
             WHERE playlist_id = ? AND position > ?
             ORDER BY position LIMIT 1",
        ),
    }
    .bind(&playlist_id)
    .bind(position)
    .fetch_optional(&mut *transaction)
    .await
    .map_err(|_| LibraryError::database())?;
    let Some(adjacent_position) = adjacent_position else {
        transaction
            .commit()
            .await
            .map_err(|_| LibraryError::database())?;
        return Ok(PlaylistMutation { affected: 0 });
    };
    let maximum_position = sqlx::query_scalar::<_, Option<i64>>(
        "SELECT MAX(position) FROM playlist_entries WHERE playlist_id = ?",
    )
    .bind(&playlist_id)
    .fetch_one(&mut *transaction)
    .await
    .map_err(|_| LibraryError::database())?
    .unwrap_or(0);
    let temporary_position = maximum_position
        .checked_add(1)
        .ok_or_else(|| LibraryError::invalid_query("Playlist positions are out of range."))?;

    sqlx::query("UPDATE playlist_entries SET position = ? WHERE playlist_id = ? AND id = ?")
        .bind(temporary_position)
        .bind(&playlist_id)
        .bind(&entry_id)
        .execute(&mut *transaction)
        .await
        .map_err(|_| LibraryError::database())?;
    sqlx::query(
        "UPDATE playlist_entries SET position = ?
         WHERE playlist_id = ? AND position = ?",
    )
    .bind(position)
    .bind(&playlist_id)
    .bind(adjacent_position)
    .execute(&mut *transaction)
    .await
    .map_err(|_| LibraryError::database())?;
    sqlx::query("UPDATE playlist_entries SET position = ? WHERE playlist_id = ? AND id = ?")
        .bind(adjacent_position)
        .bind(&playlist_id)
        .bind(&entry_id)
        .execute(&mut *transaction)
        .await
        .map_err(|_| LibraryError::database())?;
    sqlx::query(
        "UPDATE playlists SET updated_at = STRFTIME('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE id = ?",
    )
    .bind(&playlist_id)
    .execute(&mut *transaction)
    .await
    .map_err(|_| LibraryError::database())?;
    transaction
        .commit()
        .await
        .map_err(|_| LibraryError::database())?;
    Ok(PlaylistMutation { affected: 1 })
}

#[cfg(test)]
mod tests {
    use super::*;
    use sqlx::sqlite::SqlitePoolOptions;

    async fn fixture() -> SqlitePool {
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .expect("open playlist fixture");
        crate::database::NATIVE_MIGRATOR
            .run(&pool)
            .await
            .expect("migrate playlist fixture");
        seed_local_tracks(&pool).await;
        pool
    }

    async fn seed_local_tracks(pool: &SqlitePool) {
        for id in ["one", "two"] {
            sqlx::query(
                "INSERT INTO songs (
                    id, path, file, title, album, artist, genre, bpm, compilation, date, encoder,
                    trackTotal, trackNumber, codec, duration, sampleRate, side, startTime,
                    favorRating, dateAdded, visualsPath
                 ) VALUES (?, ?, ?, ?, 'Album', 'Artist', '', 0, 0, '2026', '', 2, 1,
                           'flac', '0:03:00.000', '44100', 1, 0, 0, '2026-08-27', '')",
            )
            .bind(id)
            .bind(format!("/music/{id}.flac"))
            .bind(format!("{id}.flac"))
            .bind(format!("Track {id}"))
            .execute(pool)
            .await
            .expect("insert playlist fixture song");
        }
    }

    #[test]
    fn playlist_discovery_and_entries_use_the_same_cross_field_prefixes_and_positions() {
        tauri::async_runtime::block_on(async {
            let pool = fixture().await;
            sqlx::query(
                "UPDATE songs SET artist='Zoë Field', album='Northern Lights' WHERE id='one'",
            )
            .execute(&pool)
            .await
            .unwrap();
            let list = create_playlist(&pool, "Evening mix".into()).await.unwrap();
            add_playlist_entries(
                &pool,
                list.id.clone(),
                vec!["one".into(), "two".into(), "one".into()],
                &JellyfinState::default(),
            )
            .await
            .unwrap();
            for q in ["zoe nor", "zoe—nor", "NOR  ZoË", "no-match", "!!!"] {
                let found = list_playlists(
                    &pool,
                    PlaylistQuery {
                        q: q.into(),
                        ..Default::default()
                    },
                )
                .await
                .unwrap();
                let entries = list_playlist_entries(
                    &pool,
                    list.id.clone(),
                    PlaylistEntryQuery {
                        q: q.into(),
                        ..Default::default()
                    },
                )
                .await
                .unwrap();
                let expected = if q.starts_with("zoe") || q.starts_with("NOR") {
                    vec![0, 2]
                } else {
                    vec![]
                };
                assert_eq!(
                    entries.items.iter().map(|e| e.position).collect::<Vec<_>>(),
                    expected
                );
                assert_eq!(
                    found.items.first().and_then(|p| p.matching_tracks),
                    (!expected.is_empty()).then_some(expected.len() as i64)
                );
                if let Some(second) = entries.items.get(1) {
                    assert_eq!(
                        playlist_playback(&pool, list.id.clone(), second.id.clone())
                            .await
                            .unwrap()
                            .index,
                        2
                    );
                }
            }
            sqlx::query("UPDATE songs SET artist='New credit' WHERE id='one'")
                .execute(&pool)
                .await
                .unwrap();
            let old = list_playlists(
                &pool,
                PlaylistQuery {
                    q: "zoe nor".into(),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
            assert_eq!(
                old.total, 0,
                "current tags take precedence over old playlist snapshots"
            );
        });
    }

    #[test]
    fn mixed_playlist_migration_and_restart_preserve_each_occurrence() {
        tauri::async_runtime::block_on(async {
            const REMOTE_ID: &str = "jf_0123456789abcdef0123456789abcdef_a1_ab";
            const SOURCE_ID: &str = "jf_0123456789abcdef0123456789abcdef_a1";
            let directory = tempfile::tempdir().unwrap();
            let options = sqlx::sqlite::SqliteConnectOptions::new()
                .filename(directory.path().join("playlists.sqlite"))
                .create_if_missing(true);
            let pool = SqlitePoolOptions::new()
                .max_connections(1)
                .connect_with(options.clone())
                .await
                .unwrap();
            let legacy = sqlx::migrate::Migrator {
                migrations: std::borrow::Cow::Owned(
                    crate::database::NATIVE_MIGRATOR
                        .iter()
                        .filter(|migration| migration.version <= 16)
                        .cloned()
                        .collect(),
                ),
                ..sqlx::migrate::Migrator::DEFAULT
            };
            legacy.run(&pool).await.unwrap();
            seed_local_tracks(&pool).await;
            let title = "Mixed Playlist";
            let playlist = create_playlist(&pool, title.to_owned()).await.unwrap();
            let local_id = generated_id(ENTRY_ID_PREFIX).unwrap();
            sqlx::query("INSERT INTO playlist_entries
                (id, playlist_id, song_id, position, title_snapshot, artist_snapshot, album_snapshot)
                VALUES (?, ?, 'one', 0, 'Old local title', 'Local artist', 'Local album')")
                .bind(&local_id).bind(&playlist.id).execute(&pool).await.unwrap();

            crate::database::NATIVE_MIGRATOR.run(&pool).await.unwrap();
            let mut snapshots = HashMap::from([(
                REMOTE_ID.to_owned(),
                TrackSnapshot {
                    source_id: SOURCE_ID.to_owned(),
                    title: "Stored provider title".to_owned(),
                    artist: "Provider artist".to_owned(),
                    album: "Provider album".to_owned(),
                },
            )]);
            let track_ids = [REMOTE_ID, "two", REMOTE_ID].map(str::to_owned);
            append_playlist_entries(
                &pool,
                &playlist.id,
                &track_ids,
                &HashSet::from(["two".to_owned()]),
                &mut snapshots,
            )
            .await
            .unwrap();
            let empty = create_playlist(&pool, "New playlist".to_owned())
                .await
                .unwrap();
            let first =
                list_playlist_entries(&pool, playlist.id.clone(), PlaylistEntryQuery::default())
                    .await
                    .unwrap();
            let ids: Vec<_> = first.items.iter().map(|entry| entry.id.clone()).collect();
            assert_eq!(ids[0], local_id);
            assert_ne!(ids[1], ids[3]);
            assert_eq!(first.items[0].source_id, LOCAL_SOURCE);
            assert_eq!(first.items[1].source_id, SOURCE_ID);
            assert_eq!(first.items[1].availability, "unverified");
            assert_eq!(first.items[1].title, "");
            let snapshot: String =
                sqlx::query_scalar("SELECT title_snapshot FROM playlist_entries WHERE id = ?")
                    .bind(&ids[1])
                    .fetch_one(&pool)
                    .await
                    .unwrap();
            assert_eq!(snapshot, "Stored provider title");

            for (source, expected) in [
                (LOCAL_SOURCE, true),
                (SOURCE_ID, true),
                ("different-source", false),
            ] {
                let result = list_playlists(
                    &pool,
                    PlaylistQuery {
                        source_ids: Some(vec![source.to_owned()]),
                        ..Default::default()
                    },
                )
                .await
                .unwrap();
                assert!(result.items.iter().any(|item| item.id == empty.id));
                assert_eq!(
                    result.items.iter().any(|item| item.id == playlist.id),
                    expected
                );
                assert_eq!(result.total, if expected { 2 } else { 1 });
                assert_eq!(
                    result
                        .items
                        .iter()
                        .find(|item| item.id == playlist.id)
                        .map(|item| item.entry_count),
                    expected.then_some(4)
                );
            }
            let named = list_playlists(
                &pool,
                PlaylistQuery {
                    q: " MIXED ".into(),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
            assert_eq!(
                named.items,
                vec![summary_by_id(&pool, &playlist.id).await.unwrap()]
            );

            for (sources, count) in [(vec![], 0), (vec![SOURCE_ID.to_owned()], 2)] {
                let matches = list_playlist_entries(
                    &pool,
                    playlist.id.clone(),
                    PlaylistEntryQuery {
                        q: "stored provider".into(),
                        jellyfin_sources: sources,
                        ..Default::default()
                    },
                )
                .await
                .unwrap();
                assert_eq!(matches.total, count);
                assert!(matches.items.iter().all(|entry| entry.title.is_empty()));
            }

            let original = playlist_playback(&pool, playlist.id.clone(), ids[3].clone())
                .await
                .unwrap();
            assert_eq!(original.entry_ids[original.index], ids[3]);
            assert_ne!(original.entry_ids[1], original.entry_ids[3]);
            assert_eq!(original.track_ids, ["one", REMOTE_ID, "two", REMOTE_ID]);
            assert_eq!(original.index, 3);
            move_playlist_entry(
                &pool,
                playlist.id.clone(),
                ids[3].clone(),
                PlaylistMoveDirection::Up,
            )
            .await
            .unwrap();
            remove_playlist_entries(&pool, playlist.id.clone(), vec![ids[1].clone()])
                .await
                .unwrap();
            pool.close().await;

            let reopened = SqlitePoolOptions::new()
                .max_connections(1)
                .connect_with(options)
                .await
                .unwrap();
            let restored = list_playlist_entries(
                &reopened,
                playlist.id.clone(),
                PlaylistEntryQuery::default(),
            )
            .await
            .unwrap();
            assert_eq!(
                restored
                    .items
                    .iter()
                    .map(|entry| &entry.id)
                    .collect::<Vec<_>>(),
                [&ids[0], &ids[3], &ids[2]]
            );
            let restored_order = playlist_playback(&reopened, playlist.id.clone(), ids[3].clone())
                .await
                .unwrap();
            assert_eq!(restored_order.track_ids, ["one", REMOTE_ID, "two"]);
            assert_eq!(restored_order.index, 1);
            let rejected = add_playlist_entries(
                &reopened,
                playlist.id.clone(),
                vec!["one".into(), REMOTE_ID.into()],
                &JellyfinState::default(),
            )
            .await
            .unwrap_err();
            assert_eq!(rejected.code, "disconnected");
            assert_eq!(
                list_playlist_entries(
                    &reopened,
                    playlist.id.clone(),
                    PlaylistEntryQuery::default()
                )
                .await
                .unwrap(),
                restored
            );
            let copied = duplicate_playlist(&reopened, playlist.id, "Copy".to_owned())
                .await
                .unwrap();
            let copy_entries =
                list_playlist_entries(&reopened, copied.id, PlaylistEntryQuery::default())
                    .await
                    .unwrap();
            assert_eq!(copy_entries.items[1].source_id, SOURCE_ID);
            assert_eq!(copy_entries.items[1].song_id, REMOTE_ID);
            assert_ne!(copy_entries.items[1].id, restored.items[1].id);
        });
    }

    #[test]
    fn selected_occurrences_beyond_the_playback_limit_start_a_bounded_window() {
        tauri::async_runtime::block_on(async {
            let pool = fixture().await;
            let playlist = create_playlist(&pool, "Long playlist".to_owned())
                .await
                .unwrap();
            sqlx::query("WITH RECURSIVE positions(value) AS (
                    SELECT 0 UNION ALL SELECT value + 1 FROM positions WHERE value < 10004
                ) INSERT INTO playlist_entries (
                    id, playlist_id, song_id, position, title_snapshot, artist_snapshot, album_snapshot
                ) SELECT printf('entry_%032x', value), ?, 'one', value, 'Track', '', '' FROM positions")
                .bind(&playlist.id).execute(&pool).await.unwrap();

            for (position, expected_index, length) in
                [(0, 0, 10_000), (301, 301, 10_000), (10_002, 0, 3)]
            {
                let started = std::time::Instant::now();
                let playback =
                    playlist_playback(&pool, playlist.id.clone(), format!("entry_{position:032x}"))
                        .await
                        .unwrap();
                eprintln!(
                    "playlist_tracks=10005 selected={position} context={length} elapsed={:?}",
                    started.elapsed()
                );
                assert_eq!(playback.index, expected_index);
                assert_eq!(playback.track_ids.len(), length);
                assert!(playback.limited);
            }
        });
    }

    #[test]
    fn names_are_normalized_unique_and_mutable_with_bounded_pages() {
        tauri::async_runtime::block_on(async {
            let pool = fixture().await;
            let created = create_playlist(&pool, "  Favorites for later  ".to_owned())
                .await
                .expect("create playlist");
            assert_eq!(created.name, "Favorites for later");
            assert_eq!(created.entry_count, 0);
            assert!(valid_generated_id(&created.id, PLAYLIST_ID_PREFIX));

            let conflict = create_playlist(&pool, "favorites FOR later".to_owned())
                .await
                .expect_err("reject duplicate name");
            assert_eq!(conflict.code, "playlist_name_conflict");
            let unicode = create_playlist(&pool, "Été".to_owned())
                .await
                .expect("create Unicode playlist");
            assert_eq!(
                create_playlist(&pool, "ÉTÉ".to_owned())
                    .await
                    .expect_err("reject Unicode case duplicate")
                    .code,
                "playlist_name_conflict"
            );
            let canonical = create_playlist(&pool, "Café".to_owned())
                .await
                .expect("create composed Unicode playlist");
            assert_eq!(
                create_playlist(&pool, "Cafe\u{301}".to_owned())
                    .await
                    .expect_err("reject canonically equivalent Unicode name")
                    .code,
                "playlist_name_conflict"
            );
            for name in [String::new(), "bad\nname".to_owned(), "x".repeat(201)] {
                assert_eq!(
                    create_playlist(&pool, name)
                        .await
                        .expect_err("reject invalid name")
                        .code,
                    "invalid_query"
                );
            }

            let renamed = rename_playlist(&pool, created.id.clone(), "Road trip".to_owned())
                .await
                .expect("rename playlist");
            assert_eq!(renamed.name, "Road trip");
            let page = list_playlists(&pool, PlaylistQuery::default())
                .await
                .expect("list playlists");
            assert_eq!(page.total, 3);
            assert!(page.items.iter().any(|item| item.id == created.id));

            assert_eq!(
                delete_playlist(&pool, created.id.clone())
                    .await
                    .expect("delete playlist")
                    .affected,
                1
            );
            assert_eq!(
                delete_playlist(&pool, created.id)
                    .await
                    .expect_err("reject missing playlist")
                    .code,
                "playlist_not_found"
            );
            delete_playlist(&pool, unicode.id)
                .await
                .expect("delete Unicode playlist");
            delete_playlist(&pool, canonical.id)
                .await
                .expect("delete canonical playlist");
        });
    }

    #[test]
    fn duplicate_entries_are_stable_and_survive_catalog_deletion_with_snapshots() {
        tauri::async_runtime::block_on(async {
            let pool = fixture().await;
            let playlist = create_playlist(&pool, "Duplicates".to_owned())
                .await
                .expect("create duplicate playlist");
            sqlx::query("UPDATE songs SET title = ? WHERE id = 'two'")
                .bind("x".repeat(MAX_SNAPSHOT_CHARACTERS + 100))
                .execute(&pool)
                .await
                .expect("add oversized snapshot fixture");
            let added = add_playlist_entries(
                &pool,
                playlist.id.clone(),
                vec!["one".to_owned(), "one".to_owned(), "two".to_owned()],
                &JellyfinState::default(),
            )
            .await
            .expect("add duplicate playlist entries");
            assert_eq!(added.affected, 3);

            let first_page = list_playlist_entries(
                &pool,
                playlist.id.clone(),
                PlaylistEntryQuery {
                    limit: 2,
                    offset: 0,
                    ..PlaylistEntryQuery::default()
                },
            )
            .await
            .expect("page playlist entries");
            assert_eq!(first_page.total, 3);
            assert_eq!(first_page.items.len(), 2);
            assert_eq!(first_page.items[0].song_id, "one");
            let first = &first_page.items[0];
            assert_eq!(first.track_number, Some(1));
            assert_eq!(first.date.as_deref(), Some("2026"));
            assert_eq!(first.date_added.as_deref(), Some("2026-08-27"));
            assert_eq!(first.sample_rate.as_deref(), Some("44100"));
            assert_eq!(first.favor_rating, Some(0));
            assert_eq!(first_page.items[1].song_id, "one");
            assert_ne!(first_page.items[0].id, first_page.items[1].id);
            assert_eq!(first_page.items[0].position, 0);
            assert_eq!(first_page.items[1].position, 1);
            assert_eq!(
                sqlx::query_scalar::<_, i64>(
                    "SELECT LENGTH(title_snapshot) FROM playlist_entries
                     WHERE playlist_id = ? AND song_id = 'two'"
                )
                .bind(&playlist.id)
                .fetch_one(&pool)
                .await
                .expect("read bounded snapshot"),
                MAX_SNAPSHOT_CHARACTERS as i64
            );

            sqlx::query("DELETE FROM songs WHERE id = 'one'")
                .execute(&pool)
                .await
                .expect("delete catalog song");
            let orphaned =
                list_playlist_entries(&pool, playlist.id.clone(), PlaylistEntryQuery::default())
                    .await
                    .expect("read orphaned playlist entries");
            assert_eq!(orphaned.items[0].availability, "missing");
            assert_eq!(orphaned.items[0].date_added, None);
            assert_eq!(orphaned.items[0].title, "Track one");

            let removed =
                remove_playlist_entries(&pool, playlist.id, vec![orphaned.items[0].id.clone()])
                    .await
                    .expect("remove one duplicate entry");
            assert_eq!(removed.affected, 1);
        });
    }

    #[test]
    fn playlist_duplication_preserves_order_duplicates_and_missing_snapshots_atomically() {
        tauri::async_runtime::block_on(async {
            let pool = fixture().await;
            let source = create_playlist(&pool, "Source".to_owned())
                .await
                .expect("create source playlist");
            add_playlist_entries(
                &pool,
                source.id.clone(),
                vec!["one".to_owned(), "one".to_owned(), "two".to_owned()],
                &JellyfinState::default(),
            )
            .await
            .expect("populate source playlist");
            sqlx::query("DELETE FROM songs WHERE id = 'one'")
                .execute(&pool)
                .await
                .expect("make duplicate tracks missing");
            let source_entries =
                list_playlist_entries(&pool, source.id.clone(), PlaylistEntryQuery::default())
                    .await
                    .expect("read source entries");

            let duplicated = duplicate_playlist(&pool, source.id.clone(), "Source copy".to_owned())
                .await
                .expect("duplicate playlist");
            assert_ne!(duplicated.id, source.id);
            assert_eq!(duplicated.entry_count, 3);
            let copied_entries =
                list_playlist_entries(&pool, duplicated.id.clone(), PlaylistEntryQuery::default())
                    .await
                    .expect("read duplicated entries");
            assert_eq!(
                copied_entries
                    .items
                    .iter()
                    .map(|entry| (
                        &entry.song_id,
                        entry.position,
                        &entry.title,
                        &entry.availability,
                        &entry.added_at
                    ))
                    .collect::<Vec<_>>(),
                source_entries
                    .items
                    .iter()
                    .map(|entry| (
                        &entry.song_id,
                        entry.position,
                        &entry.title,
                        &entry.availability,
                        &entry.added_at
                    ))
                    .collect::<Vec<_>>()
            );
            assert!(copied_entries
                .items
                .iter()
                .zip(&source_entries.items)
                .all(|(copied, original)| copied.id != original.id
                    && copied.playlist_id == duplicated.id));

            let conflict = duplicate_playlist(&pool, source.id.clone(), "SOURCE".to_owned())
                .await
                .expect_err("reject conflicting destination name");
            assert_eq!(conflict.code, "playlist_name_conflict");

            sqlx::raw_sql(
                "CREATE TRIGGER reject_second_copied_entry
                 BEFORE INSERT ON playlist_entries
                 WHEN NEW.position = 1
                 BEGIN
                   SELECT RAISE(ABORT, 'fixture copy failure');
                 END;",
            )
            .execute(&pool)
            .await
            .expect("install duplication failure trigger");
            let failed = duplicate_playlist(&pool, source.id, "Broken copy".to_owned())
                .await
                .expect_err("roll back failed duplicate");
            assert_eq!(failed.code, "database_unavailable");
            assert_eq!(
                sqlx::query_scalar::<_, i64>(
                    "SELECT COUNT(*) FROM playlists WHERE name = 'Broken copy'"
                )
                .fetch_one(&pool)
                .await
                .expect("count rolled back destination"),
                0
            );
        });
    }

    #[test]
    fn entry_moves_swap_nearest_neighbors_across_position_gaps() {
        tauri::async_runtime::block_on(async {
            let pool = fixture().await;
            let playlist = create_playlist(&pool, "Ordered".to_owned())
                .await
                .expect("create ordered playlist");
            add_playlist_entries(
                &pool,
                playlist.id.clone(),
                vec!["one".to_owned(), "two".to_owned(), "one".to_owned()],
                &JellyfinState::default(),
            )
            .await
            .expect("populate ordered playlist");
            let original =
                list_playlist_entries(&pool, playlist.id.clone(), PlaylistEntryQuery::default())
                    .await
                    .expect("read original order");
            let first_id = original.items[0].id.clone();
            let second_id = original.items[1].id.clone();
            let last_id = original.items[2].id.clone();

            assert_eq!(
                move_playlist_entry(
                    &pool,
                    playlist.id.clone(),
                    first_id.clone(),
                    PlaylistMoveDirection::Up,
                )
                .await
                .expect("top move is a no-op")
                .affected,
                0
            );
            assert_eq!(
                move_playlist_entry(
                    &pool,
                    playlist.id.clone(),
                    last_id.clone(),
                    PlaylistMoveDirection::Down,
                )
                .await
                .expect("bottom move is a no-op")
                .affected,
                0
            );
            assert_eq!(
                move_playlist_entry(
                    &pool,
                    playlist.id.clone(),
                    first_id.clone(),
                    PlaylistMoveDirection::Down,
                )
                .await
                .expect("move first down")
                .affected,
                1
            );
            let moved =
                list_playlist_entries(&pool, playlist.id.clone(), PlaylistEntryQuery::default())
                    .await
                    .expect("read moved order");
            assert_eq!(
                moved
                    .items
                    .iter()
                    .map(|entry| entry.id.as_str())
                    .collect::<Vec<_>>(),
                vec![second_id.as_str(), first_id.as_str(), last_id.as_str()]
            );

            remove_playlist_entries(&pool, playlist.id.clone(), vec![second_id])
                .await
                .expect("create a position gap");
            move_playlist_entry(
                &pool,
                playlist.id.clone(),
                first_id.clone(),
                PlaylistMoveDirection::Down,
            )
            .await
            .expect("move across position gap");
            let gapped =
                list_playlist_entries(&pool, playlist.id.clone(), PlaylistEntryQuery::default())
                    .await
                    .expect("read gapped order");
            assert_eq!(
                gapped
                    .items
                    .iter()
                    .map(|entry| entry.id.as_str())
                    .collect::<Vec<_>>(),
                vec![last_id.as_str(), first_id.as_str()]
            );

            let missing_id = format!("{ENTRY_ID_PREFIX}{}", "0".repeat(ID_RANDOM_BYTES * 2));
            assert_eq!(
                move_playlist_entry(&pool, playlist.id, missing_id, PlaylistMoveDirection::Up,)
                    .await
                    .expect_err("reject missing entry")
                    .code,
                "invalid_query"
            );
        });
    }

    #[test]
    fn playlist_duplication_crosses_the_chunk_boundary_without_loss() {
        tauri::async_runtime::block_on(async {
            let pool = fixture().await;
            let source = create_playlist(&pool, "Large source".to_owned())
                .await
                .expect("create large source");
            add_playlist_entries(
                &pool,
                source.id.clone(),
                vec!["one".to_owned(); MAX_BATCH_SIZE],
                &JellyfinState::default(),
            )
            .await
            .expect("add first source chunk");
            add_playlist_entries(
                &pool,
                source.id.clone(),
                vec!["two".to_owned()],
                &JellyfinState::default(),
            )
            .await
            .expect("cross source chunk boundary");

            let duplicated = duplicate_playlist(&pool, source.id.clone(), "Large copy".to_owned())
                .await
                .expect("duplicate across chunk boundary");
            assert_eq!(duplicated.entry_count, (MAX_BATCH_SIZE + 1) as i64);
            assert_eq!(
                sqlx::query_scalar::<_, i64>(
                    "SELECT COUNT(*) FROM playlist_entries WHERE playlist_id = ?"
                )
                .bind(&duplicated.id)
                .fetch_one(&pool)
                .await
                .expect("count duplicated entries"),
                (MAX_BATCH_SIZE + 1) as i64
            );
            assert_eq!(
                sqlx::query_scalar::<_, String>(
                    "SELECT song_id FROM playlist_entries
                     WHERE playlist_id = ? ORDER BY position DESC LIMIT 1"
                )
                .bind(&duplicated.id)
                .fetch_one(&pool)
                .await
                .expect("read duplicated boundary entry"),
                "two"
            );
        });
    }

    #[test]
    fn imported_playlist_crosses_the_chunk_boundary_with_stable_order() {
        tauri::async_runtime::block_on(async {
            let pool = fixture().await;
            let mut song_ids = vec!["one".to_owned(); MAX_BATCH_SIZE];
            song_ids.push("two".to_owned());

            let imported = create_imported_playlist(&pool, "Large import".to_owned(), song_ids)
                .await
                .expect("import across chunk boundary");
            assert_eq!(imported.entry_count, (MAX_BATCH_SIZE + 1) as i64);

            let boundary: Vec<String> = sqlx::query_scalar(
                "SELECT song_id FROM playlist_entries
                 WHERE playlist_id = ? AND position >= ?
                 ORDER BY position",
            )
            .bind(&imported.id)
            .bind((MAX_BATCH_SIZE - 1) as i64)
            .fetch_all(&pool)
            .await
            .expect("read imported boundary entries");

            assert_eq!(boundary, vec!["one".to_owned(), "two".to_owned()]);
        });
    }

    #[test]
    fn playlist_capacity_is_bounded_before_database_work() {
        assert!(ensure_playlist_capacity(MAX_PLAYLIST_ENTRIES - 1, 1).is_ok());
        assert_eq!(
            ensure_playlist_capacity(MAX_PLAYLIST_ENTRIES, 1)
                .expect_err("reject overflow")
                .code,
            "invalid_query"
        );
        assert_eq!(
            ensure_playlist_capacity(MAX_PLAYLIST_ENTRIES + 1, 0)
                .expect_err("reject oversized source")
                .code,
            "invalid_query"
        );
    }

    #[test]
    fn invalid_batch_rolls_back_without_partial_entries() {
        tauri::async_runtime::block_on(async {
            let pool = fixture().await;
            let playlist = create_playlist(&pool, "Atomic".to_owned())
                .await
                .expect("create atomic playlist");
            assert_eq!(
                add_playlist_entries(
                    &pool,
                    playlist.id.clone(),
                    vec!["one".to_owned(), "missing".to_owned()],
                    &JellyfinState::default()
                )
                .await
                .expect_err("reject missing batch member")
                .code,
                "invalid_query"
            );
            let page = list_playlist_entries(&pool, playlist.id, PlaylistEntryQuery::default())
                .await
                .expect("read atomic playlist");
            assert_eq!(page.total, 0);
            assert!(page.items.is_empty());
        });
    }
}
