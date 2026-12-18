use super::Companion;
use crate::library::music_identity::duration_ms;
use axum::http::StatusCode;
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
    Local,
    Unavailable,
    Jellyfin {
        server_id: String,
        user_id: String,
        item_id: String,
    },
}

// Keep each display string within the iOS decoder's UTF-8 limit, including
// malformed long tags. Never substitute a file name or path for a missing title.
fn display_text(value: &str) -> String {
    let value = value.trim();
    value[..value.floor_char_boundary(2048)].replace(char::is_control, " ")
}

impl Companion {
    async fn local_track(&self, id: &str, entry_id: String) -> Result<Option<Entry>, StatusCode> {
        let row:Option<(String,String,String)> = sqlx::query_as(
            "SELECT title,artist,duration FROM songs
             WHERE id=? AND availability='available'
               AND (root_id IS NULL OR EXISTS (SELECT 1 FROM library_roots WHERE id=songs.root_id AND enabled=1))"
        ).bind(id).fetch_optional(&self.library.pool()).await.map_err(|_|StatusCode::SERVICE_UNAVAILABLE)?;
        Ok(row.map(|(title, artist, duration)| Entry {
            entry_id,
            title,
            artist,
            duration_ms: duration_ms(&duration).unwrap_or_default(),
            source: Source::Local,
        }))
    }

    pub(super) async fn now_playing(&self) -> Result<Playback, StatusCode> {
        let stopped = Playback::Stopped { status: "stopped" };
        let Some(preview) = self.playback.preview(&self.session_id) else {
            return Ok(stopped);
        };
        let mut entries = Vec::with_capacity(preview.entries.len());
        let mut grants = Vec::new();
        // Stop at the first hidden entry. Skipping it would present the wrong
        // next track, and even a count could reveal an unshared queue.
        for (entry_id, id) in preview.entries {
            let mut entry = if id.starts_with("jf_") {
                let Some(track) = self.jellyfin.shared_track(&id).await else {
                    break;
                };
                grants.push(track.cancelled);
                Entry {
                    entry_id,
                    title: track.metadata.name.clone(),
                    artist: track.metadata.artist.clone(),
                    duration_ms: track
                        .metadata
                        .audio
                        .as_ref()
                        .map_or(0, |audio| audio.duration_ms),
                    source: match track.identity {
                        Some((server_id, user_id, item_id)) => Source::Jellyfin {
                            server_id,
                            user_id,
                            item_id,
                        },
                        None => Source::Unavailable,
                    },
                }
            } else {
                let Some(track) = self.local_track(&id, entry_id).await? else {
                    break;
                };
                track
            };
            entry.title = display_text(&entry.title);
            if entry.title.is_empty() {
                entry.title = "Untitled track".into();
            }
            entry.artist = display_text(&entry.artist);
            entry.duration_ms = entry.duration_ms.min(i64::MAX as u64);
            entries.push(entry);
        }
        if grants.iter().any(|grant| grant.is_cancelled()) {
            return Ok(stopped);
        }
        let mut entries = entries.into_iter();
        let Some(mut current) = entries.next() else {
            return Ok(stopped);
        };
        if preview.duration_ms > 0 {
            current.duration_ms = preview.duration_ms.min(i64::MAX as u64);
        }
        let has_more = entries.len() > 3;
        Ok(Playback::Active(Box::new(Snapshot {
            session_id: self.session_id.clone(),
            revision: preview.revision,
            status: if preview.paused { "paused" } else { "playing" },
            position_ms: preview.position_ms.min(current.duration_ms),
            current,
            up_next: entries.take(3).collect(),
            has_more,
        })))
    }
}
