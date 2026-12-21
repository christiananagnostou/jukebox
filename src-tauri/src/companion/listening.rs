use super::Companion;
use crate::jellyfin::TransferAccount;
use axum::{
    body::Bytes,
    extract::{DefaultBodyLimit, State},
    http::{HeaderMap, StatusCode},
    routing::post,
    Json, Router,
};
use serde::{Deserialize, Serialize};
use sqlx::SqliteConnection;
use std::collections::HashSet;

type Result<T> = std::result::Result<T, StatusCode>;
pub(super) const INVALID: StatusCode = StatusCode::UNPROCESSABLE_ENTITY;
pub(super) const UNAVAILABLE: StatusCode = StatusCode::SERVICE_UNAVAILABLE;

pub(super) fn routes() -> Router<Companion> {
    Router::new()
        .route("/api/v1/listening/sync", post(sync))
        .layer(DefaultBodyLimit::max(32 * 1024))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Upload {
    server_id: String,
    user_id: String,
    device_id: String,
    days: Vec<Day>,
}

#[derive(Deserialize, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Day {
    date: String,
    listened_ms: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ListeningDevice {
    pub(crate) device_id: String,
    name: String,
    kind: &'static str,
    days: Vec<Day>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Snapshot {
    devices: Vec<ListeningDevice>,
    rankings_enabled: bool,
    rankings_shared: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    rankings_managed_by_phone: bool,
}

pub(super) fn is_id(value: &str) -> bool {
    value.len() == 32
        && value
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

pub(super) fn validate_identity(
    account: &TransferAccount,
    server: &str,
    user: &str,
    device: &str,
) -> Result<()> {
    if server != account.server_id || user != account.user_id {
        return Err(StatusCode::FORBIDDEN);
    }
    if !is_id(device) {
        return Err(INVALID);
    }
    if device == account.listening_id() {
        return Err(StatusCode::CONFLICT);
    }
    Ok(())
}

impl Upload {
    fn validate(&self, account: &TransferAccount) -> Result<()> {
        validate_identity(account, &self.server_id, &self.user_id, &self.device_id)?;
        if self.days.len() > 366 {
            return Err(INVALID);
        }
        let mut dates = HashSet::new();
        for day in &self.days {
            if day.date.len() != 10
                || !day.date.is_ascii()
                || !dates.insert(&day.date)
                || !(0..=90_000_000).contains(&day.listened_ms)
            {
                return Err(INVALID);
            }
        }
        Ok(())
    }
}

// Called inside the same SQLite transaction as the grant check. A phone may
// publish only its own counter, never a total it received from another device.
async fn merge(
    db: &mut SqliteConnection,
    binding: &str,
    pairing: &str,
    upload: &Upload,
) -> Result<bool> {
    let assigned = sqlx::query_scalar::<_, Option<String>>(
        "SELECT listening_id FROM companion_devices WHERE id=? AND transfer_account=?",
    )
    .bind(pairing)
    .bind(binding)
    .fetch_optional(&mut *db)
    .await
    .map_err(|_| UNAVAILABLE)?
    .ok_or(StatusCode::UNAUTHORIZED)?;
    if let Some(id) = &assigned {
        if id != &upload.device_id {
            return Err(StatusCode::CONFLICT);
        }
    } else {
        let changed = sqlx::query(
            "UPDATE OR IGNORE companion_devices SET listening_id=?1
             WHERE id=?2 AND transfer_account=?3 AND
             (SELECT count(*) FROM companion_devices
              WHERE transfer_account=?3 AND listening_id IS NOT NULL) < 7",
        )
        .bind(&upload.device_id)
        .bind(pairing)
        .bind(binding)
        .execute(&mut *db)
        .await
        .map_err(|_| UNAVAILABLE)?;
        if changed.rows_affected() != 1 {
            return Err(StatusCode::CONFLICT);
        }
    }
    let days = validated_rows(db, &upload.days).await?;
    let expired = expire_items(db, pairing).await?;
    let deleted = sqlx::query(
        "DELETE FROM companion_listening_days WHERE pairing=? AND day < date('now','localtime','-364 days')",
    )
    .bind(pairing)
    .execute(&mut *db)
    .await
    .map_err(|_| UNAVAILABLE)?;
    let added = sqlx::query(
        "INSERT INTO companion_listening_days(pairing,day,listened_ms)
         SELECT ?, value->>'date', value->>'listenedMs' FROM json_each(?)
         WHERE value->>'date' >= date('now','localtime','-364 days') AND value->>'listenedMs' > 0
         ON CONFLICT(pairing,day) DO UPDATE SET listened_ms=excluded.listened_ms
         WHERE excluded.listened_ms > companion_listening_days.listened_ms",
    )
    .bind(pairing)
    .bind(days)
    .execute(db)
    .await
    .map_err(|_| UNAVAILABLE)?;
    Ok(assigned.is_none() || added.rows_affected() > 0 || deleted.rows_affected() > 0 || expired)
}

pub(super) async fn expire_items(db: &mut SqliteConnection, pairing: &str) -> Result<bool> {
    let removed = sqlx::query(
        "DELETE FROM companion_listening_items WHERE pairing=? AND day<date('now','localtime','-364 days')",
    )
    .bind(pairing)
    .execute(db)
    .await
    .map_err(|_| UNAVAILABLE)?;
    Ok(removed.rows_affected() > 0)
}

pub(super) async fn validated_rows(
    db: &mut SqliteConnection,
    rows: &[impl Serialize],
) -> Result<String> {
    let rows = serde_json::to_string(rows).map_err(|_| INVALID)?;
    // Round-trip dates through SQLite to reject impossible month/day pairs.
    let invalid = sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS (SELECT 1 FROM (SELECT value->>'date' AS d FROM json_each(?))
            WHERE d NOT GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
               OR date(d,'+0 days') IS NOT d OR d > date('now','localtime','+1 day'))",
    )
    .bind(&rows)
    .fetch_one(db)
    .await
    .map_err(|_| UNAVAILABLE)?;
    if invalid {
        return Err(INVALID);
    }
    Ok(rows)
}

// The native chart and the paired response read one authoritative snapshot.
// No peer rows are ever inserted into play_history or used as replayable tracks.
pub(crate) async fn devices(
    db: &mut SqliteConnection,
    account: &TransferAccount,
) -> sqlx::Result<Vec<ListeningDevice>> {
    let phones = sqlx::query_as::<_, (String, String, Option<String>, Option<i64>)>(
        "SELECT d.listening_id,d.name,t.day,t.listened_ms FROM companion_devices d
         LEFT JOIN companion_listening_days t ON t.pairing=d.id
           AND t.day BETWEEN date('now','localtime','-364 days') AND date('now','localtime','+1 day')
         WHERE d.transfer_account=? AND d.listening_id IS NOT NULL ORDER BY d.rowid,t.day",
    )
    .bind(&account.key)
    .fetch_all(&mut *db)
    .await?;
    if phones.is_empty() {
        return Ok(Vec::new());
    }
    let days = sqlx::query_as::<_, Day>(
        "SELECT date(started_at,'localtime') AS date, min(sum(listened_ms),90000000) AS listened_ms
         FROM source_play_history WHERE collection_source_id GLOB ? AND listened_ms > 0
           AND date(started_at,'localtime') BETWEEN date('now','localtime','-364 days') AND date('now','localtime')
         GROUP BY 1 ORDER BY 1",
    )
    .bind(format!("{}*", account.source_prefix()))
    .fetch_all(db)
    .await?;
    let mut result = vec![ListeningDevice {
        device_id: account.listening_id(),
        name: if cfg!(target_os = "macos") {
            "Mac"
        } else {
            "Desktop"
        }
        .into(),
        kind: "desktop",
        days,
    }];
    for (device_id, name, date, ms) in phones {
        if result.last().is_none_or(|d| d.device_id != device_id) {
            result.push(ListeningDevice {
                device_id,
                name,
                kind: "phone",
                days: vec![],
            });
        }
        if let (Some(phone), Some(date), Some(listened_ms)) = (result.last_mut(), date, ms) {
            phone.days.push(Day { date, listened_ms });
        }
    }
    Ok(result)
}

async fn sync(
    State(state): State<Companion>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<Snapshot>> {
    let (grant, account) = state.authorized_account(&headers).await?;
    let upload: Upload = serde_json::from_slice(&body).map_err(|_| INVALID)?;
    upload.validate(&account)?;
    let mut db = state
        .library
        .pool()
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(|_| UNAVAILABLE)?;
    let changed = merge(&mut db, &account.key, &grant.id, &upload).await?;
    let (enabled, rankings_shared, rankings_managed_by_phone): (bool, bool, bool) = sqlx::query_as(
        "SELECT rankings_enabled,rankings_shared,rankings_managed_by_phone
         FROM companion_devices WHERE id=?",
    )
    .bind(&grant.id)
    .fetch_one(&mut *db)
    .await
    .map_err(|_| UNAVAILABLE)?;
    let stamp = sqlx::query(
        "UPDATE companion_devices SET listening_synced_at=unixepoch()
         WHERE id=? AND (listening_synced_at IS NULL OR abs(unixepoch()-listening_synced_at)>=60)",
    )
    .bind(&grant.id)
    .execute(&mut *db)
    .await
    .map_err(|_| UNAVAILABLE)?;
    let devices = devices(&mut db, &account).await.map_err(|_| UNAVAILABLE)?;
    if account.grant.is_cancelled() {
        return Err(StatusCode::FORBIDDEN);
    }
    db.commit().await.map_err(|_| UNAVAILABLE)?;
    if changed || stamp.rows_affected() > 0 {
        state.listening_changed();
    }
    Ok(Json(Snapshot {
        devices,
        // The wire flag grants permission to upload. Shared means a snapshot arrived.
        rankings_enabled: enabled || rankings_managed_by_phone,
        rankings_shared,
        rankings_managed_by_phone,
    }))
}
