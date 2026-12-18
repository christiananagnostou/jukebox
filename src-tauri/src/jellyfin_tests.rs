use super::*;
use axum::{
    extract::{Query, State},
    http::Uri,
    routing::any,
    Json, Router,
};
use std::{
    collections::HashMap,
    sync::atomic::{AtomicBool, AtomicU8, Ordering},
};

#[derive(Clone, Default)]
pub(crate) struct Fixture {
    pub(crate) reports: Arc<std::sync::Mutex<Vec<(String, serde_json::Value)>>>,
    expired: Arc<AtomicBool>,
    stall_views: Arc<AtomicBool>,
    forbidden: Arc<AtomicBool>,
    scope: Arc<AtomicU8>,
    mixed: Arc<AtomicBool>,
    search_fixture: Arc<AtomicBool>,
    index_fixture: Arc<AtomicU8>,
    index_revoked: Arc<AtomicBool>,
    index_track_reads: Arc<std::sync::Mutex<Vec<(usize, bool)>>>,
    stream_sessions: Arc<std::sync::Mutex<Vec<String>>>,
    audio_container: Arc<std::sync::Mutex<Option<String>>>,
    calls: Arc<std::sync::Mutex<Vec<String>>>,
}
async fn endpoint(
    State(f): State<Fixture>,
    uri: Uri,
    Query(q): Query<HashMap<String, String>>,
    headers: HeaderMap,
    method: axum::http::Method,
    body: axum::body::Bytes,
) -> Response {
    f.calls.lock().unwrap().push(uri.path().to_owned());
    let scope = f.scope.load(Ordering::SeqCst);
    let user = if scope & 1 == 0 { "a0" } else { "b0" };
    let server = if scope & 2 == 0 { "abcd" } else { "abce" };
    if uri.path() == "/Users/AuthenticateByName" {
        return Json(serde_json::json!({"AccessToken":"synthetic-token","ServerId":server,"User":{"Id":user}}))
            .into_response();
    }
    if f.expired.load(Ordering::SeqCst) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    // A client-identification Authorization header must also carry the account token.
    // A permissive fixture accepting only the legacy X-Emby-Token masked live sign-in failures.
    if !headers
        .get("authorization")
        .and_then(|h| h.to_str().ok())
        .is_some_and(|h| h.contains(", Token=\"synthetic-token\""))
    {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    if f.forbidden.load(Ordering::SeqCst) {
        return StatusCode::FORBIDDEN.into_response();
    }
    if uri.path().starts_with("/Sessions/Playing") {
        assert_eq!(method, axum::http::Method::POST);
        f.reports.lock().unwrap().push((
            uri.path().to_owned(),
            serde_json::from_slice(&body).unwrap(),
        ));
        return StatusCode::NO_CONTENT.into_response();
    }
    if uri.path() == "/UserViews" && f.stall_views.load(Ordering::SeqCst) {
        tokio::time::sleep(Duration::from_secs(30)).await;
    }
    match uri.path() {
        "/UserViews" if f.index_revoked.load(Ordering::SeqCst) => {
            Json(serde_json::json!({"Items":[]})).into_response()
        }
        "/Users/Me" => Json(serde_json::json!({"Id":user,"ServerId":server})).into_response(),
        "/UserViews" => Json(serde_json::json!({"Items":[{"Id":"a1","CollectionType":"music","Name":"Synthetic Music"},{"Id":"b1","CollectionType":"books","Name":{"must":"never use"}},{"Id":"c1","CollectionType":"movies"},{"Id":"d1","CollectionType":"photos"}]})).into_response(),
        "/Items" | "/Artists" => {
            if q.get("Ids").map(String::as_str) == Some("a1") { return Json(serde_json::json!({"Items":[{"Id":"a1","Type":"CollectionFolder","Name":"Synthetic Music"}],"TotalRecordCount":1})).into_response(); }
            assert_eq!(q.get("ParentId").unwrap(), "a1");
            assert_eq!(q.get("UserId").unwrap(), user);
            let query_kind = q.get("IncludeItemTypes").unwrap().as_str();
            if q.get("Fields").is_some_and(|fields| fields.contains("MediaStreams")) {
                assert_eq!(query_kind, "Audio,MusicAlbum");
                assert_eq!(q["EnableImages"], "false");
                assert_eq!(q["EnableUserData"], "false");
                assert!(q["Fields"].contains("ParentId"));
                let items: Vec<_> = q["Ids"].split(',').map(|id| match id {
                    "ab" | "ae" => serde_json::json!({
                        "Id": id, "Type":"MusicAlbum", "ParentId":"a1", "ProductionYear":1991,
                        "Genres":["Jazz"], "Studios":[{"Name":"Studio A"}], "Overview":"Album notes",
                    }),
                    _ => serde_json::json!({
                        "Id":id, "Type":"Audio", "AlbumId":"ab", "ParentId":if id == "cc" {"cf"} else {"a1"},
                        "ParentIndexNumber":2, "Overview":"Track notes", "AlbumArtist":"Quartet",
                        "People":[{"Name":"J. Doe","Type":"Composer"},{"Name":"Someone","Type":"Artist"}],
                        "MediaStreams":[{"Type":"Video","Codec":"mjpeg"},{"Type":"Audio","Codec":"flac",
                            "SampleRate":44100, "BitDepth":16, "Channels":2, "BitRate":720000,
                            "Path":"/private/server/path"}],
                    }),
                }).collect();
                return Json(serde_json::json!({"Items":items})).into_response();
            }
            let id = q.get("Ids").map(String::as_str)
                .unwrap_or(if query_kind == "MusicAlbum" { "ab" } else { "aa" });
            let kind = if uri.path() == "/Artists" {
                assert_eq!(query_kind, "Audio");
                "MusicArtist"
            } else if query_kind == "Audio,MusicAlbum" {
                if id == "ab" { "MusicAlbum" } else { "Audio" }
            } else { query_kind };
            assert!(matches!(kind, "Audio" | "MusicAlbum" | "MusicArtist"));
            let index_version = f.index_fixture.load(Ordering::SeqCst);
            if index_version > 0 {
                assert_eq!(headers["accept-encoding"], "gzip");
                if kind == "Audio" {
                    f.index_track_reads.lock().unwrap().push((
                        q["StartIndex"].parse().unwrap(),
                        q["EnableTotalRecordCount"] == "true",
                    ));
                }
                return index_fixture_page(kind, &q, index_version);
            }
            if f.search_fixture.load(Ordering::SeqCst) {
                return search_fixture_page(kind, &q);
            }
            if kind == "MusicArtist" && q.get("SearchTerm").is_some_and(|term| !term.is_empty()) {
                return Json(serde_json::json!({"Items":[],"TotalRecordCount":0})).into_response();
            }
            if q.get("SearchTerm").map(String::as_str) == Some("slow") { tokio::time::sleep(Duration::from_millis(100)).await; }
            let image_tags = if q.get("EnableImages").map(String::as_str) == Some("true") {
                assert_eq!(kind, "MusicAlbum");
                assert_eq!(q.get("EnableImageTypes").map(String::as_str), Some("Primary"));
                assert_eq!(q.get("ImageTypeLimit").map(String::as_str), Some("1"));
                match q.get("SearchTerm").map(String::as_str) {
                    Some("no cover") => serde_json::json!({}),
                    Some("changed cover") => serde_json::json!({"Primary":"e2"}),
                    _ => serde_json::json!({"Primary":"e1"}),
                }
            } else { serde_json::Value::Null };
            let items: Vec<_> = id.split(',').filter(|id| *id != "bb").map(|id| serde_json::json!({
                "Id": id,
                "Type": if f.mixed.load(Ordering::SeqCst) { "Movie" } else { kind },
                "ParentId": match id { "cc" => Some("cf"), "cd" => None, _ => Some("a1") },
                "Name": "Synthetic track",
                "Album": "Synthetic album",
                "AlbumId": if kind == "Audio" { Some("ab") } else { None },
                "Artists": ["Synthetic artist"],
                "ArtistItems": if kind == "Audio" { Some(serde_json::json!([{"Id":"ac","Name":"Synthetic artist"}])) } else { None },
                "AlbumArtists": if kind == "MusicAlbum" { Some(serde_json::json!([{"Id":"ac","Name":"Synthetic artist"}])) } else { None },
                "Container": f.audio_container.lock().unwrap().clone(),
                "RunTimeTicks": 1200000000u64,
                "IndexNumber": 1,
                "ProductionYear": 2001,
                "ImageTags": image_tags,
            })).collect();
            if q.get("EnableTotalRecordCount").map(String::as_str) == Some("false") {
                Json(serde_json::json!({"Items":items})).into_response()
            } else {
                Json(serde_json::json!({"TotalRecordCount":items.len(),"Items":items})).into_response()
            }
        }
        "/Items/cf/Ancestors" => StatusCode::NOT_FOUND.into_response(),
        "/Items/cd/Ancestors" => Json(serde_json::json!([{"Id":"a1"}])).into_response(),
        "/Audio/aa/stream" => {
            assert_eq!(q.get("Static").map(String::as_str), Some("true"));
            assert_eq!(headers["range"], "bytes=4-");
            (StatusCode::PARTIAL_CONTENT, [("content-type","audio/mp4"),("content-range","bytes 4-9/10")], "456789").into_response()
        }
        "/Audio/aa/stream.mp3" => {
            assert_eq!(headers["accept-encoding"], "identity");
            if let Some(session) = q.get("PlaySessionId") {
                f.stream_sessions.lock().unwrap().push(session.clone());
            }
            if let Some(ticks) = q.get("StartTimeTicks") {
                assert!(q.get("PlaySessionId").unwrap().ends_with(ticks));
                assert_eq!(q.get("Static").map(String::as_str), Some("false"));
                assert_eq!(q.get("EnableAutoStreamCopy").map(String::as_str), Some("false"));
                assert!(headers.get("range").is_none());
                return ([("content-type", "audio/mpeg")], ticks.clone()).into_response();
            }
            if headers.get("range").is_some() { (StatusCode::PARTIAL_CONTENT, [("content-type","audio/mpeg"),("content-range","bytes 0-3/10")], "0123").into_response() }
            else { ([("content-type","audio/mpeg")], "0123456789").into_response() }
        }
        "/Items/ab/Images/Primary" => {
            assert_eq!(headers["accept-encoding"], "identity");
            let image = if q.get("Tag").map(String::as_str) == Some("e2") {
                "updated-image"
            } else {
                "synthetic-image"
            };
            ([("content-type","image/png")], image).into_response()
        }
        "/Sessions/Logout" => StatusCode::NO_CONTENT.into_response(),
        _ => panic!("Unexpected nonmusic or unapproved endpoint: {}", uri.path()),
    }
}

const INDEX_TRACKS: [(&str, &str, &str, &str, &str, &str); 6] = [
    (
        "a8",
        "Café de Rosas",
        "ab",
        "Café de Rosas",
        "ac",
        "Alina Verdán",
    ),
    (
        "a9",
        "First Light",
        "ab",
        "Café de Rosas",
        "ac",
        "Alina Verdán",
    ),
    (
        "ae",
        "Glass Lantern",
        "bb",
        "Forest Sessions",
        "ad",
        "Mira Bell",
    ),
    (
        "af",
        "Silver Shore",
        "bb",
        "Forest Sessions",
        "a0",
        "Eden Cross",
    ),
    (
        "ba",
        "Side Story",
        "b8",
        "Café de Rosas",
        "a0",
        "Eden Cross",
    ),
    (
        "be",
        "Paper Garden",
        "bc",
        "Book of Roses",
        "ad",
        "Mira Bell",
    ),
];

const CO_CREDIT_RELEASE_ID: &str = "d6f4ccacdff74eb9b76155b57650fc52";

fn index_fixture_page(kind: &str, q: &HashMap<String, String>, version: u8) -> Response {
    assert_eq!(q.get("EnableUserData").map(String::as_str), Some("false"));
    assert_eq!(q.get("EnableImages").map(String::as_str), Some("false"));
    assert!(!q.contains_key("SearchTerm"));
    if version == 3 && kind == "Audio" {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    }
    if version == 4 && kind != "Audio" {
        // gzip representation of an empty Jellyfin Items response with a total of zero.
        const EMPTY: &[u8] = &[
            31, 139, 8, 0, 0, 0, 0, 0, 0, 255, 171, 86, 242, 44, 73, 205, 45, 86, 178, 138, 142,
            213, 81, 10, 201, 47, 73, 204, 9, 74, 77, 206, 47, 74, 113, 206, 47, 205, 43, 81, 178,
            50, 168, 5, 0, 114, 131, 227, 149, 33, 0, 0, 0,
        ];
        return (
            [
                ("content-type", "application/json"),
                ("content-encoding", "gzip"),
            ],
            EMPTY,
        )
            .into_response();
    }
    let rows: Vec<_> = match kind {
        "MusicAlbum" => [
            ("ab", "Café de Rosas", Some(("ac", "Alina Verdán"))),
            ("bb", "Forest Sessions", None),
            ("b8", "Café de Rosas", Some(("a0", "Eden Cross"))),
            ("bc", "Book of Roses", Some(("ad", "Mira Bell"))),
        ]
        .into_iter()
        .map(|(id, name, credit)| {
            let album_artists = if version == 5 && id == "bb" {
                Some(vec![("ad", "Mira Bell"), ("ac", "Alina Verdán")])
            } else {
                credit.map(|credit| vec![credit])
            };
            serde_json::json!({
                "Id": id, "Name": name, "Type": kind,
                "AlbumArtists": album_artists.map(|credits| credits.into_iter().map(|(id, name)|
                    serde_json::json!({"Id":id,"Name":name})).collect::<Vec<_>>()),
                "ProductionYear": 2001,
                "ProviderIds": if version == 5 && id == "bb" {
                    serde_json::json!({"MusicBrainzAlbum": CO_CREDIT_RELEASE_ID})
                } else {
                    serde_json::json!({})
                },
            })
        })
        .collect(),
        "MusicArtist" => [
            ("ac", "Alina Verdán"),
            ("ad", "Mira Bell"),
            ("a0", "Eden Cross"),
        ]
        .into_iter()
        .map(|(id, name)| serde_json::json!({"Id":id,"Name":name,"Type":kind}))
        .collect(),
        "Audio" if version == 4 => (0..305)
            .map(|i| serde_json::json!({"Id":format!("{i:x}"),"Type":"Audio","Name":format!("Song {i:03}")}))
            .collect(),
        _ => INDEX_TRACKS
            .into_iter()
            .chain((version == 5).then_some(("c0", "Guest Session", "b8", "Café de Rosas", "ac", "Alina Verdán")))
            .enumerate()
            .filter(|(_, (id, _, _, _, _, _))| version != 2 || *id != "a8")
            .map(|(index, (id, title, album_id, album, artist_id, artist))| {
                serde_json::json!({
                    "Id": id, "Type": kind,
                    "Name": if version == 2 && id == "a9" { "First Dawn" } else { title },
                    "AlbumId": album_id, "Album": if id == "be" { "Roses Session" } else { album },
                    "Artists": [artist], "ArtistItems": [{"Id":artist_id,"Name":artist}],
                    "RunTimeTicks": 1200000000u64, "Container": "flac",
                    "IndexNumber": if version == 5 && album_id == "bb" { index - 1 } else { index + 1 },
                    "ParentIndexNumber": 1,
                    "Path": "/synthetic/private.flac", "UserData": {"IsFavorite":true}
                })
            })
            .collect(),
    };
    let total = rows.len();
    let offset: usize = q["StartIndex"].parse().unwrap();
    let limit: usize = q["Limit"].parse().unwrap();
    let items: Vec<_> = rows.into_iter().skip(offset).take(limit).collect();
    if q["EnableTotalRecordCount"] == "true" {
        Json(serde_json::json!({"Items":items,"TotalRecordCount":total})).into_response()
    } else {
        Json(serde_json::json!({"Items":items})).into_response()
    }
}
fn search_fixture_page(kind: &str, query: &HashMap<String, String>) -> Response {
    let term = query
        .get("SearchTerm")
        .map(String::as_str)
        .unwrap_or_default();
    let matching_ids = "ac,ad";
    let include = query.get("ArtistIds").map(String::as_str);
    let exclude = query.get("ExcludeArtistIds").map(String::as_str);
    let mut rows = Vec::new();
    if kind == "MusicArtist" {
        if term.eq_ignore_ascii_case("alina ver") {
            rows.extend([("ac", "Alina Verdan"), ("ad", "Alina Vernon")]);
        }
    } else {
        if include.is_some() {
            assert_eq!(include, Some(matching_ids));
            assert_eq!(term, "");
        }
        if exclude.is_some() {
            assert_eq!(exclude, Some(matching_ids));
            assert!(term.eq_ignore_ascii_case("alina ver"));
        }
        let candidates = [
            ("aa", "Blue Hour", true),
            ("ab", "Alina Verse", true),
            ("a8", "Open Water", true),
            ("ae", "Alina Verdict", false),
            ("af", "Stray", false),
        ];
        rows.extend(candidates.into_iter().filter_map(|(id, name, credited)| {
            if (include.is_some() && !credited)
                || (exclude.is_some() && credited)
                || (!term.is_empty()
                    && !name
                        .to_ascii_lowercase()
                        .starts_with(&term.to_ascii_lowercase()))
            {
                None
            } else {
                Some((id, name))
            }
        }));
    }
    let total = rows.len();
    let offset: usize = query["StartIndex"].parse().unwrap();
    let limit: usize = query["Limit"].parse().unwrap();
    let items: Vec<_> = rows
        .into_iter()
        .skip(offset)
        .take(limit)
        .map(|(id, name)| serde_json::json!({"Id":id,"Name":name,"Type":kind,"ParentId":"a1"}))
        .collect();
    Json(serde_json::json!({"Items":items,"TotalRecordCount":total})).into_response()
}

pub(crate) async fn fixture(mobile: bool) -> (JellyfinState, Fixture, tokio::task::JoinHandle<()>) {
    let f = Fixture::default();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let router = Router::new().fallback(any(endpoint)).with_state(f.clone());
    let task = tokio::spawn(async move {
        axum::serve(listener, router).await.unwrap();
    });
    let state = JellyfinState::default();
    state
        .connect(
            url,
            "synthetic-user".into(),
            "synthetic-password".into(),
            true,
            mobile,
        )
        .await
        .unwrap();
    (state, f, task)
}
pub(crate) fn tracks(library: &str) -> MusicQuery {
    MusicQuery {
        library: library.into(),
        kind: "tracks".into(),
        source_id: None,
        descending: false,
        search: String::new(),
        album: String::new(),
        artist: String::new(),
        offset: 0,
        limit: 50,
    }
}

#[test]
fn player_details_only_expose_verified_music_and_the_matching_album() {
    tauri::async_runtime::block_on(async {
        let (state, fixture, upstream) = fixture(false).await;
        let session = state.session(false).await.unwrap();
        let id = |item: &str| session.identity("a1", item);
        let details = |item: &str, album: Option<&str>| {
            let track = id(item);
            let album = album.map(id);
            let state = &state;
            async move {
                state
                    .track_details(&track, album.as_deref())
                    .await
                    .map(|data| serde_json::to_value(data).unwrap())
            }
        };
        let data = details("aa", Some("ab")).await.unwrap();
        assert_eq!(data["year"], 1991);
        assert_eq!(data["disc"], 2);
        assert_eq!(data["composers"], serde_json::json!(["J. Doe"]));
        assert_eq!(data["studios"][0], "Studio A");
        assert_eq!(data["genres"][0], "Jazz");
        assert_eq!(data["albumNotes"], "Album notes");
        assert_eq!(data["trackNotes"], "Track notes");
        assert_eq!(data["audio"]["codec"], "flac");
        assert_eq!(data["audio"]["sampleRate"], 44100);
        assert!(!data.to_string().contains("/private"));
        for album in [None, Some("ae")] {
            let track = details("aa", album).await.unwrap();
            assert!(track["albumNotes"].is_null());
            assert!(track["genres"].as_array().unwrap().is_empty());
        }
        assert!(details("cc", Some("ab")).await.is_err());
        assert!(details("ab", None).await.is_err());
        assert!(state
            .track_details(&id("aa"), Some(&session.identity("b1", "ab")))
            .await
            .is_err());
        assert!(state
            .track_details("jf_0000000000000000_a1_aa", None)
            .await
            .is_err());
        fixture.index_revoked.store(true, Ordering::SeqCst);
        assert!(details("aa", Some("ab")).await.is_err());
        upstream.abort();
    })
}

#[test]
fn grouped_browse_pages_editions_and_credits_without_upstream_reads() {
    tauri::async_runtime::block_on(async {
        use crate::library::LibraryState;
        use tower::ServiceExt;

        let (mut state, fixture, upstream) = fixture(true).await;
        fixture.index_fixture.store(1, Ordering::SeqCst);
        let pool = crate::database::empty_test_pool().await;
        let library = LibraryState::from_pool(pool.clone());
        library.ensure_initialized().await.unwrap();
        let source = state.session(true).await.unwrap().source_id("a1");
        state.catalog = Some(catalog::Catalog::new(library.clone()));

        for (id, title, folder, year, track, compilation) in [
            ("local-a", "Café de Rosas", "release", "2001", 1, true),
            ("local-b", "First Light", "release", "1998", 2, true),
            ("local-c", "Café de Rosas", "bonus", "1999", 1, false),
            ("local-d", "A different song", "bonus", "1999", 2, false),
        ] {
            sqlx::query(
                "INSERT INTO songs
                 (id, path, file, title, album, artist, genre, bpm, compilation, date, encoder,
                  trackTotal, trackNumber, codec, duration, sampleRate, side, startTime, favorRating,
                  dateAdded, visualsPath)
                 VALUES (?, ?, 'track.flac', ?, 'Café de Rosas', 'Alina Verdán', '', 0, ?, ?, '',
                         2, ?, 'flac', '2:00', '44100', 1, 0, 0, '', '')",
            )
            .bind(id)
            .bind(format!("/synthetic/{folder}/{id}.flac"))
            .bind(title)
            .bind(compilation)
            .bind(year)
            .bind(track)
            .execute(&pool)
            .await
            .unwrap();
        }
        // FTS row IDs are independent of song row IDs after a metadata edit.
        sqlx::query("UPDATE songs SET title = 'First Light' WHERE id = 'local-b'")
            .execute(&pool)
            .await
            .unwrap();
        state.refresh_catalog().await.unwrap();
        fixture.calls.lock().unwrap().clear();
        let app = crate::remote_access::fixture_router(library.clone(), state.clone());
        let read = |view: &str,
                    q: &str,
                    collapse,
                    offset,
                    limit,
                    collection: serde_json::Value,
                    local_only| {
            let source_ids = if local_only {
                vec!["local"]
            } else {
                vec!["local", source.as_str()]
            };
            let request = axum::http::Request::builder()
                .method("POST")
                .uri("/api/catalog/groups")
                .header("content-type", "application/json")
                .body(Body::from(
                    serde_json::json!({
                        "sourceIds": source_ids, "view": view, "q": q, "collapse": collapse,
                        "offset": offset, "limit": limit, "collection": collection
                    })
                    .to_string(),
                ))
                .unwrap();
            let app = app.clone();
            async move {
                let result = app.oneshot(request).await.unwrap();
                let (parts, body) = result.into_parts();
                let bytes = to_bytes(body, 100_000).await.unwrap();
                assert_eq!(
                    parts.status,
                    StatusCode::OK,
                    "{}",
                    String::from_utf8_lossy(&bytes)
                );
                assert_eq!(parts.headers["cache-control"], "no-store");
                let page: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
                assert!(!String::from_utf8_lossy(&bytes).contains("/synthetic/"));
                page
            }
        };
        let none = serde_json::Value::Null;
        let artists = read("artists", "alina ver", true, 0, 50, none.clone(), false).await;
        assert_eq!(artists["total"], 1);
        assert_eq!(artists["items"][0]["trackCount"], 4);
        let artist = serde_json::json!({"kind":"artist", "id":artists["items"][0]["id"]});
        let albums = read("albums", "", true, 0, 1, artist.clone(), false).await;
        assert_eq!(albums["total"], 2);
        let second = read("albums", "", true, 1, 1, artist.clone(), false).await;
        let mut editions = [&albums["items"][0], &second["items"][0]];
        editions.sort_by_key(|item| item["year"].as_u64());
        assert_eq!(editions[0]["year"], 1999);
        assert_eq!(editions[0]["copies"].as_array().unwrap().len(), 1);
        let original = editions[1];
        assert_eq!(original["year"], 2001);
        assert_eq!(original["artist"], "Alina Verdán");
        assert_eq!(original["copies"].as_array().unwrap().len(), 2);
        assert_eq!(original["copies"][0]["sourceId"], "local");
        assert_eq!(original["copies"][1]["sourceId"], source);
        let original_id = &original["id"];
        let edition = serde_json::json!({"kind":"album", "id":original_id});
        let remote_album = &original["copies"][1]["id"];
        let explicit = serde_json::json!({"kind":"album", "id":original_id, "copyId":remote_album});
        let exact = read("tracks", "", true, 0, 50, explicit.clone(), false).await;
        assert_eq!(exact["items"][0]["copies"][0]["sourceId"], source);
        // Opening the Jellyfin copy first must use the established cross-source ID.
        assert_eq!(
            exact["items"][0]["id"],
            "track_77199ec241b7c0abcd8805420b47dcf0"
        );
        let first = read("tracks", "", true, 0, 1, edition.clone(), false).await;
        let second = read("tracks", "", true, 1, 1, edition.clone(), false).await;
        assert_eq!(first["total"], 2);
        assert_eq!(second["total"], 2);
        assert_eq!(first["revision"], second["revision"]);
        assert_eq!(first["items"][0]["track"]["id"], "local-a");
        assert_eq!(first["items"][0]["id"], exact["items"][0]["id"]);
        assert_eq!(second["items"][0]["track"]["id"], "local-b");
        assert_eq!(second["items"][0]["copies"].as_array().unwrap().len(), 2);
        let searched = read("tracks", "first lig", true, 0, 1, none.clone(), true).await;
        assert_eq!(searched["items"][0]["track"]["id"], "local-b");
        assert_eq!(searched["total"], 1);
        let expanded = read("albums", "", false, 0, 50, artist, false).await;
        assert_eq!(expanded["total"], 3);
        let hidden = read("tracks", "", true, 0, 50, explicit, true).await;
        assert_eq!(hidden["total"], 0);
        assert_eq!(hidden["collection"], serde_json::Value::Null);
        assert!(fixture.calls.lock().unwrap().is_empty());
        upstream.abort();
    });
}

#[test]
fn cached_grouped_search_requires_current_sources_and_revision() {
    use crate::library::{
        catalog_groups::{BrowseKind, GroupedQuery},
        LibraryState,
    };
    tauri::async_runtime::block_on(async {
        let (mut state, fixture, upstream) = fixture(false).await;
        fixture.index_fixture.store(1, Ordering::SeqCst);
        let pool = crate::database::empty_test_pool().await;
        let library = LibraryState::from_pool(pool);
        state.catalog = Some(catalog::Catalog::new(library.clone()));
        let session = state.session(false).await.unwrap();
        let mut query = GroupedQuery {
            source_ids: vec![session.source_id("a1")],
            view: BrowseKind::Tracks,
            q: "alina".into(),
            ..Default::default()
        };
        let read = |query: GroupedQuery| async {
            serde_json::to_value(library.grouped_catalog(&state, query, false).await.unwrap())
                .unwrap()
        };
        let indexing = read(query.clone()).await;
        assert_eq!(indexing["indexing"], true);
        query.known_revision = indexing["revision"].as_i64();
        assert_eq!(read(query.clone()).await["indexing"], true);
        state.refresh_catalog().await.unwrap();
        let page = read(query.clone()).await;
        assert!(page["total"].as_u64().unwrap() > 0);
        query.known_revision = page["revision"].as_i64();
        assert!(read(query.clone()).await.is_null());
        state.refresh_catalog().await.unwrap();
        let refreshed = read(query.clone()).await;
        assert_ne!(refreshed["revision"], page["revision"]);
        query.known_revision = refreshed["revision"].as_i64();
        fixture.index_revoked.store(true, Ordering::SeqCst);
        state.catalog_libraries(&session, true).await.unwrap();
        let denied = read(query).await;
        assert_eq!(denied["sourceUnavailable"], true);
        assert_eq!(denied["items"], serde_json::json!([]));
        upstream.abort();
    });
}

async fn seed_forest_album(pool: &sqlx::SqlitePool) {
    for (id, title, artist, track) in [
        ("local-forest-1", "Glass Lantern", "Mira Bell", 1),
        ("local-forest-2", "Silver Shore", "Eden Cross", 2),
    ] {
        sqlx::query(
                "INSERT INTO songs
                 (id, path, file, title, album, artist, genre, bpm, compilation, date, encoder,
                  trackTotal, trackNumber, codec, duration, sampleRate, side, startTime, favorRating,
                  dateAdded, visualsPath, music_identity)
                 VALUES (?, ?, 'track.flac', ?, 'Forest Sessions', ?, '', 0, 0, '2001', '',
                         2, ?, 'flac', '2:00', '44100', 1, 0, 0, '', '', ?)",
            )
            .bind(id)
            .bind(format!("/synthetic/forest/{id}.flac"))
            .bind(title)
            .bind(artist)
            .bind(track)
            .bind(serde_json::json!({"releaseId": CO_CREDIT_RELEASE_ID, "albumArtist": "Mira Bell"}).to_string())
            .execute(pool)
            .await
            .unwrap();
    }
}

#[test]
fn grouped_artist_tracks_include_album_credits_and_only_their_guest_tracks() {
    tauri::async_runtime::block_on(async {
        use crate::library::LibraryState;
        use tower::ServiceExt;

        let (mut state, fixture, upstream) = fixture(true).await;
        fixture.index_fixture.store(5, Ordering::SeqCst);
        let pool = crate::database::empty_test_pool().await;
        let library = LibraryState::from_pool(pool.clone());
        library.ensure_initialized().await.unwrap();
        seed_forest_album(&pool).await;
        state.catalog = Some(catalog::Catalog::new(library.clone()));
        let session = state.session(true).await.unwrap();
        let source = session.source_id("a1");
        let artist = session.identity("a1", "ac");
        state.refresh_catalog().await.unwrap();
        let app = crate::remote_access::fixture_router(library, state);

        for collapse in [true, false] {
            for (view, kind, expected) in [
                (
                    "albums",
                    "albums",
                    vec!["Café de Rosas", "Café de Rosas", "Forest Sessions"],
                ),
                (
                    "tracks",
                    "tracks",
                    vec![
                        "Café de Rosas",
                        "First Light",
                        "Glass Lantern",
                        "Guest Session",
                        "Silver Shore",
                    ],
                ),
            ] {
                let request = axum::http::Request::builder()
                    .method("POST")
                    .uri("/api/catalog/groups")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({
                            "sourceIds": ["local", source.as_str()], "view": view, "collapse": collapse,
                            "collection": {"kind": "artist", "id": artist},
                        })
                        .to_string(),
                    ))
                    .unwrap();
                let response = app.clone().oneshot(request).await.unwrap();
                assert_eq!(response.status(), StatusCode::OK);
                let body = to_bytes(response.into_body(), 100_000).await.unwrap();
                let page: serde_json::Value = serde_json::from_slice(&body).unwrap();
                let mut names = page["items"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|entry| {
                        assert_eq!(entry["kind"], kind);
                        let name = entry["name"]
                            .as_str()
                            .or_else(|| entry["track"]["name"].as_str())
                            .or_else(|| entry["track"]["title"].as_str())
                            .unwrap();
                        if ["Forest Sessions", "Glass Lantern", "Silver Shore"].contains(&name) {
                            assert_eq!(
                                entry["copies"].as_array().unwrap().len(),
                                if collapse { 2 } else { 1 }
                            );
                            assert_eq!(
                                entry["copies"][0]["sourceId"],
                                if collapse { "local" } else { &source }
                            );
                        }
                        name
                    })
                    .collect::<Vec<_>>();
                names.sort_unstable();
                assert_eq!(names, expected);
                assert_eq!(page["total"], expected.len());
            }
        }
        upstream.abort();
    });
}

#[test]
fn warm_search_matches_the_local_catalog_without_jellyfin_reads() {
    tauri::async_runtime::block_on(async {
        use crate::library::{AggregateQuery, LibraryState, TrackQuery};
        use tower::ServiceExt;

        let (mut state, fixture, task) = fixture(true).await;
        fixture.index_fixture.store(1, Ordering::SeqCst);
        let pool = crate::database::empty_test_pool().await;
        let local = LibraryState::from_pool(pool.clone());
        local.ensure_initialized().await.unwrap();
        state.catalog = Some(catalog::Catalog::new(local.clone()));
        for (number, (id, title, album_id, album, _, artist)) in
            INDEX_TRACKS.into_iter().enumerate()
        {
            sqlx::query(
                "INSERT INTO songs
                 (id, path, file, title, album, artist, genre, bpm, compilation, date, encoder,
                  trackTotal, trackNumber, codec, duration, sampleRate, side, startTime, favorRating,
                  dateAdded, visualsPath)
                 VALUES (?, ?, 'track.flac', ?, ?, ?, '', 0, ?, '2001', '',
                         5, ?, 'flac', '2:00', '44100', 1, 0, 0, '', '')",
            )
            .bind(id)
            .bind(format!("/synthetic/{id}.flac"))
            .bind(title)
            .bind(album)
            .bind(artist)
            .bind(album_id == "bb")
            .bind(number as i64 + 1)
            .execute(&pool)
            .await
            .unwrap();
        }

        let session = state.session(true).await.unwrap();
        let source_id = session.source_id("a1");
        let app = crate::remote_access::fixture_router(local.clone(), state.clone());
        let batch = |kind, query| {
            let request = reqwest::Url::parse_with_params(
                "http://localhost/api/catalog/search",
                [
                    ("kind", kind),
                    ("q", query),
                    ("sources", source_id.as_str()),
                ],
            )
            .unwrap();
            let request = axum::http::Request::builder()
                .uri(format!("{}?{}", request.path(), request.query().unwrap()))
                .body(Body::empty())
                .unwrap();
            app.clone().oneshot(request)
        };
        let cold = batch("tracks", "cafe de ros").await.unwrap();
        assert_eq!(cold.status(), StatusCode::OK);
        let cold: serde_json::Value =
            serde_json::from_slice(&to_bytes(cold.into_body(), 30_000).await.unwrap()).unwrap();
        assert_eq!(cold["local"]["items"].as_array().unwrap().len(), 3);
        assert_eq!(cold["jellyfin"][&source_id]["indexing"], true);

        fixture.calls.lock().unwrap().clear();
        for mobile in [false, true] {
            let libraries = state.libraries(mobile).await.unwrap();
            assert_eq!(libraries.len(), 1);
            assert_eq!(libraries[0].name, "Synthetic Music");
            assert_eq!(libraries[0].source_id, source_id);
        }
        let loaded = state.refresh_catalog().await.unwrap();
        assert_eq!((loaded.indexed_libraries, loaded.total_libraries), (1, 1));
        assert!(loaded.revision > 0);
        assert_eq!(
            *fixture.calls.lock().unwrap(),
            ["/UserViews", "/Items", "/Artists", "/Items", "/UserViews"]
        );
        let stored: Vec<String> = sqlx::query_scalar("SELECT metadata FROM jellyfin_catalog_items")
            .fetch_all(&pool)
            .await
            .unwrap();
        assert!(stored.iter().all(|row| {
            !row.contains("/synthetic/")
                && !row.contains("synthetic-token")
                && !row.contains("UserData")
        }));
        fixture.calls.lock().unwrap().clear();

        for q in [
            "book of roses",
            "book of r",
            "cafe   de ros",
            "  Alina\tver ",
            "first lig",
            "forest sessions",
            "mira bell",
            "glass silver",
            "alina cafe",
            "missing",
        ] {
            let tracks = local
                .query_tracks(TrackQuery {
                    q: q.into(),
                    ..TrackQuery::default()
                })
                .await
                .unwrap()
                .items
                .into_iter()
                .map(|item| item.title)
                .collect::<Vec<_>>();
            let albums = local
                .query_albums(AggregateQuery {
                    q: q.into(),
                    ..AggregateQuery::default()
                })
                .await
                .unwrap()
                .items
                .into_iter()
                .map(|item| item.name)
                .collect::<Vec<_>>();
            let artists = local
                .query_artists(AggregateQuery {
                    q: q.into(),
                    ..AggregateQuery::default()
                })
                .await
                .unwrap()
                .items
                .into_iter()
                .map(|item| item.name)
                .collect::<Vec<_>>();
            for (kind, mut local_matches) in
                [("tracks", tracks), ("albums", albums), ("artists", artists)]
            {
                local_matches.sort();
                let query = MusicQuery {
                    kind: kind.into(),
                    search: q.into(),
                    ..self::tracks("a1")
                };
                let desktop = state
                    .desktop_query(query.clone(), |_, _| String::new())
                    .await
                    .unwrap();
                let response = batch(kind, q).await.unwrap();
                assert_eq!(response.status(), StatusCode::OK);
                assert_eq!(response.headers()["cache-control"], "no-store");
                let combined: serde_json::Value =
                    serde_json::from_slice(&to_bytes(response.into_body(), 100_000).await.unwrap())
                        .unwrap();
                assert_eq!(
                    combined["jellyfin"][&source_id]["revision"],
                    loaded.revision
                );
                for (group, field) in [
                    (
                        &combined["local"],
                        if kind == "tracks" { "title" } else { "name" },
                    ),
                    (&combined["jellyfin"][&source_id], "name"),
                ] {
                    let mut matches = group["items"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(|item| item[field].as_str().unwrap().to_owned())
                        .collect::<Vec<_>>();
                    matches.sort();
                    assert_eq!(matches, local_matches, "mobile {kind}, {q:?}");
                }
                let mut mobile_ids = Vec::new();
                for offset in 0..=(local_matches.len() as u32) {
                    let mobile = state
                        .query(
                            MusicQuery {
                                limit: 1,
                                offset,
                                ..query.clone()
                            },
                            true,
                        )
                        .await
                        .unwrap();
                    assert_eq!(mobile.revision, Some(loaded.revision));
                    assert_eq!(mobile.total, local_matches.len() as u64);
                    mobile_ids.extend(mobile.items.into_iter().map(|item| item.id));
                }
                assert_eq!(
                    mobile_ids,
                    desktop
                        .items
                        .iter()
                        .map(|item| item.id.clone())
                        .collect::<Vec<_>>()
                );
                let mut remote_matches: Vec<_> =
                    desktop.items.into_iter().map(|item| item.name).collect();
                remote_matches.sort();
                assert_eq!(remote_matches, local_matches, "{kind}, {q:?}");
            }
        }
        for (kind, id, title) in [
            ("album", "ab", "Café de Rosas"),
            ("artist", "ac", "Alina Verdán"),
        ] {
            let item = state
                .collection(&session.identity("a1", id), kind, |_, _| String::new())
                .await
                .unwrap();
            assert_eq!(item.name, title);
        }
        assert!(!session.artwork.lock().await.permits_album(&CoverKey {
            item: session.identity("a1", "ab"),
            version: None,
        }));
        let alias = state
            .query(
                MusicQuery {
                    search: "roses session".into(),
                    ..self::tracks("a1")
                },
                true,
            )
            .await
            .unwrap();
        assert_eq!(alias.total, 1);
        assert_eq!(alias.items[0].name, "Paper Garden");
        for (q, expected) in [
            ("cafe de ros", vec!["Café de Rosas"]),
            ("first lig", vec!["First Light"]),
        ] {
            let local_page = local
                .query_tracks(TrackQuery {
                    album: Some("Café de Rosas".into()),
                    artist: Some("Alina Verdán".into()),
                    q: q.into(),
                    ..TrackQuery::default()
                })
                .await
                .unwrap();
            let remote = state
                .query(
                    MusicQuery {
                        album: "ab".into(),
                        search: q.into(),
                        ..self::tracks("a1")
                    },
                    true,
                )
                .await
                .unwrap();
            assert_eq!(
                local_page
                    .items
                    .iter()
                    .map(|item| item.title.as_str())
                    .collect::<Vec<_>>(),
                expected
            );
            assert_eq!(
                remote
                    .items
                    .iter()
                    .map(|item| item.name.as_str())
                    .collect::<Vec<_>>(),
                expected
            );
        }
        assert!(fixture.calls.lock().unwrap().is_empty());

        // The complete SQLite snapshot is reused after credentials are restored.
        let mut reopened =
            JellyfinState::with_credentials(state.credentials.clone(), state.aliases.clone());
        reopened.catalog = Some(catalog::Catalog::new(local));
        reopened.restore().await.unwrap();
        let session = reopened.session(true).await.unwrap();
        reopened.sync_catalog(&session, false).await.unwrap();
        assert_eq!(*fixture.calls.lock().unwrap(), ["/UserViews"]);
        let page = reopened.query(self::tracks("a1"), true).await.unwrap();
        assert_eq!(page.revision, Some(loaded.revision));
        assert_eq!(*fixture.calls.lock().unwrap(), ["/UserViews"]);
        task.abort();
    });
}

#[test]
fn refresh_replaces_stale_metadata_and_respects_failed_refresh_and_revoked_access() {
    tauri::async_runtime::block_on(async {
        let (mut state, fixture, task) = fixture(true).await;
        fixture.index_fixture.store(1, Ordering::SeqCst);
        let pool = crate::database::empty_test_pool().await;
        state.catalog = Some(catalog::Catalog::new(
            crate::library::LibraryState::from_pool(pool),
        ));
        let initial = state.refresh_catalog().await.unwrap().revision;

        fixture.index_fixture.store(3, Ordering::SeqCst);
        assert!(state.refresh_catalog().await.is_err());
        let page = state.query(tracks("a1"), false).await.unwrap();
        assert_eq!(page.revision, Some(initial));
        assert_eq!(page.total, INDEX_TRACKS.len() as u64);

        fixture.index_fixture.store(2, Ordering::SeqCst);
        let refreshed = state.refresh_catalog().await.unwrap().revision;
        assert!(refreshed > initial);
        let page = state.query(tracks("a1"), false).await.unwrap();
        assert_eq!(page.revision, Some(refreshed));
        assert_eq!(page.total, INDEX_TRACKS.len() as u64 - 1);
        assert!(page.items.iter().any(|item| item.name == "First Dawn"));
        assert!(!page.items.iter().any(|item| item.name == "Café de Rosas"));

        fixture.index_revoked.store(true, Ordering::SeqCst);
        let session = state.session(false).await.unwrap();
        state.sync_catalog(&session, false).await.unwrap();
        fixture.calls.lock().unwrap().clear();
        assert_eq!(
            state.query(tracks("a1"), true).await.err().unwrap().code,
            "access_denied"
        );
        assert!(fixture.calls.lock().unwrap().is_empty());
        task.abort();
    });
}

#[test]
fn restored_session_initializes_the_index_before_the_first_local_query() {
    tauri::async_runtime::block_on(async {
        let (state, fixture, task) = fixture(true).await;
        fixture.index_fixture.store(1, Ordering::SeqCst);
        let pool = crate::database::empty_test_pool().await;
        let mut restored = JellyfinState::with_credentials(
            state.credentials.clone(),
            JellyfinAliases::persistent(pool.clone()),
        );
        restored.catalog = Some(catalog::Catalog::new(
            crate::library::LibraryState::from_pool(pool),
        ));
        restored.restore().await.unwrap();
        let status = restored.refresh_catalog().await.unwrap();
        assert_eq!(status.indexed_libraries, 1);
        let page = restored.query(tracks("a1"), true).await.unwrap();
        assert_eq!(page.revision, Some(status.revision));
        task.abort();
    });
}

#[test]
fn refresh_handles_compressed_pages_and_removes_the_previous_snapshot() {
    tauri::async_runtime::block_on(async {
        let (mut state, fixture, task) = fixture(true).await;
        fixture.index_fixture.store(4, Ordering::SeqCst);
        let pool = crate::database::empty_test_pool().await;
        state.catalog = Some(catalog::Catalog::new(
            crate::library::LibraryState::from_pool(pool.clone()),
        ));
        let status = state.refresh_catalog().await.unwrap();
        assert_eq!(status.indexed_libraries, 1);
        assert_eq!(
            *fixture.index_track_reads.lock().unwrap(),
            [(0, true), (100, false), (200, false), (300, true)]
        );
        let page = state.query(self::tracks("a1"), true).await.unwrap();
        assert_eq!(page.total, 305);
        assert_eq!(page.revision, Some(status.revision));

        let refreshed = state.refresh_catalog().await.unwrap();
        let rows: Vec<(i64, i64)> = sqlx::query_as(
            "SELECT snapshot_id, COUNT(*) FROM jellyfin_catalog_items GROUP BY snapshot_id",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(rows, [(refreshed.revision, 305)]);
        assert!(refreshed.revision > status.revision);
        let docs: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM jellyfin_catalog_documents")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(docs, 305);
        task.abort();
    });
}

#[test]
#[ignore = "opt-in 100k-track release benchmark; run with --release --ignored --nocapture"]
fn reference_100k_jellyfin_search_performance() {
    tauri::async_runtime::block_on(async {
        use std::time::Instant;

        let (state, _, server) = fixture(true).await;
        let session = state.session(true).await.unwrap();
        server.abort();
        let pool = crate::database::empty_test_pool().await;
        let catalog = catalog::Catalog::new(crate::library::LibraryState::from_pool(pool));
        let library = "a1";
        let source = session.source_id(library);
        let draft = catalog.begin(&source).await.unwrap();
        let tracks = 100_000u32;
        let albums = 10_000u32;
        let artists = 500u32;
        for (kind, count) in [("artists", artists), ("albums", albums), ("tracks", tracks)] {
            for start in (0..count).step_by(200) {
                let batch = (start..(start + 200).min(count))
                    .map(|i| {
                        let album = if kind == "tracks" { i / 10 } else { i };
                        let artist = album % artists;
                        let album_id = format!("b{album:06x}");
                        let album_name = format!("Studio Album {album:05}");
                        let artist_id = format!("c{artist:06x}");
                        let artist_name = format!("Group artist{artist:03}");
                        let audio = kind == "tracks";
                        let (id, name) = match kind {
                            "artists" => (format!("c{i:06x}"), format!("Group artist{i:03}")),
                            "albums" => (album_id.clone(), album_name.clone()),
                            _ => (
                                format!("d{i:06x}"),
                                if i == 87_654 {
                                    "Track Violet Harbor".to_owned()
                                } else {
                                    format!("Track {i:06}")
                                },
                            ),
                        };
                        let credit = (kind != "artists").then(|| {
                            vec![NameId {
                                id: artist_id,
                                name: artist_name,
                            }]
                        });
                        catalog::IndexedItem {
                            item: music_item(
                                &session,
                                library,
                                kind,
                                Item {
                                    id,
                                    name,
                                    album: audio.then_some(album_name),
                                    album_id: audio.then_some(album_id),
                                    artist_items: credit,
                                    index_number: audio.then_some(i % 10 + 1),
                                    ..Item::default()
                                },
                            ),
                            disc_number: u32::from(audio),
                        }
                    })
                    .collect::<Vec<_>>();
                catalog.stage(draft, &batch).await.unwrap();
            }
        }
        catalog.publish(&source, draft).await.unwrap();
        let scope = catalog::Scope {
            source: &source,
            album: None,
            artist: None,
        };
        let mut slow = Vec::new();
        for (kind, search, expected, offset) in [
            ("tracks", "", u64::from(tracks), tracks - 100),
            ("tracks", "violet har", 1, 0),
            ("albums", "studio album 00140", 1, 0),
            ("artists", "group artist042", 1, 0),
            ("tracks", "track", u64::from(tracks), 0),
            ("albums", "track", u64::from(albums), 0),
            ("artists", "track", u64::from(artists), 0),
        ] {
            let query = MusicQuery {
                kind: kind.into(),
                search: search.into(),
                offset,
                limit: 100,
                ..self::tracks(library)
            };
            let mut samples = Vec::new();
            for _ in 0..20 {
                let started = Instant::now();
                let page = catalog.page(scope, &query).await.unwrap().unwrap();
                samples.push(started.elapsed());
                assert_eq!(page.total, expected, "{kind} {search:?}");
            }
            samples.sort_unstable();
            let p95 = samples[18];
            eprintln!("Jellyfin 100k {kind} {search:?} offset {offset}: p95 {p95:?}");
            if p95 > Duration::from_millis(100) {
                slow.push((kind, search, p95));
            }
        }
        assert!(slow.is_empty(), "100 ms catalog budget exceeded: {slow:?}");
    });
}

#[test]
fn mobile_track_metadata_requires_mobile_sharing_and_exact_music_membership() {
    tauri::async_runtime::block_on(async {
        let (desktop_only, f, desktop_task) = fixture(false).await;
        let id = desktop_only
            .session(false)
            .await
            .unwrap()
            .identity("a1", "aa");
        f.calls.lock().unwrap().clear();
        assert_eq!(
            desktop_only.mobile_track(id).await.unwrap_err().code,
            "disconnected"
        );
        assert!(f.calls.lock().unwrap().is_empty());
        assert!(desktop_only.status().await.connected);
        desktop_task.abort();

        let (shared, f, task) = fixture(true).await;
        let session = shared.session(true).await.unwrap();
        let track = session.identity("a1", "aa");
        f.calls.lock().unwrap().clear();
        let found = shared.mobile_track(track.clone()).await.unwrap();
        assert_eq!(found.id, track);
        assert_eq!(found.name, "Synthetic track");
        assert_eq!(*f.calls.lock().unwrap(), ["/UserViews", "/Items"]);
        let missing = shared
            .mobile_track(session.identity("a1", "bb"))
            .await
            .unwrap_err();
        assert_eq!(missing.code, "item_missing");
        let denied = shared
            .mobile_track(session.identity("b1", "aa"))
            .await
            .unwrap_err();
        assert_eq!(denied.code, "access_denied");
        assert!(shared.status().await.connected);
        task.abort();
    });
}

#[test]
fn id_lookup_cannot_graft_an_item_onto_an_authorized_library() {
    tauri::async_runtime::block_on(async {
        let (state, fixture, task) = fixture(true).await;
        let session = state.session(true).await.unwrap();
        let outside = session.identity("a1", "cc");
        assert_eq!(
            state.mobile_track(outside.clone()).await.unwrap_err().code,
            "item_missing"
        );
        for artwork in [false, true] {
            let rejected = state
                .media(&outside, artwork, &HeaderMap::new(), true)
                .await
                .unwrap_err();
            assert_eq!(rejected.code, "item_missing");
        }
        let rejected_album = state
            .collection(&outside, "album", |_, _| String::new())
            .await
            .unwrap_err();
        assert_eq!(rejected_album.code, "item_missing");
        assert!(state.status().await.connected);
        assert_eq!(
            fixture
                .calls
                .lock()
                .unwrap()
                .iter()
                .filter(|path| *path == "/Items/cf/Ancestors")
                .count(),
            4
        );
        assert!(!fixture
            .calls
            .lock()
            .unwrap()
            .iter()
            .any(|path| path.starts_with("/Audio/") || path.contains("/Images/")));

        let older_server_track = session.identity("a1", "cd");
        assert_eq!(
            state
                .mobile_track(older_server_track.clone())
                .await
                .unwrap()
                .id,
            older_server_track
        );
        assert!(fixture
            .calls
            .lock()
            .unwrap()
            .iter()
            .any(|path| path == "/Items/cd/Ancestors"));
        task.abort();
    });
}

#[test]
fn account_key_matches_existing_saved_track_ids() {
    let base = Url::parse("https://music.example.org/").unwrap();
    assert_eq!(
        jellyfin_account_key(&base, "ABCD", "ef01"),
        "d2040cc41d9c12126473227f9cf57a91"
    );
}

#[test]
fn verified_track_ids_survive_reauth_only_for_the_same_server_and_account() {
    tauri::async_runtime::block_on(async {
        let (state, fixture, task) = fixture(true).await;
        let original_session = state.session(false).await.unwrap();
        let url = original_session.base.to_string();
        let original = state.query(tracks("a1"), false).await.unwrap().items[0]
            .id
            .clone();
        let reference = JellyfinItemRef::parse(&original).unwrap();
        assert!(matches!(
            reference.binding,
            JellyfinBinding::VerifiedAccount(_)
        ));
        for (scope, same_binding) in [(0, true), (1, false), (2, false), (3, false), (0, true)] {
            fixture.scope.store(scope, Ordering::SeqCst);
            state
                .connect(url.clone(), "user".into(), "password".into(), true, true)
                .await
                .unwrap();
            let session = state.session(false).await.unwrap();
            let result = state.query(tracks("a1"), false).await.unwrap();
            assert_eq!(result.items[0].id == original, same_binding);
            assert_eq!(session.parse_identity(&original).is_ok(), same_binding);
            assert_ne!(session.namespace, original_session.namespace);
            assert_eq!(session.device_id, original_session.device_id);
            assert_eq!(
                state
                    .finish(&original_session, Ok(()))
                    .await
                    .unwrap_err()
                    .code,
                "disconnected",
                "a durable reference cannot authorize a late response from an old session"
            );
        }
        task.abort();
    });
}

fn legacy_credentials(session: &Session) -> String {
    let mut saved: serde_json::Value =
        serde_json::from_str(&session.saved_session().unwrap()).unwrap();
    let saved = saved.as_object_mut().unwrap();
    saved.remove("server_id");
    saved.remove("phone");
    serde_json::to_string(saved).unwrap()
}

#[test]
fn upgrades_legacy_credentials_once_and_resolves_their_exact_references() {
    tauri::async_runtime::block_on(async {
        let (state, fixture, task) = fixture(true).await;
        let current = state.session(false).await.unwrap();
        let legacy = format!("jf_{}_a1_aa", current.namespace);
        let stable = current.identity("a1", "aa");
        state
            .credentials
            .save(&legacy_credentials(&current))
            .unwrap();
        let restored =
            JellyfinState::with_credentials(state.credentials.clone(), state.aliases.clone());
        fixture.calls.lock().unwrap().clear();
        restored.restore().await.unwrap();
        assert!(
            fixture.calls.lock().unwrap().is_empty(),
            "startup made a network request"
        );

        let requested = [legacy.clone()];
        let (page, resolution) = tokio::join!(
            restored.query(tracks("a1"), false),
            restored.desktop_tracks(&requested, |id, _| id.to_owned()),
        );
        assert_eq!(page.unwrap().items[0].id, stable);
        let tracks = resolution.unwrap();
        assert_eq!(tracks[0].id, legacy);
        assert_eq!(tracks[0].album_id, Some(current.identity("a1", "ab")));
        let saved: SavedSession =
            serde_json::from_str(&restored.credentials.load().unwrap().unwrap()).unwrap();
        assert_eq!(saved.server_id.as_deref(), Some("abcd"));
        let calls = fixture.calls.lock().unwrap();
        assert_eq!(calls.iter().filter(|path| *path == "/Users/Me").count(), 1);
        task.abort();
    });
}

#[test]
fn proven_legacy_aliases_survive_signout_and_cannot_cross_account_bindings() {
    tauri::async_runtime::block_on(async {
        let (fixture_state, fixture, task) = fixture(true).await;
        let old_session = fixture_state.session(false).await.unwrap();
        let old_id = format!("jf_{}_a1_aa", old_session.namespace);
        let pool = crate::database::migrated_test_pool().await;
        let aliases = JellyfinAliases::persistent(pool.clone());
        let credentials = Arc::new(MemoryCredentials::default());
        credentials.save(&legacy_credentials(&old_session)).unwrap();
        let upgraded = JellyfinState::with_credentials(credentials.clone(), aliases.clone());
        upgraded.restore().await.unwrap();
        let original_source = upgraded.libraries(false).await.unwrap()[0]
            .source_id
            .clone();
        assert_eq!(
            upgraded
                .session(false)
                .await
                .unwrap()
                .parse_identity(&old_id)
                .unwrap(),
            ("a1", "aa")
        );
        upgraded.disconnect().await.unwrap();
        assert!(credentials.load().unwrap().is_none());

        for (scope, allowed) in [(1, false), (2, false), (0, true)] {
            fixture.scope.store(scope, Ordering::SeqCst);
            let reconnected = JellyfinState::with_credentials(credentials.clone(), aliases.clone());
            reconnected
                .connect(
                    old_session.base.to_string(),
                    "user".into(),
                    "password".into(),
                    true,
                    true,
                )
                .await
                .unwrap();
            let current = reconnected.libraries(false).await.unwrap();
            assert_eq!(current[0].source_id == original_source, allowed);
            let mut scoped_query = tracks("a1");
            scoped_query.source_id = Some(original_source.clone());
            let reads = fixture.calls.lock().unwrap().len();
            let page = reconnected.query(scoped_query, false).await;
            assert_eq!(page.is_ok(), allowed);
            if !allowed {
                assert_eq!(fixture.calls.lock().unwrap().len(), reads);
            }
            let resolved = reconnected
                .desktop_tracks(std::slice::from_ref(&old_id), |id, _| id.to_owned())
                .await;
            assert_eq!(resolved.is_ok(), allowed);
            if let Ok(tracks) = resolved {
                assert_eq!(tracks[0].id, old_id);
            }
        }

        let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM jellyfin_source_aliases")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(count, 1);
        task.abort();
    });
}

#[test]
fn playback_metadata_batches_are_ordered_scoped_and_preserve_signin_on_denial() {
    tauri::async_runtime::block_on(async {
        let (state, fixture, task) = fixture(false).await;
        let session = state.session(false).await.unwrap();
        let track = session.identity("a1", "aa");
        let another = session.identity("a1", "ab");
        let missing = session.identity("a1", "bb");
        fixture.calls.lock().unwrap().clear();
        let result = state
            .desktop_tracks(
                &[another.clone(), missing, track.clone(), another.clone()],
                |id, _| id.to_owned(),
            )
            .await
            .unwrap();
        assert_eq!(
            result
                .iter()
                .map(|item| item.id.as_str())
                .collect::<Vec<_>>(),
            [another.as_str(), track.as_str(), another.as_str()]
        );
        assert_eq!(
            fixture.calls.lock().unwrap().as_slice(),
            ["/UserViews", "/Items"]
        );

        let denied = state
            .desktop_tracks(&[session.identity("b1", "aa")], |_, _| String::new())
            .await
            .unwrap_err();
        assert_eq!(denied.code, "access_denied");

        fixture.forbidden.store(true, Ordering::SeqCst);
        let forbidden = state
            .desktop_tracks(&[track], |_, _| String::new())
            .await
            .unwrap_err();
        assert_eq!(forbidden.code, "access_denied");
        assert!(state.status().await.connected);
        assert!(state.credentials.load().unwrap().is_some());
        task.abort();
    });
}

#[test]
fn sharing_changes_survive_restart_without_another_login_or_a_wider_grant() {
    tauri::async_runtime::block_on(async {
        let (state, upstream, task) = fixture(false).await;
        let original = state.session(false).await.unwrap();
        let initial = state.status().await;
        assert!(!initial.mobile_enabled && !initial.phone_enabled);
        upstream.calls.lock().unwrap().clear();
        let updated = state
            .set_sharing(initial.generation, SharingTarget::Phone, true)
            .await
            .unwrap();
        assert!(!updated.mobile_enabled && updated.phone_enabled);
        assert!(state.session(true).await.is_err());
        let restored =
            JellyfinState::with_credentials(state.credentials.clone(), state.aliases.clone());
        restored.restore().await.unwrap();
        let after = restored.status().await;
        assert!(!after.mobile_enabled && after.phone_enabled);
        let session = restored.session(false).await.unwrap();
        assert_eq!(session.namespace, original.namespace);
        assert_eq!(session.device_id, original.device_id);
        assert!(restored.libraries(true).await.is_err());
        assert!(upstream.calls.lock().unwrap().is_empty());
        let old = session.phone_access.unwrap();
        restored
            .set_sharing(after.generation, SharingTarget::Phone, false)
            .await
            .unwrap();
        assert!(old.is_cancelled());
        assert!(!session.cancel.is_cancelled());
        restored.disconnect().await.unwrap();
        restored
            .connect(
                session.base.to_string(),
                "other".into(),
                "password".into(),
                true,
                false,
            )
            .await
            .unwrap();
        assert!(restored
            .set_sharing(after.generation, SharingTarget::Web, true)
            .await
            .is_err());
        assert!(restored.session(true).await.is_err());
        task.abort();
    });
}

#[test]
fn revoking_web_access_ends_its_stream_and_keeps_desktop_and_phone_active() {
    tauri::async_runtime::block_on(async {
        let (state, _, task) = fixture(true).await;
        let before = state.status().await;
        assert!(!before.phone_enabled);
        state
            .set_sharing(before.generation, SharingTarget::Phone, true)
            .await
            .unwrap();
        let desktop = state.session(false).await.unwrap();
        let id = desktop.identity("a1", "aa");
        let web = state.session(true).await.unwrap();
        let stream = state
            .media(&id, false, &HeaderMap::new(), true)
            .await
            .unwrap();
        let local = state
            .media(&id, false, &HeaderMap::new(), false)
            .await
            .unwrap();
        let updated = state
            .set_sharing(before.generation, SharingTarget::Web, false)
            .await
            .unwrap();
        assert!(updated.phone_enabled && !updated.mobile_enabled);
        assert!(!desktop.phone_access.unwrap().is_cancelled());
        assert!(!desktop.cancel.is_cancelled());
        assert!(web.cancel.is_cancelled());
        assert!(state.finish(&web, Ok(())).await.is_err());
        assert!(to_bytes(stream.into_body(), 100).await.unwrap().is_empty());
        assert_eq!(
            &to_bytes(local.into_body(), 100).await.unwrap()[..],
            b"0123456789"
        );
        assert!(state.mobile_track(id.clone()).await.is_err());
        assert!(state
            .media(&id, false, &HeaderMap::new(), true)
            .await
            .is_err());
        state
            .set_sharing(before.generation, SharingTarget::Web, true)
            .await
            .unwrap();
        assert!(web.cancel.is_cancelled());
        assert!(state.mobile_track(id).await.is_ok());
        task.abort();
    });
}

#[test]
fn storage_failure_never_publishes_or_claims_to_revoke_a_grant() {
    tauri::async_runtime::block_on(async {
        let (mut state, _, task) = fixture(true).await;
        let old = state.session(true).await.unwrap();
        state.credentials = Arc::new(FailingCredentials);
        let generation = state.status().await.generation;
        for (target, enabled) in [(SharingTarget::Phone, true), (SharingTarget::Web, false)] {
            assert!(
                matches!(state.set_sharing(generation, target, enabled).await, Err(error) if error.code == "credential_store")
            );
            let actual = state.status().await;
            assert!(actual.connected && actual.mobile_enabled && !actual.phone_enabled);
            assert!(!old.cancel.is_cancelled());
        }
        task.abort();
    });
}

#[test]
fn restores_saved_token_identity_and_mobile_consent_without_a_password() {
    tauri::async_runtime::block_on(async {
        let (state, _, task) = fixture(true).await;
        let id = state.query(tracks("a1"), false).await.unwrap().items[0]
            .id
            .clone();
        let saved = state.credentials.load().unwrap().unwrap();
        assert!(!saved.contains("synthetic-password"));
        let restored =
            JellyfinState::with_credentials(state.credentials.clone(), state.aliases.clone());
        restored.restore().await.unwrap();
        assert!(restored.status().await.connected);
        assert!(restored.status().await.mobile_enabled);
        assert_eq!(
            restored.query(tracks("a1"), true).await.unwrap().items[0].id,
            id
        );
        restored.disconnect().await.unwrap();
        assert!(state.credentials.load().unwrap().is_none());
        let restarted =
            JellyfinState::with_credentials(state.credentials.clone(), state.aliases.clone());
        restarted.restore().await.unwrap();
        assert!(!restarted.status().await.connected);
        task.abort();
    });
}

#[test]
fn connection_probe_bypasses_cached_access_and_bounds_an_unresponsive_server() {
    tauri::async_runtime::block_on(async {
        let (state, f, server) = fixture(false).await;
        state.libraries(false).await.unwrap();
        f.calls.lock().unwrap().clear();
        state.check_connection().await.unwrap();
        assert_eq!(*f.calls.lock().unwrap(), vec!["/UserViews"]);
        f.stall_views.store(true, Ordering::SeqCst);
        let result = tokio::time::timeout(Duration::from_secs(5), state.check_connection())
            .await
            .unwrap();
        assert_eq!(result.unwrap_err().code, "unavailable");
        assert!(state.status().await.connected);
        assert!(state.credentials.load().unwrap().is_some());
        f.stall_views.store(false, Ordering::SeqCst);
        state.check_connection().await.unwrap();
        f.forbidden.store(true, Ordering::SeqCst);
        assert_eq!(
            state.check_connection().await.unwrap_err().code,
            "access_denied"
        );
        assert!(state.status().await.connected);
        f.expired.store(true, Ordering::SeqCst);
        assert_eq!(state.check_connection().await.unwrap_err().code, "expired");
        assert!(!state.status().await.connected);
        server.abort();
    });
}

#[test]
fn revoked_tokens_are_removed_but_temporary_outages_preserve_sign_in() {
    tauri::async_runtime::block_on(async {
        let (state, f, task) = fixture(false).await;
        let restored =
            JellyfinState::with_credentials(state.credentials.clone(), state.aliases.clone());
        restored.restore().await.unwrap();
        assert!(!restored.status().await.mobile_enabled);
        f.expired.store(true, Ordering::SeqCst);
        assert_eq!(
            restored
                .query(tracks("a1"), false)
                .await
                .err()
                .unwrap()
                .code,
            "expired"
        );
        assert!(state.credentials.load().unwrap().is_none());
        task.abort();

        let (state, _, task) = fixture(false).await;
        task.abort();
        let _ = task.await;
        let restored =
            JellyfinState::with_credentials(state.credentials.clone(), state.aliases.clone());
        restored.restore().await.unwrap();
        assert_eq!(
            restored
                .query(tracks("a1"), false)
                .await
                .err()
                .unwrap()
                .code,
            "unavailable"
        );
        assert!(restored.status().await.connected);
        assert!(restored.credentials.load().unwrap().is_some());
        restored.disconnect().await.unwrap();
    });
}

#[test]
fn malformed_saved_sessions_report_a_warning_without_connecting() {
    tauri::async_runtime::block_on(async {
        let state = JellyfinState::default();
        state.credentials.save("{invalid").unwrap();
        assert!(state.restore().await.is_err());
        let status = state.status().await;
        assert!(!status.connected);
        assert!(status.warning.is_some());
        state.disconnect().await.unwrap();
        assert!(state.status().await.warning.is_none());
    });
}

struct DelayedCredentials {
    entered: std::sync::Mutex<Option<tokio::sync::oneshot::Sender<()>>>,
    release: std::sync::Mutex<std::sync::mpsc::Receiver<()>>,
    result: Result<Option<String>, ()>,
}

impl CredentialStore for DelayedCredentials {
    fn load(&self) -> Result<Option<String>, ()> {
        if let Some(entered) = self.entered.lock().map_err(|_| ())?.take() {
            let _ = entered.send(());
        }
        self.release
            .lock()
            .map_err(|_| ())?
            .recv_timeout(Duration::from_secs(5))
            .map_err(|_| ())?;
        self.result.clone()
    }

    fn save(&self, _: &str) -> Result<(), ()> {
        Err(())
    }

    fn clear(&self) -> Result<(), ()> {
        Err(())
    }
}

#[test]
fn credential_restore_waits_only_for_jellyfin_and_preserves_the_result() {
    tauri::async_runtime::block_on(async {
        let saved = serde_json::to_string(&SavedSession {
            device_id: None,
            base: "http://127.0.0.1:8096/".to_owned(),
            allow_http: true,
            mobile: true,
            phone: false,
            namespace: "aa10aa10aa10aa10".to_owned(),
            server_id: None,
            token: "synthetic-token".to_owned(),
            user: "a0".to_owned(),
        })
        .unwrap();

        for (read, connected, warned) in [
            (Ok(Some(saved)), true, false),
            (Ok(None), false, false),
            (Err(()), false, true),
        ] {
            let (entered, loading) = tokio::sync::oneshot::channel();
            let (release, waiting) = std::sync::mpsc::channel();
            let state = JellyfinState::with_credentials(
                Arc::new(DelayedCredentials {
                    entered: std::sync::Mutex::new(Some(entered)),
                    release: std::sync::Mutex::new(waiting),
                    result: read,
                }),
                JellyfinAliases::empty(),
            );
            let restore = state.restore();
            assert!(
                state.connection.try_read().is_err(),
                "Jellyfin must reserve the connection before spawning"
            );
            let restore = tokio::spawn(restore);
            tokio::time::timeout(Duration::from_secs(1), loading)
                .await
                .unwrap()
                .unwrap();
            let observing = state.clone();
            let mut status = tokio::spawn(async move { observing.status().await });
            assert!(tokio::time::timeout(Duration::from_millis(30), &mut status)
                .await
                .is_err());

            let local = async {
                let pool = sqlx::sqlite::SqlitePoolOptions::new()
                    .connect("sqlite::memory:")
                    .await
                    .unwrap();
                sqlx::query_scalar::<_, i64>("SELECT 1")
                    .fetch_one(&pool)
                    .await
                    .unwrap()
            };
            assert_eq!(
                tokio::time::timeout(Duration::from_secs(1), local)
                    .await
                    .unwrap(),
                1
            );
            release.send(()).unwrap();
            assert_eq!(restore.await.unwrap().is_err(), warned);
            let status = status.await.unwrap();
            assert_eq!(status.connected, connected);
            assert_eq!(status.mobile_enabled, connected);
            assert_eq!(status.warning.is_some(), warned);
        }
    });
}

struct FailingCredentials;
impl CredentialStore for FailingCredentials {
    fn load(&self) -> Result<Option<String>, ()> {
        Ok(None)
    }
    fn save(&self, _: &str) -> Result<(), ()> {
        Err(())
    }
    fn clear(&self) -> Result<(), ()> {
        Ok(())
    }
}

struct LockedCredentials {
    inner: MemoryCredentials,
    locked: AtomicBool,
}
impl CredentialStore for LockedCredentials {
    fn load(&self) -> Result<Option<String>, ()> {
        self.inner.load()
    }
    fn save(&self, value: &str) -> Result<(), ()> {
        self.inner.save(value)
    }
    fn clear(&self) -> Result<(), ()> {
        if self.locked.load(Ordering::SeqCst) {
            Err(())
        } else {
            self.inner.clear()
        }
    }
}

#[test]
fn failed_credential_deletion_keeps_sign_out_retryable_and_truthful() {
    tauri::async_runtime::block_on(async {
        let (original, _, task) = fixture(false).await;
        let store = Arc::new(LockedCredentials {
            inner: MemoryCredentials::default(),
            locked: AtomicBool::new(true),
        });
        store
            .save(&original.credentials.load().unwrap().unwrap())
            .unwrap();
        let state = JellyfinState::with_credentials(store.clone(), JellyfinAliases::empty());
        state.restore().await.unwrap();
        assert_eq!(
            state.disconnect().await.err().unwrap().code,
            "credential_store"
        );
        assert!(state.status().await.connected);
        assert!(state.status().await.warning.is_some());
        store.locked.store(false, Ordering::SeqCst);
        state.disconnect().await.unwrap();
        assert!(!state.status().await.connected);
        assert!(store.load().unwrap().is_none());
        task.abort();
    });
}

#[test]
fn secure_save_failure_does_not_claim_persistent_sign_in() {
    tauri::async_runtime::block_on(async {
        let (fixture_state, _, task) = fixture(false).await;
        let server = fixture_state.session(false).await.unwrap().base.to_string();
        let state =
            JellyfinState::with_credentials(Arc::new(FailingCredentials), JellyfinAliases::empty());
        let error = state
            .connect(
                server,
                "synthetic-user".into(),
                "synthetic-password".into(),
                true,
                false,
            )
            .await
            .err()
            .unwrap();
        assert_eq!(error.code, "credential_store");
        assert!(!state.status().await.connected);
        task.abort();
    });
}

#[test]
fn prefix_search_unions_artist_credits_and_titles_with_stable_page_boundaries() {
    tauri::async_runtime::block_on(async {
        let (state, fixture, task) = fixture(true).await;
        fixture.search_fixture.store(true, Ordering::SeqCst);
        for kind in ["tracks", "albums", "artists"] {
            let query = MusicQuery {
                kind: kind.into(),
                search: "  Alina  \t  Ver   ".into(),
                ..tracks("a1")
            };
            let expected: &[&str] = if kind == "artists" {
                &["Alina Verdan", "Alina Vernon"]
            } else {
                &["Blue Hour", "Alina Verse", "Open Water", "Alina Verdict"]
            };
            for mobile in [false, true] {
                for limit in [1, 2, 3, 5] {
                    for offset in 0..=expected.len() + 1 {
                        let page = state
                            .query(
                                MusicQuery {
                                    limit,
                                    offset: offset as u32,
                                    ..query.clone()
                                },
                                mobile,
                            )
                            .await
                            .unwrap();
                        let names = page
                            .items
                            .iter()
                            .map(|item| item.name.as_str())
                            .collect::<Vec<_>>();
                        let start = offset.min(expected.len());
                        let end = (start + limit as usize).min(expected.len());
                        assert_eq!(names, expected[start..end], "{kind} {limit} {offset}");
                        assert_eq!(page.total, expected.len() as u64);
                    }
                }
            }
        }
        let reads = fixture.calls.lock().unwrap().len();
        let error = state
            .query(
                MusicQuery {
                    search: "Alina Ver".into(),
                    ..tracks("b1")
                },
                false,
            )
            .await
            .err()
            .unwrap();
        assert_eq!(error.code, "access_denied");
        assert_eq!(fixture.calls.lock().unwrap()[reads..], ["/UserViews"]);
        task.abort();
    });
}

#[test]
fn music_only_browse_search_range_stream_and_disconnect() {
    tauri::async_runtime::block_on(async {
        let (state, f, task) = fixture(true).await;
        let roots = state.libraries(true).await.unwrap();
        assert_eq!(roots.len(), 1);
        assert_eq!(roots[0].id, "a1");
        let mut query = tracks("a1");
        query.search = "Synthetic".into();
        let page = state.query(query, true).await.unwrap();
        assert_eq!(page.items[0].duration, "2:00");
        assert!(!serde_json::to_string(&page)
            .unwrap()
            .contains("synthetic-token"));
        let id = &page.items[0].id;
        let mut headers = HeaderMap::new();
        headers.insert("range", "bytes=0-3".parse().unwrap());
        let response = state.media(id, false, &headers, true).await.unwrap();
        assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(response.headers()["cache-control"], "no-store");
        assert_eq!(
            axum::body::to_bytes(response.into_body(), 64)
                .await
                .unwrap(),
            "0123"
        );
        let response = state
            .media(id, true, &HeaderMap::new(), true)
            .await
            .unwrap();
        assert_eq!(response.headers()["content-type"], "image/png");
        assert!(f
            .calls
            .lock()
            .unwrap()
            .iter()
            .any(|path| path == "/Items/ab/Images/Primary"));
        state.disconnect().await.unwrap();
        assert!(!state.status().await.connected);
        assert_eq!(
            state
                .media(id, false, &HeaderMap::new(), false)
                .await
                .err()
                .unwrap()
                .code,
            "disconnected"
        );
        assert!(!f
            .calls
            .lock()
            .unwrap()
            .iter()
            .any(|path| path.contains("b1") || path.contains("c1") || path.contains("d1")));
        task.abort();
    });
}

#[test]
fn desktop_time_seek_restarts_only_authorized_audio_at_an_in_bounds_timestamp() {
    tauri::async_runtime::block_on(async {
        let (state, _, task) = fixture(false).await;
        let session = state.session(false).await.unwrap();
        let id = session.identity("a1", "aa");
        let track = state.query(tracks("a1"), false).await.unwrap();
        let timeline = track.items[0].audio.as_ref().unwrap();
        assert!(timeline.transcodes);
        assert_eq!(timeline.duration_ms, 120_000);
        let mut headers = HeaderMap::new();
        headers.insert("range", "bytes=0-1".parse().unwrap());
        for position in [0, 1, 10_123, 114_999] {
            let response = state
                .desktop_audio(
                    &id,
                    DesktopAudioRequest {
                        start_ms: Some(position),
                        ..Default::default()
                    },
                    &headers,
                )
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::OK);
            assert_eq!(
                axum::body::to_bytes(response.into_body(), 64)
                    .await
                    .unwrap(),
                (position * 10_000).to_string()
            );
        }
        let tail = state
            .desktop_audio(
                &id,
                DesktopAudioRequest {
                    start_ms: Some(119_999),
                    ..Default::default()
                },
                &headers,
            )
            .await
            .unwrap();
        assert_eq!(tail.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(tail.headers()["content-range"], "bytes 0-1/10");
        assert_eq!(
            axum::body::to_bytes(tail.into_body(), 64).await.unwrap(),
            "11"
        );
        let full_tail = state
            .desktop_audio(
                &id,
                DesktopAudioRequest {
                    start_ms: Some(115_000),
                    ..Default::default()
                },
                &HeaderMap::new(),
            )
            .await
            .unwrap();
        assert_eq!(
            axum::body::to_bytes(full_tail.into_body(), 64)
                .await
                .unwrap(),
            "1150000000"
        );
        for position in [120_000, u64::MAX] {
            assert_eq!(
                state
                    .desktop_audio(
                        &id,
                        DesktopAudioRequest {
                            start_ms: Some(position),
                            ..Default::default()
                        },
                        &headers
                    )
                    .await
                    .unwrap_err()
                    .code,
                "invalid_query"
            );
        }
        let outside = session.identity("a1", "cc");
        assert_eq!(
            state
                .desktop_audio(
                    &outside,
                    DesktopAudioRequest {
                        start_ms: Some(1000),
                        ..Default::default()
                    },
                    &headers
                )
                .await
                .unwrap_err()
                .code,
            "item_missing"
        );
        task.abort();
    });
}

#[test]
fn mp4_aliases_use_original_audio_and_repair_old_catalog_timelines() {
    tauri::async_runtime::block_on(async {
        let (state, fixture, server) = fixture(false).await;
        let container = "mov,mp4,m4a,3gp,3g2,mj2";
        *fixture.audio_container.lock().unwrap() = Some(container.into());
        let session = state.session(false).await.unwrap();
        let id = session.identity("a1", "aa");
        let item = state
            .query(tracks("a1"), false)
            .await
            .unwrap()
            .items
            .pop()
            .unwrap();
        assert!(!item.audio.as_ref().unwrap().transcodes);
        let mut legacy = serde_json::to_value(item).unwrap();
        legacy["audio"]["transcodes"] = true.into();
        assert!(
            !MusicItem::from_catalog(&legacy.to_string())
                .unwrap()
                .audio
                .unwrap()
                .transcodes
        );
        let mut headers = HeaderMap::new();
        headers.insert("range", "bytes=4-".parse().unwrap());
        let resumed = state
            .desktop_audio(&id, DesktopAudioRequest::default(), &headers)
            .await
            .unwrap();
        assert_eq!(resumed.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(to_bytes(resumed.into_body(), 64).await.unwrap(), "456789");
        *fixture.audio_container.lock().unwrap() = Some("aiff".into());
        // The synthetic progressive encoder restarts at byte zero for this request.
        assert!(state
            .desktop_audio(&id, DesktopAudioRequest::default(), &headers)
            .await
            .is_err());
        assert!(state
            .desktop_audio(
                &id,
                DesktopAudioRequest {
                    start_ms: Some(20_000),
                    ..Default::default()
                },
                &headers
            )
            .await
            .is_err());
        server.abort();
    });
}

#[test]
fn desktop_reload_uses_one_distinct_transcode_session_per_media_load() {
    tauri::async_runtime::block_on(async {
        let (state, fixture, task) = fixture(false).await;
        let session = state.session(false).await.unwrap();
        let id = session.identity("a1", "aa");
        for (start_ms, stream_id) in [
            (None, "run-1"),
            (Some(12_000), "run-2"),
            (Some(12_000), "run-3"),
        ] {
            let request = DesktopAudioRequest {
                start_ms,
                stream_id: Some(stream_id.into()),
            };
            assert_eq!(
                state
                    .desktop_audio(&id, request, &HeaderMap::new())
                    .await
                    .unwrap()
                    .status(),
                StatusCode::OK
            );
        }
        assert_eq!(
            *fixture.stream_sessions.lock().unwrap(),
            [
                "jukebox-run-1",
                "jukebox-run-2-120000000",
                "jukebox-run-3-120000000"
            ]
        );
        let calls = fixture.calls.lock().unwrap().len();
        assert!(state
            .desktop_audio(
                &id,
                DesktopAudioRequest {
                    start_ms: Some(0),
                    stream_id: Some("bad&id=other".into())
                },
                &HeaderMap::new()
            )
            .await
            .is_err());
        assert_eq!(fixture.calls.lock().unwrap().len(), calls);
        task.abort();
    });
}

#[test]
fn artwork_uses_one_music_root_check_and_one_scoped_album_lookup() {
    tauri::async_runtime::block_on(async {
        let (state, f, task) = fixture(true).await;
        let session = state.session(true).await.unwrap();
        f.calls.lock().unwrap().clear();
        let album_id = session.identity("a1", "ab");
        assert_eq!(
            state
                .media(&album_id, true, &HeaderMap::new(), true)
                .await
                .unwrap()
                .status(),
            StatusCode::OK
        );
        assert_eq!(
            *f.calls.lock().unwrap(),
            ["/UserViews", "/Items", "/Items/ab/Images/Primary"]
        );

        f.calls.lock().unwrap().clear();
        let track_id = session.identity("a1", "aa");
        assert_eq!(
            state
                .media(&track_id, true, &HeaderMap::new(), true)
                .await
                .unwrap()
                .status(),
            StatusCode::OK
        );
        assert_eq!(
            *f.calls.lock().unwrap(),
            ["/UserViews", "/Items", "/Items", "/Items/ab/Images/Primary"]
        );

        f.calls.lock().unwrap().clear();
        f.mixed.store(true, Ordering::SeqCst);
        assert!(state
            .media(&album_id, true, &HeaderMap::new(), true)
            .await
            .is_err());
        assert_eq!(*f.calls.lock().unwrap(), ["/UserViews", "/Items"]);
        task.abort();
    });
}

#[test]
fn desktop_album_covers_reuse_catalog_authorization_and_cache_by_version() {
    tauri::async_runtime::block_on(async {
        let (state, f, task) = fixture(false).await;
        let mut albums = tracks("a1");
        albums.kind = "albums".into();
        let url = |id: &str, tag: Option<&str>| format!("{id}?v={}", tag.unwrap_or_default());
        let page = state.desktop_query(albums.clone(), url).await.unwrap();
        let album = &page.items[0];
        assert_eq!(album.year, Some(2001));
        assert_eq!(
            album.artwork.as_deref(),
            Some(url(&album.id, Some("e1")).as_str())
        );
        f.calls.lock().unwrap().clear();

        for _ in 0..2 {
            let cover = state.desktop_artwork(&album.id, Some("e1")).await.unwrap();
            assert_eq!(cover.headers()["cache-control"], "no-store");
            assert_eq!(cover.headers()["content-type"], "image/png");
            assert_eq!(
                to_bytes(cover.into_body(), 64).await.unwrap(),
                "synthetic-image"
            );
        }
        assert_eq!(*f.calls.lock().unwrap(), ["/Items/ab/Images/Primary"]);

        albums.search = "changed cover".into();
        let updated = state.desktop_query(albums.clone(), url).await.unwrap();
        assert_eq!(
            updated.items[0].artwork.as_deref(),
            Some(url(&album.id, Some("e2")).as_str())
        );
        let cover = state.desktop_artwork(&album.id, Some("e2")).await.unwrap();
        assert_eq!(
            to_bytes(cover.into_body(), 64).await.unwrap(),
            "updated-image"
        );

        albums.search = "no cover".into();
        assert!(state.desktop_query(albums, url).await.unwrap().items[0]
            .artwork
            .is_none());

        f.calls.lock().unwrap().clear();
        let other_root = album.id.replace("_a1_", "_b1_");
        assert!(state
            .desktop_artwork(&other_root, Some("e1"))
            .await
            .is_err());
        assert_eq!(*f.calls.lock().unwrap(), ["/UserViews"]);

        state.disconnect().await.unwrap();
        assert!(state.desktop_artwork(&album.id, Some("e1")).await.is_err());
        task.abort();
    });
}

#[test]
fn a_cold_album_cover_must_match_its_version_before_entering_the_cache() {
    tauri::async_runtime::block_on(async {
        let (state, f, task) = fixture(false).await;
        let s = state.session(false).await.unwrap();
        let album = s.identity("a1", "ab");
        f.calls.lock().unwrap().clear();
        assert!(state.desktop_artwork(&album, Some("e2")).await.is_err());
        assert!(!f
            .calls
            .lock()
            .unwrap()
            .iter()
            .any(|call| call.ends_with("/Images/Primary")));
        let cover = state.desktop_artwork(&album, Some("e1")).await.unwrap();
        assert_eq!(
            to_bytes(cover.into_body(), 64).await.unwrap(),
            "synthetic-image"
        );
        let mut query = tracks("a1");
        query.kind = "albums".into();
        query.search = "changed cover".into();
        state
            .desktop_query(query, |id, _| id.to_owned())
            .await
            .unwrap();
        let cover = state.desktop_artwork(&album, Some("e2")).await.unwrap();
        assert_eq!(
            to_bytes(cover.into_body(), 64).await.unwrap(),
            "updated-image"
        );
        task.abort();
    });
}

#[test]
fn direct_collection_links_resolve_exact_albums_and_scoped_artist_credits() {
    tauri::async_runtime::block_on(async {
        let (state, f, task) = fixture(false).await;
        let s = state.session(false).await.unwrap();
        let artwork_url = |id: &str, _tag: Option<&str>| id.to_owned();
        let track = state
            .desktop_query(tracks("a1"), artwork_url)
            .await
            .unwrap()
            .items
            .remove(0);
        let album_id = s.identity("a1", "ab");
        let artist_id = s.identity("a1", "ac");
        assert_eq!(track.album_id.as_deref(), Some(album_id.as_str()));
        assert_eq!(track.artists[0].id, artist_id);
        let album = state
            .collection(&album_id, "album", artwork_url)
            .await
            .unwrap();
        let same_title = state
            .collection(&s.identity("a1", "af"), "album", artwork_url)
            .await
            .unwrap();
        assert_eq!(album.name, same_title.name);
        assert_ne!(album.id, same_title.id);
        assert_eq!(album.artists[0].id, artist_id);
        assert_eq!(album.artwork.as_deref(), Some(album_id.as_str()));
        let artist = state
            .collection(&artist_id, "artist", artwork_url)
            .await
            .unwrap();
        assert_eq!(artist.name, "Synthetic artist");
        assert_eq!(artist.id, artist_id);
        assert!(state
            .collection(&s.identity("a1", "ad"), "artist", artwork_url)
            .await
            .is_err());
        f.calls.lock().unwrap().clear();
        assert!(state
            .collection(&s.identity("b1", "ac"), "artist", artwork_url)
            .await
            .is_err());
        assert_eq!(*f.calls.lock().unwrap(), ["/UserViews"]);
        task.abort();
    });
}

#[test]
fn rejects_nonmusic_roots_items_and_forged_streams() {
    tauri::async_runtime::block_on(async {
        let (state, f, task) = fixture(false).await;
        assert_eq!(
            state.libraries(true).await.err().unwrap().code,
            "disconnected"
        );
        for root in ["b1", "c1", "d1", "../../outside"] {
            assert!(state.query(tracks(root), false).await.is_err());
        }
        assert!(!f.calls.lock().unwrap().iter().any(|path| path == "/Items"));
        let id = state.query(tracks("a1"), false).await.unwrap().items[0]
            .id
            .clone();
        let forged = id.replace("_aa", "_bb");
        assert!(state
            .media(&forged, false, &HeaderMap::new(), false)
            .await
            .is_err());
        assert!(!f
            .calls
            .lock()
            .unwrap()
            .iter()
            .any(|path| path.starts_with("/Audio/")));
        f.mixed.store(true, Ordering::SeqCst);
        assert_eq!(
            state.query(tracks("a1"), false).await.err().unwrap().code,
            "invalid_response"
        );
        task.abort();
    });
}

#[test]
fn expires_sessions_and_rejects_inflight_results_after_disconnect() {
    tauri::async_runtime::block_on(async {
        let (state, f, task) = fixture(true).await;
        let cancel = state.session(false).await.unwrap().cancel;
        f.expired.store(true, Ordering::SeqCst);
        assert_eq!(
            state.query(tracks("a1"), false).await.err().unwrap().code,
            "expired"
        );
        assert!(!state.status().await.connected);
        assert!(cancel.is_cancelled());
        task.abort();
        let (state, _, task) = fixture(true).await;
        let concurrent = state.clone();
        let mut query = tracks("a1");
        query.search = "slow".into();
        let pending = tokio::spawn(async move { concurrent.query(query, false).await });
        tokio::time::sleep(Duration::from_millis(30)).await;
        state.disconnect().await.unwrap();
        assert_eq!(pending.await.unwrap().err().unwrap().code, "disconnected");
        task.abort();
    });
}

#[test]
fn saved_playlist_tracks_use_authorized_music_roots_and_keep_the_session_on_denial() {
    tauri::async_runtime::block_on(async {
        let (state, fixture, task) = fixture(false).await;
        let session = state.session(false).await.unwrap();
        let track = session.identity("a1", "aa");
        let missing = session.identity("a1", "bb");
        let forbidden_root = session.identity("b1", "aa");
        fixture.calls.lock().unwrap().clear();
        let found = state
            .playlist_tracks(&[track.clone(), track.clone(), missing])
            .await
            .unwrap();
        assert_eq!(found.len(), 1);
        assert_eq!(found[&track].0, session.source_id("a1"));
        assert_eq!(found[&track].1.id, track);
        assert_eq!(*fixture.calls.lock().unwrap(), ["/UserViews", "/Items"]);
        let denied = state.playlist_tracks(&[forbidden_root]).await.unwrap_err();
        assert_eq!(denied.code, "access_denied");
        assert!(state.status().await.connected);

        fixture.forbidden.store(true, Ordering::SeqCst);
        let denied = state
            .playlist_tracks(std::slice::from_ref(&track))
            .await
            .unwrap_err();
        assert_eq!(denied.code, "access_denied");
        assert!(state.status().await.connected);
        fixture.forbidden.store(false, Ordering::SeqCst);
        assert_eq!(state.playlist_tracks(&[track]).await.unwrap().len(), 1);
        state.disconnect().await.unwrap();
        task.abort();
    });
}

#[path = "jellyfin_mixed_performance.rs"]
mod mixed_performance;

#[test]
fn legacy_device_binding_survives_upgrade_and_sign_out_without_reusing_track_namespaces() {
    tauri::async_runtime::block_on(async {
        let (state, _, task) = fixture(true).await;
        let first = state.session(false).await.unwrap();
        let mut old: serde_json::Value =
            serde_json::from_str(&state.credentials.load().unwrap().unwrap()).unwrap();
        old.as_object_mut().unwrap().remove("device_id");
        state.credentials.save(&old.to_string()).unwrap();
        let pool = crate::database::empty_test_pool().await;
        let reopen = || {
            let mut reopened = JellyfinState::with_credentials(
                state.credentials.clone(),
                JellyfinAliases::persistent(pool.clone()),
            );
            reopened.catalog = Some(catalog::Catalog::new(
                crate::library::LibraryState::from_pool(pool.clone()),
            ));
            reopened
        };
        let upgraded = reopen();
        upgraded.restore().await.unwrap();
        assert_eq!(
            upgraded.session(false).await.unwrap().device_id,
            first.namespace
        );
        upgraded.disconnect().await.unwrap();
        let restarted = reopen();
        restarted
            .connect(
                first.base.to_string(),
                "user".into(),
                "password".into(),
                true,
                true,
            )
            .await
            .unwrap();
        let next = restarted.session(false).await.unwrap();
        assert_eq!(next.device_id, first.namespace);
        assert_ne!(next.namespace, first.namespace);
        assert_ne!(
            JellyfinState::default().device_id(None).await.unwrap(),
            next.device_id
        );
        task.abort();
    });
}

#[test]
fn reporting_ignores_mobile_streams_and_never_retargets_old_plays_after_disconnect() {
    tauri::async_runtime::block_on(async {
        let (state, fixture, task) = fixture(true).await;
        let session = state.session(false).await.unwrap();
        let track = session.identity("a1", "aa");
        let mut reporter = reporting::Reporter::new(state.clone());
        state
            .media(&track, false, &HeaderMap::new(), true)
            .await
            .unwrap();
        reporter.playing(&track, 0);
        reporter.finish(false);
        reporter.drain().unwrap().await.unwrap();
        assert!(fixture.reports.lock().unwrap().is_empty());
        state
            .desktop_audio(
                &track,
                DesktopAudioRequest {
                    start_ms: None,
                    stream_id: Some("run".into()),
                },
                &HeaderMap::new(),
            )
            .await
            .unwrap();
        reporter.playing(&track, 0);
        reporter.drain().unwrap().await.unwrap();
        state.disconnect().await.unwrap();
        state
            .connect(
                session.base.to_string(),
                "user".into(),
                "password".into(),
                true,
                true,
            )
            .await
            .unwrap();
        reporter.observe(9000, true, true);
        reporter.finish(false);
        reporter.playing(&track, 0);
        reporter.drain().unwrap().await.unwrap();
        assert_eq!(fixture.reports.lock().unwrap().len(), 1);
        task.abort();
    });
}

pub(crate) async fn companion_track(
    shared: bool,
    verified: bool,
    track: &serde_json::Value,
) -> (JellyfinState, String) {
    let state = JellyfinState::default();
    let source = &track["source"];
    let base = Url::parse("https://example.test/").unwrap();
    let user = source["userId"].as_str().unwrap().to_owned();
    let server = source["serverId"].as_str().filter(|_| verified);
    let cancel = CancellationToken::new();
    let session = Session {
        identity: AccountIdentity::from_server(server, &base, &user),
        base,
        user,
        token: "synthetic".to_owned(),
        namespace: "a".repeat(16),
        web_access: None,
        phone_access: shared.then(|| cancel.child_token()),
        client: http_client().unwrap(),
        cancel,
        device_id: "c".repeat(32),
        desktop_streams: Default::default(),
        artwork: Arc::default(),
        catalog_access: Arc::default(),
    };
    let id = remember_companion_track(&session, track);
    for next in track["upNext"].as_array().into_iter().flatten() {
        remember_companion_track(&session, next);
    }
    state.connection.write().await.session = Some(session);
    (state, id)
}

fn remember_companion_track(session: &Session, track: &serde_json::Value) -> String {
    let source = &track["source"];
    let item = Item {
        id: source["itemId"].as_str().unwrap().to_owned(),
        kind: "Audio".into(),
        name: track["title"].as_str().unwrap().to_owned(),
        artists: Some(vec![track["artist"].as_str().unwrap().to_owned()]),
        run_time_ticks: Some(track["durationMs"].as_u64().unwrap() * 10_000),
        ..Default::default()
    };
    let id = session.identity("a1", &item.id);
    session.desktop_streams.remember(reporting::Stream {
        id: id.clone(),
        direct: true,
        metadata: Arc::new(music_item(session, "a1", "tracks", item)),
    });
    id
}

#[test]
fn listen_uses_selected_sources_exact_copies_and_real_history() {
    use crate::library::{catalog_groups::GroupedQuery, LibraryState};
    use serde_json::json;

    tauri::async_runtime::block_on(async {
        let (mut state, fixture, upstream) = fixture(true).await;
        fixture.index_fixture.store(5, Ordering::SeqCst);
        let pool = crate::database::empty_test_pool().await;
        let library = LibraryState::from_pool(pool.clone());
        library.ensure_initialized().await.unwrap();
        seed_forest_album(&pool).await;
        state.catalog = Some(catalog::Catalog::new(library.clone()));
        let session = state.session(true).await.unwrap();
        let remote = session.source_id("a1");
        state.refresh_catalog().await.unwrap();
        let query = |sources: serde_json::Value,
                     listen: serde_json::Value,
                     collapse: bool|
         -> GroupedQuery {
            serde_json::from_value(json!({
                "sourceIds":sources, "limit":100, "collapse":collapse,
                "view":"tracks", "listen":listen
            }))
            .unwrap()
        };
        let read = |q: GroupedQuery| async {
            serde_json::to_value(library.grouped_catalog(&state, q, false).await.unwrap()).unwrap()
        };
        let both = json!(["local", remote]);
        let overview = json!({"kind":"overview","start":20260101,"end":20260131,"previousStart":20251201,"previousEnd":20251231});
        assert!(library
            .grouped_catalog(&state, query(both.clone(), overview.clone(), true), true)
            .await
            .is_err());
        assert_eq!(
            read(query(both.clone(), overview.clone(), true)).await["overview"]["days"],
            json!([])
        );
        let album_query: GroupedQuery =
            serde_json::from_value(json!({"view":"tracks","sourceIds":both,"collapse":true}))
                .unwrap();
        let page = read(album_query).await;
        let song = page["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["track"]["title"] == "Glass Lantern")
            .unwrap();
        let jellyfin = song["copies"][1]["id"].as_str().unwrap();
        for (at, source, id, ms) in [
            ("2025-12-31 23:59", "local", "local-forest-1", 62000),
            ("2026-01-01 00:01", "local", "local-forest-1", 120000),
            ("2026-01-01 12:00", remote.as_str(), jellyfin, 110000),
            ("2026-01-01 23:59", remote.as_str(), jellyfin, 60000),
            ("2026-01-02 00:00", "local", "local-forest-1", 0),
        ] {
            sqlx::query(
                "INSERT INTO play_history(track_id,catalog_source_id,title_snapshot,artist_snapshot,album_snapshot,
                source_kind,started_at,ended_at,completed,listened_ms,open_slot)
                VALUES (?1,?2,'Glass Lantern','','','context',datetime(?3,'utc'),datetime(?3,'utc'),0,?4,NULL)"
            ).bind(id).bind(source).bind(at).bind(ms).execute(&pool).await.unwrap();
        }
        let summary = read(query(both.clone(), overview.clone(), true)).await;
        let stats = &summary["overview"];
        assert_eq!(stats["previousMs"], 62000);
        let hours = stats["hours"].as_array().unwrap();
        assert_eq!(hours.len(), 7 * 24);
        // Thursday, from local midnight to just before Friday.
        assert_eq!(hours[3 * 24], 120000);
        assert_eq!(hours[3 * 24 + 12], 110000);
        assert_eq!(hours[3 * 24 + 23], 60000);
        assert_eq!(
            hours
                .iter()
                .map(|value| value.as_i64().unwrap())
                .sum::<i64>(),
            290000
        );
        assert_eq!(stats["days"].as_array().unwrap().len(), 1);
        let day = &stats["days"][0];
        assert_eq!(day["date"], 20260101);
        assert_eq!(day["localMs"], 120000);
        assert_eq!(day["jellyfinMs"], 170000);
        assert_eq!(day["plays"], 3);
        assert_eq!(stats["tracks"], 1);
        assert_eq!(
            stats["leaders"].as_array().unwrap().len(),
            summary["items"].as_array().unwrap().len()
        );
        let top = stats["leaders"]
            .as_array()
            .unwrap()
            .iter()
            .find(|entry| entry["kind"] == "track")
            .unwrap();
        assert_eq!(top["listenedMs"], 290000);
        assert_eq!(top["previousMs"], 62000);
        assert_eq!(
            read(query(both.clone(), overview.clone(), false)).await["overview"]["tracks"],
            2
        );
        let replay = json!({"kind":"day","date":20260101,"through":day["through"]});
        let history = read(query(both.clone(), replay.clone(), true)).await;
        assert_eq!(history["total"], 3);
        for (i, id) in ["local-forest-1", jellyfin, jellyfin]
            .into_iter()
            .enumerate()
        {
            assert_eq!(history["items"][i]["track"]["id"], id);
        }
        assert_eq!(
            read(query(json!([remote]), replay.clone(), true)).await["total"],
            2
        );
        assert_eq!(
            read(query(json!(["local"]), replay.clone(), true)).await["total"],
            1
        );
        sqlx::query("WITH RECURSIVE repeats(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM repeats WHERE n<103)
            INSERT INTO play_history(track_id,catalog_source_id,title_snapshot,artist_snapshot,album_snapshot,
                source_kind,started_at,ended_at,completed,listened_ms,open_slot)
                SELECT 'local-forest-1','local','','','','context',datetime('2026-01-01 16:00','utc'),datetime('2026-01-01 16:00','utc'),1,60000,NULL FROM repeats"
        ).execute(&pool).await.unwrap();
        assert_eq!(read(query(both.clone(), replay, true)).await["total"], 3);
        let all = read(query(both.clone(), overview, true)).await;
        assert_eq!(all["overview"]["days"][0]["plays"], 106);
        let mut last = query(
            both,
            json!({"kind":"day","date":20260101,"through":all["overview"]["days"][0]["through"]}),
            true,
        );
        last.offset = 100;
        last.limit = 6;
        let page = read(last).await;
        assert_eq!(page["items"].as_array().unwrap().len(), 6);
        assert_eq!(page["items"][5]["track"]["id"], jellyfin);
        upstream.abort();
    });
}
