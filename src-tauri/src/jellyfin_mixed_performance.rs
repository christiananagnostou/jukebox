use super::*;
use crate::library::catalog_groups::{BrowseKind, GroupedQuery};
use crate::library::LibraryState;
use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};
use std::time::Instant;

const ALBUM_TRACKS: usize = 10;
const ARTIST_TRACKS: usize = 50;
const SAMPLES: usize = 20;

fn track_name(n: usize) -> String {
    let prefix = if n.is_multiple_of(100) {
        "Needle"
    } else {
        "Song"
    };
    format!("{prefix} {n:06}")
}

fn remote_entry(session: &Session, kind: BrowseKind, n: usize) -> catalog::IndexedItem {
    let album = if kind == BrowseKind::Tracks {
        n / ALBUM_TRACKS
    } else {
        n
    };
    let artist = if kind == BrowseKind::Artists {
        n
    } else {
        album / (ARTIST_TRACKS / ALBUM_TRACKS)
    };
    let artist_name = format!("Artist {artist:06}");
    let album_name = format!("Album {album:06}");
    let credit = || NameId {
        id: format!("a{artist:x}"),
        name: artist_name.clone(),
    };
    let (table, id, name) = match kind {
        BrowseKind::Artists => ("artists", format!("a{n:x}"), artist_name.clone()),
        BrowseKind::Albums => ("albums", format!("b{n:x}"), album_name.clone()),
        BrowseKind::Tracks => ("tracks", format!("c{n:x}"), track_name(n)),
    };
    let item = Item {
        id,
        name,
        album: Some(album_name),
        album_id: (kind == BrowseKind::Tracks).then(|| format!("b{album:x}")),
        artist_items: Some(vec![credit()]),
        album_artists: Some(vec![credit()]),
        artists: Some(vec![artist_name]),
        run_time_ticks: Some(1_800_000_000),
        production_year: Some(2001),
        index_number: Some((n % ALBUM_TRACKS + 1) as u32),
        container: Some("flac".into()),
        ..Default::default()
    };
    catalog::IndexedItem {
        item: music_item(session, "a1", table, item),
        disc_number: 1,
    }
}

async fn seed_mixed(pool: &sqlx::SqlitePool, session: &Session, per_source: usize) {
    let catalog = catalog::Catalog::new(LibraryState::from_pool(pool.clone()));
    catalog.ensure_initialized().await.unwrap();
    sqlx::query(
        "WITH RECURSIVE n(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM n WHERE i+1 < ?)
         INSERT INTO songs (id,path,file,title,artist,album,genre,bpm,compilation,date,encoder,
             trackTotal,trackNumber,codec,duration,sampleRate,side,startTime,favorRating,dateAdded,visualsPath)
         SELECT printf('local-%06d',i),printf('/music/%06d/%06d.flac',i/10,i),printf('%06d.flac',i),
             printf('%s %06d',CASE WHEN i%100=0 THEN 'Needle' ELSE 'Song' END,i),
             printf('Artist %06d',i/50),printf('Album %06d',i/10),'',0,0,'2001','',
             10,i%10+1,'flac','0:03:00.000','44100',1,0,0,'','' FROM n",
    ).bind(per_source as i64).execute(pool).await.unwrap();
    let source = session.source_id("a1");
    let draft = catalog.begin(&source).await.unwrap();
    for (kind, stride) in [
        (BrowseKind::Artists, ARTIST_TRACKS),
        (BrowseKind::Albums, ALBUM_TRACKS),
        (BrowseKind::Tracks, 1),
    ] {
        let end = (per_source + per_source / 2) / stride;
        for start in (per_source / 2 / stride..end).step_by(200) {
            let batch = (start..(start + 200).min(end))
                .map(|n| remote_entry(session, kind, n))
                .collect::<Vec<_>>();
            catalog.stage(draft, &batch).await.unwrap();
        }
    }
    catalog.publish(&source, draft).await.unwrap();
}

fn check_page(page: &serde_json::Value, query: &GroupedQuery, per_source: usize, source: &str) {
    let stride = match query.view {
        BrowseKind::Artists => ARTIST_TRACKS,
        BrowseKind::Albums => ALBUM_TRACKS,
        BrowseKind::Tracks if !query.q.is_empty() => 100,
        BrowseKind::Tracks => 1,
    };
    let total = (per_source + per_source / 2) / stride;
    assert_eq!(page["total"], total);
    assert_eq!(page["collapse"], true);
    assert_eq!(page["indexing"], false);
    assert_eq!(page["sourceUnavailable"], false);
    let items = page["items"].as_array().unwrap();
    assert_eq!(
        items.len(),
        (total - query.offset as usize).min(query.limit as usize)
    );
    for (i, row) in items.iter().enumerate() {
        let n = query.offset as usize + i;
        let track = n * stride;
        match query.view {
            BrowseKind::Artists => {
                assert_eq!(row["name"], format!("Artist {n:06}"));
                assert_eq!(row["trackCount"], ARTIST_TRACKS);
                assert_eq!(row["albumCount"], ARTIST_TRACKS / ALBUM_TRACKS);
                continue;
            }
            BrowseKind::Albums => {
                assert_eq!(row["name"], format!("Album {n:06}"));
                assert_eq!(row["trackCount"], ALBUM_TRACKS);
            }
            BrowseKind::Tracks => {
                let name = if track < per_source { "title" } else { "name" };
                assert_eq!(row["track"][name], track_name(track));
                assert_eq!(row["track"]["id"], row["copies"][0]["id"]);
            }
        }
        let ids = row["copies"]
            .as_array()
            .unwrap()
            .iter()
            .map(|copy| copy["sourceId"].as_str().unwrap())
            .collect::<Vec<_>>();
        if track < per_source / 2 {
            assert_eq!(ids, ["local"])
        } else if track < per_source {
            assert_eq!(ids, ["local", source])
        } else {
            assert_eq!(ids, [source])
        }
    }
}

async fn measure(
    library: &LibraryState,
    jellyfin: &JellyfinState,
    source: &str,
    per_source: usize,
    view: BrowseKind,
    search: &str,
) -> (Duration, Duration) {
    let mut query = GroupedQuery {
        source_ids: vec!["local".into(), source.into()],
        view,
        q: search.into(),
        collapse: true,
        ..Default::default()
    };
    let start = Instant::now();
    let first = library
        .grouped_catalog(jellyfin, query.clone(), false)
        .await
        .unwrap();
    let first_time = start.elapsed();
    let first = serde_json::to_value(first).unwrap();
    check_page(&first, &query, per_source, source);
    let max_offset = (first["total"].as_u64().unwrap() as u32).saturating_sub(query.limit);
    let mut samples = Vec::with_capacity(SAMPLES);
    for i in 0..SAMPLES {
        query.offset = max_offset * i as u32 / (SAMPLES as u32 - 1);
        let start = Instant::now();
        let page = library
            .grouped_catalog(jellyfin, query.clone(), false)
            .await
            .unwrap();
        samples.push(start.elapsed());
        let page = serde_json::to_value(page).unwrap();
        check_page(&page, &query, per_source, source);
        assert_eq!(page["revision"], first["revision"]);
        if query.offset == 0 {
            assert_eq!(page, first)
        }
    }
    samples.sort_unstable();
    (first_time, samples[SAMPLES * 95 / 100 - 1])
}

async fn mixed_catalog(per_source: usize, repetitions: usize) {
    let (state, upstream, task) = fixture(false).await;
    let session = state.session(false).await.unwrap();
    let directory = tempfile::tempdir().unwrap();
    let pool = SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(
            SqliteConnectOptions::new()
                .filename(directory.path().join("library.db"))
                .create_if_missing(true),
        )
        .await
        .unwrap();
    seed_mixed(&pool, &session, per_source).await;
    let source = session.source_id("a1");
    state.catalog_libraries(&session, true).await.unwrap();
    upstream.calls.lock().unwrap().clear();
    for run in 1..=repetitions {
        for cases in [
            &[(BrowseKind::Tracks, "")][..],
            &[
                (BrowseKind::Albums, ""),
                (BrowseKind::Artists, ""),
                (BrowseKind::Tracks, "needle"),
            ][..],
        ] {
            let library = LibraryState::from_pool(pool.clone());
            for (n, &(view, search)) in cases.iter().enumerate() {
                let (first, p95) =
                    measure(&library, &state, &source, per_source, view, search).await;
                println!("mixed_catalog run={run} view={view:?} search={search:?} cold_scope={} first={first:?} warm_p95={p95:?}", n==0);
                if repetitions > 1 {
                    assert!(first <= Duration::from_secs(1), "first page {first:?}");
                    assert!(p95 <= Duration::from_millis(10), "warm paging {p95:?}");
                }
            }
        }
    }
    let expanded = LibraryState::from_pool(pool.clone());
    for (view, stride) in [(BrowseKind::Tracks, 1), (BrowseKind::Albums, ALBUM_TRACKS)] {
        let page = expanded
            .grouped_catalog(
                &state,
                GroupedQuery {
                    source_ids: vec!["local".into(), source.clone()],
                    collapse: false,
                    limit: 1,
                    view,
                    ..Default::default()
                },
                false,
            )
            .await
            .unwrap();
        assert_eq!(
            serde_json::to_value(page).unwrap()["total"],
            2 * per_source / stride
        );
    }
    assert!(upstream.calls.lock().unwrap().is_empty());
    task.abort();
}

#[test]
fn mixed_catalog_pages_preserve_overlapping_and_source_only_music() {
    tauri::async_runtime::block_on(mixed_catalog(200, 1));
}

#[test]
#[ignore = "opt-in mixed 100k-track benchmark; run with --release --ignored --nocapture"]
fn mixed_100k_grouped_catalog_performance() {
    tauri::async_runtime::block_on(mixed_catalog(50_000, 5));
}
