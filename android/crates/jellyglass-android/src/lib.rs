//! The only crate that knows about Android. Kotlin calls the `Java_..._Native_*` functions in
//! `exports`; Rust calls back through the static methods of Kotlin's `Bridge` (see `bridge`).
//!
//! The runtime belongs to the process: `JellyglassApp.onCreate` starts it, Activities come and go.

mod bridge;
mod exports;
mod player;
mod render;
mod sys;

use bridge::Bridge;
use jellyglass_core::{playback::Decoders, session::SecretStore, DeviceInfo};
use jellyglass_ui::{tasks::Tasks, Insets};
use serde::Deserialize;
use std::{
    path::PathBuf,
    sync::{Arc, Condvar, Mutex, MutexGuard, OnceLock},
};

static RUNTIME: OnceLock<Runtime> = OnceLock::new();

pub(crate) struct Runtime {
    bridge: Arc<Bridge>,
    inbox: Mutex<Inbox>,
    /// Signalled when the inbox changes, and when the render thread has let go of a surface.
    signal: Condvar,
    player: player::Players,
    tasks: OnceLock<Tasks>,
}

/// What Java's main thread leaves for the render thread.
#[derive(Default)]
struct Inbox {
    events: Vec<egui::Event>,
    /// Sent one frame later: egui forgets the finger's speed when the pointer leaves.
    lifted: bool,
    backs: u32,
    insets_px: [f32; 3],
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
    private_dir: PathBuf,
    cache_dir: PathBuf,
    device_name: String,
    device_id: String,
    version: String,
    decoders: Vec<String>,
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
}

fn start(bridge: Bridge, startup: Startup) {
    let bridge = Arc::new(bridge);
    let runtime = Runtime { bridge: bridge.clone(), inbox: Mutex::default(), signal: Condvar::new(), player: player::Players::new(), tasks: OnceLock::new() };
    if RUNTIME.set(runtime).is_err() {
        return; // already running
    }
    let config = move || jellyglass_ui::Config {
        device: DeviceInfo { name: startup.device_name, id: startup.device_id, version: startup.version },
        cache_dir: startup.cache_dir,
        fonts: sys::fonts(),
        decoders: Decoders::from_mime_types(startup.decoders.iter().map(String::as_str)),
        secrets: Arc::new(Secrets { dir: startup.private_dir.join("secrets"), bridge: bridge.clone() }),
        host: Arc::new(player::AndroidHost),
        wake: Arc::new(|| {
            if let Some(r) = Runtime::get() {
                r.change(|_| ());
            }
        }),
    };
    std::thread::Builder::new().name("jg-render".into()).spawn(move || render::run(config())).expect("spawn render thread");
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

pub(crate) fn insets(px: [f32; 3], density: f32) -> Insets {
    let [top, bottom, keyboard] = px.map(|v| v / density.max(0.1));
    Insets { top, bottom, keyboard }
}
