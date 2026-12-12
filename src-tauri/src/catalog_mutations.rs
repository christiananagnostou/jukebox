use crate::jellyfin::{JellyfinError, JellyfinState};
use crate::library::LibraryState;
use crate::music_source::JellyfinItemRef;
use serde::Deserialize;
use sqlx::{QueryBuilder, Row, Sqlite, SqlitePool};
use std::collections::BTreeSet;

const UPSERT_CHUNK_SIZE: usize = 100;
const DELETE_CHUNK_SIZE: usize = 200;

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogSongInput {
    id: String,
    path: String,
    file: String,
    title: String,
    album: String,
    artist: String,
    genre: String,
    bpm: i64,
    compilation: i64,
    date: String,
    encoder: String,
    track_total: i64,
    track_number: i64,
    codec: String,
    duration: String,
    sample_rate: String,
    side: i64,
    start_time: i64,
    favor_rating: i64,
    date_added: String,
    visuals_path: String,
}

impl LibraryState {
    async fn catalog_mutation_pool(&self) -> Result<SqlitePool, String> {
        self.ensure_initialized()
            .await
            .map_err(|error| error.message)?;
        Ok(self.pool())
    }

    async fn upsert_catalog_songs(&self, songs: &[CatalogSongInput]) -> Result<(), String> {
        if songs.is_empty() {
            return Ok(());
        }
        upsert_songs_in_pool(&self.catalog_mutation_pool().await?, songs, |_| Ok(())).await?;
        self.collect_artwork_cache().await;
        Ok(())
    }

    async fn delete_catalog_songs(&self, ids: &[String]) -> Result<(), String> {
        if ids.is_empty() {
            return Ok(());
        }
        delete_songs_in_pool(&self.catalog_mutation_pool().await?, ids, |_| Ok(())).await?;
        self.collect_artwork_cache().await;
        Ok(())
    }

    async fn clear_catalog_songs(&self) -> Result<(), String> {
        clear_songs_in_pool(&self.catalog_mutation_pool().await?).await?;
        self.collect_artwork_cache().await;
        Ok(())
    }

    async fn set_favorite_rating(&self, id: &str, rating: i64) -> Result<(), String> {
        if !(0..=2).contains(&rating) {
            return Err("Favorite rating must be between 0 and 2.".to_string());
        }
        update_favorite_rating_in_pool(&self.catalog_mutation_pool().await?, id, rating).await
    }
}

#[tauri::command]
pub async fn upsert_songs(
    library: tauri::State<'_, LibraryState>,
    songs: Vec<CatalogSongInput>,
) -> Result<(), String> {
    library.upsert_catalog_songs(&songs).await
}

#[tauri::command]
pub async fn delete_songs(
    library: tauri::State<'_, LibraryState>,
    ids: Vec<String>,
) -> Result<(), String> {
    library.delete_catalog_songs(&ids).await
}

#[tauri::command]
pub async fn clear_library_songs(library: tauri::State<'_, LibraryState>) -> Result<(), String> {
    library.clear_catalog_songs().await
}

#[tauri::command]
pub async fn update_favorite_rating(
    library: tauri::State<'_, LibraryState>,
    id: String,
    rating: i64,
) -> Result<(), String> {
    library.set_favorite_rating(&id, rating).await
}

#[tauri::command]
pub async fn update_jellyfin_favorite_rating(
    library: tauri::State<'_, LibraryState>,
    jellyfin: tauri::State<'_, JellyfinState>,
    id: String,
    rating: i64,
) -> Result<(), JellyfinError> {
    let Some(reference) = JellyfinItemRef::parse(&id) else {
        return Err(JellyfinError::new(
            "invalid_query",
            "Choose a Jellyfin track.",
        ));
    };
    if !(0..=2).contains(&rating) {
        return Err(JellyfinError::new(
            "invalid_query",
            "Favorite rating must be between 0 and 2.",
        ));
    }
    let canonical_id = jellyfin.favorite_track_id(&id).await?;
    let tracks = jellyfin.playlist_tracks(std::slice::from_ref(&id)).await?;
    let Some((source_id, _)) = tracks.get(&id) else {
        return Err(JellyfinError::new(
            "missing",
            "The selected track is no longer available in Jellyfin.",
        ));
    };
    let expected_id = format!("{source_id}_{}", reference.item);
    if canonical_id != expected_id {
        return Err(JellyfinError::new(
            "disconnected",
            "The Jellyfin account changed. Try rating the track again.",
        ));
    }
    let pool = library
        .catalog_mutation_pool()
        .await
        .map_err(|_| favorite_ratings_unavailable())?;
    update_jellyfin_rating(&pool, &canonical_id, source_id, rating)
        .await
        .map_err(|_| favorite_ratings_unavailable())
}

#[tauri::command]
pub async fn get_jellyfin_favorite_rating(
    library: tauri::State<'_, LibraryState>,
    jellyfin: tauri::State<'_, JellyfinState>,
    id: String,
) -> Result<i64, JellyfinError> {
    let canonical_id = jellyfin.favorite_track_id(&id).await?;
    let pool = library
        .catalog_mutation_pool()
        .await
        .map_err(|_| favorite_ratings_unavailable())?;
    sqlx::query_scalar("SELECT rating FROM jellyfin_track_ratings WHERE track_id = ?")
        .bind(canonical_id)
        .fetch_optional(&pool)
        .await
        .map(|rating| rating.unwrap_or(0))
        .map_err(|_| favorite_ratings_unavailable())
}

fn favorite_ratings_unavailable() -> JellyfinError {
    JellyfinError::new(
        "database_unavailable",
        "Jukebox favorite ratings are temporarily unavailable.",
    )
}

async fn update_jellyfin_rating(
    pool: &SqlitePool,
    track_id: &str,
    source_id: &str,
    rating: i64,
) -> Result<(), sqlx::Error> {
    let mut transaction = pool.begin().await?;
    let updated = if rating == 0 {
        sqlx::query("DELETE FROM jellyfin_track_ratings WHERE track_id = ?")
            .bind(track_id)
            .execute(&mut *transaction)
            .await?
    } else {
        sqlx::query(
            "INSERT INTO jellyfin_track_ratings (track_id, source_id, rating) VALUES (?, ?, ?)
             ON CONFLICT(track_id) DO UPDATE SET rating = excluded.rating
             WHERE rating <> excluded.rating",
        )
        .bind(track_id)
        .bind(source_id)
        .bind(rating)
        .execute(&mut *transaction)
        .await?
    };
    if updated.rows_affected() > 0 {
        sqlx::query(
            "UPDATE catalog_meta SET jellyfin_ratings_revision = jellyfin_ratings_revision + 1
             WHERE id = 1",
        )
        .execute(&mut *transaction)
        .await?;
    }
    transaction.commit().await
}

async fn update_favorite_rating_in_pool(
    pool: &SqlitePool,
    id: &str,
    rating: i64,
) -> Result<(), String> {
    if !(0..=2).contains(&rating) {
        return Err("Favorite rating must be between 0 and 2.".to_string());
    }

    let result = sqlx::query("UPDATE songs SET favorRating = ? WHERE id = ?")
        .bind(rating)
        .bind(id)
        .execute(pool)
        .await
        .map_err(|error| format!("Could not update favorite rating: {error}"))?;
    if result.rows_affected() == 0 {
        return Err("The selected track is no longer in the library.".to_string());
    }
    Ok(())
}

async fn upsert_songs_in_pool<F>(
    pool: &SqlitePool,
    songs: &[CatalogSongInput],
    mut after_chunk: F,
) -> Result<(), String>
where
    F: FnMut(usize) -> Result<(), String>,
{
    if songs.is_empty() {
        return Ok(());
    }

    let mut transaction = pool
        .begin()
        .await
        .map_err(|error| format!("Could not start library update: {error}"))?;

    for (chunk_index, chunk) in songs.chunks(UPSERT_CHUNK_SIZE).enumerate() {
        let mut query = QueryBuilder::<Sqlite>::new(
            "INSERT INTO songs (
                id, path, file, title, album, artist, genre, bpm, compilation, date, encoder,
                trackTotal, trackNumber, codec, duration, sampleRate, side, startTime,
                favorRating, dateAdded, visualsPath
            ) ",
        );
        query.push_values(chunk, |mut row, song| {
            row.push_bind(&song.id)
                .push_bind(&song.path)
                .push_bind(&song.file)
                .push_bind(&song.title)
                .push_bind(&song.album)
                .push_bind(&song.artist)
                .push_bind(&song.genre)
                .push_bind(song.bpm)
                .push_bind(song.compilation)
                .push_bind(&song.date)
                .push_bind(&song.encoder)
                .push_bind(song.track_total)
                .push_bind(song.track_number)
                .push_bind(&song.codec)
                .push_bind(&song.duration)
                .push_bind(&song.sample_rate)
                .push_bind(song.side)
                .push_bind(song.start_time)
                .push_bind(song.favor_rating)
                .push_bind(&song.date_added)
                .push_bind(&song.visuals_path);
        });
        query.push(
            " ON CONFLICT(id) DO UPDATE SET
                path = excluded.path,
                file = excluded.file,
                title = excluded.title,
                album = excluded.album,
                artist = excluded.artist,
                genre = excluded.genre,
                bpm = excluded.bpm,
                compilation = excluded.compilation,
                date = excluded.date,
                encoder = excluded.encoder,
                trackTotal = excluded.trackTotal,
                trackNumber = excluded.trackNumber,
                codec = excluded.codec,
                duration = excluded.duration,
                sampleRate = excluded.sampleRate,
                side = excluded.side,
                visualsPath = excluded.visualsPath",
        );
        query
            .build()
            .execute(&mut *transaction)
            .await
            .map_err(|error| format!("Could not update library: {error}"))?;
        after_chunk(chunk_index + 1)?;
    }

    transaction
        .commit()
        .await
        .map_err(|error| format!("Could not commit library update: {error}"))
}

async fn delete_songs_in_pool<F>(
    pool: &SqlitePool,
    ids: &[String],
    mut after_chunk: F,
) -> Result<(), String>
where
    F: FnMut(usize) -> Result<(), String>,
{
    if ids.is_empty() {
        return Ok(());
    }

    let mut transaction = pool
        .begin()
        .await
        .map_err(|error| format!("Could not start library deletion: {error}"))?;
    let mut affected_roots = BTreeSet::new();

    for (chunk_index, chunk) in ids.chunks(DELETE_CHUNK_SIZE).enumerate() {
        let mut roots = QueryBuilder::<Sqlite>::new(
            "SELECT DISTINCT root_id FROM songs WHERE root_id IS NOT NULL AND id IN (",
        );
        let mut separated = roots.separated(", ");
        for id in chunk {
            separated.push_bind(id);
        }
        separated.push_unseparated(")");
        for row in roots
            .build()
            .fetch_all(&mut *transaction)
            .await
            .map_err(|error| format!("Could not inspect library deletion: {error}"))?
        {
            affected_roots.insert(
                row.try_get::<i64, _>("root_id")
                    .map_err(|error| format!("Could not inspect library deletion: {error}"))?,
            );
        }

        let mut query = QueryBuilder::<Sqlite>::new("DELETE FROM songs WHERE id IN (");
        let mut separated = query.separated(", ");
        for id in chunk {
            separated.push_bind(id);
        }
        separated.push_unseparated(")");
        query
            .build()
            .execute(&mut *transaction)
            .await
            .map_err(|error| format!("Could not delete library songs: {error}"))?;
        after_chunk(chunk_index + 1)?;
    }

    for root_id in affected_roots {
        crate::library::storage::rebuild_storage_index(&mut transaction, root_id)
            .await
            .map_err(|_| "Could not update the storage index after deletion.".to_owned())?;
    }

    transaction
        .commit()
        .await
        .map_err(|error| format!("Could not commit library deletion: {error}"))
}

async fn clear_songs_in_pool(pool: &SqlitePool) -> Result<(), String> {
    let mut transaction = pool
        .begin()
        .await
        .map_err(|error| format!("Could not start library clear: {error}"))?;
    sqlx::query("DELETE FROM library_storage_nodes")
        .execute(&mut *transaction)
        .await
        .map_err(|error| format!("Could not clear storage index: {error}"))?;
    sqlx::query("DELETE FROM songs")
        .execute(&mut *transaction)
        .await
        .map_err(|error| format!("Could not clear library: {error}"))?;
    transaction
        .commit()
        .await
        .map_err(|error| format!("Could not commit library clear: {error}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use sqlx::sqlite::SqlitePoolOptions;
    use tauri::async_runtime::block_on;

    fn song(index: usize) -> CatalogSongInput {
        CatalogSongInput {
            id: format!("song-{index}"),
            path: format!("/music/song-{index}.flac"),
            file: format!("song-{index}.flac"),
            title: format!("Song {index}"),
            album: "Album".to_string(),
            artist: "Artist".to_string(),
            genre: "Genre".to_string(),
            bpm: 120,
            compilation: 0,
            date: "2026".to_string(),
            encoder: "encoder".to_string(),
            track_total: 300,
            track_number: index as i64,
            codec: "flac".to_string(),
            duration: "0:03:00.000".to_string(),
            sample_rate: "44100".to_string(),
            side: 1,
            start_time: 0,
            favor_rating: 0,
            date_added: "2026-08-26T00:00:00.000Z".to_string(),
            visuals_path: String::new(),
        }
    }

    async fn song_count(pool: &SqlitePool) -> i64 {
        sqlx::query_scalar("SELECT COUNT(*) FROM songs")
            .fetch_one(pool)
            .await
            .expect("count songs")
    }

    #[test]
    fn legacy_song_contents_survive_migration_failed_mutations_and_reopen() {
        block_on(async {
            use sqlx::sqlite::SqliteConnectOptions;
            let directory = tempfile::tempdir().unwrap();
            let options = SqliteConnectOptions::new()
                .filename(directory.path().join("library.db"))
                .create_if_missing(true);
            let pool = SqlitePoolOptions::new()
                .max_connections(1)
                .connect_with(options.clone())
                .await
                .unwrap();
            sqlx::raw_sql(crate::database::INITIAL_SCHEMA)
                .execute(&pool)
                .await
                .unwrap();
            sqlx::raw_sql(crate::database::PRE_0002_FIXTURE)
                .execute(&pool)
                .await
                .unwrap();
            sqlx::query(
                "UPDATE songs SET visualsPath='art/old-cover.png', startTime=17 WHERE id='03'",
            )
            .execute(&pool)
            .await
            .unwrap();
            let contents = || {
                sqlx::query_scalar::<_, String>(
                "SELECT json_array(id, path, file, title, album, artist, genre, bpm, compilation, date, encoder,
                 trackTotal, trackNumber, codec, duration, sampleRate, side, startTime, favorRating, dateAdded, visualsPath)
                 FROM songs ORDER BY id"
            )
            };
            let original = contents().fetch_all(&pool).await.unwrap();
            crate::database::NATIVE_MIGRATOR.run(&pool).await.unwrap();
            let mut change = song(1);
            change.id = "03".into();
            assert!(
                upsert_songs_in_pool(&pool, &[change], |_| Err("fixture rollback".into()))
                    .await
                    .is_err()
            );
            assert!(
                delete_songs_in_pool(&pool, &["02".into(), "04".into()], |_| Err(
                    "fixture rollback".into()
                ))
                .await
                .is_err()
            );
            pool.close().await;
            let reopened = SqlitePoolOptions::new()
                .max_connections(1)
                .connect_with(options)
                .await
                .unwrap();
            assert_eq!(contents().fetch_all(&reopened).await.unwrap(), original);
            reopened.close().await;
        });
    }

    #[test]
    fn upserts_across_the_chunk_boundary_and_preserves_user_fields() {
        block_on(async {
            let pool = crate::database::migrated_test_pool().await;
            let mut songs = (0..=UPSERT_CHUNK_SIZE).map(song).collect::<Vec<_>>();
            upsert_songs_in_pool(&pool, &songs, |_| Ok(()))
                .await
                .expect("insert songs");
            assert_eq!(song_count(&pool).await, 101);

            sqlx::query(
                "UPDATE songs SET startTime = 42, favorRating = 2, dateAdded = 'original' WHERE id = 'song-0'",
            )
            .execute(&pool)
            .await
            .expect("set user fields");
            songs[0].title = "Updated".to_string();
            songs[0].start_time = 0;
            songs[0].favor_rating = 0;
            songs[0].date_added = "replacement".to_string();
            upsert_songs_in_pool(&pool, &songs[..1], |_| Ok(()))
                .await
                .expect("update song");

            let row: (String, i64, i64, String) = sqlx::query_as(
                "SELECT title, startTime, favorRating, dateAdded FROM songs WHERE id = 'song-0'",
            )
            .fetch_one(&pool)
            .await
            .expect("read updated song");
            assert_eq!(row, ("Updated".to_string(), 42, 2, "original".to_string()));
        });
    }

    #[test]
    fn failed_middle_upsert_rolls_back_every_chunk() {
        block_on(async {
            let pool = crate::database::migrated_test_pool().await;
            upsert_songs_in_pool(&pool, &[song(999)], |_| Ok(()))
                .await
                .expect("insert pre-operation song");
            let songs = (0..=UPSERT_CHUNK_SIZE).map(song).collect::<Vec<_>>();
            let error = upsert_songs_in_pool(&pool, &songs, |completed| {
                if completed == 1 {
                    Err("injected upsert failure".to_string())
                } else {
                    Ok(())
                }
            })
            .await
            .expect_err("injected failure should abort the transaction");

            assert_eq!(error, "injected upsert failure");
            assert_eq!(song_count(&pool).await, 1);
            let remaining: String = sqlx::query_scalar("SELECT id FROM songs")
                .fetch_one(&pool)
                .await
                .expect("read pre-operation song");
            assert_eq!(remaining, "song-999");
        });
    }

    #[test]
    fn favorite_updates_validate_rating_and_existing_track() {
        block_on(async {
            let pool = crate::database::migrated_test_pool().await;
            upsert_songs_in_pool(&pool, &[song(1)], |_| Ok(()))
                .await
                .expect("insert song");

            update_favorite_rating_in_pool(&pool, "song-1", 2)
                .await
                .expect("update favorite");
            let rating: i64 =
                sqlx::query_scalar("SELECT favorRating FROM songs WHERE id = 'song-1'")
                    .fetch_one(&pool)
                    .await
                    .expect("read favorite");
            assert_eq!(rating, 2);
            assert!(update_favorite_rating_in_pool(&pool, "song-1", 3)
                .await
                .expect_err("invalid rating should fail")
                .contains("between 0 and 2"));
            assert!(update_favorite_rating_in_pool(&pool, "missing", 1)
                .await
                .expect_err("missing song should fail")
                .contains("no longer in the library"));
        });
    }

    #[test]
    fn jellyfin_rating_changes_are_atomic_and_do_not_revise_the_music_index() {
        block_on(async {
            let pool = crate::database::migrated_test_pool().await;
            let source = "jf_11111111111111111111111111111111_a1";
            let track = format!("{source}_0");
            let mut previous = 0;
            let mut expected_revision = 0;
            for rating in [0, 1, 1, 2, 1, 0, 0, 2, 0] {
                update_jellyfin_rating(&pool, &track, source, rating)
                    .await
                    .unwrap();
                if rating != previous {
                    expected_revision += 1;
                }
                previous = rating;
                let ratings = sqlx::query_as::<_, (String, i64)>(
                    "SELECT source_id, rating FROM jellyfin_track_ratings WHERE track_id = ?",
                )
                .bind(&track)
                .fetch_optional(&pool)
                .await
                .unwrap();
                assert_eq!(ratings, (rating > 0).then(|| (source.to_owned(), rating)));
                let revisions: (i64, i64) = sqlx::query_as(
                    "SELECT revision, jellyfin_ratings_revision FROM catalog_meta WHERE id = 1",
                )
                .fetch_one(&pool)
                .await
                .unwrap();
                assert_eq!(revisions, (0, expected_revision));
            }
            let invalid = update_jellyfin_rating(&pool, &track, source, 3).await;
            assert!(invalid.is_err());
            let revisions: (i64, i64) = sqlx::query_as(
                "SELECT revision, jellyfin_ratings_revision FROM catalog_meta WHERE id = 1",
            )
            .fetch_one(&pool)
            .await
            .unwrap();
            assert_eq!(revisions, (0, expected_revision));
        });
    }

    #[test]
    fn managed_library_state_runs_every_catalog_mutation() {
        block_on(async {
            let pool = crate::database::migrated_test_pool().await;
            let artwork = tempfile::tempdir().expect("create isolated artwork directory");
            let artwork_root = artwork.path().to_owned();
            let cache = crate::artwork::ArtworkCache::from_root(artwork_root.clone());
            let referenced_artwork = cache
                .cache("image/png", b"referenced")
                .expect("cache referenced artwork")
                .expect("referenced artwork path");
            let abandoned_artwork = cache
                .cache("image/png", b"abandoned")
                .expect("cache abandoned artwork")
                .expect("abandoned artwork path");
            let library = LibraryState::from_pool_with_artwork_root(pool.clone(), artwork_root);
            let mut songs = vec![song(1), song(2)];
            let music = tempfile::tempdir().unwrap();
            for song in &mut songs {
                let file = music.path().join(&song.file);
                std::fs::write(&file, &song.id).unwrap();
                song.path = file.to_string_lossy().into_owned();
            }
            songs[0].visuals_path = referenced_artwork.to_string_lossy().into_owned();

            library
                .upsert_catalog_songs(&songs)
                .await
                .expect("upsert through managed state");
            assert!(referenced_artwork.is_file());
            assert!(!abandoned_artwork.exists());
            library
                .set_favorite_rating("song-1", 2)
                .await
                .expect("update favorite through managed state");
            library
                .delete_catalog_songs(&["song-2".to_string()])
                .await
                .expect("delete through managed state");

            let row: (i64, i64) =
                sqlx::query_as("SELECT COUNT(*), MAX(favorRating) FROM songs WHERE id = 'song-1'")
                    .fetch_one(&pool)
                    .await
                    .expect("read managed mutation result");
            assert_eq!(row, (1, 2));

            library
                .clear_catalog_songs()
                .await
                .expect("clear through managed state");
            assert_eq!(song_count(&pool).await, 0);
            assert!(!referenced_artwork.exists());
            for song in songs {
                assert_eq!(std::fs::read_to_string(song.path).unwrap(), song.id);
            }
        });
    }

    #[test]
    fn deserializes_the_existing_typescript_song_shape() {
        let value = serde_json::json!({
            "id": "song",
            "path": "/music/song.flac",
            "file": "song.flac",
            "title": "Song",
            "album": "Album",
            "artist": "Artist",
            "genre": "Genre",
            "bpm": 120,
            "compilation": 0,
            "date": "2026",
            "encoder": "encoder",
            "trackTotal": 1,
            "trackNumber": 1,
            "codec": "flac",
            "duration": "0:03:00.000",
            "sampleRate": "44100",
            "side": 1,
            "startTime": 0,
            "favorRating": 2,
            "dateAdded": "2026-08-26T00:00:00.000Z",
            "visualsPath": ""
        });

        let input: CatalogSongInput = serde_json::from_value(value).expect("deserialize Song");

        assert_eq!(input.id, "song");
        assert_eq!(input.track_total, 1);
        assert_eq!(input.sample_rate, "44100");
        assert_eq!(input.favor_rating, 2);
    }

    #[test]
    fn deletes_across_the_chunk_boundary_and_rolls_back_a_middle_failure() {
        block_on(async {
            let pool = crate::database::migrated_test_pool().await;
            let songs = (0..=DELETE_CHUNK_SIZE).map(song).collect::<Vec<_>>();
            upsert_songs_in_pool(&pool, &songs, |_| Ok(()))
                .await
                .expect("insert songs");
            let ids = songs.iter().map(|song| song.id.clone()).collect::<Vec<_>>();

            let error = delete_songs_in_pool(&pool, &ids, |completed| {
                if completed == 1 {
                    Err("injected delete failure".to_string())
                } else {
                    Ok(())
                }
            })
            .await
            .expect_err("injected failure should abort the transaction");
            assert_eq!(error, "injected delete failure");
            assert_eq!(song_count(&pool).await, 201);

            delete_songs_in_pool(&pool, &ids, |_| Ok(()))
                .await
                .expect("delete songs");
            assert_eq!(song_count(&pool).await, 0);
        });
    }

    #[test]
    fn empty_mutations_are_noops_and_clear_is_atomic() {
        block_on(async {
            let pool = crate::database::migrated_test_pool().await;
            upsert_songs_in_pool(&pool, &[song(1)], |_| Ok(()))
                .await
                .expect("insert song");
            upsert_songs_in_pool(&pool, &[], |_| Ok(()))
                .await
                .expect("empty upsert");
            delete_songs_in_pool(&pool, &[], |_| Ok(()))
                .await
                .expect("empty delete");
            assert_eq!(song_count(&pool).await, 1);

            clear_songs_in_pool(&pool).await.expect("clear songs");
            assert_eq!(song_count(&pool).await, 0);
        });
    }
}
