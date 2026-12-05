use super::{scanner, LibraryError, LibraryReconciliation, LibraryScan, LibraryState};
use serde::Serialize;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;
use tauri::{Emitter, Manager};

use crate::diagnostics::DiagnosticsState;

const REFRESH_PROGRESS_EVENT: &str = "library-refresh-progress";

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryRefresh {
    pub scan: LibraryScan,
    pub reconciliation: Option<LibraryReconciliation>,
    pub status: String,
}

#[derive(Clone)]
struct ActiveRefresh {
    cancelled: Arc<AtomicBool>,
    root_id: i64,
}

#[derive(Clone, Default)]
pub(super) struct ActiveRefreshes(Arc<Mutex<HashMap<i64, ActiveRefresh>>>);

impl LibraryState {
    pub async fn list_library_refreshes(&self) -> Result<Vec<LibraryRefresh>, LibraryError> {
        self.ensure_initialized().await?;
        let scan_ids = sqlx::query_scalar::<_, i64>(
            "SELECT MAX(scans.id)
             FROM library_scans AS scans
             JOIN library_refresh_runs AS refreshes ON refreshes.scan_id = scans.id
             GROUP BY scans.root_id ORDER BY scans.root_id",
        )
        .fetch_all(&self.repository.pool())
        .await
        .map_err(|_| LibraryError::database())?;
        let mut refreshes = Vec::with_capacity(scan_ids.len());
        for scan_id in scan_ids {
            refreshes.push(self.get_library_refresh(scan_id).await?);
        }
        Ok(refreshes)
    }

    pub async fn start_library_refresh(
        &self,
        root_id: i64,
        app: tauri::AppHandle,
    ) -> Result<LibraryRefresh, LibraryError> {
        self.ensure_initialized().await?;
        if self
            .active_refreshes
            .0
            .lock()
            .map_err(|_| LibraryError::database())?
            .values()
            .any(|refresh| refresh.root_id == root_id)
        {
            return Err(LibraryError::refresh_in_progress());
        }

        let cancelled = Arc::new(AtomicBool::new(false));
        let task = self.scanner.begin(root_id, cancelled.clone()).await?;
        let scan_id = task.scan.id;
        let refresh = LibraryRefresh::new(task.scan.clone(), None, true);
        self.active_refreshes
            .0
            .lock()
            .map_err(|_| LibraryError::database())?
            .insert(
                scan_id,
                ActiveRefresh {
                    cancelled: cancelled.clone(),
                    root_id,
                },
            );

        let _ = app.emit(REFRESH_PROGRESS_EVENT, &refresh);
        let library = self.clone();
        let diagnostics = app
            .try_state::<DiagnosticsState>()
            .map(|state| state.inner().clone());
        if let Some(diagnostics) = &diagnostics {
            diagnostics.record_info(
                "library_refresh",
                "started",
                &format!("scan_id={scan_id} root_id={root_id}"),
            );
        }
        tauri::async_runtime::spawn(async move {
            let started = Instant::now();
            let (terminal, error) = library
                .run_refresh(task, cancelled, Some(app.clone()))
                .await;
            if let Some(diagnostics) = &diagnostics {
                let detail = format!(
                    "scan_id={scan_id} root_id={root_id} status={} discovered={} updated={} unavailable={} failed={} elapsed_ms={}",
                    terminal.status, terminal.scan.discovered, terminal.scan.updated,
                    terminal.scan.unavailable, terminal.scan.failed, started.elapsed().as_millis()
                );
                if let Some(error) = error {
                    diagnostics.record_error("library_refresh", &error.code, &detail);
                } else if terminal.status == "failed" || terminal.scan.error_summary.is_some() {
                    diagnostics.record_error("library_refresh", "completed_with_errors", &detail);
                } else {
                    diagnostics.record_info("library_refresh", "completed", &detail);
                }
            }
            let completed = terminal.status == "completed";
            let _ = app.emit(REFRESH_PROGRESS_EVENT, terminal);
            if completed {
                library.collect_artwork_cache().await;
            }
        });
        Ok(refresh)
    }

    async fn run_refresh(
        &self,
        task: scanner::ScanTask,
        cancelled: Arc<AtomicBool>,
        app: Option<tauri::AppHandle>,
    ) -> (LibraryRefresh, Option<LibraryError>) {
        let initial_scan = task.scan.clone();
        let scan_id = initial_scan.id;
        let result = self
            .complete_refresh(task, cancelled, app)
            .await
            .and_then(|refresh| {
                if refresh.is_terminal() {
                    Ok(refresh)
                } else {
                    Err(LibraryError::database())
                }
            });
        if result.is_err() {
            let _ = self.scanner.settle_failed(scan_id).await;
            let _ = self.reconciliation.settle_failed(scan_id).await;
        }
        if let Ok(mut active) = self.active_refreshes.0.lock() {
            active.remove(&scan_id);
        }
        match result {
            Ok(refresh) => (refresh, None),
            Err(error) => {
                let mut refresh = self
                    .get_library_refresh(scan_id)
                    .await
                    .unwrap_or_else(|_| LibraryRefresh::new(initial_scan, None, false));
                if !refresh.is_terminal() || refresh.status == "interrupted" {
                    refresh.status = "failed".to_owned();
                    refresh.scan.error_summary =
                        Some("Jukebox could not finish this library refresh.".to_owned());
                }
                (refresh, Some(error))
            }
        }
    }

    pub async fn cancel_library_refresh(
        &self,
        scan_id: i64,
    ) -> Result<LibraryRefresh, LibraryError> {
        self.ensure_initialized().await?;
        if let Some(refresh) = self
            .active_refreshes
            .0
            .lock()
            .map_err(|_| LibraryError::database())?
            .get(&scan_id)
            .cloned()
        {
            refresh.cancelled.store(true, Ordering::Release);
        }
        let scan = self.scanner.cancel(scan_id).await?;
        if scan.status == "completed" && self.reconciliation.get_optional(scan_id).await?.is_some()
        {
            let _ = self.reconciliation.cancel(scan_id).await;
            self.reconciliation.settle_cancelled(scan_id).await?;
        }
        self.get_library_refresh(scan_id).await
    }

    pub async fn get_library_refresh(&self, scan_id: i64) -> Result<LibraryRefresh, LibraryError> {
        self.ensure_initialized().await?;
        let scan = self.scanner.get(scan_id).await?;
        let reconciliation = self.reconciliation.get_optional(scan_id).await?;
        let active = self
            .active_refreshes
            .0
            .lock()
            .map_err(|_| LibraryError::database())?
            .contains_key(&scan_id);
        Ok(LibraryRefresh::new(scan, reconciliation, active))
    }

    async fn complete_refresh(
        &self,
        task: scanner::ScanTask,
        cancelled: Arc<AtomicBool>,
        app: Option<tauri::AppHandle>,
    ) -> Result<LibraryRefresh, LibraryError> {
        let scan_id = task.scan.id;
        let scan = self.scanner.complete(task, app.clone()).await?;
        if scan.status != "completed" {
            return Ok(LibraryRefresh::new(scan, None, false));
        }
        self.emit_refresh(&app, scan_id).await;

        let preparation = self
            .reconciliation
            .begin(scan_id, cancelled.clone())
            .await?;
        if cancelled.load(Ordering::Acquire) {
            self.reconciliation.settle_cancelled(scan_id).await?;
            return self.get_library_refresh(scan_id).await;
        }
        let reconciliation = self
            .reconciliation
            .complete(preparation, app.clone())
            .await?;
        if reconciliation.status != "ready" {
            return Ok(LibraryRefresh::new(scan, Some(reconciliation), false));
        }
        self.emit_refresh(&app, scan_id).await;
        if cancelled.load(Ordering::Acquire) {
            self.reconciliation.settle_cancelled(scan_id).await?;
        } else {
            self.reconciliation.apply(scan_id).await?;
        }
        self.get_library_refresh(scan_id).await
    }

    async fn emit_refresh(&self, app: &Option<tauri::AppHandle>, scan_id: i64) {
        if let Some(app) = app {
            if let Ok(refresh) = self.get_library_refresh(scan_id).await {
                if !refresh.is_terminal() {
                    let _ = app.emit(REFRESH_PROGRESS_EVENT, refresh);
                }
            }
        }
    }
}

impl LibraryRefresh {
    fn is_terminal(&self) -> bool {
        matches!(
            self.status.as_str(),
            "completed" | "cancelled" | "failed" | "interrupted"
        )
    }

    fn new(scan: LibraryScan, reconciliation: Option<LibraryReconciliation>, active: bool) -> Self {
        let status = reconciliation
            .as_ref()
            .map(|reconciliation| reconciliation.status.clone())
            .unwrap_or_else(|| match scan.status.as_str() {
                "completed" if active => "preparing".to_owned(),
                "completed" => "interrupted".to_owned(),
                status => status.to_owned(),
            });
        Self {
            scan,
            reconciliation,
            status,
        }
    }
}

#[tauri::command]
pub async fn start_library_refresh(
    library: tauri::State<'_, LibraryState>,
    app: tauri::AppHandle,
    root_id: i64,
) -> Result<LibraryRefresh, LibraryError> {
    library.start_library_refresh(root_id, app).await
}

#[tauri::command]
pub async fn cancel_library_refresh(
    library: tauri::State<'_, LibraryState>,
    scan_id: i64,
) -> Result<LibraryRefresh, LibraryError> {
    library.cancel_library_refresh(scan_id).await
}

#[tauri::command]
pub async fn get_library_refresh(
    library: tauri::State<'_, LibraryState>,
    scan_id: i64,
) -> Result<LibraryRefresh, LibraryError> {
    library.get_library_refresh(scan_id).await
}

#[tauri::command]
pub async fn list_library_refreshes(
    library: tauri::State<'_, LibraryState>,
) -> Result<Vec<LibraryRefresh>, LibraryError> {
    library.list_library_refreshes().await
}

#[cfg(test)]
mod tests {
    use super::*;
    use sqlx::sqlite::SqlitePoolOptions;
    use sqlx::SqlitePool;
    use std::path::Path;

    fn write_wav(path: &Path, seed: u8, sample_count: usize) {
        let samples = vec![seed; sample_count];
        let data_length = samples.len() as u32;
        let riff_length = 36 + data_length;
        let mut bytes = Vec::with_capacity(44 + samples.len());
        bytes.extend_from_slice(b"RIFF");
        bytes.extend_from_slice(&riff_length.to_le_bytes());
        bytes.extend_from_slice(b"WAVEfmt ");
        bytes.extend_from_slice(&16_u32.to_le_bytes());
        bytes.extend_from_slice(&1_u16.to_le_bytes());
        bytes.extend_from_slice(&1_u16.to_le_bytes());
        bytes.extend_from_slice(&8_000_u32.to_le_bytes());
        bytes.extend_from_slice(&8_000_u32.to_le_bytes());
        bytes.extend_from_slice(&1_u16.to_le_bytes());
        bytes.extend_from_slice(&8_u16.to_le_bytes());
        bytes.extend_from_slice(b"data");
        bytes.extend_from_slice(&data_length.to_le_bytes());
        bytes.extend_from_slice(&samples);
        std::fs::write(path, bytes).expect("write wav fixture");
    }

    async fn refresh_fixture() -> (SqlitePool, LibraryState, tempfile::TempDir, i64) {
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .expect("open refresh fixture database");
        crate::database::NATIVE_MIGRATOR
            .run(&pool)
            .await
            .expect("migrate refresh fixture");
        let directory = tempfile::tempdir().expect("create refresh root");
        let root_path = directory
            .path()
            .canonicalize()
            .expect("canonical refresh root")
            .to_string_lossy()
            .into_owned();
        let root_id: i64 = sqlx::query_scalar(
            "INSERT INTO library_roots (path, canonical_path) VALUES (?, ?) RETURNING id",
        )
        .bind(&root_path)
        .bind(&root_path)
        .fetch_one(&pool)
        .await
        .expect("insert refresh root");
        (
            pool.clone(),
            LibraryState::from_pool(pool),
            directory,
            root_id,
        )
    }

    async fn run_refresh(
        state: &LibraryState,
        root_id: i64,
        cancelled: Arc<AtomicBool>,
    ) -> LibraryRefresh {
        let task = state
            .scanner
            .begin(root_id, cancelled.clone())
            .await
            .expect("begin refresh scan");
        state.run_refresh(task, cancelled, None).await.0
    }

    #[test]
    fn two_root_refreshes_recover_interrupted_work_and_finish_after_cancellation_in_either_order() {
        tauri::async_runtime::block_on(async {
            for interrupted_first in [false, true] {
                for reverse_retry in [false, true] {
                    let (pool, state, directory, first) = refresh_fixture().await;
                    state.ensure_initialized().await.unwrap();
                    let other = tempfile::tempdir().unwrap();
                    let path = other.path().canonicalize().unwrap();
                    let path = path.to_str().unwrap();
                    let second: i64 = sqlx::query_scalar("INSERT INTO library_roots (path, canonical_path) VALUES (?, ?) RETURNING id")
                        .bind(path).bind(path).fetch_one(&pool).await.unwrap();
                    write_wav(&directory.path().join("first.wav"), 1, 64);
                    write_wav(&other.path().join("second.wav"), 2, 64);
                    let (abandoned, cancelled) = if interrupted_first {
                        (first, second)
                    } else {
                        (second, first)
                    };
                    let pending = state
                        .scanner
                        .begin(abandoned, Arc::new(AtomicBool::new(false)))
                        .await
                        .unwrap();
                    let cancelled =
                        run_refresh(&state, cancelled, Arc::new(AtomicBool::new(true))).await;
                    assert_eq!(cancelled.status, "cancelled");
                    let old_id = pending.scan.id;
                    sqlx::query("INSERT INTO library_scan_files (scan_id, normalized_path, file_size, modified_at_ns) VALUES (?, 'partial.wav', 12, 1)")
                        .bind(old_id).execute(&pool).await.unwrap();
                    drop((pending, state));

                    let reopened = LibraryState::from_pool(pool.clone());
                    reopened.ensure_initialized().await.unwrap();
                    let stale_files: i64 = sqlx::query_scalar(
                        "SELECT COUNT(*) FROM library_scan_files WHERE scan_id=?",
                    )
                    .bind(old_id)
                    .fetch_one(&pool)
                    .await
                    .unwrap();
                    assert_eq!(stale_files, 0);
                    assert_eq!(
                        reopened.get_library_refresh(old_id).await.unwrap().status,
                        "interrupted"
                    );
                    assert_eq!(
                        reopened
                            .get_library_refresh(cancelled.scan.id)
                            .await
                            .unwrap()
                            .status,
                        "cancelled"
                    );
                    let before: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM songs")
                        .fetch_one(&pool)
                        .await
                        .unwrap();
                    assert_eq!(before, 0);
                    let roots = if reverse_retry {
                        [second, first]
                    } else {
                        [first, second]
                    };
                    for root in roots {
                        assert_eq!(
                            run_refresh(&reopened, root, Arc::new(AtomicBool::new(false)))
                                .await
                                .status,
                            "completed"
                        );
                    }
                    let published: Vec<(i64, i64)> = sqlx::query_as(
                        "SELECT root_id, COUNT(*) FROM songs GROUP BY root_id ORDER BY root_id",
                    )
                    .fetch_all(&pool)
                    .await
                    .unwrap();
                    assert_eq!(published, [(first, 1), (second, 1)]);
                    let observations = || {
                        sqlx::query_as::<_, (i64, i64)>(
                        "SELECT s.root_id, COUNT(*) FROM library_scan_files f JOIN library_scans s ON s.id=f.scan_id GROUP BY s.root_id ORDER BY s.root_id"
                    ).fetch_all(&pool)
                    };
                    assert_eq!(observations().await.unwrap(), published);
                    assert_eq!(
                        run_refresh(&reopened, first, Arc::new(AtomicBool::new(true)))
                            .await
                            .status,
                        "cancelled"
                    );
                    assert_eq!(observations().await.unwrap(), published);
                    let latest =
                        run_refresh(&reopened, first, Arc::new(AtomicBool::new(false))).await;
                    assert_eq!(latest.status, "completed");
                    assert_eq!(observations().await.unwrap(), published);
                    let retained: Vec<i64> = sqlx::query_scalar(
                        "SELECT f.scan_id FROM library_scan_files f JOIN library_scans s ON s.id=f.scan_id WHERE s.root_id=?"
                    ).bind(first).fetch_all(&pool).await.unwrap();
                    assert_eq!(retained, [latest.scan.id]);
                }
            }
        });
    }

    #[test]
    fn refresh_runs_discovery_preparation_and_atomic_apply_end_to_end() {
        tauri::async_runtime::block_on(async {
            let (pool, state, directory, root_id) = refresh_fixture().await;
            let track = directory.path().join("track.wav");
            write_wav(&track, 1, 64);

            let first = run_refresh(&state, root_id, Arc::new(AtomicBool::new(false))).await;
            let first_song: (String, i64, i64, String) = sqlx::query_as(
                "SELECT id, startTime, favorRating, dateAdded FROM songs WHERE root_id = ?",
            )
            .bind(root_id)
            .fetch_one(&pool)
            .await
            .expect("read first refreshed song");
            assert_eq!(first.status, "completed");
            assert_eq!(first.scan.updated, 1);
            assert_eq!(
                first.reconciliation.as_ref().map(|value| value.changed),
                Some(1)
            );

            sqlx::query(
                "UPDATE songs SET startTime = 23, favorRating = 2, dateAdded = 'preserved'",
            )
            .execute(&pool)
            .await
            .expect("set user song state");
            write_wav(&track, 2, 65);

            let second = run_refresh(&state, root_id, Arc::new(AtomicBool::new(false))).await;
            let second_song: (String, i64, i64, String) = sqlx::query_as(
                "SELECT id, startTime, favorRating, dateAdded FROM songs WHERE root_id = ?",
            )
            .bind(root_id)
            .fetch_one(&pool)
            .await
            .expect("read updated refreshed song");

            assert_eq!(second.status, "completed");
            assert_eq!(second.scan.updated, 1);
            assert_eq!(second_song.0, first_song.0);
            assert_eq!(second_song.1, 23);
            assert_eq!(second_song.2, 2);
            assert_eq!(second_song.3, "preserved");
            assert_eq!(
                sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM songs")
                    .fetch_one(&pool)
                    .await
                    .expect("count refreshed songs"),
                1
            );
        });
    }

    #[test]
    fn refresh_cancellation_and_metadata_failure_never_change_the_catalog() {
        tauri::async_runtime::block_on(async {
            let (pool, state, directory, root_id) = refresh_fixture().await;
            write_wav(&directory.path().join("cancelled.wav"), 1, 64);
            let cancelled = run_refresh(&state, root_id, Arc::new(AtomicBool::new(true))).await;
            assert_eq!(cancelled.status, "cancelled");
            assert!(cancelled.reconciliation.is_none());
            assert_eq!(
                sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM songs")
                    .fetch_one(&pool)
                    .await
                    .expect("count songs after cancellation"),
                0
            );

            std::fs::remove_file(directory.path().join("cancelled.wav"))
                .expect("remove cancelled fixture");
            std::fs::write(directory.path().join("invalid.wav"), [1, 2, 3])
                .expect("write invalid audio");
            let failed = run_refresh(&state, root_id, Arc::new(AtomicBool::new(false))).await;
            assert_eq!(failed.status, "failed");
            assert_eq!(
                failed
                    .reconciliation
                    .as_ref()
                    .map(|reconciliation| reconciliation.failed),
                Some(1)
            );
            assert_eq!(
                sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM songs")
                    .fetch_one(&pool)
                    .await
                    .expect("count songs after metadata failure"),
                0
            );
        });
    }

    #[test]
    fn refresh_enrollment_is_atomic_and_failed_publish_settles_the_root() {
        tauri::async_runtime::block_on(async {
            let (pool, state, directory, root_id) = refresh_fixture().await;
            sqlx::raw_sql(
                "CREATE TRIGGER fail_enrollment BEFORE INSERT ON library_refresh_runs
                    BEGIN SELECT RAISE(ABORT, 'fixture enrollment'); END;",
            )
            .execute(&pool)
            .await
            .unwrap();
            assert!(state
                .scanner
                .begin(root_id, Arc::new(AtomicBool::new(false)))
                .await
                .is_err());
            assert_eq!(
                sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM library_scans")
                    .fetch_one(&pool)
                    .await
                    .unwrap(),
                0
            );
            sqlx::raw_sql(
                "DROP TRIGGER fail_enrollment;
                 CREATE TRIGGER fail_publish BEFORE INSERT ON songs
                    BEGIN SELECT RAISE(ABORT, 'fixture publish'); END;",
            )
            .execute(&pool)
            .await
            .unwrap();
            write_wav(&directory.path().join("track.wav"), 1, 64);
            let cancelled = Arc::new(AtomicBool::new(false));
            let task = state
                .scanner
                .begin(root_id, cancelled.clone())
                .await
                .unwrap();
            let scan_id = task.scan.id;
            state.active_refreshes.0.lock().unwrap().insert(
                scan_id,
                ActiveRefresh {
                    cancelled: cancelled.clone(),
                    root_id,
                },
            );
            let (failed, error) = state.run_refresh(task, cancelled, None).await;
            assert!(error.is_some());
            assert_eq!(failed.status, "failed");
            assert_eq!(state.get_library_refresh(scan_id).await.unwrap(), failed);
            assert!(!state
                .active_refreshes
                .0
                .lock()
                .unwrap()
                .contains_key(&scan_id));
            assert_eq!(
                sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM songs")
                    .fetch_one(&pool)
                    .await
                    .unwrap(),
                0
            );

            sqlx::query("DROP TRIGGER fail_publish")
                .execute(&pool)
                .await
                .unwrap();
            assert_eq!(
                run_refresh(&state, root_id, Arc::new(AtomicBool::new(false)))
                    .await
                    .status,
                "completed"
            );
        });
    }

    #[test]
    fn refresh_contract_serializes_stable_nested_status() {
        let refresh = LibraryRefresh::new(
            LibraryScan {
                id: 7,
                root_id: 3,
                status: "running".to_owned(),
                started_at: "now".to_owned(),
                completed_at: None,
                discovered: 2,
                updated: 0,
                unavailable: 0,
                failed: 0,
                error_summary: None,
            },
            None,
            true,
        );
        let value = serde_json::to_value(refresh).expect("serialize refresh");
        assert_eq!(value["status"], "running");
        assert_eq!(value["scan"]["rootId"], 3);
        assert!(value["reconciliation"].is_null());
    }

    #[test]
    fn latest_refresh_listing_returns_persisted_root_state() {
        tauri::async_runtime::block_on(async {
            let (pool, state, directory, root_id) = refresh_fixture().await;
            assert!(state
                .list_library_refreshes()
                .await
                .expect("list empty refresh state")
                .is_empty());
            write_wav(&directory.path().join("track.wav"), 1, 64);
            let insert_legacy_scan = || {
                sqlx::query("INSERT INTO library_scans (root_id, status) VALUES (?, 'completed')")
                    .bind(root_id)
                    .execute(&pool)
            };
            insert_legacy_scan()
                .await
                .expect("insert legacy standalone scan");
            assert!(state
                .list_library_refreshes()
                .await
                .expect("ignore standalone scan")
                .is_empty());
            let completed = run_refresh(&state, root_id, Arc::new(AtomicBool::new(false))).await;
            insert_legacy_scan()
                .await
                .expect("insert newer legacy standalone scan");

            assert_eq!(
                state
                    .list_library_refreshes()
                    .await
                    .expect("list latest refresh"),
                vec![completed]
            );
        });
    }
}
