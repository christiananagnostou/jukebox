//! HTTP ranges shared by the desktop asset server and the Jellyfin seek buffer.
use axum::{
    body::Body,
    http::{
        header::{ACCEPT_RANGES, CACHE_CONTROL, CONTENT_LENGTH, CONTENT_RANGE, CONTENT_TYPE},
        HeaderValue, StatusCode,
    },
    response::{IntoResponse, Response},
    Json,
};
use std::{path::Path as FilePath, str::FromStr};
use tokio::{
    fs::File,
    io::{AsyncReadExt, AsyncSeekExt},
};
use tokio_util::io::ReaderStream;

#[derive(Debug)]
pub(crate) struct ApiError {
    status: StatusCode,
    code: &'static str,
    message: &'static str,
    content_range: Option<String>,
}

impl ApiError {
    fn internal() -> Self {
        Self {
            status: StatusCode::INTERNAL_SERVER_ERROR,
            code: "database_unavailable",
            message: "The library could not be read",
            content_range: None,
        }
    }

    pub(crate) fn not_found() -> Self {
        Self {
            status: StatusCode::NOT_FOUND,
            code: "track_not_found",
            message: "Track not found",
            content_range: None,
        }
    }
}
impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let mut response = (
            self.status,
            Json(serde_json::json!({ "code": self.code, "error": self.message })),
        )
            .into_response();
        response
            .headers_mut()
            .insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
        if let Some(content_range) = self.content_range {
            if let Ok(value) = HeaderValue::from_str(&content_range) {
                response.headers_mut().insert(CONTENT_RANGE, value);
            }
        }
        response
    }
}

pub(crate) async fn stream_file(
    path: &FilePath,
    range_header: Option<&HeaderValue>,
) -> Result<Response, ApiError> {
    let mut file = File::open(&path).await.map_err(|_| ApiError::not_found())?;
    let total = file
        .metadata()
        .await
        .map_err(|_| ApiError::not_found())?
        .len();
    let range = media_range(range_header, total)?;
    let start = range.as_ref().map_or(0, |range| range.start);
    let length = range
        .as_ref()
        .map_or(total, |range| range.end - range.start + 1);
    file.seek(std::io::SeekFrom::Start(start))
        .await
        .map_err(|_| ApiError::internal())?;
    let stream = ReaderStream::new(file.take(length));
    media_response(Body::from_stream(stream), content_type(path), total, range)
}

pub(crate) fn stream_buffer(
    bytes: axum::body::Bytes,
    content_type: &'static str,
    range_header: Option<&HeaderValue>,
) -> Result<Response, ApiError> {
    let total = bytes.len() as u64;
    let range = media_range(range_header, total)?;
    let bytes = if let Some(range) = &range {
        bytes.slice(range.start as usize..=range.end as usize)
    } else {
        bytes
    };
    media_response(Body::from(bytes), content_type, total, range)
}

fn media_range(range: Option<&HeaderValue>, total: u64) -> Result<Option<ByteRange>, ApiError> {
    range
        .map(|value| {
            parse_range(
                value.to_str().map_err(|_| range_not_satisfiable(total))?,
                total,
            )
        })
        .transpose()
}

fn media_response(
    body: Body,
    content_type: &'static str,
    total: u64,
    range: Option<ByteRange>,
) -> Result<Response, ApiError> {
    let mut response = Response::builder()
        .header(ACCEPT_RANGES, "bytes")
        .header(CACHE_CONTROL, "private, no-store")
        .header(CONTENT_TYPE, content_type);
    if let Some(ByteRange { start, end }) = range {
        response = response
            .status(StatusCode::PARTIAL_CONTENT)
            .header(CONTENT_LENGTH, end - start + 1)
            .header(CONTENT_RANGE, format!("bytes {start}-{end}/{total}"));
    } else {
        response = response.header(CONTENT_LENGTH, total);
    }
    response.body(body).map_err(|_| ApiError::internal())
}

#[derive(Debug, PartialEq, Eq)]
struct ByteRange {
    start: u64,
    end: u64,
}

fn parse_range(value: &str, total: u64) -> Result<ByteRange, ApiError> {
    let range = value
        .strip_prefix("bytes=")
        .filter(|value| !value.contains(','))
        .ok_or_else(|| range_not_satisfiable(total))?;
    let (start, end) = range
        .split_once('-')
        .ok_or_else(|| range_not_satisfiable(total))?;

    if total == 0 {
        return Err(range_not_satisfiable(total));
    }

    let (start, end) = if start.is_empty() {
        let suffix = u64::from_str(end).map_err(|_| range_not_satisfiable(total))?;
        if suffix == 0 {
            return Err(range_not_satisfiable(total));
        }
        (total.saturating_sub(suffix), total - 1)
    } else {
        let start = u64::from_str(start).map_err(|_| range_not_satisfiable(total))?;
        let end = if end.is_empty() {
            total - 1
        } else {
            u64::from_str(end).map_err(|_| range_not_satisfiable(total))?
        };
        (start, end.min(total - 1))
    };

    if start >= total || start > end {
        return Err(range_not_satisfiable(total));
    }
    Ok(ByteRange { start, end })
}

fn range_not_satisfiable(total: u64) -> ApiError {
    ApiError {
        status: StatusCode::RANGE_NOT_SATISFIABLE,
        code: "range_not_satisfiable",
        message: "Requested byte range is not available",
        content_range: Some(format!("bytes */{total}")),
    }
}

fn content_type(path: &FilePath) -> &'static str {
    match path
        .extension()
        .and_then(|extension| extension.to_str())
        .map(str::to_ascii_lowercase)
        .as_deref()
    {
        Some("aac") => "audio/aac",
        Some("flac") => "audio/flac",
        Some("m4a" | "mp4") => "audio/mp4",
        Some("mp3") => "audio/mpeg",
        Some("oga" | "ogg" | "opus") => "audio/ogg",
        Some("wav") => "audio/wav",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};
    use tauri::async_runtime::block_on;
    #[test]
    fn parses_bounded_open_and_suffix_ranges() {
        assert_eq!(
            parse_range("bytes=10-19", 100).expect("bounded range"),
            ByteRange { start: 10, end: 19 }
        );
        assert_eq!(
            parse_range("bytes=90-", 100).expect("open range"),
            ByteRange { start: 90, end: 99 }
        );
        assert_eq!(
            parse_range("bytes=-10", 100).expect("suffix range"),
            ByteRange { start: 90, end: 99 }
        );
        assert_eq!(
            parse_range("bytes=-200", 100).expect("oversized suffix range"),
            ByteRange { start: 0, end: 99 }
        );
    }

    #[test]
    fn rejects_unsafe_or_unsatisfiable_ranges() {
        for value in [
            "items=0-1",
            "bytes=",
            "bytes=10-5",
            "bytes=100-",
            "bytes=0-1,4-5",
        ] {
            assert!(parse_range(value, 100).is_err(), "accepted {value}");
        }
        assert!(parse_range("bytes=0-1", 0).is_err());

        let response = range_not_satisfiable(100).into_response();
        assert_eq!(response.status(), StatusCode::RANGE_NOT_SATISFIABLE);
        assert_eq!(response.headers()[CONTENT_RANGE], "bytes */100");
    }

    #[test]
    fn maps_common_audio_types() {
        assert_eq!(content_type(FilePath::new("song.MP3")), "audio/mpeg");
        assert_eq!(content_type(FilePath::new("song.flac")), "audio/flac");
        assert_eq!(
            content_type(FilePath::new("song.bin")),
            "application/octet-stream"
        );
    }

    #[test]
    fn streams_http_byte_ranges_with_media_headers() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system clock")
            .as_nanos();
        let fixture = std::env::temp_dir().join(format!(
            "jukebox-range-response-{}-{nonce}.mp3",
            std::process::id()
        ));
        std::fs::write(&fixture, b"0123456789").expect("write range fixture");

        let response = block_on(stream_file(
            &fixture,
            Some(&HeaderValue::from_static("bytes=2-5")),
        ))
        .expect("stream byte range");

        assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(response.headers()[ACCEPT_RANGES], "bytes");
        assert_eq!(response.headers()[CONTENT_RANGE], "bytes 2-5/10");
        assert_eq!(response.headers()[CONTENT_LENGTH], "4");
        assert_eq!(response.headers()[CONTENT_TYPE], "audio/mpeg");

        std::fs::remove_file(fixture).expect("remove range fixture");
    }
}
