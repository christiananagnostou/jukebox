use super::{bounded_json, music_item, valid_id, JellyfinError, JellyfinState, MusicItem, Session};
use crate::jellyfin::{MusicLibrary, MAX_CONCURRENT_LOOKUPS};
use crate::library::{LibraryError, LibraryState, PlaylistSummary};
use crate::playback::MAX_CONTEXT_TRACKS;
use crate::playback_assets::PlaybackAssetServer;
use futures_util::{stream, StreamExt, TryStreamExt};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};

#[path = "jellyfin_playlist_edits.rs"]
pub mod edits;
#[path = "jellyfin_playlist_index.rs"]
mod index;
#[path = "jellyfin_playlist_search.rs"]
pub(super) mod search;
#[path = "jellyfin_playlist_tracks.rs"]
mod tracks;
pub(super) use tracks::ResolvedTrack;
pub(super) use tracks::TrackRead;

const ID_PREFIX: &str = "jfp_";
const MAX_LIST_PAGE: u32 = 100;
const MAX_LIST_OFFSET: u32 = 100_000;
const MAX_SNAPSHOT_BYTES: usize = 16 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JellyfinPlaylistQuery {
    limit: Option<u32>,
    #[serde(default)]
    refresh: bool,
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
    #[serde(skip)]
    order: Option<std::sync::Arc<[String]>>,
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

#[derive(Clone, Deserialize, Serialize)]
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
        #[serde(skip_serializing_if = "Option::is_none")]
        order: Option<Vec<PlaylistEntry>>,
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

fn too_large() -> JellyfinError {
    JellyfinError::new(
        "playlist_too_large",
        "This Jellyfin playlist exceeds Jukebox’s 10,000-item playback limit.",
    )
}

fn changed_order() -> JellyfinError {
    JellyfinError::new(
        "playlist_changed",
        "The playlist changed while its tracks were loading. Reload the tracks to try again.",
    )
}

impl ServerPlaylistEntry {
    fn audio(id: String) -> Self {
        Self {
            id,
            kind: "Audio".into(),
            playlist_item_id: None,
        }
    }

    fn entry(&self, track: Option<&str>, entry_id: Option<String>) -> PlaylistEntry {
        if self.kind != "Audio" {
            return PlaylistEntry::UnsupportedMedia;
        }
        match track {
            Some(id) => PlaylistEntry::Playable {
                track_id: id.to_owned(),
                entry_id,
            },
            None => PlaylistEntry::UnavailableTrack,
        }
    }
}

impl JellyfinState {
    pub(super) async fn authorized_playlist_tracks(
        &self,
        session: &Session,
        item_ids: Vec<String>,
        read: TrackRead,
    ) -> Result<HashMap<String, MusicItem>, JellyfinError> {
        if item_ids.is_empty() {
            return Ok(HashMap::new());
        }
        let libraries = self
            .catalog_libraries(session, read == TrackRead::VerifyForWrite)
            .await?;
        let ids = item_ids.iter().map(String::as_str).collect();
        let resolved = self
            .resolve_playlist_members(session, &libraries, &ids, read, &mut None)
            .await?;
        Ok(resolved
            .into_iter()
            .filter_map(|(raw, track)| Some((raw, track.song?)))
            .collect())
    }

    async fn playlist_entries(
        &self,
        session: &Session,
        item: &str,
        offset: usize,
        limit: usize,
    ) -> Result<ServerPlaylistItems, JellyfinError> {
        const PAGE_SIZE: usize = 128;
        let fetch = |start: usize, count: usize| async move {
            let request = session
                .request(&format!("Playlists/{item}/Items"))?
                .query(&[
                    ("UserId", session.user.as_str()),
                    ("EnableImages", "false"),
                    ("EnableUserData", "false"),
                ])
                .query(&[("StartIndex", start), ("Limit", count)]);
            let response = tokio::select! {
                _ = session.cancel.cancelled() => return Err(JellyfinError::disconnected()),
                result = bounded_json(request, MAX_SNAPSHOT_BYTES) => result,
            };
            let mut page: ServerPlaylistItems = self.finish(session, response).await?;
            for row in &mut page.items {
                row.id = index::track_key(&row.id);
            }
            if page.total_record_count > MAX_CONTEXT_TRACKS {
                return Err(too_large());
            }
            if page.items.len() > count.min(page.total_record_count.saturating_sub(start))
                || (page.items.is_empty() && start < page.total_record_count)
            {
                return Err(changed_order());
            }
            Ok(page)
        };
        let mut first = fetch(offset, limit.min(PAGE_SIZE)).await?;
        let total = first.total_record_count;
        let end = (offset + limit).min(total);
        let stride = first.items.len();
        if offset + stride < end {
            let mut pages = stream::iter((offset + stride..end).step_by(stride))
                .map(|start| {
                    let count = stride.min(end - start);
                    async move {
                        let page = fetch(start, count).await?;
                        if page.total_record_count != total || page.items.len() != count {
                            return Err(changed_order());
                        }
                        Ok(page.items)
                    }
                })
                .buffered(MAX_CONCURRENT_LOOKUPS);
            while let Some(items) = pages.try_next().await? {
                first.items.extend(items);
            }
        }
        Ok(first)
    }

    async fn playback_order(
        &self,
        session: &Session,
        item: &str,
        first: &ServerPlaylistItems,
        manifest: Option<Vec<String>>,
    ) -> Result<Vec<PlaylistEntry>, JellyfinError> {
        let total = first.total_record_count;
        let compact = match manifest {
            Some(ids) => Some(ids),
            None => match index::manifest(session, item).await {
                Ok(ids) => ids,
                Err(error) if matches!(error.code, "unavailable" | "invalid_response") => None,
                Err(error) => return Err(error),
            },
        };
        // A manifest has media IDs but no editable occurrence IDs. Use it only
        // when its positions agree with the account-visible entries endpoint.
        let raw = if let Some(ids) = compact.filter(|ids| {
            ids.len() == total
                && first
                    .items
                    .iter()
                    .zip(ids)
                    .all(|(row, id)| index::track_key(&row.id) == *id)
        }) {
            ids.into_iter()
                .enumerate()
                .map(|(i, id)| {
                    first
                        .items
                        .get(i)
                        .cloned()
                        .unwrap_or_else(|| ServerPlaylistEntry::audio(id))
                })
                .collect()
        } else {
            let offset = first.items.len();
            let rest = self
                .playlist_entries(session, item, offset, total - offset)
                .await?;
            if rest.total_record_count != total {
                return Err(changed_order());
            }
            first
                .items
                .iter()
                .cloned()
                .chain(rest.items)
                .collect::<Vec<_>>()
        };
        let wanted = raw
            .iter()
            .filter(|row| row.kind == "Audio" && valid_id(&row.id))
            .map(|row| row.id.as_str())
            .collect();
        let libraries = self.catalog_libraries(session, false).await?;
        let resolved = self
            .resolve_playlist_members(
                session,
                &libraries,
                &wanted,
                TrackRead::References,
                &mut None,
            )
            .await?;
        Ok(raw
            .iter()
            .map(|row| row.entry(resolved.get(&row.id).map(|t| t.id.as_str()), None))
            .collect())
    }

    pub(super) async fn playlist_detail(
        &self,
        session: &Session,
        id: &str,
        read: TrackRead,
    ) -> Result<JellyfinPlaylistDetail, JellyfinError> {
        match self
            .playlist_read(session, id, 0, MAX_CONTEXT_TRACKS + 1, read)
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
        self.playlist_read(session, id, offset, limit, TrackRead::Metadata)
            .await
    }

    async fn playlist_read(
        &self,
        session: &Session,
        id: &str,
        offset: usize,
        limit: usize,
        read: TrackRead,
    ) -> Result<PlaylistRead, JellyfinError> {
        let item = playlist_id(session, id)?;
        let mut page = self.playlist_entries(session, item, offset, limit).await?;
        let mut fallback_manifest = None;
        if page.total_record_count == 0 {
            // Some file playlists expose their order only through the compact manifest.
            // Those IDs identify media, so they must never become editable occurrence IDs.
            let result = tokio::select! {
                _ = session.cancel.cancelled() => return Err(JellyfinError::disconnected()),
                result = index::manifest(session, item) => result,
            };
            if let Some(ids) = self.finish(session, result).await? {
                if ids.len() > MAX_CONTEXT_TRACKS {
                    return Err(too_large());
                }
                page.total_record_count = ids.len();
                page.items = ids
                    .iter()
                    .skip(offset)
                    .take(limit)
                    .cloned()
                    .map(ServerPlaylistEntry::audio)
                    .collect();
                fallback_manifest = Some(ids);
            }
        }
        let audio = page
            .items
            .iter()
            .filter(|item| item.kind == "Audio" && valid_id(&item.id))
            .map(|item| item.id.clone())
            .collect();
        let authorized = self
            .authorized_playlist_tracks(session, audio, read)
            .await?;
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
                item.entry(
                    authorized.get(&item.id).map(|track| track.id.as_str()),
                    item.playlist_item_id
                        .clone()
                        .filter(|id| valid_id(id) && !repeated.contains(&id.to_ascii_lowercase())),
                )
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
            let order = if offset == 0 {
                Some(
                    self.playback_order(session, item, &page, fallback_manifest)
                        .await?,
                )
            } else {
                None
            };
            PlaylistRead::Page {
                order,
                total: page.total_record_count,
                entries,
                tracks,
            }
        };
        let result = self.finish(session, Ok(result)).await?;
        let entries = match &result {
            PlaylistRead::Complete { detail } => Some(&detail.entries),
            PlaylistRead::Page { order, .. } => order.as_ref(),
        };
        if let Some(entries) = entries {
            let order = entries
                .iter()
                .map(|entry| match entry {
                    PlaylistEntry::Playable { track_id, .. } => {
                        track_id.rsplit('_').next().unwrap_or_default().to_owned()
                    }
                    _ => String::new(),
                })
                .collect::<Vec<_>>();
            session.catalog_access.playlists.remember(id, order).await;
        }
        Ok(result)
    }

    pub(super) async fn copy_playlist(
        &self,
        library: &LibraryState,
        id: &str,
        revision: &str,
        name: String,
    ) -> Result<PlaylistSummary, LibraryError> {
        let session = self.session(false).await?;
        let detail = self
            .playlist_detail(&session, id, TrackRead::VerifyForWrite)
            .await?;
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
pub async fn search_jellyfin_playlist_contents(
    state: tauri::State<'_, JellyfinState>,
    q: String,
    playlist_id: Option<String>,
    source_ids: Option<Vec<String>>,
) -> Result<search::PlaylistHits, JellyfinError> {
    state
        .search_playlist_contents(&q, playlist_id.as_deref(), source_ids.as_deref())
        .await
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
    let mut detail = state
        .playlist_detail(&session, &id, TrackRead::Metadata)
        .await?;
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
pub async fn get_jellyfin_playlist_tracks(
    state: tauri::State<'_, JellyfinState>,
    assets: tauri::State<'_, PlaybackAssetServer>,
    id: String,
    track_ids: Vec<String>,
) -> Result<HashMap<String, MusicItem>, JellyfinError> {
    if track_ids.len() > MAX_LIST_PAGE as usize {
        return Err(JellyfinError::invalid());
    }
    let session = state.session(false).await?;
    playlist_id(&session, &id)?;
    let raw = track_ids
        .iter()
        .map(|id| {
            session
                .parse_identity(id)
                .map(|(_, track)| track.to_owned())
        })
        .collect::<Result<_, _>>()?;
    let resolved = state
        .authorized_playlist_tracks(&session, raw, TrackRead::Metadata)
        .await?;
    let mut result = HashMap::new();
    for track in resolved.into_values() {
        if track_ids.contains(&track.id) {
            result.insert(track.id.clone(), track);
        }
    }
    set_playlist_artwork(&mut result, &assets);
    state.finish(&session, Ok(result)).await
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
