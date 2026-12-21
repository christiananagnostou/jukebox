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

pub(crate) mod listening;
mod now_playing;
mod pairing;
mod rankings;
pub(crate) mod transfer;

const PAIRING_TIME: Duration = Duration::from_secs(120);
const UNAVAILABLE: &str = "Could not access paired devices. Try again.";
const NO_ROUTE: &str = "Check that Tailscale is connected and try pairing again.";

#[derive(Clone)]
pub(crate) struct Companion {
    library: LibraryState,
    jellyfin: JellyfinState,
    playback: PlaybackReader,
    session_id: String,
    pending: Arc<Mutex<Option<Pending>>>,
    transfers: transfer::Transfers,
    devices: transfer::devices::Devices,
}

struct Pending {
    binding: String,
    challenge: Option<pairing::Challenge>,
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
    #[serde(default)]
    controls: bool,
    session_id: Option<String>,
    proof: Option<String>,
    server_id: Option<String>,
    user_id: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PairResponse {
    token: String,
    device_name: &'static str,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    rankings_managed_by_phone: bool,
}

#[derive(Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
struct Device {
    id: String,
    name: String,
    rankings_enabled: bool,
    rankings_managed_by_phone: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DeviceStatus {
    devices: Vec<Device>,
    signed_in: bool,
    output: transfer::devices::OutputView,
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

fn bearer(headers: &HeaderMap) -> Result<&str, StatusCode> {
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
    Ok(secret)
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
            devices: Default::default(),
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
        let binding = self
            .jellyfin
            .transfer_account()
            .await
            .ok_or("Sign in to Jellyfin first.")?
            .key;
        *self.pending.lock().await = Some(Pending {
            binding,
            challenge: None,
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
        let account = self.jellyfin.transfer_account().await;
        let binding = account.as_ref().map(|account| account.key.as_str());
        let pending_id = self
            .pending
            .lock()
            .await
            .as_ref()
            .filter(|invite| {
                invite.expires > Instant::now() && Some(invite.binding.as_str()) == binding
            })
            .map(|invite| invite.id.clone());
        let devices = sqlx::query_as(
            "SELECT id,name,rankings_enabled,rankings_managed_by_phone
             FROM companion_devices WHERE transfer_account=? ORDER BY rowid",
        )
        .bind(binding)
        .fetch_all(&self.library.pool())
        .await
        .map_err(|_| UNAVAILABLE)?;
        Ok(DeviceStatus {
            devices,
            signed_in: account.is_some(),
            output: self.output_view(binding).await,
            pending_id,
        })
    }

    pub async fn cancel(&self, id: Option<&str>) {
        if id.is_none() {
            self.devices.clear(None).await;
            self.changed();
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
        let Some(account) = self.jellyfin.transfer_account().await else {
            return Err(UNAVAILABLE);
        };
        let result = sqlx::query("DELETE FROM companion_devices WHERE id=? AND transfer_account=?")
            .bind(id)
            .bind(account.key)
            .execute(&self.library.pool())
            .await
            .map_err(|_| UNAVAILABLE)?;
        if result.rows_affected() == 0 {
            return Err(UNAVAILABLE);
        }
        self.devices.clear(Some(id)).await;
        self.changed();
        self.listening_changed();
        self.transfers.invalidate(Some(id)).await;
        Ok(())
    }

    async fn authorize(&self, headers: &HeaderMap) -> Result<transfer::DeviceGrant, StatusCode> {
        let hash = digest(bearer(headers)?);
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
            .route("/api/v1/pair/challenge", post(pairing::challenge))
            .route("/api/v1/pair", post(pair).delete(unpair))
            .route("/api/v1/playback", get(playback))
            .layer(DefaultBodyLimit::max(1024))
            .merge(listening::routes())
            .merge(rankings::routes())
            .merge(transfer::routes())
            .merge(transfer::devices::routes())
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
    if !pending.as_ref().is_some_and(|invite| invite.active(code)) {
        return Err(StatusCode::UNAUTHORIZED);
    }
    let request: PairRequest =
        serde_json::from_slice(&body).map_err(|_| StatusCode::BAD_REQUEST)?;
    let history = pairing::history_choice(&headers)?;
    let name = request.device_name.trim();
    if name.is_empty() || name.len() > 64 || name.chars().any(char::is_control) {
        return Err(StatusCode::BAD_REQUEST);
    }
    let account = state
        .jellyfin
        .transfer_account()
        .await
        .ok_or(StatusCode::FORBIDDEN)?;
    if !pending
        .as_mut()
        .is_some_and(|invite| invite.verify(&request, &account))
    {
        return Err(StatusCode::FORBIDDEN);
    }
    let key = account.key;
    let token = random_hex::<32>().map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    let id = random_hex::<16>().map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    *pending = None;
    let result = sqlx::query(
        "INSERT INTO companion_devices(id,name,token_digest,transfer_account,rankings_enabled,rankings_managed_by_phone)
         SELECT ?1,?2,?3,?4,?5,?6 WHERE (SELECT COUNT(*) FROM companion_devices WHERE transfer_account=?4)<16",
    )
    .bind(id)
    .bind(name)
    .bind(digest(&token).as_slice())
    .bind(key)
    .bind(history.unwrap_or(false))
    .bind(history.is_some())
    .execute(&state.library.pool())
    .await
    .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    if result.rows_affected() == 0 {
        return Err(StatusCode::CONFLICT);
    }
    state.changed();
    Ok(Json(PairResponse {
        token,
        device_name: "Jukebox Desktop",
        rankings_managed_by_phone: history.is_some(),
    }))
}

async fn unpair(
    State(state): State<Companion>,
    headers: HeaderMap,
) -> Result<StatusCode, StatusCode> {
    let device = state.authorize(&headers).await?;
    state.account(&device).await?;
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
    if state.jellyfin.transfer_account().await.is_none() {
        return Err("Sign in to Jellyfin before pairing.");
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
pub(crate) async fn set_companion_rankings(
    state: tauri::State<'_, Companion>,
    id: String,
    enabled: bool,
) -> Result<(), &'static str> {
    state.set_rankings(&id, enabled).await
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
