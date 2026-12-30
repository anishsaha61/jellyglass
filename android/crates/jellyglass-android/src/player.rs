//! The current playback. The player Activity knows only a number; ids, token and server stay here.

use crate::Runtime;
use jellyglass_core::{
    playback::{prepare, report, Conversion, Decoders, PlayOptions, PlayRequest, Playback, PlayerState, Prepared, Report},
    Client,
};
use jellyglass_ui::Host;
use std::sync::{mpsc, Mutex, OnceLock};

struct Active {
    id: i32,
    client: Client,
    playback: Playback,
    request: PlayRequest,
}

type Job = (Client, Playback, Report, PlayerState);

pub struct Players {
    active: Mutex<Option<Active>>,
    next: Mutex<i32>,
    reports: mpsc::Sender<Job>,
    decoders: OnceLock<Decoders>,
}

impl Players {
    pub fn new() -> Self {
        let (reports, jobs) = mpsc::channel::<Job>();
        // One thread, so that "stopped" can never overtake an older "progress".
        std::thread::Builder::new()
            .name("jg-reports".into())
            .spawn(move || {
                for (client, playback, kind, state) in jobs {
                    if let Err(e) = report(&client, &playback, kind, state) {
                        log::warn!("playback report {kind:?}: {e}");
                    }
                    if kind == Report::Stop {
                        if let Some(t) = Runtime::get().and_then(|r| r.tasks.get()) {
                            t.reply(|app| app.refresh_after_change());
                        }
                    }
                }
            })
            .expect("spawn report thread");
        Self { active: Mutex::default(), next: Mutex::new(1), reports, decoders: OnceLock::new() }
    }

    pub fn set_decoders(&self, d: Decoders) {
        let _ = self.decoders.set(d);
    }

    fn begin(&self, client: Client, playback: Playback, request: PlayRequest) -> i32 {
        let id = {
            let mut next = self.next.lock().unwrap_or_else(|e| e.into_inner());
            *next += 1;
            *next
        };
        *self.active.lock().unwrap_or_else(|e| e.into_inner()) = Some(Active { id, client, playback, request });
        id
    }

    fn with<T>(&self, id: i32, f: impl FnOnce(&mut Active) -> T) -> Option<T> {
        self.active.lock().unwrap_or_else(|e| e.into_inner()).as_mut().filter(|a| a.id == id).map(f)
    }

    pub fn request(&self, id: i32) -> Option<String> {
        self.with(id, |a| serde_json::to_string(&a.request).ok())?
    }

    pub fn event(&self, id: i32, kind: i32, position_ms: i64, paused: bool, audio: i32, subtitle: i32) {
        let kind = match kind {
            0 => Report::Start,
            1 => Report::Progress,
            _ => Report::Stop,
        };
        let state = PlayerState { position_ms, paused, audio_index: track(audio), subtitle_index: track(subtitle) };
        self.with(id, |a| {
            let _ = self.reports.send((a.client.clone(), a.playback.clone(), kind, state));
        });
    }

    pub fn convert(&self, id: i32, level: i32, position_ms: i64, audio: i32, subtitle: i32) -> String {
        let Some((client, playback)) = self.with(id, |a| (a.client.clone(), a.playback.clone())) else { return String::new() };
        let opts = PlayOptions {
            start_ms: Some(position_ms),
            conversion: if level >= 2 { Conversion::Video } else { Conversion::Audio },
            audio_index: track(audio),
            subtitle_index: track(subtitle),
        };
        match prepare(&client, self.decoders.get_or_init(Decoders::default), &playback.item.id, opts) {
            Ok(Prepared::Ready(ready)) => {
                let (new, request) = *ready;
                // Lets the server end the conversion we are leaving.
                if playback.transcoding {
                    self.event(id, 2, position_ms, true, audio, subtitle);
                }
                let json = serde_json::to_string(&request).unwrap_or_default();
                self.with(id, |a| {
                    a.playback = new;
                    a.request = request;
                });
                json
            }
            Ok(Prepared::AskForVideoConversion) => "ask".into(),
            Err(e) => {
                log::warn!("conversion: {e}");
                String::new()
            }
        }
    }
}

fn track(index: i32) -> Option<i32> {
    (index >= 0).then_some(index)
}

pub struct AndroidHost;

impl Host for AndroidHost {
    fn start_player(&self, client: Client, playback: Playback, request: PlayRequest) {
        if let Some(r) = Runtime::get() {
            let id = r.player.begin(client, playback, request);
            r.bridge.start_player(id);
        }
    }

    fn leave(&self) {
        if let Some(r) = Runtime::get() {
            r.bridge.leave();
        }
    }

    fn clipboard(&self) -> Option<String> {
        Runtime::get()?.bridge.clipboard()
    }
}
