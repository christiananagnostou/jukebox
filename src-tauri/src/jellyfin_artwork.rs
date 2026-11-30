use axum::{
    body::{Body, Bytes},
    http::HeaderValue,
    response::Response,
};
use std::{collections::VecDeque, time::Duration};
use tokio::time::Instant;

const ALBUM_GRANT_TTL: Duration = Duration::from_secs(60);
const COVER_TTL: Duration = Duration::from_secs(120);
const MAX_ALBUM_GRANTS: usize = 1024;
const MAX_COVERS: usize = 192;
const COVER_CACHE_BYTES: usize = 24 * 1024 * 1024;
pub(super) const MAX_COVER_BYTES: usize = 2 * 1024 * 1024;

#[derive(Clone, PartialEq, Eq)]
pub(super) struct CoverKey {
    pub(super) item: String,
    pub(super) version: Option<String>,
}

#[derive(Clone)]
pub(super) struct Cover {
    created: Instant,
    content_type: HeaderValue,
    bytes: Bytes,
}

impl Cover {
    pub(super) fn new(content_type: HeaderValue, bytes: Bytes) -> Self {
        Self {
            created: Instant::now(),
            content_type,
            bytes,
        }
    }

    pub(super) fn response(self) -> Response {
        let mut response = Response::new(Body::from(self.bytes));
        // Keep the reusable copy in the current Jellyfin session, outside the webview cache.
        response.headers_mut().extend([
            (axum::http::header::CONTENT_TYPE, self.content_type),
            (
                axum::http::header::CACHE_CONTROL,
                HeaderValue::from_static("no-store"),
            ),
            (
                axum::http::header::X_CONTENT_TYPE_OPTIONS,
                HeaderValue::from_static("nosniff"),
            ),
        ]);
        response
    }
}

#[derive(Default)]
pub(super) struct ArtworkCache {
    // These grants come only from a typed album page in an authorized music root.
    albums: VecDeque<(CoverKey, Instant)>,
    covers: VecDeque<(CoverKey, Cover)>,
    bytes: usize,
}

impl ArtworkCache {
    pub(super) fn grant_album(&mut self, key: CoverKey) {
        self.albums.retain(|(known, _)| known.item != key.item);
        if self.albums.len() == MAX_ALBUM_GRANTS {
            self.albums.pop_front();
        }
        self.albums.push_back((key, Instant::now()));
    }

    pub(super) fn permits_album(&self, key: &CoverKey) -> bool {
        self.albums
            .iter()
            .rev()
            .take_while(|(_, issued)| issued.elapsed() < ALBUM_GRANT_TTL)
            .any(|(known, _)| known == key)
    }

    pub(super) fn get(&mut self, key: &CoverKey) -> Option<Cover> {
        let index = self
            .covers
            .iter()
            .position(|(candidate, _)| candidate == key)?;
        let entry = self.covers.remove(index)?;
        if entry.1.created.elapsed() >= COVER_TTL {
            self.bytes -= entry.1.bytes.len();
            return None;
        }
        let cover = entry.1.clone();
        self.covers.push_back(entry);
        Some(cover)
    }

    pub(super) fn insert(&mut self, key: CoverKey, cover: Cover) {
        if let Some(index) = self
            .covers
            .iter()
            .position(|(candidate, _)| candidate == &key)
        {
            if let Some((_, previous)) = self.covers.remove(index) {
                self.bytes -= previous.bytes.len();
            }
        }
        while self.covers.len() >= MAX_COVERS || self.bytes + cover.bytes.len() > COVER_CACHE_BYTES
        {
            let Some((_, oldest)) = self.covers.pop_front() else {
                return;
            };
            self.bytes -= oldest.bytes.len();
        }
        self.bytes += cover.bytes.len();
        self.covers.push_back((key, cover));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key(id: usize) -> CoverKey {
        CoverKey {
            item: id.to_string(),
            version: None,
        }
    }

    #[test]
    fn cover_cache_evicts_least_recently_used_bytes_and_expires_results() {
        let mut cache = ArtworkCache::default();
        let cover = Cover::new(
            HeaderValue::from_static("image/png"),
            Bytes::from(vec![0; MAX_COVER_BYTES]),
        );
        let count = COVER_CACHE_BYTES / MAX_COVER_BYTES;
        for index in 0..count {
            cache.insert(key(index), cover.clone());
        }
        assert!(cache.get(&key(0)).is_some());
        cache.insert(key(count), cover);
        assert!(cache.get(&key(1)).is_none());
        assert!(cache.get(&key(0)).is_some());
        assert_eq!(cache.bytes, COVER_CACHE_BYTES);

        cache.covers.back_mut().unwrap().1.created -= COVER_TTL;
        assert!(cache.get(&key(0)).is_none());
        assert_eq!(cache.bytes, COVER_CACHE_BYTES - MAX_COVER_BYTES);
    }

    #[test]
    fn catalog_grants_are_bounded_and_expire_independently_of_covers() {
        let mut cache = ArtworkCache::default();
        for index in 0..=MAX_ALBUM_GRANTS {
            cache.grant_album(key(index));
        }
        assert!(!cache.permits_album(&key(0)));
        assert!(cache.permits_album(&key(MAX_ALBUM_GRANTS)));
        cache.albums.back_mut().unwrap().1 -= ALBUM_GRANT_TTL;
        assert!(!cache.permits_album(&key(MAX_ALBUM_GRANTS)));
    }
}
