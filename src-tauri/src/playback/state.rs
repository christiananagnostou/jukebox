use super::history::{
    HistorySource, ListeningSample, PlayHistoryError, PlayHistoryMutation, PlayHistoryPage,
    PlayHistoryQuery, PlayHistoryRecorder,
};
use super::persistence::PlaybackRepository;
use crate::jellyfin::{reporting::Reporter, JellyfinState};
use crate::library::LibraryState;
use crate::music_source::JellyfinItemRef;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{Manager, State};
use tokio::sync::OnceCell;

pub(super) const SNAPSHOT_VERSION: u32 = 1;
pub(crate) const MAX_CONTEXT_TRACKS: usize = 10_000;
const MAX_QUEUE_ENTRIES: usize = 10_000;
const MAX_HISTORY_ENTRIES: usize = 1_000;
const MAX_IDENTIFIER_LENGTH: usize = 128;
const PREVIOUS_RESTART_THRESHOLD_MS: u64 = 10_000;
const POSITION_CHECKPOINT_INTERVAL: Duration = Duration::from_secs(5);

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum PlaybackStatus {
    #[default]
    Stopped,
    Paused,
    Playing,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum RepeatMode {
    #[default]
    Off,
    One,
    All,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum PlaybackErrorCode {
    Decoder,
    Output,
    Unavailable,
    Unknown,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(deny_unknown_fields)]
#[serde(rename_all = "camelCase")]
pub struct PlaybackFailure {
    code: PlaybackErrorCode,
    recoverable: bool,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(deny_unknown_fields)]
#[serde(rename_all = "camelCase")]
pub struct QueueEntry {
    entry_id: String,
    track_id: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(deny_unknown_fields)]
#[serde(rename_all = "camelCase")]
pub struct PlaybackSelection {
    context_index: Option<usize>,
    queue_entry_id: Option<String>,
    resume_context_index: Option<usize>,
    track_id: String,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq, Serialize)]
#[serde(deny_unknown_fields)]
#[serde(rename_all = "camelCase")]
pub struct PlaybackContext {
    cursor: Option<usize>,
    #[serde(default, skip_serializing_if = "epoch_is_unset")]
    epoch: u64,
    order: Vec<usize>,
    track_ids: Vec<String>,
}

fn epoch_is_unset(epoch: &u64) -> bool {
    *epoch == 0
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(deny_unknown_fields)]
#[serde(rename_all = "camelCase")]
pub struct ShuffleState {
    enabled: bool,
    seed: u64,
}

impl Default for ShuffleState {
    fn default() -> Self {
        Self {
            enabled: false,
            seed: 1,
        }
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(deny_unknown_fields)]
#[serde(rename_all = "camelCase")]
pub struct PlaybackSnapshot {
    #[serde(default)]
    can_undo_queue_edit: bool,
    context: PlaybackContext,
    current: Option<PlaybackSelection>,
    duration_ms: u64,
    error: Option<PlaybackFailure>,
    history: Vec<PlaybackSelection>,
    muted: bool,
    persistence_warning: bool,
    position_ms: u64,
    queue: Vec<QueueEntry>,
    repeat_mode: RepeatMode,
    revision: u64,
    schema_version: u32,
    shuffle: ShuffleState,
    status: PlaybackStatus,
    transition_pending: bool,
    volume_percent: u8,
}

impl Default for PlaybackSnapshot {
    fn default() -> Self {
        Self {
            can_undo_queue_edit: false,
            context: PlaybackContext::default(),
            current: None,
            duration_ms: 0,
            error: None,
            history: Vec::new(),
            muted: false,
            persistence_warning: false,
            position_ms: 0,
            queue: Vec::new(),
            repeat_mode: RepeatMode::Off,
            revision: 0,
            schema_version: SNAPSHOT_VERSION,
            shuffle: ShuffleState::default(),
            status: PlaybackStatus::Stopped,
            transition_pending: false,
            volume_percent: 100,
        }
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaybackCommandRequest {
    command: PlaybackCommand,
    expected_revision: u64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaybackPositionObservation {
    #[serde(default)]
    discontinuity: bool,
    duration_ms: u64,
    expected_revision: u64,
    position_ms: u64,
    track_id: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaybackPositionState {
    duration_ms: u64,
    position_ms: u64,
    revision: u64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum PlaybackCommand {
    DeviceQueue {
        generation: u64,
        track_ids: Vec<String>,
        batch: String,
        play_next: bool,
    },
    SkipTo {
        generation: u64,
        steps: usize,
    },
    ReceiveTransfer {
        #[serde(default)]
        paused: bool,
        generation: u64,
        track_ids: Vec<String>,
        position_ms: u64,
        duration_ms: u64,
    },
    ReleaseTransfer {
        generation: u64,
        position_ms: u64,
    },
    ReplaceContext {
        autoplay: bool,
        start_index: usize,
        track_ids: Vec<String>,
    },
    ExtendContext {
        context_epoch: u64,
        expected_length: usize,
        track_ids: Vec<String>,
    },
    Enqueue {
        entries: Vec<QueueEntry>,
    },
    RemoveQueueEntry {
        entry_id: String,
    },
    MoveQueueEntry {
        before_entry_id: Option<String>,
        entry_id: String,
    },
    ClearUpcoming,
    UndoQueueEdit,
    DiscardQueueUndo,
    Play,
    Pause,
    Seek {
        position_ms: u64,
    },
    UpdateDuration {
        duration_ms: u64,
    },
    Next,
    Previous,
    Ended,
    SetRepeat {
        repeat_mode: RepeatMode,
    },
    SetShuffle {
        enabled: bool,
        seed: u64,
    },
    MarkUnavailable {
        track_id: String,
    },
    ReportError {
        code: PlaybackErrorCode,
        recoverable: bool,
    },
    CommitTransition,
    CancelTransition,
    RejectTransition {
        code: PlaybackErrorCode,
        recoverable: bool,
    },
    ClearError,
    SetVolume {
        muted: bool,
        volume_percent: u8,
    },
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaybackCommandError {
    code: &'static str,
    current_revision: u64,
    message: &'static str,
}

impl PlaybackCommandError {
    fn stale(current_revision: u64) -> Self {
        Self {
            code: "stale_revision",
            current_revision,
            message: "Playback state changed; reload the latest snapshot and retry.",
        }
    }

    fn stale_context(current_revision: u64) -> Self {
        Self {
            code: "stale_context",
            current_revision,
            message: "The selected playback context changed.",
        }
    }

    fn invalid(current_revision: u64, message: &'static str) -> Self {
        Self {
            code: "invalid_command",
            current_revision,
            message,
        }
    }

    fn unavailable() -> Self {
        Self {
            code: "state_unavailable",
            current_revision: 0,
            message: "Playback state is temporarily unavailable.",
        }
    }

    fn transition_pending(current_revision: u64) -> Self {
        Self {
            code: "transition_pending",
            current_revision,
            message: "Finish the pending playback transition before changing state.",
        }
    }

    fn no_transition(current_revision: u64) -> Self {
        Self {
            code: "no_pending_transition",
            current_revision,
            message: "There is no playback transition to finish.",
        }
    }
}

#[derive(Clone)]
struct PlaybackRollback {
    queue_undo: Option<Vec<QueueEntry>>,
    snapshot: PlaybackSnapshot,
}

#[derive(Default)]
struct PlaybackMachine {
    checked_prefix: Option<preview::CheckedPrefix>,
    structural_revision: u64,
    generation: u64,
    occurrence: u64,
    reporter: Option<Reporter>,
    queue_undo: Option<Vec<QueueEntry>>,
    rollback: Option<PlaybackRollback>,
    snapshot: PlaybackSnapshot,
}

pub struct PlaybackState {
    checkpoint: Mutex<Option<Instant>>,
    history: Option<PlayHistoryRecorder>,
    machine: Arc<Mutex<PlaybackMachine>>,
    repository: Option<PlaybackRepository>,
    restored: OnceCell<()>,
}

impl Default for PlaybackState {
    fn default() -> Self {
        Self {
            checkpoint: Mutex::new(None),
            history: None,
            machine: Arc::default(),
            repository: None,
            restored: OnceCell::new(),
        }
    }
}

#[path = "preview.rs"]
pub(crate) mod preview;

impl PlaybackState {
    pub fn new(pool: sqlx::SqlitePool, app: Option<tauri::AppHandle>) -> Self {
        let reporter = app
            .as_ref()
            .map(|app| Reporter::new(app.state::<JellyfinState>().inner().clone()));
        Self {
            checkpoint: Mutex::new(None),
            history: Some(PlayHistoryRecorder::new(pool.clone(), app)),
            machine: Arc::new(Mutex::new(PlaybackMachine {
                reporter,
                ..Default::default()
            })),
            repository: Some(PlaybackRepository::new(pool)),
            restored: OnceCell::new(),
        }
    }

    async fn ensure_restored(&self) {
        self.restored
            .get_or_init(|| async {
                let Some(repository) = &self.repository else {
                    return;
                };
                let restored = repository.load().await;
                if restored
                    .as_ref()
                    .is_err_and(|error| error.code == "invalid_playback_session")
                {
                    let _ = repository.discard().await;
                }
                let Ok(mut machine) = self.machine.lock() else {
                    return;
                };
                match restored {
                    Ok(Some(snapshot)) => machine.snapshot = snapshot,
                    Ok(None) => {}
                    Err(_) => machine.snapshot.persistence_warning = true,
                }
            })
            .await;
    }

    async fn persist(&self, snapshot: PlaybackSnapshot) {
        let Some(repository) = &self.repository else {
            return;
        };
        let revision = snapshot.revision;
        let failed = repository.save(&snapshot).await.is_err();
        if let Ok(mut machine) = self.machine.lock() {
            if machine.snapshot.revision == revision {
                machine.snapshot.persistence_warning = failed;
            }
        }
    }

    fn checkpoint_due(&self) -> bool {
        let Ok(mut checkpoint) = self.checkpoint.lock() else {
            return false;
        };
        let now = Instant::now();
        if checkpoint.is_some_and(|previous| {
            now.saturating_duration_since(previous) < POSITION_CHECKPOINT_INTERVAL
        }) {
            return false;
        }
        *checkpoint = Some(now);
        true
    }

    async fn checkpoint_position(
        &self,
        observation: PlaybackPositionObservation,
    ) -> Result<PlaybackPositionState, PlaybackCommandError> {
        let expected_revision = observation.expected_revision;
        let discontinuity = observation.discontinuity;
        let (position, checkpoint) = {
            let mut machine = self
                .machine
                .lock()
                .map_err(|_| PlaybackCommandError::unavailable())?;
            let position = machine.observe_position(observation)?;
            if discontinuity {
                machine.generation = machine.generation.saturating_add(1);
            }
            let paused = machine.snapshot.status == PlaybackStatus::Paused;
            if let Some(reporter) = machine.reporter.as_mut() {
                reporter.observe(position.position_ms, paused, discontinuity);
            }
            let due =
                discontinuity || (position.revision > expected_revision && self.checkpoint_due());
            self.record_position_history(&machine.snapshot, due, discontinuity);
            (position, due.then(|| machine.snapshot.clone()))
        };
        if let Some(snapshot) = checkpoint {
            self.persist(snapshot).await;
        }
        Ok(position)
    }

    fn snapshot(&self) -> Result<PlaybackSnapshot, PlaybackCommandError> {
        self.machine
            .lock()
            .map(|machine| machine.snapshot.clone())
            .map_err(|_| PlaybackCommandError::unavailable())
    }

    fn record_command_history(
        &self,
        command: &PlaybackCommand,
        before: Option<ListeningSample>,
        changed_track: bool,
        after: &PlaybackSnapshot,
    ) {
        let Some(history) = &self.history else {
            return;
        };
        match command {
            PlaybackCommand::CommitTransition | PlaybackCommand::Play => {
                if matches!(command, PlaybackCommand::CommitTransition) {
                    history.finish(before);
                }
                if let Some(sample) = after.listening_sample() {
                    history.started(sample);
                }
            }
            PlaybackCommand::Pause
            | PlaybackCommand::ReleaseTransfer { .. }
            | PlaybackCommand::Seek { .. } => {
                if let Some(mut sample) = after.listening_sample() {
                    sample.playing = false;
                    history.observe(sample, true);
                }
            }
            PlaybackCommand::ReplaceContext { .. }
            | PlaybackCommand::Next
            | PlaybackCommand::Ended
            | PlaybackCommand::ReportError { .. } => {
                history.finish(before);
            }
            PlaybackCommand::RejectTransition { .. } => history.finish(after.listening_sample()),
            PlaybackCommand::Previous | PlaybackCommand::MarkUnavailable { .. }
                if changed_track =>
            {
                history.finish(before);
            }
            _ => {}
        }
    }

    fn record_position_history(
        &self,
        snapshot: &PlaybackSnapshot,
        persist: bool,
        discontinuity: bool,
    ) {
        if let (Some(history), Some(mut sample)) = (&self.history, snapshot.listening_sample()) {
            sample.playing &= !discontinuity;
            history.observe(sample, persist);
        }
    }

    pub(crate) fn finish_reporting(&self) {
        let drained = self.machine.lock().ok().and_then(|mut machine| {
            let reporter = machine.reporter.as_mut()?;
            reporter.finish(false);
            reporter.drain()
        });
        if let Some(drained) = drained {
            tauri::async_runtime::block_on(async {
                let _ = tokio::time::timeout(Duration::from_millis(750), drained).await;
            });
        }
    }

    #[cfg(test)]
    fn dispatch(
        &self,
        request: PlaybackCommandRequest,
    ) -> Result<PlaybackSnapshot, PlaybackCommandError> {
        self.machine.lock().unwrap().dispatch(request)
    }

    fn dispatch_with_history(
        &self,
        request: PlaybackCommandRequest,
    ) -> Result<PlaybackSnapshot, PlaybackCommandError> {
        let mut machine = self
            .machine
            .lock()
            .map_err(|_| PlaybackCommandError::unavailable())?;
        let command = request.command.clone();
        let previous = machine
            .rollback
            .as_ref()
            .map_or(&machine.snapshot, |rollback| &rollback.snapshot);
        let before = previous.listening_sample();
        let previous_track = previous.current.clone();
        let revision = previous.revision;
        let snapshot = machine.dispatch(request)?;
        if revision != snapshot.revision
            && !matches!(
                command,
                PlaybackCommand::SetVolume { .. }
                    | PlaybackCommand::UpdateDuration { .. }
                    | PlaybackCommand::DiscardQueueUndo
            )
        {
            machine.generation = machine.generation.saturating_add(1);
        }
        if !snapshot.transition_pending {
            let changed_track = previous_track != snapshot.current;
            let selected = changed_track
                || matches!(
                    command,
                    PlaybackCommand::CommitTransition
                        | PlaybackCommand::Ended
                        | PlaybackCommand::Next
                        | PlaybackCommand::ReplaceContext { .. }
                );
            if selected {
                machine.occurrence = machine.occurrence.saturating_add(1);
            }
            if selected || (revision != snapshot.revision && command.edits_play_order()) {
                machine.structural_revision = machine.structural_revision.saturating_add(1);
            }
            self.record_command_history(&command, before, changed_track, &snapshot);
            if let Some(reporter) = machine.reporter.as_mut() {
                snapshot.report_playback(reporter, &command, changed_track);
            }
        }
        Ok(snapshot)
    }
}

impl PlaybackSnapshot {
    fn report_playback(
        &self,
        reporter: &mut Reporter,
        command: &PlaybackCommand,
        changed_track: bool,
    ) {
        use PlaybackCommand::*;
        match command {
            CommitTransition | Play => {
                if matches!(command, CommitTransition) {
                    reporter.finish(false);
                }
                if let Some(current) = &self.current {
                    if self.status == PlaybackStatus::Playing {
                        reporter.playing(&current.track_id, self.position_ms);
                    }
                }
            }
            Pause | ReleaseTransfer { .. } | Seek { .. } | Previous if !changed_track => {
                reporter.observe(
                    self.position_ms,
                    self.status == PlaybackStatus::Paused,
                    !matches!(command, Pause),
                );
            }
            ReportError { .. } => reporter.finish(true),
            RejectTransition { .. } | ReplaceContext { .. } | Next | Ended => {
                reporter.finish(false)
            }
            Previous | MarkUnavailable { .. } if changed_track => reporter.finish(false),
            _ => {}
        }
    }
}

impl PlaybackMachine {
    fn dispatch(
        &mut self,
        request: PlaybackCommandRequest,
    ) -> Result<PlaybackSnapshot, PlaybackCommandError> {
        let machine = self;
        if request.expected_revision != machine.snapshot.revision {
            return Err(PlaybackCommandError::stale(machine.snapshot.revision));
        }

        match request.command {
            PlaybackCommand::CommitTransition => return machine.commit_transition(),
            PlaybackCommand::CancelTransition => return machine.restore_transition(None),
            PlaybackCommand::RejectTransition { code, recoverable } => {
                return machine.restore_transition(Some(PlaybackFailure { code, recoverable }))
            }
            _ if machine.rollback.is_some() => {
                return Err(PlaybackCommandError::transition_pending(
                    machine.snapshot.revision,
                ))
            }
            _ => {}
        }

        if matches!(request.command, PlaybackCommand::UndoQueueEdit) {
            return machine.undo_queue_edit();
        }
        if matches!(request.command, PlaybackCommand::DiscardQueueUndo) {
            return Ok(machine.discard_queue_undo());
        }

        let previous = machine.snapshot.clone();
        let previous_queue_undo = machine.queue_undo.clone();
        let requires_confirmation = request.command.requires_transition_confirmation();
        if let PlaybackCommand::DeviceQueue { generation, .. }
        | PlaybackCommand::SkipTo { generation, .. }
        | PlaybackCommand::ReceiveTransfer { generation, .. }
        | PlaybackCommand::ReleaseTransfer { generation, .. } = &request.command
        {
            if *generation != machine.generation {
                return Err(PlaybackCommandError::stale_context(
                    machine.snapshot.revision,
                ));
            }
        }
        let replaces_context = matches!(
            request.command,
            PlaybackCommand::SkipTo { .. }
                | PlaybackCommand::ReplaceContext { .. }
                | PlaybackCommand::ReceiveTransfer { .. }
        );
        let is_queue_edit = request.command.is_queue_edit();
        let can_invalidate_queue_undo = request.command.can_invalidate_queue_undo();
        let mut next = previous.clone();
        let changed = next.apply(request.command)?;
        if changed {
            if is_queue_edit {
                machine.queue_undo = Some(previous.queue.clone());
            } else if can_invalidate_queue_undo
                && (next.context != previous.context
                    || next.current != previous.current
                    || next.queue != previous.queue)
            {
                machine.queue_undo = None;
            }
            next.can_undo_queue_edit = machine.queue_undo.is_some();
            next.revision = next.revision.saturating_add(1);
            if requires_confirmation
                && next.current.is_some()
                && (replaces_context || next.current != previous.current)
            {
                next.transition_pending = true;
                machine.rollback = Some(PlaybackRollback {
                    queue_undo: previous_queue_undo,
                    snapshot: previous,
                });
            }
            machine.snapshot = next;
        }
        Ok(machine.snapshot.clone())
    }

    fn observe_position(
        &mut self,
        observation: PlaybackPositionObservation,
    ) -> Result<PlaybackPositionState, PlaybackCommandError> {
        let snapshot = &mut self.snapshot;
        if observation.expected_revision != snapshot.revision {
            return Err(PlaybackCommandError::stale(snapshot.revision));
        }
        if self.rollback.is_some() {
            return Err(PlaybackCommandError::transition_pending(snapshot.revision));
        }
        validate_id(&observation.track_id, snapshot.revision)?;
        if snapshot
            .current
            .as_ref()
            .is_none_or(|current| current.track_id != observation.track_id)
        {
            return Err(PlaybackCommandError::invalid(
                snapshot.revision,
                "The position observation does not match the current track.",
            ));
        }

        let position_ms = observation.position_ms.min(observation.duration_ms);
        if snapshot.duration_ms != observation.duration_ms || snapshot.position_ms != position_ms {
            snapshot.duration_ms = observation.duration_ms;
            snapshot.position_ms = position_ms;
            snapshot.revision = snapshot.revision.saturating_add(1);
        }
        Ok(PlaybackPositionState {
            duration_ms: snapshot.duration_ms,
            position_ms: snapshot.position_ms,
            revision: snapshot.revision,
        })
    }
    fn discard_queue_undo(&mut self) -> PlaybackSnapshot {
        if self.queue_undo.take().is_some() {
            self.snapshot.can_undo_queue_edit = false;
            self.snapshot.revision = self.snapshot.revision.saturating_add(1);
        }
        self.snapshot.clone()
    }

    fn undo_queue_edit(&mut self) -> Result<PlaybackSnapshot, PlaybackCommandError> {
        let Some(queue) = self.queue_undo.take() else {
            return Err(PlaybackCommandError::invalid(
                self.snapshot.revision,
                "There is no queue edit to undo.",
            ));
        };
        self.snapshot.queue = queue;
        self.snapshot.can_undo_queue_edit = false;
        self.snapshot.revision = self.snapshot.revision.saturating_add(1);
        Ok(self.snapshot.clone())
    }

    fn commit_transition(&mut self) -> Result<PlaybackSnapshot, PlaybackCommandError> {
        if self.rollback.take().is_none() {
            return Err(PlaybackCommandError::no_transition(self.snapshot.revision));
        }
        self.snapshot.transition_pending = false;
        self.snapshot.revision = self.snapshot.revision.saturating_add(1);
        Ok(self.snapshot.clone())
    }

    fn restore_transition(
        &mut self,
        failure: Option<PlaybackFailure>,
    ) -> Result<PlaybackSnapshot, PlaybackCommandError> {
        let Some(rollback) = self.rollback.take() else {
            return Err(PlaybackCommandError::no_transition(self.snapshot.revision));
        };
        let mut snapshot = rollback.snapshot;
        snapshot.revision = self.snapshot.revision.saturating_add(1);
        if let Some(failure) = failure {
            snapshot.error = Some(failure);
            snapshot.status = PlaybackStatus::Paused;
        }
        snapshot.transition_pending = false;
        self.queue_undo = rollback.queue_undo;
        snapshot.can_undo_queue_edit = self.queue_undo.is_some();
        self.snapshot = snapshot;
        Ok(self.snapshot.clone())
    }
}

#[tauri::command]
pub async fn get_playback_snapshot(
    library: State<'_, LibraryState>,
    state: State<'_, PlaybackState>,
) -> Result<PlaybackSnapshot, PlaybackCommandError> {
    library
        .ensure_initialized()
        .await
        .map_err(|_| PlaybackCommandError::unavailable())?;
    state.ensure_restored().await;
    state.snapshot()
}

#[tauri::command]
pub async fn dispatch_playback_command(
    library: State<'_, LibraryState>,
    state: State<'_, PlaybackState>,
    request: PlaybackCommandRequest,
) -> Result<PlaybackSnapshot, PlaybackCommandError> {
    library
        .ensure_initialized()
        .await
        .map_err(|_| PlaybackCommandError::unavailable())?;
    state.ensure_restored().await;
    let expected_revision = request.expected_revision;
    let persist_immediately = request.command.persists_immediately();
    let snapshot = state.dispatch_with_history(request)?;
    if persist_immediately && snapshot.revision > expected_revision && !snapshot.transition_pending
    {
        state.persist(snapshot).await;
        return state.snapshot();
    }
    Ok(snapshot)
}

#[tauri::command]
pub async fn observe_playback_position(
    library: State<'_, LibraryState>,
    state: State<'_, PlaybackState>,
    observation: PlaybackPositionObservation,
) -> Result<PlaybackPositionState, PlaybackCommandError> {
    library
        .ensure_initialized()
        .await
        .map_err(|_| PlaybackCommandError::unavailable())?;
    state.ensure_restored().await;
    state.checkpoint_position(observation).await
}

#[tauri::command]
pub async fn list_play_history(
    library: State<'_, LibraryState>,
    state: State<'_, PlaybackState>,
    query: PlayHistoryQuery,
) -> Result<PlayHistoryPage, PlayHistoryError> {
    library
        .ensure_initialized()
        .await
        .map_err(|_| PlayHistoryError::unavailable())?;
    state.ensure_restored().await;
    state
        .history
        .as_ref()
        .ok_or_else(PlayHistoryError::unavailable)?
        .page(query)
        .await
}

#[tauri::command]
pub async fn clear_play_history(
    library: State<'_, LibraryState>,
    state: State<'_, PlaybackState>,
) -> Result<PlayHistoryMutation, PlayHistoryError> {
    library
        .ensure_initialized()
        .await
        .map_err(|_| PlayHistoryError::unavailable())?;
    state.ensure_restored().await;
    state
        .history
        .as_ref()
        .ok_or_else(PlayHistoryError::unavailable)?
        .clear()
        .await
}

impl PlaybackSnapshot {
    fn listening_sample(&self) -> Option<ListeningSample> {
        let current = self.current.as_ref()?;
        let (instance_key, source) = if let Some(entry_id) = current.queue_entry_id.as_deref() {
            (format!("queue:{entry_id}"), HistorySource::Queue)
        } else {
            (
                format!(
                    "context:{}:{}",
                    current.context_index.unwrap_or_default(),
                    current.track_id
                ),
                HistorySource::Context,
            )
        };
        Some(ListeningSample {
            duration_ms: self.duration_ms,
            instance_key,
            playing: self.status == PlaybackStatus::Playing,
            position_ms: self.position_ms,
            source,
            track_id: current.track_id.clone(),
        })
    }

    pub(super) fn committed_for_persistence(&self) -> Result<Self, &'static str> {
        let mut snapshot = self.clone();
        snapshot.can_undo_queue_edit = false;
        // The renderer can continue a live read only within its current session.
        snapshot.context.epoch = 0;
        snapshot.error = None;
        snapshot.persistence_warning = false;
        snapshot.validate_persisted()?;
        Ok(snapshot)
    }

    pub(super) fn restored_from_persistence(
        mut self,
        available: &HashSet<String>,
    ) -> Result<Self, &'static str> {
        self.validate_persisted()?;
        self.repair_history_occurrences();
        self.revision = u64::try_from(
            self.persistence_revision()?
                .checked_add(1)
                .ok_or("The playback revision is too large to restore.")?,
        )
        .map_err(|_| "The playback revision is too large to restore.")?;
        // Local catalog membership cannot establish whether a remote item still exists.
        let pruned = self.prune_tracks(
            |id| available.contains(id) || JellyfinItemRef::parse(id).is_some(),
            false,
        );
        self.status = if self.current.is_some() {
            PlaybackStatus::Paused
        } else {
            PlaybackStatus::Stopped
        };
        self.persistence_warning = pruned;
        if pruned {
            self.error = Some(PlaybackFailure {
                code: PlaybackErrorCode::Unavailable,
                recoverable: true,
            });
        }
        self.validate_persisted()?;
        Ok(self)
    }

    pub(super) fn referenced_track_ids(&self) -> Vec<String> {
        let mut seen = HashSet::new();
        self.context
            .track_ids
            .iter()
            .chain(self.queue.iter().map(|entry| &entry.track_id))
            .chain(self.history.iter().map(|entry| &entry.track_id))
            .chain(self.current.iter().map(|current| &current.track_id))
            .filter(|track_id| seen.insert(track_id.as_str()))
            .cloned()
            .collect()
    }

    pub(super) fn needs_recovery_checkpoint(&self) -> bool {
        self.persistence_warning
    }

    fn prune_tracks(&mut self, keep: impl Fn(&str) -> bool, allow_repeat: bool) -> bool {
        let previous_lengths = (self.queue.len(), self.history.len());
        self.queue.retain(|entry| keep(&entry.track_id));
        self.history.retain(|entry| keep(&entry.track_id));

        if self.context.track_ids.iter().any(|id| !keep(id)) {
            let mut track_ids = Vec::with_capacity(self.context.track_ids.len());
            let mut new_indexes = vec![None; self.context.track_ids.len()];
            for (old_index, track_id) in std::mem::take(&mut self.context.track_ids)
                .into_iter()
                .enumerate()
            {
                if keep(&track_id) {
                    new_indexes[old_index] = Some(track_ids.len());
                    track_ids.push(track_id);
                }
            }

            // An anchor points to the last retained occurrence at or before its old position.
            // Advancing from that anchor visits the first retained occurrence after it.
            let mut order = Vec::with_capacity(track_ids.len());
            let mut anchors = vec![None; new_indexes.len()];
            let old_cursor = self.context.cursor;
            for (cursor, old_index) in self.context.order.iter().copied().enumerate() {
                if let Some(index) = new_indexes[old_index] {
                    order.push(index);
                }
                anchors[old_index] = order.last().copied();
                if Some(cursor) == old_cursor {
                    self.context.cursor = order.len().checked_sub(1);
                }
            }

            for selection in self.history.iter_mut().chain(self.current.iter_mut()) {
                selection.context_index =
                    selection.context_index.and_then(|index| new_indexes[index]);
                selection.resume_context_index = selection
                    .resume_context_index
                    .and_then(|index| anchors[index]);
            }
            self.context.track_ids = track_ids;
            self.context.order = order;
            self.advance_if_unavailable(&keep, allow_repeat);
            return true;
        }
        self.advance_if_unavailable(&keep, allow_repeat)
            || previous_lengths != (self.queue.len(), self.history.len())
    }

    fn advance_if_unavailable(&mut self, keep: impl Fn(&str) -> bool, allow_repeat: bool) -> bool {
        if self
            .current
            .as_ref()
            .is_none_or(|entry| keep(&entry.track_id))
        {
            return false;
        }
        self.current = None;
        self.advance(allow_repeat);
        self.error = Some(PlaybackFailure {
            code: PlaybackErrorCode::Unavailable,
            recoverable: true,
        });
        true
    }

    pub(super) fn persistence_revision(&self) -> Result<i64, &'static str> {
        i64::try_from(self.revision).map_err(|_| "The playback revision is too large to persist.")
    }

    fn validate_persisted(&self) -> Result<(), &'static str> {
        if self.schema_version != SNAPSHOT_VERSION {
            return Err("The playback snapshot version is unsupported.");
        }
        self.persistence_revision()?;
        if self.transition_pending {
            return Err("A pending playback transition cannot be persisted.");
        }
        if self.can_undo_queue_edit {
            return Err("A session-local queue undo cannot be persisted.");
        }
        if self.context.epoch > self.revision
            || self.context.track_ids.len() > MAX_CONTEXT_TRACKS
            || self.context.order.len() != self.context.track_ids.len()
        {
            return Err("The persisted playback context is invalid.");
        }
        if self.queue.len() > MAX_QUEUE_ENTRIES || self.history.len() > MAX_HISTORY_ENTRIES {
            return Err("The persisted playback collections are too large.");
        }
        if self.volume_percent > 100 || self.position_ms > self.duration_ms {
            return Err("The persisted playback values are out of range.");
        }
        if self
            .context
            .track_ids
            .iter()
            .any(|track_id| !is_valid_id(track_id))
        {
            return Err("The persisted playback context contains an invalid identifier.");
        }

        let mut seen_order = vec![false; self.context.track_ids.len()];
        for index in &self.context.order {
            let Some(seen) = seen_order.get_mut(*index) else {
                return Err("The persisted playback order is invalid.");
            };
            if *seen {
                return Err("The persisted playback order contains duplicates.");
            }
            *seen = true;
        }
        if self
            .context
            .cursor
            .is_some_and(|cursor| cursor >= self.context.order.len())
        {
            return Err("The persisted playback cursor is invalid.");
        }

        let mut queue_ids = HashSet::with_capacity(self.queue.len());
        for entry in &self.queue {
            if !is_valid_id(&entry.entry_id)
                || !is_valid_id(&entry.track_id)
                || !queue_ids.insert(entry.entry_id.as_str())
            {
                return Err("The persisted playback queue is invalid.");
            }
        }
        if let Some(current) = &self.current {
            self.validate_selection(current)?;
            if current.context_index.is_some()
                && current.context_index != self.context_current_index()
            {
                return Err("The persisted current selection does not match its context cursor.");
            }
            if current.queue_entry_id.is_some()
                && current.resume_context_index != self.context_current_index()
            {
                return Err("The persisted queued selection has an invalid context anchor.");
            }
            if current
                .queue_entry_id
                .as_deref()
                .is_some_and(|entry_id| queue_ids.contains(entry_id))
            {
                return Err("The current queue entry is still present in the upcoming queue.");
            }
        }
        for selection in &self.history {
            self.validate_selection(selection)?;
        }
        Ok(())
    }

    fn validate_selection(&self, selection: &PlaybackSelection) -> Result<(), &'static str> {
        if !is_valid_id(&selection.track_id) {
            return Err("A persisted playback selection has an invalid track identifier.");
        }
        match (
            selection.context_index,
            selection.queue_entry_id.as_deref(),
            selection.resume_context_index,
        ) {
            (Some(context_index), None, None)
                if self.context.track_ids.get(context_index) == Some(&selection.track_id) =>
            {
                Ok(())
            }
            (None, Some(entry_id), resume_context_index)
                if is_valid_id(entry_id)
                    && resume_context_index
                        .is_none_or(|index| index < self.context.track_ids.len()) =>
            {
                Ok(())
            }
            _ => Err("A persisted playback selection is structurally invalid."),
        }
    }

    fn apply(&mut self, command: PlaybackCommand) -> Result<bool, PlaybackCommandError> {
        match command {
            PlaybackCommand::ReceiveTransfer {
                paused,
                track_ids,
                position_ms,
                duration_ms,
                ..
            } => {
                if track_ids.is_empty()
                    || track_ids.len() > MAX_CONTEXT_TRACKS
                    || position_ms >= duration_ms
                    || track_ids
                        .iter()
                        .any(|id| JellyfinItemRef::parse(id).is_none())
                {
                    return Err(PlaybackCommandError::invalid(
                        self.revision,
                        "Invalid transfer.",
                    ));
                }
                // The sender already materialized the playing order, including repeats.
                self.shuffle.enabled = false;
                self.repeat_mode = RepeatMode::Off;
                self.queue.clear();
                self.replace_context(track_ids, 0, !paused)?;
                self.duration_ms = duration_ms;
                self.position_ms = position_ms;
                Ok(true)
            }
            PlaybackCommand::ReleaseTransfer { position_ms, .. } => {
                if self.current.is_none() || position_ms >= self.duration_ms {
                    return Err(PlaybackCommandError::invalid(
                        self.revision,
                        "Invalid transfer position.",
                    ));
                }
                self.status = PlaybackStatus::Paused;
                self.position_ms = position_ms;
                Ok(true)
            }
            PlaybackCommand::ReplaceContext {
                autoplay,
                start_index,
                track_ids,
            } => self.replace_context(track_ids, start_index, autoplay),
            PlaybackCommand::ExtendContext {
                context_epoch,
                expected_length,
                track_ids,
            } => self.extend_context(context_epoch, expected_length, track_ids),
            PlaybackCommand::DeviceQueue {
                track_ids,
                batch,
                play_next,
                ..
            } => {
                let count = track_ids.len();
                let entries = track_ids
                    .into_iter()
                    .enumerate()
                    .map(|(index, track_id)| QueueEntry {
                        entry_id: format!("{batch}-{index}"),
                        track_id,
                    })
                    .collect();
                let changed = self.enqueue(entries)?;
                if play_next {
                    self.queue.rotate_right(count);
                }
                Ok(changed)
            }
            PlaybackCommand::Enqueue { entries } => self.enqueue(entries),
            PlaybackCommand::RemoveQueueEntry { entry_id } => self.remove_queue_entry(&entry_id),
            PlaybackCommand::MoveQueueEntry {
                before_entry_id,
                entry_id,
            } => self.move_queue_entry(&entry_id, before_entry_id.as_deref()),
            PlaybackCommand::ClearUpcoming => Ok(if self.queue.is_empty() {
                false
            } else {
                self.queue.clear();
                true
            }),
            PlaybackCommand::UndoQueueEdit | PlaybackCommand::DiscardQueueUndo => {
                unreachable!("queue undo commands are handled by PlaybackMachine")
            }
            PlaybackCommand::Play => Ok(
                if self.current.is_some() && self.status != PlaybackStatus::Playing {
                    self.status = PlaybackStatus::Playing;
                    self.error = None;
                    true
                } else {
                    false
                },
            ),
            PlaybackCommand::Pause => Ok(if self.status == PlaybackStatus::Playing {
                self.status = PlaybackStatus::Paused;
                true
            } else {
                false
            }),
            PlaybackCommand::Seek { position_ms } => {
                let position_ms = position_ms.min(self.duration_ms);
                Ok(if self.position_ms == position_ms {
                    false
                } else {
                    self.position_ms = position_ms;
                    true
                })
            }
            PlaybackCommand::UpdateDuration { duration_ms } => {
                Ok(if self.duration_ms == duration_ms {
                    false
                } else {
                    self.duration_ms = duration_ms;
                    self.position_ms = self.position_ms.min(duration_ms);
                    true
                })
            }
            PlaybackCommand::SkipTo { steps, .. } => {
                if steps == 0 || steps > MAX_CONTEXT_TRACKS {
                    return Err(PlaybackCommandError::invalid(
                        self.revision,
                        "Invalid queue selection.",
                    ));
                }
                for _ in 0..steps {
                    self.advance(true);
                    if self.current.is_none() {
                        return Err(PlaybackCommandError::invalid(
                            self.revision,
                            "Queue changed.",
                        ));
                    }
                }
                Ok(true)
            }
            PlaybackCommand::Next => Ok(self.advance(true)),
            PlaybackCommand::Previous => Ok(self.previous()),
            PlaybackCommand::Ended => Ok(
                if self.repeat_mode == RepeatMode::One && self.current.is_some() {
                    self.position_ms = 0;
                    self.error = None;
                    true
                } else {
                    self.advance(true)
                },
            ),
            PlaybackCommand::SetRepeat { repeat_mode } => Ok(if self.repeat_mode == repeat_mode {
                false
            } else {
                self.repeat_mode = repeat_mode;
                true
            }),
            PlaybackCommand::SetShuffle { enabled, seed } => self.set_shuffle(enabled, seed),
            PlaybackCommand::MarkUnavailable { track_id } => self.mark_unavailable(&track_id),
            PlaybackCommand::ReportError { code, recoverable } => {
                let failure = PlaybackFailure { code, recoverable };
                Ok(
                    if self.error.as_ref() == Some(&failure)
                        && self.status == PlaybackStatus::Paused
                    {
                        false
                    } else {
                        self.error = Some(failure);
                        self.status = PlaybackStatus::Paused;
                        true
                    },
                )
            }
            PlaybackCommand::CommitTransition
            | PlaybackCommand::CancelTransition
            | PlaybackCommand::RejectTransition { .. } => {
                unreachable!("transition commands are handled by PlaybackMachine")
            }
            PlaybackCommand::ClearError => Ok(self.error.take().is_some()),
            PlaybackCommand::SetVolume {
                muted,
                volume_percent,
            } => {
                if volume_percent > 100 {
                    return Err(PlaybackCommandError::invalid(
                        self.revision,
                        "Volume must be between 0 and 100.",
                    ));
                }
                Ok(
                    if self.muted == muted && self.volume_percent == volume_percent {
                        false
                    } else {
                        self.muted = muted;
                        self.volume_percent = volume_percent;
                        true
                    },
                )
            }
        }
    }

    fn replace_context(
        &mut self,
        track_ids: Vec<String>,
        start_index: usize,
        autoplay: bool,
    ) -> Result<bool, PlaybackCommandError> {
        validate_ids(&track_ids, MAX_CONTEXT_TRACKS, self.revision)?;
        if track_ids.is_empty() {
            if start_index != 0 {
                return Err(PlaybackCommandError::invalid(
                    self.revision,
                    "An empty context must start at index zero.",
                ));
            }
        } else if start_index >= track_ids.len() {
            return Err(PlaybackCommandError::invalid(
                self.revision,
                "The start index is outside the playback context.",
            ));
        }

        let order = playback_order(track_ids.len(), self.shuffle.enabled, self.shuffle.seed);
        let cursor = (!track_ids.is_empty()).then(|| {
            order
                .iter()
                .position(|index| *index == start_index)
                .expect("playback order contains every context index")
        });
        self.context = PlaybackContext {
            cursor,
            epoch: self.revision.saturating_add(1),
            order,
            track_ids,
        };
        self.current = self.context_selection();
        self.history.clear();
        self.position_ms = 0;
        self.duration_ms = 0;
        self.error = None;
        self.status = if self.current.is_none() {
            PlaybackStatus::Stopped
        } else if autoplay {
            PlaybackStatus::Playing
        } else {
            PlaybackStatus::Paused
        };
        Ok(true)
    }

    fn extend_context(
        &mut self,
        epoch: u64,
        expected_length: usize,
        track_ids: Vec<String>,
    ) -> Result<bool, PlaybackCommandError> {
        let start = self.context.track_ids.len();
        if epoch == 0 || epoch != self.context.epoch || expected_length != start || start == 0 {
            return Err(PlaybackCommandError::stale_context(self.revision));
        }
        validate_ids(
            &track_ids,
            MAX_CONTEXT_TRACKS.saturating_sub(start),
            self.revision,
        )?;
        if track_ids.is_empty() {
            return Ok(false);
        }
        let mut seen: std::collections::HashSet<&str> =
            self.context.track_ids.iter().map(String::as_str).collect();
        if track_ids.iter().any(|id| !seen.insert(id)) {
            return Err(PlaybackCommandError::invalid(
                self.revision,
                "The next page overlaps the current playback context.",
            ));
        }
        self.context.order.extend(
            playback_order(
                track_ids.len(),
                self.shuffle.enabled,
                self.shuffle.seed ^ start as u64,
            )
            .into_iter()
            .map(|index| start + index),
        );
        self.context.track_ids.extend(track_ids);
        Ok(true)
    }

    fn enqueue(&mut self, entries: Vec<QueueEntry>) -> Result<bool, PlaybackCommandError> {
        if entries.is_empty() {
            return Ok(false);
        }
        if self.queue.len().saturating_add(entries.len()) > MAX_QUEUE_ENTRIES {
            return Err(PlaybackCommandError::invalid(
                self.revision,
                "The playback queue is full.",
            ));
        }
        for entry in &entries {
            validate_id(&entry.entry_id, self.revision)?;
            validate_id(&entry.track_id, self.revision)?;
        }
        let mut entry_ids: HashSet<_> = self
            .live_queue_ids()
            .chain(
                self.history
                    .iter()
                    .filter_map(|entry| entry.queue_entry_id.as_deref()),
            )
            .collect();
        for entry in &entries {
            if !entry_ids.insert(entry.entry_id.as_str()) {
                return Err(PlaybackCommandError::invalid(
                    self.revision,
                    "Queue entry IDs must be unique.",
                ));
            }
        }
        self.queue.extend(entries);
        Ok(true)
    }

    fn live_queue_ids(&self) -> impl Iterator<Item = &str> {
        self.queue
            .iter()
            .map(|entry| entry.entry_id.as_str())
            .chain(
                self.current
                    .iter()
                    .filter_map(|entry| entry.queue_entry_id.as_deref()),
            )
    }

    fn repair_history_occurrences(&mut self) {
        // Older producers could reuse the ID of a consumed occurrence. Preserve the visible
        // queue and repair only ambiguous history IDs, so Previous can restore each one.
        let mut used: HashSet<_> = self.live_queue_ids().collect();
        let collisions: Vec<_> = self
            .history
            .iter()
            .enumerate()
            .rev()
            .filter_map(|(i, entry)| {
                let id = entry.queue_entry_id.as_deref()?;
                (!used.insert(id)).then_some(i)
            })
            .collect();
        if collisions.is_empty() {
            return;
        }
        let replacements: Vec<_> = (0..)
            .map(|i| format!("restored-{i}"))
            .filter(|id| !used.contains(id.as_str()))
            .take(collisions.len())
            .collect();
        for (i, id) in collisions.into_iter().zip(replacements) {
            self.history[i].queue_entry_id = Some(id);
        }
    }

    fn remove_queue_entry(&mut self, entry_id: &str) -> Result<bool, PlaybackCommandError> {
        validate_id(entry_id, self.revision)?;
        let original_len = self.queue.len();
        self.queue.retain(|entry| entry.entry_id != entry_id);
        Ok(self.queue.len() != original_len)
    }

    fn move_queue_entry(
        &mut self,
        entry_id: &str,
        before_entry_id: Option<&str>,
    ) -> Result<bool, PlaybackCommandError> {
        validate_id(entry_id, self.revision)?;
        if let Some(before_entry_id) = before_entry_id {
            validate_id(before_entry_id, self.revision)?;
            if entry_id == before_entry_id {
                return Ok(false);
            }
        }
        let Some(from) = self
            .queue
            .iter()
            .position(|entry| entry.entry_id == entry_id)
        else {
            return Ok(false);
        };
        let entry = self.queue.remove(from);
        let to = match before_entry_id {
            Some(target) => self
                .queue
                .iter()
                .position(|candidate| candidate.entry_id == target)
                .ok_or_else(|| {
                    PlaybackCommandError::invalid(
                        self.revision,
                        "The target queue entry does not exist.",
                    )
                })?,
            None => self.queue.len(),
        };
        self.queue.insert(to, entry);
        Ok(from != to)
    }

    fn set_shuffle(&mut self, enabled: bool, seed: u64) -> Result<bool, PlaybackCommandError> {
        let seed = seed.max(1);
        if self.shuffle.enabled == enabled && self.shuffle.seed == seed {
            return Ok(false);
        }
        let current_context_index = self
            .current
            .as_ref()
            .and_then(|current| current.context_index.or(current.resume_context_index))
            .or_else(|| self.context_current_index());
        self.shuffle = ShuffleState { enabled, seed };
        self.context.order = playback_order(self.context.track_ids.len(), enabled, seed);
        self.context.cursor = current_context_index.and_then(|current| {
            self.context
                .order
                .iter()
                .position(|candidate| *candidate == current)
        });
        if let Some(current) = self.current.as_mut() {
            if current.queue_entry_id.is_some() {
                current.resume_context_index = current_context_index;
            }
        }
        Ok(true)
    }

    fn mark_unavailable(&mut self, track_id: &str) -> Result<bool, PlaybackCommandError> {
        validate_id(track_id, self.revision)?;
        Ok(self.prune_tracks(|id| id != track_id, true))
    }

    fn previous_from_history(&self) -> Option<&PlaybackSelection> {
        let current = self.current.as_ref()?;
        if self.position_ms > PREVIOUS_RESTART_THRESHOLD_MS
            || (self.queue.len() >= MAX_QUEUE_ENTRIES && current.queue_entry_id.is_some())
        {
            return None;
        }
        self.history.last()
    }

    fn previous(&mut self) -> bool {
        if self.current.is_none() {
            return false;
        }
        if self.previous_from_history().is_none() {
            let changed = self.position_ms != 0 || self.error.is_some();
            self.position_ms = 0;
            self.error = None;
            return changed;
        }
        let previous = self.history.pop().expect("history is nonempty");
        if let Some(current) = self.current.as_ref() {
            if let Some(entry_id) = current.queue_entry_id.as_ref() {
                self.queue.insert(
                    0,
                    QueueEntry {
                        entry_id: entry_id.clone(),
                        track_id: current.track_id.clone(),
                    },
                );
            }
        }
        self.context.cursor = previous
            .context_index
            .or(previous.resume_context_index)
            .and_then(|index| {
                self.context
                    .order
                    .iter()
                    .position(|candidate| *candidate == index)
            });
        self.current = Some(previous);
        self.position_ms = 0;
        self.duration_ms = 0;
        self.error = None;
        self.status = PlaybackStatus::Playing;
        true
    }

    fn advance(&mut self, from_ended: bool) -> bool {
        if let Some(current) = self.current.take() {
            self.history.push(current);
            if self.history.len() > MAX_HISTORY_ENTRIES {
                self.history.remove(0);
            }
        }
        self.position_ms = 0;
        self.duration_ms = 0;
        self.error = None;

        if !self.queue.is_empty() {
            let entry = self.queue.remove(0);
            self.current = Some(PlaybackSelection {
                context_index: None,
                queue_entry_id: Some(entry.entry_id),
                resume_context_index: self.context_current_index(),
                track_id: entry.track_id,
            });
            self.status = PlaybackStatus::Playing;
            return true;
        }

        self.select_next_context(from_ended)
    }

    fn select_next_context(&mut self, allow_repeat: bool) -> bool {
        let next_cursor = match self.context.cursor {
            Some(cursor) if cursor + 1 < self.context.order.len() => Some(cursor + 1),
            Some(_) if allow_repeat && self.repeat_mode == RepeatMode::All => Some(0),
            None if !self.context.order.is_empty() => Some(0),
            _ => None,
        };
        self.context.cursor = next_cursor;
        self.current = self.context_selection();
        self.status = if self.current.is_some() {
            PlaybackStatus::Playing
        } else {
            PlaybackStatus::Stopped
        };
        true
    }

    fn context_selection(&self) -> Option<PlaybackSelection> {
        let context_index = *self.context.order.get(self.context.cursor?)?;
        Some(PlaybackSelection {
            context_index: Some(context_index),
            queue_entry_id: None,
            resume_context_index: None,
            track_id: self.context.track_ids.get(context_index)?.clone(),
        })
    }

    fn context_current_index(&self) -> Option<usize> {
        self.context
            .cursor
            .and_then(|cursor| self.context.order.get(cursor).copied())
    }
}

impl PlaybackCommand {
    fn persists_immediately(&self) -> bool {
        matches!(
            self,
            Self::ReleaseTransfer { .. }
                | Self::ReplaceContext { .. }
                | Self::ExtendContext { .. }
                | Self::DeviceQueue { .. }
                | Self::Enqueue { .. }
                | Self::RemoveQueueEntry { .. }
                | Self::MoveQueueEntry { .. }
                | Self::ClearUpcoming
                | Self::UndoQueueEdit
                | Self::Play
                | Self::Pause
                | Self::SkipTo { .. }
                | Self::Next
                | Self::Previous
                | Self::Ended
                | Self::SetRepeat { .. }
                | Self::SetShuffle { .. }
                | Self::MarkUnavailable { .. }
                | Self::CommitTransition
                | Self::SetVolume { .. }
        )
    }

    fn requires_transition_confirmation(&self) -> bool {
        match self {
            Self::ReplaceContext { autoplay, .. } => *autoplay,
            Self::SkipTo { .. }
            | Self::ReceiveTransfer { .. }
            | Self::Next
            | Self::Previous
            | Self::Ended
            | Self::MarkUnavailable { .. } => true,
            _ => false,
        }
    }

    fn edits_play_order(&self) -> bool {
        self.is_queue_edit()
            || matches!(
                self,
                Self::ExtendContext { .. }
                    | Self::UndoQueueEdit
                    | Self::SetRepeat { .. }
                    | Self::SetShuffle { .. }
                    | Self::MarkUnavailable { .. }
            )
    }

    fn is_queue_edit(&self) -> bool {
        matches!(
            self,
            Self::DeviceQueue { .. }
                | Self::Enqueue { .. }
                | Self::RemoveQueueEntry { .. }
                | Self::MoveQueueEntry { .. }
                | Self::ClearUpcoming
        )
    }

    fn can_invalidate_queue_undo(&self) -> bool {
        matches!(
            self,
            Self::SkipTo { .. }
                | Self::ReceiveTransfer { .. }
                | Self::ReplaceContext { .. }
                | Self::Next
                | Self::Previous
                | Self::Ended
                | Self::MarkUnavailable { .. }
        )
    }
}

fn validate_ids(ids: &[String], maximum: usize, revision: u64) -> Result<(), PlaybackCommandError> {
    if ids.len() > maximum {
        return Err(PlaybackCommandError::invalid(
            revision,
            "The playback context is too large.",
        ));
    }
    for id in ids {
        validate_id(id, revision)?;
    }
    Ok(())
}

fn validate_id(id: &str, revision: u64) -> Result<(), PlaybackCommandError> {
    if !is_valid_id(id) {
        return Err(PlaybackCommandError::invalid(
            revision,
            "Playback identifiers must be opaque, present, and bounded.",
        ));
    }
    Ok(())
}

fn is_valid_id(id: &str) -> bool {
    JellyfinItemRef::parse(id).is_some()
        || (!id.is_empty()
            && id.len() <= MAX_IDENTIFIER_LENGTH
            && id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_')))
}

fn playback_order(length: usize, shuffle: bool, seed: u64) -> Vec<usize> {
    let mut order = (0..length).collect::<Vec<_>>();
    if !shuffle || length < 2 {
        return order;
    }
    let mut state = seed.max(1);
    for index in (1..length).rev() {
        state = state
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        order.swap(index, (state as usize) % (index + 1));
    }
    order
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Barrier};

    fn request(revision: u64, command: PlaybackCommand) -> PlaybackCommandRequest {
        PlaybackCommandRequest {
            command,
            expected_revision: revision,
        }
    }

    fn replace(track_ids: &[&str], start_index: usize) -> PlaybackCommand {
        PlaybackCommand::ReplaceContext {
            autoplay: true,
            start_index,
            track_ids: track_ids.iter().map(|id| (*id).to_string()).collect(),
        }
    }

    fn queue(entry_id: &str, track_id: &str) -> QueueEntry {
        QueueEntry {
            entry_id: entry_id.to_string(),
            track_id: track_id.to_string(),
        }
    }

    fn current(snapshot: &PlaybackSnapshot) -> Option<&str> {
        snapshot
            .current
            .as_ref()
            .map(|current| current.track_id.as_str())
    }

    fn dispatch_committed(state: &PlaybackState, command: PlaybackCommand) -> PlaybackSnapshot {
        let revision = state.snapshot().expect("snapshot").revision;
        let snapshot = state
            .dispatch(request(revision, command))
            .expect("dispatch command");
        if snapshot.transition_pending {
            state
                .dispatch(request(
                    snapshot.revision,
                    PlaybackCommand::CommitTransition,
                ))
                .expect("commit transition")
        } else {
            snapshot
        }
    }

    #[test]
    fn reports_committed_jellyfin_occurrences_and_coalesces_only_playhead_ticks() {
        use crate::jellyfin::{
            integration_tests::{fixture, tracks},
            DesktopAudioRequest,
        };
        use PlaybackCommand::*;
        tauri::async_runtime::block_on(async {
            let (remote, fixture, task) = fixture().await;
            let track = remote.query(tracks("a1")).await.unwrap().items[0]
                .id
                .clone();
            let state = PlaybackState::default();
            state.machine.lock().unwrap().reporter = Some(Reporter::new(remote.clone()));
            let send = |command| {
                state
                    .dispatch_with_history(request(state.snapshot().unwrap().revision, command))
                    .unwrap()
            };
            let drain = || {
                state
                    .machine
                    .lock()
                    .unwrap()
                    .reporter
                    .as_ref()
                    .unwrap()
                    .drain()
                    .unwrap()
            };
            send(replace(&["local", &track, &track], 0));
            send(CommitTransition);
            send(Next);
            remote
                .desktop_audio(
                    &track,
                    DesktopAudioRequest {
                        start_ms: None,
                        stream_id: Some("run-1".into()),
                    },
                    &Default::default(),
                )
                .await
                .unwrap();
            send(CancelTransition);
            send(Next);
            drain().await.unwrap();
            assert!(fixture.reports.lock().unwrap().is_empty());
            send(CommitTransition);
            for tick in 1..=40 {
                state
                    .checkpoint_position(PlaybackPositionObservation {
                        duration_ms: 120_000,
                        position_ms: tick * 250,
                        expected_revision: state.snapshot().unwrap().revision,
                        discontinuity: tick == 20,
                        track_id: track.clone(),
                    })
                    .await
                    .unwrap();
            }
            send(Pause);
            send(Pause);
            send(Play);
            send(Next);
            send(CommitTransition);
            send(SetRepeat {
                repeat_mode: RepeatMode::One,
            });
            send(Ended);
            send(Play);
            send(replace(&["local"], 0));
            send(CommitTransition);
            drain().await.unwrap();
            let reports = fixture.reports.lock().unwrap();
            let paths = reports
                .iter()
                .map(|(path, _)| path.as_str())
                .collect::<Vec<_>>();
            let start = "/Sessions/Playing";
            let progress = "/Sessions/Playing/Progress";
            let stop = "/Sessions/Playing/Stopped";
            assert_eq!(
                paths,
                [start, progress, progress, progress, stop, start, stop, start, stop]
            );
            assert!(reports.iter().all(|(_, body)| body["ItemId"] == "aa"));
            assert_eq!(reports[1].1["PositionTicks"], 50_000_000);
            assert_eq!(reports[2].1["IsPaused"], true);
            assert_eq!(reports[3].1["IsPaused"], false);
            assert_eq!(reports[4].1["PositionTicks"], 100_000_000);
            assert_eq!(reports[0].1["PlaySessionId"], reports[4].1["PlaySessionId"]);
            assert_ne!(reports[0].1["PlaySessionId"], reports[5].1["PlaySessionId"]);
            assert_ne!(reports[5].1["PlaySessionId"], reports[7].1["PlaySessionId"]);
            task.abort();
        });
    }

    #[test]
    fn command_request_deserializes_camel_case_variant_fields() {
        let request: PlaybackCommandRequest = serde_json::from_value(serde_json::json!({
            "command": {
                "type": "replaceContext",
                "autoplay": true,
                "startIndex": 1,
                "trackIds": ["track-one", "track-two"]
            },
            "expectedRevision": 4
        }))
        .expect("camel-case playback command request");

        assert_eq!(request.expected_revision, 4);
        assert!(matches!(
            request.command,
            PlaybackCommand::ReplaceContext {
                autoplay: true,
                start_index: 1,
                track_ids
            } if track_ids == ["track-one", "track-two"]
        ));
    }

    #[test]
    fn extending_a_context_preserves_the_playing_order_and_rejects_obsolete_pages() {
        for shuffle in [false, true] {
            for start_index in 0..4 {
                for queued in [false, true] {
                    let state = PlaybackState::default();
                    dispatch_committed(
                        &state,
                        PlaybackCommand::SetShuffle {
                            enabled: shuffle,
                            seed: 13,
                        },
                    );
                    let seed =
                        dispatch_committed(&state, replace(&["a", "b", "c", "d"], start_index));
                    let before = if queued {
                        dispatch_committed(
                            &state,
                            PlaybackCommand::Enqueue {
                                entries: vec![queue("queue-entry", "q")],
                            },
                        )
                    } else {
                        seed.clone()
                    };
                    let command = |length, ids: &[&str]| PlaybackCommand::ExtendContext {
                        context_epoch: seed.context.epoch,
                        expected_length: length,
                        track_ids: ids.iter().map(ToString::to_string).collect(),
                    };
                    let duplicate = state
                        .dispatch(request(before.revision, command(4, &["e", "b"])))
                        .expect_err("reject an overlapping page");
                    assert_eq!(duplicate.code, "invalid_command");
                    assert_eq!(state.snapshot().unwrap(), before);

                    let extended = dispatch_committed(&state, command(4, &["e", "f"]));
                    assert_eq!(extended.current, before.current);
                    assert_eq!(extended.history, before.history);
                    assert_eq!(extended.queue, before.queue);
                    assert_eq!(extended.position_ms, before.position_ms);
                    assert_eq!(extended.can_undo_queue_edit, before.can_undo_queue_edit);
                    assert_eq!(extended.context.cursor, before.context.cursor);
                    assert_eq!(&extended.context.order[..4], &before.context.order);
                    assert_eq!(extended.context.track_ids, ["a", "b", "c", "d", "e", "f"]);
                    let checkpoint = extended.committed_for_persistence().expect("checkpoint");
                    assert_eq!(checkpoint.context.track_ids, extended.context.track_ids);
                    let persisted =
                        serde_json::to_value(&checkpoint).expect("serialize checkpoint");
                    assert!(persisted["context"].get("epoch").is_none());
                    assert_eq!(
                        serde_json::from_value::<PlaybackSnapshot>(persisted)
                            .expect("read checkpoint"),
                        checkpoint
                    );
                    let duplicate_page = state
                        .dispatch(request(extended.revision, command(4, &["e", "f"])))
                        .expect_err("reject duplicate delivery");
                    assert_eq!(duplicate_page.code, "stale_context");

                    let replaced =
                        dispatch_committed(&state, replace(&["a", "b", "c", "d"], start_index));
                    let stale = state
                        .dispatch(request(replaced.revision, command(4, &["g"])))
                        .expect_err("reject a previous activation of the same results");
                    assert_eq!(stale.code, "stale_context");
                    assert_eq!(state.snapshot().unwrap(), replaced);
                }
            }
        }
    }

    #[test]
    fn revision_conflicts_and_invalid_commands_do_not_mutate_state() {
        let state = PlaybackState::default();
        let first = dispatch_committed(&state, replace(&["one"], 0));
        assert_eq!(first.revision, 2);

        let stale = state
            .dispatch(request(0, PlaybackCommand::Pause))
            .expect_err("stale");
        assert_eq!(stale.code, "stale_revision");
        assert_eq!(state.snapshot().expect("snapshot"), first);

        let invalid = state
            .dispatch(request(
                first.revision,
                PlaybackCommand::SetVolume {
                    muted: false,
                    volume_percent: 101,
                },
            ))
            .expect_err("invalid volume");
        assert_eq!(invalid.code, "invalid_command");
        assert_eq!(state.snapshot().expect("snapshot"), first);
    }

    #[test]
    fn queue_entries_preserve_duplicates_and_take_precedence() {
        let state = PlaybackState::default();
        dispatch_committed(&state, replace(&["one", "two"], 0));
        dispatch_committed(
            &state,
            PlaybackCommand::Enqueue {
                entries: vec![queue("q1", "bonus"), queue("q2", "bonus")],
            },
        );

        let first = dispatch_committed(&state, PlaybackCommand::Next);
        assert_eq!(current(&first), Some("bonus"));
        assert_eq!(
            first
                .current
                .as_ref()
                .and_then(|item| item.queue_entry_id.as_deref()),
            Some("q1")
        );
        assert_eq!(first.queue, vec![queue("q2", "bonus")]);

        let second = dispatch_committed(&state, PlaybackCommand::Ended);
        assert_eq!(
            second
                .current
                .as_ref()
                .and_then(|item| item.queue_entry_id.as_deref()),
            Some("q2")
        );
        assert!(second.queue.is_empty());

        let context = dispatch_committed(&state, PlaybackCommand::Ended);
        assert_eq!(current(&context), Some("two"));
    }

    #[test]
    fn repeat_modes_apply_only_at_ended_boundaries() {
        let state = PlaybackState::default();
        dispatch_committed(&state, replace(&["one", "two"], 1));
        dispatch_committed(
            &state,
            PlaybackCommand::SetRepeat {
                repeat_mode: RepeatMode::One,
            },
        );
        let same = dispatch_committed(&state, PlaybackCommand::Ended);
        assert_eq!(current(&same), Some("two"));

        let stopped = dispatch_committed(&state, PlaybackCommand::Next);
        assert_eq!(current(&stopped), None);
        assert_eq!(stopped.status, PlaybackStatus::Stopped);

        dispatch_committed(&state, replace(&["one", "two"], 1));
        dispatch_committed(
            &state,
            PlaybackCommand::SetRepeat {
                repeat_mode: RepeatMode::All,
            },
        );
        let wrapped = dispatch_committed(&state, PlaybackCommand::Next);
        assert_eq!(current(&wrapped), Some("one"));
    }

    #[test]
    fn shuffle_is_deterministic_and_preserves_the_current_track() {
        let state = PlaybackState::default();
        dispatch_committed(&state, replace(&["a", "b", "c", "d"], 2));
        let shuffled = dispatch_committed(
            &state,
            PlaybackCommand::SetShuffle {
                enabled: true,
                seed: 42,
            },
        );
        assert_eq!(current(&shuffled), Some("c"));
        assert_eq!(shuffled.context.order, playback_order(4, true, 42));
        assert_ne!(shuffled.context.order, vec![0, 1, 2, 3]);

        let other = PlaybackState::default();
        dispatch_committed(&other, replace(&["a", "b", "c", "d"], 2));
        let same = dispatch_committed(
            &other,
            PlaybackCommand::SetShuffle {
                enabled: true,
                seed: 42,
            },
        );
        assert_eq!(shuffled.context.order, same.context.order);
    }

    #[test]
    fn previous_restarts_then_walks_actual_history() {
        let state = PlaybackState::default();
        dispatch_committed(&state, replace(&["one", "two"], 0));
        dispatch_committed(&state, PlaybackCommand::Next);
        dispatch_committed(
            &state,
            PlaybackCommand::UpdateDuration {
                duration_ms: 60_000,
            },
        );
        dispatch_committed(
            &state,
            PlaybackCommand::Seek {
                position_ms: 11_000,
            },
        );

        let restarted = dispatch_committed(&state, PlaybackCommand::Previous);
        assert_eq!(current(&restarted), Some("two"));
        assert_eq!(restarted.position_ms, 0);
        let previous = dispatch_committed(&state, PlaybackCommand::Previous);
        assert_eq!(current(&previous), Some("one"));
    }

    #[test]
    fn previous_and_next_do_not_lose_consumed_queue_entries() {
        let state = PlaybackState::default();
        dispatch_committed(&state, replace(&["one", "two"], 0));
        dispatch_committed(
            &state,
            PlaybackCommand::Enqueue {
                entries: vec![queue("q1", "bonus-one"), queue("q2", "bonus-two")],
            },
        );
        dispatch_committed(&state, PlaybackCommand::Next);
        dispatch_committed(&state, PlaybackCommand::Ended);

        let previous = dispatch_committed(&state, PlaybackCommand::Previous);
        assert_eq!(current(&previous), Some("bonus-one"));
        assert_eq!(previous.queue, vec![queue("q2", "bonus-two")]);

        let replayed = dispatch_committed(&state, PlaybackCommand::Next);
        assert_eq!(current(&replayed), Some("bonus-two"));
        let context = dispatch_committed(&state, PlaybackCommand::Ended);
        assert_eq!(current(&context), Some("two"));
    }

    #[test]
    fn restore_preserves_occurrences_and_following_play_order_for_every_availability_mask() {
        let ids = ["a", "b", "a", "c"];
        let distinct = ["a", "b", "c", "queued", "other"];
        for seed in [None, Some(1), Some(11), Some(29)] {
            for selected in 0..ids.len() {
                let state = PlaybackState::default();
                if let Some(seed) = seed {
                    dispatch_committed(
                        &state,
                        PlaybackCommand::SetShuffle {
                            enabled: true,
                            seed,
                        },
                    );
                }
                let context = dispatch_committed(&state, replace(&ids, selected));
                let queue_entries = vec![
                    queue("first", "queued"),
                    queue("second", "queued"),
                    queue("third", "other"),
                ];
                dispatch_committed(
                    &state,
                    PlaybackCommand::Enqueue {
                        entries: queue_entries.clone(),
                    },
                );
                let playing = dispatch_committed(&state, PlaybackCommand::Next)
                    .committed_for_persistence()
                    .unwrap();
                let bytes = serde_json::to_vec(&playing).unwrap();
                for mask in 0..(1 << distinct.len()) {
                    let available: HashSet<_> = distinct
                        .iter()
                        .enumerate()
                        .filter(|(index, _)| mask & (1 << index) != 0)
                        .map(|(_, id)| (*id).to_owned())
                        .collect();
                    let mut actual = serde_json::from_slice::<PlaybackSnapshot>(&bytes)
                        .unwrap()
                        .restored_from_persistence(&available)
                        .unwrap();
                    let queued: Vec<_> = queue_entries
                        .iter()
                        .filter(|entry| available.contains(&entry.track_id))
                        .collect();
                    let mut remaining = context
                        .context
                        .order
                        .iter()
                        .skip(context.context.cursor.unwrap() + 1)
                        .map(|index| ids[*index])
                        .filter(|id| available.contains(*id));
                    assert_eq!(
                        actual
                            .queue
                            .iter()
                            .map(|entry| entry.entry_id.as_str())
                            .collect::<Vec<_>>(),
                        queued
                            .iter()
                            .skip(1)
                            .map(|entry| entry.entry_id.as_str())
                            .collect::<Vec<_>>()
                    );
                    for entry in &queued {
                        assert_eq!(
                            actual.current.as_ref().unwrap().queue_entry_id.as_deref(),
                            Some(entry.entry_id.as_str())
                        );
                        assert_eq!(current(&actual), Some(entry.track_id.as_str()));
                        actual.committed_for_persistence().unwrap();
                        actual.advance(false);
                    }
                    assert_eq!(current(&actual), remaining.next());
                    actual.committed_for_persistence().unwrap();
                    for expected in remaining {
                        actual.advance(false);
                        assert_eq!(current(&actual), Some(expected));
                        actual.committed_for_persistence().unwrap();
                    }
                }
            }
        }
    }

    #[test]
    fn previous_preserves_a_full_queue_and_cancelling_a_transition_preserves_committed_state() {
        for queue_size in [MAX_QUEUE_ENTRIES - 1, MAX_QUEUE_ENTRIES] {
            let state = PlaybackState::default();
            dispatch_committed(&state, replace(&["a", "b"], 0));
            dispatch_committed(
                &state,
                PlaybackCommand::Enqueue {
                    entries: vec![queue("current", "queued")],
                },
            );
            dispatch_committed(&state, PlaybackCommand::Next);
            let before = dispatch_committed(
                &state,
                PlaybackCommand::Enqueue {
                    entries: (0..queue_size)
                        .map(|index| queue(&format!("entry-{index}"), "queued"))
                        .collect(),
                },
            );
            let pending = state
                .dispatch(request(before.revision, replace(&["draft"], 0)))
                .unwrap();
            assert!(pending.transition_pending);
            assert!(pending.committed_for_persistence().is_err());
            let canceled = state
                .dispatch(request(pending.revision, PlaybackCommand::CancelTransition))
                .unwrap();
            let mut expected = before.clone();
            expected.revision = canceled.revision;
            assert_eq!(canceled, expected);
            let previous = dispatch_committed(&state, PlaybackCommand::Previous);
            if queue_size == MAX_QUEUE_ENTRIES {
                assert_eq!(previous.current, before.current);
                assert_eq!(previous.queue, before.queue);
            } else {
                assert_eq!(current(&previous), Some("a"));
                assert_eq!(previous.queue[0], queue("current", "queued"));
                assert_eq!(previous.queue[1..], before.queue);
            }
            assert_eq!(previous.queue.len(), MAX_QUEUE_ENTRIES);
            previous.committed_for_persistence().unwrap();
        }
    }

    #[test]
    fn unavailable_current_track_skips_without_exposing_a_path() {
        let state = PlaybackState::default();
        dispatch_committed(&state, replace(&["one", "two"], 0));
        dispatch_committed(
            &state,
            PlaybackCommand::Enqueue {
                entries: vec![queue("q1", "one"), queue("q2", "bonus")],
            },
        );
        let snapshot = dispatch_committed(
            &state,
            PlaybackCommand::MarkUnavailable {
                track_id: "one".to_string(),
            },
        );
        assert_eq!(current(&snapshot), Some("bonus"));
        assert!(snapshot.queue.is_empty());
        assert_eq!(
            snapshot.error.as_ref().map(|error| error.code),
            Some(PlaybackErrorCode::Unavailable)
        );
        assert!(!serde_json::to_string(&snapshot)
            .expect("serialize")
            .contains('/'));

        let next = dispatch_committed(&state, PlaybackCommand::Ended);
        assert_eq!(current(&next), Some("two"));
        assert_eq!(next.context.track_ids, vec!["two"]);
    }

    #[test]
    fn queue_editing_uses_entry_identity_and_is_bounded() {
        let state = PlaybackState::default();
        let queued = state
            .dispatch(request(
                0,
                PlaybackCommand::Enqueue {
                    entries: vec![
                        queue("one", "same"),
                        queue("two", "same"),
                        queue("three", "other"),
                    ],
                },
            ))
            .expect("enqueue");
        let moved = state
            .dispatch(request(
                queued.revision,
                PlaybackCommand::MoveQueueEntry {
                    before_entry_id: Some("one".to_string()),
                    entry_id: "three".to_string(),
                },
            ))
            .expect("move");
        assert_eq!(
            moved.queue,
            vec![
                queue("three", "other"),
                queue("one", "same"),
                queue("two", "same")
            ]
        );
        let removed = state
            .dispatch(request(
                moved.revision,
                PlaybackCommand::RemoveQueueEntry {
                    entry_id: "one".to_string(),
                },
            ))
            .expect("remove");
        assert_eq!(
            removed.queue,
            vec![queue("three", "other"), queue("two", "same")]
        );

        let duplicate = state
            .dispatch(request(
                removed.revision,
                PlaybackCommand::Enqueue {
                    entries: vec![queue("two", "new")],
                },
            ))
            .expect_err("duplicate ID");
        assert_eq!(duplicate.code, "invalid_command");
    }

    #[test]
    fn enqueue_rejects_reused_current_and_rewindable_occurrence_ids_atomically() {
        for in_history in [false, true] {
            let state = PlaybackState::default();
            dispatch_committed(&state, replace(&["one", "two"], 0));
            dispatch_committed(
                &state,
                PlaybackCommand::Enqueue {
                    entries: vec![queue("used", "one")],
                },
            );
            dispatch_committed(&state, PlaybackCommand::Next);
            if in_history {
                dispatch_committed(&state, PlaybackCommand::Next);
            }
            let before = state.snapshot().unwrap();
            let result = state.dispatch(request(
                before.revision,
                PlaybackCommand::Enqueue {
                    entries: vec![queue("fresh", "one"), queue("used", "two")],
                },
            ));
            assert_eq!(result.unwrap_err().code, "invalid_command");
            assert_eq!(state.snapshot().unwrap(), before);
            let after = dispatch_committed(
                &state,
                PlaybackCommand::Enqueue {
                    entries: vec![queue("fresh", "one")],
                },
            );
            after.committed_for_persistence().unwrap();
        }
    }

    #[test]
    fn legacy_history_collisions_keep_the_visible_queue_and_can_be_rewound_after_restore() {
        let state = PlaybackState::default();
        dispatch_committed(&state, replace(&["one", "two"], 0));
        dispatch_committed(
            &state,
            PlaybackCommand::Enqueue {
                entries: vec![queue("old", "one")],
            },
        );
        dispatch_committed(&state, PlaybackCommand::Next);
        dispatch_committed(&state, PlaybackCommand::Next);
        let mut saved = dispatch_committed(
            &state,
            PlaybackCommand::Enqueue {
                entries: vec![queue("live", "two"), queue("restored-0", "one")],
            },
        )
        .committed_for_persistence()
        .unwrap();
        saved.history.last_mut().unwrap().queue_entry_id = Some("live".into());
        let mut restored = saved
            .restored_from_persistence(&HashSet::from(["one".into(), "two".into()]))
            .unwrap();
        assert!(restored.previous());
        assert_eq!(current(&restored), Some("one"));
        assert_eq!(
            restored.queue,
            vec![queue("live", "two"), queue("restored-0", "one")]
        );
        restored.committed_for_persistence().unwrap();
    }

    #[test]
    fn one_step_queue_undo_restores_exact_identity_order_and_duplicates() {
        let state = PlaybackState::default();
        let original = vec![
            queue("one", "same"),
            queue("two", "same"),
            queue("three", "other"),
        ];
        let queued = dispatch_committed(
            &state,
            PlaybackCommand::Enqueue {
                entries: original.clone(),
            },
        );
        assert!(queued.can_undo_queue_edit);

        dispatch_committed(
            &state,
            PlaybackCommand::MoveQueueEntry {
                before_entry_id: Some("one".to_string()),
                entry_id: "three".to_string(),
            },
        );
        let restored_move = dispatch_committed(&state, PlaybackCommand::UndoQueueEdit);
        assert_eq!(restored_move.queue, original);
        assert!(!restored_move.can_undo_queue_edit);

        let removed = dispatch_committed(
            &state,
            PlaybackCommand::RemoveQueueEntry {
                entry_id: "one".to_string(),
            },
        );
        assert_ne!(removed.queue, original);
        assert_eq!(
            dispatch_committed(&state, PlaybackCommand::UndoQueueEdit).queue,
            original
        );

        let cleared = dispatch_committed(&state, PlaybackCommand::ClearUpcoming);
        assert!(cleared.queue.is_empty());
        assert_eq!(
            dispatch_committed(&state, PlaybackCommand::UndoQueueEdit).queue,
            original
        );

        let error = state
            .dispatch(request(
                state.snapshot().expect("snapshot").revision,
                PlaybackCommand::UndoQueueEdit,
            ))
            .expect_err("undo is single use");
        assert_eq!(error.code, "invalid_command");
    }

    #[test]
    fn only_changed_queue_edits_replace_the_previous_undo() {
        let state = PlaybackState::default();
        dispatch_committed(
            &state,
            PlaybackCommand::Enqueue {
                entries: vec![queue("one", "one"), queue("two", "two")],
            },
        );
        let removed = dispatch_committed(
            &state,
            PlaybackCommand::RemoveQueueEntry {
                entry_id: "one".to_string(),
            },
        );

        let no_op = dispatch_committed(
            &state,
            PlaybackCommand::RemoveQueueEntry {
                entry_id: "missing".to_string(),
            },
        );
        assert_eq!(no_op.revision, removed.revision);
        assert!(no_op.can_undo_queue_edit);
        assert_eq!(
            dispatch_committed(&state, PlaybackCommand::UndoQueueEdit).queue,
            vec![queue("one", "one"), queue("two", "two")]
        );

        dispatch_committed(
            &state,
            PlaybackCommand::RemoveQueueEntry {
                entry_id: "one".to_string(),
            },
        );
        dispatch_committed(&state, PlaybackCommand::ClearUpcoming);
        assert_eq!(
            dispatch_committed(&state, PlaybackCommand::UndoQueueEdit).queue,
            vec![queue("two", "two")]
        );
    }

    #[test]
    fn rejected_playback_movement_restores_queue_undo_but_commit_invalidates_it() {
        let state = PlaybackState::default();
        dispatch_committed(&state, replace(&["context"], 0));
        dispatch_committed(
            &state,
            PlaybackCommand::Enqueue {
                entries: vec![queue("one", "bonus-one"), queue("two", "bonus-two")],
            },
        );
        let editable = dispatch_committed(
            &state,
            PlaybackCommand::RemoveQueueEntry {
                entry_id: "two".to_string(),
            },
        );
        let prepared = state
            .dispatch(request(editable.revision, PlaybackCommand::Next))
            .expect("prepare next");
        assert!(!prepared.can_undo_queue_edit);

        let rejected = state
            .dispatch(request(
                prepared.revision,
                PlaybackCommand::RejectTransition {
                    code: PlaybackErrorCode::Decoder,
                    recoverable: true,
                },
            ))
            .expect("reject transition");
        assert!(rejected.can_undo_queue_edit);
        assert_eq!(
            dispatch_committed(&state, PlaybackCommand::UndoQueueEdit).queue,
            vec![queue("one", "bonus-one"), queue("two", "bonus-two")]
        );

        dispatch_committed(
            &state,
            PlaybackCommand::RemoveQueueEntry {
                entry_id: "two".to_string(),
            },
        );
        let committed = dispatch_committed(&state, PlaybackCommand::Next);
        assert!(!committed.can_undo_queue_edit);
        let error = state
            .dispatch(request(committed.revision, PlaybackCommand::UndoQueueEdit))
            .expect_err("committed movement invalidates undo");
        assert_eq!(error.code, "invalid_command");
    }

    #[test]
    fn queue_undo_is_removed_from_committed_persistence() {
        let state = PlaybackState::default();
        let editable = dispatch_committed(
            &state,
            PlaybackCommand::Enqueue {
                entries: vec![queue("one", "one")],
            },
        );
        assert!(editable.can_undo_queue_edit);

        let persisted = editable
            .committed_for_persistence()
            .expect("committed snapshot");
        assert!(!persisted.can_undo_queue_edit);
        assert_eq!(persisted.queue, editable.queue);
    }

    #[test]
    fn rejected_transition_restores_queue_context_history_and_current() {
        let state = PlaybackState::default();
        dispatch_committed(&state, replace(&["one", "two"], 0));
        let before = dispatch_committed(
            &state,
            PlaybackCommand::Enqueue {
                entries: vec![queue("q1", "bonus")],
            },
        );

        let prepared = state
            .dispatch(request(before.revision, PlaybackCommand::Next))
            .expect("prepare next");
        assert!(prepared.transition_pending);
        assert_eq!(current(&prepared), Some("bonus"));
        assert!(prepared.queue.is_empty());

        let rejected = state
            .dispatch(request(
                prepared.revision,
                PlaybackCommand::RejectTransition {
                    code: PlaybackErrorCode::Decoder,
                    recoverable: true,
                },
            ))
            .expect("reject transition");
        assert_eq!(rejected.revision, prepared.revision + 1);
        assert!(!rejected.transition_pending);
        assert_eq!(rejected.context, before.context);
        assert_eq!(rejected.current, before.current);
        assert_eq!(rejected.history, before.history);
        assert_eq!(rejected.queue, before.queue);
        assert_eq!(rejected.status, PlaybackStatus::Paused);
        assert_eq!(
            rejected.error,
            Some(PlaybackFailure {
                code: PlaybackErrorCode::Decoder,
                recoverable: true,
            })
        );
    }

    #[test]
    fn committed_transition_keeps_prepared_queue_consumption() {
        let state = PlaybackState::default();
        dispatch_committed(&state, replace(&["one"], 0));
        let queued = dispatch_committed(
            &state,
            PlaybackCommand::Enqueue {
                entries: vec![queue("q1", "bonus")],
            },
        );
        let prepared = state
            .dispatch(request(queued.revision, PlaybackCommand::Next))
            .expect("prepare next");
        let committed = state
            .dispatch(request(
                prepared.revision,
                PlaybackCommand::CommitTransition,
            ))
            .expect("commit transition");

        assert_eq!(committed.revision, prepared.revision + 1);
        assert!(!committed.transition_pending);
        assert_eq!(current(&committed), Some("bonus"));
        assert!(committed.queue.is_empty());
    }

    #[test]
    fn pending_transition_excludes_other_commands_without_mutation() {
        let state = PlaybackState::default();
        let first = state
            .dispatch(request(0, replace(&["one", "two"], 0)))
            .expect("prepare context");
        let error = state
            .dispatch(request(first.revision, PlaybackCommand::Next))
            .expect_err("pending transition");
        assert_eq!(error.code, "transition_pending");
        assert_eq!(state.snapshot().expect("snapshot"), first);
    }

    #[test]
    fn position_observation_updates_in_place_for_the_current_track() {
        let state = PlaybackState::default();
        let current = dispatch_committed(&state, replace(&["one"], 0));
        let observed = state
            .machine
            .lock()
            .unwrap()
            .observe_position(PlaybackPositionObservation {
                discontinuity: false,
                duration_ms: 60_000,
                expected_revision: current.revision,
                position_ms: 12_500,
                track_id: "one".to_string(),
            })
            .expect("observe position");
        assert_eq!(observed.revision, current.revision + 1);
        assert_eq!(observed.position_ms, 12_500);
        assert_eq!(observed.duration_ms, 60_000);

        let mismatch = state
            .machine
            .lock()
            .unwrap()
            .observe_position(PlaybackPositionObservation {
                discontinuity: false,
                duration_ms: 60_000,
                expected_revision: observed.revision,
                position_ms: 13_000,
                track_id: "other".to_string(),
            })
            .expect_err("track mismatch");
        assert_eq!(mismatch.code, "invalid_command");
    }

    #[test]
    fn rejected_context_replacement_restores_previous_selection() {
        let state = PlaybackState::default();
        let before = dispatch_committed(&state, replace(&["one", "two"], 1));
        let prepared = state
            .dispatch(request(before.revision, replace(&["other"], 0)))
            .expect("prepare replacement");
        assert_eq!(current(&prepared), Some("other"));
        let rejected = state
            .dispatch(request(
                prepared.revision,
                PlaybackCommand::RejectTransition {
                    code: PlaybackErrorCode::Output,
                    recoverable: false,
                },
            ))
            .expect("reject replacement");
        assert_eq!(current(&rejected), Some("two"));
        assert_eq!(rejected.context, before.context);
    }

    #[test]
    fn identifiers_and_collection_sizes_are_bounded_before_mutation() {
        let state = PlaybackState::default();
        let path_like = state
            .dispatch(request(0, replace(&["/private/music.mp3"], 0)))
            .expect_err("path-like identifier");
        assert_eq!(path_like.code, "invalid_command");

        let oversized_context = (0..=MAX_CONTEXT_TRACKS)
            .map(|index| format!("track-{index}"))
            .collect();
        let context_error = state
            .dispatch(request(
                0,
                PlaybackCommand::ReplaceContext {
                    autoplay: false,
                    start_index: 0,
                    track_ids: oversized_context,
                },
            ))
            .expect_err("oversized context");
        assert_eq!(context_error.code, "invalid_command");

        let oversized_queue = (0..=MAX_QUEUE_ENTRIES)
            .map(|index| queue(&format!("entry-{index}"), &format!("track-{index}")))
            .collect();
        let queue_error = state
            .dispatch(request(
                0,
                PlaybackCommand::Enqueue {
                    entries: oversized_queue,
                },
            ))
            .expect_err("oversized queue");
        assert_eq!(queue_error.code, "invalid_command");
        assert_eq!(
            state.snapshot().expect("snapshot"),
            PlaybackSnapshot::default()
        );
    }

    #[test]
    fn concurrent_commands_cannot_both_commit_the_same_revision() {
        let state = Arc::new(PlaybackState::default());
        let initial = dispatch_committed(&state, replace(&["one"], 0));
        let barrier = Arc::new(Barrier::new(3));
        let handles = (0..2)
            .map(|_| {
                let state = Arc::clone(&state);
                let barrier = Arc::clone(&barrier);
                std::thread::spawn(move || {
                    barrier.wait();
                    state.dispatch(request(initial.revision, PlaybackCommand::Pause))
                })
            })
            .collect::<Vec<_>>();
        barrier.wait();
        let results = handles
            .into_iter()
            .map(|handle| handle.join().expect("thread"))
            .collect::<Vec<_>>();
        assert_eq!(results.iter().filter(|result| result.is_ok()).count(), 1);
        assert_eq!(
            results
                .iter()
                .filter_map(|result| result.as_ref().err())
                .filter(|error| error.code == "stale_revision")
                .count(),
            1
        );
        let snapshot = state.snapshot().expect("snapshot");
        assert_eq!(snapshot.revision, initial.revision + 1);
        assert_eq!(snapshot.status, PlaybackStatus::Paused);
    }

    #[test]
    fn snapshot_serialization_is_versioned_and_camel_case() {
        let state = PlaybackState::default();
        let snapshot = state
            .dispatch(request(0, replace(&["one"], 0)))
            .expect("replace");
        let json = serde_json::to_value(snapshot).expect("serialize snapshot");
        assert_eq!(json["schemaVersion"], SNAPSHOT_VERSION);
        assert_eq!(json["revision"], 1);
        assert_eq!(json["status"], "playing");
        assert_eq!(json["transitionPending"], true);
        assert_eq!(json["current"]["trackId"], "one");
        assert_eq!(json["volumePercent"], 100);
        assert!(json.get("schema_version").is_none());
    }

    #[test]
    fn listening_history_starts_only_after_commit_and_ignores_rejected_transitions() {
        tauri::async_runtime::block_on(async {
            let pool = crate::database::migrated_test_pool().await;
            for track_id in ["one", "two"] {
                sqlx::query(
                    "INSERT INTO songs (
                       id, path, file, title, album, artist, genre, bpm, compilation, date,
                       encoder, trackTotal, trackNumber, codec, duration, sampleRate, side,
                       startTime, favorRating, dateAdded, visualsPath
                     ) VALUES (?, ?, ?, ?, 'Album', 'Artist', '', 0, 0, '2026', '', 2, 1,
                               'flac', '0:02:00.000', '44100', 1, 0, 0, '2026-08-27', '')",
                )
                .bind(track_id)
                .bind(format!("/music/{track_id}.flac"))
                .bind(format!("{track_id}.flac"))
                .bind(track_id)
                .execute(&pool)
                .await
                .expect("insert playback history track");
            }
            let state = PlaybackState::new(pool, None);
            let history = state.history.as_ref().expect("history recorder");

            let prepared = state
                .dispatch_with_history(request(0, replace(&["one"], 0)))
                .expect("prepare first track");
            assert!(prepared.transition_pending);
            assert_eq!(
                history
                    .page(PlayHistoryQuery::default())
                    .await
                    .expect("page prepared history")
                    .total,
                0
            );

            let committed = state
                .dispatch_with_history(request(
                    prepared.revision,
                    PlaybackCommand::CommitTransition,
                ))
                .expect("commit first track");
            assert_eq!(
                history
                    .page(PlayHistoryQuery::default())
                    .await
                    .expect("page committed history")
                    .total,
                1
            );
            let paused = state
                .dispatch_with_history(request(committed.revision, PlaybackCommand::Pause))
                .expect("pause first track");
            let resumed = state
                .dispatch_with_history(request(paused.revision, PlaybackCommand::Play))
                .expect("resume first track");
            assert_eq!(
                history
                    .page(PlayHistoryQuery::default())
                    .await
                    .expect("page resumed history")
                    .total,
                1
            );

            let duration_ms = 12_000;
            let mut revision = resumed.revision;
            for position_ms in [7_000, 100, 8_000, 3_000, 9_000] {
                revision = state
                    .checkpoint_position(PlaybackPositionObservation {
                        discontinuity: true,
                        duration_ms,
                        expected_revision: revision,
                        position_ms,
                        track_id: "one".to_owned(),
                    })
                    .await
                    .unwrap()
                    .revision;
            }
            let observed = state
                .checkpoint_position(PlaybackPositionObservation {
                    discontinuity: false,
                    duration_ms,
                    expected_revision: revision,
                    position_ms: 9_500,
                    track_id: "one".to_owned(),
                })
                .await
                .unwrap();
            let draft = state
                .dispatch_with_history(request(observed.revision, replace(&["two"], 0)))
                .unwrap();
            let cancelled = state
                .dispatch_with_history(request(draft.revision, PlaybackCommand::CancelTransition))
                .unwrap();
            let active = history.page(PlayHistoryQuery::default()).await.unwrap();
            assert_eq!(active.total, 1);
            assert!(active.items[0].ended_at.is_none());
            assert_eq!(active.items[0].listened_ms, 500);
            assert!(!active.items[0].completed);

            let second = state
                .dispatch_with_history(request(cancelled.revision, replace(&["two"], 0)))
                .expect("prepare second track");
            state
                .dispatch_with_history(request(
                    second.revision,
                    PlaybackCommand::RejectTransition {
                        code: PlaybackErrorCode::Decoder,
                        recoverable: true,
                    },
                ))
                .expect("reject second track");
            let page = history
                .page(PlayHistoryQuery::default())
                .await
                .expect("page rejected history");
            assert_eq!(page.total, 1);
            assert!(page.items[0].ended_at.is_some());
            assert_eq!(page.items[0].track_id, "one");
            assert_eq!(page.items[0].listened_ms, 500);
        });
    }

    #[test]
    fn every_remote_commit_and_cancel_trace_records_only_committed_source_references() {
        tauri::async_runtime::block_on(async {
            let pool = crate::database::migrated_test_pool().await;
            let source = "jf_11111111111111111111111111111111_a1";
            for mask in 0..16 {
                let playback = PlaybackState::new(pool.clone(), None);
                let history = playback.history.as_ref().unwrap();
                history.clear().await.unwrap();
                let mut revision = 0;
                let mut expected = Vec::new();
                for index in 0..4 {
                    let id = format!("{source}_{index}");
                    let draft = playback
                        .dispatch_with_history(request(revision, replace(&[&id], 0)))
                        .unwrap();
                    assert!(draft.transition_pending);
                    assert_eq!(
                        history
                            .page(PlayHistoryQuery::default())
                            .await
                            .unwrap()
                            .total,
                        expected.len() as i64
                    );
                    let command = if mask & (1 << index) == 0 {
                        PlaybackCommand::CancelTransition
                    } else {
                        expected.insert(0, id);
                        PlaybackCommand::CommitTransition
                    };
                    revision = playback
                        .dispatch_with_history(request(draft.revision, command))
                        .unwrap()
                        .revision;
                    let page = history.page(PlayHistoryQuery::default()).await.unwrap();
                    assert_eq!(
                        page.items
                            .iter()
                            .map(|item| &item.track_id)
                            .collect::<Vec<_>>(),
                        expected.iter().collect::<Vec<_>>()
                    );
                    assert!(page
                        .items
                        .iter()
                        .all(|item| item.catalog_source_id == source
                            && item.availability == "unverified"
                            && item.title.is_empty()
                            && item.artist.is_empty()
                            && item.album.is_empty()));
                }
            }
        });
    }

    #[test]
    fn listening_history_storage_failure_never_blocks_playback_commands() {
        tauri::async_runtime::block_on(async {
            let pool = crate::database::empty_test_pool().await;
            let state = PlaybackState::new(pool, None);
            let prepared = state
                .dispatch_with_history(request(0, replace(&["one"], 0)))
                .expect("prepare playback without history schema");
            let committed = state
                .dispatch_with_history(request(
                    prepared.revision,
                    PlaybackCommand::CommitTransition,
                ))
                .expect("commit playback without history schema");

            assert_eq!(committed.status, PlaybackStatus::Playing);
            assert_eq!(current(&committed), Some("one"));
            assert_eq!(
                state
                    .history
                    .as_ref()
                    .expect("history recorder")
                    .page(PlayHistoryQuery::default())
                    .await
                    .expect_err("report missing history schema")
                    .code,
                "play_history_unavailable"
            );
        });
    }

    #[test]
    fn position_checkpoints_are_coalesced() {
        let state = PlaybackState::default();
        assert!(state.checkpoint_due());
        assert!(!state.checkpoint_due());
    }

    #[test]
    fn an_explicit_seek_is_durable_even_if_a_time_update_already_reported_the_position() {
        tauri::async_runtime::block_on(async {
            let pool = crate::database::empty_test_pool().await;
            sqlx::raw_sql(crate::database::PLAYBACK_SESSION_SCHEMA)
                .execute(&pool)
                .await
                .unwrap();
            let repo = PlaybackRepository::new(pool);
            let state = PlaybackState {
                repository: Some(repo.clone()),
                ..PlaybackState::default()
            };
            let id = "jf_1234567890abcdef_b1_ab";
            let mut revision = dispatch_committed(&state, replace(&[id], 0)).revision;
            for (position_ms, discontinuity) in [(1000, false), (48_000, false), (48_000, true)] {
                revision = state
                    .checkpoint_position(PlaybackPositionObservation {
                        expected_revision: revision,
                        track_id: id.into(),
                        position_ms,
                        duration_ms: 60_000,
                        discontinuity,
                    })
                    .await
                    .unwrap()
                    .revision;
            }
            let restored = repo.load().await.unwrap().unwrap();
            assert_eq!(restored.position_ms, 48_000);
            assert_eq!(restored.status, PlaybackStatus::Paused);
            assert_eq!(current(&restored), Some(id));
        });
    }

    #[test]
    fn persistence_failure_sets_a_recoverable_warning_without_changing_revision() {
        tauri::async_runtime::block_on(async {
            let pool = crate::database::empty_test_pool().await;
            let state = PlaybackState::new(pool, None);
            state.persist(PlaybackSnapshot::default()).await;
            let snapshot = state.snapshot().expect("read warning snapshot");
            assert!(snapshot.persistence_warning);
            assert_eq!(snapshot.revision, 0);
        });
    }

    #[test]
    fn invalid_saved_session_is_discarded_before_future_recovery_writes() {
        tauri::async_runtime::block_on(async {
            let pool = crate::database::empty_test_pool().await;
            sqlx::raw_sql(crate::database::PLAYBACK_SESSION_SCHEMA)
                .execute(&pool)
                .await
                .expect("create playback session table");
            sqlx::raw_sql(
                "CREATE TABLE songs (
                   id TEXT PRIMARY KEY,
                   availability TEXT NOT NULL
                 );
                 INSERT INTO playback_session (
                   id, schema_version, snapshot_revision, snapshot_json
                 ) VALUES (1, 1, 999, '{}');",
            )
            .execute(&pool)
            .await
            .expect("insert invalid saved session");
            let state = PlaybackState::new(pool.clone(), None);

            state.ensure_restored().await;

            assert!(
                state
                    .snapshot()
                    .expect("read recovered snapshot")
                    .persistence_warning
            );
            assert_eq!(
                sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM playback_session")
                    .fetch_one(&pool)
                    .await
                    .expect("count saved sessions"),
                0
            );
        });
    }
}
