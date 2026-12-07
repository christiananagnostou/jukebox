use super::{playlist_id, JellyfinPlaylistDetail, PlaylistEntry, TrackRead};
use crate::jellyfin::{bounded_json, checked, json, JellyfinError, JellyfinState, Session};
use crate::library::PlaylistMoveDirection;
use reqwest::Method;
use serde::{Deserialize, Serialize};
use std::time::Duration;

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct Permission {
    user_id: String,
    can_edit: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct PlaylistInfo {
    id: String,
    name: String,
    #[serde(rename = "Type")]
    kind: String,
    media_type: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaylistAccess {
    pub(super) name: String,
    pub(super) can_edit: bool,
    #[serde(skip)]
    verified: Option<JellyfinPlaylistDetail>,
}

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum PlaylistEdit {
    Rename {
        name: String,
        previous_name: String,
    },
    Add {
        track_id: String,
    },
    Move {
        entry_id: String,
        direction: PlaylistMoveDirection,
    },
    Remove {
        entry_id: String,
    },
}

fn changed() -> JellyfinError {
    JellyfinError::new(
        "playlist_changed",
        "This Jellyfin playlist changed. Reload it before editing.",
    )
}

fn entry_position(detail: &JellyfinPlaylistDetail, entry_id: &str) -> Result<usize, JellyfinError> {
    detail.entries.iter().position(|entry| {
        matches!(entry, PlaylistEntry::Playable { entry_id: Some(key), .. } if key == entry_id)
    }).ok_or_else(|| {
        JellyfinError::new(
            "uneditable_entry",
            "Jellyfin cannot edit this occurrence individually. You can edit a Jukebox copy.",
        )
    })
}

impl JellyfinState {
    async fn can_edit_playlist(
        &self,
        session: &Session,
        item: &str,
    ) -> Result<bool, JellyfinError> {
        let request = session.request(&format!("Playlists/{item}/Users/{}", session.user))?;
        let result = tokio::select! {
            _ = session.cancel.cancelled() => return Err(JellyfinError::disconnected()),
            result = bounded_json::<Permission>(request, 4096) => result,
        };
        match self.finish(session, result).await {
            Ok(permission) => Ok(permission.can_edit
                && permission
                    .user_id
                    .replace('-', "")
                    .eq_ignore_ascii_case(&session.user.replace('-', ""))),
            Err(error) if matches!(error.code, "item_missing" | "access_denied") => Ok(false),
            Err(error) => Err(error),
        }
    }

    pub(in crate::jellyfin) async fn playlist_access(
        &self,
        session: &Session,
        id: &str,
    ) -> Result<PlaylistAccess, JellyfinError> {
        let item = playlist_id(session, id)?;
        let read_access = self.can_edit_playlist(session, item);
        let info = session
            .request(&format!("Items/{item}"))?
            .query(&[("UserId", &session.user)]);
        let result = tokio::select! {
            biased;
            _ = session.cancel.cancelled() => return Err(JellyfinError::disconnected()),
            result = async { tokio::try_join!(json::<PlaylistInfo>(info), read_access) } => result,
        };
        let (info, permission) = self.finish(session, result).await?;
        if !info.id.eq_ignore_ascii_case(item) || info.kind != "Playlist" {
            return Err(JellyfinError::missing());
        }
        let verified = if info.media_type.as_deref() != Some("Audio") {
            if !super::index::untyped(info.media_type.as_deref()) {
                return Err(JellyfinError::missing());
            }
            let detail = self
                .playlist_detail(session, id, TrackRead::VerifyForWrite)
                .await?;
            if detail.entries.is_empty()
                || !detail
                    .entries
                    .iter()
                    .all(|entry| matches!(entry, PlaylistEntry::Playable { .. }))
            {
                return Err(JellyfinError::missing());
            }
            Some(detail)
        } else {
            None
        };
        Ok(PlaylistAccess {
            verified,
            name: info.name,
            can_edit: permission,
        })
    }

    pub(in crate::jellyfin) async fn edit_playlist(
        &self,
        id: &str,
        revision: &str,
        edit: PlaylistEdit,
    ) -> Result<(), JellyfinError> {
        let session = self.session(false).await?;
        let item = playlist_id(&session, id)?;
        // Serialize edits originating in this app, then re-read the server before committing.
        let _guard = self.playlist_edits.lock().await;
        let access = self.playlist_access(&session, id).await?;
        if !access.can_edit {
            return Err(JellyfinError::new(
                "access_denied",
                "You have read-only access to this Jellyfin playlist.",
            ));
        }
        let base = format!("Playlists/{item}");
        let current_entries = async {
            let detail = match access.verified {
                Some(detail) => detail,
                None => {
                    self.playlist_detail(&session, id, TrackRead::VerifyForWrite)
                        .await?
                }
            };
            if detail.revision != revision {
                return Err(changed());
            }
            Ok(detail)
        };
        let request = match edit {
            PlaylistEdit::Rename {
                name,
                previous_name,
            } => {
                if previous_name != access.name {
                    return Err(changed());
                }
                let name = name.trim();
                if name.is_empty()
                    || name.chars().count() > 200
                    || name.chars().any(char::is_control)
                {
                    return Err(JellyfinError::new(
                        "invalid_query",
                        "Enter a playlist name of up to 200 characters.",
                    ));
                }
                // A partial update preserves playlist membership and sharing settings.
                session
                    .request_with_method(Method::POST, &base)?
                    .json(&serde_json::json!({"Name": name}))
            }
            PlaylistEdit::Add { track_id } => {
                let detail = current_entries.await?;
                let (root, track) = session.parse_identity(&track_id)?;
                let canonical = session.identity(root, track);
                if detail.tracks.contains_key(&canonical) {
                    return Err(JellyfinError::new(
                        "duplicate_track",
                        "This track is already in the Jellyfin playlist.",
                    ));
                }
                if detail.entries.len() >= crate::playback::MAX_CONTEXT_TRACKS {
                    return Err(JellyfinError::new(
                        "playlist_too_large",
                        "This playlist has reached its 10,000-item limit.",
                    ));
                }
                if self
                    .authorized_playlist_tracks(
                        &session,
                        vec![track.to_owned()],
                        TrackRead::VerifyForWrite,
                    )
                    .await?
                    .get(track)
                    .is_none_or(|item| item.id != canonical)
                {
                    return Err(JellyfinError::access_denied());
                }
                session
                    .request_with_method(Method::POST, &format!("{base}/Items"))?
                    .query(&[("Ids", track), ("UserId", &session.user)])
            }
            PlaylistEdit::Remove { entry_id } => {
                let detail = current_entries.await?;
                entry_position(&detail, &entry_id)?;
                session
                    .request_with_method(Method::DELETE, &format!("{base}/Items"))?
                    .query(&[("EntryIds", entry_id)])
            }
            PlaylistEdit::Move {
                entry_id,
                direction,
            } => {
                let detail = current_entries.await?;
                let position = entry_position(&detail, &entry_id)?;
                if !detail.can_reorder {
                    return Err(JellyfinError::new("uneditable_entry", "Jellyfin did not supply distinct entry IDs for reordering. You can reorder a Jukebox copy."));
                }
                let next = match direction {
                    PlaylistMoveDirection::Up => position.checked_sub(1),
                    PlaylistMoveDirection::Down => position
                        .checked_add(1)
                        .filter(|&i| i < detail.entries.len()),
                }
                .ok_or_else(changed)?;
                session.request_with_method(
                    Method::POST,
                    &format!("{base}/Items/{entry_id}/Move/{next}"),
                )?
            }
        };
        let result = tokio::select! {
            biased;
            _ = session.cancel.cancelled() => return Err(JellyfinError::disconnected()),
            result = request.timeout(Duration::from_secs(20)).send() => checked(result).await.map(|_| ()),
        };
        session.catalog_access.playlists.invalidate(id).await;
        self.finish(
            &session,
            result.map_err(|error| {
                if error.code == "unavailable" {
                    JellyfinError::new(
                        "edit_unconfirmed",
                        "Reload the playlist to check whether Jellyfin saved this change.",
                    )
                } else {
                    error
                }
            }),
        )
        .await
    }
}

#[tauri::command]
pub async fn get_jellyfin_playlist_edit_access(
    state: tauri::State<'_, JellyfinState>,
    id: String,
) -> Result<bool, JellyfinError> {
    let session = state.session(false).await?;
    let item = playlist_id(&session, &id)?;
    state.can_edit_playlist(&session, item).await
}

#[tauri::command]
pub async fn edit_jellyfin_playlist(
    state: tauri::State<'_, JellyfinState>,
    id: String,
    revision: String,
    edit: PlaylistEdit,
) -> Result<(), JellyfinError> {
    state.edit_playlist(&id, &revision, edit).await
}
