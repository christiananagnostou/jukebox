use serde::{Deserialize, Serialize};
use std::borrow::Borrow;
use std::collections::HashMap;
use unicode_normalization::UnicodeNormalization;

const DURATION_TOLERANCE_MS: u64 = 2_000;

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct MusicIdentity {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub artist_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub release_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub recording_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub album_artist: Option<String>,
}

impl MusicIdentity {
    pub fn is_empty(&self) -> bool {
        self.artist_id.is_none()
            && self.release_id.is_none()
            && self.recording_id.is_none()
            && self.album_artist.is_none()
    }

    pub fn from_tags(tags: &HashMap<String, String>) -> Self {
        let id = |key| tags.get(key).and_then(|value| musicbrainz_id(value));
        Self {
            artist_id: id("MusicBrainzArtistId"),
            release_id: id("MusicBrainzAlbumId"),
            recording_id: id("MusicBrainzRecordingId").or_else(|| id("MusicBrainzTrackId")),
            album_artist: tags
                .get("AlbumArtist")
                .filter(|value| !value.trim().is_empty())
                .cloned(),
        }
    }

    pub(crate) fn from_jellyfin(ids: &HashMap<String, Option<String>>) -> Self {
        let id = |key: &str| {
            ids.iter()
                .find(|(name, _)| name.eq_ignore_ascii_case(key))
                .and_then(|(_, value)| value.as_deref())
                .and_then(musicbrainz_id)
        };
        Self {
            artist_id: id("MusicBrainzArtist"),
            release_id: id("MusicBrainzAlbum"),
            recording_id: id("MusicBrainzRecording"),
            album_artist: None,
        }
    }
}

/// Keep version markers, punctuation and accents in matching keys.
pub(super) fn name_key(value: &str) -> String {
    fn normalized(chars: impl Iterator<Item = char>, capacity: usize) -> String {
        let mut key = String::with_capacity(capacity);
        let mut space = false;
        for ch in chars {
            if ch.is_whitespace() {
                space = !key.is_empty();
            } else {
                if space {
                    key.push(' ');
                    space = false;
                }
                key.push(ch);
            }
        }
        key
    }
    if value.is_ascii() {
        normalized(
            value.bytes().map(|b| char::from(b.to_ascii_lowercase())),
            value.len(),
        )
    } else {
        normalized(value.nfkc().flat_map(char::to_lowercase), value.len())
    }
}

/// MusicBrainz IDs are optional evidence. Unrecognized tags carry no authority.
pub(super) fn musicbrainz_id(value: &str) -> Option<String> {
    let value = value.trim();
    let valid = match value.len() {
        32 => value.bytes().all(|byte| byte.is_ascii_hexdigit()),
        36 => value.bytes().enumerate().all(|(index, byte)| {
            if matches!(index, 8 | 13 | 18 | 23) {
                byte == b'-'
            } else {
                byte.is_ascii_hexdigit()
            }
        }),
        _ => false,
    };
    let id = valid.then(|| value.replace('-', "").to_ascii_lowercase())?;
    id.bytes().any(|byte| byte != b'0').then_some(id)
}

pub(super) fn duration_ms(value: &str) -> Option<u64> {
    let mut total = 0.0;
    let mut parts = value.split(':').peekable();
    while let Some(part) = parts.next() {
        let value = part.parse::<f64>().ok()?;
        if !value.is_finite() || value < 0.0 || (parts.peek().is_some() && value.fract() != 0.0) {
            return None;
        }
        total = total * 60.0 + value;
    }
    let millis = (total * 1_000.0).round();
    (millis >= 1.0 && millis < u64::MAX as f64).then_some(millis as u64)
}

pub(super) fn release_year(value: &str) -> Option<u16> {
    let year = value.trim().get(..4)?.parse::<u16>().ok()?;
    (year >= 1000).then_some(year)
}

pub(super) fn same_credit(
    left_name: &str,
    left_id: Option<&str>,
    right_name: &str,
    right_id: Option<&str>,
    shared_music: bool,
) -> bool {
    match (left_id, right_id) {
        (Some(left), Some(right)) => left == right,
        _ => shared_music && !left_name.is_empty() && left_name == right_name,
    }
}

#[derive(Clone, Debug)]
pub(super) struct TrackEvidence {
    pub disc: u32,
    pub number: u32,
    pub title: String,
    pub credit: String,
    pub duration_ms: Option<u64>,
    pub recording_id: Option<String>,
}

impl TrackEvidence {
    pub fn position(&self) -> (u32, u32) {
        (self.disc, self.number)
    }

    pub fn matches(&self, other: &Self) -> bool {
        if self.position() != other.position()
            || self.number == 0
            || self.title.is_empty()
            || self.title != other.title
            || self.credit != other.credit
        {
            return false;
        }
        match (&self.recording_id, &other.recording_id) {
            (Some(left), Some(right)) if left != right => return false,
            _ => {}
        }
        match (self.duration_ms, other.duration_ms) {
            (Some(left), Some(right)) => left.abs_diff(right) <= DURATION_TOLERANCE_MS,
            _ => self.recording_id.is_some() && self.recording_id == other.recording_id,
        }
    }
}

#[derive(Debug)]
pub(super) struct EditionEvidence<T = TrackEvidence> {
    pub title: String,
    pub credit: String,
    pub year: Option<u16>,
    pub release_id: Option<String>,
    /// The complete membership of a source release in disc and track order.
    pub tracks: Vec<T>,
    pub complete: bool,
}

impl<T: Borrow<TrackEvidence>> EditionEvidence<T> {
    pub fn matches(&self, other: &Self) -> bool {
        if matches!((self.year, other.year), (Some(left), Some(right)) if left != right) {
            return false;
        }
        if let (Some(left), Some(right)) = (&self.release_id, &other.release_id) {
            return left == right;
        }
        if self.title.is_empty()
            || self.credit.is_empty()
            || self.title != other.title
            || self.credit != other.credit
            || (self.year.is_none() && other.year.is_none())
            || !self.complete
            || !other.complete
            || self.tracks.len() != other.tracks.len()
        {
            return false;
        }
        match (self.tracks.as_slice(), other.tracks.as_slice()) {
            ([], _) => return false,
            ([left], [right])
                if left.borrow().recording_id.is_none()
                    || left.borrow().recording_id != right.borrow().recording_id =>
            {
                return false;
            }
            _ => {}
        }
        self.tracks
            .iter()
            .zip(&other.tracks)
            .all(|(left, right)| left.borrow().matches(right.borrow()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn edition() -> EditionEvidence {
        EditionEvidence {
            title: name_key("Field Notes"),
            credit: name_key("Amara Green Trio"),
            year: Some(2003),
            release_id: None,
            tracks: ["Morning", "Evening"]
                .into_iter()
                .enumerate()
                .map(|(position, title)| TrackEvidence {
                    disc: 1,
                    number: position as u32 + 1,
                    title: name_key(title),
                    credit: name_key("Amara Green Trio"),
                    duration_ms: Some(120_000),
                    recording_id: None,
                })
                .collect(),
            complete: true,
        }
    }

    #[test]
    fn normalizes_common_tag_formats_without_removing_distinctions() {
        assert_eq!(name_key("  Ａmara   Green "), "amara green");
        assert_eq!(
            name_key(" Mixed\tCASE\u{000b}\n Credits "),
            "mixed case credits"
        );
        assert_ne!(name_key("Amara Green"), name_key("Amara Green Trio"));
        assert_ne!(name_key("Field Notes"), name_key("Field Notes (Remaster)"));
        assert_eq!(duration_ms("00:01:03.425"), Some(63_425));
        assert_eq!(duration_ms("1:03"), Some(63_000));
        assert_eq!(duration_ms("NaN"), None);
        assert_eq!(duration_ms("0"), None);
        assert_eq!(release_year("2003-10-26"), Some(2003));
        let id = "c9e200b7-e724-4ec8-aee6-6a9930362552";
        assert_eq!(musicbrainz_id(id), musicbrainz_id(&id.replace('-', "")));
        assert!(musicbrainz_id("00000000-0000-0000-0000-000000000000").is_none());
    }

    #[test]
    fn namesakes_need_shared_evidence_and_conflicting_ids_win() {
        for shared_music in [false, true] {
            assert_eq!(
                same_credit("amara green", None, "amara green", None, shared_music),
                shared_music
            );
            assert!(!same_credit(
                "amara green",
                Some("a"),
                "amara green",
                Some("b"),
                shared_music
            ));
            assert!(!same_credit(
                "amara green",
                None,
                "amara green trio",
                None,
                shared_music
            ));
            assert!(same_credit(
                "amara green",
                Some("a"),
                "amara",
                Some("a"),
                shared_music
            ));
        }
    }

    #[test]
    fn all_tracks_must_align_before_matching_a_release_without_ids() {
        let original = edition();
        let mut copy = edition();
        for offset in [-2_001i64, -2_000, -1, 0, 1, 2_000, 2_001] {
            copy.tracks[0].duration_ms = Some((120_000 + offset) as u64);
            assert_eq!(original.matches(&copy), offset.abs() <= 2_000);
        }
        copy.tracks[0].duration_ms = Some(120_000);
        copy.complete = false;
        assert!(!original.matches(&copy));
        copy.complete = true;
        copy.tracks.swap(0, 1);
        assert!(!original.matches(&copy));
        copy.tracks.swap(0, 1);
        copy.year = Some(2017);
        assert!(!original.matches(&copy));
        copy.year = None;
        assert!(original.matches(&copy));
        assert!(copy.matches(&original));
        assert!(!copy.matches(&copy));
        copy.year = Some(2003);
        copy.tracks[1].title = "evening live".into();
        assert!(!original.matches(&copy));
    }

    #[test]
    fn release_and_recording_ids_have_separate_roles() {
        let mut original = edition();
        let mut copy = edition();
        original.release_id = Some("release-a".into());
        copy.release_id = Some("release-b".into());
        original.tracks[0].recording_id = Some("recording-a".into());
        copy.tracks[0].recording_id = Some("recording-a".into());
        assert!(!original.matches(&copy));
        copy.release_id = original.release_id.clone();
        copy.tracks.pop();
        assert!(original.matches(&copy));
        copy.year = Some(2017);
        assert!(!original.matches(&copy));
        copy.tracks[0].recording_id = Some("recording-b".into());
        assert!(!original.tracks[0].matches(&copy.tracks[0]));
    }
}
