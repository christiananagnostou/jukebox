use super::query::{
    decode_cursor, encode_cursor, CursorValue, LibraryError, NormalizedTrackQuery, SortDirection,
    SortTerm, TrackAvailability, TrackQuery,
};
use serde::Serialize;
use sqlx::{FromRow, QueryBuilder, Sqlite, SqlitePool};
use std::collections::HashMap;
use unicode_normalization::{char::is_combining_mark, UnicodeNormalization};

#[derive(Clone, Debug, PartialEq, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
#[sqlx(rename_all = "camelCase")]
pub struct TrackSummary {
    pub album: String,
    pub artist: String,
    pub bpm: i64,
    pub codec: String,
    pub compilation: i64,
    pub date: String,
    pub date_added: String,
    pub duration: String,
    pub encoder: String,
    pub favor_rating: i64,
    pub file: String,
    pub genre: String,
    pub id: String,
    pub path: String,
    pub sample_rate: String,
    pub side: i64,
    pub start_time: i64,
    pub title: String,
    pub track_number: i64,
    pub track_total: i64,
    pub visuals_path: String,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackPage {
    pub items: Vec<TrackSummary>,
    pub next_cursor: Option<String>,
    pub revision: i64,
    pub total: i64,
}

const TRACK_SELECT: &str =
    "SELECT id, path, file, title, album, artist, genre, bpm, compilation, date, encoder, \
             trackTotal, trackNumber, codec, duration, sampleRate, side, startTime, favorRating, \
             dateAdded, visualsPath FROM songs";

pub(super) async fn read_revision(
    connection: &mut sqlx::SqliteConnection,
) -> Result<i64, LibraryError> {
    sqlx::query_scalar("SELECT revision FROM catalog_meta WHERE id = 1")
        .fetch_one(connection)
        .await
        .map_err(|_| LibraryError::database())
}

#[derive(Clone)]
pub struct LibraryRepository {
    pool: SqlitePool,
}

impl LibraryRepository {
    pub fn new(pool: SqlitePool) -> Self {
        Self { pool }
    }

    pub(crate) fn pool(&self) -> SqlitePool {
        self.pool.clone()
    }

    pub(crate) async fn initialize_schema(&self) -> Result<(), LibraryError> {
        crate::database::NATIVE_MIGRATOR
            .run(&self.pool)
            .await
            .map_err(|_| LibraryError::database())?;
        Ok(())
    }

    pub async fn query_tracks(&self, query: TrackQuery) -> Result<TrackPage, LibraryError> {
        let query = query.normalize()?;
        let mut transaction = self
            .pool
            .begin()
            .await
            .map_err(|_| LibraryError::database())?;
        let revision = read_revision(&mut transaction).await?;
        let cursor = match query.cursor.as_deref() {
            Some(cursor) => Some(decode_cursor(cursor, &query, revision)?),
            None => None,
        };
        let search = fts_expression(&query.q).map(|expression| {
            if query.album.as_ref().is_some_and(|album| !album.is_empty()) {
                format!("{{title artist file}} : ({expression})")
            } else {
                expression
            }
        });

        let mut count_query = QueryBuilder::<Sqlite>::new("SELECT COUNT(*) FROM songs");
        push_track_filters(&mut count_query, &query, search.as_deref(), None);
        let total: i64 = count_query
            .build_query_scalar()
            .fetch_one(&mut *transaction)
            .await
            .map_err(|_| LibraryError::database())?;

        let mut page_query = QueryBuilder::<Sqlite>::new(TRACK_SELECT);
        let has_filter = push_track_filters(&mut page_query, &query, search.as_deref(), None);
        let terms = query.sort.terms();
        if let Some((values, last_song_id)) = cursor.as_ref() {
            page_query.push(if has_filter { " AND (" } else { " WHERE (" });
            push_keyset_condition(
                &mut page_query,
                terms,
                values,
                last_song_id,
                query.direction,
            );
            page_query.push(")");
        }
        page_query.push(" ORDER BY ");
        let order = query.direction.sql();
        for term in terms {
            page_query.push(term.expression()).push(order).push(", ");
        }
        page_query.push("id COLLATE BINARY").push(order);
        page_query
            .push(" LIMIT ")
            .push_bind(i64::from(query.limit) + 1);
        if let Some(offset) = query.offset {
            page_query.push(" OFFSET ").push_bind(i64::from(offset));
        }

        let mut items = page_query
            .build_query_as::<TrackSummary>()
            .fetch_all(&mut *transaction)
            .await
            .map_err(|_| LibraryError::database())?;
        transaction
            .commit()
            .await
            .map_err(|_| LibraryError::database())?;

        let has_next = items.len() > query.limit as usize;
        items.truncate(query.limit as usize);
        let next_cursor = if has_next {
            let last = items.last().ok_or_else(LibraryError::database)?;
            Some(encode_cursor(
                &query,
                revision,
                terms.iter().map(|term| term.value(last)).collect(),
                last.id.clone(),
            )?)
        } else {
            None
        };

        Ok(TrackPage {
            items,
            next_cursor,
            revision,
            total,
        })
    }

    pub(crate) async fn tracks_by_ids(
        &self,
        track_ids: &[String],
    ) -> Result<Vec<TrackSummary>, LibraryError> {
        let mut tracks = HashMap::with_capacity(track_ids.len());
        for chunk in track_ids.chunks(500) {
            let mut builder = QueryBuilder::<Sqlite>::new(TRACK_SELECT);
            builder.push(" WHERE availability = 'available' AND id IN (");
            let mut separated = builder.separated(", ");
            for track_id in chunk {
                separated.push_bind(track_id);
            }
            separated.push_unseparated(")");
            let rows = builder
                .build_query_as::<TrackSummary>()
                .fetch_all(&self.pool)
                .await
                .map_err(|_| LibraryError::database())?;
            for track in rows {
                tracks.insert(track.id.clone(), track);
            }
        }
        let mut remaining = HashMap::with_capacity(track_ids.len());
        for track_id in track_ids {
            *remaining.entry(track_id.as_str()).or_insert(0_usize) += 1;
        }
        let mut ordered = Vec::with_capacity(track_ids.len());
        for track_id in track_ids {
            let Some(count) = remaining.get_mut(track_id.as_str()) else {
                continue;
            };
            let track = if *count > 1 {
                tracks.get(track_id).cloned()
            } else {
                tracks.remove(track_id)
            };
            *count -= 1;
            if let Some(track) = track {
                ordered.push(track);
            }
        }
        Ok(ordered)
    }
}

#[derive(Clone, Copy, PartialEq)]
pub(super) enum FilterExclusion {
    Codec,
    Genre,
    Year,
}

pub(super) fn push_track_filters(
    builder: &mut QueryBuilder<'_, Sqlite>,
    query: &NormalizedTrackQuery,
    search: Option<&str>,
    excluded: Option<FilterExclusion>,
) -> bool {
    let mut has_filter = push_search(builder, search, false);
    has_filter = push_exact_filter(builder, "artist", query.artist.as_deref(), has_filter);
    has_filter = push_exact_filter(builder, "album", query.album.as_deref(), has_filter);
    if let Some(compilation) = query.compilation {
        builder
            .push(if has_filter { " AND " } else { " WHERE " })
            .push("(compilation <> 0) = ")
            .push_bind(compilation);
        has_filter = true;
    }
    if excluded != Some(FilterExclusion::Codec) {
        has_filter = push_nocase_filter(builder, "codec", query.codec.as_deref(), has_filter);
    }
    if excluded != Some(FilterExclusion::Genre) {
        has_filter = push_nocase_filter(builder, "genre", query.genre.as_deref(), has_filter);
    }
    has_filter = push_availability_filter(builder, query.availability, has_filter);
    has_filter = push_minimum_filter(
        builder,
        "favorRating",
        query.min_favorite_rating,
        has_filter,
    );
    if excluded != Some(FilterExclusion::Year) {
        has_filter =
            push_exact_integer_filter(builder, "CAST(date AS INTEGER)", query.year, has_filter);
    }
    push_storage_filter(
        builder,
        query.root_id,
        query.path_prefix.as_deref(),
        query.availability == TrackAvailability::Any,
        has_filter,
    )
}

pub(super) fn push_search(
    builder: &mut QueryBuilder<'_, Sqlite>,
    search: Option<&str>,
    has_where: bool,
) -> bool {
    if let Some(search) = search {
        builder
            .push(if has_where { " AND " } else { " WHERE " })
            .push("id IN (SELECT song_id FROM songs_fts WHERE songs_fts MATCH ")
            .push_bind(search.to_owned())
            .push(")");
        true
    } else {
        has_where
    }
}

pub(crate) fn search_terms(query: &str) -> Vec<(String, bool)> {
    let normalized: String = query.nfkc().collect();
    let mut tokens = Vec::new();
    let word_character = |c: char| c.is_alphanumeric() || is_combining_mark(c);
    for part in normalized.split_whitespace() {
        let last_is_prefix = part.trim_matches('"').ends_with(word_character);
        let mut words = part
            .split(|c| !word_character(c))
            .filter(|w| w.chars().any(char::is_alphanumeric))
            .peekable();
        while let Some(word) = words.next() {
            // A trailing delimiter finishes the word, e.g. 100% must not match 1000.
            tokens.push((word.to_owned(), words.peek().is_some() || last_is_prefix));
        }
    }
    tokens
}

pub(crate) fn fts_expression(query: &str) -> Option<String> {
    if query.trim().is_empty() {
        return None;
    }
    let tokens = search_terms(query)
        .into_iter()
        .map(|(word, prefix)| {
            let suffix = if prefix { "*" } else { "" };
            format!("\"{word}\"{suffix}")
        })
        .collect::<Vec<_>>();
    // A punctuation-only search has zero hits. Only a blank query means browse everything.
    Some(if tokens.is_empty() {
        "\"\"".into()
    } else {
        tokens.join(" AND ")
    })
}

pub(super) fn push_exact_filter(
    builder: &mut QueryBuilder<'_, Sqlite>,
    column: &'static str,
    value: Option<&str>,
    has_where: bool,
) -> bool {
    if let Some(value) = value {
        builder
            .push(if has_where { " AND " } else { " WHERE " })
            .push(column)
            .push(" = ")
            .push_bind(value.to_owned());
        true
    } else {
        has_where
    }
}

fn push_nocase_filter(
    builder: &mut QueryBuilder<'_, Sqlite>,
    column: &'static str,
    value: Option<&str>,
    has_where: bool,
) -> bool {
    if let Some(value) = value {
        builder
            .push(if has_where { " AND " } else { " WHERE " })
            .push(column)
            .push(" COLLATE NOCASE = ")
            .push_bind(value.to_owned());
        true
    } else {
        has_where
    }
}

fn push_availability_filter(
    builder: &mut QueryBuilder<'_, Sqlite>,
    availability: TrackAvailability,
    has_where: bool,
) -> bool {
    let value = match availability {
        TrackAvailability::Available => "available",
        TrackAvailability::Unavailable => "unavailable",
        TrackAvailability::Any => return has_where,
    };
    builder
        .push(if has_where { " AND " } else { " WHERE " })
        .push("availability = ")
        .push_bind(value);
    true
}

fn push_minimum_filter(
    builder: &mut QueryBuilder<'_, Sqlite>,
    expression: &'static str,
    value: Option<i64>,
    has_where: bool,
) -> bool {
    if let Some(value) = value {
        builder
            .push(if has_where { " AND " } else { " WHERE " })
            .push(expression)
            .push(" >= ")
            .push_bind(value);
        true
    } else {
        has_where
    }
}

fn push_exact_integer_filter(
    builder: &mut QueryBuilder<'_, Sqlite>,
    expression: &'static str,
    value: Option<i64>,
    has_where: bool,
) -> bool {
    if let Some(value) = value {
        builder
            .push(if has_where { " AND " } else { " WHERE " })
            .push(expression)
            .push(" = ")
            .push_bind(value);
        true
    } else {
        has_where
    }
}

fn push_storage_filter(
    builder: &mut QueryBuilder<'_, Sqlite>,
    root_id: Option<i64>,
    path_prefix: Option<&str>,
    default_to_available: bool,
    has_where: bool,
) -> bool {
    let Some(root_id) = root_id else {
        return has_where;
    };
    builder.push(if has_where { " AND " } else { " WHERE " });
    if root_id == 0 {
        builder.push("root_id IS NULL");
        if default_to_available {
            builder.push(" AND availability = 'available'");
        }
        if let Some(song_id) = path_prefix {
            builder.push(" AND id = ").push_bind(song_id.to_owned());
        }
        return true;
    }
    builder.push("root_id = ").push_bind(root_id);
    if default_to_available {
        builder.push(" AND availability = 'available'");
    }
    if let Some(path_prefix) = path_prefix {
        builder
            .push(" AND (normalized_path = ")
            .push_bind(path_prefix.to_owned())
            .push(" OR (normalized_path >= ")
            .push_bind(format!("{path_prefix}/"))
            .push(" AND normalized_path < ")
            .push_bind(format!("{path_prefix}0"))
            .push("))");
    }
    true
}

impl SortTerm {
    fn expression(self) -> &'static str {
        match self {
            Self::Artist => "artist COLLATE NOCASE",
            Self::Album => "album COLLATE NOCASE",
            Self::Title => "title COLLATE NOCASE",
            Self::Side => "side",
            Self::TrackNumber => "trackNumber",
            Self::Date => "CAST(date AS INTEGER)",
            Self::DateAdded => "dateAdded",
            Self::Favorite => "favorRating",
            Self::SampleRate => "CAST(sampleRate AS INTEGER)",
        }
    }

    fn value(self, track: &TrackSummary) -> CursorValue {
        match self {
            Self::Artist => CursorValue::Text(track.artist.clone()),
            Self::Album => CursorValue::Text(track.album.clone()),
            Self::Title => CursorValue::Text(track.title.clone()),
            Self::Side => CursorValue::Integer(track.side),
            Self::TrackNumber => CursorValue::Integer(track.track_number),
            Self::Date => CursorValue::Integer(track.date.parse().unwrap_or(0)),
            Self::DateAdded => CursorValue::Text(track.date_added.clone()),
            Self::Favorite => CursorValue::Integer(track.favor_rating),
            Self::SampleRate => CursorValue::Integer(track.sample_rate.parse().unwrap_or(0)),
        }
    }
}

fn push_keyset_condition(
    builder: &mut QueryBuilder<'_, Sqlite>,
    terms: &[SortTerm],
    values: &[CursorValue],
    last_song_id: &str,
    direction: SortDirection,
) {
    let comparison = match direction {
        SortDirection::Asc => " > ",
        SortDirection::Desc => " < ",
    };
    for level in 0..=terms.len() {
        if level > 0 {
            builder.push(" OR ");
        }
        builder.push("(");
        for previous in 0..level {
            builder.push(terms[previous].expression()).push(" = ");
            push_cursor_bind(builder, &values[previous]);
            builder.push(" AND ");
        }
        if level == terms.len() {
            builder
                .push("id COLLATE BINARY")
                .push(comparison)
                .push_bind(last_song_id.to_owned());
        } else {
            builder.push(terms[level].expression()).push(comparison);
            push_cursor_bind(builder, &values[level]);
        }
        builder.push(")");
    }
}

fn push_cursor_bind(builder: &mut QueryBuilder<'_, Sqlite>, value: &CursorValue) {
    match value {
        CursorValue::Integer(value) => {
            builder.push_bind(*value);
        }
        CursorValue::Text(value) => {
            builder.push_bind(value.clone());
        }
    }
}

pub(super) fn track_from_row(row: &sqlx::sqlite::SqliteRow) -> Result<TrackSummary, LibraryError> {
    TrackSummary::from_row(row).map_err(|_| LibraryError::database())
}

#[cfg(test)]
mod tests {
    use super::super::query::TrackSort;
    use super::*;
    use sqlx::Row;
    use tauri::async_runtime::block_on;

    const SORTS: [TrackSort; 9] = [
        TrackSort::Default,
        TrackSort::Album,
        TrackSort::Artist,
        TrackSort::Date,
        TrackSort::DateAdded,
        TrackSort::Favorite,
        TrackSort::SampleRate,
        TrackSort::Title,
        TrackSort::Track,
    ];

    async fn repository() -> LibraryRepository {
        let pool = crate::database::empty_test_pool().await;
        sqlx::raw_sql(crate::database::INITIAL_SCHEMA)
            .execute(&pool)
            .await
            .expect("apply initial schema");
        sqlx::raw_sql(crate::database::CATALOG_QUERY_SCHEMA)
            .execute(&pool)
            .await
            .expect("apply catalog query schema");
        for index in 0..23 {
            sqlx::query(
                "INSERT INTO songs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .bind(format!("song-{index:02}"))
            .bind(format!("/music/song-{index:02}.flac"))
            .bind(format!("song-{index:02}.flac"))
            .bind(if index < 3 { "Duplicate".to_owned() } else { format!("Song {index:02}") })
            .bind(if index == 22 { "Unicode" } else { "Album" })
            .bind(if index == 22 { "Björk" } else { "Artist" })
            .bind(if index % 2 == 0 { "Ambient" } else { "Jazz" })
            .bind((80 + index) as i64)
            .bind((index % 2) as i64)
            .bind(if index % 3 == 0 { "2025" } else { "2026" })
            .bind("Fixture encoder")
            .bind(23_i64)
            .bind((index % 5) as i64)
            .bind(if index % 2 == 0 { "flac" } else { "mp3" })
            .bind("0:01:00.000")
            .bind("44100")
            .bind((index % 2 + 1) as i64)
            .bind(0_i64)
            .bind((index % 3) as i64)
            .bind(format!("2026-08-{:02}", index + 1))
            .bind("")
            .execute(&pool)
            .await
            .expect("insert repository fixture song");
        }
        sqlx::raw_sql(crate::database::LIBRARY_SCAN_SCHEMA)
            .execute(&pool)
            .await
            .expect("apply library availability schema");
        sqlx::query("UPDATE songs SET availability = 'unavailable' WHERE id = 'song-20'")
            .execute(&pool)
            .await
            .expect("mark unavailable repository fixture");
        sqlx::raw_sql(crate::database::LIBRARY_FILTERS_SCHEMA)
            .execute(&pool)
            .await
            .expect("apply library filter schema");
        LibraryRepository::new(pool)
    }

    #[test]
    fn pages_have_stable_continuity_without_duplicates_or_omissions() {
        block_on(async {
            let repository = repository().await;
            let mut cursor = None;
            let mut ids = Vec::new();
            let mut revisions = Vec::new();
            loop {
                let page = repository
                    .query_tracks(TrackQuery {
                        cursor,
                        limit: 5,
                        ..TrackQuery::default()
                    })
                    .await
                    .expect("query page");
                revisions.push(page.revision);
                ids.extend(page.items.into_iter().map(|track| track.id));
                cursor = page.next_cursor;
                if cursor.is_none() {
                    break;
                }
            }

            let unique = ids.iter().collect::<std::collections::HashSet<_>>();
            assert_eq!(ids.len(), 23);
            assert_eq!(unique.len(), 23);
            assert!(revisions.iter().all(|revision| *revision == 24));
        });
    }

    #[test]
    fn direct_seeks_and_their_cursors_match_ordered_slices() {
        block_on(async {
            let repository = repository().await;
            for sort in SORTS {
                for direction in [SortDirection::Asc, SortDirection::Desc] {
                    let query = TrackQuery {
                        sort,
                        direction,
                        limit: 100,
                        ..TrackQuery::default()
                    };
                    let all = repository.query_tracks(query.clone()).await.unwrap();
                    for offset in [0_u32, 1, 5, 20, 23, 90] {
                        let query = TrackQuery {
                            offset: Some(offset),
                            limit: 3,
                            ..query.clone()
                        };
                        let page = repository.query_tracks(query.clone()).await.unwrap();
                        let start = (offset as usize).min(all.items.len());
                        let end = (start + 3).min(all.items.len());
                        assert_eq!(
                            page.items,
                            all.items[start..end],
                            "{sort:?} {direction:?} {offset}"
                        );
                        assert_eq!(page.total, all.total);
                        assert_eq!(page.revision, all.revision);
                        assert_eq!(page.next_cursor.is_some(), end < all.items.len());
                        if let Some(cursor) = page.next_cursor {
                            let next = repository
                                .query_tracks(TrackQuery {
                                    cursor: Some(cursor),
                                    offset: None,
                                    ..query
                                })
                                .await
                                .unwrap();
                            assert_eq!(next.items, all.items[end..(end + 3).min(all.items.len())]);
                        }
                    }
                }
            }
        });
    }

    #[test]
    fn exact_album_filters_partition_mixed_same_name_rows() {
        block_on(async {
            let repository = repository().await;
            let query = TrackQuery {
                album: Some("Album".into()),
                limit: 100,
                ..TrackQuery::default()
            };
            let all = repository.query_tracks(query.clone()).await.unwrap();
            for (compilation, artist) in [(true, None), (false, Some("Artist".into()))] {
                let page = repository
                    .query_tracks(TrackQuery {
                        compilation: Some(compilation),
                        artist,
                        ..query.clone()
                    })
                    .await
                    .unwrap();
                let expected: Vec<_> = all
                    .items
                    .iter()
                    .filter(|item| (item.compilation != 0) == compilation)
                    .cloned()
                    .collect();
                assert!(!expected.is_empty());
                assert_eq!(page.items, expected);
                assert_eq!(page.total as usize, expected.len());
            }
        });
    }

    #[test]
    fn search_is_fts_backed_unicode_safe_and_bounded() {
        block_on(async {
            let repository = repository().await;
            let page = repository
                .query_tracks(TrackQuery {
                    limit: 1000,
                    q: "Björk".to_owned(),
                    ..TrackQuery::default()
                })
                .await
                .expect("query Unicode search");

            assert_eq!(page.items.len(), 1);
            assert_eq!(page.items[0].artist, "Björk");
            assert_eq!(page.total, 1);
            assert_eq!(page.next_cursor, None);
        });
    }

    #[test]
    fn metadata_and_indexed_filters_compose_without_renderer_defaults() {
        block_on(async {
            let repository = repository().await;
            let page = repository
                .query_tracks(TrackQuery {
                    availability: TrackAvailability::Available,
                    codec: Some("FLAC".to_owned()),
                    genre: Some("ambient".to_owned()),
                    min_favorite_rating: Some(1),
                    q: "Ambient".to_owned(),
                    year: Some(2026),
                    ..TrackQuery::default()
                })
                .await
                .expect("query composed metadata filters");

            assert!(page.total > 0);
            assert!(page.items.iter().all(|track| {
                track.codec.eq_ignore_ascii_case("flac")
                    && track.genre.eq_ignore_ascii_case("ambient")
                    && track.date == "2026"
                    && track.favor_rating >= 1
                    && track.bpm > 0
                    && track.compilation >= 0
                    && track.encoder == "Fixture encoder"
                    && track.track_total == 23
            }));

            let unavailable = repository
                .query_tracks(TrackQuery {
                    availability: TrackAvailability::Unavailable,
                    ..TrackQuery::default()
                })
                .await
                .expect("query unavailable tracks");
            assert_eq!(unavailable.total, 1);
            assert_eq!(unavailable.items[0].id, "song-20");

            let root_id: i64 = sqlx::query_scalar(
                "INSERT INTO library_roots (path, canonical_path) VALUES ('/music', '/music')
                 RETURNING id",
            )
            .fetch_one(&repository.pool)
            .await
            .expect("insert filter fixture root");
            sqlx::query(
                "UPDATE songs SET root_id = ?, normalized_path = 'song-20.flac'
                 WHERE id = 'song-20'",
            )
            .bind(root_id)
            .execute(&repository.pool)
            .await
            .expect("attach unavailable track to root");
            let unavailable_in_root = repository
                .query_tracks(TrackQuery {
                    availability: TrackAvailability::Unavailable,
                    root_id: Some(root_id),
                    ..TrackQuery::default()
                })
                .await
                .expect("query unavailable track within root");
            assert_eq!(unavailable_in_root.total, 1);
            assert_eq!(unavailable_in_root.items[0].id, "song-20");
        });
    }

    #[test]
    fn playback_track_resolution_is_bounded_to_requested_available_ids_and_preserves_order() {
        block_on(async {
            let repository = repository().await;
            sqlx::query("UPDATE songs SET availability = 'unavailable' WHERE id = 'song-01'")
                .execute(&repository.pool())
                .await
                .expect("mark fixture track unavailable");
            let tracks = repository
                .tracks_by_ids(&[
                    "song-02".to_owned(),
                    "song-01".to_owned(),
                    "missing".to_owned(),
                    "song-00".to_owned(),
                    "song-02".to_owned(),
                ])
                .await
                .expect("resolve playback tracks");

            assert_eq!(
                tracks
                    .iter()
                    .map(|track| track.id.as_str())
                    .collect::<Vec<_>>(),
                vec!["song-02", "song-00", "song-02"]
            );
        });
    }

    #[test]
    fn exact_artist_and_album_filters_bound_drill_down_queries() {
        block_on(async {
            let repository = repository().await;
            let artist = repository
                .query_tracks(TrackQuery {
                    artist: Some("Björk".to_owned()),
                    limit: 100,
                    ..TrackQuery::default()
                })
                .await
                .expect("filter artist tracks");
            assert_eq!(artist.total, 1);
            assert_eq!(artist.items[0].artist, "Björk");

            let album = repository
                .query_tracks(TrackQuery {
                    album: Some("Album".to_owned()),
                    artist: Some("Artist".to_owned()),
                    limit: 100,
                    ..TrackQuery::default()
                })
                .await
                .expect("filter album tracks");
            assert_eq!(album.total, 22);
            assert!(album
                .items
                .iter()
                .all(|track| track.artist == "Artist" && track.album == "Album"));
        });
    }

    #[test]
    fn stale_cursor_is_rejected_after_any_catalog_mutation() {
        block_on(async {
            let repository = repository().await;
            let first = repository
                .query_tracks(TrackQuery {
                    limit: 5,
                    ..TrackQuery::default()
                })
                .await
                .expect("query first page");
            sqlx::query("UPDATE songs SET title = title || ' changed' WHERE id = 'song-00'")
                .execute(&repository.pool)
                .await
                .expect("mutate catalog");

            let error = repository
                .query_tracks(TrackQuery {
                    cursor: first.next_cursor,
                    limit: 5,
                    ..TrackQuery::default()
                })
                .await
                .expect_err("reject stale page");

            assert_eq!(error.code, "stale_cursor");
        });
    }

    #[test]
    fn every_sort_direction_preserves_page_continuity() {
        block_on(async {
            let repository = repository().await;
            for sort in SORTS {
                for direction in [SortDirection::Asc, SortDirection::Desc] {
                    let first = repository
                        .query_tracks(TrackQuery {
                            direction,
                            limit: 7,
                            sort,
                            ..TrackQuery::default()
                        })
                        .await
                        .expect("query first sorted page");
                    let second = repository
                        .query_tracks(TrackQuery {
                            cursor: first.next_cursor.clone(),
                            direction,
                            limit: 7,
                            sort,
                            ..TrackQuery::default()
                        })
                        .await
                        .expect("query second sorted page");
                    assert_eq!(first.items.len(), 7);
                    assert_eq!(second.items.len(), 7);
                    assert!(first
                        .items
                        .iter()
                        .all(|left| second.items.iter().all(|right| left.id != right.id)));
                }
            }
        });
    }

    #[test]
    fn invalid_sort_names_fail_contract_deserialization() {
        let result = serde_json::from_value::<TrackQuery>(serde_json::json!({
            "sort": "not_a_sort"
        }));

        assert!(result.is_err());
    }

    #[test]
    fn representative_query_plans_keep_browse_and_search_indexed() {
        block_on(async {
            let repository = repository().await;
            let browse_plan = sqlx::query(
                "EXPLAIN QUERY PLAN
                 SELECT id, path, file, title, album, artist, date, trackNumber, codec,
                        duration, sampleRate, side, startTime, favorRating, dateAdded, visualsPath
                 FROM songs
                 ORDER BY artist COLLATE NOCASE, album COLLATE NOCASE, side,
                          trackNumber, title COLLATE NOCASE, id COLLATE BINARY
                 LIMIT 101",
            )
            .fetch_all(&repository.pool)
            .await
            .expect("explain indexed browse")
            .into_iter()
            .map(|row| {
                row.try_get::<String, _>("detail")
                    .expect("read plan detail")
            })
            .collect::<Vec<_>>()
            .join("\n");
            assert!(browse_plan.contains("idx_songs_default_browse"));
            assert!(!browse_plan.contains("USE TEMP B-TREE"));

            let search_plan = sqlx::query(
                r#"EXPLAIN QUERY PLAN
                   SELECT id, path, file, title, album, artist, date, trackNumber, codec,
                          duration, sampleRate, side, startTime, favorRating, dateAdded, visualsPath
                   FROM songs
                   WHERE id IN (
                     SELECT song_id FROM songs_fts WHERE songs_fts MATCH '"Björk"'
                   )
                   ORDER BY artist COLLATE NOCASE, album COLLATE NOCASE, side,
                            trackNumber, title COLLATE NOCASE, id COLLATE BINARY
                   LIMIT 101"#,
            )
            .fetch_all(&repository.pool)
            .await
            .expect("explain FTS search")
            .into_iter()
            .map(|row| {
                row.try_get::<String, _>("detail")
                    .expect("read plan detail")
            })
            .collect::<Vec<_>>()
            .join("\n");
            assert!(search_plan.contains("VIRTUAL TABLE INDEX"));

            for (name, sql, expected_index) in [
                (
                    "genre",
                    "EXPLAIN QUERY PLAN SELECT id FROM songs WHERE genre COLLATE NOCASE = 'Ambient'",
                    "idx_songs_genre_filter",
                ),
                (
                    "codec",
                    "EXPLAIN QUERY PLAN SELECT id FROM songs WHERE codec COLLATE NOCASE = 'flac'",
                    "idx_songs_codec_filter",
                ),
                (
                    "year",
                    "EXPLAIN QUERY PLAN SELECT id FROM songs WHERE CAST(date AS INTEGER) = 2026",
                    "idx_songs_year_filter",
                ),
                (
                    "availability",
                    "EXPLAIN QUERY PLAN SELECT id FROM songs WHERE availability = 'available'",
                    "idx_songs_availability_filter",
                ),
            ] {
                let plan = sqlx::query(sql)
                    .fetch_all(&repository.pool)
                    .await
                    .unwrap_or_else(|_| panic!("explain indexed {name} filter"))
                    .into_iter()
                    .map(|row| {
                        row.try_get::<String, _>("detail")
                            .expect("read filter plan detail")
                    })
                    .collect::<Vec<_>>()
                    .join("\n");
                assert!(
                    plan.contains(expected_index),
                    "{name} filter did not use {expected_index}: {plan}"
                );
            }
        });
    }
}
