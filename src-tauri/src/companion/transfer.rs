//! Playback and queue handoffs are scoped to one pairing and one verified sign-in.
#[path = "commands.rs"]
mod commands;
#[path = "devices.rs"]
pub(crate) mod devices;
use super::{now_playing::Playback, random_hex, Companion, UNAVAILABLE};
use crate::{jellyfin::TransferAccount, playback::TransferStamp};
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
    #[serde(skip_serializing_if = "Option::is_none")]
    controls: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    output: Option<devices::Output>,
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
    #[serde(default)]
    paused: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Commit {
    request_id: String,
    position_ms: Option<u64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Receipt {
    request_id: String,
    direction: Direction,
    state: &'static str,
    source: Source,
    position_ms: u64,
    next_item_ids: Vec<String>,
    has_more: bool,
}

enum Phase {
    Prepared(Vec<String>),
    Cancelled,
    Failed { requested: Option<u64> },
    Committed { requested: Option<u64>, actual: u64 },
}

struct Record {
    device: String,
    request: Prepare,
    phase: Phase,
    grant: CancellationToken,
    expires: Instant,
    position_ms: u64,
    duration_ms: u64,
    next_item_ids: Vec<String>,
    has_more: bool,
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

    fn receipt(&self) -> Receipt {
        let (state, position_ms) = match self.phase {
            Phase::Prepared(_) => ("prepared", self.position_ms),
            Phase::Cancelled => ("cancelled", self.position_ms),
            Phase::Failed { .. } => ("failed", self.position_ms),
            Phase::Committed { actual, .. } => ("committed", actual),
        };
        Receipt {
            request_id: self.request.request_id.clone(),
            direction: self.request.direction,
            source: self.request.source.clone(),
            state,
            position_ms,
            next_item_ids: self.next_item_ids.clone(),
            has_more: self.has_more,
        }
    }

    async fn commit(
        &mut self,
        state: &Companion,
        account: &TransferAccount,
        position: Option<u64>,
    ) -> Result<Receipt> {
        let tracks = match &mut self.phase {
            Phase::Committed { requested, .. } | Phase::Failed { requested }
                if *requested == position =>
            {
                return Ok(self.receipt())
            }
            Phase::Prepared(tracks) => tracks,
            _ => return Err(STALE),
        };
        state.validate(&self.request, account).await?;
        state
            .require_output_owner(&self.device, self.request.direction)
            .await?;
        let generation = self.request.generation;
        let action = match (self.request.direction, position) {
            (Direction::ToPhone, None) => AudioAction::ReleaseTransfer {
                generation,
                track_id: tracks[0].clone(),
            },
            (Direction::ToDesktop, Some(position_ms)) if position_ms < self.duration_ms => {
                AudioAction::ReceiveTransfer {
                    paused: self.request.paused,
                    generation,
                    track_ids: std::mem::take(tracks),
                    position_ms,
                    duration_ms: self.duration_ms,
                }
            }
            _ => return Err(UNPLAYABLE),
        };
        // A claimed renderer ticket is never replayable, even if its reply is lost.
        self.phase = Phase::Failed {
            requested: position,
        };
        if let Ok(actual) = state
            .transfers
            .render(&self.device, &self.grant, action)
            .await
        {
            if actual < self.duration_ms {
                self.phase = Phase::Committed {
                    requested: position,
                    actual,
                };
                state
                    .confirm_output(&self.device, self.request.direction)
                    .await;
            }
        }
        self.expires = Instant::now() + LIFETIME;
        self.check()?;
        Ok(self.receipt())
    }
}

#[derive(Clone, Serialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub(crate) enum AudioAction {
    DeviceQueue {
        generation: u64,
        track_ids: Vec<String>,
        batch: String,
        play_next: bool,
    },
    Control {
        generation: u64,
        action: commands::Action,
        position_ms: Option<u64>,
        steps: Option<usize>,
    },
    Preload {
        track_id: String,
        position_ms: u64,
    },
    ReceiveTransfer {
        paused: bool,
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
    transactions: Arc<Mutex<Transactions>>,
    audio: Arc<Mutex<Option<PendingAudio>>>,
    notify: Option<Notify>,
}

#[derive(Default)]
struct Transactions {
    records: Vec<Record>,
    commands: Vec<commands::Applied>,
}

async fn resolve_queue(account: &TransferAccount, ids: &[&str]) -> Result<(Vec<String>, u64)> {
    if ids
        .iter()
        .any(|id| !crate::music_source::valid_provider_id(id))
    {
        return Err(UNPLAYABLE);
    }
    tokio::select! {
        biased;
        _ = account.grant.cancelled() => Err(DENIED),
        result = tokio::time::timeout(Duration::from_secs(8), account.resolve(ids)) => result.ok().flatten().ok_or(UNPLAYABLE),
    }
}

impl Companion {
    fn selection(&self, session: &str, revision: u64, generation: u64) -> Result<TransferStamp> {
        self.playback
            .transfer_stamp()
            .filter(|stamp| session == self.session_id && stamp.matches(revision, generation))
            .ok_or(STALE)
    }

    pub(super) fn listening_changed(&self) {
        if let Some(emit) = &self.transfers.notify {
            emit("companion://listening", "");
        }
    }

    pub(super) async fn authorized_account(
        &self,
        headers: &HeaderMap,
    ) -> Result<(DeviceGrant, TransferAccount)> {
        let device = self.authorize(headers).await?;
        let account = self.account(&device).await?;
        Ok((device, account))
    }

    pub(crate) fn with_renderer(mut self, app: tauri::AppHandle) -> Self {
        self.transfers.notify = Some(Arc::new(move |event, ticket| {
            app.emit_to(crate::MAIN_WINDOW, event, ticket).is_ok()
        }));
        self
    }

    pub(super) async fn account(&self, device: &DeviceGrant) -> Result<TransferAccount> {
        let key = device.transfer_account.as_ref().ok_or(DENIED)?;
        let account = self
            .jellyfin
            .transfer_account()
            .await
            .filter(|a| &a.key == key)
            .ok_or(DENIED)?;
        self.devices.bind(&account).await?;
        Ok(account)
    }

    pub(super) async fn snapshot(&self, device: DeviceGrant) -> Result<Response> {
        self.page(&device, 0, 3).await
    }

    async fn page(&self, device: &DeviceGrant, offset: usize, limit: usize) -> Result<Response> {
        let stamp = self.playback.transfer_stamp();
        let account = self.account(device).await?;
        let playback = self.now_playing(&account, offset, limit).await;
        let mut transfer = None;
        if let Some(version) = &stamp {
            let allowed = match (&playback, &version.track_id) {
                (Playback::Stopped { .. }, None) => true,
                (Playback::Active(_), Some(id)) => account.item_id(id).is_some(),
                _ => false,
            };
            if allowed && self.transfers.notify.is_some() && self.playback.transfer_stamp() == stamp
            {
                transfer = Some(Capability {
                    session_id: self.session_id.clone(),
                    revision: version.revision,
                    generation: version.generation,
                    server_id: account.server_id,
                    user_id: account.user_id,
                });
            }
        }
        if account.grant.is_cancelled() {
            return Err(DENIED);
        }
        let output = if transfer.is_some() {
            Some(self.output_for(&device.id).await)
        } else {
            None
        };
        Ok(Response {
            playback,
            controls: transfer.as_ref().map(|_| true),
            output,
            transfer,
        })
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
        let selected = self.selection(&request.session_id, request.revision, request.generation)?;
        if let Some(id) = selected.track_id {
            if account.item_id(&id).is_none()
                || self.jellyfin.shared_track(&id, account).await.is_none()
            {
                return Err(DENIED);
            }
            self.selection(&request.session_id, request.revision, request.generation)?;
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
        self.require_output_owner(&device, request.direction)
            .await?;
        let Source::Jellyfin { item_id, .. } = &request.source;
        let mut has_more = false;
        let next_item_ids: Vec<String>;
        let position_ms;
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
                position_ms = preview.position_ms;
                if preview.duration_ms <= preview.position_ms {
                    return Err(UNPLAYABLE);
                }
                let upcoming = &preview.entries[1..];
                let ids = upcoming.iter().take(MAX_NEXT).map(|(_, id)| id.as_str());
                next_item_ids = self
                    .jellyfin
                    .shared_tracks(account, ids)
                    .await
                    .into_iter()
                    .map(|(id, _)| id.to_owned())
                    .collect();
                has_more = next_item_ids.len() < upcoming.len();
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
                position_ms = request.position_ms.ok_or(UNPLAYABLE)?;
                let (tracks, duration) = resolve_queue(account, &raw).await?;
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
                next_item_ids = next.clone();
                (tracks, duration)
            }
        };
        self.validate(&request, account).await?;
        Ok(Record {
            device,
            request,
            phase: Phase::Prepared(track_ids),
            next_item_ids,
            has_more,
            position_ms,
            duration_ms,
            expires: Instant::now() + LIFETIME,
            grant: account.grant.clone(),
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
        let mut transactions = self.transactions.lock().await;
        transactions
            .records
            .retain(|r| id.is_some_and(|d| d != r.device));
        transactions
            .commands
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
            AudioAction::DeviceQueue { generation, .. }
            | AudioAction::Control { generation, .. }
            | AudioAction::ReceiveTransfer { generation, .. }
            | AudioAction::ReleaseTransfer { generation, .. } => {
                (playback.transfer_stamp()?.generation == *generation).then_some(action)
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
    let (device, account) = state.authorized_account(&headers).await?;
    let request: Prepare = serde_json::from_slice(&body).map_err(|_| UNPLAYABLE)?;
    if !valid_request_id(&request.request_id) {
        return Err(UNPLAYABLE);
    }
    let mut transactions = state.transfers.transactions.lock().await;
    let records = &mut transactions.records;
    if let Some(prior) = records
        .iter()
        .find(|r| r.device == device.id && r.request.request_id == request.request_id)
    {
        prior.check()?;
        if prior.request != request {
            return Err(STALE);
        }
        return Ok(Json(prior.receipt()));
    }
    records.retain(|r| r.expires > Instant::now() && !r.grant.is_cancelled());
    if records.len() >= 64 {
        return Err(StatusCode::TOO_MANY_REQUESTS);
    }
    let record = state.stage(device.id, &account, request).await?;
    state.authorized_account(&headers).await?;
    let response = record.receipt();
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
    let mut transactions = state.transfers.transactions.lock().await;
    let records = &mut transactions.records;
    state.account(&device).await?;
    let record = find(records, &device.id, &id)?;
    Ok(Json(record.receipt()))
}

async fn cancel(
    State(state): State<Companion>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<StatusCode> {
    let device = state.authorize(&headers).await?;
    state.account(&device).await?;
    let mut transactions = state.transfers.transactions.lock().await;
    let records = &mut transactions.records;
    let record = find(records, &device.id, &id)?;
    match record.phase {
        Phase::Committed { .. } => return Err(STALE),
        Phase::Prepared(_) => record.phase = Phase::Cancelled,
        _ => {}
    }
    Ok(StatusCode::NO_CONTENT)
}

async fn commit(
    State(state): State<Companion>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Result<Json<Receipt>> {
    state.authorized_account(&headers).await?;
    let request: Commit = serde_json::from_slice(&body).map_err(|_| UNPLAYABLE)?;
    // A lost HTTP response must not cancel the audio operation or let it run twice.
    tokio::spawn(async move {
        let mut transactions = state.transfers.transactions.lock().await;
        let (device, account) = state.authorized_account(&headers).await?;
        let record = find(&mut transactions.records, &device.id, &request.request_id)?;
        record
            .commit(&state, &account, request.position_ms)
            .await
            .map(Json)
    })
    .await
    .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?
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
