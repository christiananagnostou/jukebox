//! Resolve playlist references only inside the current account's music roots.
use super::{
    bounded_json, index::track_key, music_item, valid_id, JellyfinError, JellyfinState, MusicItem,
    MusicLibrary, Session, MAX_SNAPSHOT_BYTES,
};
use crate::jellyfin::{Item, Items, MAX_CONCURRENT_LOOKUPS, MAX_TRACK_LOOKUP};
use std::collections::{HashMap, HashSet};

#[derive(Clone, Copy, PartialEq, Eq)]
pub(in crate::jellyfin) enum TrackRead {
    References,
    Metadata,
    VerifyForWrite,
}

#[derive(Clone)]
pub(in crate::jellyfin) struct ResolvedTrack {
    pub id: String,
    pub song: Option<MusicItem>,
}

impl ResolvedTrack {
    fn from_item(session: &Session, root: &str, item: Item, metadata: bool) -> (String, Self) {
        let raw = track_key(&item.id);
        let id = session.identity(root, &item.id);
        (
            raw,
            Self {
                id,
                song: metadata.then(|| music_item(session, root, "tracks", item)),
            },
        )
    }
}

impl JellyfinState {
    pub(super) async fn resolve_playlist_members(
        &self,
        session: &Session,
        libraries: &[MusicLibrary],
        wanted: &HashSet<&str>,
        read: TrackRead,
        inventory: &mut Option<HashMap<String, ResolvedTrack>>,
    ) -> Result<HashMap<String, ResolvedTrack>, JellyfinError> {
        if wanted.is_empty() || libraries.is_empty() {
            return Ok(HashMap::new());
        }
        let metadata = read != TrackRead::References;
        let roots: Vec<_> = libraries.iter().map(|root| root.id.as_str()).collect();
        let mut found = HashMap::new();
        if inventory.is_none() {
            if let Some(catalog) = self
                .catalog
                .as_ref()
                .filter(|_| read != TrackRead::VerifyForWrite)
            {
                let sources: Vec<_> = libraries
                    .iter()
                    .map(|root| root.source_id.as_str())
                    .collect();
                found = catalog.playlist_tracks(&sources, wanted, metadata).await?;
            }
            let missing: Vec<_> = wanted
                .iter()
                .copied()
                .filter(|id| !found.contains_key(*id))
                .collect();
            if missing.len() <= MAX_TRACK_LOOKUP * MAX_CONCURRENT_LOOKUPS {
                let items =
                    Self::library_items_by_id::<Item>(session, &roots, missing, "Audio", false)
                        .await?;
                found.extend(
                    items.into_iter().map(|(root, item)| {
                        ResolvedTrack::from_item(session, &root, item, metadata)
                    }),
                );
            } else {
                *inventory = Some(scoped_tracks(session, &roots, wanted, metadata).await?);
            }
        }
        if let Some(all) = inventory {
            found = wanted
                .iter()
                .filter_map(|&id| Some((id.to_owned(), all.get(id)?.clone())))
                .collect();
        }
        for root in roots {
            Self::require_catalog_lease(session, root).await?;
        }
        self.finish(session, Ok(found)).await
    }
}

async fn scoped_tracks(
    session: &Session,
    roots: &[&str],
    wanted: &HashSet<&str>,
    metadata: bool,
) -> Result<HashMap<String, ResolvedTrack>, JellyfinError> {
    const PAGE_SIZE: usize = 512;
    let mut tracks = HashMap::new();
    for root in roots {
        let mut offset = 0;
        loop {
            let page: Items = bounded_json(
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
            let total = page.total_record_count;
            if page.items.len() > PAGE_SIZE
                || total > 1_000_000
                || (page.items.is_empty() && (offset as u64) < total)
            {
                return Err(JellyfinError::invalid());
            }
            offset += page.items.len();
            tracks.extend(
                page.items
                    .into_iter()
                    .filter(|item| {
                        item.kind == "Audio"
                            && valid_id(&item.id)
                            && (!metadata || wanted.contains(track_key(&item.id).as_str()))
                    })
                    .map(|item| ResolvedTrack::from_item(session, root, item, metadata)),
            );
            if offset as u64 >= total {
                break;
            }
        }
    }
    Ok(tracks)
}
