use super::{
    index, playlist_id, JellyfinError, JellyfinPlaylistSummary, JellyfinState, Session, TrackRead,
};
use crate::jellyfin::{valid_id, MusicLibrary, MAX_CONCURRENT_LOOKUPS, MAX_TRACK_LOOKUP};
use crate::playback::MAX_CONTEXT_TRACKS;
use futures_util::{stream, StreamExt};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use tokio::sync::{Mutex, RwLock};
use unicode_normalization::{char::is_combining_mark, UnicodeNormalization};

type Orders = HashMap<String, Option<Arc<[String]>>>;

#[derive(Default)]
pub(in crate::jellyfin) struct PlaylistIndex {
    orders: RwLock<Orders>,
    discovery: Mutex<()>,
    // Only tracks absent from the published SQLite snapshot reach this cache.
    supplemental: RwLock<HashMap<String, Vec<String>>>,
}

impl PlaylistIndex {
    async fn orders_for(&self, only: Option<&str>) -> Result<Orders, JellyfinError> {
        let known = self.orders.read().await;
        match only {
            None => Ok(known.clone()),
            Some(id) => known
                .get(id)
                .map(|order| HashMap::from([(id.to_owned(), order.clone())]))
                .ok_or_else(|| {
                    JellyfinError::new(
                        "playlist_changed",
                        "Reopen this playlist to search its current tracks.",
                    )
                }),
        }
    }

    pub(super) async fn publish(&self, playlists: &[JellyfinPlaylistSummary]) {
        let _lock = self.discovery.lock().await;
        *self.orders.write().await = playlists
            .iter()
            .map(|p| (p.id.clone(), p.order.clone()))
            .collect();
        self.supplemental.write().await.clear();
    }
    pub(super) async fn remember(&self, id: &str, order: Vec<String>) {
        self.orders
            .write()
            .await
            .insert(id.to_owned(), Some(order.into()));
    }
    pub(super) async fn invalidate(&self, id: &str) {
        let _lock = self.discovery.lock().await;
        if let Some(order) = self.orders.write().await.get_mut(id) {
            *order = None;
        }
    }
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaylistHits {
    counts: HashMap<String, usize>,
    track_ids: Vec<String>,
    incomplete: bool,
}

fn words(text: &str) -> Vec<String> {
    let mut latin_base = false;
    text.nfkd()
        .filter(|c| {
            if is_combining_mark(*c) {
                return !latin_base;
            }
            latin_base = c.is_ascii_alphabetic();
            true
        })
        .nfc()
        .flat_map(char::to_lowercase)
        .collect::<String>()
        .split(|c: char| !c.is_alphanumeric() && !is_combining_mark(c))
        .filter(|word| !word.is_empty())
        .map(str::to_owned)
        .collect()
}

impl JellyfinState {
    async fn search_orders(
        &self,
        session: &Session,
        only: Option<&str>,
    ) -> Result<Orders, JellyfinError> {
        let index = &session.catalog_access.playlists;
        let orders = index.orders_for(only).await?;
        if orders.values().all(Option::is_some) {
            return Ok(orders);
        }
        let _lock = index.discovery.lock().await;
        let mut orders = index.orders_for(only).await?;
        let missing: Vec<_> = orders
            .iter()
            .filter(|(_, v)| v.is_none())
            .map(|(id, _)| id.clone())
            .collect();
        // A typed audio playlist needs only its compact media IDs. Older servers expose them through Items.
        let mut reads = stream::iter(missing)
            .map(|id| async move {
                let raw = playlist_id(session, &id)?;
                let ids = match index::manifest(session, raw).await? {
                    Some(ids) => ids,
                    None => self
                        .playlist_entries(session, raw, 0, MAX_CONTEXT_TRACKS + 1)
                        .await?
                        .items
                        .into_iter()
                        .map(|e| {
                            if e.kind == "Audio" {
                                index::track_key(&e.id)
                            } else {
                                String::new()
                            }
                        })
                        .collect(),
                };
                if ids.len() > MAX_CONTEXT_TRACKS {
                    return Err(super::too_large());
                }
                Ok((id, Arc::<[String]>::from(ids)))
            })
            .buffer_unordered(MAX_CONCURRENT_LOOKUPS);
        while let Some(result) = reads.next().await {
            match result {
                Ok((id, order)) => {
                    if let Some(slot) = index.orders.write().await.get_mut(&id) {
                        // A detail read can publish a newer verified order during discovery.
                        orders.insert(id, Some(slot.get_or_insert(order).clone()));
                    }
                }
                Err(e) if matches!(e.code, "disconnected" | "expired") => return Err(e),
                Err(_) => (),
            }
        }
        Ok(orders)
    }

    pub(in crate::jellyfin) async fn search_playlist_contents(
        &self,
        q: &str,
        only: Option<&str>,
        source_ids: Option<&[String]>,
    ) -> Result<PlaylistHits, JellyfinError> {
        if q.trim().is_empty()
            || q.chars().count() > 256
            || source_ids.is_some_and(|s| s.len() > 500)
        {
            return Err(JellyfinError::invalid());
        }
        let session = self.session(false).await?;
        if let Some(id) = only {
            playlist_id(&session, id)?;
        }
        let roots = self.catalog_libraries(&session, false).await?;
        let roots: Vec<MusicLibrary> = roots
            .iter()
            .filter(|root| source_ids.is_none_or(|s| s.contains(&root.source_id)))
            .cloned()
            .collect();
        if roots.is_empty() {
            return self.finish(&session, Ok(PlaylistHits::default())).await;
        }
        let orders = self.search_orders(&session, only).await?;
        let wanted: HashSet<_> = orders
            .values()
            .flatten()
            .flat_map(|order| order.iter().map(String::as_str))
            .filter(|id| valid_id(id))
            .collect();
        let sources: Vec<_> = roots.iter().map(|r| r.source_id.as_str()).collect();
        let indexed = match &self.catalog {
            Some(catalog) => catalog.playlist_search(&sources, &wanted, q).await?,
            None => HashMap::new(),
        };
        let mut matches: HashMap<&str, String> = indexed
            .iter()
            .filter(|(_, (_, hit))| *hit)
            .map(|(raw, (id, _))| (raw.as_str(), id.clone()))
            .collect();
        let mut unknown: HashSet<_> = wanted
            .iter()
            .copied()
            .filter(|id| !indexed.contains_key(*id))
            .collect();
        let search = &session.catalog_access.playlists;
        let terms: Vec<_> = crate::library::search_terms(q)
            .into_iter()
            .flat_map(|(term, prefix)| words(&term).into_iter().map(move |word| (word, prefix)))
            .collect();
        let accepts = |fields: &[String]| {
            !terms.is_empty()
                && terms.iter().all(|(term, prefix)| {
                    fields.iter().any(|word| {
                        if *prefix {
                            word.starts_with(term)
                        } else {
                            word == term
                        }
                    })
                })
        };
        {
            let known = search.supplemental.read().await;
            unknown.retain(|raw| {
                for root in &roots {
                    let id = session.identity(&root.id, raw);
                    if let Some(tags) = known.get(&id) {
                        if accepts(tags) {
                            matches.insert(raw, id);
                        }
                        return false;
                    }
                }
                true
            });
        }
        let mut incomplete = orders.values().any(Option::is_none);
        // A cold search can report partial results until the background catalog publishes.
        // Typing in a large playlist must never schedule a metadata read for every member.
        if unknown.len() > MAX_TRACK_LOOKUP * MAX_CONCURRENT_LOOKUPS {
            incomplete = true;
        } else {
            let missing: Vec<_> = unknown.into_iter().collect();
            let batches: Vec<Vec<String>> = missing
                .chunks(MAX_TRACK_LOOKUP)
                .map(|batch| batch.iter().map(|id| (*id).to_owned()).collect())
                .collect();
            let mut reads = stream::iter(batches)
                .map(|batch| {
                    let (session, roots) = (&session, &roots);
                    async move {
                        let wanted = batch.iter().map(String::as_str).collect();
                        self.resolve_playlist_members(
                            session,
                            roots,
                            &wanted,
                            TrackRead::Metadata,
                            &mut None,
                        )
                        .await
                    }
                })
                .buffer_unordered(MAX_CONCURRENT_LOOKUPS);
            while let Some(result) = reads.next().await {
                let found = match result {
                    Ok(found) => found,
                    Err(error) if error.code == "unavailable" => {
                        incomplete = true;
                        continue;
                    }
                    Err(error) => return Err(error),
                };
                let mut known = search.supplemental.write().await;
                for (raw, entry) in found {
                    if let Some(song) = entry.song {
                        let mut tags =
                            words(&format!("{} {} {}", song.name, song.artist, song.album));
                        tags.extend(song.artists.iter().flat_map(|credit| words(&credit.name)));
                        if accepts(&tags) {
                            if let Some(&key) = wanted.get(raw.as_str()) {
                                matches.insert(key, entry.id.clone());
                            }
                        }
                        if known.len() < MAX_CONTEXT_TRACKS {
                            known.insert(entry.id, tags);
                        }
                    }
                }
            }
        }
        let counts = orders
            .iter()
            .filter_map(|(id, order)| {
                let count = order
                    .as_ref()?
                    .iter()
                    .filter(|raw| matches.contains_key(raw.as_str()))
                    .count();
                (count > 0).then(|| (id.clone(), count))
            })
            .collect();
        for root in roots {
            Self::require_catalog_lease(&session, &root.id).await?;
        }
        self.finish(
            &session,
            Ok(PlaylistHits {
                counts,
                incomplete,
                track_ids: if only.is_some() {
                    matches.into_values().collect()
                } else {
                    vec![]
                },
            }),
        )
        .await
    }
}
