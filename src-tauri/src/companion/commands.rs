//! Commands issued by an authenticated phone for the desktop renderer.
use super::*;
use crate::playback::MAX_CONTEXT_TRACKS;
use sha2::Digest;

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
    pub(super) fn uses_items(self) -> bool {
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

pub(super) struct Applied {
    pub(super) device: String,
    digest: [u8; 32],
    id: String,
    result: Result<()>,
    expires: Instant,
}

impl Companion {
    async fn control_action(
        &self,
        account: &TransferAccount,
        command: &Command,
    ) -> Result<AudioAction> {
        let current = self
            .selection(&command.session_id, command.revision, command.generation)?
            .track_id;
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
                    .preview_limit(&self.session_id, 1)
                    .is_none_or(|p| &p.entries[0].0 != id)
            })
        {
            return Err(STALE);
        }
        if let Some(ids) = &command.item_ids {
            if ids.is_empty() || ids.len() > MAX_CONTEXT_TRACKS {
                return Err(UNPLAYABLE);
            }
            let raw = ids.iter().map(String::as_str).collect::<Vec<_>>();
            let (track_ids, duration_ms) = resolve_queue(account, &raw).await?;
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
        match command.action {
            Action::PlayEntry => {
                let target = command.entry_id.as_deref().ok_or(UNPLAYABLE)?;
                let (index, allowed) = self
                    .playback
                    .steps_to_entry(&self.session_id, target, |id| account.item_id(id).is_some())
                    .ok_or(STALE)?;
                if !allowed {
                    return Err(DENIED);
                }
                steps = Some(index);
            }
            Action::Next => {
                let preview = self
                    .playback
                    .preview_limit(&self.session_id, 2)
                    .ok_or(STALE)?;
                let next = &preview.entries.get(1).ok_or(UNPLAYABLE)?.1;
                account.item_id(next).ok_or(DENIED)?;
            }
            Action::Previous => {
                let previous = self.playback.previous_track().ok_or(STALE)?;
                account.item_id(&previous).ok_or(DENIED)?;
            }
            Action::Seek => {
                let known = self
                    .playback
                    .preview_limit(&self.session_id, 1)
                    .ok_or(STALE)?
                    .duration_ms;
                if command
                    .position_ms
                    .is_some_and(|ms| ms >= if known > 0 { known } else { duration })
                {
                    return Err(UNPLAYABLE);
                }
            }
            Action::Play => {}
            _ => return Err(UNPLAYABLE),
        }
        Ok(AudioAction::Control {
            generation,
            action: command.action,
            position_ms: command.position_ms,
            steps,
        })
    }
}

pub(super) async fn command(
    State(state): State<Companion>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Result<Json<Response>> {
    state.authorized_account(&headers).await?;
    let request: Command = serde_json::from_slice(&body).map_err(|_| UNPLAYABLE)?;
    if !valid_request_id(&request.request_id) {
        return Err(UNPLAYABLE);
    }
    // Serialize with transfers and remember outcomes even when the request drops.
    let digest: [u8; 32] =
        sha2::Sha256::digest(serde_json::to_vec(&request).map_err(|_| UNPLAYABLE)?).into();
    tokio::spawn(async move {
        let mut transactions = state.transfers.transactions.lock().await;
        let (device, account) = state.authorized_account(&headers).await?;
        let recent = &mut transactions.commands;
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
            if state.devices.phone_selected().await {
                return Err(STALE);
            }
            let action = state.control_action(&account, &request).await?;
            state.authorized_account(&headers).await?;
            state.selection(&request.session_id, request.revision, request.generation)?;
            if state.devices.phone_selected().await {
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
        drop(transactions);
        state
            .snapshot(state.authorize(&headers).await?)
            .await
            .map(Json)
    })
    .await
    .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?
}
