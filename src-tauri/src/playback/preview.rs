use super::{
    PlaybackMachine, PlaybackSnapshot, PlaybackState, PlaybackStatus, RepeatMode,
    MAX_CONTEXT_TRACKS,
};
use crate::jellyfin::TransferAccount;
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

#[derive(Debug, PartialEq)]
pub(crate) struct TransferStamp {
    pub revision: u64,
    pub generation: u64,
    pub track_id: Option<String>,
}

impl TransferStamp {
    pub fn matches(&self, revision: u64, generation: u64) -> bool {
        self.revision == revision && self.generation == generation
    }
}

impl PlaybackMachine {
    fn committed(&self) -> &PlaybackSnapshot {
        self.rollback
            .as_ref()
            .map_or(&self.snapshot, |r| &r.snapshot)
    }

    fn can_transfer(&self) -> bool {
        let s = &self.snapshot;
        self.rollback.is_none()
            && s.error.is_none()
            && match s.status {
                PlaybackStatus::Stopped => s.current.is_none() && s.queue.is_empty(),
                PlaybackStatus::Playing | PlaybackStatus::Paused => s.current.is_some(),
            }
    }

    fn entry_id(&self, session: &str, ordinal: usize, entry: &Occurrence<'_>) -> String {
        let mut hash = Sha256::new();
        hash.update(session);
        hash.update((self.occurrence + ordinal as u64).to_le_bytes());
        if let Some(id) = entry.queued {
            hash.update(b"queue");
            hash.update(id);
        } else {
            hash.update(self.committed().context.epoch.to_le_bytes());
            hash.update(entry.index.to_le_bytes());
        }
        hex::encode(&hash.finalize()[..16])
    }

    fn window(&self, session: &str, offset: usize, limit: usize) -> Option<Preview> {
        let snapshot = self.committed();
        if snapshot.error.is_some()
            || snapshot.status == PlaybackStatus::Stopped
            || snapshot.current.is_none()
        {
            return None;
        }
        let mut entries = Vec::with_capacity(limit);
        for (index, entry) in snapshot.occurrences(offset).take(limit).enumerate() {
            let ordinal = if index == 0 { 0 } else { offset + index };
            entries.push((
                self.entry_id(session, ordinal, &entry),
                entry.track.to_owned(),
            ));
        }
        Some(Preview {
            revision: self.structural_revision,
            paused: snapshot.status == PlaybackStatus::Paused,
            position_ms: snapshot.position_ms,
            duration_ms: snapshot.duration_ms,
            entries,
        })
    }
}

// A cursor for the pure track-ID check only. No device grants, root leases
// or metadata are cached. A new account, queue edit or transport resets it.
pub(super) struct CheckedPrefix {
    account: String,
    revision: u64,
    generation: u64,
    len: usize,
}

struct Occurrence<'a> {
    track: &'a str,
    queued: Option<&'a str>,
    index: usize,
}

impl PlaybackSnapshot {
    // All companion readers must agree on absolute play order, including repeated IDs.
    fn occurrences(&self, offset: usize) -> impl Iterator<Item = Occurrence<'_>> {
        let context = &self.context;
        let start = context.cursor.map_or(0, |cursor| cursor + 1);
        let current = self.current.iter().map(|c| Occurrence {
            track: &c.track_id,
            queued: c.queue_entry_id.as_deref(),
            index: c.context_index.unwrap_or_default(),
        });
        let manual = self.queue.iter().skip(offset).map(|e| Occurrence {
            track: &e.track_id,
            queued: Some(&e.entry_id),
            index: 0,
        });
        let wrap = if self.repeat_mode == RepeatMode::All {
            start
        } else {
            0
        };
        let rest = context
            .order
            .iter()
            .skip(start)
            .chain(context.order.iter().take(wrap))
            .skip(offset.saturating_sub(self.queue.len()))
            .map_while(|&index| {
                Some(Occurrence {
                    track: context.track_ids.get(index)?,
                    queued: None,
                    index,
                })
            });
        current.chain(
            manual
                .chain(rest)
                .take_while(|_| self.repeat_mode != RepeatMode::One),
        )
    }
}

impl PlaybackReader {
    // A pending selection still displays the committed track but cannot accept commands.
    pub fn device_state(&self) -> (PlaybackStatus, Option<(u64, u64)>) {
        let Ok(machine) = self.0.lock() else {
            return (PlaybackStatus::Stopped, None);
        };
        let snapshot = machine.committed();
        let status = if snapshot.current.is_some() && snapshot.error.is_none() {
            snapshot.status
        } else {
            PlaybackStatus::Stopped
        };
        (
            status,
            machine
                .can_transfer()
                .then_some((machine.structural_revision, machine.generation)),
        )
    }

    pub fn transfer_stamp(&self) -> Option<TransferStamp> {
        let machine = self.0.lock().ok()?;
        machine.can_transfer().then(|| TransferStamp {
            revision: machine.structural_revision,
            generation: machine.generation,
            track_id: machine
                .snapshot
                .current
                .as_ref()
                .map(|c| c.track_id.clone()),
        })
    }

    pub fn previous_track(&self) -> Option<String> {
        let machine = self.0.lock().ok()?;
        let snapshot = &machine.snapshot;
        Some(
            snapshot
                .previous_from_history()
                .or(snapshot.current.as_ref())?
                .track_id
                .clone(),
        )
    }

    // Do not hash or copy the rest of a long queue after finding the occurrence.
    pub fn steps_to_entry(
        &self,
        session: &str,
        target: &str,
        shared: impl Fn(&str) -> bool,
    ) -> Option<(usize, bool)> {
        let machine = self.0.lock().ok()?;
        let snapshot = machine.committed();
        let mut allowed = true;
        for (index, entry) in snapshot
            .occurrences(0)
            .enumerate()
            .skip(1)
            .take(MAX_CONTEXT_TRACKS)
        {
            allowed = allowed && shared(entry.track);
            if machine.entry_id(session, index, &entry) == target {
                return Some((index, allowed));
            }
        }
        None
    }

    pub fn preview_limit(&self, session: &str, limit: usize) -> Option<Preview> {
        self.0.lock().ok()?.window(session, 0, limit)
    }

    pub fn preview_page(
        &self,
        session: &str,
        offset: usize,
        limit: usize,
        account: &TransferAccount,
    ) -> Option<Preview> {
        let mut machine = self.0.lock().ok()?;
        let start = machine
            .checked_prefix
            .as_ref()
            .filter(|prefix| {
                prefix.account == account.key
                    && prefix.revision == machine.structural_revision
                    && prefix.generation == machine.generation
            })
            .map_or(0, |prefix| prefix.len);
        if start < offset {
            let checked = machine
                .committed()
                .occurrences(start)
                .skip(1)
                .take(offset - start)
                .take_while(|entry| account.item_id(entry.track).is_some())
                .count();
            if checked != offset - start {
                return machine.window(session, 0, 1);
            }
            machine.checked_prefix = Some(CheckedPrefix {
                account: account.key.clone(),
                revision: machine.structural_revision,
                generation: machine.generation,
                len: offset,
            });
        }
        machine.window(session, offset, limit)
    }
}
