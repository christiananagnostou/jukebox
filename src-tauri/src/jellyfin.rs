//! Music-only Jellyfin boundary. Credentials never leave Rust or enter the local catalog.
use axum::{
    body::{to_bytes, Body},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use futures_util::StreamExt;
use reqwest::{Client, Url};
use serde::{Deserialize, Serialize};
use std::{future::Future, sync::Arc, time::Duration};
use tokio::sync::{Mutex, RwLock};
use tokio_util::sync::CancellationToken;

const AUTH: &str = "MediaBrowser Client=\"Jukebox\", Device=\"Jukebox\", DeviceId=\"jukebox-music\", Version=\"0.1.0\"";
const MAX_JSON: usize = 2 * 1024 * 1024;

#[path = "jellyfin_artwork.rs"]
mod artwork;
#[path = "jellyfin_credentials.rs"]
mod credentials;
use artwork::{ArtworkCache, Cover, CoverKey, MAX_COVER_BYTES};
#[cfg(test)]
use credentials::MemoryCredentials;
use credentials::{access, CredentialStore, OsCredentials};

#[derive(Clone)]
pub struct JellyfinState(Arc<RwLock<Connection>>, Arc<dyn CredentialStore>);
#[cfg(test)]
impl Default for JellyfinState {
    fn default() -> Self {
        Self(Arc::default(), Arc::new(MemoryCredentials::default()))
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
    mobile: bool,
    client: Client,
    cancel: CancellationToken,
    authorization: String,
    artwork: Arc<Mutex<ArtworkCache>>,
}

#[derive(Clone, Debug, Serialize)]
pub struct JellyfinError {
    pub code: &'static str,
    pub message: &'static str,
}
impl JellyfinError {
    fn new(code: &'static str, message: &'static str) -> Self {
        Self { code, message }
    }
    fn disconnected() -> Self {
        Self::new(
            "disconnected",
            "Connect your Jellyfin account in Library settings.",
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
    pub warning: Option<&'static str>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct SavedSession {
    base: String,
    token: String,
    user: String,
    namespace: String,
    mobile: bool,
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
}
#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct User {
    id: String,
}
// Intentionally do not deserialize names, paths, images or other metadata for nonmusic roots.
#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct View {
    id: String,
    collection_type: Option<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct Views {
    items: Vec<View>,
}
#[derive(Clone, Serialize)]
pub struct MusicLibrary {
    pub id: String,
    pub name: String,
}
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MusicQuery {
    pub library: String,
    pub kind: String,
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
    artists: Vec<MusicArtistCredit>,
    #[serde(skip_serializing_if = "Option::is_none")]
    album_id: Option<String>,
    pub duration: String,
    pub track_number: u32,
    pub codec: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    year: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    artwork: Option<String>,
    #[serde(skip)]
    image_tags: Option<ImageTags>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
struct MusicArtistCredit {
    id: String,
    name: String,
}
#[derive(Serialize)]
pub struct MusicPage {
    pub items: Vec<MusicItem>,
    pub total: u64,
}
#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct Items {
    items: Vec<Item>,
    total_record_count: u64,
}
#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct MediaItems {
    items: Vec<Item>,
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
    container: Option<String>,
    album_id: Option<String>,
    production_year: Option<u32>,
    image_tags: Option<ImageTags>,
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
fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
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
    .unwrap_or_default();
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
        year: item.production_year.filter(|year| *year > 0 && is_album),
        artwork: None,
        image_tags: item.image_tags,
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
        format!("{}, Token=\"{}\"", self.authorization, self.token)
    }
    fn url(&self, path: &str) -> Result<Url, JellyfinError> {
        self.base.join(path).map_err(|_| JellyfinError::invalid())
    }
    fn request(&self, path: &str) -> Result<reqwest::RequestBuilder, JellyfinError> {
        Ok(self
            .client
            .get(self.url(path)?)
            .header("Authorization", self.authorization_header()))
    }
    fn identity(&self, library: &str, item: &str) -> String {
        format!("jf_{}_{}_{}", self.namespace, library, item)
    }
    fn parse_identity<'a>(&self, id: &'a str) -> Result<(&'a str, &'a str), JellyfinError> {
        let parts: Vec<_> = id.split('_').collect();
        if parts.len() != 4
            || parts[0] != "jf"
            || parts[1] != self.namespace
            || !valid_id(parts[2])
            || !valid_id(parts[3])
        {
            return Err(JellyfinError::disconnected());
        }
        Ok((parts[2], parts[3]))
    }
}
async fn checked(
    response: Result<reqwest::Response, reqwest::Error>,
) -> Result<reqwest::Response, JellyfinError> {
    let response = response.map_err(|_| JellyfinError::unavailable())?;
    match response.status() {
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => Err(JellyfinError::new(
            "expired",
            "Your Jellyfin session expired or access changed. Sign in again.",
        )),
        status if status.is_success() => Ok(response),
        _ => Err(JellyfinError::unavailable()),
    }
}
async fn json<T: serde::de::DeserializeOwned>(
    request: reqwest::RequestBuilder,
) -> Result<T, JellyfinError> {
    let mut response = checked(request.timeout(Duration::from_secs(20)).send().await).await?;
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| JellyfinError::unavailable())?
    {
        if bytes.len() + chunk.len() > MAX_JSON {
            return Err(JellyfinError::invalid());
        }
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes).map_err(|_| JellyfinError::invalid())
}

impl JellyfinState {
    pub fn persistent(app_identifier: &str) -> Self {
        Self(
            Arc::default(),
            Arc::new(OsCredentials(format!("{app_identifier}.jellyfin"))),
        )
    }

    pub fn restore(&self) -> impl Future<Output = Result<(), JellyfinError>> + Send + 'static {
        // Claim startup before scheduling the lookup. Jellyfin commands then observe its result
        // instead of racing the empty initial connection.
        let connection = self.0.clone().try_write_owned();
        let credentials = self.1.clone();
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
                    || saved.namespace.len() != 16
                    || !saved
                        .namespace
                        .bytes()
                        .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
                {
                    return Err(JellyfinError::invalid());
                }
                let authorization =
                    AUTH.replace("jukebox-music", &format!("jukebox-{}", saved.namespace));
                Ok(Some(Session {
                    base,
                    token: saved.token,
                    user: saved.user,
                    namespace: saved.namespace,
                    mobile: saved.mobile,
                    client: http_client()?,
                    cancel: CancellationToken::new(),
                    authorization,
                    artwork: Arc::default(),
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
        let mut inner = self.0.write().await;
        if inner
            .session
            .as_ref()
            .is_none_or(|current| current.namespace != session.namespace)
        {
            return Err(JellyfinError::disconnected());
        }
        if result.as_ref().is_err_and(|error| error.code == "expired") {
            session.cancel.cancel();
            inner.session = None;
            inner.warning = access(self.1.clone(), |store| store.clear())
                .await
                .err()
                .map(|error| error.message);
        }
        result
    }
    pub async fn status(&self) -> ConnectionStatus {
        let inner = self.0.read().await;
        ConnectionStatus {
            connected: inner.session.is_some(),
            mobile_enabled: inner.session.as_ref().is_some_and(|s| s.mobile),
            warning: inner.warning,
        }
    }
    async fn session(&self, mobile: bool) -> Result<Session, JellyfinError> {
        self.0
            .read()
            .await
            .session
            .as_ref()
            .filter(|s| !mobile || s.mobile)
            .cloned()
            .ok_or_else(JellyfinError::disconnected)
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
        let generation = {
            let mut inner = self.0.write().await;
            access(self.1.clone(), |store| store.clear()).await?;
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
        let namespace = bytes.iter().map(|b| format!("{b:02x}")).collect::<String>();
        let authorization = AUTH.replace("jukebox-music", &format!("jukebox-{namespace}"));
        let auth: Authentication = json(
            client
                .post(
                    base.join("Users/AuthenticateByName")
                        .map_err(|_| JellyfinError::invalid())?,
                )
                .header("Authorization", &authorization)
                .json(&serde_json::json!({"Username":username,"Pw":password})),
        )
        .await
        .map_err(|error| {
            if error.code == "expired" {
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
        let session = Session {
            base,
            user: auth.user.id,
            token: auth.access_token,
            namespace,
            client,
            mobile,
            cancel: CancellationToken::new(),
            authorization,
            artwork: Arc::default(),
        };
        let mut inner = self.0.write().await;
        if inner.generation != generation {
            return Err(JellyfinError::disconnected());
        }
        let saved = serde_json::to_string(&SavedSession {
            base: session.base.to_string(),
            token: session.token.clone(),
            user: session.user.clone(),
            namespace: session.namespace.clone(),
            mobile: session.mobile,
            allow_http: session.base.scheme() == "http",
        })
        .map_err(|_| JellyfinError::invalid())?;
        access(self.1.clone(), move |store| store.save(&saved)).await?;
        inner.session = Some(session);
        Ok(ConnectionStatus {
            connected: true,
            mobile_enabled: mobile,
            warning: None,
        })
    }
    pub async fn disconnect(&self) -> Result<(), JellyfinError> {
        let session = {
            let mut inner = self.0.write().await;
            // Do not claim sign-out while a saved token could still restore it.
            if let Err(error) = access(self.1.clone(), |store| store.clear()).await {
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
    async fn music_roots(s: &Session) -> Result<Vec<String>, JellyfinError> {
        let views: Views = json(
            s.request("UserViews")?
                .query(&[("UserId", s.user.as_str()), ("IncludeHidden", "false")]),
        )
        .await?;
        Ok(views
            .items
            .into_iter()
            .filter(|v| v.collection_type.as_deref() == Some("music") && valid_id(&v.id))
            .map(|v| v.id)
            .collect())
    }
    pub async fn libraries(&self, mobile: bool) -> Result<Vec<MusicLibrary>, JellyfinError> {
        let s = self.session(mobile).await?;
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
            .map(|i| MusicLibrary {
                id: i.id,
                name: i.name,
            })
            .collect())
    }
    async fn require_music_root(s: &Session, library: &str) -> Result<(), JellyfinError> {
        if !valid_id(library)
            || !Self::music_roots(s)
                .await?
                .iter()
                .any(|root| root == library)
        {
            return Err(JellyfinError::new(
                "invalid_query",
                "Choose an authorized music library.",
            ));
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
        let mut result: MediaItems = json(
            primary_images(
                Self::library_request(s, library, "Items", item_types)?,
                images,
            )
            .query(&[
                ("Ids", id),
                ("Limit", "1"),
                ("EnableTotalRecordCount", "false"),
            ]),
        )
        .await?;
        if result.items.len() != 1 {
            return Err(JellyfinError::invalid());
        }
        let item = result.items.remove(0);
        if item.id != id || !item_types.split(',').any(|kind| kind == item.kind) {
            return Err(JellyfinError::invalid());
        }
        Ok(item)
    }

    async fn query_session(
        s: &Session,
        query: &MusicQuery,
        desktop: bool,
    ) -> Result<MusicPage, JellyfinError> {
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
        Self::require_music_root(s, &query.library).await?;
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
            ("SortOrder", "Ascending"),
        ])
        .query(&[("StartIndex", query.offset), ("Limit", query.limit)]);
        if !query.album.is_empty() {
            request = request.query(&[("AlbumIds", &query.album)]);
        }
        if !query.artist.is_empty() {
            request = request.query(&[("ArtistIds", &query.artist)]);
        }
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
        let items = result
            .items
            .into_iter()
            .map(|item| music_item(s, &query.library, &query.kind, item))
            .collect();
        Ok(MusicPage {
            items,
            total: result.total_record_count,
        })
    }
    pub async fn query(&self, query: MusicQuery, mobile: bool) -> Result<MusicPage, JellyfinError> {
        let s = self.session(mobile).await?;
        self.finish(&s, Self::query_session(&s, &query, false).await)
            .await
    }

    async fn desktop_query(
        &self,
        query: MusicQuery,
        artwork_url: impl Fn(&str, Option<&str>) -> String,
    ) -> Result<MusicPage, JellyfinError> {
        let s = self.session(false).await?;
        let mut page = self
            .finish(&s, Self::query_session(&s, &query, true).await)
            .await?;
        Self::set_artwork(&s, &mut page.items, artwork_url).await;
        Ok(page)
    }

    async fn set_artwork(
        s: &Session,
        items: &mut [MusicItem],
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
                artwork.grant_album(CoverKey {
                    item: item.id.clone(),
                    version: tag.map(str::to_owned),
                });
                item.artwork = Some(artwork_url(&item.id, tag));
            }
        }
    }

    async fn collection(
        &self,
        id: &str,
        kind: &str,
        artwork_url: impl Fn(&str, Option<&str>) -> String,
    ) -> Result<MusicItem, JellyfinError> {
        let s = self.session(false).await?;
        let (library, item_id) = s.parse_identity(id)?;
        self.finish(&s, Self::require_music_root(&s, library).await)
            .await?;
        let result = match kind {
            "album" => Self::media_item(&s, library, item_id, "MusicAlbum", true)
                .await
                .map(|item| music_item(&s, library, "albums", item)),
            "artist" => Self::artist_collection(&s, library, item_id)
                .await
                .map(|item| music_item(&s, library, "artists", item)),
            _ => {
                return Err(JellyfinError::new(
                    "invalid_query",
                    "Choose an album or artist.",
                ))
            }
        };
        let mut item = self.finish(&s, result).await?;
        Self::set_artwork(&s, std::slice::from_mut(&mut item), artwork_url).await;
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
        let (_, item_id) = s.parse_identity(id)?;
        if version.is_some_and(|tag| !valid_id(tag)) {
            return Err(JellyfinError::invalid());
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
        let response = if granted {
            self.fetch_media(&s, Self::cover_request(&s, item_id, version)?, &headers)
                .await?
        } else {
            self.media_for_session(&s, id, true, &headers).await?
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
        self.media_for_session(&s, id, artwork, headers).await
    }

    async fn media_for_session(
        &self,
        s: &Session,
        id: &str,
        artwork: bool,
        headers: &HeaderMap,
    ) -> Result<Response, JellyfinError> {
        let (library, item_id) = s.parse_identity(id)?;
        self.finish(s, Self::require_music_root(s, library).await)
            .await?;
        let item_types = if artwork { "Audio,MusicAlbum" } else { "Audio" };
        let item = self
            .finish(
                s,
                Self::media_item(s, library, item_id, item_types, false).await,
            )
            .await?;
        let direct = matches!(
            item.container
                .unwrap_or_default()
                .to_ascii_lowercase()
                .as_str(),
            "mp3" | "m4a" | "aac" | "flac" | "wav"
        );
        let image_item = if artwork {
            if let Some(album) = item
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
            }
        } else {
            item_id
        };
        let request = if artwork {
            Self::cover_request(s, image_item, None)?
        } else {
            let stream = if direct { "stream" } else { "stream.mp3" };
            s.request(&format!("Audio/{item_id}/{stream}"))?.query(&[
                ("UserId", s.user.as_str()),
                ("AudioCodec", "mp3"),
                ("AudioBitRate", "320000"),
                ("Static", if direct { "true" } else { "false" }),
            ])
        };
        self.fetch_media(s, request, headers).await
    }

    async fn fetch_media(
        &self,
        s: &Session,
        mut request: reqwest::RequestBuilder,
        headers: &HeaderMap,
    ) -> Result<Response, JellyfinError> {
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
pub async fn jellyfin_disconnect(
    state: tauri::State<'_, JellyfinState>,
) -> Result<(), JellyfinError> {
    state.disconnect().await
}
#[tauri::command]
pub async fn jellyfin_status(
    state: tauri::State<'_, JellyfinState>,
) -> Result<ConnectionStatus, JellyfinError> {
    Ok(state.status().await)
}
#[tauri::command]
pub async fn jellyfin_libraries(
    state: tauri::State<'_, JellyfinState>,
) -> Result<Vec<MusicLibrary>, JellyfinError> {
    state.libraries(false).await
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
mod integration_tests;
