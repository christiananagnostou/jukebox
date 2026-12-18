//! A pairing is read-only until the Mac grants that phone control of one verified account.
use super::{now_playing::Playback, random_hex, Companion, UNAVAILABLE};
use crate::jellyfin::reporting::TransferAccount;
use axum::{
    extract::{DefaultBodyLimit, Path, State},
    http::{HeaderMap, StatusCode},
    routing::{get, post},
    Json, Router,
};
use serde::{Deserialize, Serialize};
use std::{
    sync::Arc,
    time::{Duration, Instant},
};
use tauri::Emitter;
use tokio::sync::{oneshot, Mutex};
use tokio_util::sync::CancellationToken;

type Result<T> = std::result::Result<T, StatusCode>;
const STALE: StatusCode = StatusCode::CONFLICT;
const DENIED: StatusCode = StatusCode::FORBIDDEN;
const UNPLAYABLE: StatusCode = StatusCode::UNPROCESSABLE_ENTITY;
const LIFETIME: Duration = Duration::from_secs(30);
const MAX_NEXT: usize = 99;

pub(super) fn routes() -> Router<Companion> {
    Router::new()
        .route("/api/v1/transfer/prepare", post(prepare))
        .route("/api/v1/transfer/commit", post(commit))
        .route("/api/v1/transfer/{id}", get(lookup).delete(cancel))
        .layer(DefaultBodyLimit::max(8192))
}

#[derive(sqlx::FromRow)]
pub(super) struct DeviceGrant {
    pub(super) id: String,
    transfer_account: Option<String>,
}

#[derive(Serialize)]
pub(super) struct Response {
    #[serde(flatten)]
    playback: Playback,
    #[serde(skip_serializing_if = "Option::is_none")]
    transfer: Option<Capability>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Capability {
    session_id: String,
    revision: u64,
    generation: u64,
    server_id: String,
    user_id: String,
}

#[derive(Clone, Copy, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
enum Direction {
    ToPhone,
    ToDesktop,
}

#[derive(Clone, Deserialize, PartialEq, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Source {
    Jellyfin {
        server_id: String,
        user_id: String,
        item_id: String,
    },
}

#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Prepare {
    request_id: String,
    direction: Direction,
    session_id: String,
    revision: u64,
    generation: u64,
    source: Source,
    entry_id: Option<String>,
    position_ms: Option<u64>,
    next_item_ids: Option<Vec<String>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Commit {
    request_id: String,
    position_ms: Option<u64>,
}

#[derive(Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
enum Phase {
    Prepared,
    Committed,
    Cancelled,
    Failed,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Receipt {
    request_id: String,
    direction: Direction,
    state: Phase,
    source: Source,
    position_ms: u64,
    next_item_ids: Vec<String>,
    has_more: bool,
}

struct Record {
    device: String,
    request: Prepare,
    receipt: Receipt,
    grant: CancellationToken,
    expires: Instant,
    track_ids: Vec<String>,
    duration_ms: u64,
    commit_position: Option<u64>,
}

impl Record {
    fn check(&self) -> Result<()> {
        if self.grant.is_cancelled() {
            return Err(DENIED);
        }
        if self.expires <= Instant::now() {
            return Err(StatusCode::GONE);
        }
        Ok(())
    }
}

#[derive(Clone, Serialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub(crate) enum AudioAction {
    Preload {
        track_id: String,
        position_ms: u64,
    },
    ReceiveTransfer {
        generation: u64,
        track_ids: Vec<String>,
        position_ms: u64,
        duration_ms: u64,
    },
    ReleaseTransfer {
        generation: u64,
        track_id: String,
    },
}

struct PendingAudio {
    device: String,
    ticket: String,
    action: Option<AudioAction>,
    reply: oneshot::Sender<Option<u64>>,
    cancelled: CancellationToken,
}

type Notify = Arc<dyn Fn(&str, &str) -> bool + Send + Sync>;

#[derive(Default, Clone)]
pub(super) struct Transfers {
    // One real audio output. Serialize the short transfer transactions, including
    // retries, without ever holding the playback machine lock over an await.
    records: Arc<Mutex<Vec<Record>>>,
    audio: Arc<Mutex<Option<PendingAudio>>>,
    notify: Option<Notify>,
}

impl Companion {
    pub(crate) fn with_renderer(mut self, app: tauri::AppHandle) -> Self {
        self.transfers.notify = Some(Arc::new(move |event, ticket| {
            app.emit_to(crate::MAIN_WINDOW, event, ticket).is_ok()
        }));
        self
    }

    async fn account(&self, device: &DeviceGrant) -> Result<TransferAccount> {
        let key = device.transfer_account.as_ref().ok_or(DENIED)?;
        self.jellyfin
            .transfer_account()
            .await
            .filter(|a| &a.key == key)
            .ok_or(DENIED)
    }

    pub(super) async fn snapshot(&self, device: DeviceGrant) -> Result<Response> {
        let stamp = self.playback.transfer_stamp();
        let playback = self.now_playing().await?;
        let mut transfer = None;
        if let Some((revision, generation, ref track)) = stamp {
            if let Ok(account) = self.account(&device).await {
                let allowed = match (&playback, track) {
                    (Playback::Stopped { .. }, None) => true,
                    (Playback::Active(_), Some(id)) => account.item_id(id).is_some(),
                    _ => false,
                };
                if allowed
                    && self.transfers.notify.is_some()
                    && self.playback.transfer_stamp() == stamp
                {
                    transfer = Some(Capability {
                        session_id: self.session_id.clone(),
                        revision,
                        generation,
                        server_id: account.server_id,
                        user_id: account.user_id,
                    });
                }
            }
        }
        Ok(Response { playback, transfer })
    }

    pub(crate) async fn revoke_transfers(&self) -> std::result::Result<(), &'static str> {
        self.library
            .ensure_initialized()
            .await
            .map_err(|_| UNAVAILABLE)?;
        sqlx::query(
            "UPDATE companion_devices SET transfer_account=NULL WHERE transfer_account IS NOT NULL",
        )
        .execute(&self.library.pool())
        .await
        .map_err(|_| UNAVAILABLE)?;
        self.transfers.invalidate(None).await;
        Ok(())
    }

    async fn set_control(&self, id: &str, enabled: bool) -> std::result::Result<(), &'static str> {
        self.library
            .ensure_initialized()
            .await
            .map_err(|_| UNAVAILABLE)?;
        let key = if enabled {
            Some(
                self.jellyfin
                    .transfer_account()
                    .await
                    .ok_or("Enable sharing for a verified Jellyfin account first.")?
                    .key,
            )
        } else {
            None
        };
        let result = sqlx::query("UPDATE companion_devices SET transfer_account=? WHERE id=?")
            .bind(key)
            .bind(id)
            .execute(&self.library.pool())
            .await
            .map_err(|_| UNAVAILABLE)?;
        if result.rows_affected() != 1 {
            return Err(UNAVAILABLE);
        }
        if !enabled {
            self.transfers.invalidate(Some(id)).await;
        }
        Ok(())
    }

    async fn validate(&self, request: &Prepare, account: &TransferAccount) -> Result<()> {
        let Source::Jellyfin {
            server_id, user_id, ..
        } = &request.source;
        if *server_id != account.server_id
            || *user_id != account.user_id
            || account.grant.is_cancelled()
        {
            return Err(DENIED);
        }
        let (revision, generation, track) = self.playback.transfer_stamp().ok_or(STALE)?;
        if request.session_id != self.session_id
            || request.revision != revision
            || request.generation != generation
        {
            return Err(STALE);
        }
        if let Some(id) = track {
            if account.item_id(&id).is_none() || self.jellyfin.shared_track(&id).await.is_none() {
                return Err(DENIED);
            }
            if self.playback.transfer_stamp().map(|s| s.1) != Some(generation) {
                return Err(STALE);
            }
        }
        Ok(())
    }

    async fn stage(
        &self,
        device: String,
        account: &TransferAccount,
        request: Prepare,
    ) -> Result<Record> {
        self.validate(&request, account).await?;
        let Source::Jellyfin { item_id, .. } = &request.source;
        let mut receipt = Receipt {
            request_id: request.request_id.clone(),
            direction: request.direction,
            state: Phase::Prepared,
            source: request.source.clone(),
            position_ms: 0,
            next_item_ids: vec![],
            has_more: false,
        };
        let (track_ids, duration_ms) = match request.direction {
            Direction::ToPhone => {
                if request.position_ms.is_some() || request.next_item_ids.is_some() {
                    return Err(UNPLAYABLE);
                }
                let preview = self
                    .playback
                    .preview_limit(&self.session_id, MAX_NEXT + 2)
                    .ok_or(STALE)?;
                let (occurrence, current) = &preview.entries[0];
                if request.entry_id.as_ref() != Some(occurrence)
                    || account.item_id(current) != Some(item_id)
                {
                    return Err(STALE);
                }
                receipt.position_ms = preview.position_ms;
                if preview.duration_ms <= preview.position_ms {
                    return Err(UNPLAYABLE);
                }
                for (_, id) in &preview.entries[1..] {
                    if receipt.next_item_ids.len() == MAX_NEXT {
                        receipt.has_more = true;
                        break;
                    }
                    let Some(raw) = account.item_id(id) else {
                        receipt.has_more = true;
                        break;
                    };
                    if self.jellyfin.shared_track(id).await.is_none() {
                        receipt.has_more = true;
                        break;
                    }
                    receipt.next_item_ids.push(raw.to_owned());
                }
                (vec![current.clone()], preview.duration_ms)
            }
            Direction::ToDesktop => {
                if request.entry_id.is_some() {
                    return Err(UNPLAYABLE);
                }
                let next = request.next_item_ids.as_ref().ok_or(UNPLAYABLE)?;
                if next.len() > MAX_NEXT {
                    return Err(UNPLAYABLE);
                }
                let raw: Vec<_> = std::iter::once(item_id)
                    .chain(next)
                    .map(String::as_str)
                    .collect();
                if raw
                    .iter()
                    .any(|id| !crate::music_source::valid_provider_id(id))
                {
                    return Err(UNPLAYABLE);
                }
                let position_ms = request.position_ms.ok_or(UNPLAYABLE)?;
                let (tracks, duration) = tokio::select! {
                    _ = account.grant.cancelled() => return Err(DENIED),
                    result = tokio::time::timeout(Duration::from_secs(8), account.resolve(&raw)) => result.ok().flatten().ok_or(UNPLAYABLE)?,
                };
                if position_ms >= duration {
                    return Err(UNPLAYABLE);
                }
                self.validate(&request, account).await?;
                self.transfers
                    .render(
                        &device,
                        &account.grant,
                        AudioAction::Preload {
                            track_id: tracks[0].clone(),
                            position_ms,
                        },
                    )
                    .await?;
                receipt.next_item_ids.clone_from(next);
                receipt.position_ms = position_ms;
                (tracks, duration)
            }
        };
        self.validate(&request, account).await?;
        Ok(Record {
            device,
            request,
            receipt,
            track_ids,
            duration_ms,
            expires: Instant::now() + LIFETIME,
            grant: account.grant.clone(),
            commit_position: None,
        })
    }
}

impl Transfers {
    pub(super) async fn invalidate(&self, id: Option<&str>) {
        if let Some(pending) = self
            .audio
            .lock()
            .await
            .as_ref()
            .filter(|p| id.is_none_or(|d| d == p.device))
        {
            pending.cancelled.cancel();
        }
        self.records
            .lock()
            .await
            .retain(|r| id.is_some_and(|d| d != r.device));
    }

    async fn render(
        &self,
        device: &str,
        grant: &CancellationToken,
        action: AudioAction,
    ) -> Result<u64> {
        let notify = self.notify.as_ref().ok_or(UNPLAYABLE)?;
        let ticket = random_hex::<16>().map_err(|_| UNPLAYABLE)?;
        let (reply, wait) = oneshot::channel();
        let cancelled = grant.child_token();
        *self.audio.lock().await = Some(PendingAudio {
            device: device.into(),
            ticket: ticket.clone(),
            action: Some(action),
            reply,
            cancelled: cancelled.clone(),
        });
        let result = if notify("companion://audio", &ticket) {
            tokio::select! {
                biased;
                _=cancelled.cancelled()=>Err(DENIED),
                answer=tokio::time::timeout(Duration::from_secs(12),wait)=>answer.ok().and_then(|v|v.ok()).flatten().ok_or(UNPLAYABLE),
            }
        } else {
            Err(UNPLAYABLE)
        };
        self.audio.lock().await.take();
        if result.is_err() {
            notify("companion://cancel", &ticket);
        }
        result
    }

    async fn take(
        &self,
        ticket: &str,
        playback: &crate::playback::PlaybackReader,
    ) -> Option<AudioAction> {
        let action = self
            .audio
            .lock()
            .await
            .as_mut()
            .filter(|p| p.ticket == ticket && !p.cancelled.is_cancelled() && !p.reply.is_closed())?
            .action
            .take()?;
        // A local command may have won while the ticket waited in the WebView.
        // Reject it before the renderer can pause a newer selection.
        match &action {
            AudioAction::Preload { .. } => Some(action),
            AudioAction::ReceiveTransfer { generation, .. }
            | AudioAction::ReleaseTransfer { generation, .. } => {
                (playback.transfer_stamp()?.1 == *generation).then_some(action)
            }
        }
    }

    async fn finish(&self, ticket: &str, position_ms: Option<u64>) {
        let mut audio = self.audio.lock().await;
        if let Some(pending) = audio.take_if(|p| p.ticket == ticket && p.action.is_none()) {
            let _ = pending.reply.send(position_ms);
        }
    }
}

fn valid_request_id(id: &str) -> bool {
    id.len() == 36
        && id.bytes().enumerate().all(|(i, b)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                b == b'-'
            } else {
                b.is_ascii_hexdigit() && !b.is_ascii_uppercase()
            }
        })
}

async fn prepare(
    State(state): State<Companion>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Result<Json<Receipt>> {
    let device = state.authorize(&headers).await?;
    let account = state.account(&device).await?;
    let request: Prepare = serde_json::from_slice(&body).map_err(|_| UNPLAYABLE)?;
    if !valid_request_id(&request.request_id) {
        return Err(UNPLAYABLE);
    }
    let mut records = state.transfers.records.lock().await;
    if let Some(prior) = records
        .iter()
        .find(|r| r.device == device.id && r.request.request_id == request.request_id)
    {
        prior.check()?;
        if prior.request != request {
            return Err(STALE);
        }
        return Ok(Json(prior.receipt.clone()));
    }
    records.retain(|r| r.expires > Instant::now() && !r.grant.is_cancelled());
    if records.len() >= 64 {
        return Err(StatusCode::TOO_MANY_REQUESTS);
    }
    let record = state.stage(device.id, &account, request).await?;
    state.account(&state.authorize(&headers).await?).await?;
    let response = record.receipt.clone();
    records.push(record);
    Ok(Json(response))
}

fn find<'a>(records: &'a mut [Record], device: &str, id: &str) -> Result<&'a mut Record> {
    let record = records
        .iter_mut()
        .find(|r| r.device == device && r.request.request_id == id)
        .ok_or(StatusCode::NOT_FOUND)?;
    record.check()?;
    Ok(record)
}

async fn lookup(
    State(state): State<Companion>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Receipt>> {
    let device = state.authorize(&headers).await?;
    let mut records = state.transfers.records.lock().await;
    state.account(&device).await?;
    let record = find(&mut records, &device.id, &id)?;
    Ok(Json(record.receipt.clone()))
}

async fn cancel(
    State(state): State<Companion>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<StatusCode> {
    let device = state.authorize(&headers).await?;
    state.account(&device).await?;
    let mut records = state.transfers.records.lock().await;
    let record = find(&mut records, &device.id, &id)?;
    if record.receipt.state == Phase::Committed {
        return Err(STALE);
    }
    if record.receipt.state == Phase::Prepared {
        record.receipt.state = Phase::Cancelled;
    }
    Ok(StatusCode::NO_CONTENT)
}

async fn commit(
    State(state): State<Companion>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Result<Json<Receipt>> {
    let device = state.authorize(&headers).await?;
    state.account(&device).await?;
    let request: Commit = serde_json::from_slice(&body).map_err(|_| UNPLAYABLE)?;
    // A lost HTTP response must not cancel the audio operation or let it run twice.
    tokio::spawn(async move {
        let mut records = state.transfers.records.lock().await;
        let account = state.account(&state.authorize(&headers).await?).await?;
        let record = find(&mut records, &device.id, &request.request_id)?;
        if record.receipt.state != Phase::Prepared {
            if record.commit_position != request.position_ms
                || record.receipt.state == Phase::Cancelled
            {
                return Err(STALE);
            }
            return Ok(Json(record.receipt.clone()));
        }
        state.validate(&record.request, &account).await?;
        let generation = record.request.generation;
        let action = match (record.receipt.direction, request.position_ms) {
            (Direction::ToPhone, None) => AudioAction::ReleaseTransfer {
                generation,
                track_id: record.track_ids[0].clone(),
            },
            (Direction::ToDesktop, Some(position_ms)) if position_ms < record.duration_ms => {
                AudioAction::ReceiveTransfer {
                    generation,
                    track_ids: record.track_ids.clone(),
                    position_ms,
                    duration_ms: record.duration_ms,
                }
            }
            _ => return Err(UNPLAYABLE),
        };
        record.commit_position = request.position_ms;
        record.receipt.state = Phase::Failed;
        if let Ok(position) = state
            .transfers
            .render(&device.id, &record.grant, action)
            .await
        {
            if position < record.duration_ms {
                record.receipt.state = Phase::Committed;
                record.receipt.position_ms = position;
            }
        }
        record.expires = Instant::now() + LIFETIME;
        record.check()?;
        Ok(Json(record.receipt.clone()))
    })
    .await
    .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?
}

#[tauri::command]
pub(crate) async fn set_companion_transfers(
    state: tauri::State<'_, Companion>,
    id: String,
    enabled: bool,
) -> std::result::Result<(), &'static str> {
    state.set_control(&id, enabled).await
}
#[tauri::command]
pub(crate) async fn take_companion_audio(
    state: tauri::State<'_, Companion>,
    ticket: String,
) -> std::result::Result<Option<AudioAction>, ()> {
    Ok(state.transfers.take(&ticket, &state.playback).await)
}
#[tauri::command]
pub(crate) async fn finish_companion_audio(
    state: tauri::State<'_, Companion>,
    ticket: String,
    position_ms: Option<u64>,
) -> std::result::Result<(), ()> {
    state.transfers.finish(&ticket, position_ms).await;
    Ok(())
}

#[cfg(test)]
#[path = "transfer_tests.rs"]
mod tests;
