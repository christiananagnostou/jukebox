use super::{BrowseKind, GroupedQuery, Index, LibraryError, Origin, Selection, MAX_PAGE_SIZE};
use futures_util::TryStreamExt;
use serde::{Deserialize, Serialize};
use sqlx::SqliteConnection;
use std::collections::{BTreeMap, HashMap};

use super::insights::{Leader, Play, Scope, Scores};
use crate::{
    companion::listening::{self, ListeningDevice},
    jellyfin::TransferAccount,
};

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

#[derive(Default, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Day {
    date: i32,
    through: i64,
    local_ms: i64,
    jellyfin_ms: i64,
    plays: usize,
}

#[derive(Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
struct Phone {
    device_id: String,
    synced_at: Option<i64>,
    managed_by_phone: bool,
    enabled: bool,
    shared: bool,
    partial: bool,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Overview {
    #[serde(skip_serializing_if = "Vec::is_empty")]
    devices: Vec<ListeningDevice>,
    phones: Vec<Phone>,
    days: Vec<Day>,
    recent: Vec<Day>,
    hours: Vec<i64>,
    local_hours: Vec<i64>,
    previous_ms: i64,
    previous_local_ms: i64,
    artists: usize,
    tracks: usize,
    scopes: BTreeMap<String, Scope>,
    leaders: Vec<Leader>,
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
    async fn paired_plays(
        &mut self,
        db: &mut SqliteConnection,
        index: &Index,
        account: &TransferAccount,
        sources: &[String],
        end: i32,
    ) -> sqlx::Result<Vec<(String, Play)>> {
        self.devices = listening::devices(db, account).await?;
        if self.devices.is_empty() {
            return Ok(vec![]);
        }
        self.phones = sqlx::query_as(
            "SELECT listening_id AS device_id,listening_synced_at*1000 AS synced_at,
             rankings_managed_by_phone AS managed_by_phone, rankings_enabled AS enabled,
             rankings_shared AS shared, rankings_partial AS partial
             FROM companion_devices WHERE transfer_account=? AND listening_id IS NOT NULL ORDER BY rowid",
        )
        .bind(&account.key)
        .fetch_all(&mut *db)
        .await?;
        if !self.phones.iter().any(|p| p.shared) {
            return Ok(vec![]);
        }
        let mut rows = sqlx::query_as::<_, (String, String, i32, i32, i64, i64)>(
            "SELECT d.listening_id,t.item_id,CAST(replace(t.day,'-','') AS INTEGER) AS key,
              CAST(julianday(t.day) AS INTEGER), t.listened_ms,t.plays
             FROM companion_devices d JOIN companion_listening_items t ON d.id=t.pairing
             WHERE d.transfer_account=? AND d.rankings_enabled AND d.rankings_shared
              AND t.day>=date('now','localtime','-364 days') AND key<=?",
        )
        .bind(&account.key)
        .bind(end)
        .fetch(db);
        let mut plays = Vec::new();
        // Look up only IDs in the phone history, using the catalog's cached index.
        let prefix = account.source_prefix();
        let mut by_item = HashMap::new();
        while let Some((device, item, date, ordinal, ms, plays_count)) = rows.try_next().await? {
            let copy = by_item.entry(item).or_insert_with_key(|item| {
                sources
                    .iter()
                    .filter(|s| s.starts_with(&prefix))
                    .find_map(|source| {
                        index.track_position(&Origin {
                            source_id: source.clone(),
                            id: format!("{source}_{item}"),
                        })
                    })
            });
            if let Some(copy) = *copy {
                plays.push((
                    device,
                    Play {
                        copy,
                        date,
                        ordinal,
                        ms,
                        plays: plays_count as usize,
                    },
                ));
            } else if let Some(phone) = self.phones.iter_mut().find(|p| p.device_id == device) {
                phone.partial = true;
            }
        }
        Ok(plays)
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
        account: Option<&TransferAccount>,
    ) -> Result<(Vec<Selection>, Option<Overview>), LibraryError> {
        let sources =
            serde_json::to_string(&query.source_ids).map_err(|_| LibraryError::database())?;
        let (start, end, previous_start, previous_end) = match self {
            Self::Overview {
                start,
                end,
                previous_start,
                previous_end,
            } => (start, end, previous_start, previous_end),
            Self::Day { date, through } => {
                let mut rows = sqlx::query_as::<_, (String, String)>(
                    "SELECT collection_source_id,collection_track_id FROM listening_plays
                     WHERE collection_source_id IN (SELECT value FROM json_each(?)) AND id<=?
                       AND CAST(strftime('%Y%m%d',started_at,'localtime') AS INTEGER)=?
                     ORDER BY started_at,id",
                )
                .bind(sources)
                .bind(through)
                .bind(date)
                .fetch(connection);
                let mut tracks = Vec::new();
                while let Some((source_id, id)) = rows
                    .try_next()
                    .await
                    .map_err(|_| LibraryError::database())?
                {
                    if let Some(copy) = index.track_position(&Origin { source_id, id }) {
                        tracks.push(selection(index, copy, query.collapse));
                    }
                }
                return Ok((tracks, None));
            }
        };
        let mut overview = Overview {
            hours: vec![0; 168],
            local_hours: vec![0; 168],
            ..Overview::default()
        };
        let (first_shared, today): (i32, i32) = sqlx::query_as(
            "SELECT CAST(strftime('%Y%m%d','now','localtime','-364 days') AS INTEGER),
                    CAST(strftime('%Y%m%d','now','localtime') AS INTEGER)",
        )
        .fetch_one(&mut *connection)
        .await
        .map_err(|_| LibraryError::database())?;
        let mut plays = if let Some(account) = account.filter(|_| end >= first_shared) {
            overview
                .paired_plays(connection, index, account, &query.source_ids, end)
                .await
                .map_err(|_| LibraryError::database())?
        } else {
            Vec::new()
        };
        let desktop = overview
            .devices
            .first()
            .map(|d| d.device_id.as_str())
            .unwrap_or("all");
        let mut scores = BTreeMap::<String, Scores>::new();
        scores.insert("all".into(), Scores::default());
        if !overview.devices.is_empty() {
            scores.entry(desktop.into()).or_default();
            for phone in &overview.phones {
                if phone.shared {
                    scores.entry(phone.device_id.clone()).or_default();
                }
            }
        }
        let mut days = BTreeMap::<i32, Day>::new();
        let mut rows = sqlx::query_as::<_, (i64, String, String, i32, i64, i32, i32, bool)>(
            "SELECT id,collection_source_id,collection_track_id,
             CAST(strftime('%Y%m%d',started_at,'localtime') AS INTEGER) AS local_day,listened_ms,
             ((CAST(strftime('%w',started_at,'localtime') AS INTEGER)+6)%7)*24
               + CAST(strftime('%H',started_at,'localtime') AS INTEGER),
             CAST(julianday(date(started_at,'localtime')) AS INTEGER),qualified
             FROM listening_plays
             WHERE collection_source_id IN (SELECT value FROM json_each(?))
               AND local_day BETWEEN ? AND ? ORDER BY id",
        )
        .bind(sources)
        .bind(previous_start.min(first_shared))
        .bind(today.max(end))
        .fetch(connection);
        while let Some((id, source_id, track_id, date, ms, hour, ordinal, qualifies)) = rows
            .try_next()
            .await
            .map_err(|_| LibraryError::database())?
        {
            let Some(copy) = index.track_position(&Origin {
                source_id,
                id: track_id,
            }) else {
                continue;
            };
            let local = index.copies.tracks[copy].origin.source_id == "local";
            let day = days.entry(date).or_insert_with(|| Day {
                date,
                ..Day::default()
            });
            day.through = day.through.max(id);
            day.plays += 1;
            if local {
                day.local_ms += ms;
            } else {
                day.jellyfin_ms += ms;
            }
            if date > end {
                continue;
            }
            if date >= start {
                overview.hours[hour as usize] += ms;
                if local {
                    overview.local_hours[hour as usize] += ms;
                }
            } else if date >= previous_start && date <= previous_end {
                overview.previous_ms += ms;
                if local {
                    overview.previous_local_ms += ms;
                }
            }
            let device = if local && !overview.devices.is_empty() {
                "local"
            } else {
                desktop
            };
            plays.push((
                device.to_owned(),
                Play {
                    copy,
                    date,
                    ordinal,
                    ms,
                    plays: usize::from(qualifies),
                },
            ));
        }
        overview.recent = days
            .values()
            .filter(|d| d.date >= first_shared)
            .cloned()
            .collect();
        overview.days = days
            .into_values()
            .filter(|day| day.date >= start && day.date <= end)
            .collect();
        plays.sort_by_key(|(_, p)| p.date);
        for (device, play) in plays {
            let previous = (previous_start..=previous_end).contains(&play.date);
            if device == "all" || (device != "local" && play.date >= first_shared) {
                scores.get_mut("all").unwrap().observe(
                    index,
                    play,
                    query.collapse,
                    start,
                    previous,
                );
            }
            if device != "all" && (device == "local" || play.date >= first_shared) {
                scores.entry(device).or_default().observe(
                    index,
                    play,
                    query.collapse,
                    start,
                    previous,
                );
            }
        }
        // Five lists per scope. Keep every switch in the initial catalog page, even at the pairing limit.
        let limit = 5.min(MAX_PAGE_SIZE as usize / (scores.len() * 5));
        let mut copies = Vec::new();
        for (id, totals) in scores {
            let scope = totals.finish(index, limit, &mut overview.leaders, &mut copies);
            if id == "all" {
                overview.artists = scope.artists;
                overview.tracks = scope.tracks;
            }
            overview.scopes.insert(id, scope);
        }
        Ok((
            copies
                .into_iter()
                .map(|copy| selection(index, copy, query.collapse))
                .collect(),
            Some(overview),
        ))
    }
}
