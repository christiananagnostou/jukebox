use super::*;
use crate::{
    jellyfin::integration_tests::{companion_track, index_companion_tracks},
    library::LibraryState,
    playback::PlaybackState,
};
use axum::{
    body::{to_bytes, Body},
    http::Request,
};
use serde_json::{json, Value};
use tauri::async_runtime::block_on;
use tower::ServiceExt;

#[path = "listening_tests.rs"]
mod listening_tests;
#[path = "rankings_tests.rs"]
mod rankings_tests;

fn contract() -> Value {
    serde_json::from_str(include_str!("companion-transfer.json")).unwrap()
}

async fn fixture() -> (Companion, Arc<PlaybackState>) {
    let library = LibraryState::from_pool(crate::database::empty_test_pool().await);
    library.ensure_initialized().await.unwrap();
    let data = contract();
    let mut track = data["playback"]["current"].clone();
    track["upNext"] = data["playback"]["upNext"].clone();
    let (jellyfin, first) = companion_track(true, &track).await;
    let second = first.replace(&"3".repeat(32), &"4".repeat(32));
    let player = Arc::new(PlaybackState::default());
    player.test_command(json!({"type":"replaceContext","trackIds":[first,second,first],"autoplay":true,"startIndex":0}));
    player.test_command(json!({"type":"commitTransition"}));
    player.test_command(json!({"type":"updateDuration","durationMs":246000}));
    player.test_command(json!({"type":"seek","positionMs":102000}));
    let mut state = Companion::new(library, jellyfin, player.reader()).unwrap();
    // Keep real queue, command guards, and IPC acknowledgement. Only the decoder
    // and its clock are simulated for this headless, account-free contract test.
    let renderer = state.transfers.clone();
    let audio = player.clone();
    state.transfers.notify = Some(Arc::new(move |event, ticket| {
        if event != "companion://audio" {
            return true;
        }
        let renderer = renderer.clone();
        let ticket = ticket.to_owned();
        let audio = audio.clone();
        tokio::spawn(async move {
            let Some(action) = renderer.take(&ticket, &audio.reader()).await else {
                return;
            };
            let position = match action {
                AudioAction::Control {
                    generation,
                    action,
                    position_ms,
                    steps,
                } => {
                    use commands::Action;
                    let command = match action {
                        Action::PlayEntry => {
                            json!({"type":"skipTo","steps":steps,"generation":generation})
                        }
                        Action::Seek => json!({"type":"seek","positionMs":position_ms}),
                        _ => json!({"type":action}),
                    };
                    audio.test_command(command);
                    if audio.reader().transfer_stamp().is_none() {
                        audio.test_command(json!({"type":"commitTransition"}));
                        let id = audio.reader().transfer_stamp().unwrap().track_id.unwrap();
                        let duration = if id.ends_with(&"4".repeat(32)) {
                            197000
                        } else {
                            246000
                        };
                        audio.test_command(json!({"type":"updateDuration","durationMs":duration}));
                    }
                    position_ms.unwrap_or(0)
                }
                AudioAction::DeviceQueue { .. } => {
                    audio.test_command(serde_json::to_value(action).unwrap());
                    0
                }
                AudioAction::Preload { position_ms, .. } => position_ms,
                AudioAction::ReleaseTransfer { generation, .. } => {
                    audio.test_command(json!({"type":"releaseTransfer","generation":generation,"positionMs":103271}));
                    103271
                }
                AudioAction::ReceiveTransfer { position_ms, .. } => {
                    audio.test_command(serde_json::to_value(action).unwrap());
                    audio.test_command(json!({"type":"commitTransition"}));
                    position_ms
                }
            };
            renderer.finish(&ticket, Some(position)).await;
        });
        true
    }));
    (state, player)
}

async fn call(
    s: &Companion,
    token: &str,
    method: &str,
    path: &str,
    body: Value,
) -> (StatusCode, Value) {
    call_with_history(s, token, method, path, body, &[]).await
}

async fn call_with_history(
    s: &Companion,
    token: &str,
    method: &str,
    path: &str,
    body: Value,
    history: &[&str],
) -> (StatusCode, Value) {
    let mut request = Request::builder()
        .method(method)
        .uri(format!("/api/v1/{path}"))
        .header("authorization", format!("Bearer {token}"))
        .header("content-type", "application/json");
    for value in history {
        request = request.header("X-Jukebox-Share-Rankings", *value);
    }
    let request = request.body(Body::from(body.to_string())).unwrap();
    let response = s.router().oneshot(request).await.unwrap();
    let status = response.status();
    assert_eq!(response.headers()["cache-control"], "no-store");
    let body = to_bytes(response.into_body(), 2 * 1024 * 1024)
        .await
        .unwrap();
    (status, serde_json::from_slice(&body).unwrap_or(Value::Null))
}
fn devices_contract() -> Value {
    serde_json::from_str(include_str!("devices-v1.json")).unwrap()
}
async fn pair(state: &Companion) -> (String, String) {
    pair_with_choice(state, None).await
}
async fn pair_with_choice(state: &Companion, choice: Option<bool>) -> (String, String) {
    let invitation = state.invite("https://example.test").await.unwrap();
    let code = invitation.uri.split_once('#').unwrap().1;
    let value = choice.map(|on| if on { "true" } else { "false" });
    let (status, response) = call_with_history(
        state,
        code,
        "POST",
        "pair",
        crate::companion::tests::challenge(state, code).await,
        value.as_slice(),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        response.get("rankingsManagedByPhone").cloned(),
        choice.map(|_| Value::Bool(true))
    );
    let token = response["token"].as_str().unwrap().to_owned();
    let id = state.status().await.unwrap().devices.pop().unwrap().id;
    (token, id)
}
async fn request(s: &Companion, token: &str, direction: &str) -> Value {
    let playback = call(s, token, "GET", "playback", Value::Null).await.1;
    let mut request = contract()[direction]["prepare"].clone();
    for field in ["revision", "generation", "sessionId"] {
        request[field] = playback["transfer"][field].clone();
    }
    if direction == "toPhone" {
        request["entryId"] = playback["current"]["entryId"].clone();
    }
    request
}

#[test]
fn transfer_contract_is_device_bound_exactly_once_and_preserves_repeats() {
    block_on(async {
        let (state, player) = fixture().await;
        let (token, _) = pair(&state).await;
        let (other, _) = pair(&state).await;
        for direction in ["toPhone", "toDesktop"] {
            let req = request(&state, &token, direction).await;
            let path = format!("transfer/{}", req["requestId"].as_str().unwrap());
            let fixture = &contract()[direction];
            let before = player.reader().transfer_stamp();
            for _ in 0..2 {
                assert_eq!(
                    call(&state, &token, "POST", "transfer/prepare", req.clone()).await,
                    (StatusCode::OK, fixture["prepared"].clone())
                );
            }
            assert_eq!(player.reader().transfer_stamp(), before);
            assert_eq!(
                call(&state, &other, "GET", &path, Value::Null).await.0,
                StatusCode::NOT_FOUND
            );
            let commit = || {
                call(
                    &state,
                    &token,
                    "POST",
                    "transfer/commit",
                    fixture["commit"].clone(),
                )
            };
            let (a, b) = tokio::join!(commit(), commit());
            assert_eq!(a, b);
            assert_eq!(a, (StatusCode::OK, fixture["committed"].clone()));
            assert_eq!(a, call(&state, &token, "GET", &path, Value::Null).await);
            assert_eq!(
                call(&state, &token, "DELETE", &path, Value::Null).await.0,
                STALE
            );
            let restored = call(&state, &token, "GET", "playback", Value::Null).await.1;
            assert_eq!(
                restored["status"],
                if direction == "toPhone" {
                    "paused"
                } else {
                    "playing"
                }
            );
            assert_eq!(restored["positionMs"], 103271);
            assert_ne!(
                restored["current"]["entryId"],
                restored["upNext"][1]["entryId"]
            );
            assert_eq!(
                restored["current"]["source"],
                restored["upNext"][1]["source"]
            );
        }
    });
}

#[test]
fn a_late_audio_ticket_cannot_touch_the_renderer_after_a_local_seek() {
    block_on(async {
        let (state, player) = fixture().await;
        let stamp = state.playback.transfer_stamp().unwrap();
        let (reply, _receiver) = oneshot::channel();
        *state.transfers.audio.lock().await = Some(PendingAudio {
            device: "phone".into(),
            ticket: "queued".into(),
            action: Some(AudioAction::ReleaseTransfer {
                generation: stamp.generation,
                track_id: stamp.track_id.unwrap(),
            }),
            reply,
            cancelled: CancellationToken::new(),
        });
        player.test_command(json!({"type":"seek","positionMs":16000}));
        assert!(state
            .transfers
            .take("queued", &state.playback)
            .await
            .is_none());
        assert_eq!(
            state.playback.preview_limit("test", 5).unwrap().position_ms,
            16000
        );
    });
}

#[test]
fn outgoing_queue_stops_at_the_first_private_item_or_the_limit() {
    block_on(async {
        for count in [1, MAX_NEXT, MAX_NEXT + 1] {
            let (state, player) = fixture().await;
            let (token, _) = pair(&state).await;
            let track = state.playback.transfer_stamp().unwrap().track_id;
            let mut entries: Vec<_> = (0..count)
                .map(|i| json!({"entryId":format!("item{i}"),"trackId":track}))
                .collect();
            entries.push(json!({"entryId":"local","trackId":"unshared-file"}));
            player.test_command(json!({"type":"enqueue","entries":entries}));
            let req = request(&state, &token, "toPhone").await;
            let (status, receipt) =
                call(&state, &token, "POST", "transfer/prepare", req.clone()).await;
            assert_eq!(status, StatusCode::OK);
            assert_eq!(
                receipt["nextItemIds"],
                json!(vec![&req["source"]["itemId"]; count.min(MAX_NEXT)])
            );
            assert_eq!(receipt["hasMore"], true);
            assert!(!receipt.to_string().contains("unshared-file"));
        }
    });
}

#[test]
fn stale_forged_expired_cancelled_or_revoked_transfers_cannot_pause() {
    block_on(async {
        for case in [
            "seek", "pause", "queue", "account", "device", "revoke", "expired", "cancel", "hidden",
        ] {
            let (state, player) = fixture().await;
            let (token, id) = pair(&state).await;
            let req = request(&state, &token, "toPhone").await;
            let path = format!("transfer/{}", req["requestId"].as_str().unwrap());
            let mut wrong = req.clone();
            wrong["source"]["userId"] = "aaaa".into();
            assert_eq!(
                call(&state, &token, "POST", "transfer/prepare", wrong)
                    .await
                    .0,
                DENIED
            );
            assert_eq!(
                call(&state, &token, "POST", "transfer/prepare", req)
                    .await
                    .0,
                StatusCode::OK
            );
            let expected = match case {
                "seek" => {
                    player.test_command(json!({"type":"seek","positionMs":16000}));
                    STALE
                }
                "pause" => {
                    player.test_command(json!({"type":"pause"}));
                    STALE
                }
                "queue" => {
                    player.test_command(
                        json!({"type":"enqueue","entries":[{"entryId":"abc","trackId":"local"}]}),
                    );
                    STALE
                }
                "account" => {
                    state
                        .jellyfin
                        .transfer_account()
                        .await
                        .unwrap()
                        .grant
                        .cancel();
                    DENIED
                }
                "device" => {
                    sqlx::query("UPDATE companion_devices SET transfer_account=NULL WHERE id=?")
                        .bind(&id)
                        .execute(&state.library.pool())
                        .await
                        .unwrap();
                    DENIED
                }
                "revoke" => {
                    state.revoke(&id).await.unwrap();
                    StatusCode::UNAUTHORIZED
                }
                "expired" => {
                    state.transfers.transactions.lock().await.records[0].expires = Instant::now();
                    StatusCode::GONE
                }
                "cancel" => {
                    assert_eq!(
                        call(&state, &token, "DELETE", &path, Value::Null).await.0,
                        StatusCode::NO_CONTENT
                    );
                    STALE
                }
                _ => {
                    player.test_command(json!({"type":"replaceContext","autoplay":true,"startIndex":0,"trackIds":["private"]}));
                    player.test_command(json!({"type":"commitTransition"}));
                    assert!(call(&state, &token, "GET", "playback", Value::Null)
                        .await
                        .1
                        .get("transfer")
                        .is_none());
                    STALE
                }
            };
            let before = player.reader().transfer_stamp();
            assert_eq!(
                call(
                    &state,
                    &token,
                    "POST",
                    "transfer/commit",
                    contract()["toPhone"]["commit"].clone()
                )
                .await
                .0,
                expected,
                "{case}"
            );
            assert_eq!(player.reader().transfer_stamp(), before);
        }
    });
}

#[test]
fn incoming_transfer_requires_exact_bounded_identifiers_and_a_working_renderer() {
    block_on(async {
        let (mut state, player) = fixture().await;
        let (token, _) = pair(&state).await;
        player.test_command(
            json!({"type":"replaceContext","trackIds":[],"startIndex":0,"autoplay":false}),
        );
        let req = request(&state, &token, "toDesktop").await;
        assert!(req["generation"].is_number());
        for (field, value) in [
            ("nextItemIds", json!(vec!["aa"; 100])),
            ("positionMs", json!(246000)),
            ("nextItemIds", json!(["../secret"])),
            ("requestId", json!("bad")),
        ] {
            let mut bad = req.clone();
            bad[field] = value;
            assert_eq!(
                call(&state, &token, "POST", "transfer/prepare", bad)
                    .await
                    .0,
                UNPLAYABLE
            );
        }
        let before = player.reader().transfer_stamp();
        assert_eq!(
            call(&state, &token, "POST", "transfer/prepare", req)
                .await
                .0,
            StatusCode::OK
        );
        state.transfers.notify = Some(Arc::new(|_, _| false));
        let result = call(
            &state,
            &token,
            "POST",
            "transfer/commit",
            contract()["toDesktop"]["commit"].clone(),
        )
        .await;
        assert_eq!(result.1["state"], "failed");
        assert_eq!(player.reader().transfer_stamp(), before);
    })
}

async fn seed_listening(state: &Companion) -> String {
    let pool = state.library.pool();
    let account = state.jellyfin.transfer_account().await.unwrap();
    for (source, ms) in [
        (format!("{}a1", account.source_prefix()), 100000),
        (format!("{}b2", account.source_prefix()), 25000),
        ("local".to_owned(), 130000),
        (format!("jf_{}_a1", "0".repeat(32)), 400000),
    ] {
        sqlx::query(
            "INSERT INTO play_history(
            track_id,catalog_source_id,title_snapshot,artist_snapshot,album_snapshot,
            source_kind,ended_at,listened_ms,open_slot)
            VALUES (?1,?2,'Private title','','','context',datetime('now'),?3,NULL)",
        )
        .bind(format!(
            "{source}_{}",
            if ms == 100000 { "a" } else { "b" }.repeat(32)
        ))
        .bind(source)
        .bind(ms)
        .execute(&pool)
        .await
        .unwrap();
    }
    sqlx::query_scalar("SELECT date('now','localtime')")
        .fetch_one(&pool)
        .await
        .unwrap()
}

#[test]
#[ignore = "opt-in synthetic server for the native iOS transfer contract"]
fn serve_synthetic_transfers() {
    use std::io::Write;
    let path = std::path::PathBuf::from(std::env::var_os("JUKEBOX_COMPANION_HANDSHAKE").unwrap());
    block_on(async {
        let (mut state, player) = fixture().await;
        seed_listening(&state).await;
        if let Some(path) = std::env::var_os("JUKEBOX_STOCK_TEST") {
            state.jellyfin =
                crate::jellyfin::integration_tests::stock_pair_test(std::path::Path::new(&path))
                    .await;
            player.test_command(
                json!({"type":"replaceContext","trackIds":[],"autoplay":false,"startIndex":0}),
            );
        }
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let invitation = state.invite("https://example.test").await.unwrap();
        let mut handshake = tempfile::NamedTempFile::new_in(path.parent().unwrap()).unwrap();
        write!(
            handshake,
            "{}",
            json!({"port":listener.local_addr().unwrap().port(),"invitation":invitation.uri})
        )
        .unwrap();
        let _file = handshake.persist_noclobber(&path).unwrap();
        let service = state.router();
        let _ = tokio::time::timeout(Duration::from_secs(180), async {
            axum::serve(listener, service).await.unwrap();
        })
        .await;
        let _ = std::fs::remove_file(path.with_file_name("nonce"));
        std::fs::remove_file(path).unwrap();
    });
}

#[test]
fn controls_require_same_account_and_an_explicit_pairing() {
    block_on(async {
        let (state, _) = fixture().await;
        let invitation = state.invite("https://example.test").await.unwrap();
        let code = invitation.uri.split_once('#').unwrap().1;
        for field in ["controls", "serverId", "userId"] {
            let mut body = devices_contract()["pair"].clone();
            body.as_object_mut().unwrap().remove(field);
            assert_eq!(call(&state, code, "POST", "pair", body).await.0, DENIED);
        }
        assert!(state.status().await.unwrap().devices.is_empty());
    });
}

#[test]
fn phone_commands_use_committed_occurrences_and_retries_cannot_advance_twice() {
    block_on(async {
        for action in ["playEntry", "next", "seek", "playItems", "pause"] {
            let (state, _) = fixture().await;
            let (token, _) = pair(&state).await;
            let before = call(&state, &token, "GET", "playback", Value::Null).await.1;
            assert_eq!(before["controls"], true);
            assert_eq!(before["output"], "desktop");
            let page = format!(
                "playback/queue?offset=1&limit=1&revision={}",
                before["revision"]
            );
            let upcoming = call(&state, &token, "GET", &page, Value::Null).await.1;
            assert_eq!(upcoming["upNext"][0], before["upNext"][1]);
            assert_eq!(upcoming["hasMore"], false);
            let mut req = devices_contract()[action].clone();
            if req.is_null() {
                req = json!({"action":action,"requestId":devices_contract()["next"]["requestId"]});
            }
            for field in ["revision", "generation", "sessionId"] {
                req[field] = before["transfer"][field].clone();
            }
            if action == "playEntry" {
                req["entryId"] = before["upNext"][1]["entryId"].clone();
            }
            if action == "next" {
                req["entryId"] = before["current"]["entryId"].clone();
            }
            let run = || call(&state, &token, "POST", "playback/command", req.clone());
            let (first, second) = tokio::join!(run(), run());
            assert_eq!(first, second);
            assert_eq!(first.0, StatusCode::OK, "{action}");
            let after = first.1;
            match action {
                "playEntry" => {
                    assert_eq!(after["current"]["source"], before["current"]["source"]);
                    assert_ne!(after["current"]["entryId"], before["current"]["entryId"]);
                    assert_eq!(after["upNext"], json!([]));
                }
                "next" => {
                    assert_eq!(after["current"], before["upNext"][0]);
                    assert_eq!(
                        call(&state, &token, "GET", &page, Value::Null).await.0,
                        STALE
                    );
                }
                "seek" => assert_eq!(after["positionMs"], 74000),
                "pause" => assert_eq!(after["status"], "paused"),
                "playItems" => {
                    assert_eq!(after["upNext"][1]["source"], after["current"]["source"]);
                    assert_eq!(after["positionMs"], 0);
                }
                _ => unreachable!(),
            }
            req["action"] = "previous".into();
            assert_eq!(
                call(&state, &token, "POST", "playback/command", req.clone())
                    .await
                    .0,
                STALE
            );
            req["requestId"] = contract()["toPhone"]["prepare"]["requestId"].clone();
            assert_eq!(
                call(&state, &token, "POST", "playback/command", req)
                    .await
                    .0,
                STALE
            );
        }
    })
}

#[test]
fn receiving_a_paused_song_never_starts_playback() {
    block_on(async {
        let (state, player) = fixture().await;
        let (token, _) = pair(&state).await;
        player.test_command(json!({"type":"pause"}));
        let mut req = request(&state, &token, "toDesktop").await;
        req["paused"] = true.into();
        assert_eq!(
            call(&state, &token, "POST", "transfer/prepare", req)
                .await
                .0,
            StatusCode::OK
        );
        assert_eq!(
            call(
                &state,
                &token,
                "POST",
                "transfer/commit",
                contract()["toDesktop"]["commit"].clone()
            )
            .await
            .0,
            StatusCode::OK
        );
        let after = call(&state, &token, "GET", "playback", Value::Null).await.1;
        assert_eq!(after["status"], "paused");
        assert_eq!(after["positionMs"], 103271);
        assert_eq!(after["output"], "desktop");
    });
}

#[test]
fn the_qr_and_public_ids_are_insufficient_even_when_an_admin_can_list_every_session() {
    block_on(async {
        let (state, player) = fixture().await;
        let before = player.reader().transfer_stamp();
        let invitation = state.invite("https://example.test").await.unwrap();
        let code = invitation.uri.split_once('#').unwrap().1;
        let mut req = devices_contract()["pair"].clone();
        req["sessionId"] = "6".repeat(32).into();
        req["proof"] = "0".repeat(64).into();
        assert_eq!(
            call(&state, code, "POST", "pair", req.clone()).await.0,
            DENIED
        );
        let challenge =
            json!({"userId":req["userId"],"serverId":req["serverId"],"sessionId":req["sessionId"]});
        for user in [req["userId"].clone(), "9".repeat(32).into()] {
            let mut unsigned = challenge.clone();
            unsigned["userId"] = user;
            assert_eq!(
                call(&state, &"0".repeat(64), "POST", "pair/challenge", unsigned)
                    .await
                    .0,
                StatusCode::UNAUTHORIZED
            );
        }
        for (field, digit) in [
            ("sessionId", "7"),
            ("sessionId", "9"),
            ("userId", "8"),
            ("serverId", "3"),
        ] {
            let mut bad = challenge.clone();
            bad[field] = digit.repeat(32).into();
            assert_eq!(
                call(&state, code, "POST", "pair/challenge", bad).await.0,
                DENIED
            );
        }
        for field in [
            "sessionId",
            "userId",
            "serverId",
            "proof",
            "controls",
            "expiry",
        ] {
            let mut signed = crate::companion::tests::challenge(&state, code).await;
            let correct = signed.clone();
            match field {
                "expiry" => {
                    state
                        .pending
                        .lock()
                        .await
                        .as_mut()
                        .unwrap()
                        .challenge
                        .as_mut()
                        .unwrap()
                        .expires = Instant::now()
                }
                "proof" => signed[field] = "0".repeat(64).into(),
                "controls" => signed[field] = false.into(),
                _ => signed[field] = "7".repeat(32).into(),
            }
            assert_eq!(call(&state, code, "POST", "pair", signed).await.0, DENIED);
            assert_eq!(call(&state, code, "POST", "pair", correct).await.0, DENIED);
        }
        assert!(state.status().await.unwrap().devices.is_empty());
        assert_eq!(player.reader().transfer_stamp(), before);
    })
}

#[test]
fn changing_account_closes_the_player_queue_commands_and_both_transfer_directions() {
    block_on(async {
        let (mut state, player) = fixture().await;
        let (token, _) = pair(&state).await;
        let before = player.reader().transfer_stamp();
        let incoming = request(&state, &token, "toDesktop").await;
        let outgoing = request(&state, &token, "toPhone").await;
        assert_eq!(
            call(&state, &token, "POST", "transfer/prepare", outgoing.clone())
                .await
                .0,
            StatusCode::OK
        );
        assert_eq!(
            call(
                &state,
                &token,
                "POST",
                "playback/presence",
                devices_contract()["presence"].clone()
            )
            .await
            .0,
            StatusCode::OK
        );
        let mut other = contract()["playback"]["current"].clone();
        other["source"]["userId"] = "8".repeat(32).into();
        state.jellyfin = companion_track(true, &other).await.0;
        let status = state.status().await.unwrap();
        assert!(status.devices.is_empty());
        let output = serde_json::to_value(status.output).unwrap();
        assert_eq!(output["online"], json!([]));
        assert!(output["current"].is_null());
        for (method, path, body) in [
            ("GET", "playback", Value::Null),
            ("GET", "playback/queue", Value::Null),
            (
                "POST",
                "playback/command",
                devices_contract()["next"].clone(),
            ),
            (
                "POST",
                "playback/presence",
                devices_contract()["presence"].clone(),
            ),
            ("POST", "transfer/prepare", incoming),
            ("POST", "transfer/prepare", outgoing),
            (
                "POST",
                "transfer/commit",
                contract()["toPhone"]["commit"].clone(),
            ),
        ] {
            let (status, response) = call(&state, &token, method, path, body).await;
            assert_eq!(status, DENIED, "{path}");
            assert_eq!(response, Value::Null);
        }
        assert_eq!(player.reader().transfer_stamp(), before);
    });
}

#[test]
fn a_remote_queue_edit_preserves_playback_and_order_and_is_idempotent() {
    block_on(async {
        let (state, _) = fixture().await;
        let (token, _) = pair(&state).await;
        for (index, action) in ["append", "playNext"].iter().enumerate() {
            let before = call(&state, &token, "GET", "playback", Value::Null).await.1;
            let mut req = devices_contract()["playItems"].clone();
            req["requestId"] = format!("d88927be-6788-4f05-93a6-bad1f8bc1cf{index}").into();
            req["action"] = json!(action);
            req["itemIds"] = json!([if index == 0 {
                "4".repeat(32)
            } else {
                "3".repeat(32)
            }]);
            for key in ["sessionId", "revision", "generation"] {
                req[key] = before["transfer"][key].clone();
            }
            let submit = || call(&state, &token, "POST", "playback/command", req.clone());
            let (a, b) = tokio::join!(submit(), submit());
            assert_eq!(a, b);
            assert_eq!(a.0, StatusCode::OK);
            assert_eq!(a.1["current"], before["current"]);
            assert_eq!(a.1["positionMs"], before["positionMs"]);
            assert_eq!(a.1["upNext"][0]["source"]["itemId"], req["itemIds"][0]);
            assert_ne!(a.1["upNext"][0]["entryId"], a.1["upNext"][1]["entryId"]);
        }
    })
}

#[test]
fn an_output_request_is_bound_to_both_devices_and_cannot_survive_unpairing() {
    block_on(async {
        let (state, player) = fixture().await;
        let (token, id) = pair(&state).await;
        let report = devices_contract()["presence"].clone();
        let send = |body| call(&state, &token, "POST", "playback/presence", body);
        assert_eq!(send(report.clone()).await.1, json!({"output":"desktop"}));
        let choose = || {
            state.request_phone(serde_json::from_value(json!({"id":id,"output":"phone"})).unwrap())
        };
        choose().await.unwrap();
        let reply = send(report.clone()).await.1;
        let playback = call(&state, &token, "GET", "playback", Value::Null).await.1;
        for key in ["sessionId", "revision", "generation"] {
            assert_eq!(reply["request"][key], playback["transfer"][key]);
        }
        assert_eq!(reply["request"]["direction"], "toPhone");
        assert_eq!(reply["request"]["phoneState"], report["phoneState"]);
        assert_eq!(send(report.clone()).await.1, reply);
        player.test_command(json!({"type":"pause"}));
        assert!(send(report.clone()).await.1.get("request").is_none());
        choose().await.unwrap();
        let mut playing = report;
        playing["phoneState"] = "phone-3".into();
        playing["status"] = "playing".into();
        assert_eq!(send(playing.clone()).await.1, json!({"output":"phone"}));
        let view = serde_json::to_value(state.status().await.unwrap().output).unwrap();
        assert_eq!(view["selected"], id);
        assert!(view["pending"].is_null());
        state
            .request_phone(serde_json::from_value(json!({"id":id,"action":"pause"})).unwrap())
            .await
            .unwrap();
        let pause = send(playing.clone()).await.1;
        assert_eq!(pause["request"]["direction"], "pausePhone");
        let mut paused = playing.clone();
        paused["ackRequestId"] = pause["request"]["requestId"].clone();
        paused["ackSucceeded"] = true.into();
        paused["status"] = "paused".into();
        assert_eq!(send(paused).await.1, json!({"output":"phone"}));
        state.revoke(&id).await.unwrap();
        assert_eq!(send(playing).await.0, StatusCode::UNAUTHORIZED);
        let view = serde_json::to_value(state.status().await.unwrap().output).unwrap();
        assert!(view["selected"].is_null());
        assert!(view["current"].is_null());
        assert!(choose().await.is_err());
    });
}

#[test]
fn phone_output_cannot_be_taken_by_a_different_paired_phone() {
    block_on(async {
        let (state, player) = fixture().await;
        player.test_command(json!({"type":"pause"}));
        let (first, _) = pair(&state).await;
        let (second, _) = pair(&state).await;
        let mut report = devices_contract()["presence"].clone();
        report["status"] = "playing".into();
        assert_eq!(
            call(&state, &first, "POST", "playback/presence", report)
                .await
                .1["output"],
            "phone"
        );
        for direction in ["toPhone", "toDesktop"] {
            let req = request(&state, &second, direction).await;
            assert_eq!(
                call(&state, &second, "POST", "transfer/prepare", req)
                    .await
                    .0,
                STALE
            );
        }
        assert_eq!(
            call(&state, &first, "GET", "playback", Value::Null).await.1["output"],
            "phone"
        );
    });
}

#[test]
#[ignore = "Timing probe for the companion's 10,000-track queue"]
fn benchmark_companion_queue() {
    block_on(async {
        let (mut state, player) = fixture().await;
        let (_, id) = pair(&state).await;
        let account = state.jellyfin.transfer_account().await.unwrap();
        let device = DeviceGrant {
            id,
            transfer_account: Some(account.key),
        };
        let current = state.playback.transfer_stamp().unwrap().track_id.unwrap();
        let indexed =
            index_companion_tracks(&mut state.jellyfin, state.library.clone(), "a1", 10_000).await;
        for (label, ids) in [("stream", vec![current; 10_000]), ("catalog", indexed)] {
            let mut first = Vec::new();
            let mut jumped = Vec::new();
            let mut samples = Vec::new();
            let mut previous = Vec::new();
            let mut output = Vec::new();
            for i in 0..16 {
                player.test_command(
                    json!({"type":"replaceContext","trackIds":ids,"startIndex":0,"autoplay":true}),
                );
                player.test_command(json!({"type":"commitTransition"}));
                let start = Instant::now();
                let _ = state.page(&device, 0, 99).await.unwrap();
                let beginning = start.elapsed();
                let start = Instant::now();
                let initial = state.page(&device, 9900, 99).await.unwrap();
                let jump = start.elapsed();
                let start = Instant::now();
                let page = state.page(&device, 9900, 99).await.unwrap();
                let took = start.elapsed();
                let result = serde_json::to_value(page).unwrap();
                assert_eq!(result, serde_json::to_value(initial).unwrap());
                assert_eq!(result["upNext"].as_array().unwrap().len(), 99);
                assert_eq!(
                    result["upNext"][98]["source"]["itemId"],
                    ids[9999].rsplit('_').next().unwrap()
                );
                assert_eq!(result["hasMore"], false);
                let start = Instant::now();
                for _ in 0..20 {
                    std::hint::black_box(state.playback.previous_track());
                }
                let back = start.elapsed() / 20;
                let start = Instant::now();
                for _ in 0..100 {
                    std::hint::black_box(state.output_for(&device.id).await);
                }
                let status = start.elapsed() / 100;
                if i > 0 {
                    first.push(beginning);
                    jumped.push(jump);
                    samples.push(took);
                    previous.push(back);
                    output.push(status);
                }
            }
            for (op, mut values) in [
                ("first page", first),
                ("direct jump to last page", jumped),
                ("warm last page", samples),
                ("previous", previous),
                ("output", output),
            ] {
                values.sort();
                eprintln!(
                    "companion {label} {op} median over 15 samples: {:?}",
                    values[7]
                );
            }
        }
    });
}

#[test]
fn queue_and_handoff_preserve_root_scoped_repeats_and_stop_at_missing_metadata() {
    block_on(async {
        let (mut state, player) = fixture().await;
        let (token, _) = pair(&state).await;
        let first = state.playback.transfer_stamp().unwrap().track_id.unwrap();
        let a = index_companion_tracks(&mut state.jellyfin, state.library.clone(), "a1", 3).await;
        let b = index_companion_tracks(&mut state.jellyfin, state.library.clone(), "b2", 1).await;
        // A matching raw item in a different root is not a substitute.
        let missing = a[1].replace("_a1_", "_b2_");
        let ids = [&first, &a[0], &b[0], &a[0], &missing, &a[2]];
        player.test_command(
            json!({"type":"replaceContext","trackIds":ids,"startIndex":0,"autoplay":true}),
        );
        player.test_command(json!({"type":"commitTransition"}));
        player.test_command(json!({"type":"updateDuration","durationMs":246000}));
        let page = call(&state, &token, "GET", "playback/queue", Value::Null)
            .await
            .1;
        let upcoming = page["upNext"].as_array().unwrap();
        assert_eq!(
            upcoming
                .iter()
                .map(|item| &item["title"])
                .collect::<Vec<_>>(),
            ["Track a1 0", "Track b2 0", "Track a1 0"]
        );
        assert_ne!(upcoming[0]["entryId"], upcoming[2]["entryId"]);
        assert_eq!(page["hasMore"], false);
        let prepare = request(&state, &token, "toPhone").await;
        let response = call(&state, &token, "POST", "transfer/prepare", prepare)
            .await
            .1;
        assert_eq!(response["nextItemIds"], json!(vec!["0".repeat(32); 3]));
        assert_eq!(response["hasMore"], true);

        let account = state.jellyfin.transfer_account().await.unwrap();
        let blocked =
            index_companion_tracks(&mut state.jellyfin, state.library.clone(), "c3", 1).await;
        let ids = [a[0].as_str(), &blocked[0], &a[1]];
        assert_eq!(state.jellyfin.shared_tracks(&account, ids).await.len(), 1);
        account.grant.cancel();
        assert!(state.jellyfin.shared_tracks(&account, ids).await.is_empty());
    });
}

#[test]
fn a_validated_page_offset_never_survives_a_new_account_or_a_private_queue_edit() {
    block_on(async {
        let (state, player) = fixture().await;
        let original = state.jellyfin.transfer_account().await.unwrap();
        let (second, _) = fixture().await;
        let other = second.jellyfin.transfer_account().await.unwrap();
        assert_ne!(original.key, other.key);
        let page = |account: &TransferAccount| {
            state
                .playback
                .preview_page("session", 1, 2, account)
                .unwrap()
                .entries
        };
        assert_eq!(page(&original).len(), 2);
        assert_eq!(page(&other).len(), 1);
        assert_eq!(page(&original).len(), 2);
        player.test_command(
            json!({"type":"enqueue","entries":[{"entryId":"hidden","trackId":"local"}]}),
        );
        assert_eq!(page(&original).len(), 1);
        player.test_command(json!({"type":"clearUpcoming"}));
        assert_eq!(page(&original).len(), 2);
    });
}

#[test]
fn pages_and_skips_match_the_committed_play_order_across_private_boundaries() {
    block_on(async {
        let (state, player) = fixture().await;
        let account = state.jellyfin.transfer_account().await.unwrap();
        let track = state.playback.transfer_stamp().unwrap().track_id.unwrap();
        let shared = |id: &str| account.item_id(id).is_some();
        let page = |offset, limit| {
            state
                .playback
                .preview_page("session", offset, limit, &account)
                .unwrap()
        };
        for repeat in ["off", "all", "one"] {
            player.test_command(json!({"type":"setRepeat","repeatMode":repeat}));
            for private in 0..5 {
                let entries = (0..4)
                    .map(|n| {
                        json!({
                            "entryId":format!("queued-{private}-{n}"),
                            "trackId": if n == private { "private" } else { track.as_str() }
                        })
                    })
                    .collect::<Vec<_>>();
                player.test_command(json!({"type":"enqueue","entries":entries}));
                let full = page(0, 12).entries;
                let boundary = full
                    .iter()
                    .position(|entry| !shared(&entry.1))
                    .unwrap_or(full.len());
                for offset in 0..=full.len() {
                    for limit in 1..=5 {
                        let partial = page(offset, limit).entries;
                        assert_eq!(partial[0], full[0]);
                        assert!(partial.len() <= limit);
                        let expected = full
                            .iter()
                            .skip(1 + offset)
                            .take(limit - 1)
                            .take_while(|(_, id)| shared(id));
                        let visible = partial.iter().skip(1).take_while(|(_, id)| shared(id));
                        if offset >= boundary {
                            assert_eq!(partial.len(), 1)
                        } else {
                            assert!(visible.eq(expected))
                        }
                    }
                }
                for (index, (key, _)) in full.iter().enumerate().skip(1) {
                    assert_eq!(
                        state.playback.steps_to_entry("session", key, shared),
                        Some((index, index < boundary))
                    );
                }
                let playback =
                    serde_json::to_value(state.now_playing(&account, 4, 3).await).unwrap();
                if private < 4 {
                    assert_eq!(playback["upNext"], json!([]));
                }
                player.test_command(json!({"type":"clearUpcoming"}));
            }
        }
    });
}

#[test]
fn failed_commits_are_terminal_and_cannot_be_retried_with_a_different_position() {
    block_on(async {
        let (mut state, player) = fixture().await;
        let (token, _) = pair(&state).await;
        let prepare = request(&state, &token, "toDesktop").await;
        assert_eq!(
            call(&state, &token, "POST", "transfer/prepare", prepare.clone())
                .await
                .0,
            StatusCode::OK
        );
        let before = player.reader().transfer_stamp();
        let original = state.transfers.notify.replace(Arc::new(|_, _| false));
        let commit = contract()["toDesktop"]["commit"].clone();
        let result = call(&state, &token, "POST", "transfer/commit", commit.clone()).await;
        assert_eq!(result.1["state"], "failed");
        state.transfers.notify = original;
        assert_eq!(
            call(&state, &token, "POST", "transfer/commit", commit.clone()).await,
            result
        );
        assert_eq!(
            call(&state, &token, "POST", "transfer/prepare", prepare).await,
            result
        );
        let mut different = commit;
        different["positionMs"] = json!(0);
        assert_eq!(
            call(&state, &token, "POST", "transfer/commit", different)
                .await
                .0,
            STALE
        );
        assert_eq!(before, player.reader().transfer_stamp());
    });
}
