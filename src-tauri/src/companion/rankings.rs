//! Only opted-in pairings exchange daily item totals. Names and playable
//! selections always come from the receiving device's own Jellyfin catalog.
use super::listening::{
    expire_items, is_id, validate_identity, validated_rows, INVALID, UNAVAILABLE,
};
use super::Companion;
use crate::jellyfin::TransferAccount;
use axum::{
    body::Bytes,
    extract::{DefaultBodyLimit, State},
    http::{HeaderMap, StatusCode},
    routing::post,
    Json, Router,
};
use futures_util::TryStreamExt;
use serde::{Deserialize, Serialize};
use sqlx::SqliteConnection;
use std::collections::HashSet;

const MAX_ITEMS: usize = 10_000;
const MAX_BYTES: usize = 2 * 1024 * 1024;
// Fixed-width IDs and bounded numbers keep each JSON entry under 110 bytes.
const RESPONSE_ITEMS: usize = 19_000;

pub(super) fn routes() -> Router<Companion> {
    Router::new()
        .route("/api/v1/listening/rankings", post(sync))
        .layer(DefaultBodyLimit::max(MAX_BYTES))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Upload {
    server_id: String,
    user_id: String,
    device_id: String,
    enabled: bool,
    #[serde(default)]
    partial: bool,
    items: Vec<Item>,
}

#[derive(Serialize, Deserialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Item {
    date: String,
    item_id: String,
    listened_ms: i64,
    plays: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Device {
    device_id: String,
    items: Vec<Item>,
}

#[derive(Serialize)]
struct Snapshot {
    enabled: bool,
    devices: Vec<Device>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    partial: bool,
}

impl Companion {
    pub(super) async fn set_rankings(&self, id: &str, enabled: bool) -> Result<(), &'static str> {
        self.library
            .ensure_initialized()
            .await
            .map_err(|_| super::UNAVAILABLE)?;
        let account = self
            .jellyfin
            .transfer_account()
            .await
            .ok_or(super::UNAVAILABLE)?;
        let changed = sqlx::query(
            "UPDATE companion_devices SET rankings_enabled=?1,
             rankings_shared=rankings_shared AND ?1, rankings_partial=rankings_partial AND ?1
             WHERE id=?2 AND transfer_account=?3 AND NOT rankings_managed_by_phone",
        )
        .bind(enabled)
        .bind(id)
        .bind(&account.key)
        .execute(&self.library.pool())
        .await
        .map_err(|_| super::UNAVAILABLE)?;
        if changed.rows_affected() != 1 {
            return Err(super::UNAVAILABLE);
        }
        self.changed();
        self.listening_changed();
        Ok(())
    }
}

impl Upload {
    fn validate(&self, account: &TransferAccount) -> Result<(), StatusCode> {
        validate_identity(account, &self.server_id, &self.user_id, &self.device_id)?;
        if self.items.len() > MAX_ITEMS
            || (!self.enabled && (!self.items.is_empty() || self.partial))
        {
            return Err(INVALID);
        }
        let mut keys = HashSet::with_capacity(self.items.len());
        for item in &self.items {
            if !is_id(&item.item_id)
                || item.date.len() != 10
                || !item.date.is_ascii()
                || !(0..=90_000_000).contains(&item.listened_ms)
                || !(0..=10_000).contains(&item.plays)
                || item.listened_ms + item.plays == 0
                || !keys.insert((&item.date, &item.item_id))
            {
                return Err(INVALID);
            }
        }
        Ok(())
    }
}

async fn merge(
    db: &mut SqliteConnection,
    pairing: &str,
    upload: &Upload,
) -> Result<bool, StatusCode> {
    let rows = validated_rows(db, &upload.items).await?;
    let expired = expire_items(db, pairing).await?;
    let upserted = sqlx::query(
        "INSERT INTO companion_listening_items(pairing,day,item_id,listened_ms,plays)
         SELECT ?,value->>'date',value->>'itemId',value->>'listenedMs',value->>'plays'
         FROM json_each(?) WHERE value->>'date' >= date('now','localtime','-364 days')
         ON CONFLICT(pairing,day,item_id) DO UPDATE SET
          listened_ms=max(listened_ms,excluded.listened_ms), plays=max(plays,excluded.plays)
         WHERE excluded.listened_ms>listened_ms OR excluded.plays>plays",
    )
    .bind(pairing)
    .bind(rows)
    .execute(&mut *db)
    .await
    .map_err(|_| UNAVAILABLE)?;
    let pruned = sqlx::query(
        "DELETE FROM companion_listening_items WHERE pairing=?1 AND
         (day,item_id) IN (
            SELECT day,item_id FROM companion_listening_items WHERE pairing=?1
            ORDER BY day DESC,item_id ASC LIMIT -1 OFFSET ?2)",
    )
    .bind(pairing)
    .bind(MAX_ITEMS as i64)
    .execute(&mut *db)
    .await
    .map_err(|_| UNAVAILABLE)?;
    let partial = upload.partial || pruned.rows_affected() > 0;
    let status = sqlx::query(
        "UPDATE companion_devices SET rankings_shared=1,rankings_partial=?1
         WHERE id=?2 AND (rankings_shared=0 OR rankings_partial<>?1)",
    )
    .bind(partial)
    .bind(pairing)
    .execute(db)
    .await
    .map_err(|_| UNAVAILABLE)?;
    Ok(expired || upserted.rows_affected() + pruned.rows_affected() + status.rows_affected() > 0)
}

async fn snapshot(
    db: &mut SqliteConnection,
    account: &TransferAccount,
    sender: &str,
) -> sqlx::Result<Snapshot> {
    let mut devices = vec![Device {
        device_id: account.listening_id(),
        items: Vec::new(),
    }];
    let peers = sqlx::query_as::<_, (String, bool)>(
        "SELECT listening_id,rankings_partial FROM companion_devices
         WHERE transfer_account=? AND id<>? AND rankings_enabled AND rankings_shared
           AND listening_id IS NOT NULL ORDER BY rowid",
    )
    .bind(&account.key)
    .bind(sender)
    .fetch_all(&mut *db)
    .await?;
    let mut partial = false;
    for (device_id, limited) in peers {
        partial |= limited;
        devices.push(Device {
            device_id,
            items: Vec::new(),
        });
    }
    // Read one extra row at each limit so truncated histories are never presented as complete.
    let mut rows = sqlx::query_as::<_, (String, String, String, i64, i64)>(
        "WITH history AS (
           SELECT date(started_at,'localtime') AS day,
                  substr(collection_track_id,length(collection_source_id)+2) AS item,
                  listened_ms, qualified
           FROM listening_plays WHERE collection_source_id GLOB ?
            AND substr(collection_track_id,1,length(collection_source_id)+1)=collection_source_id||'_'
         ), desktop AS (
           SELECT day,item,min(sum(listened_ms),90000000) AS ms,min(sum(qualified),10000) AS plays
           FROM history WHERE day BETWEEN date('now','localtime','-364 days') AND date('now','localtime')
             AND length(item)=32 AND item NOT GLOB '*[^a-f0-9]*'
           GROUP BY day,item ORDER BY day DESC,item LIMIT ?
         )
         SELECT ? AS device,day,item,ms,plays FROM desktop
         UNION ALL
         SELECT d.listening_id,t.day,t.item_id,t.listened_ms,t.plays
         FROM companion_listening_items t JOIN companion_devices d ON t.pairing=d.id
         WHERE d.transfer_account=? AND d.id<>? AND d.rankings_enabled AND d.rankings_shared
           AND t.day>=date('now','localtime','-364 days')
         ORDER BY day DESC,item,device LIMIT ?",
    )
    .bind(format!("{}*", account.source_prefix()))
    .bind(MAX_ITEMS as i64 + 1)
    .bind(devices[0].device_id.clone())
    .bind(&account.key)
    .bind(sender)
    .bind(RESPONSE_ITEMS as i64 + 1)
    .fetch(db);
    let mut remaining = RESPONSE_ITEMS;
    while let Some((id, date, item_id, listened_ms, plays)) = rows.try_next().await? {
        let Some(device) = devices.iter_mut().find(|d| d.device_id == id) else {
            continue;
        };
        if remaining == 0 || device.items.len() == MAX_ITEMS {
            partial = true;
            continue;
        }
        device.items.push(Item {
            date,
            item_id,
            listened_ms,
            plays,
        });
        remaining -= 1;
    }
    Ok(Snapshot {
        enabled: true,
        devices,
        partial,
    })
}

async fn sync(
    State(state): State<Companion>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<Snapshot>, StatusCode> {
    let (grant, account) = state.authorized_account(&headers).await?;
    let upload: Upload = serde_json::from_slice(&body).map_err(|_| INVALID)?;
    upload.validate(&account)?;
    let mut db = state
        .library
        .pool()
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(|_| UNAVAILABLE)?;
    let (id, enabled, shared, managed): (Option<String>, bool, bool, bool) = sqlx::query_as(
        "SELECT listening_id,rankings_enabled,rankings_shared,rankings_managed_by_phone FROM companion_devices
         WHERE id=? AND transfer_account=?",
    )
    .bind(&grant.id)
    .bind(&account.key)
    .fetch_optional(&mut *db)
    .await
    .map_err(|_| UNAVAILABLE)?
    .ok_or(StatusCode::UNAUTHORIZED)?;
    if id.as_deref() != Some(&upload.device_id) {
        return Err(StatusCode::CONFLICT);
    }
    let choice_changed = managed && enabled != upload.enabled;
    if choice_changed {
        sqlx::query("UPDATE companion_devices SET rankings_enabled=? WHERE id=?")
            .bind(upload.enabled)
            .bind(&grant.id)
            .execute(&mut *db)
            .await
            .map_err(|_| UNAVAILABLE)?;
    }
    let (changed, reply) = if (managed || enabled) && upload.enabled {
        let changed = merge(&mut db, &grant.id, &upload).await?;
        (
            changed,
            snapshot(&mut db, &account, &grant.id)
                .await
                .map_err(|_| UNAVAILABLE)?,
        )
    } else {
        if shared {
            sqlx::query(
                "UPDATE companion_devices SET rankings_shared=0,rankings_partial=0 WHERE id=?",
            )
            .bind(&grant.id)
            .execute(&mut *db)
            .await
            .map_err(|_| UNAVAILABLE)?;
        }
        (
            shared,
            Snapshot {
                enabled: false,
                devices: Vec::new(),
                partial: false,
            },
        )
    };
    if account.grant.is_cancelled() {
        return Err(StatusCode::FORBIDDEN);
    }
    db.commit().await.map_err(|_| UNAVAILABLE)?;
    if choice_changed {
        state.changed();
    }
    if changed || choice_changed {
        state.listening_changed();
    }
    Ok(Json(reply))
}
