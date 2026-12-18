//! Private, loopback-only listener for the paired iPhone API.
use crate::diagnostics::DiagnosticsState;
use crate::settings::{persist_settings_update, save_settings, AppState};
use axum::{
    extract::State,
    http::StatusCode,
    response::{IntoResponse, Response},
    Router,
};
use serde::Serialize;
use std::{
    future::Future,
    net::{Ipv4Addr, SocketAddr},
    sync::Arc,
    time::Duration,
};
use tauri::Manager;
use tokio::sync::Mutex;
use tokio_util::sync::CancellationToken;

const REMOTE_ACCESS_PORT: u16 = 45_321;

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
        let service = companion.router();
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
    tokio::select! {
        biased;
        _ = stopped.cancelled() => StatusCode::SERVICE_UNAVAILABLE.into_response(),
        response = next.run(request) => response,
    }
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
    use tauri::async_runtime::block_on;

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
    fn disabling_listening_releases_the_port() {
        block_on(async {
            let listener = tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
                .await
                .unwrap();
            let address = listener.local_addr().unwrap();
            let handle = RemoteServerHandle::serve(listener, Router::new(), None);
            handle.stop().await;
            let rebound = tokio::net::TcpListener::bind(address).await.unwrap();
            assert_eq!(rebound.local_addr().unwrap(), address);
        });
    }
}
