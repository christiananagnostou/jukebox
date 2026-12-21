use super::{BrowseKind, GroupedQuery, Index, LibraryError, Origin, Selection, MAX_PAGE_SIZE};
use futures_util::TryStreamExt;
use serde::{Deserialize, Serialize};
use sqlx::SqliteConnection;
use std::collections::{BTreeMap, HashMap};

const LEADERS: usize = 5;

// Dates are local calendar keys (YYYYMMDD), never a count of 24-hour periods.
#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub(crate) enum Listen {
    Overview {
        start: i32,
        end: i32,
        previous_start: i32,
        previous_end: i32,
    },
    Day {
        date: i32,
        through: i64,
    },
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Day {
    date: i32,
    through: i64,
    local_ms: i64,
    jellyfin_ms: i64,
    plays: usize,
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
enum Chart {
    Artist,
    Album,
    Track,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Leader {
    kind: Chart,
    listened_ms: i64,
    plays: usize,
    previous_ms: i64,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Overview {
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub(super) devices: Vec<crate::companion::listening::ListeningDevice>,
    days: Vec<Day>,
    hours: Vec<i64>,
    previous_ms: i64,
    artists: usize,
    tracks: usize,
    // Parallel to the returned track rows. Each row supplies authorized artwork and links.
    leaders: Vec<Leader>,
}

#[derive(Default)]
struct Total {
    copy: usize,
    ms: i64,
    previous_ms: i64,
    plays: usize,
}

impl Total {
    fn add(&mut self, copy: usize, ms: i64, current: bool) {
        if current {
            self.ms += ms;
            self.plays += 1;
            self.copy = copy;
        } else {
            self.previous_ms += ms;
        }
    }
}

fn selection(index: &Index, copy: usize, collapse: bool) -> Selection {
    let group = index.track_groups[copy];
    let members = &index.tracks[group].members;
    Selection {
        primary: copy,
        group,
        copies: (collapse && members.len() > 1).then(|| members.clone()),
    }
}

impl Overview {
    fn rank(
        &mut self,
        kind: Chart,
        totals: impl Iterator<Item = Total>,
        copies: &mut Vec<usize>,
    ) -> usize {
        let mut ranked: Vec<_> = totals.filter(|t| t.plays > 0).collect();
        let key = |t: &Total| (-t.ms, std::cmp::Reverse(t.plays), t.copy);
        let count = ranked.len();
        if count > LEADERS {
            ranked.select_nth_unstable_by_key(LEADERS, key);
            ranked.truncate(LEADERS);
        }
        ranked.sort_unstable_by_key(key);
        for t in ranked {
            self.leaders.push(Leader {
                kind,
                listened_ms: t.ms,
                previous_ms: t.previous_ms,
                plays: t.plays,
            });
            copies.push(t.copy);
        }
        count
    }
}

impl Listen {
    pub(super) fn valid(self, query: &GroupedQuery) -> bool {
        query.q.is_empty()
            && query.collection.is_none()
            && query.view == BrowseKind::Tracks
            && match self {
                Self::Overview {
                    start,
                    end,
                    previous_start,
                    previous_end,
                } => {
                    query.offset == 0
                        && query.limit == MAX_PAGE_SIZE
                        && previous_start <= previous_end
                        && previous_end < start
                        && start <= end
                        && previous_start > 0
                        && end / 10000 - start / 10000 <= 1
                }
                Self::Day { date, through } => date > 0 && through > 0,
            }
    }

    pub(super) async fn read(
        self,
        connection: &mut SqliteConnection,
        index: &Index,
        query: &GroupedQuery,
    ) -> Result<(Vec<Selection>, Option<Overview>), LibraryError> {
        let sources =
            serde_json::to_string(&query.source_ids).map_err(|_| LibraryError::database())?;
        let (start, end, previous_start, previous_end, through) = match self {
            Self::Overview {
                start,
                end,
                previous_start,
                previous_end,
            } => (start, end, previous_start, previous_end, i64::MAX),
            Self::Day { date, through } => (date, date, date, 0, through),
        };
        let mut rows = sqlx::query_as::<_, (i64, String, String, i32, i64, i32)>(
            "SELECT id,collection_source_id,collection_track_id,
                    CAST(strftime('%Y%m%d',started_at,'localtime') AS INTEGER) AS local_day,listened_ms,
                    ((CAST(strftime('%w',started_at,'localtime') AS INTEGER)+6)%7)*24
                      + CAST(strftime('%H',started_at,'localtime') AS INTEGER)
             FROM source_play_history
             WHERE collection_source_id IN (SELECT value FROM json_each(?))
               AND id <= ? AND listened_ms > 0 AND local_day BETWEEN ? AND ?
             ORDER BY started_at,id"
        )
        .bind(sources)
        .bind(through)
        .bind(previous_start)
        .bind(end)
        .fetch(&mut *connection);
        let mut days = BTreeMap::<i32, Day>::new();
        let mut artists = HashMap::<String, Total>::new();
        let mut albums = HashMap::<usize, Total>::new();
        let mut tracks = HashMap::<usize, Total>::new();
        let mut overview = Overview {
            hours: vec![0; 7 * 24],
            ..Overview::default()
        };
        let mut copies = Vec::new();
        while let Some((id, source_id, track_id, date, ms, hour)) = rows
            .try_next()
            .await
            .map_err(|_| LibraryError::database())?
        {
            if date < start && date > previous_end {
                continue;
            }
            let Some(copy) = index.track_position(&Origin {
                source_id,
                id: track_id,
            }) else {
                continue;
            };
            if matches!(self, Self::Day { .. }) {
                copies.push(copy);
                continue;
            }
            let current = date >= start;
            let track = &index.copies.tracks[copy];
            if current {
                let day = days.entry(date).or_insert_with(|| Day {
                    date,
                    ..Day::default()
                });
                day.through = day.through.max(id);
                if track.origin.source_id == "local" {
                    day.local_ms += ms
                } else {
                    day.jellyfin_ms += ms
                }
                day.plays += 1;
                overview.hours[hour as usize] += ms;
            } else {
                overview.previous_ms += ms;
            }
            let track_key = if query.collapse {
                index.track_groups[copy]
            } else {
                copy
            };
            tracks.entry(track_key).or_default().add(copy, ms, current);
            if let Some(album) = track.album {
                let key = if query.collapse {
                    index.album_groups[album]
                } else {
                    album
                };
                albums.entry(key).or_default().add(copy, ms, current);
            }
            let credit = &track.evidence.credit;
            if !credit.is_empty() {
                let artist = index
                    .artist_id(&track.artists, credit)
                    .unwrap_or_else(|| credit.clone());
                artists.entry(artist).or_default().add(copy, ms, current);
            }
        }
        let summary = matches!(self, Self::Overview { .. }).then(|| {
            overview.days = days.into_values().collect();
            overview.artists = overview.rank(Chart::Artist, artists.into_values(), &mut copies);
            overview.rank(Chart::Album, albums.into_values(), &mut copies);
            overview.tracks = overview.rank(Chart::Track, tracks.into_values(), &mut copies);
            overview
        });
        Ok((
            copies
                .into_iter()
                .map(|copy| selection(index, copy, query.collapse))
                .collect(),
            summary,
        ))
    }
}
