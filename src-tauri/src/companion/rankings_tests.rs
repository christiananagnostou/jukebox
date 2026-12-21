use super::listening_tests::{sync, upload};
use super::*;

fn report(date: &str) -> Value {
    let mut body = upload(date, 1000);
    body.as_object_mut().unwrap().remove("days");
    body["enabled"] = true.into();
    body["items"] = json!([{"date":date,"itemId":"1".repeat(32),"plays":2,"listenedMs":80000}]);
    body
}

async fn rankings(state: &Companion, token: &str, body: Value) -> (StatusCode, Value) {
    call(state, token, "POST", "listening/rankings", body).await
}

#[test]
fn migration_preserves_existing_pairings_and_never_delegates_their_permission() {
    block_on(async {
        let pool = crate::database::empty_test_pool().await;
        for migration in crate::database::NATIVE_MIGRATOR
            .iter()
            .take_while(|m| m.version < 28)
        {
            sqlx::raw_sql(migration.sql.clone())
                .execute(&pool)
                .await
                .unwrap();
        }
        sqlx::raw_sql(
            "INSERT INTO companion_devices(id,name,token_digest,rankings_enabled,rankings_shared)
             VALUES ('off','Phone',randomblob(32),0,0),('waiting','Phone',randomblob(32),1,0),
                    ('on','Phone',randomblob(32),1,1);
             INSERT INTO companion_listening_items
             VALUES ('on',date('now'),lower(hex(randomblob(16))),60000,1);",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::raw_sql(include_str!(
            "../../migrations/0028_phone_managed_rankings.sql"
        ))
        .execute(&pool)
        .await
        .unwrap();
        let rows = sqlx::query_as::<_, (bool, bool, bool, i64)>(
            "SELECT rankings_managed_by_phone,rankings_enabled,rankings_shared,
                (SELECT count(*) FROM companion_listening_items WHERE pairing=d.id)
             FROM companion_devices d ORDER BY rowid",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(
            rows,
            [
                (false, false, false, 0),
                (false, true, false, 0),
                (false, true, true, 1)
            ]
        );
    });
}

#[test]
fn phone_choice_requires_one_unambiguous_value_and_a_verified_pairing() {
    block_on(async {
        let (state, _) = fixture().await;
        let invite = state.invite("https://example.test").await.unwrap();
        let code = invite.uri.split_once('#').unwrap().1;
        let valid = crate::companion::tests::challenge(&state, code).await;
        for values in [
            &["yes"][..],
            &["false,true"],
            &["true", "false"],
            &["true", "true"],
            &[""],
        ] {
            let result =
                call_with_history(&state, code, "POST", "pair", valid.clone(), values).await;
            assert_eq!(result.0, StatusCode::BAD_REQUEST);
        }
        let mut invalid = valid.clone();
        invalid["userId"] = "f".repeat(32).into();
        for body in [invalid, valid] {
            assert_eq!(
                call_with_history(&state, code, "POST", "pair", body, &["true"])
                    .await
                    .0,
                DENIED
            );
        }
        assert!(state.status().await.unwrap().devices.is_empty());
    });
}

#[test]
fn phone_manages_history_after_either_pairing_choice_and_keeps_daily_totals() {
    block_on(async {
        for choice in [false, true] {
            let (state, playback) = fixture().await;
            let today = seed_listening(&state).await;
            let (token, id) = pair_with_choice(&state, Some(choice)).await;
            let reopened = Companion::new(
                state.library.clone(),
                state.jellyfin.clone(),
                playback.reader(),
            )
            .unwrap();
            let device = || async { reopened.status().await.unwrap().devices.pop().unwrap() };
            let daily = || sync(&reopened, &token, upload(&today, 85000));
            assert!(device().await.rankings_managed_by_phone);
            assert_eq!(device().await.rankings_enabled, choice);
            assert!(reopened.set_rankings(&id, !choice).await.is_err());
            let initial = daily().await.1;
            assert_eq!(initial["rankingsManagedByPhone"], true);
            assert_eq!(initial["rankingsEnabled"], true);
            assert_eq!(initial["rankingsShared"], false);

            let mut upload = report(&today);
            let mut invalid = upload.clone();
            invalid["items"][0]["date"] = "2026-02-29".into();
            assert_eq!(rankings(&reopened, &token, invalid).await.0, UNPLAYABLE);
            assert_eq!(device().await.rankings_enabled, choice);
            let mut wrong_device = upload.clone();
            wrong_device["deviceId"] = "f".repeat(32).into();
            assert_eq!(rankings(&reopened, &token, wrong_device).await.0, STALE);
            assert_eq!(device().await.rankings_enabled, choice);
            for on in [choice, !choice, true, false, false] {
                upload["enabled"] = on.into();
                upload["items"] = if on {
                    report(&today)["items"].clone()
                } else {
                    json!([])
                };
                let (status, response) = rankings(&reopened, &token, upload.clone()).await;
                assert_eq!(status, StatusCode::OK);
                assert_eq!(response["enabled"], on);
                assert_eq!(
                    response["devices"].as_array().unwrap().len(),
                    usize::from(on)
                );
                assert_eq!(device().await.rankings_enabled, on);
                let totals = daily().await.1;
                assert_eq!(totals["devices"], initial["devices"]);
                assert_eq!(totals["rankingsShared"], on);
                assert_eq!(totals["rankingsManagedByPhone"], true);
                let rows =
                    sqlx::query_scalar::<_, i64>("SELECT count(*) FROM companion_listening_items")
                        .fetch_one(&state.library.pool())
                        .await
                        .unwrap();
                assert_eq!(rows, i64::from(on));
            }
            reopened.revoke(&id).await.unwrap();
            assert_eq!(daily().await.0, StatusCode::UNAUTHORIZED);
        }
    });
}

#[test]
fn legacy_devices_must_both_agree_and_either_can_purge_without_unpairing() {
    block_on(async {
        let (state, _) = fixture().await;
        let today = seed_listening(&state).await;
        let (token, id) = pair(&state).await;
        let body = report(&today);
        let totals = || sync(&state, &token, upload(&today, 85000));
        assert_eq!(rankings(&state, &token, body.clone()).await.0, STALE);
        let initial = totals().await.1;
        assert!(initial.get("rankingsManagedByPhone").is_none());
        assert_eq!(initial["rankingsEnabled"], false);
        assert_eq!(initial["rankingsShared"], false);
        let disabled = json!({"enabled":false,"devices":[]});
        assert_eq!(
            call_with_history(
                &state,
                &token,
                "POST",
                "listening/rankings",
                body.clone(),
                &["true"]
            )
            .await
            .1,
            disabled
        );
        assert_eq!(rankings(&state, &token, body.clone()).await.1, disabled);
        let stored = || async {
            sqlx::query_scalar::<_, i64>("SELECT count(*) FROM companion_listening_items")
                .fetch_one(&state.library.pool())
                .await
                .unwrap()
        };
        assert_eq!(stored().await, 0);
        state.set_rankings(&id, true).await.unwrap();
        assert_eq!(totals().await.1["rankingsEnabled"], true);
        let (status, reply) = rankings(&state, &token, body.clone()).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            reply,
            json!({"enabled":true,"devices":[{"deviceId":initial["devices"][0]["deviceId"],"items":[
                {"date":today,"itemId":"a".repeat(32),"listenedMs":100000,"plays":1},
                {"date":today,"itemId":"b".repeat(32),"listenedMs":25000,"plays":0}
            ]}]})
        );
        assert_eq!(stored().await, 1);
        let active = totals().await.1;
        assert_eq!(active["rankingsShared"], true);
        assert_eq!(active["devices"], initial["devices"]);
        let mut stop = body.clone();
        stop["enabled"] = false.into();
        stop["items"] = json!([]);
        assert_eq!(rankings(&state, &token, stop).await.1, disabled);
        assert_eq!(stored().await, 0);
        let after = totals().await.1;
        assert_eq!(after["rankingsEnabled"], true);
        assert_eq!(after["rankingsShared"], false);
        rankings(&state, &token, body.clone()).await;
        state.set_rankings(&id, false).await.unwrap();
        assert_eq!(stored().await, 0);
        assert_eq!(rankings(&state, &token, body.clone()).await.1, disabled);
        state.set_rankings(&id, true).await.unwrap();
        rankings(&state, &token, body.clone()).await;
        state.revoke(&id).await.unwrap();
        assert_eq!(stored().await, 0);
        assert_eq!(
            rankings(&state, &token, body).await.0,
            StatusCode::UNAUTHORIZED
        );
    });
}

#[test]
fn consent_is_scoped_and_retries_merge_counts_and_time_independently() {
    block_on(async {
        let (state, _) = fixture().await;
        let today = seed_listening(&state).await;
        let (token, id) = pair(&state).await;
        let (peer, second) = pair(&state).await;
        for (phone, grant, device) in [(&token, &id, "e"), (&peer, &second, "d")] {
            let mut data = upload(&today, 80000);
            data["deviceId"] = device.repeat(32).into();
            assert_eq!(sync(&state, phone, data).await.0, StatusCode::OK);
            state.set_rankings(grant, true).await.unwrap();
        }
        let mut data = report(&today);
        assert_eq!(rankings(&state, &peer, data.clone()).await.0, STALE);
        for (plays, ms) in [(1, 0), (2, 80000), (3, 0), (2, 87000), (1, 60000)] {
            data["items"][0]["plays"] = plays.into();
            data["items"][0]["listenedMs"] = ms.into();
            data["partial"] = true.into();
            assert_eq!(
                rankings(&state, &token, data.clone()).await.0,
                StatusCode::OK
            );
        }
        let mut other = report(&today);
        other["deviceId"] = "d".repeat(32).into();
        other["items"] = json!([]);
        let result = rankings(&state, &peer, other.clone()).await.1;
        assert_eq!(result["partial"], true);
        assert_eq!(
            result["devices"][1],
            json!({"deviceId":"e".repeat(32),"items":[
               {"date":today,"itemId":"1".repeat(32),"plays":3,"listenedMs":87000}
            ]})
        );
        sqlx::query("UPDATE companion_devices SET transfer_account=? WHERE id=?")
            .bind("0".repeat(32))
            .bind(&id)
            .execute(&state.library.pool())
            .await
            .unwrap();
        assert!(state.set_rankings(&id, true).await.is_err());
        assert_eq!(
            rankings(&state, &peer, other).await.1["devices"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        assert_eq!(rankings(&state, &token, data).await.0, DENIED);
    });
}

#[test]
fn rankings_reject_wrong_accounts_invalid_dates_and_unbounded_or_identifying_data_atomically() {
    block_on(async {
        let (state, _) = fixture().await;
        let today = seed_listening(&state).await;
        let (token, id) = pair(&state).await;
        sync(&state, &token, upload(&today, 1)).await;
        state.set_rankings(&id, true).await.unwrap();
        let body = report(&today);
        for field in ["userId", "serverId"] {
            let mut bad = body.clone();
            bad[field] = "f".repeat(32).into();
            assert_eq!(rankings(&state, &token, bad).await, (DENIED, Value::Null));
        }
        for (key, value) in [
            ("title", json!("private")),
            ("date", json!("2026-02-29")),
            ("date", json!("9999-01-01")),
            ("itemId", json!("local")),
            ("itemId", json!("A".repeat(32))),
            ("plays", json!(-1)),
            ("plays", json!(10001)),
            ("listenedMs", json!(90000001)),
            ("listenedMs", json!(-1)),
        ] {
            let mut bad = body.clone();
            bad["items"][0][key] = value;
            assert_eq!(
                rankings(&state, &token, bad).await,
                (UNPLAYABLE, Value::Null)
            );
        }
        for count in [2, 10001] {
            let mut bad = body.clone();
            bad["items"] = Value::Array(vec![body["items"][0].clone(); count]);
            assert_eq!(rankings(&state, &token, bad).await.0, UNPLAYABLE);
        }
        assert_eq!(
            sync(&state, &token, upload(&today, 1)).await.1["rankingsShared"],
            false
        );
    });
}

#[test]
fn one_catalog_page_can_filter_combined_song_plays_without_fabricating_history() {
    block_on(async {
        let (mut state, _) = fixture().await;
        let today = seed_listening(&state).await;
        let (token, id) = pair(&state).await;
        state.set_rankings(&id, true).await.unwrap();
        let daily = sync(&state, &token, upload(&today, 60000)).await.1;
        let account = state.jellyfin.transfer_account().await.unwrap();
        let prefix = account.source_prefix();
        let library = state.library.clone();
        let ids = index_companion_tracks(&mut state.jellyfin, library.clone(), "a1", 2).await;
        index_companion_tracks(&mut state.jellyfin, library.clone(), "b2", 2).await;
        let mut data = report(&today);
        data["items"] = json!([
         {"date":today,"itemId":format!("{:032x}",0),"plays":2,"listenedMs":0},
         {"date":today,"itemId":format!("{:032x}",1),"plays":1,"listenedMs":60000},
         {"date":today,"itemId":"f".repeat(32),"plays":100,"listenedMs":10000}
        ]);
        let pool = library.pool();
        for (pos, ms, duration) in [(0, 7999, 16000), (1, 8000, 16000), (1, 30000, 220000)] {
            sqlx::query(
                "INSERT INTO play_history(track_id,catalog_source_id,title_snapshot,artist_snapshot,
                 album_snapshot,source_kind,ended_at,listened_ms,duration_ms,open_slot)
                 VALUES(?,?,'','','','context',datetime('now'),?,?,NULL)",
            )
            .bind(&ids[pos])
            .bind(format!("{prefix}a1"))
            .bind(ms)
            .bind(duration)
            .execute(&pool)
            .await
            .unwrap();
        }
        assert_eq!(rankings(&state, &token, data).await.0, StatusCode::OK);
        let day: i32 = today.replace('-', "").parse().unwrap();
        let read = || async {
            let query = serde_json::from_value(json!({
                "view":"tracks", "sourceIds":[format!("{prefix}a1"),format!("{prefix}b2")], "limit":100,
                "listen":{"kind":"overview","start":day,"end":day,"previousStart":day-1,"previousEnd":day-1}
            })).unwrap();
            serde_json::to_value(
                library
                    .grouped_catalog(&state.jellyfin, query)
                    .await
                    .unwrap(),
            )
            .unwrap()
        };
        let page = read().await;
        let stats = &page["overview"];
        let mac = daily["devices"][0]["deviceId"].as_str().unwrap();
        let phone = daily["devices"][1]["deviceId"].as_str().unwrap();
        assert_eq!(stats["phones"][0]["partial"], true);
        assert!(stats["phones"][0]["syncedAt"].as_i64().unwrap() > 0);
        for (key, total, index) in [("all", 5, 1), (mac, 2, 1), (phone, 3, 0)] {
            let scope = &stats["scopes"][key];
            assert_eq!(scope["plays"], total, "{key}");
            let start = scope["start"].as_u64().unwrap() as usize;
            let end = scope["end"].as_u64().unwrap() as usize;
            let song = (start..end)
                .find(|&n| stats["leaders"][n]["kind"] == "track")
                .unwrap();
            assert_eq!(page["items"][song]["track"]["id"], ids[index]);
        }
        assert_eq!(stats["days"][0]["plays"], 3);
        assert_eq!(stats["days"][0]["jellyfinMs"], 45999);
        state.set_rankings(&id, false).await.unwrap();
        let fresh = read().await;
        assert_eq!(fresh["overview"]["scopes"]["all"]["plays"], 2);
        assert!(fresh["overview"]["scopes"].get(phone).is_none());
    });
}

#[test]
fn large_histories_keep_recent_items_flag_truncation_and_expire_old_detail() {
    block_on(async {
        let (state, _) = fixture().await;
        let today = seed_listening(&state).await;
        let pool = state.library.pool();
        let (token, grant) = pair(&state).await;
        let (peer, other) = pair(&state).await;
        let mut other_totals = upload(&today, 1);
        other_totals["deviceId"] = "d".repeat(32).into();
        sync(&state, &peer, other_totals.clone()).await;
        sync(&state, &token, upload(&today, 1)).await;
        state.set_rankings(&grant, true).await.unwrap();
        state.set_rankings(&other, true).await.unwrap();

        let account = state.jellyfin.transfer_account().await.unwrap();
        sqlx::query(
            "WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i<10001)
             INSERT INTO play_history(track_id,catalog_source_id,title_snapshot,artist_snapshot,
               album_snapshot,source_kind,ended_at,listened_ms,open_slot)
             SELECT ?1||'_'||printf('%032x',i),?1,'','','','context',datetime('now'),30000,NULL FROM ids",
        )
        .bind(format!("{}a1", account.source_prefix()))
        .execute(&pool)
        .await
        .unwrap();
        let mut body = report(&today);
        body["deviceId"] = "d".repeat(32).into();
        let result = rankings(&state, &peer, body).await.1;
        assert_eq!(result["partial"], true);
        assert_eq!(
            result["devices"][0]["items"].as_array().unwrap().len(),
            10000
        );
        sqlx::query(
            "WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i<9999)
             INSERT INTO companion_listening_items
             SELECT ?,date('now','localtime','-1 day'),printf('%032x',i),90000000,10000 FROM ids",
        )
        .bind(&other)
        .execute(&pool)
        .await
        .unwrap();
        let reply = rankings(&state, &token, report(&today)).await.1;
        assert_eq!(reply["partial"], true);
        assert!(serde_json::to_vec(&reply).unwrap().len() < 2 * 1024 * 1024);
        let items = reply["devices"][1]["items"].as_array().unwrap();
        assert_eq!(items.len(), 9000);
        assert_eq!(items[0]["date"], today);

        sqlx::query("UPDATE companion_listening_items SET day='2000-01-01' WHERE pairing=?")
            .bind(&other)
            .execute(&pool)
            .await
            .unwrap();
        assert_eq!(sync(&state, &peer, other_totals).await.0, StatusCode::OK);
        assert_eq!(
            sqlx::query_scalar::<_, i64>(
                "SELECT count(*) FROM companion_listening_items WHERE pairing=?"
            )
            .bind(&other)
            .fetch_one(&pool)
            .await
            .unwrap(),
            0
        );
    });
}
