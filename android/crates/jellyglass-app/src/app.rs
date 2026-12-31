//! The running app: state, message loop and effect runner, owned by the process.

use crate::{msg::Msg, runner::Runner, state::State, update::update};
use jellyglass_arr::{ArrClient, Service};
use jellyglass_core::{
    images::Artwork, playback::Decoders, session::SecretStore, Client, DeviceInfo,
};
use jellyglass_downloads::{DownloadEngine, Event};
use jellyglass_store::Store;
use jellyglass_updates::{Package, Source};
use std::{
    collections::VecDeque,
    path::{Path, PathBuf},
    sync::{Arc, Condvar, Mutex, MutexGuard},
};

/// What only Android can do. Calls come from Rust threads and must not wait for the main thread:
/// post to its looper and return.
pub trait Platform: Send + Sync {
    /// Open `PlayerActivity` with this id. It then fetches [`App::play_request`].
    fn launch_player(&self, session_id: &str) -> Result<(), String>;
    /// For a player that sent `Msg::PlayerRestored`: `play_request` has an answer now.
    fn player_ready(&self, session_id: &str);
    fn close_player(&self, session_id: &str);
    /// Answered by `Msg::DownloadServiceStarted` or `DownloadServiceStopped`.
    fn start_download_service(&self) -> Result<(), String>;
    fn stop_download_service(&self);
    fn move_to_back(&self);
}

/// Installing a new version of the app itself. Decides nothing; what may be installed is checked
/// before.
pub trait Installer: Send + Sync {
    /// What Android reads from this APK file. May take a moment.
    fn inspect(&self, apk: &Path) -> Result<Package, String>;
    /// Give the file to Android, unless its SHA-256 has changed. Returns at once; answered by
    /// `Msg::AppInstall`, if the update does not end this process first.
    fn install(&self, apk: &Path, sha256: &str);
    fn cancel(&self);
    /// Open Android's page where the user allows this app to install apps.
    fn ask_permission(&self);
}

/// What the app needs to update itself.
pub struct SelfUpdate {
    pub installed: Package,
    pub source: Source,
    /// For downloaded APKs. Android may empty it.
    pub dir: PathBuf,
    pub installer: Arc<dyn Installer>,
}

pub struct Ports {
    pub platform: Arc<dyn Platform>,
    pub secrets: Arc<dyn SecretStore>,
    pub store: Store,
    /// `Store::open` had to start an empty database.
    pub database_reset: bool,
    /// Opened with `start_enabled = false`. `None` if it could not be opened.
    pub engine: Option<Arc<DownloadEngine>>,
    /// Pictures of downloaded items. Not in the cache directory, which Android may empty.
    pub artwork: Arc<Artwork>,
    pub device: DeviceInfo,
    pub decoders: Decoders,
    /// `None`: no part of the app mentions updates.
    pub self_update: Option<SelfUpdate>,
}

/// Messages waiting for `update`.
#[derive(Default)]
pub(crate) struct Inbox {
    queue: Mutex<(VecDeque<Msg>, bool)>,
    filled: Condvar,
}

pub(crate) fn lock<T: ?Sized>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

impl Inbox {
    pub fn push(&self, msg: Msg) {
        let mut q = lock(&self.queue);
        // Of several progress events of one download only the newest matters.
        if let Msg::DownloadEvent(Event::Progress { job }) = &msg {
            let same =
                q.0.iter_mut()
                    .rev()
                    .find(|m| matches!(m, Msg::Jobs { .. } | Msg::DownloadEvent(_)));
            if let Some(Msg::DownloadEvent(Event::Progress { job: old })) = same {
                if old.id == job.id {
                    *old = job.clone();
                    return;
                }
            }
        }
        q.0.push_back(msg);
        self.filled.notify_one();
    }

    /// Everything that is waiting, or `None` once closed.
    fn wait(&self) -> Option<VecDeque<Msg>> {
        let mut q = lock(&self.queue);
        loop {
            if q.1 {
                return None;
            }
            if !q.0.is_empty() {
                return Some(std::mem::take(&mut q.0));
            }
            q = self.filled.wait(q).unwrap_or_else(|e| e.into_inner());
        }
    }

    fn close(&self) {
        lock(&self.queue).1 = true;
        self.filled.notify_all();
    }
}

/// Create once per process, from `Application.onCreate`. All methods may be called from any thread.
///
/// `update` runs on this type's own thread rather than the UI thread, because player reports and
/// download events must be handled while no Activity (and so no UI thread) exists.
pub struct App {
    state: Arc<Mutex<State>>,
    inbox: Arc<Inbox>,
    runner: Arc<Runner>,
}

impl App {
    /// `wake` is called after every change; it should request a redraw and return at once.
    pub fn new(ports: Ports, wake: Arc<dyn Fn() + Send + Sync>) -> Self {
        let inbox = Arc::new(Inbox::default());
        let state = Arc::new(Mutex::new(State::default()));
        let runner = Runner::new(ports, inbox.clone());
        inbox.push(Msg::Started);
        let (s, i, r) = (state.clone(), inbox.clone(), runner.clone());
        std::thread::Builder::new()
            .name("jg-app".into())
            .spawn(move || {
                while let Some(msgs) = i.wait() {
                    let mut effects = Vec::new();
                    {
                        let mut state = lock(&s);
                        for m in msgs {
                            effects.extend(update(&mut state, m));
                        }
                    }
                    // Outside the lock: some of these call into Java.
                    effects.into_iter().for_each(|e| r.run(e));
                    wake();
                }
            })
            .expect("spawn app thread");
        Self {
            state,
            inbox,
            runner,
        }
    }

    /// Never blocks on I/O, so it is safe on Java's main thread.
    pub fn send(&self, msg: Msg) {
        self.inbox.push(msg);
    }

    /// Look at the state, e.g. to draw a frame. `update` waits meanwhile, so do nothing slow and do
    /// not call into Java in `f`.
    pub fn read<T>(&self, f: impl FnOnce(&State) -> T) -> T {
        f(&lock(&self.state))
    }

    /// JSON for the player: core's `PlayRequest` plus `v`, `sessionId` and `lessGlass`. Contains the access
    /// token: hand it over through JNI only. `None`: unknown (anymore), send `Msg::PlayerRestored`.
    pub fn play_request(&self, session_id: &str) -> Option<String> {
        let mut request: serde_json::Value = serde_json::from_str(&self.runner.play_request(session_id)?).ok()?;
        request["lessGlass"] = self.read(|s| s.settings.reduce_glass).into();
        Some(request.to_string())
    }

    /// For the image pipeline. `None` when signed out.
    pub fn client(&self) -> Option<Client> {
        self.runner.client()
    }

    /// For posters from Radarr and Sonarr (`ArrClient::image_source`, `fetch_image`).
    pub fn arr(&self, service: Service) -> Option<ArrClient> {
        self.runner.arr(service)
    }

    /// For posters from Seerr (`seerr::Client::poster`).
    pub fn seerr(&self) -> Option<jellyglass_seerr::Client> {
        self.runner.seerr()
    }
}

impl Drop for App {
    fn drop(&mut self) {
        self.inbox.close();
    }
}
