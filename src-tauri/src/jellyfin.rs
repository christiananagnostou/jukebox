//! Music-only Jellyfin boundary. Credentials never leave Rust or enter the local catalog.
use crate::library::music_identity::MusicIdentity;
use crate::music_source::{
    jellyfin_account_key, valid_legacy_session_key, valid_provider_id as valid_id, JellyfinAliases,
    JellyfinBinding, JellyfinItemRef,
};
use axum::{
    body::{to_bytes, Body},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use futures_util::{stream, StreamExt, TryStreamExt};
use reqwest::{Client, Url};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    future::Future,
    sync::Arc,
    time::Duration,
};
use tokio::sync::{Mutex, OnceCell, RwLock};
use tokio_util::sync::CancellationToken;

fn authorization(device: &str) -> String {
    format!("MediaBrowser Client=\"Jukebox\", Device=\"Jukebox\", DeviceId=\"jukebox-{device}\", Version=\"{}\"",env!("CARGO_PKG_VERSION"))
}

fn valid_device_id(id: &str) -> bool {
    matches!(id.len(), 16 | 32)
        && id
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

const MAX_JSON: usize = 2 * 1024 * 1024;
const MAX_TRACK_LOOKUP: usize = 32;
// Keep the artist ID lists within ordinary reverse proxies' request-line limits.
const MAX_SEARCH_ARTISTS: u32 = 64;
const MAX_CONCURRENT_LOOKUPS: usize = 4;
const TRANSCODE_TAIL_MS: u64 = 5_000;
const MAX_TRANSCODE_TAIL_BYTES: usize = 256 * 1024;

#[path = "jellyfin_artwork.rs"]
mod artwork;
#[path = "jellyfin_catalog.rs"]
mod catalog;
#[path = "jellyfin_catalog_sync.rs"]
mod catalog_sync;
pub(crate) use catalog_sync::GroupCatalogAccess;
#[path = "jellyfin_credentials.rs"]
mod credentials;
#[path = "jellyfin_details.rs"]
pub mod details;
#[path = "jellyfin_playlists.rs"]
pub mod playlists;
#[path = "jellyfin_reporting.rs"]
pub(crate) mod reporting;
use artwork::{ArtworkCache, Cover, CoverKey, MAX_COVER_BYTES};
#[cfg(test)]
use credentials::MemoryCredentials;
use credentials::{access, CredentialStore, OsCredentials};

#[derive(Clone)]
pub struct JellyfinState {
    connection: Arc<RwLock<Connection>>,
    install_id: Arc<OnceCell<String>>,
    playlist_edits: Arc<Mutex<()>>,
    credentials: Arc<dyn CredentialStore>,
    aliases: JellyfinAliases,
    catalog: Option<catalog::Catalog>,
    catalog_updates: Option<tauri::AppHandle>,
}
#[cfg(test)]
impl Default for JellyfinState {
    fn default() -> Self {
        Self::with_credentials(
            Arc::new(MemoryCredentials::default()),
            JellyfinAliases::empty(),
        )
    }
}
#[derive(Default)]
struct Connection {
    generation: u64,
    session: Option<Session>,
    warning: Option<&'static str>,
}
#[derive(Clone)]
struct Session {
    base: Url,
    token: String,
    user: String,
    namespace: String,
    identity: AccountIdentity,
    web_access: Option<CancellationToken>,
    phone_access: Option<CancellationToken>,
    client: Client,
    cancel: CancellationToken,
    device_id: String,
    desktop_streams: reporting::DesktopStreams,
    artwork: Arc<Mutex<ArtworkCache>>,
    catalog_access: Arc<catalog_sync::SessionAccess>,
}

#[derive(Clone)]
enum AccountIdentity {
    Legacy(Arc<OnceCell<LegacyVerification>>),
    Verified(VerifiedAccount),
}

enum LegacyVerification {
    Unsupported,
    Verified(VerifiedAccount),
}

#[derive(Clone)]
struct VerifiedAccount {
    server_id: String,
    key: String,
    legacy_namespaces: Arc<HashSet<String>>,
}

impl VerifiedAccount {
    fn new(server_id: &str, base: &Url, user: &str) -> Option<Self> {
        valid_id(server_id).then(|| Self {
            server_id: server_id.to_owned(),
            key: jellyfin_account_key(base, server_id, user),
            legacy_namespaces: Arc::default(),
        })
    }

    async fn load_aliases(
        &mut self,
        aliases: &JellyfinAliases,
        verified_namespace: Option<&str>,
    ) -> Result<(), JellyfinError> {
        self.legacy_namespaces = Arc::new(
            aliases
                .load(&self.key, verified_namespace)
                .await
                .map_err(|_| {
                    JellyfinError::new(
                        "source_storage",
                        "Jukebox could not read its saved Jellyfin source bindings.",
                    )
                })?,
        );
        Ok(())
    }
}

impl AccountIdentity {
    async fn load_aliases(
        &mut self,
        aliases: &JellyfinAliases,
        verified_namespace: Option<&str>,
    ) -> Result<(), JellyfinError> {
        if let Self::Verified(account) = self {
            account.load_aliases(aliases, verified_namespace).await?;
        }
        Ok(())
    }

    fn from_server(server_id: Option<&str>, base: &Url, user: &str) -> Self {
        match server_id.and_then(|id| VerifiedAccount::new(id, base, user)) {
            Some(account) => Self::Verified(account),
            None => Self::Legacy(Arc::default()),
        }
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct JellyfinError {
    pub code: &'static str,
    pub message: &'static str,
}
impl JellyfinError {
    pub(crate) fn new(code: &'static str, message: &'static str) -> Self {
        Self { code, message }
    }
    fn disconnected() -> Self {
        Self::new(
            "disconnected",
            "Connect your Jellyfin account in Library settings.",
        )
    }
    fn access_denied() -> Self {
        Self::new(
            "access_denied",
            "Your Jellyfin account cannot access this music.",
        )
    }
    fn missing() -> Self {
        Self::new(
            "item_missing",
            "This item is unavailable in its Jellyfin library.",
        )
    }
    fn unavailable() -> Self {
        Self::new(
            "unavailable",
            "Jellyfin is unavailable. Check the server address and try again.",
        )
    }
    fn invalid() -> Self {
        Self::new(
            "invalid_response",
            "Jellyfin returned an unsupported music response.",
        )
    }
}
impl IntoResponse for JellyfinError {
    fn into_response(self) -> Response {
        let status = match self.code {
            "expired" | "disconnected" => StatusCode::UNAUTHORIZED,
            "invalid_query" => StatusCode::BAD_REQUEST,
            "access_denied" => StatusCode::FORBIDDEN,
            "item_missing" => StatusCode::NOT_FOUND,
            _ => StatusCode::BAD_GATEWAY,
        };
        (status, [("cache-control", "no-store")], axum::Json(self)).into_response()
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionStatus {
    pub connected: bool,
    pub mobile_enabled: bool,
    pub phone_enabled: bool,
    pub generation: u64,
    pub warning: Option<&'static str>,
}

#[derive(Deserialize, Clone, Copy)]
#[serde(rename_all = "camelCase")]
pub enum SharingTarget {
    Phone,
    Web,
}

impl Connection {
    fn status(&self) -> ConnectionStatus {
        let session = self.session.as_ref();
        ConnectionStatus {
            connected: session.is_some(),
            mobile_enabled: session.is_some_and(|s| s.web_access.is_some()),
            phone_enabled: session.is_some_and(|s| s.phone_access.is_some()),
            generation: self.generation,
            warning: self.warning,
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct SavedSession {
    #[serde(default)]
    device_id: Option<String>,
    base: String,
    token: String,
    user: String,
    namespace: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    server_id: Option<String>,
    mobile: bool,
    #[serde(default)]
    phone: bool,
    allow_http: bool,
}
fn http_client() -> Result<Client, JellyfinError> {
    Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(10))
        .read_timeout(Duration::from_secs(30))
        .build()
        .map_err(|_| JellyfinError::unavailable())
}
fn valid_token(token: &str) -> bool {
    !token.is_empty()
        && token.len() <= 4096
        && token
            .bytes()
            .all(|b| b.is_ascii_graphic() && !matches!(b, b'"' | b'\\'))
}
#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct Authentication {
    access_token: String,
    user: User,
    server_id: Option<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct User {
    id: String,
    server_id: Option<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct View {
    id: String,
    collection_type: Option<String>,
    name: Option<serde_json::Value>,
}
#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct Views {
    items: Vec<View>,
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MusicLibrary {
    pub id: String,
    pub name: String,
    pub source_id: String,
}
enum ArtistFilter<'a> {
    Include(&'a str),
    Exclude(&'a str),
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MusicQuery {
    pub library: String,
    pub kind: String,
    #[serde(default)]
    pub source_id: Option<String>,
    #[serde(default)]
    pub descending: bool,
    #[serde(default)]
    pub search: String,
    #[serde(default)]
    pub album: String,
    #[serde(default)]
    pub artist: String,
    #[serde(default)]
    pub offset: u32,
    #[serde(default = "page_size")]
    pub limit: u32,
}
fn page_size() -> u32 {
    50
}
#[derive(Clone, Serialize, Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct MusicItem {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub album: String,
    pub artist: String,
    #[serde(skip_serializing_if = "Vec::is_empty", default)]
    pub(crate) artists: Vec<MusicArtistCredit>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) album_id: Option<String>,
    pub duration: String,
    pub track_number: u32,
    pub codec: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) audio: Option<AudioTimeline>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) year: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) artwork: Option<String>,
    #[serde(skip)]
    image_tags: Option<ImageTags>,
    #[serde(default, skip_serializing_if = "MusicIdentity::is_empty")]
    pub(crate) identity: MusicIdentity,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AudioTimeline {
    pub(crate) duration_ms: u64,
    transcodes: bool,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DesktopAudioRequest {
    pub(crate) start_ms: Option<u64>,
    pub(crate) stream_id: Option<String>,
}

enum MediaRequest {
    Artwork,
    Audio(DesktopAudioRequest),
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct MusicArtistCredit {
    pub(crate) id: String,
    pub(crate) name: String,
}
#[derive(Default, Serialize)]
pub struct MusicPage {
    pub items: Vec<MusicItem>,
    pub total: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revision: Option<i64>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub indexing: bool,
}
#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct Items {
    items: Vec<Item>,
    total_record_count: u64,
}
#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct MediaItems<T = Item> {
    items: Vec<T>,
}

// A detail read and a small metadata lookup must pass identical ID and music-root checks.
trait LookupItem: serde::de::DeserializeOwned {
    const FIELDS: &'static str;
    fn item(&self) -> &Item;
}

impl LookupItem for Item {
    const FIELDS: &'static str = "ParentId";
    fn item(&self) -> &Item {
        self
    }
}
#[derive(Default, Deserialize)]
#[serde(rename_all = "PascalCase")]
struct Item {
    id: String,
    #[serde(rename = "Type")]
    kind: String,
    #[serde(default)]
    name: String,
    album: Option<String>,
    artists: Option<Vec<String>>,
    album_artist: Option<String>,
    artist_items: Option<Vec<NameId>>,
    album_artists: Option<Vec<NameId>>,
    run_time_ticks: Option<u64>,
    index_number: Option<u32>,
    parent_index_number: Option<u32>,
    container: Option<String>,
    album_id: Option<String>,
    parent_id: Option<String>,
    production_year: Option<u32>,
    image_tags: Option<ImageTags>,
    provider_ids: Option<HashMap<String, Option<String>>>,
}
fn streams_original_audio(container: &str) -> bool {
    container.split(',').any(|alias| {
        ["mp3", "mp4", "m4a", "aac", "flac", "wav"]
            .iter()
            .any(|format| alias.trim().eq_ignore_ascii_case(format))
    })
}

impl MusicItem {
    pub(crate) fn from_catalog(metadata: &str) -> serde_json::Result<Self> {
        let mut item: Self = serde_json::from_str(metadata)?;
        if let Some(audio) = &mut item.audio {
            // Older snapshots classified FFmpeg's comma-separated container aliases as transcodes.
            audio.transcodes = !streams_original_audio(&item.codec);
        }
        Ok(item)
    }
}

impl Item {
    fn streams_original_audio(&self) -> bool {
        self.container
            .as_deref()
            .is_some_and(streams_original_audio)
    }

    fn parent_or_self_id(&self) -> &str {
        self.parent_id
            .as_deref()
            .filter(|id| valid_id(id))
            .unwrap_or(&self.id)
    }
}
#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct ItemId {
    id: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct NameId {
    id: String,
    name: String,
}
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "PascalCase")]
struct ImageTags {
    primary: Option<String>,
}
fn primary_images(request: reqwest::RequestBuilder, enable: bool) -> reqwest::RequestBuilder {
    if enable {
        request.query(&[
            ("EnableImages", "true"),
            ("EnableImageTypes", "Primary"),
            ("ImageTypeLimit", "1"),
        ])
    } else {
        request.query(&[("EnableImages", "false")])
    }
}

fn music_item(session: &Session, library: &str, kind: &str, item: Item) -> MusicItem {
    let seconds = item.run_time_ticks.unwrap_or_default() / 10_000_000;
    let is_album = kind == "albums";
    let audio = (kind == "tracks").then(|| AudioTimeline {
        duration_ms: item.run_time_ticks.unwrap_or_default() / 10_000,
        transcodes: !item.streams_original_audio(),
    });
    let artist_items = if is_album {
        item.album_artists
            .filter(|artists| !artists.is_empty())
            .or(item.artist_items)
    } else {
        item.artist_items
    };
    let artists: Vec<_> = artist_items
        .unwrap_or_default()
        .into_iter()
        .filter(|artist| valid_id(&artist.id) && !artist.name.trim().is_empty())
        .map(|artist| MusicArtistCredit {
            id: session.identity(library, &artist.id),
            name: artist.name,
        })
        .collect();
    let tracks_artist = || {
        item.artists
            .filter(|artist| !artist.is_empty())
            .map(|a| a.join(", "))
    };
    let artist = if is_album {
        item.album_artist
            .filter(|name| !name.is_empty())
            .or_else(tracks_artist)
    } else {
        tracks_artist().or(item.album_artist)
    }
    .unwrap_or_else(|| {
        artists
            .iter()
            .map(|artist| artist.name.as_str())
            .collect::<Vec<_>>()
            .join(", ")
    });
    MusicItem {
        id: session.identity(library, &item.id),
        name: item.name,
        kind: kind.to_owned(),
        album: item.album.unwrap_or_default(),
        artist,
        artists,
        album_id: item
            .album_id
            .filter(|id| valid_id(id))
            .map(|id| session.identity(library, &id)),
        duration: format!("{}:{:02}", seconds / 60, seconds % 60),
        track_number: item.index_number.unwrap_or_default(),
        codec: item.container.unwrap_or_default().to_ascii_lowercase(),
        audio,
        year: item.production_year.filter(|year| *year > 0 && is_album),
        artwork: None,
        image_tags: item.image_tags,
        identity: item
            .provider_ids
            .as_ref()
            .map(MusicIdentity::from_jellyfin)
            .unwrap_or_default(),
    }
}

fn server_url(value: &str, allow_http: bool) -> Result<Url, JellyfinError> {
    let mut url = Url::parse(value.trim())
        .map_err(|_| JellyfinError::new("invalid_query", "Enter a complete HTTPS server URL."))?;
    if !matches!(url.scheme(), "https" | "http")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || (url.scheme() == "http" && !allow_http)
    {
        return Err(JellyfinError::new(
            "invalid_query",
            "Use HTTPS, or explicitly allow unencrypted HTTP for a trusted private network.",
        ));
    }
    if !url.path().ends_with('/') {
        url.set_path(&format!("{}/", url.path()));
    }
    Ok(url)
}
impl Session {
    fn authorization_header(&self) -> String {
        format!(
            "{}, Token=\"{}\"",
            authorization(&self.device_id),
            self.token
        )
    }
    fn url(&self, path: &str) -> Result<Url, JellyfinError> {
        self.base.join(path).map_err(|_| JellyfinError::invalid())
    }
    fn request(&self, path: &str) -> Result<reqwest::RequestBuilder, JellyfinError> {
        self.request_with_method(reqwest::Method::GET, path)
    }
    fn request_with_method(
        &self,
        method: reqwest::Method,
        path: &str,
    ) -> Result<reqwest::RequestBuilder, JellyfinError> {
        Ok(self
            .client
            .request(method, self.url(path)?)
            .header("Authorization", self.authorization_header()))
    }
    fn source_id(&self, library: &str) -> String {
        format!("jf_{}_{library}", self.account_key())
    }

    fn account_key(&self) -> &str {
        match &self.identity {
            AccountIdentity::Verified(account) => &account.key,
            AccountIdentity::Legacy(_) => &self.namespace,
        }
    }

    fn identity(&self, library: &str, item: &str) -> String {
        format!("{}_{item}", self.source_id(library))
    }

    fn parse_identity<'a>(&self, id: &'a str) -> Result<(&'a str, &'a str), JellyfinError> {
        let reference = JellyfinItemRef::parse(id).ok_or_else(JellyfinError::missing)?;
        let matches = match reference.binding {
            JellyfinBinding::LegacySession(key) => {
                key == self.namespace
                    || matches!(&self.identity, AccountIdentity::Verified(account) if account.legacy_namespaces.contains(key))
            }
            JellyfinBinding::VerifiedAccount(key) => {
                matches!(&self.identity, AccountIdentity::Verified(account) if account.key == key)
            }
        };
        if matches {
            Ok((reference.library, reference.item))
        } else {
            Err(JellyfinError::new(
                "disconnected",
                "Reconnect to the original Jellyfin server and account for this item.",
            ))
        }
    }

    fn saved_session(&self) -> Result<String, JellyfinError> {
        serde_json::to_string(&SavedSession {
            device_id: Some(self.device_id.clone()),
            base: self.base.to_string(),
            token: self.token.clone(),
            user: self.user.clone(),
            namespace: self.namespace.clone(),
            server_id: match &self.identity {
                AccountIdentity::Verified(account) => Some(account.server_id.clone()),
                AccountIdentity::Legacy(_) => None,
            },
            mobile: self.web_access.is_some(),
            phone: self.phone_access.is_some(),
            allow_http: self.base.scheme() == "http",
        })
        .map_err(|_| JellyfinError::invalid())
    }

    async fn verify_legacy_account(&self) -> Result<LegacyVerification, JellyfinError> {
        // Users/Me authenticates the saved token and identifies its owner and server.
        let request = self.request("Users/Me")?;
        let result = tokio::select! {
            biased;
            _ = self.cancel.cancelled() => return Err(JellyfinError::disconnected()),
            result = json::<User>(request) => result,
        };
        let user = match result {
            Ok(user) => user,
            Err(error)
                if matches!(
                    error.code,
                    "item_missing" | "access_denied" | "invalid_response"
                ) =>
            {
                return Ok(LegacyVerification::Unsupported);
            }
            Err(error) => return Err(error),
        };
        if !user.id.eq_ignore_ascii_case(&self.user) {
            return Err(JellyfinError::access_denied());
        }
        Ok(user
            .server_id
            .as_deref()
            .and_then(|id| VerifiedAccount::new(id, &self.base, &self.user))
            .map_or(
                LegacyVerification::Unsupported,
                LegacyVerification::Verified,
            ))
    }
}
async fn checked(
    response: Result<reqwest::Response, reqwest::Error>,
) -> Result<reqwest::Response, JellyfinError> {
    let response = response.map_err(|_| JellyfinError::unavailable())?;
    match response.status() {
        StatusCode::UNAUTHORIZED => Err(JellyfinError::new(
            "expired",
            "Your Jellyfin session expired. Sign in again.",
        )),
        StatusCode::FORBIDDEN => Err(JellyfinError::access_denied()),
        StatusCode::NOT_FOUND => Err(JellyfinError::missing()),
        status if status.is_success() => Ok(response),
        _ => Err(JellyfinError::unavailable()),
    }
}
async fn json<T: serde::de::DeserializeOwned>(
    request: reqwest::RequestBuilder,
) -> Result<T, JellyfinError> {
    bounded_json(request, MAX_JSON).await
}

async fn bounded_json<T: serde::de::DeserializeOwned>(
    request: reqwest::RequestBuilder,
    max_bytes: usize,
) -> Result<T, JellyfinError> {
    let mut response = checked(request.timeout(Duration::from_secs(20)).send().await).await?;
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| JellyfinError::unavailable())?
    {
        if chunk.len() > max_bytes - bytes.len() {
            return Err(JellyfinError::invalid());
        }
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes).map_err(|_| JellyfinError::invalid())
}

impl JellyfinState {
    fn with_credentials(credentials: Arc<dyn CredentialStore>, aliases: JellyfinAliases) -> Self {
        Self {
            connection: Arc::default(),
            playlist_edits: Arc::default(),
            install_id: Arc::default(),
            credentials,
            aliases,
            catalog: None,
            catalog_updates: None,
        }
    }

    pub fn persistent(app: &tauri::AppHandle, library: crate::library::LibraryState) -> Self {
        let mut state = Self::with_credentials(
            Arc::new(OsCredentials(format!(
                "{}.jellyfin",
                app.config().identifier
            ))),
            JellyfinAliases::persistent(library.pool()),
        );
        state.catalog = Some(catalog::Catalog::new(library));
        state.catalog_updates = Some(app.clone());
        state
    }

    async fn device_id(&self, existing: Option<&str>) -> Result<String, JellyfinError> {
        let device = self
            .install_id
            .get_or_try_init(|| async {
                let candidate = match existing {
                    Some(id) => id.to_owned(),
                    None => {
                        let mut bytes = [0; 16];
                        getrandom::fill(&mut bytes).map_err(|_| JellyfinError::unavailable())?;
                        hex::encode(bytes)
                    }
                };
                let device = match &self.catalog {
                    Some(catalog) => catalog.install_id(&candidate).await?,
                    None => candidate,
                };
                if !valid_device_id(&device) {
                    return Err(JellyfinError::invalid());
                }
                Ok(device)
            })
            .await?;
        Ok(device.clone())
    }

    pub fn restore(&self) -> impl Future<Output = Result<(), JellyfinError>> + Send + 'static {
        // Claim startup before scheduling the lookup. Jellyfin commands then observe its result
        // instead of racing the empty initial connection.
        let connection = self.connection.clone().try_write_owned();
        let credentials = self.credentials.clone();
        let aliases = self.aliases.clone();
        let state = self.clone();
        async move {
            let mut inner = connection.map_err(|_| JellyfinError::unavailable())?;
            let result = async {
                let Some(value) = access(credentials, |store| store.load()).await? else {
                    return Ok(None);
                };
                let saved: SavedSession = if value.len() <= 16_384 {
                    serde_json::from_str(&value).map_err(|_| JellyfinError::invalid())?
                } else {
                    return Err(JellyfinError::invalid());
                };
                let base = server_url(&saved.base, saved.allow_http)?;
                if !valid_id(&saved.user)
                    || !valid_token(&saved.token)
                    || !valid_legacy_session_key(&saved.namespace)
                {
                    return Err(JellyfinError::invalid());
                }
                // Existing tokens are bound to the device used at login. Older installs used
                // the random session namespace. Keep that binding even after a database reset.
                let device_id = saved.device_id.unwrap_or_else(|| saved.namespace.clone());
                if !valid_device_id(&device_id) {
                    return Err(JellyfinError::invalid());
                }
                state.device_id(Some(&device_id)).await?;
                let mut identity =
                    AccountIdentity::from_server(saved.server_id.as_deref(), &base, &saved.user);
                identity
                    .load_aliases(&aliases, Some(&saved.namespace))
                    .await?;
                let cancel = CancellationToken::new();
                Ok(Some(Session {
                    identity,
                    base,
                    token: saved.token,
                    user: saved.user,
                    namespace: saved.namespace,
                    web_access: saved.mobile.then(|| cancel.child_token()),
                    phone_access: saved.phone.then(|| cancel.child_token()),
                    client: http_client()?,
                    cancel,
                    device_id,
                    desktop_streams: Default::default(),
                    artwork: Arc::default(),
                    catalog_access: Arc::default(),
                }))
            }
            .await;
            match result {
                Ok(session) => {
                    inner.session = session;
                    inner.warning = None;
                    Ok(())
                }
                Err(error) => {
                    inner.warning = Some(error.message);
                    Err(error)
                }
            }
        }
    }
    async fn finish<T>(
        &self,
        session: &Session,
        result: Result<T, JellyfinError>,
    ) -> Result<T, JellyfinError> {
        let mut inner = self.connection.write().await;
        if session.cancel.is_cancelled()
            || inner
                .session
                .as_ref()
                .is_none_or(|current| current.namespace != session.namespace)
        {
            return Err(JellyfinError::disconnected());
        }
        if result.as_ref().is_err_and(|error| error.code == "expired") {
            if let Some(expired) = inner.session.take() {
                expired.cancel.cancel();
            }
            inner.warning = access(self.credentials.clone(), |store| store.clear())
                .await
                .err()
                .map(|error| error.message);
        }
        result
    }
    pub async fn status(&self) -> ConnectionStatus {
        self.connection.read().await.status()
    }

    pub(crate) async fn set_sharing(
        &self,
        generation: u64,
        target: SharingTarget,
        enabled: bool,
    ) -> Result<ConnectionStatus, JellyfinError> {
        let mut inner = self.connection.write().await;
        if inner.generation != generation {
            return Err(JellyfinError::disconnected());
        }
        let mut next = inner
            .session
            .clone()
            .ok_or_else(JellyfinError::disconnected)?;
        let grant = match target {
            SharingTarget::Web => &mut next.web_access,
            SharingTarget::Phone => &mut next.phone_access,
        };
        if grant.is_some() == enabled {
            return Ok(inner.status());
        }
        let previous = grant.take();
        *grant = enabled.then(|| next.cancel.child_token());
        let saved = next.saved_session()?;
        // Publish a grant, or terminate its in-flight reads, only after the secure write succeeds.
        access(self.credentials.clone(), move |store| store.save(&saved)).await?;
        if let Some(previous) = previous {
            previous.cancel();
        }
        inner.session = Some(next);
        inner.warning = None;
        Ok(inner.status())
    }
    async fn check_connection(&self) -> Result<(), JellyfinError> {
        let session = self
            .connection
            .read()
            .await
            .session
            .clone()
            .ok_or_else(JellyfinError::disconnected)?;
        let result = tokio::time::timeout(Duration::from_secs(3), Self::user_views(&session))
            .await
            .unwrap_or_else(|_| Err(JellyfinError::unavailable()));
        self.finish(&session, result).await.map(|_| ())
    }
    async fn session(&self, mobile: bool) -> Result<Session, JellyfinError> {
        let mut session = self
            .connection
            .read()
            .await
            .session
            .as_ref()
            .cloned()
            .ok_or_else(JellyfinError::disconnected)?;
        if mobile {
            session.cancel = session
                .web_access
                .clone()
                .ok_or_else(JellyfinError::disconnected)?;
        }
        if let AccountIdentity::Legacy(verification) = &session.identity {
            let verified = verification
                .get_or_try_init(|| self.upgrade_legacy_identity(&session))
                .await?;
            if let LegacyVerification::Verified(account) = verified {
                session.identity = AccountIdentity::Verified(account.clone());
            }
        }
        if session.cancel.is_cancelled() {
            return Err(JellyfinError::disconnected());
        }
        Ok(session)
    }
    async fn upgrade_legacy_identity(
        &self,
        session: &Session,
    ) -> Result<LegacyVerification, JellyfinError> {
        let mut result = self
            .finish(session, session.verify_legacy_account().await)
            .await?;
        if let LegacyVerification::Verified(account) = &mut result {
            let mut inner = self.connection.write().await;
            let Some(current) = inner
                .session
                .as_mut()
                .filter(|current| current.namespace == session.namespace)
            else {
                return Err(JellyfinError::disconnected());
            };
            account
                .load_aliases(&self.aliases, Some(&session.namespace))
                .await?;
            current.identity = AccountIdentity::Verified(account.clone());
            let saved = current.saved_session()?;
            if let Err(error) =
                access(self.credentials.clone(), move |store| store.save(&saved)).await
            {
                // Keep the authorized session usable and report the failed credential upgrade.
                inner.warning = Some(error.message);
            }
        }
        Ok(result)
    }

    pub async fn connect(
        &self,
        server: String,
        username: String,
        password: String,
        allow_http: bool,
        mobile: bool,
    ) -> Result<ConnectionStatus, JellyfinError> {
        let base = server_url(&server, allow_http)?;
        if username.is_empty() || username.len() > 256 || password.len() > 4096 {
            return Err(JellyfinError::new(
                "invalid_query",
                "Enter your Jellyfin username and password.",
            ));
        }
        let device_id = self.device_id(None).await?;
        let generation = {
            let mut inner = self.connection.write().await;
            access(self.credentials.clone(), |store| store.clear()).await?;
            inner.warning = None;
            inner.generation += 1;
            if let Some(old) = inner.session.take() {
                old.cancel.cancel();
            }
            inner.generation
        };
        let client = http_client()?;
        let mut bytes = [0u8; 8];
        getrandom::fill(&mut bytes).map_err(|_| JellyfinError::unavailable())?;
        let namespace = hex::encode(bytes);
        let auth: Authentication = json(
            client
                .post(
                    base.join("Users/AuthenticateByName")
                        .map_err(|_| JellyfinError::invalid())?,
                )
                .header("Authorization", authorization(&device_id))
                .json(&serde_json::json!({"Username":username,"Pw":password})),
        )
        .await
        .map_err(|error| {
            if matches!(error.code, "expired" | "access_denied") {
                JellyfinError::new(
                    "invalid_credentials",
                    "Jellyfin did not accept that username or password.",
                )
            } else {
                error
            }
        })?;
        if !valid_id(&auth.user.id) || !valid_token(&auth.access_token) {
            return Err(JellyfinError::invalid());
        }
        let mut identity = AccountIdentity::from_server(
            auth.server_id.as_deref().or(auth.user.server_id.as_deref()),
            &base,
            &auth.user.id,
        );
        if let Some(catalog) = &self.catalog {
            catalog.ensure_initialized().await?;
        }
        identity.load_aliases(&self.aliases, None).await?;
        let cancel = CancellationToken::new();
        let session = Session {
            identity,
            base,
            user: auth.user.id,
            token: auth.access_token,
            namespace,
            client,
            web_access: mobile.then(|| cancel.child_token()),
            phone_access: None,
            cancel,
            device_id,
            desktop_streams: Default::default(),
            artwork: Arc::default(),
            catalog_access: Arc::default(),
        };
        let mut inner = self.connection.write().await;
        if inner.generation != generation {
            return Err(JellyfinError::disconnected());
        }
        let saved = session.saved_session()?;
        access(self.credentials.clone(), move |store| store.save(&saved)).await?;
        inner.session = Some(session);
        let status = inner.status();
        drop(inner);
        self.start_catalog_worker().await;
        Ok(status)
    }
    pub async fn disconnect(&self) -> Result<(), JellyfinError> {
        let session = {
            let mut inner = self.connection.write().await;
            // Do not claim sign-out while a saved token could still restore it.
            if let Err(error) = access(self.credentials.clone(), |store| store.clear()).await {
                inner.warning = Some(error.message);
                return Err(error);
            }
            inner.warning = None;
            inner.generation += 1;
            inner.session.take()
        };
        if let Some(s) = session {
            s.cancel.cancel();
            if let Ok(url) = s.url("Sessions/Logout") {
                let _ = s
                    .client
                    .post(url)
                    .header("Authorization", s.authorization_header())
                    .timeout(Duration::from_secs(5))
                    .send()
                    .await;
            }
        }
        Ok(())
    }
    async fn user_views(s: &Session) -> Result<Vec<View>, JellyfinError> {
        let views: Views = json(s.request("UserViews")?.query(&[
            ("UserId", s.user.as_str()),
            ("IncludeHidden", "false"),
            ("IncludeExternalContent", "false"),
        ]))
        .await?;
        Ok(views.items)
    }

    async fn music_views(s: &Session) -> Result<Vec<View>, JellyfinError> {
        Ok(Self::user_views(s)
            .await?
            .into_iter()
            .filter(|v| v.collection_type.as_deref() == Some("music") && valid_id(&v.id))
            .collect())
    }

    async fn music_roots(s: &Session) -> Result<Vec<String>, JellyfinError> {
        Ok(Self::music_views(s)
            .await?
            .into_iter()
            .map(|v| v.id)
            .collect())
    }

    pub async fn libraries(&self, mobile: bool) -> Result<Vec<MusicLibrary>, JellyfinError> {
        let s = self.session(mobile).await?;
        if self.catalog.is_some() {
            let libraries = self.catalog_libraries(&s, false).await?;
            return self.finish(&s, Ok(libraries.to_vec())).await;
        }
        let roots = self.finish(&s, Self::music_roots(&s).await).await?;
        if roots.is_empty() {
            return Ok(vec![]);
        }
        let items: Items = self
            .finish(
                &s,
                json(s.request("Items")?.query(&[
                    ("UserId", s.user.as_str()),
                    ("Ids", &roots.join(",")),
                    ("EnableImages", "false"),
                    ("EnableUserData", "false"),
                ]))
                .await,
            )
            .await?;
        Ok(items
            .items
            .into_iter()
            .filter(|i| roots.contains(&i.id))
            .map(|item| MusicLibrary {
                source_id: s.source_id(&item.id),
                id: item.id,
                name: item.name,
            })
            .collect())
    }
    async fn require_music_root(s: &Session, library: &str) -> Result<(), JellyfinError> {
        if !valid_id(library) {
            return Err(JellyfinError::new(
                "invalid_query",
                "Choose a music library.",
            ));
        }
        if !Self::music_roots(s)
            .await?
            .iter()
            .any(|root| root == library)
        {
            return Err(JellyfinError::access_denied());
        }
        Ok(())
    }

    fn library_request(
        s: &Session,
        library: &str,
        path: &str,
        item_types: &str,
    ) -> Result<reqwest::RequestBuilder, JellyfinError> {
        Ok(s.request(path)?.query(&[
            ("UserId", s.user.as_str()),
            ("ParentId", library),
            ("Recursive", "true"),
            ("IncludeItemTypes", item_types),
            ("EnableUserData", "false"),
        ]))
    }

    async fn media_item(
        s: &Session,
        library: &str,
        id: &str,
        item_types: &str,
        images: bool,
    ) -> Result<Item, JellyfinError> {
        Self::library_items_by_id::<Item>(s, &[library], vec![id], item_types, images)
            .await?
            .pop()
            .map(|(_, item)| item)
            .ok_or_else(JellyfinError::missing)
    }

    async fn exact_item_batch<T: LookupItem>(
        s: &Session,
        roots: &[&str],
        ids: Vec<String>,
        item_types: &str,
        images: bool,
    ) -> Result<Vec<T>, JellyfinError> {
        let (ids_query, limit) = (ids.join(","), ids.len().to_string());
        let mut request = primary_images(s.request("Items")?, images).query(&[
            ("UserId", s.user.as_str()),
            ("Recursive", "true"),
            ("IncludeItemTypes", item_types),
            ("EnableUserData", "false"),
            ("EnableTotalRecordCount", "false"),
            ("Fields", T::FIELDS),
            ("Ids", ids_query.as_str()),
            ("Limit", limit.as_str()),
        ]);
        if let [root] = roots {
            request = request.query(&[("ParentId", root)]);
        }
        let result: MediaItems<T> = json(request).await?;
        let mut seen = HashSet::with_capacity(result.items.len());
        if result.items.len() > ids.len()
            || result.items.iter().any(|row| {
                let item = row.item();
                !ids.contains(&item.id)
                    || !item_types.split(',').any(|kind| kind == item.kind)
                    || !seen.insert(item.id.as_str())
            })
        {
            return Err(JellyfinError::invalid());
        }
        Ok(result.items)
    }

    async fn library_for_parent(
        s: &Session,
        roots: &[&str],
        parent: &str,
    ) -> Result<Option<String>, JellyfinError> {
        if let Some(root) = roots.iter().copied().find(|root| *root == parent) {
            return Ok(Some(root.to_owned()));
        }
        let request = s
            .request(&format!("Items/{parent}/Ancestors"))?
            .query(&[("UserId", s.user.as_str())]);
        let ancestors: Vec<ItemId> = match json(request).await {
            Ok(items) => items,
            Err(error) if matches!(error.code, "item_missing" | "access_denied") => {
                return Ok(None)
            }
            Err(error) => return Err(error),
        };
        Ok(roots
            .iter()
            .copied()
            .find(|root| ancestors.iter().any(|item| item.id == *root))
            .map(str::to_owned))
    }

    async fn library_items_by_id<T: LookupItem>(
        s: &Session,
        roots: &[&str],
        mut ids: Vec<&str>,
        item_types: &str,
        images: bool,
    ) -> Result<Vec<(String, T)>, JellyfinError> {
        if roots.is_empty() || ids.is_empty() {
            return Ok(Vec::new());
        }
        ids.sort_unstable();
        ids.dedup();
        let batches: Vec<Vec<String>> = ids
            .chunks(MAX_TRACK_LOOKUP)
            .map(|batch| batch.iter().map(|id| (*id).to_owned()).collect())
            .collect();
        let resolve = async {
            let batches: Vec<Vec<T>> = stream::iter(batches)
                .map(|ids| Self::exact_item_batch(s, roots, ids, item_types, images))
                .buffer_unordered(MAX_CONCURRENT_LOOKUPS)
                .try_collect()
                .await?;
            let items: Vec<T> = batches.into_iter().flatten().collect();
            // Jellyfin's Ids query can bypass ParentId. Check the returned parent chain once
            // per distinct folder before exposing any catalog, artwork, or stream metadata.
            let parents: HashSet<_> = items
                .iter()
                .map(|item| item.item().parent_or_self_id().to_owned())
                .collect();
            let memberships: HashMap<_, _> = stream::iter(parents)
                .map(|parent| async move {
                    let root = Self::library_for_parent(s, roots, &parent).await?;
                    Ok::<_, JellyfinError>((parent, root))
                })
                .buffer_unordered(MAX_CONCURRENT_LOOKUPS)
                .try_collect()
                .await?;
            Ok(items
                .into_iter()
                .filter_map(|item| {
                    let root = memberships.get(item.item().parent_or_self_id())?.as_ref()?;
                    Some((root.clone(), item))
                })
                .collect())
        };
        tokio::select! {
            _ = s.cancel.cancelled() => Err(JellyfinError::disconnected()),
            result = resolve => result,
        }
    }

    fn query_item_type(query: &MusicQuery) -> Result<&'static str, JellyfinError> {
        let item_type = match query.kind.as_str() {
            "tracks" => "Audio",
            "albums" => "MusicAlbum",
            "artists" => "MusicArtist",
            _ => {
                return Err(JellyfinError::new(
                    "invalid_query",
                    "Choose songs, albums or artists.",
                ))
            }
        };
        if !valid_id(&query.library)
            || query.search.chars().count() > 256
            || query.limit == 0
            || query.limit > 100
            || query.offset > 1_000_000
            || (!query.album.is_empty() && !valid_id(&query.album))
            || (!query.artist.is_empty() && !valid_id(&query.artist))
        {
            return Err(JellyfinError::new(
                "invalid_query",
                "Invalid music-library query.",
            ));
        }
        Ok(item_type)
    }

    async fn query_session(
        s: &Session,
        query: &MusicQuery,
        desktop: bool,
        item_type: &str,
    ) -> Result<MusicPage, JellyfinError> {
        let query = MusicQuery {
            search: query
                .search
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" "),
            ..query.clone()
        };
        let result = if item_type != "MusicArtist"
            && !query.search.is_empty()
            && query.artist.is_empty()
            && query.album.is_empty()
        {
            Self::search_music_items(s, &query, desktop, item_type).await?
        } else {
            Self::browse_items(
                s,
                &query,
                desktop,
                item_type,
                ArtistFilter::Include(&query.artist),
            )
            .await?
        };
        Ok(MusicPage {
            items: result
                .items
                .into_iter()
                .map(|item| music_item(s, &query.library, &query.kind, item))
                .collect(),
            total: result.total_record_count,
            revision: None,
            indexing: false,
        })
    }

    async fn search_music_items(
        s: &Session,
        query: &MusicQuery,
        desktop: bool,
        item_type: &str,
    ) -> Result<Items, JellyfinError> {
        let artist_query = MusicQuery {
            offset: 0,
            limit: MAX_SEARCH_ARTISTS,
            ..query.clone()
        };
        let matches = Self::browse_items(
            s,
            &artist_query,
            false,
            "MusicArtist",
            ArtistFilter::Include(&query.artist),
        )
        .await?;
        let artist_ids = matches
            .items
            .into_iter()
            .map(|artist| artist.id)
            .collect::<Vec<_>>()
            .join(",");
        if artist_ids.is_empty() {
            return Self::browse_items(
                s,
                query,
                desktop,
                item_type,
                ArtistFilter::Include(&query.artist),
            )
            .await;
        }

        // The credit filter and its inverse partition the results, including titles that
        // also match the artist name. Each partition can seek independently by offset.
        let by_credit = MusicQuery {
            search: String::new(),
            ..query.clone()
        };
        let credit_page = Self::browse_items(
            s,
            &by_credit,
            desktop,
            item_type,
            ArtistFilter::Include(&artist_ids),
        );
        let (mut credits, titles) = if query.offset == 0 {
            tokio::try_join!(
                credit_page,
                Self::browse_items(
                    s,
                    query,
                    desktop,
                    item_type,
                    ArtistFilter::Exclude(&artist_ids)
                )
            )?
        } else {
            let credits = credit_page.await?;
            let title_query = MusicQuery {
                offset: u64::from(query.offset).saturating_sub(credits.total_record_count) as u32,
                limit: (query.limit - credits.items.len() as u32).max(1),
                ..query.clone()
            };
            let titles = Self::browse_items(
                s,
                &title_query,
                desktop,
                item_type,
                ArtistFilter::Exclude(&artist_ids),
            )
            .await?;
            (credits, titles)
        };
        let remaining = query.limit as usize - credits.items.len();
        credits
            .items
            .extend(titles.items.into_iter().take(remaining));
        credits.total_record_count = credits
            .total_record_count
            .saturating_add(titles.total_record_count);
        Ok(credits)
    }

    async fn browse_items(
        s: &Session,
        query: &MusicQuery,
        desktop: bool,
        item_type: &str,
        artists: ArtistFilter<'_>,
    ) -> Result<Items, JellyfinError> {
        let (path, item_types) = if item_type == "MusicArtist" {
            ("Artists", "Audio")
        } else {
            ("Items", item_type)
        };
        let mut request = primary_images(
            Self::library_request(s, &query.library, path, item_types)?,
            desktop && item_type == "MusicAlbum",
        )
        .query(&[
            ("SearchTerm", query.search.as_str()),
            (
                "SortBy",
                if query.album.is_empty() {
                    "SortName"
                } else {
                    "ParentIndexNumber,IndexNumber,SortName"
                },
            ),
            (
                "SortOrder",
                if query.descending && query.album.is_empty() {
                    "Descending"
                } else {
                    "Ascending"
                },
            ),
        ])
        .query(&[("StartIndex", query.offset), ("Limit", query.limit)]);
        if !query.album.is_empty() {
            request = request.query(&[("AlbumIds", &query.album)]);
        }
        request = match artists {
            ArtistFilter::Include("") => request,
            ArtistFilter::Include(ids) => request.query(&[("ArtistIds", ids)]),
            ArtistFilter::Exclude(ids) => request.query(&[("ExcludeArtistIds", ids)]),
        };
        let result: Items = json(request).await?;
        // Fail closed on a server ignoring the requested type instead of hiding mixed data in UI.
        if result.items.len() > query.limit as usize
            || result
                .items
                .iter()
                .any(|i| i.kind != item_type || !valid_id(&i.id))
        {
            return Err(JellyfinError::invalid());
        }
        Ok(result)
    }

    pub async fn query(&self, query: MusicQuery, mobile: bool) -> Result<MusicPage, JellyfinError> {
        let s = self.session(mobile).await?;
        self.query_catalog(&s, &query, false).await
    }

    async fn desktop_query(
        &self,
        query: MusicQuery,
        artwork_url: impl Fn(&str, Option<&str>) -> String,
    ) -> Result<MusicPage, JellyfinError> {
        let s = self.session(false).await?;
        let mut page = self.query_catalog(&s, &query, true).await?;
        Self::set_artwork(&s, &mut page.items, page.revision.is_none(), artwork_url).await;
        Ok(page)
    }

    async fn set_artwork(
        s: &Session,
        items: &mut [MusicItem],
        live: bool,
        artwork_url: impl Fn(&str, Option<&str>) -> String,
    ) {
        let mut artwork = s.artwork.lock().await;
        for item in items {
            if item.kind == "tracks" {
                item.artwork = Some(artwork_url(&item.id, None));
            } else if item.kind == "albums" {
                let tag = item
                    .image_tags
                    .as_ref()
                    .and_then(|tags| tags.primary.as_deref());
                // Older servers may omit ImageTags. A supplied empty map confirms there is no cover.
                if item.image_tags.is_some() && tag.is_none_or(str::is_empty) {
                    continue;
                }
                let tag = tag.filter(|tag| valid_id(tag));
                if live {
                    artwork.grant_album(CoverKey {
                        item: item.id.clone(),
                        version: tag.map(str::to_owned),
                    });
                }
                item.artwork = Some(artwork_url(&item.id, tag));
            }
        }
    }

    async fn desktop_tracks(
        &self,
        track_ids: &[String],
        artwork_url: impl Fn(&str, Option<&str>) -> String,
    ) -> Result<Vec<MusicItem>, JellyfinError> {
        let mut tracks = self.tracks_for_player(track_ids, false).await?;
        for track in &mut tracks {
            track.artwork = Some(artwork_url(&track.id, None));
        }
        Ok(tracks)
    }

    pub(crate) async fn mobile_track(&self, id: String) -> Result<MusicItem, JellyfinError> {
        self.tracks_for_player(&[id], true)
            .await?
            .pop()
            .ok_or_else(JellyfinError::missing)
    }

    async fn tracks_for_player(
        &self,
        track_ids: &[String],
        mobile: bool,
    ) -> Result<Vec<MusicItem>, JellyfinError> {
        if track_ids.len() > MAX_TRACK_LOOKUP {
            return Err(JellyfinError::new(
                "invalid_query",
                "Too many tracks to resolve.",
            ));
        }
        let Some(first) = track_ids.first() else {
            return Ok(Vec::new());
        };
        let session = self.session(mobile).await?;
        let (library, _) = session.parse_identity(first)?;
        self.finish(&session, Self::require_music_root(&session, library).await)
            .await?;
        let tracks = self
            .tracks_in_music_root(&session, library, track_ids)
            .await?;
        self.finish(&session, Ok(tracks)).await
    }

    pub(crate) async fn retain_connected_playlist_sources(&self, sources: &mut Vec<String>) {
        if sources.is_empty() {
            return;
        }
        let Some(session) = self
            .connection
            .read()
            .await
            .session
            .clone()
            .filter(|session| !session.cancel.is_cancelled())
        else {
            sources.clear();
            return;
        };
        let roots = self.catalog_libraries(&session, false).await;
        sources.retain(|source| {
            roots
                .as_ref()
                .is_ok_and(|roots| roots.iter().any(|r| &r.source_id == source))
        });
    }

    pub(crate) async fn favorite_track_id(&self, id: &str) -> Result<String, JellyfinError> {
        let session = self.session(false).await?;
        let (root, item) = session.parse_identity(id)?;
        if !matches!(session.identity, AccountIdentity::Verified(_)) {
            return Err(JellyfinError::new(
                "unverified_account",
                "Reconnect to a verifiable Jellyfin account to rate this track.",
            ));
        }
        Ok(session.identity(root, item))
    }

    pub(crate) async fn playlist_tracks(
        &self,
        track_ids: &[String],
    ) -> Result<HashMap<String, (String, MusicItem)>, JellyfinError> {
        if track_ids.is_empty() {
            return Ok(HashMap::new());
        }
        let session = self.session(false).await?;
        let mut groups = std::collections::BTreeMap::<&str, Vec<String>>::new();
        for id in track_ids {
            let (root, _) = session.parse_identity(id)?;
            groups.entry(root).or_default().push(id.clone());
        }
        let roots = self
            .finish(&session, Self::music_roots(&session).await)
            .await?;
        let mut tracks = HashMap::with_capacity(track_ids.len());
        for (root, ids) in groups {
            if !roots.iter().any(|allowed| allowed == root) {
                return Err(JellyfinError::access_denied());
            }
            let source_id = session.source_id(root);
            for track in self.tracks_in_music_root(&session, root, &ids).await? {
                tracks.insert(track.id.clone(), (source_id.clone(), track));
            }
        }
        self.finish(&session, Ok(tracks)).await
    }

    async fn tracks_in_music_root(
        &self,
        session: &Session,
        library: &str,
        track_ids: &[String],
    ) -> Result<Vec<MusicItem>, JellyfinError> {
        let mut requested = Vec::with_capacity(track_ids.len());
        let mut ids = Vec::with_capacity(track_ids.len());
        for track_id in track_ids {
            let (root, item) = session.parse_identity(track_id)?;
            if root != library {
                return Err(JellyfinError::new(
                    "invalid_query",
                    "Resolve tracks from one music library at a time.",
                ));
            }
            requested.push((track_id, item));
            ids.push(item);
        }
        let items = self
            .finish(
                session,
                Self::library_items_by_id::<Item>(session, &[library], ids, "Audio", false).await,
            )
            .await?;
        let found: HashMap<_, _> = items
            .into_iter()
            .map(|(root, item)| (item.id.clone(), music_item(session, &root, "tracks", item)))
            .collect();
        Ok(requested
            .into_iter()
            .filter_map(|(track_id, item)| {
                let mut track = found.get(item)?.clone();
                track.id.clone_from(track_id);
                Some(track)
            })
            .collect())
    }

    async fn collection(
        &self,
        id: &str,
        kind: &str,
        artwork_url: impl Fn(&str, Option<&str>) -> String,
    ) -> Result<MusicItem, JellyfinError> {
        let s = self.session(false).await?;
        let (library, item_id) = s.parse_identity(id)?;
        let catalog_kind = match kind {
            "album" => "albums",
            "artist" => "artists",
            _ => {
                return Err(JellyfinError::new(
                    "invalid_query",
                    "Choose an album or artist.",
                ))
            }
        };
        if let Some(catalog) = &self.catalog {
            self.authorize_catalog(&s, library).await?;
            let source = s.source_id(library);
            let canonical = s.identity(library, item_id);
            let result = catalog.item(&source, &canonical, catalog_kind).await;
            if let Some(mut item) = self.finish(&s, result).await? {
                Self::require_catalog_lease(&s, library).await?;
                Self::set_artwork(&s, std::slice::from_mut(&mut item), false, artwork_url).await;
                return Ok(item);
            }
        }
        self.finish(&s, Self::require_music_root(&s, library).await)
            .await?;
        let result = if kind == "album" {
            Self::media_item(&s, library, item_id, "MusicAlbum", true).await
        } else {
            Self::artist_collection(&s, library, item_id).await
        }
        .map(|item| music_item(&s, library, catalog_kind, item));
        let mut item = self.finish(&s, result).await?;
        Self::set_artwork(&s, std::slice::from_mut(&mut item), true, artwork_url).await;
        Ok(item)
    }

    async fn artist_collection(
        s: &Session,
        library: &str,
        id: &str,
    ) -> Result<Item, JellyfinError> {
        // Artist records can be virtual. Resolve the name from an exact credit in this music root.
        for field in ["ArtistIds", "AlbumArtistIds"] {
            let activity: MediaItems = json(
                primary_images(
                    Self::library_request(s, library, "Items", "Audio,MusicAlbum")?,
                    false,
                )
                .query(&[
                    (field, id),
                    ("Limit", "1"),
                    ("EnableTotalRecordCount", "false"),
                ]),
            )
            .await?;
            if activity.items.len() > 1
                || activity.items.iter().any(|item| {
                    !matches!(item.kind.as_str(), "Audio" | "MusicAlbum") || !valid_id(&item.id)
                })
            {
                return Err(JellyfinError::invalid());
            }
            if let Some(artist) = activity
                .items
                .iter()
                .flat_map(|item| {
                    item.artist_items
                        .iter()
                        .chain(item.album_artists.iter())
                        .flatten()
                })
                .find(|artist| artist.id == id && !artist.name.trim().is_empty())
            {
                return Ok(Item {
                    id: id.to_owned(),
                    kind: "MusicArtist".into(),
                    name: artist.name.clone(),
                    ..Item::default()
                });
            }
        }
        Err(JellyfinError::new(
            "collection_unavailable",
            "This artist is not available in that music library.",
        ))
    }

    pub(crate) async fn desktop_artwork(
        &self,
        id: &str,
        version: Option<&str>,
    ) -> Result<Response, JellyfinError> {
        let s = self.session(false).await?;
        let (library, item_id) = s.parse_identity(id)?;
        if version.is_some_and(|tag| !valid_id(tag)) {
            return Err(JellyfinError::invalid());
        }
        if self.catalog.is_some() {
            self.authorize_catalog(&s, library).await?;
        }
        let key = CoverKey {
            item: id.to_owned(),
            version: version.map(str::to_owned),
        };
        let granted = {
            let mut artwork = s.artwork.lock().await;
            if let Some(cover) = artwork.get(&key) {
                return Ok(cover.response());
            }
            artwork.permits_album(&key)
        };
        let headers = HeaderMap::new();
        let response = if granted || version.is_some() {
            if let Some(tag) = version.filter(|_| !granted) {
                // A stale list can outlive its artwork grant. Validate the current album tag
                // before putting any bytes under that version's cache key.
                self.finish(&s, Self::require_music_root(&s, library).await)
                    .await?;
                let album = self
                    .finish(
                        &s,
                        Self::media_item(&s, library, item_id, "MusicAlbum", true).await,
                    )
                    .await?;
                if album.image_tags.and_then(|tags| tags.primary).as_deref() != Some(tag) {
                    return Err(JellyfinError::missing());
                }
            }
            self.fetch_media(&s, Self::cover_request(&s, item_id, version)?, &headers)
                .await?
        } else {
            self.media_for_session(&s, id, MediaRequest::Artwork, &headers)
                .await?
        };
        let content_type = response
            .headers()
            .get("content-type")
            .filter(|value| {
                value.to_str().is_ok_and(|value| {
                    value.starts_with("image/") && !value.starts_with("image/svg")
                })
            })
            .cloned()
            .ok_or_else(JellyfinError::invalid)?;
        if response.status() != StatusCode::OK
            || response
                .headers()
                .get("content-length")
                .and_then(|length| length.to_str().ok())
                .and_then(|length| length.parse::<usize>().ok())
                .is_some_and(|length| length > MAX_COVER_BYTES)
        {
            return Ok(response);
        }
        let bytes = to_bytes(response.into_body(), MAX_COVER_BYTES)
            .await
            .map_err(|_| JellyfinError::unavailable())?;
        self.finish(&s, Ok(())).await?;
        if bytes.is_empty() {
            return Err(JellyfinError::invalid());
        }
        let cover = Cover::new(content_type, bytes);
        s.artwork.lock().await.insert(key, cover.clone());
        Ok(cover.response())
    }

    fn cover_request(
        s: &Session,
        item: &str,
        tag: Option<&str>,
    ) -> Result<reqwest::RequestBuilder, JellyfinError> {
        let request = s
            .request(&format!("Items/{item}/Images/Primary"))?
            .query(&[("MaxWidth", "600"), ("MaxHeight", "600")]);
        Ok(if let Some(tag) = tag {
            request.query(&[("Tag", tag)])
        } else {
            request
        })
    }
    pub async fn media(
        &self,
        id: &str,
        artwork: bool,
        headers: &HeaderMap,
        mobile: bool,
    ) -> Result<Response, JellyfinError> {
        let s = self.session(mobile).await?;
        let media = if artwork {
            MediaRequest::Artwork
        } else {
            MediaRequest::Audio(DesktopAudioRequest::default())
        };
        self.media_for_session(&s, id, media, headers).await
    }

    pub(crate) async fn desktop_audio(
        &self,
        id: &str,
        request: DesktopAudioRequest,
        headers: &HeaderMap,
    ) -> Result<Response, JellyfinError> {
        if request.stream_id.as_deref().is_some_and(|id| {
            id.is_empty()
                || id.len() > 48
                || !id
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        }) {
            return Err(JellyfinError::invalid());
        }
        let session = self.session(false).await?;
        let response = self
            .media_for_session(&session, id, MediaRequest::Audio(request), headers)
            .await?;
        audio_resume_response(response, headers)
    }

    async fn media_for_session(
        &self,
        s: &Session,
        id: &str,
        media: MediaRequest,
        headers: &HeaderMap,
    ) -> Result<Response, JellyfinError> {
        let (library, item_id) = s.parse_identity(id)?;
        self.finish(s, Self::require_music_root(s, library).await)
            .await?;
        let item_types = match media {
            MediaRequest::Artwork => "Audio,MusicAlbum",
            MediaRequest::Audio(_) => "Audio",
        };
        let item = self
            .finish(
                s,
                Self::media_item(s, library, item_id, item_types, false).await,
            )
            .await?;
        match media {
            MediaRequest::Artwork => {
                let image_item = if let Some(album) = item
                    .album_id
                    .as_deref()
                    .filter(|album| item.kind == "Audio" && valid_id(album))
                {
                    self.finish(
                        s,
                        Self::media_item(s, library, album, "MusicAlbum", false).await,
                    )
                    .await?;
                    album
                } else {
                    item_id
                };
                self.fetch_media(s, Self::cover_request(s, image_item, None)?, headers)
                    .await
            }
            MediaRequest::Audio(audio) => {
                let direct = audio.start_ms.is_none() && item.streams_original_audio();
                let desktop = audio.stream_id.is_some();
                let response = self.audio_stream(s, &item, headers, direct, audio).await?;
                if desktop && response.status().is_success() {
                    s.desktop_streams.remember(reporting::Stream {
                        id: id.to_owned(),
                        direct,
                        metadata: Arc::new(music_item(s, library, "tracks", item)),
                    });
                }
                Ok(response)
            }
        }
    }

    async fn audio_stream(
        &self,
        s: &Session,
        item: &Item,
        headers: &HeaderMap,
        direct: bool,
        DesktopAudioRequest {
            start_ms,
            stream_id,
        }: DesktopAudioRequest,
    ) -> Result<Response, JellyfinError> {
        let item_id = &item.id;
        let stream = if direct { "stream" } else { "stream.mp3" };
        let mut request = s.request(&format!("Audio/{item_id}/{stream}"))?.query(&[
            ("UserId", s.user.as_str()),
            ("AudioCodec", "mp3"),
            ("AudioBitRate", "320000"),
            ("Static", if direct { "true" } else { "false" }),
        ]);
        if let Some(start_ms) = start_ms {
            let duration_ms = item
                .run_time_ticks
                .map(|ticks| ticks / 10_000)
                .filter(|duration| start_ms < *duration)
                .ok_or_else(|| {
                    JellyfinError::new("invalid_query", "That position is outside this track.")
                })?;
            // Jellyfin's encoder always leaves a five-second tail for the muxer.
            let tail_start = duration_ms.saturating_sub(TRANSCODE_TAIL_MS);
            let buffered = start_ms >= tail_start;
            let ticks = start_ms.min(tail_start) * 10_000;
            // Jellyfin keys the transcode by playback session rather than by seek time.
            let play_session = match stream_id {
                Some(id) => format!("jukebox-{id}-{ticks}"),
                None => format!("jukebox-seek-{ticks}"),
            };
            request = request.query(&[
                ("StartTimeTicks", ticks.to_string().as_str()),
                ("PlaySessionId", play_session.as_str()),
                ("EnableAutoStreamCopy", "false"),
            ]);
            // Ranges in the new encoding are resolved here when the tail is buffered.
            let response = self.fetch_media(s, request, &HeaderMap::new()).await?;
            if !buffered {
                return Ok(response);
            }
            let body = to_bytes(response.into_body(), MAX_TRANSCODE_TAIL_BYTES)
                .await
                .map_err(|_| JellyfinError::unavailable())?;
            if body.is_empty() || s.cancel.is_cancelled() {
                return Err(JellyfinError::unavailable());
            }
            return Ok(crate::remote_access::stream_buffer(
                body,
                "audio/mpeg",
                headers.get("range"),
            )
            .unwrap_or_else(IntoResponse::into_response));
        }
        if !direct {
            if let Some(id) = stream_id {
                request = request.query(&[("PlaySessionId", format!("jukebox-{id}"))]);
            }
        }
        self.fetch_media(s, request, headers).await
    }

    async fn fetch_media(
        &self,
        s: &Session,
        request: reqwest::RequestBuilder,
        headers: &HeaderMap,
    ) -> Result<Response, JellyfinError> {
        // Byte ranges and the player's length checks refer to the original representation.
        let mut request = request.header("Accept-Encoding", "identity");
        if let Some(range) = headers.get("range") {
            request = request.header("Range", range);
        }
        let upstream = self.finish(s, checked(request.send().await).await).await?;
        let mut response = Response::builder()
            .status(upstream.status())
            .header("Cache-Control", "no-store")
            .header("X-Content-Type-Options", "nosniff");
        for key in [
            "content-type",
            "content-length",
            "content-range",
            "accept-ranges",
        ] {
            if let Some(value) = upstream.headers().get(key) {
                response = response.header(key, value);
            }
        }
        response
            .body(Body::from_stream(
                upstream
                    .bytes_stream()
                    .take_until(s.cancel.clone().cancelled_owned()),
            ))
            .map_err(|_| JellyfinError::unavailable())
    }
}

// A progressive encoder can answer a reconnect with the beginning of the song.
// Let the player recover by timestamp instead of feeding those bytes to the decoder.
fn audio_resume_response(
    response: Response,
    headers: &HeaderMap,
) -> Result<Response, JellyfinError> {
    if !response.status().is_success() {
        return Ok(response);
    }
    let Some((start, suffix)) = headers
        .get("range")
        .and_then(|value| value.to_str().ok())
        .and_then(|range| range.strip_prefix("bytes="))
        .and_then(|range| range.split_once('-'))
    else {
        return Ok(response);
    };
    let start = start.parse::<u64>().ok();
    if start == Some(0) {
        return Ok(response);
    }
    let range = response
        .headers()
        .get("content-range")
        .and_then(|value| value.to_str().ok())
        .and_then(|range| range.strip_prefix("bytes "))
        .and_then(|range| range.split_once('/'));
    let matches = range.is_some_and(|(interval, total)| {
        let Some((first, last)) = interval.split_once('-') else {
            return false;
        };
        let Ok(first) = first.parse::<u64>() else {
            return false;
        };
        if let Some(start) = start {
            return first == start;
        }
        match (
            suffix.parse::<u64>(),
            total.parse::<u64>(),
            last.parse::<u64>(),
        ) {
            (Ok(length), Ok(total), Ok(last)) => {
                length > 0
                    && total.checked_sub(1) == Some(last)
                    && first == total.saturating_sub(length)
            }
            _ => false,
        }
    });
    if response.status() == StatusCode::PARTIAL_CONTENT && matches {
        Ok(response)
    } else {
        Err(JellyfinError::unavailable())
    }
}

#[tauri::command]
pub async fn jellyfin_connect(
    state: tauri::State<'_, JellyfinState>,
    server: String,
    username: String,
    password: String,
    allow_http: bool,
    mobile: bool,
) -> Result<ConnectionStatus, JellyfinError> {
    state
        .connect(server, username, password, allow_http, mobile)
        .await
}
#[tauri::command]
pub async fn jellyfin_set_sharing(
    state: tauri::State<'_, JellyfinState>,
    generation: u64,
    target: SharingTarget,
    enabled: bool,
) -> Result<ConnectionStatus, JellyfinError> {
    state.set_sharing(generation, target, enabled).await
}

#[tauri::command]
pub async fn jellyfin_disconnect(
    state: tauri::State<'_, JellyfinState>,
) -> Result<(), JellyfinError> {
    state.disconnect().await
}
#[tauri::command]
pub async fn jellyfin_status(
    state: tauri::State<'_, JellyfinState>,
    probe: Option<bool>,
) -> Result<ConnectionStatus, JellyfinError> {
    if probe == Some(true) {
        state.check_connection().await?;
    }
    Ok(state.status().await)
}
#[tauri::command]
pub async fn jellyfin_libraries(
    state: tauri::State<'_, JellyfinState>,
) -> Result<Vec<MusicLibrary>, JellyfinError> {
    state.libraries(false).await
}

#[tauri::command]
pub async fn jellyfin_catalog_status(
    state: tauri::State<'_, JellyfinState>,
) -> Result<catalog_sync::CatalogStatus, JellyfinError> {
    state.catalog_status().await
}

#[tauri::command]
pub async fn jellyfin_refresh_catalog(
    state: tauri::State<'_, JellyfinState>,
) -> Result<catalog_sync::CatalogStatus, JellyfinError> {
    state.refresh_catalog().await
}

#[tauri::command]
pub async fn jellyfin_query(
    state: tauri::State<'_, JellyfinState>,
    assets: tauri::State<'_, crate::playback_assets::PlaybackAssetServer>,
    query: MusicQuery,
) -> Result<MusicPage, JellyfinError> {
    state
        .desktop_query(query, |id, tag| assets.artwork_url(id, tag))
        .await
}

#[tauri::command]
pub async fn jellyfin_resolve_tracks(
    state: tauri::State<'_, JellyfinState>,
    assets: tauri::State<'_, crate::playback_assets::PlaybackAssetServer>,
    track_ids: Vec<String>,
) -> Result<Vec<MusicItem>, JellyfinError> {
    state
        .desktop_tracks(&track_ids, |id, tag| assets.artwork_url(id, tag))
        .await
}

#[tauri::command]
pub async fn jellyfin_collection(
    state: tauri::State<'_, JellyfinState>,
    assets: tauri::State<'_, crate::playback_assets::PlaybackAssetServer>,
    id: String,
    kind: String,
) -> Result<MusicItem, JellyfinError> {
    state
        .collection(&id, &kind, |id, tag| assets.artwork_url(id, tag))
        .await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn validates_server_without_credentials_or_redirect_targets() {
        assert_eq!(
            server_url("https://music.example.test/jellyfin", false)
                .unwrap()
                .as_str(),
            "https://music.example.test/jellyfin/"
        );
        for url in [
            "file:///private",
            "https://name:secret@music.example.test",
            "https://music.example.test/?api_key=secret",
            "http://music.example.test",
        ] {
            assert!(server_url(url, false).is_err());
        }
        assert!(server_url("http://music.example.test", true).is_ok());
    }
    #[test]
    fn drops_nonmusic_library_metadata() {
        let views: Views = serde_json::from_value(serde_json::json!({"Items":[{"Id":"a1","CollectionType":"music"},{"Id":"b1","CollectionType":"books","Name":{"not":"deserialized"},"Path":{"not":"deserialized"}},{"Id":"c1","CollectionType":"movies"}]})).unwrap();
        assert_eq!(
            views
                .items
                .into_iter()
                .filter(|v| v.collection_type.as_deref() == Some("music"))
                .map(|v| v.id)
                .collect::<Vec<_>>(),
            vec!["a1"]
        );
    }
    #[test]
    fn disconnected_state_cannot_query_or_stream() {
        tauri::async_runtime::block_on(async {
            let state = JellyfinState::default();
            assert!(!state.status().await.connected);
            assert_eq!(
                state.libraries(false).await.err().unwrap().code,
                "disconnected"
            );
            state.disconnect().await.unwrap();
            assert_eq!(
                state
                    .media("jf_aa_bb_cc", false, &HeaderMap::new(), true)
                    .await
                    .err()
                    .unwrap()
                    .code,
                "disconnected"
            );
        });
    }
}

#[cfg(test)]
#[path = "jellyfin_tests.rs"]
pub(crate) mod integration_tests;

#[cfg(test)]
#[path = "jellyfin_playlist_tests.rs"]
mod playlist_tests;
