use super::*;
use crate::{
    jellyfin::integration_tests::companion_track, library::LibraryState, playback::PlaybackState,
};
use axum::{
    body::{to_bytes, Body},
    http::Request,
};
use serde_json::{json, Value};
use tauri::async_runtime::block_on;
use tower::ServiceExt;

fn contract() -> Value {
    serde_json::from_str(include_str!("companion-transfer.json")).unwrap()
}

async fn fixture() -> (Companion, Arc<PlaybackState>) {
    let library = LibraryState::from_pool(crate::database::empty_test_pool().await);
    library.ensure_initialized().await.unwrap();
    let data = contract();
    let mut track = data["playback"]["current"].clone();
    track["upNext"] = data["playback"]["upNext"].clone();
    let (jellyfin, first) = companion_track(true, true, &track).await;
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
    let request = Request::builder()
        .method(method)
        .uri(format!("/api/v1/{path}"))
        .header("authorization", format!("Bearer {token}"))
        .header("content-type", "application/json")
        .body(Body::from(body.to_string()))
        .unwrap();
    let response = s.router().oneshot(request).await.unwrap();
    let status = response.status();
    assert_eq!(response.headers()["cache-control"], "no-store");
    let body = to_bytes(response.into_body(), 16384).await.unwrap();
    (status, serde_json::from_slice(&body).unwrap_or(Value::Null))
}
async fn pair(state: &Companion, enabled: bool) -> (String, String) {
    let invitation = state.invite("https://example.test").await.unwrap();
    let token = call(
        state,
        invitation.uri.split_once('#').unwrap().1,
        "POST",
        "pair",
        json!({"deviceName":"iPhone"}),
    )
    .await
    .1["token"]
        .as_str()
        .unwrap()
        .to_owned();
    let id = state.status().await.unwrap().devices.pop().unwrap().id;
    if enabled {
        state.set_control(&id, true).await.unwrap();
    }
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
        let (token, id) = pair(&state, false).await;
        let (other, _) = pair(&state, true).await;
        assert!(call(&state, &token, "GET", "playback", Value::Null)
            .await
            .1
            .get("transfer")
            .is_none());
        assert_eq!(
            call(&state, &token, "POST", "transfer/prepare", json!({}))
                .await
                .0,
            DENIED
        );
        state.set_control(&id, true).await.unwrap();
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
        let (_, generation, track) = state.playback.transfer_stamp().unwrap();
        let (reply, _receiver) = oneshot::channel();
        *state.transfers.audio.lock().await = Some(PendingAudio {
            device: "phone".into(),
            ticket: "queued".into(),
            action: Some(AudioAction::ReleaseTransfer {
                generation,
                track_id: track.unwrap(),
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
        assert_eq!(state.playback.preview("test").unwrap().position_ms, 16000);
    });
}

#[test]
fn outgoing_queue_stops_at_the_first_private_item_or_the_limit() {
    block_on(async {
        for count in [1, MAX_NEXT, MAX_NEXT + 1] {
            let (state, player) = fixture().await;
            let (token, _) = pair(&state, true).await;
            let (_, _, track) = state.playback.transfer_stamp().unwrap();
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
            let (token, id) = pair(&state, true).await;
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
                    state.jellyfin.set_sharing(0, false).await.unwrap();
                    DENIED
                }
                "device" => {
                    state.set_control(&id, false).await.unwrap();
                    DENIED
                }
                "revoke" => {
                    state.revoke(&id).await.unwrap();
                    StatusCode::UNAUTHORIZED
                }
                "expired" => {
                    state.transfers.records.lock().await[0].expires = Instant::now();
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
        let (token, _) = pair(&state, true).await;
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

#[test]
#[ignore = "opt-in synthetic server for the native iOS transfer contract"]
fn serve_synthetic_transfers() {
    use std::io::Write;
    let path = std::path::PathBuf::from(std::env::var_os("JUKEBOX_COMPANION_HANDSHAKE").unwrap());
    block_on(async {
        let (state, _) = fixture().await;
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
        let service = state.router().layer(axum::middleware::map_response(
            move |response: axum::response::Response| {
                let state = state.clone();
                async move {
                    if let Some(device) = state
                        .status()
                        .await
                        .unwrap()
                        .devices
                        .first()
                        .filter(|d| !d.play_here)
                    {
                        state.set_control(&device.id, true).await.unwrap();
                    }
                    response
                }
            },
        ));
        let _ = tokio::time::timeout(Duration::from_secs(180), async {
            axum::serve(listener, service).await.unwrap();
        })
        .await;
        std::fs::remove_file(path).unwrap();
    });
}
