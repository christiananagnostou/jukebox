use std::collections::HashMap;
use std::fs::File;
use std::path::Path;

use crate::artwork::ArtworkCache;
use serde::Serialize;
use symphonia::core::{
    formats::{FormatOptions, FormatReader},
    io::MediaSourceStream,
    meta::MetadataOptions,
    probe::Hint,
    units::TimeBase,
};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Metadata {
    pub(crate) id: String,
    pub(crate) file: String,
    pub(crate) title: String,
    pub(crate) album: String,
    pub(crate) artist: String,
    pub(crate) genre: String,
    pub(crate) bpm: i64,
    pub(crate) compilation: i64,
    pub(crate) date: String,
    pub(crate) encoder: String,
    pub(crate) track_total: i64,
    pub(crate) track_number: i64,
    pub(crate) codec: String,
    pub(crate) duration: String,
    pub(crate) sample_rate: String,
    pub(crate) side: i64,
    pub(crate) visuals_path: String,
}

impl Metadata {
    pub fn new(app: &tauri::AppHandle, file_path: String) -> Result<Self, String> {
        extract_metadata(Path::new(&file_path))?.into_metadata(&file_path, Some(app))
    }
}

#[derive(Debug)]
pub(crate) struct ExtractedMetadata {
    pub codec: String,
    pub sample_rate: u32,
    pub duration: String,
    pub meta_tags: HashMap<String, String>,
    visual: Option<ExtractedVisual>,
}

impl ExtractedMetadata {
    pub(crate) fn into_metadata(
        self,
        path: &str,
        app: Option<&tauri::AppHandle>,
    ) -> Result<Metadata, String> {
        let file = Path::new(path)
            .file_name()
            .and_then(|value| value.to_str())
            .ok_or("Jukebox could not read the filename.")?
            .to_owned();
        let visuals_path = match (app, self.visual) {
            (Some(app), Some(visual)) => ArtworkCache::from_app(app)?
                .cache(&visual.media_type, &visual.media_data)?
                .map(|path| path.to_string_lossy().into_owned())
                .unwrap_or_default(),
            _ => String::new(),
        };
        let mut tags = self.meta_tags;
        let mut tag = |key: &str| tags.remove(key).unwrap_or_default();
        let title = tag("TrackTitle");
        let disc = tag("DiscNumber");
        Ok(Metadata {
            id: hash_string(path),
            title: if title.is_empty() {
                file.clone()
            } else {
                title
            },
            file,
            album: tag("Album"),
            artist: tag("Artist"),
            genre: tag("Genre"),
            bpm: number(&tag("Bpm")),
            compilation: number(&tag("Compilation")),
            date: tag("Date"),
            encoder: tag("Encoder"),
            track_total: number(&tag("TrackTotal")),
            track_number: number(&tag("TrackNumber")),
            codec: self.codec,
            duration: self.duration,
            sample_rate: self.sample_rate.to_string(),
            side: if disc.is_empty() {
                number(&tag("Side"))
            } else {
                number(&disc)
            },
            visuals_path,
        })
    }
}

// Track and disc positions often include the total, for example "3/12".
fn number(value: &str) -> i64 {
    let value = value.trim_start();
    let digits = value.strip_prefix(['+', '-']).unwrap_or(value);
    let suffix = digits.trim_start_matches(|c: char| c.is_ascii_digit());
    value[..value.len() - suffix.len()]
        .parse()
        .unwrap_or_default()
}

#[derive(Debug)]
struct ExtractedVisual {
    media_type: String,
    media_data: Vec<u8>,
}

pub(crate) fn hash_string(value: &str) -> String {
    hex::encode(md5::compute(value.as_bytes()).0)
}

pub(crate) fn extract_metadata(path: &Path) -> Result<ExtractedMetadata, String> {
    let mut format = open_format(path)?;
    let (codec, sample_rate, duration) = extract_track_info(&*format);
    let meta_tags = extract_meta_tags(&mut *format);
    let visual = extract_visual_info(&mut *format);

    Ok(ExtractedMetadata {
        codec,
        sample_rate,
        duration,
        meta_tags,
        visual,
    })
}

fn extract_track_info(format: &dyn FormatReader) -> (String, u32, String) {
    let Some(track) = format.tracks().first() else {
        return (String::new(), 0, String::new());
    };
    let params = &track.codec_params;
    let codec = symphonia::default::get_codecs()
        .get_codec(params.codec)
        .map(|codec| codec.short_name.to_string())
        .unwrap_or_else(|| params.codec.to_string());
    let sample_rate = params.sample_rate.unwrap_or_default();
    let duration = match (params.n_frames, params.time_base) {
        (Some(frames), Some(time_base)) => fmt_time(frames, time_base),
        _ => String::new(),
    };

    (codec, sample_rate, duration)
}

fn extract_meta_tags(format: &mut dyn FormatReader) -> HashMap<String, String> {
    let mut meta_tags = HashMap::new();

    if let Some(metadata) = format.metadata().current() {
        for tag in metadata.tags().iter().filter(|tag| tag.is_known()) {
            if let Some(key) = tag.std_key {
                let value = tag.value.to_string();
                let name = format!("{key:?}");
                if key == symphonia::core::meta::StandardTagKey::MusicBrainzArtistId {
                    let stored = meta_tags.entry(name).or_insert_with(|| value.clone());
                    if *stored != value {
                        stored.clear();
                    }
                } else {
                    meta_tags.insert(name, value);
                }
            }
        }
    }

    meta_tags
}

fn extract_visual_info(format: &mut dyn FormatReader) -> Option<ExtractedVisual> {
    let visual = format.metadata().current()?.visuals().first()?.clone();

    Some(ExtractedVisual {
        media_type: visual.media_type,
        media_data: visual.data.to_vec(),
    })
}

fn open_format(path: &Path) -> Result<Box<dyn FormatReader>, String> {
    let file = File::open(path).map_err(|error| error.to_string())?;
    let stream = MediaSourceStream::new(Box::new(file), Default::default());
    let mut hint = Hint::new();

    if let Some(extension) = path.extension().and_then(|value| value.to_str()) {
        hint.with_extension(extension);
    }

    symphonia::default::get_probe()
        .format(
            &hint,
            stream,
            &FormatOptions::default(),
            &MetadataOptions::default(),
        )
        .map(|result| result.format)
        .map_err(|error| error.to_string())
}

fn fmt_time(timestamp: u64, time_base: TimeBase) -> String {
    let time = time_base.calc_time(timestamp);
    let hours = time.seconds / (60 * 60);
    let minutes = (time.seconds % (60 * 60)) / 60;
    let seconds = f64::from((time.seconds % 60) as u32) + time.frac;

    format!("{hours}:{minutes:0>2}:{seconds:0>6.3}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn manual_and_folder_imports_share_filenames_positions_and_the_wire_format() {
        let path = Path::new("Disc 2").join("Été 🎵.flac");
        let path = path.to_str().unwrap();
        let extracted = ExtractedMetadata {
            codec: "flac".into(),
            sample_rate: 44100,
            duration: "0:03:49.000".into(),
            meta_tags: [
                ("TrackNumber", " 3/12"),
                ("DiscNumber", "2/3"),
                ("Bpm", "100.5"),
                ("TrackTitle", ""),
                ("Side", "1"),
                ("Artist", "Band"),
                ("Comment", "ignored"),
            ]
            .into_iter()
            .map(|(key, value)| (key.to_owned(), value.to_owned()))
            .collect(),
            visual: None,
        };
        let song = serde_json::to_value(extracted.into_metadata(path, None).unwrap()).unwrap();
        assert_eq!(
            song,
            serde_json::json!({
                "id": hash_string(path), "file": "Été 🎵.flac", "title": "Été 🎵.flac",
                "album": "", "artist": "Band", "genre": "", "bpm": 100, "compilation": 0,
                "date": "", "encoder": "", "trackTotal": 0, "trackNumber": 3,
                "codec": "flac", "duration": "0:03:49.000", "sampleRate": "44100",
                "side": 2, "visualsPath": ""
            })
        );
        for bad in ["", "A/4", "∞", "1".repeat(30).as_str(), "--10", " +/2"] {
            assert_eq!(number(bad), 0);
        }
    }
}
