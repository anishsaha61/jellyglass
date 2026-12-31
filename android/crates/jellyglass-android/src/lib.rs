//! The only crate that knows about Android. Kotlin calls the `Java_..._Native_*` functions in
//! `exports`; Rust calls back through the static methods of Kotlin's `Bridge` (see `bridge`).
//!
//! The runtime belongs to the process: `JellyglassApp.onCreate` starts it, Activities, the player
//! and the download service come and go.

mod bridge;
mod exports;
mod platform;
mod render;
mod sys;

use bridge::Bridge;
use jellyglass_app::{
    core::{http::tls_client_config, images::Artwork, playback::Decoders, session::SecretStore, DeviceInfo},
    downloads::{self, http::ReqwestTransport, DownloadEngine},
    store::Store,
    updates::{Package, Source},
    App, Msg, Ports, SelfUpdate,
};
use jellyglass_ui::Insets;
use serde::Deserialize;
use std::{
    path::{Path, PathBuf},
    sync::{Arc, Condvar, Mutex, MutexGuard, OnceLock},
};

static RUNTIME: OnceLock<Runtime> = OnceLock::new();

pub(crate) struct Runtime {
    bridge: Arc<Bridge>,
    inbox: Mutex<Inbox>,
    /// Signalled when the inbox changes, and when the render thread has let go of a surface.
    signal: Condvar,
    app: OnceLock<Arc<App>>,
    /// What happened before the app was ready to hear it.
    early: Mutex<Vec<Msg>>,
}

/// What Java's main thread leaves for the render thread.
#[derive(Default)]
struct Inbox {
    events: Vec<egui::Event>,
    /// Sent one frame later: egui forgets the finger's speed when the pointer leaves.
    lifted: bool,
    /// Of that finger, pixels per second.
    speed: egui::Vec2,
    backs: u32,
    insets_px: [f32; 5],
    size: [u32; 2],
    density: f32,
    window: Option<sys::Window>,
    /// Counts surfaces, so that a new one is noticed even at the same size.
    window_serial: u32,
    /// The render thread is using a window.
    in_use: bool,
    dirty: bool,
}

/// From Kotlin at startup.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Startup {
    files_dir: PathBuf,
    private_dir: PathBuf,
    cache_dir: PathBuf,
    device_name: String,
    device_id: String,
    version: String,
    decoders: Vec<String>,
    installed: Package,
    /// Empty, except in the build for `ci/update.sh`.
    test_releases: String,
}

impl Runtime {
    fn get() -> Option<&'static Self> {
        RUNTIME.get()
    }

    fn inbox(&self) -> MutexGuard<'_, Inbox> {
        self.inbox.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn change(&self, f: impl FnOnce(&mut Inbox)) {
        let mut inbox = self.inbox();
        f(&mut inbox);
        inbox.dirty = true;
        drop(inbox);
        self.signal.notify_all();
    }

    /// Never blocks on I/O. Messages keep their order, also those from before the app exists.
    fn send(&self, msg: Msg) {
        let mut early = self.early.lock().unwrap_or_else(|e| e.into_inner());
        match self.app.get() {
            Some(app) => app.send(msg),
            None => early.push(msg),
        }
    }

    fn set_app(&self, app: Arc<App>) {
        let mut early = self.early.lock().unwrap_or_else(|e| e.into_inner());
        early.drain(..).for_each(|m| app.send(m));
        let _ = self.app.set(app);
    }
}

/// Unix milliseconds.
fn now() -> i64 {
    jellyglass_ui::now()
}

/// Quick: runs on Java's main thread.
fn init(bridge: Bridge) {
    let _ = RUNTIME.set(Runtime { bridge: Arc::new(bridge), inbox: Mutex::default(), signal: Condvar::new(), app: OnceLock::new(), early: Mutex::default() });
}

/// Opens everything on disk, so not on the main thread. The TLS verifier must be ready.
fn start(startup: Startup) {
    let Some(r) = Runtime::get().filter(|r| r.app.get().is_none()) else { return };
    let (store, database_reset) = match Store::open(&startup.files_dir.join("jellyglass.db")) {
        Ok((store, reset)) => {
            if let Some(reset) = &reset {
                log::error!("database replaced: {}", reset.reason);
            }
            (store, reset.is_some())
        }
        Err(e) => {
            // E.g. a full disk. Nothing will be remembered, but the app works.
            log::error!("no database: {e}");
            match Store::open_in_memory() {
                Ok(store) => (store, false),
                Err(e) => return log::error!("no database in memory either: {e}"),
            }
        }
    };
    let engine = open_engine(&startup.private_dir.join("downloads")).inspect_err(|e| log::error!("no downloads: {e}")).ok();
    let artwork = Arc::new(Artwork::new(startup.private_dir.join("artwork")));
    let wake = Arc::new(|| {
        if let Some(r) = Runtime::get() {
            r.change(|_| ());
        }
    });
    let version = format!("{} (build {})", startup.version, startup.installed.version_code);
    let source = match startup.test_releases.as_str() {
        "" => Some(Source::github()),
        url => Source::test(url).filter(|_| url.starts_with("https://")),
    };
    let platform = Arc::new(platform::Android { bridge: r.bridge.clone() });
    let self_update = source.map(|source| SelfUpdate { installed: startup.installed, source, dir: startup.cache_dir.join("updates"), installer: platform.clone() });
    let app = Arc::new(App::new(
        Ports {
            platform: platform.clone(),
            secrets: Arc::new(Secrets { dir: startup.private_dir.join("secrets"), bridge: r.bridge.clone() }),
            store,
            database_reset,
            engine: engine.map(Arc::new),
            artwork: artwork.clone(),
            device: DeviceInfo { name: startup.device_name, id: startup.device_id, version: startup.version },
            decoders: Decoders::from_mime_types(startup.decoders.iter().map(String::as_str)),
            self_update,
        },
        wake.clone(),
    ));
    r.set_app(app.clone());
    let config = move || jellyglass_ui::Config {
        app,
        artwork,
        cache_dir: startup.cache_dir,
        fonts: sys::fonts(),
        version,
        host: platform,
        wake,
        // `adb shell setprop debug.jellyglass.trace 1`, for tests: logs where the buttons are.
        trace: sys::property(c"debug.jellyglass.trace") == "1",
    };
    std::thread::Builder::new().name("jg-render".into()).spawn(move || render::run(config())).expect("spawn render thread");
}

fn open_engine(dir: &Path) -> Result<DownloadEngine, String> {
    let tls = tls_client_config().map_err(|e| e.to_string())?;
    let transport = ReqwestTransport::with_rustls_config(tls).map_err(|e| e.to_string())?;
    // Enabled only while the foreground service runs.
    let config = downloads::Config { start_enabled: false, ..downloads::Config::new(dir) };
    DownloadEngine::open(config, Arc::new(transport)).map_err(|e| e.to_string())
}

/// Files encrypted with a key that never leaves the Android Keystore.
struct Secrets {
    dir: PathBuf,
    bridge: Arc<Bridge>,
}

impl SecretStore for Secrets {
    fn load(&self, name: &str) -> Option<String> {
        self.bridge.decrypt(&std::fs::read_to_string(self.dir.join(name)).ok()?)
    }

    fn save(&self, name: &str, value: &str) -> Result<(), String> {
        let sealed = self.bridge.encrypt(value).ok_or("Android Keystore refused")?;
        let tmp = self.dir.join(format!("{name}.tmp"));
        std::fs::create_dir_all(&self.dir).and_then(|_| std::fs::write(&tmp, sealed)).and_then(|_| std::fs::rename(&tmp, self.dir.join(name))).map_err(|e| e.to_string())
    }

    fn clear(&self, name: &str) {
        let _ = std::fs::remove_file(self.dir.join(name));
    }
}

pub(crate) fn insets(px: [f32; 5], density: f32) -> Insets {
    let [top, bottom, keyboard, left, right] = px.map(|v| v / density.max(0.1));
    Insets { top, bottom, keyboard, left, right }
}
