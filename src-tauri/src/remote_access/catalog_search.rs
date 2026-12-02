use super::{
    api_json, remote_tracks, ApiError, HttpState, LibraryAggregateQuery, RemoteAlbumSummary,
    RemoteArtistSummary, RemotePage, RemoteTrackPage, RemoteTrackQuery,
};
use crate::jellyfin::{JellyfinError, MusicPage, MusicQuery};
use crate::music_source::valid_provider_id;
use axum::{
    extract::{Query, State},
    http::StatusCode,
    response::Response,
};
use futures_util::{stream, StreamExt};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

const PAGE_SIZE: u32 = 50;

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
enum View {
    Tracks,
    Albums,
    Artists,
}

impl View {
    fn name(self) -> &'static str {
        match self {
            Self::Tracks => "tracks",
            Self::Albums => "albums",
            Self::Artists => "artists",
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Search {
    kind: View,
    q: String,
    sources: String,
}

#[derive(Serialize)]
struct SearchResults {
    local: LocalPage,
    jellyfin: BTreeMap<String, RemoteResult>,
}

#[derive(Serialize)]
#[serde(untagged)]
enum LocalPage {
    Tracks(RemoteTrackPage),
    Albums(RemotePage<RemoteAlbumSummary>),
    Artists(RemotePage<RemoteArtistSummary>),
}

#[derive(Serialize)]
#[serde(untagged)]
enum RemoteResult {
    Ready(MusicPage),
    Failed(JellyfinError),
}

pub(super) async fn search(
    State(state): State<HttpState>,
    Query(query): Query<Search>,
) -> Result<Response, ApiError> {
    let invalid = || ApiError {
        status: StatusCode::BAD_REQUEST,
        code: "invalid_query",
        message: "The catalog query is invalid",
        content_range: None,
    };
    let q = query.q.trim();
    if q.is_empty() || query.q.chars().count() > 256 || query.sources.len() > 32 * 101 {
        return Err(invalid());
    }
    let sources = query
        .sources
        .split(',')
        .map(|id| {
            let (account, library) = id.strip_prefix("jf_")?.split_once('_')?;
            (matches!(account.len(), 16 | 32)
                && account.bytes().all(|byte| byte.is_ascii_hexdigit())
                && valid_provider_id(library))
            .then(|| (id.to_owned(), library.to_owned()))
        })
        .collect::<Option<BTreeMap<_, _>>>()
        .ok_or_else(invalid)?;
    if sources.len() > 32 {
        return Err(invalid());
    }

    let local = async {
        let scope = LibraryAggregateQuery {
            q: q.to_owned(),
            limit: PAGE_SIZE,
            ..LibraryAggregateQuery::default()
        };
        match query.kind {
            View::Tracks => remote_tracks(
                &state.library,
                RemoteTrackQuery {
                    q: Some(scope.q),
                    limit: Some(PAGE_SIZE),
                    ..RemoteTrackQuery::default()
                },
            )
            .await
            .map(LocalPage::Tracks),
            View::Albums => state
                .library
                .query_albums(scope)
                .await
                .map(|page| LocalPage::Albums(page.into()))
                .map_err(ApiError::library),
            View::Artists => state
                .library
                .query_artists(scope)
                .await
                .map(|page| LocalPage::Artists(page.into()))
                .map_err(ApiError::library),
        }
    };
    let jellyfin = state.jellyfin();
    let remote = stream::iter(sources.into_iter().map(|(id, library)| {
        let jellyfin = &jellyfin;
        async move {
            let result = jellyfin
                .query(
                    MusicQuery {
                        library,
                        source_id: Some(id.clone()),
                        kind: query.kind.name().to_owned(),
                        search: q.to_owned(),
                        album: String::new(),
                        artist: String::new(),
                        descending: false,
                        offset: 0,
                        limit: PAGE_SIZE,
                    },
                    true,
                )
                .await;
            let page = match result {
                Ok(page) => RemoteResult::Ready(page),
                Err(error) => RemoteResult::Failed(error),
            };
            (id, page)
        }
    }))
    .buffer_unordered(4)
    .collect();
    let (local, jellyfin) = tokio::join!(local, remote);
    api_json(SearchResults {
        local: local?,
        jellyfin,
    })
}
