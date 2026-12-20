//! Only the foreground phone may accept a selection, and only for its current session.
use super::commands::Action;
use super::*;
use crate::playback::PlaybackStatus;
use crate::{music_source::valid_provider_id, playback::MAX_CONTEXT_TRACKS};
use axum::extract::Query;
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
            post(super::commands::command).layer(DefaultBodyLimit::max(512 * 1024)),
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

enum Delivery {
    Idle,
    Waiting {
        request: Box<Request>,
        issued: Instant,
    },
    Failed(&'static str),
}

impl Delivery {
    fn expire(&mut self) {
        if matches!(self, Self::Waiting { issued, .. } if issued.elapsed() >= REQUEST_TTL) {
            *self = Self::Failed("No response. Open Jukebox on your iPhone.");
        }
    }

    fn acknowledge(&mut self, report: &Presence, version: Option<(u64, u64)>) -> Option<Request> {
        let Self::Waiting { request, .. } = self else {
            return None;
        };
        if report.ack_request_id.as_deref() == Some(&request.request_id) {
            *self = if report.ack_succeeded == Some(true) {
                Self::Idle
            } else {
                Self::Failed("Couldn’t change playback. Try again.")
            };
        } else if report.phone_state != request.phone_state
            || version != Some((request.revision, request.generation))
        {
            *self = Self::Idle;
        } else {
            return Some((**request).clone());
        }
        None
    }
}

struct Phone {
    heartbeat: Presence,
    seen: Instant,
    delivery: Delivery,
}

// A selected phone can go offline. Retain that choice until explicitly changed,
// so dropping a heartbeat can never start the desktop player.
#[derive(Default)]
enum Selection {
    #[default]
    Automatic,
    Desktop,
    Phone(String),
}

#[derive(Default)]
struct Network {
    binding: Option<String>,
    phones: HashMap<String, Phone>,
    selected: Selection,
}

impl Network {
    fn selected_phone(&self) -> Option<&str> {
        match &self.selected {
            Selection::Phone(id) => Some(id),
            _ => None,
        }
    }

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
        self.phones.retain(|_, phone| {
            phone.delivery.expire();
            phone.seen.elapsed() < ONLINE
        });
    }

    fn output(&self, id: &str, desktop: PlaybackStatus) -> Output {
        match (&self.selected, desktop) {
            (_, PlaybackStatus::Playing) => Output::Desktop,
            (Selection::Automatic, PlaybackStatus::Stopped) => Output::Phone,
            (Selection::Phone(active), _) if active == id => Output::Phone,
            _ => Output::Desktop,
        }
    }

    fn select(&mut self, id: &str, output: Output) {
        self.selected = match output {
            Output::Desktop => Selection::Desktop,
            Output::Phone if self.selected_phone() == Some(id) => return,
            Output::Phone => Selection::Phone(id.to_owned()),
        };
    }

    fn report(
        &mut self,
        id: String,
        report: Presence,
        desktop: PlaybackStatus,
        version: Option<(u64, u64)>,
    ) -> Reply {
        if desktop == PlaybackStatus::Playing {
            self.select(&id, Output::Desktop);
        } else if self.selected_phone().is_none_or(|active| active == id) {
            if report.status == Status::Playing {
                self.select(&id, Output::Phone);
            } else if desktop == PlaybackStatus::Stopped {
                if let Some(choice) = report.select_output {
                    self.select(&id, choice);
                }
            }
        }
        let output = self.output(&id, desktop);
        let seen = Instant::now();
        let request = if let Some(phone) = self.phones.get_mut(&id) {
            let request = phone.delivery.acknowledge(&report, version);
            phone.heartbeat = report;
            phone.seen = seen;
            request
        } else {
            self.phones.insert(
                id,
                Phone {
                    heartbeat: report,
                    seen,
                    delivery: Delivery::Idle,
                },
            );
            None
        };
        Reply { output, request }
    }
}

#[derive(Default, Clone)]
pub(crate) struct Devices {
    network: Arc<Mutex<Network>>,
}

impl Devices {
    pub(super) async fn phone_selected(&self) -> bool {
        self.network.lock().await.selected_phone().is_some()
    }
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
        if id.is_none() || net.selected_phone() == id {
            net.selected = Selection::Automatic;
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
        net.output(id, self.playback.device_state().0)
    }

    pub(super) async fn require_output_owner(&self, id: &str, direction: Direction) -> Result<()> {
        let net = self.devices.network.lock().await;
        if net
            .selected_phone()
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
            phone.delivery = Delivery::Idle;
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
    let (device, account) = state.authorized_account(&headers).await?;
    let report: Presence = serde_json::from_slice(&body).map_err(|_| UNPLAYABLE)?;
    report.validate(&account)?;
    let mut net = state.devices.network.lock().await;
    if account.grant.is_cancelled() {
        return Err(DENIED);
    }
    net.bind(Some(&account.key));
    let (desktop, version) = state.playback.device_state();
    let reply = net.report(device.id, report, desktop, version);
    drop(net);
    state.changed();
    Ok(Json(reply))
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
            selected: net.selected_phone().map(str::to_owned),
            pending: None,
            current: None,
            error: None,
        };
        for (id, phone) in &net.phones {
            view.online.push(id.clone());
            match phone.delivery {
                Delivery::Waiting { .. } => view.pending = Some(id.clone()),
                Delivery::Failed(message) => view.error = Some(message),
                Delivery::Idle => {}
            }
            if Some(id) == view.selected.as_ref() {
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
        let TransferStamp {
            revision,
            generation,
            track_id: current,
        } = self.playback.transfer_stamp().ok_or(CHANGED)?;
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
            .selected_phone()
            .is_some_and(|active| active != choice.id)
        {
            return Err("Switch to this computer first.");
        }
        let active = net.selected_phone() == Some(&choice.id);
        if active && choice.output == Some(Output::Desktop) && !net.phones.contains_key(&choice.id)
        {
            // Explicitly leave an unreachable phone. Never resume the Mac automatically.
            net.select(&choice.id, Output::Desktop);
            drop(net);
            self.changed();
            return Ok(());
        }
        let phone = net.phones.get_mut(&choice.id).ok_or(OFFLINE)?;
        if matches!(phone.delivery, Delivery::Waiting { .. }) {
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
        phone.delivery = Delivery::Waiting {
            request: Box::new(request),
            issued: Instant::now(),
        };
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
        if net.selected_phone() != Some(id.as_str()) || net.binding.as_ref() != Some(account_key) {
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

#[cfg(test)]
mod tests {
    use super::*;
    fn heartbeat(status: Status) -> Presence {
        let mut report: Presence = serde_json::from_value(
            serde_json::from_str::<serde_json::Value>(include_str!("devices-v1.json")).unwrap()
                ["presence"]
                .clone(),
        )
        .unwrap();
        report.status = status;
        report
    }

    #[test]
    fn selection_respects_idle_preferences_exclusive_ownership_and_reconnection() {
        let mut network = Network::default();
        network.bind(Some("account"));
        let report = |net: &mut Network, id: &str, status, desktop| {
            net.report(id.into(), heartbeat(status), desktop, Some((7, 9)))
                .output
        };
        use PlaybackStatus as Mac;
        assert_eq!(
            report(&mut network, "one", Status::Stopped, Mac::Stopped),
            Output::Phone
        );
        network.select("one", Output::Desktop);
        assert_eq!(
            report(&mut network, "one", Status::Paused, Mac::Stopped),
            Output::Desktop
        );
        assert_eq!(
            report(&mut network, "one", Status::Playing, Mac::Paused),
            Output::Phone
        );
        network.phones.get_mut("one").unwrap().seen -= ONLINE;
        network.live();
        assert!(network.phones.is_empty());
        assert_eq!(network.selected_phone(), Some("one"));
        assert_eq!(
            report(&mut network, "two", Status::Playing, Mac::Paused),
            Output::Desktop
        );
        assert_eq!(
            report(&mut network, "one", Status::Paused, Mac::Paused),
            Output::Phone
        );
        assert_eq!(
            report(&mut network, "one", Status::Playing, Mac::Playing),
            Output::Desktop
        );
        network.bind(Some("another"));
        assert!(network.phones.is_empty());
        assert_eq!(
            report(&mut network, "two", Status::Stopped, Mac::Stopped),
            Output::Phone
        );
    }

    #[test]
    fn phone_request_ends_on_exact_acknowledgement_expiry_or_either_revision_change() {
        let mut report = heartbeat(Status::Playing);
        let waiting = || Delivery::Waiting {
            request: Box::new(Request {
                request_id: "id".into(),
                session_id: "session".into(),
                revision: 7,
                generation: 9,
                phone_state: "phone-2".into(),
                direction: RequestKind::PausePhone,
                action: None,
                item_ids: None,
                position_ms: None,
            }),
            issued: Instant::now(),
        };
        for version in [None, Some((8, 9)), Some((7, 10))] {
            let mut delivery = waiting();
            assert!(delivery.acknowledge(&report, version).is_none());
            assert!(matches!(delivery, Delivery::Idle));
        }
        let version = Some((7, 9));
        let mut delivery = waiting();
        report.ack_request_id = Some("wrong".into());
        assert!(delivery.acknowledge(&report, version).is_some());
        report.ack_request_id = Some("id".into());
        report.ack_succeeded = Some(false);
        assert!(delivery.acknowledge(&report, version).is_none());
        assert!(matches!(delivery, Delivery::Failed(_)));
        let mut delivery = waiting();
        if let Delivery::Waiting { issued, .. } = &mut delivery {
            *issued -= REQUEST_TTL;
        }
        delivery.expire();
        report.ack_succeeded = Some(true);
        assert!(delivery.acknowledge(&report, version).is_none());
        assert!(matches!(delivery, Delivery::Failed(_)));
    }
}
