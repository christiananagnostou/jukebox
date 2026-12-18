mod data;
mod index;
mod listen;

use std::cmp::Ordering;
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use sqlx::{QueryBuilder, Row as _, Sqlite, SqliteConnection};
use tokio::sync::Mutex;

use crate::jellyfin::{GroupCatalogAccess, JellyfinState, MusicItem};
use crate::metadata::hash_string;
use crate::playback_assets::PlaybackAssetServer;
use crate::remote_access::RemoteTrackSummary;

use super::music_identity::name_key;
use super::query::SortDirection;
use super::repository::{fts_expression, read_revision, track_from_row};
use super::{LibraryError, LibraryState, TrackSort, TrackSummary, MAX_PAGE_SIZE};
use index::{Group, Index, Origin, Row};

const MAX_SOURCES: usize = 32;
const RETAINED_SCOPES: usize = 2;
const RETAINED_ORDERS: usize = 4;

#[derive(Clone, Default)]
pub(super) struct CatalogGroups(Arc<Mutex<VecDeque<CachedScope>>>);

type CachedScope = (Revision, Arc<ScopeIndex>);

struct ScopeIndex {
    index: Arc<Index>,
    orders: Mutex<VecDeque<(OrderKey, Arc<OrderedCatalog>)>>,
}

#[derive(PartialEq)]
struct OrderKey {
    view: BrowseKind,
    collection: Option<GroupCollection>,
    collapse: bool,
    q: String,
    direction: SortDirection,
    sort: TrackSort,
}

struct OrderedCatalog {
    rows: Vec<Selection>,
    heading: Option<CollectionHeading>,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum BrowseKind {
    #[default]
    Artists,
    Albums,
    Tracks,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub(crate) enum GroupCollection {
    Artist {
        id: String,
    },
    Album {
        id: String,
        #[serde(rename = "copyId")]
        copy_id: Option<String>,
    },
}

#[derive(Clone, Debug, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct GroupedQuery {
    pub source_ids: Vec<String>,
    pub view: BrowseKind,
    pub collection: Option<GroupCollection>,
    pub collapse: bool,
    pub q: String,
    pub direction: SortDirection,
    pub sort: TrackSort,
    pub offset: u32,
    pub limit: u32,
    pub(crate) listen: Option<listen::Listen>,
    #[serde(skip)]
    pub(crate) known_revision: Option<i64>,
}

impl Default for GroupedQuery {
    fn default() -> Self {
        Self {
            source_ids: Vec::new(),
            view: BrowseKind::Artists,
            collection: None,
            collapse: true,
            q: String::new(),
            direction: SortDirection::Asc,
            sort: TrackSort::Default,
            offset: 0,
            limit: 50,
            listen: None,
            known_revision: None,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
struct Revision {
    local: Option<i64>,
    remote: Vec<(String, i64)>,
}

impl Revision {
    fn key(&self) -> i64 {
        let hash = hash_string(&format!("{:?}-{:?}", self.local, self.remote));
        i64::from_str_radix(&hash[..13], 16).unwrap_or(0).max(1)
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GroupedPage {
    items: Vec<GroupedItem>,
    total: usize,
    revision: i64,
    indexing: bool,
    source_unavailable: bool,
    collapse: bool,
    collection: Option<CollectionHeading>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    sessions: Vec<listen::Session>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct CollectionHeading {
    name: String,
    artist: String,
    artist_id: Option<String>,
    copies: Vec<Origin>,
}

#[derive(Serialize)]
#[serde(
    tag = "kind",
    rename_all = "lowercase",
    rename_all_fields = "camelCase"
)]
enum GroupedItem {
    Artists {
        id: String,
        name: String,
        album_count: usize,
        track_count: usize,
    },
    Albums {
        id: String,
        name: String,
        artist: String,
        artist_id: Option<String>,
        year: Option<u16>,
        track_count: usize,
        copies: Vec<Origin>,
        cover: Option<String>,
        cover_track: Option<String>,
    },
    Tracks {
        id: String,
        track: TrackItem,
        copies: Vec<Origin>,
        artist_id: Option<String>,
        album_id: Option<String>,
        album_copy_id: Option<String>,
    },
}

#[derive(Clone, Serialize)]
#[serde(untagged)]
enum TrackItem {
    Local(Box<TrackSummary>),
    Jellyfin(Box<MusicItem>),
    Mobile(Box<RemoteTrackSummary>),
}

#[derive(Default)]
struct Hits {
    rows: HashSet<Row>,
    artists: HashSet<String>,
}

#[derive(Clone)]
struct Selection {
    group: usize,
    primary: usize,
    copies: Option<Vec<usize>>,
}

impl Selection {
    fn members(&self) -> &[usize] {
        self.copies
            .as_deref()
            .unwrap_or_else(|| std::slice::from_ref(&self.primary))
    }
}

fn cached<K: PartialEq, V>(entries: &mut VecDeque<(K, Arc<V>)>, key: &K) -> Option<Arc<V>> {
    let index = entries.iter().position(|(saved, _)| saved == key)?;
    if index != 0 {
        let entry = entries.remove(index)?;
        entries.push_front(entry);
    }
    Some(Arc::clone(&entries.front()?.1))
}

impl ScopeIndex {
    async fn ordered(
        &self,
        connection: &mut SqliteConnection,
        revision: &Revision,
        query: &GroupedQuery,
    ) -> Result<Arc<OrderedCatalog>, LibraryError> {
        let key = OrderKey {
            view: query.view,
            collection: query.collection.clone(),
            collapse: query.collapse,
            q: query.q.clone(),
            direction: query.direction,
            sort: query.sort,
        };
        let mut orders = self.orders.lock().await;
        if let Some(rows) = cached(&mut orders, &key) {
            return Ok(rows);
        }
        let hits = search_hits(connection, revision, query).await?;
        let index = Arc::clone(&self.index);
        let query = query.clone();
        let ordered = tauri::async_runtime::spawn_blocking(move || {
            let scope = index.collection_scope(&query);
            Arc::new(OrderedCatalog {
                rows: index.select(&query, &scope, hits.as_ref()),
                heading: scope.heading,
            })
        })
        .await
        .map_err(|_| LibraryError::database())?;
        orders.push_front((key, Arc::clone(&ordered)));
        orders.truncate(RETAINED_ORDERS);
        Ok(ordered)
    }
}

struct CollectionScope {
    eligible: Option<HashSet<usize>>,
    heading: Option<CollectionHeading>,
    album_order: bool,
}

fn invalid_query() -> LibraryError {
    LibraryError::invalid_query("Invalid grouped library query.")
}

async fn source_revision(
    connection: &mut SqliteConnection,
    local: bool,
    sources: Option<&GroupCatalogAccess>,
) -> Result<Revision, LibraryError> {
    let local = if local {
        Some(read_revision(connection).await?)
    } else {
        None
    };
    let mut remote = Vec::new();
    if let Some(access) = sources.filter(|access| !access.sources.is_empty()) {
        let mut query = QueryBuilder::<Sqlite>::new(
            "SELECT source_id, id FROM jellyfin_catalog_snapshots WHERE active = 1 AND source_id IN ("
        );
        let mut list = query.separated(", ");
        for source in &access.sources {
            list.push_bind(&source.source_id);
        }
        list.push_unseparated(") ORDER BY source_id");
        remote = query
            .build_query_as()
            .fetch_all(&mut *connection)
            .await
            .map_err(|_| LibraryError::database())?;
    }
    Ok(Revision { local, remote })
}

async fn finish_group_read(
    connection: sqlx::Transaction<'_, Sqlite>,
    jellyfin: &JellyfinState,
    access: Option<&GroupCatalogAccess>,
) -> Result<(), LibraryError> {
    connection
        .commit()
        .await
        .map_err(|_| LibraryError::database())?;
    if let Some(access) = access {
        jellyfin
            .check_group_catalog_access(access)
            .await
            .map_err(|_| LibraryError::stale_cursor())?;
    }
    Ok(())
}

async fn search_hits(
    connection: &mut SqliteConnection,
    revision: &Revision,
    query: &GroupedQuery,
) -> Result<Option<Hits>, LibraryError> {
    let Some(expression) = fts_expression(&query.q) else {
        return Ok(None);
    };
    let mut hits = Hits::default();
    let in_album = matches!(query.collection, Some(GroupCollection::Album { .. }));
    if revision.local.is_some() {
        let local = if in_album {
            format!("{{title artist file}} : ({expression})")
        } else {
            expression.clone()
        };
        hits.rows.extend(
            sqlx::query_scalar(
                "SELECT songs.rowid FROM songs_fts JOIN songs ON songs.id = songs_fts.song_id WHERE songs_fts MATCH ?",
            )
                .bind(local)
                .fetch_all(&mut *connection)
                .await
                .map_err(|_| LibraryError::database())?
                .into_iter()
                .map(Row::Local),
        );
    }
    if !revision.remote.is_empty() {
        let mut sql = QueryBuilder::<Sqlite>::new(
            "SELECT DISTINCT item.rowid, document.artist_id
               FROM jellyfin_catalog_fts
               JOIN jellyfin_catalog_documents AS document ON document.rowid = jellyfin_catalog_fts.rowid
               JOIN jellyfin_catalog_items AS item ON item.rowid = document.item_rowid
              WHERE jellyfin_catalog_fts MATCH "
        );
        sql.push_bind(if in_album {
            format!("{{title artist}} : ({expression})")
        } else {
            expression
        });
        if query.view == BrowseKind::Artists {
            sql.push(" AND (item.kind = 'artists' OR document.artist_id IS NOT NULL)");
        } else {
            sql.push(" AND item.kind IN ('tracks', 'albums') AND document.artist_id IS NULL");
        }
        sql.push(" AND item.snapshot_id IN (");
        let mut ids = sql.separated(", ");
        for (_, snapshot) in &revision.remote {
            ids.push_bind(*snapshot);
        }
        ids.push_unseparated(")");
        for (rowid, artist) in sql
            .build_query_as::<(i64, Option<String>)>()
            .fetch_all(&mut *connection)
            .await
            .map_err(|_| LibraryError::database())?
        {
            hits.rows.insert(Row::Jellyfin(rowid));
            if let Some(artist) = artist {
                hits.artists.insert(artist);
            }
        }
    }
    Ok(Some(hits))
}

impl Index {
    fn collection_scope(&self, query: &GroupedQuery) -> CollectionScope {
        let (eligible, heading, album_order) = match &query.collection {
            None => {
                return CollectionScope {
                    eligible: None,
                    heading: None,
                    album_order: false,
                }
            }
            Some(GroupCollection::Artist { id }) => {
                self.artist_lookup
                    .get(id)
                    .map_or((Vec::new(), None, false), |&index| {
                        let group = &self.artists[index];
                        let members = match query.view {
                            BrowseKind::Albums => self.artist_albums[index].clone(),
                            BrowseKind::Tracks => self.artist_tracks[index].clone(),
                            BrowseKind::Artists => Vec::new(),
                        };
                        let artist = &self.copies.artists[group.members[0]];
                        (
                            members,
                            Some(CollectionHeading {
                                name: artist.name.clone(),
                                artist: String::new(),
                                artist_id: None,
                                copies: Vec::new(),
                            }),
                            false,
                        )
                    })
            }
            Some(GroupCollection::Album { id, copy_id }) => {
                self.album_lookup
                    .get(id)
                    .map_or((Vec::new(), None, true), |&index| {
                        let group = &self.albums[index];
                        let members = group
                            .members
                            .iter()
                            .map(|&copy| &self.copies.albums[copy])
                            .filter(|copy| copy_id.as_ref().is_none_or(|id| &copy.origin.id == id))
                            .collect::<Vec<_>>();
                        let Some(album) = members.first() else {
                            return (Vec::new(), None, true);
                        };
                        let tracks = members
                            .iter()
                            .flat_map(|member| member.tracks.iter().copied())
                            .collect();
                        (
                            tracks,
                            Some(CollectionHeading {
                                name: album.name.clone(),
                                artist: album.credit.clone(),
                                artist_id: self.artist_id(&album.artists, &album.credit),
                                copies: group
                                    .members
                                    .iter()
                                    .map(|&copy| self.copies.albums[copy].origin.clone())
                                    .collect(),
                            }),
                            true,
                        )
                    })
            }
        };
        CollectionScope {
            eligible: Some(eligible.into_iter().collect()),
            heading,
            album_order,
        }
    }

    fn matches(&self, view: BrowseKind, group: usize, copy: usize, hits: &Hits) -> bool {
        match view {
            BrowseKind::Artists => {
                let artist = &self.copies.artists[copy];
                artist.row.is_some_and(|row| hits.rows.contains(&row))
                    || hits.artists.contains(&artist.origin.id)
                    || self.artist_tracks[group].iter().any(|&track| {
                        matches!(self.copies.tracks[track].row, Row::Local(_))
                            && hits.rows.contains(&self.copies.tracks[track].row)
                    })
            }
            BrowseKind::Albums => {
                let album = &self.copies.albums[copy];
                album.row.is_some_and(|row| hits.rows.contains(&row))
                    || album
                        .tracks
                        .iter()
                        .any(|&track| hits.rows.contains(&self.copies.tracks[track].row))
            }
            BrowseKind::Tracks => hits.rows.contains(&self.copies.tracks[copy].row),
        }
    }

    fn select(
        &self,
        query: &GroupedQuery,
        scope: &CollectionScope,
        hits: Option<&Hits>,
    ) -> Vec<Selection> {
        let groups = self.groups(query.view);
        let collapse = query.collapse || query.view == BrowseKind::Artists;
        let include_artist_copies =
            collapse && matches!(query.collection, Some(GroupCollection::Artist { .. }));
        let mut choices = Vec::new();
        for (group, entry) in groups.iter().enumerate() {
            let eligible = |copy: &usize| {
                scope
                    .eligible
                    .as_ref()
                    .is_none_or(|eligible| eligible.contains(copy))
            };
            // One copy may have better artist credits than another copy of the same music.
            let all_copies = include_artist_copies && entry.members.iter().any(eligible);
            let mut candidates = entry
                .members
                .iter()
                .copied()
                .filter(|copy| all_copies || eligible(copy));
            let matching =
                |copy| hits.is_none_or(|hits| self.matches(query.view, group, copy, hits));
            if collapse {
                let Some(first) = candidates.next() else {
                    continue;
                };
                if let Some(second) = candidates.next() {
                    let mut copies = std::iter::once(first)
                        .chain(std::iter::once(second))
                        .chain(candidates)
                        .collect::<Vec<_>>();
                    if copies.iter().copied().any(matching) {
                        copies.sort_unstable_by_key(|&copy| {
                            let origin = self.origin(query.view, copy);
                            (origin.source_id != "local", &origin.source_id, &origin.id)
                        });
                        choices.push(Selection {
                            group,
                            primary: copies[0],
                            copies: Some(copies),
                        });
                    }
                } else if matching(first) {
                    choices.push(Selection {
                        group,
                        primary: first,
                        copies: None,
                    });
                }
            } else {
                choices.extend(
                    candidates
                        .filter(|&copy| matching(copy))
                        .map(|copy| Selection {
                            group,
                            primary: copy,
                            copies: None,
                        }),
                );
            }
        }
        if query.listen.is_some() {
            return choices;
        }
        if query.view == BrowseKind::Tracks {
            choices.sort_unstable_by(|left, right| {
                let left = &self.copies.tracks[left.primary];
                let right = &self.copies.tracks[right.primary];
                let order = self.compare_tracks(left, right, query.sort, scope.album_order);
                apply_direction(order, query.direction, scope.album_order)
                    .then_with(|| left.origin.id.cmp(&right.origin.id))
            });
        } else {
            // Normalize names once. Virtual pages use the same stable order after a refresh.
            choices.sort_by_cached_key(|selection| {
                let copy = selection.primary;
                let mut credit = String::new();
                let name = match query.view {
                    BrowseKind::Artists => &self.copies.artists[copy].name,
                    _ => {
                        let album = &self.copies.albums[copy];
                        credit = name_key(&album.credit);
                        &album.name
                    }
                };
                (
                    credit,
                    name_key(name),
                    self.id(query.view, selection.group).to_owned(),
                    self.origin(query.view, copy).id.clone(),
                )
            });
            if query.direction == SortDirection::Desc {
                choices.reverse();
            }
        }
        choices
    }

    fn id(&self, view: BrowseKind, group: usize) -> &str {
        let group = &self.groups(view)[group];
        group.id(view, self.origin(view, group.members[0]), None)
    }

    fn groups(&self, view: BrowseKind) -> &[Group] {
        match view {
            BrowseKind::Artists => &self.artists,
            BrowseKind::Albums => &self.albums,
            BrowseKind::Tracks => &self.tracks,
        }
    }

    fn origin(&self, view: BrowseKind, index: usize) -> &Origin {
        match view {
            BrowseKind::Artists => &self.copies.artists[index].origin,
            BrowseKind::Albums => &self.copies.albums[index].origin,
            BrowseKind::Tracks => &self.copies.tracks[index].origin,
        }
    }

    fn artist_id(&self, artists: &[usize], credit: &str) -> Option<String> {
        let credit = name_key(credit);
        let artist = artists
            .iter()
            .copied()
            .find(|&artist| name_key(&self.copies.artists[artist].name) == credit)?;
        Some(
            self.id(BrowseKind::Artists, self.artist_groups[artist])
                .to_owned(),
        )
    }

    fn compare_tracks(
        &self,
        left: &index::Track,
        right: &index::Track,
        sort: TrackSort,
        album: bool,
    ) -> Ordering {
        let position = left.evidence.position().cmp(&right.evidence.position());
        let titles = || left.evidence.title.cmp(&right.evidence.title);
        if album {
            return position.then_with(titles);
        }
        let album_name = |track: &index::Track| {
            track
                .album
                .map(|id| self.copies.albums[id].name.as_str())
                .unwrap_or("")
        };
        let artist = left.evidence.credit.cmp(&right.evidence.credit);
        let album = || album_name(left).cmp(album_name(right));
        let order = match sort {
            TrackSort::Default | TrackSort::Artist => artist.then_with(album).then(position),
            TrackSort::Album => album().then(position),
            TrackSort::Date => left.date.cmp(&right.date),
            TrackSort::DateAdded => left.date_added.cmp(&right.date_added),
            TrackSort::Favorite => left.favorite.cmp(&right.favorite),
            TrackSort::SampleRate => left.sample_rate.cmp(&right.sample_rate),
            TrackSort::Title => titles(),
            TrackSort::Track => position,
        };
        order.then_with(titles)
    }
}

fn apply_direction(order: Ordering, direction: SortDirection, album_order: bool) -> Ordering {
    if direction == SortDirection::Desc && !album_order {
        order.reverse()
    } else {
        order
    }
}

async fn load_tracks(
    connection: &mut SqliteConnection,
    index: &Index,
    selected: &[Selection],
    mobile: bool,
) -> Result<HashMap<Row, TrackItem>, LibraryError> {
    let mut local_ids = Vec::new();
    let mut remote_ids = Vec::new();
    for selection in selected {
        match index.copies.tracks[selection.primary].row {
            Row::Local(row) => local_ids.push(row),
            Row::Jellyfin(row) => remote_ids.push(row),
        }
    }
    let mut tracks = HashMap::new();
    if !local_ids.is_empty() {
        let mut sql =
            QueryBuilder::<Sqlite>::new("SELECT rowid, songs.* FROM songs WHERE rowid IN (");
        let mut ids = sql.separated(", ");
        for id in local_ids {
            ids.push_bind(id);
        }
        ids.push_unseparated(")");
        for row in sql
            .build()
            .fetch_all(&mut *connection)
            .await
            .map_err(|_| LibraryError::database())?
        {
            let item = track_from_row(&row)?;
            tracks.insert(
                Row::Local(row.try_get(0).map_err(|_| LibraryError::database())?),
                if mobile {
                    TrackItem::Mobile(Box::new(RemoteTrackSummary::from(item)))
                } else {
                    TrackItem::Local(Box::new(item))
                },
            );
        }
    }
    if !remote_ids.is_empty() {
        let mut sql = QueryBuilder::<Sqlite>::new(
            "SELECT rowid, metadata FROM jellyfin_catalog_items WHERE rowid IN (",
        );
        let mut ids = sql.separated(", ");
        for id in remote_ids {
            ids.push_bind(id);
        }
        ids.push_unseparated(")");
        for (row, metadata) in sql
            .build_query_as::<(i64, String)>()
            .fetch_all(&mut *connection)
            .await
            .map_err(|_| LibraryError::database())?
        {
            let item = MusicItem::from_catalog(&metadata).map_err(|_| LibraryError::database())?;
            tracks.insert(Row::Jellyfin(row), TrackItem::Jellyfin(Box::new(item)));
        }
    }
    Ok(tracks)
}

struct GroupCounter {
    collapse: bool,
    seen: HashSet<usize>,
}

impl GroupCounter {
    fn count<'a>(
        &mut self,
        mut members: impl ExactSizeIterator<Item = &'a [usize]>,
        groups: &[usize],
    ) -> usize {
        if !self.collapse {
            return members.map(<[usize]>::len).sum();
        }
        let Some(first) = members.next() else {
            return 0;
        };
        if members.len() == 0 && first.len() <= 1 {
            return first.len();
        }
        self.seen.clear();
        for copies in std::iter::once(first).chain(members) {
            self.seen.extend(copies.iter().map(|&copy| groups[copy]));
        }
        self.seen.len()
    }
}

impl LibraryState {
    pub(crate) async fn grouped_catalog(
        &self,
        jellyfin: &JellyfinState,
        mut query: GroupedQuery,
        mobile: bool,
    ) -> Result<Option<GroupedPage>, LibraryError> {
        if query.source_ids.len() > MAX_SOURCES
            || query.q.chars().count() > 256
            || query.source_ids.iter().any(|id| id.len() > 104)
            || query.limit == 0
            || query.limit > MAX_PAGE_SIZE
        {
            return Err(invalid_query());
        }
        if let Some(request) = &query.listen {
            if mobile || !request.valid(&query) {
                return Err(invalid_query());
            }
            // A catalog revision alone does not capture listening history or ratings.
            query.known_revision = None;
        }
        query.source_ids.sort_unstable();
        query.source_ids.dedup();
        let local = query.source_ids.iter().any(|source| source == "local");
        let remote = query
            .source_ids
            .iter()
            .filter(|source| *source != "local")
            .cloned()
            .collect::<Vec<_>>();
        let access = if remote.is_empty() {
            None
        } else {
            tokio::time::timeout(
                Duration::from_millis(750),
                jellyfin.group_catalog_access(&remote, mobile),
            )
            .await
            .ok()
            .and_then(Result::ok)
        };
        self.ensure_initialized().await?;
        let mut connection = self
            .pool()
            .begin()
            .await
            .map_err(|_| LibraryError::database())?;
        let revision = source_revision(&mut connection, local, access.as_ref()).await?;
        let page_revision = revision.key() * 2 + i64::from(query.collapse);
        let indexing = access
            .as_ref()
            .is_some_and(|a| a.sources.len() > revision.remote.len());
        let source_unavailable =
            !remote.is_empty() && access.as_ref().is_none_or(|a| a.unavailable);
        if query.known_revision == Some(page_revision) && !indexing && !source_unavailable {
            finish_group_read(connection, jellyfin, access.as_ref()).await?;
            return Ok(None);
        }
        let index = {
            let mut catalog = self.catalog_groups.0.lock().await;
            match cached(&mut catalog, &revision) {
                Some(index) => index,
                None => {
                    let index = Arc::new(ScopeIndex {
                        index: Arc::new(
                            data::load_index(&mut connection, local, &revision.remote).await?,
                        ),
                        orders: Mutex::default(),
                    });
                    catalog.push_front((revision.clone(), Arc::clone(&index)));
                    catalog.truncate(RETAINED_SCOPES);
                    index
                }
            }
        };
        let (ordered, sessions) = if let Some(request) = &query.listen {
            let (rows, sessions) = request.read(&mut connection, &index.index, &query).await?;
            (
                Arc::new(OrderedCatalog {
                    rows,
                    heading: None,
                }),
                sessions,
            )
        } else {
            (
                index.ordered(&mut connection, &revision, &query).await?,
                Vec::new(),
            )
        };
        let index = &index.index;
        let total = ordered.rows.len();
        let offset = (query.offset as usize).min(total);
        let selected = &ordered.rows[offset..(offset + query.limit as usize).min(total)];
        let mut tracks = if query.view == BrowseKind::Tracks {
            load_tracks(&mut connection, index, selected, mobile).await?
        } else {
            HashMap::new()
        };
        let mut items = Vec::with_capacity(selected.len());
        let mut counter = GroupCounter {
            collapse: query.collapse,
            seen: HashSet::new(),
        };
        for selection in selected {
            let copy = selection.primary;
            let id = index.id(query.view, selection.group).to_owned();
            let members = || {
                selection
                    .members()
                    .iter()
                    .map(|&copy| index.origin(query.view, copy).clone())
                    .collect()
            };
            items.push(match query.view {
                BrowseKind::Artists => GroupedItem::Artists {
                    id,
                    name: index.copies.artists[copy].name.clone(),
                    album_count: counter.count(
                        std::iter::once(index.artist_albums[selection.group].as_slice()),
                        &index.album_groups,
                    ),
                    track_count: counter.count(
                        std::iter::once(index.artist_tracks[selection.group].as_slice()),
                        &index.track_groups,
                    ),
                },
                BrowseKind::Albums => {
                    let album = &index.copies.albums[copy];
                    let track = album
                        .tracks
                        .iter()
                        .map(|&track| &index.copies.tracks[track])
                        .find(|track| !track.artwork.is_empty());
                    GroupedItem::Albums {
                        id,
                        name: album.name.clone(),
                        artist: album.credit.clone(),
                        artist_id: index.artist_id(&album.artists, &album.credit),
                        year: album.year.or_else(|| {
                            selection
                                .members()
                                .iter()
                                .find_map(|&copy| index.copies.albums[copy].year)
                        }),
                        track_count: counter.count(
                            selection
                                .members()
                                .iter()
                                .map(|&copy| index.copies.albums[copy].tracks.as_slice()),
                            &index.track_groups,
                        ),
                        copies: members(),
                        cover: (!mobile)
                            .then(|| track.map(|track| track.artwork.clone()))
                            .flatten(),
                        cover_track: track.map(|track| track.origin.id.clone()),
                    }
                }
                BrowseKind::Tracks => {
                    let track = &index.copies.tracks[copy];
                    GroupedItem::Tracks {
                        id,
                        track: if sessions.is_empty() {
                            tracks.remove(&track.row)
                        } else {
                            // Replaying a session preserves repeated tracks.
                            tracks.get(&track.row).cloned()
                        }
                        .ok_or_else(LibraryError::database)?,
                        copies: members(),
                        artist_id: index.artist_id(&track.artists, &track.evidence.credit),
                        album_id: track.album.map(|album| {
                            index
                                .id(BrowseKind::Albums, index.album_groups[album])
                                .to_owned()
                        }),
                        album_copy_id: track
                            .album
                            .filter(|_| !query.collapse)
                            .map(|album| index.copies.albums[album].origin.id.clone()),
                    }
                }
            });
        }
        finish_group_read(connection, jellyfin, access.as_ref()).await?;
        Ok(Some(GroupedPage {
            items,
            total,
            revision: page_revision,
            indexing,
            source_unavailable,
            collapse: query.collapse,
            collection: ordered.heading.clone(),
            sessions,
        }))
    }
}

#[tauri::command]
pub(crate) async fn query_grouped_catalog(
    library: tauri::State<'_, LibraryState>,
    jellyfin: tauri::State<'_, JellyfinState>,
    assets: tauri::State<'_, PlaybackAssetServer>,
    mut query: GroupedQuery,
    known_revision: Option<i64>,
) -> Result<Option<GroupedPage>, LibraryError> {
    query.known_revision = known_revision;
    let Some(mut page) = library.grouped_catalog(&jellyfin, query, false).await? else {
        return Ok(None);
    };
    for item in &mut page.items {
        match item {
            GroupedItem::Tracks {
                track: TrackItem::Jellyfin(music),
                ..
            } => {
                music.artwork = Some(assets.artwork_url(&music.id, None));
            }
            GroupedItem::Albums { copies, cover, .. } => {
                if let Some(copy) = copies.first().filter(|copy| copy.source_id != "local") {
                    *cover = Some(assets.artwork_url(&copy.id, None));
                }
            }
            _ => {}
        }
    }
    Ok(Some(page))
}

#[cfg(test)]
mod tests {
    use super::{cached, Arc, GroupCounter, VecDeque, RETAINED_ORDERS};

    #[test]
    fn hits_promote_only_the_requested_order_before_eviction() {
        let mut cache = VecDeque::new();
        let mut misses = Vec::new();
        for key in ['A', 'B', 'C', 'D', 'C', 'E', 'D'] {
            let value = cached(&mut cache, &key).unwrap_or_else(|| {
                misses.push(key);
                let value = Arc::new(key);
                cache.push_front((key, value.clone()));
                cache.truncate(RETAINED_ORDERS);
                value
            });
            assert_eq!(*value, key);
        }
        assert_eq!(misses, ['A', 'B', 'C', 'D', 'E']);
        assert_eq!(
            cache.iter().map(|entry| entry.0).collect::<String>(),
            "DECB"
        );
    }

    #[test]
    fn counting_singletons_and_expanded_albums_needs_no_deduplication_storage() {
        let mut counter = GroupCounter {
            collapse: true,
            seen: Default::default(),
        };
        let groups = [0, 0, 1];
        for id in 0..groups.len() {
            assert_eq!(counter.count(std::iter::once([id].as_slice()), &groups), 1);
        }
        assert_eq!(counter.seen.capacity(), 0);
        counter.collapse = false;
        let copies = [&[0, 2][..], &[1][..]];
        assert_eq!(counter.count(copies.into_iter(), &groups), 3);
        assert_eq!(counter.seen.capacity(), 0);
    }

    #[test]
    fn count_is_independent_of_album_copy_boundaries() {
        let groups = [2, 1, 2, 0];
        let mut collapsed = GroupCounter {
            collapse: true,
            seen: Default::default(),
        };
        let mut expanded = GroupCounter {
            collapse: false,
            seen: Default::default(),
        };
        assert_eq!(collapsed.count(std::iter::empty(), &groups), 0);
        assert_eq!(expanded.count(std::iter::empty(), &groups), 0);
        for len in 0..=5 {
            for mut digits in 0..4usize.pow(len) {
                let copies: Vec<_> = (0..len)
                    .map(|_| {
                        let copy = digits % 4;
                        digits /= 4;
                        copy
                    })
                    .collect();
                let mut unique: Vec<_> = copies.iter().map(|&copy| groups[copy]).collect();
                unique.sort_unstable();
                unique.dedup();
                let single = std::iter::once(copies.as_slice());
                assert_eq!(collapsed.count(single.clone(), &groups), unique.len());
                assert_eq!(expanded.count(single, &groups), copies.len());
                for split in 0..=copies.len() {
                    let (left, right) = copies.split_at(split);
                    let members = [left, &[], right];
                    assert_eq!(collapsed.count(members.into_iter(), &groups), unique.len());
                    assert_eq!(expanded.count(members.into_iter(), &groups), copies.len());
                }
            }
        }
    }
}
