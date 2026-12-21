use super::index::Index;
use serde::Serialize;
use std::collections::HashMap;

// One measured occurrence on the desktop or a day's cumulative counter from a phone.
#[derive(Clone, Copy)]
pub(super) struct Play {
    pub copy: usize,
    pub date: i32,
    pub ordinal: i32,
    pub ms: i64,
    pub plays: usize,
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
enum Chart {
    Artist,
    Album,
    Track,
    Discovery,
    Rediscovery,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Leader {
    kind: Chart,
    listened_ms: i64,
    plays: usize,
    previous_ms: i64,
    gap_days: i32,
}

// Each scope is a slice of the single page of authorized, playable track rows.
#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Scope {
    pub start: usize,
    pub end: usize,
    pub artists: usize,
    pub albums: usize,
    pub tracks: usize,
    pub plays: usize,
    pub discoveries: usize,
    pub rediscoveries: usize,
}

#[derive(Default)]
struct Total {
    copy: usize,
    ms: i64,
    previous_ms: i64,
    plays: usize,
    last_play: Option<i32>,
    returning: bool,
    gap: i32,
}

impl Total {
    fn add(&mut self, play: Play, current: bool, previous: bool) {
        if current {
            if self.ms == 0 && self.plays == 0 {
                self.copy = play.copy;
            }
            self.ms += play.ms;
            self.plays += play.plays;
        } else if previous {
            self.previous_ms += play.ms;
        }
        if play.plays == 0 {
            return;
        }
        if !current {
            self.returning = true;
        }
        if let Some(last) = self.last_play {
            if current {
                self.gap = self.gap.max(play.ordinal - last);
            }
        }
        self.last_play = Some(play.ordinal);
    }
}

#[derive(Default)]
pub(super) struct Scores {
    artists: HashMap<String, Total>,
    albums: HashMap<usize, Total>,
    tracks: HashMap<usize, Total>,
    plays: usize,
}

impl Scores {
    pub fn observe(
        &mut self,
        index: &Index,
        play: Play,
        collapse: bool,
        start: i32,
        previous: bool,
    ) {
        let current = play.date >= start;
        let copy = play.copy;
        let track = &index.copies.tracks[copy];
        if current {
            self.plays += play.plays;
        }
        let key = if collapse {
            index.track_groups[copy]
        } else {
            copy
        };
        self.tracks
            .entry(key)
            .or_default()
            .add(play, current, previous);
        if let Some(album) = track.album {
            let key = if collapse {
                index.album_groups[album]
            } else {
                album
            };
            self.albums
                .entry(key)
                .or_default()
                .add(play, current, previous);
        }
        let credit = &track.evidence.credit;
        if !credit.is_empty() {
            let artist = index
                .artist_id(&track.artists, credit)
                .unwrap_or_else(|| credit.clone());
            self.artists
                .entry(artist)
                .or_default()
                .add(play, current, previous);
        }
    }

    pub fn finish(
        &self,
        index: &Index,
        limit: usize,
        leaders: &mut Vec<Leader>,
        copies: &mut Vec<usize>,
    ) -> Scope {
        let start = leaders.len();
        let mut rank = |kind: Chart, mut items: Vec<&Total>| {
            items.retain(|item| item.plays > 0);
            let id = |t: &Total| {
                let track = &index.copies.tracks[t.copy];
                let origin = match kind {
                    Chart::Album | Chart::Rediscovery => {
                        track.album.map(|n| &index.copies.albums[n].origin)
                    }
                    Chart::Artist | Chart::Discovery => track
                        .artists
                        .first()
                        .map(|&n| &index.copies.artists[n].origin),
                    Chart::Track => None,
                }
                .unwrap_or(&track.origin);
                origin.id.rsplit('_').next().unwrap_or_default()
            };
            let compare = |a: &&Total, b: &&Total| {
                b.plays
                    .cmp(&a.plays)
                    .then(b.ms.cmp(&a.ms))
                    .then_with(|| id(a).cmp(id(b)))
                    .then(a.copy.cmp(&b.copy))
            };
            let count = items.len();
            if count > limit {
                items.select_nth_unstable_by(limit, compare);
                items.truncate(limit);
            }
            items.sort_unstable_by(compare);
            for t in items {
                leaders.push(Leader {
                    kind,
                    listened_ms: t.ms,
                    previous_ms: t.previous_ms,
                    plays: t.plays,
                    gap_days: t.gap,
                });
                copies.push(t.copy);
            }
            count
        };
        Scope {
            start,
            artists: rank(Chart::Artist, self.artists.values().collect()),
            albums: rank(Chart::Album, self.albums.values().collect()),
            tracks: rank(Chart::Track, self.tracks.values().collect()),
            plays: self.plays,
            discoveries: rank(
                Chart::Discovery,
                self.artists.values().filter(|a| !a.returning).collect(),
            ),
            rediscoveries: rank(
                Chart::Rediscovery,
                self.albums.values().filter(|a| a.gap >= 30).collect(),
            ),
            end: leaders.len(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn discovery_and_rediscovery_only_count_real_plays_and_measure_calendar_days() {
        let mut total = Total::default();
        for (ordinal, plays, current, expected) in [
            (0, 1, false, 0),
            (2, 0, true, 0),
            (29, 1, true, 29),
            (59, 1, true, 30),
            (60, 1, true, 30),
        ] {
            total.add(
                Play {
                    copy: 1,
                    date: 20261201,
                    ordinal,
                    ms: 1000,
                    plays,
                },
                current,
                false,
            );
            assert_eq!(total.gap, expected);
        }
        assert!(total.returning);
        assert_eq!(total.plays, 3);
    }
}
