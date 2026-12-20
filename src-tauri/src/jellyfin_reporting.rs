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

    pub(super) fn recent(&self) -> VecDeque<Stream> {
        self.0.lock().map(|items| items.clone()).unwrap_or_default()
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
