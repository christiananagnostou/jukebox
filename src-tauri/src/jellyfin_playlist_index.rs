use super::{
    bounded_json, valid_id, JellyfinError, JellyfinPlaylistPage, JellyfinPlaylistQuery,
    JellyfinPlaylistSummary, JellyfinState, Session, ID_PREFIX, MAX_CONTEXT_TRACKS,
    MAX_LIST_OFFSET, MAX_LIST_PAGE, MAX_SNAPSHOT_BYTES,
};
use crate::jellyfin::MAX_CONCURRENT_LOOKUPS;
use futures_util::{stream, StreamExt, TryStreamExt};
use serde::Deserialize;
use std::collections::{HashMap, HashSet};

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct Candidates {
    items: Vec<Candidate>,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct Candidate {
    id: String,
    #[serde(rename = "Type")]
    kind: String,
    media_type: Option<String>,
    #[serde(default)]
    name: serde_json::Value,
}

pub(super) fn untyped(media_type: Option<&str>) -> bool {
    matches!(media_type, None | Some("Unknown") | Some(""))
}

fn track_key(id: &str) -> String {
    // The playlist manifest uses dashed UUIDs. Item queries return compact IDs.
    if id.len() == 36
        && [8, 13, 18, 23]
            .into_iter()
            .all(|at| id.as_bytes()[at] == b'-')
    {
        id.replace('-', "").to_ascii_lowercase()
    } else {
        id.to_ascii_lowercase()
    }
}

pub(super) async fn manifest(
    session: &Session,
    item: &str,
) -> Result<Option<Vec<String>>, JellyfinError> {
    #[derive(Deserialize)]
    #[serde(rename_all = "PascalCase")]
    struct Manifest {
        item_ids: Option<Vec<String>>,
    }
    match bounded_json::<Manifest>(
        session.request(&format!("Playlists/{item}"))?,
        MAX_SNAPSHOT_BYTES,
    )
    .await
    {
        Ok(manifest) => Ok(manifest
            .item_ids
            .map(|ids| ids.iter().map(|id| track_key(id)).collect())),
        Err(error) if matches!(error.code, "access_denied" | "item_missing") => Ok(None),
        Err(error) => Err(error),
    }
}

impl JellyfinState {
    async fn untyped_playlist_tracks(
        &self,
        session: &Session,
        item: &str,
    ) -> Result<Vec<String>, JellyfinError> {
        if let Some(ids) = manifest(session, item).await?.filter(|ids| !ids.is_empty()) {
            if ids.len() > MAX_CONTEXT_TRACKS || ids.iter().any(|id| !valid_id(id)) {
                return Ok(Vec::new());
            }
            return Ok(ids);
        }
        match self
            .playlist_entries(session, item, 0, MAX_CONTEXT_TRACKS + 1)
            .await
        {
            Ok(page)
                if page
                    .items
                    .iter()
                    .all(|row| row.kind == "Audio" && valid_id(&row.id)) =>
            {
                Ok(page.items.iter().map(|row| track_key(&row.id)).collect())
            }
            Ok(_) => Ok(Vec::new()),
            Err(error)
                if matches!(
                    error.code,
                    "access_denied" | "item_missing" | "playlist_too_large"
                ) =>
            {
                Ok(Vec::new())
            }
            Err(error) => Err(error),
        }
    }

    async fn playlist_index(
        &self,
        session: &Session,
    ) -> Result<Vec<JellyfinPlaylistSummary>, JellyfinError> {
        let roots = Self::music_roots(session).await?;
        if roots.is_empty() {
            return Ok(Vec::new());
        }
        let roots = roots.iter().map(String::as_str).collect::<Vec<_>>();
        // A server can omit the virtual Playlists folder and leave a music playlist's
        // MediaType unset. The account-wide Items response omits private rows, but its
        // reported total can count them. Take the bounded visible rows before paging.
        let candidates: Candidates = bounded_json(
            session.request("Items")?.query(&[
                ("UserId", session.user.as_str()),
                ("Recursive", "true"),
                ("IncludeItemTypes", "Playlist"),
                ("SortBy", "SortName"),
                ("SortOrder", "Ascending"),
                ("EnableImages", "false"),
                ("EnableUserData", "false"),
                ("EnableTotalRecordCount", "false"),
            ]),
            MAX_SNAPSHOT_BYTES,
        )
        .await?;
        let mut result = Vec::new();
        let mut seen = HashSet::new();
        for batch in candidates.items.chunks(MAX_CONCURRENT_LOOKUPS * 2) {
            let unknown_ids: Vec<_> = batch
                .iter()
                .filter(|row| {
                    row.kind == "Playlist"
                        && valid_id(&row.id)
                        && untyped(row.media_type.as_deref())
                })
                .map(|row| row.id.clone())
                .collect();
            let unknown: HashMap<_, _> = stream::iter(unknown_ids)
                .map(|id| async move {
                    let tracks = self.untyped_playlist_tracks(session, &id).await?;
                    Ok::<_, JellyfinError>((id, tracks))
                })
                .buffer_unordered(MAX_CONCURRENT_LOOKUPS)
                .try_collect()
                .await?;
            // Overlapping playlists share one set of rooted track and ancestor lookups.
            let ids = unknown.values().flatten().map(String::as_str).collect();
            let music: HashSet<_> = Self::library_items_by_id(session, &roots, ids, "Audio", false)
                .await?
                .into_iter()
                .map(|(_, track)| track_key(&track.id))
                .collect();
            for row in batch {
                let verified = unknown
                    .get(row.id.as_str())
                    .is_some_and(|ids| !ids.is_empty() && ids.iter().all(|id| music.contains(id)));
                if row.kind != "Playlist"
                    || !valid_id(&row.id)
                    || (row.media_type.as_deref() != Some("Audio") && !verified)
                    || !seen.insert(track_key(&row.id))
                {
                    continue;
                }
                let name: String = row
                    .name
                    .as_str()
                    .unwrap_or_default()
                    .trim()
                    .chars()
                    .take(200)
                    .collect();
                result.push(JellyfinPlaylistSummary {
                    id: format!("{ID_PREFIX}{}_{}", session.account_key(), row.id),
                    name: if name.is_empty() {
                        "Untitled playlist".into()
                    } else {
                        name
                    },
                });
            }
        }
        Ok(result)
    }

    pub(in crate::jellyfin) async fn visible_playlists(
        &self,
        query: JellyfinPlaylistQuery,
    ) -> Result<JellyfinPlaylistPage, JellyfinError> {
        let search = query.q.trim();
        if query.limit == Some(0) || query.offset > MAX_LIST_OFFSET || search.chars().count() > 256
        {
            return Err(JellyfinError::new(
                "invalid_query",
                "The playlist search is out of range.",
            ));
        }
        let session = self.session(false).await?;
        let result = tokio::select! {
            biased;
            _ = session.cancel.cancelled() => return Err(JellyfinError::disconnected()),
            result = self.playlist_index(&session) => result,
        };
        let mut rows = self.finish(&session, result).await?;
        if !search.is_empty() {
            let search = search.to_lowercase();
            rows.retain(|row| row.name.to_lowercase().contains(&search));
        }
        let total = rows.len() as u64;
        let limit = query
            .limit
            .map_or(rows.len(), |n| n.min(MAX_LIST_PAGE) as usize);
        Ok(JellyfinPlaylistPage {
            total,
            items: rows
                .into_iter()
                .skip(query.offset as usize)
                .take(limit)
                .collect(),
        })
    }
}
