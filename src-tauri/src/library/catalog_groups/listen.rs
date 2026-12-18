use super::{BrowseKind, GroupedQuery, Index, LibraryError, Origin, Selection, MAX_PAGE_SIZE};
use futures_util::TryStreamExt;
use serde::{Deserialize, Serialize};
use sqlx::SqliteConnection;
use std::collections::{HashMap, HashSet};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::sync::Arc;

const CRATE_SIZE: usize = 15;
const MIX_SIZE: usize = 20;
const SESSION_COUNT: usize = 14;
const SESSION_GAP: i64 = 30 * 60;

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub(crate) enum Listen {
    Crate { shelf: Shelf, seed: u32 },
    Radio { station: Station, seed: u32 },
    Rewind { session: Option<i64> },
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Shelf {
    Shuffle,
    Rediscover,
    BarelyPlayed,
    Unplayed,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Station {
    Favorites,
    Familiar,
    Blend,
    DeepCuts,
    Unplayed,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Session {
    id: i64,
    started_at: String,
    listened_ms: i64,
    count: usize,
}

type History = HashMap<Origin, (i64, i64)>;

impl Listen {
    pub(super) fn valid(self, query: &GroupedQuery) -> bool {
        query.q.is_empty()
            && query.collection.is_none()
            && query.offset == 0
            && query.limit == MAX_PAGE_SIZE
            && match self {
                Self::Crate { .. } => query.view == BrowseKind::Albums,
                Self::Radio { .. } | Self::Rewind { .. } => query.view == BrowseKind::Tracks,
            }
    }

    pub(super) async fn read(
        self,
        connection: &mut SqliteConnection,
        index: &Arc<Index>,
        query: &GroupedQuery,
    ) -> Result<(Vec<Selection>, Vec<Session>), LibraryError> {
        let sources =
            serde_json::to_string(&query.source_ids).map_err(|_| LibraryError::database())?;
        if let Self::Rewind { session } = self {
            return rewind(connection, index, query, &sources, session).await;
        }
        let mut history = History::new();
        let mut stars = HashSet::new();
        match self {
            Self::Crate {
                shelf: Shelf::Shuffle,
                ..
            } => {}
            Self::Radio {
                station: Station::Favorites,
                ..
            } => {
                let ratings = sqlx::query_as::<_, (String, String)>(
                    "SELECT source_id, track_id FROM jellyfin_track_ratings
                     WHERE rating > 0 AND source_id IN (SELECT value FROM json_each(?))",
                )
                .bind(&sources)
                .fetch_all(&mut *connection)
                .await
                .map_err(|_| LibraryError::database())?;
                stars.extend(
                    ratings
                        .into_iter()
                        .map(|(source_id, id)| Origin { source_id, id }),
                );
            }
            _ => {
                let mut rows = sqlx::query_as::<_, (String, String, i64, i64)>(
                    "SELECT collection_source_id, collection_track_id, SUM(completed), MAX(id)
                     FROM source_play_history
                     WHERE collection_source_id IN (SELECT value FROM json_each(?))
                       AND (completed = 1 OR listened_ms > 0)
                     GROUP BY collection_source_id, collection_track_id",
                )
                .bind(&sources)
                .fetch(&mut *connection);
                while let Some((source_id, id, plays, last)) = rows
                    .try_next()
                    .await
                    .map_err(|_| LibraryError::database())?
                {
                    history.insert(Origin { source_id, id }, (plays, last));
                }
            }
        }
        let index = index.clone();
        let query = query.clone();
        let rows = tauri::async_runtime::spawn_blocking(move || {
            let choices = index.select(&query, &index.collection_scope(&query), None);
            match self {
                Self::Crate { shelf, seed } => shelf.pick(&index, choices, &history, seed),
                Self::Radio { station, seed } => {
                    station.mix(&index, choices, &history, &stars, seed)
                }
                Self::Rewind { .. } => unreachable!(),
            }
        })
        .await
        .map_err(|_| LibraryError::database())?;
        Ok((rows, Vec::new()))
    }
}

fn shuffle_key(seed: u32, origin: &Origin) -> u64 {
    let mut hasher = DefaultHasher::new();
    (seed, origin).hash(&mut hasher);
    hasher.finish()
}

// Only the visible shelf or mix crosses the desktop bridge.
fn first(mut ranked: Vec<((i64, u64), Selection)>, limit: usize) -> Vec<Selection> {
    if ranked.len() > limit {
        ranked.select_nth_unstable_by_key(limit, |r| r.0);
        ranked.truncate(limit);
    }
    ranked.sort_unstable_by_key(|r| r.0);
    ranked.into_iter().map(|r| r.1).collect()
}

impl Shelf {
    fn pick(
        self,
        index: &Index,
        rows: Vec<Selection>,
        history: &History,
        seed: u32,
    ) -> Vec<Selection> {
        let albums = &index.copies.albums;
        let mut ranked = Vec::new();
        for row in rows {
            let mut tracks = row
                .members()
                .iter()
                .flat_map(|&a| albums[a].tracks.iter().copied())
                .peekable();
            let Some(&first_track) = tracks.peek() else {
                continue;
            };
            let mut last = 0;
            if self != Self::Shuffle {
                let mut played = None;
                let mut played_multiple = false;
                let mut completed = 0;
                let mut distinct = false;
                let first_track = index.track_groups[first_track];
                for track in tracks {
                    let group = index.track_groups[track];
                    distinct |= group != first_track;
                    if let Some(&(plays, id)) = history.get(&index.copies.tracks[track].origin) {
                        played_multiple |= *played.get_or_insert(group) != group;
                        last = last.max(id);
                        completed += plays;
                    }
                }
                let keep = match self {
                    Self::Rediscover => completed > 0,
                    Self::BarelyPlayed => distinct && played.is_some() && !played_multiple,
                    Self::Unplayed => played.is_none(),
                    Self::Shuffle => true,
                };
                if !keep {
                    continue;
                }
            }
            let rank = if self == Self::Rediscover { last } else { 0 };
            let key = shuffle_key(seed, &albums[row.primary].origin);
            ranked.push(((rank, key), row));
        }
        first(ranked, CRATE_SIZE)
    }
}

impl Station {
    fn mix(
        self,
        index: &Index,
        rows: Vec<Selection>,
        history: &History,
        stars: &HashSet<Origin>,
        seed: u32,
    ) -> Vec<Selection> {
        let tracks = &index.copies.tracks;
        let mut picks = Vec::new();
        let mut discoveries = Vec::new();
        for row in rows {
            let mut plays = 0;
            let mut heard = false;
            let mut favorite = false;
            for &copy in row.members() {
                let track = &tracks[copy];
                favorite |= track.favorite > 0 || stars.contains(&track.origin);
                if let Some(&(count, _)) = history.get(&track.origin) {
                    plays += count;
                    heard = true;
                }
            }
            let rank = match self {
                Self::Favorites if favorite => 0,
                Self::Familiar if plays > 0 => -plays,
                Self::Blend => 0,
                Self::DeepCuts if heard => plays,
                Self::Unplayed if !heard => 0,
                _ => continue,
            };
            let key = shuffle_key(seed, &tracks[row.primary].origin);
            let bucket = if self == Self::Blend && !heard {
                &mut discoveries
            } else {
                &mut picks
            };
            bucket.push(((rank, key), row));
        }
        let songs = first(picks, MIX_SIZE);
        if self != Self::Blend {
            return songs;
        }
        let mut familiar = songs.into_iter();
        let mut fresh = first(discoveries, MIX_SIZE).into_iter();
        (0..MIX_SIZE)
            .map_while(|i| {
                if i % 2 == 0 {
                    familiar.next().or_else(|| fresh.next())
                } else {
                    fresh.next().or_else(|| familiar.next())
                }
            })
            .collect()
    }
}

async fn rewind(
    connection: &mut SqliteConnection,
    index: &Index,
    query: &GroupedQuery,
    sources: &str,
    selected: Option<i64>,
) -> Result<(Vec<Selection>, Vec<Session>), LibraryError> {
    // Match the exact historical source before applying the user's copy preference.
    let mut rows = sqlx::query_as::<_, (i64, String, String, String, i64, i64, i64)>(
        "SELECT id, collection_source_id, collection_track_id, started_at, listened_ms,
            unixepoch(started_at), unixepoch(COALESCE(ended_at, updated_at))
         FROM source_play_history
         WHERE collection_source_id IN (SELECT value FROM json_each(?))
           AND (completed = 1 OR listened_ms > 0)
         ORDER BY started_at DESC, id DESC",
    )
    .bind(sources)
    .fetch(&mut *connection);
    let mut sessions: Vec<Session> = Vec::new();
    let mut chosen = Vec::new();
    let mut newer = None;
    let mut lookup = HashMap::new();
    while let Some((id, source_id, track_id, started_at, listened_ms, start, end)) = rows
        .try_next()
        .await
        .map_err(|_| LibraryError::database())?
    {
        if lookup.is_empty() {
            if index.copies.tracks.is_empty() {
                break;
            }
            lookup.extend(
                index
                    .copies
                    .tracks
                    .iter()
                    .enumerate()
                    .map(|(i, t)| (&t.origin, i)),
            );
        }
        let Some(&copy) = lookup.get(&Origin {
            source_id,
            id: track_id,
        }) else {
            continue;
        };
        if newer.is_none_or(|next| next - end > SESSION_GAP)
            || sessions
                .last()
                .is_some_and(|s| s.count == MAX_PAGE_SIZE as usize)
        {
            if sessions.len() == SESSION_COUNT {
                break;
            }
            sessions.push(Session {
                id,
                started_at: String::new(),
                listened_ms: 0,
                count: 0,
            });
        }
        newer = Some(start);
        let current = sessions
            .last_mut()
            .expect("session begins with its first track");
        current.started_at = started_at;
        current.listened_ms += listened_ms;
        current.count += 1;
        if selected.is_none_or(|want| want == current.id)
            && (selected.is_some() || sessions.len() == 1)
        {
            let group = index.track_groups[copy];
            let members = &index.tracks[group].members;
            chosen.push(Selection {
                primary: copy,
                group,
                copies: (query.collapse && members.len() > 1).then(|| members.clone()),
            });
        }
    }
    chosen.reverse();
    Ok((chosen, sessions))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bounded_listen_ranking_matches_full_sort() {
        for size in [0, 1, CRATE_SIZE, MIX_SIZE, MIX_SIZE + 1, 100_000] {
            let mut rows: Vec<_> = (0..size)
                .map(|i| {
                    let rank = (-(i as i64 % 7), (i as u64).wrapping_mul(0x9e3779b97f4a7c15));
                    (
                        rank,
                        Selection {
                            group: i,
                            primary: i,
                            copies: None,
                        },
                    )
                })
                .collect();
            for limit in [CRATE_SIZE, MIX_SIZE] {
                let selected = first(rows.clone(), limit);
                rows.sort_unstable_by_key(|row| row.0);
                assert!(selected
                    .iter()
                    .map(|s| s.primary)
                    .eq(rows.iter().take(limit).map(|row| row.1.primary)));
                rows.reverse();
            }
        }
    }
}
