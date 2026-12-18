use super::{JellyfinState, MusicItem, Session};
use std::{
    collections::VecDeque,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::sync::{mpsc, oneshot};

const PROGRESS_INTERVAL: Duration = Duration::from_secs(10);

// Only an authorized Desktop audio request can supply a reporting target. Queue
// references and cover lookups never do.
#[derive(Default, Clone)]
pub(super) struct DesktopStreams(Arc<Mutex<VecDeque<Stream>>>);

#[derive(Clone)]
pub(super) struct Stream {
    pub id: String,
    pub direct: bool,
    pub metadata: Arc<MusicItem>,
}

impl DesktopStreams {
    pub(super) fn remember(&self, stream: Stream) {
        if let Ok(mut streams) = self.0.lock() {
            streams.retain(|item| item.id != stream.id);
            streams.push_front(stream);
            streams.truncate(4);
        }
    }

    pub(super) fn get(&self, id: &str) -> Option<Stream> {
        self.0
            .lock()
            .ok()?
            .iter()
            .find(|item| item.id == id)
            .cloned()
    }
}

struct Target {
    session: Session,
    stream: Stream,
    item: String,
    play_id: String,
}

struct Active {
    target: Arc<Target>,
    position_ms: u64,
    paused: bool,
    sent_at: Instant,
}

enum Event {
    Start,
    Progress,
    Stop { failed: bool },
}

enum Message {
    Send(Arc<Target>, Event, u64, bool),
    Drain(oneshot::Sender<()>),
}

pub(crate) struct Reporter {
    jellyfin: JellyfinState,
    active: Option<Active>,
    sender: mpsc::Sender<Message>,
}

impl Reporter {
    pub fn new(jellyfin: JellyfinState) -> Self {
        let (sender, mut receiver) = mpsc::channel(32);
        tauri::async_runtime::spawn(async move {
            while let Some(message) = receiver.recv().await {
                match message {
                    Message::Drain(done) => {
                        let _ = done.send(());
                    }
                    Message::Send(target, event, position, paused) => {
                        target.report(event, position, paused).await;
                    }
                }
            }
        });
        Self {
            jellyfin,
            active: None,
            sender,
        }
    }

    fn target(&self, id: &str) -> Option<Target> {
        let connection = self.jellyfin.connection.try_read().ok()?;
        let session = connection.session.as_ref()?;
        let stream = session.desktop_streams.get(id)?;
        let (_, item) = session.parse_identity(&stream.metadata.id).ok()?;
        let mut random = [0; 16];
        getrandom::fill(&mut random).ok()?;
        Some(Target {
            session: session.clone(),
            item: item.to_owned(),
            stream,
            play_id: hex::encode(random),
        })
    }

    pub fn playing(&mut self, id: &str, position: u64) {
        if self.active.as_ref().is_some_and(|active| {
            active.target.stream.id == id && !active.target.session.cancel.is_cancelled()
        }) {
            self.observe(position, false, false);
            return;
        }
        self.finish(false);
        // Never stall playback behind the network. Reserve a slot for the last stop.
        if self.sender.capacity() < 2 {
            return;
        }
        let Some(target) = self.target(id).map(Arc::new) else {
            return;
        };
        if self
            .sender
            .try_send(Message::Send(target.clone(), Event::Start, position, false))
            .is_ok()
        {
            self.active = Some(Active {
                target,
                position_ms: position,
                paused: false,
                sent_at: Instant::now(),
            });
        }
    }

    pub fn observe(&mut self, position: u64, paused: bool, seek: bool) {
        let Some(active) = &mut self.active else {
            return;
        };
        active.position_ms = position;
        if !seek
            && active.paused == paused
            && (paused || active.sent_at.elapsed() < PROGRESS_INTERVAL)
        {
            return;
        }
        if self.sender.capacity() > 1
            && self
                .sender
                .try_send(Message::Send(
                    active.target.clone(),
                    Event::Progress,
                    position,
                    paused,
                ))
                .is_ok()
        {
            active.paused = paused;
            active.sent_at = Instant::now();
        }
    }

    pub fn finish(&mut self, failed: bool) {
        if let Some(active) = self.active.take() {
            let _ = self.sender.try_send(Message::Send(
                active.target,
                Event::Stop { failed },
                active.position_ms,
                active.paused,
            ));
        }
    }

    pub fn drain(&self) -> Option<oneshot::Receiver<()>> {
        let (tx, rx) = oneshot::channel();
        self.sender.try_send(Message::Drain(tx)).ok()?;
        Some(rx)
    }
}

impl Target {
    async fn report(&self, event: Event, position: u64, paused: bool) {
        let path = match event {
            Event::Start => "Sessions/Playing",
            Event::Progress => "Sessions/Playing/Progress",
            Event::Stop { .. } => "Sessions/Playing/Stopped",
        };
        let Ok(request) = self
            .session
            .request_with_method(reqwest::Method::POST, path)
        else {
            return;
        };
        let mut body = serde_json::json!({
            "ItemId": self.item,
            "MediaSourceId": self.item,
            "PlaySessionId": self.play_id,
            "PositionTicks": position.saturating_mul(10_000).min(i64::MAX as u64),
        });
        if let Event::Stop { failed } = event {
            body["Failed"] = failed.into();
        } else {
            body["IsPaused"] = paused.into();
            body["CanSeek"] = true.into();
            let direct = self
                .session
                .desktop_streams
                .get(&self.stream.id)
                .map_or(self.stream.direct, |stream| stream.direct);
            body["PlayMethod"] = if direct { "DirectPlay" } else { "Transcode" }.into();
        }
        tokio::select! {
            biased;
            _ = self.session.cancel.cancelled() => {}
            _ = request.json(&body).timeout(Duration::from_secs(2)).send() => {}
        }
    }
}

pub(crate) struct SharedTrack {
    pub metadata: Arc<MusicItem>,
    pub identity: Option<(String, String, String)>,
    pub cancelled: tokio_util::sync::CancellationToken,
}

pub(crate) struct TransferAccount {
    pub key: String,
    pub server_id: String,
    pub user_id: String,
    pub grant: tokio_util::sync::CancellationToken,
    session: Session,
}

impl TransferAccount {
    pub fn item_id<'a>(&self, id: &'a str) -> Option<&'a str> {
        self.session.parse_identity(id).ok().map(|(_, item)| item)
    }

    // Resolve raw IDs against this account's actual music roots. Never accept
    // a URL, library, or a desktop identifier supplied by the other device.
    pub async fn resolve(&self, ids: &[&str]) -> Option<(Vec<String>, u64)> {
        let session = &self.session;
        let mut found = std::collections::HashMap::new();
        if let Ok(streams) = session.desktop_streams.0.lock() {
            for stream in streams.iter() {
                if let Some(item) = self.item_id(&stream.id) {
                    found.insert(
                        item.to_owned(),
                        (
                            stream.id.clone(),
                            stream.metadata.audio.as_ref().map_or(0, |a| a.duration_ms),
                        ),
                    );
                }
            }
        }
        let missing: Vec<_> = ids
            .iter()
            .copied()
            .filter(|id| !found.contains_key(*id))
            .collect();
        if !missing.is_empty() {
            let roots = JellyfinState::music_roots(session).await.ok()?;
            let roots: Vec<_> = roots.iter().map(String::as_str).collect();
            let tracks = JellyfinState::library_items_by_id::<super::Item>(
                session, &roots, missing, "Audio", false,
            )
            .await
            .ok()?;
            for (root, item) in tracks {
                let track_id = session.identity(&root, &item.id);
                found.insert(
                    item.id,
                    (track_id, item.run_time_ticks.unwrap_or_default() / 10_000),
                );
            }
        }
        let duration = found.get(*ids.first()?)?.1;
        let order = ids
            .iter()
            .map(|id| Some(found.get(*id)?.0.clone()))
            .collect::<Option<Vec<_>>>()?;
        Some((order, duration))
    }
}

impl JellyfinState {
    pub(crate) async fn transfer_account(&self) -> Option<TransferAccount> {
        let session = self.connection.read().await.session.clone()?;
        let super::AccountIdentity::Verified(account) = &session.identity else {
            return None;
        };
        let grant = session.phone_access.clone()?;
        if grant.is_cancelled() {
            return None;
        }
        // Restoring this sign-in keeps the grant. Reconnecting, even as the
        // same user, issues a new namespace and requires fresh phone consent.
        use sha2::{Digest, Sha256};
        let binding = Sha256::digest(format!("{}:{}", account.key, session.namespace));
        Some(TransferAccount {
            key: hex::encode(&binding[..16]),
            server_id: account.server_id.clone(),
            user_id: session.user.clone(),
            grant,
            session,
        })
    }

    // Polling the companion must never trigger sign-in, a catalog refresh or a
    // request to Jellyfin. Only use authorized streams or a currently leased index.
    pub(crate) async fn shared_track(&self, id: &str) -> Option<SharedTrack> {
        let session = self.connection.try_read().ok()?.session.as_ref()?.clone();
        let grant = session.phone_access.clone()?;
        let (library, item) = session.parse_identity(id).ok()?;
        let canonical = session.identity(library, item);
        let metadata = if let Some(stream) = session.desktop_streams.get(id) {
            stream.metadata
        } else {
            let catalog = self.catalog.as_ref()?;
            Self::require_catalog_lease(&session, library).await.ok()?;
            let value = catalog
                .item(&session.source_id(library), &canonical, "tracks")
                .await
                .ok()??;
            Self::require_catalog_lease(&session, library).await.ok()?;
            Arc::new(value)
        };
        if metadata.id != canonical || grant.is_cancelled() {
            return None;
        }
        let identity = match session.identity {
            super::AccountIdentity::Verified(account) => {
                Some((account.server_id, session.user, item.to_owned()))
            }
            super::AccountIdentity::Legacy(_) => None,
        };
        Some(SharedTrack {
            metadata,
            identity,
            cancelled: grant,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::jellyfin::{
        integration_tests::{fixture, tracks},
        DesktopAudioRequest,
    };

    #[test]
    fn periodic_progress_is_bounded_and_failures_stop_only_the_current_play() {
        tauri::async_runtime::block_on(async {
            let (state, fixture, task) = fixture().await;
            let track = state.query(tracks("a1")).await.unwrap().items[0].id.clone();
            state
                .desktop_audio(
                    &track,
                    DesktopAudioRequest {
                        start_ms: None,
                        stream_id: Some("load".into()),
                    },
                    &Default::default(),
                )
                .await
                .unwrap();
            let mut reporter = Reporter::new(state);
            reporter.playing(&track, 3000);
            reporter.observe(4000, false, false);
            reporter.active.as_mut().unwrap().sent_at -= PROGRESS_INTERVAL;
            reporter.observe(13000, false, false);
            reporter.observe(14000, false, false);
            reporter.finish(true);
            reporter.finish(true);
            reporter.drain().unwrap().await.unwrap();
            let reports = fixture.reports.lock().unwrap();
            assert_eq!(reports.len(), 3);
            assert_eq!(reports[0].1["PositionTicks"], 30_000_000);
            assert_eq!(reports[1].0, "/Sessions/Playing/Progress");
            assert_eq!(reports[1].1["PositionTicks"], 130_000_000);
            assert_eq!(reports[2].1["PositionTicks"], 140_000_000);
            assert_eq!(reports[2].1["Failed"], true);
            task.abort();
        });
    }
}
