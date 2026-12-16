use std::collections::HashMap;
use std::path::Path;

use futures_util::TryStreamExt;
use sqlx::{Row as _, SqliteConnection};

use crate::jellyfin::MusicItem;
use crate::metadata::hash_string;

use super::super::music_identity::{
    duration_ms, name_key, release_year, MusicIdentity, TrackEvidence,
};
use super::super::LibraryError;
use super::index::{
    complete_track_list, ordered_album_tracks, Album, Artist, Copies, Index, Origin, Row, Track,
};
use super::BrowseKind;

// SQLite returns this projection as a positional JSON array in load_index.
#[derive(serde::Deserialize)]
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
    compilation: i64,
    duration: String,
    music_identity: MusicIdentity,
    date_added: String,
    favorite: i64,
    sample_rate: String,
    artwork: String,
}

struct LocalAlbum {
    name: String,
    credit: String,
    year: Option<u16>,
    infer_credit: bool,
    artists: Vec<usize>,
    tracks: Vec<usize>,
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

type AlbumFamily = (String, String, String, Option<String>);

#[derive(Default)]
struct LocalCatalog {
    albums: HashMap<AlbumFamily, Vec<LocalAlbum>>,
    artists: HashMap<(String, Option<String>), usize>,
}

impl LocalCatalog {
    fn add(&mut self, copies: &mut Copies, row: LocalTrack) {
        let identity = row.music_identity;
        let compilation = row.compilation != 0;
        let track_credit = name_key(&row.artist);
        let artist = local_artist(
            copies,
            &mut self.artists,
            &row.artist,
            identity.artist_id.clone(),
        );
        let album_credit = identity.album_artist.as_deref().unwrap_or(if compilation {
            "Various Artists"
        } else {
            row.artist.as_str()
        });
        if !row.album.trim().is_empty() {
            let credit_key = if album_credit == row.artist {
                track_credit.clone()
            } else {
                name_key(album_credit)
            };
            let same_credit = credit_key == track_credit;
            let various_artists = compilation && credit_key == "various artists";
            let family = (
                local_album_folder(&row.path, row.disc).to_owned(),
                name_key(&row.album),
                credit_key,
                identity.release_id,
            );
            let infer_credit = compilation && identity.album_artist.is_none();
            let year = release_year(&row.date);
            let drafts = self.albums.entry(family).or_default();
            let index = drafts
                .iter()
                .position(|album| album.year == year)
                .unwrap_or_else(|| {
                    let album_artists = if same_credit {
                        artist.into_iter().collect()
                    } else if various_artists {
                        Vec::new()
                    } else {
                        local_artist(copies, &mut self.artists, album_credit, None)
                            .into_iter()
                            .collect()
                    };
                    let index = drafts.len();
                    drafts.push(LocalAlbum {
                        name: row.album,
                        credit: album_credit.to_owned(),
                        year,
                        infer_credit,
                        artists: album_artists,
                        tracks: Vec::new(),
                    });
                    index
                });
            let draft = &mut drafts[index];
            draft.infer_credit &= infer_credit;
            draft.tracks.push(copies.tracks.len());
        }
        copies.tracks.push(Track {
            origin: origin(row.id, "local"),
            row: Row::Local(row.rowid),
            album: None,
            artists: artist.into_iter().collect(),
            evidence: TrackEvidence {
                disc: row.disc.max(1),
                number: row.track,
                title: name_key(&row.title),
                credit: track_credit,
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

    fn finish(self, copies: &mut Copies) {
        for ((folder, title, credit, release_id), mut drafts) in self.albums {
            // The date on a track can describe the original recording within a compilation.
            let recombine = drafts.len() > 1 && {
                let tracks = ordered_album_tracks(
                    drafts.iter().flat_map(|album| &album.tracks),
                    &copies.tracks,
                );
                tracks.iter().all(|track| track.declared_total.is_some())
                    && complete_track_list(&tracks)
            };
            let mixed_years =
                recombine && drafts.iter().filter_map(|album| album.year).take(2).count() > 1;
            if recombine {
                drafts.sort_unstable_by_key(|album| album.year);
                let Some(mut album) = drafts.pop() else {
                    continue;
                };
                for part in drafts.drain(..) {
                    album.tracks.extend(part.tracks);
                    album.artists.extend(part.artists);
                    album.infer_credit &= part.infer_credit;
                }
                album.artists.sort_unstable();
                album.artists.dedup();
                drafts.push(album);
            }
            for mut album in drafts {
                if album.infer_credit {
                    let sole_artist = album
                        .tracks
                        .first()
                        .and_then(|&track| copies.tracks[track].artists.first().copied())
                        .filter(|artist| {
                            album
                                .tracks
                                .iter()
                                .all(|&track| copies.tracks[track].artists.as_slice() == [*artist])
                        });
                    if let Some(artist) = sole_artist {
                        album.credit = copies.artists[artist].name.clone();
                        album.artists = vec![artist];
                    }
                }
                let year = album.year;
                let key = hash_string(&format!(
                    "{folder}\0{title}\0{credit}\0{year:?}\0{}",
                    release_id.as_deref().unwrap_or_default()
                ));
                for &track in &album.tracks {
                    copies.tracks[track].album = Some(copies.albums.len());
                }
                copies.albums.push(Album {
                    origin: origin(key, "local"),
                    row: None,
                    name: album.name,
                    credit: album.credit,
                    year: if mixed_years { None } else { year },
                    release_id: release_id.clone(),
                    artists: album.artists,
                    tracks: album.tracks,
                });
            }
        }
    }
}

// Provider IDs and fallback display credits belong to this snapshot's library.
#[derive(Default)]
struct RemoteCatalog {
    artist_ids: HashMap<String, usize>,
    named_artists: HashMap<String, Option<usize>>,
    album_ids: HashMap<String, usize>,
}

impl RemoteCatalog {
    fn credits(&self, item: &MusicItem, display_key: &str, artists: &[Artist]) -> Vec<usize> {
        let mut credits = item
            .artists
            .iter()
            .filter_map(|credit| self.artist_ids.get(&credit.id).copied())
            .collect::<Vec<_>>();
        if let Some(Some(display)) = self.named_artists.get(display_key) {
            credits.push(*display);
        }
        // Keep the same fallback credit when multiple artists share a display name.
        credits.sort_unstable_by(|&a, &b| artists[a].origin.id.cmp(&artists[b].origin.id));
        credits.dedup();
        credits
    }

    fn add(
        &mut self,
        copies: &mut Copies,
        source: &str,
        kind: BrowseKind,
        item: MusicItem,
        rowid: i64,
        disc: u32,
    ) {
        let row = Row::Jellyfin(rowid);
        match kind {
            BrowseKind::Artists => {
                let index = copies.artists.len();
                self.artist_ids.insert(item.id.clone(), index);
                self.named_artists
                    .entry(name_key(&item.name))
                    .and_modify(|unique| *unique = None)
                    .or_insert(Some(index));
                copies.artists.push(Artist {
                    origin: origin(item.id, source),
                    row: Some(row),
                    name: item.name,
                    authority: item.identity.artist_id,
                });
            }
            BrowseKind::Albums => {
                let artists = self.credits(&item, &name_key(&item.artist), &copies.artists);
                self.album_ids.insert(item.id.clone(), copies.albums.len());
                copies.albums.push(Album {
                    origin: origin(item.id, source),
                    row: Some(row),
                    name: item.name,
                    credit: item.artist,
                    year: item.year.and_then(|year| u16::try_from(year).ok()),
                    release_id: item.identity.release_id,
                    artists,
                    tracks: Vec::new(),
                });
            }
            BrowseKind::Tracks => {
                let credit = name_key(&item.artist);
                let artists = self.credits(&item, &credit, &copies.artists);
                let album = item
                    .album_id
                    .as_ref()
                    .and_then(|id| self.album_ids.get(id).copied());
                if let Some(album) = album {
                    copies.albums[album].tracks.push(copies.tracks.len());
                }
                copies.tracks.push(Track {
                    origin: origin(item.id, source),
                    row,
                    album,
                    artists,
                    evidence: TrackEvidence {
                        disc: disc.max(1),
                        number: item.track_number,
                        title: name_key(&item.name),
                        credit,
                        duration_ms: item
                            .audio
                            .and_then(|audio| (audio.duration_ms > 0).then_some(audio.duration_ms)),
                        recording_id: item.identity.recording_id,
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
        }
    }
}

async fn add_jellyfin(
    connection: &mut SqliteConnection,
    copies: &mut Copies,
    source: &str,
    snapshot: i64,
) -> Result<(), LibraryError> {
    let mut catalog = RemoteCatalog::default();
    for (kind, label) in [
        (BrowseKind::Artists, "artists"),
        (BrowseKind::Albums, "albums"),
        (BrowseKind::Tracks, "tracks"),
    ] {
        let mut rows = sqlx::query(
            "SELECT rowid, disc_number, metadata FROM jellyfin_catalog_items
            WHERE snapshot_id = ? AND kind = ? ORDER BY title COLLATE NOCASE, item_id",
        )
        .bind(snapshot)
        .bind(label)
        .fetch(&mut *connection);
        while let Some(row) = rows
            .try_next()
            .await
            .map_err(|_| LibraryError::database())?
        {
            let metadata: &str = row.try_get(2).map_err(|_| LibraryError::database())?;
            let item = serde_json::from_str(metadata).map_err(|_| LibraryError::database())?;
            let rowid = row.try_get(0).map_err(|_| LibraryError::database())?;
            let disc = row.try_get(1).map_err(|_| LibraryError::database())?;
            catalog.add(copies, source, kind, item, rowid, disc);
            tokio::task::consume_budget().await;
        }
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
    let mut copies = Copies::default();
    let mut catalog = LocalCatalog::default();
    if local {
        // SQLx transfers each SQLite result value to its receiver. A single packed
        // value per song lets the reader build groups while SQLite scans ahead.
        let sql = format!(
            "SELECT json_array(rowid, id, title, artist, album, date, path,
                    MAX(side, 0), MAX(trackNumber, 0), trackTotal, compilation, duration, json(music_identity),
                    dateAdded, favorRating, sampleRate, visualsPath)
             FROM songs WHERE {LOCAL_AVAILABLE} ORDER BY id"
        );
        let mut rows = sqlx::query(sqlx::AssertSqlSafe(sql)).fetch(&mut *connection);
        while let Some(row) = rows
            .try_next()
            .await
            .map_err(|_| LibraryError::database())?
        {
            let packed: &str = row.try_get(0).map_err(|_| LibraryError::database())?;
            let track = serde_json::from_str(packed).map_err(|_| LibraryError::database())?;
            catalog.add(&mut copies, track);
            // Buffered rows can stay ready for the entire scan on a fast disk.
            tokio::task::consume_budget().await;
        }
    }
    let mut copies = tauri::async_runtime::spawn_blocking(move || {
        catalog.finish(&mut copies);
        copies
    })
    .await
    .map_err(|_| LibraryError::database())?;
    for (source, snapshot) in snapshots {
        add_jellyfin(connection, &mut copies, source, *snapshot).await?;
    }
    tauri::async_runtime::spawn_blocking(move || Index::new(copies))
        .await
        .map_err(|_| LibraryError::database())
}

#[cfg(test)]
mod tests {
    use super::*;
    use sqlx::Connection;

    #[test]
    fn duplicate_positions_in_a_single_album_still_require_matching_tracks() {
        for (second_number, second_title, expected) in
            [(2, "First", 2), (1, "Other", 2), (1, "First", 1)]
        {
            let mut copies = Copies::default();
            let mut local = LocalCatalog::default();
            for (id, number, title) in [("a", 1, "First"), ("b", second_number, second_title)] {
                let row = serde_json::from_value(serde_json::json!([
                    1,
                    id,
                    title,
                    "Trio",
                    "Sessions",
                    "2001",
                    format!("/music/{id}.flac"),
                    1,
                    number,
                    2,
                    0,
                    "3:00",
                    {},
                    "",
                    0,
                    "",
                    ""
                ]))
                .unwrap();
                local.add(&mut copies, row);
            }
            local.finish(&mut copies);
            let index = Index::new(copies);
            assert_eq!(index.albums.len(), 1);
            assert_eq!(index.tracks.len(), expected);
        }
    }

    #[test]
    fn local_projection_preserves_identity_positions_and_sort_fields() {
        tauri::async_runtime::block_on(async {
            let mut db = SqliteConnection::connect("sqlite::memory:").await.unwrap();
            crate::database::NATIVE_MIGRATOR.run(&mut db).await.unwrap();
            let rowid: i64 = sqlx::query_scalar(
                "INSERT INTO songs (id, path, file, title, artist, album, genre, bpm, compilation,
                    date, encoder, trackTotal, trackNumber, codec, duration, sampleRate, side,
                    startTime, favorRating, dateAdded, visualsPath, music_identity)
                 VALUES ('one', '/music/disc 2/one.flac', 'one.flac', ?, 'Guest', 'Café', '', 0,
                    1, '2003-04', '', 12, 7, 'flac', '2:03.456', '96000', 2, 0, 2,
                    '2026-01-02', 'art/cover.png', ?) RETURNING rowid",
            )
            .bind("Étude \"Blue\"\nLive")
            .bind(
                serde_json::json!({
                    "artistId": "credited-artist", "releaseId": "release",
                    "recordingId": "recording", "albumArtist": "Ensemble"
                })
                .to_string(),
            )
            .fetch_one(&mut db)
            .await
            .unwrap();
            let index = load_index(&mut db, true, &[]).await.unwrap();
            let track = &index.copies.tracks[0];
            assert!(track.row == Row::Local(rowid));
            assert_eq!(track.origin.id, "one");
            assert_eq!(track.evidence.title, "étude \"blue\" live");
            assert_eq!(track.evidence.credit, "guest");
            assert_eq!(track.evidence.position(), (2, 7));
            assert_eq!(track.evidence.duration_ms, Some(123_456));
            assert_eq!(track.evidence.recording_id.as_deref(), Some("recording"));
            assert_eq!(track.declared_total, Some(12));
            assert_eq!(track.date, "2003-04");
            assert_eq!(track.date_added, "2026-01-02");
            assert_eq!((track.favorite, track.sample_rate), (2, 96_000));
            assert_eq!(track.artwork, "art/cover.png");
            let artist = &index.copies.artists[track.artists[0]];
            assert_eq!(artist.authority.as_deref(), Some("credited-artist"));
            let album = &index.copies.albums[track.album.unwrap()];
            assert_eq!((&*album.name, &*album.credit), ("Café", "Ensemble"));
            assert_eq!(album.release_id.as_deref(), Some("release"));
        });
    }
}
