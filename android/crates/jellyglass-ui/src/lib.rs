//! The Jellyglass interface. Knows nothing about Android: the host feeds it input, and gives it a
//! texture to draw to (see `gpu`).
//!
//! Drawing code never does I/O. Every frame is drawn from `jellyglass_app::State`; what the user
//! does goes back as `Msg`s, after the state has been unlocked. Kept here is only what belongs to
//! the picture itself: scroll positions, text being typed, animations, open menus.

pub mod chrome;
pub mod gpu;
pub mod images;
pub mod screens;
pub mod scroll;
pub mod theme;
pub mod widgets;
pub mod words;

use egui::{Context, Id, RawInput, Rect, Vec2};
use images::Art;
use jellyglass_app::{
    core::{images::Artwork, models::Item, models::Kind},
    Collection, Msg, PlayFrom, Route, State, Tab,
};
use screens::{add::Add, library, login::Login, discover::Discover, releases::Releases, requests::Requests, search::Search, settings::{ArrForms, QbitForm, SeerrForm}, torrents::Torrents};
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::Arc,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

/// Request a redraw, from any thread.
pub type Wake = Arc<dyn Fn() + Send + Sync>;

/// What only the platform has.
pub trait Host: Send + Sync {
    /// Back was pressed on the sign-in screen, where there is nothing left to close.
    fn leave(&self);
    fn clipboard(&self) -> Option<String>;
    /// Show a web page in whatever app the phone has for it.
    fn open_url(&self, url: &str);
}

pub struct Config {
    pub app: Arc<jellyglass_app::App>,
    /// Pictures of downloaded items, kept by the app.
    pub artwork: Arc<Artwork>,
    pub cache_dir: PathBuf,
    /// Extra font files for scripts the bundled font lacks.
    pub fonts: Vec<PathBuf>,
    pub version: String,
    pub host: Arc<dyn Host>,
    pub wake: Wake,
    /// Collect the names and places of buttons, for tests (see [`Ui::marks`]).
    pub trace: bool,
}

/// Areas covered by system bars and the keyboard, points.
#[derive(Clone, Copy, Default, Debug, PartialEq)]
pub struct Insets {
    pub top: f32,
    pub bottom: f32,
    pub keyboard: f32,
    /// Camera or navigation bar at the side, in landscape.
    pub left: f32,
    pub right: f32,
}

/// What a frame asks for.
#[derive(Debug)]
pub enum Act {
    Send(Msg),
    /// Put the clipboard into the text field with this id.
    Paste(Id),
    /// Glide to the start of the current screen.
    Top,
    Menu(Option<Menu>),
    /// Leave for a web page.
    OpenUrl(String),
}

/// Small menus that the app's state need not know about.
#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Menu {
    Sort,
}

/// Drawing state of one open screen, forgotten when it closes.
#[derive(Clone, Copy, Default)]
pub struct View {
    opened: f64,
    /// Whether Radarr or Sonarr was asked about the item on this screen.
    pub asked: bool,
    pub expanded: bool,
}

/// Shared by all drawing code.
pub struct Cx {
    pub images: images::Images,
    pub scroll: scroll::Scroll,
    pub insets: Insets,
    pub acts: Vec<Act>,
    pub wallpaper: Option<Art>,
    /// From the settings.
    pub quality_labels: bool,
    pub oled_black: bool,
    pub version: String,
    pub ppp: f32,
    pub time: f64,
    pub dt: f32,
    /// The scrolling screen being drawn.
    pub page: Id,
    pub views: HashMap<Id, View>,
    pub(crate) hero: screens::hero::Carousel,
    keyboard: Keyboard,
    /// The text field that was tapped. It gets the focus when the next frame begins: in this one, egui
    /// takes the focus from everything that the tap was not on.
    focus: Option<Id>,
    pasted: Option<(Id, String)>,
    /// Field and keyboard height the page was last scrolled for.
    revealed: Option<(Id, i32)>,
    trace: bool,
    marks: Vec<(String, Rect)>,
}

impl Cx {
    pub fn send(&mut self, m: Msg) {
        self.acts.push(Act::Send(m));
    }

    pub fn view(&mut self) -> &mut View {
        self.views.entry(self.page).or_default()
    }

    pub fn play(&mut self, item_id: &str, from: PlayFrom) {
        self.send(Msg::Play { item_id: item_id.to_owned(), from });
    }

    /// Open whatever an item stands for.
    pub fn open(&mut self, item: &Item) {
        let route = match (item.kind(), &item.series_id) {
            (Kind::Season, Some(series)) => {
                self.send(Msg::SelectSeason { series_id: series.clone(), season_id: item.id.clone() });
                Route::Item { id: series.clone() }
            }
            (Kind::Library, _) => Route::Library { id: item.id.clone(), collection: Collection::of(item) },
            _ => Route::Item { id: item.id.clone() },
        };
        self.send(Msg::Open(route));
    }

    pub(crate) fn unmark(&mut self) {
        self.marks.clear();
    }

    /// Note where something tappable is.
    pub fn mark(&mut self, name: &str, rect: Rect) {
        if self.trace {
            self.marks.push((name.to_owned(), rect));
        }
    }

    pub(crate) fn trace_len(&self) -> usize {
        self.marks.len()
    }

    /// Tell equal choices of different things apart.
    pub(crate) fn prefix_marks(&mut self, from: usize, prefix: &str) {
        for m in &mut self.marks[from..] {
            m.0 = format!("{prefix} {}", m.0);
        }
    }
}

/// Unix milliseconds, for messages that carry the time.
pub fn now() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64)
}

#[derive(Default)]
struct Wallpaper {
    shown: Option<Art>,
    previous: Option<Art>,
    /// `shown` is still being fetched.
    waiting: bool,
    since: f64,
}

/// Text being typed and choices being made, per screen.
#[derive(Default)]
struct Forms {
    login: Login,
    search: Search,
    dialog: chrome::DialogForm,
    requests: Requests,
    add: Add,
    releases: Releases,
    arr: ArrForms,
    qbit: QbitForm,
    torrents: Torrents,
    discover: Discover,
    seerr: SeerrForm,
}

pub struct Ui {
    app: Arc<jellyglass_app::App>,
    host: Arc<dyn Host>,
    ctx: Context,
    cx: Cx,
    forms: Forms,
    menu: Option<Menu>,
    /// The notice on screen and when it goes.
    toast: Option<(u64, f64)>,
    wallpaper: Wallpaper,
    bar: chrome::TabBar,
    /// Speed of the finger that has just left, from the platform.
    lifted: Option<Vec2>,
    readout: Readout,
    /// The keyboard after the last frame.
    shown: Option<Keyboard>,
    /// Whose text is in `forms`.
    user: Option<String>,
}

/// Everything the host needs to present a frame.
pub struct Frame {
    pub jobs: Vec<egui::ClippedPrimitive>,
    pub textures: egui::TexturesDelta,
    pub pixels_per_point: f32,
    /// A text field has focus; show the keyboard.
    pub keyboard: Option<Keyboard>,
    /// The cursor was moved by touch: restart the keyboard's idea of the text.
    pub restart_input: bool,
    pub repaint_after: Duration,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug, Default)]
pub enum Keyboard {
    Address,
    #[default]
    Plain,
    Password,
    Search,
}

impl Ui {
    pub fn new(config: Config) -> Self {
        let ctx = Context::default();
        theme::install(&ctx, &config.fonts);
        let images = images::Images::new(config.cache_dir.join("images"), config.app.clone(), config.artwork, config.wake);
        Self {
            cx: Cx {
                images,
                scroll: Default::default(),
                insets: Default::default(),
                acts: Vec::new(),
                wallpaper: None,
                quality_labels: true,
                oled_black: false,
                version: config.version,
                ppp: 1.0,
                time: 0.0,
                dt: 0.0,
                page: Id::NULL,
                views: HashMap::new(),
                hero: Default::default(),
                keyboard: Keyboard::Plain,
                focus: None,
                pasted: None,
                revealed: None,
                trace: config.trace,
                marks: Vec::new(),
            },
            ctx,
            app: config.app,
            host: config.host,
            forms: Forms::default(),
            menu: None,
            toast: None,
            wallpaper: Wallpaper::default(),
            bar: Default::default(),
            lifted: None,
            readout: Default::default(),
            shown: None,
            user: None,
        }
    }

    pub fn app(&self) -> &jellyglass_app::App {
        &self.app
    }

    /// Names and places of what could be tapped in the last frame. Empty unless `Config::trace`.
    pub fn marks(&self) -> &[(String, Rect)] {
        &self.cx.marks
    }

    /// The next frame's input lifts the finger, which moved at `velocity`, points per second.
    /// egui's own estimate is poor: it sees one position per frame, all dated with the frame's time,
    /// so it halves the speed of a flick, or misses a quick one altogether.
    pub fn lifted(&mut self, velocity: Vec2) {
        self.lifted = Some(velocity);
    }

    pub fn frame(&mut self, input: RawInput, insets: Insets) -> Frame {
        let started = Instant::now();
        self.cx.insets = insets;
        self.cx.keyboard = Keyboard::Plain;
        let (ctx, app) = (self.ctx.clone(), self.app.clone());
        let mut first = true;
        // `update` waits while this runs. Nothing in here may block or call the platform.
        let mut out = app.read(|s| {
            ctx.run_ui(input, |ui| {
                if std::mem::take(&mut first) {
                    self.begin(ui.ctx(), s);
                }
                self.cx.marks.clear();
                self.draw(ui, s);
            })
        });
        // Asked for after the pass, so not in its output.
        let mut again = !self.cx.acts.is_empty();
        for a in std::mem::take(&mut self.cx.acts) {
            self.carry_out(a);
        }
        again |= self.settle_wallpaper();
        again |= self.cx.images.end_frame();
        let restart_input = out.platform_output.ime.as_ref().is_some_and(|i| i.should_interrupt_composition);
        // From one field to another, the keyboard stays.
        let keyboard = if self.cx.focus.is_some() { self.shown } else { out.platform_output.ime.map(|_| self.cx.keyboard) };
        self.shown = keyboard;
        let delay = out.viewport_output.get(&egui::ViewportId::ROOT).map_or(Duration::MAX, |v| v.repaint_delay);
        let repaint_after = if again { Duration::ZERO } else { delay };
        let ppp = out.pixels_per_point;
        let jobs = ctx.tessellate(std::mem::take(&mut out.shapes), ppp);
        self.readout.note(started, again || delay.is_zero());
        Frame { jobs, textures: out.textures_delta, pixels_per_point: ppp, keyboard, restart_input, repaint_after }
    }

    fn begin(&mut self, ctx: &Context, s: &State) {
        let cx = &mut self.cx;
        cx.wallpaper = None;
        cx.time = ctx.input(|i| i.time);
        cx.dt = ctx.input(|i| i.stable_dt).min(0.05);
        cx.ppp = ctx.pixels_per_point();
        cx.images.begin_frame(ctx);
        if let Some(id) = cx.focus.take() {
            ctx.memory_mut(|m| m.request_focus(id));
        }
        let lifted = self.lifted.take();
        gpu::set_reduced(s.settings.reduce_glass);
        gpu::set_black(s.settings.oled_black);
        cx.quality_labels = s.settings.quality_labels;
        cx.oled_black = s.settings.oled_black;
        // Scrolling is exact for any time step. A shorter limit would make it slow motion on a slow phone.
        let touch = ctx.input(|i| scroll::Touch { down: i.pointer.primary_down(), pressed: press(&i.events), pos: i.pointer.latest_pos(), velocity: lifted.unwrap_or_else(|| i.pointer.velocity()), dt: i.stable_dt.min(0.25) });
        let blocked = touch.pressed.or(touch.pos).and_then(|p| ctx.layer_id_at(p)).is_some_and(|l| l.order != egui::Order::Background);
        let flick = cx.scroll.last_flick();
        if cx.scroll.update(&touch, blocked) {
            ctx.request_repaint();
        }
        if let Some(f) = cx.scroll.last_flick().filter(|f| cx.trace && flick != Some(*f)) {
            log::info!("FLICK {:.0} {:.0}", f.speed, f.distance);
        }

        // Somebody else signed in or out: nothing typed before is theirs.
        let user = s.account.as_ref().map(|a| format!("{}/{}", a.server_id, a.user_id));
        if user != self.user {
            self.user = user;
            self.forms = Forms::default();
            self.menu = None;
        }
        self.forms.login.prefill(s);

        // Forget screens that were closed.
        let mut open: Vec<Id> = Tab::ALL.iter().map(|t| screens::id(*t as usize, 0, None)).collect();
        let sheets = s.nav.overlays.iter().enumerate().filter(|(_, o)| screens::is_sheet(o));
        open.extend(sheets.map(|(depth, o)| screens::sheet_id(depth, o)));
        open.extend(s.nav.open_screens().map(|(tab, depth, r)| screens::id(tab, depth, Some(r))));
        let scroll = &mut cx.scroll;
        cx.views.retain(|id, _| {
            let keep = open.contains(id);
            if !keep {
                scroll.reset(*id);
            }
            keep
        });
    }

    fn draw(&mut self, ui: &mut egui::Ui, s: &State) {
        self.draw_wallpaper(ui);
        gpu::begin_controls(ui.ctx());
        self.draw_screen(ui, s);
        gpu::end_controls(ui.ctx());
    }

    fn draw_screen(&mut self, ui: &mut egui::Ui, s: &State) {
        if !s.ready {
            ui.ctx().request_repaint_after(Duration::from_millis(100));
            return;
        }
        let cx = &mut self.cx;
        let mut bar = false;
        // Downloads can be watched without a session.
        if s.account.is_none() && s.nav.tab != Tab::Downloads {
            cx.page = Id::unique("login");
            self.forms.login.draw(ui, cx, s);
        } else {
            let (tab, stack) = (s.nav.tab, s.nav.stack());
            let sheet = screens::sheet(s);
            let id = match sheet {
                Some((depth, o)) => screens::sheet_id(depth, o),
                None => screens::id(tab as usize, stack.len(), stack.last()),
            };
            cx.page = id;
            // New pages slide in a little and fade. Never from nothing: a phone that is slow to draw
            // the next frame would show an empty page.
            let time = cx.time;
            let opened = cx.views.entry(id).or_insert(View { opened: time, ..Default::default() }).opened;
            let t = ((time - opened) / 0.26).clamp(0.0, 1.0) as f32;
            if t < 1.0 {
                ui.ctx().request_repaint();
            }
            let ease = 1.0 - (1.0 - t).powi(3);
            let slide = if stack.is_empty() && sheet.is_none() { 0.0 } else { (1.0 - ease) * 46.0 };
            let mut body = ui.new_child(egui::UiBuilder::new().max_rect(ui.max_rect().translate(egui::vec2(slide, 0.0))));
            body.set_opacity(0.35 + 0.65 * ease);
            screens::draw(&mut body, cx, s, &mut self.forms, id);
            chrome::scrims(ui, cx);
            screens::draw_chrome(ui.ctx(), cx, s, &mut self.forms, id);
            // The keyboard covers the tab bar anyway.
            if cx.insets.keyboard <= 0.0 && sheet.is_none() && s.account.is_some() {
                bar = true;
                self.bar.draw(ui.ctx(), cx, tab, stack.is_empty());
            }
        }
        // Settings has the same panel in its page, and sheets have their own buttons at the bottom.
        let in_page = s.nav.tab == Tab::Settings && s.nav.stack().is_empty() && s.account.is_some();
        if self.menu.is_none() && s.nav.overlays.is_empty() && cx.insets.keyboard <= 0.0 && !in_page {
            screens::app_update::prompt(ui.ctx(), cx, s, bar);
        }
        if let Some(menu) = self.menu {
            chrome::menu(ui.ctx(), cx, s, menu);
        } else if let Some(o) = s.nav.overlays.last().filter(|o| !screens::is_sheet(o)) {
            chrome::overlay(ui.ctx(), cx, s, o, &mut self.forms.dialog);
        } else {
            self.forms.dialog = Default::default();
        }
        self.draw_toast(ui.ctx(), s);
        if s.settings.show_stats {
            self.readout.draw(ui.ctx(), &self.cx);
        }
    }

    fn draw_toast(&mut self, ctx: &Context, s: &State) {
        let Some(n) = s.notices.first() else { return };
        let until = match self.toast {
            Some((id, until)) if id == n.id => until,
            _ => self.cx.time + 4.5,
        };
        self.toast = Some((n.id, until));
        if self.cx.time < until {
            chrome::toast(ctx, &mut self.cx, &n.text);
            ctx.request_repaint_after(Duration::from_secs_f64(until - self.cx.time));
        } else {
            self.cx.send(Msg::DismissNotice(n.id));
        }
    }

    fn draw_wallpaper(&mut self, ui: &egui::Ui) {
        let (p, rect) = (ui.painter(), ui.max_rect());
        if self.cx.oled_black {
            // Unlit pixels: no tint and no glow.
            p.rect_filled(rect, 0.0, egui::Color32::BLACK);
            return;
        }
        p.rect_filled(rect, 0.0, egui::Color32::from_rgb(13, 14, 19));
        let (w, images) = (&mut self.wallpaper, &mut self.cx.images);
        if w.waiting && w.shown.as_ref().is_some_and(|i| images.ambient(i).is_some()) {
            (w.waiting, w.since) = (false, self.cx.time);
        }
        let mut show = |image: &Option<Art>, alpha: f32| {
            if let Some(pic) = image.as_ref().and_then(|i| images.ambient(i)) {
                p.image(pic.texture, rect, egui::Rect::from_min_max(egui::pos2(0.02, 0.02), egui::pos2(0.98, 0.98)), images::fade(alpha));
            }
        };
        if w.waiting {
            // Hold the old one. The new one asks for a frame when it is there.
            return show(&w.previous, 1.0);
        }
        let t = ((self.cx.time - w.since) / 0.7).clamp(0.0, 1.0) as f32;
        if t < 1.0 {
            show(&w.previous, 1.0);
            ui.ctx().request_repaint();
        }
        show(&w.shown, t);
    }

    /// Between frames: note what the screen that was just drawn wants as wallpaper. Returns whether it is new.
    fn settle_wallpaper(&mut self) -> bool {
        let want = self.cx.wallpaper.take();
        let new = want.is_some() && want != self.wallpaper.shown;
        if new {
            self.wallpaper = Wallpaper { previous: self.wallpaper.shown.take(), shown: want, since: 0.0, waiting: true };
        }
        new
    }

    fn carry_out(&mut self, act: Act) {
        match act {
            Act::Send(m) => {
                if let Msg::SetSort { .. } = m {
                    self.menu = None;
                    self.cx.scroll.reset(self.cx.page);
                }
                self.app.send(m);
            }
            Act::Paste(field) => self.cx.pasted = self.host.clipboard().map(|t| (field, t.trim().to_owned())),
            Act::Top => self.cx.scroll.glide_to_top(self.cx.page),
            Act::Menu(m) => self.menu = m,
            Act::OpenUrl(url) => self.host.open_url(&url),
        }
    }

    /// The system back gesture.
    pub fn back(&mut self) {
        if self.menu.take().is_some() {
            return;
        }
        let (signed_out, choosing_server) = self.app.read(|s| (s.ready && s.account.is_none() && s.nav.tab != Tab::Downloads, s.login.server.is_none()));
        match (signed_out, choosing_server) {
            (false, _) => self.app.send(Msg::Back),
            (true, false) => self.app.send(Msg::ChangeServer),
            (true, true) => self.host.leave(),
        }
    }
}

/// Speed of drawing and of the last flick, for people who switch it on in Settings.
#[derive(Default)]
struct Readout {
    last: Option<Instant>,
    /// Between frames, and spent on one before it goes to the GPU; smoothed, milliseconds.
    every: f32,
    work: f32,
}

impl Readout {
    /// `more`: the next frame follows at once, so the time until then says how fast frames come.
    fn note(&mut self, started: Instant, more: bool) {
        let mix = |old: f32, new: f32| if old == 0.0 { new } else { old + (new - old) * 0.1 };
        if let Some(last) = self.last {
            self.every = mix(self.every, (started - last).as_secs_f32() * 1000.0);
        }
        self.work = mix(self.work, started.elapsed().as_secs_f32() * 1000.0);
        self.last = more.then_some(started);
    }

    fn draw(&self, ctx: &Context, cx: &Cx) {
        let mut line = format!("{:.0} fps \u{00b7} {:.1} ms", 1000.0 / self.every.max(1.0), self.work);
        if let Some(f) = cx.scroll.last_flick() {
            line += &format!(" \u{00b7} flick {:.0}/s, went {:.0}", f.speed.abs(), f.distance.abs());
        }
        let p = ctx.layer_painter(egui::LayerId::new(egui::Order::Tooltip, Id::unique("readout")));
        let g = theme::layout(&p, &line, theme::CAPTION, theme::TEXT, 400.0, 1);
        let screen = ctx.content_rect();
        let r = Rect::from_center_size(egui::pos2(screen.center().x, screen.top() + cx.insets.top + g.size().y / 2.0), g.size());
        p.rect_filled(r.expand2(egui::vec2(8.0, 2.0)), 9.0, egui::Color32::from_black_alpha(190));
        p.galley(r.min, g, theme::TEXT);
    }
}

fn press(events: &[egui::Event]) -> Option<egui::Pos2> {
    events.iter().find_map(|e| match e {
        egui::Event::PointerButton { pos, button: egui::PointerButton::Primary, pressed: true, .. } => Some(*pos),
        _ => None,
    })
}

/// The name of a library, as far as it is known.
pub(crate) fn library_name(s: &State, id: &str) -> String {
    let known = s.home().and_then(|h| h.libraries.iter().find(|l| l.id == id));
    known.map_or_else(|| library::UNNAMED.to_owned(), |l| l.name.clone())
}
