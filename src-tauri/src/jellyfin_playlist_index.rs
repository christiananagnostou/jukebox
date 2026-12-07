use super::{
    bounded_json, valid_id, JellyfinError, JellyfinPlaylistPage, JellyfinPlaylistQuery,
    JellyfinPlaylistSummary, JellyfinState, ServerPlaylistItems, Session, ID_PREFIX,
    MAX_CONTEXT_TRACKS, MAX_LIST_OFFSET, MAX_LIST_PAGE, MAX_SNAPSHOT_BYTES,
};
use crate::jellyfin::{MusicLibrary, MAX_CONCURRENT_LOOKUPS, MAX_TRACK_LOOKUP};
use futures_util::{stream, StreamExt};
use serde::Deserialize;
use std::{
    collections::{HashMap, HashSet},
    time::Duration,
};
use tokio::time::{timeout_at, Instant};

const DISCOVERY_BUDGET: Duration = Duration::from_secs(15);
const DISCOVERY_TIMEOUT: &str = "Jellyfin took too long to list playlists. Try again.";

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

impl Candidate {
    fn summary(self, session: &Session) -> JellyfinPlaylistSummary {
        let name: String = self
            .name
            .as_str()
            .unwrap_or_default()
            .trim()
            .chars()
            .take(200)
            .collect();
        JellyfinPlaylistSummary {
            id: format!("{ID_PREFIX}{}_{}", session.account_key(), self.id),
            name: if name.is_empty() {
                "Untitled playlist".into()
            } else {
                name
            },
        }
    }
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

// A cold catalog with a large manifest is cheaper to verify by paging the authorized
// music roots once than by resolving individual tracks and then every parent album.
async fn live_music_ids(
    session: &Session,
    roots: &[&str],
) -> Result<HashSet<String>, JellyfinError> {
    const PAGE_SIZE: usize = 512;
    let mut ids = HashSet::new();
    for root in roots {
        let mut offset = 0;
        loop {
            let page: ServerPlaylistItems = bounded_json(
                session
                    .request("Items")?
                    .query(&[
                        ("UserId", session.user.as_str()),
                        ("ParentId", *root),
                        ("Recursive", "true"),
                        ("IncludeItemTypes", "Audio"),
                        ("EnableImages", "false"),
                        ("EnableUserData", "false"),
                        ("EnableTotalRecordCount", "true"),
                    ])
                    .query(&[("StartIndex", offset), ("Limit", PAGE_SIZE)]),
                MAX_SNAPSHOT_BYTES,
            )
            .await?;
            if page.items.len() > PAGE_SIZE
                || (page.items.is_empty() && offset < page.total_record_count)
            {
                return Err(JellyfinError::invalid());
            }
            offset += page.items.len();
            ids.extend(
                page.items
                    .into_iter()
                    .filter(|item| item.kind == "Audio" && valid_id(&item.id))
                    .map(|item| track_key(&item.id)),
            );
            if offset >= page.total_record_count {
                break;
            }
        }
    }
    Ok(ids)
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
        libraries: &[MusicLibrary],
        rows: &mut Vec<(usize, JellyfinPlaylistSummary)>,
    ) -> Result<(), JellyfinError> {
        if libraries.is_empty() {
            return Ok(());
        }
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
        let mut seen = HashSet::new();
        let mut unclassified = Vec::new();
        for (position, row) in candidates.items.into_iter().enumerate() {
            if row.kind != "Playlist" || !valid_id(&row.id) || !seen.insert(track_key(&row.id)) {
                continue;
            }
            if row.media_type.as_deref() == Some("Audio") {
                rows.push((position, row.summary(session)));
            } else if untyped(row.media_type.as_deref()) {
                unclassified.push((position, row));
            }
        }

        let roots: Vec<_> = libraries.iter().map(|root| root.id.as_str()).collect();
        let sources: Vec<_> = libraries
            .iter()
            .map(|root| root.source_id.as_str())
            .collect();
        let mut membership = HashMap::<String, bool>::new();
        let mut live_inventory = None;
        let mut manifests = stream::iter(unclassified)
            .map(|(position, row)| async move {
                let ids = self.untyped_playlist_tracks(session, &row.id).await?;
                Ok::<_, JellyfinError>((position, row, ids))
            })
            .buffer_unordered(MAX_CONCURRENT_LOOKUPS)
            .ready_chunks(MAX_CONCURRENT_LOOKUPS);
        while let Some(batch) = manifests.next().await {
            let batch = batch.into_iter().collect::<Result<Vec<_>, _>>()?;
            let unknown: HashSet<_> = batch
                .iter()
                .flat_map(|(_, _, ids)| ids)
                .filter(|id| !membership.contains_key(*id))
                .map(String::as_str)
                .collect();
            if !unknown.is_empty() {
                if live_inventory.is_none() {
                    let mut music = match &self.catalog {
                        Some(catalog) => catalog.matching_track_ids(&sources, &unknown).await?,
                        None => HashSet::new(),
                    };
                    let missing: Vec<_> = unknown
                        .iter()
                        .copied()
                        .filter(|id| !music.contains(*id))
                        .collect();
                    if missing.len() > MAX_TRACK_LOOKUP * MAX_CONCURRENT_LOOKUPS {
                        live_inventory = Some(live_music_ids(session, &roots).await?);
                    } else {
                        let live =
                            Self::library_items_by_id(session, &roots, missing, "Audio", false)
                                .await?;
                        music.extend(live.into_iter().map(|(_, item)| track_key(&item.id)));
                        membership.extend(
                            unknown
                                .iter()
                                .map(|&id| (id.to_owned(), music.contains(id))),
                        );
                    }
                }
                if let Some(inventory) = &live_inventory {
                    membership.extend(
                        unknown
                            .into_iter()
                            .map(|id| (id.to_owned(), inventory.contains(id))),
                    );
                }
            }
            for (position, row, ids) in batch {
                if !ids.is_empty() && ids.iter().all(|id| membership.get(id) == Some(&true)) {
                    rows.push((position, row.summary(session)));
                }
            }
        }
        Ok(())
    }

    pub(in crate::jellyfin) async fn visible_playlists(
        &self,
        query: JellyfinPlaylistQuery,
    ) -> Result<JellyfinPlaylistPage, JellyfinError> {
        self.visible_playlists_with_budget(query, DISCOVERY_BUDGET)
            .await
    }

    pub(in crate::jellyfin) async fn visible_playlists_with_budget(
        &self,
        query: JellyfinPlaylistQuery,
        budget: Duration,
    ) -> Result<JellyfinPlaylistPage, JellyfinError> {
        let deadline = Instant::now() + budget;
        let timed_out = |_| JellyfinError::new("playlist_timeout", DISCOVERY_TIMEOUT);
        let search = query.q.trim();
        if query.limit == Some(0) || query.offset > MAX_LIST_OFFSET || search.chars().count() > 256
        {
            return Err(JellyfinError::new(
                "invalid_query",
                "The playlist search is out of range.",
            ));
        }
        let session = timeout_at(deadline, self.session(false))
            .await
            .map_err(timed_out)??;
        let libraries = timeout_at(deadline, self.catalog_libraries(&session, true))
            .await
            .map_err(timed_out)??;
        let mut verified = Vec::new();
        let result = tokio::select! {
            biased;
            _ = session.cancel.cancelled() => return Err(JellyfinError::disconnected()),
            result = timeout_at(deadline, self.playlist_index(&session, &libraries, &mut verified)) => result,
        };
        let result = result.map_err(timed_out).and_then(|index| index);
        let warning = match result {
            Err(error)
                if !verified.is_empty()
                    && matches!(
                        error.code,
                        "playlist_timeout" | "unavailable" | "playlist_changed"
                    ) =>
            {
                Some("Some Jellyfin playlists could not be checked. Try again.")
            }
            Ok(()) => None,
            Err(error) => return self.finish(&session, Err(error)).await,
        };
        for library in libraries.iter() {
            Self::require_catalog_lease(&session, &library.id).await?;
        }
        self.finish(&session, Ok(())).await?;
        verified.sort_unstable_by_key(|(position, _)| *position);
        let mut rows: Vec<_> = verified.into_iter().map(|(_, row)| row).collect();
        if !search.is_empty() {
            let search = search.to_lowercase();
            rows.retain(|row| row.name.to_lowercase().contains(&search));
        }
        let total = rows.len() as u64;
        let limit = query
            .limit
            .map_or(rows.len(), |n| n.min(MAX_LIST_PAGE) as usize);
        Ok(JellyfinPlaylistPage {
            warning,
            total,
            items: rows
                .into_iter()
                .skip(query.offset as usize)
                .take(limit)
                .collect(),
        })
    }
}
