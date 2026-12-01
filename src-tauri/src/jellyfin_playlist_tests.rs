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
    hide_playlist_view: Arc<AtomicBool>,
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
            // Jellyfin's global query can count private playlists and drop their rows after paging.
            if query.get("ParentId").map(String::as_str) != Some("f1") {
                return Json(json!({"Items":[], "TotalRecordCount":3})).into_response();
            }
            let list = [
                json!({"Id":"e1","Name":"Evening mix","Type":"Playlist"}),
                json!({"Id":"e3","Name":"Large mix","Type":"Playlist"}),
            ];
            if let Some(search) = query.get("SearchTerm") {
                assert_eq!(query["EnableTotalRecordCount"], "false");
                assert!(!query.contains_key("StartIndex") && !query.contains_key("Limit"));
                let matches = list
                    .into_iter()
                    .filter(|item| {
                        item["Name"]
                            .as_str()
                            .unwrap()
                            .to_lowercase()
                            .contains(search)
                    })
                    .collect::<Vec<_>>();
                // The search backend may count a private match even when it omits it.
                json!({"TotalRecordCount":matches.len() + 1, "Items":matches})
            } else {
                let offset = query["StartIndex"].parse().unwrap();
                let limit = query["Limit"].parse().unwrap();
                let total = list.len();
                let items = list
                    .into_iter()
                    .skip(offset)
                    .take(limit)
                    .collect::<Vec<_>>();
                json!({"Items":items, "TotalRecordCount":total})
            }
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
        "/UserViews" => {
            let mut views = vec![
                json!({"Id":"a1","CollectionType":"music"}),
                json!({"Id":"a2","CollectionType":"music"}),
                json!({"Id":"b1","CollectionType":"books"}),
            ];
            if !fixture.hide_playlist_view.load(Ordering::SeqCst) {
                views.push(json!({"Id":"f1","CollectionType":"playlists"}));
            }
            json!({"Items": views})
        }
        "/Items" => {
            assert_eq!(
                query.get("IncludeItemTypes").map(String::as_str),
                Some("Audio")
            );
            assert_eq!(query.get("Fields").map(String::as_str), Some("ParentId"));
            let ids = query["Ids"].split(',').collect::<Vec<_>>();
            assert!(ids.len() <= MAX_TRACK_LOOKUP);
            let items = ids
                .into_iter()
                .filter_map(|id| {
                    // The upstream Ids query can return an excluded track from the playlist.
                    let parent = match id {
                        "aa" => "f2",
                        "bb" => "f3",
                        "ca" => "a2",
                        _ if id.len() == 4 && id.starts_with('0') => "f2",
                        _ => return None,
                    };
                    Some(json!({
                        "Id":id, "Type":"Audio", "Name":"Authorized track",
                        "ParentId":parent,
                        "Album":"Test album", "AlbumId":"ab", "Artists":["Test artist"],
                    }))
                })
                .collect::<Vec<_>>();
            json!({"Items":items})
        }
        "/Items/f2/Ancestors" => json!([{"Id":"a1"}]),
        "/Items/f3/Ancestors" => return StatusCode::NOT_FOUND.into_response(),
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
        let calls = fixture.requests.lock().unwrap().clone();
        assert_eq!(
            calls[..5],
            [
                "/UserViews",
                "/Items",
                "/Playlists/e1/Items",
                "/UserViews",
                "/Items"
            ]
        );
        assert_eq!(
            calls[5..]
                .iter()
                .map(String::as_str)
                .collect::<HashSet<_>>(),
            HashSet::from(["/Items/f2/Ancestors", "/Items/f3/Ancestors"])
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
        let wrong_root = session.identity("a2", "aa");
        assert!(jellyfin
            .playlist_tracks(&[wrong_root])
            .await
            .unwrap()
            .is_empty());
        task.abort();
    });
}

#[test]
fn playlist_index_pages_only_the_visible_account_view() {
    tauri::async_runtime::block_on(async {
        let (jellyfin, session, fixture, task) = fixture().await;
        let expected = [
            json!({"id": id(&session, "e1"), "name": "Evening mix"}),
            json!({"id": id(&session, "e3"), "name": "Large mix"}),
        ];
        for (search, visible) in [
            ("", &expected[..]),
            ("mix", &expected[..]),
            ("no match", &[]),
        ] {
            for limit in 1..=3 {
                for offset in 0..=3 {
                    let query =
                        serde_json::from_value(json!({"q":search,"offset":offset,"limit":limit}))
                            .unwrap();
                    let page =
                        serde_json::to_value(jellyfin.visible_playlists(query).await.unwrap())
                            .unwrap();
                    let items: Vec<_> = visible.iter().skip(offset).take(limit).collect();
                    assert_eq!(page, json!({"items":items,"total":visible.len()}));
                }
            }
        }

        fixture.hide_playlist_view.store(true, Ordering::SeqCst);
        fixture.requests.lock().unwrap().clear();
        let query = serde_json::from_value(json!({"offset":0,"limit":50})).unwrap();
        let page = serde_json::to_value(jellyfin.visible_playlists(query).await.unwrap()).unwrap();
        assert_eq!(page, json!({"items":[],"total":0}));
        assert_eq!(*fixture.requests.lock().unwrap(), ["/UserViews"]);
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
                "/Items",
                "/Items/f2/Ancestors"
            ]
        );
        eprintln!("jellyfin_playlist_occurrences=1024 unique_tracks=96 upstream_reads={} payload_bytes={} elapsed={elapsed:?}", calls.len(), payload.len());
        task.abort();
    });
}
