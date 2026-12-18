use crate::metadata::hash_string;
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::sync::OnceLock;

use super::super::music_identity::{name_key, same_credit, EditionEvidence, TrackEvidence};
use super::BrowseKind;

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Origin {
    pub source_id: String,
    pub id: String,
}

impl Origin {
    fn seed(&self) -> String {
        format!("{}\0{}", self.source_id, self.id)
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub(super) enum Row {
    Local(i64),
    Jellyfin(i64),
}

pub(super) struct Track {
    pub origin: Origin,
    pub row: Row,
    pub album: Option<usize>,
    pub artists: Vec<usize>,
    pub evidence: TrackEvidence,
    pub declared_total: Option<u32>,
    pub date: String,
    pub date_added: String,
    pub favorite: i64,
    pub sample_rate: u32,
    pub artwork: String,
}

pub(super) struct Album {
    pub origin: Origin,
    pub row: Option<Row>,
    pub name: String,
    pub credit: String,
    pub year: Option<u16>,
    pub release_id: Option<String>,
    pub artists: Vec<usize>,
    pub tracks: Vec<usize>,
}

pub(super) struct Artist {
    pub origin: Origin,
    pub row: Option<Row>,
    pub name: String,
    pub authority: Option<String>,
}

pub(super) struct Group {
    id: OnceLock<String>,
    pub members: Vec<usize>,
}

impl Group {
    pub(super) fn id(&self, view: BrowseKind, primary: &Origin, authority: Option<&str>) -> &str {
        self.id.get_or_init(|| group_id(view, primary, authority))
    }
}

fn group_id(view: BrowseKind, origin: &Origin, authority: Option<&str>) -> String {
    let kind = match view {
        BrowseKind::Artists => "artist",
        BrowseKind::Albums => "album",
        BrowseKind::Tracks => "track",
    };
    let key = authority.map_or_else(|| origin.seed(), |id| format!("mb\0{id}"));
    format!("{kind}_{}", hash_string(&key))
}

fn group_lookup<'a>(
    view: BrowseKind,
    groups: &[Group],
    origin: impl Fn(usize) -> &'a Origin,
    authority: impl Fn(usize, &Group) -> Option<&'a str>,
) -> HashMap<String, usize> {
    let mut lookup = HashMap::with_capacity(groups.len() * 2);
    for (index, group) in groups.iter().enumerate() {
        let primary = group.members[0];
        let authority = authority(index, group);
        let id = group.id(view, origin(primary), authority);
        lookup.insert(id.to_owned(), index);
        for &member in &group.members {
            let copy = origin(member);
            if member != primary || authority.is_some() {
                lookup.insert(group_id(view, copy, None), index);
            }
            lookup.insert(copy.id.clone(), index);
        }
    }
    lookup
}

#[derive(Default)]
pub(super) struct Copies {
    pub artists: Vec<Artist>,
    pub albums: Vec<Album>,
    pub tracks: Vec<Track>,
}

pub(super) struct Index {
    pub copies: Copies,
    pub artists: Vec<Group>,
    pub albums: Vec<Group>,
    pub tracks: Vec<Group>,
    track_order: OnceLock<Vec<usize>>,
    pub track_groups: Vec<usize>,
    pub album_groups: Vec<usize>,
    pub artist_groups: Vec<usize>,
    pub artist_lookup: HashMap<String, usize>,
    pub album_lookup: HashMap<String, usize>,
    pub artist_tracks: Vec<Vec<usize>>,
    pub artist_albums: Vec<Vec<usize>>,
}

#[derive(Default)]
struct CandidateGroups<K> {
    groups: Vec<Group>,
    lookup: HashMap<K, Vec<usize>>,
}

impl<K: Eq + std::hash::Hash + Clone> CandidateGroups<K> {
    fn new() -> Self {
        Self {
            groups: Vec::new(),
            lookup: HashMap::new(),
        }
    }

    fn place(&mut self, keys: &[K], member: usize, compatible: impl Fn(usize) -> bool) -> usize {
        let mut candidates = keys
            .iter()
            .filter_map(|key| self.lookup.get(key))
            .flatten()
            .copied()
            .collect::<Vec<_>>();
        candidates.sort_unstable();
        candidates.dedup();
        let mut matches = candidates
            .into_iter()
            .filter(|group| self.groups[*group].members.iter().copied().all(&compatible));
        let match_id = matches.next().filter(|_| matches.next().is_none());
        let group = if let Some(group) = match_id {
            self.groups[group].members.push(member);
            group
        } else {
            let group = self.groups.len();
            self.groups.push(Group {
                id: OnceLock::new(),
                members: vec![member],
            });
            group
        };
        for key in keys {
            let known = self.lookup.entry(key.clone()).or_default();
            if !known.contains(&group) {
                known.push(group);
            }
        }
        group
    }
}

pub(super) fn ordered_album_tracks<'a, 'index>(
    members: impl IntoIterator<Item = &'index usize>,
    tracks: &'a [Track],
) -> Vec<&'a Track> {
    let mut members = members
        .into_iter()
        .map(|&track| &tracks[track])
        .collect::<Vec<_>>();
    members.sort_unstable_by_key(|track| track.evidence.position());
    members
}

pub(super) fn complete_track_list(members: &[&Track]) -> bool {
    let mut previous: Option<(u32, u32)> = None;
    let mut disc_counts = HashMap::new();
    let ordered = members.iter().all(|track| {
        let (disc, number) = track.evidence.position();
        let count = disc_counts.entry(disc).or_insert(0u32);
        *count += 1;
        let follows = previous.is_none_or(|(last_disc, last_number)| {
            if last_disc == disc {
                last_number.checked_add(1) == Some(number)
            } else {
                last_disc.checked_add(1) == Some(disc) && number == 1
            }
        });
        previous = Some((disc, number));
        number == *count && follows
    });
    ordered
        && members
            .first()
            .is_some_and(|track| track.evidence.disc == 1)
        && members.iter().all(|track| {
            track.declared_total.is_none_or(|total| {
                total == members.len() as u32 || total == disc_counts[&track.evidence.disc]
            })
        })
}

fn album_evidence<'a>(album: &Album, tracks: &'a [Track]) -> EditionEvidence<&'a TrackEvidence> {
    // A one-track release needs a recording ID to match by track list.
    // Incomplete releases can still match by release ID and year.
    let members = match album.tracks.as_slice() {
        [only] if tracks[*only].evidence.recording_id.is_none() => Vec::new(),
        members => ordered_album_tracks(members, tracks),
    };
    let complete = complete_track_list(&members);
    let (title, credit, tracks) = if complete {
        (
            name_key(&album.name),
            name_key(&album.credit),
            members.into_iter().map(|track| &track.evidence).collect(),
        )
    } else {
        Default::default()
    };
    EditionEvidence {
        title,
        credit,
        year: album.year,
        release_id: album.release_id.clone(),
        tracks,
        complete,
    }
}

#[derive(Clone, Hash, PartialEq, Eq)]
enum AlbumKey {
    Tracklist(u64),
    Release(String),
}

fn album_keys(evidence: &EditionEvidence<&TrackEvidence>) -> Vec<AlbumKey> {
    let mut keys = Vec::new();
    if evidence.complete {
        let mut shape = DefaultHasher::new();
        (&evidence.title, &evidence.credit).hash(&mut shape);
        for track in &evidence.tracks {
            (track.position(), &track.title, &track.credit).hash(&mut shape);
        }
        keys.push(AlbumKey::Tracklist(shape.finish()));
    }
    if let Some(id) = &evidence.release_id {
        keys.push(AlbumKey::Release(id.clone()));
    }
    keys
}

fn scope_order<T, K: Ord>(
    entries: &[T],
    priority: impl Fn(&T) -> K,
    origin: impl Fn(&T) -> &Origin,
) -> Vec<usize> {
    let mut indexes = (0..entries.len()).collect::<Vec<_>>();
    indexes.sort_unstable_by(|&left, &right| {
        let (left_entry, right_entry) = (&entries[left], &entries[right]);
        (
            priority(left_entry),
            origin(left_entry).source_id != "local",
            &origin(left_entry).id,
        )
            .cmp(&(
                priority(right_entry),
                origin(right_entry).source_id != "local",
                &origin(right_entry).id,
            ))
    });
    indexes
}

fn related_artists(
    left: &[usize],
    right: &[usize],
    names: &[String],
    shared: &mut [HashSet<usize>],
) {
    for &a in left {
        for &b in right {
            if a != b && !names[a].is_empty() && names[a] == names[b] {
                shared[a].insert(b);
                shared[b].insert(a);
            }
        }
    }
}

impl Index {
    // One compact lookup per cached source selection, shared across period changes.
    pub(super) fn track_position(&self, origin: &Origin) -> Option<usize> {
        let tracks = &self.copies.tracks;
        let order = self.track_order.get_or_init(|| {
            let mut order: Vec<_> = (0..tracks.len()).collect();
            order.sort_unstable_by(|&a, &b| tracks[a].origin.cmp(&tracks[b].origin));
            order
        });
        let pos = order
            .binary_search_by(|&i| tracks[i].origin.cmp(origin))
            .ok()?;
        Some(order[pos])
    }

    pub fn new(copies: Copies) -> Self {
        let mut album_map = CandidateGroups::new();
        let mut album_groups = vec![0; copies.albums.len()];
        let editions = copies
            .albums
            .iter()
            .map(|album| album_evidence(album, &copies.tracks))
            .collect::<Vec<_>>();
        for index in scope_order(
            &copies.albums,
            |album| (album.year.is_none(), album.release_id.is_none()),
            |album| &album.origin,
        ) {
            let evidence = &editions[index];
            album_groups[index] = album_map.place(&album_keys(evidence), index, |peer| {
                evidence.matches(&editions[peer])
            });
        }
        let mut track_map = CandidateGroups::new();
        let mut track_groups = vec![0; copies.tracks.len()];
        for index in scope_order(&copies.tracks, |_| (), |track| &track.origin) {
            let track = &copies.tracks[index];
            let key = track
                .album
                .filter(|&album| {
                    album_map.groups[album_groups[album]].members.len() > 1
                        || (!editions[album].complete && copies.albums[album].tracks.len() > 1)
                })
                .map(|album| (album_groups[album], track.evidence.position()));
            track_groups[index] = track_map.place(key.as_slice(), index, |peer| {
                track.evidence.matches(&copies.tracks[peer].evidence)
            });
        }

        let mut shared = vec![HashSet::new(); copies.artists.len()];
        let names = copies
            .artists
            .iter()
            .map(|artist| name_key(&artist.name))
            .collect::<Vec<_>>();
        for group in &album_map.groups {
            for (position, &left) in group.members.iter().enumerate() {
                for &right in &group.members[position + 1..] {
                    related_artists(
                        &copies.albums[left].artists,
                        &copies.albums[right].artists,
                        &names,
                        &mut shared,
                    );
                }
            }
        }
        for group in &track_map.groups {
            for (position, &left) in group.members.iter().enumerate() {
                for &right in &group.members[position + 1..] {
                    related_artists(
                        &copies.tracks[left].artists,
                        &copies.tracks[right].artists,
                        &names,
                        &mut shared,
                    );
                }
            }
        }

        let mut artist_map = CandidateGroups::new();
        let mut artist_groups = vec![0; copies.artists.len()];
        for index in scope_order(
            &copies.artists,
            |artist| artist.authority.is_none(),
            |artist| &artist.origin,
        ) {
            let artist = &copies.artists[index];
            let keys = std::iter::once(format!("name:{}", names[index]))
                .chain(artist.authority.iter().map(|id| format!("id:{id}")))
                .collect::<Vec<_>>();
            artist_groups[index] = artist_map.place(&keys, index, |peer| {
                same_credit(
                    &names[index],
                    artist.authority.as_deref(),
                    &names[peer],
                    copies.artists[peer].authority.as_deref(),
                    shared[index].contains(&peer),
                )
            });
        }

        let mut artist_tracks = vec![Vec::new(); artist_map.groups.len()];
        let mut artist_albums = vec![Vec::new(); artist_map.groups.len()];
        for (index, track) in copies.tracks.iter().enumerate() {
            for &artist in &track.artists {
                let group = artist_groups[artist];
                artist_tracks[group].push(index);
                if let Some(album) = track.album {
                    artist_albums[group].push(album);
                }
            }
        }
        for (index, album) in copies.albums.iter().enumerate() {
            for &artist in &album.artists {
                let group = artist_groups[artist];
                artist_albums[group].push(index);
                artist_tracks[group].extend(&album.tracks);
            }
        }
        for members in artist_tracks.iter_mut().chain(artist_albums.iter_mut()) {
            members.sort_unstable();
            members.dedup();
        }
        let artist_lookup = group_lookup(
            BrowseKind::Artists,
            &artist_map.groups,
            |index| &copies.artists[index].origin,
            |_, group| copies.artists[group.members[0]].authority.as_deref(),
        );
        let album_lookup = group_lookup(
            BrowseKind::Albums,
            &album_map.groups,
            |index| &copies.albums[index].origin,
            |index, group| {
                let id = group
                    .members
                    .iter()
                    .find_map(|&copy| copies.albums[copy].release_id.as_deref())?;
                // Conflicting release metadata can put a provider ID in multiple groups.
                (album_map.lookup[&AlbumKey::Release(id.to_owned())].as_slice() == [index])
                    .then_some(id)
            },
        );
        Self {
            copies,
            artists: artist_map.groups,
            albums: album_map.groups,
            tracks: track_map.groups,
            track_order: OnceLock::new(),
            track_groups,
            album_groups,
            artist_groups,
            artist_lookup,
            album_lookup,
            artist_tracks,
            artist_albums,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn provider_editions(editions: &[(&str, Option<u16>)]) -> Index {
        let albums = editions
            .iter()
            .map(|&(id, year)| Album {
                origin: Origin {
                    source_id: if id == "local-a" { "local" } else { "server" }.into(),
                    id: id.into(),
                },
                row: None,
                name: "Field Notes".into(),
                credit: "Amara Green".into(),
                year,
                release_id: Some("provider-release".into()),
                artists: Vec::new(),
                tracks: Vec::new(),
            })
            .collect();
        Index::new(Copies {
            albums,
            ..Copies::default()
        })
    }

    #[test]
    fn provider_editions_resolve_every_copy_alias_before_track_lists_arrive() {
        let index = provider_editions(&[("stream-a", Some(1981)), ("local-a", Some(1981))]);
        assert_eq!(index.albums.len(), 1);
        for album in &index.copies.albums {
            let alias = group_id(BrowseKind::Albums, &album.origin, None);
            let provider = group_id(BrowseKind::Albums, &album.origin, Some("provider-release"));
            assert_eq!(index.id(BrowseKind::Albums, 0), provider);
            assert_eq!(index.album_lookup[&provider], 0);
            assert_eq!(index.album_lookup[&alias], 0);
            assert_eq!(index.album_lookup[&album.origin.id], 0);
        }
    }

    #[test]
    fn conflicting_release_years_keep_distinct_addressable_editions() {
        let index = provider_editions(&[
            ("stream-a", Some(1981)),
            ("stream-b", Some(1999)),
            ("local-a", None),
        ]);
        assert_eq!(index.albums.len(), 3);
        for (copy, group) in index.copies.albums.iter().zip(&index.album_groups) {
            assert_eq!(index.album_lookup[&copy.origin.id], *group);
            assert_eq!(
                index.album_lookup[index.id(BrowseKind::Albums, *group)],
                *group
            );
        }
    }
}
