use super::query::{LibraryError, MAX_PAGE_SIZE};
use super::repository::{track_from_row, TrackSummary};
use serde::{Deserialize, Serialize};
use sqlx::{Row, SqlitePool};

const MAX_COLLECTION_OFFSET: u32 = 100_000;

const MAX_SOURCE_SELECTION: usize = 500;

#[derive(Clone, Debug, PartialEq, Serialize, sqlx::FromRow)]
pub struct BuiltInMatches {
    pub favorites: i64,
    pub recently_played: i64,
    pub most_played: i64,
    pub never_played: i64,
}

const HISTORY_ITEMS: &str = "SELECT collection_track_id AS track_id,
            collection_source_id AS source_id, SUM(completed) AS play_count,
            SUM(listened_ms) AS listened_ms, MAX(started_at) AS last_played_at,
            MAX(id) AS last_history_id, NULL AS favorite_rating
     FROM source_play_history";

const REQUESTED_SOURCES: &str = "requested_sources AS (
       SELECT CASE WHEN aliases.account_key IS NULL THEN requested.value
                   ELSE 'jf_' || aliases.account_key || SUBSTR(requested.value, 20) END AS source_id
       FROM json_each(?1) AS requested
       LEFT JOIN jellyfin_source_aliases AS aliases
         ON SUBSTR(requested.value, 20, 1) = '_'
        AND aliases.legacy_namespace = SUBSTR(requested.value, 4, 16)
     )";

const FAVORITE_ITEMS: &str = "local_favorites AS (
       SELECT id AS track_id, 'local' AS source_id, favorRating AS favorite_rating
       FROM songs INDEXED BY idx_songs_rated_available
       WHERE favorRating > 0 AND availability = 'available'
         AND (?1 IS NULL OR 'local' IN (SELECT source_id FROM requested_sources))
     ), remote_favorites AS (
       SELECT track_id, source_id, rating AS favorite_rating
       FROM jellyfin_track_ratings
       WHERE ?1 IS NULL OR source_id IN (SELECT source_id FROM requested_sources)
     )";

const SCOPED_HISTORY: &str = "FROM collection
     LEFT JOIN songs ON collection.source_id = 'local' AND songs.id = collection.track_id
     WHERE (collection.source_id <> 'local' OR songs.availability = 'available')
       AND (?1 IS NULL OR collection.source_id IN (SELECT source_id FROM requested_sources))";

const NEVER_PLAYED_COUNT: &str = "SELECT COUNT(*)
     FROM songs
     WHERE availability = 'available'
       AND NOT EXISTS (
         SELECT 1 FROM play_history AS history WHERE history.track_id = songs.id
       )";

const NEVER_PLAYED_PAGE: &str =
    "SELECT songs.*, 'local' AS source_id, 0 AS play_count, 0 AS listened_ms,
            NULL AS last_played_at, NULL AS favorite_rating
     FROM songs
     WHERE songs.availability = 'available'
       AND NOT EXISTS (
         SELECT 1 FROM play_history AS history WHERE history.track_id = songs.id
       )
     ORDER BY songs.artist COLLATE NOCASE ASC, songs.album COLLATE NOCASE ASC,
              songs.side ASC, songs.trackNumber ASC, songs.title COLLATE NOCASE ASC,
              songs.id COLLATE BINARY ASC
     LIMIT ? OFFSET ?";

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize)]
pub enum BuiltInCollectionKind {
    #[default]
    #[serde(rename = "recently_played")]
    Recent,
    #[serde(rename = "most_played")]
    Frequent,
    #[serde(rename = "never_played")]
    Unplayed,
    #[serde(rename = "favorites")]
    Favorites,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct BuiltInCollectionQuery {
    pub q: String,
    pub kind: BuiltInCollectionKind,
    pub limit: u32,
    pub offset: u32,
    pub source_ids: Option<Vec<String>>,
}

impl Default for BuiltInCollectionQuery {
    fn default() -> Self {
        Self {
            q: String::new(),
            kind: BuiltInCollectionKind::default(),
            limit: 50,
            offset: 0,
            source_ids: None,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BuiltInCollectionItem<T = TrackSummary> {
    pub last_played_at: Option<String>,
    pub listened_ms: u64,
    pub play_count: u64,
    pub track: T,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub favorite_rating: Option<i64>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(untagged)]
pub enum CollectionTrack {
    Local(Box<TrackSummary>),
    #[serde(rename_all = "camelCase")]
    Jellyfin {
        id: String,
        source_id: String,
    },
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BuiltInCollectionPage {
    pub items: Vec<BuiltInCollectionItem<CollectionTrack>>,
    pub revision: String,
    pub total: i64,
}

#[derive(Debug)]
struct NormalizedCollectionQuery {
    q: String,
    kind: BuiltInCollectionKind,
    limit: u32,
    offset: u32,
    source_ids: Option<Vec<String>>,
}

impl BuiltInCollectionQuery {
    fn normalize(self) -> Result<NormalizedCollectionQuery, LibraryError> {
        if self.q.chars().count() > 256 {
            return Err(LibraryError::invalid_query("The search term is too long."));
        }
        if self.limit == 0 {
            return Err(LibraryError::invalid_query(
                "Built-in collection page size must be at least one.",
            ));
        }
        if self.offset > MAX_COLLECTION_OFFSET {
            return Err(LibraryError::invalid_query(
                "Built-in collection offset is outside the supported range.",
            ));
        }
        if self.source_ids.as_ref().is_some_and(|ids| {
            ids.len() > MAX_SOURCE_SELECTION || ids.iter().any(|id| id.is_empty() || id.len() > 100)
        }) {
            return Err(LibraryError::invalid_query(
                "The collection source filter is too large.",
            ));
        }
        Ok(NormalizedCollectionQuery {
            q: self.q.trim().to_owned(),
            kind: self.kind,
            limit: self.limit.min(MAX_PAGE_SIZE),
            offset: self.offset,
            source_ids: self.source_ids,
        })
    }
}

pub(crate) async fn load_built_in_collection(
    pool: &SqlitePool,
    query: BuiltInCollectionQuery,
) -> Result<BuiltInCollectionPage, LibraryError> {
    let query = query.normalize()?;
    let mut transaction = pool.begin().await.map_err(|_| LibraryError::database())?;
    let (catalog_revision, jellyfin_ratings_revision): (i64, i64) =
        sqlx::query_as("SELECT revision, jellyfin_ratings_revision FROM catalog_meta WHERE id = 1")
            .fetch_one(&mut *transaction)
            .await
            .map_err(|_| LibraryError::database())?;
    let aliases: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM jellyfin_source_aliases")
        .fetch_one(&mut *transaction)
        .await
        .map_err(|_| LibraryError::database())?;
    let revision = if query.kind == BuiltInCollectionKind::Favorites {
        format!("{catalog_revision}:{jellyfin_ratings_revision}:{aliases}")
    } else {
        let (last_history_id, completed_plays): (i64, i64) = sqlx::query_as(
            "SELECT COALESCE(MAX(id), 0), COALESCE(SUM(completed), 0) FROM play_history",
        )
        .fetch_one(&mut *transaction)
        .await
        .map_err(|_| LibraryError::database())?;
        format!("{catalog_revision}:{last_history_id}:{completed_plays}:{aliases}")
    };

    let limit = i64::from(query.limit);
    let offset = i64::from(query.offset);
    let (total, rows) = if !query.q.is_empty() {
        filtered_collection(&mut transaction, &query).await?
    } else if query.kind == BuiltInCollectionKind::Unplayed {
        if query
            .source_ids
            .as_ref()
            .is_some_and(|ids| !ids.iter().any(|id| id == "local"))
        {
            return Ok(BuiltInCollectionPage {
                items: Vec::new(),
                revision,
                total: 0,
            });
        }
        let total = sqlx::query_scalar(NEVER_PLAYED_COUNT)
            .fetch_one(&mut *transaction)
            .await
            .map_err(|_| LibraryError::database())?;
        let rows = sqlx::query(NEVER_PLAYED_PAGE)
            .bind(limit)
            .bind(offset)
            .fetch_all(&mut *transaction)
            .await
            .map_err(|_| LibraryError::database())?;
        (total, rows)
    } else {
        let sources = query
            .source_ids
            .map(|ids| serde_json::json!(ids).to_string());
        if query.kind == BuiltInCollectionKind::Favorites {
            let total = sqlx::query_scalar(&format!(
                "WITH {REQUESTED_SOURCES}, {FAVORITE_ITEMS}
                 SELECT (SELECT COUNT(*) FROM local_favorites) + (SELECT COUNT(*) FROM remote_favorites)"
            ))
            .bind(&sources)
            .fetch_one(&mut *transaction)
            .await
            .map_err(|_| LibraryError::database())?;
            // Bound each side of the merge before joining the page to local metadata.
            // Any entry past offset + limit in its own side already has that many earlier entries.
            let rows = sqlx::query(&format!(
                "WITH {REQUESTED_SOURCES}, {FAVORITE_ITEMS},
                 candidates AS (
                   SELECT * FROM (SELECT * FROM local_favorites
                                  ORDER BY favorite_rating DESC, track_id DESC LIMIT ?4)
                   UNION ALL
                   SELECT * FROM (SELECT * FROM remote_favorites
                                  ORDER BY favorite_rating DESC, track_id DESC LIMIT ?4)
                 ), page AS (
                   SELECT * FROM candidates
                   ORDER BY favorite_rating DESC, source_id <> 'local', track_id DESC
                   LIMIT ?2 OFFSET ?3
                 )
                 SELECT songs.*, page.track_id AS entry_track_id, page.source_id, page.favorite_rating,
                        0 AS play_count, 0 AS listened_ms, NULL AS last_played_at
                 FROM page LEFT JOIN songs ON page.source_id = 'local' AND songs.id = page.track_id
                 ORDER BY page.favorite_rating DESC, page.source_id <> 'local', page.track_id DESC"
            ))
            .bind(&sources)
            .bind(limit)
            .bind(offset)
            .bind(offset + limit)
            .fetch_all(&mut *transaction)
            .await
            .map_err(|_| LibraryError::database())?;
            (total, rows)
        } else {
            let (completion_filter, order) = if query.kind == BuiltInCollectionKind::Frequent {
                (
                    "WHERE completed = 1",
                    "play_count DESC, last_history_id DESC, track_id",
                )
            } else {
                ("", "last_history_id DESC, track_id")
            };
            let ctes = format!(
                "WITH {REQUESTED_SOURCES}, collection AS (
                 {HISTORY_ITEMS} {completion_filter} GROUP BY collection_track_id, collection_source_id
                 )"
            );
            let total = sqlx::query_scalar(&format!("{ctes} SELECT COUNT(*) {SCOPED_HISTORY}"))
                .bind(&sources)
                .fetch_one(&mut *transaction)
                .await
                .map_err(|_| LibraryError::database())?;
            let rows = sqlx::query(&format!(
                "{ctes}
                 SELECT songs.*, collection.track_id AS entry_track_id, collection.source_id,
                        collection.favorite_rating, collection.play_count,
                        collection.listened_ms, collection.last_played_at
                 {SCOPED_HISTORY}
                 ORDER BY {order} LIMIT ?2 OFFSET ?3"
            ))
            .bind(&sources)
            .bind(limit)
            .bind(offset)
            .fetch_all(&mut *transaction)
            .await
            .map_err(|_| LibraryError::database())?;
            (total, rows)
        }
    };
    transaction
        .commit()
        .await
        .map_err(|_| LibraryError::database())?;

    let items = rows
        .iter()
        .map(|row| {
            let source_id: String = row
                .try_get("source_id")
                .map_err(|_| LibraryError::database())?;
            let track = if source_id == "local" {
                CollectionTrack::Local(Box::new(track_from_row(row)?))
            } else {
                CollectionTrack::Jellyfin {
                    id: row
                        .try_get("entry_track_id")
                        .map_err(|_| LibraryError::database())?,
                    source_id,
                }
            };
            let rating = row
                .try_get("favorite_rating")
                .map_err(|_| LibraryError::database())?;
            collection_item_from_row(row, track, rating)
        })
        .collect::<Result<Vec<_>, _>>()?;
    Ok(BuiltInCollectionPage {
        items,
        revision,
        total,
    })
}

pub(super) async fn built_in_matches(
    connection: &mut sqlx::SqliteConnection,
    q: &str,
    sources: &[String],
) -> Result<BuiltInMatches, LibraryError> {
    use super::{fts_expression, track_search::TRACK_HITS};
    sqlx::query_as(&format!(
        "WITH {REQUESTED_SOURCES}, search_term(expr) AS (VALUES (?2)), {TRACK_HITS}, {FAVORITE_ITEMS},
         collection AS ({HISTORY_ITEMS} WHERE collection_track_id IN (SELECT id FROM track_hits)
             GROUP BY collection_track_id, collection_source_id),
         history AS (SELECT collection.play_count {SCOPED_HISTORY})
         SELECT (SELECT COUNT(*) FROM local_favorites WHERE track_id IN (SELECT id FROM track_hits)) +
                (SELECT COUNT(*) FROM remote_favorites WHERE track_id IN (SELECT id FROM track_hits)) AS favorites,
                COUNT(*) AS recently_played, COUNT(*) FILTER (WHERE play_count > 0) AS most_played,
                ({NEVER_PLAYED_COUNT} AND 'local' IN (SELECT source_id FROM requested_sources)
                  AND id IN (SELECT id FROM track_hits)) AS never_played FROM history"
    )).bind(serde_json::json!(sources).to_string()).bind(fts_expression(q))
      .fetch_one(connection).await.map_err(|_| LibraryError::database())
}

async fn filtered_collection(
    connection: &mut sqlx::SqliteConnection,
    query: &NormalizedCollectionQuery,
) -> Result<(i64, Vec<sqlx::sqlite::SqliteRow>), LibraryError> {
    use super::{fts_expression, track_search::TRACK_HITS};
    let sources = query
        .source_ids
        .as_ref()
        .map(|ids| serde_json::json!(ids).to_string());
    let expression = fts_expression(&query.q).unwrap_or_else(|| "\"\"".into());
    let (members, order) = match query.kind {
        BuiltInCollectionKind::Unplayed => (
            "members AS (SELECT id AS track_id, 'local' AS source_id, NULL AS favorite_rating,
               0 AS play_count, 0 AS listened_ms, NULL AS last_played_at
               FROM songs WHERE availability = 'available' AND id IN (SELECT id FROM track_hits)
               AND (?1 IS NULL OR 'local' IN (SELECT source_id FROM requested_sources))
               AND NOT EXISTS (SELECT 1 FROM play_history h WHERE h.track_id = songs.id))".to_owned(),
            "songs.artist COLLATE NOCASE, songs.album COLLATE NOCASE, songs.side, songs.trackNumber, songs.title COLLATE NOCASE, songs.id"
        ),
        BuiltInCollectionKind::Favorites => (
            format!("{FAVORITE_ITEMS}, members AS (
               SELECT *, 0 AS play_count, 0 AS listened_ms, NULL AS last_played_at FROM local_favorites
               WHERE track_id IN (SELECT id FROM track_hits) UNION ALL
               SELECT *, 0, 0, NULL FROM remote_favorites WHERE track_id IN (SELECT id FROM track_hits))"),
            "members.favorite_rating DESC, members.source_id <> 'local', members.track_id DESC"
        ),
        kind => {
            let completed = if kind == BuiltInCollectionKind::Frequent { "AND completed = 1" } else { "" };
            (format!("collection AS ({HISTORY_ITEMS} WHERE collection_track_id IN (SELECT id FROM track_hits)
                 {completed} GROUP BY collection_track_id, collection_source_id),
                 members AS (SELECT collection.* {SCOPED_HISTORY})"),
             if kind == BuiltInCollectionKind::Frequent { "members.play_count DESC, members.last_history_id DESC, members.track_id" }
             else { "members.last_history_id DESC, members.track_id" })
        }
    };
    let sql = format!(
        "WITH {REQUESTED_SOURCES}, search_term(expr) AS (VALUES (?2)), {TRACK_HITS}, {members}"
    );
    let total = sqlx::query_scalar(&format!("{sql} SELECT count(*) FROM members"))
        .bind(&sources)
        .bind(&expression)
        .fetch_one(&mut *connection)
        .await
        .map_err(|_| LibraryError::database())?;
    let rows = sqlx::query(&format!("{sql} SELECT songs.*, members.track_id AS entry_track_id,
        members.source_id, members.favorite_rating, members.play_count, members.listened_ms, members.last_played_at
        FROM members LEFT JOIN songs ON members.source_id = 'local' AND songs.id = members.track_id
        ORDER BY {order} LIMIT ?3 OFFSET ?4"))
        .bind(sources).bind(expression).bind(query.limit).bind(query.offset)
        .fetch_all(connection).await.map_err(|_| LibraryError::database())?;
    Ok((total, rows))
}

pub(super) fn collection_item_from_row<T>(
    row: &sqlx::sqlite::SqliteRow,
    track: T,
    favorite_rating: Option<i64>,
) -> Result<BuiltInCollectionItem<T>, LibraryError> {
    let play_count = row
        .try_get::<i64, _>("play_count")
        .map_err(|_| LibraryError::database())?;
    let listened_ms = row
        .try_get::<i64, _>("listened_ms")
        .map_err(|_| LibraryError::database())?;
    Ok(BuiltInCollectionItem {
        last_played_at: row
            .try_get("last_played_at")
            .map_err(|_| LibraryError::database())?,
        listened_ms: u64::try_from(listened_ms).map_err(|_| LibraryError::database())?,
        play_count: u64::try_from(play_count).map_err(|_| LibraryError::database())?,
        track,
        favorite_rating,
    })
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
            .expect("open built-in collection fixture");
        crate::database::NATIVE_MIGRATOR
            .run(&pool)
            .await
            .expect("migrate built-in collection fixture");
        sqlx::raw_sql(
            "INSERT INTO songs (
               id, path, file, title, album, artist, genre, bpm, compilation, date, encoder,
               trackTotal, trackNumber, codec, duration, sampleRate, side, startTime,
               favorRating, dateAdded, visualsPath, availability
             ) VALUES
               ('alpha', '/music/alpha.flac', 'alpha.flac', 'Alpha', 'First', 'Artist', '',
                0, 0, '2026', '', 2, 1, 'flac', '0:02:00.000', '44100', 1, 0, 0,
                '2026-08-27', '', 'available'),
               ('beta', '/music/beta.flac', 'beta.flac', 'Beta', 'First', 'Artist', '',
                0, 0, '2026', '', 2, 2, 'flac', '0:02:00.000', '44100', 1, 0, 0,
                '2026-08-27', '', 'available'),
               ('gamma', '/music/gamma.flac', 'gamma.flac', 'Gamma', 'Second', 'Another', '',
                0, 0, '2026', '', 1, 1, 'flac', '0:02:00.000', '44100', 1, 0, 0,
                '2026-08-27', '', 'available'),
               ('hidden', '/music/hidden.flac', 'hidden.flac', 'Hidden', 'Second', 'Another', '',
                0, 0, '2026', '', 1, 1, 'flac', '0:02:00.000', '44100', 1, 0, 0,
                '2026-08-27', '', 'unavailable');
             INSERT INTO play_history (
               track_id, title_snapshot, artist_snapshot, album_snapshot, source_kind,
               started_at, ended_at, updated_at, listened_ms, position_ms, duration_ms,
               completed, open_slot
             ) VALUES
               ('alpha', 'Alpha', 'Artist', 'First', 'context',
                '2026-08-27T01:00:00.000Z', '2026-08-27T01:01:00.000Z',
                '2026-08-27T01:01:00.000Z', 60000, 60000, 120000, 1, NULL),
               ('alpha', 'Alpha', 'Artist', 'First', 'queue',
                '2026-08-27T02:00:00.000Z', '2026-08-27T02:01:00.000Z',
                '2026-08-27T02:01:00.000Z', 70000, 70000, 120000, 1, NULL),
               ('beta', 'Beta', 'Artist', 'First', 'context',
                '2026-08-27T03:00:00.000Z', '2026-08-27T03:00:10.000Z',
                '2026-08-27T03:00:10.000Z', 10000, 10000, 120000, 0, NULL),
               ('hidden', 'Hidden', 'Another', 'Second', 'context',
                '2026-08-27T04:00:00.000Z', '2026-08-27T04:01:00.000Z',
                '2026-08-27T04:01:00.000Z', 60000, 60000, 120000, 1, NULL);",
        )
        .execute(&pool)
        .await
        .expect("load built-in collection fixture");
        pool
    }

    fn query(kind: BuiltInCollectionKind) -> BuiltInCollectionQuery {
        BuiltInCollectionQuery {
            kind,
            limit: 100,
            ..Default::default()
        }
    }

    fn local(track: &CollectionTrack) -> &TrackSummary {
        let CollectionTrack::Local(track) = track else {
            panic!("expected local track")
        };
        track
    }

    #[test]
    fn collection_contract_rejects_unbounded_queries_and_unknown_kinds() {
        assert_eq!(
            BuiltInCollectionQuery {
                limit: 0,
                ..BuiltInCollectionQuery::default()
            }
            .normalize()
            .expect_err("reject zero collection page")
            .code,
            "invalid_query"
        );
        assert_eq!(
            BuiltInCollectionQuery {
                offset: MAX_COLLECTION_OFFSET + 1,
                ..BuiltInCollectionQuery::default()
            }
            .normalize()
            .expect_err("reject unbounded collection offset")
            .code,
            "invalid_query"
        );
        assert!(
            serde_json::from_value::<BuiltInCollectionQuery>(serde_json::json!({
                "kind": "custom_sql",
                "limit": 10,
                "offset": 0
            }))
            .is_err()
        );
        assert_eq!(
            BuiltInCollectionQuery {
                limit: 500,
                ..BuiltInCollectionQuery::default()
            }
            .normalize()
            .expect("clamp collection page")
            .limit,
            MAX_PAGE_SIZE
        );
    }

    #[test]
    fn each_filtered_collection_is_an_ordered_subset_of_its_original_tracks() {
        tauri::async_runtime::block_on(async {
            let pool = fixture().await;
            sqlx::query("UPDATE songs SET favorRating=1 WHERE availability='available'")
                .execute(&pool)
                .await
                .unwrap();
            use BuiltInCollectionKind::*;
            for kind in [Recent, Frequent, Favorites, Unplayed] {
                let all = load_built_in_collection(&pool, query(kind)).await.unwrap();
                for (term, artist, album) in [
                    ("art fir", "Artist", "First"),
                    ("sec ano", "Another", "Second"),
                ] {
                    let matches = load_built_in_collection(
                        &pool,
                        BuiltInCollectionQuery {
                            q: term.into(),
                            ..query(kind)
                        },
                    )
                    .await
                    .unwrap();
                    let expected: Vec<_> = all
                        .items
                        .iter()
                        .filter(|e| {
                            let s = local(&e.track);
                            s.artist == artist && s.album == album
                        })
                        .cloned()
                        .collect();
                    assert_eq!(matches.total as usize, expected.len());
                    let counts = built_in_matches(
                        &mut pool.acquire().await.unwrap(),
                        term,
                        &["local".into()],
                    )
                    .await
                    .unwrap();
                    let count = match kind {
                        Recent => counts.recently_played,
                        Frequent => counts.most_played,
                        Favorites => counts.favorites,
                        Unplayed => counts.never_played,
                    };
                    assert_eq!(matches.total, count);
                    assert_eq!(matches.items, expected);
                }
            }
        });
    }

    #[test]
    fn built_in_collections_are_unique_playable_and_completion_aware() {
        tauri::async_runtime::block_on(async {
            let pool = fixture().await;
            let recent = load_built_in_collection(&pool, query(BuiltInCollectionKind::Recent))
                .await
                .expect("load recently played");
            assert_eq!(recent.total, 2);
            assert_eq!(
                recent
                    .items
                    .iter()
                    .map(|item| local(&item.track).id.as_str())
                    .collect::<Vec<_>>(),
                ["beta", "alpha"]
            );
            assert_eq!(recent.items[0].play_count, 0);
            assert_eq!(recent.items[0].listened_ms, 10_000);
            assert_eq!(recent.items[1].play_count, 2);
            assert_eq!(recent.items[1].listened_ms, 130_000);

            let most = load_built_in_collection(&pool, query(BuiltInCollectionKind::Frequent))
                .await
                .expect("load most played");
            assert_eq!(most.total, 1);
            assert_eq!(local(&most.items[0].track).id, "alpha");
            assert_eq!(most.items[0].play_count, 2);
            assert_eq!(most.items[0].listened_ms, 130_000);

            let never = load_built_in_collection(&pool, query(BuiltInCollectionKind::Unplayed))
                .await
                .expect("load never played");
            assert_eq!(never.total, 1);
            assert_eq!(local(&never.items[0].track).id, "gamma");
            assert_eq!(never.items[0].play_count, 0);
            assert!(never.items[0].last_played_at.is_none());

            let second_recent = load_built_in_collection(
                &pool,
                BuiltInCollectionQuery {
                    kind: BuiltInCollectionKind::Recent,
                    limit: 1,
                    offset: 1,
                    ..Default::default()
                },
            )
            .await
            .expect("page recently played");
            assert_eq!(local(&second_recent.items[0].track).id, "alpha");
        });
    }

    #[test]
    fn collection_revision_changes_with_history_completion_and_catalog_updates() {
        tauri::async_runtime::block_on(async {
            let pool = fixture().await;
            let initial = load_built_in_collection(&pool, query(BuiltInCollectionKind::Recent))
                .await
                .expect("load initial collection revision");
            sqlx::query(
                "INSERT INTO play_history (
                   track_id, title_snapshot, artist_snapshot, album_snapshot, source_kind,
                   ended_at, listened_ms, position_ms, duration_ms, completed, open_slot
                 ) VALUES ('beta', 'Beta', 'Artist', 'First', 'queue',
                           STRFTIME('%Y-%m-%dT%H:%M:%fZ', 'now'), 60000, 60000, 120000, 1, NULL)",
            )
            .execute(&pool)
            .await
            .expect("insert completed history row");
            let history_changed =
                load_built_in_collection(&pool, query(BuiltInCollectionKind::Recent))
                    .await
                    .expect("load history revision");
            assert_ne!(initial.revision, history_changed.revision);

            sqlx::query("UPDATE songs SET title = 'Beta revised' WHERE id = 'beta'")
                .execute(&pool)
                .await
                .expect("update catalog track");
            let catalog_changed =
                load_built_in_collection(&pool, query(BuiltInCollectionKind::Recent))
                    .await
                    .expect("load catalog revision");
            assert_ne!(history_changed.revision, catalog_changed.revision);
            assert_eq!(local(&catalog_changed.items[0].track).title, "Beta revised");
        });
    }

    #[test]
    fn mixed_history_only_groups_proven_aliases_and_never_infers_remote_unplayed() {
        tauri::async_runtime::block_on(async {
            let pool = fixture().await;
            let legacy = "jf_0123456789abcdef_a1";
            let account = "jf_11111111111111111111111111111111_a1";
            let other = "jf_22222222222222222222222222222222_a1";
            for (source, plays) in [(legacy, 3), (account, 2), (other, 1)] {
                for _ in 0..plays {
                    sqlx::query(
                        "INSERT INTO play_history (
                           track_id, catalog_source_id, title_snapshot, artist_snapshot, album_snapshot,
                           source_kind, ended_at, completed, open_slot
                         ) VALUES (?, ?, '', '', '', 'queue', '2026-08-27T04:01:00.000Z', 1, NULL)",
                    )
                    .bind(format!("{source}_0"))
                    .bind(source)
                    .execute(&pool)
                    .await
                    .expect("record source history");
                }
            }
            let mixed = |kind| BuiltInCollectionQuery {
                source_ids: Some(vec![
                    legacy.to_owned(),
                    account.to_owned(),
                    other.to_owned(),
                ]),
                ..query(kind)
            };
            let before = load_built_in_collection(&pool, mixed(BuiltInCollectionKind::Frequent))
                .await
                .unwrap();
            assert_eq!(
                before
                    .items
                    .iter()
                    .map(|item| item.play_count)
                    .collect::<Vec<_>>(),
                [3, 2, 1]
            );
            assert_eq!(before.total, 3);
            sqlx::query(
                "INSERT INTO jellyfin_source_aliases (legacy_namespace, account_key)
                 VALUES ('0123456789abcdef', '11111111111111111111111111111111')",
            )
            .execute(&pool)
            .await
            .unwrap();

            for kind in [
                BuiltInCollectionKind::Recent,
                BuiltInCollectionKind::Frequent,
                BuiltInCollectionKind::Unplayed,
            ] {
                for source in [legacy, account, other] {
                    let page = load_built_in_collection(
                        &pool,
                        BuiltInCollectionQuery {
                            source_ids: Some(vec![source.to_owned()]),
                            ..query(kind)
                        },
                    )
                    .await
                    .unwrap();
                    if kind == BuiltInCollectionKind::Unplayed {
                        assert_eq!(page.total, 0);
                        continue;
                    }
                    let expected_source = if source == legacy { account } else { source };
                    assert_eq!(page.total, 1);
                    assert_eq!(
                        page.items[0].play_count,
                        if expected_source == account { 5 } else { 1 }
                    );
                    assert_eq!(
                        serde_json::to_value(&page.items[0].track).unwrap(),
                        serde_json::json!({
                            "id": format!("{expected_source}_0"), "sourceId": expected_source
                        })
                    );
                    if kind == BuiltInCollectionKind::Frequent {
                        assert_ne!(page.revision, before.revision);
                    }
                }
            }
        });
    }

    #[test]
    fn favorites_are_positive_device_ratings_scoped_to_exact_sources() {
        tauri::async_runtime::block_on(async {
            let pool = fixture().await;
            sqlx::raw_sql(
                "UPDATE songs SET favorRating = 1 WHERE id IN ('alpha', 'hidden');
                 INSERT INTO jellyfin_track_ratings (track_id, source_id, rating) VALUES
                   ('jf_11111111111111111111111111111111_a1_0', 'jf_11111111111111111111111111111111_a1', 2),
                   ('jf_22222222222222222222222222222222_a1_0', 'jf_22222222222222222222222222222222_a1', 1);"
            )
            .execute(&pool)
            .await
            .unwrap();

            let favorites = query(BuiltInCollectionKind::Favorites);
            let all = load_built_in_collection(&pool, favorites.clone())
                .await
                .unwrap();
            assert_eq!(all.total, 3);
            assert_eq!(all.items[0].favorite_rating, Some(2));
            assert_eq!(local(&all.items[1].track).id, "alpha");
            for offset in 0..=all.items.len() {
                for limit in 1..=all.items.len() {
                    let page = load_built_in_collection(
                        &pool,
                        BuiltInCollectionQuery {
                            offset: offset as u32,
                            limit: limit as u32,
                            ..favorites.clone()
                        },
                    )
                    .await
                    .unwrap();
                    assert_eq!(page.total, all.total);
                    assert_eq!(
                        page.items,
                        all.items[offset..(offset + limit).min(all.items.len())]
                    );
                }
            }
            let selected = load_built_in_collection(
                &pool,
                BuiltInCollectionQuery {
                    source_ids: Some(vec!["jf_22222222222222222222222222222222_a1".to_owned()]),
                    ..favorites
                },
            )
            .await
            .unwrap();
            assert_eq!(selected.total, 1);
            assert_eq!(selected.items[0].favorite_rating, Some(1));
            assert!(matches!(
                selected.items[0].track,
                CollectionTrack::Jellyfin { .. }
            ));
        });
    }

    #[test]
    fn collection_query_plans_use_history_and_availability_indexes() {
        tauri::async_runtime::block_on(async {
            let pool = fixture().await;
            let completed = sqlx::query(
                "EXPLAIN QUERY PLAN
                 SELECT track_id FROM play_history
                 WHERE completed = 1 GROUP BY track_id",
            )
            .fetch_all(&pool)
            .await
            .expect("inspect completed history plan")
            .iter()
            .map(|row| row.get::<String, _>("detail"))
            .collect::<Vec<_>>()
            .join(" ");
            assert!(completed.contains("idx_play_history_completed_track"));

            let never = sqlx::query(
                "EXPLAIN QUERY PLAN
                 SELECT id FROM songs
                 WHERE availability = 'available'
                   AND NOT EXISTS (
                     SELECT 1 FROM play_history AS history WHERE history.track_id = songs.id
                   )
                 ORDER BY id LIMIT 100",
            )
            .fetch_all(&pool)
            .await
            .expect("inspect never-played plan")
            .iter()
            .map(|row| row.get::<String, _>("detail"))
            .collect::<Vec<_>>()
            .join(" ");
            assert!(never.contains("idx_songs_availability_filter"));
            assert!(never.contains("idx_play_history_track"));
        });
    }
}
