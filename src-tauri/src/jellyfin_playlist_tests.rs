use super::playlists::TrackRead;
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
    large_manifests: Arc<AtomicBool>,
    stall: Arc<StdMutex<Option<&'static str>>>,
    track_lookups: Arc<StdMutex<Vec<String>>>,
    hide_playlist_view: Arc<AtomicBool>,
    requests: Arc<StdMutex<Vec<String>>>,
    editable: Arc<StdMutex<Vec<Value>>>,
    name: Arc<StdMutex<String>>,
    writes: Arc<StdMutex<Vec<String>>>,
}

async fn endpoint(
    State(fixture): State<PlaylistFixture>,
    method: Method,
    uri: Uri,
    Query(query): Query<HashMap<String, String>>,
    headers: HeaderMap,
    body: axum::body::Bytes,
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
    assert!(headers
        .get("Authorization")
        .unwrap()
        .to_str()
        .unwrap()
        .contains("synthetic-playlist-token"));
    if method == Method::POST && path == "/Sessions/Logout" {
        return StatusCode::NO_CONTENT.into_response();
    }
    if method != Method::GET {
        assert!(
            path.starts_with("/Playlists/e7"),
            "only the owned test original is writable"
        );
        let mut entries = fixture.editable.lock().unwrap();
        match (method.as_str(), path) {
            ("POST", "/Playlists/e7") => {
                let update: Value = serde_json::from_slice(&body).unwrap();
                let name = update["Name"].as_str().unwrap();
                assert_eq!(update, json!({"Name":name}));
                *fixture.name.lock().unwrap() = name.to_owned();
            }
            ("POST", "/Playlists/e7/Items") => {
                assert_eq!(query["UserId"], "a0");
                entries.push(json!({"Id":query["Ids"],"Type":"Audio","PlaylistItemId":"104"}));
            }
            ("DELETE", "/Playlists/e7/Items") => {
                entries.retain(|e| e["PlaylistItemId"] != query["EntryIds"])
            }
            ("POST", "/Playlists/e7/Items/102/Move/1") => {
                let entry = entries.remove(2);
                entries.insert(1, entry);
            }
            _ => panic!("Unexpected playlist write {method} {path}"),
        }
        fixture.writes.lock().unwrap().push(path.into());
        return StatusCode::NO_CONTENT.into_response();
    }
    if path.ends_with("/Users/a0") {
        return Json(json!({"UserId":"a0","CanEdit":matches!(path, "/Playlists/e7/Users/a0" | "/Playlists/ed/Users/a0")}))
            .into_response();
    }
    if path
        .strip_prefix("/Playlists/")
        .is_some_and(|rest| !rest.contains('/'))
    {
        assert!(query.is_empty());
    } else {
        assert_eq!(query.get("UserId").map(String::as_str), Some("a0"));
    }
    fixture.requests.lock().unwrap().push(path.to_owned());
    let stalled = *fixture.stall.lock().unwrap() == Some(path);
    if stalled {
        std::future::pending::<()>().await;
    }
    let large = fixture.large_manifests.load(Ordering::SeqCst);
    let result = match path {
        "/Items"
            if large
                && query
                    .get("IncludeItemTypes")
                    .is_some_and(|kind| kind == "Playlist") =>
        {
            json!({"Items":[{"Id":"a4","Type":"Playlist","Name":"Large collection"},{"Id":"a5","Type":"Playlist","Name":"Overlapping collection"}]})
        }
        "/Playlists/a4/Items" if large => {
            assert_eq!(query["Limit"], "32");
            json!({"Items":[], "TotalRecordCount":0})
        }
        "/Playlists/a4" | "/Playlists/a5" if large => {
            let count = if path.ends_with("a4") { 2048 } else { 1800 };
            json!({"ItemIds": (0..count).map(|i| format!("{i:08x}")).collect::<Vec<_>>()})
        }
        "/Items" if large && !query.contains_key("Ids") => {
            assert_eq!(query["IncludeItemTypes"], "Audio");
            assert_eq!(query["Recursive"], "true");
            assert_eq!(query["EnableImages"], "false");
            let count = match query["ParentId"].as_str() {
                "a1" => 2048,
                "a2" => 0,
                _ => panic!("unexpected root"),
            };
            let start: usize = query["StartIndex"].parse().unwrap();
            let limit: usize = query["Limit"].parse().unwrap();
            json!({"Items": (0..count).skip(start).take(limit).map(|i| json!({"Id":format!("{i:08x}"),"Type":"Audio"})).collect::<Vec<_>>(), "TotalRecordCount":count})
        }
        "/Items/e7" | "/Items/e1" => {
            json!({"Id":&path[7..],"Type":"Playlist","MediaType":"Audio","Name": fixture.name.lock().unwrap().as_str()})
        }
        "/Playlists/e7/Items" => {
            let entries = fixture.editable.lock().unwrap();
            json!({"Items":*entries,"TotalRecordCount":entries.len()})
        }
        "/Items" if query.get("IncludeItemTypes").map(String::as_str) == Some("Playlist") => {
            assert!(!query.contains_key("MediaTypes") && !query.contains_key("ParentId"));
            assert!(!query.contains_key("Limit") && !query.contains_key("StartIndex"));
            assert_eq!(query["EnableTotalRecordCount"], "false");
            // Only the rows reflect this account's visibility. Jellyfin can count private rows.
            json!({"TotalRecordCount":99, "Items":[
                {"Id":"e1","Type":"Playlist","MediaType":"Audio","Name":"Evening mix"},
                {"Id":"e3","Type":"Playlist","MediaType":"Audio","Name":"Large mix"},
                {"Id":"ed","Type":"Playlist","MediaType":"Unknown","Name":"Manifest mix"},
                {"Id":"ee","Type":"Playlist","Name":"Shared mix"},
                {"Id":"f4","Type":"Playlist","Name":[0]},
                {"Id":"f5","Type":"Playlist","Name":[0]},
                {"Id":"f6","Type":"Playlist","Name":[0]},
                {"Id":"f7","Type":"Playlist","MediaType":"Video","Name":[0]}
            ]})
        }
        "/Playlists/ed" => json!({"ItemIds":["aa","ca","aa"]}),
        "/Playlists/ee" | "/Playlists/e6" | "/Playlists/e3" => {
            return StatusCode::NOT_FOUND.into_response()
        }
        "/Playlists/f4" => json!({"ItemIds":["aa","bb"]}),
        "/Playlists/f5" => json!({"ItemIds":[]}),
        "/Playlists/f6" | "/Playlists/f6/Items" => return StatusCode::FORBIDDEN.into_response(),
        "/Playlists/ed/Items" | "/Playlists/f5/Items" => json!({"Items":[], "TotalRecordCount":0}),
        "/Playlists/ee/Items" => {
            json!({"Items":[{"Id":"aa","Type":"Audio"}], "TotalRecordCount":1})
        }
        "/Items/ed" => {
            json!({"Id":"ed","Type":"Playlist","MediaType":"Unknown","Name":"Manifest mix"})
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
            let offset = query["StartIndex"].parse::<usize>().unwrap();
            let limit = query["Limit"].parse::<usize>().unwrap();
            let items = (0..1024)
                .skip(offset)
                .take(limit)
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
            fixture
                .track_lookups
                .lock()
                .unwrap()
                .extend(ids.iter().map(|id| (*id).to_owned()));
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
    let fixture = PlaylistFixture {
        name: Arc::new(StdMutex::new("Owned mix".into())),
        editable: Arc::new(StdMutex::new(vec![
            json!({"Id":"aa","Type":"Audio","PlaylistItemId":"100"}),
            json!({"Id":"ca","Type":"Audio","PlaylistItemId":"103"}),
            json!({"Id":"aa","Type":"Audio","PlaylistItemId":"102"}),
        ])),
        ..Default::default()
    };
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
fn duplicate_playlist_edits_survive_a_fresh_client_at_every_reconnect_boundary() {
    use crate::library::PlaylistMoveDirection;
    use playlists::edits::PlaylistEdit;
    tauri::async_runtime::block_on(async {
        for reconnect_after in 0..=3 {
            for remove in ["100", "102"] {
                let (mut state, mut session, _server, task) = fixture().await;
                let owned = id(&session, "e7");
                let mut expected = vec!["100", "103", "102"];
                for step in 0..=3 {
                    if step == reconnect_after {
                        let url = session.base.to_string();
                        state.disconnect().await.unwrap();
                        state = JellyfinState::default();
                        state
                            .connect(
                                url,
                                "test-account".into(),
                                "test-password".into(),
                                true,
                                false,
                            )
                            .await
                            .unwrap();
                        session = state.session(false).await.unwrap();
                        assert_eq!(id(&session, "e7"), owned);
                    }
                    let detail = serde_json::to_value(
                        state
                            .playlist_detail(&session, &owned, TrackRead::Metadata)
                            .await
                            .unwrap(),
                    )
                    .unwrap();
                    let entries = detail["entries"].as_array().unwrap();
                    let actual: Vec<_> = entries
                        .iter()
                        .map(|row| row["entryId"].as_str().unwrap())
                        .collect();
                    assert_eq!(actual, expected);
                    for row in entries
                        .iter()
                        .filter(|row| matches!(row["entryId"].as_str(), Some("100" | "102")))
                    {
                        assert_eq!(row["trackId"], session.identity("a1", "aa"));
                    }
                    let edit = match step {
                        0 => {
                            expected.push("104");
                            PlaylistEdit::Add {
                                track_id: session.identity("a1", "0001"),
                            }
                        }
                        1 => {
                            expected.swap(1, 2);
                            PlaylistEdit::Move {
                                entry_id: "102".into(),
                                direction: PlaylistMoveDirection::Up,
                            }
                        }
                        2 => {
                            expected.retain(|id| *id != remove);
                            PlaylistEdit::Remove {
                                entry_id: remove.into(),
                            }
                        }
                        _ => break,
                    };
                    state
                        .edit_playlist(&owned, detail["revision"].as_str().unwrap(), edit)
                        .await
                        .unwrap();
                }
                task.abort();
            }
        }
    });
}

#[test]
fn edits_the_original_only_with_current_permission_revision_and_an_exact_occurrence() {
    use crate::library::PlaylistMoveDirection;
    use playlists::edits::PlaylistEdit;
    tauri::async_runtime::block_on(async {
        let (state, session, fixture, task) = fixture().await;
        let owned = id(&session, "e7");
        let snapshot =
            |detail: playlists::JellyfinPlaylistDetail| serde_json::to_value(detail).unwrap();
        let before = snapshot(
            state
                .playlist_detail(&session, &owned, TrackRead::Metadata)
                .await
                .unwrap(),
        );
        let revision = before["revision"].as_str().unwrap();
        assert!(before["canReorder"].as_bool().unwrap());
        assert_eq!(
            state
                .edit_playlist(
                    &id(&session, "e1"),
                    revision,
                    PlaylistEdit::Remove {
                        entry_id: "100".into()
                    }
                )
                .await
                .unwrap_err()
                .code,
            "access_denied"
        );
        assert_eq!(
            state
                .edit_playlist(
                    &owned,
                    revision,
                    PlaylistEdit::Add {
                        track_id: session.identity("a1", "bb")
                    }
                )
                .await
                .unwrap_err()
                .code,
            "access_denied"
        );
        assert_eq!(
            state
                .edit_playlist(
                    &owned,
                    revision,
                    PlaylistEdit::Add {
                        track_id: session.identity("a2", "aa")
                    }
                )
                .await
                .unwrap_err()
                .code,
            "access_denied"
        );
        assert_eq!(
            state
                .edit_playlist(
                    &owned,
                    revision,
                    PlaylistEdit::Add {
                        track_id: session.identity("a1", "aa")
                    }
                )
                .await
                .unwrap_err()
                .code,
            "duplicate_track"
        );
        assert!(fixture.writes.lock().unwrap().is_empty());
        state
            .edit_playlist(
                &owned,
                revision,
                PlaylistEdit::Rename {
                    name: "New mix".into(),
                    previous_name: "Owned mix".into(),
                },
            )
            .await
            .unwrap();
        assert_eq!(
            state
                .edit_playlist(
                    &owned,
                    revision,
                    PlaylistEdit::Rename {
                        name: "Stale".into(),
                        previous_name: "Owned mix".into()
                    }
                )
                .await
                .unwrap_err()
                .code,
            "playlist_changed"
        );
        state
            .edit_playlist(
                &owned,
                revision,
                PlaylistEdit::Move {
                    entry_id: "102".into(),
                    direction: PlaylistMoveDirection::Up,
                },
            )
            .await
            .unwrap();
        assert_eq!(fixture.editable.lock().unwrap()[1]["PlaylistItemId"], "102");
        assert_eq!(
            state
                .edit_playlist(
                    &owned,
                    revision,
                    PlaylistEdit::Remove {
                        entry_id: "102".into()
                    }
                )
                .await
                .unwrap_err()
                .code,
            "playlist_changed"
        );
        let moved = snapshot(
            state
                .playlist_detail(&session, &owned, TrackRead::Metadata)
                .await
                .unwrap(),
        );
        state
            .edit_playlist(
                &owned,
                moved["revision"].as_str().unwrap(),
                PlaylistEdit::Remove {
                    entry_id: "102".into(),
                },
            )
            .await
            .unwrap();
        assert_eq!(fixture.editable.lock().unwrap()[0]["PlaylistItemId"], "100");
        let removed = snapshot(
            state
                .playlist_detail(&session, &owned, TrackRead::Metadata)
                .await
                .unwrap(),
        );
        let revision = removed["revision"].as_str().unwrap();
        let track = session.identity("a1", "0001");
        let (first, second) = tokio::join!(
            state.edit_playlist(
                &owned,
                revision,
                PlaylistEdit::Add {
                    track_id: track.clone()
                }
            ),
            state.edit_playlist(&owned, revision, PlaylistEdit::Add { track_id: track }),
        );
        assert_ne!(first.is_ok(), second.is_ok());
        assert_eq!(fixture.editable.lock().unwrap().len(), 3);
        fixture.editable.lock().unwrap()[2]["PlaylistItemId"] = json!("100");
        let duplicate = snapshot(
            state
                .playlist_detail(&session, &owned, TrackRead::Metadata)
                .await
                .unwrap(),
        );
        assert_eq!(duplicate["canReorder"], false);
        assert!(duplicate["entries"][0].get("entryId").is_none());
        assert_eq!(
            state
                .edit_playlist(
                    &owned,
                    duplicate["revision"].as_str().unwrap(),
                    PlaylistEdit::Remove {
                        entry_id: "100".into()
                    }
                )
                .await
                .unwrap_err()
                .code,
            "uneditable_entry"
        );
        assert_eq!(fixture.writes.lock().unwrap().len(), 4);
        task.abort();
    });
}

#[test]
fn ordinary_account_reads_ordered_occurrences_and_authorizes_only_audio_in_music_roots() {
    tauri::async_runtime::block_on(async {
        let (jellyfin, session, fixture, task) = fixture().await;
        let query = serde_json::from_value(json!({"q":"mix","offset":1,"limit":1})).unwrap();
        let page = serde_json::to_value(jellyfin.visible_playlists(query).await.unwrap()).unwrap();
        assert_eq!(
            page,
            json!({"items":[{"id":id(&session,"e3"),"name":"Large mix"}], "total":4})
        );
        fixture.requests.lock().unwrap().clear();
        let details = serde_json::to_value(
            jellyfin
                .playlist_detail(&session, &id(&session, "e1"), TrackRead::Metadata)
                .await
                .unwrap(),
        )
        .unwrap();
        let aa = session.identity("a1", "aa");
        let ca = session.identity("a2", "ca");
        assert_eq!(
            details["entries"],
            json!([
                {"state":"playable", "trackId":aa, "entryId":"100"},
                {"state":"unsupported_media"},
                {"state":"unavailable_track"},
                {"state":"playable", "trackId":aa, "entryId":"102"},
                {"state":"playable", "trackId":ca},
            ])
        );
        assert_eq!(details["tracks"].as_object().unwrap().len(), 2);
        assert!(!details.to_string().contains("Private"));
        let calls = fixture.requests.lock().unwrap().clone();
        assert_eq!(calls[..2], ["/Playlists/e1/Items", "/Items"]);
        assert_eq!(
            calls[2..]
                .iter()
                .map(String::as_str)
                .collect::<HashSet<_>>(),
            HashSet::from(["/Items/f2/Ancestors", "/Items/f3/Ancestors"])
        );
        let changed_id = "jfp_00000000000000000000000000000000_e1";
        assert_eq!(
            jellyfin
                .playlist_detail(&session, changed_id, TrackRead::Metadata)
                .await
                .err()
                .unwrap()
                .code,
            "disconnected"
        );
        let denied = jellyfin
            .playlist_detail(&session, &id(&session, "e2"), TrackRead::Metadata)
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

async fn seed_membership(
    pool: &sqlx::SqlitePool,
    catalog: &catalog::Catalog,
    source: &str,
    ids: &[String],
    kind: &str,
    publish: bool,
) {
    let draft = catalog.begin(source).await.unwrap();
    sqlx::query(
        "INSERT INTO jellyfin_catalog_items (snapshot_id, item_id, kind, title, disc_number, track_number, metadata)
         SELECT ?1, ?2 || '_' || value, ?3, '', 0, 0,
              json_object('id', ?2 || '_' || value, 'name', value, 'kind', ?3,
                  'album', '', 'artist', '', 'duration', '3:49', 'trackNumber', 0, 'codec', '')
           FROM json_each(?4)",
    ).bind(draft).bind(source).bind(kind).bind(serde_json::to_string(ids).unwrap()).execute(pool).await.unwrap();
    if publish {
        catalog.publish(source, draft).await.unwrap();
    }
}

#[tokio::test]
async fn sparse_playlist_search_returns_only_matching_or_unindexed_members_of_selected_roots() {
    let pool = sqlx::sqlite::SqlitePoolOptions::new()
        .max_connections(1)
        .connect("sqlite::memory:")
        .await
        .unwrap();
    let catalog = catalog::Catalog::new(crate::library::LibraryState::from_pool(pool.clone()));
    for root in ["root_a", "root_b"] {
        seed_membership(
            &pool,
            &catalog,
            root,
            &["aa".into(), "bb".into(), "cc".into()],
            "tracks",
            true,
        )
        .await;
    }
    sqlx::query("INSERT INTO jellyfin_catalog_documents (item_rowid,title,artist,album)
                 SELECT rowid, 'Blue', '', '' FROM jellyfin_catalog_items WHERE item_id IN ('root_a_aa','root_b_cc')")
        .execute(&pool).await.unwrap();
    let wanted = HashSet::from(["aa", "bb", "dd"]);
    for (roots, hit) in [
        (vec!["root_a", "root_b"], true),
        (vec!["root_b"], false),
        (vec!["root_b", "root_a"], true),
    ] {
        let result = catalog
            .playlist_search(&roots, &wanted, "blue")
            .await
            .unwrap();
        assert_eq!(result.missing, ["dd"]);
        assert_eq!(
            result.matches.get("aa").map(String::as_str),
            hit.then_some("root_a_aa")
        );
        assert_eq!(result.matches.len(), usize::from(hit));
    }
}

#[tokio::test]
async fn playlist_index_verifies_overlapping_large_manifests_with_a_bounded_request_count() {
    let (mut state, session, fixture, task) = fixture().await;
    fixture.large_manifests.store(true, Ordering::SeqCst);
    let pool = sqlx::sqlite::SqlitePoolOptions::new()
        .max_connections(1)
        .connect("sqlite::memory:")
        .await
        .unwrap();
    let catalog = catalog::Catalog::new(crate::library::LibraryState::from_pool(pool.clone()));
    state.catalog = Some(catalog.clone());
    for indexed in [false, true] {
        if indexed {
            let ids = (0..2048).map(|i| format!("{i:08x}")).collect::<Vec<_>>();
            seed_membership(
                &pool,
                &catalog,
                &session.source_id("a1"),
                &ids,
                "tracks",
                true,
            )
            .await;
        }
        fixture.requests.lock().unwrap().clear();
        let page = serde_json::to_value(
            state
                .visible_playlists(serde_json::from_value(json!({})).unwrap())
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(page["total"], 2);
        assert!(page.get("warning").is_none());
        let requests = fixture.requests.lock().unwrap().clone();
        // With a warm library lease only the account index and its two manifests are needed.
        assert_eq!(requests.len(), if indexed { 3 } else { 9 }, "{requests:?}");
        assert_eq!(
            requests.iter().filter(|path| *path == "/UserViews").count(),
            usize::from(!indexed)
        );
        assert!(fixture.track_lookups.lock().unwrap().is_empty());
        assert!(!requests.iter().any(|path| path.contains("Ancestors")));
        for opened in [None, Some(id(&session, "a4"))] {
            let hits = serde_json::to_value(
                state
                    .search_playlist_contents("missing", opened.as_deref(), None)
                    .await
                    .unwrap(),
            )
            .unwrap();
            assert_eq!(hits["incomplete"], !indexed);
            assert_eq!(hits["counts"], json!({}));
            assert_eq!(*fixture.requests.lock().unwrap(), requests);
        }
    }
    fixture.requests.lock().unwrap().clear();
    state
        .visible_playlists(serde_json::from_value(json!({"refresh": true})).unwrap())
        .await
        .unwrap();
    assert_eq!(
        fixture
            .requests
            .lock()
            .unwrap()
            .iter()
            .filter(|path| *path == "/UserViews")
            .count(),
        1
    );
    task.abort();
}

#[tokio::test]
async fn large_indexed_file_playlist_returns_the_order_and_only_the_visible_metadata() {
    let (mut state, session, fixture, task) = fixture().await;
    fixture.large_manifests.store(true, Ordering::SeqCst);
    let pool = sqlx::sqlite::SqlitePoolOptions::new()
        .max_connections(1)
        .connect("sqlite::memory:")
        .await
        .unwrap();
    let catalog = catalog::Catalog::new(crate::library::LibraryState::from_pool(pool.clone()));
    let ids = (0..2048).map(|i| format!("{i:08x}")).collect::<Vec<_>>();
    seed_membership(
        &pool,
        &catalog,
        &session.source_id("a1"),
        &ids,
        "tracks",
        true,
    )
    .await;
    state.catalog = Some(catalog);
    let page = serde_json::to_value(
        state
            .playlist_window(&session, &id(&session, "a4"), 0, 32)
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(page["order"].as_array().unwrap().len(), ids.len());
    assert_eq!(page["entries"].as_array().unwrap().len(), 32);
    assert_eq!(page["tracks"].as_object().unwrap().len(), 32);
    for (row, raw) in page["order"].as_array().unwrap().iter().zip(&ids) {
        assert_eq!(
            row,
            &json!({"state":"playable", "trackId":session.identity("a1",raw)})
        );
    }
    assert_eq!(
        *fixture.requests.lock().unwrap(),
        ["/Playlists/a4/Items", "/Playlists/a4", "/UserViews"]
    );
    fixture.requests.lock().unwrap().clear();
    let tail = ids[2016..].to_vec();
    sqlx::query("INSERT INTO jellyfin_catalog_documents(item_rowid,title,artist,album)
        SELECT rowid, 'Song', 'Zoë Field', 'Northern Lights' FROM jellyfin_catalog_items WHERE item_id=?")
        .bind(session.identity("a1",&tail[0])).execute(&pool).await.unwrap();
    for q in ["zoe nor", "LIGHT zoë", "missing title"] {
        let hits = serde_json::to_value(
            state
                .search_playlist_contents(q, Some(&id(&session, "a4")), None)
                .await
                .unwrap(),
        )
        .unwrap();
        let expected = if q.starts_with("missing") {
            vec![]
        } else {
            vec![session.identity("a1", &tail[0])]
        };
        assert_eq!(hits["trackIds"], json!(expected));
        assert_eq!(hits["incomplete"], false);
    }
    let discovery = serde_json::to_value(
        state
            .search_playlist_contents("zoe nor", None, None)
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(discovery["counts"][id(&session, "a4")], 1);
    assert_eq!(discovery["trackIds"], json!([]));
    assert!(
        fixture.requests.lock().unwrap().is_empty(),
        "search must reuse the verified order and indexed tags"
    );
    let tracks = state
        .authorized_playlist_tracks(&session, tail.clone(), TrackRead::Metadata)
        .await
        .unwrap();
    assert_eq!(tracks.len(), tail.len());
    assert!(tail.iter().all(|id| tracks[id].name == *id));
    assert!(fixture.requests.lock().unwrap().is_empty());
    task.abort();
}

#[tokio::test]
async fn playlist_index_uses_only_active_music_tracks_from_the_current_accounts_visible_roots() {
    let (mut state, session, fixture, task) = fixture().await;
    let pool = sqlx::sqlite::SqlitePoolOptions::new()
        .max_connections(1)
        .connect("sqlite::memory:")
        .await
        .unwrap();
    let catalog = catalog::Catalog::new(crate::library::LibraryState::from_pool(pool.clone()));
    let source = session.source_id("a1");
    seed_membership(&pool, &catalog, &source, &["aa".into()], "tracks", true).await;
    for (source, kind, active) in [
        (session.source_id("a2"), "albums", true),
        (session.source_id("a2"), "tracks", false),
        (session.source_id("b1"), "tracks", true),
        ("jf_other_a1".into(), "tracks", true),
    ] {
        seed_membership(&pool, &catalog, &source, &["bb".into()], kind, active).await;
    }
    state.catalog = Some(catalog);
    let page = serde_json::to_value(
        state
            .visible_playlists(serde_json::from_value(json!({})).unwrap())
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(page["total"], 4);
    assert!(page["items"]
        .as_array()
        .unwrap()
        .iter()
        .any(|p| p["name"] == "Manifest mix"));
    let mut looked_up = fixture.track_lookups.lock().unwrap().clone();
    looked_up.sort();
    assert_eq!(looked_up, ["bb", "ca"]);
    task.abort();
}

#[tokio::test]
async fn playlist_index_releases_a_stalled_read_keeps_verified_rows_and_can_retry() {
    let (state, _, fixture, task) = fixture().await;
    let query = || serde_json::from_value(json!({})).unwrap();
    *fixture.stall.lock().unwrap() = Some("/Items");
    let budget = Duration::from_secs(1);
    let error = state
        .visible_playlists_with_budget(query(), budget)
        .await
        .err()
        .unwrap();
    assert_eq!(error.code, "playlist_timeout");
    *fixture.stall.lock().unwrap() = Some("/Playlists/ed");
    let partial = serde_json::to_value(
        state
            .visible_playlists_with_budget(query(), budget)
            .await
            .unwrap(),
    )
    .unwrap();
    assert!(partial["warning"].is_string());
    assert_eq!(partial["total"], 3);
    assert!(!partial["items"]
        .as_array()
        .unwrap()
        .iter()
        .any(|p| p["name"] == "Manifest mix"));
    *fixture.stall.lock().unwrap() = None;
    let complete = serde_json::to_value(state.visible_playlists(query()).await.unwrap()).unwrap();
    assert_eq!(complete["total"], 4);
    assert!(complete.get("warning").is_none());
    task.abort();
}

#[test]
fn account_playlist_index_pages_only_verified_music_even_without_a_playlists_view() {
    tauri::async_runtime::block_on(async {
        let (jellyfin, session, fixture, task) = fixture().await;
        let expected = [
            json!({"id": id(&session, "e1"), "name": "Evening mix"}),
            json!({"id": id(&session, "e3"), "name": "Large mix"}),
            json!({"id": id(&session, "ed"), "name": "Manifest mix"}),
            json!({"id": id(&session, "ee"), "name": "Shared mix"}),
        ];
        for (search, visible) in [
            ("", &expected[..]),
            ("mix", &expected[..]),
            ("no match", &[]),
        ] {
            for limit in 1..=3 {
                for offset in 0..=5 {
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
        assert_eq!(page, json!({"items":expected,"total":expected.len()}));
        let requests = fixture.requests.lock().unwrap().clone();
        assert_eq!(
            requests
                .iter()
                .filter(|path| path.as_str() == "/Items/f2/Ancestors")
                .count(),
            1
        );
        assert!(!requests
            .iter()
            .any(|path| path.starts_with("/Playlists/f7")));
        let manifest_playlist = id(&session, "ed");
        let detail = serde_json::to_value(
            jellyfin
                .playlist_detail(&session, &manifest_playlist, TrackRead::Metadata)
                .await
                .unwrap(),
        )
        .unwrap();
        let ids: Vec<_> = detail["entries"]
            .as_array()
            .unwrap()
            .iter()
            .map(|row| row["trackId"].as_str().unwrap())
            .collect();
        assert_eq!(
            ids,
            [
                session.identity("a1", "aa"),
                session.identity("a2", "ca"),
                session.identity("a1", "aa")
            ]
        );
        for offset in 0..4 {
            let window = serde_json::to_value(
                jellyfin
                    .playlist_window(&session, &manifest_playlist, offset, 1)
                    .await
                    .unwrap(),
            )
            .unwrap();
            assert_eq!(window["total"], 3);
            assert_eq!(
                window["entries"].as_array().unwrap(),
                &detail["entries"].as_array().unwrap()[offset..(offset + 1).min(3)]
            );
            assert!(window.get("revision").is_none());
        }
        assert_eq!(detail["canReorder"], false);
        assert!(detail["entries"]
            .as_array()
            .unwrap()
            .iter()
            .all(|row| row.get("entryId").is_none()));
        let access = serde_json::to_value(
            jellyfin
                .playlist_access(&session, &manifest_playlist)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(access["canEdit"], true);
        task.abort();
    });
}

#[test]
fn copy_revalidates_before_writing_and_preserves_distinct_occurrences() {
    tauri::async_runtime::block_on(async {
        let (mut jellyfin, session, fixture, task) = fixture().await;
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        let library = crate::library::LibraryState::from_pool(pool.clone());
        let original_id = id(&session, "e1");
        let snapshot = serde_json::to_value(
            jellyfin
                .playlist_detail(&session, &original_id, TrackRead::Metadata)
                .await
                .unwrap(),
        )
        .unwrap();
        let revision = snapshot["revision"].as_str().unwrap();
        // A published snapshot may still contain a track the server has since moved.
        let catalog = catalog::Catalog::new(library.clone());
        seed_membership(
            &pool,
            &catalog,
            &session.source_id("a1"),
            &["aa".into(), "bb".into()],
            "tracks",
            true,
        )
        .await;
        jellyfin.catalog = Some(catalog);
        let cached = serde_json::to_value(
            jellyfin
                .playlist_detail(&session, &original_id, TrackRead::Metadata)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_ne!(cached["revision"], revision);
        let error = jellyfin
            .copy_playlist(
                &library,
                &original_id,
                cached["revision"].as_str().unwrap(),
                "Stale membership".into(),
            )
            .await
            .unwrap_err();
        assert_eq!(error.code, "playlist_changed");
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
                    .playlist_detail(&session, &id(&session, item), TrackRead::Metadata)
                    .await
                    .err()
                    .unwrap()
                    .code,
                error
            );
        }
        let empty = serde_json::to_value(
            jellyfin
                .playlist_detail(&session, &id(&session, "e6"), TrackRead::Metadata)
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
                "/Playlists/e6/Items",
                "/Playlists/e6"
            ]
        );
        fixture.requests.lock().unwrap().clear();
        let started = std::time::Instant::now();
        let loaded = jellyfin
            .playlist_detail(&session, &id(&session, "e3"), TrackRead::Metadata)
            .await
            .unwrap();
        let elapsed = started.elapsed();
        let payload = serde_json::to_vec(&loaded).unwrap();
        let snapshot: Value = serde_json::from_slice(&payload).unwrap();
        assert_eq!(snapshot["entries"].as_array().unwrap().len(), 1024);
        assert_eq!(snapshot["tracks"].as_object().unwrap().len(), 96);
        let calls = std::mem::take(&mut *fixture.requests.lock().unwrap());
        assert_eq!(
            calls
                .iter()
                .filter(|p| p.as_str() == "/Playlists/e3/Items")
                .count(),
            8
        );
        assert_eq!(calls.iter().filter(|p| p.as_str() == "/Items").count(), 3);
        assert_eq!(calls.iter().filter(|p| p.contains("Ancestors")).count(), 1);
        eprintln!("jellyfin_playlist_occurrences=1024 unique_tracks=96 upstream_reads={} payload_bytes={} elapsed={elapsed:?}", calls.len(), payload.len());
        for offset in [0, 32, 1000, 1024] {
            let started = std::time::Instant::now();
            let page = jellyfin
                .playlist_window(&session, &id(&session, "e3"), offset, 32)
                .await
                .unwrap();
            let bytes = serde_json::to_vec(&page).unwrap();
            let window: Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(window["kind"], "page");
            assert_eq!(window["total"], 1024);
            let end = (offset + 32).min(1024);
            assert_eq!(
                window["entries"].as_array().unwrap(),
                &snapshot["entries"].as_array().unwrap()[offset..end]
            );
            assert_eq!(window["tracks"].as_object().unwrap().len(), end - offset);
            assert!(window.get("revision").is_none());
            if offset == 0 {
                let order = window["order"].as_array().unwrap();
                assert_eq!(order.len(), 1024);
                for (row, expected) in order.iter().zip(snapshot["entries"].as_array().unwrap()) {
                    assert_eq!(row["trackId"], expected["trackId"]);
                    assert!(row.get("name").is_none());
                }
            } else {
                assert!(window.get("order").is_none());
                assert!(bytes.len() * 5 < payload.len());
            }
            let calls = std::mem::take(&mut *fixture.requests.lock().unwrap());
            if offset == 0 {
                assert!(calls.len() <= 20);
                eprintln!("jellyfin_playlist_first_rows=32 upstream_reads={} payload_bytes={} elapsed={:?}", calls.len(), bytes.len(), started.elapsed());
            }
        }
        task.abort();
    });
}
