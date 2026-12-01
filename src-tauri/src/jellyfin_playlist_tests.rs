use super::*;
use axum::{
    extract::{Query, State},
    http::{Method, Uri},
    routing::any,
    Json, Router,
};
use serde_json::{json, Value};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Mutex as StdMutex,
};

#[derive(Clone, Default)]
struct PlaylistFixture {
    reordered: Arc<AtomicBool>,
    requests: Arc<StdMutex<Vec<String>>>,
}

async fn endpoint(
    State(fixture): State<PlaylistFixture>,
    method: Method,
    uri: Uri,
    Query(query): Query<HashMap<String, String>>,
    headers: HeaderMap,
) -> Response {
    let path = uri.path();
    if path == "/Users/AuthenticateByName" {
        assert_eq!(method, Method::POST);
        return Json(json!({
            "AccessToken": "synthetic-playlist-token",
            "ServerId": "abcd",
            "User": { "Id": "a0", "Policy": { "IsAdministrator": false } },
        }))
        .into_response();
    }
    assert_eq!(method, Method::GET, "Jukebox only reads provider playlists");
    assert!(headers
        .get("Authorization")
        .unwrap()
        .to_str()
        .unwrap()
        .contains("synthetic-playlist-token"));
    assert_eq!(query.get("UserId").map(String::as_str), Some("a0"));
    fixture.requests.lock().unwrap().push(path.to_owned());
    let result = match path {
        "/Items" if query.get("IncludeItemTypes").map(String::as_str) == Some("Playlist") => {
            assert_eq!(query.get("MediaTypes").map(String::as_str), Some("Audio"));
            let list = [
                json!({"Id":"e1","Name":"Evening mix","Type":"Playlist"}),
                json!({"Id":"e3","Name":"Large mix","Type":"Playlist"}),
            ];
            let search = query.get("SearchTerm").map_or("", String::as_str);
            let items = list
                .into_iter()
                .filter(|item| {
                    item["Name"]
                        .as_str()
                        .unwrap()
                        .to_lowercase()
                        .contains(search)
                })
                .collect::<Vec<_>>();
            let total = items.len();
            let offset = query["StartIndex"].parse().unwrap();
            let limit = query["Limit"].parse().unwrap();
            json!({"Items":items.into_iter().skip(offset).take(limit).collect::<Vec<_>>(), "TotalRecordCount":total})
        }
        "/Playlists/e1/Items" => {
            assert_eq!(query.get("EnableImages").map(String::as_str), Some("false"));
            let mut items = vec![
                json!({"Id":"aa","Type":"Audio","PlaylistItemId":"100"}),
                json!({"Id":"aa","Type":"Movie","PlaylistItemId":"101","Name":"Private movie title"}),
                json!({"Id":"bb","Type":"Audio","PlaylistItemId":null,"Name":"Private audio title"}),
                json!({"Id":"aa","Type":"Audio","PlaylistItemId":"102"}),
                json!({"Id":"ca","Type":"Audio","PlaylistItemId":null}),
            ];
            if fixture.reordered.load(Ordering::SeqCst) {
                items.swap(0, 4);
            }
            json!({"Items":items, "TotalRecordCount":5})
        }
        "/Playlists/e2/Items" => return StatusCode::FORBIDDEN.into_response(),
        "/Playlists/e3/Items" => {
            let items = (0..1024)
                .map(|index| {
                    json!({
                        "Id": format!("{:04x}", index % 96),
                        "Type": "Audio",
                        "PlaylistItemId": format!("{index:04x}"),
                    })
                })
                .collect::<Vec<_>>();
            json!({"Items":items, "TotalRecordCount":1024})
        }
        "/Playlists/e4/Items" => json!({"Items":[], "TotalRecordCount":10001}),
        "/Playlists/e5/Items" => json!({"Items":[], "TotalRecordCount":5}),
        "/Playlists/e6/Items" => json!({"Items":[], "TotalRecordCount":0}),
        "/UserViews" => json!({"Items":[
            {"Id":"a1","CollectionType":"music"},
            {"Id":"a2","CollectionType":"music"},
            {"Id":"b1","CollectionType":"books"}
        ]}),
        "/Items" => {
            assert_eq!(
                query.get("IncludeItemTypes").map(String::as_str),
                Some("Audio")
            );
            let root = query["ParentId"].as_str();
            assert!(matches!(root, "a1" | "a2"));
            let ids = query["Ids"].split(',').collect::<Vec<_>>();
            assert!(ids.len() <= MAX_TRACK_LOOKUP);
            let items = ids
                .into_iter()
                .filter(|id| {
                    (root == "a1" && (*id == "aa" || (id.len() == 4 && id.starts_with('0'))))
                        || (root == "a2" && *id == "ca")
                })
                .map(|id| {
                    json!({
                        "Id":id, "Type":"Audio", "Name":"Authorized track",
                        "Album":"Test album", "AlbumId":"ab", "Artists":["Test artist"],
                    })
                })
                .collect::<Vec<_>>();
            json!({"Items":items})
        }
        _ => panic!("Unexpected playlist fixture route {path}"),
    };
    Json(result).into_response()
}

async fn fixture() -> (
    JellyfinState,
    Session,
    PlaylistFixture,
    tokio::task::JoinHandle<()>,
) {
    let fixture = PlaylistFixture::default();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let app = Router::new()
        .fallback(any(endpoint))
        .with_state(fixture.clone());
    let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let jellyfin = JellyfinState::default();
    jellyfin
        .connect(
            url,
            "test-account".into(),
            "test-password".into(),
            true,
            false,
        )
        .await
        .unwrap();
    let session = jellyfin.session(false).await.unwrap();
    (jellyfin, session, fixture, task)
}

fn id(session: &Session, item: &str) -> String {
    format!("jfp_{}_{item}", session.account_key())
}

#[test]
fn ordinary_account_reads_ordered_occurrences_and_authorizes_only_audio_in_music_roots() {
    tauri::async_runtime::block_on(async {
        let (jellyfin, session, fixture, task) = fixture().await;
        let query = serde_json::from_value(json!({"q":"mix","offset":1,"limit":1})).unwrap();
        let page = serde_json::to_value(jellyfin.visible_playlists(query).await.unwrap()).unwrap();
        assert_eq!(
            page,
            json!({"items":[{"id":id(&session,"e3"),"name":"Large mix"}], "total":2})
        );
        let details = serde_json::to_value(
            jellyfin
                .playlist_detail(&session, &id(&session, "e1"))
                .await
                .unwrap(),
        )
        .unwrap();
        let aa = session.identity("a1", "aa");
        let ca = session.identity("a2", "ca");
        assert_eq!(
            details["entries"],
            json!([
                {"state":"playable", "trackId":aa},
                {"state":"unsupported_media"},
                {"state":"unavailable_track"},
                {"state":"playable", "trackId":aa},
                {"state":"playable", "trackId":ca},
            ])
        );
        assert_eq!(details["tracks"].as_object().unwrap().len(), 2);
        assert!(!details.to_string().contains("Private"));
        assert_eq!(
            *fixture.requests.lock().unwrap(),
            [
                "/Items",
                "/Playlists/e1/Items",
                "/UserViews",
                "/Items",
                "/Items"
            ]
        );
        let changed_id = "jfp_00000000000000000000000000000000_e1";
        assert_eq!(
            jellyfin
                .playlist_detail(&session, changed_id)
                .await
                .err()
                .unwrap()
                .code,
            "disconnected"
        );
        let denied = jellyfin
            .playlist_detail(&session, &id(&session, "e2"))
            .await
            .err()
            .unwrap();
        assert_eq!(denied.code, "access_denied");
        assert!(jellyfin.status().await.connected);
        task.abort();
    });
}

#[test]
fn copy_revalidates_before_writing_and_preserves_distinct_occurrences() {
    tauri::async_runtime::block_on(async {
        let (jellyfin, session, fixture, task) = fixture().await;
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        let library = crate::library::LibraryState::from_pool(pool);
        let original_id = id(&session, "e1");
        let snapshot = serde_json::to_value(
            jellyfin
                .playlist_detail(&session, &original_id)
                .await
                .unwrap(),
        )
        .unwrap();
        let revision = snapshot["revision"].as_str().unwrap();
        fixture.reordered.store(true, Ordering::SeqCst);
        let stale = jellyfin
            .copy_playlist(&library, &original_id, revision, "Evening copy".into())
            .await
            .unwrap_err();
        assert_eq!(stale.code, "playlist_changed");
        assert_eq!(
            library
                .list_playlists(Default::default())
                .await
                .unwrap()
                .total,
            0
        );
        let denied = jellyfin
            .copy_playlist(
                &library,
                &id(&session, "e2"),
                revision,
                "Denied copy".into(),
            )
            .await
            .unwrap_err();
        assert_eq!(denied.code, "access_denied");
        assert!(jellyfin.status().await.connected);
        assert_eq!(
            library
                .list_playlists(Default::default())
                .await
                .unwrap()
                .total,
            0
        );

        fixture.reordered.store(false, Ordering::SeqCst);
        let copied = jellyfin
            .copy_playlist(&library, &original_id, revision, "Evening copy".into())
            .await
            .unwrap();
        assert_eq!(copied.entry_count, 3);
        let page = library
            .list_playlist_entries(copied.id, Default::default())
            .await
            .unwrap();
        assert_eq!(
            page.items
                .iter()
                .map(|entry| &entry.song_id)
                .collect::<Vec<_>>(),
            [
                &session.identity("a1", "aa"),
                &session.identity("a1", "aa"),
                &session.identity("a2", "ca")
            ]
        );
        assert_eq!(
            page.items
                .iter()
                .map(|entry| &entry.id)
                .collect::<HashSet<_>>()
                .len(),
            3
        );
        task.abort();
    });
}

#[test]
fn playlist_snapshots_check_bounds_and_batch_unique_tracks() {
    tauri::async_runtime::block_on(async {
        let (jellyfin, session, fixture, task) = fixture().await;
        for (item, error) in [("e4", "playlist_too_large"), ("e5", "playlist_changed")] {
            assert_eq!(
                jellyfin
                    .playlist_detail(&session, &id(&session, item))
                    .await
                    .err()
                    .unwrap()
                    .code,
                error
            );
        }
        let empty = serde_json::to_value(
            jellyfin
                .playlist_detail(&session, &id(&session, "e6"))
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(empty["entries"], json!([]));
        assert_eq!(
            *fixture.requests.lock().unwrap(),
            [
                "/Playlists/e4/Items",
                "/Playlists/e5/Items",
                "/Playlists/e6/Items"
            ]
        );
        fixture.requests.lock().unwrap().clear();
        let started = std::time::Instant::now();
        let loaded = jellyfin
            .playlist_detail(&session, &id(&session, "e3"))
            .await
            .unwrap();
        let elapsed = started.elapsed();
        let payload = serde_json::to_vec(&loaded).unwrap();
        let snapshot: Value = serde_json::from_slice(&payload).unwrap();
        assert_eq!(snapshot["entries"].as_array().unwrap().len(), 1024);
        assert_eq!(snapshot["tracks"].as_object().unwrap().len(), 96);
        let calls = fixture.requests.lock().unwrap();
        assert_eq!(
            *calls,
            [
                "/Playlists/e3/Items",
                "/UserViews",
                "/Items",
                "/Items",
                "/Items"
            ]
        );
        eprintln!("jellyfin_playlist_occurrences=1024 unique_tracks=96 upstream_reads={} payload_bytes={} elapsed={elapsed:?}", calls.len(), payload.len());
        task.abort();
    });
}
