//! Native companion routes on the existing private listener.
use crate::{jellyfin::JellyfinState, library::LibraryState, playback::PlaybackReader};
use axum::{
    extract::{DefaultBodyLimit, State},
    http::{header, HeaderMap, StatusCode},
    response::Response,
    routing::{get, post},
    Json, Router,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::sync::Mutex;

mod now_playing;
pub(crate) mod transfer;

const PAIRING_TIME: Duration = Duration::from_secs(120);
const UNAVAILABLE: &str = "Could not access paired devices. Try again.";
const NO_ROUTE: &str = "Start private listening on a dedicated HTTPS address first.";

#[derive(Clone)]
pub(crate) struct Companion {
    library: LibraryState,
    jellyfin: JellyfinState,
    playback: PlaybackReader,
    session_id: String,
    pending: Arc<Mutex<Option<Pending>>>,
    transfers: transfer::Transfers,
}

struct Pending {
    id: String,
    digest: [u8; 32],
    expires: Instant,
}

#[derive(Serialize)]
pub(crate) struct Invitation {
    id: String,
    uri: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PairRequest {
    device_name: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PairResponse {
    token: String,
    device_name: &'static str,
}

#[derive(Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
struct Device {
    id: String,
    name: String,
    play_here: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DeviceStatus {
    devices: Vec<Device>,
    can_transfer: bool,
    pending_id: Option<String>,
}

fn random_hex<const N: usize>() -> Result<String, &'static str> {
    let mut bytes = [0; N];
    getrandom::fill(&mut bytes).map_err(|_| UNAVAILABLE)?;
    Ok(hex::encode(bytes))
}

fn digest(secret: &str) -> [u8; 32] {
    Sha256::digest(secret.as_bytes()).into()
}

fn bearer(headers: &HeaderMap) -> Result<[u8; 32], StatusCode> {
    let mut values = headers.get_all(header::AUTHORIZATION).iter();
    let secret = values
        .next()
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .filter(|value| {
            values.next().is_none()
                && value.len() == 64
                && value
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        })
        .ok_or(StatusCode::UNAUTHORIZED)?;
    Ok(digest(secret))
}

fn invitation_uri(origin: &str, code: &str) -> Result<String, &'static str> {
    let url = reqwest::Url::parse(origin).map_err(|_| NO_ROUTE)?;
    let canonical = url.origin().ascii_serialization();
    let input = origin.strip_suffix('/').unwrap_or(origin);
    if url.scheme() != "https"
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
        || (input != canonical && (url.port().is_some() || input != format!("{canonical}:443")))
    {
        return Err(NO_ROUTE);
    }
    let mut link = reqwest::Url::parse("jukebox://pair?v=1").map_err(|_| NO_ROUTE)?;
    link.query_pairs_mut().append_pair("origin", &canonical);
    link.set_fragment(Some(code));
    Ok(link.into())
}

impl Companion {
    pub fn new(
        library: LibraryState,
        jellyfin: JellyfinState,
        playback: PlaybackReader,
    ) -> Result<Self, &'static str> {
        Ok(Self {
            library,
            jellyfin,
            playback,
            session_id: random_hex::<16>()?,
            pending: Arc::default(),
            transfers: Default::default(),
        })
    }

    async fn invite(&self, origin: &str) -> Result<Invitation, &'static str> {
        self.library
            .ensure_initialized()
            .await
            .map_err(|_| UNAVAILABLE)?;
        let code = random_hex::<32>()?;
        let id = random_hex::<16>()?;
        let uri = invitation_uri(origin, &code)?;
        *self.pending.lock().await = Some(Pending {
            id: id.clone(),
            digest: digest(&code),
            expires: Instant::now() + PAIRING_TIME,
        });
        Ok(Invitation { id, uri })
    }

    async fn status(&self) -> Result<DeviceStatus, &'static str> {
        self.library
            .ensure_initialized()
            .await
            .map_err(|_| UNAVAILABLE)?;
        let pending = self.pending.lock().await;
        let pending_id = pending
            .as_ref()
            .filter(|invite| invite.expires > Instant::now())
            .map(|invite| invite.id.clone());
        let account = self.jellyfin.transfer_account().await;
        let devices = sqlx::query_as("SELECT id,name,COALESCE(transfer_account=?,0) AS play_here FROM companion_devices ORDER BY rowid")
            .bind(account.as_ref().map(|a| &a.key))
            .fetch_all(&self.library.pool())
            .await
            .map_err(|_| UNAVAILABLE)?;
        Ok(DeviceStatus {
            devices,
            can_transfer: account.is_some(),
            pending_id,
        })
    }

    pub async fn cancel(&self, id: Option<&str>) {
        if id.is_none() {
            self.transfers.invalidate(None).await;
        }
        let mut pending = self.pending.lock().await;
        if id.is_none() || pending.as_ref().map(|invite| invite.id.as_str()) == id {
            *pending = None;
        }
    }

    async fn revoke(&self, id: &str) -> Result<(), &'static str> {
        self.library
            .ensure_initialized()
            .await
            .map_err(|_| UNAVAILABLE)?;
        sqlx::query("DELETE FROM companion_devices WHERE id=?")
            .bind(id)
            .execute(&self.library.pool())
            .await
            .map_err(|_| UNAVAILABLE)?;
        self.transfers.invalidate(Some(id)).await;
        Ok(())
    }

    async fn authorize(&self, headers: &HeaderMap) -> Result<transfer::DeviceGrant, StatusCode> {
        let hash = bearer(headers)?;
        self.library
            .ensure_initialized()
            .await
            .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
        sqlx::query_as("SELECT id, transfer_account FROM companion_devices WHERE token_digest=?")
            .bind(hash.as_slice())
            .fetch_optional(&self.library.pool())
            .await
            .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?
            .ok_or(StatusCode::UNAUTHORIZED)
    }

    pub fn router(&self) -> Router {
        Router::new()
            // Existing installations cache their shell first, even when the server
            // returns 404. Let their next worker update retire that shell.
            .route(
                "/sw.js",
                get(|| async {
                    (
                        [(header::CONTENT_TYPE, "text/javascript; charset=utf-8")],
                        include_str!("companion/retire-web-player.js"),
                    )
                }),
            )
            .route("/api/v1/pair", post(pair).delete(unpair))
            .route("/api/v1/playback", get(playback))
            .layer(DefaultBodyLimit::max(1024))
            .merge(transfer::routes())
            .layer(axum::middleware::map_response(
                |mut response: Response| async move {
                    response.headers_mut().insert(
                        header::CACHE_CONTROL,
                        header::HeaderValue::from_static("no-store"),
                    );
                    response
                },
            ))
            .with_state(self.clone())
    }
}

async fn pair(
    State(state): State<Companion>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Result<Json<PairResponse>, StatusCode> {
    let code = bearer(&headers)?;
    let mut pending = state.pending.lock().await;
    if !pending
        .as_ref()
        .is_some_and(|invite| invite.expires > Instant::now() && invite.digest == code)
    {
        return Err(StatusCode::UNAUTHORIZED);
    }
    let request: PairRequest =
        serde_json::from_slice(&body).map_err(|_| StatusCode::BAD_REQUEST)?;
    let name = request.device_name.trim();
    if name.is_empty() || name.len() > 64 || name.chars().any(char::is_control) {
        return Err(StatusCode::BAD_REQUEST);
    }
    let token = random_hex::<32>().map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    let id = random_hex::<16>().map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    *pending = None;
    let result = sqlx::query("INSERT INTO companion_devices(id,name,token_digest) SELECT ?,?,? WHERE (SELECT COUNT(*) FROM companion_devices)<16")
        .bind(id).bind(name).bind(digest(&token).as_slice()).execute(&state.library.pool()).await
        .map_err(|_|StatusCode::SERVICE_UNAVAILABLE)?;
    if result.rows_affected() == 0 {
        return Err(StatusCode::CONFLICT);
    }
    Ok(Json(PairResponse {
        token,
        device_name: "Jukebox Desktop",
    }))
}

async fn unpair(
    State(state): State<Companion>,
    headers: HeaderMap,
) -> Result<StatusCode, StatusCode> {
    let device = state.authorize(&headers).await?;
    state
        .revoke(&device.id)
        .await
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    Ok(StatusCode::NO_CONTENT)
}

async fn playback(
    State(state): State<Companion>,
    headers: HeaderMap,
) -> Result<Json<transfer::Response>, StatusCode> {
    let device = state.authorize(&headers).await?;
    state.snapshot(device).await.map(Json)
}

#[tauri::command]
pub(crate) async fn begin_companion_pairing(
    state: tauri::State<'_, Companion>,
    remote: tauri::State<'_, crate::remote_access::RemoteAccessState>,
) -> Result<Invitation, &'static str> {
    let status = crate::tailscale::get_tailscale_status().await;
    let origin = status.pairing_origin().ok_or(NO_ROUTE)?;
    if !remote.running().await {
        return Err(NO_ROUTE);
    }
    state.invite(origin).await
}

#[tauri::command]
pub(crate) async fn companion_status(
    state: tauri::State<'_, Companion>,
) -> Result<DeviceStatus, &'static str> {
    state.status().await
}

#[tauri::command]
pub(crate) async fn cancel_companion_pairing(
    state: tauri::State<'_, Companion>,
    id: String,
) -> Result<(), &'static str> {
    state.cancel(Some(&id)).await;
    Ok(())
}

#[tauri::command]
pub(crate) async fn revoke_companion(
    state: tauri::State<'_, Companion>,
    id: String,
) -> Result<(), &'static str> {
    state.revoke(&id).await
}

#[cfg(test)]
mod tests;
