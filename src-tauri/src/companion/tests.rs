use super::*;
use crate::{jellyfin::integration_tests::companion_track, playback::PlaybackState};
use axum::{
    body::{to_bytes, Body},
    http::Request,
};
use serde_json::{json, Value};
use tauri::async_runtime::block_on;
use tower::ServiceExt;

const ORIGIN: &str = "https://example.test";

fn contract() -> Value {
    serde_json::from_str(include_str!("companion-v1.json")).unwrap()
}

async fn fixture() -> (Companion, PlaybackState) {
    let library = LibraryState::from_pool(crate::database::empty_test_pool().await);
    library.ensure_initialized().await.unwrap();
    let mut track = contract()["playback"]["current"].clone();
    track["upNext"] = contract()["playback"]["upNext"].clone();
    let (jellyfin, id) = companion_track(true, &track).await;
    let second = id.replace(&"3".repeat(32), &"4".repeat(32));
    let playback = PlaybackState::default();
    let state = Companion::new(library, jellyfin, playback.reader()).unwrap();
    playback.test_command(
        json!({"type":"replaceContext","autoplay":true,"startIndex":0,"trackIds":[id,id]}),
    );
    playback.test_command(json!({"type":"commitTransition"}));
    playback.test_command(
        json!({"type":"enqueue","entries":[{"entryId":"private-queue-key","trackId":second}]}),
    );
    playback.test_command(json!({"type":"updateDuration","durationMs":246000}));
    playback.test_command(json!({"type":"seek","positionMs":102000}));
    (state, playback)
}

fn signed_pair(code: &str) -> Value {
    let mut body = contract()["pairRequest"].clone();
    body["sessionId"] = "6".repeat(32).into();
    let binding = hex::encode(&digest(&format!("jukebox-pair-v1:{code}"))[..16]);
    if let Some(nonce) = crate::jellyfin::integration_tests::phone_message(&binding) {
        body["proof"] = hex::encode(digest(&format!("jukebox-proof-v1:{code}:{nonce}"))).into();
    }
    body
}

pub(super) async fn challenge(state: &Companion, code: &str) -> Value {
    let body = contract()["pairRequest"].clone();
    let req = Request::builder()
        .method("POST")
        .uri("/api/v1/pair/challenge")
        .header(header::AUTHORIZATION, format!("Bearer {code}"))
        .body(Body::from(
            json!({"serverId":body["serverId"],"userId":body["userId"],"sessionId":"6".repeat(32)})
                .to_string(),
        ))
        .unwrap();
    let response = state.router().oneshot(req).await.unwrap();
    assert_eq!(response.status(), StatusCode::NO_CONTENT);
    signed_pair(code)
}

async fn call(state: &Companion, method: &str, secret: &str) -> (StatusCode, Value) {
    let uri = if method == "GET" {
        "/api/v1/playback"
    } else {
        "/api/v1/pair"
    };
    let mut request = Request::builder().method(method).uri(uri);
    if !secret.is_empty() {
        request = request.header(header::AUTHORIZATION, format!("Bearer {secret}"));
    }
    let body = if method == "POST" {
        signed_pair(secret).to_string()
    } else {
        String::new()
    };
    let response = state
        .router()
        .oneshot(
            request
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(body))
                .unwrap(),
        )
        .await
        .unwrap();
    let status = response.status();
    assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
    let bytes = to_bytes(response.into_body(), 8192).await.unwrap();
    let body = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes).unwrap()
    };
    (status, body)
}

async fn read(state: &Companion) -> Value {
    let account = state.jellyfin.transfer_account().await.unwrap();
    serde_json::to_value(state.now_playing(&account, 0, 3).await).unwrap()
}

#[test]
fn invitations_require_a_bare_https_origin_and_keep_the_secret_in_the_fragment() {
    assert_eq!(
        invitation_uri(ORIGIN, &"a".repeat(64)).unwrap(),
        contract()["invitation"]
    );
    assert_eq!(
        invitation_uri("https://example.test:443/", "a"),
        invitation_uri(ORIGIN, "a")
    );
    for bad in [
        "http://example.test",
        "https://example.test/music",
        "https://user@example.test",
        "https://example.test?a",
        "https://example.test#id",
        "https://example.test/a/..",
        "https://example.test:8443:443",
    ] {
        assert!(invitation_uri(bad, "a").is_err(), "{bad}");
    }
}

#[test]
fn single_use_exchange_separates_bearers_and_revocation_survives_reopening() {
    block_on(async {
        let (state, playback) = fixture().await;
        let invitation = state.invite(ORIGIN).await.unwrap();
        let code = invitation.uri.split_once('#').unwrap().1;
        assert_eq!(call(&state, "GET", code).await.0, StatusCode::UNAUTHORIZED);
        assert_eq!(call(&state, "GET", "").await.0, StatusCode::UNAUTHORIZED);
        challenge(&state, code).await;
        let (left, right) = tokio::join!(call(&state, "POST", code), call(&state, "POST", code));
        let (ok, denied) = if left.0 == StatusCode::OK {
            (left, right)
        } else {
            (right, left)
        };
        assert_eq!(denied.0, StatusCode::UNAUTHORIZED);
        assert_eq!(ok.0, StatusCode::OK);
        assert_eq!(ok.1["deviceName"], contract()["pairResponse"]["deviceName"]);
        let token = ok.1["token"].as_str().unwrap();
        assert_ne!(code, token);
        assert_eq!(token.len(), 64);
        let status = state.status().await.unwrap();
        assert!(status.pending_id.is_none());
        assert_eq!(status.devices.len(), 1);
        let public = serde_json::to_string(&status).unwrap();
        assert!(!public.contains(token) && !public.contains(code));
        let stored: Vec<u8> = sqlx::query_scalar("SELECT token_digest FROM companion_devices")
            .fetch_one(&state.library.pool())
            .await
            .unwrap();
        assert_eq!(stored, digest(token));
        let (status, body) = call(&state, "GET", token).await;
        assert_eq!(status, StatusCode::OK);
        assert!(body.get("controls").is_none());
        assert_eq!(body["current"], read(&state).await["current"]);
        let reopened = Companion::new(
            state.library.clone(),
            state.jellyfin.clone(),
            playback.reader(),
        )
        .unwrap();
        assert_eq!(call(&reopened, "GET", token).await.0, StatusCode::OK);
        assert_eq!(
            call(&reopened, "DELETE", token).await.0,
            StatusCode::NO_CONTENT
        );
        assert_eq!(call(&state, "GET", token).await.0, StatusCode::UNAUTHORIZED);
        assert_eq!(
            call(&state, "DELETE", token).await.0,
            StatusCode::UNAUTHORIZED
        );
    });
}

#[test]
fn expired_cancelled_and_superseded_codes_never_pair() {
    block_on(async {
        let (state, _) = fixture().await;
        let first = state.invite(ORIGIN).await.unwrap();
        let second = state.invite(ORIGIN).await.unwrap();
        state.cancel(Some(&first.id)).await;
        assert_eq!(
            state.status().await.unwrap().pending_id.as_ref(),
            Some(&second.id)
        );
        assert_eq!(
            call(&state, "POST", first.uri.split_once('#').unwrap().1)
                .await
                .0,
            StatusCode::UNAUTHORIZED
        );
        state.cancel(Some(&second.id)).await;
        assert_eq!(
            call(&state, "POST", second.uri.split_once('#').unwrap().1)
                .await
                .0,
            StatusCode::UNAUTHORIZED
        );
        let third = state.invite(ORIGIN).await.unwrap();
        state.pending.lock().await.as_mut().unwrap().expires = Instant::now();
        assert_eq!(
            call(&state, "POST", third.uri.split_once('#').unwrap().1)
                .await
                .0,
            StatusCode::UNAUTHORIZED
        );
        assert!(state.status().await.unwrap().devices.is_empty());
    });
}

#[test]
fn contract_uses_occurrences_and_committed_queue_revisions_only() {
    block_on(async {
        let (state, player) = fixture().await;
        let initial = read(&state).await;
        let mut expected = contract()["playback"].clone();
        for key in ["sessionId", "revision"] {
            expected[key] = initial[key].clone();
        }
        expected["current"]["entryId"] = initial["current"]["entryId"].clone();
        for index in 0..2 {
            expected["upNext"][index]["entryId"] = initial["upNext"][index]["entryId"].clone();
        }
        expected["hasMore"] = false.into();
        assert_eq!(initial, expected);
        assert_ne!(
            initial["current"]["entryId"],
            initial["upNext"][1]["entryId"]
        );
        for hidden in [
            "/private",
            "local-id",
            "private-queue-key",
            "jf_",
            "synthetic",
        ] {
            assert!(!initial.to_string().contains(hidden));
        }
        player.test_command(json!({"type":"pause"}));
        player.test_command(json!({"type":"seek","positionMs":73000}));
        let paused = read(&state).await;
        assert_eq!(paused["positionMs"], 73000);
        assert_eq!(paused["status"], "paused");
        assert_eq!(paused["revision"], initial["revision"]);
        player.test_command(json!({"type":"next"}));
        assert_eq!(read(&state).await, paused);
        player.test_command(json!({"type":"cancelTransition"}));
        assert_eq!(read(&state).await, paused);
        player.test_command(json!({"type":"next"}));
        player.test_command(json!({"type":"commitTransition"}));
        let next = read(&state).await;
        assert_eq!(next["current"], initial["upNext"][0]);
        assert_eq!(next["upNext"][0], initial["upNext"][1]);
        assert_ne!(next["revision"], initial["revision"]);
        player.test_command(json!({"type":"setRepeat","repeatMode":"one"}));
        player.test_command(json!({"type":"ended"}));
        player.test_command(json!({"type":"play"}));
        assert_ne!(
            read(&state).await["current"]["entryId"],
            next["current"]["entryId"]
        );
    });
}

#[test]
fn private_files_stop_the_preview_at_the_first_unshared_entry() {
    block_on(async {
        let (state, player) = fixture().await;
        let id = state.playback.transfer_stamp().unwrap().track_id.unwrap();
        player.test_command(json!({"type":"clearUpcoming"}));
        player.test_command(json!({"type":"replaceContext","trackIds":[id,"local-id",id],"autoplay":true,"startIndex":0}));
        player.test_command(json!({"type":"commitTransition"}));
        let view = read(&state).await;
        assert_eq!(view["upNext"], json!([]));
        assert_eq!(view["hasMore"], false);
        player.test_command(json!({"type":"next"}));
        player.test_command(json!({"type":"commitTransition"}));
        assert_eq!(read(&state).await, contract()["stopped"]);
    });
}

#[test]
#[ignore = "opt-in loopback server for the iOS contract test"]
fn serve_synthetic_companion() {
    use std::io::Write;
    let path = std::path::PathBuf::from(
        std::env::var_os("JUKEBOX_COMPANION_HANDSHAKE")
            .expect("supply a new private handshake path"),
    );
    block_on(async {
        let (state, _) = fixture().await;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let invitation = state.invite(ORIGIN).await.unwrap();
        let mut handshake = tempfile::NamedTempFile::new_in(path.parent().unwrap()).unwrap();
        write!(
            handshake,
            "{}",
            json!({"port":port,"invitation":invitation.uri})
        )
        .unwrap();
        let file = handshake.persist_noclobber(&path).unwrap();
        let _ = tokio::time::timeout(Duration::from_secs(180), async {
            axum::serve(listener, state.router()).await.unwrap();
        })
        .await;
        drop(file);
        std::fs::remove_file(path).unwrap();
    });
}

#[test]
fn each_device_can_be_revoked_independently_and_snapshot_is_read_only() {
    block_on(async {
        let (state, _) = fixture().await;
        let mut tokens = vec![];
        for _ in 0..2 {
            let invitation = state.invite(ORIGIN).await.unwrap();
            let code = invitation.uri.split_once('#').unwrap().1;
            challenge(&state, code).await;
            let (status, paired) = call(&state, "POST", code).await;
            assert_eq!(status, StatusCode::OK);
            tokens.push(paired["token"].as_str().unwrap().to_owned());
        }
        assert_ne!(tokens[0], tokens[1]);
        let devices = state.status().await.unwrap().devices;
        assert_eq!(devices.len(), 2);
        state.revoke(&devices[0].id).await.unwrap();
        assert_eq!(
            call(&state, "GET", &tokens[0]).await.0,
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(call(&state, "GET", &tokens[1]).await.0, StatusCode::OK);
        let request = Request::builder()
            .method("POST")
            .uri("/api/v1/playback")
            .header(header::AUTHORIZATION, format!("Bearer {}", tokens[1]))
            .body(Body::from(r#"{"command":"pause"}"#))
            .unwrap();
        assert_eq!(
            state.router().oneshot(request).await.unwrap().status(),
            StatusCode::METHOD_NOT_ALLOWED
        );
        assert_eq!(read(&state).await["status"], "playing");
    });
}

#[test]
fn preview_is_bounded_on_long_queues_and_edits_do_not_restart_the_current_occurrence() {
    block_on(async {
        let (state, player) = fixture().await;
        let initial = read(&state).await;
        let track = state.playback.transfer_stamp().unwrap().track_id.unwrap();
        let entries: Vec<_> = (0..9999)
            .map(|index| json!({"entryId":format!("manual-{index}"),"trackId":track}))
            .collect();
        player.test_command(json!({"type":"enqueue","entries":entries}));
        let after = read(&state).await;
        assert_eq!(after["current"], initial["current"]);
        assert_ne!(after["revision"], initial["revision"]);
        assert_eq!(after["hasMore"], true);
        let upcoming = after["upNext"].as_array().unwrap();
        assert_eq!(upcoming.len(), 3);
        assert_eq!(upcoming[0], initial["upNext"][0]);
        assert_ne!(upcoming[1]["entryId"], upcoming[2]["entryId"]);
        assert_eq!(
            state
                .playback
                .preview_limit(&state.session_id, 5)
                .unwrap()
                .entries
                .len(),
            5
        );
        assert!(after.to_string().len() < 2048);
        player.test_command(json!({"type":"clearUpcoming"}));
        let cleared = read(&state).await;
        assert_ne!(cleared["revision"], after["revision"]);
        assert_eq!(cleared["current"], initial["current"]);
        assert_eq!(cleared["upNext"].as_array().unwrap().len(), 1);
    });
}

#[test]
fn bearer_in_the_query_and_ambiguous_authorization_are_rejected() {
    block_on(async {
        let (state, _) = fixture().await;
        let invitation = state.invite(ORIGIN).await.unwrap();
        let code = invitation.uri.split_once('#').unwrap().1;
        challenge(&state, code).await;
        for headers in [0, 2] {
            let mut request = Request::builder()
                .method("POST")
                .uri(format!("/api/v1/pair?token={code}"));
            for _ in 0..headers {
                request = request.header(header::AUTHORIZATION, format!("Bearer {code}"));
            }
            let response = state
                .router()
                .oneshot(
                    request
                        .body(Body::from(contract()["pairRequest"].to_string()))
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
        }
        assert_eq!(call(&state, "POST", code).await.0, StatusCode::OK);
    });
}

#[test]
fn empty_and_oversize_music_tags_are_sanitized() {
    use super::now_playing::display_text;
    assert_eq!(display_text(" "), "");
    assert_eq!(display_text(&"界".repeat(1024)).len(), 2046);
    assert_eq!(display_text("A\nB"), "A B");
}

#[test]
fn old_web_player_can_only_update_to_a_retirement_worker() {
    block_on(async {
        let (state, _) = fixture().await;
        let response = state
            .router()
            .oneshot(
                Request::builder()
                    .uri("/sw.js")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()["cache-control"], "no-store");
        assert_eq!(
            response.headers()["content-type"],
            "text/javascript; charset=utf-8"
        );
        let bytes = to_bytes(response.into_body(), 2048).await.unwrap();
        let worker = std::str::from_utf8(&bytes).unwrap();
        assert!(worker.contains("registration.unregister()"));
        assert!(!worker.contains("fetch"));
    });
}

#[test]
fn private_listener_never_serves_a_web_player_catalog_or_audio() {
    block_on(async {
        let (state, _) = fixture().await;
        for path in [
            "/",
            "/app.css",
            "/manifest.webmanifest",
            "/api/tracks",
            "/api/artwork",
            "/api/albums",
            "/api/artists",
            "/api/catalog/groups",
            "/api/catalog/search",
            "/api/tracks/local-id/stream",
            "/api/jellyfin/libraries",
            "/api/jellyfin/items",
            "/api/jellyfin/example/stream",
        ] {
            let response = state
                .router()
                .oneshot(Request::builder().uri(path).body(Body::empty()).unwrap())
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::NOT_FOUND, "{path}");
        }
        assert_eq!(call(&state, "GET", "").await.0, StatusCode::UNAUTHORIZED);
    })
}
