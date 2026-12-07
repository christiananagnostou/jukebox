use super::{bounded_json, music_item, valid_id, JellyfinError, JellyfinState, MusicItem, Session};
use crate::library::{LibraryError, LibraryState, PlaylistSummary};
use crate::playback::MAX_CONTEXT_TRACKS;
use crate::playback_assets::PlaybackAssetServer;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};

#[path = "jellyfin_playlist_edits.rs"]
pub mod edits;
#[path = "jellyfin_playlist_index.rs"]
mod index;

const ID_PREFIX: &str = "jfp_";
const MAX_LIST_PAGE: u32 = 100;
const MAX_LIST_OFFSET: u32 = 100_000;
const MAX_SNAPSHOT_BYTES: usize = 16 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JellyfinPlaylistQuery {
    limit: Option<u32>,
    #[serde(default)]
    offset: u32,
    #[serde(default)]
    q: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JellyfinPlaylistSummary {
    id: String,
    name: String,
}

#[derive(Serialize)]
pub struct JellyfinPlaylistPage {
    #[serde(skip_serializing_if = "Option::is_none")]
    warning: Option<&'static str>,
    items: Vec<JellyfinPlaylistSummary>,
    total: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct ServerPlaylistItems {
    items: Vec<ServerPlaylistEntry>,
    total_record_count: usize,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "PascalCase")]
struct ServerPlaylistEntry {
    id: String,
    #[serde(rename = "Type")]
    kind: String,
    playlist_item_id: Option<String>,
}

#[derive(Serialize)]
#[serde(
    tag = "state",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum PlaylistEntry {
    Playable {
        track_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        entry_id: Option<String>,
    },
    UnsupportedMedia,
    UnavailableTrack,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JellyfinPlaylistDetail {
    can_reorder: bool,
    entries: Vec<PlaylistEntry>,
    revision: String,
    tracks: HashMap<String, MusicItem>,
}

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum PlaylistRead {
    Complete {
        detail: JellyfinPlaylistDetail,
    },
    Page {
        total: usize,
        entries: Vec<PlaylistEntry>,
        tracks: HashMap<String, MusicItem>,
    },
}

fn playlist_id<'a>(session: &Session, id: &'a str) -> Result<&'a str, JellyfinError> {
    let (account, item) = id
        .strip_prefix(ID_PREFIX)
        .and_then(|id| id.split_once('_'))
        .filter(|(_, item)| valid_id(item))
        .ok_or_else(JellyfinError::missing)?;
    if account != session.account_key() {
        return Err(JellyfinError::new(
            "disconnected",
            "Reconnect to the Jellyfin account that owns this playlist selection.",
        ));
    }
    Ok(item)
}

impl JellyfinState {
    async fn authorized_playlist_tracks(
        &self,
        session: &Session,
        item_ids: Vec<String>,
    ) -> Result<HashMap<String, MusicItem>, JellyfinError> {
        if item_ids.is_empty() {
            return Ok(HashMap::new());
        }
        let roots = self
            .finish(session, Self::music_roots(session).await)
            .await?;
        let roots: Vec<_> = roots.iter().map(String::as_str).collect();
        let ids = item_ids.iter().map(String::as_str).collect();
        let items = self
            .finish(
                session,
                Self::library_items_by_id(session, &roots, ids, "Audio", false).await,
            )
            .await?;
        Ok(items
            .into_iter()
            .map(|(root, item)| (item.id.clone(), music_item(session, &root, "tracks", item)))
            .collect())
    }

    async fn playlist_entries(
        &self,
        session: &Session,
        item: &str,
        offset: usize,
        limit: usize,
    ) -> Result<ServerPlaylistItems, JellyfinError> {
        let request = session
            .request(&format!("Playlists/{item}/Items"))?
            .query(&[
                ("UserId", session.user.as_str()),
                ("StartIndex", &offset.to_string()),
                ("Limit", &limit.to_string()),
                ("EnableImages", "false"),
                ("EnableUserData", "false"),
            ]);
        let response = tokio::select! {
            _ = session.cancel.cancelled() => return Err(JellyfinError::disconnected()),
            result = bounded_json(request, MAX_SNAPSHOT_BYTES) => result,
        };
        let page: ServerPlaylistItems = self.finish(session, response).await?;
        if page.total_record_count > MAX_CONTEXT_TRACKS {
            return Err(JellyfinError::new(
                "playlist_too_large",
                "This Jellyfin playlist exceeds Jukebox’s 10,000-item playback limit.",
            ));
        }
        if page.items.len() != limit.min(page.total_record_count.saturating_sub(offset)) {
            return Err(JellyfinError::new(
                "playlist_changed",
                "Jellyfin did not return the requested entries. Reload the playlist and try again.",
            ));
        }
        Ok(page)
    }

    pub(super) async fn playlist_detail(
        &self,
        session: &Session,
        id: &str,
    ) -> Result<JellyfinPlaylistDetail, JellyfinError> {
        match self
            .playlist_window(session, id, 0, MAX_CONTEXT_TRACKS + 1)
            .await?
        {
            PlaylistRead::Complete { detail } => Ok(detail),
            PlaylistRead::Page { .. } => Err(JellyfinError::invalid()),
        }
    }

    pub(super) async fn playlist_window(
        &self,
        session: &Session,
        id: &str,
        offset: usize,
        limit: usize,
    ) -> Result<PlaylistRead, JellyfinError> {
        let item = playlist_id(session, id)?;
        let mut page = self.playlist_entries(session, item, offset, limit).await?;
        if page.total_record_count == 0 {
            // Some file playlists expose their order only through the compact manifest.
            // Those IDs identify media, so they must never become editable occurrence IDs.
            let result = tokio::select! {
                _ = session.cancel.cancelled() => return Err(JellyfinError::disconnected()),
                result = index::manifest(session, item) => result,
            };
            if let Some(ids) = self.finish(session, result).await? {
                if ids.len() > MAX_CONTEXT_TRACKS {
                    return Err(JellyfinError::new(
                        "playlist_too_large",
                        "This Jellyfin playlist exceeds Jukebox’s 10,000-item playback limit.",
                    ));
                }
                page.total_record_count = ids.len();
                page.items = ids
                    .into_iter()
                    .skip(offset)
                    .take(limit)
                    .map(|id| ServerPlaylistEntry {
                        id,
                        kind: "Audio".into(),
                        playlist_item_id: None,
                    })
                    .collect();
            }
        }
        let audio = page
            .items
            .iter()
            .filter(|item| item.kind == "Audio" && valid_id(&item.id))
            .map(|item| item.id.clone())
            .collect();
        let authorized = self.authorized_playlist_tracks(session, audio).await?;
        // Some servers return the media ID for every repeat or omit it for file playlists.
        // A targeted delete would otherwise remove every occurrence with that ID.
        let mut unique = HashSet::new();
        let mut repeated = HashSet::new();
        for key in page
            .items
            .iter()
            .filter_map(|row| row.playlist_item_id.as_deref())
            .filter(|key| valid_id(key))
        {
            if !unique.insert(key.to_ascii_lowercase()) {
                repeated.insert(key.to_ascii_lowercase());
            }
        }
        let can_reorder = unique.len() == page.items.len();
        let entries = page
            .items
            .iter()
            .map(|item| {
                if item.kind != "Audio" {
                    return PlaylistEntry::UnsupportedMedia;
                }
                match authorized.get(&item.id) {
                    Some(track) => PlaylistEntry::Playable {
                        track_id: track.id.clone(),
                        entry_id: item.playlist_item_id.clone().filter(|id| {
                            valid_id(id) && !repeated.contains(&id.to_ascii_lowercase())
                        }),
                    },
                    None => PlaylistEntry::UnavailableTrack,
                }
            })
            .collect::<Vec<_>>();

        let tracks = authorized
            .into_values()
            .map(|track| (track.id.clone(), track))
            .collect();
        let result = if offset == 0 && entries.len() == page.total_record_count {
            // Only a complete order can identify duplicate occurrences and authorize edits.
            let fingerprint = serde_json::to_vec(&(id, &page.items, &entries))
                .map_err(|_| JellyfinError::invalid())?;
            PlaylistRead::Complete {
                detail: JellyfinPlaylistDetail {
                    can_reorder,
                    entries,
                    revision: format!("{:x}", Sha256::digest(fingerprint)),
                    tracks,
                },
            }
        } else {
            PlaylistRead::Page {
                total: page.total_record_count,
                entries,
                tracks,
            }
        };
        self.finish(session, Ok(result)).await
    }

    pub(super) async fn copy_playlist(
        &self,
        library: &LibraryState,
        id: &str,
        revision: &str,
        name: String,
    ) -> Result<PlaylistSummary, LibraryError> {
        let session = self.session(false).await?;
        let detail = self.playlist_detail(&session, id).await?;
        if revision != detail.revision {
            return Err(JellyfinError::new(
                "playlist_changed",
                "The Jellyfin playlist changed. Reload it before copying.",
            )
            .into());
        }
        let ids = detail
            .entries
            .into_iter()
            .filter_map(|entry| match entry {
                PlaylistEntry::Playable { track_id, .. } => Some(track_id),
                _ => None,
            })
            .collect();
        // Hold the current authorization through the local transaction. Provider reads are done.
        let connection = self.connection.read().await;
        if connection
            .session
            .as_ref()
            .is_none_or(|current| current.namespace != session.namespace)
            || session.cancel.is_cancelled()
        {
            return Err(JellyfinError::disconnected().into());
        }
        library
            .create_copied_playlist(name, ids, detail.tracks)
            .await
    }
}

impl From<JellyfinError> for LibraryError {
    fn from(error: JellyfinError) -> Self {
        Self {
            code: error.code.to_owned(),
            message: error.message.to_owned(),
        }
    }
}

#[tauri::command]
pub async fn list_jellyfin_playlists(
    state: tauri::State<'_, JellyfinState>,
    query: JellyfinPlaylistQuery,
) -> Result<JellyfinPlaylistPage, JellyfinError> {
    state.visible_playlists(query).await
}

fn set_playlist_artwork(tracks: &mut HashMap<String, MusicItem>, assets: &PlaybackAssetServer) {
    for track in tracks.values_mut() {
        track.artwork = Some(assets.artwork_url(&track.id, None));
    }
}

#[tauri::command]
pub async fn get_jellyfin_playlist(
    state: tauri::State<'_, JellyfinState>,
    assets: tauri::State<'_, PlaybackAssetServer>,
    id: String,
) -> Result<JellyfinPlaylistDetail, JellyfinError> {
    let session = state.session(false).await?;
    let mut detail = state.playlist_detail(&session, &id).await?;
    set_playlist_artwork(&mut detail.tracks, &assets);
    Ok(detail)
}

#[tauri::command]
pub async fn get_jellyfin_playlist_page(
    state: tauri::State<'_, JellyfinState>,
    assets: tauri::State<'_, PlaybackAssetServer>,
    id: String,
    offset: usize,
    limit: usize,
) -> Result<PlaylistRead, JellyfinError> {
    if offset > MAX_CONTEXT_TRACKS || !(1..=MAX_LIST_PAGE as usize).contains(&limit) {
        return Err(JellyfinError::invalid());
    }
    let session = state.session(false).await?;
    let mut page = state.playlist_window(&session, &id, offset, limit).await?;
    let tracks = match &mut page {
        PlaylistRead::Complete { detail } => &mut detail.tracks,
        PlaylistRead::Page { tracks, .. } => tracks,
    };
    set_playlist_artwork(tracks, &assets);
    Ok(page)
}

#[tauri::command]
pub async fn copy_jellyfin_playlist(
    state: tauri::State<'_, JellyfinState>,
    library: tauri::State<'_, LibraryState>,
    id: String,
    revision: String,
    name: String,
) -> Result<PlaylistSummary, LibraryError> {
    state.copy_playlist(&library, &id, &revision, name).await
}
