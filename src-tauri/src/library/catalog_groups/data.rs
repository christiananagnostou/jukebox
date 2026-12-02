use std::collections::HashMap;
use std::path::Path;

use sqlx::{QueryBuilder, Sqlite, SqliteConnection};

use crate::jellyfin::MusicItem;
use crate::metadata::hash_string;

use super::super::music_identity::{
    duration_ms, name_key, release_year, MusicIdentity, TrackEvidence,
};
use super::super::LibraryError;
use super::index::{Album, Artist, Copies, Index, Origin, Row, Track};

#[derive(sqlx::FromRow)]
struct LocalTrack {
    rowid: i64,
    id: String,
    title: String,
    artist: String,
    album: String,
    date: String,
    path: String,
    disc: u32,
    track: u32,
    track_total: i64,
    compilation: bool,
    duration: String,
    music_identity: String,
    date_added: String,
    favorite: i64,
    sample_rate: String,
    artwork: String,
}

#[derive(sqlx::FromRow)]
struct RemoteItem {
    rowid: i64,
    source_id: String,
    disc_number: u32,
    metadata: String,
}

fn origin(id: String, source_id: &str) -> Origin {
    Origin {
        source_id: source_id.to_owned(),
        id,
    }
}

fn local_album_folder(path: &str, disc: u32) -> &str {
    let Some(folder) = Path::new(path).parent() else {
        return path;
    };
    if disc > 0 {
        let basename = folder
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or_default();
        let name = basename.to_ascii_lowercase();
        if ["disc", "disk", "cd"]
            .into_iter()
            .filter_map(|prefix| name.strip_prefix(prefix))
            .any(|number| number.trim_matches([' ', '-', '_', '.']).parse::<u32>() == Ok(disc))
        {
            return folder.parent().and_then(Path::to_str).unwrap_or(path);
        }
    }
    folder.to_str().unwrap_or(path)
}

fn local_artist(
    copies: &mut Copies,
    names: &mut HashMap<(String, Option<String>), usize>,
    name: &str,
    id: Option<String>,
) -> Option<usize> {
    if name.trim().is_empty() {
        return None;
    }
    Some(
        *names
            .entry((name.to_owned(), id.clone()))
            .or_insert_with(|| {
                let index = copies.artists.len();
                copies.artists.push(Artist {
                    origin: origin(
                        hash_string(&format!("{name}\0{}", id.as_deref().unwrap_or_default())),
                        "local",
                    ),
                    row: None,
                    name: name.to_owned(),
                    authority: id,
                });
                index
            }),
    )
}

fn add_local(copies: &mut Copies, rows: Vec<LocalTrack>) -> Result<(), LibraryError> {
    let mut albums = HashMap::<String, usize>::new();
    let mut artists = HashMap::new();
    for row in rows {
        let identity: MusicIdentity =
            serde_json::from_str(&row.music_identity).map_err(|_| LibraryError::database())?;
        let artist = local_artist(
            copies,
            &mut artists,
            &row.artist,
            identity.artist_id.clone(),
        );
        let album_credit = identity
            .album_artist
            .as_deref()
            .unwrap_or(if row.compilation {
                "Various Artists"
            } else {
                row.artist.as_str()
            });
        let album = if row.album.trim().is_empty() {
            None
        } else {
            let year = release_year(&row.date);
            let key = hash_string(&format!(
                "{}\0{}\0{}\0{year:?}\0{}",
                local_album_folder(&row.path, row.disc),
                name_key(&row.album),
                name_key(album_credit),
                identity.release_id.as_deref().unwrap_or_default()
            ));
            let index = *albums.entry(key.clone()).or_insert_with(|| {
                let index = copies.albums.len();
                let album_artists = if name_key(album_credit) == name_key(&row.artist) {
                    artist.into_iter().collect()
                } else if row.compilation && name_key(album_credit) == "various artists" {
                    Vec::new()
                } else {
                    local_artist(copies, &mut artists, album_credit, None)
                        .into_iter()
                        .collect()
                };
                copies.albums.push(Album {
                    origin: origin(key, "local"),
                    row: None,
                    name: row.album.to_owned(),
                    credit: album_credit.to_owned(),
                    year,
                    release_id: identity.release_id.clone(),
                    tracks: Vec::new(),
                    artists: album_artists,
                });
                index
            });
            copies.albums[index].tracks.push(copies.tracks.len());
            Some(index)
        };
        copies.tracks.push(Track {
            origin: origin(row.id, "local"),
            row: Row::Local(row.rowid),
            album,
            artists: artist.into_iter().collect(),
            evidence: TrackEvidence {
                disc: row.disc.max(1),
                number: row.track,
                title: name_key(&row.title),
                credit: name_key(&row.artist),
                duration_ms: duration_ms(&row.duration),
                recording_id: identity.recording_id,
            },
            declared_total: u32::try_from(row.track_total)
                .ok()
                .filter(|total| *total > 0),
            date: row.date,
            date_added: row.date_added,
            favorite: row.favorite,
            sample_rate: row.sample_rate.parse().unwrap_or_default(),
            artwork: row.artwork,
        });
    }
    Ok(())
}

fn add_jellyfin(copies: &mut Copies, rows: Vec<RemoteItem>) -> Result<(), LibraryError> {
    let entries = rows
        .into_iter()
        .map(|row| {
            let item: MusicItem =
                serde_json::from_str(&row.metadata).map_err(|_| LibraryError::database())?;
            Ok((row, item))
        })
        .collect::<Result<Vec<_>, LibraryError>>()?;
    let mut artist_ids = HashMap::new();
    let mut named_artists = HashMap::<_, Option<usize>>::new();
    for (row, item) in entries.iter().filter(|(_, item)| item.kind == "artists") {
        let index = copies.artists.len();
        artist_ids.insert(item.id.as_str(), index);
        named_artists
            .entry((row.source_id.as_str(), name_key(&item.name)))
            .and_modify(|unique| *unique = None)
            .or_insert(Some(index));
        copies.artists.push(Artist {
            origin: origin(item.id.clone(), &row.source_id),
            row: Some(Row::Jellyfin(row.rowid)),
            name: item.name.clone(),
            authority: item.identity.artist_id.clone(),
        });
    }
    let credits = |row: &RemoteItem, item: &MusicItem| {
        let mut credits = item
            .artists
            .iter()
            .filter_map(|credit| artist_ids.get(credit.id.as_str()).copied())
            .collect::<Vec<_>>();
        if let Some(Some(display)) =
            named_artists.get(&(row.source_id.as_str(), name_key(&item.artist)))
        {
            credits.push(*display);
        }
        credits.sort_unstable();
        credits.dedup();
        credits
    };
    let mut album_ids = HashMap::new();
    for (row, item) in entries.iter().filter(|(_, item)| item.kind == "albums") {
        album_ids.insert(item.id.as_str(), copies.albums.len());
        copies.albums.push(Album {
            origin: origin(item.id.clone(), &row.source_id),
            row: Some(Row::Jellyfin(row.rowid)),
            name: item.name.clone(),
            credit: item.artist.clone(),
            year: item.year.and_then(|year| u16::try_from(year).ok()),
            release_id: item.identity.release_id.clone(),
            artists: credits(row, item),
            tracks: Vec::new(),
        });
    }
    for (row, item) in entries.iter().filter(|(_, item)| item.kind == "tracks") {
        let album = item
            .album_id
            .as_deref()
            .and_then(|id| album_ids.get(id).copied());
        if let Some(album) = album {
            copies.albums[album].tracks.push(copies.tracks.len());
        }
        copies.tracks.push(Track {
            origin: origin(item.id.clone(), &row.source_id),
            row: Row::Jellyfin(row.rowid),
            album,
            artists: credits(row, item),
            evidence: TrackEvidence {
                disc: row.disc_number.max(1),
                number: item.track_number,
                title: name_key(&item.name),
                credit: name_key(&item.artist),
                duration_ms: item
                    .audio
                    .as_ref()
                    .and_then(|audio| (audio.duration_ms > 0).then_some(audio.duration_ms)),
                recording_id: item.identity.recording_id.clone(),
            },
            declared_total: None,
            date: album
                .and_then(|album| copies.albums[album].year)
                .map(|year| year.to_string())
                .unwrap_or_default(),
            date_added: String::new(),
            favorite: 0,
            sample_rate: 0,
            artwork: String::new(),
        });
    }
    Ok(())
}

pub(super) const LOCAL_AVAILABLE: &str = "songs.availability = 'available'
    AND (songs.root_id IS NULL OR EXISTS (
      SELECT 1 FROM library_roots WHERE id = songs.root_id AND enabled = 1))";

pub(super) async fn load_index(
    connection: &mut SqliteConnection,
    local: bool,
    snapshots: &[(String, i64)],
) -> Result<Index, LibraryError> {
    let local_rows = if local {
        sqlx::query_as::<_, LocalTrack>(&format!(
            "SELECT rowid, id, title, artist, album, date, path,
                    MAX(side, 0) AS disc, MAX(trackNumber, 0) AS track, trackTotal AS track_total,
                    compilation <> 0 AS compilation, duration, music_identity,
                    dateAdded AS date_added, favorRating AS favorite, sampleRate AS sample_rate,
                    visualsPath AS artwork
             FROM songs WHERE {LOCAL_AVAILABLE} ORDER BY id"
        ))
        .fetch_all(&mut *connection)
        .await
        .map_err(|_| LibraryError::database())?
    } else {
        Vec::new()
    };
    let remote_rows = if snapshots.is_empty() {
        Vec::new()
    } else {
        let mut sql = QueryBuilder::<Sqlite>::new(
            "SELECT item.rowid, snapshot.source_id, item.disc_number, item.metadata
             FROM jellyfin_catalog_items AS item
             JOIN jellyfin_catalog_snapshots AS snapshot ON snapshot.id = item.snapshot_id
             WHERE item.snapshot_id IN (",
        );
        let mut ids = sql.separated(", ");
        for (_, snapshot) in snapshots {
            ids.push_bind(*snapshot);
        }
        ids.push_unseparated(") ORDER BY item.item_id");
        sql.build_query_as::<RemoteItem>()
            .fetch_all(&mut *connection)
            .await
            .map_err(|_| LibraryError::database())?
    };
    tauri::async_runtime::spawn_blocking(move || {
        let mut copies = Copies::default();
        add_local(&mut copies, local_rows)?;
        add_jellyfin(&mut copies, remote_rows)?;
        Ok(Index::new(copies))
    })
    .await
    .map_err(|_| LibraryError::database())?
}
