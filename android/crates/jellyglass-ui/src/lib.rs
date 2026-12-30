//! The Jellyglass interface. Knows nothing about Android: the host feeds it input, and gives it a
//! texture to draw to (see `gpu`).
//!
//! Drawing code never does I/O. Screens read state and push [`Action`]s; `App::handle` carries them
//! out by starting worker tasks whose results come back through `Tasks::reply`. This is the thin
//! state layer milestone 1 needs, to be replaced by `jellyglass-app` (Action -> Msg).

pub mod chrome;
pub mod gpu;
pub mod images;
pub mod screens;
pub mod scroll;
pub mod tasks;
pub mod theme;
pub mod widgets;

use egui::{Context, RawInput};
use jellyglass_core::{
    models::{ImageRef, Item, Kind},
    playback::{self, Conversion, Decoders, PlayOptions, PlayRequest, Playback, Prepared},
    session::{self, SecretStore},
    Client, DeviceInfo, Error,
};
use screens::{detail::Detail, home::Home, library::Library, login::Login, search::Search, Load};
use std::{
    path::PathBuf,
    sync::{mpsc, Arc},
    time::Duration,
};

/// What the platform provides.
pub trait Host: Send + Sync {
    fn start_player(&self, client: Client, playback: Playback, request: PlayRequest);
    /// Back was pressed with nothing left to close.
    fn leave(&self);
    fn clipboard(&self) -> Option<String>;
}

pub struct Config {
    pub device: DeviceInfo,
    pub cache_dir: PathBuf,
    /// Extra font files for scripts the bundled font lacks.
    pub fonts: Vec<PathBuf>,
    pub decoders: Decoders,
    pub secrets: Arc<dyn SecretStore>,
    pub host: Arc<dyn Host>,
    /// Ask for another frame, from any thread.
    pub wake: tasks::Wake,
}

/// Areas covered by system bars and the keyboard, points.
#[derive(Clone, Copy, Default, Debug, PartialEq)]
pub struct Insets {
    pub top: f32,
    pub bottom: f32,
    pub keyboard: f32,
}

#[derive(Clone, Debug)]
pub enum Action {
    Tab(usize),
    Open(Item),
    OpenSeries(String, Option<String>),
    OpenLibrary(Item),
    OpenSettings,
    Back,
    Refresh,
    Play(String, PlayOptions),
    SetPlayed(String, bool),
    Season(usize),
    LibraryPage(usize),
    Sort(screens::library::Sort),
    Search(String),
    Connect,
    SignIn,
    ChangeServer,
    AskSignOut,
    SignOut,
    Show(Overlay),
    CloseOverlay,
    Paste,
}

#[derive(Clone, Debug)]
pub enum Overlay {
    SortMenu(screens::library::Sort),
    /// The server would have to re-encode the video.
    ConvertVideo(String, PlayOptions),
    SignOut,
}

pub enum Screen {
    Home(Home),
    Libraries,
    Search(Search),
    Library(Box<Library>),
    Detail(Box<Detail>),
    Settings,
}

pub struct Page {
    /// Results of old requests find no page with their number and are dropped.
    pub uid: u64,
    pub screen: Screen,
    opened: f64,
}

/// Shared by all drawing code.
pub struct Cx {
    pub images: images::Images,
    pub scroll: scroll::Scroll,
    pub insets: Insets,
    pub actions: Vec<Action>,
    pub wallpaper: Option<ImageRef>,
    pub libraries: Load<Vec<Item>>,
    pub session: Option<session::Session>,
    pub version: String,
    pub ppp: f32,
    pub time: f64,
    pub dt: f32,
}

impl Cx {
    pub fn act(&mut self, a: Action) {
        self.actions.push(a);
    }
}

#[derive(Default)]
struct Wallpaper {
    shown: Option<ImageRef>,
    previous: Option<ImageRef>,
    since: f64,
}

pub struct App {
    ctx: Context,
    cx: Cx,
    client: Client,
    decoders: Decoders,
    secrets: Arc<dyn SecretStore>,
    host: Arc<dyn Host>,
    tasks: tasks::Tasks,
    replies: mpsc::Receiver<tasks::Reply>,
    login: Login,
    tabs: [Vec<Page>; 3],
    tab: usize,
    next_uid: u64,
    overlay: Option<Overlay>,
    toast: Option<(String, f64)>,
    wallpaper: Wallpaper,
    bar: chrome::TabBar,
    starting_player: bool,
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

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Keyboard {
    Address,
    Plain,
    Password,
    Search,
}

impl App {
    pub fn new(config: Config) -> Self {
        let ctx = Context::default();
        theme::install(&ctx, &config.fonts);
        let version = config.device.version.clone();
        let mut client = Client::new(config.device);
        let saved = session::load(&*config.secrets);
        if let Some(s) = &saved {
            jellyglass_core::redact::register(&s.token);
            client = client.with_session(s.clone());
        }
        let (tasks, replies) = tasks::Tasks::new(4, config.wake.clone());
        let mut app = Self {
            cx: Cx {
                images: images::Images::new(config.cache_dir.join("images"), config.wake),
                scroll: Default::default(),
                insets: Default::default(),
                actions: Vec::new(),
                wallpaper: None,
                libraries: Load::default(),
                session: saved,
                version,
                ppp: 1.0,
                time: 0.0,
                dt: 0.0,
            },
            ctx,
            client,
            decoders: config.decoders,
            secrets: config.secrets,
            host: config.host,
            tasks,
            replies,
            login: Login::default(),
            tabs: Default::default(),
            tab: 0,
            next_uid: 1,
            overlay: None,
            toast: None,
            wallpaper: Wallpaper::default(),
            bar: Default::default(),
            starting_player: false,
        };
        if app.cx.session.is_some() {
            app.enter();
        }
        app
    }

    /// For other threads: run something on the app between frames.
    pub fn tasks(&self) -> tasks::Tasks {
        self.tasks.clone()
    }

    pub fn is_signed_in(&self) -> bool {
        self.cx.session.is_some()
    }

    pub fn act(&mut self, a: Action) {
        self.handle(a);
    }

    pub fn frame(&mut self, input: RawInput, insets: Insets) -> Frame {
        while let Ok(reply) = self.replies.try_recv() {
            reply(self);
        }
        self.cx.insets = insets;
        let ctx = self.ctx.clone();
        let mut first = true;
        let mut out = ctx.run_ui(input, |ui| {
            if std::mem::take(&mut first) {
                self.begin(ui.ctx());
            }
            self.draw(ui);
        });
        for a in std::mem::take(&mut self.cx.actions) {
            self.handle(a);
            ctx.request_repaint();
        }
        self.settle_wallpaper();
        if self.cx.images.end_frame(&self.client) {
            ctx.request_repaint();
        }
        let restart_input = out.platform_output.ime.as_ref().is_some_and(|i| i.should_interrupt_composition);
        let keyboard = out.platform_output.ime.map(|ime| match (ime.purpose, &self.cx.session) {
            (egui::IMEPurpose::Password, _) => Keyboard::Password,
            (_, Some(_)) => Keyboard::Search,
            (_, None) if self.login.server.is_none() => Keyboard::Address,
            _ => Keyboard::Plain,
        });
        // Repaints asked for after the pass are not in its output.
        let delay = out.viewport_output.get(&egui::ViewportId::ROOT).map_or(Duration::MAX, |v| v.repaint_delay);
        let repaint_after = if ctx.has_requested_repaint() { Duration::ZERO } else { delay };
        let ppp = out.pixels_per_point;
        Frame { jobs: ctx.tessellate(std::mem::take(&mut out.shapes), ppp), textures: out.textures_delta, pixels_per_point: ppp, keyboard, restart_input, repaint_after }
    }

    fn begin(&mut self, ctx: &Context) {
        let cx = &mut self.cx;
        cx.wallpaper = None;
        cx.time = ctx.input(|i| i.time);
        cx.dt = ctx.input(|i| i.stable_dt).min(0.05);
        cx.ppp = ctx.pixels_per_point();
        cx.images.begin_frame(ctx);
        let touch = ctx.input(|i| scroll::Touch { down: i.pointer.primary_down(), pressed: i.pointer.primary_pressed(), pos: i.pointer.latest_pos(), velocity: i.pointer.velocity(), dt: cx.dt });
        let blocked = touch.pos.and_then(|p| ctx.layer_id_at(p)).is_some_and(|l| l.order != egui::Order::Background);
        if cx.scroll.update(&touch, blocked) {
            ctx.request_repaint();
        }
    }

    fn draw(&mut self, ui: &mut egui::Ui) {
        self.draw_wallpaper(ui);
        if self.cx.session.is_none() {
            self.login.draw(ui, &mut self.cx);
        } else {
            let depth = self.tabs[self.tab].len();
            let page = self.tabs[self.tab].last_mut().expect("tabs are never empty while signed in");
            // New pages slide in a little and fade.
            let t = ((self.cx.time - page.opened) / 0.26).clamp(0.0, 1.0) as f32;
            if t < 1.0 {
                ui.ctx().request_repaint();
            }
            let ease = 1.0 - (1.0 - t).powi(3);
            let slide = if depth > 1 { (1.0 - ease) * 46.0 } else { 0.0 };
            let mut body = ui.new_child(egui::UiBuilder::new().max_rect(ui.max_rect().translate(egui::vec2(slide, 0.0))));
            body.set_opacity(ease);
            page.draw(&mut body, &mut self.cx);
            chrome::scrims(ui, &self.cx);
            page.draw_chrome(ui.ctx(), &mut self.cx, depth);
            // The keyboard covers the tab bar anyway.
            if self.cx.insets.keyboard <= 0.0 {
                self.bar.draw(ui.ctx(), &mut self.cx, self.tab);
            }
        }
        if let Some(o) = &self.overlay {
            chrome::overlay(ui.ctx(), &mut self.cx, o);
        }
        if let Some((text, until)) = &self.toast {
            if self.cx.time < *until {
                chrome::toast(ui.ctx(), &self.cx, text);
                ui.ctx().request_repaint_after(Duration::from_secs_f64(until - self.cx.time));
            } else {
                self.toast = None;
            }
        }
    }

    fn draw_wallpaper(&mut self, ui: &egui::Ui) {
        let (p, rect) = (ui.painter(), ui.max_rect());
        p.rect_filled(rect, 0.0, egui::Color32::from_rgb(13, 14, 19));
        let (w, images) = (&mut self.wallpaper, &mut self.cx.images);
        let mut show = |image: &Option<ImageRef>, alpha: f32| {
            let Some(pic) = image.as_ref().and_then(|i| images.ambient(i)) else { return false };
            p.image(pic.texture, rect, egui::Rect::from_min_max(egui::pos2(0.02, 0.02), egui::pos2(0.98, 0.98)), images::fade(alpha));
            true
        };
        let t = ((self.cx.time - w.since) / 0.7).clamp(0.0, 1.0) as f32;
        if t < 1.0 {
            show(&w.previous, 1.0);
            ui.ctx().request_repaint();
        }
        if !show(&w.shown, t) && w.shown.is_some() {
            // Not loaded yet: hold the old one and start the fade once it is.
            show(&w.previous, 1.0);
            w.since = self.cx.time;
        }
    }

    /// Between frames: note what the screen that was just drawn wants as wallpaper.
    fn settle_wallpaper(&mut self) {
        let want = self.cx.wallpaper.take();
        if want.is_some() && want != self.wallpaper.shown {
            self.wallpaper = Wallpaper { previous: self.wallpaper.shown.take(), shown: want, since: self.cx.time };
            self.ctx.request_repaint();
        }
    }

    // ---- state ----------------------------------------------------------------------------------

    fn page(&mut self, screen: Screen) -> Page {
        self.next_uid += 1;
        Page { uid: self.next_uid, screen, opened: self.cx.time }
    }

    fn enter(&mut self) {
        self.tabs = [Screen::Home(Home::default()), Screen::Libraries, Screen::Search(Search::default())].map(|s| vec![self.page(s)]);
        self.tab = 0;
        self.load_home();
    }

    fn top(&self) -> Option<u64> {
        self.tabs[self.tab].last().map(|p| p.uid)
    }

    fn find(&mut self, uid: u64) -> Option<&mut Screen> {
        self.tabs.iter_mut().flatten().find(|p| p.uid == uid).map(|p| &mut p.screen)
    }

    fn push(&mut self, screen: Screen) -> u64 {
        let page = self.page(screen);
        let uid = page.uid;
        self.tabs[self.tab].push(page);
        uid
    }

    /// Run a request, then hand the result to the page that asked, if it still exists.
    fn load<T: Send + 'static>(&mut self, uid: u64, work: impl FnOnce(&Client) -> Result<T, Error> + Send + 'static, done: impl FnOnce(&mut Screen, Result<T, Error>) + Send + 'static) {
        let client = self.client.clone();
        self.tasks.run(
            move || work(&client),
            move |app, r| {
                if app.check(&r) {
                    if let Some(s) = app.find(uid) {
                        done(s, r);
                    }
                }
            },
        );
    }

    /// False if the session has ended, in which case everything is already reset.
    fn check<T>(&mut self, r: &Result<T, Error>) -> bool {
        if matches!(r, Err(Error::Unauthorized)) && self.cx.session.is_some() {
            self.end_session();
            self.login.error = Some(Error::Unauthorized.user_message());
            return false;
        }
        self.cx.session.is_some()
    }

    fn load_home(&mut self) {
        let Some(uid) = self.tabs[0].first().map(|p| p.uid) else { return };
        if let Some(Screen::Home(h)) = self.find(uid) {
            h.resume.start();
            h.next_up.start();
        }
        self.cx.libraries.start();
        self.load(uid, |c| c.resume(16), |s, r| if let Screen::Home(h) = s { h.resume.finish(r) });
        self.load(uid, |c| c.next_up(None, 16), |s, r| if let Screen::Home(h) = s { h.next_up.finish(r) });
        let client = self.client.clone();
        self.tasks.run(
            move || client.libraries(),
            move |app, r| {
                if !app.check(&r) {
                    return;
                }
                app.cx.libraries.finish(r);
                for lib in app.cx.libraries.value.clone().unwrap_or_default() {
                    let id = lib.id.clone();
                    app.load(uid, move |c| c.latest(&id, 16), move |s, r| if let (Screen::Home(h), Ok(items)) = (s, r) { h.set_latest(lib, items) });
                }
            },
        );
    }

    fn load_detail(&mut self, uid: u64) {
        let Some(Screen::Detail(d)) = self.find(uid) else { return };
        let (id, kind) = (d.seed.id.clone(), d.seed.kind());
        d.item.start();
        let item_id = id.clone();
        self.load(uid, move |c| c.item(&item_id), |s, r| if let Screen::Detail(d) = s { d.item.finish(r) });
        match kind {
            Kind::Series => {
                let sid = id.clone();
                self.load(
                    uid,
                    move |c| Ok((c.next_up(Some(&sid), 1).unwrap_or_default(), c.seasons(&sid)?)),
                    move |s, r| {
                        if let Screen::Detail(d) = s {
                            d.receive_seasons(r);
                        }
                    },
                );
            }
            Kind::BoxSet => {
                let bid = id.clone();
                self.load(uid, move |c| c.collection_items(&bid), |s, r| if let (Screen::Detail(d), Ok(v)) = (s, r) { d.members = v });
            }
            _ => {}
        }
        if matches!(kind, Kind::Movie | Kind::Series) {
            self.load(uid, move |c| c.similar(&id, 14), |s, r| if let (Screen::Detail(d), Ok(v)) = (s, r) { d.similar = v });
        }
    }

    fn load_season(&mut self, uid: u64, index: usize) {
        let Some(Screen::Detail(d)) = self.find(uid) else { return };
        d.season = index;
        let Some(season) = d.seasons.value.as_ref().and_then(|s| s.get(index)) else { return };
        let (series, season) = (d.seed.id.clone(), season.id.clone());
        d.episodes.entry(season.clone()).or_default().start();
        let key = season.clone();
        self.load(uid, move |c| c.episodes(&series, &season), move |s, r| if let Screen::Detail(d) = s { d.episodes.entry(key).or_default().finish(r) });
    }

    fn load_library_page(&mut self, uid: u64, index: usize) {
        let Some(Screen::Library(l)) = self.find(uid) else { return };
        let Some((query, generation)) = l.request(index) else { return };
        self.load(uid, move |c| c.items(&query), move |s, r| if let Screen::Library(l) = s { l.receive(index, generation, r) });
    }

    fn say(&mut self, text: impl Into<String>) {
        self.toast = Some((text.into(), self.cx.time + 4.5));
    }

    fn handle(&mut self, action: Action) {
        match action {
            Action::Tab(i) => {
                if i == self.tab {
                    // Second tap: back to the tab's start, or to the top of it.
                    if self.tabs[i].len() > 1 {
                        self.tabs[i].truncate(1);
                    } else if let Some(p) = self.tabs[i].first() {
                        self.cx.scroll.glide_to_top(screens::scroll_id(p.uid));
                    }
                }
                self.tab = i;
                if let Some(p) = self.tabs[i].last_mut() {
                    p.opened = self.cx.time - 0.12;
                }
            }
            Action::Open(item) => match item.kind() {
                Kind::Season => {
                    if let Some(series) = item.series_id.clone() {
                        self.handle(Action::OpenSeries(series, Some(item.id)));
                    }
                }
                Kind::Library => self.handle(Action::OpenLibrary(item)),
                _ => {
                    let uid = self.push(Screen::Detail(Box::new(Detail::new(item, None))));
                    self.load_detail(uid);
                }
            },
            Action::OpenSeries(id, season) => {
                let seed = Item { id, type_name: "Series".into(), ..Default::default() };
                let uid = self.push(Screen::Detail(Box::new(Detail::new(seed, season))));
                self.load_detail(uid);
            }
            Action::OpenLibrary(item) => {
                let uid = self.push(Screen::Library(Box::new(Library::new(item))));
                self.load_library_page(uid, 0);
            }
            Action::OpenSettings => {
                self.push(Screen::Settings);
            }
            Action::Back => self.back(),
            Action::Refresh => {
                let Some(uid) = self.top() else { return };
                match self.find(uid) {
                    Some(Screen::Home(_) | Screen::Libraries) => self.load_home(),
                    Some(Screen::Detail(_)) => self.load_detail(uid),
                    Some(Screen::Library(l)) => {
                        l.reset();
                        self.load_library_page(uid, 0);
                    }
                    _ => {}
                }
            }
            Action::Play(id, opts) => self.play(id, opts),
            Action::SetPlayed(id, played) => {
                // Shown at once; a failure is corrected by the reload.
                for p in self.tabs.iter_mut().flatten() {
                    if let Screen::Detail(d) = &mut p.screen {
                        d.mark(&id, played);
                    }
                }
                let client = self.client.clone();
                self.tasks.run(
                    move || client.set_played(&id, played),
                    |app, r| {
                        if app.check(&r) {
                            if let Err(e) = r {
                                app.say(e.user_message());
                            }
                            app.refresh_after_change();
                        }
                    },
                );
            }
            Action::Season(i) => {
                if let Some(uid) = self.top() {
                    self.load_season(uid, i);
                }
            }
            Action::LibraryPage(i) => {
                if let Some(uid) = self.top() {
                    self.load_library_page(uid, i);
                }
            }
            Action::Sort(sort) => {
                self.overlay = None;
                let Some(uid) = self.top() else { return };
                if let Some(Screen::Library(l)) = self.find(uid) {
                    l.sort = sort;
                    l.reset();
                    self.cx.scroll.reset(screens::scroll_id(uid));
                    self.load_library_page(uid, 0);
                }
            }
            Action::Search(term) => {
                let Some(uid) = self.top() else { return };
                let Some(Screen::Search(s)) = self.find(uid) else { return };
                s.results.start();
                let asked = term.clone();
                self.load(
                    uid,
                    move |c| c.search(&term, 60),
                    move |s, r| {
                        if let Screen::Search(s) = s {
                            if s.asked == asked {
                                s.results.finish(r);
                            }
                        }
                    },
                );
            }
            Action::Connect => {
                self.login.busy = true;
                self.login.error = None;
                let (client, address) = (self.client.signed_out(), self.login.address.clone());
                self.tasks.run(
                    move || client.discover(&address),
                    |app, r| {
                        app.login.busy = false;
                        match r {
                            Ok(server) => app.login.server = Some(server),
                            Err(e) => app.login.error = Some(e.user_message()),
                        }
                    },
                );
            }
            Action::SignIn => {
                let Some((base, info)) = self.login.server.clone() else { return };
                self.login.busy = true;
                self.login.error = None;
                let (client, user, password) = (self.client.signed_out(), self.login.user.trim().to_owned(), self.login.password.clone());
                self.tasks.run(
                    move || client.login(&base, &info.server_name, &user, &password),
                    |app, r| {
                        app.login.busy = false;
                        match r {
                            Ok(s) => app.signed_in(s),
                            Err(Error::Unauthorized) => app.login.error = Some("Wrong user name or password.".into()),
                            Err(e) => app.login.error = Some(e.user_message()),
                        }
                    },
                );
            }
            Action::ChangeServer => {
                self.login.server = None;
                self.login.error = None;
            }
            Action::Paste => {
                if let Some(t) = self.host.clipboard() {
                    self.login.address = t.trim().to_owned();
                }
            }
            Action::AskSignOut => self.overlay = Some(Overlay::SignOut),
            Action::SignOut => {
                let client = self.client.clone();
                self.tasks.run(move || client.logout(), |_, _| {});
                self.end_session();
            }
            Action::Show(o) => self.overlay = Some(o),
            Action::CloseOverlay => self.overlay = None,
        }
    }

    fn signed_in(&mut self, s: session::Session) {
        jellyglass_core::redact::register(&s.token);
        if let Err(e) = session::save(&*self.secrets, &s) {
            log::error!("session not saved: {e}");
            self.say("Signed in, but this phone couldn't save it. You'll have to sign in again next time.");
        }
        self.client = self.client.with_session(s.clone());
        self.cx.session = Some(s);
        self.login.password.clear();
        self.enter();
    }

    fn end_session(&mut self) {
        let old = self.cx.session.take();
        self.secrets.clear(session::JELLYFIN);
        self.client = self.client.signed_out();
        self.tabs = Default::default();
        self.overlay = None;
        self.cx.libraries = Load::default();
        self.wallpaper = Wallpaper::default();
        self.login = Login::default();
        if let Some(s) = old {
            self.login.address = s.server_url;
            self.login.user = s.user_name;
        }
    }

    /// The system back gesture.
    pub fn back(&mut self) {
        if self.overlay.take().is_some() {
            return;
        }
        if self.cx.session.is_none() {
            if self.login.server.take().is_none() {
                self.host.leave();
            }
        } else if self.tabs[self.tab].len() > 1 {
            if let Some(p) = self.tabs[self.tab].pop() {
                self.cx.scroll.reset(screens::scroll_id(p.uid));
            }
        } else if self.tab != 0 {
            self.tab = 0;
        } else {
            self.host.leave();
        }
    }

    fn play(&mut self, id: String, opts: PlayOptions) {
        if std::mem::replace(&mut self.starting_player, true) {
            return;
        }
        self.overlay = None;
        let (client, decoders, item) = (self.client.clone(), self.decoders.clone(), id.clone());
        self.tasks.run(
            move || playback::prepare(&client, &decoders, &item, opts),
            move |app, r| {
                app.starting_player = false;
                if !app.check(&r) {
                    return;
                }
                match r {
                    Ok(Prepared::Ready(r)) => app.host.start_player(app.client.clone(), r.0, r.1),
                    Ok(Prepared::AskForVideoConversion) => app.ask_video_conversion(id, opts),
                    Err(Error::Http { status: 415, .. }) => app.say("The server has no version of this that the phone can play."),
                    Err(e) => app.say(e.user_message()),
                }
            },
        );
    }

    /// Also used when the player finds out that the phone cannot decode the picture.
    pub fn ask_video_conversion(&mut self, id: String, opts: PlayOptions) {
        self.overlay = Some(Overlay::ConvertVideo(id, PlayOptions { conversion: Conversion::Video, ..opts }));
    }

    pub fn player_failed(&mut self, message: &str) {
        self.say(message);
    }

    /// Resume points and watched marks have changed: bring visible pages up to date.
    pub fn refresh_after_change(&mut self) {
        if self.cx.session.is_none() {
            return;
        }
        self.load_home();
        let open: Vec<u64> = self.tabs.iter().flatten().filter(|p| matches!(p.screen, Screen::Detail(_))).map(|p| p.uid).collect();
        for uid in open {
            self.load_detail(uid);
        }
    }
}
