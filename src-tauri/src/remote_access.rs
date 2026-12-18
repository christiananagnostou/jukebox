use crate::diagnostics::DiagnosticsState;
use crate::library::catalog_groups::{BrowseKind, GroupCollection, GroupedQuery};
use crate::library::{
    AggregateQuery as LibraryAggregateQuery, AlbumPage as LibraryAlbumPage,
    ArtistPage as LibraryArtistPage, LibraryError, LibraryState, TrackQuery as LibraryTrackQuery,
    TrackSort, TrackSummary as LibraryTrackSummary, DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE,
};
use crate::settings::{persist_settings_update, save_settings, AppState};
use axum::body::Body;
use axum::extract::{OriginalUri, Path, Query, State};
use axum::http::header::{
    ACCEPT_RANGES, CACHE_CONTROL, CONTENT_LENGTH, CONTENT_RANGE, CONTENT_TYPE, RANGE,
};
use axum::http::{HeaderMap, HeaderName, HeaderValue, StatusCode};
use axum::response::{Html, IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use sqlx::{Row, SqlitePool};
use std::future::Future;
use std::net::{Ipv4Addr, SocketAddr};
use std::path::{Path as FilePath, PathBuf};
use std::str::FromStr;
use std::sync::Arc;
use std::time::Duration;
use tauri::Manager;
use tokio::fs::File;
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use tokio::sync::Mutex;
use tokio_util::io::ReaderStream;
use tokio_util::sync::CancellationToken;

#[path = "remote_access/catalog_search.rs"]
mod catalog_search;

const INDEX_HTML: &str = include_str!("../../.mobile-dist/index.html");
const APP_CSS: &str = include_str!("../../.mobile-dist/app.css");
const DATA_CACHE_JS: &str = include_str!("remote_access/data-cache.js");
const MANIFEST: &str = include_str!("remote_access/manifest.webmanifest");
const SERVICE_WORKER: &str = include_str!("../../.mobile-dist/sw.js");
include!(concat!(env!("OUT_DIR"), "/mobile_assets.rs"));
const ICON_192: &[u8] = include_bytes!("remote_access/icon-192.png");
const ICON_512: &[u8] = include_bytes!("../icons/icon.png");
const REMOTE_ACCESS_PORT: u16 = 45_321;
const NEXT_CURSOR_HEADER: &str = "x-jukebox-next-cursor";
const CATALOG_REVISION_HEADER: &str = "x-jukebox-catalog-revision";

#[derive(Clone, Default)]
pub struct RemoteAccessState {
    inner: Arc<Mutex<RemoteAccessInner>>,
}

#[derive(Default)]
struct RemoteAccessInner {
    handle: Option<RemoteServerHandle>,
    last_error: Option<String>,
}

struct RemoteServerHandle {
    shutdown: CancellationToken,
    task: tokio::task::JoinHandle<()>,
}

#[derive(Clone)]
struct HttpState {
    music_root: MusicRootSource,
    library: LibraryState,
    pool: SqlitePool,
}

#[derive(Clone)]
enum MusicRootSource {
    App(tauri::AppHandle),
    #[cfg(test)]
    Fixed(String),
    #[cfg(test)]
    Fixture(Arc<crate::jellyfin::JellyfinState>),
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteAccessStatus {
    enabled: bool,
    running: bool,
    port: u16,
    url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

#[derive(Default, Deserialize)]
struct RemoteTrackQuery {
    album: Option<String>,
    artist: Option<String>,
    compilation: Option<bool>,
    q: Option<String>,
    limit: Option<u32>,
    cursor: Option<String>,
}

#[derive(Deserialize)]
struct RemoteAggregateQuery {
    artist: Option<String>,
    limit: Option<u32>,
    offset: Option<u32>,
    q: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemoteTrackSummary {
    id: String,
    file: String,
    title: String,
    album: String,
    artist: String,
    duration: String,
    codec: String,
    compilation: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RemoteTrackPage {
    items: Vec<RemoteTrackSummary>,
    next_cursor: Option<String>,
    revision: i64,
}

impl From<LibraryTrackSummary> for RemoteTrackSummary {
    fn from(track: LibraryTrackSummary) -> Self {
        Self {
            id: track.id,
            file: track.file,
            title: track.title,
            album: track.album,
            artist: track.artist,
            duration: track.duration,
            codec: track.codec,
            compilation: track.compilation,
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RemoteArtistSummary {
    album_count: i64,
    name: String,
    track_count: i64,
    value: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RemoteAlbumSummary {
    artist: String,
    artist_value: String,
    date: String,
    is_compilation: bool,
    name: String,
    track_count: i64,
    value: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RemotePage<T> {
    items: Vec<T>,
    revision: i64,
    total: i64,
}

impl From<LibraryArtistPage> for RemotePage<RemoteArtistSummary> {
    fn from(page: LibraryArtistPage) -> Self {
        Self {
            items: page
                .items
                .into_iter()
                .map(|artist| RemoteArtistSummary {
                    album_count: artist.album_count,
                    name: artist.name,
                    track_count: artist.track_count,
                    value: artist.value,
                })
                .collect(),
            revision: page.revision,
            total: page.total,
        }
    }
}

impl From<LibraryAlbumPage> for RemotePage<RemoteAlbumSummary> {
    fn from(page: LibraryAlbumPage) -> Self {
        Self {
            items: page
                .items
                .into_iter()
                .map(|album| RemoteAlbumSummary {
                    artist: album.artist,
                    artist_value: album.artist_value,
                    date: album.date,
                    is_compilation: album.is_compilation,
                    name: album.name,
                    track_count: album.track_count,
                    value: album.value,
                })
                .collect(),
            revision: page.revision,
            total: page.total,
        }
    }
}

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

    fn library(error: LibraryError) -> Self {
        let (status, code, message) = match error.code.as_str() {
            "invalid_cursor" => (
                StatusCode::BAD_REQUEST,
                "invalid_cursor",
                "The catalog cursor is invalid",
            ),
            "invalid_query" => (
                StatusCode::BAD_REQUEST,
                "invalid_query",
                "The catalog query is invalid",
            ),
            "stale_cursor" => (
                StatusCode::CONFLICT,
                "stale_cursor",
                "The music library changed; restart from the first page",
            ),
            _ => (
                StatusCode::INTERNAL_SERVER_ERROR,
                "database_unavailable",
                "The library could not be read",
            ),
        };
        Self {
            status,
            code,
            message,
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

impl RemoteServerHandle {
    async fn start(app: tauri::AppHandle) -> Result<Self, String> {
        let diagnostics = app
            .try_state::<DiagnosticsState>()
            .map(|state| state.inner().clone());
        let address = SocketAddr::from((Ipv4Addr::LOCALHOST, REMOTE_ACCESS_PORT));
        let listener = tokio::net::TcpListener::bind(address)
            .await
            .map_err(|error| {
                if let Some(log) = &diagnostics {
                    log.record_error("remote_access", "bind_failed", "port=45321");
                }
                format!("Could not bind {address}: {error}")
            })?;
        let companion = app.state::<crate::companion::Companion>();
        companion.cancel(None).await;
        let service = router(HttpState::new(app.clone())?).merge(companion.router());
        if let Some(log) = &diagnostics {
            log.record_info("remote_access", "started", "port=45321");
        }
        Ok(Self::serve(listener, service, diagnostics))
    }

    fn serve(
        listener: tokio::net::TcpListener,
        service: Router,
        diagnostics: Option<DiagnosticsState>,
    ) -> Self {
        let shutdown = CancellationToken::new();
        let service = service.layer(axum::middleware::from_fn_with_state(
            shutdown.clone(),
            respond_while_listening,
        ));
        let listener_shutdown = shutdown.clone();
        let task = tokio::spawn(async move {
            let result = axum::serve(listener, service)
                .with_graceful_shutdown(listener_shutdown.cancelled_owned())
                .await;
            if result.is_err() {
                if let Some(log) = diagnostics {
                    log.record_error("remote_access", "server_stopped", "port=45321");
                }
            }
        });
        Self { shutdown, task }
    }

    async fn stop(mut self) {
        self.shutdown.cancel();
        if tokio::time::timeout(Duration::from_secs(2), &mut self.task)
            .await
            .is_err()
        {
            self.task.abort();
            let _ = self.task.await;
        }
    }
}

async fn respond_while_listening(
    State(stopped): State<CancellationToken>,
    request: axum::extract::Request,
    next: axum::middleware::Next,
) -> Response {
    let streaming = request.uri().path().ends_with("/stream");
    let response = tokio::select! {
        biased;
        _ = stopped.cancelled() => return StatusCode::SERVICE_UNAVAILABLE.into_response(),
        response = next.run(request) => response,
    };
    if !streaming {
        return response;
    }
    let (parts, body) = response.into_parts();
    let chunks = body
        .into_data_stream()
        .take_until(stopped.cancelled_owned());
    Response::from_parts(parts, Body::from_stream(chunks))
}

impl RemoteAccessState {
    pub(crate) async fn running(&self) -> bool {
        self.inner.lock().await.running()
    }

    pub async fn restore(&self, app: tauri::AppHandle) -> Result<(), String> {
        let mut inner = self.inner.lock().await;
        // A user may already have disabled listening while startup was pending.
        if remote_enabled(&app.state::<AppState>())? {
            inner
                .ensure_started(|| RemoteServerHandle::start(app))
                .await?;
        }
        Ok(())
    }

    async fn change_enabled<F: Future<Output = Result<RemoteServerHandle, String>>>(
        &self,
        enabled: bool,
        start: impl FnOnce() -> F,
        persist: impl FnOnce(bool) -> Result<(), String>,
    ) -> Result<RemoteAccessStatus, String> {
        let mut inner = self.inner.lock().await;
        let started_here = if enabled {
            inner.ensure_started(start).await?
        } else {
            false
        };
        if let Err(error) = persist(enabled) {
            if started_here {
                inner.stop().await;
            }
            return Err(error);
        }
        if !enabled {
            inner.stop().await;
            inner.last_error = None;
        }
        Ok(inner.status(enabled))
    }
}

impl RemoteAccessInner {
    async fn ensure_started<F: Future<Output = Result<RemoteServerHandle, String>>>(
        &mut self,
        start: impl FnOnce() -> F,
    ) -> Result<bool, String> {
        if self.running() {
            return Ok(false);
        }
        self.handle = Some(
            start()
                .await
                .inspect_err(|err| self.last_error = Some(err.clone()))?,
        );
        self.last_error = None;
        Ok(true)
    }

    async fn stop(&mut self) {
        if let Some(handle) = self.handle.take() {
            handle.stop().await;
        }
    }

    fn running(&self) -> bool {
        self.handle
            .as_ref()
            .is_some_and(|handle| !handle.task.is_finished())
    }

    fn status(&self, enabled: bool) -> RemoteAccessStatus {
        RemoteAccessStatus {
            enabled,
            running: self.running(),
            port: REMOTE_ACCESS_PORT,
            url: format!("http://127.0.0.1:{REMOTE_ACCESS_PORT}"),
            error: self.last_error.clone(),
        }
    }
}

impl HttpState {
    fn jellyfin(&self) -> crate::jellyfin::JellyfinState {
        match &self.music_root {
            MusicRootSource::App(app) => app
                .state::<crate::jellyfin::JellyfinState>()
                .inner()
                .clone(),
            #[cfg(test)]
            MusicRootSource::Fixed(_) => crate::jellyfin::JellyfinState::default(),
            #[cfg(test)]
            MusicRootSource::Fixture(jellyfin) => jellyfin.as_ref().clone(),
        }
    }
    fn new(app: tauri::AppHandle) -> Result<Self, String> {
        let library = app.state::<LibraryState>().inner().clone();
        let pool = library.pool();
        Ok(Self {
            music_root: MusicRootSource::App(app),
            library,
            pool,
        })
    }

    fn music_root(&self) -> Result<String, ApiError> {
        match &self.music_root {
            MusicRootSource::App(app) => app
                .state::<AppState>()
                .settings
                .read()
                .map(|settings| settings.music_folder.clone())
                .map_err(|_| ApiError::internal()),
            #[cfg(test)]
            MusicRootSource::Fixed(root) => Ok(root.clone()),
            #[cfg(test)]
            MusicRootSource::Fixture(_) => Err(ApiError::not_found()),
        }
    }
}

fn router(state: HttpState) -> Router {
    Router::new()
        .route("/", get(index))
        .route("/app.css", get(stylesheet))
        .route("/build/{*path}", get(mobile_asset))
        .route("/assets/{*path}", get(mobile_asset))
        .route(
            "/data-cache.js",
            get(|| async { static_asset(DATA_CACHE_JS, "text/javascript; charset=utf-8") }),
        )
        .route("/manifest.webmanifest", get(manifest))
        .route("/sw.js", get(service_worker))
        .route("/icons/icon-192.png", get(icon_192))
        .route("/icons/icon-512.png", get(icon_512))
        .route(
            "/jellyfin-icon.svg",
            get(|| async {
                static_asset(
                    include_str!("../../public/jellyfin-icon.svg"),
                    "image/svg+xml",
                )
            }),
        )
        .route("/api/tracks", get(list_tracks))
        .route("/api/artists", get(list_artists))
        .route("/api/albums", get(list_albums))
        .route("/api/catalog/search", get(catalog_search::search))
        .route("/api/catalog/groups", post(grouped_catalog))
        .route("/api/catalog/groups/local", get(local_grouped_catalog))
        .route("/api/artwork", get(album_artwork))
        .route("/api/tracks/{id}/artwork", get(track_artwork))
        .route("/api/tracks/{id}/stream", get(stream_track))
        .route("/api/jellyfin/libraries", get(jellyfin_libraries))
        .route("/api/jellyfin/items", get(jellyfin_items))
        .route("/api/jellyfin/{id}/metadata", get(jellyfin_metadata))
        .route("/api/jellyfin/{id}/stream", get(jellyfin_stream))
        .route("/api/jellyfin/{id}/artwork", get(jellyfin_artwork))
        .with_state(state)
}

#[cfg(test)]
pub(crate) fn fixture_router(
    library: LibraryState,
    jellyfin: crate::jellyfin::JellyfinState,
) -> Router {
    router(HttpState {
        pool: library.pool(),
        library,
        music_root: MusicRootSource::Fixture(Arc::new(jellyfin)),
    })
}

async fn jellyfin_libraries(
    State(state): State<HttpState>,
) -> Result<Response, crate::jellyfin::JellyfinError> {
    Ok((
        [("cache-control", "no-store")],
        Json(state.jellyfin().libraries(true).await?),
    )
        .into_response())
}

async fn grouped_catalog(
    State(state): State<HttpState>,
    Json(query): Json<GroupedQuery>,
) -> Result<Response, ApiError> {
    mobile_groups(state, query).await
}

#[derive(Deserialize)]
struct LocalGroupedQuery {
    view: BrowseKind,
    kind: Option<String>,
    group: Option<String>,
    copy: Option<String>,
    q: Option<String>,
    offset: Option<u32>,
}

async fn local_grouped_catalog(
    State(state): State<HttpState>,
    Query(query): Query<LocalGroupedQuery>,
) -> Result<Response, ApiError> {
    let collection = match (query.kind.as_deref(), query.group) {
        (Some("artist"), Some(id)) if query.copy.is_none() => Some(GroupCollection::Artist { id }),
        (Some("album"), Some(id)) => Some(GroupCollection::Album {
            id,
            copy_id: query.copy,
        }),
        (None, None) if query.copy.is_none() => None,
        _ => {
            return Err(ApiError::library(LibraryError::invalid_query(
                "Invalid library collection.",
            )))
        }
    };
    mobile_groups(
        state,
        GroupedQuery {
            source_ids: vec!["local".to_owned()],
            view: query.view,
            collection,
            q: query.q.unwrap_or_default(),
            offset: query.offset.unwrap_or_default(),
            ..GroupedQuery::default()
        },
    )
    .await
}

async fn mobile_groups(state: HttpState, mut query: GroupedQuery) -> Result<Response, ApiError> {
    query.collapse = match &state.music_root {
        MusicRootSource::App(app) => {
            app.state::<AppState>()
                .settings
                .read()
                .map_err(|_| ApiError::internal())?
                .collapse_duplicate_copies
        }
        #[cfg(test)]
        _ => query.collapse,
    };
    let page = state
        .library
        .grouped_catalog(&state.jellyfin(), query, true)
        .await
        .map_err(ApiError::library)?;
    api_json(page)
}

async fn jellyfin_items(
    State(state): State<HttpState>,
    Query(query): Query<crate::jellyfin::MusicQuery>,
) -> Result<Response, crate::jellyfin::JellyfinError> {
    Ok((
        [("cache-control", "no-store")],
        Json(state.jellyfin().query(query, true).await?),
    )
        .into_response())
}
async fn jellyfin_stream(
    State(state): State<HttpState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<Response, crate::jellyfin::JellyfinError> {
    state.jellyfin().media(&id, false, &headers, true).await
}
async fn jellyfin_metadata(
    State(state): State<HttpState>,
    Path(id): Path<String>,
) -> Result<Response, crate::jellyfin::JellyfinError> {
    Ok((
        [("cache-control", "no-store")],
        Json(state.jellyfin().mobile_track(id).await?),
    )
        .into_response())
}
async fn jellyfin_artwork(
    State(state): State<HttpState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<Response, crate::jellyfin::JellyfinError> {
    state.jellyfin().media(&id, true, &headers, true).await
}

async fn index() -> impl IntoResponse {
    let mut response = Html(INDEX_HTML).into_response();
    response.headers_mut().insert(
        "content-security-policy",
        HeaderValue::from_static(
            "default-src 'none'; style-src 'self'; script-src 'self'; worker-src 'self'; manifest-src 'self'; media-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'",
        ),
    );
    response.headers_mut().insert(
        "x-content-type-options",
        HeaderValue::from_static("nosniff"),
    );
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

async fn stylesheet() -> impl IntoResponse {
    static_asset(APP_CSS, "text/css; charset=utf-8")
}

async fn mobile_asset(OriginalUri(uri): OriginalUri) -> Response {
    match MOBILE_ASSETS.iter().find(|(path, _)| *path == uri.path()) {
        Some((path, bytes)) => binary_asset(
            bytes,
            if path.ends_with(".json") {
                "application/json; charset=utf-8"
            } else if path.ends_with(".css") {
                "text/css; charset=utf-8"
            } else {
                "text/javascript; charset=utf-8"
            },
        ),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

async fn manifest() -> impl IntoResponse {
    static_asset(MANIFEST, "application/manifest+json; charset=utf-8")
}

async fn service_worker() -> impl IntoResponse {
    let mut response = static_asset(SERVICE_WORKER, "text/javascript; charset=utf-8");
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    response.headers_mut().insert(
        HeaderName::from_static("service-worker-allowed"),
        HeaderValue::from_static("/"),
    );
    response
}

async fn icon_192() -> impl IntoResponse {
    binary_asset(ICON_192, "image/png")
}

async fn icon_512() -> impl IntoResponse {
    binary_asset(ICON_512, "image/png")
}

fn static_asset(content: &'static str, content_type: &'static str) -> Response {
    (
        [
            (CONTENT_TYPE, content_type),
            (CACHE_CONTROL, "private, max-age=3600"),
            (HeaderName::from_static("x-content-type-options"), "nosniff"),
        ],
        content,
    )
        .into_response()
}

fn binary_asset(content: &'static [u8], content_type: &'static str) -> Response {
    Response::builder()
        .header(CONTENT_TYPE, content_type)
        .header(CACHE_CONTROL, "private, max-age=86400")
        .header("x-content-type-options", "nosniff")
        .body(Body::from(content))
        .expect("static response headers are valid")
}

async fn list_tracks(
    State(state): State<HttpState>,
    Query(query): Query<RemoteTrackQuery>,
) -> Result<Response, ApiError> {
    let page = remote_tracks(&state.library, query).await?;
    let mut response = api_json(page.items)?;
    response.headers_mut().insert(
        HeaderName::from_static(CATALOG_REVISION_HEADER),
        HeaderValue::from_str(&page.revision.to_string()).map_err(|_| ApiError::internal())?,
    );
    if let Some(cursor) = page.next_cursor {
        response.headers_mut().insert(
            HeaderName::from_static(NEXT_CURSOR_HEADER),
            HeaderValue::from_str(&cursor).map_err(|_| ApiError::internal())?,
        );
    }
    Ok(response)
}

async fn remote_tracks(
    library: &LibraryState,
    query: RemoteTrackQuery,
) -> Result<RemoteTrackPage, ApiError> {
    let sort = if query.album.is_some() {
        TrackSort::Track
    } else {
        TrackSort::default()
    };
    let page = library
        .query_tracks(LibraryTrackQuery {
            album: query.album,
            artist: query.artist,
            compilation: query.compilation,
            cursor: query.cursor,
            sort,
            limit: query
                .limit
                .unwrap_or(DEFAULT_PAGE_SIZE)
                .clamp(1, MAX_PAGE_SIZE),
            q: query.q.unwrap_or_default(),
            ..LibraryTrackQuery::default()
        })
        .await
        .map_err(ApiError::library)?;
    Ok(RemoteTrackPage {
        items: page
            .items
            .into_iter()
            .map(RemoteTrackSummary::from)
            .collect(),
        next_cursor: page.next_cursor,
        revision: page.revision,
    })
}

async fn list_artists(
    State(state): State<HttpState>,
    Query(query): Query<RemoteAggregateQuery>,
) -> Result<Response, ApiError> {
    let page = state
        .library
        .query_artists(LibraryAggregateQuery {
            limit: query
                .limit
                .unwrap_or(DEFAULT_PAGE_SIZE)
                .clamp(1, MAX_PAGE_SIZE),
            offset: query.offset.unwrap_or_default(),
            q: query.q.unwrap_or_default(),
            ..LibraryAggregateQuery::default()
        })
        .await
        .map_err(ApiError::library)?;
    api_json(RemotePage::<RemoteArtistSummary>::from(page))
}

async fn list_albums(
    State(state): State<HttpState>,
    Query(query): Query<RemoteAggregateQuery>,
) -> Result<Response, ApiError> {
    let page = state
        .library
        .query_albums(LibraryAggregateQuery {
            artist: query.artist,
            limit: query
                .limit
                .unwrap_or(DEFAULT_PAGE_SIZE)
                .clamp(1, MAX_PAGE_SIZE),
            offset: query.offset.unwrap_or_default(),
            q: query.q.unwrap_or_default(),
            ..LibraryAggregateQuery::default()
        })
        .await
        .map_err(ApiError::library)?;
    api_json(RemotePage::<RemoteAlbumSummary>::from(page))
}

fn api_json<T: Serialize>(value: T) -> Result<Response, ApiError> {
    let mut response = Json(value).into_response();
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    Ok(response)
}

#[derive(Deserialize)]
struct ArtworkQuery {
    album: String,
    artist: Option<String>,
    compilation: Option<bool>,
}

async fn album_artwork(
    State(state): State<HttpState>,
    Query(query): Query<ArtworkQuery>,
) -> Result<Response, ApiError> {
    let path = sqlx::query_scalar::<_, String>(
        "SELECT visualsPath FROM songs WHERE album = ?
         AND (? IS NULL OR artist = ?) AND (? IS NULL OR (compilation <> 0) = ?) AND visualsPath <> ''
         AND availability = 'available'
         AND (root_id IS NULL OR root_id IN (SELECT id FROM library_roots WHERE enabled = 1))
         ORDER BY visualsPath LIMIT 1",
    )
    .bind(query.album)
    .bind(&query.artist)
    .bind(&query.artist)
    .bind(query.compilation)
    .bind(query.compilation)
    .fetch_optional(&state.pool)
    .await
    .map_err(|_| ApiError::internal())?
    .ok_or_else(ApiError::not_found)?;
    serve_artwork(&state, &path).await
}

async fn track_artwork(
    State(state): State<HttpState>,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    let path = sqlx::query_scalar::<_, String>(
        "SELECT visualsPath FROM songs WHERE id = ? AND availability = 'available'
         AND (root_id IS NULL OR root_id IN (SELECT id FROM library_roots WHERE enabled = 1))",
    )
    .bind(id)
    .fetch_optional(&state.pool)
    .await
    .map_err(|_| ApiError::internal())?
    .ok_or_else(ApiError::not_found)?;
    serve_artwork(&state, &path).await
}

async fn serve_artwork(state: &HttpState, path: &str) -> Result<Response, ApiError> {
    let root = match &state.music_root {
        MusicRootSource::App(app) => app
            .path()
            .app_local_data_dir()
            .map_err(|_| ApiError::internal())?
            .join("Jukebox")
            .join("art"),
        #[cfg(test)]
        MusicRootSource::Fixed(root) => PathBuf::from(root).join("art"),
        #[cfg(test)]
        MusicRootSource::Fixture(_) => return Err(ApiError::not_found()),
    };
    let approved = approved_track_path(&root.to_string_lossy(), path).await?;
    let file = File::open(approved)
        .await
        .map_err(|_| ApiError::not_found())?;
    let mut bytes = Vec::new();
    file.take(16 * 1024 * 1024 + 1)
        .read_to_end(&mut bytes)
        .await
        .map_err(|_| ApiError::not_found())?;
    if bytes.len() > 16 * 1024 * 1024 {
        return Err(ApiError::not_found());
    }
    let media_type = if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        "image/png"
    } else if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        "image/jpeg"
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        "image/webp"
    } else {
        return Err(ApiError::not_found());
    };
    Ok((
        [
            (CONTENT_TYPE, media_type),
            (CACHE_CONTROL, "private, max-age=300"),
            (HeaderName::from_static("x-content-type-options"), "nosniff"),
        ],
        bytes,
    )
        .into_response())
}

async fn stream_track(
    State(state): State<HttpState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let row = sqlx::query(
        "SELECT songs.path, songs.root_id, roots.canonical_path, roots.enabled
         FROM songs
         LEFT JOIN library_roots AS roots ON roots.id = songs.root_id
         WHERE songs.id = ? AND songs.availability = 'available'",
    )
    .bind(id)
    .fetch_optional(&state.pool)
    .await
    .map_err(|_| ApiError::internal())?
    .ok_or_else(ApiError::not_found)?;
    let track_path: String = row.try_get("path").map_err(|_| ApiError::internal())?;
    let root_id: Option<i64> = row.try_get("root_id").map_err(|_| ApiError::internal())?;
    let approved_root = if root_id.is_some() {
        let enabled: Option<i64> = row.try_get("enabled").map_err(|_| ApiError::internal())?;
        if enabled != Some(1) {
            return Err(ApiError::not_found());
        }
        row.try_get::<Option<String>, _>("canonical_path")
            .map_err(|_| ApiError::internal())?
            .ok_or_else(ApiError::not_found)?
    } else {
        state.music_root()?
    };
    let path = approved_track_path(&approved_root, &track_path).await?;
    stream_file(&path, headers.get(RANGE)).await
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

async fn approved_track_path(root: &str, track: &str) -> Result<PathBuf, ApiError> {
    if root.is_empty() {
        return Err(ApiError::not_found());
    }
    let root = tokio::fs::canonicalize(root)
        .await
        .map_err(|_| ApiError::not_found())?;
    let track = tokio::fs::canonicalize(track)
        .await
        .map_err(|_| ApiError::not_found())?;
    if track.is_file() && track.starts_with(root) {
        Ok(track)
    } else {
        Err(ApiError::not_found())
    }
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

fn remote_enabled(settings: &AppState) -> Result<bool, String> {
    Ok(settings
        .settings
        .read()
        .map_err(|error| error.to_string())?
        .remote_access_enabled)
}

#[tauri::command]
pub async fn get_remote_access_status(
    settings: tauri::State<'_, AppState>,
    remote: tauri::State<'_, RemoteAccessState>,
) -> Result<RemoteAccessStatus, String> {
    let inner = remote.inner.lock().await;
    Ok(inner.status(remote_enabled(&settings)?))
}

#[tauri::command]
pub async fn set_remote_access_enabled(
    app: tauri::AppHandle,
    settings: tauri::State<'_, AppState>,
    remote: tauri::State<'_, RemoteAccessState>,
    enabled: bool,
) -> Result<RemoteAccessStatus, String> {
    if !enabled {
        app.state::<crate::companion::Companion>()
            .cancel(None)
            .await;
    }
    remote
        .change_enabled(
            enabled,
            || RemoteServerHandle::start(app.clone()),
            |enabled| {
                persist_settings_update(
                    &settings,
                    |next| next.remote_access_enabled = enabled,
                    |next| save_settings(&app, next),
                )
                .map(|_| ())
            },
        )
        .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::to_bytes;
    use axum::http::Request;
    use serde_json::Value;
    use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};
    use std::time::{SystemTime, UNIX_EPOCH};
    use tauri::async_runtime::block_on;
    use tower::ServiceExt;

    #[test]
    fn listening_changes_serialize_and_failed_saves_roll_back_only_their_own_start() {
        block_on(async {
            use std::cell::Cell;
            let remote = RemoteAccessState::default();
            let persisted = Cell::new(false);
            let save = |enabled| {
                persisted.set(enabled);
                Ok(())
            };
            let start = || async {
                let listener = tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
                    .await
                    .unwrap();
                Ok(RemoteServerHandle::serve(listener, Router::new(), None))
            };
            let (release, blocked) = tokio::sync::oneshot::channel::<()>();
            let enable = remote.change_enabled(
                true,
                || async {
                    blocked.await.unwrap();
                    start().await
                },
                save,
            );
            let disable = remote.change_enabled(false, start, save);
            tokio::pin!(enable, disable);
            assert!(futures_util::poll!(&mut enable).is_pending());
            assert!(futures_util::poll!(&mut disable).is_pending());
            release.send(()).unwrap();
            assert!(enable.await.unwrap().running);
            assert!(!disable.await.unwrap().running);
            assert!(!persisted.get());

            let fail = |_| Err("fixture write failed".to_owned());
            assert!(remote.change_enabled(true, start, fail).await.is_err());
            assert!(!remote.inner.lock().await.status(false).running);
            assert!(
                remote
                    .change_enabled(true, start, save)
                    .await
                    .unwrap()
                    .running
            );
            assert!(remote.change_enabled(true, start, fail).await.is_err());
            assert!(remote.change_enabled(false, start, fail).await.is_err());
            assert!(remote.inner.lock().await.status(persisted.get()).running);
            assert!(persisted.get());
            remote.change_enabled(false, start, save).await.unwrap();
        });
    }

    #[test]
    fn disabling_listening_finishes_an_active_stream_and_releases_the_port() {
        block_on(async {
            let listener = tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
                .await
                .unwrap();
            let address = listener.local_addr().unwrap();
            let route = Router::new().route(
                "/song/stream",
                get(|| async {
                    let first = futures_util::stream::once(async {
                        Ok::<_, std::io::Error>(axum::body::Bytes::from_static(b"audio"))
                    });
                    Body::from_stream(first.chain(futures_util::stream::pending()))
                }),
            );
            let handle = RemoteServerHandle::serve(listener, route, None);
            let mut response = reqwest::get(format!("http://{address}/song/stream"))
                .await
                .unwrap();
            assert_eq!(
                response.chunk().await.unwrap().as_deref(),
                Some(b"audio".as_slice())
            );
            handle.stop().await;
            assert!(
                tokio::time::timeout(Duration::from_secs(1), response.chunk())
                    .await
                    .unwrap()
                    .unwrap()
                    .is_none()
            );
            let rebound = tokio::net::TcpListener::bind(address).await.unwrap();
            assert_eq!(rebound.local_addr().unwrap(), address);
        });
    }

    fn test_path(label: &str) -> PathBuf {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system clock")
            .as_nanos();
        std::env::temp_dir().join(format!("jukebox-{label}-{}-{nonce}", std::process::id()))
    }

    async fn insert_song(
        pool: &SqlitePool,
        id: &str,
        path: &FilePath,
        title: &str,
        album: &str,
        artist: &str,
        track_number: i64,
    ) {
        sqlx::query(
            "INSERT INTO songs (
                id, path, file, title, album, artist, genre, bpm, compilation, date, encoder,
                trackTotal, trackNumber, codec, duration, sampleRate, side, startTime,
                favorRating, dateAdded, visualsPath
             ) VALUES (?, ?, ?, ?, ?, ?, '', 0, 0, '', '', 0, ?, 'mp3', '0:00:10.000',
                       '44100', 0, 0, 0, '2026-08-26', '')",
        )
        .bind(id)
        .bind(path.to_string_lossy().as_ref())
        .bind(
            path.file_name()
                .and_then(|value| value.to_str())
                .unwrap_or("track.mp3"),
        )
        .bind(title)
        .bind(album)
        .bind(artist)
        .bind(track_number)
        .execute(pool)
        .await
        .expect("insert fixture song");
    }

    async fn request(router: &Router, uri: &str, range: Option<&str>) -> Response {
        let mut builder = Request::builder().uri(uri);
        if let Some(range) = range {
            builder = builder.header(RANGE, range);
        }
        router
            .clone()
            .oneshot(builder.body(Body::empty()).expect("fixture request"))
            .await
            .expect("router response")
    }

    async fn response_bytes(response: Response) -> Vec<u8> {
        to_bytes(response.into_body(), usize::MAX)
            .await
            .expect("response body")
            .to_vec()
    }

    #[test]
    fn production_router_enforces_catalog_and_stream_contracts() {
        block_on(async {
            let fixture = test_path("router");
            let root = fixture.join("music");
            let native_root = fixture.join("native-music");
            let outside = fixture.join("outside.mp3");
            let percent = root.join("percent.mp3");
            let similar = root.join("similar.mp3");
            let alpha = root.join("alpha.mp3");
            std::fs::create_dir_all(&root).expect("create fixture root");
            std::fs::create_dir_all(&native_root).expect("create native root");
            std::fs::write(&percent, b"0123456789").expect("write percent fixture");
            std::fs::write(&similar, b"similar").expect("write similar fixture");
            std::fs::write(&alpha, b"alpha").expect("write alpha fixture");
            std::fs::write(&outside, b"outside").expect("write outside fixture");

            let database_path = fixture.join("library.db");
            let options = SqliteConnectOptions::new()
                .filename(&database_path)
                .create_if_missing(true);
            let pool = SqlitePoolOptions::new()
                .max_connections(1)
                .connect_with(options)
                .await
                .expect("open fixture database");
            sqlx::raw_sql(include_str!("../migrations/0001_initial.sql"))
                .execute(&pool)
                .await
                .expect("migrate fixture database");
            sqlx::raw_sql(include_str!("../migrations/0002_catalog_query.sql"))
                .execute(&pool)
                .await
                .expect("migrate catalog query schema");
            insert_song(&pool, "percent", &percent, "100% Mix", "B", "Zulu", 1).await;
            insert_song(&pool, "similar", &similar, "100X Mix", "A", "Zulu", 2).await;
            insert_song(&pool, "alpha", &alpha, "Alpha", "A", "Alpha", 1).await;
            insert_song(&pool, "outside", &outside, "Outside", "A", "Alpha", 2).await;

            let app = router(HttpState {
                music_root: MusicRootSource::Fixed(root.to_string_lossy().into_owned()),
                library: LibraryState::from_pool(pool.clone()),
                pool: pool.clone(),
            });

            let shell = request(&app, "/", None).await;
            assert_eq!(
                request(&app, "/api/tracks", None).await.status(),
                StatusCode::OK
            );
            let metadata = request(
                &app,
                "/api/jellyfin/jf_1234567890abcdef_a1_aa/metadata",
                None,
            )
            .await;
            assert_eq!(metadata.status(), StatusCode::UNAUTHORIZED);
            assert_eq!(metadata.headers()[CACHE_CONTROL], "no-store");
            let art = root.join("art").join("cover.png");
            std::fs::create_dir_all(art.parent().expect("art directory")).expect("create art");
            std::fs::write(&art, ICON_192).expect("write art");
            sqlx::query("UPDATE songs SET visualsPath = ? WHERE id = 'percent'")
                .bind(art.to_string_lossy().as_ref())
                .execute(&pool)
                .await
                .expect("set art");
            let cover = request(&app, "/api/tracks/percent/artwork", None).await;
            assert_eq!(cover.status(), StatusCode::OK);
            assert_eq!(cover.headers()[CONTENT_TYPE], "image/png");
            assert_eq!(response_bytes(cover).await, ICON_192);
            assert_eq!(
                request(&app, "/api/artwork?album=B&artist=Zulu", None)
                    .await
                    .status(),
                StatusCode::OK
            );
            assert_eq!(
                request(&app, "/api/tracks/missing/artwork", None)
                    .await
                    .status(),
                StatusCode::NOT_FOUND
            );
            sqlx::query("UPDATE songs SET visualsPath = ? WHERE id = 'percent'")
                .bind(outside.to_string_lossy().as_ref())
                .execute(&pool)
                .await
                .expect("set outside art");
            assert_eq!(
                request(&app, "/api/tracks/percent/artwork", None)
                    .await
                    .status(),
                StatusCode::NOT_FOUND
            );
            assert_eq!(
                request(&app, "/api/artwork?album=B", None).await.status(),
                StatusCode::NOT_FOUND
            );
            std::fs::write(&art, b"<html>not an image</html>").expect("write invalid art");
            sqlx::query("UPDATE songs SET visualsPath = ? WHERE id = 'percent'")
                .bind(art.to_string_lossy().as_ref())
                .execute(&pool)
                .await
                .expect("set invalid art");
            assert_eq!(
                request(&app, "/api/tracks/percent/artwork", None)
                    .await
                    .status(),
                StatusCode::NOT_FOUND
            );
            assert_eq!(shell.status(), StatusCode::OK);
            assert_eq!(shell.headers()[CACHE_CONTROL], "no-store");
            assert!(shell.headers().contains_key("content-security-policy"));
            let content_security_policy = shell.headers()["content-security-policy"]
                .to_str()
                .expect("content security policy");
            assert!(content_security_policy.contains("script-src 'self'"));
            assert!(!content_security_policy.contains("'unsafe-inline'"));
            assert!(!content_security_policy.contains("'unsafe-eval'"));
            assert_eq!(shell.headers()["x-content-type-options"], "nosniff");

            let (asset_path, asset_bytes) = MOBILE_ASSETS.first().expect("built Qwik assets");
            let asset = request(&app, asset_path, None).await;
            assert_eq!(asset.status(), StatusCode::OK);
            assert_eq!(response_bytes(asset).await, *asset_bytes);
            for private_path in [
                "/build/missing.js",
                "/assets/../../Cargo.toml",
                "/q-manifest.json",
                "/app.js",
            ] {
                assert_eq!(
                    request(&app, private_path, None).await.status(),
                    StatusCode::NOT_FOUND
                );
            }

            let escaped_search = request(&app, "/api/tracks?q=100%25&limit=100", None).await;
            assert_eq!(escaped_search.status(), StatusCode::OK);
            assert_eq!(escaped_search.headers()[CACHE_CONTROL], "no-store");
            let escaped_json: Value =
                serde_json::from_slice(&response_bytes(escaped_search).await).expect("search JSON");
            assert!(escaped_json[0].get("path").is_none());
            let escaped_ids = escaped_json
                .as_array()
                .expect("search array")
                .iter()
                .map(|track| track["id"].as_str().expect("track id"))
                .collect::<Vec<_>>();
            assert_eq!(escaped_ids, vec!["percent"]);

            let ordered_search = request(&app, "/api/tracks?limit=100", None).await;
            assert_eq!(ordered_search.headers()[CATALOG_REVISION_HEADER], "7");
            assert!(!ordered_search.headers().contains_key(NEXT_CURSOR_HEADER));
            let ordered_json: Value = serde_json::from_slice(&response_bytes(ordered_search).await)
                .expect("ordered JSON");
            let ordered_ids = ordered_json
                .as_array()
                .expect("ordered array")
                .iter()
                .map(|track| track["id"].as_str().expect("track id"))
                .collect::<Vec<_>>();
            assert_eq!(ordered_ids, vec!["alpha", "outside", "similar", "percent"]);

            let artists = request(&app, "/api/artists?limit=1", None).await;
            assert_eq!(artists.status(), StatusCode::OK);
            assert_eq!(artists.headers()[CACHE_CONTROL], "no-store");
            let artists_json: Value =
                serde_json::from_slice(&response_bytes(artists).await).expect("artists JSON");
            assert_eq!(artists_json["total"], 2);
            assert_eq!(artists_json["items"][0]["value"], "Alpha");

            let albums = request(&app, "/api/albums?artist=Zulu&limit=100", None).await;
            assert_eq!(albums.status(), StatusCode::OK);
            let albums_json: Value =
                serde_json::from_slice(&response_bytes(albums).await).expect("albums JSON");
            assert_eq!(albums_json["total"], 2);
            assert!(albums_json["items"][0].get("visualsPath").is_none());
            assert!(albums_json["items"][0].get("path").is_none());

            let album_tracks = request(&app, "/api/tracks?artist=Zulu&album=B", None).await;
            let album_json: Value = serde_json::from_slice(&response_bytes(album_tracks).await)
                .expect("album tracks JSON");
            assert_eq!(album_json.as_array().map(Vec::len), Some(1));
            assert_eq!(album_json[0]["id"], "percent");

            let bounded_search = request(&app, "/api/tracks?limit=0", None).await;
            let bounded_json: Value = serde_json::from_slice(&response_bytes(bounded_search).await)
                .expect("bounded JSON");
            assert_eq!(bounded_json.as_array().map(Vec::len), Some(1));

            let first_page = request(&app, "/api/tracks?limit=2", None).await;
            assert_eq!(first_page.status(), StatusCode::OK);
            let first_revision = first_page.headers()[CATALOG_REVISION_HEADER].clone();
            let cursor = first_page.headers()[NEXT_CURSOR_HEADER]
                .to_str()
                .expect("cursor header")
                .to_owned();
            let first_json: Value =
                serde_json::from_slice(&response_bytes(first_page).await).expect("first page JSON");
            let first_ids = first_json
                .as_array()
                .expect("first page array")
                .iter()
                .map(|track| track["id"].as_str().expect("track id"))
                .collect::<Vec<_>>();

            let second_page =
                request(&app, &format!("/api/tracks?limit=2&cursor={cursor}"), None).await;
            assert_eq!(second_page.status(), StatusCode::OK);
            assert_eq!(
                second_page.headers()[CATALOG_REVISION_HEADER],
                first_revision
            );
            assert!(!second_page.headers().contains_key(NEXT_CURSOR_HEADER));
            let second_json: Value = serde_json::from_slice(&response_bytes(second_page).await)
                .expect("second page JSON");
            let second_ids = second_json
                .as_array()
                .expect("second page array")
                .iter()
                .map(|track| track["id"].as_str().expect("track id"))
                .collect::<Vec<_>>();
            assert_eq!(first_ids, vec!["alpha", "outside"]);
            assert_eq!(second_ids, vec!["similar", "percent"]);

            sqlx::query("UPDATE songs SET title = 'Updated' WHERE id = 'percent'")
                .execute(&pool)
                .await
                .expect("mutate catalog");
            let stale = request(&app, &format!("/api/tracks?limit=2&cursor={cursor}"), None).await;
            assert_eq!(stale.status(), StatusCode::CONFLICT);
            let stale_json: Value =
                serde_json::from_slice(&response_bytes(stale).await).expect("stale cursor JSON");
            assert_eq!(stale_json["code"], "stale_cursor");

            let full = request(&app, "/api/tracks/percent/stream", None).await;
            assert_eq!(full.status(), StatusCode::OK);
            assert_eq!(full.headers()[ACCEPT_RANGES], "bytes");
            assert_eq!(full.headers()[CONTENT_LENGTH], "10");
            assert_eq!(full.headers()[CONTENT_TYPE], "audio/mpeg");
            assert_eq!(response_bytes(full).await, b"0123456789");

            let partial = request(&app, "/api/tracks/percent/stream", Some("bytes=2-5")).await;
            assert_eq!(partial.status(), StatusCode::PARTIAL_CONTENT);
            assert_eq!(partial.headers()[CONTENT_RANGE], "bytes 2-5/10");
            assert_eq!(response_bytes(partial).await, b"2345");

            for invalid_range in ["bytes=8-2", "bytes=0-1,4-5"] {
                let rejected =
                    request(&app, "/api/tracks/percent/stream", Some(invalid_range)).await;
                assert_eq!(rejected.status(), StatusCode::RANGE_NOT_SATISFIABLE);
                assert_eq!(rejected.headers()[CONTENT_RANGE], "bytes */10");
            }

            assert_eq!(
                request(&app, "/api/tracks/missing/stream", None)
                    .await
                    .status(),
                StatusCode::NOT_FOUND
            );
            assert_eq!(
                request(&app, "/api/tracks/outside/stream", None)
                    .await
                    .status(),
                StatusCode::NOT_FOUND
            );

            let native_track = native_root.join("native.mp3");
            std::fs::write(&native_track, b"native").expect("write native-root fixture");
            let native_root_id: i64 = sqlx::query_scalar(
                "INSERT INTO library_roots (path, canonical_path, enabled)
                 VALUES (?, ?, 1) RETURNING id",
            )
            .bind(native_root.to_string_lossy().as_ref())
            .bind(native_root.to_string_lossy().as_ref())
            .fetch_one(&pool)
            .await
            .expect("insert native root");
            insert_song(
                &pool,
                "native",
                &native_track,
                "Native",
                "Rooted",
                "Artist",
                1,
            )
            .await;
            sqlx::query("UPDATE songs SET root_id = ? WHERE id = 'native'")
                .bind(native_root_id)
                .execute(&pool)
                .await
                .expect("assign native root");
            let native_stream = request(&app, "/api/tracks/native/stream", None).await;
            assert_eq!(native_stream.status(), StatusCode::OK);
            assert_eq!(response_bytes(native_stream).await, b"native");

            sqlx::query("UPDATE library_roots SET enabled = 0 WHERE id = ?")
                .bind(native_root_id)
                .execute(&pool)
                .await
                .expect("disable native root");
            assert_eq!(
                request(&app, "/api/tracks/native/stream", None)
                    .await
                    .status(),
                StatusCode::NOT_FOUND
            );

            drop(app);
            pool.close().await;
            drop(pool);
            std::fs::remove_dir_all(fixture).expect("remove router fixture");
        });
    }

    #[test]
    fn private_album_queries_distinguish_compilations_from_same_named_editions() {
        block_on(async {
            let pool = crate::database::empty_test_pool().await;
            let library = LibraryState::from_pool(pool.clone());
            library
                .query_tracks(LibraryTrackQuery::default())
                .await
                .expect("prepare the library schema");
            for (id, artist, number) in [
                ("single", "Alpha", 1),
                ("part2", "Alpha", 2),
                ("part1", "Zulu", 1),
            ] {
                insert_song(
                    &pool,
                    id,
                    FilePath::new("fixture.mp3"),
                    id,
                    "Edition",
                    artist,
                    number,
                )
                .await;
            }
            sqlx::query("UPDATE songs SET compilation = 1 WHERE id IN ('part1', 'part2')")
                .execute(&pool)
                .await
                .expect("mark compilation tracks");

            let app = router(HttpState {
                music_root: MusicRootSource::Fixed(String::new()),
                library,
                pool,
            });
            let albums = request(&app, "/api/albums?q=Edition", None).await;
            let albums: Value =
                serde_json::from_slice(&response_bytes(albums).await).expect("album JSON");
            assert_eq!(albums["total"], 2);
            for (query, expected, compilation) in [
                ("album=Edition&compilation=true", vec!["part1", "part2"], 1),
                (
                    "album=Edition&artist=Alpha&compilation=false",
                    vec!["single"],
                    0,
                ),
            ] {
                let tracks = request(&app, &format!("/api/tracks?{query}"), None).await;
                assert_eq!(tracks.status(), StatusCode::OK);
                let tracks: Vec<Value> =
                    serde_json::from_slice(&response_bytes(tracks).await).expect("track JSON");
                assert_eq!(
                    tracks
                        .iter()
                        .filter_map(|item| item["id"].as_str())
                        .collect::<Vec<_>>(),
                    expected
                );
                assert!(tracks.iter().all(|item| item["compilation"] == compilation));
            }
        });
    }

    #[test]
    fn production_router_reports_an_unavailable_database() {
        block_on(async {
            let fixture = test_path("missing-database");
            std::fs::create_dir_all(&fixture).expect("create fixture");
            let options = SqliteConnectOptions::new()
                .filename(fixture.join("missing.db"))
                .read_only(true);
            let pool = SqlitePoolOptions::new()
                .max_connections(1)
                .connect_lazy_with(options);
            let app = router(HttpState {
                music_root: MusicRootSource::Fixed(fixture.to_string_lossy().into_owned()),
                library: LibraryState::from_pool(pool.clone()),
                pool,
            });

            let response = request(&app, "/api/tracks", None).await;
            assert_eq!(response.status(), StatusCode::INTERNAL_SERVER_ERROR);
            assert_eq!(response.headers()[CACHE_CONTROL], "no-store");

            drop(app);
            std::fs::remove_dir_all(fixture).expect("remove fixture");
        });
    }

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
    fn pwa_manifest_is_scoped_to_its_private_origin() {
        let manifest: serde_json::Value = serde_json::from_str(MANIFEST).expect("valid manifest");

        assert_eq!(manifest["id"], "/");
        assert_eq!(manifest["start_url"], "/");
        assert_eq!(manifest["scope"], "/");
        assert_eq!(manifest["display"], "standalone");
        assert_eq!(manifest["icons"].as_array().map(Vec::len), Some(2));
        assert_eq!(manifest["icons"][0]["sizes"], "192x192");
        assert_eq!(manifest["icons"][1]["sizes"], "512x512");
        assert_eq!(png_dimensions(ICON_192), (192, 192));
        assert_eq!(png_dimensions(ICON_512), (512, 512));
        assert!(SERVICE_WORKER.contains("const BUILD_SHELL ="));
        assert!(SERVICE_WORKER.contains("/build/"));
        for view in ["tracks", "albums", "artists"] {
            assert!(INDEX_HTML.contains(&format!("data-view=\"{view}\"")));
        }
        assert!(INDEX_HTML.contains("q:container=\"paused\""));
        assert!(INDEX_HTML.contains("id=\"queue-panel\""));
        assert!(INDEX_HTML.contains("id=\"playback-actions\""));
        assert!(!MOBILE_ASSETS.is_empty());
        for (path, _) in MOBILE_ASSETS {
            assert!(path.starts_with("/build/") || path.starts_with("/assets/"));
            assert!(!path.ends_with(".map"));
        }
    }

    fn png_dimensions(bytes: &[u8]) -> (u32, u32) {
        assert_eq!(&bytes[..8], b"\x89PNG\r\n\x1a\n");
        (
            u32::from_be_bytes(bytes[16..20].try_into().expect("PNG width")),
            u32::from_be_bytes(bytes[20..24].try_into().expect("PNG height")),
        )
    }

    #[test]
    fn only_approves_files_beneath_the_library_root() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system clock")
            .as_nanos();
        let fixture = std::env::temp_dir().join(format!(
            "jukebox-remote-access-{}-{nonce}",
            std::process::id()
        ));
        let root = fixture.join("music");
        let inside = root.join("inside.mp3");
        let outside = fixture.join("outside.mp3");
        std::fs::create_dir_all(&root).expect("create fixture root");
        std::fs::write(&inside, b"inside").expect("write inside fixture");
        std::fs::write(&outside, b"outside").expect("write outside fixture");

        block_on(async {
            assert!(approved_track_path(
                root.to_str().expect("root path"),
                inside.to_str().expect("inside path")
            )
            .await
            .is_ok());
            assert!(approved_track_path(
                root.to_str().expect("root path"),
                outside.to_str().expect("outside path")
            )
            .await
            .is_err());
        });

        std::fs::remove_dir_all(fixture).expect("remove fixture");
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
