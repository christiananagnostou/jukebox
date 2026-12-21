use super::{
    catalog::{Catalog, IndexedItem, Scope},
    json, music_item, primary_images, valid_id, Item, JellyfinError, JellyfinState, MusicLibrary,
    MusicPage, MusicQuery, Session,
};
use serde::{Deserialize, Serialize};
use std::{
    sync::atomic::{AtomicBool, Ordering},
    sync::Arc,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::Emitter;
use tokio::sync::{Mutex, RwLock};

const CATALOG_EVENT: &str = "jellyfin-catalog://changed";
const ACCESS_LEASE: Duration = Duration::from_secs(300);
const RECHECK_INTERVAL: Duration = Duration::from_secs(120);
const INDEX_REFRESH_SECONDS: i64 = 24 * 60 * 60;
const SYNC_PAGE_SIZE: u32 = 100;
const MAX_SOURCE_ITEMS: u64 = 1_000_000;

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct SyncPage {
    items: Vec<Item>,
    total_record_count: Option<u64>,
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
enum CatalogEvent {
    Status,
    Published,
    Failed,
    AccessChanged,
}

#[derive(Default)]
pub(super) struct SessionAccess {
    pub(super) playlists: super::playlists::search::PlaylistIndex,
    roots: RwLock<Option<RootLease>>,
    root_request: Mutex<()>,
    worker_started: AtomicBool,
    refreshing: AtomicBool,
    last_error: RwLock<Option<&'static str>>,
}

struct RootLease {
    libraries: Arc<[MusicLibrary]>,
    checked: Instant,
}

pub(crate) struct GroupCatalogAccess {
    session: Session,
    pub(crate) sources: Vec<MusicLibrary>,
    pub(crate) unavailable: bool,
    all_libraries: bool,
}

impl GroupCatalogAccess {
    pub(crate) fn listening_account(&self) -> Option<super::TransferAccount> {
        // Paired totals have no library or track IDs to filter a partial selection.
        if self.unavailable || !self.all_libraries {
            return None;
        }
        self.session.transfer_account()
    }
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogStatus {
    pub refreshing: bool,
    pub indexed_libraries: usize,
    pub total_libraries: usize,
    pub revision: i64,
    pub error: Option<&'static str>,
}

impl SessionAccess {
    async fn libraries(&self) -> Option<Arc<[MusicLibrary]>> {
        self.roots
            .read()
            .await
            .as_ref()
            .filter(|lease| lease.checked.elapsed() < ACCESS_LEASE)
            .map(|lease| Arc::clone(&lease.libraries))
    }
}

impl JellyfinState {
    pub(crate) async fn group_catalog_access(
        &self,
        selected: &[String],
    ) -> Result<GroupCatalogAccess, JellyfinError> {
        let session = self.session().await?;
        let available = self.catalog_libraries(&session, false).await?;
        let sources: Vec<_> = available
            .iter()
            .filter(|source| selected.contains(&source.source_id))
            .cloned()
            .collect();
        let unavailable = sources.len() != selected.len();
        self.finish(&session, Ok(())).await?;
        Ok(GroupCatalogAccess {
            session,
            all_libraries: sources.len() == available.len(),
            sources,
            unavailable,
        })
    }

    pub(crate) async fn check_group_catalog_access(
        &self,
        access: &GroupCatalogAccess,
    ) -> Result<(), JellyfinError> {
        self.finish(&access.session, Ok(())).await?;
        for source in &access.sources {
            Self::require_catalog_lease(&access.session, &source.id).await?;
        }
        Ok(())
    }

    fn notify_catalog(&self, event: CatalogEvent) {
        if let Some(app) = &self.catalog_updates {
            let _ = app.emit(CATALOG_EVENT, event);
        }
    }

    pub(super) async fn authorize_catalog(
        &self,
        session: &Session,
        library: &str,
    ) -> Result<(), JellyfinError> {
        if self
            .catalog_libraries(session, false)
            .await?
            .iter()
            .any(|root| root.id == library)
        {
            Ok(())
        } else {
            Err(JellyfinError::access_denied())
        }
    }

    pub(super) async fn require_catalog_lease(
        session: &Session,
        library: &str,
    ) -> Result<(), JellyfinError> {
        if session
            .catalog_access
            .libraries()
            .await
            .is_some_and(|roots| roots.iter().any(|root| root.id == library))
        {
            Ok(())
        } else {
            Err(JellyfinError::access_denied())
        }
    }

    pub(super) async fn catalog_libraries(
        &self,
        session: &Session,
        revalidate: bool,
    ) -> Result<Arc<[MusicLibrary]>, JellyfinError> {
        let access = &session.catalog_access;
        if !revalidate {
            if let Some(roots) = access.libraries().await {
                return Ok(roots);
            }
        }
        let _request = access.root_request.lock().await;
        if !revalidate {
            if let Some(roots) = access.libraries().await {
                return Ok(roots);
            }
        }
        let result = tokio::select! {
            _ = session.cancel.cancelled() => Err(JellyfinError::disconnected()),
            result = Self::music_views(session) => result,
        };
        match self.finish(session, result).await {
            Ok(views) => {
                let roots: Arc<[MusicLibrary]> = views
                    .into_iter()
                    .map(|view| MusicLibrary {
                        source_id: session.source_id(&view.id),
                        id: view.id,
                        name: match view.name {
                            Some(serde_json::Value::String(name)) if !name.trim().is_empty() => {
                                name
                            }
                            _ => "Music".into(),
                        },
                    })
                    .collect();
                let mut lease = access.roots.write().await;
                let changed = lease.as_ref().is_some_and(|prior| {
                    prior.libraries.len() != roots.len()
                        || prior.libraries.iter().any(|library| {
                            !roots
                                .iter()
                                .any(|root| root.id == library.id && root.name == library.name)
                        })
                });
                *lease = Some(RootLease {
                    libraries: Arc::clone(&roots),
                    checked: Instant::now(),
                });
                drop(lease);
                if changed {
                    *session.artwork.lock().await = Default::default();
                    self.notify_catalog(CatalogEvent::AccessChanged);
                }
                Ok(roots)
            }
            Err(error) => {
                if (matches!(error.code, "access_denied" | "disconnected" | "expired")
                    || access.libraries().await.is_none())
                    && access.roots.write().await.take().is_some()
                {
                    *session.artwork.lock().await = Default::default();
                    self.notify_catalog(CatalogEvent::AccessChanged);
                }
                Err(error)
            }
        }
    }

    pub(super) async fn query_catalog(
        &self,
        session: &Session,
        query: &MusicQuery,
    ) -> Result<MusicPage, JellyfinError> {
        let item_type = Self::query_item_type(query)?;
        let source = session.source_id(&query.library);
        if query.source_id.as_ref().is_some_and(|id| id != &source) {
            return Err(JellyfinError::disconnected());
        }
        if let Some(catalog) = &self.catalog {
            self.authorize_catalog(session, &query.library).await?;
            let album =
                (!query.album.is_empty()).then(|| session.identity(&query.library, &query.album));
            let artist =
                (!query.artist.is_empty()).then(|| session.identity(&query.library, &query.artist));
            let result = catalog
                .page(
                    Scope {
                        source: &source,
                        album: album.as_deref(),
                        artist: artist.as_deref(),
                    },
                    query,
                )
                .await;
            if let Some(page) = self.finish(session, result).await? {
                Self::require_catalog_lease(session, &query.library).await?;
                return Ok(page);
            }
            if !query.search.trim().is_empty() {
                Self::require_catalog_lease(session, &query.library).await?;
                if let Some(message) = *session.catalog_access.last_error.read().await {
                    return Err(JellyfinError::new("catalog_unavailable", message));
                }
                return Ok(MusicPage {
                    indexing: true,
                    ..MusicPage::default()
                });
            }
        } else {
            self.finish(
                session,
                Self::require_music_root(session, &query.library).await,
            )
            .await?;
        }

        // The live, scoped read remains usable while the first snapshot is built.
        self.finish(
            session,
            Self::query_session(session, query, item_type).await,
        )
        .await
    }

    pub(crate) async fn start_catalog_worker(&self) {
        if self.catalog.is_none() {
            return;
        }
        let Ok(session) = self.session().await else {
            return;
        };
        if session
            .catalog_access
            .worker_started
            .swap(true, Ordering::AcqRel)
        {
            return;
        }
        let state = self.clone();
        tauri::async_runtime::spawn(async move {
            while !session.cancel.is_cancelled() {
                let _ = state.sync_catalog(&session, false).await;
                tokio::select! {
                    _ = session.cancel.cancelled() => break,
                    _ = tokio::time::sleep(RECHECK_INTERVAL) => {}
                }
            }
        });
    }

    pub(super) async fn catalog_status(&self) -> Result<CatalogStatus, JellyfinError> {
        let session = self.session().await?;
        let Some(catalog) = &self.catalog else {
            return Ok(CatalogStatus::default());
        };
        let access = &session.catalog_access;
        let roots = access.libraries().await.unwrap_or_default();
        let mut status = CatalogStatus {
            refreshing: access.refreshing.load(Ordering::Acquire),
            total_libraries: roots.len(),
            error: *access.last_error.read().await,
            ..CatalogStatus::default()
        };
        for root in roots.iter() {
            if let Some(snapshot) = catalog.snapshot(&root.source_id).await? {
                status.indexed_libraries += 1;
                status.revision = status.revision.max(snapshot.id);
            }
        }
        self.finish(&session, Ok(status)).await
    }

    pub(super) async fn refresh_catalog(&self) -> Result<CatalogStatus, JellyfinError> {
        let session = self.session().await?;
        self.sync_catalog(&session, true).await?;
        self.catalog_status().await
    }

    pub(super) async fn sync_catalog(
        &self,
        session: &Session,
        force: bool,
    ) -> Result<(), JellyfinError> {
        let Some(catalog) = &self.catalog else {
            return Ok(());
        };
        let _guard = tokio::select! {
            _ = session.cancel.cancelled() => return Err(JellyfinError::disconnected()),
            guard = catalog.sync.lock() => guard,
        };
        let access = &session.catalog_access;
        let result = self.sync_catalog_sources(session, catalog, force).await;
        let next_error = result.as_ref().err().map(|error| error.message);
        let previous_error = std::mem::replace(&mut *access.last_error.write().await, next_error);
        let was_refreshing = access.refreshing.swap(false, Ordering::AcqRel);
        if next_error.is_some() && previous_error != next_error {
            self.notify_catalog(CatalogEvent::Failed);
        } else if was_refreshing || previous_error != next_error {
            self.notify_catalog(CatalogEvent::Status);
        }
        result
    }

    async fn sync_catalog_sources(
        &self,
        session: &Session,
        catalog: &Catalog,
        force: bool,
    ) -> Result<(), JellyfinError> {
        let roots = self.catalog_libraries(session, true).await?;
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs() as i64;
        for root in roots.iter() {
            let source = &root.source_id;
            let current = catalog.snapshot(source).await?;
            if !force
                && current.is_some_and(|snapshot| {
                    snapshot.metadata_version == super::catalog::METADATA_VERSION
                        && now.saturating_sub(snapshot.refreshed_at) < INDEX_REFRESH_SECONDS
                })
            {
                continue;
            }
            if !session
                .catalog_access
                .refreshing
                .swap(true, Ordering::AcqRel)
            {
                self.notify_catalog(CatalogEvent::Status);
            }
            catalog.discard_inactive(source).await?;
            let draft = catalog.begin(source).await?;
            let result = self
                .build_catalog_source(session, catalog, &root.id, draft)
                .await;
            // A failed or interrupted sync leaves the active snapshot in place.
            let cleanup = catalog.discard_inactive(source).await;
            result?;
            cleanup?;
        }
        Ok(())
    }

    async fn build_catalog_source(
        &self,
        session: &Session,
        catalog: &Catalog,
        root: &str,
        draft: i64,
    ) -> Result<(), JellyfinError> {
        for (kind, path, requested_type, response_type) in [
            ("albums", "Items", "MusicAlbum", "MusicAlbum"),
            ("artists", "Artists", "Audio", "MusicArtist"),
            ("tracks", "Items", "Audio", "Audio"),
        ] {
            let mut start = 0_u32;
            let mut expected = None;
            loop {
                // First and last pages check for a changed catalog without counting each middle page.
                let count_total =
                    expected.is_none_or(|total| u64::from(start + SYNC_PAGE_SIZE) >= total);
                let request = primary_images(
                    Self::library_request(session, root, path, requested_type)?,
                    false,
                )
                .query(&[
                    ("SortBy", "DateCreated,SortName"),
                    ("SortOrder", "Ascending"),
                    ("Fields", "ProviderIds"),
                    (
                        "EnableTotalRecordCount",
                        if count_total { "true" } else { "false" },
                    ),
                ])
                .query(&[("StartIndex", start), ("Limit", SYNC_PAGE_SIZE)]);
                let response: SyncPage = self
                    .finish(
                        session,
                        tokio::select! {
                            _ = session.cancel.cancelled() => Err(JellyfinError::disconnected()),
                            result = json(request) => result,
                        },
                    )
                    .await?;
                let total = if count_total {
                    response
                        .total_record_count
                        .filter(|total| expected.is_none_or(|expected| expected == *total))
                        .ok_or_else(JellyfinError::invalid)?
                } else {
                    expected.ok_or_else(JellyfinError::invalid)?
                };
                let count = response.items.len() as u32;
                if total > MAX_SOURCE_ITEMS
                    || u64::from(start + count) > total
                    || count > SYNC_PAGE_SIZE
                    || (count == 0 && u64::from(start) < total)
                    || response
                        .items
                        .iter()
                        .any(|item| item.kind != response_type || !valid_id(&item.id))
                {
                    return Err(JellyfinError::invalid());
                }
                let items = response
                    .items
                    .into_iter()
                    .map(|item: Item| IndexedItem {
                        disc_number: item.parent_index_number.unwrap_or_default(),
                        item: music_item(session, root, kind, item),
                    })
                    .collect::<Vec<_>>();
                catalog.stage(draft, &items).await?;
                start += count;
                if u64::from(start) == total {
                    break;
                }
                expected = Some(total);
            }
        }
        if !self
            .catalog_libraries(session, true)
            .await?
            .iter()
            .any(|library| library.id == root)
        {
            return Err(JellyfinError::access_denied());
        }
        let connection = self.connection.read().await;
        if connection
            .session
            .as_ref()
            .is_none_or(|current| current.namespace != session.namespace)
            || session.cancel.is_cancelled()
        {
            return Err(JellyfinError::disconnected());
        }
        catalog.publish(&session.source_id(root), draft).await?;
        drop(connection);
        self.notify_catalog(CatalogEvent::Published);
        Ok(())
    }
}
