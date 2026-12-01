use super::{
    bounded_json, json, valid_id, Items, JellyfinError, JellyfinState, MusicItem, Session,
};
use crate::library::{LibraryError, LibraryState, PlaylistSummary};
use crate::playback::MAX_CONTEXT_TRACKS;
use crate::playback_assets::PlaybackAssetServer;
use futures_util::{stream, StreamExt, TryStreamExt};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};

const ID_PREFIX: &str = "jfp_";
const MAX_LIST_PAGE: u32 = 100;
const MAX_LIST_OFFSET: u32 = 100_000;
const MAX_SNAPSHOT_BYTES: usize = 16 * 1024 * 1024;
const MAX_CONCURRENT_LOOKUPS: usize = 4;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JellyfinPlaylistQuery {
    limit: u32,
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
enum PlaylistEntry {
    Playable { track_id: String },
    UnsupportedMedia,
    UnavailableTrack,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JellyfinPlaylistDetail {
    entries: Vec<PlaylistEntry>,
    revision: String,
    tracks: HashMap<String, MusicItem>,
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
    pub(super) async fn visible_playlists(
        &self,
        query: JellyfinPlaylistQuery,
    ) -> Result<JellyfinPlaylistPage, JellyfinError> {
        let q = query.q.trim();
        if query.limit == 0 || query.offset > MAX_LIST_OFFSET || q.chars().count() > 256 {
            return Err(JellyfinError::new(
                "invalid_query",
                "The playlist search is out of range.",
            ));
        }
        let session = self.session(false).await?;
        let limit = query.limit.min(MAX_LIST_PAGE);
        let mut request = session.request("Items")?.query(&[
            ("UserId", session.user.as_str()),
            ("Recursive", "true"),
            ("IncludeItemTypes", "Playlist"),
            ("MediaTypes", "Audio"),
            ("SortBy", "SortName"),
            ("SortOrder", "Ascending"),
            ("EnableImages", "false"),
            ("EnableUserData", "false"),
            ("EnableTotalRecordCount", "true"),
            ("Limit", &limit.to_string()),
            ("StartIndex", &query.offset.to_string()),
        ]);
        if !q.is_empty() {
            request = request.query(&[("SearchTerm", q)]);
        }
        let page: Items = self.finish(&session, json(request).await).await?;
        if page.items.len() > limit as usize
            || u64::from(query.offset) + page.items.len() as u64 > page.total_record_count
                && !page.items.is_empty()
        {
            return Err(JellyfinError::invalid());
        }
        let mut seen = HashSet::with_capacity(page.items.len());
        let items = page
            .items
            .into_iter()
            .map(|item| {
                if item.kind != "Playlist" || !valid_id(&item.id) || !seen.insert(item.id.clone()) {
                    return Err(JellyfinError::invalid());
                }
                let name = item.name.trim().chars().take(200).collect::<String>();
                Ok(JellyfinPlaylistSummary {
                    id: format!("{ID_PREFIX}{}_{}", session.account_key(), item.id),
                    name: if name.is_empty() {
                        "Untitled playlist".to_owned()
                    } else {
                        name
                    },
                })
            })
            .collect::<Result<_, _>>()?;
        Ok(JellyfinPlaylistPage {
            items,
            total: page.total_record_count,
        })
    }

    async fn authorized_playlist_tracks(
        &self,
        session: &Session,
        mut item_ids: Vec<String>,
    ) -> Result<HashMap<String, MusicItem>, JellyfinError> {
        let mut tracks = HashMap::new();
        if item_ids.is_empty() {
            return Ok(tracks);
        }
        item_ids.sort_unstable();
        item_ids.dedup();
        let roots = self
            .finish(session, Self::music_roots(session).await)
            .await?;
        for root in roots {
            if item_ids.is_empty() {
                break;
            }
            let batches = item_ids
                .chunks(super::MAX_TRACK_LOOKUP)
                .map(|chunk| {
                    chunk
                        .iter()
                        .map(|id| session.identity(&root, id))
                        .collect::<Vec<_>>()
                })
                .collect::<Vec<_>>();
            let root = root.as_str();
            let request =
                stream::iter(batches)
                    .map(move |batch| async move {
                        self.tracks_in_music_root(session, root, &batch).await
                    })
                    .buffer_unordered(MAX_CONCURRENT_LOOKUPS)
                    .try_collect::<Vec<_>>();
            let found = tokio::select! {
                _ = session.cancel.cancelled() => return Err(JellyfinError::disconnected()),
                result = request => result?,
            };
            for track in found.into_iter().flatten() {
                let (_, item) = session.parse_identity(&track.id)?;
                tracks.insert(item.to_owned(), track);
            }
            item_ids.retain(|item| !tracks.contains_key(item));
        }
        Ok(tracks)
    }

    pub(super) async fn playlist_detail(
        &self,
        session: &Session,
        id: &str,
    ) -> Result<JellyfinPlaylistDetail, JellyfinError> {
        let item = playlist_id(session, id)?;
        let request = session
            .request(&format!("Playlists/{item}/Items"))?
            .query(&[
                ("UserId", session.user.as_str()),
                ("StartIndex", "0"),
                ("Limit", &(MAX_CONTEXT_TRACKS + 1).to_string()),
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
        if page.items.len() != page.total_record_count {
            return Err(JellyfinError::new(
                "playlist_changed",
                "Jellyfin did not return the complete playlist. Reload it and try again.",
            ));
        }
        let audio = page
            .items
            .iter()
            .filter(|item| item.kind == "Audio" && valid_id(&item.id))
            .map(|item| item.id.clone())
            .collect();
        let authorized = self.authorized_playlist_tracks(session, audio).await?;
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
                    },
                    None => PlaylistEntry::UnavailableTrack,
                }
            })
            .collect::<Vec<_>>();

        // Positions are distinct even when a file-backed playlist omits occurrence IDs.
        // The revision binds those positions to the exact server order and authorized track IDs.
        let fingerprint = serde_json::to_vec(&(id, &page.items, &entries))
            .map_err(|_| JellyfinError::invalid())?;
        let revision = format!("{:x}", Sha256::digest(fingerprint));
        let tracks = authorized
            .into_values()
            .map(|track| (track.id.clone(), track))
            .collect();
        self.finish(
            session,
            Ok(JellyfinPlaylistDetail {
                entries,
                revision,
                tracks,
            }),
        )
        .await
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
                PlaylistEntry::Playable { track_id } => Some(track_id),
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

#[tauri::command]
pub async fn get_jellyfin_playlist(
    state: tauri::State<'_, JellyfinState>,
    assets: tauri::State<'_, PlaybackAssetServer>,
    id: String,
) -> Result<JellyfinPlaylistDetail, JellyfinError> {
    let session = state.session(false).await?;
    let mut detail = state.playlist_detail(&session, &id).await?;
    for track in detail.tracks.values_mut() {
        track.artwork = Some(assets.artwork_url(&track.id, None));
    }
    Ok(detail)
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
