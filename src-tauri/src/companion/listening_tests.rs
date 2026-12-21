use super::*;

pub(super) fn upload(date: &str, ms: i64) -> Value {
    let pair = devices_contract()["pair"].clone();
    json!({"serverId": pair["serverId"], "userId": pair["userId"], "deviceId": "e".repeat(32),
        "days":[{"date":date, "listenedMs":ms}]})
}

pub(super) async fn sync(state: &Companion, token: &str, body: Value) -> (StatusCode, Value) {
    call(state, token, "POST", "listening/sync", body).await
}

#[test]
fn listening_counters_are_per_renderer_monotonic_and_revocable() {
    block_on(async {
        let (state, _) = fixture().await;
        let today = seed_listening(&state).await;
        let (token, first_id) = pair(&state).await;
        let (second, second_id) = pair(&state).await;
        let first = upload(&today, 5000);
        let (status, snapshot) = sync(&state, &token, first.clone()).await;
        assert_eq!(status, StatusCode::OK);
        let devices = &snapshot["devices"];
        assert_eq!(devices.as_array().unwrap().len(), 2);
        let desktop = &devices[0];
        assert_eq!(desktop["kind"], "desktop");
        assert_eq!(desktop["deviceId"].as_str().unwrap().len(), 32);
        assert_ne!(desktop["deviceId"], "c".repeat(32));
        assert_eq!(desktop["days"], json!([{"date":today,"listenedMs":125000}]));
        assert_eq!(devices[1]["days"], first["days"]);
        assert_eq!(devices[1]["deviceId"], first["deviceId"]);
        assert_eq!(devices[1]["kind"], "phone");
        for private in [
            "Private title",
            "userId",
            "serverId",
            "token",
            "_a1",
            "trackId",
        ] {
            assert!(!snapshot.to_string().contains(private));
        }
        for ms in [5000, 4000, 0, 5000] {
            assert_eq!(sync(&state, &token, upload(&today, ms)).await.1, snapshot);
        }
        let mut other = upload(&today, 7000);
        other["deviceId"] = "d".repeat(32).into();
        assert_eq!(sync(&state, &second, first.clone()).await.0, STALE);
        assert_eq!(sync(&state, &token, other.clone()).await.0, STALE);
        let full = sync(&state, &second, other.clone()).await.1;
        assert_eq!(full["devices"][2]["days"], other["days"]);
        sqlx::query("INSERT INTO companion_listening_days VALUES (?, '2000-01-01', 1), (?, '2000-01-01', 2)")
            .bind(&first_id)
            .bind(&second_id)
            .execute(&state.library.pool()).await.unwrap();
        let advanced = sync(&state, &token, upload(&today, 6500)).await.1;
        assert_eq!(
            sqlx::query_scalar::<_, String>(
                "SELECT pairing FROM companion_listening_days WHERE day='2000-01-01'"
            )
            .fetch_all(&state.library.pool())
            .await
            .unwrap(),
            [second_id]
        );
        assert_eq!(advanced["devices"][1]["days"][0]["listenedMs"], 6500);
        assert_eq!(advanced["devices"][2], full["devices"][2]);
        assert_eq!(
            call(&state, &token, "DELETE", "pair", Value::Null).await.0,
            StatusCode::NO_CONTENT
        );
        assert_eq!(
            sync(&state, &token, first.clone()).await.0,
            StatusCode::UNAUTHORIZED
        );
        let remaining = sync(&state, &second, other).await.1;
        assert_eq!(remaining["devices"], json!([desktop, full["devices"][2]]));
        let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM companion_listening_days")
            .fetch_one(&state.library.pool())
            .await
            .unwrap();
        assert_eq!(count, 1);
        let (new_token, _) = pair(&state).await;
        let restored = sync(&state, &new_token, first.clone()).await.1;
        assert_eq!(restored["devices"][0], *desktop);
        assert_eq!(restored["devices"][2]["days"], first["days"]);
    });
}

#[test]
fn invalid_batches_do_not_bind_or_reveal_an_account() {
    block_on(async {
        let (state, _) = fixture().await;
        let (token, _) = pair(&state).await;
        let today = seed_listening(&state).await;
        for key in ["userId", "serverId"] {
            let mut req = upload(&today, 1);
            req[key] = "0".repeat(32).into();
            assert_eq!(sync(&state, &token, req).await, (DENIED, Value::Null));
        }
        let mut invalid = upload(&today, 1);
        invalid["days"] = json!([invalid["days"][0],{"date":"2025-02-29","listenedMs":3000}]);
        let mut duplicate = upload(&today, 1);
        duplicate["days"] = json!([duplicate["days"][0], duplicate["days"][0]]);
        let mut too_many = upload(&today, 1);
        too_many["days"] = json!(vec![too_many["days"][0].clone(); 367]);
        let mut extra = upload(&today, 1);
        extra["days"][0]["title"] = "not allowed".into();
        let mut wrong_id = upload(&today, 1);
        wrong_id["deviceId"] = "Q".repeat(32).into();
        for req in [
            invalid,
            duplicate,
            too_many,
            extra,
            wrong_id,
            upload("9999-12-31", 1),
            upload("2024-13-01", 1),
            upload(&today, -1),
            upload(&today, 90_000_001),
        ] {
            assert_eq!(sync(&state, &token, req).await, (UNPLAYABLE, Value::Null));
        }
        let mut valid = upload("2000-01-01", 500);
        valid["deviceId"] = "f".repeat(32).into();
        let (status, data) = sync(&state, &token, valid.clone()).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(data["devices"][1]["days"], json!([]));
        state
            .jellyfin
            .transfer_account()
            .await
            .unwrap()
            .grant
            .cancel();
        assert_eq!(sync(&state, &token, valid).await, (DENIED, Value::Null));
    });
}

#[test]
fn listen_and_phone_see_identical_counters_only_for_the_whole_account() {
    block_on(async {
        let (mut state, _) = fixture().await;
        let today = seed_listening(&state).await;
        let (token, id) = pair(&state).await;
        let (status, data) = sync(&state, &token, upload(&today, 12345)).await;
        assert_eq!(status, StatusCode::OK);
        let prefix = state
            .jellyfin
            .transfer_account()
            .await
            .unwrap()
            .source_prefix();
        for root in ["a1", "b2"] {
            index_companion_tracks(&mut state.jellyfin, state.library.clone(), root, 2).await;
        }
        let read = |sources: Value| {
            let state = &state;
            async move {
                let request = serde_json::from_value(json!({
                    "view":"tracks","sourceIds":sources,"limit":100,
                    "listen":{"kind":"overview", "start":20260101,"end":20261231,
                        "previousStart":20250101,"previousEnd":20251231}
                }))
                .unwrap();
                let result = state
                    .library
                    .grouped_catalog(&state.jellyfin, request)
                    .await
                    .unwrap();
                serde_json::to_value(result).unwrap()["overview"].clone()
            }
        };
        let sources = json!([format!("{prefix}a1"), format!("{prefix}b2")]);
        assert_eq!(read(sources.clone()).await["devices"], data["devices"]);
        for selection in [
            json!(["local"]),
            json!([format!("{prefix}a1")]),
            json!(["local", format!("{prefix}b2")]),
        ] {
            assert!(read(selection).await.get("devices").is_none());
        }
        state.revoke(&id).await.unwrap();
        assert!(read(sources).await.get("devices").is_none());
    });
}

#[test]
fn full_year_accepts_concurrent_retries_without_echoing_or_recounting() {
    block_on(async {
        let (state, _) = fixture().await;
        let (token, _) = pair(&state).await;
        let dates: Vec<String> = sqlx::query_scalar(
            "WITH RECURSIVE days(d) AS (
                SELECT date('now','localtime','-364 days') UNION ALL
                SELECT date(d,'+1 day') FROM days WHERE d < date('now','localtime','+1 day'))
             SELECT d FROM days ORDER BY d",
        )
        .fetch_all(&state.library.pool())
        .await
        .unwrap();
        assert_eq!(dates.len(), 366);
        let mut batch = upload(&dates[0], 1);
        batch["days"] = Value::Array(
            dates
                .iter()
                .map(|d| json!({"date":d,"listenedMs":60000}))
                .collect(),
        );
        let advanced = upload(&dates[364], 90000);
        let (a, b) = tokio::join!(
            sync(&state, &token, batch.clone()),
            sync(&state, &token, advanced)
        );
        assert_eq!((a.0, b.0), (StatusCode::OK, StatusCode::OK));
        let replay = sync(&state, &token, batch).await.1;
        let counters = replay["devices"][1]["days"].as_array().unwrap();
        assert_eq!(counters.len(), 366);
        assert_eq!(counters[364]["listenedMs"], 90000);
        assert_eq!(replay["devices"][0]["days"], json!([]));
        assert_eq!(
            sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM play_history")
                .fetch_one(&state.library.pool())
                .await
                .unwrap(),
            0
        );
    });
}
