//! Drive the real app against a Jellyfin server and write PNGs of each screen at phone size.
//! `cargo run -p jellyglass-ui --example shot -- http://127.0.0.1:8196 OUTDIR` (user demo / demo)

use egui::{pos2, vec2, Event, Key, PointerButton, Pos2, RawInput, Rect};
use jellyglass_core::{
    playback::{Decoders, PlayRequest, Playback},
    session::FileStore,
    Client, DeviceInfo,
};
use jellyglass_ui::{gpu, App, Config, Frame, Host, Insets};
use std::{
    path::PathBuf,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};

const PPP: f32 = 2.0;
const SIZE: [u32; 2] = [780, 1688];

#[derive(Default)]
struct Fake {
    plays: AtomicUsize,
    left: AtomicUsize,
}

impl Host for Fake {
    fn start_player(&self, _: Client, p: Playback, r: PlayRequest) {
        println!("  player: {} | {} | start {} ms, {} audio", p.item.name, r.url, r.start_ms, r.audio.len());
        self.plays.fetch_add(1, Ordering::SeqCst);
    }
    fn leave(&self) {
        self.left.fetch_add(1, Ordering::SeqCst);
    }
    fn clipboard(&self) -> Option<String> {
        None
    }
}

struct Phone {
    app: App,
    gpu: gpu::Gpu,
    size: [u32; 2],
    start: Instant,
    insets: Insets,
    out: PathBuf,
    frames: u32,
    slowest: Duration,
}

impl Phone {
    fn frame(&mut self, events: Vec<Event>) -> (Frame, Vec<u8>) {
        let rect = Rect::from_min_size(Pos2::ZERO, vec2(self.size[0] as f32, self.size[1] as f32) / PPP);
        let mut input = RawInput { screen_rect: Some(rect), time: Some(self.start.elapsed().as_secs_f64()), focused: true, max_texture_side: Some(4096), events, ..Default::default() };
        input.viewports.entry(egui::ViewportId::ROOT).or_default().native_pixels_per_point = Some(PPP);
        let t = Instant::now();
        let mut f = self.app.frame(input, self.insets);
        self.slowest = self.slowest.max(t.elapsed());
        self.frames += 1;
        let pixels = gpu::headless::capture(&mut self.gpu, self.size, PPP, std::mem::take(&mut f.jobs), std::mem::take(&mut f.textures));
        (f, pixels)
    }

    fn settle(&mut self, seconds: f32) -> Vec<u8> {
        let end = Instant::now() + Duration::from_secs_f32(seconds);
        loop {
            let (_, px) = self.frame(vec![]);
            if Instant::now() > end {
                return px;
            }
        }
    }

    fn shot(&mut self, name: &str) {
        let px = self.settle(1.2);
        image::save_buffer(self.out.join(format!("{name}.png")), &px, self.size[0], self.size[1], image::ColorType::Rgba8).unwrap();
        println!("{name}");
    }

    fn button(&mut self, p: Pos2, pressed: bool) {
        self.frame(vec![Event::PointerMoved(p), Event::PointerButton { pos: p, button: PointerButton::Primary, pressed, modifiers: Default::default() }]);
    }

    fn tap(&mut self, x: f32, y: f32) {
        self.button(pos2(x, y), true);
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
    let host = Arc::new(Fake::default());
    let app = App::new(Config {
        device: DeviceInfo { name: "Screenshot".into(), id: "shot".into(), version: "0.1.0".into() },
        cache_dir: state.clone(),
        fonts: vec!["/usr/share/fonts/truetype/noto/NotoSansDevanagari-Regular.ttf".into()],
        decoders: Decoders::default(),
        secrets: Arc::new(FileStore(state.join("secrets"))),
        host: host.clone(),
        wake: Arc::new(|| {}),
    });
    let gpu = gpu::headless::gpu().expect("gpu");
    println!("{:?}", gpu.device.adapter_info());
    let mut p = Phone { app, gpu, size: SIZE, start: Instant::now(), insets: Insets { top: 36.0, bottom: 20.0, keyboard: 0.0 }, out, frames: 0, slowest: Duration::ZERO };
    let (w, h) = (SIZE[0] as f32 / PPP, SIZE[1] as f32 / PPP);

    p.shot("01-connect");
    p.tap(w * 0.4, h * 0.27 + 72.0 + 40.0 + 44.0 + 30.0);
    p.type_text(&server);
    println!("  keyboard: {:?}", p.frame(vec![]).0.keyboard);
    p.enter();
    p.settle(1.0);
    p.shot("02-sign-in");
    p.insets.keyboard = 300.0;
    p.settle(0.4);
    p.tap(w * 0.4, 36.0 + 20.0 + 72.0 + 38.0 + 28.0 + 44.0 + 27.0);
    p.type_text("demo");
    p.enter();
    p.settle(0.1);
    p.type_text("demo");
    p.shot("03-password");
    p.enter();
    p.insets.keyboard = 0.0;
    p.settle(1.5);
    assert!(p.app.is_signed_in(), "sign-in failed, the other screens would be wrong");
    p.shot("04-home");
    p.swipe(pos2(w * 0.5, h * 0.7), pos2(w * 0.5, h * 0.35));
    p.shot("05-home-scrolled");
    p.tap(w * 0.5, h - 57.0); // Library tab
    p.shot("06-libraries");
    p.tap(w * 0.5, 180.0);
    p.shot("07-library");
    p.tap(w - 38.0, 68.0);
    p.shot("08-sort");
    p.app.back();
    p.settle(0.2);
    p.tap(w * 0.2, 250.0);
    p.shot("09-movie");
    p.app.back();
    p.app.back();
    p.settle(0.2);
    p.tap(w * 0.5, 180.0 + 230.0);
    p.settle(0.8);
    p.tap(w * 0.2, 250.0);
    p.shot("10-series");
    p.swipe(pos2(w * 0.5, h * 0.8), pos2(w * 0.5, h * 0.3));
    p.shot("11-episodes");
    p.tap(w * 0.82, h - 57.0); // Search tab
    p.settle(0.4);
    p.tap(w * 0.5, 73.0);
    p.type_text("glass");
    p.shot("12-search");
    for _ in 0..6 {
        p.app.back();
    }
    p.settle(0.3);
    p.app.act(jellyglass_ui::Action::OpenSettings);
    p.shot("13-settings");
    p.app.act(jellyglass_ui::Action::AskSignOut);
    p.shot("14-sign-out");
    println!("frames {}, slowest ui frame {:?}, plays {}, left {}", p.frames, p.slowest, host.plays.load(Ordering::SeqCst), host.left.load(Ordering::SeqCst));
    let _ = std::fs::remove_dir_all(state);
}
