use super::{PlaybackMachine, PlaybackState, PlaybackStatus, RepeatMode};
use sha2::{Digest, Sha256};
use std::sync::{Arc, Mutex};

#[derive(Clone)]
pub(crate) struct PlaybackReader(Arc<Mutex<PlaybackMachine>>);

pub(crate) struct Preview {
    pub revision: u64,
    pub paused: bool,
    pub position_ms: u64,
    pub duration_ms: u64,
    pub entries: Vec<(String, String)>,
}

impl PlaybackState {
    pub(crate) fn reader(&self) -> PlaybackReader {
        PlaybackReader(self.machine.clone())
    }

    #[cfg(test)]
    pub(crate) fn test_command(&self, command: serde_json::Value) {
        let command = serde_json::from_value(command).unwrap();
        let expected_revision = self.snapshot().unwrap().revision;
        self.dispatch_with_history(super::PlaybackCommandRequest {
            command,
            expected_revision,
        })
        .unwrap();
    }
}

impl PlaybackReader {
    // Copy at most the current track, three upcoming entries and one lookahead.
    // Never hold the playback lock during metadata or network work.
    pub fn preview(&self, session_id: &str) -> Option<Preview> {
        self.preview_limit(session_id, 5)
    }

    // A failed, hidden or pending selection must never look like an idle receiver.
    pub fn transfer_stamp(&self) -> Option<(u64, u64, Option<String>)> {
        let machine = self.0.lock().ok()?;
        let snapshot = &machine.snapshot;
        if machine.rollback.is_some() || snapshot.error.is_some() {
            return None;
        }
        let track = match (&snapshot.current, snapshot.status) {
            (None, PlaybackStatus::Stopped) if snapshot.queue.is_empty() => None,
            (Some(current), PlaybackStatus::Playing | PlaybackStatus::Paused) => {
                Some(current.track_id.clone())
            }
            _ => return None,
        };
        Some((machine.structural_revision, machine.generation, track))
    }

    pub fn previous_track(&self) -> Option<String> {
        let mut snapshot = self.0.lock().ok()?.snapshot.clone();
        snapshot.previous();
        snapshot.current.map(|entry| entry.track_id)
    }

    pub fn preview_limit(&self, session_id: &str, limit: usize) -> Option<Preview> {
        let machine = self.0.lock().ok()?;
        let snapshot = machine
            .rollback
            .as_ref()
            .map_or(&machine.snapshot, |rollback| &rollback.snapshot);
        if snapshot.error.is_some() || snapshot.status == PlaybackStatus::Stopped {
            return None;
        }
        let current = snapshot.current.as_ref()?;
        let context = &snapshot.context;
        let mut entries = Vec::with_capacity(limit);
        let mut push = |track: &str, queue_id: Option<&str>, index: Option<usize>| {
            let mut hash = Sha256::new();
            hash.update(session_id);
            hash.update((machine.occurrence + entries.len() as u64).to_le_bytes());
            if let Some(id) = queue_id {
                hash.update(b"queue");
                hash.update(id);
            } else {
                hash.update(context.epoch.to_le_bytes());
                hash.update(index.unwrap_or_default().to_le_bytes());
            }
            entries.push((hex::encode(&hash.finalize()[..16]), track.to_owned()));
            entries.len() == limit
        };
        push(
            &current.track_id,
            current.queue_entry_id.as_deref(),
            current.context_index,
        );
        if snapshot.repeat_mode != RepeatMode::One {
            let full = snapshot
                .queue
                .iter()
                .any(|entry| push(&entry.track_id, Some(&entry.entry_id), None));
            if !full {
                let start = context.cursor.map_or(0, |cursor| cursor + 1);
                let remainder = context.order.iter().skip(start);
                let wrap = context
                    .order
                    .iter()
                    .take(if snapshot.repeat_mode == RepeatMode::All {
                        start
                    } else {
                        0
                    });
                for &index in remainder.chain(wrap) {
                    if push(context.track_ids.get(index)?, None, Some(index)) {
                        break;
                    }
                }
            }
        }
        Some(Preview {
            revision: machine.structural_revision,
            paused: snapshot.status == PlaybackStatus::Paused,
            position_ms: snapshot.position_ms,
            duration_ms: snapshot.duration_ms,
            entries,
        })
    }
}
