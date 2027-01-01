//! Drive the real app against a Jellyfin server and write PNGs of each screen at phone size.
//! `cargo run -p jellyglass-ui --example shot -- http://127.0.0.1:8196 OUTDIR` (user demo / demo)
//! With `home` as a third argument: only the home page, on phones and tablets, both ways up.
//! With `update ADDRESS`: only updates of the app, against `ci/fake_releases.py DIR PORT http` at that address.
//! With `qbit ADDRESS`: only qBittorrent, against `ci/fake_qbit.py` at that address.

use egui::{pos2, vec2, Event, Key, PointerButton, Pos2, RawInput, Rect};
use jellyglass_app::{
    core::{http::tls_client_config, images::Artwork, playback::Decoders, playback::PlayerState, session::FileStore, DeviceInfo},
    downloads::{http::ReqwestTransport, DownloadEngine},
    store::Store,
    updates::{Package, Source, APP_ID},
    App, InstallResult, Installer, Msg, Platform, PlayerEvent, Ports, SelfUpdate, State, UpdateCmd, UpdateStage,
};
use jellyglass_ui::{gpu, Config, Frame, Host, Insets, Ui};
use std::{
    path::PathBuf,
    sync::{Arc, Mutex, OnceLock, Weak},
    time::{Duration, Instant},
};

const SIZE: [u32; 2] = [824, 1830]; // 412 x 915 points, like a Pixel

/// Stands in for Android: notes what was asked, and says yes to everything.
#[derive(Default)]
struct Fake {
    app: OnceLock<Weak<App>>,
    log: Mutex<Vec<String>>,
}

impl Fake {
    fn note(&self, what: impl Into<String>) {
        let what = what.into();
        println!("  {what}");
        self.log.lock().unwrap().push(what);
    }

    fn send(&self, m: Msg) {
        if let Some(app) = self.app.get().and_then(Weak::upgrade) {
            app.send(m);
        }
    }
}

impl Platform for Fake {
    fn launch_player(&self, id: &str) -> Result<(), String> {
        self.note("player opened");
        for (event, position_ms) in [(PlayerEvent::Started, 0), (PlayerEvent::Progress, 1_200_000), (PlayerEvent::Stopped, 1_200_000)] {
            self.send(Msg::Player { session_id: id.into(), event, state: PlayerState { position_ms, ..Default::default() }, at: jellyglass_ui::now() });
        }
        Ok(())
    }
    fn player_ready(&self, _: &str) {}
    fn close_player(&self, _: &str) {}
    fn start_download_service(&self) -> Result<(), String> {
        self.note("download service on");
        self.send(Msg::DownloadServiceStarted);
        Ok(())
    }
    fn stop_download_service(&self) {
        self.note("download service off");
    }
    fn move_to_back(&self) {
        self.note("left");
    }
}

/// Every file is a newer build with the right key; Android first wants a permission, then asks the
/// user, who says no.
impl Installer for Fake {
    fn inspect(&self, _: &std::path::Path) -> Result<Package, String> {
        Ok(Package { version_name: "0.2.0".into(), version_code: 20, ..installed(APP_ID) })
    }
    fn install(&self, _: &std::path::Path, _: &str) {
        self.note("install");
    }
    fn cancel(&self) {
        self.note("cancel install");
    }
    fn ask_permission(&self) {
        self.note("settings");
    }
}

fn installed(id: &str) -> Package {
    Package { package: id.into(), version_name: "0.1.0".into(), version_code: 10, signers: vec!["aa".into()] }
}

impl Host for Fake {
    fn leave(&self) {
        self.note("left");
    }
    fn clipboard(&self) -> Option<String> {
        None
    }
    fn open_url(&self, url: &str) {
        self.note(format!("open {url}"));
    }
}

struct Phone {
    ui: Ui,
    gpu: gpu::Gpu,
    size: [u32; 2],
    ppp: f32,
    /// Seconds per frame for the app, however long drawing takes here. Otherwise real time.
    pace: Option<f64>,
    clock: f64,
    start: Instant,
    insets: Insets,
    out: PathBuf,
    frames: u32,
    slowest: Duration,
    /// Time between press and release, as on a struggling phone.
    slow_frame: Duration,
}

impl Phone {
    fn frame(&mut self, events: Vec<Event>) -> (Frame, Vec<u8>) {
        let rect = Rect::from_min_size(Pos2::ZERO, vec2(self.size[0] as f32, self.size[1] as f32) / self.ppp);
        self.clock = self.pace.map_or(self.start.elapsed().as_secs_f64(), |p| self.clock + p);
        let mut input = RawInput { screen_rect: Some(rect), time: Some(self.clock), focused: true, max_texture_side: Some(4096), events, ..Default::default() };
        input.viewports.entry(egui::ViewportId::ROOT).or_default().native_pixels_per_point = Some(self.ppp);
        let t = Instant::now();
        let mut f = self.ui.frame(input, self.insets);
        self.slowest = self.slowest.max(t.elapsed());
        self.frames += 1;
        let pixels = gpu::headless::capture(&mut self.gpu, self.size, self.ppp, std::mem::take(&mut f.jobs), std::mem::take(&mut f.textures));
        (f, pixels)
    }

    fn settle(&mut self, seconds: f32) -> Vec<u8> {
        let (end, clock) = (Instant::now() + Duration::from_secs_f32(seconds), self.clock);
        loop {
            let (_, px) = self.frame(vec![]);
            if self.pace.map_or(Instant::now() > end, |_| self.clock > clock + seconds as f64) {
                return px;
            }
        }
    }

    fn shot(&mut self, name: &str) {
        let (frames, t) = (self.frames, Instant::now());
        let px = self.settle(1.2);
        let each = t.elapsed().as_secs_f32() * 1000.0 / (self.frames - frames) as f32;
        image::save_buffer(self.out.join(format!("{name}.png")), &px, self.size[0], self.size[1], image::ColorType::Rgba8).unwrap();
        println!("{name}: {each:.0} ms per frame");
    }

    fn button(&mut self, p: Pos2, pressed: bool) {
        self.frame(vec![Event::PointerMoved(p), Event::PointerButton { pos: p, button: PointerButton::Primary, pressed, modifiers: Default::default() }]);
    }

    fn tap(&mut self, x: f32, y: f32) {
        self.button(pos2(x, y), true);
        std::thread::sleep(self.slow_frame);
        self.button(pos2(x, y), false);
        self.frame(vec![Event::PointerGone]);
    }

    fn swipe(&mut self, from: Pos2, to: Pos2) {
        self.button(from, true);
        for i in 1..=8 {
            self.frame(vec![Event::PointerMoved(from.lerp(to, i as f32 / 8.0))]);
        }
        self.button(to, false);
        self.frame(vec![Event::PointerGone]);
    }

    /// Tap the button with this name, wherever it is.
    fn press(&mut self, name: &str) {
        let end = Instant::now() + Duration::from_secs(20);
        for i in 0.. {
            self.settle(0.3);
            if i % 4 == 3 && self.has("hero play") && !self.has(name) {
                self.scroll(250.0); // further down the home page
            }
            if let Some(r) = self.ui.marks().iter().find(|(n, _)| n == name).map(|m| m.1) {
                let (c, h) = (r.center(), self.size[1] as f32 / self.ppp);
                let fixed = ["Home", "Search", "Requests", "Downloads", "Settings"].contains(&name);
                if !fixed && (c.y > h - 118.0 || c.y < 60.0) && self.insets.keyboard <= 0.0 {
                    self.scroll((c.y - h * 0.5).clamp(-300.0, 300.0));
                    continue;
                }
                let before = r;
                self.settle(0.2);
                if !self.ui.marks().iter().any(|m| m.0 == name && m.1 == before) {
                    continue; // still moving
                }
                self.tap(c.x, c.y);
                return;
            }
            assert!(Instant::now() < end, "no button {name:?} among {:?}", self.ui.marks().iter().map(|m| &m.0).collect::<Vec<_>>());
        }
    }

    fn has(&self, name: &str) -> bool {
        self.ui.marks().iter().any(|m| m.0 == name)
    }

    /// Back to the top of the page.
    fn press_tab_home(&mut self) {
        let c = self.ui.marks().iter().find(|m| m.0 == "Home").expect("tab bar").1.center();
        self.tap(c.x, c.y);
        self.settle(2.5);
    }

    fn until(&mut self, what: &str, f: impl Fn(&State) -> bool) {
        let end = Instant::now() + Duration::from_secs(20);
        while !self.ui.app().read(&f) {
            assert!(Instant::now() < end, "timed out: {what}");
            self.settle(0.1);
        }
    }

    fn send(&mut self, m: Msg) {
        self.ui.app().send(m);
        self.settle(0.3);
    }

    fn scroll(&mut self, by: f32) {
        let (w, h) = (self.size[0] as f32 / self.ppp, self.size[1] as f32 / self.ppp);
        self.swipe(pos2(w * 0.5, h * 0.5 + by / 2.0), pos2(w * 0.5, h * 0.5 - by / 2.0));
        self.settle(0.8);
    }

    fn type_text(&mut self, s: &str) {
        self.frame(vec![Event::Ime(egui::ImeEvent::Commit(s.into()))]);
    }

    fn enter(&mut self) {
        self.frame(vec![Event::Key { key: Key::Enter, physical_key: None, pressed: true, repeat: false, modifiers: Default::default() }]);
    }
}

fn main() {
    let mut args = std::env::args().skip(1);
    let (server, out) = (args.next().expect("server"), PathBuf::from(args.next().expect("outdir")));
    std::fs::create_dir_all(&out).unwrap();
    let state = std::env::temp_dir().join(format!("jg-shot-{}", std::process::id()));
    std::fs::create_dir_all(&state).unwrap();
    let fake = Arc::new(Fake::default());
    let artwork = Arc::new(Artwork::new(state.join("artwork")));
    let transport = ReqwestTransport::with_rustls_config(tls_client_config().unwrap()).unwrap();
    let engine = DownloadEngine::open(jellyglass_app::downloads::Config { start_enabled: false, ..jellyglass_app::downloads::Config::new(state.join("downloads")) }, Arc::new(transport)).unwrap();
    let mode = args.next();
    let address = args.next();
    let self_update = SelfUpdate {
        installed: installed(if mode.as_deref() == Some("update") { APP_ID } else { "me.anishsaha.jellyglass.debug" }),
        source: address.as_deref().and_then(Source::test).unwrap_or_else(Source::github),
        dir: state.join("updates"),
        installer: fake.clone(),
    };
    let app = Arc::new(App::new(
        Ports {
            platform: fake.clone(),
            secrets: Arc::new(FileStore(state.join("secrets"))),
            store: Store::open(&state.join("jellyglass.db")).unwrap().0,
            database_reset: false,
            engine: Some(Arc::new(engine)),
            artwork: artwork.clone(),
            device: DeviceInfo { name: "Screenshot".into(), id: "shot".into(), version: "0.1.0".into() },
            decoders: Decoders::default(),
            self_update: Some(self_update),
        },
        Arc::new(|| {}),
    ));
    let _ = fake.app.set(Arc::downgrade(&app));
    app.send(Msg::Shown);
    let ui = Ui::new(Config {
        app: app.clone(),
        artwork,
        cache_dir: state.clone(),
        fonts: vec!["/usr/share/fonts/truetype/noto/NotoSansDevanagari-Regular.ttf".into()],
        version: "0.1.0".into(),
        host: fake.clone(),
        wake: Arc::new(|| {}),
        trace: true,
    });
    let gpu = gpu::headless::gpu().expect("gpu");
    println!("{:?}", gpu.device.adapter_info());
    let mut p = Phone { ui, gpu, size: SIZE, ppp: 2.0, pace: None, clock: 0.0, start: Instant::now(), insets: Insets { top: 36.0, bottom: 20.0, keyboard: 0.0, ..Default::default() }, out, frames: 0, slowest: Duration::ZERO, slow_frame: Duration::from_millis(1200) };

    p.until("ready", |s| s.ready);
    p.shot("01-connect");
    p.press("https://192.168.0.111:18096");
    p.type_text(&server);
    println!("  keyboard: {:?}", p.frame(vec![]).0.keyboard);
    p.enter();
    p.until("server", |s| s.login.server.is_some());
    p.shot("02-sign-in");
    p.insets.keyboard = 300.0;
    p.settle(0.4);
    p.press("User name");
    // The user name and Enter in one frame, as after a slow one: none of it may reach the password.
    p.frame(vec![Event::Ime(egui::ImeEvent::Commit("demo".into())), Event::Key { key: Key::Enter, physical_key: None, pressed: true, repeat: false, modifiers: Default::default() }]);
    p.settle(0.1);
    p.type_text("demo");
    p.shot("03-password");
    p.enter();
    p.insets.keyboard = 0.0;
    p.until("home", |s| s.home().is_some());
    p.settle(1.0);
    if mode.as_deref() == Some("update") {
        update(&mut p);
        let _ = std::fs::remove_dir_all(state);
        return;
    }
    if mode.as_deref() == Some("qbit") {
        torrents(&mut p, &address.expect("address of fake_qbit.py"));
        let _ = std::fs::remove_dir_all(state);
        return;
    }
    if mode.as_deref() == Some("home") {
        p.pace = Some(0.05);
        home(&mut p, &address.unwrap_or_default());
        let _ = std::fs::remove_dir_all(state);
        return;
    }
    p.shot("04-home");
    p.scroll(300.0);
    p.shot("05-home-scrolled");
    p.scroll(-900.0);
    browse(&mut p);
    p.slow_frame = Duration::ZERO;
    requests(&mut p);
    downloads(&mut p);
    println!("frames {}, slowest ui frame {:?}", p.frames, p.slowest);
    let _ = std::fs::remove_dir_all(state);
}

fn home(p: &mut Phone, only: &str) {
    let bars = |top, left| Insets { top, bottom: 20.0, left, ..Default::default() };
    let screens = [
        ("phone", [1080, 2400], 2.625, bars(36.0, 0.0)),
        ("phone-land", [2400, 1080], 2.625, bars(24.0, 36.0)),
        ("small-phone", [720, 1280], 2.0, bars(24.0, 0.0)),
        ("tablet", [1600, 2560], 2.0, bars(24.0, 0.0)),
        ("tablet-land", [2560, 1600], 2.0, bars(24.0, 0.0)),
        ("small-tablet", [1200, 1920], 2.0, bars(24.0, 0.0)),
    ];
    for (name, size, ppp, insets) in screens.iter().copied().filter(|s| only.is_empty() || only == s.0) {
        (p.size, p.ppp, p.insets) = (size, ppp, insets);
        p.settle(1.5);
        let n = p.ui.app().read(|s| s.home().unwrap().latest.len());
        for i in 0..if name.starts_with("small") { 1 } else { 6 } {
            p.shot(&format!("{name}-{i}"));
            let (w, y) = (size[0] as f32 / ppp, size[1] as f32 / ppp * 0.4);
            p.swipe(pos2(w * 0.85, y), pos2(w * 0.35, y));
            p.settle(0.8);
        }
        for i in 0..n + 1 {
            p.scroll(size[1] as f32 / ppp * 0.55);
            p.shot(&format!("{name}-rows-{i}"));
        }
        p.press_tab_home();
    }
    if only == "offline" {
        println!("stop the server now");
        while p.ui.app().read(|s| s.connection != jellyglass_app::Connection::Offline) {
            std::thread::sleep(Duration::from_secs(1));
            p.send(Msg::Refresh);
        }
        p.shot("offline");
        (p.size, p.ppp, p.insets) = (screens[4].1, screens[4].2, screens[4].3);
        p.shot("offline-tablet-land");
    }
    if only == "play" {
        // A series that was never opened: plays its first episode.
        let series = p.ui.app().read(|s| s.home().unwrap().latest[1].1[0].name.clone());
        for _ in 0..6 {
            if p.has(&format!("hero {series}")) {
                break;
            }
            p.swipe(pos2(380.0, 300.0), pos2(80.0, 300.0));
            p.settle(1.5);
        }
        assert!(p.has(&format!("hero {series}")));
        p.press("hero play");
        p.until("playback", |s| s.playing.is_some());
        p.shot("after-play");
        return;
    }
    if only == "idle" {
        p.settle(3.0);
    }
    // On its own, the page draws only when the cards turn.
    p.settle(3.0);
    let (start, mut frames, mut waits) = (p.clock, 0, Vec::new());
    while p.clock < start + 30.0 {
        let wait = p.frame(vec![]).0.repaint_after.as_secs_f64();
        if wait > 0.1 {
            waits.push(wait);
            p.clock += wait;
        }
        frames += 1;
    }
    println!("idle: {frames} frames in {:.1} s, waited {waits:.1?}", p.clock - start);
}

fn browse(p: &mut Phone) {
    let library = |p: &Phone, kind: &str| p.ui.app().read(|s| s.home().unwrap().libraries.iter().find(|l| l.collection_type.as_deref() == Some(kind)).map(|l| l.name.clone())).expect("library");
    let first = |p: &Phone| {
        let key = p.ui.app().read(|s| s.current_page()).unwrap();
        p.ui.app().read(|s| match s.page(&key).unwrap().value.as_ref() {
            Some(jellyglass_app::PageData::Library(l)) => l.items[0].name.clone(),
            other => panic!("{other:?}"),
        })
    };
    let films = library(p, "movies");
    p.press(&format!("library {films}"));
    p.settle(1.0);
    p.shot("06-library");
    p.press("sort");
    p.shot("07-sort");
    p.ui.back();
    p.settle(0.2);
    let film = first(p);
    p.press(&film);
    p.shot("08-movie");
    let play = p.ui.marks().iter().find(|m| m.0 == "Play" || m.0 == "Resume").expect("play button").1.center();
    p.button(play, true);
    p.shot("08-pressed");
    p.frame(vec![Event::PointerMoved(play + vec2(0.0, 40.0))]);
    p.button(play + vec2(0.0, 40.0), false); // a drag, not a tap
    p.press("Watched");
    p.shot("09-watched");
    p.ui.back();
    p.ui.back();
    p.settle(0.3);
    let shows = library(p, "tvshows");
    p.press(&format!("library {shows}"));
    p.settle(1.0);
    let show = first(p);
    p.press(&show);
    p.settle(1.0);
    p.shot("10-series");
    p.scroll(380.0);
    p.shot("11-episodes");
    p.press("Search");
    p.press("Search");
    p.type_text("glass");
    p.until("results", |s| s.search.results.value.is_some());
    p.shot("12-search");
    p.press("Settings");
    p.shot("13-settings");
    p.press("Less glass");
    p.shot("13b-less-glass");
    p.press("Less glass");
    p.press("Sign out");
    p.shot("14-sign-out");
    p.ui.back();
    p.press("Home");
    p.settle(0.3);
}

fn update(p: &mut Phone) {
    p.slow_frame = Duration::ZERO;
    let stage = |want: fn(&UpdateStage) -> bool| move |s: &State| want(&s.app_update.stage);
    p.until("offer", |s| s.app_update.prompt);
    p.shot("u01-offer");
    p.press("What's new");
    p.shot("u02-notes");
    p.ui.back();
    p.press("Settings");
    p.shot("u03-settings");
    p.press("Home");
    p.press("Update");
    p.until("some progress", |s| matches!(s.app_update.stage, UpdateStage::Downloading { done } if done > 3_000_000));
    p.shot("u04-downloading");
    p.press("Settings");
    p.shot("u05-downloading-settings");
    p.press("Home");
    p.until("installing", stage(|s| *s == UpdateStage::Installing));
    p.shot("u06-installing");
    p.send(Msg::AppInstall(InstallResult::NeedsPermission));
    p.shot("u07-permission");
    p.send(Msg::Shown);
    p.send(Msg::AppInstall(InstallResult::Declined));
    p.shot("u08-ready");
    p.press("Install");
    p.send(Msg::AppInstall(InstallResult::Failed(jellyglass_app::updates::Refusal::OtherSigner.into())));
    p.shot("u09-failed");
    let phone = (p.size, p.insets);
    p.size = [2560, 1600];
    p.shot("u10-tablet-land");
    (p.size, p.insets) = phone;
    p.press("Skip this version");
    assert!(!p.ui.app().read(|s| s.app_update.prompt));
    p.send(Msg::AppUpdate(UpdateCmd::Check));
    p.press("Settings");
    p.shot("u11-skipped");
}

fn torrents(p: &mut Phone, address: &str) {
    p.slow_frame = Duration::ZERO;
    p.press("Requests");
    p.shot("phone-01-not-set-up");
    p.press("Set up");
    p.scroll(400.0);
    p.shot("phone-02-form");
    p.press("qBittorrent address, e.g. 192.168.0.111:8080");
    p.type_text(address);
    p.press("qBittorrent user name");
    p.type_text("admin");
    p.press("qBittorrent password");
    p.type_text("wrong");
    p.enter();
    p.until("refused", |s| s.qbit.test.error.is_some());
    p.settle(0.3);
    p.scroll(200.0);
    p.shot("phone-03-wrong-password");
    p.press("qBittorrent password");
    for _ in 0..5 {
        p.frame(vec![Event::Key { key: Key::Backspace, physical_key: None, pressed: true, repeat: false, modifiers: Default::default() }]);
    }
    p.type_text("p&ss+w0rd %41");
    p.enter();
    p.until("saved", |s| s.qbit.config.is_some());
    p.settle(0.3);
    p.shot("phone-04-saved");
    let tablet = |p: &mut Phone, land: bool| {
        p.size = if land { [2560, 1600] } else { [1600, 2560] };
        p.insets = Insets { top: 24.0, bottom: 20.0, ..Default::default() };
        p.settle(0.4);
    };
    let phone = (p.size, p.insets);
    for name in ["phone", "tablet", "tablet-land"] {
        (p.size, p.insets) = phone;
        if name != "phone" {
            tablet(p, name == "tablet-land");
        }
        p.press("Requests");
        p.until("torrents", |s| !s.qbit.main.torrents.is_empty());
        p.shot(&format!("{name}-10-list"));
        p.scroll(420.0);
        p.shot(&format!("{name}-11-list-end"));
        p.scroll(-900.0);
        p.press("sort torrents");
        p.press("Progress");
        p.shot(&format!("{name}-12-sorted"));
        p.press("Added");
        p.press("sort torrents");
        p.press("torrents Paused");
        p.shot(&format!("{name}-13-paused"));
        p.press("torrents All");
        p.press("torrent Neon.Harbor.2009.1080p.BluRay.x264-FAKE");
        p.until("details", |s| s.qbit.details.as_ref().is_some_and(|d| d.1.value.is_some()));
        p.shot(&format!("{name}-20-torrent"));
        for i in 1..if name == "phone" { 4 } else { 2 } {
            p.scroll(600.0);
            p.shot(&format!("{name}-2{i}-torrent"));
        }
        p.scroll(-900.0);
        p.scroll(-900.0);
        p.scroll(-900.0);
        p.press("Delete");
        p.shot(&format!("{name}-30-delete"));
        p.ui.back();
        p.ui.back();
        p.press("speed limits");
        p.press("Download limit Other");
        p.shot(&format!("{name}-31-limits"));
        p.ui.back();
        p.press("add torrent");
        p.press("Magnet link or .torrent address");
        p.type_text("magnet:?xt=urn:btih:00112233445566778899aabbccddeeff00112233&dn=New+Film");
        p.shot(&format!("{name}-32-add"));
        p.ui.back();
    }
    (p.size, p.insets) = phone;
    p.press("Pause Neon.Harbor.2009.1080p.BluRay.x264-FAKE");
    p.until("paused", |s| s.qbit.main.torrents.values().any(|t| t.name.starts_with("Neon") && t.state.is_stopped()));
    p.shot("phone-40-after-pause");
    p.press("speed limits");
    p.press("Alternative limits");
    p.until("alternative", |s| s.qbit.main.totals.alternative_limits);
    p.shot("phone-41-alternative");
    p.ui.back();
    println!("stop fake_qbit.py now");
    p.until("offline", |s| s.qbit.sync.error.is_some());
    p.shot("phone-42-offline");
}

/// Against the mocks of the web app's tests.
fn requests(p: &mut Phone) {
    use jellyglass_app::arr::Service;
    p.press("Requests");
    p.shot("30-requests-empty");
    p.press("Set up");
    p.settle(0.4);
    p.shot("31-settings-arr");
    let ports = [("Radarr", 7878, "http://127.0.0.1:17878", "0123456789abcdef0123456789abcdef"), ("Sonarr", 8989, "127.0.0.1:18989", "wrong"), ("Sonarr", 0, "", "fedcba9876543210fedcba9876543210")];
    for (name, port, url, key) in ports {
        if port > 0 {
            p.press(&format!("{name} address, e.g. 192.168.0.111:{port}"));
            p.type_text(url);
        } else {
            p.press(&format!("clear {name} API key"));
        }
        p.press(&format!("{name} API key"));
        p.type_text(key);
        p.enter();
        p.until("answer", |s| !s.requests.radarr.test.refreshing && !s.requests.sonarr.test.refreshing);
        p.settle(0.3);
        p.shot(&format!("32-saved-{name}-{port}"));
    }
    assert!(p.ui.app().read(|s| s.requests.radarr.config.is_some() && s.requests.sonarr.config.is_some()));
    p.press("Requests");
    p.press("Film or series to add");
    p.type_text("glass");
    p.until("found", |s| s.requests.radarr.lookup.value.is_some() && s.requests.sonarr.lookup.value.is_some());
    p.enter();
    p.shot("33-lookup");
    p.scroll(330.0);
    p.shot("34-lookup-series");
    let new = |service, p: &Phone| p.ui.app().read(|s| s.requests.server(service).lookup.value.as_ref().unwrap().iter().find(|m| m.id().is_none()).map(|m| m.title().to_owned())).unwrap();
    let series = new(Service::Sonarr, p);
    p.press(&format!("add {series}"));
    p.until("choices", |s| s.requests.sonarr.choices.value.is_some());
    p.shot("35-add-series");
    p.scroll(300.0);
    p.shot("36-add-series-end");
    p.press("Add to Sonarr");
    p.until("added", |s| s.requests.sonarr.lookup.value.iter().flatten().any(|m| m.title() == series && m.id().is_some()));
    p.shot("37-added");
    p.scroll(-600.0);
    let film = new(Service::Radarr, p);
    p.press(&format!("add {film}"));
    p.shot("38-add-film");
    p.ui.back();
    p.press("section Queue");
    p.until("queue", |s| s.requests.sonarr.queue.value.is_some());
    p.shot("40-queue");
    let first = p.ui.app().read(|s| s.requests.radarr.queue.value.as_ref().unwrap().items[0].title.clone());
    p.press(&format!("remove {first}"));
    p.shot("41-remove");
    p.ui.back();
    p.press("section Missing");
    p.until("missing", |s| s.requests.sonarr.missing.value.is_some() && s.requests.radarr.missing.value.is_some());
    p.shot("42-missing");
    let first = p.ui.app().read(|s| s.requests.sonarr.missing.value.as_ref().unwrap().items[0].title.clone());
    p.press(&first);
    p.shot("43-missing-open");
    let film = p.ui.app().read(|s| s.requests.radarr.missing.value.as_ref().unwrap().items[0].title.clone());
    p.press(&format!("releases {film}"));
    p.until("releases", |s| s.requests.releases.as_ref().is_some_and(|r| r.1.value.is_some()));
    p.shot("44-releases");
    p.scroll(300.0);
    let (good, bad) = p.ui.app().read(|s| {
        let list = s.requests.releases.as_ref().unwrap().1.value.clone().unwrap();
        (list.iter().find(|r| !r.rejected).unwrap().title.clone(), list.iter().find(|r| r.rejected).unwrap().title.clone())
    });
    p.scroll(-600.0);
    p.press(&format!("grab {good}"));
    p.settle(0.6);
    p.shot("45-grabbed");
    p.scroll(250.0);
    p.press(&format!("grab {bad}"));
    p.shot("46-confirm");
    p.ui.back();
    p.ui.back();
    p.press("section Calendar");
    p.until("calendar", |s| s.requests.sonarr.calendar.value.is_some());
    p.shot("47-calendar");
    p.press("Search");
    p.settle(0.4);
    p.press("Glass Horizon");
    p.until("managed", |s| s.requests.managed.values().any(|m| m.value.is_some()));
    p.press("Find releases");
    p.ui.back();
    p.settle(0.5);
    p.shot("48-managed");
    p.ui.back();
}

fn downloads(p: &mut Phone) {
    use jellyglass_app::downloads::Status;
    p.press("Downloads");
    p.shot("20-downloads-empty");
    p.press("Home");
    p.press("Home");
    p.scroll(-900.0);
    p.press("The Quiet Orbit");
    p.press("download The Quiet Orbit");
    p.until("running", |s| s.downloads.jobs.first().is_some_and(|j| j.downloaded > 0 && j.bytes_per_second > 0));
    p.shot("21-downloading");
    p.ui.back();
    p.settle(0.3);
    let shows = p.ui.app().read(|s| s.home().unwrap().libraries.iter().find(|l| l.collection_type.as_deref() == Some("tvshows")).unwrap().name.clone());
    p.press(&format!("library {shows}"));
    p.settle(0.8);
    p.press("Garden of Wires");
    p.settle(0.8);
    p.press("Download season");
    p.until("queued", |s| s.downloads.jobs.len() > 5);
    p.scroll(300.0);
    p.shot("22-season");
    p.press("Downloads");
    p.shot("23-downloads");
    let title = p.ui.app().read(|s| s.downloads.jobs.iter().find(|j| j.status == Status::Queued).unwrap().title.clone());
    p.press(&format!("Pause {title}"));
    p.until("paused", |s| s.downloads.jobs.iter().any(|j| j.status == Status::Paused));
    p.press(&format!("Delete {title}"));
    p.shot("24-delete");
    p.press("Delete");
    p.until("deleted", |s| s.downloads.jobs.iter().all(|j| j.title != title));
    p.until("one done", |s| s.downloads.jobs.iter().any(|j| j.status == Status::Completed));
    p.shot("25-downloads-later");
    p.press("Pause all");
    p.shot("26-paused");
    p.scroll(380.0);
    p.scroll(380.0);
    p.shot("27-downloads-end");
    p.send(Msg::SignOut { delete_downloads: false });
    p.shot("28-signed-out");
    p.press("Watch downloads");
    p.shot("29-downloads-signed-out");
    p.press("play The Quiet Orbit");
    p.settle(0.5);
}
