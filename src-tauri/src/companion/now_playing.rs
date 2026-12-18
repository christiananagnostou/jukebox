use super::Companion;
use crate::jellyfin::reporting::TransferAccount;
use serde::Serialize;

#[derive(Serialize)]
#[serde(untagged)]
pub(super) enum Playback {
    Stopped { status: &'static str },
    Active(Box<Snapshot>),
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Snapshot {
    session_id: String,
    revision: u64,
    status: &'static str,
    position_ms: u64,
    current: Entry,
    up_next: Vec<Entry>,
    has_more: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Entry {
    entry_id: String,
    title: String,
    artist: String,
    duration_ms: u64,
    source: Source,
}

#[derive(Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
enum Source {
    Jellyfin {
        server_id: String,
        user_id: String,
        item_id: String,
    },
}

// Keep each display string within the iOS decoder's UTF-8 limit, including
// malformed long tags. Never substitute a file name or path for a missing title.
pub(super) fn display_text(value: &str) -> String {
    let value = value.trim();
    value[..value.floor_char_boundary(2048)].replace(char::is_control, " ")
}

impl Companion {
    pub(super) async fn now_playing(
        &self,
        account: &TransferAccount,
        offset: usize,
        limit: usize,
    ) -> Playback {
        let stopped = Playback::Stopped { status: "stopped" };
        let Some(preview) = self
            .playback
            .preview_limit(&self.session_id, offset + limit + 2)
        else {
            return stopped;
        };
        let mut entries = Vec::with_capacity(limit + 2);
        // Stop at the first private entry even if the requested page starts later.
        for (index, (entry_id, id)) in preview.entries.into_iter().enumerate() {
            let Some(item_id) = account.item_id(&id) else {
                break;
            };
            if index > 0 && index <= offset {
                continue;
            }
            let Some(metadata) = self.jellyfin.shared_track(&id, account).await else {
                break;
            };
            let title = display_text(&metadata.name);
            entries.push(Entry {
                entry_id,
                title: if title.is_empty() {
                    "Untitled track".into()
                } else {
                    title
                },
                artist: display_text(&metadata.artist),
                duration_ms: metadata
                    .audio
                    .as_ref()
                    .map_or(0, |audio| audio.duration_ms.min(i64::MAX as u64)),
                source: Source::Jellyfin {
                    server_id: account.server_id.clone(),
                    user_id: account.user_id.clone(),
                    item_id: item_id.into(),
                },
            });
        }
        if account.grant.is_cancelled() {
            return stopped;
        }
        let mut entries = entries.into_iter();
        let Some(mut current) = entries.next() else {
            return stopped;
        };
        if preview.duration_ms > 0 {
            current.duration_ms = preview.duration_ms.min(i64::MAX as u64);
        }
        let has_more = entries.len() > limit;
        Playback::Active(Box::new(Snapshot {
            session_id: self.session_id.clone(),
            revision: preview.revision,
            status: if preview.paused { "paused" } else { "playing" },
            position_ms: preview.position_ms.min(current.duration_ms),
            current,
            up_next: entries.take(limit).collect(),
            has_more,
        }))
    }
}
