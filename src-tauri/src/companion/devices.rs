//! Only the foreground phone may accept a selection, and only for its current session.
use super::*;
use crate::{music_source::valid_provider_id, playback::MAX_CONTEXT_TRACKS};
use axum::extract::Query;
use sha2::Digest;
use std::collections::HashMap;

const ONLINE: Duration = Duration::from_secs(10);
const REQUEST_TTL: Duration = Duration::from_secs(8);

pub(crate) fn routes() -> Router<Companion> {
    Router::new()
        .route("/api/v1/playback/queue", get(queue))
        .route(
            "/api/v1/playback/presence",
            post(presence).layer(DefaultBodyLimit::max(16 * 1024)),
        )
        .route(
            "/api/v1/playback/command",
            post(command).layer(DefaultBodyLimit::max(512 * 1024)),
        )
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Page {
    revision: Option<u64>,
    #[serde(default)]
    offset: usize,
    limit: Option<usize>,
}

async fn queue(
    State(state): State<Companion>,
    headers: HeaderMap,
    Query(query): Query<Page>,
) -> Result<Json<Response>> {
    let device = state.authorize(&headers).await?;
    let limit = query.limit.unwrap_or(MAX_NEXT);
    if !(1..=MAX_NEXT).contains(&limit) || query.offset > MAX_CONTEXT_TRACKS {
        return Err(UNPLAYABLE);
    }
    let page = state.page(&device, query.offset, limit).await?;
    let guard = page.transfer.as_ref().ok_or(STALE)?;
    if query.revision.is_some_and(|v| v != guard.revision) {
        return Err(STALE);
    }
    Ok(Json(page))
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Action {
    Play,
    Pause,
    Next,
    Previous,
    Seek,
    PlayEntry,
    PlayItems,
    PlayNext,
    Append,
}
impl Action {
    fn uses_items(self) -> bool {
        matches!(self, Self::PlayItems | Self::PlayNext | Self::Append)
    }
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Command {
    request_id: String,
    session_id: String,
    revision: u64,
    generation: u64,
    entry_id: Option<String>,
    action: Action,
    position_ms: Option<u64>,
    item_ids: Option<Vec<String>>,
}

struct Applied {
    device: String,
    digest: [u8; 32],
    id: String,
    result: Result<()>,
    expires: Instant,
}

impl Companion {
    fn check_selection(&self, command: &Command) -> Result<Option<String>> {
        let (revision, generation, current) = self.playback.transfer_stamp().ok_or(STALE)?;
        if command.session_id != self.session_id
            || revision != command.revision
            || generation != command.generation
        {
            return Err(STALE);
        }
        Ok(current)
    }

    async fn control_action(
        &self,
        account: &TransferAccount,
        command: &Command,
    ) -> Result<AudioAction> {
        let current = self.check_selection(command)?;
        let generation = command.generation;
        let duration = if let Some(id) = &current {
            let track = self
                .jellyfin
                .shared_track(id, account)
                .await
                .ok_or(DENIED)?;
            track.audio.as_ref().map_or(0, |audio| audio.duration_ms)
        } else {
            0
        };
        if command.action.uses_items() != command.item_ids.is_some()
            || (command.action == Action::Seek) != command.position_ms.is_some()
        {
            return Err(UNPLAYABLE);
        }
        if command.action != Action::PlayEntry
            && command.entry_id.as_ref().is_some_and(|id| {
                self.playback
                    .preview(&self.session_id)
                    .is_none_or(|p| &p.entries[0].0 != id)
            })
        {
            return Err(STALE);
        }
        if let Some(ids) = &command.item_ids {
            if ids.is_empty()
                || ids.len() > MAX_CONTEXT_TRACKS
                || ids.iter().any(|i| !valid_provider_id(i))
            {
                return Err(UNPLAYABLE);
            }
            let raw = ids.iter().map(String::as_str).collect::<Vec<_>>();
            let (track_ids, duration_ms) = tokio::select! {
                _=account.grant.cancelled()=>return Err(DENIED),
                resolved=tokio::time::timeout(Duration::from_secs(8),account.resolve(&raw))=>resolved.ok().flatten().ok_or(UNPLAYABLE)?,
            };
            if command.action != Action::PlayItems {
                if current.is_none() {
                    return Err(STALE);
                }
                return Ok(AudioAction::DeviceQueue {
                    generation,
                    track_ids,
                    batch: random_hex::<16>().map_err(|_| UNPLAYABLE)?,
                    play_next: command.action == Action::PlayNext,
                });
            }
            if duration_ms == 0 {
                return Err(UNPLAYABLE);
            }
            return Ok(AudioAction::ReceiveTransfer {
                generation,
                track_ids,
                position_ms: 0,
                duration_ms,
                paused: false,
            });
        }
        let current = current.ok_or(STALE)?;
        if command.action == Action::Pause {
            return Ok(AudioAction::ReleaseTransfer {
                generation,
                track_id: current,
            });
        }
        let mut steps = None;
        if command.action == Action::PlayEntry {
            let target = command.entry_id.as_deref().ok_or(UNPLAYABLE)?;
            let list = self
                .playback
                .preview_limit(&self.session_id, MAX_CONTEXT_TRACKS + 1)
                .ok_or(STALE)?;
            let index = list
                .entries
                .iter()
                .position(|(key, _)| key == target)
                .filter(|&i| i > 0)
                .ok_or(STALE)?;
            if list.entries[1..=index]
                .iter()
                .any(|(_, id)| account.item_id(id).is_none())
            {
                return Err(DENIED);
            }
            steps = Some(index);
        } else {
            let preview = self.playback.preview(&self.session_id).ok_or(STALE)?;
            let target = match command.action {
                Action::Next => preview
                    .entries
                    .get(1)
                    .map(|e| e.1.clone())
                    .ok_or(UNPLAYABLE)?,
                Action::Previous => self.playback.previous_track().ok_or(STALE)?,
                _ => current,
            };
            if account.item_id(&target).is_none() {
                return Err(DENIED);
            }
            if command.position_ms.is_some_and(|ms| {
                ms >= if preview.duration_ms > 0 {
                    preview.duration_ms
                } else {
                    duration
                }
            }) {
                return Err(UNPLAYABLE);
            }
        }
        Ok(AudioAction::Control {
            generation,
            action: command.action,
            position_ms: command.position_ms,
            steps,
        })
    }
}

async fn command(
    State(state): State<Companion>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Result<Json<Response>> {
    state.account(&state.authorize(&headers).await?).await?;
    let request: Command = serde_json::from_slice(&body).map_err(|_| UNPLAYABLE)?;
    if !valid_request_id(&request.request_id) {
        return Err(UNPLAYABLE);
    }
    // Serialize with transfers and remember outcomes even when the request drops.
    let digest: [u8; 32] =
        sha2::Sha256::digest(serde_json::to_vec(&request).map_err(|_| UNPLAYABLE)?).into();
    tokio::spawn(async move {
        let _output = state.transfers.records.lock().await;
        let device = state.authorize(&headers).await?;
        let account = state.account(&device).await?;
        let mut recent = state.devices.commands.lock().await;
        recent.retain(|r| r.expires > Instant::now());
        if let Some(previous) = recent
            .iter()
            .find(|r| r.id == request.request_id && r.device == device.id)
        {
            if previous.digest != digest {
                return Err(STALE);
            }
            previous.result?;
        } else {
            if recent.len() >= 256 {
                return Err(StatusCode::TOO_MANY_REQUESTS);
            }
            if state.devices.network.lock().await.phone.is_some() {
                return Err(STALE);
            }
            let action = state.control_action(&account, &request).await?;
            state.account(&state.authorize(&headers).await?).await?;
            state.check_selection(&request)?;
            if state.devices.network.lock().await.phone.is_some() {
                return Err(STALE);
            }
            let result = state
                .transfers
                .render(&device.id, &account.grant, action)
                .await
                .map(|_| ());
            recent.push(Applied {
                device: device.id.clone(),
                digest,
                id: request.request_id,
                result,
                expires: Instant::now() + LIFETIME,
            });
            result?;
            state.confirm_output(&device.id, Direction::ToDesktop).await;
        }
        drop(recent);
        state
            .snapshot(state.authorize(&headers).await?)
            .await
            .map(Json)
    })
    .await
    .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Output {
    Desktop,
    Phone,
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
enum Status {
    Playing,
    Paused,
    Stopped,
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Presence {
    #[serde(skip_serializing)]
    server_id: String,
    #[serde(skip_serializing)]
    user_id: String,
    phone_state: String,
    status: Status,
    item_id: Option<String>,
    title: Option<String>,
    artist: Option<String>,
    duration_ms: Option<u64>,
    position_ms: Option<u64>,
    #[serde(default)]
    next_item_ids: Vec<String>,
    #[serde(default)]
    has_more: bool,
    #[serde(skip_serializing)]
    select_output: Option<Output>,
    #[serde(skip_serializing)]
    ack_request_id: Option<String>,
    #[serde(skip_serializing)]
    ack_succeeded: Option<bool>,
}

impl Presence {
    fn validate(&self, account: &TransferAccount) -> Result<()> {
        if self.server_id != account.server_id || self.user_id != account.user_id {
            return Err(DENIED);
        }
        if self.phone_state.is_empty()
            || self.phone_state.len() > 256
            || self.next_item_ids.len() > MAX_NEXT
            || self
                .item_id
                .iter()
                .chain(&self.next_item_ids)
                .any(|id| !valid_provider_id(id))
            || self
                .title
                .iter()
                .chain(&self.artist)
                .any(|name| name.len() > 2048 || name.chars().any(char::is_control))
            || self.position_ms.unwrap_or(0) > i64::MAX as u64
            || self.duration_ms.unwrap_or(0) > i64::MAX as u64
            || self.status != Status::Stopped && self.item_id.is_none()
        {
            return Err(UNPLAYABLE);
        }
        Ok(())
    }
}

#[derive(Clone, Copy, Serialize, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
enum RequestKind {
    ToDesktop,
    ToPhone,
    Command,
    PausePhone,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Request {
    request_id: String,
    session_id: String,
    revision: u64,
    generation: u64,
    phone_state: String,
    direction: RequestKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    action: Option<Action>,
    #[serde(skip_serializing_if = "Option::is_none")]
    item_ids: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    position_ms: Option<u64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Reply {
    output: Output,
    #[serde(skip_serializing_if = "Option::is_none")]
    request: Option<Request>,
}

struct Phone {
    heartbeat: Presence,
    seen: Instant,
    pending: Option<(Request, Instant)>,
    error: Option<&'static str>,
}

#[derive(Default)]
struct Network {
    binding: Option<String>,
    phones: HashMap<String, Phone>,
    phone: Option<String>,
    desktop_selected: bool,
}

impl Network {
    fn bind(&mut self, binding: Option<&str>) {
        if self.binding.as_deref() != binding {
            *self = Self {
                binding: binding.map(String::from),
                ..Self::default()
            };
        }
        self.live();
    }
    fn live(&mut self) {
        self.phones.retain(|_, p| p.seen.elapsed() < ONLINE);
    }
    fn output(&self, id: &str, idle: bool) -> Output {
        if self.phone.as_deref() == Some(id)
            || (idle && !self.desktop_selected && self.phone.is_none())
        {
            Output::Phone
        } else {
            Output::Desktop
        }
    }
    fn select(&mut self, id: &str, output: Output) {
        self.phone = (output == Output::Phone).then(|| id.to_owned());
        self.desktop_selected = output == Output::Desktop;
    }
}

#[derive(Default, Clone)]
pub(crate) struct Devices {
    network: Arc<Mutex<Network>>,
    commands: Arc<Mutex<Vec<Applied>>>,
}

impl Devices {
    pub(super) async fn bind(&self, account: &TransferAccount) -> Result<()> {
        let mut net = self.network.lock().await;
        if account.grant.is_cancelled() {
            return Err(DENIED);
        }
        net.bind(Some(&account.key));
        Ok(())
    }
    pub(crate) async fn clear(&self, id: Option<&str>) {
        let mut net = self.network.lock().await;
        net.phones.retain(|key, _| id.is_some_and(|id| key != id));
        if id.is_none() || net.phone.as_deref() == id {
            net.phone = None;
            net.desktop_selected = false;
        }
    }
}

impl Companion {
    pub(crate) fn changed(&self) {
        if let Some(emit) = &self.transfers.notify {
            emit("companion://devices", "");
        }
    }

    pub(super) async fn output_for(&self, id: &str) -> Output {
        let mut net = self.devices.network.lock().await;
        net.live();
        let preview = self.playback.preview(&self.session_id);
        if preview.as_ref().is_some_and(|p| !p.paused) {
            return Output::Desktop;
        }
        net.output(id, preview.is_none())
    }

    pub(super) async fn require_output_owner(&self, id: &str, direction: Direction) -> Result<()> {
        let net = self.devices.network.lock().await;
        if net
            .phone
            .as_deref()
            .is_some_and(|active| active != id || direction == Direction::ToPhone)
        {
            return Err(STALE);
        }
        Ok(())
    }
    pub(super) async fn confirm_output(&self, id: &str, direction: Direction) {
        let mut net = self.devices.network.lock().await;
        let output = if direction == Direction::ToDesktop {
            Output::Desktop
        } else {
            Output::Phone
        };
        net.select(id, output);
        if let Some(phone) = net.phones.get_mut(id) {
            phone.pending = None;
            phone.error = None;
        }
        drop(net);
        self.changed();
    }
}

async fn presence(
    State(state): State<Companion>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Result<Json<Reply>> {
    let device = state.authorize(&headers).await?;
    let account = state.account(&device).await?;
    let report: Presence = serde_json::from_slice(&body).map_err(|_| UNPLAYABLE)?;
    report.validate(&account)?;
    let mut net = state.devices.network.lock().await;
    if account.grant.is_cancelled() {
        return Err(DENIED);
    }
    net.bind(Some(&account.key));
    let id = device.id;
    let preview = state.playback.preview(&state.session_id);
    let desktop_playing = preview.as_ref().is_some_and(|p| !p.paused);
    let idle = preview.is_none();
    let own = net.phone.as_ref().is_none_or(|active| active == &id);
    if desktop_playing {
        net.select(&id, Output::Desktop);
    } else if own && report.status == Status::Playing {
        net.select(&id, Output::Phone);
    } else if own && idle && report.status != Status::Playing {
        if let Some(selection) = report.select_output {
            net.select(&id, selection);
        }
    }
    let output = net.output(&id, idle);
    let stamp = state.playback.transfer_stamp();
    let phone = net.phones.entry(id).or_insert_with(|| Phone {
        seen: Instant::now(),
        heartbeat: report.clone(),
        pending: None,
        error: None,
    });
    if let Some((req, issued)) = &phone.pending {
        let ack = report.ack_request_id.as_deref() == Some(&req.request_id);
        let stale = issued.elapsed() >= REQUEST_TTL
            || report.phone_state != req.phone_state
            || stamp.is_none_or(|(r, g, _)| r != req.revision || g != req.generation);
        if ack || stale {
            if ack && report.ack_succeeded != Some(true) {
                phone.error = Some("Couldn’t change playback. Try again.");
            }
            phone.pending = None;
        }
    }
    phone.heartbeat = report;
    phone.seen = Instant::now();
    let request = phone.pending.as_ref().map(|(r, _)| r.clone());
    drop(net);
    state.changed();
    Ok(Json(Reply { output, request }))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OutputView {
    online: Vec<String>,
    selected: Option<String>,
    pending: Option<String>,
    current: Option<Presence>,
    error: Option<&'static str>,
}

impl Companion {
    pub(crate) async fn output_view(&self, binding: Option<&str>) -> OutputView {
        let mut net = self.devices.network.lock().await;
        net.bind(binding);
        let mut view = OutputView {
            online: Vec::new(),
            selected: net.phone.clone(),
            pending: None,
            current: None,
            error: None,
        };
        let selected = net.phone.clone();
        for (id, phone) in net.phones.iter_mut() {
            view.online.push(id.clone());
            if let Some((_, issued)) = &phone.pending {
                if issued.elapsed() >= REQUEST_TTL {
                    phone.pending = None;
                    phone.error = Some("No response. Open Jukebox on your iPhone.");
                } else {
                    view.pending = Some(id.clone());
                }
            }
            view.error = view.error.or(phone.error);
            if Some(id) == selected.as_ref() {
                view.current = Some(phone.heartbeat.clone());
            }
        }
        view
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Choice {
    id: String,
    output: Option<Output>,
    action: Option<Action>,
    position_ms: Option<u64>,
    track_ids: Option<Vec<String>>,
}

impl Companion {
    pub(super) async fn request_phone(
        &self,
        choice: Choice,
    ) -> std::result::Result<(), &'static str> {
        const OFFLINE: &str = "Open Jukebox on your iPhone to connect.";
        const CHANGED: &str = "Playback changed. Try again.";
        let account = self
            .jellyfin
            .transfer_account()
            .await
            .ok_or("Connect Jellyfin to use your iPhone.")?;
        let (revision, generation, current) = self.playback.transfer_stamp().ok_or(CHANGED)?;
        if current
            .as_ref()
            .is_some_and(|id| account.item_id(id).is_none())
        {
            return Err("Local tracks play on this computer.");
        }
        let mut net = self.devices.network.lock().await;
        if account.grant.is_cancelled() {
            return Err(CHANGED);
        }
        net.bind(Some(&account.key));
        if net
            .phone
            .as_ref()
            .is_some_and(|active| active != &choice.id)
        {
            return Err("Switch to this computer first.");
        }
        let active = net.phone.as_deref() == Some(&choice.id);
        if active && choice.output == Some(Output::Desktop) && !net.phones.contains_key(&choice.id)
        {
            // Explicitly leave an unreachable phone. Never resume the Mac automatically.
            net.select(&choice.id, Output::Desktop);
            drop(net);
            self.changed();
            return Ok(());
        }
        let phone = net.phones.get_mut(&choice.id).ok_or(OFFLINE)?;
        if phone
            .pending
            .as_ref()
            .is_some_and(|(_, when)| when.elapsed() < REQUEST_TTL)
        {
            return Err("Waiting for your iPhone.");
        }
        let direction = match (choice.output, choice.action) {
            (Some(Output::Phone), None) if !active => RequestKind::ToPhone,
            (Some(Output::Desktop), None) if active => RequestKind::ToDesktop,
            (None, Some(Action::Pause)) if active => RequestKind::PausePhone,
            (None, Some(_)) if active => RequestKind::Command,
            _ => return Err(CHANGED),
        };
        if (direction == RequestKind::ToPhone && current.is_none())
            || (direction == RequestKind::ToDesktop && phone.heartbeat.status == Status::Stopped)
        {
            net.select(&choice.id, choice.output.ok_or(CHANGED)?);
            drop(net);
            self.changed();
            return Ok(());
        }
        let item_ids = if choice.action.is_some_and(Action::uses_items) {
            let tracks = choice
                .track_ids
                .as_ref()
                .filter(|ids| !ids.is_empty() && ids.len() <= MAX_CONTEXT_TRACKS)
                .ok_or(CHANGED)?;
            Some(
                tracks
                    .iter()
                    .map(|id| account.item_id(id).map(String::from))
                    .collect::<Option<Vec<_>>>()
                    .ok_or("Local tracks play on this computer.")?,
            )
        } else {
            None
        };
        let mut bytes = [0u8; 16];
        getrandom::fill(&mut bytes).map_err(|_| UNAVAILABLE)?;
        bytes[6] = bytes[6] & 0xf | 0x40;
        bytes[8] = bytes[8] & 0x3f | 0x80;
        let key = hex::encode(bytes);
        let request_id = format!(
            "{}-{}-{}-{}-{}",
            &key[..8],
            &key[8..12],
            &key[12..16],
            &key[16..20],
            &key[20..]
        );
        let request = Request {
            request_id,
            session_id: self.session_id.clone(),
            revision,
            generation,
            phone_state: phone.heartbeat.phone_state.clone(),
            direction,
            action: choice.action.filter(|_| direction == RequestKind::Command),
            position_ms: choice.position_ms,
            item_ids,
        };
        phone.error = None;
        phone.pending = Some((request, Instant::now()));
        drop(net);
        self.changed();
        Ok(())
    }
}

#[tauri::command]
pub(crate) async fn request_playback_device(
    state: tauri::State<'_, Companion>,
    choice: Choice,
) -> std::result::Result<(), &'static str> {
    state.request_phone(choice).await
}

// Metadata belongs to the currently selected, live phone only. An IPC caller
// cannot ask for arbitrary item IDs or select another user's Jellyfin library.
#[tauri::command]
pub(crate) async fn phone_playback_tracks(
    state: tauri::State<'_, Companion>,
    id: String,
    phone_state: String,
) -> std::result::Result<Vec<crate::jellyfin::MusicItem>, ()> {
    playback_tracks(&state, id, phone_state).await.ok_or(())
}
async fn playback_tracks(
    state: &Companion,
    id: String,
    phone_state: String,
) -> Option<Vec<crate::jellyfin::MusicItem>> {
    let account = state.jellyfin.transfer_account().await?;
    let account_key = &account.key;
    let phone_state = &phone_state;
    let id = &id;
    let current = |initial: bool| async move {
        let mut net = state.devices.network.lock().await;
        net.live();
        if net.phone.as_ref() != Some(id) || net.binding.as_ref() != Some(account_key) {
            return None;
        }
        let phone = net.phones.get(id)?;
        if initial && &phone.heartbeat.phone_state != phone_state {
            return None;
        }
        let p = &phone.heartbeat;
        let first = p.item_id.clone()?;
        Some(
            std::iter::once(first)
                .chain(p.next_item_ids.iter().cloned())
                .collect::<Vec<_>>(),
        )
    };
    let ids = current(true).await?;
    let raw = ids.iter().map(String::as_str).collect::<Vec<_>>();
    let tracks = tokio::time::timeout(Duration::from_secs(8), account.tracks(&raw))
        .await
        .ok()??;
    if current(false).await? != ids || account.grant.is_cancelled() {
        return None;
    }
    Some(tracks.iter().map(|t| t.as_ref().clone()).collect())
}
