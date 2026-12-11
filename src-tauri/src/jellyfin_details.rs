use super::{Item, JellyfinError, JellyfinState, LookupItem};
use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct DetailItem {
    #[serde(flatten)]
    item: Item,
    genres: Option<Vec<String>>,
    studios: Option<Vec<Credit>>,
    people: Option<Vec<Credit>>,
    overview: Option<String>,
    media_streams: Option<Vec<Stream>>,
}

impl LookupItem for DetailItem {
    const FIELDS: &'static str = "ParentId,Genres,Studios,People,Overview,MediaStreams";
    fn item(&self) -> &Item {
        &self.item
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct Credit {
    name: String,
    #[serde(rename = "Type")]
    kind: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct Stream {
    #[serde(rename = "Type")]
    kind: String,
    #[serde(flatten)]
    audio: AudioFormat,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all(serialize = "camelCase", deserialize = "PascalCase"))]
struct AudioFormat {
    codec: Option<String>,
    bit_rate: Option<u32>,
    bit_depth: Option<u32>,
    sample_rate: Option<u32>,
    channels: Option<u32>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackDetails {
    year: Option<u32>,
    disc: Option<u32>,
    album_artist: Option<String>,
    genres: Vec<String>,
    studios: Vec<String>,
    composers: Vec<String>,
    audio: Option<AudioFormat>,
    album_notes: Option<String>,
    track_notes: Option<String>,
}

impl DetailItem {
    fn details(self, album: Option<Self>) -> TrackDetails {
        let mut album = album.filter(|row| self.item.album_id.as_ref() == Some(&row.item.id));
        let genres = self
            .genres
            .filter(|names| !names.is_empty())
            .or_else(|| album.as_mut()?.genres.take())
            .unwrap_or_default();
        let studios = self
            .studios
            .filter(|names| !names.is_empty())
            .or_else(|| album.as_mut()?.studios.take())
            .unwrap_or_default();
        TrackDetails {
            year: self
                .item
                .production_year
                .or_else(|| album.as_ref()?.item.production_year),
            album_artist: self
                .item
                .album_artist
                .or_else(|| album.as_mut()?.item.album_artist.take()),
            disc: self.item.parent_index_number,
            genres,
            studios: studios.into_iter().map(|credit| credit.name).collect(),
            composers: self
                .people
                .into_iter()
                .flatten()
                .filter(|credit| credit.kind.as_deref() == Some("Composer"))
                .map(|credit| credit.name)
                .collect(),
            audio: self
                .media_streams
                .into_iter()
                .flatten()
                .find(|stream| stream.kind == "Audio")
                .map(|stream| stream.audio),
            album_notes: album.and_then(|row| row.overview),
            track_notes: self.overview,
        }
    }
}

impl JellyfinState {
    pub(super) async fn track_details(
        &self,
        id: &str,
        album_id: Option<&str>,
    ) -> Result<TrackDetails, JellyfinError> {
        let session = self.session(false).await?;
        let (library, track) = session.parse_identity(id)?;
        let mut ids = vec![track];
        if let Some(album_id) = album_id {
            let (root, album) = session.parse_identity(album_id)?;
            if root != library || album == track {
                return Err(JellyfinError::invalid());
            }
            ids.push(album);
        }
        let result = async {
            Self::require_music_root(&session, library).await?;
            let rows = Self::library_items_by_id::<DetailItem>(
                &session,
                &[library],
                ids,
                "Audio,MusicAlbum",
                false,
            )
            .await?;
            let mut audio = None;
            let mut album = None;
            for (_, row) in rows {
                match (row.item.id == track, row.item.kind.as_str()) {
                    (true, "Audio") => audio = Some(row),
                    (false, "MusicAlbum") => album = Some(row),
                    _ => return Err(JellyfinError::invalid()),
                }
            }
            Ok(audio.ok_or_else(JellyfinError::missing)?.details(album))
        }
        .await;
        self.finish(&session, result).await
    }
}

#[tauri::command]
pub async fn jellyfin_track_details(
    state: tauri::State<'_, JellyfinState>,
    id: String,
    album_id: Option<String>,
) -> Result<TrackDetails, JellyfinError> {
    state.track_details(&id, album_id.as_deref()).await
}
